/**
 * Application messages, inside session frames. Control and chat lanes carry
 * UTF-8 JSON; the file lane carries binary chunks. The CLI speaks the same
 * format (crates/hush-cli/src/app.rs); see PROTOCOL.md.
 *
 * Everything decoded here comes from the peer: validate strictly, never trust.
 */
import { fromUtf8, utf8 } from "../lib/bytes";

/** Handshake payloads (encrypted inside HS1/HS2/HS3 and C1/C2/C3). */
export interface HelloPayload {
  v: 1;
  name?: string;
  sdp?: string;
  /** Number of files in a web drop, authenticated by the link handshake. */
  dropCount?: number;
  /** Contact requests carry the requester's bundle (base64url). */
  bundle?: string;
  note?: string;
  /** Requests to enter a room: the sender's clock, and its rendezvous tag (base64url). */
  at?: number;
  tag?: string;
}

export type CtrlMessage =
  | { t: "verified" }
  | { t: "name"; name: string }
  | { t: "card"; card: string }
  | { t: "lock"; locked: boolean }
  | { t: "resume"; fragment: string }
  /** Someone who knocked at a room may enter, or not: `hs1` is the hash of their HS1. */
  | { t: "admit" | "refuse"; hs1: string };

export type ChatMessage =
  | { t: "msg"; id: string; ts: number; text: string; ttl?: number }
  | { t: "del"; id: string }
  | {
      t: "file";
      id: string;
      ts: number;
      name: string;
      size: number;
      mime: string;
      sha256: string;
      ttl?: number;
      /** Where it goes in a folder that was sent (`album/2024/a.jpg`), already checked. */
      path?: string;
    }
  | { t: "file-get"; id: string }
  | { t: "file-end"; id: string }
  | { t: "file-cancel"; id: string }
  /** No direct path: please seal the file on blob servers instead. */
  | { t: "file-drop-req"; id: string }
  /** Where the sealed copy waits; `k` (the file key) only ever travels inside the session. */
  | { t: "file-drop"; id: string; hdr: string; srv: string[]; k: string }
  /**
   * Files shared in a room: more come, or that was all of them, but for `missing` files (1 to
   * 4096, left out when none) that their sender could not read.
   */
  | { t: "shared"; more: boolean; missing?: number };

/** Longest message, in characters (Unicode code points), as in the native engine. */
export const MAX_TEXT = 16_000;

/**
 * A long text as messages, cut at the end of a line, or else at a space, when there is one: the
 * new message stands for that character, and everything else is kept (the next line's indentation).
 * `max` counts JavaScript's string units here, never fewer than the characters: earlier web versions
 * refused more.
 */
export function splitText(text: string, max = MAX_TEXT): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let at = rest.lastIndexOf("\n", max);
    if (at < max / 2) at = rest.lastIndexOf(" ", max);
    let next = at + 1;
    if (at < max / 2) {
      at = max;
      // Never through the middle of an emoji (a surrogate pair).
      if (/[\ud800-\udbff]/.test(rest.charAt(at - 1))) at--;
      next = at;
    }
    parts.push(rest.slice(0, at));
    rest = rest.slice(next);
  }
  return rest ? [...parts, rest] : parts;
}

/** Longest signed bundle (9,181 bytes, the core's `bundle::MAX_BUNDLE`), in base64url. */
const MAX_BUNDLE_B64 = 12_242;
/** Longest contact card (13,912 bytes, the core's `bundle::MAX_CARD`), in base64url. */
const MAX_CARD_B64 = 18_550;
export const MAX_NAME = 64;
export const MAX_FILE = 4 * 1024 * 1024 * 1024;

/**
 * A string of at most `max` characters, counted as the native engine does (`str_max` in the core of
 * the apps): an emoji is one, though JavaScript stores it as two units.
 */
const isStr = (v: unknown, max: number): v is string =>
  typeof v === "string" &&
  (v.length <= max || (v.length <= 2 * max && Array.from(v).length <= max));
const isId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{8,32}$/.test(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isTtl = (v: unknown) => v === undefined || (isNum(v) && v <= 30 * 86_400);
const isB64u32 = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
const isTag = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{22}$/.test(v);
const isHost = (v: unknown): v is string =>
  typeof v === "string" && /^[a-z0-9][a-z0-9.:-]{0,252}$/.test(v) && !v.endsWith(".p");

/**
 * A relative path that is safe to recreate under a download folder (as `drop::valid_path` in
 * the core): `/`-separated, no empty, `.` or `..` component, no backslash or control character.
 */
export function validPath(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.length > 0 &&
    new TextEncoder().encode(p).length <= 1024 &&
    !Array.from(p).some((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return ch === "\\" || c < 0x20 || (c >= 0x7f && c <= 0x9f) || UNSAFE.has(c);
    }) &&
    p.split("/").every((c) => c !== "" && c !== "." && c !== "..")
  );
}

export const encodeJson = (v: unknown): Uint8Array => utf8(JSON.stringify(v));

function parse(data: Uint8Array): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(fromUtf8(data));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Zero-width and bidirectional-override characters a peer could use to spoof the UI. */
export const UNSAFE = new Set([
  0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067,
  0x2068, 0x2069, 0xfeff,
]);

/** Drops control, zero-width and bidi-override characters from a peer-chosen name. */
export function cleanName(s: string): string {
  return Array.from(s)
    .filter((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return c >= 0x20 && !(c >= 0x7f && c <= 0x9f) && !UNSAFE.has(c);
    })
    .join("")
    .trim()
    .slice(0, MAX_NAME);
}

export function decodeHello(data: Uint8Array): HelloPayload | null {
  const o = parse(data);
  if (o?.v !== 1) return null;
  const out: HelloPayload = { v: 1 };
  if (isStr(o.name, 256)) out.name = cleanName(o.name);
  if (isStr(o.sdp, 64_000)) out.sdp = o.sdp;
  if (isStr(o.bundle, MAX_BUNDLE_B64)) out.bundle = o.bundle;
  if (isStr(o.note, 280)) out.note = o.note;
  if (isNum(o.dropCount) && Number.isInteger(o.dropCount) && o.dropCount > 0 && o.dropCount <= 4096)
    out.dropCount = o.dropCount;
  if (isNum(o.at) && Number.isInteger(o.at)) out.at = o.at;
  if (isTag(o.tag)) out.tag = o.tag;
  return out;
}

export function decodeCtrl(data: Uint8Array): CtrlMessage | null {
  const o = parse(data);
  if (!o) return null;
  switch (o.t) {
    case "verified":
      return { t: "verified" };
    case "name":
      return isStr(o.name, 256) ? { t: "name", name: cleanName(o.name) } : null;
    case "card":
      return isStr(o.card, MAX_CARD_B64) ? { t: "card", card: o.card } : null;
    case "lock":
      return typeof o.locked === "boolean" ? { t: "lock", locked: o.locked } : null;
    case "resume":
      return isStr(o.fragment, 256) && /^\d+\.s\.[A-Za-z0-9_-]{43}\.[0-9a-z]+$/.test(o.fragment)
        ? { t: "resume", fragment: o.fragment }
        : null;
    case "admit":
    case "refuse":
      return isB64u32(o.hs1) ? { t: o.t, hs1: o.hs1 } : null;
    default:
      return null;
  }
}

export function decodeChat(data: Uint8Array): ChatMessage | null {
  const o = parse(data);
  if (!o) return null;
  switch (o.t) {
    case "msg":
      if (!isId(o.id) || !isNum(o.ts) || !isStr(o.text, MAX_TEXT) || !isTtl(o.ttl)) return null;
      return o.ttl === undefined
        ? { t: "msg", id: o.id, ts: o.ts, text: o.text }
        : { t: "msg", id: o.id, ts: o.ts, text: o.text, ttl: o.ttl as number };
    case "del":
      return isId(o.id) ? { t: "del", id: o.id } : null;
    case "file": {
      if (
        !isId(o.id) ||
        !isNum(o.ts) ||
        !isStr(o.name, 512) ||
        !isNum(o.size) ||
        o.size > MAX_FILE ||
        !isStr(o.mime, 128) ||
        !(typeof o.sha256 === "string" && /^[0-9a-f]{64}$/.test(o.sha256)) ||
        !isTtl(o.ttl)
      )
        return null;
      const f: ChatMessage = {
        t: "file",
        id: o.id,
        ts: o.ts,
        name: cleanName(o.name.replace(/[/\\]/g, "_")) || "file",
        size: Math.floor(o.size),
        mime: /^[\w.+-]+\/[\w.+-]+$/.test(o.mime) ? o.mime : "application/octet-stream",
        sha256: o.sha256,
      };
      if (o.ttl !== undefined) f.ttl = o.ttl as number;
      if (o.path !== undefined) {
        if (!validPath(o.path)) return null;
        f.path = o.path;
      }
      return f;
    }
    case "file-drop-req":
      return isId(o.id) ? { t: "file-drop-req", id: o.id } : null;
    case "file-drop": {
      if (!isId(o.id) || !isB64u32(o.hdr) || !isB64u32(o.k)) return null;
      if (!Array.isArray(o.srv) || o.srv.length === 0 || o.srv.length > 4 || !o.srv.every(isHost))
        return null;
      return { t: "file-drop", id: o.id, hdr: o.hdr, srv: o.srv as string[], k: o.k };
    }
    case "file-get":
    case "file-end":
    case "file-cancel":
      return isId(o.id) ? { t: o.t, id: o.id } : null;
    case "shared": {
      if (typeof o.more !== "boolean") return null;
      const { missing: n } = o;
      const some = !o.more && isNum(n) && Number.isInteger(n) && n > 0 && n <= 4096;
      return { t: "shared", more: o.more, ...(some ? { missing: n } : {}) };
    }
    default:
      return null;
  }
}

/** File chunks: `0x01 || id (16 ASCII bytes, a `newId()`) || index (u32 BE) || data`. */
export const CHUNK_SIZE = 48 * 1024;
const CHUNK_TAG = 1;

export function encodeChunk(id: string, index: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(21 + data.length);
  out[0] = CHUNK_TAG;
  if (id.length !== 16) throw new Error("file ids are 16 characters");
  out.set(utf8(id), 1);
  new DataView(out.buffer).setUint32(17, index);
  out.set(data, 21);
  return out;
}

export function decodeChunk(
  data: Uint8Array,
): { id: string; index: number; data: Uint8Array } | null {
  if (data.length < 21 || data[0] !== CHUNK_TAG) return null;
  let id: string;
  try {
    id = fromUtf8(data.subarray(1, 17));
  } catch {
    return null;
  }
  const index = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(17);
  return { id, index, data: data.subarray(21) };
}

/** Random message id (base64url, 16 chars: also the chunk-id width). */
export function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
