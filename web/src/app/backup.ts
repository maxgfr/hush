/**
 * Backup files: what the vault (./store.ts) holds, under a passphrase of their own, and back. Loaded
 * with the screens that offer them.
 */
import { coreError, hush, normalizePassphrase, parseStoredBundle } from "../core/wasm";
import { fromB64u, fromUtf8, toHex, utf8 } from "../lib/bytes";
import { cleanName } from "./protocol";
import {
  adoptIdentity,
  type Contact,
  changes,
  fileProblem,
  type HistoryEntry,
  type Key,
  loadAll,
  loadHistory,
  MAX_HISTORY,
  need,
  readRecord,
  type StoredIdentity,
  showContact,
  storedContacts,
  transact,
} from "./store";

/** What a backup file contains (`hush backup rekey` writes the same). */
export interface Snapshot {
  v: 1;
  identity: StoredIdentity | null;
  contacts: Contact[];
  history: Record<string, HistoryEntry[]>;
}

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
