import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { FakePC } from "../../test/fake-rtc";
import { MemoryBus } from "../../test/memory-transport";
import {
  type Channel,
  hush,
  Kind,
  Lane,
  type LinkCreatorPending,
  type LinkJoiner,
  type LinkSecrets,
  loadCore,
  type OpenedEnvelope,
  openEnvelope,
  type RoomRoot,
} from "../core/wasm";
import { concat, equalBytes, fromB64u, toB64u, toHex, u64 } from "../lib/bytes";
import { Rendezvous } from "../net/rendezvous";
import { DEFAULT_SIGNAL_CONFIG } from "../signal/mux";
import { encodeJson } from "./protocol";
import { MAX_KNOCKS, probeRoom, RoomConversation } from "./room";

const ID = "max-team";
const PASS = "correct horse battery";
const MINUTE = 60_000;

// A proof of work takes a fraction of a second here, and several on a slow machine.
setDefaultTimeout(60_000);

const realPC = globalThis.RTCPeerConnection;
const realNow = Date.now;
/** WebRTC connections made: each one contacts STUN servers. */
let connections = 0;
/** Moves the clock, not the timers (the once-a-second sweep still runs). */
let skipped = 0;
let bus: MemoryBus;
let root: RoomRoot;
const open: { close(): void }[] = [];

beforeAll(async () => {
  await loadCore();
  root = new (hush().RoomRoot)(ID);
});
beforeEach(() => {
  bus = new MemoryBus();
  connections = 0;
  skipped = 0;
  Date.now = () => realNow() + skipped;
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
  request(name: string, day = hush().utcDay(Date.now())) {
    const start = this.secrets.joinerStart(encodeJson({ v: 1, name })) as {
      state: LinkJoiner;
      hs1: Uint8Array;
    };
    const challenge = this.secrets.knockChallenge(day, start.hs1);
    const nonce = hush().powSolve(challenge, hush().powBits());
    const tag = hush().randomTag();
    const body = concat(u64(nonce), start.hs1);
    return {
      tag,
      hs1: start.hs1,
      digest: toB64u(hush().sha256(start.hs1)),
      body,
      knock: (from = tag) => this.say(from, Kind.KNOCK, body),
    };
  }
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
    const alice = person("Alice", "creator");
    const stranger = new Stranger();
    const guests = Array.from({ length: MAX_KNOCKS + 1 }, (_, i) => stranger.request(`g${i}`));
    for (const g of guests.slice(0, MAX_KNOCKS)) g.knock();
    await until(() => names(alice).length === MAX_KNOCKS, "twenty knocks");
    const extra = guests[MAX_KNOCKS];
    extra?.knock();
    await settle();
    expect(names(alice)).toHaveLength(MAX_KNOCKS);
    expect(names(alice)).not.toContain(`g${MAX_KNOCKS}`);
    // One of them still knocks, though the list is full: it stays, the others go.
    skipped = 20_000;
    guests[3]?.knock();
    await settle();
    skipped = 31_000;
    await until(() => names(alice).length < MAX_KNOCKS, "the silent ones go");
    expect(names(alice)).toEqual(["g3"]);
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
