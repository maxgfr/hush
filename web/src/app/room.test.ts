import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { signal } from "@preact/signals";
import { FakePC } from "../../test/fake-rtc";
import { MemoryBus } from "../../test/memory-transport";
import {
  type Channel,
  hush,
  Kind,
  Lane,
  type LinkCreatorPending,
  type LinkJoiner,
  type LinkJoinerReady,
  type LinkSecrets,
  loadCore,
  type OpenedEnvelope,
  openEnvelope,
  type RoomRoot,
} from "../core/wasm";
import { concat, equalBytes, fromB64u, toB64u, toHex, u64 } from "../lib/bytes";
import { Rendezvous } from "../net/rendezvous";
import { DEFAULT_SIGNAL_CONFIG } from "../signal/mux";
import { MAX_ITEMS } from "./chat";
import type { FileItem } from "./files";
import { PeerConn } from "./peer";
import { decodeChat, encodeJson } from "./protocol";
import { pull } from "./pull";
import { MAX_KNOCKS, MAX_USED, probeRoom, RoomConversation } from "./room";
import { blossomServers } from "./settings";

const ID = "max-team";
const PASS = "correct horse battery";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// A proof of work takes a fraction of a second here, and several on a slow machine.
setDefaultTimeout(60_000);

const realPC = globalThis.RTCPeerConnection;
const realNow = Date.now;
/** WebRTC connections made: each one contacts STUN servers. */
let connections = 0;
/** Moves the clock, not the timers (the once-a-second sweep still runs). */
let skipped = 0;
/**
 * Each test starts at noon UTC: a clock moved past midnight sends on the topic of the next day, which
 * nobody listens to before a timer that did not move.
 */
let toNoon = 0;
let bus: MemoryBus;
let root: RoomRoot;
const open: { close(): void }[] = [];
let cheaper: { mockRestore(): void } | null = null;

beforeAll(async () => {
  await loadCore();
  root = new (hush().RoomRoot)(ID);
});
beforeEach(() => {
  bus = new MemoryBus();
  connections = 0;
  skipped = 0;
  toNoon = DAY / 2 - (realNow() % DAY);
  Date.now = () => realNow() + toNoon + skipped;
  globalThis.RTCPeerConnection = class extends (FakePC as unknown as new (c?: object) => object) {
    constructor(c?: object) {
      super(c);
      connections++;
    }
  } as unknown as typeof RTCPeerConnection;
});
afterEach(() => {
  for (const o of open.splice(0).reverse()) o.close();
  Date.now = realNow;
  cheaper?.mockRestore();
  cheaper = null;
});
afterAll(() => {
  globalThis.RTCPeerConnection = realPC;
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(ok: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await pause(10);
  }
  throw new Error(`timed out: ${what}`);
}

interface Member {
  room: RoomConversation;
  rdv: Rendezvous;
  /** Hears nothing from the channel; its sessions go on. */
  deaf: boolean;
  /** Sends its request to enter again, without waiting 6 s. */
  resend(): void;
  /** What the timer does every 6 s, without the sending. */
  tick(): boolean;
}

function meet(on: { deaf: boolean } = { deaf: false }): Rendezvous {
  const make = bus.factory();
  const rdv = new Rendezvous({
    config: DEFAULT_SIGNAL_CONFIG,
    factory: (name, cfg, peerId, handlers, manual) =>
      make(
        name,
        cfg,
        peerId,
        {
          ...handlers,
          onEnvelope: (w, t) => {
            if (!on.deaf) handlers.onEnvelope(w, t);
          },
        },
        manual,
      ),
  });
  open.push(rdv);
  return rdv;
}

function person(name: string, role: "creator" | "joiner", passphrase?: string): Member {
  const member = { deaf: false } as Member;
  member.rdv = meet(member);
  member.room = RoomConversation.start(member.rdv, root, {
    id: ID,
    role,
    name: () => name,
    ...(passphrase ? { passphrase } : {}),
  });
  const inside = member.room as unknown as {
    hs1: Uint8Array;
    sendHs1(b: Uint8Array): void;
    stillAsking(): boolean;
  };
  member.resend = () => inside.sendHs1(inside.hs1);
  member.tick = () => inside.stillAsking();
  open.push({ close: () => member.room.end() });
  return member;
}

const names = (m: Member) => m.room.knocks.value.map((k) => k.name);
const peers = (m: Member) => m.room.peers.value.map((p) => p.name.value).sort();
const notices = (m: Member) =>
  m.room.items.value.filter((i) => i.from === undefined).map((i) => i.text);

function answer(m: Member, verdict: "accept" | "refuse", name: string): string {
  const k = m.room.knocks.value.find((x) => x.name === name);
  if (!k) throw new Error(`${name} did not knock`);
  m.room[verdict](k.digest);
  return k.digest;
}

async function letIn(host: Member, name: string): Promise<Member> {
  const guest = person(name, "joiner");
  await until(() => names(host).includes(name), `${name} knocks`);
  answer(host, "accept", name);
  await until(
    () => peers(host).includes(name) && guest.room.status.value === "open",
    `${name} is in`,
  );
  return guest;
}

/** Someone who only guessed the id: hears everything, and says anything. */
class Stranger {
  readonly heard: OpenedEnvelope[] = [];
  readonly secrets: LinkSecrets;
  readonly channel: Channel;
  private readonly topic: Uint8Array;
  private readonly wire: (w: string) => void;

  constructor(passphrase?: string) {
    this.secrets = root.secrets(passphrase);
    this.channel = this.secrets.channel();
    const ears = this.secrets.channel();
    this.topic = this.channel.topic(hush().utcDay(Date.now()));
    const t = bus.factory()(
      "nostr",
      DEFAULT_SIGNAL_CONFIG,
      "stranger",
      {
        onEnvelope: (w, topic) =>
          this.heard.push(openEnvelope(ears, topic, fromB64u(w), Date.now(), false)),
        onStatus: () => {},
      },
      () => {},
    );
    if (!t) throw new Error("no transport");
    t.join(this.topic);
    this.wire = (w) => t.send(this.topic, w);
  }

  kinds(kind: number, to?: Uint8Array): OpenedEnvelope[] {
    return this.heard.filter((e) => e.kind === kind && (!to || (e.to && equalBytes(e.to, to))));
  }

  say(from: Uint8Array, kind: number, body: Uint8Array, to: Uint8Array = new Uint8Array(0)): void {
    this.wire(toB64u(this.channel.seal(this.topic, from, to, kind, body, Date.now())));
  }

  /** A request to enter, made by hand; `day` is the one its proof of work is for. */
  request(name: string, day = hush().utcDay(Date.now()), more: Record<string, unknown> = {}) {
    const tag = hush().randomTag();
    const hello = { v: 1, name, at: Date.now(), tag: toB64u(tag), ...more };
    const start = this.secrets.joinerStart(encodeJson(hello)) as {
      state: LinkJoiner;
      hs1: Uint8Array;
    };
    const challenge = this.secrets.knockChallenge(day, start.hs1);
    const nonce = hush().powSolve(challenge, hush().powBits());
    const body = concat(u64(nonce), start.hs1);
    return {
      tag,
      state: start.state,
      hs1: start.hs1,
      digest: toB64u(hush().sha256(start.hs1)),
      body,
      knock: (from = tag) => this.say(from, Kind.KNOCK, body),
    };
  }
}

type Request = ReturnType<Stranger["request"]>;

/** The guest's last message, for the answer it heard. */
function lastWord(guest: Request, hs2: OpenedEnvelope): Uint8Array {
  const read = guest.state.readHs2(hs2.body) as { state: LinkJoinerReady; payload: Uint8Array };
  const sdp = "v=0\r\na=x-fake:0\r\n";
  return (read.state.writeHs3(encodeJson({ v: 1, sdp }), Date.now()) as { hs3: Uint8Array }).hs3;
}

function finish(host: Member, stranger: Stranger, guest: Request): void {
  const hs2 = stranger.kinds(Kind.HS2, guest.tag).find((e) => equalBytes(e.from, host.rdv.tag));
  if (!hs2) throw new Error("not answered");
  stranger.say(guest.tag, Kind.HS3, lastWord(guest, hs2), host.rdv.tag);
}

/** People who are there, without a handshake for each. */
function crowd(m: Member, n: number): void {
  const extras = Array.from({ length: n }, (_, i) => ({
    tag: hush().randomTag(),
    name: signal(`extra ${i}`),
    state: signal("direct"),
    isAway: () => false,
    send: async () => {},
    end: () => {},
    farewell: () => {},
  }));
  m.room.peers.value = [...m.room.peers.value, ...(extras as unknown as PeerConn[])];
}

/** Cuts the direct link of two people who only have each other. */
async function cut(a: Member, b: Member): Promise<void> {
  const [ab] = a.room.peers.value;
  const [ba] = b.room.peers.value;
  await until(() => ab?.state.value === "direct" && ba?.state.value === "direct", "a direct link");
  ab?.rtc?.close();
  await until(() => ab?.state.value === "relay" && ba?.state.value === "relay", "no direct link");
}

/** Long enough for whatever was sent to be handled. */
const settle = () => pause(120);

/** Every request this member was asked about, once each time it came up. */
function askedOf(m: Member): string[] {
  const asked: string[] = [];
  let shown = new Set<string>();
  m.room.knocks.subscribe((knocks) => {
    for (const k of knocks) if (!shown.has(k.digest)) asked.push(k.name);
    shown = new Set(knocks.map((k) => k.digest));
  });
  return asked;
}

const verdictOf = (m: Member, digest: string) =>
  (m.room as unknown as { decisions: Map<string, { verdict: string }> }).decisions.get(digest)
    ?.verdict;
const answeredBy = (s: Stranger, guest: Uint8Array, m: Member) =>
  s.kinds(Kind.HS2, guest).some((e) => equalBytes(e.from, m.rdv.tag));

describe("entering by approval", () => {
  test("any member lets someone in, and that holds for all", async () => {
    const alice = person("Alice", "creator");
    expect(alice.room.group).toBe(true);
    expect(alice.room.expiresMs).toBe(Number.POSITIVE_INFINITY);
    expect(alice.room.fragment).toBe("3.n.max-team");
    const bob = await letIn(alice, "Bob");
    const carol = person("Carol", "joiner");
    await until(() => names(alice).length === 1 && names(bob).length === 1, "both see the knock");
    expect(carol.room.status.value).toBe("waiting");
    answer(bob, "accept", "Carol");
    await until(
      () => [alice, bob, carol].every((m) => m.room.peers.value.length === 2),
      "everyone sees everyone",
    );
    expect(names(alice)).toEqual([]);
    expect(names(bob)).toEqual([]);
    expect(peers(alice)).toEqual(["Bob", "Carol"]);
    expect(peers(carol)).toEqual(["Alice", "Bob"]);
    expect(notices(bob)).toContain("You let Carol in.");
    expect(notices(alice)).toContain("Bob let Carol in.");
  });

  test("nothing is sent to someone who was not let in, and no connection is made", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const guest = stranger.request("Mallory");
    // Alone, HS1 is a group link's way in: here it asks for no approval, so it gets nothing.
    stranger.say(guest.tag, Kind.HS1, guest.hs1);
    await settle();
    expect(names(alice)).toEqual([]);
    guest.knock();
    await until(() => names(alice).length === 1, "the knock");
    guest.knock();
    stranger.say(guest.tag, Kind.HS1, guest.hs1);
    await settle();
    expect(stranger.heard).toEqual([]);
    expect(connections).toBe(0);
    expect(alice.room.status.value).toBe("waiting");
    answer(alice, "accept", "Mallory");
    await until(() => stranger.kinds(Kind.HS2, guest.tag).length === 1, "the answer");
    expect(connections).toBe(1);
  });

  test("an approval that arrives before the knock is kept for it", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    bob.deaf = true;
    const carol = await letIn(alice, "Carol");
    await settle();
    expect(peers(bob)).toEqual(["Alice"]);
    bob.deaf = false;
    carol.resend();
    await until(() => peers(bob).length === 2 && peers(carol).length === 2, "Bob answers too");
    expect(notices(bob)).toContain("Alice let Carol in.");
  });

  test("an early approval lasts five minutes", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    const stranger = new Stranger();
    const early = stranger.request("Early");
    const late = stranger.request("Late");
    const admit = (hs1: string) =>
      bob.room.peers.value[0]?.send(Lane.CTRL, encodeJson({ t: "admit", hs1 }));
    await admit(late.digest);
    await settle();
    skipped = 6 * MINUTE;
    await admit(early.digest);
    await settle();
    early.knock();
    late.knock();
    await until(() => stranger.kinds(Kind.HS2, early.tag).length === 1, "an answer");
    await settle();
    expect(stranger.kinds(Kind.HS2, late.tag)).toEqual([]);
    expect(names(alice)).toEqual(["Late"]);
  });

  test("two guests let in together also find each other, over one session", async () => {
    const alice = person("Alice", "creator");
    const bob = person("Bob", "joiner");
    const carol = person("Carol", "joiner");
    const asked = askedOf(alice);
    await until(() => names(alice).length === 2, "both knocks");
    answer(alice, "accept", "Bob");
    answer(alice, "accept", "Carol");
    await until(() => peers(alice).length === 2, "both in");
    // Each hears that the other was let in, whichever came first, without being asked.
    await until(() => {
      bob.resend();
      carol.resend();
      return peers(bob).length >= 2 && peers(carol).length >= 2;
    }, "a full mesh");
    await settle();
    expect(peers(bob)).toEqual(["Alice", "Carol"]);
    expect(peers(carol)).toEqual(["Alice", "Bob"]);
    expect([...names(bob), ...names(carol)]).toEqual([]);
    expect(asked.sort()).toEqual(["Bob", "Carol"]);
  });

  test("a newcomer is told who we let in, even once they are in", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const bob = await letIn(alice, "Bob");
    bob.deaf = true;
    const carol = await letIn(alice, "Carol");
    await settle();
    bob.resend();
    await until(() => answeredBy(stranger, bob.rdv.tag, carol), "Carol answers Bob");
    expect(names(carol)).toEqual([]);
  });

  test("a newcomer is not told what another member decided, against us or not", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    const stranger = new Stranger();
    const guest = stranger.request("Dave");
    guest.knock();
    await until(() => names(alice).length === 1, "the knock");
    answer(alice, "refuse", "Dave");
    const admit = encodeJson({ t: "admit", hs1: guest.digest });
    await bob.room.peers.value[0]?.send(Lane.CTRL, admit);
    await until(() => verdictOf(alice, guest.digest) === "admit", "Bob's word wins");
    guest.knock();
    await until(() => answeredBy(stranger, guest.tag, alice), "Alice answers");
    bob.room.end();
    await until(() => peers(alice).length === 0, "Bob left");
    const carol = await letIn(alice, "Carol");
    await settle();
    guest.knock();
    await until(() => names(carol).includes("Dave"), "Carol is asked");
    expect(answeredBy(stranger, guest.tag, carol)).toBe(false);
  });

  test("a lost answer is sent again without asking anyone", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const guest = stranger.request("Bob");
    guest.knock();
    await until(() => names(alice).length === 1, "the knock");
    answer(alice, "accept", "Bob");
    await until(() => stranger.kinds(Kind.HS2).length === 1, "the answer");
    guest.knock();
    await until(() => stranger.kinds(Kind.HS2).length === 2, "the answer again");
    const [first, second] = stranger.kinds(Kind.HS2);
    expect(second?.body).toEqual(first?.body as Uint8Array);
    // The approval is for the tag that knocked first: another one gets nothing.
    guest.knock(hush().randomTag());
    await settle();
    expect(stranger.kinds(Kind.HS2)).toHaveLength(2);
    expect(names(alice)).toEqual([]);
    expect(connections).toBe(1);
  });

  test("an approval serves once: the same knock, replayed, neither enters nor asks", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const bob = await letIn(alice, "Bob");
    const knock = stranger.kinds(Kind.KNOCK)[0];
    if (!knock) throw new Error("no knock heard");
    const answers = stranger.kinds(Kind.HS2).length;
    bob.room.end();
    await until(() => peers(alice).length === 0, "Bob left");
    stranger.say(hush().randomTag(), Kind.KNOCK, knock.body);
    stranger.say(knock.from, Kind.KNOCK, knock.body);
    await settle();
    expect(names(alice)).toEqual([]);
    expect(stranger.kinds(Kind.HS2)).toHaveLength(answers);
  });

  test("someone who left can knock again from the same tab", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    bob.room.end();
    await until(() => peers(alice).length === 0, "Bob left");
    const again = RoomConversation.start(bob.rdv, root, {
      id: ID,
      role: "joiner",
      name: () => "Bob",
    });
    open.push({ close: () => again.end() });
    await until(() => names(alice).length === 1, "the knock");
    answer(alice, "accept", "Bob");
    await until(() => again.status.value === "open", "Bob is back");
  });

  test("once settled in, a guest takes no more answers from the channel", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const bob = await letIn(alice, "Bob");
    const knock = stranger.kinds(Kind.KNOCK)[0];
    if (!knock) throw new Error("no knock heard");
    // Five more knocks for the members who missed it, and time for their answers.
    const sends = Array.from({ length: 7 }, () => bob.tick());
    expect(sends).toEqual([true, true, true, true, true, false, false]);
    const read = stranger.secrets.creatorReadHs1(knock.body.slice(8)) as {
      state: LinkCreatorPending;
    };
    const offer = "v=0\r\na=x-fake:0\r\n";
    const { hs2 } = read.state.writeHs2(encodeJson({ v: 1, name: "Eve", sdp: offer })) as {
      hs2: Uint8Array;
    };
    const before = connections;
    stranger.say(hush().randomTag(), Kind.HS2, hs2, bob.rdv.tag);
    await settle();
    expect(peers(bob)).toEqual(["Alice"]);
    expect(connections).toBe(before);
  });
});

/**
 * The psk of an approval room is public: Eve, who guessed the id, answers Bob's knock before anyone
 * in the room does. Bob takes her for a member; that must stay his mistake alone.
 */
describe("a forged member", () => {
  async function forge() {
    const [alice, eve] = [person("Alice", "creator"), person("Eve", "creator")];
    const bob = person("Bob", "joiner");
    await until(() => names(alice).length === 1 && names(eve).length === 1, "Bob knocks");
    answer(eve, "accept", "Bob");
    await until(() => peers(bob).length === 1 && peers(eve).length === 1, "Bob takes Eve's answer");
    return { alice, eve, bob, stranger: new Stranger() };
  }

  test("lets nobody into the room through the guest it fooled", async () => {
    const { alice, eve, bob, stranger } = await forge();
    const guest = stranger.request("Mallory");
    const admit = encodeJson({ t: "admit", hs1: guest.digest });
    await eve.room.peers.value[0]?.send(Lane.CTRL, admit);
    await until(() => verdictOf(bob, guest.digest) === "admit", "Bob believes Eve");
    answer(alice, "accept", "Bob");
    await until(() => peers(bob).length === 2 && peers(alice).length === 1, "Bob is in");
    await settle();
    guest.knock();
    await until(() => answeredBy(stranger, guest.tag, bob), "Bob answers Mallory");
    await until(() => names(alice).length === 1, "Alice is asked");
    guest.knock();
    await settle();
    expect(names(alice)).toEqual(["Mallory"]);
    expect(answeredBy(stranger, guest.tag, alice)).toBe(false);
    expect(peers(alice)).toEqual(["Bob"]);
  });

  test("nor someone already connected to that guest", async () => {
    const { alice, eve, bob, stranger } = await forge();
    const mallory = person("Mallory", "joiner");
    await until(() => names(eve).length === 1 && names(alice).length === 2, "the knock");
    const digest = answer(eve, "accept", "Mallory");
    await until(() => peers(mallory).length === 2, "Mallory is in with Bob and Eve");
    await until(() => verdictOf(bob, digest) === "entered", "Bob let Mallory in on Eve's word");
    answer(alice, "accept", "Bob");
    await until(() => peers(bob).length === 3 && peers(alice).length === 1, "Bob is in");
    await settle();
    mallory.resend();
    await settle();
    expect(names(alice)).toEqual(["Mallory"]);
    expect(answeredBy(stranger, mallory.rdv.tag, alice)).toBe(false);
    expect(peers(alice)).toEqual(["Bob"]);
    expect(peers(mallory)).toEqual(["Bob", "Eve"]);
  });
});

describe("knocks", () => {
  test("need a proof of work, for today or yesterday", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const today = hush().utcDay(Date.now());
    const lazy = stranger.request("Lazy");
    // The smallest solution, less one, is none.
    let nonce = Number(new DataView(lazy.body.buffer).getBigUint64(0));
    nonce = nonce === 0 ? 2 ** 40 : nonce - 1;
    stranger.say(lazy.tag, Kind.KNOCK, concat(u64(nonce), lazy.hs1));
    stranger.say(lazy.tag, Kind.KNOCK, concat(new Uint8Array(8).fill(255), lazy.hs1));
    stranger.say(lazy.tag, Kind.KNOCK, new Uint8Array(8));
    stranger.request("Old", today - 2).knock();
    await settle();
    expect(names(alice)).toEqual([]);
    stranger.request("Yesterday", today - 1).knock();
    await until(() => names(alice).length === 1, "yesterday's");
    expect(names(alice)).toEqual(["Yesterday"]);
  });

  test("show the typed name, cleaned, and say when a member has it", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    stranger.request("Bob\u202e\u0007").knock();
    stranger.request("alice").knock();
    stranger.request("").knock();
    await until(() => names(alice).length === 3, "the knocks");
    expect(names(alice).sort()).toEqual(["", "Bob", "alice"]);
    const same = alice.room.knocks.value.filter((k) => k.sameName);
    expect(same.map((k) => k.name)).toEqual(["alice"]);
  });

  test("wait at most twenty at a time, and go when their guest falls silent", async () => {
    // 21 real proofs of work take a minute on a slow machine: these are 256 times cheaper.
    cheaper = spyOn(hush(), "powBits").mockReturnValue(12);
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const guests = Array.from({ length: MAX_KNOCKS + 1 }, (_, i) => stranger.request(`g${i}`));
    for (const g of guests.slice(0, MAX_KNOCKS)) g.knock();
    await until(() => names(alice).length === MAX_KNOCKS, "twenty knocks");
    const extra = guests[MAX_KNOCKS];
    const crowded: boolean[] = [];
    alice.room.crowded.subscribe((c) => crowded.push(c));
    const hs1 = extra?.hs1 as Uint8Array;
    const challenge = stranger.secrets.knockChallenge(hush().utcDay(Date.now()), hs1);
    let wrong = 1;
    while (hush().powCheck(challenge, wrong, 12)) wrong++;
    const free = concat(u64(wrong), hs1); // without its proof of work
    stranger.say(extra?.tag as Uint8Array, Kind.KNOCK, free);
    await settle();
    expect(crowded).toEqual([false]);
    extra?.knock();
    extra?.knock();
    await settle();
    expect(names(alice)).toHaveLength(MAX_KNOCKS);
    expect(crowded).toEqual([false, true]); // said, and once
    expect(names(alice)).not.toContain(`g${MAX_KNOCKS}`);
    // One of them still knocks, though the list is full: it stays, the others go.
    skipped = 20_000;
    guests[3]?.knock();
    await settle();
    skipped = 31_000;
    await until(() => names(alice).length < MAX_KNOCKS, "the silent ones go");
    expect(names(alice)).toEqual(["g3"]);
    await until(() => !alice.room.crowded.value, "nobody is left out any more");
    extra?.knock();
    await until(() => names(alice).length === 2, "room for another");
  });

  test("wait only while the room is unlocked", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const guest = stranger.request("Bob");
    guest.knock();
    await until(() => names(alice).length === 1, "the knock");
    alice.room.setLocked(true);
    expect(names(alice)).toEqual([]);
    guest.knock();
    await settle();
    expect(names(alice)).toEqual([]);
    alice.room.setLocked(false);
    guest.knock();
    await until(() => names(alice).length === 1, "the knock, unlocked");
  });
});

describe("refusing", () => {
  test("tells the guest, holds for all, and is not asked again", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    const stranger = new Stranger();
    const dave = person("Dave", "joiner");
    await until(() => names(alice).length === 1 && names(bob).length === 1, "both see it");
    const knock = stranger.kinds(Kind.KNOCK)[0];
    if (!knock) throw new Error("no knock heard");
    answer(alice, "refuse", "Dave");
    await until(() => dave.room.status.value === "refused", "Dave is told");
    expect(dave.room.isFinished).toBe(true);
    await until(() => names(bob).length === 0, "Bob is told");
    expect(notices(alice)).toContain("You did not let Dave in.");
    expect(notices(bob)).toContain("Alice did not let Dave in.");
    // The same knock again, from the same tag or another.
    stranger.say(knock.from, Kind.KNOCK, knock.body);
    stranger.say(hush().randomTag(), Kind.KNOCK, knock.body);
    await settle();
    expect([...names(alice), ...names(bob)]).toEqual([]);
    expect(stranger.kinds(Kind.HS2)).toEqual([]);
    expect(stranger.kinds(Kind.TAKEN)).toHaveLength(1);
    // The guest is told again if it still knocks: the first TAKEN was lost.
    skipped = 10_000;
    stranger.say(knock.from, Kind.KNOCK, knock.body);
    await until(() => stranger.kinds(Kind.TAKEN, knock.from).length === 2, "told again");
    skipped = 6 * MINUTE;
    stranger.say(knock.from, Kind.KNOCK, knock.body);
    await until(() => names(alice).length === 1 && names(bob).length === 1, "asked again later");
  });

  test("yields to an approval, whichever came first", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    const stranger = new Stranger();
    const decide = (t: "admit" | "refuse", hs1: string) =>
      bob.room.peers.value[0]?.send(Lane.CTRL, encodeJson({ t, hs1 }));

    const first = stranger.request("First");
    first.knock();
    await until(() => names(alice).length === 1, "the knock");
    answer(alice, "refuse", "First");
    await decide("admit", first.digest);
    await settle();
    first.knock();
    await until(() => stranger.kinds(Kind.HS2, first.tag).length > 0, "admitted after all");

    const second = stranger.request("Second");
    await decide("admit", second.digest);
    await decide("refuse", second.digest);
    await settle();
    second.knock();
    await until(() => stranger.kinds(Kind.HS2, second.tag).length > 0, "still admitted");
    expect(names(alice)).toEqual([]);
  });

  test("is remembered when it arrives before the knock", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    const stranger = new Stranger();
    const guest = stranger.request("Dave");
    const refusal = encodeJson({ t: "refuse", hs1: guest.digest });
    await bob.room.peers.value[0]?.send(Lane.CTRL, refusal);
    await settle();
    guest.knock();
    await until(() => names(bob).length === 1, "Bob, who was not told, is asked");
    expect(names(alice)).toEqual([]);
    expect(stranger.kinds(Kind.HS2)).toEqual([]);
  });

  test("a forged refusal does nothing to someone who is in", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const forge = (m: Member) =>
      stranger.say(hush().randomTag(), Kind.TAKEN, new Uint8Array(0), m.rdv.tag);
    forge(alice); // alone in the room she opened
    await settle();
    expect(alice.room.status.value).toBe("waiting");
    const bob = await letIn(alice, "Bob");
    forge(alice);
    forge(bob);
    await settle();
    expect(bob.room.status.value).toBe("open");
    alice.room.end();
    await until(() => peers(bob).length === 0, "Alice left");
    forge(bob);
    await settle();
    expect(bob.room.isFinished).toBe(false);
  });

  test("members cannot make each other keep decisions without end", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    for (let i = 0; i < 300; i++) {
      const hs1 = toB64u(crypto.getRandomValues(new Uint8Array(32)));
      await bob.room.peers.value[0]?.send(
        Lane.CTRL,
        encodeJson({ t: i % 2 ? "admit" : "refuse", hs1 }),
      );
    }
    await settle();
    const kept = (alice.room as unknown as { decisions: Map<string, unknown> }).decisions;
    expect(kept.size).toBe(64);
  });
});

describe("the room", () => {
  test("stays open with its last member, who answers and lets people in", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    alice.room.end();
    await until(() => peers(bob).length === 0, "Alice left");
    expect(bob.room.status.value).toBe("waiting");
    expect(bob.room.isMember()).toBe(true);
    // Alone, but no guest: he stops knocking.
    expect(Array.from({ length: 7 }, () => bob.tick()).at(-1)).toBe(false);
    expect(await probeRoom(meet(), root)).toBe("approval");
    const carol = await letIn(bob, "Carol");
    expect(peers(carol)).toEqual(["Bob"]);
  });

  test("answers whoever asks if it is open, at most once per second", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const tags = Array.from({ length: 5 }, () => hush().randomTag());
    for (const t of tags) stranger.say(t, Kind.LOOKUP, new Uint8Array(0));
    await settle();
    const here = stranger.kinds(Kind.HERE);
    expect(here).toHaveLength(1);
    expect(tags.map(toHex)).toContain(toHex(here[0]?.to as Uint8Array));
    expect([...(here[0]?.body ?? [])]).toEqual([1]);
    skipped = 1000;
    stranger.say(tags[4] as Uint8Array, Kind.LOOKUP, new Uint8Array(0));
    await until(() => stranger.kinds(Kind.HERE, tags[4]).length > 0, "a second later");
    expect(alice.room.status.value).toBe("waiting");
  });

  test("is not open while only guests wait at its door", async () => {
    const stranger = new Stranger();
    person("Bob", "joiner");
    const started = performance.now();
    expect(await probeRoom(meet(), root)).toBeNull();
    expect(performance.now() - started).toBeGreaterThan(5000);
    expect(stranger.kinds(Kind.LOOKUP)).toHaveLength(3);
    expect(stranger.kinds(Kind.HERE)).toEqual([]);
  });

  test("asking stops as soon as nobody waits for the answer", async () => {
    const stranger = new Stranger();
    let stopped = false;
    const probe = probeRoom(meet(), root, { stopped: () => stopped });
    stopped = true;
    expect(await probe).toBeNull();
    expect(stranger.kinds(Kind.LOOKUP)).toHaveLength(1);
  });
});

describe("against someone who only knows the id", () => {
  test("a last message that does not open costs the guest nothing", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const guest = stranger.request("Bob");
    guest.knock();
    await until(() => names(alice).length === 1, "the knock");
    answer(alice, "accept", "Bob");
    await until(() => stranger.kinds(Kind.HS2, guest.tag).length === 1, "the answer");
    for (const forged of [new Uint8Array(0), new Uint8Array(100).fill(7)])
      stranger.say(guest.tag, Kind.HS3, forged, alice.rdv.tag);
    await settle();
    expect(connections).toBe(1);
    finish(alice, stranger, guest);
    await until(() => peers(alice).length === 1, "Bob is in");
    expect(connections).toBe(1);
  });

  test("a request holds for the tag it names, and none other", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const guest = stranger.request("Bob");
    guest.knock(hush().randomTag());
    stranger.request("Old version", undefined, { tag: undefined }).knock();
    stranger.request("Not a tag", undefined, { tag: "x" }).knock();
    await settle();
    expect(names(alice)).toEqual([]);
    guest.knock();
    await until(() => names(alice).length === 1, "from its own tag");
  });

  test("with a passphrase too, and only for ten minutes around its clock", async () => {
    const alice = person("Alice", "creator", PASS);
    const stranger = new Stranger(PASS);
    const now = Date.now();
    const ask = (at: number | undefined, from?: Uint8Array) => {
      const g = stranger.request("Bob", undefined, { at });
      stranger.say(from ?? g.tag, Kind.HS1, g.hs1);
      return g;
    };
    ask(now, hush().randomTag());
    ask(undefined);
    ask(now - 11 * MINUTE);
    ask(now + 11 * MINUTE);
    await settle();
    expect(stranger.kinds(Kind.HS2)).toEqual([]);
    expect(connections).toBe(0);
    const good = [ask(now - 9 * MINUTE), ask(now + 9 * MINUTE)];
    await until(() => stranger.kinds(Kind.HS2).length === 2, "the answers");
    for (const g of good) expect(answeredBy(stranger, g.tag, alice)).toBe(true);
  });

  test("a recorded request opens one connection, whoever sends it again", async () => {
    person("Alice", "creator", PASS);
    const stranger = new Stranger(PASS);
    const guest = stranger.request("Bob");
    stranger.say(guest.tag, Kind.HS1, guest.hs1);
    for (let i = 0; i < 6; i++) stranger.say(hush().randomTag(), Kind.HS1, guest.hs1);
    stranger.say(guest.tag, Kind.HS1, guest.hs1);
    await until(() => stranger.kinds(Kind.HS2).length > 0, "the answer");
    await settle();
    expect(connections).toBe(1);
  });

  test("a used request stays used for as long as its date is good", async () => {
    const alice = person("Alice", "creator", PASS);
    const stranger = new Stranger(PASS);
    const bob = person("Bob", "joiner", PASS);
    await until(() => peers(alice).length === 1, "Bob enters");
    const hs1 = stranger.kinds(Kind.HS1)[0];
    if (!hs1) throw new Error("no HS1 heard");
    bob.room.end();
    await until(() => peers(alice).length === 0, "Bob left");
    const answers = stranger.kinds(Kind.HS2).length;
    skipped = 9 * MINUTE;
    await pause(1200); // the sweep forgets what is over
    stranger.say(hs1.from, Kind.HS1, hs1.body);
    await settle();
    expect(stranger.kinds(Kind.HS2)).toHaveLength(answers);
  });

  test("used requests are bounded, the oldest go first", async () => {
    const alice = person("Alice", "creator", PASS);
    const inside = alice.room as unknown as {
      onEntered(hs1: Uint8Array, tag: Uint8Array): void;
      wasUsed(digest: string): boolean;
      used: Map<string, number>;
    };
    const hs1 = (n: number) => u64(n);
    for (let i = 0; i < MAX_USED + 5; i++) inside.onEntered(hs1(i), new Uint8Array(16));
    expect(inside.used.size).toBe(MAX_USED);
    const digest = (n: number) => toB64u(hush().sha256(hs1(n)));
    expect(inside.wasUsed(digest(4))).toBe(false);
    expect(inside.wasUsed(digest(5))).toBe(true);
    skipped = 21 * MINUTE;
    expect(inside.wasUsed(digest(MAX_USED + 4))).toBe(false);
  });

  test("a guest who waits long makes a new request, that members take", async () => {
    const stranger = new Stranger(PASS);
    const bob = person("Bob", "joiner", PASS);
    bob.resend();
    await until(() => stranger.kinds(Kind.HS1).length === 2, "the first one, twice");
    skipped = 4 * MINUTE;
    bob.resend();
    await until(() => stranger.kinds(Kind.HS1).length === 3, "and again");
    skipped = 11 * MINUTE;
    const alice = person("Alice", "creator", PASS);
    bob.resend();
    await until(() => peers(alice).length === 1 && peers(bob).length === 1, "Bob is in");
    const bodies = stranger.kinds(Kind.HS1).map((e) => toB64u(e.body));
    expect(new Set(bodies.slice(0, 3)).size).toBe(1);
    expect(bodies[3]).not.toBe(bodies[0]);
  });

  test("a lock heard from someone else goes no further", async () => {
    const [alice, eve] = [person("Alice", "creator"), person("Eve", "creator")];
    const bob = person("Bob", "joiner");
    await until(() => names(alice).length === 1 && names(eve).length === 1, "Bob knocks");
    answer(eve, "accept", "Bob");
    await until(() => peers(bob).length === 1 && peers(eve).length === 1, "Bob takes Eve's answer");
    eve.room.setLocked(true);
    await until(() => bob.room.locked.value, "Bob believes Eve");
    answer(alice, "accept", "Bob");
    await until(() => peers(bob).length === 2 && peers(alice).length === 1, "Bob is in");
    await settle();
    expect(alice.room.locked.value).toBe(false);
  });

  test("our own lock is told to someone who was on their way in", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const sent = sentBy("lock");
    const first = stranger.request("First");
    const second = stranger.request("Second");
    for (const g of [first, second]) g.knock();
    await until(() => names(alice).length === 2, "the knocks");
    answer(alice, "accept", "First");
    answer(alice, "accept", "Second");
    await until(() => stranger.kinds(Kind.HS2).length === 2, "the answers");
    alice.room.setLocked(true);
    finish(alice, stranger, first);
    await until(() => peers(alice).length === 1, "the first one");
    expect(sent).toEqual([{ to: "First", t: "lock", locked: true }]);
    // Unlocked and locked again by another: it is not ours any more.
    alice.room.locked.value = false;
    alice.room.locked.value = true;
    finish(alice, stranger, second);
    await until(() => peers(alice).length === 2, "the second one");
    expect(sent).toHaveLength(1);
  });
});

/** The messages of one kind (`t`) sent on sessions from now on. */
const watching: (() => void)[] = [];
function sentBy(t: string): { to: string; [k: string]: unknown }[] {
  const out: { to: string; [k: string]: unknown }[] = [];
  const real = PeerConn.prototype.send;
  PeerConn.prototype.send = function (lane, data) {
    if (lane !== Lane.FILE) {
      const m = JSON.parse(new TextDecoder().decode(data)) as { t: string };
      if (m.t === t) out.push({ to: this.name.value, ...m });
    }
    return real.call(this, lane, data);
  };
  watching.push(() => (PeerConn.prototype.send = real));
  return out;
}
afterEach(() => {
  for (const stop of watching.splice(0).reverse()) stop();
});

describe("sixteen people at most", () => {
  test("count those on their way in", async () => {
    const alice = person("Alice", "creator");
    crowd(alice, 14);
    const stranger = new Stranger();
    const guests = [stranger.request("a"), stranger.request("b")];
    for (const g of guests) g.knock();
    await until(() => names(alice).length === 2, "the knocks");
    answer(alice, "accept", "a");
    answer(alice, "accept", "b");
    await until(() => stranger.kinds(Kind.HS2).length > 0, "an answer");
    await settle();
    expect(stranger.kinds(Kind.HS2)).toHaveLength(1);
    expect(connections).toBe(1);
  });

  test("and are counted again when someone is about to come in", async () => {
    const alice = person("Alice", "creator");
    crowd(alice, 13);
    const stranger = new Stranger();
    const guests = [stranger.request("a"), stranger.request("b")] as const;
    for (const g of guests) g.knock();
    await until(() => names(alice).length === 2, "the knocks");
    answer(alice, "accept", "a");
    answer(alice, "accept", "b");
    await until(() => stranger.kinds(Kind.HS2).length === 2, "the answers");
    crowd(alice, 1);
    finish(alice, stranger, guests[0]);
    await until(() => peers(alice).includes("a"), "the first one");
    finish(alice, stranger, guests[1]);
    await settle();
    expect(alice.room.peers.value).toHaveLength(15);
    expect(peers(alice)).not.toContain("b");
    expect(notices(alice)).toContain("a joined");
    expect(notices(alice)).not.toContain("b joined");
  });
});

describe("members who fall silent", () => {
  test("hear from each other without a direct link, even when only one talks", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    await cut(alice, bob);
    const alive = sentBy("name");
    const [seen] = alice.room.peers.value;
    for (let i = 1; i <= 5; i++) {
      skipped += 50_000;
      await alice.room.sendText("still here");
      await pause(1200);
    }
    // Alice talks: she has nothing to add. Bob said nothing for 4 minutes, but he is there.
    expect(alive.filter((m) => m.to === "Bob")).toEqual([]);
    expect(alive.filter((m) => m.to === "Alice").length).toBeGreaterThanOrEqual(2);
    expect(alive.length).toBeLessThanOrEqual(4);
    expect(seen?.isAway(Date.now())).toBe(false);
    expect(peers(bob)).toEqual(["Alice"]);
  });

  test("give their place to someone let in, when the room is full", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    await cut(alice, bob);
    crowd(alice, 14);
    bob.rdv.close(); // gone without a word
    const stranger = new Stranger();
    const early = stranger.request("Early");
    early.knock();
    skipped += 2 * MINUTE;
    early.knock();
    await settle();
    expect(names(alice)).toEqual([]);
    skipped += 2 * MINUTE;
    const carol = stranger.request("Carol");
    carol.knock();
    await until(() => names(alice).includes("Carol"), "a knock, now that Bob is away");
    await settle();
    expect(peers(alice)).toContain("Bob"); // a knock takes nobody's place
    answer(alice, "accept", "Carol");
    await until(() => answeredBy(stranger, carol.tag, alice), "the answer");
    expect(peers(alice)).toContain("Bob");
    finish(alice, stranger, carol);
    await until(() => peers(alice).includes("Carol"), "Carol is in");
    expect(peers(alice)).not.toContain("Bob");
    expect(alice.room.peers.value).toHaveLength(15);
    await until(() => notices(alice).includes("Bob left"), "it is said");
  });

  test("are not away any more once heard, nor with a direct link", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    const [seen] = alice.room.peers.value;
    await until(() => seen?.state.value === "direct", "a direct link");
    skipped += 10 * MINUTE;
    expect(seen?.isAway(Date.now())).toBe(false);
    await cut(alice, bob);
    // Its silence counts from there, not from its last word.
    expect(seen?.isAway(Date.now())).toBe(false);
    skipped += 4 * MINUTE;
    expect(seen?.isAway(Date.now())).toBe(true);
    await bob.room.sendText("back");
    await until(() => seen?.isAway(Date.now()) === false, "heard again");
  });

  test("a page that goes away says so at once, unless the browser keeps it", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    await cut(alice, bob);
    const { leave } = alice.room as unknown as { leave(e: unknown): void };
    leave({ persisted: true });
    await settle();
    expect(peers(bob)).toEqual(["Alice"]);
    const before = bus.sent;
    leave({ persisted: false });
    expect(bus.sent).toBe(before + 1); // nothing runs after this event
    await until(() => peers(bob).length === 0, "Bob knows");
    expect(notices(bob)).toContain("Alice left");
  });

  test("and over the direct link too", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    await until(() => alice.room.peers.value[0]?.state.value === "direct", "a direct link");
    await settle();
    bob.rdv.close();
    const { leave } = alice.room as unknown as { leave(e: unknown): void };
    leave({ persisted: false });
    await until(() => peers(bob).length === 0, "Bob knows");
  });
});

describe("decisions over time", () => {
  test("a newcomer hears of an admission for five minutes from the decision, not its use", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const slow = stranger.request("Slow");
    slow.knock();
    await until(() => names(alice).length === 1, "the knock");
    answer(alice, "accept", "Slow");
    await until(() => answeredBy(stranger, slow.tag, alice), "the answer");
    skipped = 4 * MINUTE;
    finish(alice, stranger, slow);
    await until(() => peers(alice).length === 1, "Slow is in");
    const told = sentBy("admit");
    await letIn(alice, "Bob");
    expect(told.filter((m) => m.to === "Bob").map((m) => m.hs1)).toContain(slow.digest);
    skipped = 6 * MINUTE;
    await letIn(alice, "Carol");
    expect(told.filter((m) => m.to === "Carol").map((m) => m.hs1)).not.toContain(slow.digest);
    // It is still known as used: five minutes from there.
    expect(verdictOf(alice, slow.digest)).toBe("entered");
  });

  test("a refusal lasts as long as its knock keeps coming", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const dave = stranger.request("Dave");
    dave.knock();
    await until(() => names(alice).length === 1, "the knock");
    answer(alice, "refuse", "Dave");
    await settle();
    for (const minutes of [4, 8, 12]) {
      skipped = minutes * MINUTE;
      dave.knock();
      await settle();
      expect(names(alice)).toEqual([]);
    }
    skipped = 18 * MINUTE;
    dave.knock();
    await until(() => names(alice).length === 1, "asked again after a silence");
  });

  test("two people at the door under one name are both flagged", async () => {
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const flagged = () =>
      alice.room.knocks.value
        .filter((k) => k.sameName)
        .map((k) => k.name)
        .sort();
    stranger.request("Bob").knock();
    await until(() => names(alice).length === 1, "Bob");
    expect(flagged()).toEqual([]);
    for (const name of ["bob", "", "", "Carol"]) stranger.request(name).knock();
    await until(() => names(alice).length === 5, "the others");
    expect(flagged()).toEqual(["Bob", "bob"]);
    answer(alice, "refuse", "Bob");
    expect(flagged()).toEqual([]);
    // A member who takes the name counts as well.
    answer(alice, "accept", "bob");
    stranger.request("BOB").knock();
    await until(() => names(alice).includes("BOB"), "BOB");
    expect(flagged()).toEqual([]);
    crowd(alice, 1);
    (alice.room.peers.value[0] as PeerConn).name.value = "bob";
    expect(flagged()).toEqual(["BOB"]);
  });
});

/**
 * Bob is in, and answers Gina who was let in too, while she answers him. His tag is the smaller
 * one: he gives way.
 */
describe("two guests who answer each other", () => {
  async function meetHalfway(hold: boolean) {
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const bob = await letIn(alice, "Bob");
    let tag = hush().randomTag();
    while (toHex(tag) < toHex(bob.rdv.tag)) tag = hush().randomTag();
    if (hold) {
      const Slow = globalThis.RTCPeerConnection;
      globalThis.RTCPeerConnection = class extends (Slow as unknown as new (
        c?: object,
      ) => {
        setLocalDescription(d: { type: string }): Promise<void>;
      }) {
        // As while a browser looks for its addresses: closing the connection does not fail it.
        override async setLocalDescription(d: { type: string }) {
          await super.setLocalDescription(d);
          if (d.type === "offer") await held;
        }
      } as unknown as typeof RTCPeerConnection;
    }
    const gina = stranger.request("Gina", undefined, { tag: toB64u(tag) });
    gina.knock(tag);
    await until(() => names(bob).includes("Gina"), "Gina knocks");
    const before = connections;
    answer(bob, "accept", "Gina");
    await until(() => connections > before, "Bob prepares his answer");
    const asked = stranger.kinds(Kind.KNOCK).find((e) => equalBytes(e.from, bob.rdv.tag));
    if (!asked) throw new Error("Bob did not knock");
    const read = stranger.secrets.creatorReadHs1(asked.body.slice(8)) as {
      state: LinkCreatorPending;
    };
    const { hs2 } = read.state.writeHs2(
      encodeJson({ v: 1, name: "Gina", sdp: "v=0\r\na=x-fake:0\r\n" }),
    ) as { hs2: Uint8Array };
    const from = (kind: number) =>
      stranger.kinds(kind, tag).filter((e) => equalBytes(e.from, bob.rdv.tag));
    return { stranger, bob, gina: { ...gina, tag }, hs2, from, release };
  }

  test("the answer still being prepared gives way, and does not come back", async () => {
    const { stranger, bob, gina, hs2, from, release } = await meetHalfway(true);
    stranger.say(gina.tag, Kind.HS2, hs2, bob.rdv.tag);
    await until(() => from(Kind.HS3).length > 0, "Bob takes hers");
    release();
    await settle();
    expect(from(Kind.HS2)).toEqual([]);
    expect(peers(bob)).toEqual(["Alice", "Gina"]);
    gina.knock(gina.tag);
    await settle();
    expect(from(Kind.HS2)).toEqual([]);
  });

  test("an answer that does not open changes nothing", async () => {
    const { stranger, bob, gina, hs2, from } = await meetHalfway(false);
    await until(() => from(Kind.HS2).length === 1, "Bob's answer");
    const forged = hs2.slice();
    forged[forged.length - 1] = (forged.at(-1) ?? 0) ^ 1;
    stranger.say(gina.tag, Kind.HS2, forged, bob.rdv.tag);
    await settle();
    expect(from(Kind.HS3)).toEqual([]);
    finish(bob, stranger, gina);
    await until(() => peers(bob).includes("Gina"), "his answer still holds");
  });
});

describe("files shared under the id", () => {
  const entry = (path: string, text = path) => ({ file: new File([text], "x"), path });
  /** Files a member was offered, as they show in its conversation. */
  const got = (m: Member): FileItem[] =>
    m.room.items.value.flatMap((i) => (i.from && i.file ? [i.file] : []));
  const paths = (m: Member) => got(m).map((f) => f.path ?? f.name);
  const shared = (m: Member) => m.room.items.value.filter((i) => m.room.isShared(i.id));
  const direct = (m: Member) => m.room.peers.value.every((p) => p.state.value === "direct");
  /** A bit more than what an offer waits for once the direct link is open. */
  const offersSettle = () => pause(800);

  const realSend = PeerConn.prototype.send;
  /** Offers made, whether or not the other side shows them. */
  let offers: string[] = [];
  beforeEach(() => {
    offers = [];
    PeerConn.prototype.send = function (lane, data) {
      const m = lane === Lane.CHAT ? decodeChat(data) : null;
      if (m?.t === "file") offers.push(`${this.name.value}: ${m.path ?? m.name}`);
      return realSend.call(this, lane, data);
    };
  });
  afterEach(() => {
    PeerConn.prototype.send = realSend;
  });

  test("are offered once to each person who enters, and ordinary files are not", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    await until(() => direct(alice), "a direct link");
    await alice.room.sendText("before you came");
    await alice.room.sendFile(new File(["chat"], "chat.txt"));
    await alice.room.share([entry("album/a.txt"), entry("album/2024/b.txt")]);
    await until(() => paths(bob).length === 3, "Bob is offered them");
    expect(paths(bob)).toEqual(["chat.txt", "album/a.txt", "album/2024/b.txt"]);
    const carol = await letIn(alice, "Carol");
    const dave = await letIn(alice, "Dave");
    const both = ["album/a.txt", "album/2024/b.txt"];
    await until(() => [carol, dave].every((m) => paths(m).length === 2), "the others are too");
    await offersSettle();
    expect(paths(carol)).toEqual(both);
    expect(paths(dave)).toEqual(both);
    expect(carol.room.items.value.some((i) => i.text === "before you came")).toBe(false);
    const all = ["Bob", "Carol", "Dave"].flatMap((n) => both.map((path) => `${n}: ${path}`));
    expect(offers.sort()).toEqual(["Bob: chat.txt", ...all].sort());
  });

  test("are not offered before the approval, however long the request waits", async () => {
    // Bob asks before the room is open: nobody hears him yet.
    const bob = person("Bob", "joiner");
    await settle();
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    await alice.room.share([entry("secret.txt")]);
    bob.resend();
    await until(() => names(alice).length === 1, "Bob knocks");
    await offersSettle();
    expect(offers).toEqual([]);
    expect(connections).toBe(0);
    expect(stranger.kinds(Kind.SESSION)).toEqual([]);
    expect(paths(bob)).toEqual([]);
    const carol = person("Carol", "joiner");
    await until(() => names(alice).length === 2, "Carol knocks");
    answer(alice, "refuse", "Carol");
    answer(alice, "accept", "Bob");
    await until(() => paths(bob).length === 1, "Bob is offered the file");
    await offersSettle();
    expect(paths(carol)).toEqual([]);
    expect(offers).toEqual(["Bob: secret.txt"]);
  });

  test("are not offered once retracted, expired, or the room is over", async () => {
    const alice = person("Alice", "creator");
    const hashed = alice.room.share([entry("kept.txt"), entry("retracted.txt")]);
    expect(alice.room.sharing).toBe(true); // from the moment they are chosen
    await hashed;
    await alice.room.share([entry("short.txt")], 60);
    const retracted = shared(alice).find((i) => i.file?.path === "retracted.txt");
    await alice.room.retract(retracted?.id ?? "");
    const bob = await letIn(alice, "Bob");
    await until(() => paths(bob).length === 2, "Bob is offered what is left");
    expect(paths(bob)).toEqual(["kept.txt", "short.txt"]);
    // What is left of the timer goes with the offer: it ends for everyone at the same time.
    const ends = (m: Member) => m.room.items.value.find((i) => i.file?.path === "short.txt");
    expect(ends(bob)?.expiresAt ?? 0).toBeLessThanOrEqual((ends(alice)?.expiresAt ?? 0) + 2000);
    skipped += MINUTE;
    const carol = await letIn(alice, "Carol");
    await until(() => paths(carol).length > 0, "Carol too");
    await offersSettle();
    expect(paths(carol)).toEqual(["kept.txt"]);
    expect(alice.room.sharing).toBe(true);
    alice.room.end();
    expect(alice.room.sharing).toBe(false);
    const before = offers.length;
    await alice.room.share([entry("late.txt")]);
    await offersSettle();
    expect(offers).toHaveLength(before);
  });

  test("stay however long the conversation, which has a bound of its own", async () => {
    const alice = person("Alice", "creator");
    await alice.room.share([entry("a.txt"), entry("b.txt"), entry("c.txt")], 0);
    for (let i = 0; i < MAX_ITEMS + 50; i++) alice.room.announce(`line ${i}`);
    expect(notices(alice)).toHaveLength(MAX_ITEMS);
    expect(notices(alice)[0]).toBe("line 50");
    expect(shared(alice).map((i) => i.file?.path)).toEqual(["a.txt", "b.txt", "c.txt"]);
    const bob = await letIn(alice, "Bob");
    await until(() => paths(bob).length === 3, "Bob is offered them all");
    expect(alice.room.canShare(4093)).toBe(true);
    expect(alice.room.canShare(4094)).toBe(false);
  });

  test("come with their end, for whoever wants to know it has them all", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    await until(() => direct(alice), "a direct link");
    const heard: unknown[] = [];
    const record = bob.room as unknown as {
      onMessage(p: PeerConn, lane: number, d: Uint8Array): void;
    };
    const real = record.onMessage.bind(record);
    record.onMessage = (p, lane, d) => {
      const m = JSON.parse(new TextDecoder().decode(d)) as Record<string, unknown>;
      if (lane === Lane.CHAT) heard.push(m.t === "file" ? m.path : m);
      real(p, lane, d);
    };
    const more = { t: "shared", more: true };
    const end = { t: "shared", more: false, missing: 1 };
    const broken = new File(["x"], "gone.txt");
    broken.stream = () => {
      throw new Error("NotReadableError");
    };
    await alice.room.share([entry("a.txt"), { file: broken, path: "gone.txt" }, entry("b.txt")]);
    await until(() => heard.length >= 4, "the first ones");
    expect(heard).toEqual([more, "a.txt", "b.txt", end]);
    await alice.room.share([entry("c.txt")]);
    await until(() => heard.length >= 7, "one more");
    expect(heard.slice(4)).toEqual([more, "c.txt", end]);
    // What is missing shows, once.
    const lost = "1 file(s) could not be read by the sender.";
    expect(notices(bob).filter((n) => n === lost)).toHaveLength(1);
    expect(bob.room.items.value.filter((i) => i.from).map((i) => i.file?.path)).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
    ]);
    // Someone who comes later hears it before any offer.
    const said = sentBy("shared");
    const carol = await letIn(alice, "Carol");
    await until(() => said.filter((m) => m.to === "Carol").length === 2, "Carol hears the end");
    expect(said.filter((m) => m.to === "Carol").map((m) => m.more)).toEqual([true, false]);
    await until(() => paths(carol).length === 3, "Carol has them");
    expect(notices(carol)).toContain(lost);
  });

  test("a room without any says nothing about them", async () => {
    const said = sentBy("shared");
    const alice = person("Alice", "creator");
    await letIn(alice, "Bob");
    await until(() => direct(alice), "a direct link");
    await offersSettle();
    expect(said).toEqual([]);
  });

  test("never go through a server: the receiver is told at once", async () => {
    expect(blossomServers().length).toBeGreaterThan(0);
    const contacted: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: unknown) => {
      contacted.push(String(u));
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    try {
      const alice = person("Alice", "creator");
      const bob = await letIn(alice, "Bob");
      await until(() => direct(alice) && direct(bob), "a direct link");
      await alice.room.share([entry("a.txt")]);
      await until(() => got(bob).length === 1, "the offer");
      alice.room.peers.value[0]?.rtc?.close();
      const relayed = (m: Member) => m.room.peers.value[0]?.state.value === "relay";
      await until(() => relayed(alice) && relayed(bob), "no direct link any more");
      const [item] = got(bob);
      if (!item) throw new Error("no offer");
      bob.room.download(item);
      expect(item.state.value).toBe("downloading");
      await until(() => item.state.value === "failed", "the refusal");
      expect(item.sealed.value).toBe(false);
      expect(contacted).toEqual([]);
      // Someone who comes without a direct link still sees what there is.
      expect(alice.room.sharing).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("are taken all at once, each under a path of its own", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    await until(() => direct(alice) && direct(bob), "a direct link");
    await alice.room.share([entry("d/a.txt", "one"), entry("D/A.txt", "two"), entry("e", "")]);
    await until(() => got(bob).length === 3, "the offers");
    const saved: string[] = [];
    let at = "";
    let closed = false;
    await pull(
      bob.room,
      got(bob),
      {
        begin: async (_i, f) => {
          at = f.path;
          saved.push(`${at}=`);
        },
        write: async (d) => {
          saved[saved.length - 1] += new TextDecoder().decode(d);
        },
        end: async () => {},
        close: async () => {
          closed = true;
        },
        abort: async () => {},
      },
      { progress: () => {}, gone: () => false },
    );
    expect(saved).toEqual(["d/a.txt=one", "D/A (2).txt=two", "e="]);
    expect(closed).toBe(true);
    expect(shared(alice).some((i) => i.file?.delivered.value)).toBe(false);
    for (const f of got(bob)) await bob.room.acknowledgeFile(f);
    await until(() => shared(alice).every((i) => i.file?.delivered.value === true), "delivered");
  });

  test("a file that cannot be read any more does not hold back the others", async () => {
    const alice = person("Alice", "creator");
    const bob = await letIn(alice, "Bob");
    const broken = new File(["x"], "gone.txt");
    broken.stream = () => {
      throw new Error("NotReadableError");
    };
    await alice.room.share([{ file: broken, path: "gone.txt" }, entry("here.txt")]);
    await until(() => got(bob).length === 1, "the other one");
    expect(paths(bob)).toEqual(["here.txt"]);
    expect(shared(alice).map((i) => i.file?.state.value)).toEqual(["failed", "sent"]);
  });

  test("someone who enters hears that files are missing, even when all of them are", async () => {
    const alice = person("Alice", "creator");
    const broken = new File(["x"], "gone.txt");
    broken.stream = () => {
      throw new Error("NotReadableError");
    };
    const files = [1, 2].map((n) => ({ file: broken, path: `${n}.txt` }));
    await alice.room.share(files);
    const said = sentBy("shared");
    const bob = await letIn(alice, "Bob");
    await until(() => said.length > 0, "Bob is told");
    await offersSettle();
    expect(said.map(({ more, missing }) => ({ more, missing }))).toEqual([
      { more: false, missing: 2 },
    ]);
    expect(notices(bob)).toContain("2 file(s) could not be read by the sender.");
  });
});

describe("entering with a passphrase", () => {
  test("takes the right one, and no approval", async () => {
    const alice = person("Alice", "creator", PASS);
    expect(alice.room.fragment).toBe("3.n.max-team.p");
    expect(await probeRoom(meet(), root)).toBe("passphrase");
    const bob = person("Bob", "joiner", PASS);
    await until(() => peers(alice).length === 1 && peers(bob).length === 1, "Bob enters");
    const carol = person("Carol", "joiner", PASS);
    await until(() => [alice, bob, carol].every((m) => peers(m).length === 2), "a full mesh");
    expect(names(alice)).toEqual([]);
  });

  test("the wrong one gets no answer, nor does a knock", async () => {
    const alice = person("Alice", "creator", PASS);
    const stranger = new Stranger();
    const bob = person("Bob", "joiner", "another passphrase");
    const guest = stranger.request("Carol");
    guest.knock();
    stranger.say(guest.tag, Kind.HS1, guest.hs1);
    new Stranger(PASS).request("Dave").knock(); // the right one, but it does not knock
    // Refusals belong to the other kind of room: forged, one must not end the wait.
    stranger.say(hush().randomTag(), Kind.TAKEN, new Uint8Array(0), bob.rdv.tag);
    await settle();
    expect(names(alice)).toEqual([]);
    expect(peers(alice)).toEqual([]);
    expect(bob.room.status.value).toBe("waiting");
    expect(bob.room.isMember()).toBe(false);
    expect(stranger.kinds(Kind.HS2)).toEqual([]);
    expect(connections).toBe(0);
  });

  test("a request serves once, and the same tab can come back with another", async () => {
    const alice = person("Alice", "creator", PASS);
    const stranger = new Stranger();
    const bob = person("Bob", "joiner", PASS);
    await until(() => peers(alice).length === 1, "Bob enters");
    const hs1 = stranger.kinds(Kind.HS1)[0];
    if (!hs1) throw new Error("no HS1 heard");
    const answers = stranger.kinds(Kind.HS2).length;
    bob.room.end();
    await until(() => peers(alice).length === 0, "Bob left");
    stranger.say(hs1.from, Kind.HS1, hs1.body);
    await settle();
    expect(stranger.kinds(Kind.HS2)).toHaveLength(answers);
    const again = RoomConversation.start(bob.rdv, root, {
      id: ID,
      role: "joiner",
      passphrase: PASS,
      name: () => "Bob",
    });
    open.push({ close: () => again.end() });
    await until(() => again.status.value === "open", "Bob is back");
  });

  test("decisions about knocks mean nothing there", async () => {
    const alice = person("Alice", "creator", PASS);
    const bob = person("Bob", "joiner", PASS);
    await until(() => peers(alice).length === 1 && peers(bob).length === 1, "Bob enters");
    await settle();
    const kept = (alice.room as unknown as { decisions: Map<string, unknown> }).decisions;
    const before = kept.size;
    const hs1 = toB64u(crypto.getRandomValues(new Uint8Array(32)));
    await bob.room.peers.value[0]?.send(Lane.CTRL, encodeJson({ t: "admit", hs1 }));
    await settle();
    expect(kept.size).toBe(before);
  });

  test("of two rooms under one id, only the one looked for counts", async () => {
    person("Alice", "creator");
    expect(await probeRoom(meet(), root, { only: "approval" })).toBe("approval");
    skipped = 1000; // she answers again
    let stopped = false;
    setTimeout(() => (stopped = true), 1000);
    expect(
      await probeRoom(meet(), root, { only: "passphrase", stopped: () => stopped }),
    ).toBeNull();
  });
});
