import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { BASE, close, open, person, unzip } from "./helpers";

// Chromium hides host IPs behind mDNS names, which CI runners cannot resolve.
test.use({ launchOptions: { args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] } });

const sha = (b: Buffer | Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Drops a file on the home screen, as from the desktop. */
async function dropOnHome(page: Page, name: string): Promise<void> {
  const files = await page.evaluateHandle((name) => {
    const dt = new DataTransfer();
    dt.items.add(new File(["x"], name, { type: "text/plain" }));
    return dt;
  }, name);
  await page.dispatchEvent("main.home", "drop", { dataTransfer: files });
}

test("files dropped on the home screen are the ones kept, after a detour too", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice", { blossomOn: false });
  const { page } = alice;
  const list = page.locator(".drop-list li");
  await open(alice);
  await page.getByTestId("home-send-files").click();
  await page
    .getByTestId("drop-files")
    .setInputFiles({ name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("1") });
  await expect(list).toContainText(["first.txt"]);
  await page.getByRole("button", { name: "Back" }).click();
  await dropOnHome(page, "second.txt");
  await expect(list).toContainText(["second.txt"]);
  await expect(list).toHaveCount(1);
  // Contacts and back: still the latest choice.
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Contacts" }).click();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByTestId("home-send-files").click();
  await expect(list).toContainText(["second.txt"]);
  await expect(list).toHaveCount(1);
  // Sent, they are not proposed again.
  await page.getByTestId("drop-send").click();
  await expect(page.getByTestId("drop-link")).toBeVisible();
  await page.getByRole("button", { name: "Send more files" }).click();
  await expect(page.getByTestId("dropzone")).toBeVisible();
  await expect(list).toHaveCount(0);
  await close(alice);
});

test("files for one's own devices cannot be promised to go after the first download", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const { page } = alice;
  await open(alice);
  await page.getByRole("button", { name: "Contacts" }).click();
  await page.getByTestId("vault-pass").fill("a long vault passphrase");
  await page.getByTestId("vault-confirm").fill("a long vault passphrase");
  await page.getByRole("button", { name: "Create the vault" }).click();
  await expect(page.getByRole("button", { name: "Lock" })).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByTestId("home-send-files").click();
  await page
    .getByTestId("drop-files")
    .setInputFiles({ name: "mine.txt", mimeType: "text/plain", buffer: Buffer.from("mine") });
  const once = page.getByLabel("Delete after the first download");
  await once.check();
  await page.getByText("Contacts", { exact: true }).click();
  await page.getByLabel("Me (my devices)").check();
  await expect(once).toBeDisabled();
  await expect(once).not.toBeChecked();
  await page.getByTestId("drop-send").click();
  await expect(page.getByTestId("drop-ready")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("can be downloaded several times")).toBeVisible();
  await close(alice);
});

test("a folder dropped between two browsers goes peer to peer while both are there", async ({
  browser,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "hush-drop-"));
  mkdirSync(join(dir, "album", "sub"), { recursive: true });
  const big = Buffer.from(Array.from({ length: 5 * 1024 * 1024 + 1 }, (_, i) => (i * 29) & 255));
  writeFileSync(join(dir, "album", "big.bin"), big);
  writeFileSync(join(dir, "album", "sub", "note.txt"), "bonjour");

  const alice = await person(browser, "Alice");
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  await alice.page.getByTestId("drop-folder").setInputFiles(join(dir, "album"));
  await expect(alice.page.getByText("album/sub/note.txt")).toBeVisible();
  await alice.page.getByLabel("Delete after the first download").check();
  await alice.page.getByTestId("drop-send").click();
  await expect(alice.page.getByTestId("drop-ready")).toBeVisible({ timeout: 30_000 });
  const link = (await alice.page.getByTestId("drop-link").textContent()) ?? "";
  expect(link).toMatch(/#3\.d\./);

  const bob = await person(browser, "Bob");
  await bob.page.goto(link.replace("#", "?nosw#"));
  await expect(bob.page.getByText("The sender is online: direct transfer")).toBeVisible({
    timeout: 30_000,
  });
  const download = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  const zip = await download;
  expect(zip.suggestedFilename()).toBe("album.zip");
  const entries = unzip(readFileSync(await zip.path()));
  expect(entries.map((e) => e.name).sort()).toEqual(["album/big.bin", "album/sub/note.txt"]);
  expect(sha(entries.find((e) => e.name === "album/big.bin")?.data as Buffer)).toBe(sha(big));
  await expect(bob.page.getByTestId("drop-saved")).toBeVisible();
  // The browser may have asked where to save, and been told no: the copy waits for Bob's word.
  await expect(bob.page.getByTestId("drop-confirm")).toBeVisible();
  await expect(alice.page.getByText("Deleted from the servers")).toHaveCount(0);
  await bob.page.getByTestId("drop-confirm").click();
  await expect(alice.page.getByText("Delivered directly")).toBeVisible();
  // One-time: delivered peer to peer, the copy is gone from the servers too.
  await expect(alice.page.getByText("Deleted from the servers")).toBeVisible();
  await close(alice, bob);
});

test("the sealed copy waits behind a passphrase, and a one-time link works once", async ({
  browser,
}) => {
  const data = Buffer.from(Array.from({ length: 700_000 }, (_, i) => (i * 3) & 255));
  const alice = await person(browser, "Alice");
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  await alice.page
    .getByTestId("drop-files")
    .setInputFiles({ name: "contrat.pdf", mimeType: "application/pdf", buffer: data });
  await alice.page.getByLabel("Passphrase (optional)").fill("deux mots");
  await alice.page.getByLabel("Delete after the first download").check();
  await alice.page.getByTestId("drop-send").click();
  await expect(alice.page.getByTestId("drop-ready")).toBeVisible({ timeout: 30_000 });
  const link = ((await alice.page.getByTestId("drop-link").textContent()) ?? "").replace(
    "#",
    "?nosw#",
  );
  expect(link).toMatch(/\.p$/);
  // The sender leaves: only the sealed copy remains.
  await close(alice);

  const bob = await person(browser, "Bob");
  await bob.page.goto(link);
  await bob.page.locator('input[type="password"]').fill("trois mots");
  await bob.page.getByRole("button", { name: "Join" }).click();
  await expect(bob.page.getByText("Wrong passphrase.")).toBeVisible({ timeout: 30_000 });

  await bob.page.goto(`${BASE}/?nosw`);
  await bob.page.goto(link);
  await bob.page.locator('input[type="password"]').fill("deux mots");
  await bob.page.getByRole("button", { name: "Join" }).click();
  await expect(bob.page.getByText("contrat.pdf")).toBeVisible({ timeout: 30_000 });
  await expect(bob.page.getByText("From the sealed copy")).toBeVisible();
  const download = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("contrat.pdf");
  expect(sha(readFileSync(await file.path()))).toBe(sha(data));
  // Not kept (a cancelled save dialog): the copy is still there.
  const again = bob.page.waitForEvent("download");
  await bob.page.getByRole("button", { name: "Download again" }).click();
  expect(sha(readFileSync(await (await again).path()))).toBe(sha(data));
  await bob.page.getByTestId("drop-confirm").click();
  await expect(bob.page.getByText("One-time link: the copy was deleted")).toBeVisible();

  await bob.page.goto(`${BASE}/?nosw`);
  await bob.page.goto(link);
  await bob.page.locator('input[type="password"]').fill("deux mots");
  await bob.page.getByRole("button", { name: "Join" }).click();
  await expect(bob.page.getByText("This drop is no longer on its servers")).toBeVisible({
    timeout: 30_000,
  });
  await close(bob);
});

test("in a conversation without a direct path, a file comes through a sealed copy", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  // Only TURN, and no TURN server: the peers never get a direct path, only the relays.
  const alice = await person(browser, "Alice", { relayOnly: true });
  const bob = await person(browser, "Bob", { relayOnly: true });
  await open(alice);
  await alice.page.getByRole("button", { name: "New conversation" }).click();
  await alice.page.getByRole("button", { name: "Create the link" }).click();
  const link = (await alice.page.getByTestId("share-link").textContent()) ?? "";
  await bob.page.goto(link.replace("#", "?nosw#"));
  await expect(alice.page.getByTestId("sas").first()).toBeVisible({ timeout: 30_000 });
  const data = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 11) & 255));
  await alice.page
    .locator('input[type="file"]')
    .setInputFiles({ name: "relayed.bin", mimeType: "application/octet-stream", buffer: data });
  await expect(bob.page.getByText("relayed.bin")).toBeVisible({ timeout: 30_000 });
  // Past the wait for a direct path, the download asks for a sealed copy.
  await expect(bob.page.locator(".peer-badge.relay").first()).toBeVisible({ timeout: 60_000 });
  await bob.page.getByRole("button", { name: "Download" }).click();
  await expect(bob.page.getByText("through a sealed copy")).toBeVisible();
  const download = bob.page.waitForEvent("download");
  await bob.page.locator("a[download='relayed.bin']").click({ timeout: 60_000 });
  expect(sha(readFileSync(await (await download).path()))).toBe(sha(data));
  await expect(alice.page.getByText("delivered ✓")).toBeVisible();
  await close(alice, bob);
});

test("downloaded once directly, the copy still serves the next person after the sender left", async ({
  browser,
}) => {
  const data = Buffer.from(Array.from({ length: 400_000 }, (_, i) => (i * 13) & 255));
  const alice = await person(browser, "Alice");
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  await alice.page
    .getByTestId("drop-files")
    .setInputFiles({ name: "photo.bin", mimeType: "application/octet-stream", buffer: data });
  // The default: the copy stays until the link expires.
  await expect(alice.page.getByLabel("Delete after the first download")).not.toBeChecked();
  await alice.page.getByTestId("drop-send").click();
  await expect(alice.page.getByTestId("drop-ready")).toBeVisible({ timeout: 30_000 });
  const link = ((await alice.page.getByTestId("drop-link").textContent()) ?? "").replace(
    "#",
    "?nosw#",
  );

  // The sender checks the link while their page is open: it comes directly.
  const bob = await person(browser, "Bob");
  await bob.page.goto(link);
  await expect(bob.page.getByText("The sender is online: direct transfer")).toBeVisible({
    timeout: 30_000,
  });
  const first = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  expect(sha(readFileSync(await (await first).path()))).toBe(sha(data));
  await expect(alice.page.getByText("Delivered directly")).toBeVisible();
  await expect(alice.page.getByText("Deleted from the servers")).toHaveCount(0);
  await close(alice, bob);

  // The sender is gone: the next person still gets it, from the copy.
  const carol = await person(browser, "Carol");
  await carol.page.goto(link);
  await expect(carol.page.getByText("From the sealed copy")).toBeVisible({ timeout: 30_000 });
  const second = carol.page.waitForEvent("download");
  await carol.page.getByTestId("drop-download").click();
  expect(sha(readFileSync(await (await second).path()))).toBe(sha(data));
  await close(carol);
});

test("a peer-only link recovers when the first handshake reply is lost", async ({ browser }) => {
  const alice = await person(browser, "Alice", { blossomOn: false });
  const bob = await person(browser, "Bob", { blossomOn: false });
  let dropped = false;
  await alice.page.routeWebSocket("**/relay", (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (!dropped && typeof msg === "string" && JSON.parse(msg)[0] === "EVENT") {
        dropped = true;
        return;
      }
      server.send(msg);
    });
  });
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  const data = Buffer.from("hello from the sender");
  await alice.page.getByTestId("drop-files").setInputFiles({
    name: "retry.txt",
    mimeType: "text/plain",
    buffer: data,
  });
  await alice.page.getByTestId("drop-send").click();
  const link = (await alice.page.getByTestId("drop-link").textContent()) ?? "";
  expect(new URL(link).hash).toMatch(/^#3\.d\./);
  await bob.page.goto(link);
  await expect(bob.page.getByText("retry.txt")).toBeVisible({ timeout: 25_000 });
  expect(dropped).toBe(true);
  const download = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  expect(readFileSync(await (await download).path())).toEqual(data);
  await expect(alice.page.getByText("Delivered directly")).toBeVisible();
  await close(alice, bob);
});

test("peer-only transfer resumes after a lost final handshake message and saves every file", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice", { blossomOn: false });
  const bob = await person(browser, "Bob", { blossomOn: false });
  let events = 0;
  await bob.page.routeWebSocket("**/relay", (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === "string" && JSON.parse(msg)[0] === "EVENT" && ++events === 2) return;
      server.send(msg);
    });
  });
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  const big = Buffer.alloc(2 * 1024 * 1024, 29);
  const longName = `${"a".repeat(90)}.txt`;
  await alice.page.getByTestId("drop-files").setInputFiles([
    { name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) },
    { name: longName, mimeType: "application/octet-stream", buffer: big },
    { name: "last.txt", mimeType: "text/plain", buffer: Buffer.from("last") },
  ]);
  await alice.page.getByTestId("drop-send").click();
  const link = (await alice.page.getByTestId("drop-link").textContent()) ?? "";
  await bob.page.goto(link);
  await expect(bob.page.getByTestId("drop-files-list").locator("li")).toHaveCount(3, {
    timeout: 30_000,
  });
  const download = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  const entries = unzip(readFileSync(await (await download).path()));
  expect(entries.map((e) => e.name)).toEqual(["empty.txt", longName, "last.txt"]);
  expect(entries[0]?.data.length).toBe(0);
  expect(sha(entries[1]?.data as Buffer)).toBe(sha(big));
  expect(entries[2]?.data.toString()).toBe("last");
  await expect(alice.page.getByText("Delivered directly")).toBeVisible();
  await close(alice, bob);
});

test("the copied URL contains its secret fragment and downloads an encrypted copy during upload", async ({
  browser,
  browserName,
}) => {
  const alice = await person(browser, "Alice", { relayOnly: true });
  const bob = await person(browser, "Bob", { relayOnly: true });
  if (browserName === "chromium")
    await alice.ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  const filename = "private-test-filename.txt";
  const data = Buffer.from("private-test-content-123456789".repeat(20_000));
  const encrypted: Buffer[] = [];
  await alice.page.route("**/upload", async (route) => {
    const body = route.request().postDataBuffer();
    if (body) encrypted.push(body);
    // The header is available first. The first segment is still uploading.
    if (encrypted.length > 1) await new Promise((r) => setTimeout(r, 5000));
    await route.continue();
  });
  await alice.page.getByTestId("drop-files").setInputFiles({
    name: filename,
    mimeType: "text/plain",
    buffer: data,
  });
  await alice.page.getByTestId("drop-send").click();
  const link = (await alice.page.getByTestId("drop-link").textContent()) ?? "";
  if (browserName === "chromium") {
    await alice.page.getByRole("button", { name: "Copy", exact: true }).click();
    expect(await alice.page.evaluate(() => navigator.clipboard.readText())).toBe(link);
  }
  expect(new URL(link).hash).toMatch(/^#3\.d\.[A-Za-z0-9_-]{43}\./);
  await bob.page.goto(link);
  await expect(bob.page.getByText(filename)).toBeVisible();
  const download = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  expect(sha(readFileSync(await (await download).path()))).toBe(sha(data));
  await expect(bob.page.getByTestId("drop-saved")).toBeVisible();
  await expect(alice.page.getByTestId("drop-ready")).toBeVisible();
  expect(encrypted.length).toBeGreaterThan(1);
  for (const bytes of encrypted) {
    expect(bytes.includes(Buffer.from(filename))).toBe(false);
    expect(bytes.includes(Buffer.from("private-test-content-123456789"))).toBe(false);
  }
  await close(alice, bob);
});

test("a storage outage produces a usable direct-only link rather than an unusable share", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  await open(alice);
  await alice.page.route("**/upload", (route) => route.fulfill({ status: 503 }));
  await alice.page.getByTestId("home-send-files").click();
  const data = Buffer.from("offline storage, online peers");
  await alice.page.getByTestId("drop-files").setInputFiles({
    name: "direct-fallback.txt",
    mimeType: "text/plain",
    buffer: data,
  });
  await alice.page.getByTestId("drop-send").click();
  await expect(alice.page.getByText("The sealed copy is unavailable.")).toBeVisible();
  const link = (await alice.page.getByTestId("drop-link").textContent()) ?? "";
  expect(new URL(link).hash).toMatch(/^#3\.d\.[A-Za-z0-9_-]{43}\.[a-z0-9]+$/);
  await expect(alice.page.getByTestId("drop-ready")).toHaveCount(0);
  await bob.page.goto(link);
  await expect(bob.page.getByText("direct-fallback.txt")).toBeVisible();
  const download = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  expect(readFileSync(await (await download).path())).toEqual(data);
  await close(alice, bob);
});

test("an interrupted direct download retries from the encrypted copy", async ({
  browser,
  browserName,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  await bob.ctx.addInitScript(() => {
    const create = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function (label, options) {
      const channel = create.call(this, label, options);
      if (label === "file") channel.addEventListener("message", () => this.close(), { once: true });
      return channel;
    };
  });
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  const data = Buffer.alloc(5 * 1024 * 1024, 91);
  await alice.page.getByTestId("drop-files").setInputFiles({
    name: "interrupted.bin",
    mimeType: "application/octet-stream",
    buffer: data,
  });
  await alice.page.getByTestId("drop-send").click();
  await expect(alice.page.getByTestId("drop-ready")).toBeVisible();
  const link = (await alice.page.getByTestId("drop-link").textContent()) ?? "";
  await bob.page.goto(link);
  await expect(bob.page.getByText("The sender is online: direct transfer")).toBeVisible();
  await bob.page.getByTestId("drop-download").click();
  await expect(bob.page.getByText("The direct transfer was interrupted.")).toBeVisible();
  const download = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  expect(sha(readFileSync(await (await download).path()))).toBe(sha(data));
  await expect(bob.page.getByTestId("drop-saved")).toBeVisible();
  // WebKit reports a native RTC diagnostic even when the JS send rejection
  // has been caught. The test deliberately tears down the channel mid-write.
  if (browserName === "webkit") {
    for (let i = alice.errors.length - 1; i >= 0; i--)
      if (alice.errors[i] === "Error sending binary data through RTCDataChannel.")
        alice.errors.splice(i, 1);
  }
  await close(alice, bob);
});

test("the sender's address bar is the share link without joining its own drop", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice", { blossomOn: false });
  const bob = await person(browser, "Bob", { blossomOn: false });
  await open(alice);
  await alice.page.getByTestId("home-send-files").click();
  const data = Buffer.from("shared from the actual address bar");
  await alice.page.getByTestId("drop-files").setInputFiles({
    name: "address.txt",
    mimeType: "text/plain",
    buffer: data,
  });
  await alice.page.getByTestId("drop-send").click();
  const link = (await alice.page.getByTestId("drop-link").textContent()) ?? "";
  const hash = new URL(link).hash;
  expect(hash).toMatch(/^#3\.d\./);
  await expect.poll(() => new URL(alice.page.url()).hash).toBe(hash);
  await expect(alice.page.getByTestId("drop-receive")).toHaveCount(0);

  // Navigating elsewhere removes the capability; returning displays the live drop again.
  await alice.page.getByRole("button", { name: "Back" }).click();
  await expect.poll(() => new URL(alice.page.url()).hash).toBe("");
  await alice.page.getByTestId("home-send-files").click();
  await expect.poll(() => new URL(alice.page.url()).hash).toBe(hash);

  // Nobody has the files yet: starting another drop would break the link, so it asks first.
  const asked: string[] = [];
  alice.page.removeAllListeners("dialog");
  alice.page.once("dialog", (d) => {
    asked.push(d.message());
    void d.dismiss();
  });
  await alice.page.getByRole("button", { name: "Send more files" }).click();
  expect(asked).toEqual([
    "These files are not delivered yet. Stop sending them? Their link may stop working.",
  ]);

  // Use the actual browser URL, not the text in the share card.
  await bob.page.goto(alice.page.url());
  await expect(bob.page.getByText("address.txt")).toBeVisible();
  const download = bob.page.waitForEvent("download");
  await bob.page.getByTestId("drop-download").click();
  expect(readFileSync(await (await download).path())).toEqual(data);
  await expect(alice.page.getByText("Delivered directly")).toBeVisible();
  await alice.page.getByRole("button", { name: "Send more files" }).click();
  await expect.poll(() => new URL(alice.page.url()).hash).toBe("");
  await close(alice, bob);
});
