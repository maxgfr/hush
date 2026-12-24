import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { hush, loadCore } from "../core/wasm";
import { IN_MEMORY, openWriter } from "../drop/save";
import { prepare, uploadHeader, uploadSegments } from "../drop/seal";
import { toHex } from "../lib/bytes";
import type { Conversation } from "./conversation";
import { type DropTarget, IncomingDrop, OutgoingDrop } from "./drop";
import { newFileItem } from "./files";
import type { PeerConn } from "./peer";
import { settings } from "./settings";
import type { Contact } from "./store";

const HOST = "localhost:9";
/** What the blob server holds, by address. */
const blobs = new Map<string, Uint8Array>();
let deletes = true;
/** Downloads handed to the browser. */
let handed = 0;

async function blossom(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const sha = url.pathname.slice(1);
  if (init.method === "PUT") {
    const data = new Uint8Array(await new Response(init.body).arrayBuffer());
    blobs.set(toHex(hush().sha256(data)), data);
    return Response.json({});
  }
  if (init.method === "DELETE") {
    if (deletes) blobs.delete(sha);
    return new Response(null, { status: deletes ? 200 : 500 });
  }
  const data = blobs.get(sha);
  return data ? new Response(data as Uint8Array<ArrayBuffer>) : new Response(null, { status: 404 });
}

const real = { fetch: globalThis.fetch, document: globalThis.document };
beforeAll(async () => {
  await loadCore();
  globalThis.fetch = blossom as unknown as typeof fetch;
  globalThis.document = {
    createElement: () => ({ click: () => handed++, remove() {} }),
    body: { append() {} },
  } as unknown as Document;
});
afterAll(() => {
  globalThis.fetch = real.fetch;
  globalThis.document = real.document;
});
beforeEach(() => {
  blobs.clear();
  deletes = true;
  handed = 0;
});

/** The page of someone opening a drop of one file, whose sender has left. */
async function incoming(once: boolean): Promise<IncomingDrop> {
  const fragment = hush().dropLinkNew(60, false, Date.now());
  const file = new File(["the only copy"], "a.txt", { type: "text/plain" });
  const sealed = await prepare(
    [{ file, path: "a.txt" }],
    { link: { fragment } },
    Date.now() + 3_600_000,
    once,
  );
  const at = await uploadHeader(sealed, [HOST]);
  await uploadSegments(sealed, at);
  const drop = IncomingDrop.link(hush().dropLinkWithLocator(fragment, at.header, at.servers));
  for (let i = 0; i < 200 && !drop.canSave(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(drop.canSave()).toBe(true);
  return drop;
}

describe("a one-time drop", () => {
  test("its copy stays until the person says they have the files", async () => {
    const drop = await incoming(true);
    const kept = blobs.size;
    expect(kept).toBe(2);
    await drop.save();
    expect(drop.state.value).toBe("done");
    expect(blobs.size).toBe(kept);
    // The save dialog was cancelled: the files can still be had.
    await drop.save();
    expect(handed).toBe(2);
    expect(blobs.size).toBe(kept);

    await drop.confirmSaved();
    expect(blobs.size).toBe(0);
    expect(drop.deleted.value).toBe(true);
    drop.close();
  });

  test("a deletion the server refuses is said, and can be asked for again", async () => {
    const drop = await incoming(true);
    await drop.save();
    deletes = false;
    await drop.confirmSaved();
    expect([drop.deleted.value, drop.deleteFailed.value]).toEqual([false, true]);
    deletes = true;
    await drop.confirmSaved();
    expect([drop.deleted.value, drop.deleteFailed.value]).toEqual([true, false]);
    expect(blobs.size).toBe(0);
    drop.close();
  });

  /** The sender is there, and hands the file over directly. Returns the files it is told of. */
  function direct(drop: IncomingDrop, item: ReturnType<typeof newFileItem>): string[] {
    item.blob = new Blob(["the only copy"]);
    item.state.value = "done";
    const told: string[] = [];
    (drop as unknown as { conv: Conversation }).conv = {
      download() {},
      end() {},
      acknowledgeFile: async (i: { id: string }) => void told.push(i.id),
    } as unknown as Conversation;
    drop.offers.value = [item];
    drop.online.value = true;
    return told;
  }

  test("received directly, the sender (who deletes the copy) hears it only then too", async () => {
    const drop = await incoming(true);
    const f = drop.manifest.value?.files[0];
    if (!f) throw new Error("no file");
    const item = newFileItem(
      { id: "a".repeat(16), name: f.path, size: f.size, mime: f.mime, sha256: toHex(f.sha256) },
      {} as PeerConn,
    );
    const told = direct(drop, item);

    await drop.save();
    expect(drop.source.value).toBe("p2p");
    expect(told).toEqual([]);
    expect(blobs.size).toBe(2);
    await drop.confirmSaved();
    expect(told).toEqual([item.id]);
    expect(blobs.size).toBe(0);
    drop.close();
  });

  test("a copy that could not be read may be one-time: the sender waits as well", async () => {
    const fragment = hush().dropLinkNew(60, false, Date.now());
    // Nothing at that address for us: the server is down, or blocked here.
    const drop = IncomingDrop.link(
      hush().dropLinkWithLocator(fragment, new Uint8Array(32).fill(7), [HOST]),
    );
    const data = new TextEncoder().encode("the only copy");
    const sha256 = toHex(hush().sha256(data));
    const item = newFileItem(
      { id: "a".repeat(16), name: "a.txt", size: data.length, mime: "text/plain", sha256 },
      {} as PeerConn,
    );
    const told = direct(drop, item);
    for (let i = 0; i < 200 && !drop.canSave(); i++) await new Promise((r) => setTimeout(r, 10));

    await drop.save();
    expect(drop.state.value).toBe("done");
    expect(told).toEqual([]);
    expect(drop.unconfirmed.value).toBe(true);
    await drop.confirmSaved();
    expect(told).toEqual([item.id]);
    drop.close();
  });
});

test("a drop only says it is one-time when its copy will be", () => {
  const [bob, eve] = [{ name: "Bob" }, { name: "Eve" }] as [Contact, Contact];
  const once = (target: DropTarget, p2pOnly = false) =>
    new OutgoingDrop([], { ttlMin: 60, once: true, p2pOnly, target }).once;
  expect(once({ kind: "link" })).toBe(true);
  expect(once({ kind: "people", contacts: [bob], me: false })).toBe(true);
  // The first to download it would leave nothing for the others.
  expect(once({ kind: "people", contacts: [bob, eve], me: false })).toBe(false);
  expect(once({ kind: "people", contacts: [bob], me: true })).toBe(false);
  expect(once({ kind: "people", contacts: [], me: true })).toBe(false);
  // No copy at all.
  expect(once({ kind: "link" }, true)).toBe(false);
});

test("a drop that can be downloaded several times asks nothing", async () => {
  const drop = await incoming(false);
  await drop.save();
  expect(drop.state.value).toBe("done");
  expect(drop.unconfirmed.value).toBe(false);
  expect(blobs.size).toBe(2);
  drop.close();
});

test("only a file the person picked is known to be on disk", async () => {
  expect((await openWriter("a.bin", 10, "text/plain")).certain).toBe(false);
  const before = globalThis.window;
  globalThis.window = {
    showSaveFilePicker: async () => ({ createWritable: async () => ({}) }),
  } as unknown as typeof globalThis.window;
  try {
    expect((await openWriter("a.bin", IN_MEMORY + 1, "text/plain")).certain).toBe(true);
  } finally {
    globalThis.window = before;
  }
});

test("a link made without any server does not say that a copy waits there", async () => {
  // The servers were removed in another tab, after this page offered to keep a copy.
  const before = { settings: settings.value, location: globalThis.location };
  settings.value = { ...settings.value, blossom: [] };
  globalThis.location = new URL("https://hush.test/") as unknown as Location;
  const drop = new OutgoingDrop([{ file: new File(["x"], "a.txt"), path: "a.txt" }], {
    ttlMin: 60,
    once: false,
    p2pOnly: false,
    target: { kind: "link" },
  });
  (drop as unknown as { host(): void }).host = () => {}; // no network here
  try {
    await drop.start();
    expect(drop.phase.value).toBe("ready");
    expect(drop.copyUnavailable.value).toBe(true);
  } finally {
    drop.close();
    settings.value = before.settings;
    globalThis.location = before.location;
  }
});
