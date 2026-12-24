/**
 * What every conversation shares, however its peers were authenticated (a
 * link handshake, a contact handshake, an identifier request): the peers,
 * the messages, files, disappearing timers, verification and the ending.
 *
 * Messages only live in memory, unless a saved contact has history turned on
 * (then contacts.ts copies them into the encrypted vault).
 */
import { batch, computed, signal } from "@preact/signals";
import { type EstablishedResult, hush, Kind, Lane } from "../core/wasm";
import type { DropManifest, DropSink, Locator } from "../drop/seal";
import { equalBytes, fromB64u, toB64u, toHex } from "../lib/bytes";
import type { RtcLink } from "../net/peer";
import type { Rendezvous } from "../net/rendezvous";
import { t } from "../ui/i18n";
import {
  AUTO_DOWNLOAD,
  Download,
  type FileItem,
  fileOffer,
  hashFile,
  newFileItem,
  PREVIEWABLE,
  STALL_MS,
  streamFile,
} from "./files";
import { PeerConn } from "./peer";
import {
  type ChatMessage,
  type CtrlMessage,
  decodeChat,
  decodeChunk,
  decodeCtrl,
  encodeJson,
  newId,
  splitText,
} from "./protocol";
import { blossomServers } from "./settings";

export type ChatStatus =
  | "waiting" // nobody else yet
  | "connecting" // a handshake is under way
  | "open" // at least one peer
  | "taken" // a one-to-one link someone else already opened
  | "refused" // a room whose members did not let us in
  | "expired"
  | "ended" // we ended it
  | "left"; // the other person ended it (one-to-one)

export interface ChatItem {
  id: string;
  /** null = us, undefined = system notice. */
  from: PeerConn | null | undefined;
  author: string;
  ts: number;
  text?: string;
  file?: FileItem;
  expiresAt?: number;
}

export interface ChatHooks {
  /** A peer sent its contact card (contacts.ts verifies and stores it). */
  onCard?(chat: Chat, peer: PeerConn, card: Uint8Array): void;
  /** A text message was shown (contacts.ts keeps history when asked to). */
  onText?(chat: Chat, item: ChatItem): void;
  /**
   * A message was deleted, by us (`mine`) or by its sender (kept history must forget it too,
   * and only that author's: ids are chosen by their sender, so a peer can reuse one of ours).
   */
  onDelete?(chat: Chat, id: string, mine: boolean): void;
  /** A private resumption invitation delivered only inside this authenticated session. */
  onResume?(chat: Chat, peer: PeerConn, fragment: string): void;
}

/** Items kept per conversation: beyond it, the oldest go (a peer cannot grow it without bound). */
export const MAX_ITEMS = 2000;

export interface Pending {
  rtc: RtcLink;
  bind: (p: PeerConn) => void;
}

/** One of theirs, asked for as a sealed copy. */
interface SealedWait {
  item: FileItem;
  /** When it was asked for, or last made progress once it is being fetched. */
  at: number;
  /** The sender said where it is: the rest is between us and the blob servers. */
  fetching: boolean;
  abort: AbortController;
}

/** The sender uploads a sealed copy whole before it says where: a slow uplink, in bytes per ms. */
const SLOW_UPLINK = (128 * 1024) / 1000;

export abstract class Chat {
  readonly status = signal<ChatStatus>("waiting");
  readonly peers = signal<PeerConn[]>([]);
  readonly items = signal<ChatItem[]>([]);
  readonly ttl = signal(0);
  readonly locked = signal(false);
  readonly unread = signal(0);
  readonly connected = computed(() => this.peers.value.some((p) => p.state.value !== "closed"));
  abstract readonly group: boolean;

  protected readonly outgoing = new Map<string, File>();
  private readonly downloads = new Map<string, Download>();
  /** Downloads asked for before the direct link opened (the offer may come through the relays). */
  private readonly wanted = new Set<FileItem>();
  /** Files being sent, by peer and id: asking again while one runs does not start another. */
  private readonly streaming = new Map<string, { stopped: boolean; done: Promise<void> }>();
  /** Sealed copies of our files on blob servers (for peers without a direct path), by id. */
  private readonly dropped = new Map<
    string,
    Promise<{ locator: Locator; key: Uint8Array; manifest: DropManifest }>
  >();
  /**
   * When each peer last sent something of a file. One may send those we asked for one after the
   * other: a file that waits for its turn has not stalled.
   */
  private readonly movedAt = new WeakMap<PeerConn, number>();
  /** Theirs, asked for as a sealed copy. */
  private readonly dropWait = new Map<string, SealedWait>();
  protected readonly timers: ReturnType<typeof setInterval>[] = [];
  protected finished = false;

  constructor(
    protected readonly rendezvous: Rendezvous,
    protected readonly myName: () => string,
    protected readonly hooks: ChatHooks,
  ) {
    this.timers.push(setInterval(() => this.sweep(), 1000));
  }

  get isFinished(): boolean {
    return this.finished;
  }

  protected hello(extra: Record<string, unknown> = {}): Uint8Array {
    return encodeJson({ v: 1, name: this.myName(), ...extra });
  }

  /** A WebRTC link whose frames are queued until the session exists. */
  protected newRtc(): Pending {
    let peer: PeerConn | null = null;
    const early: Uint8Array[] = [];
    const rtc = PeerConn.newRtc(
      () => peer?.rtcOpened(),
      (_lane, frame) => (peer ? peer.receive(frame) : early.push(frame)),
      () => peer?.rtcClosed(),
    );
    return {
      rtc,
      bind: (p) => {
        peer = p;
        p.attach(rtc);
        for (const f of early.splice(0)) p.receive(f);
      },
    };
  }

  protected addPeer(
    tag: Uint8Array,
    res: EstablishedResult,
    name: string,
    pending: Pending,
  ): PeerConn | null {
    if (this.finished || !this.makeRoom()) {
      pending.rtc.close();
      if (!this.finished) {
        // The other side may already count us in: it hears that this session is over.
        const channel = res.session.channel();
        const bye = res.session.close();
        if (bye) this.rendezvous.send(channel, Kind.SESSION, bye);
        channel.free();
      }
      res.session.free();
      return null;
    }
    const peer = new PeerConn(
      tag,
      res.session,
      res.hash,
      res.sas,
      this.rendezvous,
      {
        onMessage: (p, lane, data) => this.onMessage(p, lane, data),
        onClosed: (p, byPeer) => this.onPeerClosed(p, byPeer),
        onState: (p) => this.onPeerState(p),
      },
      this.uniqueName(name, null),
    );
    pending.bind(peer);
    batch(() => {
      this.peers.value = [...this.peers.value, peer];
      this.status.value = "open";
    });
    if (this.group) this.notice(`${peer.name.value || t("someone")} ${t("joinedSuffix")}`);
    void peer.send(Lane.CTRL, encodeJson({ t: "name", name: this.myName() })).catch(() => {});
    if (this.tellsLock())
      void peer.send(Lane.CTRL, encodeJson({ t: "lock", locked: true })).catch(() => {});
    return peer;
  }

  /** Whether one more peer can be installed, now that its handshake is done. */
  protected makeRoom(): boolean {
    return true;
  }

  /** Whether someone who comes in hears from us that the conversation is locked. */
  protected tellsLock(): boolean {
    return this.locked.value;
  }

  protected onPeerState(peer: PeerConn): void {
    this.peers.value = [...this.peers.value];
    if (peer.state.value !== "direct") return;
    for (const item of this.wanted) {
      if (item.owner !== peer) continue;
      this.wanted.delete(item);
      this.download(item);
    }
  }

  protected onPeerClosed(peer: PeerConn, byPeer: boolean): void {
    if (this.finished) return;
    const rest = this.peers.value.filter((p) => p !== peer);
    this.peers.value = rest;
    if (!this.group) {
      if (byPeer) this.status.value = "left";
      this.finish();
      return;
    }
    this.notice(`${peer.name.value || t("someone")} ${t("leftSuffix")}`);
    if (rest.length === 0) this.onEmpty();
  }

  /** The last peer of a group left. */
  protected onEmpty(): void {}

  /** A member of a room let someone in, or did not (room.ts); nothing to decide elsewhere. */
  protected onDecision(_peer: PeerConn, _verdict: "admit" | "refuse", _hs1: string): void {}

  /** A member of a room says whether more shared files come (room.ts). */
  protected onShared(_peer: PeerConn, _more: boolean, _missing: number): void {}

  // ----------------------------------------------------------------------------------------
  // Incoming

  private onMessage(peer: PeerConn, lane: number, data: Uint8Array): void {
    if (lane === Lane.CTRL) {
      const m = decodeCtrl(data);
      if (m) this.onCtrl(peer, m);
    } else if (lane === Lane.CHAT) {
      const m = decodeChat(data);
      if (m) void this.onChat(peer, m);
    } else if (lane === Lane.FILE) {
      const c = decodeChunk(data);
      if (!c) return;
      this.movedAt.set(peer, Date.now());
      const key = `${toHex(peer.tag)}/${c.id}`;
      const dl = this.downloads.get(key);
      if (!dl?.add(c.index, c.data)) return;
      this.downloads.delete(key);
      // What is left of a file we cannot use any more would only hold back a new attempt.
      if (dl.item.state.value === "failed") this.cancelFile(peer, c.id);
      // Tell the sender it arrived intact (the CLI's `hush send` exits on it).
      if (dl.item.state.value === "done" && dl.acknowledge) void this.acknowledgeFile(dl.item);
    }
  }

  private onCtrl(peer: PeerConn, m: CtrlMessage): void {
    switch (m.t) {
      case "name": {
        const prev = peer.name.value;
        const next = this.uniqueName(m.name, peer);
        if (next === prev) break;
        peer.name.value = next;
        // Past messages keep the name they were sent under (only unnamed ones get it), and a
        // change is announced: a member cannot pass for another one after the fact.
        this.items.value = this.items.value.map((i) =>
          i.from === peer && !i.author ? { ...i, author: next } : i,
        );
        if (prev) this.notice(t("renamed", { old: prev, name: next }));
        break;
      }
      case "verified":
        peer.verifiedByPeer.value = true;
        break;
      case "lock":
        if (m.locked === this.locked.value) break;
        this.locked.value = m.locked;
        this.notice(
          t(m.locked ? "lockedBy" : "unlockedBy", { name: peer.name.value || t("someone") }),
        );
        break;
      case "resume":
        this.hooks.onResume?.(this, peer, m.fragment);
        break;
      case "card":
        try {
          this.hooks.onCard?.(this, peer, fromB64u(m.card));
        } catch {
          // malformed card: ignored
        }
        break;
      case "admit":
      case "refuse":
        this.onDecision(peer, m.t, m.hs1);
        break;
    }
  }

  private async onChat(peer: PeerConn, m: ChatMessage): Promise<void> {
    const now = Date.now();
    switch (m.t) {
      case "msg": {
        // Ids are the sender's choice: a reused one (ours or anyone's) would let its `del` reach
        // another message, so the copy is dropped.
        if (this.has(m.id)) break;
        const item: ChatItem = {
          id: m.id,
          from: peer,
          author: peer.name.value,
          ts: now,
          text: m.text,
          ...(m.ttl ? { expiresAt: now + m.ttl * 1000 } : {}),
        };
        this.push(item);
        this.unread.value++;
        this.hooks.onText?.(this, item);
        break;
      }
      case "del":
        // Only the sender of a message can delete it.
        if (this.remove((i) => i.id === m.id && i.from === peer))
          this.hooks.onDelete?.(this, m.id, false);
        break;
      case "file": {
        if (this.has(m.id)) break;
        const item = newFileItem(m, peer);
        this.push({
          id: m.id,
          from: peer,
          author: peer.name.value,
          ts: now,
          file: item,
          ...(m.ttl ? { expiresAt: now + m.ttl * 1000 } : {}),
        });
        this.unread.value++;
        // Small images come by themselves, but only from a verified peer and a few at a time.
        if (
          PREVIEWABLE.test(m.mime) &&
          m.size <= AUTO_DOWNLOAD &&
          peer.rtc?.isOpen &&
          peer.isVerified &&
          this.downloads.size < 3
        )
          this.download(item);
        break;
      }
      case "file-get": {
        const file = this.outgoing.get(m.id);
        if (file) await this.stream(file, m.id, peer);
        else this.cancelFile(peer, m.id);
        break;
      }
      case "file-cancel": {
        const key = `${toHex(peer.tag)}/${m.id}`;
        // Ours, that they gave up; or theirs, that will not come.
        const sending = this.streaming.get(key);
        if (sending) sending.stopped = true;
        const dl = this.downloads.get(key);
        if (dl) this.release(dl.item);
        const waiting = this.dropWait.get(m.id);
        if (waiting?.item.owner === peer) this.release(waiting.item);
        break;
      }
      case "file-end": {
        const mine = this.items.value.find((i) => i.id === m.id && i.from === null)?.file;
        if (mine) mine.delivered.value = true;
        break;
      }
      case "file-drop-req":
        await this.sealFor(peer, m.id);
        break;
      case "file-drop":
        await this.fetchSealed(peer, m);
        break;
      case "shared":
        this.onShared(peer, m.more, m.missing ?? 0);
        break;
    }
  }

  /** Streams one of our files to a peer, once at a time. */
  private async stream(file: File, id: string, peer: PeerConn): Promise<void> {
    const key = `${toHex(peer.tag)}/${id}`;
    const before = this.streaming.get(key);
    if (before && !before.stopped) return;
    const run = { stopped: false, done: Promise.resolve() };
    this.streaming.set(key, run);
    run.done = (async () => {
      await before?.done; // the attempt they gave up: two streams would mix their chunks
      try {
        // Stops if the file goes meanwhile (deleted, expired, conversation ended).
        await streamFile(
          file,
          id,
          peer,
          () => !run.stopped && !this.finished && this.outgoing.get(id) === file,
        );
      } catch {
        if (!run.stopped) this.cancelFile(peer, id);
      }
      if (this.streaming.get(key) === run) this.streaming.delete(key);
    })();
    await run.done;
  }

  /** Lets go of a file being received: it failed, and can be asked for again. */
  private release(item: FileItem): boolean {
    const key = `${toHex(item.owner?.tag ?? new Uint8Array(0))}/${item.id}`;
    const dl = this.downloads.get(key);
    const waiting = this.dropWait.get(item.id);
    if (dl?.item === item) {
      this.downloads.delete(key);
      dl.fail();
      return true;
    }
    if (waiting?.item === item) {
      this.dropWait.delete(item.id);
      waiting.abort.abort();
      item.sealed.value = false;
      item.state.value = "failed";
      return true;
    }
    return false;
  }

  /** Gives up a file being received, and tells its sender. */
  abandon(item: FileItem): void {
    this.wanted.delete(item);
    if (this.release(item) && item.owner) this.cancelFile(item.owner, item.id);
  }

  /** Tells a peer that a file it asked for will not come, or that we do not wait for one. */
  private cancelFile(peer: PeerConn, id: string): void {
    void peer.send(Lane.CHAT, encodeJson({ t: "file-cancel", id })).catch(() => {});
  }

  /** Whether a copy of one of our files may be left on blob servers. */
  protected sealable(_id: string): boolean {
    return true;
  }

  /** A peer without a direct path asks for one of our files: seal it once on the blob servers. */
  private async sealFor(peer: PeerConn, id: string): Promise<void> {
    const file = this.outgoing.get(id);
    const item = this.items.value.find((i) => i.id === id && i.from === null)?.file;
    const servers = blossomServers();
    if (!file || !item || servers.length === 0 || !this.sealable(id)) {
      this.cancelFile(peer, id);
      return;
    }
    let job = this.dropped.get(id);
    if (!job) {
      job = (async () => {
        const { prepare, uploadHeader, uploadSegments } = await import("../drop/seal");
        const entries = [{ file, path: item.path ?? item.name }];
        // A one-to-one receiver deletes it once saved; in a group, others may still need it.
        const p = await prepare(entries, {}, Date.now() + 24 * 3_600_000, !this.group);
        const locator = await uploadHeader(p, servers);
        await uploadSegments(p, locator);
        return { locator, key: p.sealer.key(), manifest: { ...p.manifest, total: file.size } };
      })();
      this.dropped.set(id, job);
      job.catch(() => this.dropped.delete(id));
    }
    try {
      const { locator, key } = await job;
      if (this.finished) return;
      if (this.outgoing.get(id) !== file) throw new Error("gone"); // while it was uploading
      await peer.send(
        Lane.CHAT,
        encodeJson({
          t: "file-drop",
          id,
          hdr: toB64u(locator.header),
          srv: locator.servers,
          k: toB64u(key),
        }),
      );
    } catch {
      this.cancelFile(peer, id);
    }
  }

  /** Where a peer sealed a file we asked for: fetch it, check it is that file, keep it. */
  private async fetchSealed(
    peer: PeerConn,
    m: { id: string; hdr: string; srv: string[]; k: string },
  ): Promise<void> {
    const wait = this.dropWait.get(m.id);
    if (!wait || wait.item.owner !== peer || wait.fetching) return;
    const { item, abort } = wait;
    wait.fetching = true;
    wait.at = Date.now();
    this.movedAt.set(peer, wait.at);
    const code = await Promise.all([import("../drop/blossom"), import("../drop/seal")]).catch(
      () => null,
    );
    if (this.dropWait.get(m.id) !== wait) return;
    if (!code) {
      this.release(item);
      return;
    }
    const [{ cleanHost }, { deleteDrop, download: downloadDrop, fetchHeader, readManifest }] = code;
    // Only from servers we chose ourselves: a peer must not make us contact a server of its
    // choosing (it would learn our IP address, which TURN-only mode hides).
    const mine = new Set(blossomServers());
    const servers = m.srv.map(cleanHost).filter((h): h is string => !!h && mine.has(h));
    if (servers.length === 0) {
      this.release(item);
      return;
    }
    const locator: Locator = { header: fromB64u(m.hdr), servers };
    try {
      const header = await fetchHeader(locator, abort.signal);
      const opener = hush().dropOpenKey(header, fromB64u(m.k), Date.now());
      const manifest = readManifest(opener);
      const [f] = manifest.files;
      if (
        manifest.files.length !== 1 ||
        !f ||
        f.size !== item.size ||
        toHex(f.sha256) !== item.sha256
      )
        throw new Error("not the file that was offered");
      const parts: Uint8Array[] = [];
      const sink: DropSink = {
        begin: async () => {},
        write: async (d) => {
          parts.push(d.slice());
        },
        end: async () => {},
        close: async () => {},
        abort: async () => {
          parts.length = 0;
        },
      };
      await downloadDrop(
        opener,
        locator,
        sink,
        (done, total) => {
          wait.at = Date.now();
          item.progress.value = total ? done / total : 1;
        },
        abort.signal,
      );
      if (this.dropWait.get(m.id) !== wait) return;
      this.dropWait.delete(m.id);
      if (this.finished || !this.items.value.some((i) => i.file === item)) return;
      const type = PREVIEWABLE.test(item.mime) ? item.mime : "application/octet-stream";
      item.blob = new Blob(parts as BlobPart[], { type });
      item.url.value = URL.createObjectURL(item.blob);
      item.state.value = "done";
      void peer.send(Lane.CHAT, encodeJson({ t: "file-end", id: m.id })).catch(() => {});
      if (manifest.once) void deleteDrop(manifest, locator).catch(() => {});
      opener.free();
    } catch {
      if (this.dropWait.get(m.id) === wait) this.release(item);
    }
  }

  /** Deletes the sealed copies of our files, when the conversation ends. */
  protected forgetDropped(): void {
    for (const job of this.dropped.values()) {
      void job
        .then(async ({ manifest, locator }) =>
          (await import("../drop/seal")).deleteDrop(manifest, locator),
        )
        .catch(() => {});
    }
    this.dropped.clear();
  }

  /** A peer's name, made distinct from every other member's (and ours) in a group. */
  protected uniqueName(name: string, peer: PeerConn | null): string {
    if (!this.group || !name) return name;
    const taken = new Set(
      [this.myName(), ...this.peers.value.filter((p) => p !== peer).map((p) => p.name.value)].map(
        (n) => n.toLowerCase(),
      ),
    );
    if (!taken.has(name.toLowerCase())) return name;
    for (let n = 2; ; n++) if (!taken.has(`${name} (${n})`.toLowerCase())) return `${name} (${n})`;
  }

  protected push(item: ChatItem): void {
    this.setItems([...this.items.value, item]);
  }

  protected get itemLimit(): number {
    return MAX_ITEMS;
  }

  /** Those of `items` that are too many: the oldest ones. */
  protected excess(items: ChatItem[]): ChatItem[] {
    return items.slice(0, Math.max(0, items.length - this.itemLimit));
  }

  /** Replaces the list, letting go of what is too much. */
  protected setItems(items: ChatItem[]): void {
    const over = new Set(this.excess(items));
    for (const i of over) this.forget(i);
    this.items.value = over.size ? items.filter((i) => !over.has(i)) : items;
  }

  private has(id: string): boolean {
    return this.items.value.some((i) => i.id === id);
  }

  /** Removes the matching items and their files; false if there were none. */
  private remove(match: (i: ChatItem) => boolean): boolean {
    const gone = this.items.value.filter(match);
    if (gone.length === 0) return false;
    for (const i of gone) this.forget(i);
    this.items.value = this.items.value.filter((i) => !match(i));
    return true;
  }

  /** Lets go of an item's file: its object URL, our copy to send, a download under way. */
  protected forget(i: ChatItem): void {
    const f = i.file;
    if (!f) return;
    if (f.url.value) URL.revokeObjectURL(f.url.value);
    f.url.value = null;
    delete f.blob;
    if (!f.owner) {
      this.outgoing.delete(f.id);
      return;
    }
    this.wanted.delete(f);
    this.release(f);
  }

  /** A system line in the conversation (e.g. "Bob is in your contacts."). */
  announce(text: string): void {
    this.notice(text);
  }

  protected notice(text: string): void {
    this.push({ id: newId(), from: undefined, author: "", ts: Date.now(), text });
  }

  protected live(): PeerConn[] {
    return this.peers.value.filter((p) => p.state.value !== "closed");
  }

  // ----------------------------------------------------------------------------------------
  // Outgoing

  /** Sends a text; one longer than a message can be goes as several. */
  async sendText(text: string): Promise<void> {
    await Promise.all(splitText(text.trim()).map((body) => this.sendPart(body)));
  }

  private async sendPart(body: string): Promise<void> {
    if (this.finished) return;
    const id = newId();
    const ts = Date.now();
    const ttl = this.ttl.value;
    const data = encodeJson({ t: "msg", id, ts, text: body, ...(ttl ? { ttl } : {}) });
    const item: ChatItem = {
      id,
      from: null,
      author: this.myName(),
      ts,
      text: body,
      ...(ttl ? { expiresAt: ts + ttl * 1000 } : {}),
    };
    this.push(item);
    this.hooks.onText?.(this, item);
    await Promise.all(this.live().map((p) => p.send(Lane.CHAT, data).catch(() => {})));
  }

  /** One of our files as the conversation shows it, still to be hashed. */
  protected ownFile(
    file: File,
    path: string | undefined,
    ttl: number,
  ): ChatItem & { file: FileItem } {
    const id = newId();
    const ts = Date.now();
    const name = (path ? path.split("/").pop() : file.name) || file.name || "file";
    const item = newFileItem(
      {
        id,
        name,
        size: file.size,
        mime: file.type || "application/octet-stream",
        sha256: "",
        ...(path ? { path } : {}),
      },
      null,
    );
    item.state.value = "sending";
    return {
      id,
      from: null,
      author: this.myName(),
      ts,
      file: item,
      ...(ttl ? { expiresAt: ts + ttl * 1000 } : {}),
    };
  }

  /**
   * Offers one of our files; `path` places it in a folder (`album/2024/a.jpg`). Throws when the
   * file cannot be read (its item then says so).
   */
  async sendFile(file: File, path?: string): Promise<void> {
    if (this.finished) return;
    const ttl = this.ttl.value;
    const sent = this.ownFile(file, path, ttl);
    const { id, ts, file: item } = sent;
    this.push(sent);
    try {
      item.sha256 = await hashFile(file);
    } catch (e) {
      item.state.value = "failed"; // moved or changed since it was chosen
      throw e;
    }
    // Deleted, expired or ended while it was being hashed: nothing to keep or offer.
    if (this.finished || !this.items.value.some((i) => i.file === item)) return;
    item.url.value = URL.createObjectURL(file);
    item.state.value = "sent";
    this.outgoing.set(id, file);
    const offer = fileOffer(item, ts, ttl || undefined);
    await Promise.all(this.live().map((p) => p.send(Lane.CHAT, offer).catch(() => {})));
  }

  download(item: FileItem, directOnly = false): void {
    const peer = item.owner;
    if (!peer || item.state.value === "downloading" || item.state.value === "done") return;
    if (!peer.rtc?.isOpen) {
      if (directOnly) {
        item.state.value = "failed";
        return;
      }
      if (peer.state.value === "relay") this.askSealed(item);
      else this.wanted.add(item);
      return;
    }
    const dl = new Download(item, !directOnly);
    if (item.size === 0) {
      dl.add(0, new Uint8Array(0));
      if (dl.item.state.value === "done" && dl.acknowledge) void this.acknowledgeFile(item);
      return;
    }
    this.downloads.set(`${toHex(peer.tag)}/${item.id}`, dl);
    void peer
      .send(Lane.CHAT, encodeJson({ t: "file-get", id: item.id }))
      .catch(() => this.release(item));
  }

  /** A drop calls this only once its complete verified archive/file has been saved. */
  async acknowledgeFile(item: FileItem): Promise<void> {
    if (item.owner && item.state.value === "done")
      await item.owner.send(Lane.CHAT, encodeJson({ t: "file-end", id: item.id })).catch(() => {});
  }

  /** No direct path to the peer who offered it: ask for a sealed copy on blob servers. */
  private askSealed(item: FileItem): void {
    const peer = item.owner;
    if (!peer || blossomServers().length === 0) {
      item.state.value = "failed";
      return;
    }
    this.dropWait.set(item.id, {
      item,
      at: Date.now(),
      fetching: false,
      abort: new AbortController(),
    });
    item.sealed.value = true;
    item.state.value = "downloading";
    item.progress.value = 0;
    void peer
      .send(Lane.CHAT, encodeJson({ t: "file-drop-req", id: item.id }))
      .catch(() => this.release(item));
  }

  /** "The emojis match" (or not: then that session is ended at once). */
  verify(peer: PeerConn, match: boolean): void {
    if (!match) {
      this.notice(t("mismatchClosed"));
      peer.end();
      return;
    }
    peer.verifiedByMe.value = true;
    void peer.send(Lane.CTRL, encodeJson({ t: "verified" })).catch(() => {});
  }

  sendCard(peer: PeerConn, card: Uint8Array): Promise<void> {
    return peer.send(Lane.CTRL, encodeJson({ t: "card", card: toB64u(card) }));
  }

  setTtl(seconds: number): void {
    this.ttl.value = seconds;
  }

  setLocked(locked: boolean): void {
    this.locked.value = locked;
    const data = encodeJson({ t: "lock", locked });
    for (const p of this.live()) void p.send(Lane.CTRL, data).catch(() => {});
  }

  /** Deletes one of our messages on every side. */
  async retract(id: string): Promise<void> {
    this.remove((i) => i.id === id && i.from === null);
    this.hooks.onDelete?.(this, id, true);
    const data = encodeJson({ t: "del", id });
    await Promise.all(this.live().map((p) => p.send(Lane.CHAT, data).catch(() => {})));
  }

  protected sweep(): void {
    const now = Date.now();
    this.remove((i) => !!i.expiresAt && i.expiresAt <= now);
    const waits = [...this.dropWait.values()];
    // What the peers still have to upload: nothing of it shows until they are done with one.
    const uploads = new Map<PeerConn | null, number>();
    for (const { item, fetching } of waits)
      if (!fetching) uploads.set(item.owner, (uploads.get(item.owner) ?? 0) + item.size);
    const silent = (item: FileItem, at: number) =>
      now - Math.max(at, this.lastMoved(item)) >=
      STALL_MS + (uploads.get(item.owner) ?? 0) / SLOW_UPLINK;
    const stalled = [
      ...[...this.downloads.values()].filter((dl) => silent(dl.item, dl.at)),
      ...waits.filter((w) => (w.fetching ? now - w.at >= STALL_MS : silent(w.item, w.at))),
    ];
    for (const { item } of stalled) this.abandon(item);
  }

  /** When the sender of a file last sent something, of that file or another. */
  lastMoved(item: FileItem): number {
    return (item.owner && this.movedAt.get(item.owner)) || 0;
  }

  /** Ends the conversation for everyone: erases keys, messages and files. */
  end(): void {
    if (this.finished) return;
    for (const p of this.live()) p.end();
    this.status.value = "ended";
    this.finish();
  }

  /** Retires the old local session after a new authenticated connection replaces
   * it, or an unused private resume listener is discarded. No END is sent. */
  retire(): void {
    if (this.finished) return;
    const peers = [...this.peers.value];
    this.finish();
    for (const peer of peers) peer.retire();
    this.peers.value = [];
  }

  offerResume(peer: PeerConn, fragment: string): void {
    void peer.send(Lane.CTRL, encodeJson({ t: "resume", fragment })).catch(() => {});
  }

  protected finish(): void {
    if (this.finished) return;
    this.finished = true;
    for (const t of this.timers) clearInterval(t);
    for (const i of this.items.value) this.forget(i);
    this.items.value = [];
    this.outgoing.clear();
    this.downloads.clear();
    this.wanted.clear();
    this.dropWait.clear();
    this.forgetDropped();
    this.cleanup();
  }

  /** Subclasses release their handshake state and listeners. */
  protected abstract cleanup(): void;

  hasPeer(tag: Uint8Array): boolean {
    return this.peers.value.some((p) => equalBytes(p.tag, tag));
  }
}
