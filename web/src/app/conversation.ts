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
import { decodeHello, encodeJson } from "./protocol";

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
  private hs1: Uint8Array | null = null;
  protected readonly creating = new Map<string, Pending>();
  protected readonly awaitingHs3 = new Map<
    string,
    { state: LinkCreator; name: string; rtc: Pending; hs1: Uint8Array; hs2: Uint8Array }
  >();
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

  protected startJoin(): void {
    const res = this.secrets.joinerStart(this.hello()) as { state: LinkJoiner; hs1: Uint8Array };
    this.joiner = res.state;
    this.hs1 = res.hs1;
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
        this.peers.value.length >= MAX_GROUP - 1 ||
        // Someone holding the link could otherwise open connections without end.
        this.creating.size + this.awaitingHs3.size >= MAX_PENDING
      : this.peers.value.length > 0 || this.awaitingHs3.size > 0 || this.creating.size > 0;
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
    this.answered.add(from);
    const hello = decodeHello(read.payload);
    const pending = this.newRtc();
    this.creating.set(from, pending);
    if (this.status.value === "waiting") this.status.value = "connecting";
    let hs2: { state: LinkCreator; hs2: Uint8Array };
    try {
      const offer = await pending.rtc.createOffer();
      hs2 = read.state.writeHs2(
        this.hello({ sdp: offer, ...(this.dropCount ? { dropCount: this.dropCount } : {}) }),
      ) as typeof hs2;
    } catch {
      pending.rtc.close();
      this.answered.delete(from);
      if (!this.peers.value.length) this.status.value = "waiting";
      return;
    } finally {
      read.state.free();
      this.creating.delete(from);
    }
    if (this.finished) {
      pending.rtc.close();
      hs2.state.free();
      return;
    }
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
        this.awaitingHs3.delete(from);
        this.answered.delete(from);
        waiting.state.free();
        pending.rtc.close();
        if (!this.peers.value.length && !this.creating.size && !this.awaitingHs3.size)
          this.status.value = "waiting";
      }, PENDING_MS),
    );
    this.rendezvous.send(this.channel, Kind.HS2, hs2.hs2, { to: env.from });
  }

  protected async onHs3(env: OpenedEnvelope, from: string): Promise<void> {
    const waiting = this.awaitingHs3.get(from);
    if (!waiting) return;
    this.awaitingHs3.delete(from);
    this.creating.set(from, waiting.rtc);
    let res: EstablishedResult & { payload: Uint8Array };
    try {
      res = waiting.state.readHs3(env.body, Date.now()) as typeof res;
    } catch {
      waiting.rtc.rtc.close();
      this.creating.delete(from);
      this.answered.delete(from);
      if (!this.peers.value.length) this.status.value = "waiting";
      return;
    } finally {
      waiting.state.free();
    }
    const hello = decodeHello(res.payload);
    if (hello?.sdp) await waiting.rtc.rtc.acceptAnswer(hello.sdp).catch(() => {});
    this.creating.delete(from);
    this.addPeer(env.from, res, waiting.name, waiting.rtc);
  }

  /** A member answered our HS1. */
  protected async onHs2(env: OpenedEnvelope, from: string): Promise<void> {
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
    if (this.answered.has(from)) return;
    if (!this.group && (this.peers.value.length > 0 || this.joining > 0)) return;
    if (this.peers.value.length + this.joining >= MAX_GROUP - 1 || this.joining >= MAX_PENDING)
      return;
    const digest = hs2Digest(env.body);
    if (this.taken.has(digest)) return;
    let read: { state: LinkJoinerReady; payload: Uint8Array };
    try {
      read = this.joiner.readHs2(env.body) as typeof read;
    } catch {
      return;
    }
    this.answered.add(from);
    this.taken.add(digest);
    const hello = decodeHello(read.payload);
    if (!hello?.sdp) {
      this.answered.delete(from);
      this.taken.delete(digest);
      read.state.free();
      return;
    }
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
      if (!this.peers.value.length) this.status.value = "waiting";
      return;
    } finally {
      this.joining--;
    }
    if (this.finished) {
      pending.rtc.close();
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
    for (const p of this.creating.values()) p.rtc.close();
    for (const w of this.awaitingHs3.values()) {
      w.rtc.rtc.close();
      w.state.free();
    }
    this.finalReplies.clear();
    this.creating.clear();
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
