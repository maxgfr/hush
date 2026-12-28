/**
 * The identifier and the contacts on a storage of the user's own (GitHub, GitLab, Codeberg, S3,
 * WebDAV, a folder), with localkeep, which seals them with pqbox under a key made on the device: the
 * setup code. Only while the vault is open.
 *
 * Never the messages, nor whether a contact's are kept: a storage with a history would hold them for
 * good. Nor that we talked to someone: see `Contact.met`.
 *
 * What localkeep stores in this browser is sealed under a key kept in the vault.
 */
import { type Adapter, createKeep, type Keep, KeepError } from "localkeep";
import { hush, parseStoredBundle } from "../core/wasm";
import { fromB64u, randomBytes, toB64u, toHex } from "../lib/bytes";
import { t } from "../ui/i18n-keep";
import { show, sync } from "./keep-switch";
import { cleanName } from "./protocol";
import {
  type Contact,
  isUnlocked,
  type Key,
  loadAll,
  type Records,
  type StoredIdentity,
  transact,
} from "./store";

export { mountPanel } from "localkeep/panel";

const IDENTITY = "identity";
const CONTACT = "contact/";
const INDEX: Key = ["index", "contacts"];
const ME: Key = ["identity", "me"];
const AT_REST: Key = ["sync", "key"];

/** A contact as it is saved: the same on every device, whenever each of them last talked to it. */
export type KeptContact = Pick<Contact, "id" | "key" | "name" | "bundle" | "secret" | "added">;

const kept = (c: Contact): KeptContact => ({
  id: c.id,
  key: c.key,
  name: cleanName(c.name),
  bundle: c.met ?? c.bundle,
  secret: c.secret,
  added: c.added,
});
const keptIdentity = ({ seed, name }: StoredIdentity): StoredIdentity => ({ seed, name });
const text = (v: unknown) => JSON.stringify(v);

const isText = (v: unknown): v is string => typeof v === "string";
const isKey = (v: unknown): v is string =>
  isText(v) && fromB64u(v).length === 32 && toB64u(fromB64u(v)) === v;

/** The contact a storage gave as `key`, or null: untrusted input like any other. */
export function readContact(key: string, value: unknown): KeptContact | null {
  const c = value as Partial<KeptContact> | null;
  try {
    if (!c || !isText(c.bundle) || !isKey(c.secret) || !Number.isFinite(c.added)) return null;
    const b = parseStoredBundle(fromB64u(c.bundle));
    if (toHex(b.idHash) !== key || toB64u(b.bytes) !== c.bundle) return null;
    return {
      id: b.id,
      key,
      name: cleanName(isText(c.name) ? c.name : ""),
      bundle: c.bundle,
      secret: c.secret,
      added: c.added as number,
    };
  } catch {
    return null;
  }
}

/** The identity a storage gave, or null. */
export function readIdentity(value: unknown): StoredIdentity | null {
  const me = value as Partial<StoredIdentity> | null;
  try {
    if (!me || !isKey(me.seed)) return null;
    hush().Identity.fromSeed(fromB64u(me.seed)).free();
    return { seed: me.seed, name: cleanName(isText(me.name) ? me.name : "") };
  } catch {
    return null;
  }
}

/** Saved again on both devices: as they were last met, since the other side holds that secret. */
export function latest(mine: KeptContact, theirs: KeptContact): KeptContact {
  const at = (c: KeptContact) => {
    try {
      return parseStoredBundle(fromB64u(c.bundle)).expiresMs;
    } catch {
      return 0;
    }
  };
  const [a, b] = [at(mine), at(theirs)];
  // The same choice on both.
  if (a === b) return mine.secret > theirs.secret ? mine : theirs;
  return a > b ? mine : theirs;
}

/** Locked: no contact is shown then, which would mean that the user removed them all. */
function mustHold(): void {
  if (!isUnlocked()) throw new KeepError("stopped", "the vault is locked");
}

/**
 * What came and cannot be used, or is damaged here: neither saved nor taken for removed. For one sync,
 * the next one looks again.
 */
const refused = new Set<string>();

/** The contact of `key` in the vault, null when there is none; one that is damaged throws. */
const stored = (r: Records, key: string) => r.read<Contact>("contact", key);

export const adapter: Adapter = {
  app: "hush",
  schema: 1,
  atomic: true,
  owns: (key) => (refused.has(key) ? undefined : key === IDENTITY || key.startsWith(CONTACT)),
  skip: (key) => refused.has(key),
  label: (key, value) => (key === IDENTITY ? t("keepIdentity") : (value as KeptContact).name),
  // Two identifiers: theirs, which `apply` then refuses. Nothing is sent before it accepted.
  merge: (key, _base, mine, theirs) =>
    key === IDENTITY
      ? theirs
      : latest(
          mine as KeptContact,
          readContact(key.slice(CONTACT.length), theirs) ?? (mine as KeptContact),
        ),

  async read() {
    mustHold();
    const keys = await transact([INDEX], (r) => r.read<string[]>(...INDEX));
    // Every vault has one: without it, this is not the vault that was opened.
    if (!keys) throw new KeepError("stopped", "no vault");
    return transact([ME, ...keys.map((k): Key => ["contact", k])], (r) => {
      const all = new Map<string, unknown>();
      const me = r.read<StoredIdentity>(...ME);
      if (me) all.set(IDENTITY, keptIdentity(me));
      for (const k of keys) {
        try {
          const c = stored(r, k);
          if (c) all.set(CONTACT + k, kept(c));
        } catch {
          refused.add(CONTACT + k);
        }
      }
      return all;
    });
  },

  async apply({ put, remove, expected, signal }) {
    mustHold();
    if (remove.includes(IDENTITY)) throw new KeepError("data", t("keepOther"));
    const me = put.has(IDENTITY) ? readIdentity(put.get(IDENTITY)) : null;
    if (put.has(IDENTITY) && !me) throw new KeepError("data", t("keepIdentity"));
    const next = new Map<string, KeptContact | null>();
    for (const key of remove) next.set(key.slice(CONTACT.length), null);
    for (const [key, value] of put) {
      if (key === IDENTITY) continue;
      const c = key.startsWith(CONTACT) ? readContact(key.slice(CONTACT.length), value) : null;
      if (c) next.set(c.key, c);
      else refused.add(key);
    }
    if (signal?.aborted) throw new KeepError("stopped");

    const keys: Key[] = [INDEX, ME, ...[...next.keys()].map((k): Key => ["contact", k])];
    const done = await transact(keys, (r) => {
      const mine = r.read<StoredIdentity>(...ME);
      if (me) {
        // Never two identifiers in one vault: its contacts know the one they met.
        if (mine && mine.seed !== me.seed) throw new KeepError("data", t("keepOther"));
        if (text(mine && keptIdentity(mine)) !== text(expected.get(IDENTITY) ?? null)) return false;
      }
      const before = new Map<string, Contact | null>();
      for (const key of next.keys()) {
        const c = stored(r, key);
        before.set(key, c);
        const was = expected.get(CONTACT + key) as KeptContact | undefined;
        if (text(c && kept(c)) !== text(was ?? null)) return false;
      }
      if (me) r.write(...ME, me);
      const index = new Set(r.read<string[]>(...INDEX) ?? []);
      for (const [key, c] of next) {
        if (!c) {
          index.delete(key);
          r.remove("contact", key);
          r.remove("history", key);
          continue;
        }
        const old = before.get(key);
        index.add(key);
        // Met the same time: what this device heard from it since is newer.
        const newer = old && old.secret === c.secret && old.met && kept(old).bundle === c.bundle;
        r.write("contact", key, {
          ...c,
          ...(newer ? { bundle: old.bundle, met: old.met } : {}),
          history: old?.history ?? false,
        } satisfies Contact);
      }
      r.write(...INDEX, [...index]);
      return true;
    });
    // Written: what is shown may still be locked away meanwhile, which refuses nothing.
    if (done) await loadAll().catch(() => {});
    return done;
  },
};

/** Erases what localkeep keeps here, without its key: it need not be read. */
async function forgetAll(): Promise<void> {
  const made = createKeep({ adapter });
  await made.forget();
  await made.close();
}

async function makeKeep(): Promise<Keep> {
  mustHold();
  let key = await transact([AT_REST], (r) => r.read<string>(...AT_REST));
  if (!key) {
    // Lost with a former vault: so is what it sealed. Forgotten, then set up again.
    await forgetAll();
    mustHold();
    const made = toB64u(randomBytes(32));
    key = await transact([AT_REST], (r) => {
      const other = r.read<string>(...AT_REST); // made in another tab meanwhile
      if (!other) r.write(...AT_REST, made);
      return other ?? made;
    });
  }
  const raw = fromB64u(key);
  // localkeep takes this one as the browser's own; pqbox seals all that leaves.
  const atRest = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  raw.fill(0);
  mustHold();
  const keep = createKeep({
    adapter,
    atRest,
    // Each return to the vault would be seen by the storage.
    quiet: true,
    onApplied: () => void show(),
  });
  keep.subscribe(({ syncing }) => {
    if (!syncing) refused.clear();
  });
  return keep;
}

let current: Promise<Keep> | undefined;

/** One per tab, while the vault is open in it; rejects otherwise. */
export function getKeep(): Promise<Keep> {
  if (current) return current;
  const making = makeKeep().catch((err: unknown) => {
    if (current === making) current = undefined;
    throw err;
  });
  current = making;
  return making;
}

export async function closeKeep(): Promise<void> {
  const closing = current;
  current = undefined;
  await (await closing?.catch(() => undefined))?.close({ now: true });
}

/** What ./keep-switch.ts needs of it, whether the vault is open or not. */
export const keep = {
  changed(): void {
    // This part may have been looked at, and nothing set up.
    if (!current && !sync.isSetUp()) return;
    getKeep()
      .then((made) => made.changed())
      .catch(() => {}); // sent after the next change, and said in the contacts screen
  },
  async forget(): Promise<void> {
    // The one of this vault only: another may be opened while the rest waits for its turn.
    await closeKeep();
    await forgetAll();
  },
};
