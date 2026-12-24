/**
 * Named rooms (PROTOCOL.md §10): a group under an id someone chose. The id can be guessed, so it
 * only leads to the room: entering takes the room's passphrase, or the approval of a member.
 *
 *   guest    ──KNOCK {proof of work, HS1}──▶ everyone    (every 6 s, for those who missed it)
 *   member   ──admit {H(HS1)}──────────────▶ the other members, on their sessions
 *   members  ──HS2─────────────────────────▶ guest       (then as in any group)
 *
 * Anything on the channel may come from a stranger: what it can make us keep is bounded, and
 * nothing that costs us (a connection, our addresses in an HS2) happens before the approval.
 */
import { computed, signal } from "@preact/signals";
import {
  type EstablishedResult,
  hush,
  Kind,
  Lane,
  normalizePassphrase,
  type OpenedEnvelope,
  type RoomRoot,
} from "../core/wasm";
import { type DropEntry, MAX_FILES } from "../drop/entries";
import { concat, equalBytes, readU64, toB64u, toHex, u64 } from "../lib/bytes";
import type { Rendezvous } from "../net/rendezvous";
import { t } from "../ui/i18n-room";
import { type ChatHooks, type ChatItem, MAX_ITEMS, type Pending } from "./chat";
import { Conversation, GROUP_RESENDS, MAX_GROUP } from "./conversation";
import { type FileItem, fileOffer, hashFile } from "./files";
import type { PeerConn } from "./peer";
import { decodeHello, encodeJson, type HelloPayload } from "./protocol";

const LOOKUP_MS = 2000;
const LOOKUP_TRIES = 3;
/** At most one answer per second to those who ask whether the room is open. */
const HERE_MS = 1000;
/** Knocks waiting for an answer, and how long one is kept once its guest falls silent. */
export const MAX_KNOCKS = 20;
const KNOCK_MS = 30_000;
/** Decisions remembered, and for how long. The oldest go first, whoever they come from. */
const MAX_DECISIONS = 64;
const DECISION_MS = 5 * 60_000;
/** With a passphrase: how far the clock of a request may be from ours, and when a guest renews it. */
const REQUEST_MS = 10 * 60_000;
const RENEW_MS = 5 * 60_000;
/** With a passphrase: requests that were used, remembered longer than they could be sent again. */
export const MAX_USED = 1024;
const USED_MS = 2 * REQUEST_MS;
/** Without a direct link, a member hears from us at least this often. */
const ALIVE_MS = 60_000;
/** A refused guest still knocking missed our TAKEN: it is told again, at most this often. */
const TAKEN_MS = 5000;
/** A direct link may open on the other side a moment after ours, which loses what we send first. */
const SETTLE_MS = 500;

/** How a room is entered. */
export type RoomEntry = "passphrase" | "approval";

/** Someone asking to enter. The name is what they typed: nothing proves it. */
export interface Knock {
  /** H(HS1), base64url: what an approval is about. */
  digest: string;
  name: string;
  /** Someone in the room (or their connection that was lost), or at its door, has that name too. */
  sameName: boolean;
}

interface WaitingKnock {
  digest: string;
  name: string;
  /** Its HS1, under the first tag that sent it: the one we would answer. */
  hs1: OpenedEnvelope;
  last: number;
}

interface Decision {
  /** `entered`: admitted and connected since, so this HS1 is spent. */
  verdict: "admit" | "refuse" | "entered";
  /** Our own user decided it. Only those are told to newcomers (see `addPeer`). */
  ours: boolean;
  /** When it was decided, and until when it is remembered. */
  at: number;
  until: number;
  /** The tag it holds for, once its knock came. */
  tag?: Uint8Array;
  /** Who admitted a knock we have not seen yet. */
  by?: string;
  /** When we last told them that we refused. */
  told?: number;
}

/** What a member was offered of the files shared under the id. */
interface Desk {
  offered: Set<string>;
  /** It was told that more files come, and how many could not be read. */
  more: boolean;
  missing: number;
  /** Offers are being sent, and the list changed since. */
  busy: boolean;
  again: boolean;
}

const digestOf = (hs1: Uint8Array): string => toB64u(hush().sha256(hs1));

/**
 * Asks whether a room is open, for about 6 s: how it is entered, or null when nobody answers.
 * A passphrase room and an approval room can share an id: `only` ignores the other kind.
 */
export async function probeRoom(
  rendezvous: Rendezvous,
  root: RoomRoot,
  opts: { only?: RoomEntry; stopped?: () => boolean } = {},
): Promise<RoomEntry | null> {
  const channel = root.channel();
  let found: RoomEntry | null = null;
  let wake = () => {};
  const off = rendezvous.listen(channel, (env) => {
    if (env.kind !== Kind.HERE || !env.to || env.body.length !== 1 || found) return;
    const entry = (["passphrase", "approval"] as const)[env.body[0] as number];
    if (!entry || (opts.only && entry !== opts.only)) return;
    found = entry;
    wake();
  });
  for (let i = 0; i < LOOKUP_TRIES && !found && !opts.stopped?.(); i++) {
    rendezvous.send(channel, Kind.LOOKUP, new Uint8Array(0));
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, LOOKUP_MS);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  off();
  channel.free();
  return found;
}

export class RoomConversation extends Conversation {
  readonly entry: RoomEntry = this.fragment.endsWith(".p") ? "passphrase" : "approval";
  /** Who is asking to enter, oldest first. */
  readonly knocks = computed<Knock[]>(() => {
    const list = this.atDoor.value;
    return list.map(({ digest, name }) => ({
      digest,
      name,
      sameName:
        !!name &&
        (this.uniqueName(name, null) !== name ||
          list.some((k) => k.digest !== digest && k.name.toLowerCase() === name.toLowerCase())),
    }));
  });
  /** Others knocked while the list was full: they are not shown, and keep knocking. */
  readonly crowded = signal(false);
  private crowdedAt = 0;
  private readonly atDoor = signal<WaitingKnock[]>([]);
  private readonly waiting = new Map<string, WaitingKnock>();
  private readonly decisions = new Map<string, Decision>();
  /** With a passphrase: the requests that led to a session, and until when that matters. */
  private readonly used = new Map<string, number>();
  /** Our own user locked the room, and nobody unlocked it since. */
  private weLocked = false;
  private askedAt = 0;
  /** Let in once: we belong to the room from then on, even alone in it. */
  private entered = false;
  private sendsInside = 0;
  private knock: { day: number; body: Uint8Array } | null = null;
  private lastHere = 0;
  /** Files offered to whoever enters, by id, and which of them each peer was offered. */
  private readonly shared = new Map<string, ChatItem & { file: FileItem }>();
  private readonly desks = new WeakMap<PeerConn, Desk>();
  /** How many files each member said it could not read. */
  private readonly missing = new WeakMap<PeerConn, number>();
  private readonly warn = (e: Event) => {
    if (this.sharing) e.preventDefault();
  };
  /**
   * A room is not resumed after a reload: without a word, we would stay in it for the others, next
   * to ourselves once back. A page kept in the browser's cache is still in.
   */
  private readonly leave = (e: Event) => {
    if (!(e as PageTransitionEvent).persisted) for (const p of this.peers.value) p.farewell();
  };
  private readonly unwatch = this.locked.subscribe((locked) => {
    if (locked) this.dropKnocks();
    else this.weLocked = false;
  });

  /**
   * Opens a room, or asks to enter one. Slow: Argon2id with a passphrase, a proof of work to ask
   * for an approval.
   */
  static start(
    rendezvous: Rendezvous,
    root: RoomRoot,
    opts: {
      id: string;
      role: "creator" | "joiner";
      passphrase?: string;
      name: () => string;
      ttl?: number;
    },
    hooks: ChatHooks = {},
  ): RoomConversation {
    const fragment = hush().roomFragment(opts.id, !!opts.passphrase);
    const secrets = root.secrets(
      opts.passphrase ? normalizePassphrase(opts.passphrase) : undefined,
    );
    const c = new RoomConversation(fragment, secrets, opts.role, rendezvous, opts.name, hooks);
    c.ttl.value = opts.ttl ?? 0;
    addEventListener("pagehide", c.leave);
    if (opts.role === "joiner") c.startJoin();
    return c;
  }

  get id(): string {
    return this.secrets.room ?? "";
  }

  // ----------------------------------------------------------------------------------------
  // Files shared under the id

  /**
   * Messages have their own bound, and so do the files of a folder someone offers. What we share
   * under the id stays, however long the conversation: it ends when it is withdrawn, or expires.
   */
  protected override excess(items: ChatItem[]): ChatItem[] {
    const others = items.filter((i) => !this.shared.has(i.id));
    const oldest = (list: ChatItem[], max: number) => list.slice(0, Math.max(0, list.length - max));
    return [
      ...oldest(
        others.filter((i) => i.file),
        MAX_FILES,
      ),
      ...oldest(
        others.filter((i) => !i.file),
        MAX_ITEMS,
      ),
    ];
  }

  protected override forget(i: ChatItem): void {
    super.forget(i);
    this.shared.delete(i.id);
  }

  /** Files are offered to whoever enters, or about to be: they are gone once this page is. */
  get sharing(): boolean {
    if (this.finished) return false;
    for (const [id, item] of this.shared)
      if (this.outgoing.has(id) || item.file.state.value === "sending") return true;
    return false;
  }

  /** Whether `n` more files can be shared. */
  canShare(n: number): boolean {
    return this.shared.size + n <= MAX_FILES;
  }

  isShared(id: string): boolean {
    return this.shared.has(id);
  }

  /**
   * Offers files to everyone in the room, then to each person who enters it later, unlike
   * `sendFile`. No copy of them is ever left on a server. All are offered at once when the last
   * one is hashed, so that the others see a whole folder rather than its beginning.
   */
  async share(entries: DropEntry[], ttl = this.ttl.value): Promise<void> {
    if (this.finished) return;
    const items = entries.map((e) => ({ file: e.file, item: this.ownFile(e.file, e.path, ttl) }));
    for (const { item } of items) this.shared.set(item.id, item);
    this.setItems([...this.items.value, ...items.map((i) => i.item)]);
    addEventListener("beforeunload", this.warn);
    for (const p of this.live()) this.tellMore(p, true);
    for (const { file, item } of items) {
      try {
        item.file.sha256 = await hashFile(file);
      } catch {
        item.file.state.value = "failed"; // moved or changed since it was chosen
      }
      if (this.finished) return;
    }
    for (const { file, item } of items) {
      if (item.file.state.value === "failed") continue;
      item.file.state.value = "sent";
      if (this.shared.has(item.id)) this.outgoing.set(item.id, file);
    }
    for (const p of this.live()) void this.offerShared(p);
  }

  private desk(peer: PeerConn): Desk {
    let desk = this.desks.get(peer);
    if (!desk) {
      desk = { offered: new Set(), more: false, missing: 0, busy: false, again: false };
      this.desks.set(peer, desk);
    }
    return desk;
  }

  /**
   * Tells a peer whether more shared files come, or how many it will not get: it cannot know
   * otherwise that it has them all.
   */
  private tellMore(peer: PeerConn, more: boolean): void {
    const desk = this.desk(peer);
    let missing = 0;
    if (!more)
      for (const { file } of this.shared.values()) if (file.state.value === "failed") missing++;
    if (desk.more === more && (more || desk.missing === missing)) return;
    desk.more = more;
    if (!more) desk.missing = missing;
    const data = encodeJson({ t: "shared", more, ...(missing ? { missing } : {}) });
    void peer.send(Lane.CHAT, data).catch(() => {});
  }

  protected override onShared(peer: PeerConn, more: boolean, missing: number): void {
    if (more || this.missing.get(peer) === missing) return;
    this.missing.set(peer, missing);
    if (missing) this.notice(t("sharedMissing", { n: missing }));
  }

  /** Offers a peer the shared files it was not offered yet. It is in the room: it has a session. */
  private async offerShared(peer: PeerConn): Promise<void> {
    // While connecting, frames wait in a short queue: a folder would not fit in it.
    if (peer.state.value === "connecting") return;
    const desk = this.desk(peer);
    desk.again = true;
    if (desk.busy) return;
    desk.busy = true;
    while (desk.again) {
      desk.again = false;
      for (const item of this.shared.values()) {
        const left = item.expiresAt ? Math.ceil((item.expiresAt - Date.now()) / 1000) : undefined;
        if (desk.offered.has(item.id) || !this.outgoing.has(item.id) || (left ?? 1) <= 0) continue;
        this.tellMore(peer, true);
        desk.offered.add(item.id);
        try {
          await peer.send(Lane.CHAT, fileOffer(item.file, item.ts, left));
        } catch {
          return; // it left
        }
      }
    }
    desk.busy = false;
    if (this.finished) return;
    for (const item of this.shared.values()) if (item.file.state.value === "sending") return;
    this.tellMore(peer, false);
  }

  protected override onPeerState(peer: PeerConn): void {
    super.onPeerState(peer);
    const state = peer.state.value;
    if (state === "direct") setTimeout(() => void this.offerShared(peer), SETTLE_MS);
    else if (state === "relay") void this.offerShared(peer);
  }

  protected override sealable(id: string): boolean {
    return !this.shared.has(id);
  }

  // ----------------------------------------------------------------------------------------
  // Asking to enter

  /** Bound to us and dated: nobody else can use it, nor send it again much later. */
  protected override askHello(): Uint8Array {
    this.askedAt = Date.now();
    return this.hello({ at: this.askedAt, tag: toB64u(this.rendezvous.tag) });
  }

  protected override trusts(hello: HelloPayload | null, env: OpenedEnvelope): boolean {
    if (hello?.tag !== toB64u(env.from)) return false;
    return (
      this.entry === "approval" ||
      (hello.at !== undefined && Math.abs(Date.now() - hello.at) <= REQUEST_MS)
    );
  }

  override isMember(): boolean {
    return this.role === "creator" || this.entered;
  }

  protected override stillAsking(): boolean {
    if (!this.entered) return true;
    if (++this.sendsInside <= GROUP_RESENDS) return true;
    // One more round for the last answers, then no HS2 is taken any more: anyone who guesses the
    // id could send one, and would sit in the room, in our eyes only, without any approval.
    if (this.sendsInside > GROUP_RESENDS + 1) {
      this.joiner?.free();
      this.joiner = null;
    }
    return false;
  }

  protected override sendHs1(hs1: Uint8Array): void {
    if (this.entry === "passphrase") {
      // Members refuse an old one. Theirs may be on its way to us: that one is still good.
      const stale = !this.entered && !this.joining && Date.now() - this.askedAt >= RENEW_MS;
      super.sendHs1(stale ? this.ask() : hs1);
      return;
    }
    const core = hush();
    const day = core.utcDay(Date.now());
    if (this.knock?.day !== day) {
      const nonce = core.powSolve(this.secrets.knockChallenge(day, hs1), core.powBits());
      this.knock = { day, body: concat(u64(nonce), hs1) };
    }
    this.rendezvous.send(this.channel, Kind.KNOCK, this.knock.body);
  }

  // ----------------------------------------------------------------------------------------
  // The channel

  protected override onEnvelope(env: OpenedEnvelope): void {
    if (this.finished) return;
    switch (env.kind) {
      case Kind.LOOKUP:
        this.onLookup(env.from);
        return;
      case Kind.KNOCK:
        this.onKnock(env);
        return;
      case Kind.TAKEN:
        // Anyone can forge it, so it only stops who is not in, nor being answered.
        if (env.to && this.entry === "approval" && !this.isMember() && this.joining === 0) {
          this.status.value = "refused";
          this.finish();
        }
        return;
      case Kind.HS1:
        // Alone, it asks for no approval. In a passphrase room, one is good for one session.
        if (this.entry === "approval" || this.wasUsed(digestOf(env.body))) return;
        break;
    }
    super.onEnvelope(env);
  }

  private onLookup(from: Uint8Array): void {
    const now = Date.now();
    if (!this.isMember() || now - this.lastHere < HERE_MS) return;
    this.lastHere = now;
    const body = new Uint8Array([this.entry === "passphrase" ? 0 : 1]);
    this.rendezvous.send(this.channel, Kind.HERE, body, { to: from });
  }

  /** Nobody can come in: no use in asking. Someone away gives their place to who is let in. */
  private get closed(): boolean {
    return this.locked.value || this.peers.value.length - this.away().length >= MAX_GROUP - 1;
  }

  /** Members who may be gone without a word, the one silent for longest first. */
  private away(): PeerConn[] {
    const now = Date.now();
    return this.live()
      .filter((p) => p.isAway(now))
      .sort((a, b) => a.silentSince(now) - b.silentSince(now));
  }

  protected override hasRoom(freed = 0): boolean {
    return super.hasRoom(freed + this.away().length);
  }

  protected override makeRoom(): boolean {
    if (super.makeRoom()) return true;
    const gone = this.away()[0];
    if (!gone) return false;
    this.peers.value = this.peers.value.filter((p) => p !== gone);
    gone.end();
    return super.makeRoom();
  }

  /** Someone asks to enter. The cheapest checks go first: a stranger can send any number. */
  private onKnock(env: OpenedEnvelope): void {
    if (this.entry !== "approval" || !this.isMember() || this.closed) return;
    if (env.body.length <= 8 || this.hasPeer(env.from)) return;
    const now = Date.now();
    const hs1: OpenedEnvelope = { ...env, kind: Kind.HS1, body: env.body.slice(8) };
    const digest = digestOf(hs1.body);
    const waiting = this.waiting.get(digest);
    if (waiting) {
      if (equalBytes(waiting.hs1.from, env.from)) waiting.last = now;
      return;
    }
    const decision = this.decision(digest);
    if (decision?.tag && !equalBytes(decision.tag, env.from)) return;
    // Refused, and still knocking: it stays refused.
    if (decision?.verdict === "refuse") decision.until = now + DECISION_MS;
    if (decision?.tag) {
      if (decision.verdict === "admit") void this.onHs1(hs1, toHex(env.from));
      else if (decision.told && now - decision.told >= TAKEN_MS) this.sendTaken(decision);
      return;
    }
    if (decision && decision.verdict !== "admit") return;
    if (!this.isStamped(env.body, hs1.body)) return;
    if (!decision && this.waiting.size >= MAX_KNOCKS) {
      this.crowdedAt = now;
      this.crowded.value = true;
      return;
    }
    const name = this.readName(hs1);
    if (name === null) return;
    if (decision) {
      // Admitted by another member before we heard the knock.
      decision.tag = env.from;
      this.notice(t("letInBy", { by: decision.by ?? "", name: name || t("guest") }));
      void this.onHs1(hs1, toHex(env.from));
      return;
    }
    this.waiting.set(digest, { digest, name, hs1, last: now });
    this.showKnocks();
  }

  private isStamped(body: Uint8Array, hs1: Uint8Array): boolean {
    const core = hush();
    let nonce: number;
    try {
      nonce = readU64(body);
    } catch {
      return false; // no smallest solution is that large
    }
    const today = core.utcDay(Date.now());
    return [today, today - 1].some((day) =>
      core.powCheck(this.secrets.knockChallenge(day, hs1), nonce, core.powBits()),
    );
  }

  /** The name in an HS1, or null when it is not one of this room, or not from who sent it. */
  private readName(hs1: OpenedEnvelope): string | null {
    try {
      const read = this.secrets.creatorReadHs1(hs1.body);
      const { state, payload } = read as { state: { free(): void }; payload: Uint8Array };
      state.free();
      const hello = decodeHello(payload);
      return this.trusts(hello, hs1) ? (hello?.name ?? "") : null;
    } catch {
      return null;
    }
  }

  // ----------------------------------------------------------------------------------------
  // Deciding

  /** Lets someone in, for every member. */
  accept(digest: string): void {
    const knock = this.takeKnock(digest);
    if (!knock) return;
    this.decide(digest, { verdict: "admit", ours: true, tag: knock.hs1.from });
    this.tell(this.live(), "admit", digest);
    this.notice(t("letIn", { name: knock.name || t("guest") }));
    void this.onHs1(knock.hs1, toHex(knock.hs1.from));
  }

  /** Turns someone away, for every member (unless another one lets them in). */
  refuse(digest: string): void {
    const knock = this.takeKnock(digest);
    if (!knock) return;
    const decision = this.decide(digest, {
      verdict: "refuse",
      ours: true,
      tag: knock.hs1.from,
    });
    this.tell(this.live(), "refuse", digest);
    this.notice(t("turnedAway", { name: knock.name || t("guest") }));
    this.sendTaken(decision);
  }

  /** Another member decided. Only an admission changes a decision, and only a refusal. */
  protected override onDecision(peer: PeerConn, verdict: "admit" | "refuse", digest: string): void {
    if (this.entry !== "approval") return;
    const known = this.decision(digest);
    if (known && (verdict === "refuse" || known.verdict !== "refuse")) return;
    const knock = this.takeKnock(digest);
    const tag = knock?.hs1.from ?? known?.tag;
    const by = peer.name.value || t("someone");
    this.decide(digest, { verdict, ours: false, by, ...(tag ? { tag } : {}) });
    if (!knock) return;
    const name = knock.name || t("guest");
    this.notice(t(verdict === "admit" ? "letInBy" : "turnedAwayBy", { by, name }));
    if (verdict === "admit") void this.onHs1(knock.hs1, toHex(knock.hs1.from));
  }

  private tell(peers: PeerConn[], verdict: "admit" | "refuse", digest: string): void {
    const data = encodeJson({ t: verdict, hs1: digest });
    for (const p of peers) void p.send(Lane.CTRL, data).catch(() => {});
  }

  private sendTaken(decision: Decision): void {
    if (!decision.tag) return;
    decision.told = Date.now();
    this.rendezvous.send(this.channel, Kind.TAKEN, new Uint8Array(0), { to: decision.tag });
  }

  private decision(digest: string): Decision | undefined {
    const d = this.decisions.get(digest);
    if (d && d.until <= Date.now()) {
      this.decisions.delete(digest);
      return undefined;
    }
    return d;
  }

  private decide(
    digest: string,
    d: Omit<Decision, "at" | "until"> & { at?: number | undefined },
  ): Decision {
    const now = Date.now();
    const decision = { ...d, at: d.at ?? now, until: now + DECISION_MS };
    this.decisions.delete(digest); // a map keeps the order of the first insertion
    this.decisions.set(digest, decision);
    for (const oldest of this.decisions.keys()) {
      if (this.decisions.size <= MAX_DECISIONS) break;
      this.decisions.delete(oldest);
    }
    return decision;
  }

  private takeKnock(digest: string): WaitingKnock | undefined {
    const knock = this.waiting.get(digest);
    if (this.waiting.delete(digest)) this.showKnocks();
    return knock;
  }

  private dropKnocks(): void {
    if (this.waiting.size === 0) return;
    this.waiting.clear();
    this.showKnocks();
  }

  private showKnocks(): void {
    this.atDoor.value = [...this.waiting.values()];
  }

  /** Whether a request already led to a session, in a room with a passphrase. */
  private wasUsed(digest: string): boolean {
    return (this.used.get(digest) ?? 0) > Date.now();
  }

  // ----------------------------------------------------------------------------------------
  // Handshakes and members

  /**
   * Two guests let in together answer each other's HS1, and would both wait. The smaller tag gives
   * up its own answer, even one still being prepared, and takes the other's.
   */
  protected override yieldsTo(from: string): boolean {
    return (
      (this.creating.has(from) || this.awaitingHs3.has(from)) && toHex(this.rendezvous.tag) < from
    );
  }

  /** The same HS1 opens nothing more: its guest sends it a few times once in, and anyone can. */
  protected override onEntered(hs1: Uint8Array, tag: Uint8Array): void {
    const digest = digestOf(hs1);
    if (this.entry === "passphrase") {
      this.used.set(digest, Date.now() + USED_MS);
      for (const oldest of this.used.keys()) {
        if (this.used.size <= MAX_USED) break;
        this.used.delete(oldest);
      }
      return;
    }
    const known = this.decision(digest);
    this.decide(digest, { verdict: "entered", ours: known?.ours ?? false, at: known?.at, tag });
  }

  /** In a room anyone can answer a guest's knock: the lock it heard of may be a stranger's. */
  protected override tellsLock(): boolean {
    return super.tellsLock() && (this.weLocked || this.entry === "passphrase");
  }

  override setLocked(locked: boolean): void {
    super.setLocked(locked);
    this.weLocked = locked;
  }

  protected override addPeer(
    tag: Uint8Array,
    res: EstablishedResult,
    name: string,
    pending: Pending,
  ): PeerConn | null {
    const peer = super.addPeer(tag, res, name, pending);
    if (!peer) return null;
    this.entered = true;
    if (this.closed) this.dropKnocks();
    // Who we let in while this one came: it may not have been there to be told. What another member
    // decided is theirs to tell: until we settle, one of them may be a stranger who answered our
    // knock, and passing its word on would let in someone that nobody in the room accepted.
    const since = Date.now() - DECISION_MS;
    if (this.entry === "approval")
      for (const [digest, d] of this.decisions)
        if (d.ours && d.verdict !== "refuse" && d.at > since) this.tell([peer], "admit", digest);
    if (this.sharing) this.tellMore(peer, true);
    return peer;
  }

  protected override onPeerClosed(peer: PeerConn, byPeer: boolean): void {
    super.onPeerClosed(peer, byPeer);
    // The same tab may come back: its tag stays, its next HS1 is a new one.
    this.answered.delete(toHex(peer.tag));
  }

  /** The room is still open: the last member keeps it, and answers whoever comes. */
  protected override onEmpty(): void {
    this.status.value = "waiting";
  }

  protected override sweep(): void {
    super.sweep();
    const now = Date.now();
    for (const [digest, k] of this.waiting) if (now - k.last > KNOCK_MS) this.takeKnock(digest);
    for (const digest of [...this.decisions.keys()]) this.decision(digest);
    for (const [digest, until] of this.used) if (until <= now) this.used.delete(digest);
    if (this.waiting.size < MAX_KNOCKS || now - this.crowdedAt > KNOCK_MS)
      this.crowded.value = false;
    // Nothing acknowledges a session's frames: each side makes itself heard. A hidden page only
    // gets here about once a minute, which leaves it time before it counts as away.
    for (const p of this.live())
      if (p.state.value === "relay" && now - p.sentAt >= ALIVE_MS)
        void p.send(Lane.CTRL, encodeJson({ t: "name", name: this.myName() })).catch(() => {});
  }

  protected override cleanup(): void {
    this.unwatch();
    removeEventListener("beforeunload", this.warn);
    removeEventListener("pagehide", this.leave);
    this.dropKnocks();
    this.decisions.clear();
    this.used.clear();
    super.cleanup();
  }
}
