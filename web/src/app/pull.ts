/** Takes several offered files from their sender, one after the other, into one place. */
import { effect } from "@preact/signals";
import { distinctPath } from "../drop/entries";
import type { DropSink } from "../drop/seal";
import { fromHex } from "../lib/bytes";
import type { Chat } from "./chat";
import { type FileItem, STALL_MS } from "./files";

/**
 * Downloads `offers` over the direct link and writes each one, verified, into `sink`, which is
 * closed at the end. Throws "senderGone" or "p2p". The caller acknowledges the files.
 */
export async function pull(
  chat: Chat,
  offers: FileItem[],
  sink: DropSink,
  on: { progress(done: number): void; gone(): boolean },
): Promise<void> {
  const total = offers.reduce((n, f) => n + f.size, 0);
  const paths = new Set<string>(); // those of a conversation are not all different
  let before = 0;
  for (const [i, item] of offers.entries()) {
    chat.download(item, true);
    const gone = () => {
      if (!on.gone()) return false;
      chat.abandon(item);
      return true;
    };
    await arrived(chat, item, gone, (p) =>
      on.progress(total ? (before + p * item.size) / total : 1),
    );
    const blob = item.blob;
    if (!blob) throw new Error("p2p");
    await sink.begin(i, {
      path: distinctPath(item.path ?? item.name, paths),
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
}

function arrived(
  chat: Chat,
  item: FileItem,
  gone: () => boolean,
  on: (p: number) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const asked = Date.now();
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
      if (gone()) finish(new Error("senderGone"));
    }, 500);
    const stop = effect(() => {
      const s = item.state.value;
      on(item.progress.value);
      if (s === "done") queueMicrotask(() => finish());
      if (s !== "failed") return;
      // The conversation gives up files when nothing comes: their sender is taken for gone.
      const stalled = Date.now() - Math.max(asked, chat.lastMoved(item)) >= STALL_MS - 1000;
      queueMicrotask(() => finish(new Error(stalled ? "senderGone" : "p2p")));
    });
  });
}
