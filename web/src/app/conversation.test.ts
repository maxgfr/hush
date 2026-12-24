import { afterEach, beforeAll, expect, test } from "bun:test";
import { FakePC } from "../../test/fake-rtc";
import { MemoryBus } from "../../test/memory-transport";
import {
  hush,
  Kind,
  type LinkJoiner,
  type LinkJoinerReady,
  loadCore,
  type OpenedEnvelope,
  openEnvelope,
} from "../core/wasm";
import { fromB64u, toB64u } from "../lib/bytes";
import { Rendezvous } from "../net/rendezvous";
import { DEFAULT_SIGNAL_CONFIG } from "../signal/mux";
import { Conversation } from "./conversation";
import { encodeJson } from "./protocol";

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

test("a last message that does not open does not cost a link its guest", async () => {
  const bus = new MemoryBus();
  const r = new Rendezvous({ config: DEFAULT_SIGNAL_CONFIG, factory: bus.factory() });
  open.push(r);
  const alice = Conversation.create(r, { group: false, ttlMin: 10, name: () => "Alice" });
  open.push({ close: () => alice.end() });
  const secrets = new (hush().LinkSecrets)(alice.fragment, undefined);
  const [mouth, ears] = [secrets.channel(), secrets.channel()];
  const topic = mouth.topic(hush().utcDay(Date.now()));
  let hs2: Uint8Array | undefined;
  const bob = bus.factory()(
    "nostr",
    DEFAULT_SIGNAL_CONFIG,
    "bob",
    {
      onEnvelope: (wire, t) => {
        const env = openEnvelope(ears, t, fromB64u(wire), Date.now(), false);
        if (env.kind === Kind.HS2) hs2 = env.body;
      },
      onStatus: () => {},
    },
    () => {},
  );
  bob?.join(topic);
  const tag = hush().randomTag();
  const say = (kind: number, body: Uint8Array) => {
    const to = kind === Kind.HS1 ? new Uint8Array(0) : r.tag;
    bob?.send(topic, toB64u(mouth.seal(topic, tag, to, kind, body, Date.now())));
  };
  // A link's first message says nothing more than before.
  const start = secrets.joinerStart(encodeJson({ v: 1, name: "Bob" })) as {
    state: LinkJoiner;
    hs1: Uint8Array;
  };
  say(Kind.HS1, start.hs1);
  await until(() => !!hs2, "the answer");
  say(Kind.HS3, new Uint8Array(100).fill(7));
  await new Promise((ok) => setTimeout(ok, 50));
  expect(alice.status.value).toBe("connecting");
  const ready = start.state.readHs2(hs2 as Uint8Array) as { state: LinkJoinerReady };
  const answer = encodeJson({ v: 1, sdp: "v=0\r\na=x-fake:0\r\n" });
  say(Kind.HS3, (ready.state.writeHs3(answer, Date.now()) as { hs3: Uint8Array }).hs3);
  await until(() => alice.peers.value.length === 1, "Bob is in");
});
