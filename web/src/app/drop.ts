/**
 * Drops: files sent by link, like a conversation that only carries files.
 *
 * Sending seals the files once, publishes the header on blob servers and puts
 * where it is into the link, then uploads the segments. Meanwhile the page
 * keeps the link open as a one-to-one conversation: whoever opens it while we
 * are both online gets the files peer to peer. Receiving does both at once:
 * the sender, if they answer, otherwise the sealed copy.
 *
 * A drop sealed to people (contacts, or ourselves) has no link secret: only
 * their identities open it, and it carries our signature.
 */
import { effect, signal } from "@preact/signals";
import {
  type DropOpener,
  hush,
  normalizePassphrase,
  parseBundle,
  parseStoredBundle,
} from "../core/wasm";
import { cleanHost } from "../drop/blossom";
import { openSink } from "../drop/save";
import {
  type DropEntry,
  type DropManifest,
  deleteDrop,
  download,
  fetchHeader,
  type Locator,
  type Prepared,
  prepare,
  readManifest,
  uploadHeader,
  uploadSegments,
} from "../drop/seal";
import { equalBytes, fromB64u, fromHex } from "../lib/bytes";
import type { Chat } from "./chat";
import { Conversation } from "./conversation";
import type { FileItem } from "./files";
import { blossomServers } from "./settings";
import { myName, rendezvous } from "./state";
import { type Contact, ensureIdentity, identity } from "./store";

/** Peer to peer is used for the whole drop when it is this small, or when there is no copy. */
const P2P_MAX = 1024 ** 3;

export type DropTarget = { kind: "link" } | { kind: "people"; contacts: Contact[]; me: boolean };

export interface SendOptions {
  ttlMin: number;
  once: boolean;
  passphrase?: string;
  p2pOnly: boolean;
  target: DropTarget;
}

/**
 * Whether the copy can go after its first download: there is one, and a single recipient. With
 * several (our devices included), the first would leave nothing for the others.
 */
export function canBeOnce(target: DropTarget, p2pOnly: boolean): boolean {
  return target.kind === "link" ? !p2pOnly : target.contacts.length === 1 && !target.me;
}

/** The capability goes in the fragment, never the path or query sent to a server. */
const shareUrl = (fragment: string) => {
  const url = new URL(location.href);
  url.search = "";
  url.hash = fragment;
  return url.href;
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class OutgoingDrop {
  readonly phase = signal<"sealing" | "uploading" | "ready" | "failed" | "cancelled">("sealing");
  readonly progress = signal(0);
  readonly url = signal<string | null>(null);
  /** The peer-to-peer side: nobody yet, someone receiving, delivered. */
  readonly peer = signal<"none" | "sending" | "delivered">("none");
  readonly error = signal<string | null>(null);
  readonly servers = signal<string[]>([]);
  /** The sealed copy was deleted from the servers (asked for, or a one-time drop delivered). */
  readonly copyDeleted = signal(false);
  readonly copyUnavailable = signal(false);
  readonly deleteFailed = signal(false);
  readonly expiresMs: number;
  readonly total: number;
  /** Only the people it is sealed to can open it (no link secret). */
  readonly sealedToPeople: boolean;
  /** The copy is deleted after its first download: asked for, and possible. */
  readonly once: boolean;
  private conv: Conversation | null = null;
  private prepared: Prepared | null = null;
  private locator: Locator | null = null;
  private readonly abort = new AbortController();
  private upload: Promise<void> | null = null;
  private deletion: Promise<boolean> | null = null;
  private stops: (() => void)[] = [];

  constructor(
    readonly entries: DropEntry[],
    readonly opts: SendOptions,
  ) {
    this.expiresMs = Date.now() + opts.ttlMin * 60_000;
    this.total = entries.reduce((n, e) => n + e.file.size, 0);
    this.sealedToPeople = opts.target.kind === "people";
    this.once = opts.once && canBeOnce(opts.target, opts.p2pOnly);
  }

  async start(): Promise<void> {
    try {
      if (this.opts.target.kind === "people") await this.startSealed(this.opts.target);
      else await this.startLink();
    } catch (e) {
      if (this.phase.value === "cancelled" || this.abort.signal.aborted) {
        if (this.phase.value === "uploading") {
          this.copyUnavailable.value = true;
          this.phase.value = "ready";
        }
        return;
      }
      this.error.value = message(e);
      this.phase.value = "failed";
    }
  }

  private async startLink(): Promise<void> {
    const core = hush();
    const pass = this.opts.passphrase || undefined;
    const servers = this.opts.p2pOnly ? [] : blossomServers();
    // The servers were turned off in another tab since this page offered to keep a copy.
    if (!servers.length && !this.opts.p2pOnly) this.copyUnavailable.value = true;
    let fragment = core.dropLinkNew(this.opts.ttlMin, !!pass, Date.now());
    if (servers.length) {
      this.prepared = await prepare(
        this.entries,
        { link: { fragment, ...(pass ? { passphrase: pass } : {}) } },
        this.expiresMs,
        this.once,
        (d, t) => (this.progress.value = t ? d / t : 1),
      );
      if (this.abort.signal.aborted) {
        this.prepared.sealer.free();
        this.prepared = null;
        return;
      }
      try {
        this.locator = await uploadHeader(this.prepared, servers);
      } catch {
        // A storage outage must not prevent two online devices from sharing files.
        // This remains an authenticated PQBox session, never a plaintext upload.
        this.prepared.sealer.free();
        this.prepared = null;
        this.copyUnavailable.value = true;
      }
      if (this.locator) {
        this.servers.value = this.locator.servers;
        fragment = core.dropLinkWithLocator(fragment, this.locator.header, this.locator.servers);
      }
    }
    if (this.phase.value === "cancelled" || this.abort.signal.aborted) {
      await this.deleteCopy();
      return;
    }
    this.host(fragment, pass);
    this.url.value = shareUrl(fragment);
    if (!this.prepared || !this.locator) {
      this.phase.value = "ready";
      return;
    }
    this.phase.value = "uploading";
    this.progress.value = 0;
    this.upload = uploadSegments(
      this.prepared,
      this.locator,
      (d, t) => (this.progress.value = t ? d / t : 1),
      this.abort.signal,
    );
    try {
      await this.upload;
    } catch (e) {
      if (this.abort.signal.aborted) throw e;
      this.copyUnavailable.value = true;
      // The already shared link remains valid for direct transfer. Remove the
      // incomplete copy so recipients do not mistake it for a complete one.
      void this.deleteCopy();
    }
    if (this.phase.value === "uploading") this.phase.value = "ready";
  }

  private async startSealed(target: { contacts: Contact[]; me: boolean }): Promise<void> {
    const core = hush();
    const servers = blossomServers();
    if (servers.length === 0) throw new Error("no blob server (Settings)");
    const me = await ensureIdentity(myName());
    const keys = target.contacts.map((c) => {
      const b = parseStoredBundle(fromB64u(c.bundle));
      return { ek: b.spk, epoch: b.spkEpoch };
    });
    if (target.me) {
      const b = parseBundle(me.bundle(myName(), Date.now()), Date.now());
      keys.push({ ek: b.spk, epoch: b.spkEpoch });
    }
    this.prepared = await prepare(
      this.entries,
      { keys, signer: me },
      this.expiresMs,
      this.once,
      (d, t) => {
        this.progress.value = t ? d / t : 1;
      },
    );
    if (this.abort.signal.aborted) {
      this.prepared.sealer.free();
      this.prepared = null;
      return;
    }
    this.locator = await uploadHeader(this.prepared, servers);
    if (this.phase.value === "cancelled" || this.abort.signal.aborted) {
      await this.deleteCopy();
      return;
    }
    this.servers.value = this.locator.servers;
    this.phase.value = "uploading";
    this.progress.value = 0;
    this.upload = uploadSegments(
      this.prepared,
      this.locator,
      (d, t) => (this.progress.value = t ? d / t : 1),
      this.abort.signal,
    );
    await this.upload;
    this.url.value = shareUrl(core.sealedFragment(this.locator.header, this.locator.servers));
    this.phase.value = "ready";
  }

  /** Keeps the link open as a conversation: whoever opens it now gets the files directly. */
  private host(fragment: string, passphrase?: string): void {
    const conv = Conversation.host(rendezvous(), fragment, {
      ...(passphrase ? { passphrase } : {}),
      name: myName,
      dropCount: this.entries.length,
    });
    this.conv = conv;
    let offered = false;
    this.stops.push(
      effect(() => {
        if (offered || conv.peers.value.length === 0) return;
        offered = true;
        this.peer.value = "sending";
        void (async () => {
          for (const e of this.entries) await conv.sendFile(e.file, e.path);
        })().catch((e) => {
          this.error.value = message(e);
          this.phase.value = "failed";
        });
      }),
      effect(() => {
        const mine = conv.items.value.flatMap((i) => (i.from === null && i.file ? [i.file] : []));
        if (mine.length < this.entries.length || !mine.every((f) => f.delivered.value)) return;
        if (this.peer.value === "delivered") return;
        this.peer.value = "delivered";
        // A one-time drop that arrived has no reason to stay on the servers.
        if (this.once) void this.deleteCopy();
      }),
    );
  }

  /** Stops the upload and deletes what is on the servers. */
  async deleteCopy(): Promise<boolean> {
    if (this.deletion) return this.deletion;
    this.abort.abort();
    this.deleteFailed.value = false;
    if (!this.prepared || !this.locator) {
      if (this.phase.value === "sealing") this.phase.value = "cancelled";
      return true;
    }
    const prepared = this.prepared;
    const locator = this.locator;
    this.deletion = (async () => {
      await this.upload?.catch(() => {});
      const all = await deleteDrop({ ...prepared.manifest, total: this.total }, locator).catch(
        () => false,
      );
      this.copyDeleted.value = all;
      this.deleteFailed.value = !all;
      this.copyUnavailable.value = true;
      if (all) {
        prepared.sealer.free();
        this.prepared = null;
      }
      return all;
    })();
    const result = await this.deletion;
    this.deletion = null;
    return result;
  }

  /** Cancels everything: the upload, the copy on the servers, the open link. */
  async cancel(): Promise<void> {
    this.phase.value = "cancelled";
    this.close();
    await this.deleteCopy();
  }

  close(): void {
    for (const s of this.stops) s();
    this.stops = [];
    this.conv?.end();
    this.conv = null;
  }
}

/** A file of an incoming drop, as the page shows it. */
export interface IncomingFile {
  path: string;
  size: number;
  mime: string;
}

export class IncomingDrop {
  readonly state = signal<"opening" | "ready" | "downloading" | "done" | "failed">("opening");
  readonly manifest = signal<DropManifest | null>(null);
  /** For a drop sealed to us: who signed it. */
  readonly sender = signal<string | null>(null);
  /** The sender answered the link, and a direct path is open. */
  readonly online = signal(false);
  readonly expectedFiles = signal<number | null>(null);
  readonly waitingTooLong = signal(false);
  readonly noDirect = signal(false);
  readonly source = signal<"p2p" | "copy" | null>(null);
  readonly progress = signal(0);
  readonly error = signal<string | null>(null);
  /** The files the sender offers peer to peer (a drop without a sealed copy has only these). */
  readonly offers = signal<FileItem[]>([]);
  /** A one-time copy was deleted from the servers, or not by all of them. */
  readonly deleted = signal(false);
  readonly deleteFailed = signal(false);
  /**
   * The files of a one-time drop went to the browser, which does not say if they were kept (the
   * person may have cancelled): the copy stays until they say so (`confirmSaved`).
   */
  readonly unconfirmed = signal(false);
  /** Files from the sender it is still to hear about: it deletes a one-time copy once told. */
  private unacknowledged: FileItem[] = [];
  /** The copy's header read, or not to be had. */
  private opened: Promise<void> = Promise.resolve();
  private opener: DropOpener | null = null;
  private preferCopy = false;
  private readonly abort = new AbortController();
  private closed = false;
  private conv: Conversation | null = null;
  private stops: (() => void)[] = [];

  private constructor(
    readonly locator: Locator | null,
    readonly expiresMs: number,
  ) {}

  /** A drop link (asks for its passphrase first when it has one). */
  static link(fragment: string, passphrase?: string): IncomingDrop {
    const core = hush();
    const info = core.linkInfo(fragment) as {
      expiresMs: number;
      fragment: string;
      locator?: { header: Uint8Array; servers: string[] };
    };
    const locator = info.locator
      ? {
          header: info.locator.header,
          servers: info.locator.servers.map(cleanHost).filter((h): h is string => !!h),
        }
      : null;
    const d = new IncomingDrop(locator, info.expiresMs);
    const pass = passphrase ? normalizePassphrase(passphrase) : undefined;
    d.join(info.fragment, pass);
    if (locator)
      d.opened = d.openCopy((header) => core.dropOpenLink(header, info.fragment, pass, Date.now()));
    else if (d.state.value === "opening") d.state.value = "ready";
    return d;
  }

  /** A drop sealed to identities: ours opens it. */
  static sealed(input: string): IncomingDrop {
    const core = hush();
    const info = core.sealedInfo(input) as { header: Uint8Array; servers: string[] };
    const locator = {
      header: info.header,
      servers: info.servers.map(cleanHost).filter((h): h is string => !!h),
    };
    const d = new IncomingDrop(locator, 0);
    d.opened = d.openCopy(async (header) => {
      // Only an identity we already have can be the one it was sealed to.
      const me = identity.value;
      if (!me) throw new Error("needIdentity");
      const o = core.dropOpenIdentity(header, me, Date.now());
      d.sender.value = o.sender ?? null;
      return o;
    });
    return d;
  }

  private async openCopy(
    open: (header: Uint8Array) => DropOpener | Promise<DropOpener>,
  ): Promise<void> {
    if (!this.locator) return;
    try {
      let header: Uint8Array;
      try {
        header = await fetchHeader(this.locator, this.abort.signal);
      } catch {
        throw new Error("dropGone");
      }
      const opener = await open(header);
      if (this.closed) {
        opener.free();
        return;
      }
      this.opener = opener;
      this.manifest.value = readManifest(this.opener);
      this.error.value = null;
      if (this.state.value === "opening") this.state.value = "ready";
    } catch (e) {
      if (this.closed) return;
      const m = message(e);
      const sealed = !this.conv;
      this.error.value =
        m === "Decrypt"
          ? sealed
            ? "notForYou"
            : "wrongPassphrase"
          : m === "Expired"
            ? "dropExpired"
            : m === "needIdentity" || m === "dropGone"
              ? m
              : "downloadFailed";
      // Without a copy, the sender may still be there.
      if (!this.conv) this.state.value = "failed";
      else if (this.state.value === "opening") this.state.value = "ready";
    }
  }

  /** The peer-to-peer side: the sender's page, if it is still open. */
  private join(fragment: string, passphrase?: string): void {
    let conv: Conversation;
    try {
      conv = Conversation.join(rendezvous(), fragment, {
        ...(passphrase ? { passphrase } : {}),
        name: myName,
      });
    } catch {
      this.error.value = "senderGone";
      if (!this.locator) this.state.value = "failed";
      return;
    }
    this.conv = conv;
    const timeout = setTimeout(() => (this.waitingTooLong.value = true), 30_000);
    this.stops.push(() => clearTimeout(timeout));
    this.stops.push(
      effect(() => {
        this.offers.value = conv.items.value.flatMap((i) => (i.from && i.file ? [i.file] : []));
        this.online.value = conv.peers.value.some((p) => p.state.value === "direct");
        this.noDirect.value = conv.peers.value.some((p) => p.state.value === "relay");
        this.expectedFiles.value = conv.expectedFiles.value;
        const status = conv.status.value;
        if (
          !this.locator &&
          this.state.peek() !== "done" &&
          (status === "taken" || status === "expired" || status === "left")
        ) {
          this.error.value =
            status === "expired" ? "dropExpired" : status === "taken" ? "dropTaken" : "senderGone";
          this.state.value = "failed";
        }
      }),
    );
  }

  /** What the page lists: the manifest, or what the sender offers directly. */
  files(): IncomingFile[] {
    const m = this.manifest.value;
    if (m) return m.files.map((f) => ({ path: f.path, size: f.size, mime: f.mime }));
    if (this.expectedFiles.value !== null && this.offers.value.length !== this.expectedFiles.value)
      return [];
    return this.offers.value.map((f) => ({ path: f.path ?? f.name, size: f.size, mime: f.mime }));
  }

  /**
   * The sender is online but has not offered every file yet (the offers follow the handshake):
   * waits a little for them, rather than taking the sealed copy while the sender is right there.
   */
  private async offersFromSender(): Promise<void> {
    const want = this.manifest.value?.files.length ?? 0;
    for (let i = 0; i < 50 && this.online.value && this.offers.value.length < want; i++)
      await new Promise((r) => setTimeout(r, 100));
  }

  /** Match the authenticated copy's metadata, including order and hashes. */
  private peerOffers(): FileItem[] | null {
    const offers = this.offers.value;
    const m = this.manifest.value;
    if (!this.online.value || this.preferCopy || !offers.length) return null;
    if (!m) {
      return this.expectedFiles.value === null || offers.length === this.expectedFiles.value
        ? offers
        : null;
    }
    if (m.total > P2P_MAX || offers.length !== m.files.length) return null;
    const byPath = new Map(offers.map((f) => [f.path ?? f.name, f]));
    const sorted: FileItem[] = [];
    for (const f of m.files) {
      const item = byPath.get(f.path);
      if (!item || item.size !== f.size || !equalBytes(fromHex(item.sha256), f.sha256)) return null;
      sorted.push(item);
    }
    return sorted;
  }

  canSave(): boolean {
    return (
      this.state.value !== "opening" &&
      this.files().length > 0 &&
      (!!this.manifest.value || this.online.value)
    );
  }

  /**
   * Saves everything (call it from the click: it may open a save dialog), or again when a one-time
   * drop may not have been kept.
   */
  async save(): Promise<void> {
    const files = this.files();
    if (!this.canSave() || this.state.value === "downloading") return;
    if (this.state.value === "done" && !this.unconfirmed.value) return;
    const m = this.manifest.value;
    const total = files.reduce((n, f) => n + f.size, 0);
    const infos = m
      ? m.files
      : this.offers.value.map((f) => ({
          path: f.path ?? f.name,
          size: f.size,
          mime: f.mime,
          sha256: fromHex(f.sha256),
        }));
    let sink: Awaited<ReturnType<typeof openSink>>;
    this.state.value = "downloading";
    try {
      sink = await openSink({ files: infos, total });
    } catch {
      this.state.value = "ready";
      return;
    }
    this.progress.value = 0;
    this.error.value = null;
    try {
      await this.offersFromSender();
      const offers = this.peerOffers();
      if (this.conv && offers) {
        this.source.value = "p2p";
        await this.viaPeer(this.conv, offers, sink, total);
      } else if (this.opener && this.locator) {
        this.source.value = "copy";
        await download(
          this.opener,
          this.locator,
          sink,
          (d, t) => (this.progress.value = t ? d / t : 1),
          this.abort.signal,
        );
      } else {
        throw new Error("senderGone");
      }
      // The conversation stays open until the page leaves: the acknowledgements (`file-end`)
      // must reach the sender, who shows "delivered".
      this.state.value = "done";
      // From the sender, the files may come before the header that says it is a one-time drop.
      await this.opened;
      // A header that could not be read may say it too: the sender knows, and is as final.
      this.unconfirmed.value =
        !sink.certain && !!this.locator && this.manifest.value?.once !== false;
      if (!this.unconfirmed.value) await this.settle();
    } catch (e) {
      await sink.abort(message(e)).catch(() => {});
      if (this.source.value === "p2p" && this.opener) this.preferCopy = true;
      this.source.value = null;
      this.error.value = this.preferCopy
        ? "retryCopy"
        : message(e) === "senderGone"
          ? "senderGone"
          : "downloadFailed";
      this.state.value = "failed";
    }
  }

  /** The person has the files of a one-time drop: its copy can go. */
  async confirmSaved(): Promise<void> {
    if (!this.unconfirmed.value && !this.deleteFailed.value) return;
    this.unconfirmed.value = false;
    await this.settle();
  }

  /** The files are kept: the sender hears it, and a one-time copy is deleted. */
  private async settle(): Promise<void> {
    const items = this.unacknowledged;
    this.unacknowledged = [];
    await Promise.all(items.map((item) => this.conv?.acknowledgeFile(item)));
    const m = this.manifest.value;
    if (!m?.once || !this.locator) return;
    this.deleteFailed.value = false;
    this.deleted.value = await deleteDrop(m, this.locator).catch(() => false);
    this.deleteFailed.value = !this.deleted.value;
  }

  /** Peer to peer, one file after the other, in the manifest's order. */
  private async viaPeer(
    conv: Chat,
    offers: FileItem[],
    sink: Awaited<ReturnType<typeof openSink>>,
    total: number,
  ): Promise<void> {
    let before = 0;
    for (const [i, item] of offers.entries()) {
      conv.download(item, true);
      await new Promise<void>((resolve, reject) => {
        let last = item.progress.value;
        let lastAt = Date.now();
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearInterval(timer);
          stop();
          if (error) reject(error);
          else resolve();
        };
        const timer = setInterval(() => {
          if (this.closed || !this.online.value || Date.now() - lastAt > 30_000)
            finish(new Error("senderGone"));
        }, 500);
        const stop = effect(() => {
          const s = item.state.value;
          const progress = item.progress.value;
          if (progress !== last) {
            last = progress;
            lastAt = Date.now();
          }
          this.progress.value = total ? (before + progress * item.size) / total : 1;
          if (s === "done")
            queueMicrotask(() => {
              finish();
            });
          if (s === "failed")
            queueMicrotask(() => {
              finish(new Error("p2p"));
            });
        });
      });
      const blob = item.blob;
      if (!blob) throw new Error("p2p");
      await sink.begin(i, {
        path: item.path ?? item.name,
        size: item.size,
        mime: item.mime,
        sha256: fromHex(item.sha256),
      });
      const reader = blob.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await sink.write(value);
      }
      await sink.end();
      before += item.size;
    }
    await sink.close();
    this.unacknowledged = offers;
  }

  close(): void {
    this.closed = true;
    this.abort.abort();
    for (const s of this.stops) s();
    this.stops = [];
    this.conv?.end();
    this.conv = null;
    try {
      this.opener?.free();
    } catch {
      // already freed
    }
    this.opener = null;
  }
}
