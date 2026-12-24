/**
 * A conversation opened from a link: one-to-one (the first person to open
 * the link takes it) or a group (everyone holding the link joins a full mesh
 * of pairwise sessions, until the room is locked). A room under a chosen id
 * is a group too, with its own way in: see room.ts.
 *
 * Link handshake, as seen from here (crates/hush-core/src/handshake.rs):
 *   joiner  ──HS1 {name}────────────▶ every member (creator first)
 *   member  ──HS2 {name, sdp offer}─▶ joiner          (to: joiner's tag)
 *   joiner  ──HS3 {sdp answer}──────▶ member          → session + WebRTC
 *
 * Session keys and chat contents stay in memory. The PWA separately keeps a
 * tab-local invitation capability for reloads; "End" erases it with the chat.
 */
import { signal } from "@preact/signals";
import {
  type Channel,
  type EstablishedResult,
  hush,
  Kind,
  type LinkCreator,
  type LinkCreatorPending,
  type LinkJoiner,
  type LinkJoinerReady,
  type LinkSecrets,
  linkInfo,
  normalizePassphrase,
  type OpenedEnvelope,
  sha256Stream,
} from "../core/wasm";
import { equalBytes, toHex } from "../lib/bytes";
import type { Rendezvous } from "../net/rendezvous";
import { Chat, type ChatHooks, type Pending } from "./chat";
import { decodeHello, encodeJson, type HelloPayload } from "./protocol";

export type { ChatItem, ChatStatus } from "./chat";

const RESEND_MS = 6000;
export const GROUP_RESENDS = 5;
export const MAX_GROUP = 16;
/** Handshakes in flight at once, and how long one may wait for its last message. */
const MAX_PENDING = 4;
const PENDING_MS = 45_000;

function hs2Digest(hs2: Uint8Array): string {
  const h = sha256Stream();
  h.update(hs2);
  return toHex(h.digest());
}

export class Conversation extends Chat {
  readonly group: boolean;
  readonly expiresMs: number;
  readonly expectedFiles = signal<number | null>(null);
  private dropCount?: number;

  protected override get itemLimit(): number {
    return this.fragment.startsWith("3.d.") ? 4096 : super.itemLimit;
  }

  protected readonly channel: Channel;
  private readonly unlisten: () => void;
  protected joiner: LinkJoiner | null = null;
  protected hs1: Uint8Array | null = null;
  protected readonly creating = new Map<string, Pending>();
  protected readonly awaitingHs3 = new Map<
    string,
    { state: LinkCreator; name: string; rtc: Pending; hs1: Uint8Array; hs2: Uint8Array }
  >();
  /** Handshakes that are done, whose connection takes the answer. */
  private readonly finishing = new Map<string, Pending>();
  protected readonly answered = new Set<string>();
  /**
   * The answers (HS2) we took, whoever sent them: the sender's tag is not part of the handshake,
   * so anyone holding the link can seal a member's answer again under another one. Answering one
   * twice would encrypt two different HS3s under one key and nonce.
   */
  private readonly taken = new Set<string>();
  private readonly finalReplies = new Map<string, { hs2: Uint8Array; hs3: Uint8Array }>();
  /** HS2s we are answering (each opens a connection). */
  protected joining = 0;

  protected constructor(
    readonly fragment: string,
    protected readonly secrets: LinkSecrets,
    readonly role: "creator" | "joiner",
    rendezvous: Rendezvous,
    myName: () => string,
    hooks: ChatHooks,
  ) {
    super(rendezvous, myName, hooks);
    this.group = secrets.group;
    this.expiresMs = secrets.expiresMs;
    this.channel = secrets.channel();
    this.unlisten = rendezvous.listen(this.channel, (env) => this.onEnvelope(env));
  }

  /** A fresh link: we are its creator and wait for the other side. */
  static create(
    rendezvous: Rendezvous,
    opts: { group: boolean; ttlMin: number; passphrase?: string; name: () => string; ttl?: number },
    hooks: ChatHooks = {},
  ): Conversation {
    const core = hush();
    const fragment = core.linkNew(opts.group, opts.ttlMin, !!opts.passphrase, Date.now());
    const pass = opts.passphrase ? normalizePassphrase(opts.passphrase) : undefined;
    const secrets = new core.LinkSecrets(fragment, pass);
    const c = new Conversation(fragment, secrets, "creator", rendezvous, opts.name, hooks);
    c.ttl.value = opts.ttl ?? 0;
    return c;
  }

  /** A link made elsewhere (a drop link): we are its creator, and wait for the other side. */
  static host(
    rendezvous: Rendezvous,
    fragment: string,
    opts: { passphrase?: string; name: () => string; dropCount?: number },
    hooks: ChatHooks = {},
  ): Conversation {
    const pass = opts.passphrase ? normalizePassphrase(opts.passphrase) : undefined;
    const secrets = new (hush().LinkSecrets)(fragment, pass);
    const c = new Conversation(fragment, secrets, "creator", rendezvous, opts.name, hooks);
    if (opts.dropCount !== undefined) c.dropCount = opts.dropCount;
    return c;
  }

  /** Opens someone's link. Throws `Expired` or `Malformed`; slow with a passphrase (Argon2id). */
  static join(
    rendezvous: Rendezvous,
    input: string,
    opts: { passphrase?: string; name: () => string; ttl?: number },
    hooks: ChatHooks = {},
  ): Conversation {
    const info = linkInfo(input);
    if (info.expiresMs <= Date.now()) throw new Error("Expired");
    const core = hush();
    const pass = opts.passphrase ? normalizePassphrase(opts.passphrase) : undefined;
    const secrets = new core.LinkSecrets(info.fragment, pass);
    const c = new Conversation(info.fragment, secrets, "joiner", rendezvous, opts.name, hooks);
    c.ttl.value = opts.ttl ?? 0;
    c.startJoin();
    return c;
  }

  /** The link to share (group members can share it too), without the language of this visit. */
  url(base: string): string {
    const app = new URL(base);
    // Only when there is one: this rewrites the rest of the query, another address for the browser.
    if (app.searchParams.has("lang")) app.searchParams.delete("lang");
    app.hash = this.fragment;
    return app.href;
  }

  /** Makes our HS1, in place of the one before. */
  protected ask(): Uint8Array {
    const res = this.secrets.joinerStart(this.askHello()) as { state: LinkJoiner; hs1: Uint8Array };
    this.joiner?.free();
    this.joiner = res.state;
    this.hs1 = res.hs1;
    return res.hs1;
  }

  /** What our HS1 carries. */
  protected askHello(): Uint8Array {
    return this.hello();
  }

  protected startJoin(): void {
    this.ask();
    let sends = 0;
    const send = () => {
      if (this.finished) return;
      if (!this.stillAsking(sends)) return;
      if (Date.now() >= this.expiresMs && this.isWaiting()) {
        this.status.value = "expired";
        this.finish();
        return;
      }
      sends++;
      if (this.hs1) this.sendHs1(this.hs1);
    };
    send();
    this.timers.push(setInterval(send, RESEND_MS));
  }

  private isWaiting(): boolean {
    return this.status.value === "waiting" || this.status.value === "connecting";
  }

  /** Whether HS1 goes out again, after `sends` times. */
  protected stillAsking(sends: number): boolean {
    return this.isWaiting() || (this.group && sends < GROUP_RESENDS);
  }

  protected sendHs1(hs1: Uint8Array): void {
    this.rendezvous.send(this.channel, Kind.HS1, hs1);
  }

  protected onEnvelope(env: OpenedEnvelope): void {
    if (this.finished) return;
    const from = toHex(env.from);
    switch (env.kind) {
      case Kind.HS1:
        void this.onHs1(env, from);
        break;
      case Kind.HS2:
        if (env.to) void this.onHs2(env, from);
        break;
      case Kind.HS3:
        if (env.to) void this.onHs3(env, from);
        break;
      case Kind.TAKEN:
        if (env.to && !this.group && this.peers.value.length === 0) {
          this.status.value = "taken";
          this.finish();
        }
        break;
    }
  }

  protected isMember(): boolean {
    return this.role === "creator" || this.peers.value.length > 0;
  }

  /** Handshakes under way, on either side: each may become a peer. */
  private get underWay(): number {
    return this.creating.size + this.awaitingHs3.size + this.finishing.size + this.joining;
  }

  /** Whether one more person can come in, besides `freed` handshakes that it would replace. */
  protected hasRoom(freed = 0): boolean {
    return this.peers.value.length + this.underWay - freed < MAX_GROUP - 1;
  }

  protected override makeRoom(): boolean {
    return !this.group || this.peers.value.length < MAX_GROUP - 1;
  }

  /** Nothing came of a handshake. */
  private unanswered(): void {
    if (!this.finished && !this.peers.value.length && !this.underWay) this.status.value = "waiting";
  }

  /** Whether an HS1 that opened is from who sent it (room.ts asks for more than a link does). */
  protected trusts(_hello: HelloPayload | null, _env: OpenedEnvelope): boolean {
    return true;
  }

  /** An HS1 led to a session. */
  protected onEntered(_hs1: Uint8Array, _tag: Uint8Array): void {}

  /** Someone opened the link: answer if we may. */
  protected async onHs1(env: OpenedEnvelope, from: string): Promise<void> {
    if (!this.isMember() || this.hasPeer(env.from)) return;
    // Relays are ephemeral: the first reply may have been lost. Reuse the exact
    // authenticated handshake response, inside a fresh encrypted envelope.
    const previous = this.awaitingHs3.get(from);
    if (previous) {
      if (equalBytes(previous.hs1, env.body))
        this.rendezvous.send(this.channel, Kind.HS2, previous.hs2, {
          to: env.from,
          via: ["nostr", "torrent"],
        });
      return;
    }
    if (this.answered.has(from)) return;
    const full = this.group
      ? this.locked.value ||
        !this.hasRoom() ||
        // Someone holding the link could otherwise open connections without end.
        this.creating.size + this.awaitingHs3.size + this.finishing.size >= MAX_PENDING
      : this.peers.value.length > 0 || this.underWay > 0;
    if (full) {
      // A one-to-one link is taken: say so, so a late recipient learns the link leaked.
      if (!this.group)
        this.rendezvous.send(this.channel, Kind.TAKEN, new Uint8Array(0), { to: env.from });
      return;
    }
    let read: { state: LinkCreatorPending; payload: Uint8Array };
    try {
      read = this.secrets.creatorReadHs1(env.body) as typeof read;
    } catch {
      return; // not someone holding this link (or a wrong passphrase)
    }
    const hello = decodeHello(read.payload);
    if (!this.trusts(hello, env)) {
      read.state.free();
      return;
    }
    this.answered.add(from);
    const pending = this.newRtc();
    this.creating.set(from, pending);
    if (this.status.value === "waiting") this.status.value = "connecting";
    let hs2: { state: LinkCreator; hs2: Uint8Array };
    try {
      const offer = await pending.rtc.createOffer();
      // Dropped meanwhile: the conversation ended, or we took their answer instead of ours.
      if (this.creating.get(from) !== pending) return;
      hs2 = read.state.writeHs2(
        this.hello({ sdp: offer, ...(this.dropCount ? { dropCount: this.dropCount } : {}) }),
      ) as typeof hs2;
    } catch {
      pending.rtc.close();
      if (this.creating.get(from) !== pending) return;
      this.creating.delete(from);
      this.answered.delete(from);
      this.unanswered();
      return;
    } finally {
      read.state.free();
    }
    this.creating.delete(from);
    const waiting = {
      state: hs2.state,
      name: hello?.name ?? "",
      rtc: pending,
      hs1: env.body,
      hs2: hs2.hs2,
    };
    this.awaitingHs3.set(from, waiting);
    this.timers.push(
      setTimeout(() => {
        if (this.awaitingHs3.get(from) !== waiting) return;
        this.dropAnswer(from);
        this.unanswered();
      }, PENDING_MS),
    );
    this.rendezvous.send(this.channel, Kind.HS2, hs2.hs2, { to: env.from });
  }

  /** Gives up our own answer to someone. */
  private dropAnswer(from: string): void {
    this.creating.get(from)?.rtc.close();
    this.creating.delete(from);
    const waiting = this.awaitingHs3.get(from);
    this.awaitingHs3.delete(from);
    waiting?.state.free();
    waiting?.rtc.rtc.close();
    this.answered.delete(from);
  }

  private async onHs3(env: OpenedEnvelope, from: string): Promise<void> {
    const waiting = this.awaitingHs3.get(from);
    if (!waiting) return;
    let res: EstablishedResult & { payload: Uint8Array };
    try {
      res = waiting.state.readHs3(env.body, Date.now()) as typeof res;
    } catch {
      return; // not theirs, whatever its tag says: the real one can still come
    }
    this.awaitingHs3.delete(from);
    waiting.state.free();
    this.onEntered(waiting.hs1, env.from);
    this.finishing.set(from, waiting.rtc);
    const hello = decodeHello(res.payload);
    if (hello?.sdp) await waiting.rtc.rtc.acceptAnswer(hello.sdp).catch(() => {});
    this.finishing.delete(from);
    this.addPeer(env.from, res, waiting.name, waiting.rtc);
  }

  /** Whether their answer replaces the one we are giving them (room.ts). */
  protected yieldsTo(_from: string): boolean {
    return false;
  }

  /** A member answered our HS1. */
  private async onHs2(env: OpenedEnvelope, from: string): Promise<void> {
    if (!this.joiner) return;
    const final = this.finalReplies.get(from);
    if (final) {
      if (equalBytes(final.hs2, env.body))
        this.rendezvous.send(this.channel, Kind.HS3, final.hs3, {
          to: env.from,
          via: ["nostr", "torrent"],
        });
      return;
    }
    const yields = this.yieldsTo(from);
    if (this.answered.has(from) && !yields) return;
    if (!this.group && (this.peers.value.length > 0 || this.joining > 0)) return;
    if (!this.hasRoom(yields ? 1 : 0) || this.joining >= MAX_PENDING) return;
    const digest = hs2Digest(env.body);
    if (this.taken.has(digest)) return;
    let read: { state: LinkJoinerReady; payload: Uint8Array };
    try {
      read = this.joiner.readHs2(env.body) as typeof read;
    } catch {
      return;
    }
    const hello = decodeHello(read.payload);
    if (!hello?.sdp) {
      read.state.free();
      return;
    }
    if (yields) this.dropAnswer(from);
    this.answered.add(from);
    this.taken.add(digest);
    if (this.status.value === "waiting") this.status.value = "connecting";
    const pending = this.newRtc();
    let answer: string;
    this.joining++;
    try {
      answer = await pending.rtc.acceptOffer(hello.sdp);
    } catch {
      pending.rtc.close();
      this.answered.delete(from);
      this.taken.delete(digest);
      read.state.free();
      this.joining--;
      this.unanswered();
      return;
    }
    this.joining--;
    if (this.finished || !this.makeRoom()) {
      pending.rtc.close();
      this.answered.delete(from);
      this.taken.delete(digest);
      read.state.free();
      return;
    }
    const res = read.state.writeHs3(
      encodeJson({ v: 1, sdp: answer }),
      Date.now(),
    ) as EstablishedResult & {
      hs3: Uint8Array;
    };
    read.state.free();
    this.rendezvous.send(this.channel, Kind.HS3, res.hs3, { to: env.from });
    const response = { hs2: env.body, hs3: res.hs3 };
    this.finalReplies.set(from, response);
    if (this.fragment.startsWith("3.d.")) this.expectedFiles.value = hello.dropCount ?? null;
    const peer = this.addPeer(env.from, res, hello.name ?? "", pending);
    const until = Date.now() + PENDING_MS;
    const retry = setInterval(() => {
      if (this.finished || !peer || peer.state.value === "direct" || Date.now() >= until) {
        clearInterval(retry);
        this.finalReplies.delete(from);
        return;
      }
      this.rendezvous.send(this.channel, Kind.HS3, response.hs3, {
        to: env.from,
        via: ["nostr", "torrent"],
      });
    }, RESEND_MS);
    this.timers.push(retry);
  }

  protected override onEmpty(): void {
    if (this.role === "joiner") this.status.value = "waiting";
  }

  protected override sweep(): void {
    super.sweep();
    if (
      (this.status.value === "waiting" || this.status.value === "connecting") &&
      this.role === "creator" &&
      Date.now() >= this.expiresMs
    ) {
      this.status.value = "expired";
      this.finish();
    }
  }

  protected cleanup(): void {
    this.unlisten();
    for (const p of [...this.creating.values(), ...this.finishing.values()]) p.rtc.close();
    for (const w of this.awaitingHs3.values()) {
      w.rtc.rtc.close();
      w.state.free();
    }
    this.finalReplies.clear();
    this.creating.clear();
    this.finishing.clear();
    this.awaitingHs3.clear();
    this.hs1 = null;
    try {
      this.joiner?.free();
      this.channel.free();
      this.secrets.free();
    } catch {
      // already freed
    }
    this.joiner = null;
  }
}
