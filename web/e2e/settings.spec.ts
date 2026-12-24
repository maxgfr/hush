import { expect, test } from "@playwright/test";
import { BASE, open, person } from "./helpers";

/** What the sealed store holds for the TURN password, and which hush databases exist. */
function atRest(page: import("@playwright/test").Page, secret: string) {
  return page.evaluate(async (secret) => {
    const record = await new Promise<Uint8Array | null>((resolve) => {
      const open = indexedDB.open("hush-sealed");
      open.onupgradeneeded = () => open.transaction?.abort();
      open.onerror = () => resolve(null);
      open.onsuccess = () => {
        const get = open.result.transaction("kv").objectStore("kv").get("turn-credential");
        get.onsuccess = () => resolve(get.result ?? null);
        get.onerror = () => resolve(null);
      };
    });
    const pqbox =
      record instanceof Uint8Array &&
      record[0] === 3 &&
      record[1] === 0x50 &&
      record[2] === 0x51 &&
      record[3] === 0x42;
    const bytes = pqbox ? new TextDecoder("latin1").decode(record) : "";
    return {
      v: pqbox ? record[0] : null,
      clear: bytes.includes(secret),
      databases: (await indexedDB.databases())
        .map((d) => d.name ?? "")
        .filter((n) => n.includes("secret") || n.includes("sealed"))
        .sort(),
    };
  }, secret);
}

test("the TURN password is never kept in clear, and survives a reload", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  await open(alice);
  const page = alice.page;
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByPlaceholder("turn:turn.example.org:3478").fill("turn:relay.example:3478");
  await page.getByPlaceholder("username").fill("alice");
  await page.getByPlaceholder("credential").fill("hunter2-turn");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saved" })).toBeVisible();
  await expect(page.getByTestId("settings-unsaved")).toHaveCount(0);

  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  expect(stored).toContain("relay.example");
  expect(stored).not.toContain("hunter2-turn");
  expect(await atRest(page, "hunter2-turn")).toEqual({
    v: 3,
    clear: false,
    databases: ["hush-sealed"],
  });

  await page.reload();
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByPlaceholder("credential")).toHaveValue("hunter2-turn");
  expect(alice.errors).toEqual([]);
});

test("the network form saved in one tab does not undo what another tab saved", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  await open(alice);
  const other = await alice.ctx.newPage();
  await other.goto(alice.page.url());
  for (const page of [alice.page, other])
    await page.getByRole("button", { name: "Settings" }).click();
  await alice.page.getByRole("textbox", { name: "Trackers" }).fill("wss://half.typed.example");

  await other.getByRole("textbox", { name: "Nostr relays" }).fill("wss://relay.example");
  await other.getByPlaceholder("turn:turn.example.org:3478").fill("turn:relay.example:3478");
  await other.getByPlaceholder("username").fill("alice");
  await other.getByPlaceholder("credential").fill("hunter2-turn");
  await other.getByRole("button", { name: "Save", exact: true }).click();
  await expect(other.getByRole("button", { name: "Saved" })).toBeVisible();

  // The first tab shows them, and keeps what was being typed there.
  await expect(alice.page.getByRole("textbox", { name: "Nostr relays" })).toHaveValue(
    "wss://relay.example",
  );
  await expect(alice.page.getByRole("textbox", { name: "Trackers" })).toHaveValue(
    "wss://half.typed.example",
  );
  await expect(alice.page.getByPlaceholder("credential")).toHaveValue("hunter2-turn");
  await alice.page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(alice.page.getByRole("button", { name: "Saved" })).toBeVisible();
  await alice.page.reload();
  await alice.page.getByRole("button", { name: "Settings" }).click();
  await expect(alice.page.getByRole("textbox", { name: "Nostr relays" })).toHaveValue(
    "wss://relay.example",
  );
  await expect(alice.page.getByRole("textbox", { name: "Trackers" })).toHaveValue(
    "wss://half.typed.example",
  );
  await expect(alice.page.getByPlaceholder("credential")).toHaveValue("hunter2-turn");
  await alice.ctx.close();
});

test("a full storage is reported instead of claiming the change was saved", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  await open(alice);
  const page = alice.page;
  await page.getByRole("button", { name: "Settings" }).click();
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("settings-unsaved")).toBeVisible();
  await expect(page.getByRole("button", { name: "Saved" })).toHaveCount(0);
});

test("the French page opens the app in French for that visit, and a language picked there wins", async ({
  page,
}) => {
  const html = page.locator("html");
  await page.goto(`${BASE}/about/fr/index.html`);
  await page.getByRole("link", { name: "Ouvrir hush" }).click();
  await expect(html).toHaveAttribute("lang", "fr");
  expect(await page.evaluate(() => localStorage.getItem("hush.lang"))).toBeNull();
  await page.goto(`${BASE}/?lang=fr&kept=1`);
  await expect(html).toHaveAttribute("lang", "fr");
  await page.getByRole("button", { name: "Langue" }).click();
  await expect(page).toHaveURL(/\?kept=1/);
  await page.reload();
  await expect(html).toHaveAttribute("lang", "en");
  await page.goto(`${BASE}/?lang=xx`);
  await expect(html).toHaveAttribute("lang", "en");
});

test("a French browser opens in English; French once picked stays", async ({ browser }) => {
  const ctx = await browser.newContext({ locale: "fr-FR" });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/?nosw`);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  expect(await page.evaluate(() => localStorage.getItem("hush.lang"))).toBeNull();
  await page.getByRole("button", { name: "Language" }).click();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  await ctx.close();
});
