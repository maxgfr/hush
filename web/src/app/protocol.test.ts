import { describe, expect, test } from "bun:test";
import { utf8 } from "../lib/bytes";
import {
  cleanName,
  decodeChat,
  decodeChunk,
  decodeCtrl,
  decodeHello,
  encodeChunk,
  MAX_TEXT,
  newId,
  splitText,
} from "./protocol";

const json = (v: unknown) => utf8(JSON.stringify(v));

describe("application protocol", () => {
  test("ids are 16 base64url characters", () => {
    for (let i = 0; i < 50; i++) expect(newId()).toMatch(/^[A-Za-z0-9_-]{16}$/);
  });

  test("names lose control, zero-width and bidi-override characters", () => {
    expect(cleanName(" Al‮ice​\u0007 ")).toBe("Alice");
    expect(cleanName("x".repeat(200)).length).toBe(64);
  });

  test("chat messages are validated strictly", () => {
    expect(decodeChat(json({ t: "msg", id: newId(), ts: 1, text: "hi" }))).toMatchObject({
      text: "hi",
    });
    expect(decodeChat(json({ t: "msg", id: "x", ts: 1, text: "hi" }))).toBeNull();
    expect(decodeChat(json({ t: "msg", id: newId(), ts: -1, text: "hi" }))).toBeNull();
    expect(decodeChat(json({ t: "msg", id: newId(), ts: 1, text: "hi", ttl: 1e9 }))).toBeNull();
    expect(decodeChat(json({ t: "nope" }))).toBeNull();
    expect(decodeChat(utf8("not json"))).toBeNull();
    expect(decodeChat(json([1, 2]))).toBeNull();
  });

  test("a message's length counts characters, as the native engine does", () => {
    const msg = (text: string) => decodeChat(json({ t: "msg", id: newId(), ts: 1, text }));
    for (const one of ["a", "é", "🦊"]) {
      const longest = one.repeat(MAX_TEXT);
      expect(msg(longest)).toMatchObject({ text: longest });
      expect(msg(`${longest}${one}`)).toBeNull();
    }
  });

  test("a long text is cut at one line end or space, and nothing else is lost", () => {
    const start = "a".repeat(MAX_TEXT - 1);
    expect(splitText(`${start}\n\n    word`)).toEqual([`${start}\n`, "    word"]);
    // Code: every line keeps its indentation, whichever one the cut falls on.
    const code = Array.from({ length: 200 }, (_, i) => `${" ".repeat(i % 13)}line ${i}`).join("\n");
    for (let max = 100; max < 130; max++) {
      const parts = splitText(code, max);
      expect(parts.join("\n")).toBe(code);
      expect(parts.every((p) => p.length <= max)).toBe(true);
    }
  });

  test("file offers sanitize names and types", () => {
    const f = decodeChat(
      json({
        t: "file",
        id: newId(),
        ts: 1,
        name: "../../x.sh",
        size: 3,
        mime: "text/html;<script>",
        sha256: "a".repeat(64),
      }),
    );
    expect(f).toMatchObject({ name: ".._.._x.sh", mime: "application/octet-stream" });
    expect(
      decodeChat(
        json({ t: "file", id: newId(), ts: 1, name: "a", size: 3, mime: "x/y", sha256: "zz" }),
      ),
    ).toBeNull();
  });

  test("control messages and handshake payloads", () => {
    expect(decodeCtrl(json({ t: "verified" }))).toEqual({ t: "verified" });
    expect(decodeCtrl(json({ t: "lock", locked: "yes" }))).toBeNull();
    const hs1 = "aB_-".repeat(10).concat("abc");
    for (const t of ["admit", "refuse"]) {
      expect(decodeCtrl(json({ t, hs1, extra: 1 }))).toEqual({ t, hs1 } as never);
      for (const bad of [`${hs1}a`, hs1.slice(1), hs1.replace("_", "+"), 7, null, undefined])
        expect(decodeCtrl(json({ t, hs1: bad }))).toBeNull();
    }
    expect(decodeHello(json({ v: 1, name: "Bob", sdp: "v=0" }))).toEqual({
      v: 1,
      name: "Bob",
      sdp: "v=0",
    });
    expect(decodeHello(json({ v: 2 }))).toBeNull();
  });

  test("file chunks round-trip", () => {
    const id = newId();
    const c = decodeChunk(encodeChunk(id, 7, new Uint8Array([1, 2, 3])));
    expect(c?.id).toBe(id);
    expect(c?.index).toBe(7);
    expect([...(c?.data ?? [])]).toEqual([1, 2, 3]);
    expect(decodeChunk(new Uint8Array(5))).toBeNull();
    expect(() => encodeChunk("short", 0, new Uint8Array())).toThrow();
  });
});
