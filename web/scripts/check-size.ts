/**
 * Bundle budget: the JavaScript needed for the first screen (the entry
 * script and everything it imports statically) must stay under 69 KB gzip.
 * Lazily loaded chunks (QR scanner) are reported but not counted. The Rust
 * core (.wasm) has its own budget.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

// 60 KB until drops: the core's drop bindings (their JavaScript glue cannot load later) and the
// first screen's drop entry points added about 5 KB; the drop screens and code load on first use.
// 66 KB until pqbox: the core's streaming SHA-256 binding and the copy naming the new suite added
// about 0.6 KB (the offline codes panel now loads on first use).
// PQBox sealed-store 3 adds its historical-read migration path (measured 67.8 KB).
export const BUDGET_GZIP = 69 * 1024;
// 200 KB until pqbox: its pqbox-max suite (ML-KEM-1024, ML-DSA-87, P-384) and the code of the
// suites it can also read took the core from about 130 KB to 215 KB gzip, and pqbox 1.1's
// ML-KEM (libcrux) to 236 KB. 240 KB until pqbox 1.2's cargo features: building pqbox-max alone,
// without the xwing suite hush never accepts, brought it down to 175 KB.
export const WASM_BUDGET_GZIP = 180 * 1024;
const DIST = resolve(import.meta.dir, "../dist");

const gz = (file: string) => gzipSync(readFileSync(file), { level: 9 }).length;

/** The entry script plus its static import closure. */
export function initialScripts(dist: string): string[] {
  const html = readFileSync(join(dist, "index.html"), "utf8");
  const entries = [...html.matchAll(/<script[^>]+src="\.\/([^"]+)"/g)].map((m) =>
    join(dist, m[1] as string),
  );
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = readFileSync(file, "utf8");
    // Static imports only: `import ... from "./x.js"` and `import "./x.js"`, not `import("./x.js")`.
    for (const m of src.matchAll(
      /(?:^|[;\s}])import\s*(?:[^"'()]*?\bfrom\s*)?["'](\.\/[^"']+\.js)["']/g,
    )) {
      visit(join(dirname(file), m[1] as string));
    }
  };
  for (const e of entries) visit(e);
  return [...seen];
}

if (import.meta.main) {
  const initial = initialScripts(DIST);
  let total = 0;
  for (const f of initial) total += gz(f);
  const assets = join(DIST, "assets");
  const files = readdirSync(assets, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => relative(assets, join(e.parentPath, e.name)))
    .sort();
  for (const f of files) {
    const p = join(assets, f);
    const tag = initial.includes(p)
      ? "initial"
      : f.endsWith(".js")
        ? "lazy"
        : f.endsWith(".wasm")
          ? "wasm"
          : "asset";
    console.log(`${tag.padEnd(8)} ${(gz(p) / 1024).toFixed(1).padStart(6)} KB gz  ${f}`);
  }
  console.log(`initial JS: ${(total / 1024).toFixed(1)} KB gzip (budget ${BUDGET_GZIP / 1024} KB)`);
  const wasm = files
    .filter((f) => f.endsWith(".wasm"))
    .reduce((n, f) => n + gz(join(assets, f)), 0);
  console.log(
    `wasm core: ${(wasm / 1024).toFixed(1)} KB gzip (budget ${WASM_BUDGET_GZIP / 1024} KB)`,
  );
  if (total > BUDGET_GZIP || wasm > WASM_BUDGET_GZIP) {
    console.error("over budget");
    process.exit(1);
  }
}
