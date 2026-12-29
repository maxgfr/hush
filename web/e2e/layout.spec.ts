import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { close, createLink, open, person, sas } from "./helpers";

test("phones: no horizontal scroll on any screen, tap targets reachable", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  await alice.page.setViewportSize({ width: 360, height: 740 });
  const noOverflow = async () =>
    expect(
      await alice.page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);
  await open(alice);
  await noOverflow();
  const link = await createLink(alice);
  await noOverflow();
  const bob = await person(browser, "Bob");
  await bob.page.setViewportSize({ width: 360, height: 740 });
  await bob.page.goto(link);
  await sas(bob);
  expect(
    await bob.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await expect(bob.page.getByTestId("end")).toBeInViewport();
  await expect(bob.page.getByTestId("composer")).toBeInViewport();
});

test("the home page shows before the core, which loads at the first gesture", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const asked: string[] = [];
  alice.page.on("request", (r) => {
    if (r.url().endsWith(".wasm")) asked.push(r.url());
  });
  await open(alice);
  await expect(alice.page.getByRole("button", { name: "New conversation" })).toBeVisible();
  // The browser itself may send this one as the page opens: it is no gesture.
  await alice.page.evaluate(() => window.dispatchEvent(new PointerEvent("pointermove")));
  await alice.page.waitForLoadState("networkidle");
  await alice.page.waitForTimeout(300);
  expect(asked).toEqual([]);
  // The gesture that loads the core is not lost: the link is made.
  expect(await createLink(alice)).toContain("#");
  expect(asked).toHaveLength(1);
  await close(alice);
});

test("the home page shows where WebAssembly does not run", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  await alice.ctx.addInitScript(() => Reflect.deleteProperty(globalThis, "WebAssembly"));
  await open(alice);
  await expect(alice.page.getByText("Create a link, send it, talk.")).toBeVisible();
  await close(alice);
});

test("the home page shows the released version", async ({ browser }) => {
  const { version } = JSON.parse(
    readFileSync(join(import.meta.dirname, "../package.json"), "utf8"),
  );
  const alice = await person(browser, "Alice");
  await open(alice);
  await expect(alice.page.getByTestId("version")).toHaveText(`v${version}`);
  await expect(alice.page.getByTestId("version")).toHaveAttribute(
    "href",
    `https://github.com/maxgfr/hush/releases/tag/cli-v${version}`,
  );
  await close(alice);
});
