import { existsSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { BASE, close, type Person, person, say } from "./helpers";
import { PEER_BIN, type Peer, robot } from "./peer";
import { knock, newId, openRoom, people, typeId } from "./rooms";

// A room is the same one from a browser and from the Rust engine, whoever opens it.
const PASS = "correct horse battery";

test.use({ launchOptions: { args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] } });
test.skip(
  !existsSync(PEER_BIN),
  `build it first (cargo build -p hush-app --example peer): ${PEER_BIN}`,
);

/** A message each way between the browser and the engine's conversation `chat`. */
async function talk(p: Person, name: string, r: Peer, chat: string): Promise<void> {
  await say(p, `hello from ${name}`);
  await r.line(new RegExp(`^message ${chat} ${name}: hello from ${name}`));
  r.send(`send ${chat} hello ${name}, this is Rust`);
  await expect(p.page.getByText(`hello ${name}, this is Rust`)).toBeVisible();
}

/** The digest of a knock the engine heard. */
const heard = async (r: Peer, chat: string, name: string) =>
  (await r.line(new RegExp(`^knock ${chat} (\\S+) ${name}$`)))[1] ?? "";

test("by approval, opened in a browser: the engine knocks, enters, then decides", async ({
  browser,
}) => {
  const [alice, bob, carol] = await Promise.all(
    ["Alice", "Bob", "Carol"].map((n) => person(browser, n)),
  );
  if (!alice || !bob || !carol) throw new Error("nobody came");
  const id = newId("team");
  const link = await openRoom(alice, id);
  const r = robot();
  r.send(`room ${id}`);
  await r.line(/^room already open, passphrase: false/);

  r.send(`enter ${id}`);
  const chat = (await r.line(/^joined (\d+)/))[1] ?? "";
  await expect(knock(alice, "Robot")).toBeVisible();
  expect(r.lines.join("\n")).not.toContain("peer-joined");
  await knock(alice, "Robot").getByRole("button", { name: "Accept" }).click();
  await r.line(new RegExp(`^peer-joined ${chat} [0-9a-f]+ Alice`));
  await talk(alice, "Alice", r, chat);

  // The engine, which did not open the room, lets Bob in: Alice answers him too.
  await bob.page.goto(link);
  await expect(knock(alice, "Bob")).toBeVisible();
  r.send(`admit ${chat} ${await heard(r, chat, "Bob")}`);
  await people(bob, 3);
  await people(alice, 3);
  await expect(alice.page.getByText("Robot let Bob in.")).toBeVisible();
  await expect(alice.page.getByTestId("knock")).toHaveCount(0);
  await talk(bob, "Bob", r, chat);

  // A refusal from the engine reaches the guest, and the other members.
  await typeId(carol, id);
  await expect(knock(alice, "Carol")).toBeVisible();
  r.send(`refuse ${chat} ${await heard(r, chat, "Carol")}`);
  await expect(
    carol.page.getByRole("heading", { name: "You were not let into the room" }),
  ).toBeVisible();
  await expect(alice.page.getByText("Robot did not let Carol in.")).toBeVisible();
  r.child.kill();
  await close(alice, bob, carol);
});

test("by approval, opened by the engine: a browser knocks, enters, then decides", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const id = newId("rust");
  const r = robot();
  r.send(`room ${id}`);
  const chat = (await r.line(new RegExp(`^room (\\d+) https://\\S+#3\\.n\\.${id}$`)))[1] ?? "";
  await typeId(alice, id);
  await expect(alice.page.getByTestId("status")).toContainText("has to let you in");
  r.send(`admit ${chat} ${await heard(r, chat, "Alice")}`);
  await r.line(new RegExp(`^peer-joined ${chat} [0-9a-f]+ Alice`));
  await people(alice, 2);
  await talk(alice, "Alice", r, chat);

  const guest = robot("Guest");
  guest.send(`enter ${id}`);
  const inside = (await guest.line(/^joined (\d+)/))[1] ?? "";
  await heard(r, chat, "Guest");
  await knock(alice, "Guest").getByRole("button", { name: "Decline" }).click();
  await guest.line(new RegExp(`^ended ${inside} Refused`));
  await r.line(/TurnedAway \{ name: "Guest", by: Some\("Alice"\) \}/);
  guest.child.kill();
  r.child.kill();
  await close(alice);
});

test("with a passphrase, opened in a browser: the engine enters with it only", async ({
  browser,
}) => {
  const alice = await person(browser, "Alice");
  const id = newId("secret");
  const link = await openRoom(alice, id, PASS);
  const r = robot();
  r.send(`enter ${id}`);
  await r.line(/^join failed this room needs a passphrase/);
  const wrong = robot("Wrong");
  wrong.send(`enter ${link} not the right one`);
  await wrong.line(/^joined (\d+)/);

  r.send(`enter ${link} ${PASS}`);
  const chat = (await r.line(/^joined (\d+)/))[1] ?? "";
  await r.line(new RegExp(`^peer-joined ${chat} [0-9a-f]+ Alice`));
  await people(alice, 2);
  await talk(alice, "Alice", r, chat);
  expect(wrong.lines.join("\n")).not.toContain("peer-joined");
  await expect(alice.page.getByTestId("knock")).toHaveCount(0);
  wrong.child.kill();
  r.child.kill();
  await close(alice);
});

test("with a passphrase, opened by the engine: a browser is asked for it", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const id = newId("rust-secret");
  const r = robot();
  r.send(`room ${id} ${PASS}`);
  const chat = (await r.line(new RegExp(`^room (\\d+) https://\\S+#3\\.n\\.${id}\\.p$`)))[1] ?? "";
  await typeId(alice, id);
  await alice.page.getByLabel("Passphrase").fill(PASS);
  await alice.page.getByRole("button", { name: "Join", exact: true }).click();
  await r.line(new RegExp(`^peer-joined ${chat} [0-9a-f]+ Alice`));
  await people(alice, 2);
  await talk(alice, "Alice", r, chat);

  await bob.page.goto(`${BASE}/?nosw#3.n.${id}.p`);
  await bob.page.getByLabel("Passphrase").fill("not the right one");
  await bob.page.getByRole("button", { name: "Join", exact: true }).click();
  await expect(bob.page.getByText("If this lasts, check the passphrase.")).toBeVisible();
  await bob.page.waitForTimeout(3000);
  await people(alice, 2);
  expect(r.lines.filter((l) => l.startsWith("peer-joined"))).toHaveLength(1);
  r.child.kill();
  await close(alice, bob);
});
