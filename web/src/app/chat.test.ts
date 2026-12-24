import { afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { signal } from "@preact/signals";
import { hush, Lane, loadCore } from "../core/wasm";
import type { DropSink } from "../drop/seal";
import { toHex, utf8 } from "../lib/bytes";
import type { Rendezvous } from "../net/rendezvous";
import { Chat, type ChatHooks, MAX_ITEMS } from "./chat";
import type { FileItem } from "./files";
import type { PeerConn } from "./peer";
import { CHUNK_SIZE, decodeChat, encodeChunk, newId } from "./protocol";
import { pull } from "./pull";

// File hashes run in the WebAssembly core, whichever test file loads first.
beforeAll(async () => {
  await loadCore();
});

class TestChat extends Chat {
  readonly group = true;
  protected cleanup(): void {}
  receive(peer: PeerConn, msg: unknown): Promise<void> {
    // onChat is private: reach it as a peer's frame would.
    const self = this as unknown as { onChat(p: PeerConn, m: unknown): Promise<void> };
    return self.onChat(peer, msg);
  }
  tick(): void {
    this.sweep();
  }
}

/** Just enough of a peer: a tag, a name, a link and what it was sent. */
function fakePeer(name: string) {
  const sent: { lane: number; data: Uint8Array }[] = [];
  const peer = {
    tag: crypto.getRandomValues(new Uint8Array(16)),
    name: signal(name),
    state: signal("direct"),
    rtc: { isOpen: true },
    isVerified: true,
    send: async (lane: number, data: Uint8Array) => {
      // A real link takes its time: other frames arrive while a file streams.
      await new Promise((r) => setTimeout(r, 1));
      sent.push({ lane, data });
    },
    end() {},
  } as unknown as PeerConn;
  return { peer, sent };
}

const chats: Chat[] = [];
function newChat(hooks: ChatHooks = {}): TestChat {
  const chat = new TestChat({} as Rendezvous, () => "me", hooks);
  chats.push(chat);
  return chat;
}
afterEach(() => {
  for (const c of chats.splice(0)) c.end();
  setSystemTime();
});

const msg = (id: string, text = "hi") => ({ t: "msg", id, ts: 1, text });
const offer = (id: string) => ({
  t: "file",
  id,
  ts: 1,
  name: "a.bin",
  size: 10,
  mime: "application/octet-stream",
  sha256: "0".repeat(64),
});

describe("message ids chosen by peers", () => {
  test("a message or file reusing an id already shown is dropped, whoever wrote it", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    const eve = fakePeer("eve");
    await chat.sendText("mine");
    const mine = chat.items.value[0]?.id as string;
    const theirs = newId();
    await chat.receive(bob.peer, msg(theirs));
    await chat.receive(eve.peer, msg(mine, "spoof"));
    await chat.receive(eve.peer, msg(theirs, "spoof"));
    await chat.receive(eve.peer, offer(mine));
    await chat.receive(bob.peer, msg(theirs, "again"));
    expect(chat.items.value.map((i) => i.text)).toEqual(["mine", "hi"]);
    expect(new Set(chat.items.value.map((i) => i.id)).size).toBe(chat.items.value.length);
  });

  test("only a message's sender can delete it, and kept history hears whose it was", async () => {
    const deleted: [string, boolean][] = [];
    const chat = newChat({ onDelete: (_c, id, mine) => deleted.push([id, mine]) });
    const bob = fakePeer("bob");
    const eve = fakePeer("eve");
    await chat.sendText("mine");
    const mine = chat.items.value[0]?.id as string;
    const theirs = newId();
    await chat.receive(bob.peer, msg(theirs));
    await chat.receive(eve.peer, { t: "del", id: mine });
    await chat.receive(eve.peer, { t: "del", id: theirs });
    expect(chat.items.value).toHaveLength(2);
    expect(deleted).toEqual([]);
    await chat.receive(bob.peer, { t: "del", id: theirs });
    expect(chat.items.value.map((i) => i.text)).toEqual(["mine"]);
    expect(deleted).toEqual([[theirs, false]]);
    await chat.retract(mine);
    expect(chat.items.value).toEqual([]);
    expect(deleted).toEqual([
      [theirs, false],
      [mine, true],
    ]);
  });
});

describe("long texts", () => {
  test("a text longer than a message goes as several, whole and in order", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    chat.peers.value = [bob.peer];
    const words = Array.from({ length: 6000 }, (_, i) => `word${i}`).join(" ");
    await chat.sendText(words);
    const sent = bob.sent.map((s) => decodeChat(s.data));
    expect(sent.length).toBeGreaterThan(1);
    const texts = sent.map((m) => (m?.t === "msg" ? m.text : ""));
    expect(texts.join(" ")).toBe(words);
    expect(chat.items.value.map((i) => i.text)).toEqual(texts);
  });

  test("an emoji is never cut in two", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    chat.peers.value = [bob.peer];
    const text = `a${"🦊".repeat(9000)}`;
    await chat.sendText(text);
    const texts = bob.sent
      .map((s) => decodeChat(s.data))
      .map((m) => (m?.t === "msg" ? m.text : ""));
    expect(texts.join("")).toBe(text);
    // Half of an emoji is a lone surrogate.
    expect(texts.filter((x) => /\p{Surrogate}/u.test(x))).toEqual([]);
  });
});

describe("limits on what a peer can pile up", () => {
  test("a conversation keeps the newest items only", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    const first = newId();
    await chat.receive(bob.peer, msg(first));
    for (let n = 0; n < MAX_ITEMS + 10; n++) await chat.receive(bob.peer, msg(newId(), `${n}`));
    expect(chat.items.value).toHaveLength(MAX_ITEMS);
    expect(chat.items.value.at(-1)?.text).toBe(`${MAX_ITEMS + 9}`);
    expect(chat.items.value.some((i) => i.id === first)).toBe(false);
  });

  test("a file streams once at a time per peer, however often it is asked for", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    chat.peers.value = [bob.peer];
    await chat.sendFile(new File([new Uint8Array(CHUNK_SIZE * 2 + 1)], "a.bin"));
    const id = chat.items.value[0]?.id as string;
    const chunks = () => bob.sent.filter((s) => s.lane === Lane.FILE).length;
    await Promise.all(
      Array.from({ length: 5 }, () => chat.receive(bob.peer, { t: "file-get", id })),
    );
    expect(chunks()).toBe(3);
    // Once done, asking again is a fresh download.
    await chat.receive(bob.peer, { t: "file-get", id });
    expect(chunks()).toBe(6);
  });
});

describe("files leave with their message", () => {
  test("an expired file is no longer served and its object URL is revoked", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    chat.peers.value = [bob.peer];
    chat.setTtl(30);
    await chat.sendFile(new File([new Uint8Array(100)], "a.bin"));
    const item = chat.items.value[0];
    const url = item?.file?.url.value as string;
    expect(url).toStartWith("blob:");
    setSystemTime(new Date(Date.now() + 31_000));
    chat.tick();
    expect(chat.items.value).toEqual([]);
    expect(item?.file?.url.value).toBeNull();
    await chat.receive(bob.peer, { t: "file-get", id: item?.id });
    expect(bob.sent.filter((s) => s.lane === Lane.FILE)).toEqual([]);
  });

  test("a drop acknowledges an empty file only after its sink has saved it", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    const id = newId();
    await chat.receive(bob.peer, {
      ...offer(id),
      size: 0,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    const file = chat.items.value[0]?.file;
    if (!file) throw new Error("no file");
    chat.download(file, true);
    expect(file.state.value).toBe("done");
    expect(bob.sent).toEqual([]);
    await chat.acknowledgeFile(file);
    expect(bob.sent).toHaveLength(1);
    expect(new TextDecoder().decode(bob.sent[0]?.data)).toContain("file-end");
  });

  test("a download is dropped when its offer is deleted", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    const id = newId();
    await chat.receive(bob.peer, offer(id));
    const file = chat.items.value[0]?.file;
    if (!file) throw new Error("no file");
    chat.download(file);
    expect(file.state.value).toBe("downloading");
    await chat.receive(bob.peer, { t: "del", id });
    expect(file.state.value).toBe("failed");
    // Late chunks find no download.
    const downloads = (chat as unknown as { downloads: Map<string, unknown> }).downloads;
    expect(downloads.size).toBe(0);
  });
});

describe("files that do not come", () => {
  const TEXT = "0123456789".repeat(CHUNK_SIZE / 5); // two chunks
  const [one, two] = [utf8(TEXT).slice(0, CHUNK_SIZE), utf8(TEXT).slice(CHUNK_SIZE)];
  /** What a peer was asked and told about files. */
  const heard = (p: { sent: { lane: number; data: Uint8Array }[] }) =>
    p.sent.flatMap((s) => {
      const m = s.lane === Lane.CHAT ? decodeChat(s.data) : null;
      return m ? [m.t] : [];
    });
  const chunk = (chat: TestChat, peer: PeerConn, id: string, i: number, data: Uint8Array) =>
    (chat as unknown as { onMessage(p: PeerConn, l: number, d: Uint8Array): void }).onMessage(
      peer,
      Lane.FILE,
      encodeChunk(id, i, data),
    );
  const later = (chat: TestChat, seconds: number) => {
    setSystemTime(new Date(Date.now() + seconds * 1000));
    chat.tick();
  };

  async function offered(size = TEXT.length) {
    const chat = newChat();
    const bob = fakePeer("bob");
    chat.peers.value = [bob.peer];
    const id = newId();
    const sha256 = toHex(hush().sha256(utf8(TEXT)));
    await chat.receive(bob.peer, { ...offer(id), size, sha256 });
    const file = chat.items.value[0]?.file;
    if (!file) throw new Error("no file");
    return { chat, bob, id, file };
  }

  test("one that stands still for a minute is given up, and can be asked for again", async () => {
    const { chat, bob, id, file } = await offered();
    chat.download(file);
    later(chat, 50);
    chunk(chat, bob.peer, id, 0, one as Uint8Array);
    later(chat, 50);
    expect(file.state.value).toBe("downloading"); // it moves
    later(chat, 11);
    await new Promise((r) => setTimeout(r, 5));
    expect(file.state.value).toBe("failed");
    expect(heard(bob)).toEqual(["file-get", "file-cancel"]);

    chat.download(file);
    expect(file.state.value).toBe("downloading");
    expect(file.progress.value).toBe(0);
    await new Promise((r) => setTimeout(r, 5));
    expect(heard(bob)).toEqual(["file-get", "file-cancel", "file-get"]);
    // The end of the first attempt was still on its way; the second one starts over.
    chunk(chat, bob.peer, id, 1, two as Uint8Array);
    expect(file.state.value).toBe("downloading");
    chunk(chat, bob.peer, id, 0, one as Uint8Array);
    chunk(chat, bob.peer, id, 0, one as Uint8Array);
    chunk(chat, bob.peer, id, 1, two as Uint8Array);
    expect(file.state.value).toBe("done");
    expect(await file.blob?.text()).toBe(TEXT);
  });

  test("those of a sender who sends them one after the other wait for their turn", async () => {
    const { chat, bob, id, file } = await offered();
    const eve = fakePeer("eve");
    const theirs = async (p: PeerConn) => {
      const other = newId();
      const sha256 = toHex(hush().sha256(utf8(TEXT)));
      await chat.receive(p, { ...offer(other), size: TEXT.length, sha256 });
      const item = chat.items.value.at(-1)?.file as FileItem;
      chat.download(item);
      return { id: other, item };
    };
    chat.download(file);
    const next = await theirs(bob.peer);
    const elsewhere = await theirs(eve.peer);
    later(chat, 50);
    chunk(chat, bob.peer, id, 0, one as Uint8Array);
    later(chat, 50);
    expect(next.item.state.value).toBe("downloading");
    expect(elsewhere.item.state.value).toBe("failed"); // only Bob sends something
    chunk(chat, bob.peer, id, 1, two as Uint8Array);
    later(chat, 50);
    expect(next.item.state.value).toBe("downloading");
    later(chat, 11);
    expect(next.item.state.value).toBe("failed");
    await new Promise((r) => setTimeout(r, 5));
    expect(heard(bob)).toEqual(["file-get", "file-get", "file-end", "file-cancel"]);
  });

  test("a small sealed copy waits for the large one before it", async () => {
    const { chat, bob, file } = await offered(30_000_000);
    (bob.peer as unknown as { rtc: { isOpen: boolean } }).rtc.isOpen = false;
    bob.peer.state.value = "relay";
    await chat.receive(bob.peer, offer(newId()));
    const small = chat.items.value.at(-1)?.file as FileItem;
    chat.download(file);
    chat.download(small);
    later(chat, 280);
    expect(small.state.value).toBe("downloading");
    later(chat, 20);
    expect(small.state.value).toBe("failed");
  });

  test("taking everything again really asks again", async () => {
    const { chat, bob, id, file } = await offered();
    const saved: Uint8Array[] = [];
    const sink: DropSink = {
      begin: async () => {},
      write: async (d) => void saved.push(d),
      end: async () => {},
      close: async () => {},
      abort: async () => {},
    };
    const take = (gone = () => false) => pull(chat, [file], sink, { progress: () => {}, gone });
    const first = take();
    const failure = first.catch((e: Error) => e.message);
    later(chat, 61);
    expect(await failure).toBe("senderGone");
    let left = false;
    const second = take(() => left).catch((e: Error) => e.message);
    left = true;
    expect(await second).toBe("senderGone");
    expect(file.state.value).toBe("failed");
    const third = take();
    await new Promise((r) => setTimeout(r, 5));
    expect(heard(bob).filter((t) => t === "file-get")).toHaveLength(3);
    chunk(chat, bob.peer, id, 0, one as Uint8Array);
    chunk(chat, bob.peer, id, 1, two as Uint8Array);
    await third;
    expect(saved.reduce((n, d) => n + d.length, 0)).toBe(TEXT.length);
  });

  test("a sealed copy that never comes is given up too, later when it is large", async () => {
    const { chat, bob, file } = await offered(30_000_000);
    (bob.peer as unknown as { rtc: { isOpen: boolean } }).rtc.isOpen = false;
    bob.peer.state.value = "relay";
    chat.download(file);
    later(chat, 280);
    expect(file.state.value).toBe("downloading"); // 229 s at 128 KiB/s to upload it, and a minute
    later(chat, 10);
    await new Promise((r) => setTimeout(r, 5));
    expect(file.state.value).toBe("failed");
    expect(heard(bob)).toEqual(["file-drop-req", "file-cancel"]);
    chat.download(file);
    await new Promise((r) => setTimeout(r, 5));
    expect(heard(bob).at(-1)).toBe("file-drop-req");
  });

  test("every request for one we cannot give is answered", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    await chat.receive(bob.peer, { t: "file-drop-req", id: newId() });
    await chat.receive(bob.peer, { t: "file-get", id: newId() });
    await new Promise((r) => setTimeout(r, 5));
    expect(heard(bob)).toEqual(["file-cancel", "file-cancel"]);
    // Withdrawn while its sealed copy was being uploaded.
    await chat.sendFile(new File(["x"], "a.txt"));
    const id = chat.items.value[0]?.id as string;
    const { dropped } = chat as unknown as { dropped: Map<string, Promise<unknown>> };
    let uploaded = (_: unknown) => {};
    dropped.set(id, new Promise((r) => (uploaded = r)));
    const asked = chat.receive(bob.peer, { t: "file-drop-req", id });
    await chat.retract(id);
    uploaded({
      locator: { header: new Uint8Array(32), servers: ["x.y"] },
      key: new Uint8Array(32),
    });
    await asked;
    await new Promise((r) => setTimeout(r, 5));
    expect(heard(bob)).toEqual(["file-cancel", "file-cancel", "file-cancel"]);
    dropped.clear();
  });

  test("a sender stops when the other side gives up, and starts over when asked again", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    chat.peers.value = [bob.peer];
    await chat.sendFile(new File([new Uint8Array(CHUNK_SIZE * 20)], "a.bin"));
    const id = chat.items.value[0]?.id as string;
    const chunks = () =>
      bob.sent
        .filter((s) => s.lane === Lane.FILE)
        .map((s) => new DataView(s.data.buffer, s.data.byteOffset).getUint32(17));
    const first = chat.receive(bob.peer, { t: "file-get", id });
    while (chunks().length < 3) await new Promise((r) => setTimeout(r, 1));
    await chat.receive(bob.peer, { t: "file-cancel", id });
    const second = chat.receive(bob.peer, { t: "file-get", id });
    await Promise.all([first, second]);
    const all = chunks();
    expect(all.filter((i) => i === 0)).toHaveLength(2);
    const again = all.lastIndexOf(0);
    expect(again).toBeLessThan(10);
    expect(all.slice(again)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(heard(bob)).not.toContain("file-cancel"); // it would stop the new attempt
  });

  test("one of ours that cannot be read says so, and nobody is offered it", async () => {
    const chat = newChat();
    const bob = fakePeer("bob");
    chat.peers.value = [bob.peer];
    const broken = new File(["x"], "gone.txt");
    broken.stream = () => {
      throw new Error("NotReadableError");
    };
    expect(chat.sendFile(broken)).rejects.toThrow("NotReadableError");
    await chat.sendFile(new File(["y"], "here.txt"));
    expect(chat.items.value.map((i) => i.file?.state.value)).toEqual(["failed", "sent"]);
    expect(heard(bob)).toEqual(["file"]);
  });
});
