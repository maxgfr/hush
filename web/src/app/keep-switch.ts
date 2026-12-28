/**
 * Whether the identifier and the contacts are also kept on a storage of the user's own (./keep.ts,
 * localkeep), for the screens of the vault. Nothing of it is loaded, and nothing is sent, until that
 * is set up or asked for, and only while the vault is open.
 */
import { effect } from "@preact/signals";
import { syncSwitch } from "localkeep/switch";
import { loadCode } from "./load";
import { contactsManager } from "./state";
import {
  changes,
  contacts,
  eraseVault,
  initStore,
  isUnlocked,
  loadAll,
  lockVault,
  unlockVault,
  vaultState,
} from "./store";

let loaded: typeof import("./keep") | undefined;

export const sync = syncSwitch("hush", async () => {
  loaded = await loadCode(() => import("./keep"));
  return loaded;
});

/** What fails here is tried again after the next change, and said in the contacts screen. */
function start(): void {
  if (sync.isSetUp())
    void sync
      .load()
      .then(({ getKeep }) => getKeep())
      .catch(() => {});
}

/** Goes on with the contacts that a sync or another tab left. */
export async function show(): Promise<void> {
  try {
    if (!isUnlocked()) return;
    await loadAll();
  } catch {
    return; // locked meanwhile
  }
  const book = contactsManager();
  // As when one is removed here.
  for (const [key, chat] of book.chats.value)
    if (!contacts.value.some((c) => c.key === key)) chat.end();
  book.watch();
}

/** The other tabs of hush: what this one changed in the vault, or that it is gone. */
type Said = "changed" | "erased";
const tabs = typeof BroadcastChannel === "function" ? new BroadcastChannel("hush.vault") : null;
if (tabs)
  tabs.onmessage = ({ data }: MessageEvent<Said>) => {
    if (data === "changed") return void show();
    // Being unlocked too: that then fails. What another tab made since is looked for after.
    if (vaultState.value !== "none") lock();
    void initStore();
  };

let seen = changes.value;
effect(() => {
  const now = changes.value;
  if (now === seen) return;
  seen = now;
  tabs?.postMessage("changed" satisfies Said);
  sync.changed();
});

export async function unlock(passphrase: string): Promise<void> {
  await unlockVault(passphrase);
  start();
}

export function lock(): void {
  contactsManager().stop();
  lockVault();
  void loaded?.closeKeep();
}

/** Rejects, with nothing erased, if the browser would not erase the vault. */
export async function erase(): Promise<void> {
  contactsManager().stop();
  try {
    // First: without a vault no sync reads anything, in any tab, so none takes its contacts for removed.
    await eraseVault();
  } catch (e) {
    if (isUnlocked()) contactsManager().watch();
    throw e;
  }
  tabs?.postMessage("erased" satisfies Said);
  // Sealed under a key that went with the vault: what cannot be erased now cannot be read either, and
  // is erased before a storage is used again (./keep.ts).
  await sync.forget().catch(() => {});
}
