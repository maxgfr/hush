import { expect, test } from "@playwright/test";
import { BASE, close, open, person, sas, say } from "./helpers";
import { fillRoom, knock, newId, openRoom, people, typeId } from "./rooms";

const PASS = "correct horse battery";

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

  // The room outlives whoever opened it, and says so.
  const asked = alice.page.waitForEvent("dialog");
  await alice.page.getByTestId("end").click();
  expect((await asked).message()).toBe(
    "Leave the room? Your messages are erased from this device. The others stay in the room.",
  );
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
  // Bob saw her leave: she is not in the room twice.
  await expect(bob.page.getByTestId("status")).toContainText("stays open");
  await expect(bob.page.getByText("Alice left")).toBeVisible();
  await expect(alice.page.getByTestId("status")).toContainText("has to let you in");
  await knock(bob, "Alice").getByRole("button", { name: "Accept" }).click();
  await people(alice, 2);
  await say(alice, "back");
  await expect(bob.page.getByText("back", { exact: true })).toBeVisible();
  await people(bob, 2);
  await expect(bob.page.getByText("Alice (2)")).toHaveCount(0);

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
  await expect(bob.page.getByText("message 11", { exact: true })).toBeVisible();
  await expect(alice.page.getByText("message 11", { exact: true })).toBeInViewport();
  await typeId(carol, id);
  const banner = alice.page.getByTestId("knock");
  await expect(banner.getByRole("button", { name: "Accept" })).toBeInViewport();
  await expect(banner.getByRole("button", { name: "Decline" })).toBeInViewport();
  await noOverflow();
  await close(alice, bob, carol);
});

test("a timer chosen alone in the room survives a reload", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const id = newId("timer");
  await openRoom(alice, id);
  await alice.page.getByLabel("Disappearing messages").selectOption("30");
  await alice.page.reload();
  await expect(alice.page.getByTestId("room-id")).toHaveText(id);
  await expect(alice.page.getByLabel("Disappearing messages")).toHaveValue("30");
  await close(alice);
});

test("a detour through the contacts leads back to the room, and another one takes its place only if asked", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("detour");
  await openRoom(alice, id, PASS);
  await typeId(bob, id);
  await bob.page.getByLabel("Passphrase").fill(PASS);
  await bob.page.getByRole("button", { name: "Join", exact: true }).click();
  await people(alice, 2);
  expect(await sas(alice)).toBe(await sas(bob));
  await alice.page.getByRole("button", { name: "They match" }).click();
  await bob.page.getByRole("button", { name: "They match" }).click();
  await alice.page.getByRole("button", { name: "Menu" }).click();
  await expect(alice.page.getByText("Compare these emojis")).toHaveCount(0);
  const save = async () => {
    await alice.page.getByRole("menuitem", { name: /Save contact/ }).click();
    await expect(alice.page.getByRole("heading", { name: "Contacts" })).toBeVisible();
  };
  await save();
  await alice.page.getByRole("button", { name: "Back", exact: true }).click();
  await people(alice, 2);
  await say(alice, "still here");
  await expect(bob.page.getByText("still here")).toBeVisible();

  // Another room, from a link followed while the contacts are on screen.
  await alice.page.getByRole("button", { name: "Menu" }).click();
  await save();
  alice.page.removeAllListeners("dialog");
  const other = newId("other");
  const follow = async (accept: boolean) => {
    const asked = alice.page.waitForEvent("dialog");
    await alice.page.evaluate((f) => {
      location.hash = f;
    }, `3.n.${other}`);
    const dialog = await asked;
    expect(dialog.message()).toContain("Another conversation is still running");
    await (accept ? dialog.accept() : dialog.dismiss());
  };
  await follow(false);
  await expect(alice.page.getByRole("heading", { name: "Contacts" })).toBeVisible();
  await alice.page.getByRole("button", { name: "Back to the conversation" }).click();
  await people(alice, 2);
  expect(new URL(alice.page.url()).hash).toMatch(/^#chat\./);
  await alice.page.getByRole("button", { name: "Menu" }).click();
  await save();
  await follow(true);
  await expect(alice.page.getByRole("heading", { name: other })).toBeVisible();
  await expect(bob.page.getByText("Alice left")).toBeVisible();
  await close(alice, bob);
});

test("code that loads late does not take the screen back, and can be asked for again", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const { page } = alice;
  const flow = "**/assets/room-flow-*";
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let asked = false;
  await page.route(flow, async (route) => {
    asked = true;
    await held;
    await route.continue();
  });
  await typeId(alice, newId("late"));
  await expect.poll(() => asked).toBe(true);
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  const loaded = page.waitForResponse(flow);
  release();
  await loaded;
  await page.waitForTimeout(500);
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();

  await page.unroute(flow);
  await page.route(flow, (route) => route.abort());
  const id = newId("offline");
  await typeId(alice, id);
  await expect(page.getByRole("alert")).toContainText("Loading failed");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("alert")).toContainText("Loading failed");
  await page.unroute(flow);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: `Nobody is in “${id}”` })).toBeVisible();
  await close(alice);
});
