import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");

test("the `hush backup` commands the texts name exist in the CLI", () => {
  const cli =
    /enum BackupCmd \{([\s\S]*?)\n\}/.exec(read("crates/hush-cli/src/main.rs"))?.[1] ?? "";
  const known = Array.from(cli.matchAll(/^ {4}([A-Z]\w*)/gm), (m) => m[1]?.toLowerCase());
  expect(known).toContain("inspect");
  for (const file of [
    "README.md",
    "web/src/ui/i18n.ts",
    "mobile/ios/Hush/Resources/Localizable.xcstrings",
    "mobile/android/app/src/main/res/values/strings.xml",
    "mobile/android/app/src/main/res/values-fr/strings.xml",
  ]) {
    const named = Array.from(read(file).matchAll(/hush backup (\w+)/g), (m) => m[1]);
    expect(named.length, file).toBeGreaterThan(0);
    expect(named.filter((c) => !known.includes(c))).toEqual([]);
  }
});
