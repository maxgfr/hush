import { randomBytes } from "node:crypto";
import { expect } from "@playwright/test";
import { open, type Person } from "./helpers";

/** Every test has a room of its own: they share one relay. */
export const newId = (name: string) => `${name}-${randomBytes(4).toString("hex")}`;

/** Fills the form of a new room, from the home screen, and sends it. */
export async function fillRoom(p: Person, id: string, passphrase?: string): Promise<void> {
  await p.page.getByRole("button", { name: "New conversation" }).click();
  await p.page.getByText("Room", { exact: true }).click();
  await p.page.getByLabel("Room ID").fill(id);
  if (passphrase) {
    await p.page.getByRole("radio", { name: /A passphrase/ }).check();
    await p.page.getByLabel("Room passphrase").fill(passphrase);
  }
  await p.page.getByRole("button", { name: "Open the room" }).click();
}

export async function openRoom(p: Person, id: string, passphrase?: string): Promise<string> {
  await open(p);
  await fillRoom(p, id, passphrase);
  await expect(p.page.getByTestId("room-id")).toHaveText(id);
  return (await p.page.getByTestId("share-link").textContent()) ?? "";
}

/** Joins with what was dictated: the id alone. */
export async function typeId(p: Person, id: string): Promise<void> {
  await open(p);
  await p.page.getByRole("button", { name: "Join with a link or ID" }).click();
  await p.page.getByRole("textbox").fill(id);
  await p.page.getByRole("button", { name: "Join", exact: true }).click();
}

export const knock = (p: Person, name: string) =>
  p.page.getByTestId("knock").filter({ hasText: `“${name}”` });

export const people = (p: Person, n: number) =>
  expect(p.page.getByText(`${n} people`, { exact: true })).toBeVisible();
