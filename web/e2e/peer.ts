import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "@playwright/test";
import { HOST } from "./helpers";

/** The Rust engine the CLI and the mobile apps share, scripted (crates/hush-app/examples/peer.rs). */
export const PEER_BIN = resolve(
  process.cwd(),
  "../target",
  process.env.HUSH_CLI_PROFILE ?? "debug",
  "examples/peer",
);
export interface Peer {
  child: ChildProcess;
  lines: string[];
  send(line: string): void;
  /** The first line matching, once it is printed. */
  line(re: RegExp, timeout?: number): Promise<RegExpMatchArray>;
}

export function robot(name = "Robot"): Peer {
  const data = mkdtempSync(join(tmpdir(), "hush-peer-"));
  const child = spawn(PEER_BIN, ["--relay", `ws://${HOST}/relay`, "--data", data, "--name", name], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines: string[] = [];
  child.stdout?.on("data", (d: Buffer) => {
    if (process.env.HUSH_E2E_VERBOSE) process.stderr.write(`[peer] ${d}`);
    lines.push(...d.toString().split("\n").filter(Boolean));
  });
  return {
    child,
    lines,
    send: (l) => child.stdin?.write(`${l}\n`),
    async line(re, timeout = 60_000) {
      let hit: RegExpMatchArray | null = null;
      await expect
        .poll(
          () => {
            for (const l of lines) {
              hit = l.match(re);
              if (hit) return true;
            }
            return false;
          },
          { timeout, message: `${re} in:\n${lines.join("\n")}` },
        )
        .toBe(true);
      return hit as unknown as RegExpMatchArray;
    },
  };
}
