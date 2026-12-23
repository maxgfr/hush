import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { BASE, close, createLink, open, person, sas, say } from "./helpers";

const PASS = "a long vault passphrase";
const back = (page: Page) => page.getByRole("button", { name: "Back", exact: true }).click();

async function createVault(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Contacts" }).click();
  await page.getByTestId("vault-pass").fill(PASS);
  await page.getByTestId("vault-confirm").fill(PASS);
  await page.getByRole("button", { name: "Create the vault" }).click();
  await expect(page.getByRole("button", { name: "Lock" })).toBeVisible();
}

test("a long text arrives whole, and a background tab counts what is waiting", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  await open(alice);
  const link = await createLink(alice);
  await bob.page.goto(link.replace("#", "?nosw#"));
  await sas(bob);
  const hide = (hidden: boolean) =>
    bob.page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await hide(true);
  await say(alice, `start ${"x ".repeat(12_000)}the end`);
  await expect(bob.page.getByText(/the end$/)).toBeAttached();
  await expect(bob.page).toHaveTitle("(2) hush");
  await hide(false);
  await expect(bob.page).toHaveTitle("hush");
  await close(alice, bob);
});

test("a wrong passphrase is asked again, without the link", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  await alice.page
    .getByTestId("drop-files")
    .setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  // The files wait while something else is looked at.
  await back(alice.page);
  await alice.page.getByTestId("home-send-files").click();
  await expect(alice.page.getByText("note.txt")).toBeVisible();
  await alice.page.getByLabel("Passphrase (optional)").fill("right words");
  await alice.page.getByTestId("drop-send").click();
  await expect(alice.page.getByTestId("drop-ready")).toBeVisible({ timeout: 30_000 });
  const link = (await alice.page.getByTestId("drop-link").textContent()) ?? "";
  await close(alice);

  const bob = await person(browser, "Bob");
  await bob.page.goto(link.replace("#", "?nosw#"));
  await bob.page.locator('input[type="password"]').fill("wrong words");
  await bob.page.getByRole("button", { name: "Join" }).click();
  await expect(bob.page.getByRole("alert")).toHaveText("Wrong passphrase.", { timeout: 30_000 });
  await bob.page.locator('input[type="password"]').fill("right words");
  await bob.page.getByRole("button", { name: "Join" }).click();
  await expect(bob.page.getByText("note.txt")).toBeVisible({ timeout: 30_000 });
  await close(bob);
});

test("leaving a direct-only link asks first", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  await alice.page
    .getByTestId("drop-files")
    .setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await alice.page.getByLabel("Peer to peer only, nothing is stored").check();
  await alice.page.getByTestId("drop-send").click();
  await expect(alice.page.getByTestId("drop-link")).toBeVisible();
  const asked = alice.page.waitForEvent("dialog", { timeout: 10_000 });
  await alice.page.close({ runBeforeUnload: true });
  expect((await asked).type()).toBe("beforeunload");
  await alice.ctx.close();
});

test("a network setting applies at once, and unreadable settings do not block the app", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice", { relays: null, blossom: 3 });
  await open(alice);
  const page = alice.page;
  await page.getByRole("button", { name: "Settings" }).click();
  const status = page.locator(".transport-status");
  await expect(status).toContainText("nostr");
  await page.getByLabel("Nostr relays", { exact: true }).first().uncheck();
  await expect(status).not.toContainText("nostr");
  await close(alice);
});

test("kept messages are readable while the contact is away, and go with the setting", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  for (const p of [alice, bob]) {
    await open(p);
    await createVault(p.page);
    await back(p.page);
  }
  const link = await createLink(alice);
  await bob.page.goto(link);
  await sas(bob);
  await alice.page.getByRole("button", { name: "They match" }).click();
  await bob.page.getByRole("button", { name: "They match" }).click();
  await expect(alice.page.getByText("Verified")).toBeVisible();
  await alice.page.getByRole("button", { name: "Menu" }).click();
  await alice.page.getByRole("menuitem", { name: "Save contact" }).click();
  await bob.page.getByRole("button", { name: "Save contact" }).click();
  await expect(alice.page.getByText("Bob is in your contacts.")).toBeVisible();
  await alice.page.getByTestId("end").click();
  for (const p of [bob, alice]) {
    await p.page.getByRole("button", { name: "New conversation" }).click();
    await p.page.getByRole("button", { name: "Contacts" }).click();
  }
  await bob.page.locator(".contact-more summary").click();
  await bob.page.getByLabel(/^History/).check();
  // The chat reads the setting when a message comes: whichever way round they connected.
  await expect(alice.page.getByText("online", { exact: true })).toBeVisible({ timeout: 60_000 });
  await alice.page.getByRole("button", { name: /^Bob/ }).click();
  for (const text of ["one", "two", "three"]) await say(alice, text);
  await expect(bob.page.locator(".count")).toHaveText("3");
  await close(alice);

  await bob.page.getByRole("button", { name: "Read the kept messages" }).click();
  await expect(bob.page.locator(".kept .text")).toHaveText(["one", "two", "three"]);
  await bob.page.getByLabel(/^History/).uncheck();
  await expect(bob.page.locator(".kept")).toHaveCount(0);
  await bob.page.getByLabel(/^History/).check();
  await bob.page.getByRole("button", { name: "Read the kept messages" }).click();
  await expect(bob.page.getByText("No message kept yet.")).toBeVisible();
  await close(bob);
});

test("an update accepted in one tab does not reload another tab's conversation", async ({
  browser,
}) => {
  const worker = resolve(process.cwd(), "dist/sw.js");
  const released = readFileSync(worker);
  const ctx = await browser.newContext({ locale: "en-US" });
  try {
    const home = await ctx.newPage();
    await home.goto(`${BASE}/`);
    await home.evaluate(() => navigator.serviceWorker.ready);
    await home.reload();
    await expect.poll(() => home.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    const chat = await ctx.newPage();
    await chat.goto(`${BASE}/`);
    await chat.getByRole("button", { name: "New conversation" }).click();
    await chat.getByRole("button", { name: "Create the link" }).click();
    await expect(chat.getByTestId("share-link")).toBeVisible();
    await chat.evaluate(() => Object.assign(window, { same: true }));

    writeFileSync(worker, `${released.toString()}\n// a newer build`);
    await home.evaluate(
      async () => void (await navigator.serviceWorker.getRegistration())?.update(),
    );
    await expect(chat.getByRole("button", { name: "Update" })).toBeVisible();
    await home.evaluate(() => Object.assign(window, { same: true }));
    await home.getByRole("button", { name: "Update" }).click();
    await expect.poll(() => home.evaluate(() => "same" in window).catch(() => true)).toBe(false);
    await chat.waitForTimeout(1000);
    expect(await chat.evaluate(() => "same" in window)).toBe(true);
    await expect(chat.getByTestId("share-link")).toBeVisible();
  } finally {
    writeFileSync(worker, released);
    await ctx.close();
  }
});
