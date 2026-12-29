/** App-wide state: the current screen, the rendezvous, contacts, and starting conversations. */
import { effect, signal } from "@preact/signals";
import { coreError, hush, linkInfo, loadCore } from "../core/wasm";
import type { DropEntry } from "../drop/entries";
import { Rendezvous } from "../net/rendezvous";
import type { TransportStatus } from "../signal/types";
import { t } from "../ui/i18n";
import type { Chat, ChatHooks, ChatStatus } from "./chat";
import { Contacts } from "./contacts";
import { Conversation } from "./conversation";
import type { IncomingDrop } from "./drop";
import { loadCode } from "./load";
import { type ConversationRoute, clearRoute, persistRoute, readRoute, routeId } from "./resume";
import { loadTurnCredential, settings, signalConfig } from "./settings";
import { initStore } from "./store";

export type View =
  | { name: "home" }
  /** `room`: a room's id to open. */
  | { name: "new"; room?: string }
  | { name: "join"; error?: string }
  | { name: "passphrase"; fragment: string; error?: string; drop?: boolean }
  /** On the way into a room. */
  | { name: "room"; id: string; step: "looking" | "nobody" | "entering" }
  | { name: "drop"; entries?: DropEntry[] }
  | { name: "dropReceive"; drop: IncomingDrop }
  /** Code loaded on first use did not come. */
  | { name: "failed"; retry: () => void }
  | { name: "chat"; chat: Chat }
  | { name: "ended"; status: ChatStatus }
  | { name: "contacts" }
  | { name: "identity" }
  | { name: "settings" };

export const view = signal<View>({ name: "home" });

/** What a reload was bringing back is on screen, or could not be. */
export function endRestoring(): void {
  restoring = null;
}

/** Navigates to a screen. */
export function go(v: View): void {
  if (v.name === "home" && restoring) {
    restoring = null;
    clearRoute();
  }
  view.value = v;
}

let loads = 0;
/** Goes on with code loaded on first use, unless the user went elsewhere while it loaded. */
function later<T>(load: () => Promise<T>, run: (code: T) => void): void {
  const from = view.value;
  const n = ++loads;
  const current = () => n === loads && view.value === from;
  loadCode(load).then(
    (code) => {
      if (current()) run(code);
      else if (n === loads && restoring) {
        endRestoring();
        clearRoute();
      }
    },
    () => {
      if (current()) view.value = { name: "failed", retry: () => later(load, run) };
    },
  );
}

export const ready = signal(false);
export const bootError = signal<string | null>(null);
export const manualCodes = signal<string[]>([]);
/** The offline (QR) panel is open: it stays up until the direct link opens. */
export const manualOpen = signal(false);
export const transports = signal<TransportStatus[]>([]);

let rdv: Rendezvous | null = null;
let book: Contacts | null = null;
let restoring: ConversationRoute | null = null;
let active: {
  chat: Conversation;
  route: ConversationRoute;
  host?: Conversation;
  stopHost?: () => void;
  stop?: () => void;
} | null = null;

/** The conversation opened from a link or an id that still runs, whatever is on screen. */
export function running(): Conversation | null {
  return active && !active.chat.isFinished ? active.chat : null;
}

/**
 * Before another conversation takes the screen: the one that runs would go on out of sight, so it
 * ends, if the user agrees. False when they do not.
 */
export function makeWay(): boolean {
  const chat = running();
  if (!chat) return true;
  if (!confirm(t("replaceConfirm"))) return false;
  chat.end();
  return true;
}

function releaseActive(): void {
  const previous = active;
  active = null;
  previous?.stop?.();
  previous?.stopHost?.();
  previous?.host?.retire();
  clearRoute();
}

/** Existing authenticated peer issues a fresh private one-to-one link. Both
 * participants listen on it, but only a reloaded tab initiates a connection.
 * The public invitation remains one-use; an unrelated holder never learns this
 * private capability. Replacing the connection creates fresh session keys. */
function prepareResume(chat: Conversation, fragment: string): void {
  const context = active;
  if (!context || context.chat !== chat || chat.group || context.host || chat.isFinished) return;
  let info: ReturnType<typeof linkInfo>;
  try {
    info = linkInfo(fragment);
  } catch {
    return;
  }
  if (info.mode !== "direct" || info.passphrase || info.expiresMs <= Date.now()) return;
  const host = Conversation.host(rendezvous(), info.fragment, { name: myName }, linkHooks());
  context.host = host;
  context.route.resume = info.fragment;
  persistRoute(context.route);
  context.stopHost = effect(() => {
    if (host.status.value === "open") {
      queueMicrotask(() => {
        if (active !== context || host.isFinished || host.status.value !== "open") return;
        const nextPeer = host.peers.value[0];
        if (!nextPeer) return;
        // The surviving tab keeps its in-memory text, but files and the old
        // ratchet are not carried into the fresh session.
        const text = chat.items.value
          .filter(
            (item) =>
              !!item.text &&
              !item.file &&
              item.from !== undefined &&
              (!item.expiresAt || item.expiresAt > Date.now()),
          )
          .map((item) => ({ ...item, from: item.from === null ? null : nextPeer }));
        host.items.value = [...text, ...host.items.value];
        host.ttl.value = chat.ttl.value;
        context.stopHost?.();
        delete context.host;
        chat.retire();
        showChat(host, context.route);
      });
    }
  });
}

export function linkHooks(): ChatHooks {
  return {
    ...contactsManager().hooks,
    onResume: (chat, peer, fragment) => {
      if (chat instanceof Conversation && chat.role === "joiner" && chat.peers.value.includes(peer))
        prepareResume(chat, fragment);
    },
  };
}

export const myName = () => settings.value.name.trim();

export function rendezvous(): Rendezvous {
  if (!rdv) throw new Error("not booted");
  return rdv;
}

export function contactsManager(): Contacts {
  if (!book) throw new Error("not booted");
  return book;
}

/** Reads (and immediately removes) a link from the address bar: it must not linger in history. */
export function takeFragment(): string | null {
  const hash = location.hash.slice(1);
  // Any version: an old link must reach openLink to get its own message.
  if (!/^\d+\./.test(hash)) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return hash;
}

/** What shows that someone is there. */
const SIGNS = ["pointermove", "pointerdown", "keydown", "dragenter", "hashchange"] as const;

/** Resolves at the first gesture, or once a screen other than home is asked for. */
function someone(): Promise<void> {
  if (view.value.name !== "home") return Promise.resolve();
  return new Promise((resolve) => {
    const heard = new AbortController();
    const found = () => {
      heard.abort();
      resolve();
    };
    const sign = (e: Event) => {
      // Chromium sends one that goes nowhere when a page opens, with nobody at the mouse.
      const move = e instanceof PointerEvent && e.type === "pointermove";
      if (move && e.movementX === 0 && e.movementY === 0) return;
      found();
    };
    for (const type of SIGNS)
      window.addEventListener(type, sign, { signal: heard.signal, passive: true });
    const unsubscribe = view.subscribe((v) => {
      if (v.name !== "home") found();
    });
    heard.signal.addEventListener("abort", () => unsubscribe());
  });
}

export async function boot(): Promise<void> {
  const stored = initStore();
  // The home screen needs no cryptography: the core waits for a link or a gesture. The page shows at
  // once, also where WebAssembly does not run, such as the renderer of a search engine.
  if (!location.hash) await someone();
  try {
    await loadCore();
  } catch (e) {
    bootError.value = e instanceof Error ? e.message : String(e);
    return;
  }
  rdv = new Rendezvous(
    { config: signalConfig() },
    {
      onStatus: (s) => (transports.value = s),
      onManualOutgoing: (code) => (manualCodes.value = [...manualCodes.value.slice(-5), code]),
    },
  );
  let network = JSON.stringify(signalConfig());
  effect(() => {
    // Relays and trackers changed in the settings apply now, not at the next visit.
    const config = signalConfig();
    const next = JSON.stringify(config);
    if (next === network) return;
    network = next;
    rdv?.reconfigure(config);
  });
  book = new Contacts(rdv, myName);
  await Promise.all([stored, loadTurnCredential()]);
  ready.value = true;
  const saved = readRoute();
  if (saved) restoreConversation(saved);
  else {
    if (routeId()) clearRoute();
    const fragment = takeFragment();
    if (fragment) openLink(fragment);
  }
  window.addEventListener("hashchange", () => {
    const f = takeFragment();
    if (view.value.name === "chat") {
      if (active) persistRoute(active.route);
      return;
    }
    if (!f) return;
    // Another drop link while one is shown: it replaces it.
    if (view.value.name === "dropReceive") view.value.drop.close();
    openLink(f);
    if (running() && active) persistRoute(active.route); // it stays
  });
}

/** Statuses a conversation does not come back from. */
const OVER: readonly ChatStatus[] = ["ended", "left", "taken", "refused", "expired"];

/** Shows a chat and follows it to its end. The URL contains only a local
 * route id; private link capabilities are kept in this tab's sessionStorage. */
export function showChat(chat: Chat, saved?: ConversationRoute): void {
  releaseActive();
  view.value = { name: "chat", chat };
  if (chat instanceof Conversation) {
    const route: ConversationRoute = saved ?? {
      id: crypto.randomUUID(),
      fragment: chat.fragment,
      role: chat.role,
      group: chat.group,
      connected: false,
      ttl: chat.ttl.value,
    };
    route.role = chat.role;
    const context = { chat, route } as NonNullable<typeof active>;
    active = context;
    persistRoute(route);
    let prepared = false;
    let opened = false;
    context.stop = effect(() => {
      const status = chat.status.value;
      const ttl = chat.ttl.value;
      if (ttl !== route.ttl) {
        route.ttl = ttl;
        if (!OVER.includes(status)) persistRoute(route);
      }
      if (status === "open") {
        route.connected = true;
        if (!chat.group) {
          route.fragment = "";
          if (!opened && !context.host) delete route.resume;
        }
        opened = true;
        persistRoute(route);
        if (!chat.group && !prepared && chat.role === "creator") {
          const peer = chat.peers.value[0];
          if (peer) {
            prepared = true;
            queueMicrotask(() => {
              if (active !== context || chat.isFinished) return;
              const fragment = hush().linkNew(false, 24 * 60, false, Date.now());
              prepareResume(chat, fragment);
              if (context.host) chat.offerResume(peer, fragment);
            });
          }
        }
      }
      if (OVER.includes(status)) {
        queueMicrotask(() => {
          if (active === context) releaseActive();
          if (view.value.name === "chat" && view.value.chat === chat)
            view.value = { name: "ended", status };
        });
      }
    });
  } else {
    const stop = effect(() => {
      const status = chat.status.value;
      if (OVER.includes(status)) {
        queueMicrotask(() => stop());
        if (view.value.name === "chat" && view.value.chat === chat)
          view.value = { name: "ended", status };
      }
    });
  }
}

function restoreConversation(saved: ConversationRoute): void {
  if (!saved.group && saved.connected) {
    // Never retry the already-used public invitation. Only its private
    // resumption link, received from the authenticated peer, may be opened.
    try {
      if (!saved.resume) throw new Error("no resume capability");
      const conv = Conversation.join(
        rendezvous(),
        saved.resume,
        { name: myName, ttl: saved.ttl },
        linkHooks(),
      );
      showChat(conv, saved);
    } catch {
      clearRoute();
      view.value = { name: "join", error: "resumeUnavailable" };
    }
    return;
  }
  restoring = saved;
  openLink(saved.fragment);
}

export function startConversation(opts: {
  group: boolean;
  ttlMin: number;
  passphrase?: string;
  ttl: number;
}): void {
  if (!makeWay()) return;
  manualCodes.value = [];
  const conv = Conversation.create(rendezvous(), { ...opts, name: myName }, linkHooks());
  showChat(conv);
}

/** Opens a drop (the drop code loads on first use). */
export function openDrop(fragment: string, passphrase?: string): void {
  later(
    () => import("./drop"),
    ({ IncomingDrop }) => {
      try {
        const drop = /^\d+\.r\./.test(fragment)
          ? IncomingDrop.sealed(fragment)
          : IncomingDrop.link(fragment, passphrase);
        view.value = { name: "dropReceive", drop };
        if (passphrase) askPassphraseAgain(drop, fragment);
      } catch {
        view.value = { name: "join", error: "invalidLink" };
      }
    },
  );
}

/** A wrong passphrase leads back to its question: the link is no longer in the address bar. */
function askPassphraseAgain(drop: IncomingDrop, fragment: string): void {
  const stop = effect(() => {
    if (drop.manifest.value) queueMicrotask(() => stop());
    if (drop.error.value !== "wrongPassphrase") return;
    queueMicrotask(() => {
      stop();
      if (view.value.name !== "dropReceive" || view.value.drop !== drop) return;
      view.value = { name: "passphrase", fragment, drop: true, error: "vaultWrong" };
    });
  });
}

/** Something a reload would interrupt is on screen or connected. */
export function inUse(): boolean {
  return (
    ["chat", "drop", "dropReceive"].includes(view.value.name) ||
    !!running() ||
    (book?.chats.value.size ?? 0) > 0
  );
}

export function openLink(input: string): void {
  if (!makeWay()) return;
  if (/^\d+\.r\./.test(input.slice(input.lastIndexOf("#") + 1))) {
    openDrop(input.slice(input.lastIndexOf("#") + 1));
    return;
  }
  let info: ReturnType<typeof linkInfo>;
  try {
    info = linkInfo(input);
  } catch (e) {
    const room = restoring ? undefined : typedRoom(input);
    if (room) {
      later(
        () => import("./room-flow"),
        (m) => void m.findRoom(room),
      );
      return;
    }
    if (restoring) {
      restoring = null;
      clearRoute();
    }
    view.value = {
      name: "join",
      error: coreError(e) === "Outdated" ? "outdatedLink" : "invalidLink",
    };
    return;
  }
  if (info.expiresMs <= Date.now()) {
    restoring = null;
    clearRoute();
    view.value = { name: "ended", status: "expired" };
    return;
  }
  if (info.passphrase) {
    view.value = { name: "passphrase", fragment: info.fragment, drop: info.mode === "drop" };
    return;
  }
  if (info.mode === "drop") {
    openDrop(info.fragment);
    return;
  }
  joinLink(info.fragment);
}

/** The id of a room typed (or scanned) without its link, in its canonical form. */
function typedRoom(input: string): string | undefined {
  try {
    return linkInfo(hush().roomFragment(input, false)).room;
  } catch {
    return undefined;
  }
}

/** Joins a link (with its passphrase, if any). Argon2id makes this take a second. */
export function joinLink(fragment: string, passphrase?: string): void {
  manualCodes.value = [];
  try {
    const saved = restoring?.fragment === fragment ? restoring : null;
    if (linkInfo(fragment).mode === "room") {
      later(
        () => import("./room-flow"),
        (m) => void m.enterRoom(fragment, passphrase, saved),
      );
      return;
    }
    const opts = {
      ...(passphrase ? { passphrase } : {}),
      name: myName,
      ttl: saved?.ttl ?? settings.value.ttl,
    };
    const conv =
      saved?.role === "creator" && !saved.connected
        ? Conversation.host(rendezvous(), fragment, opts, linkHooks())
        : Conversation.join(rendezvous(), fragment, opts, linkHooks());
    conv.ttl.value = opts.ttl;
    restoring = null;
    showChat(conv, saved ?? undefined);
  } catch (e) {
    const expired = e instanceof Error && e.message === "Expired";
    view.value = expired
      ? { name: "ended", status: "expired" }
      : { name: "join", error: "invalidLink" };
  }
}

/** After a conversation: back to a clean page (a reload drops every byte of it from memory). */
export function startOver(): void {
  releaseActive();
  restoring = null;
  location.replace(location.pathname + location.search);
}
