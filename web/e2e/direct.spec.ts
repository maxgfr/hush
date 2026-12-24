import { expect, test } from "@playwright/test";
import { close, createLink, open, person, sas, say } from "./helpers";

test("a one-to-one link: verify, chat, send a file, end", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  await open(alice);
  const link = await createLink(alice);
  expect(link).toMatch(/#3\.s\.[A-Za-z0-9_-]{43}\.[0-9a-z]+$/);

  await bob.page.goto(link);
  // The invitation is replaced with a non-shareable, tab-local route.
  await expect.poll(() => new URL(bob.page.url()).hash).toMatch(/^#chat\.[0-9a-f-]{36}$/);

  const [a, b] = [await sas(alice), await sas(bob)];
  expect(a).toBe(b);
  await alice.page.getByRole("button", { name: "They match" }).click();
  await bob.page.getByRole("button", { name: "They match" }).click();
  await expect(alice.page.getByText("Verified")).toBeVisible();
  await expect(bob.page.getByText("Verified")).toBeVisible();
  await expect(alice.page.getByRole("heading", { name: "Bob" })).toBeVisible();

  // On a phone, the badge stays clear of the timer next to it.
  const size = alice.page.viewportSize()!;
  await alice.page.setViewportSize({ width: 390, height: 780 });
  const badge = (await alice.page.locator(".verified").boundingBox())!;
  const timer = (await alice.page.locator(".ttl").boundingBox())!;
  expect(badge.x + badge.width).toBeLessThanOrEqual(timer.x);
  await alice.page.setViewportSize(size);

  await say(alice, "hello from alice");
  await expect(bob.page.getByText("hello from alice")).toBeVisible();
  await say(bob, "hi alice");
  await expect(alice.page.getByText("hi alice")).toBeVisible();

  await alice.page.locator('input[type="file"]').setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("x".repeat(200_000)),
  });
  await expect(bob.page.getByText("notes.txt")).toBeVisible();
  await bob.page.getByRole("button", { name: "Download" }).click();
  const dl = bob.page.waitForEvent("download");
  await bob.page.locator("a[download='notes.txt']").click();
  expect((await dl).suggestedFilename()).toBe("notes.txt");

  await alice.page.getByTestId("end").click();
  await expect(alice.page.getByRole("heading", { name: "Conversation ended" })).toBeVisible();
  await expect(
    bob.page.getByRole("heading", { name: "The other person ended the conversation" }),
  ).toBeVisible();
  await expect.poll(() => new URL(alice.page.url()).hash).toBe("");
  await expect.poll(() => new URL(bob.page.url()).hash).toBe("");
  await close(alice, bob);
});

test("a one-to-one link cannot be used twice", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const eve = await person(browser, "Eve");
  await open(alice);
  const link = await createLink(alice);
  await bob.page.goto(link);
  await sas(bob);
  await eve.page.goto(link);
  await expect(eve.page.getByRole("heading", { name: "This link was already used" })).toBeVisible();
  await close(alice, bob, eve);
});

test("a passphrase protects the link", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  await open(alice);
  const link = await createLink(alice, { passphrase: "correct horse battery" });
  await bob.page.goto(link);
  await expect(
    bob.page.getByRole("heading", { name: "This link is protected by a passphrase" }),
  ).toBeVisible();
  await bob.page.getByLabel("Passphrase").fill("correct horse battery");
  await bob.page.getByRole("button", { name: "Join" }).click();
  expect(await sas(bob)).toBe(await sas(alice));
  await close(alice, bob);
});

test("refreshing either side resumes the private conversation without reusing the public invitation", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const eve = await person(browser, "Eve");
  await open(alice);
  const link = await createLink(alice);
  await bob.page.goto(link);
  await sas(bob);
  const routes = [new URL(alice.page.url()).hash, new URL(bob.page.url()).hash];
  expect(routes[0]).toMatch(/^#chat\.[0-9a-f-]{36}$/);
  expect(routes[1]).toMatch(/^#chat\.[0-9a-f-]{36}$/);
  const ready = (p: typeof alice) =>
    expect
      .poll(() =>
        p.page.evaluate(() => {
          const v = JSON.parse(sessionStorage.getItem("hush.conversation.v1") ?? "null");
          return !!v?.resume && v.connected;
        }),
      )
      .toBe(true);
  await ready(alice);
  await ready(bob);

  await say(alice, "before refreshing");
  await expect(bob.page.getByText("before refreshing")).toBeVisible();
  expect(
    await bob.page.evaluate(() => sessionStorage.getItem("hush.conversation.v1")),
  ).not.toContain("before refreshing");
  await bob.page.reload();
  await expect.poll(() => new URL(bob.page.url()).hash).toBe(routes[1]);
  await ready(alice);
  await ready(bob);
  await expect.poll(() => sas(alice)).toBe(await sas(bob));
  await say(bob, "after Bob refreshed");
  await expect(alice.page.getByText("after Bob refreshed")).toBeVisible();
  await expect(alice.page.getByText("before refreshing")).toBeVisible();
  expect(await bob.page.getByText("before refreshing").count()).toBe(0);

  // The new private invite is rotated; either side can reload again.
  await alice.page.reload();
  await expect.poll(() => new URL(alice.page.url()).hash).toBe(routes[0]);
  await ready(alice);
  await ready(bob);
  await expect.poll(() => sas(bob)).toBe(await sas(alice));
  await say(alice, "after Alice refreshed");
  await expect(bob.page.getByText("after Alice refreshed")).toBeVisible();

  // A copied URL is only a local route, and the old public link is not reopened.
  const routeUrl = alice.page.url();
  await eve.page.goto(routeUrl);
  await expect(eve.page.getByRole("button", { name: "New conversation" })).toBeVisible();
  await eve.page.goto(link);
  await expect(eve.page.getByTestId("status")).toBeVisible();
  await expect(eve.page.getByTestId("sas")).toHaveCount(0);

  await alice.page.getByTestId("end").click();
  await expect(
    bob.page.getByRole("heading", { name: "The other person ended the conversation" }),
  ).toBeVisible();
  for (const p of [alice, bob]) {
    await expect.poll(() => new URL(p.page.url()).hash).toBe("");
    expect(await p.page.evaluate(() => sessionStorage.getItem("hush.conversation.v1"))).toBeNull();
  }
  await close(alice, bob, eve);
});

test("refreshing a waiting creator retains the same invitation", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  await open(alice);
  const link = await createLink(alice);
  await alice.page.reload();
  await expect(alice.page.getByTestId("share-link")).toHaveText(link);
  await bob.page.goto(link);
  expect(await sas(bob)).toBe(await sas(alice));
  await close(alice, bob);
});

test("a private conversation resumes with WebTorrent only", async ({ browser }) => {
  const transport = { nostr: false, torrent: true };
  const alice = await person(browser, "Alice", transport);
  const bob = await person(browser, "Bob", transport);
  await open(alice);
  const link = await createLink(alice);
  await bob.page.goto(link);
  await sas(bob);
  const ready = (p: typeof alice) =>
    expect
      .poll(() =>
        p.page.evaluate(() => {
          const saved = JSON.parse(sessionStorage.getItem("hush.conversation.v1") ?? "null");
          return Boolean(saved?.resume && saved.connected);
        }),
      )
      .toBe(true);
  await ready(alice);
  await ready(bob);
  const hash = new URL(bob.page.url()).hash;
  await bob.page.reload();
  await ready(bob);
  await ready(alice);
  expect(new URL(bob.page.url()).hash).toBe(hash);
  await say(bob, "WebTorrent after refresh");
  await expect(alice.page.getByText("WebTorrent after refresh")).toBeVisible();
  await close(alice, bob);
});
