import { afterEach, beforeAll, expect, test } from "bun:test";
import { FakePC } from "../../test/fake-rtc";
import { MemoryBus } from "../../test/memory-transport";
import { hush, Kind, loadCore, type OpenedEnvelope, openEnvelope } from "../core/wasm";
import { toB64u } from "../lib/bytes";
import { Rendezvous } from "../net/rendezvous";
import { DEFAULT_SIGNAL_CONFIG } from "../signal/mux";
import { Conversation } from "./conversation";

const realPC = globalThis.RTCPeerConnection;
beforeAll(async () => {
  await loadCore();
  globalThis.RTCPeerConnection = FakePC;
});

const open: { close(): void }[] = [];
afterEach(() => {
  for (const o of open.splice(0)) o.close();
  globalThis.RTCPeerConnection = FakePC;
});
process.on("exit", () => {
  globalThis.RTCPeerConnection = realPC;
});

async function until(ok: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out: ${what}`);
}

test("a member's answer sealed again under another tag is not answered twice", async () => {
  const bus = new MemoryBus();
  const meet = () => {
    const r = new Rendezvous({ config: DEFAULT_SIGNAL_CONFIG, factory: bus.factory() });
    open.push(r);
    return r;
  };
  const alice = Conversation.create(meet(), { group: true, ttlMin: 10, name: () => "Alice" });

  // Someone else holding the link reads its envelopes.
  const secrets = new (hush().LinkSecrets)(alice.fragment, undefined);
  const channel = secrets.channel();
  const topic = channel.topic(hush().utcDay(Date.now()));
  const heard: OpenedEnvelope[] = [];
  const eve = bus.factory()(
    "nostr",
    DEFAULT_SIGNAL_CONFIG,
    "eve",
    {
      onEnvelope: (wire, t) => {
        heard.push(
          openEnvelope(
            channel,
            t,
            Uint8Array.fromBase64(wire, { alphabet: "base64url" }),
            Date.now(),
            false,
          ),
        );
      },
      onStatus: () => {},
    },
    () => {},
  );
  if (!eve) throw new Error("no transport");
  eve.join(topic);

  const bob = Conversation.join(meet(), alice.fragment, { name: () => "Bob" });
  open.push({ close: () => bob.end() }, { close: () => alice.end() });
  await until(() => bob.peers.value.length === 1 && alice.peers.value.length === 1, "a session");

  const hs2 = heard.find((e) => e.kind === Kind.HS2);
  if (!hs2?.to) throw new Error("no answer heard");
  const tag = hush().randomTag();
  eve.send(topic, toB64u(channel.seal(topic, tag, hs2.to, Kind.HS2, hs2.body, Date.now())));
  await new Promise((r) => setTimeout(r, 200));
  expect(bob.peers.value).toHaveLength(1);
  const answers = heard.filter((e) => e.kind === Kind.HS3).map((e) => toB64u(e.body));
  expect(new Set(answers).size).toBe(1);
});

test("the link to share keeps the address of the app, without the language of this visit", () => {
  const r = new Rendezvous({ config: DEFAULT_SIGNAL_CONFIG, factory: new MemoryBus().factory() });
  open.push(r);
  const c = Conversation.create(r, { group: false, ttlMin: 10, name: () => "Alice" });
  const link = `https://hush.example/#${c.fragment}`;
  expect(c.url("https://hush.example/#old")).toBe(link);
  expect(c.url("https://hush.example/?lang=fr#old")).toBe(link);
  // Untouched otherwise: a page of the app already open there follows the link without a reload.
  const relay = "https://hush.example/?relay=wss://relay.example/";
  expect(c.url(`${relay}#old`)).toBe(`${relay}#${c.fragment}`);
  expect(c.url("https://hush.example/?lang=fr&relay=x")).toBe(link.replace("#", "?relay=x#"));
});
