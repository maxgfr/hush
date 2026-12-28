/**
 * A private GitHub repository in memory (`me/data`, token `T`), and what a person does in localkeep's
 * panel.
 */
import { type BrowserContext, expect, type Locator, type Page } from "@playwright/test";

const REPO = "/repos/me/data";
const TOKEN = "T";

export class FakeGithub {
  readonly files = new Map<string, { bytes: Buffer; sha: string }>();
  /** Every request that reached it, as `METHOD path`. */
  readonly calls: string[] = [];
  private versions = 0;

  async serve(context: BrowserContext): Promise<void> {
    await context.route("https://api.github.com/**", async (route) => {
      const request = route.request();
      const headers = {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "authorization, accept, content-type, x-github-api-version",
        "access-control-allow-methods": "GET, PUT, DELETE",
      };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      const path = decodeURIComponent(new URL(request.url()).pathname);
      this.calls.push(`${request.method()} ${path}`);
      const { authorization } = request.headers();
      const [status, json] = this.answer(request.method(), path, authorization, request.postData());
      return route.fulfill({ status, headers, json }).catch(() => undefined);
    });
  }

  private answer(
    method: string,
    path: string,
    authorization: string | undefined,
    body: string | null,
  ): readonly [number, object] {
    if (authorization !== `Bearer ${TOKEN}`) return [401, {}];
    if (path === REPO) return [200, { private: true, permissions: { push: true } }];
    const name = path.slice(`${REPO}/contents/`.length);
    const file = this.files.get(name);
    if (method === "GET") {
      if (!file) return [404, { message: "Not Found" }];
      const content = file.bytes.toString("base64");
      return [
        200,
        { type: "file", sha: file.sha, size: file.bytes.length, encoding: "base64", content },
      ];
    }
    const { sha, content } = JSON.parse(body ?? "{}") as { sha?: string; content?: string };
    // As GitHub does: no version named for a file that exists, or another than the present one.
    if (file && sha === undefined) return [422, { message: '"sha" wasn\'t supplied.' }];
    if (sha !== file?.sha) return [409, { message: "does not match" }];
    this.files.set(name, {
      bytes: Buffer.from(content ?? "", "base64"),
      sha: `sha-${++this.versions}`,
    });
    return [file ? 200 : 201, {}];
  }
}

export const panel = (page: Page): Locator => page.locator("localkeep-panel");

/** Until no sync runs any more, well or not. */
async function idle(page: Page): Promise<void> {
  await expect(
    panel(page)
      .getByRole("button", { name: "Sync now" })
      .and(page.locator(":not([aria-disabled])")),
  ).toBeVisible();
}

async function connected(page: Page): Promise<void> {
  await expect(panel(page).getByText("Connected to GitHub")).toBeVisible();
  await idle(page);
}

export async function connectGithub(page: Page): Promise<void> {
  await panel(page).getByLabel("Private repository").fill("me/data");
  await panel(page).getByLabel("Access token").fill(TOKEN);
  await panel(page).getByRole("button", { name: "Save and sync" }).click();
  await connected(page);
}

/** What "Copy the setup code" puts on the clipboard. */
export async function copySetupCode(page: Page): Promise<string> {
  await panel(page).getByRole("button", { name: "Copy the setup code" }).click();
  await expect(panel(page).getByRole("status").filter({ hasText: "Copied" })).toBeVisible();
  return page.evaluate(() => navigator.clipboard.readText());
}

export async function enterSetupCode(page: Page, code: string): Promise<void> {
  await panel(page).getByText("I already set this up").click();
  await panel(page).getByLabel("Setup code").fill(code);
  await panel(page).getByRole("button", { name: "Use this code" }).click();
  await connected(page);
}

export async function syncNow(page: Page): Promise<void> {
  await idle(page);
  await panel(page).getByRole("button", { name: "Sync now" }).click();
  await page.waitForTimeout(100);
  await idle(page);
  await expect(panel(page).getByRole("alert")).toBeEmpty();
}
