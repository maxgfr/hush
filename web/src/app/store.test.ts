import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FakeIndexedDB } from "../../test/fake-idb";
import { type BundleInfo, hush, type Identity, loadCore, parseStoredBundle } from "../core/wasm";
import { toB64u, toHex, utf8 } from "../lib/bytes";
import { exportBackup, importBackup } from "./backup";
import {
  appendHistory,
  type Contact,
  changePassphrase,
  contacts,
  createVault,
  ensureIdentity,
  eraseVault,
  type HistoryEntry,
  identity,
  initStore,
  loadHistory,
  lockVault,
  removeContact,
  renewContact,
  saveContact,
  setHistory,
  unlockVault,
  vaultState,
} from "./store";

const PASS = "a long vault passphrase";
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
});
afterAll(() => {
  if (vaultState.value === "unlocked") lockVault();
  globalThis.indexedDB = real;
});

const stored = () => idb.databases.get("hush") as Map<string, Uint8Array>;
const header = () => stored().get("vault-header") as Uint8Array;

function contactOf(who: Identity, name: string, now = Date.now(), over: Partial<Contact> = {}) {
  const b: BundleInfo = parseStoredBundle(who.bundle(name, now));
  return {
    id: b.id,
    key: toHex(b.idHash),
    name,
    bundle: toB64u(b.bytes),
    secret: toB64u(new Uint8Array(32).fill(1)),
    added: 1,
    history: true,
    ...over,
  } satisfies Contact;
}
const person = (name: string) => contactOf(hush().Identity.generate(), name);
const entry = (id: string, ts = 1): HistoryEntry => ({ id, mine: false, ts, text: `text ${id}` });
const failure = (p: Promise<unknown>) =>
  p.then(
    () => "no error",
    (e: Error) => e.message,
  );

describe("the vault keeps what was saved", () => {
  test("creating a vault never replaces one this tab had not seen", async () => {
    await createVault(PASS);
    await saveContact(person("Bob"));
    const before = header();
    // Another tab, opened before the vault existed, still offers to create one.
    lockVault();
    vaultState.value = "none";
    expect(await failure(createVault("another passphrase"))).toBe("VaultExists");
    expect(header()).toEqual(before);
    expect(vaultState.peek()).toBe("locked");
    await unlockVault(PASS);
    expect(contacts.value.map((c) => c.name)).toEqual(["Bob"]);
  }, 30_000);

  test("messages arriving together are all kept", async () => {
    await createVault(PASS);
    const bob = person("Bob");
    await saveContact(bob);
    const ids = Array.from({ length: 8 }, (_, i) => `message-${i}`);
    await Promise.all(ids.map((id, i) => appendHistory(bob.key, entry(id, i))));
    expect((await loadHistory(bob.key)).map((e) => e.id).sort()).toEqual(ids);
  }, 30_000);

  test("a contact added in another tab survives a change made here", async () => {
    await createVault(PASS);
    const [bob, eve, zoe] = [person("Bob"), person("Eve"), person("Zoe")];
    await saveContact(bob);
    await saveContact(eve);
    contacts.value = []; // this tab was opened before those two were added
    await saveContact(zoe);
    await removeContact(eve.key);
    lockVault();
    await unlockVault(PASS);
    expect(contacts.value.map((c) => c.name)).toEqual(["Bob", "Zoe"]);
  }, 30_000);

  test("one damaged contact does not hide the others", async () => {
    await createVault(PASS);
    const before = new Set(stored().keys());
    await saveContact(person("Bob"));
    const bob = [...stored().keys()].find((k) => !before.has(k)) as string;
    await saveContact(person("Eve"));
    stored().set(bob, new Uint8Array(100));
    lockVault();
    await unlockVault(PASS);
    expect(vaultState.value).toBe("unlocked");
    expect(contacts.value.map((c) => c.name)).toEqual(["Eve"]);
  }, 30_000);

  test("a full storage is an error, not a contact that disappears later", async () => {
    await createVault(PASS);
    idb.full = true;
    expect(await failure(saveContact(person("Bob")))).toBe("full");
    expect(contacts.value).toEqual([]);
  }, 30_000);
});

/** A backup file holding `who` as its identifier, and nothing else. */
const backupOf = (who: Identity) =>
  hush().backupExport(
    "backup",
    utf8(
      JSON.stringify({
        v: 1,
        identity: { seed: toB64u(who.seed()), name: "" },
        contacts: [],
        history: {},
      }),
    ),
  );

describe("one identifier per vault, whatever the tab", () => {
  test("a tab opened before the identifier existed takes it, and never replaces it", async () => {
    await createVault(PASS);
    const first = (await ensureIdentity("Ana")).id;
    identity.value = null; // another tab, unlocked before that
    expect((await ensureIdentity("Ana")).id).toBe(first);
    lockVault();
    await unlockVault(PASS);
    expect(identity.peek()?.id).toBe(first);
  }, 30_000);

  test("asked for twice at once, it is made once", async () => {
    await createVault(PASS);
    const [a, b] = await Promise.all([ensureIdentity("Ana"), ensureIdentity("Ana")]);
    const made = a.id;
    expect(b.id).toBe(made);
    lockVault();
    await unlockVault(PASS);
    expect(identity.peek()?.id).toBe(made);
  }, 30_000);

  test("a backup does not replace the identifier another tab made", async () => {
    await createVault(PASS);
    const first = (await ensureIdentity("Ana")).id;
    identity.value = null;
    const file = backupOf(hush().Identity.generate());
    expect(await importBackup(file, "backup")).toEqual({ contacts: 0, otherIdentity: true });
    expect(identity.peek()?.id).toBe(first);
    lockVault();
    await unlockVault(PASS);
    expect(identity.peek()?.id).toBe(first);
  }, 30_000);
});

describe("a history turned off stays off", () => {
  test("a tab that still shows it on keeps nothing more, and turns it off", async () => {
    await createVault(PASS);
    const bob = person("Bob");
    await saveContact(bob);
    await appendHistory(bob.key, entry("before"));
    const seen = contacts.value; // what another tab shows
    await setHistory(bob.key, false);
    expect(await loadHistory(bob.key)).toEqual([]);

    contacts.value = seen;
    await appendHistory(bob.key, entry("after"));
    expect(await loadHistory(bob.key)).toEqual([]);
    expect(contacts.value.map((c) => c.history)).toEqual([false]);
  }, 30_000);

  test("a new bundle or name saved from that tab does not turn it on again", async () => {
    await createVault(PASS);
    const bob = person("Bob");
    await saveContact(bob);
    const seen = contacts.value;
    await setHistory(bob.key, false);
    contacts.value = seen;
    await saveContact({ ...bob, name: "Bobby" });
    expect(contacts.value).toEqual([{ ...bob, name: "Bobby", history: false }]);
    lockVault();
    await unlockVault(PASS);
    expect(contacts.value).toEqual([{ ...bob, name: "Bobby", history: false }]);
  }, 30_000);

  test("nothing is written for a contact another tab removed", async () => {
    await createVault(PASS);
    const bob = person("Bob");
    await saveContact(bob);
    const seen = contacts.value;
    await removeContact(bob.key);
    contacts.value = seen;
    const before = stored().size;
    await appendHistory(bob.key, entry("late"));
    expect(stored().size).toBe(before);
  }, 30_000);
});

describe("erasing the vault", () => {
  test("nothing of it is left, even while another tab holds the database open", async () => {
    await createVault(PASS);
    await saveContact(person("Bob"));
    idb.held = true;
    await eraseVault();
    expect(vaultState.value).toBe("none");
    expect(stored()?.size ?? 0).toBe(0);
    await initStore();
    expect(vaultState.value).toBe("none");
  }, 30_000);

  test("a browser that refuses is reported, and the vault is still there", async () => {
    await createVault(PASS);
    await saveContact(person("Bob"));
    idb.refuses = true;
    expect(await failure(eraseVault())).toBe("refused");
    expect(vaultState.value).toBe("unlocked");
    expect(contacts.value.map((c) => c.name)).toEqual(["Bob"]);
    idb.refuses = false;
    await eraseVault();
    expect(vaultState.value).toBe("none");
  }, 30_000);

  test("a vault that is gone already is erased; one that took its place is not", async () => {
    await createVault(PASS);
    await saveContact(person("Bob"));
    stored().clear(); // with the site's data
    await eraseVault();
    expect([vaultState.value, contacts.value]).toEqual(["none", []]);

    await createVault(PASS);
    const old = new Map(stored());
    lockVault();
    await eraseVault();
    await createVault(PASS);
    const other = new Map(stored());
    lockVault();
    idb.databases.set("hush", old);
    await initStore();
    await unlockVault(PASS);
    idb.databases.set("hush", new Map(other)); // another tab
    expect(await failure(eraseVault())).toBe("no vault");
    expect([vaultState.value, contacts.value]).toEqual(["locked", []]);
    expect(stored()).toEqual(other);
  }, 60_000);

  test("a tab still unlocked writes nothing back", async () => {
    await createVault(PASS);
    await saveContact(person("Bob"));
    idb.held = true;
    stored().clear(); // erased in another tab
    expect(await failure(saveContact(person("Eve")))).toBe("no vault");
    expect(stored().size).toBe(0);
  }, 30_000);

  test("a tab still unlocked saves nothing in the vault that replaced its own", async () => {
    await createVault(PASS);
    await saveContact(person("Bob"));
    // Another tab erased it, and made a new one.
    const old = new Map(stored());
    lockVault();
    stored().clear();
    await createVault("another passphrase");
    const next = new Map(stored());
    lockVault();
    idb.databases.set("hush", old);
    await unlockVault(PASS);
    idb.databases.set("hush", new Map(next));

    // It could never be read again: better said than lost.
    expect(await failure(saveContact(person("Eve")))).toBe("no vault");
    // Nor may it be erased from here, or locked with another passphrase.
    expect(await failure(changePassphrase("a third passphrase"))).toBe("no vault");
    expect(contacts.value.map((c) => c.name)).toEqual(["Bob"]);
    expect(await failure(eraseVault())).toBe("no vault");
    expect([vaultState.value, contacts.value]).toEqual(["locked", []]); // the new one's
    expect(stored()).toEqual(next);
  }, 30_000);
});

describe("the vault goes away while something is under way", () => {
  test("what ends after it was locked shows nothing", async () => {
    await createVault(PASS);
    const who = hush().Identity.generate();
    const bob = contactOf(who, "Bob");
    await saveContact(bob);
    const file = new Uint8Array(await (await exportBackup("backup")).arrayBuffer());
    const works = [
      () => saveContact(person("Eve")),
      () => renewContact(bob.key, toB64u(who.bundle("Bob", Date.now() + 1)), "Bob"),
      () => importBackup(file, "backup"),
      () => ensureIdentity("Ana"),
    ];
    for (const work of works)
      for (const wait of [0, 2, 4, 6]) {
        const working = failure(work());
        await Bun.sleep(wait);
        lockVault();
        await working;
        expect([contacts.value, identity.value]).toEqual([[], null]);
        await unlockVault(PASS);
      }
  }, 120_000);

  test("a contact whose saving ends after the lock is there at the next unlock", async () => {
    await createVault(PASS);
    const eve = person("Eve");
    const { size } = stored();
    const saving = saveContact(eve);
    while (stored().size === size) await Bun.sleep(0);
    lockVault();
    await saving;
    expect(contacts.value).toEqual([]);
    await unlockVault(PASS);
    expect(contacts.value).toEqual([eve]);
  }, 30_000);

  test("erased in another tab while it opens here, it does not open", async () => {
    for (const wait of [0, 1, 2, 3, 5]) {
      await createVault(PASS);
      await saveContact(person("Bob"));
      lockVault();
      const opening = failure(unlockVault(PASS));
      await Bun.sleep(wait);
      const tab = idb.open("hush").result as { transaction: IDBDatabase["transaction"] };
      const erasing = tab.transaction("kv", "readwrite");
      erasing.objectStore("kv").clear();
      await new Promise((done) => {
        erasing.oncomplete = done;
      });
      const outcome = await opening;
      if (wait === 0) expect(outcome).toBe("no vault");
      // Opened just before that: the other tab says it, and this one locks (./keep-switch.ts).
      if (outcome === "no error") lockVault();
      else expect([vaultState.value, contacts.value]).toEqual(["none", []]);
      await initStore();
    }
  }, 60_000);
});

describe("why a vault does not open", () => {
  test("a wrong passphrase, another version and damage are told apart", async () => {
    await createVault(PASS);
    lockVault();
    const good = header();
    expect(await failure(unlockVault("wrong passphrase"))).toBe("Decrypt");
    stored().set(
      "vault-header",
      good.map((b, i) => (i === 6 ? 9 : b)),
    );
    expect(await failure(unlockVault(PASS))).toBe("version");
    stored().set("vault-header", good.slice(0, 60));
    expect(await failure(unlockVault(PASS))).toBe("damaged");
    expect(vaultState.value).toBe("locked");
  }, 30_000);
});

describe("backups", () => {
  test("a wrong passphrase, another version, a cut and a foreign file are told apart", async () => {
    await createVault(PASS);
    await saveContact(person("Bob"));
    const file = new Uint8Array(await (await exportBackup("backup")).arrayBuffer());
    expect(await failure(importBackup(file, "wrong"))).toBe("Decrypt");
    expect(
      await failure(
        importBackup(
          file.map((b, i) => (i === 6 ? 9 : b)),
          "backup",
        ),
      ),
    ).toBe("version");
    expect(await failure(importBackup(file.slice(0, -100), "backup"))).toBe("damaged");
    expect(await failure(importBackup(utf8("just a text file"), "backup"))).toBe("damaged");
    const later = hush().backupExport("backup", utf8('{"v":2,"people":[]}'));
    expect(await failure(importBackup(later, "backup"))).toBe("version");
  }, 30_000);

  test("backups of every size are recognised", async () => {
    await createVault(PASS);
    for (const size of [0, 251, 252, 253, 1000, 5000]) {
      const file = hush().backupExport("backup", utf8(JSON.stringify("x".repeat(size))));
      // Opened, then refused for what it holds: not for its length.
      expect(await failure(importBackup(file.slice(0, -1), "wrong"))).toBe("damaged");
      expect(await failure(importBackup(file, "wrong"))).toBe("Decrypt");
    }
  }, 60_000);

  test("an old backup adds what is missing and undoes nothing", async () => {
    const day = 86_400_000;
    const who = hush().Identity.generate();
    await createVault(PASS);
    const old = contactOf(who, "Bob", Date.now() - 3 * day);
    await saveContact(old);
    await appendHistory(old.key, entry("first", 1));
    const file = new Uint8Array(await (await exportBackup("backup")).arrayBuffer());

    // Since then: met again (a newer secret), another message, and an identifier was made.
    const met = contactOf(who, "Bobby", Date.now(), {
      secret: toB64u(new Uint8Array(32).fill(2)),
    });
    await saveContact(met);
    await appendHistory(old.key, entry("second", 2));
    await importBackup(file, "backup");
    expect(contacts.value).toEqual([met]);
    expect((await loadHistory(old.key)).map((e) => e.id)).toEqual(["first", "second"]);

    // On an empty vault, everything comes back.
    await eraseVault();
    await createVault(PASS);
    await importBackup(file, "backup");
    expect(contacts.value).toEqual([old]);
    expect((await loadHistory(old.key)).map((e) => e.id)).toEqual(["first"]);
  }, 60_000);

  test("a backup holds what another tab added, and not what it removed", async () => {
    await createVault(PASS);
    const [bob, eve] = [person("Bob"), person("Eve")];
    await saveContact(bob);
    const before = contacts.value;
    await saveContact(eve);
    await appendHistory(eve.key, entry("hello"));
    await removeContact(bob.key);
    contacts.value = before; // this tab was opened before those changes
    const file = new Uint8Array(await (await exportBackup("backup")).arrayBuffer());

    await eraseVault();
    await createVault(PASS);
    await importBackup(file, "backup");
    expect(contacts.value.map((c) => c.name)).toEqual(["Eve"]);
    expect((await loadHistory(eve.key)).map((e) => e.id)).toEqual(["hello"]);
  }, 60_000);

  test("an old backup undoes nothing that another tab saved", async () => {
    const who = hush().Identity.generate();
    await createVault(PASS);
    await saveContact(contactOf(who, "Bob", Date.now() - 3 * 86_400_000));
    const file = new Uint8Array(await (await exportBackup("backup")).arrayBuffer());
    const met = contactOf(who, "Bobby");
    await saveContact(met);
    contacts.value = []; // this tab was opened before any of it
    await importBackup(file, "backup");
    expect(contacts.value).toEqual([met]);
  }, 60_000);

  test("another identifier in the backup is reported, and ours kept", async () => {
    await createVault(PASS);
    const theirs = hush().Identity.generate();
    const file = backupOf(theirs);
    expect(await importBackup(file, "backup")).toEqual({ contacts: 0, otherIdentity: false });
    expect(identity.value?.id).toBe(theirs.id);
    identity.value = hush().Identity.generate();
    const mine = identity.value.id;
    expect(await importBackup(file, "backup")).toEqual({ contacts: 0, otherIdentity: true });
    expect(identity.value.id).toBe(mine);
  }, 30_000);
});
