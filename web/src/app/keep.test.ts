import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { FakeIndexedDB } from "../../test/fake-idb";
import { hush, type Identity, loadCore, parseStoredBundle } from "../core/wasm";
import { fromB64u, toB64u, toHex } from "../lib/bytes";
import { exportBackup, importBackup } from "./backup";
import { adapter, type KeptContact, latest, readContact, readIdentity } from "./keep";
import {
  appendHistory,
  type Contact,
  changes,
  contacts,
  createVault,
  ensureIdentity,
  identity,
  initStore,
  loadAll,
  loadHistory,
  lockVault,
  removeContact,
  renewContact,
  type StoredIdentity,
  saveContact,
  unlockVault,
  vaultState,
} from "./store";

const PASS = "a long vault passphrase";
const DAY = 86_400_000;
const real = globalThis.indexedDB;
let idb: FakeIndexedDB;

beforeAll(async () => {
  await loadCore();
});
beforeEach(async () => {
  if (vaultState.value === "unlocked") lockVault();
  idb = new FakeIndexedDB();
  globalThis.indexedDB = idb as unknown as IDBFactory;
  await initStore();
  await createVault(PASS);
});
afterAll(() => {
  if (vaultState.value === "unlocked") lockVault();
  globalThis.indexedDB = real;
});

const secretOf = (n: number) => toB64u(new Uint8Array(32).fill(n));
function contactOf(who: Identity, name: string, at = Date.now(), secret = 1): Contact {
  const b = parseStoredBundle(who.bundle(name, at));
  return {
    id: b.id,
    key: toHex(b.idHash),
    name,
    bundle: toB64u(b.bytes),
    secret: secretOf(secret),
    added: 1,
    history: false,
  };
}
const keptOf = ({ history: _, met, ...c }: Contact): KeptContact => ({
  ...c,
  bundle: met ?? c.bundle,
});
const person = (name: string) => contactOf(hush().Identity.generate(), name);
const at = (c: { key: string }) => `contact/${c.key}`;
const read = async () => new Map(await adapter.read());
const apply = (
  put: [string, unknown][],
  remove: string[] = [],
  expected: Iterable<readonly [string, unknown]> = [],
) => adapter.apply({ put: new Map(put), remove, expected: new Map(expected) });
const failure = async (work: () => unknown) => {
  try {
    await work();
    return "no error";
  } catch (e) {
    return (e as Error).message;
  }
};

test("what is saved holds no message, nor when we last talked", async () => {
  await ensureIdentity("Ana");
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - DAY);
  await saveContact({ ...bob, history: true });
  await appendHistory(bob.key, { id: "1", mine: false, ts: 1, text: "a private text" });
  const before = await read();
  const seen = changes.value;
  expect([...before.keys()].sort()).toEqual([at(bob), "identity"]);
  expect(JSON.stringify([...before])).not.toMatch(/history|private text/);
  // He sends a newer bundle each time we talk: used here, and nothing to send.
  await renewContact(bob.key, toB64u(who.bundle("Bob", Date.now())), "Bob");
  await renewContact(bob.key, toB64u(who.bundle("Bob", Date.now() + 1)), "Bob");
  expect(contacts.value[0]?.bundle).not.toBe(bob.bundle);
  expect(await read()).toEqual(before);
  expect(changes.value).toBe(seen);
}, 30_000);

test("a new vault gets the identifier and the contacts, and is told of them", async () => {
  const me = hush().Identity.generate();
  const bob = person("Bob");
  const kept: [string, unknown][] = [
    ["identity", { seed: toB64u(me.seed()), name: "Ana" }],
    [at(bob), keptOf(bob)],
  ];
  expect(await apply(kept)).toBe(true);
  expect(identity.value?.id).toBe(me.id);
  expect(contacts.value).toEqual([bob]);
  expect(await read()).toEqual(new Map(kept));
  lockVault();
  await unlockVault(PASS);
  expect(identity.value?.id).toBe(me.id);
}, 30_000);

test("another identifier is never mixed with the vault's: nothing is written", async () => {
  await ensureIdentity("Ana");
  const mine = identity.value?.id;
  const bob = person("Bob");
  await saveContact(bob);
  const before = await read();
  const other = { seed: toB64u(hush().Identity.generate().seed()), name: "Eve" };
  const chosen = adapter.merge?.("identity", undefined, before.get("identity"), other);
  expect(chosen).toEqual(other); // so that `apply` is asked, before anything is sent
  const eve = person("Eve");
  const work = () =>
    apply(
      [
        ["identity", other],
        [at(eve), keptOf(eve)],
      ],
      [at(bob)],
      before,
    );
  expect(await failure(work)).toContain("another identifier");
  // Nor is the vault's taken away.
  expect(await failure(() => apply([], ["identity"], before))).toContain("another identifier");
  expect(await read()).toEqual(before);
  expect(identity.value?.id).toBe(mine as string);
}, 30_000);

test("nothing is written over what changed since it was read", async () => {
  const [bob, eve] = [person("Bob"), person("Eve")];
  await saveContact(bob);
  const before = await read();
  await saveContact({ ...bob, secret: secretOf(2) });
  expect(await apply([[at(eve), keptOf(eve)]], [at(bob)], before)).toBe(false);
  expect(contacts.value.map((c) => c.secret)).toEqual([secretOf(2)]);
  // Made here meanwhile.
  expect(await apply([[at(bob), keptOf(bob)]])).toBe(false);
  // And an identifier made here meanwhile is not replaced.
  await ensureIdentity("Ana");
  const me = (await read()).get("identity") as StoredIdentity;
  expect(await apply([["identity", { ...me, name: "Other" }]])).toBe(false);
}, 30_000);

test("removed on another device: gone from here, with the messages kept", async () => {
  const [bob, eve] = [person("Bob"), person("Eve")];
  await saveContact({ ...bob, history: true });
  await saveContact(eve);
  await appendHistory(bob.key, { id: "1", mine: false, ts: 1, text: "hello" });
  expect(await apply([], [at(bob)], await read())).toBe(true);
  expect(contacts.value.map((c) => c.name)).toEqual(["Eve"]);
  expect(await loadHistory(bob.key)).toEqual([]);
}, 30_000);

test("what this device knows of a contact stays when the same meeting comes back", async () => {
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - DAY);
  await saveContact({ ...bob, history: true });
  await renewContact(bob.key, toB64u(who.bundle("Bob", Date.now())), "Bob");
  const [now] = contacts.value as [Contact];
  const kept = { ...keptOf(now), name: "Bobby" };
  expect(await apply([[at(bob), kept]], [], await read())).toBe(true);
  expect(contacts.value).toEqual([{ ...now, name: "Bobby" }]);
  // Met again elsewhere: the new secret goes with its own bundle.
  const again = contactOf(who, "Bob", Date.now() + 1, 3);
  expect(await apply([[at(bob), keptOf(again)]], [], await read())).toBe(true);
  expect(contacts.value).toEqual([{ ...again, history: true }]);
}, 30_000);

test("met again on both devices: the last time wins, on both", () => {
  const who = hush().Identity.generate();
  const [a, b] = [contactOf(who, "Bob", 1e12, 1), contactOf(who, "Bob", 1e12 + 1, 2)].map(keptOf);
  expect(latest(a as KeptContact, b as KeptContact)).toEqual(b as KeptContact);
  expect(latest(b as KeptContact, a as KeptContact)).toEqual(b as KeptContact);
  const c = { ...(a as KeptContact), secret: secretOf(9) };
  expect(latest(a as KeptContact, c)).toEqual(latest(c, a as KeptContact));
});

test("what a storage gives is checked like what anyone sends", async () => {
  const [bob, eve] = [person("Bob"), person("Eve")];
  const good = keptOf(bob);
  expect(readContact(bob.key, good)).toEqual(good);
  expect(readContact(bob.key, { ...good, name: "B\u202eob\n" })?.name).toBe("Bob");
  const cut = fromB64u(bob.bundle);
  cut[cut.length - 1] = (cut.at(-1) as number) ^ 1;
  for (const bad of [
    null,
    "x",
    { ...good, bundle: eve.bundle },
    { ...good, bundle: toB64u(cut) },
    { ...good, secret: toB64u(new Uint8Array(16)) },
    { ...good, secret: undefined },
    { ...good, added: "1" },
  ])
    expect(readContact(bob.key, bad)).toBeNull();
  for (const bad of [null, {}, { seed: "AAAA", name: "x" }]) expect(readIdentity(bad)).toBeNull();
  // One that is refused is not saved, and not said to be removed either.
  expect(
    await apply([
      [at(eve), keptOf(eve)],
      [at(bob), { ...good, secret: "" }],
    ]),
  ).toBe(true);
  expect(contacts.value.map((c) => c.name)).toEqual(["Eve"]);
  expect([adapter.skip?.(at(bob)), adapter.owns?.(at(bob))]).toEqual([true, undefined]);
  expect([adapter.skip?.(at(eve)), adapter.owns?.(at(eve))]).toEqual([false, true]);
}, 30_000);

test("a contact damaged here is not taken for one that was removed", async () => {
  const [bob, eve] = [person("Bob"), person("Eve")];
  await saveContact(eve);
  const stored = () => idb.databases.get("hush") as Map<string, Uint8Array>;
  const before = new Set(stored().keys());
  await saveContact(bob);
  const record = [...stored().keys()].find((k) => !before.has(k)) as string;
  stored().set(record, new Uint8Array(80));
  expect([...(await read()).keys()]).toEqual([at(eve)]);
  expect([adapter.skip?.(at(bob)), adapter.owns?.(at(bob))]).toEqual([true, undefined]);
}, 30_000);

test("locked, or erased in another tab, nothing is read as empty", async () => {
  await saveContact(person("Bob"));
  const stored = idb.databases.get("hush") as Map<string, Uint8Array>;
  const all = new Map(stored);
  stored.clear();
  expect(await failure(read)).toBe("no vault");
  for (const [k, v] of all) stored.set(k, v);
  lockVault();
  expect(await failure(read)).toBe("the vault is locked");
  expect(await failure(() => apply([]))).toBe("the vault is locked");
}, 30_000);

test("each change of who the contacts are is told once", async () => {
  const bob = person("Bob");
  const start = changes.value;
  await ensureIdentity("Ana");
  await saveContact(bob);
  await removeContact(bob.key);
  expect(changes.value - start).toBe(3);
}, 30_000);

const fileOf = async () => new Uint8Array(await (await exportBackup("backup pass")).arrayBuffer());

test("a backup put back is no change for the storage, whatever was heard since", async () => {
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - DAY);
  await saveContact(bob);
  await renewContact(bob.key, toB64u(who.bundle("Bob", Date.now())), "Bob");
  const [now] = contacts.value;
  const before = await read();
  const start = changes.value;
  await importBackup(await fileOf(), "backup pass");
  expect(contacts.value).toEqual([now as Contact]);
  expect(await read()).toEqual(before);
  // A phone's file does not say when they met.
  const { met: _, ...plain } = now as Contact;
  const phone = hush().backupExport(
    "backup pass",
    new TextEncoder().encode(
      JSON.stringify({ v: 1, identity: null, contacts: [plain], history: {} }),
    ),
  );
  await importBackup(phone, "backup pass");
  expect(await read()).toEqual(before);
  expect(changes.value).toBe(start);
}, 30_000);

test("a backup from before a later meeting does not undo it, even if heard from in between", async () => {
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - 3 * DAY);
  await saveContact(bob);
  await renewContact(bob.key, toB64u(who.bundle("Bob", Date.now())), "Bob");
  const file = await fileOf();
  // Met again two days ago on another device, which this one learns now.
  const again = contactOf(who, "Bob", Date.now() - 2 * DAY, 2);
  expect(await apply([[at(bob), keptOf(again)]], [], await read())).toBe(true);
  await importBackup(file, "backup pass");
  expect(contacts.value.map((c) => c.secret)).toEqual([secretOf(2)]);
}, 30_000);

test("a backup says when each was met, so what was heard later does not decide", async () => {
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - 3 * DAY);
  await saveContact(bob);
  const file = await fileOf();
  // Met again a day later, on a device whose clock or bundle is older than what the file holds.
  await removeContact(bob.key);
  await importBackup(file, "backup pass");
  expect(contacts.value).toEqual([bob]); // no trace of it when it says nothing more
  await renewContact(bob.key, toB64u(who.bundle("Bob", Date.now())), "Bob");
  const [renewed] = contacts.value;
  const early = await fileOf();
  // The bundle heard yesterday in the file is newer than the meeting of two days ago.
  const again = contactOf(who, "Bob", Date.now() - 2 * DAY, 2);
  await removeContact(bob.key);
  await saveContact(again);
  await importBackup(early, "backup pass");
  expect(contacts.value.map((c) => c.secret)).toEqual([secretOf(2)]);
  expect(renewed?.met).toBe(bob.bundle);
  // And the other way: a meeting later than ours comes in, whatever we heard since.
  const later = await fileOf();
  await removeContact(bob.key);
  await saveContact(bob);
  await renewContact(bob.key, toB64u(who.bundle("Bob", Date.now() + 1)), "Bob");
  await importBackup(later, "backup pass");
  expect(contacts.value.map((c) => c.secret)).toEqual([secretOf(2)]);
}, 60_000);

test("what another tab saves while a backup comes in is not undone", async () => {
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - 3 * DAY);
  await saveContact(bob);
  const file = await fileOf();
  const again = contactOf(who, "Bob", Date.now(), 2);
  const importing = importBackup(file, "backup pass");
  await Promise.all([importing, saveContact(again)]);
  const kept = (await read()).get(at(bob)) as KeptContact;
  expect(kept.secret).toBe(secretOf(2));
}, 30_000);

test("locked, or a contact removed, while the list is read: neither comes back", async () => {
  const [bob, eve] = [person("Bob"), person("Eve")];
  await saveContact(bob);
  await saveContact(eve);
  const reading = loadAll();
  await removeContact(bob.key);
  await reading;
  expect(contacts.value.map((c) => c.name)).toEqual(["Eve"]);
  for (const wait of [0, 2, 4, 6]) {
    const again = failure(loadAll);
    const saving = failure(fileOf);
    await Bun.sleep(wait);
    lockVault();
    const outcomes = await Promise.all([again, saving]);
    if (wait === 0) expect(outcomes).toEqual(["vault locked", "vault locked"]);
    expect([contacts.value, identity.value]).toEqual([[], null]);
    await unlockVault(PASS);
  }
}, 60_000);

test("a contact written just before the vault locks was not refused", async () => {
  const bob = person("Bob");
  const stored = () => idb.databases.get("hush") as Map<string, Uint8Array>;
  const { size } = stored();
  const applying = apply([[at(bob), keptOf(bob)]]);
  while (stored().size === size) await Bun.sleep(0);
  lockVault();
  expect(await applying).toBe(true);
  expect(contacts.value).toEqual([]);
}, 30_000);

test("a backup file goes back in as it was", async () => {
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - DAY);
  await saveContact(bob);
  await renewContact(bob.key, toB64u(who.bundle("Bob", Date.now())), "Bob");
  expect(contacts.value[0]?.met).toBe(bob.bundle);
  const file = new Uint8Array(await (await exportBackup("backup pass")).arrayBuffer());
  lockVault();
  idb.databases.clear();
  await initStore();
  await createVault(PASS);
  await importBackup(file, "backup pass");
  expect(contacts.value.map((c) => c.name)).toEqual(["Bob"]);
}, 30_000);
