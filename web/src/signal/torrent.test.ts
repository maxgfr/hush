import { afterAll, describe, expect, test } from "bun:test";
import { fakeSockets } from "../../test/fake-socket";
import { serveApp } from "../../test/serve";
import { randomBytes } from "../lib/bytes";
import { infoHash, TorrentTransport } from "./torrent";
import { MAX_FRAME } from "./types";

const server = serveApp({ port: 0, dir: "/nonexistent" });
const url = `ws://localhost:${server.port}/tracker`;
afterAll(() => server.stop());
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function client(peerId: string) {
  const got: string[] = [];
  let resolveOnline: () => void = () => {};
  const online = new Promise<void>((r) => {
    resolveOnline = r;
  });
  const t = new TorrentTransport([url], peerId, {
    onEnvelope: (wire) => got.push(wire),
    onStatus: (s) => {
      if (s.state === "online") resolveOnline();
    },
  });
  return { t, got, online };
}

describe("torrent transport", () => {
  test("large post-quantum envelopes fit in a public tracker announce", async () => {
    const topic = randomBytes(32);
    const a = client("aaaaaaaaaaaaaaaaaaaa");
    await a.online;
    a.t.join(topic);
    await wait(50);
    const before = server.tracker.seen.length;
    a.t.send(topic, "x".repeat(20_000));
    await wait(80);
    const frames = server.tracker.seen.slice(before) as { offers?: unknown[]; numwant?: number }[];
    const broadcast = frames.find((f) => f.offers?.length);
    expect(broadcast?.offers?.length).toBe(2);
    expect(broadcast?.numwant).toBe(2);
    expect(new TextEncoder().encode(JSON.stringify(broadcast)).length).toBeLessThan(60_000);
    a.t.close();
  });

  test("broadcast reaches the swarm and direct messages reach only their target", async () => {
    const topic = randomBytes(32);
    const a = client("aaaaaaaaaaaaaaaaaaaa");
    const b = client("bbbbbbbbbbbbbbbbbbbb");
    const c = client("cccccccccccccccccccc");
    await Promise.all([a.online, b.online, c.online]);
    for (const x of [a, b, c]) x.t.join(topic);
    await wait(80);
    a.t.send(topic, "hello-wire");
    await wait(80);
    expect(b.got).toEqual(["hello-wire"]);
    expect(c.got).toEqual(["hello-wire"]);
    expect(a.got).toEqual([]);
    b.t.send(topic, "direct-wire", "aaaaaaaaaaaaaaaaaaaa");
    await wait(80);
    expect(a.got).toEqual(["direct-wire"]);
    expect(c.got).toEqual(["hello-wire"]);
    for (const x of [a, b, c]) x.t.close();
  });

  test("info_hash is the first 20 bytes of the topic", () => {
    const topic = randomBytes(32);
    const h = infoHash(topic);
    expect(h.length).toBe(20);
    expect(h.charCodeAt(19)).toBe(topic[19] as number);
  });

  test("the peer id must be 20 characters", () => {
    expect(() => new TorrentTransport([], "short", { onEnvelope() {}, onStatus() {} })).toThrow();
  });

  test("a frame longer than any envelope is dropped before it is parsed", async () => {
    const { WS, sockets } = fakeSockets();
    const got: string[] = [];
    const topic = randomBytes(32);
    const t = new TorrentTransport(
      ["ws://tracker.invalid"],
      "a".repeat(20),
      { onEnvelope: (w) => got.push(w), onStatus() {} },
      { WebSocket: WS },
    );
    t.join(topic);
    await Promise.resolve();
    const answer = (sdp: string) =>
      JSON.stringify({
        action: "announce",
        info_hash: infoHash(topic),
        peer_id: "b".repeat(20),
        answer: { type: "answer", sdp },
      });
    const room = MAX_FRAME - answer("").length;
    sockets[0]?.onmessage?.({ data: answer("A".repeat(room)) });
    sockets[0]?.onmessage?.({ data: answer("A".repeat(room + 1)) });
    expect(got.map((w) => w.length)).toEqual([room]);
    t.close();
  });
});
