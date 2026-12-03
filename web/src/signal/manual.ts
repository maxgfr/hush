/**
 * Manual transport: no network at all. The sealed envelope (SDP already
 * minimized and deflate-compressed by the envelope layer, then encrypted) is
 * shown as a QR code / text that the other person scans or pastes, and their
 * answer comes back the same way. Works offline on a LAN, or when you do not
 * want any relay or tracker to even see a topic.
 */
import type { SignalTransport, TransportHandlers, TransportStatus } from "./types";

export const MANUAL_PREFIX = "hushcode:";

export function encodeManual(wire: string): string {
  return MANUAL_PREFIX + wire;
}

/** Accepts the code with arbitrary whitespace or line breaks (QR scanners, chat apps). */
export function decodeManual(code: string): string | null {
  const s = code.replace(/\s+/g, "");
  if (!s.startsWith(MANUAL_PREFIX)) return null;
  const wire = s.slice(MANUAL_PREFIX.length);
  return /^[A-Za-z0-9_-]{40,}$/.test(wire) ? wire : null;
}

/**
 * A post-quantum handshake code (ML-KEM-1024 ciphertexts, ML-DSA-87 signatures)
 * is too long for one QR code, so beyond this many characters it is shown as
 * several, each `hushpart:<tag>:<i>/<n>:<chunk>`. The tag (the code's last
 * characters, from its AEAD tag) keeps parts of different codes apart; the
 * joined code is then checked like any other, so a forged part only fails.
 */
export const PART_PREFIX = "hushpart:";
export const QR_PART_MAX = 1400;
const MAX_PARTS = 16;

export function splitManual(code: string, max = QR_PART_MAX): string[] {
  if (code.length <= max) return [code];
  const size = Math.ceil(code.length / Math.ceil(code.length / max));
  const n = Math.ceil(code.length / size);
  const tag = code.slice(-6);
  return Array.from(
    { length: n },
    (_, i) => `${PART_PREFIX}${tag}:${i + 1}/${n}:${code.slice(i * size, (i + 1) * size)}`,
  );
}

export type PartResult = { code: string } | { have: number; total: number };

/** Gathers scanned or pasted parts, in any order, until a whole code is in. */
export class PartCollector {
  private tag = "";
  private total = 0;
  private readonly parts = new Map<number, string>();

  /** Null when `text` is not a part; else the joined code, or how many parts are in. */
  add(text: string): PartResult | null {
    const m = /^hushpart:([A-Za-z0-9_-]{1,16}):(\d{1,2})\/(\d{1,2}):([A-Za-z0-9_:-]+)$/.exec(
      text.replace(/\s+/g, ""),
    );
    if (!m) return null;
    const [, tag = "", i = "", n = "", chunk = ""] = m;
    const index = Number(i);
    const total = Number(n);
    if (total < 2 || total > MAX_PARTS || index < 1 || index > total) return null;
    if (tag !== this.tag || total !== this.total) {
      this.tag = tag;
      this.total = total;
      this.parts.clear();
    }
    this.parts.set(index, chunk);
    if (this.parts.size < total) return { have: this.parts.size, total };
    let code = "";
    for (let k = 1; k <= total; k++) code += this.parts.get(k) ?? "";
    this.reset();
    return { code };
  }

  reset(): void {
    this.tag = "";
    this.total = 0;
    this.parts.clear();
  }
}

export class ManualTransport implements SignalTransport {
  readonly name = "manual" as const;
  private readonly topics = new Map<string, Uint8Array>();

  constructor(
    private readonly handlers: TransportHandlers,
    /** Called with a code to display; `to` is the intended recipient when known. */
    private readonly onOutgoing: (code: string, to?: string) => void,
  ) {
    this.handlers.onStatus(this.status());
  }

  join(topic: Uint8Array): void {
    this.topics.set(Array.from(topic.subarray(0, 8)).join(","), topic);
  }

  leave(topic: Uint8Array): void {
    this.topics.delete(Array.from(topic.subarray(0, 8)).join(","));
  }

  send(_topic: Uint8Array, wire: string, to?: string): void {
    this.onOutgoing(encodeManual(wire), to);
  }

  /** Feeds a pasted/scanned code in. The envelope is bound to its day's topic, so try each. */
  ingest(code: string): boolean {
    const wire = decodeManual(code);
    if (!wire) return false;
    for (const topic of this.topics.values()) this.handlers.onEnvelope(wire, topic);
    return true;
  }

  status(): TransportStatus {
    return { name: this.name, state: "online", endpoints: [] };
  }

  close(): void {
    this.topics.clear();
  }
}
