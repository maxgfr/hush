/** Finding, opening and entering named rooms from the screens (loaded on first use). */
import { hush, linkInfo, normalizePassphrase, type RoomRoot } from "../core/wasm";
import type { DropEntry } from "../drop/entries";
import type { ConversationRoute } from "./resume";
import { probeRoom, RoomConversation, type RoomEntry } from "./room";
import { settings } from "./settings";
import {
  endRestoring,
  linkHooks,
  makeWay,
  manualCodes,
  myName,
  openLink,
  rendezvous,
  showChat,
  type View,
  view,
} from "./state";

/** The last id derived: looking for a room, then entering it, runs Argon2id over its id once. */
let last: { id: string; root: RoomRoot } | null = null;

function rootOf(id: string): RoomRoot {
  if (last?.id !== id) {
    const root = new (hush().RoomRoot)(id);
    last?.root.free();
    last = { id, root };
  }
  return last.root;
}

/** Lets the page paint before Argon2id or a proof of work holds the thread. */
const painted = () => new Promise((r) => setTimeout(r, 30));

/** Shows a step of the way in; the result tells whether it is still the one on screen. */
function show(v: View): () => boolean {
  view.value = v;
  return () => view.value === v;
}

/** Someone typed an id: a member says how the room is entered. */
export async function findRoom(id: string): Promise<void> {
  const current = show({ name: "room", id, step: "looking" });
  await painted();
  if (!current()) return;
  const entry = await probeRoom(rendezvous(), rootOf(id), { stopped: () => !current() });
  if (!current()) return;
  if (entry) openLink(hush().roomFragment(id, entry === "passphrase"));
  else view.value = { name: "room", id, step: "nobody" };
}

/**
 * Opens a room, unless someone is already in one of that id: then nothing happens, and the result
 * says how that one is entered. `stopped` tells whether the user went elsewhere.
 * `takeFiles` gives, once the room is open, files to offer to whoever enters while this page is
 * open. The message timer does not apply to them.
 */
export async function openRoom(
  opts: { id: string; passphrase?: string; ttl: number; takeFiles?: () => DropEntry[] },
  stopped: () => boolean,
): Promise<RoomEntry | null> {
  await painted();
  if (stopped()) return null;
  const root = rootOf(opts.id);
  const entry = await probeRoom(rendezvous(), root, { stopped });
  if (entry || stopped() || !makeWay()) return entry;
  manualCodes.value = [];
  const room = RoomConversation.start(
    rendezvous(),
    root,
    { ...opts, role: "creator", name: myName },
    linkHooks(),
  );
  const files = opts.takeFiles?.();
  showChat(room);
  if (files) void room.share(files, 0);
  return null;
}

/**
 * Enters the room of a link. After a reload (`saved`), whoever was in it may have been the last
 * one: it asks first, and opens the room again if it is empty.
 */
export async function enterRoom(
  fragment: string,
  passphrase: string | undefined,
  saved: ConversationRoute | null,
): Promise<void> {
  const id = linkInfo(fragment).room ?? "";
  const current = show({ name: "room", id, step: "entering" });
  await painted();
  if (!current()) return;
  const root = rootOf(id);
  let role: "creator" | "joiner" = "joiner";
  if (saved && (saved.role === "creator" || saved.connected)) {
    const only = passphrase ? "passphrase" : "approval";
    const entry = await probeRoom(rendezvous(), root, { only, stopped: () => !current() });
    if (!current()) return;
    if (!entry) role = "creator";
    // Too short to have opened the room: it would open another one, that nobody else can enter.
    if (!entry && passphrase && !hush().roomCheckPassphrase(normalizePassphrase(passphrase))) {
      view.value = { name: "passphrase", fragment, error: "vaultWrong" };
      return;
    }
  }
  const conv = RoomConversation.start(
    rendezvous(),
    root,
    {
      id,
      role,
      ...(passphrase ? { passphrase } : {}),
      name: myName,
      ttl: saved?.ttl ?? settings.value.ttl,
    },
    linkHooks(),
  );
  endRestoring();
  showChat(conv, saved ?? undefined);
}
