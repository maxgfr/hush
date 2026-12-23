/**
 * The vault: the only thing hush ever writes to disk, and only if the user
 * creates one. IndexedDB holds the vault header (the data key wrapped by
 * Argon2id(passphrase)) and records sealed by the core, under opaque HMAC
 * keys. Without the passphrase it is noise, even to other pages of the same
 * origin (github.io serves several sites from one origin).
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
import { fromB64u, fromUtf8, toB64u, toHex, utf8 } from "../lib/bytes";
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
}

export interface HistoryEntry {
  id: string;
  mine: boolean;
  ts: number;
  text: string;
  expiresAt?: number;
}

/** What a backup file contains (also written by `hush backup export`). */
export interface Snapshot {
  v: 1;
  identity: { seed: string; name: string } | null;
  contacts: Contact[];
  history: Record<string, HistoryEntry[]>;
}

export type VaultState = "loading" | "none" | "locked" | "unlocked";

export const vaultState = signal<VaultState>("loading");
export const identity = signal<Identity | null>(null);
export const contacts = signal<Contact[]>([]);

const DB = "hush";
const STORE = "kv";
const HEADER = "vault-header";
const MAX_HISTORY = 2000;

let vault: Vault | null = null;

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
const putRaw = (k: string, v: Uint8Array) => tx("readwrite", (s) => s.put(v, k));
const delRaw = (k: string) => tx("readwrite", (s) => s.delete(k));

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

async function writeRecord(kind: string, id: string, value: unknown): Promise<void> {
  const v = need();
  await putRaw(`r:${v.index(kind, id)}`, v.seal(kind, id, utf8(JSON.stringify(value))));
}

/**
 * Changes a record in one transaction, so two changes at once (messages arriving together, another
 * tab of hush) never undo each other.
 */
async function updateRecord<T>(
  kind: string,
  id: string,
  change: (old: T | null) => T,
): Promise<void> {
  const v = need();
  const key = `r:${v.index(kind, id)}`;
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const t = d.transaction(STORE, "readwrite");
    const s = t.objectStore(STORE);
    const get = s.get(key) as IDBRequest<Uint8Array | undefined>;
    let failure: unknown = null;
    get.onsuccess = () => {
      try {
        const old = get.result ? (JSON.parse(fromUtf8(v.open(kind, id, get.result))) as T) : null;
        s.put(v.seal(kind, id, utf8(JSON.stringify(change(old)))), key);
      } catch (e) {
        failure = e;
        t.abort();
      }
    };
    t.oncomplete = () => resolve();
    t.onabort = () => reject(failure ?? t.error);
  }).finally(() => d.close());
}

async function deleteRecord(kind: string, id: string): Promise<void> {
  await delRaw(`r:${need().index(kind, id)}`);
}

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

async function loadAll(): Promise<void> {
  const me = await readRecord<{ seed: string; name: string }>("identity", "me");
  identity.value = me ? hush().Identity.fromSeed(fromB64u(me.seed)) : null;
  const keys = (await readRecord<string[]>("index", "contacts")) ?? [];
  const list: Contact[] = [];
  for (const k of keys) {
    // One damaged record must not hide the other contacts.
    const c = await readRecord<Contact>("contact", k).catch(() => null);
    if (c) list.push(c);
  }
  contacts.value = list;
  void navigator.storage?.persist?.().catch(() => false);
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
  await writeRecord("index", "contacts", []);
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
  } catch (e) {
    throw coreError(e) === "Decrypt" ? e : new Error("damaged");
  }
  try {
    await loadAll();
  } catch {
    lockVault();
    throw new Error("damaged");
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

export async function eraseVault(): Promise<void> {
  lockVault();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(DB);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
  vaultState.value = "none";
}

export async function changePassphrase(passphrase: string): Promise<void> {
  await putRaw(HEADER, need().rewrap(normalizePassphrase(passphrase)));
}

// ------------------------------------------------------------------------------------------
// Identity and contacts

export async function ensureIdentity(name: string): Promise<Identity> {
  if (identity.value) return identity.value;
  const id = hush().Identity.generate();
  await writeRecord("identity", "me", { seed: toB64u(id.seed()), name });
  identity.value = id;
  return id;
}

export async function saveContact(c: Contact): Promise<void> {
  await writeRecord("contact", c.key, c);
  // From the stored index, not this tab's list: another tab may have added contacts since.
  await updateRecord<string[]>("index", "contacts", (old) => [
    ...(old ?? []).filter((k) => k !== c.key),
    c.key,
  ]);
  contacts.value = [...contacts.value.filter((x) => x.key !== c.key), c];
}

export async function removeContact(key: string): Promise<void> {
  await deleteRecord("contact", key);
  await deleteRecord("history", key);
  await updateRecord<string[]>("index", "contacts", (old) => (old ?? []).filter((k) => k !== key));
  contacts.value = contacts.value.filter((x) => x.key !== key);
}

function current(list: HistoryEntry[] | null): HistoryEntry[] {
  const now = Date.now();
  return (list ?? []).filter((e) => !e.expiresAt || e.expiresAt > now);
}

export async function loadHistory(key: string): Promise<HistoryEntry[]> {
  return current(await readRecord<HistoryEntry[]>("history", key));
}

export async function appendHistory(key: string, entry: HistoryEntry): Promise<void> {
  await updateRecord<HistoryEntry[]>("history", key, (old) => {
    const list = current(old);
    // Ids are chosen by their sender: one already kept (a peer reusing ours) is not added again.
    return list.some((e) => e.id === entry.id) ? list : [...list, entry].slice(-MAX_HISTORY);
  });
}

/** Forgets a message of ours (`mine`) or of the contact's, never the other side's same id. */
export async function removeHistory(key: string, id: string, mine: boolean): Promise<void> {
  await updateRecord<HistoryEntry[]>("history", key, (old) =>
    current(old).filter((e) => !(e.id === id && e.mine === mine)),
  );
}

export async function clearHistory(key: string): Promise<void> {
  await deleteRecord("history", key);
}

// ------------------------------------------------------------------------------------------
// Backups

export async function snapshot(): Promise<Snapshot> {
  const me = await readRecord<{ seed: string; name: string }>("identity", "me");
  const history: Record<string, HistoryEntry[]> = {};
  for (const c of contacts.value) {
    const h = await loadHistory(c.key);
    if (h.length) history[c.key] = h;
  }
  return { v: 1, identity: me, contacts: contacts.value, history };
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
    if (identity.value) {
      otherIdentity = theirs.id !== identity.value.id;
      theirs.free();
    } else {
      await writeRecord("identity", "me", snap.identity);
      identity.value = theirs;
    }
  }
  let n = 0;
  for (const c of snap.contacts) {
    const mine = contacts.value.find((x) => x.key === c?.key);
    let older = false;
    try {
      // Re-verify every bundle: a backup is untrusted input like any other.
      const b = parseStoredBundle(fromB64u(c.bundle));
      // A contact met again since the backup has a newer bundle, and a newer secret with it.
      older = !!mine && parseStoredBundle(fromB64u(mine.bundle)).expiresMs > b.expiresMs;
      if (b.id !== c.id || toHex(b.idHash) !== c.key || fromB64u(c.secret).length !== 32) continue;
    } catch {
      continue;
    }
    const history = c.history === true || mine?.history === true;
    await saveContact(
      mine && older
        ? { ...mine, history }
        : { ...c, name: cleanName(String(c.name ?? "")), history },
    );
    const h = snap.history[c.key];
    if (Array.isArray(h))
      await updateRecord<HistoryEntry[]>("history", c.key, (old) => mergeHistory(old ?? [], h));
    n++;
  }
  return { contacts: n, otherIdentity };
}

export const isUnlocked = () => vaultState.value === "unlocked" && vault !== null;
