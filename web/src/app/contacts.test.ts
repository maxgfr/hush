import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { FakeIndexedDB } from "../../test/fake-idb";
import { hush, type Identity, loadCore, parseStoredBundle } from "../core/wasm";
import { toB64u, toHex } from "../lib/bytes";
import type { Rendezvous } from "../net/rendezvous";
import type { ChatHooks } from "./chat";
import { ContactChat, Contacts } from "./contacts";
import type { PeerConn } from "./peer";
import {
  type Contact,
  contacts,
  createVault,
  ensureIdentity,
  initStore,
  lockVault,
  removeContact,
  saveContact,
  unlockVault,
  vaultState,
} from "./store";

const PASS = "a long vault passphrase";
const real = globalThis.indexedDB;

beforeAll(async () => {
  await loadCore();
});
beforeEach(async () => {
  if (vaultState.value === "unlocked") lockVault();
  globalThis.indexedDB = new FakeIndexedDB() as unknown as IDBFactory;
  await initStore();
  await createVault(PASS);
  await ensureIdentity("Ana");
});
afterAll(() => {
  if (vaultState.value === "unlocked") lockVault();
  globalThis.indexedDB = real;
});

function contactOf(who: Identity, name: string, at: number): Contact {
  const b = parseStoredBundle(who.bundle(name, at));
  return {
    id: b.id,
    key: toHex(b.idHash),
    name,
    bundle: toB64u(b.bytes),
    secret: toB64u(new Uint8Array(32).fill(1)),
    added: 1,
    history: false,
  };
}

/** `who` reconnects as `contact`, and sends its card, as every contact does. */
async function cardFrom(who: Identity, contact: Contact): Promise<void> {
  const book = new Contacts({} as Rendezvous, () => "Ana");
  const chat = new ContactChat(
    contact,
    {} as Rendezvous,
    () => "Ana",
    {} as ChatHooks,
    () => {},
  );
  const hash = new Uint8Array(32).fill(5);
  const peer = { hash, state: { value: "closed" } } as unknown as PeerConn;
  book.hooks.onCard?.(chat, peer, who.card("Bob", hash, Date.now()));
  await new Promise((r) => setTimeout(r, 50));
}

test("a contact removed in another tab does not come back when they reconnect", async () => {
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - 86_400_000);
  await saveContact(bob);
  const seen = contacts.value;
  await removeContact(bob.key);
  contacts.value = seen; // this tab has not heard of it
  await cardFrom(who, bob);
  lockVault();
  await unlockVault(PASS);
  expect(contacts.value).toEqual([]);
}, 30_000);

test("a card renews the bundle, and nothing another tab changed", async () => {
  const who = hush().Identity.generate();
  const bob = contactOf(who, "Bob", Date.now() - 86_400_000);
  await saveContact(bob);
  const seen = contacts.value;
  await saveContact({ ...bob, name: "Bobby" });
  contacts.value = seen;
  await cardFrom(who, bob);
  lockVault();
  await unlockVault(PASS);
  expect(contacts.value.map((c) => c.name)).toEqual(["Bobby"]);
  expect(contacts.value[0]?.bundle).not.toBe(bob.bundle);
}, 30_000);
