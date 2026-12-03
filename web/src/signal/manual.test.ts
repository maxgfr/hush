import { expect, test } from "bun:test";
import { decodeManual, encodeManual, PartCollector, splitManual } from "./manual";

const wire = `${"A".repeat(1200)}${"b-_9".repeat(500)}tagEND`;
const code = encodeManual(wire);

test("a short code stays one QR", () => {
  expect(splitManual("hushcode:abc")).toEqual(["hushcode:abc"]);
});

test("a long code splits into parts that join back in any order", () => {
  const parts = splitManual(code);
  expect(parts.length).toBe(3);
  for (const p of parts) expect(p.length).toBeLessThan(1500);
  const c = new PartCollector();
  expect(c.add(parts[2] as string)).toEqual({ have: 1, total: 3 });
  expect(c.add(parts[2] as string)).toEqual({ have: 1, total: 3 });
  expect(c.add(`  ${parts[0]}\n`)).toEqual({ have: 2, total: 3 });
  const done = c.add(parts[1] as string);
  expect(done).toEqual({ code });
  expect(decodeManual((done as { code: string }).code)).toBe(wire);
});

test("parts of another code start over, other text is not a part", () => {
  const c = new PartCollector();
  const a = splitManual(code);
  const b = splitManual(encodeManual(`${wire}XYZ123`));
  c.add(a[0] as string);
  expect(c.add(b[1] as string)).toEqual({ have: 1, total: 3 });
  expect(c.add(code)).toBeNull();
  expect(c.add("hushpart:t:4/3:abc")).toBeNull();
  expect(c.add("hushpart:t:1/1:abc")).toBeNull();
});
