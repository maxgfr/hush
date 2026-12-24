import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { close, createLink, dropFiles, open, type Person, person, unzip } from "./helpers";
import { knock, newId, openRoom, people, typeId } from "./rooms";

const PASS = "correct horse battery";
const BIG = "0123456789".repeat(30_000);

/** `album/`, with a file at its top and one deeper. */
function album(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "hush-files-")), "album");
  mkdirSync(join(dir, "2024"), { recursive: true });
  writeFileSync(join(dir, "a.txt"), "top");
  writeFileSync(join(dir, "2024", "b.txt"), BIG);
  return dir;
}

/** Fills the screen that sends files, to an id. */
async function shareFolder(p: Person, id: string, passphrase?: string): Promise<void> {
  await p.page.getByRole("button", { name: "Send files" }).click();
  await p.page.getByTestId("drop-folder").setInputFiles(album());
  await expect(p.page.getByText("2 file(s)")).toBeVisible();
  await p.page.getByText("An ID", { exact: true }).click();
  await expect(p.page.getByText("Nothing is stored on a server")).toBeVisible();
  // What makes no sense for files that are stored nowhere.
  await expect(p.page.getByText("Link lifetime")).toHaveCount(0);
  await expect(p.page.getByText("Delete after the first download")).toHaveCount(0);
  await p.page.getByLabel("Room ID").fill(id);
  if (passphrase) {
    await p.page.getByRole("radio", { name: /A passphrase/ }).check();
    await p.page.getByLabel("Room passphrase").fill(passphrase);
  }
  await p.page.getByRole("button", { name: "Open the room" }).click();
}

const group = (p: Person) => p.page.getByTestId("file-group");

/** Downloads everything offered: the archive has the folder as it was. */
async function takeAll(p: Person): Promise<void> {
  await expect(group(p)).toContainText("album");
  await expect(group(p)).toContainText("2 file(s)");
  const arriving = p.page.waitForEvent("download");
  await group(p).getByRole("button", { name: "Download all" }).click();
  const zip = await arriving;
  expect(zip.suggestedFilename()).toBe("album.zip");
  const files = unzip(readFileSync((await zip.path()) as string));
  expect(Object.fromEntries(files.map((f) => [f.name, f.data.toString()]))).toEqual({
    "album/a.txt": "top",
    "album/2024/b.txt": BIG,
  });
  await expect(group(p)).toContainText("every byte verified");
}

/** What a page leaves on file servers. */
function uploads(p: Person): string[] {
  const urls: string[] = [];
  p.page.on("request", (r) => {
    if (r.method() === "PUT") urls.push(r.url());
  });
  return urls;
}

test("a folder by ID: someone who asked before the sender came gets it, and so does a latecomer", async ({
  browser,
}) => {
  const [alice, bob, carol] = await Promise.all(
    ["Alice", "Bob", "Carol"].map((n) => person(browser, n)),
  );
  if (!alice || !bob || !carol) throw new Error("nobody came");
  const id = newId("album");
  const stored = uploads(alice);
  await typeId(bob, id);
  await expect(bob.page.getByRole("heading", { name: `Nobody is in “${id}”` })).toBeVisible();
  await bob.page.getByRole("button", { name: "Ask and wait" }).click();
  await expect(bob.page.getByTestId("status")).toContainText("has to let you in");

  await open(alice);
  await shareFolder(alice, id);
  await expect(alice.page.getByTestId("room-id")).toHaveText(id);
  const link = (await alice.page.getByTestId("share-link").textContent()) ?? "";
  await expect(group(alice)).toContainText("as long as this page is open");
  await expect(knock(alice, "Bob")).toBeVisible();
  await expect(group(bob)).toHaveCount(0);
  await knock(alice, "Bob").getByRole("button", { name: "Accept" }).click();
  await people(bob, 2);
  await takeAll(bob);
  await expect(group(alice)).toContainText("received at least once");

  await carol.page.goto(link);
  await knock(alice, "Carol").getByRole("button", { name: "Accept" }).click();
  await people(carol, 3);
  await takeAll(carol);
  await expect(group(bob)).toHaveCount(1);
  expect(stored).toEqual([]);

  // The files cannot survive a reload: the page says so first.
  const asked = new Promise<string>((r) => alice.page.once("dialog", (d) => r(d.type())));
  await alice.page.reload();
  expect(await asked).toBe("beforeunload");
  await close(alice, bob, carol);
});

test("a folder by ID with a passphrase", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("secret");
  await open(alice);
  await shareFolder(alice, id, PASS);
  await expect(alice.page.getByTestId("room-id")).toHaveText(id);
  await typeId(bob, id);
  await bob.page.getByLabel("Passphrase").fill(PASS);
  await bob.page.getByRole("button", { name: "Join", exact: true }).click();
  await takeAll(bob);
  await expect(alice.page.getByTestId("knock")).toHaveCount(0);

  // The sender leaves, and says so when asked: the files go with them.
  const asked = alice.page.waitForEvent("dialog");
  await alice.page.getByTestId("end").click();
  expect((await asked).message()).toContain("the files you share stop being available");
  await expect(bob.page.getByTestId("status")).toContainText("stays open");
  await close(alice, bob);
});

test("an ID that is taken does not lose the chosen files", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("taken");
  await openRoom(bob, id);
  await open(alice);
  await shareFolder(alice, id);
  await expect(alice.page.getByText(`“${id}” is already open`)).toBeVisible();
  await expect(alice.page.getByRole("button", { name: "Choose files" })).toBeEnabled();
  await expect(alice.page.getByText("2 file(s)")).toBeVisible();
  await alice.page.getByRole("button", { name: "Choose another ID" }).click();
  await expect(alice.page.getByLabel("Room ID")).toBeFocused();
  await alice.page.getByRole("button", { name: "Make it unique" }).click();
  await alice.page.getByRole("button", { name: "Open the room" }).click();
  // The files were checked: they stay as they are until the room is open, which
  // takes about 6 s when nobody answers.
  for (const name of ["Choose files", "Choose a folder"])
    await expect(alice.page.getByRole("button", { name })).toBeDisabled();
  await expect(alice.page.getByRole("button", { name: "Remove" }).first()).toBeDisabled();
  await dropFiles(alice, "[data-testid=dropzone]", ["late.txt"]);
  await expect(alice.page.getByTestId("room-id")).toHaveText(new RegExp(`^${id}-[a-z0-9]{6}$`));
  await expect(group(alice)).toContainText("2 file(s)");
  await close(alice, bob);
});

test("without a direct connection, the files are refused with the reason", async ({ browser }) => {
  // Only through a TURN server, and there is none.
  const alice = await person(browser, "Alice", { relayOnly: true });
  const bob = await person(browser, "Bob");
  const stored = uploads(alice);
  const id = newId("far");
  await open(alice);
  await shareFolder(alice, id, PASS);
  await expect(alice.page.getByTestId("room-id")).toHaveText(id);
  await typeId(bob, id);
  await bob.page.getByLabel("Passphrase").fill(PASS);
  await bob.page.getByRole("button", { name: "Join", exact: true }).click();
  await expect(group(bob)).toContainText("Files need a direct connection.", { timeout: 60_000 });
  await expect(group(bob).getByRole("button", { name: "Download all" })).toHaveCount(0);
  await group(bob).getByRole("button", { name: "Download", exact: true }).first().click();
  await expect(group(bob).getByText("Files need a direct connection.")).toHaveCount(2);
  expect(stored).toEqual([]);
  await close(alice, bob);
});

test("a folder is chosen from any conversation, with the keyboard too", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  await open(alice);
  const link = await createLink(alice);
  await bob.page.goto(link);
  const attach = alice.page.getByRole("button", { name: "Attach a file" });
  await attach.focus();
  await alice.page.keyboard.press("Enter");
  const files = alice.page.getByRole("menuitem", { name: "Choose files" });
  const folder = alice.page.getByRole("menuitem", { name: "Choose a folder" });
  await expect(files).toBeFocused();
  await alice.page.keyboard.press("Escape");
  await expect(files).toHaveCount(0);
  await expect(attach).toBeFocused();
  await alice.page.keyboard.press("Enter");
  await expect(files).toBeFocused();
  await alice.page.keyboard.press("ArrowDown");
  await expect(folder).toBeFocused();
  const choosing = alice.page.waitForEvent("filechooser");
  await alice.page.keyboard.press("Enter");
  await (await choosing).setFiles(album());
  await expect(bob.page.getByText("album/a.txt")).toBeVisible();
  await expect(bob.page.getByText("album/2024/b.txt")).toBeVisible();

  // Plain files still go the same way.
  await attach.click();
  const again = alice.page.waitForEvent("filechooser");
  await files.click();
  await (await again).setFiles({
    name: "note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("hi"),
  });
  await expect(bob.page.getByText("note.txt")).toBeVisible();
  await attach.click();
  await alice.page.getByTestId("composer").click();
  await expect(files).toHaveCount(0);
  await close(alice, bob);
});

test("files dropped in a room before anyone comes wait for whoever enters", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("early");
  await typeId(bob, id);
  await bob.page.getByRole("button", { name: "Ask and wait" }).click();
  await expect(bob.page.getByTestId("status")).toContainText("has to let you in");
  await dropFiles(bob, "main.chat", ["door.txt"]); // at the door, there is nobody to share with
  await openRoom(alice, id);
  await dropFiles(alice, "main.chat", ["one.txt", "two.txt"]);
  await expect(group(alice)).toContainText("Offered to each person who enters");
  await knock(alice, "Bob").getByRole("button", { name: "Accept" }).click();
  await expect(group(bob)).toContainText("one.txt");
  await expect(group(bob)).toContainText("two.txt");
  await expect(bob.page.getByText("door.txt")).toHaveCount(0);
  await expect(group(alice)).toHaveCount(1);
  await close(alice, bob);
});

test("a long list of files shows more on request, and its progress has a name", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("many");
  await openRoom(alice, id, PASS);
  const names = Array.from({ length: 405 }, (_, i) => `n${String(i).padStart(3, "0")}.txt`);
  await dropFiles(alice, "main.chat", names);
  await expect(group(alice)).toContainText("405 file(s)");
  await typeId(bob, id);
  await bob.page.getByLabel("Passphrase").fill(PASS);
  await bob.page.getByRole("button", { name: "Join", exact: true }).click();
  await expect(group(bob)).toContainText("405 file(s)");
  await group(bob).getByRole("button", { name: "Show the files" }).click();
  const cards = group(bob).locator(".file-list .file-card");
  await expect(cards).toHaveCount(200);
  await group(bob).getByRole("button", { name: "Show more (205 left)" }).click();
  await expect(cards).toHaveCount(400);
  await group(bob).getByRole("button", { name: "Show more (5 left)" }).click();
  await expect(cards).toHaveCount(405);
  await expect(group(bob).getByRole("button", { name: /Show more/ })).toHaveCount(0);

  await bob.page.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { seen });
    new MutationObserver(() => {
      const bar = document.querySelector(".file-group > .progress progress");
      if (bar) seen.add(bar.getAttribute("aria-label") ?? "none");
    }).observe(document.body, { childList: true, subtree: true });
  });
  const arriving = bob.page.waitForEvent("download");
  await group(bob).getByRole("button", { name: "Download all" }).click();
  expect(unzip(readFileSync((await (await arriving).path()) as string))).toHaveLength(405);
  expect(
    await bob.page.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen]),
  ).toEqual(["Downloading all the files"]);
  await close(alice, bob);
});
