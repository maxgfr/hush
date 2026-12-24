import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { BASE, close, open, type Person, person, say } from "./helpers";

const PASS = "correct horse battery";
/** Every test has a room of its own: they share one relay. */
const newId = (name: string) => `${name}-${randomBytes(4).toString("hex")}`;

/** Fills the form of a new room, from the home screen, and sends it. */
async function fillRoom(p: Person, id: string, passphrase?: string): Promise<void> {
  await p.page.getByRole("button", { name: "New conversation" }).click();
  await p.page.getByText("Room", { exact: true }).click();
  await p.page.getByLabel("Room ID").fill(id);
  if (passphrase) {
    await p.page.getByRole("radio", { name: /A passphrase/ }).check();
    await p.page.getByLabel("Room passphrase").fill(passphrase);
  }
  await p.page.getByRole("button", { name: "Open the room" }).click();
}

async function openRoom(p: Person, id: string, passphrase?: string): Promise<string> {
  await open(p);
  await fillRoom(p, id, passphrase);
  await expect(p.page.getByTestId("room-id")).toHaveText(id);
  return (await p.page.getByTestId("share-link").textContent()) ?? "";
}

/** Joins with what was dictated: the id alone. */
async function typeId(p: Person, id: string): Promise<void> {
  await open(p);
  await p.page.getByRole("button", { name: "Join with a link or ID" }).click();
  await p.page.getByRole("textbox").fill(id);
  await p.page.getByRole("button", { name: "Join", exact: true }).click();
}

const knock = (p: Person, name: string) =>
  p.page.getByTestId("knock").filter({ hasText: `“${name}”` });

const people = (p: Person, n: number) =>
  expect(p.page.getByText(`${n} people`, { exact: true })).toBeVisible();

test("a room by approval: any member lets people in, or not", async ({ browser }) => {
  const [alice, bob, carol, dave] = await Promise.all(
    ["Alice", "Bob", "Carol", "Dave"].map((n) => person(browser, n)),
  );
  if (!alice || !bob || !carol || !dave) throw new Error("nobody came");
  const id = newId("team");
  const link = await openRoom(alice, id);
  expect(link).toBe(`${BASE}/?nosw#3.n.${id}`);
  await expect(alice.page.getByText("Expires in")).toHaveCount(0);
  await expect(alice.page.getByRole("button", { name: "No Internet?" })).toHaveCount(0);

  // Case and spaces do not count in what was dictated.
  await typeId(bob, ` ${id.toUpperCase()} `);
  await expect(bob.page.getByTestId("status")).toContainText("has to let you in");
  await knock(alice, "Bob").getByRole("button", { name: "Accept" }).click();
  await people(bob, 2);
  await expect(alice.page.getByText("You let Bob in.")).toBeVisible();

  // Carol has the link. Bob, who did not open the room, lets her in.
  await carol.page.goto(link);
  await expect(knock(alice, "Carol")).toBeVisible();
  await knock(bob, "Carol").getByRole("button", { name: "Accept" }).click();
  for (const p of [alice, bob, carol]) await people(p, 3);
  await expect(alice.page.getByTestId("knock")).toHaveCount(0);
  await say(carol, "hi all");
  await expect(alice.page.getByText("hi all")).toBeVisible();
  await expect(bob.page.getByText("hi all")).toBeVisible();
  await say(alice, "welcome");
  await expect(carol.page.getByText("welcome")).toBeVisible();

  await typeId(dave, id);
  await expect(knock(bob, "Dave")).toBeVisible();
  await knock(alice, "Dave").getByRole("button", { name: "Decline" }).click();
  await expect(
    dave.page.getByRole("heading", { name: "You were not let into the room" }),
  ).toBeVisible();
  await expect(bob.page.getByTestId("knock")).toHaveCount(0);
  await expect(bob.page.getByText("Alice did not let Dave in.")).toBeVisible();

  // The room outlives whoever opened it.
  await alice.page.getByTestId("end").click();
  await carol.page.getByTestId("end").click();
  await expect(bob.page.getByTestId("room-id")).toHaveText(id);
  await expect(bob.page.getByTestId("status")).toContainText("stays open");
  await close(alice, bob, carol, dave);
});

test("a room with a passphrase: the right one enters, a wrong one does not", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const carol = await person(browser, "Carol");
  const id = newId("secret");
  const link = await openRoom(alice, id, PASS);
  expect(link).toBe(`${BASE}/?nosw#3.n.${id}.p`);

  // The id alone: a member says that a passphrase is needed.
  await typeId(bob, id);
  await bob.page.getByLabel("Passphrase").fill(PASS);
  await bob.page.getByRole("button", { name: "Join", exact: true }).click();
  await people(bob, 2);
  await people(alice, 2);

  await carol.page.goto(link);
  await carol.page.getByLabel("Passphrase").fill("not the right one");
  await carol.page.getByRole("button", { name: "Join", exact: true }).click();
  await expect(carol.page.getByText("If this lasts, check the passphrase.")).toBeVisible();
  await carol.page.waitForTimeout(3000);
  await expect(carol.page.getByTestId("status")).toBeVisible();
  await people(alice, 2);
  await expect(alice.page.getByTestId("knock")).toHaveCount(0);
  await close(alice, bob, carol);
});

test("opening a room checks the ID, and offers the one already open", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("taken");
  await openRoom(alice, id);

  await open(bob);
  await fillRoom(bob, "no_good");
  await expect(bob.page.getByRole("alert")).toContainText("This ID cannot be used");
  await bob.page.getByLabel("Room ID").fill(id);
  await bob.page.getByRole("radio", { name: /A passphrase/ }).check();
  await bob.page.getByLabel("Room passphrase").fill("too short");
  await bob.page.getByRole("button", { name: "Open the room" }).click();
  await expect(bob.page.getByRole("alert")).toContainText("at least 12 characters");
  await bob.page.getByLabel("Room passphrase").fill(PASS);
  await bob.page.getByRole("button", { name: "Open the room" }).click();
  await expect(bob.page.getByRole("alert")).toContainText(`“${id}” is already open`);

  // Another id is free; the one that is open can be joined, the way its members say.
  await bob.page.getByRole("button", { name: "Make it unique" }).click();
  await expect(bob.page.getByLabel("Room ID")).toHaveValue(new RegExp(`^${id}-[a-z2-9]{6}$`));
  await expect(bob.page.getByRole("alert")).toHaveCount(0);
  await bob.page.getByLabel("Room ID").fill(id);
  await bob.page.getByRole("button", { name: "Open the room" }).click();
  await bob.page.getByRole("button", { name: "Join this room" }).click();
  await knock(alice, "Bob").getByRole("button", { name: "Accept" }).click();
  await people(bob, 2);
  await close(alice, bob);
});

test("an ID nobody is in can be tried again, or opened", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("empty");
  await typeId(bob, id);
  await expect(bob.page.getByRole("heading", { name: `Nobody is in “${id}”` })).toBeVisible();
  await openRoom(alice, id);
  await bob.page.getByRole("button", { name: "Try again" }).click();
  await expect(knock(alice, "Bob")).toBeVisible();
  await alice.page.getByTestId("end").click();
  await bob.page.reload();
  await expect(bob.page.getByTestId("status")).toContainText("has to let you in");

  const carol = await person(browser, "Carol");
  await typeId(carol, id);
  await carol.page.getByRole("button", { name: "Open the room" }).click();
  await expect(carol.page.getByLabel("Room ID")).toHaveValue(id);
  await carol.page.getByRole("button", { name: "Open the room" }).click();
  // Bob was at the door all along.
  await expect(knock(carol, "Bob")).toBeVisible();
  await close(alice, bob, carol);
});

test("a reload: the last one in opens the room again, the others ask to enter", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("reload");
  const link = await openRoom(alice, id);
  const route = new URL(alice.page.url()).hash;
  expect(route).toMatch(/^#chat\.[0-9a-f-]{36}$/);
  await alice.page.reload();
  await expect(alice.page.getByTestId("share-link")).toHaveText(link);
  expect(new URL(alice.page.url()).hash).toBe(route);

  await typeId(bob, id);
  await knock(alice, "Bob").getByRole("button", { name: "Accept" }).click();
  await people(bob, 2);
  // Bob is in: Alice, back again, is a guest like any other.
  await alice.page.reload();
  await expect(alice.page.getByTestId("status")).toContainText("has to let you in");
  await knock(bob, "Alice").getByRole("button", { name: "Accept" }).click();
  await people(alice, 2);
  await say(alice, "back");
  await expect(bob.page.getByText("back", { exact: true })).toBeVisible();

  // Bob never opened it, but he was in: alone, he keeps it over a reload.
  await alice.page.getByTestId("end").click();
  await expect(alice.page.getByRole("heading", { name: "Conversation ended" })).toBeVisible();
  await bob.page.reload();
  await expect(bob.page.getByTestId("room-id")).toHaveText(id);
  await close(alice, bob);
});

test("a reloaded room with a passphrase asks for it again", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const link = await openRoom(alice, newId("again"), PASS);
  expect(await alice.page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(PASS);
  await alice.page.reload();
  // It cannot be the one the room was opened with: it would open another room.
  await alice.page.getByLabel("Passphrase").fill("too short");
  await alice.page.getByRole("button", { name: "Join", exact: true }).click();
  await expect(alice.page.getByRole("alert")).toHaveText("Wrong passphrase.");
  await alice.page.getByLabel("Passphrase").fill(PASS);
  await alice.page.getByRole("button", { name: "Join", exact: true }).click();
  await expect(alice.page.getByTestId("share-link")).toHaveText(link);
  await bob.page.goto(link);
  await bob.page.getByLabel("Passphrase").fill(PASS);
  await bob.page.getByRole("button", { name: "Join", exact: true }).click();
  await people(bob, 2);
  await close(alice, bob);
});

test("on a phone, requests stay in view above the messages", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const carol = await person(browser, "Carol with a rather long name, as people sometimes type");
  await alice.page.setViewportSize({ width: 360, height: 740 });
  const noOverflow = async () =>
    expect(
      await alice.page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);
  const id = `${newId("long-enough-to-wrap")}-abc`;
  await openRoom(alice, id);
  await noOverflow();
  await typeId(bob, id);
  await expect(knock(alice, "Bob").getByRole("button", { name: "Accept" })).toBeInViewport();
  await noOverflow();
  await knock(alice, "Bob").getByRole("button", { name: "Accept" }).click();
  await people(bob, 2);
  for (let i = 0; i < 12; i++) await say(alice, `message ${i}`);
  await expect(bob.page.getByText("message 11")).toBeVisible();
  await expect(alice.page.getByText("message 11")).toBeInViewport();
  await typeId(carol, id);
  const banner = alice.page.getByTestId("knock");
  await expect(banner.getByRole("button", { name: "Accept" })).toBeInViewport();
  await expect(banner.getByRole("button", { name: "Decline" })).toBeInViewport();
  await noOverflow();
  await close(alice, bob, carol);
});
