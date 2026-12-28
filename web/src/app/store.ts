/**
 * The vault: the only thing hush ever writes to disk, and only if the user
 * creates one. IndexedDB holds the vault header (the data key wrapped by
 * Argon2id(passphrase)) and records sealed by the core, under opaque HMAC
 * keys. Without the passphrase it is noise, even to other pages of the same
 * origin (the site's first address shared its origin with other sites).
 *
 * Backups are the same data as one JSON snapshot, sealed by the core's backup
 * format; the CLI reads and writes the same files.
 */
import { signal } from "@preact/signals";
import {
  coreError,
  hush,
  type Identity,
  normalizePassphrase,
  parseStoredBundle,
  type Vault,
} from "../core/wasm";
import { equalBytes, fromB64u, fromUtf8, toB64u, toHex, utf8 } from "../lib/bytes";
import { cleanName } from "./protocol";

export interface Contact {
  /** `hush1…` */
  id: string;
  /** Hex of the identifier hash (record id). */
  key: string;
  name: string;
  /** Latest signed bundle (base64url). */
  bundle: string;
  /** Shared contact secret from the session where cards were exchanged (base64url). */
  secret: string;
  added: number;
  history: boolean;
  /**
   * The bundle it was saved with, once a newer one took its place. This is the one a storage of the
   * user's own is given (./keep.ts): a contact sends a newer one each time we talk, which would show.
   */
  met?: string;
}

export interface HistoryEntry {
  id: string;
  mine: boolean;
  ts: number;
  text: string;
  expiresAt?: number;
}

/** What a backup file contains (`hush backup rekey` writes the same). */
export interface Snapshot {
  v: 1;
  identity: StoredIdentity | null;
  contacts: Contact[];
  history: Record<string, HistoryEntry[]>;
}

export type VaultState = "loading" | "none" | "locked" | "unlocked";

export const vaultState = signal<VaultState>("loading");
export const identity = signal<Identity | null>(null);
export const contacts = signal<Contact[]>([]);
/** Counts the changes to the identity and to who the contacts are, as ./keep.ts saves them. */
export const changes = signal(0);

const DB = "hush";
const STORE = "kv";
const HEADER = "vault-header";
const MAX_HISTORY = 2000;

let vault: Vault | null = null;
/** The header `vault` was opened with. */
let opened: Uint8Array | null = null;

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const d = await db();
  return new Promise<T>((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    // Only a committed transaction is on disk: a full storage is reported at the commit.
    t.oncomplete = () => resolve(req.result);
    t.onabort = () => reject(t.error ?? req.error);
  }).finally(() => d.close());
}

const getRaw = (k: string) =>
  tx<Uint8Array | undefined>("readonly", (s) => s.get(k) as IDBRequest<Uint8Array | undefined>);

function need(): Vault {
  if (!vault) throw new Error("vault locked");
  return vault;
}

async function readRecord<T>(kind: string, id: string): Promise<T | null> {
  const v = need();
  const blob = await getRaw(`r:${v.index(kind, id)}`);
  if (!blob) return null;
  return JSON.parse(fromUtf8(v.open(kind, id, blob))) as T;
}

export type Key = readonly [kind: string, id: string];
export interface Records {
  /** The record, null when there is none; throws when it is damaged. Only the keys asked for. */
  read<T>(kind: string, id: string): T | null;
  write(kind: string, id: string, value: unknown): void;
  remove(kind: string, id: string): void;
}

/**
 * Reads the records of `keys`, then changes what `work` decides, all in one transaction: two
 * changes at once (messages arriving together, another tab of hush) never undo each other.
 */
export async function transact<T>(keys: Key[], work: (r: Records) => T): Promise<T> {
  const v = need();
  const at = (kind: string, id: string) => `r:${v.index(kind, id)}`;
  const found = new Map<string, Uint8Array>();
  return inVault(
    v,
    keys.map((key) => at(...key)),
    found,
    (s) =>
      work({
        read<R>(kind: string, id: string) {
          const blob = found.get(at(kind, id));
          return blob ? (JSON.parse(fromUtf8(v.open(kind, id, blob))) as R) : null;
        },
        write: (kind, id, value) =>
          void s.put(v.seal(kind, id, utf8(JSON.stringify(value))), at(kind, id)),
        remove: (kind, id) => void s.delete(at(kind, id)),
      }),
  );
}

/**
 * Puts what `keys` hold in `found`, then does `work`, in one transaction and only if the vault there is
 * still `v`. Erased in another tab: what this one holds must not be written again, nor in a vault made
 * since, which has no record under our key and could never read it. Nor may that one be erased.
 */
async function inVault<T>(
  v: Vault,
  keys: string[],
  found: Map<string, Uint8Array>,
  work: (s: IDBObjectStore) => T,
): Promise<T> {
  const d = await db();
  return new Promise<T>((resolve, reject) => {
    const t = d.transaction(STORE, "readwrite");
    const s = t.objectStore(STORE);
    let result: T;
    let failure: unknown = null;
    for (const k of keys) {
      const get = s.get(k) as IDBRequest<Uint8Array | undefined>;
      get.onsuccess = () => {
        if (get.result) found.set(k, get.result);
      };
    }
    const index = s.get(`r:${v.index("index", "contacts")}`);
    // Asked for last, so answered last.
    const header = s.get(HEADER) as IDBRequest<Uint8Array | undefined>;
    header.onsuccess = () => {
      try {
        const h = header.result;
        if (!h || !(index.result || (opened && equalBytes(h, opened)))) throw new Error("no vault");
        result = work(s);
      } catch (e) {
        failure = e;
        t.abort();
      }
    };
    t.oncomplete = () => resolve(result);
    t.onabort = () => reject(failure ?? t.error);
  }).finally(() => d.close());
}

const updateRecord = <T>(kind: string, id: string, change: (old: T | null) => T): Promise<void> =>
  transact([[kind, id]], (r) => r.write(kind, id, change(r.read<T>(kind, id))));

export type FileProblem = "version" | "damaged";

/** Everything before the sealed part of a vault header or a backup, and what sealing adds. */
const PREFIX = 6 + 1 + 12 + 16;
const SEAL_OVERHEAD = 46;
/** The core's `VERSION`: the format of the vaults and backups it writes and reads. */
const FORMAT = 2;

/** The Padmé length of the core's `pad.rs`. */
function padme(len: number): number {
  const e = Math.floor(Math.log2(len));
  const unit = 2 ** (e - Math.floor(Math.log2(e)) - 1);
  return Math.ceil(len / unit) * unit;
}

/**
 * What is wrong with the bytes themselves, whatever the passphrase: another version of the format,
 * or a cut or foreign file. Null when only opening it can tell.
 */
export function fileProblem(data: Uint8Array, kind: "vault" | "backup"): FileProblem | null {
  const magic = kind === "vault" ? "HUSHVT" : "HUSHBK";
  if (data.length < 7 || String.fromCharCode(...data.subarray(0, 6)) !== magic) return "damaged";
  if (data[6] !== FORMAT) return "version";
  const sealed = data.length - PREFIX - SEAL_OVERHEAD;
  if (kind === "vault") return sealed === 32 ? null : "damaged";
  return sealed >= 256 && padme(sealed) === sealed ? null : "damaged";
}

/** Looks for an existing vault. */
export async function initStore(): Promise<void> {
  try {
    vaultState.value = (await getRaw(HEADER)) ? "locked" : "none";
  } catch {
    vaultState.value = "none"; // IndexedDB unavailable (private mode): nothing can be kept
  }
}

/** Shows what the vault holds, once it was opened or another device's contacts came in. */
export async function loadAll(): Promise<void> {
  const v = need();
  for (;;) {
    const shown = contacts.value;
    const me = await readRecord<StoredIdentity>("identity", "me");
    const list = await storedContacts();
    // Locked meanwhile: nothing of it comes back on the screen.
    if (vault !== v) throw new Error("vault locked");
    // Changed meanwhile, perhaps after it was read.
    if (contacts.value !== shown) continue;
    // The one in use is held by what runs: a vault never changes its own.
    identity.value ??= me ? hush().Identity.fromSeed(fromB64u(me.seed)) : null;
    contacts.value = list;
    break;
  }
  void navigator.storage?.persist?.().catch(() => false);
}

/** The vault's contacts: this tab's list may miss what another tab changed. */
async function storedContacts(): Promise<Contact[]> {
  const v = need();
  const keys = (await readRecord<string[]>("index", "contacts")) ?? [];
  const list: Contact[] = [];
  for (const k of keys) {
    // One damaged record must not hide the other contacts.
    const c = await readRecord<Contact>("contact", k).catch(() => null);
    // All of them, or none: a backup made while the vault locks must not miss some.
    if (vault !== v) throw new Error("vault locked");
    if (c) list.push(c);
  }
  return list;
}

/** Throws `VaultExists` rather than replace a vault made meanwhile (or not seen at startup). */
export async function createVault(passphrase: string): Promise<void> {
  const res = hush().Vault.create(normalizePassphrase(passphrase)) as {
    vault: Vault;
    header: Uint8Array;
  };
  try {
    await tx("readwrite", (s) => s.add(res.header, HEADER));
  } catch (e) {
    res.vault.free();
    if (!(await getRaw(HEADER).catch(() => null))) throw e;
    vaultState.value = "locked";
    throw new Error("VaultExists");
  }
  vault = res.vault;
  opened = res.header;
  await updateRecord<string[]>("index", "contacts", (old) => old ?? []);
  if (vault !== res.vault) throw new Error("no vault"); // erased meanwhile in another tab
  vaultState.value = "unlocked";
  await loadAll();
}

/** Throws `Decrypt` for a wrong passphrase, `version` or `damaged` when the vault is the problem. */
export async function unlockVault(passphrase: string): Promise<void> {
  const header = await getRaw(HEADER);
  if (!header) throw new Error("no vault");
  const problem = fileProblem(header, "vault");
  if (problem) throw new Error(problem);
  try {
    vault = hush().Vault.unlock(normalizePassphrase(passphrase), header);
    opened = header;
  } catch (e) {
    throw coreError(e) === "Decrypt" ? e : new Error("damaged");
  }
  const v = vault;
  try {
    await loadAll();
    // Erased in another tab meanwhile, it would open empty.
    await inVault(v, [], new Map(), () => {});
    if (vault !== v) throw new Error("vault locked");
  } catch (e) {
    const gone = vault !== v || (e as Error).message === "no vault";
    lockVault();
    await initStore();
    throw new Error(gone ? "no vault" : "damaged");
  }
  vaultState.value = "unlocked";
}

export function lockVault(): void {
  vault?.free();
  vault = null;
  identity.value?.free();
  identity.value = null;
  contacts.value = [];
  vaultState.value = "locked";
}

/**
 * Rejects, the vault still there and as open as it was, if the browser would not erase it, or if
 * another one took the place of the one that is open.
 */
export async function eraseVault(): Promise<void> {
  // Emptied first: another tab reading the vault can put off the deletion of its database, not this.
  try {
    if (vault) await inVault(vault, [], new Map(), (s) => void s.clear());
    else await tx("readwrite", (s) => s.clear());
  } catch (e) {
    if ((e as Error).message !== "no vault") throw e;
    // Gone already, with the site's data or from another tab: unless one took its place, it is done.
    lockVault();
    await initStore();
    if (vaultState.value !== "none") throw e;
  }
  lockVault();
  vaultState.value = "none";
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(DB);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

export async function changePassphrase(passphrase: string): Promise<void> {
  const v = need();
  const header = v.rewrap(normalizePassphrase(passphrase));
  await inVault(v, [], new Map(), (s) => void s.put(header, HEADER));
}

// ------------------------------------------------------------------------------------------
// Identity and contacts

export interface StoredIdentity {
  seed: string;
  name: string;
}

/**
 * Makes `id` the vault's identity, unless it has one already: another tab may have made it since
 * this one was opened, and people know that one. Resolves with the vault's (`id` is freed if other).
 */
async function adoptIdentity(id: Identity, name: string): Promise<Identity> {
  const v = need();
  const stored = await transact([["identity", "me"]], (r) => {
    const old = r.read<StoredIdentity>("identity", "me");
    if (!old) r.write("identity", "me", { seed: toB64u(id.seed()), name });
    return old;
  });
  if (vault !== v) {
    id.free();
    throw new Error("vault locked");
  }
  // Made meanwhile in this tab: the same one, already in use.
  const mine = identity.value ?? (stored ? hush().Identity.fromSeed(fromB64u(stored.seed)) : id);
  if (mine !== id) id.free();
  identity.value = mine;
  if (!stored) changes.value++;
  return mine;
}

export async function ensureIdentity(name: string): Promise<Identity> {
  return identity.value ?? adoptIdentity(hush().Identity.generate(), name);
}

/** Puts what was just written in `v` on the screen, unless it was locked meanwhile. */
function showContact(v: Vault, key: string, saved: Contact | null): void {
  if (vault !== v) return;
  const others = contacts.value.filter((x) => x.key !== key);
  contacts.value = saved ? [...others, saved] : others;
}

/** Saves a contact. Whether a known one's messages are kept stays as stored: see `setHistory`. */
export async function saveContact(c: Contact): Promise<void> {
  const v = need();
  const keys: Key[] = [
    ["index", "contacts"],
    ["contact", c.key],
  ];
  const saved = await transact(keys, (r) => {
    // What is stored, not this tab's list: another tab may have changed it since.
    const index = r.read<string[]>("index", "contacts") ?? [];
    let old: Contact | null = null;
    try {
      old = r.read<Contact>("contact", c.key);
    } catch {
      // damaged: replaced
    }
    const next = { ...c, history: old?.history ?? c.history };
    r.write("index", "contacts", [...index.filter((k) => k !== c.key), c.key]);
    r.write("contact", c.key, next);
    return next;
  });
  showContact(v, c.key, saved);
  changes.value++;
}

/**
 * A contact's newer bundle, in the record as stored. One removed since, in this tab or another,
 * stays removed.
 */
export async function renewContact(key: string, bundle: string, name: string): Promise<void> {
  const v = need();
  const saved = await transact([["contact", key]], (r) => {
    const c = r.read<Contact>("contact", key);
    if (!c) return null;
    const next = { ...c, bundle, name: c.name || name, met: c.met ?? c.bundle };
    r.write("contact", key, next);
    return next;
  });
  showContact(v, key, saved);
}

/**
 * Keeps a contact's messages from now on, or stops and erases those kept: in one transaction, so
 * that one arriving meanwhile, in this tab or another, does not bring the history back.
 */
export async function setHistory(key: string, on: boolean): Promise<void> {
  await transact([["contact", key]], (r) => {
    const c = r.read<Contact>("contact", key);
    if (!c) throw new Error("no such contact");
    r.write("contact", key, { ...c, history: on });
    if (!on) r.remove("history", key);
  });
  showHistory(key, on);
}

function showHistory(key: string, on: boolean): void {
  if (contacts.value.some((c) => c.key === key && c.history !== on))
    contacts.value = contacts.value.map((c) => (c.key === key ? { ...c, history: on } : c));
}

export async function removeContact(key: string): Promise<void> {
  await transact([["index", "contacts"]], (r) => {
    const index = (r.read<string[]>("index", "contacts") ?? []).filter((k) => k !== key);
    r.write("index", "contacts", index);
    r.remove("contact", key);
    r.remove("history", key);
  });
  contacts.value = contacts.value.filter((x) => x.key !== key);
  changes.value++;
}

function current(list: HistoryEntry[] | null): HistoryEntry[] {
  const now = Date.now();
  return (list ?? []).filter((e) => !e.expiresAt || e.expiresAt > now);
}

export async function loadHistory(key: string): Promise<HistoryEntry[]> {
  return current(await readRecord<HistoryEntry[]>("history", key));
}

/** Keeps a message, if the vault says this contact's are kept: another tab may have changed it. */
export async function appendHistory(key: string, entry: HistoryEntry): Promise<void> {
  const keys: Key[] = [
    ["contact", key],
    ["history", key],
  ];
  const on = await transact(keys, (r) => {
    if (!r.read<Contact>("contact", key)?.history) return false;
    const list = current(r.read<HistoryEntry[]>("history", key));
    // Ids are chosen by their sender: one already kept (a peer reusing ours) is not added again.
    if (!list.some((e) => e.id === entry.id))
      r.write("history", key, [...list, entry].slice(-MAX_HISTORY));
    return true;
  });
  if (!on) showHistory(key, false);
}

/** Forgets a message of ours (`mine`) or of the contact's, never the other side's same id. */
export async function removeHistory(key: string, id: string, mine: boolean): Promise<void> {
  await updateRecord<HistoryEntry[]>("history", key, (old) =>
    current(old).filter((e) => !(e.id === id && e.mine === mine)),
  );
}

// ------------------------------------------------------------------------------------------
// Backups

export async function snapshot(): Promise<Snapshot> {
  const me = await readRecord<StoredIdentity>("identity", "me");
  const list = await storedContacts();
  const history: Record<string, HistoryEntry[]> = {};
  for (const c of list) {
    const h = await loadHistory(c.key);
    if (h.length) history[c.key] = h;
  }
  // Always with when each was met: a bundle alone may have come long after.
  const dated = list.map((c) => ({ ...c, met: c.met ?? c.bundle }));
  return { v: 1, identity: me, contacts: dated, history };
}

export async function exportBackup(passphrase: string): Promise<Blob> {
  const snap = await snapshot();
  const file = hush().backupExport(normalizePassphrase(passphrase), utf8(JSON.stringify(snap)));
  return new Blob([file as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" });
}

function validSnapshot(v: unknown): v is Snapshot {
  const s = v as Snapshot;
  return !!s && s.v === 1 && Array.isArray(s.contacts) && !!s.history;
}

function openSnapshot(file: Uint8Array, passphrase: string): Snapshot {
  const problem = fileProblem(file, "backup");
  if (problem) throw new Error(problem);
  let plain: Uint8Array;
  try {
    plain = hush().backupImport(normalizePassphrase(passphrase), file);
  } catch (e) {
    throw coreError(e) === "Decrypt" ? e : new Error("damaged");
  }
  let snap: unknown;
  try {
    snap = JSON.parse(fromUtf8(plain));
  } catch {
    throw new Error("damaged");
  }
  if (validSnapshot(snap)) return snap;
  throw new Error(Number((snap as Partial<Snapshot> | null)?.v) > 1 ? "version" : "damaged");
}

/** Both histories, each message once, in the order they were sent. */
function mergeHistory(mine: HistoryEntry[], theirs: HistoryEntry[]): HistoryEntry[] {
  const seen = new Set(mine.map((e) => e.id));
  return [...mine, ...theirs.filter((e) => !seen.has(e?.id))]
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX_HISTORY);
}

export interface Imported {
  contacts: number;
  /** The backup holds another identifier than this vault's, which was kept. */
  otherIdentity: boolean;
}

/**
 * Merges a backup into the (unlocked) vault: what the vault holds and the backup does not, or holds
 * more recently, stays. Throws `Decrypt` for a wrong passphrase, `version` or `damaged` when the
 * file is the problem.
 */
export async function importBackup(file: Uint8Array, passphrase: string): Promise<Imported> {
  const snap = openSnapshot(file, passphrase);
  let otherIdentity = false;
  if (snap.identity) {
    const theirs = hush().Identity.fromSeed(fromB64u(snap.identity.seed));
    const { id } = theirs;
    otherIdentity = (await adoptIdentity(theirs, snap.identity.name)).id !== id;
  }
  await loadAll();
  let n = 0;
  for (const c of snap.contacts) {
    try {
      // Re-verify every bundle: a backup is untrusted input like any other.
      const b = parseStoredBundle(fromB64u(c.bundle));
      if (b.id !== c.id || toHex(b.idHash) !== c.key || fromB64u(c.secret).length !== 32) continue;
      if (c.met !== undefined && parseStoredBundle(fromB64u(c.met)).id !== c.id) continue;
    } catch {
      continue;
    }
    const theirs = { ...c, name: cleanName(String(c.name ?? "")), history: c.history === true };
    const h = snap.history[c.key];
    await importContact(theirs, Array.isArray(h) ? h : []);
    n++;
  }
  return { contacts: n, otherIdentity };
}

const expiry = (bundle: string): number => parseStoredBundle(fromB64u(bundle)).expiresMs;

/** The vault's contact once a backup's, already checked, is put with it. */
function joined(mine: Contact | null, theirs: Contact): Contact {
  if (!mine) {
    const { met, ...rest } = theirs;
    return met === undefined || met === theirs.bundle ? rest : theirs;
  }
  const history = mine.history || theirs.history;
  const newer = expiry(theirs.bundle) >= expiry(mine.bundle);
  // The same meeting: what came since is only a newer bundle, and must not pass for another one.
  if (mine.secret === theirs.secret) {
    const met = mine.met ?? mine.bundle;
    const next = newer ? { ...theirs, history } : { ...mine, history };
    delete next.met;
    return next.bundle === met ? next : { ...next, met };
  }
  // Met again since the backup, or since what the vault holds. A phone's does not say when, nor did
  // ours before: the newest bundle is then all there is to go by.
  const later = theirs.met ? expiry(theirs.met) >= expiry(mine.met ?? mine.bundle) : newer;
  return { ...(later ? theirs : mine), history };
}

/** In one transaction: what another tab or a sync changes meanwhile is compared too. */
async function importContact(theirs: Contact, messages: HistoryEntry[]): Promise<void> {
  const v = need();
  const { key } = theirs;
  const keys: Key[] = [
    ["index", "contacts"],
    ["contact", key],
    ["history", key],
  ];
  const { saved, changed } = await transact(keys, (r) => {
    const index = r.read<string[]>("index", "contacts") ?? [];
    let mine: Contact | null = null;
    try {
      mine = r.read<Contact>("contact", key);
    } catch {
      // damaged: replaced
    }
    const next = joined(mine, theirs);
    r.write("index", "contacts", [...index.filter((k) => k !== key), key]);
    r.write("contact", key, next);
    if (messages.length > 0) {
      let kept: HistoryEntry[] = [];
      try {
        kept = r.read<HistoryEntry[]>("history", key) ?? [];
      } catch {
        // damaged: replaced
      }
      r.write("history", key, mergeHistory(kept, messages));
    }
    const at = (c: Contact) => [c.secret, c.name, c.met ?? c.bundle].join();
    return { saved: next, changed: !mine || !index.includes(key) || at(mine) !== at(next) };
  });
  showContact(v, key, saved);
  if (changed) changes.value++;
}

export const isUnlocked = () => vaultState.value === "unlocked" && vault !== null;
