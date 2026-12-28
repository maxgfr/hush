/** The identifier and the contacts on a storage of the user's own (src/app/keep.ts). */
import { type Browser, expect, type Page, test } from "@playwright/test";
import { connectGithub, copySetupCode, enterSetupCode, FakeGithub, panel, syncNow } from "./github";
import { BASE, close, createLink, open, type Person, person, sas, say } from "./helpers";

const PASS = "a long vault passphrase";
const FILE = "localkeep/hush.lk";

interface Device extends Person {
  /** What it asked for: paths here, whole addresses elsewhere. */
  asked: string[];
}

async function device(browser: Browser, github: FakeGithub, name: string): Promise<Device> {
  const p = await person(browser, name);
  await github.serve(p.ctx);
  await p.ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
  const asked: string[] = [];
  p.ctx.on("request", (r) => {
    const url = new URL(r.url());
    if (url.protocol.startsWith("http")) asked.push(url.origin === BASE ? url.pathname : url.href);
  });
  p.page.on("console", (m) => {
    if (/Content Security Policy|Trusted ?Type/i.test(m.text())) p.errors.push(m.text());
  });
  return { ...p, asked };
}

const button = (p: Person, name: string) => p.page.getByRole("button", { name, exact: true });
const back = (p: Person) => button(p, "Back").click();
const openContacts = (p: Person) => p.page.getByRole("button", { name: /^Contacts/ }).click();
const contactsOf = (p: Person) => p.page.locator("li.contact");

async function createVault(p: Person): Promise<void> {
  await p.page.getByTestId("vault-pass").fill(PASS);
  await p.page.getByTestId("vault-confirm").fill(PASS);
  await button(p, "Create the vault").click();
  await expect(button(p, "Lock")).toBeVisible();
}

/** With a vault, on the contacts screen. */
async function start(p: Person): Promise<void> {
  await open(p);
  await openContacts(p);
  await createVault(p);
}

async function identify(p: Person): Promise<string> {
  await back(p);
  await button(p, "My identifier").click();
  const create = button(p, "Create my identifier");
  const id = p.page.getByTestId("my-id");
  await expect(create.or(id)).toBeVisible();
  if (await create.isVisible()) await create.click();
  const text = (await id.textContent()) ?? "";
  await back(p);
  await openContacts(p);
  return text;
}

const openPanel = (p: Person) => button(p, "Set up…").click();

/** They talk by link, compare the emojis and save each other; then both are on their contacts. */
async function meet(alice: Person, bob: Person): Promise<void> {
  await back(alice);
  const link = await createLink(alice);
  await back(bob);
  await bob.page.goto(link.replace("/#", "/?nosw#"));
  const locked = bob.page.getByTestId("sas");
  await expect(locked.first()).toBeVisible();
  expect(await sas(alice)).toBe(await sas(bob));
  await button(alice, "They match").click();
  await button(bob, "They match").click();
  await button(alice, "Menu").click();
  await alice.page.getByRole("menuitem", { name: "Save contact" }).click();
  await button(bob, "Save contact").click();
  await expect(alice.page.getByText("Bob is in your contacts.")).toBeVisible();
  await expect(bob.page.getByText("Alice is in your contacts.")).toBeVisible();
  await alice.page.getByTestId("end").click();
  for (const p of [alice, bob]) {
    await button(p, "New conversation").click();
    await openContacts(p);
  }
}

/** Every value of the databases of this address, as text, by database. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const all: Record<string, string> = {};
    const settled = <T>(r: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    const text = (v: unknown): string => {
      if (v instanceof ArrayBuffer) return new TextDecoder("latin1").decode(v);
      if (ArrayBuffer.isView(v)) return new TextDecoder("latin1").decode(v);
      if (typeof v !== "object" || v === null) return String(v);
      return Object.entries(v)
        .map(([k, x]) => `${k}:${text(x)}`)
        .join(" ");
    };
    for (const { name } of await indexedDB.databases()) {
      if (!name) continue;
      const db = await settled(indexedDB.open(name));
      const parts: string[] = [];
      for (const s of db.objectStoreNames) {
        const store = db.transaction(s).objectStore(s);
        parts.push(...(await settled(store.getAllKeys())).map(text));
        parts.push(...(await settled(store.getAll())).map(text));
      }
      db.close();
      all[name] = parts.join("\n");
    }
    return all;
  });

test("until a storage is set up, none of it is loaded and nothing is sent", async ({ browser }) => {
  const ana = await device(browser, new FakeGithub(), "Ana");
  await start(ana);
  await identify(ana);
  await expect(button(ana, "Set up…")).toBeVisible();
  expect(ana.asked.filter((x) => /^http|\/keep-|engine|remote/.test(x))).toEqual([]);
  expect(Object.keys(await stored(ana.page))).toEqual(["hush"]);
  await close(ana);
});

test("a second device has the contacts, and reaches them without a link", async ({ browser }) => {
  const github = new FakeGithub();
  const alice = await device(browser, github, "Alice");
  const bob = await device(browser, github, "Bob");
  await start(alice);
  await start(bob);
  await openPanel(alice);
  await connectGithub(alice.page);
  await meet(alice, bob);
  await expect(contactsOf(alice)).toHaveText(/Bob/);
  await expect(alice.page.getByText("online", { exact: true })).toBeVisible({ timeout: 60_000 });
  await syncNow(alice.page);
  const code = await copySetupCode(alice.page);
  const sent = github.files.get(FILE);
  expect(sent?.bytes.toString("latin1")).not.toMatch(/Bob|hush1/);

  // Talking changes nothing there: it would show when these two do.
  await alice.page.getByRole("button", { name: /Bob/ }).first().click();
  await say(alice, "hello again");
  await expect(bob.page.locator(".contact .count")).toHaveText("1");
  await alice.page.waitForTimeout(3500);
  expect(github.files.get(FILE)?.sha).toBe(sent?.sha);
  await syncNowFrom(alice);
  expect(github.files.get(FILE)?.sha).toBe(sent?.sha);
  const id = await identify(alice);
  await button(alice, "Lock").click();

  const phone = await device(browser, github, "Alice");
  await start(phone);
  await openPanel(phone);
  await enterSetupCode(phone.page, code);
  await expect(contactsOf(phone)).toHaveText(/Bob/);
  expect(await identify(phone)).toBe(id);
  // The same person to Bob, met with the same secret.
  await expect(phone.page.getByText("online", { exact: true })).toBeVisible({ timeout: 90_000 });
  await phone.page.getByRole("button", { name: /Bob/ }).first().click();
  await say(phone, "from my phone");
  await bob.page.getByRole("button", { name: /Alice/ }).first().click();
  await expect(bob.page.getByText("from my phone")).toBeVisible();
  await back(phone);

  // Removed on one, removed on the other, once its vault is open.
  await contactsOf(phone).locator("summary").click();
  await button(phone, "Remove").click();
  await expect(contactsOf(phone)).toHaveCount(0);
  await syncNow(phone.page);
  await alice.page.getByTestId("vault-pass").fill(PASS);
  await button(alice, "Unlock").click();
  await expect(alice.page.getByText(/^No contacts/)).toBeVisible();
  await close(alice, bob, phone);
});

async function syncNowFrom(p: Person): Promise<void> {
  await back(p);
  await syncNow(p.page);
}

test("a storage of another identifier is refused, and left as it is", async ({ browser }) => {
  const github = new FakeGithub();
  const ana = await device(browser, github, "Ana");
  await start(ana);
  const id = await identify(ana);
  await openPanel(ana);
  await connectGithub(ana.page);
  const code = await copySetupCode(ana.page);
  const before = github.files.get(FILE)?.sha;

  const other = await device(browser, github, "Eve");
  await start(other);
  const mine = await identify(other);
  await openPanel(other);
  await panel(other.page).getByText("I already set this up").click();
  await panel(other.page).getByLabel("Setup code").fill(code);
  await panel(other.page).getByRole("button", { name: "Use this code" }).click();
  await expect(panel(other.page).getByRole("alert")).toContainText("holds another identifier");
  expect(github.files.get(FILE)?.sha).toBe(before);
  expect(await identify(other)).toBe(mine);

  // The way out the message gives.
  await button(other, "Erase the vault").click();
  await createVault(other);
  await openPanel(other);
  await enterSetupCode(other.page, code);
  expect(await identify(other)).toBe(id);
  await close(ana, other);
});

test("the vault covers it: sealed here, still while locked, erased with it", async ({
  browser,
}) => {
  const github = new FakeGithub();
  const ana = await device(browser, github, "Ana");
  await start(ana);
  const id = await identify(ana);
  await openPanel(ana);
  await connectGithub(ana.page);
  const code = await copySetupCode(ana.page);
  for (const [name, text] of Object.entries(await stored(ana.page)))
    expect(text, name).not.toMatch(/hush1|me\/data|github|"seed"/i);

  await button(ana, "Lock").click();
  await ana.page.waitForTimeout(500);
  const { length } = github.calls;
  await ana.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await open(ana);
  await openContacts(ana);
  await ana.page.waitForTimeout(1500);
  expect(github.calls).toHaveLength(length);
  await ana.page.getByTestId("vault-pass").fill(PASS);
  await button(ana, "Unlock").click();
  await syncNow(ana.page);

  // Erased from the locked screen too, and nothing there.
  await button(ana, "Lock").click();
  const file = github.files.get(FILE)?.sha;
  await button(ana, "Erase the vault").click();
  await expect(button(ana, "Create the vault")).toBeVisible();
  await expect.poll(async () => (await stored(ana.page))["localkeep:hush"] ?? "").toBe("");
  await expect
    .poll(() => ana.page.evaluate(() => Object.keys(localStorage).join()))
    .not.toContain("localkeep");
  await createVault(ana);
  await expect(button(ana, "Set up…")).toBeVisible();
  expect(github.files.get(FILE)?.sha).toBe(file);
  await openPanel(ana);
  await enterSetupCode(ana.page, code);
  expect(await identify(ana)).toBe(id);
  await close(ana);
});

test("two tabs: a contact removed or a vault erased in one is gone from the other", async ({
  browser,
}) => {
  const github = new FakeGithub();
  const alice = await device(browser, github, "Alice");
  const bob = await device(browser, github, "Bob");
  await start(alice);
  await start(bob);
  await meet(alice, bob);
  await openPanel(alice);
  await connectGithub(alice.page);
  const tab: Person = { ...alice, page: await alice.ctx.newPage() };
  await open(tab);
  await openContacts(tab);
  await tab.page.getByTestId("vault-pass").fill(PASS);
  await button(tab, "Unlock").click();
  await expect(contactsOf(tab)).toHaveText(/Bob/);

  await contactsOf(alice).locator("summary").click();
  await button(alice, "Remove").click();
  await expect(tab.page.getByText(/^No contacts/)).toBeVisible();

  await button(alice, "Erase the vault").click();
  await expect(button(tab, "Create the vault")).toBeVisible();
  // The other tab holds nothing that could reach the vault made since.
  await createVault(alice);
  await expect(button(alice, "Set up…")).toBeVisible();
  await close(alice, bob);
});

test("it works from the installed app, in French too", async ({ browser }) => {
  const github = new FakeGithub();
  const ana = await device(browser, github, "Ana");
  await ana.page.goto(`${BASE}/`);
  await ana.page.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
  await ana.page.reload();
  await expect.poll(() => ana.page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await openContacts(ana);
  await createVault(ana);
  await identify(ana);
  await openPanel(ana);
  await connectGithub(ana.page);
  expect(github.files.has(FILE)).toBe(true);
  await ana.page.evaluate(() => localStorage.setItem("hush.lang", "fr"));
  await ana.page.reload();
  await openContacts(ana);
  await ana.page.getByTestId("vault-pass").fill(PASS);
  await button(ana, "Déverrouiller").click();
  await expect(panel(ana.page).getByText("Relié à GitHub")).toBeVisible();
  await expect(
    ana.page.getByRole("heading", { name: "Synchronisation", exact: true }),
  ).toBeVisible();
  await close(ana);
});
