import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test as baseTest, type APIRequestContext } from "@playwright/test";

const base = "http://127.0.0.1:8787";
const accessPassword = "classroom-demo-local-only";
function clientIP() {
  return `2001:db8:${randomUUID().replaceAll("-", "").slice(0, 24).match(/.{4}/g)!.join(":")}`;
}
const test = baseTest.extend({
  extraHTTPHeaders: async ({}, use) => { await use({ "CF-Connecting-IP": clientIP() }); },
});

async function post(request: APIRequestContext, path: string, form: Record<string, string>) {
  return request.post(path, { form, headers: { Origin: base }, maxRedirects: 0 });
}
async function unlock(request: APIRequestContext) {
  expect((await post(request, "/site-access", { password: accessPassword })).status()).toBe(303);
}

test("private gate rejects every dynamic GET and POST before coach sessions or application writes", async ({ context, browser }) => {
  const authorized = context.request;
  await unlock(authorized);
  const account = { email: `gate-${randomUUID()}@example.test`, displayName: "Gate state witness", password: "Gate-account-local-2026!" };
  expect((await post(authorized, "/register", account)).status()).toBe(303);
  expect((await post(authorized, "/agent", { persona: "Original saved coach", playbook: "Stay unchanged", context: "Gate witness" })).status()).toBe(303);
  const history = await (await authorized.get("/agent/history")).text();
  const versionPath = history.match(/href="(\/agent\/versions\/\d+)"/g)!.at(-1)!.slice(6, -1);
  const created = await post(authorized, "/matches", { gameId: "tictactoe", mode: "ranked" });
  expect(created.status()).toBe(303);
  const matchPath = created.headers().location;
  const watched = ["/agent", "/agent/history", "/matches", matchPath, `${matchPath}/position?seq=1`];
  const before = await Promise.all(watched.map(async path => {
    const response = await authorized.get(path);
    expect(response.status(), path).toBe(200);
    return response.text();
  }));
  const blocked = await browser.newContext({ baseURL: base, extraHTTPHeaders: { "CF-Connecting-IP": clientIP() } });
  try {
    const reads = [
      "/", "/login", "/register", "/agent", "/agent?preset=fleet", "/agent/history", versionPath,
      "/matches", matchPath, `${matchPath}/events`, `${matchPath}/position?seq=1`, `${matchPath}/coaching`,
      "/rankings", "/rankings?game=fleet", "/unknown-dynamic-route",
    ];
    const blockedEmail = `blocked-${randomUUID()}@example.test`;
    const writes: Array<[string, Record<string, string>]> = [
      ["/register", { ...account, email: blockedEmail }],
      ["/login", { email: account.email, password: account.password }],
      ["/logout", {}],
      ["/agent", { persona: "Forbidden change", playbook: "", context: "" }],
      [`${versionPath}/restore`, {}],
      ["/matches", { gameId: "fleet", mode: "practice" }],
      [`${matchPath}/join`, {}],
      [`${matchPath}/rematch`, {}],
    ];
    // A coach session must not bypass the separate site-access gate. Also test
    // truly anonymous requests and a forged site cookie against the same routes.
    const session = (await context.cookies()).filter(cookie => cookie.name === "session");
    expect(session).toHaveLength(1);
    for (const credentials of ["anonymous", "coach-only", "forged-access"] as const) {
      await blocked.clearCookies();
      if (credentials !== "anonymous") await blocked.addCookies(session);
      if (credentials === "forged-access") await blocked.addCookies([{ name: "site_access", value: "forged", url: base }]);
      for (const [method, path, form] of [
        ...reads.map(path => ["GET", path, {}] as const),
        ...writes.map(([path, form]) => ["POST", path, form] as const),
      ]) {
        const response = method === "GET"
          ? await blocked.request.get(path, { maxRedirects: 0 })
          : await post(blocked.request, path, form);
        expect(response.status(), `${credentials} ${method} ${path}`).toBe(303);
        expect(response.headers()["set-cookie"], path).toBeUndefined();
        expect(response.headers()["cache-control"]).toContain("no-store");
        const destination = new URL(response.headers().location, base);
        expect(destination.pathname).toBe("/site-access");
        expect(destination.searchParams.get("next")).toBe(path);
        expect(await response.text()).toBe("");
      }
      const after = await Promise.all(watched.map(async path => {
        const response = await authorized.get(path);
        expect(response.status(), `${credentials}: persisted ${path}`).toBe(200);
        return response.text();
      }));
      expect(after, `${credentials}: blocked requests must leave account, versions, session and match unchanged`).toEqual(before);
    }
    await blocked.clearCookies();
    await unlock(blocked.request);
    // A blocked registration must not reserve its email or create an account.
    expect((await post(blocked.request, "/register", { ...account, email: blockedEmail })).status()).toBe(303);
    expect(await (await blocked.request.get("/agent/history")).text()).toContain("1 versions");
  } finally {
    await blocked.close();
  }
});

test("private gate rejects wrong passwords, unlocks the requested page and fits desktop/mobile", async ({ page, context }) => {
  const response = await page.goto("/agent/history");
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/site-access\?next=/);
  await expect(page.getByRole("heading", { name: "Private demo", exact: true })).toBeVisible();
  await expect(page.getByLabel("Access password", { exact: true })).toBeVisible();
  await expect(page.locator('input[name="next"]')).toHaveValue("/agent/history");
  expect(await context.cookies()).toEqual([]);

  const output = resolve("output/cloudflare-demo");
  await mkdir(output, { recursive: true });
  await page.emulateMedia({ colorScheme: "dark" });
  for (const [label, width, height] of [["desktop", 1440, 1000], ["mobile", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const result = await new AxeBuilder({ page }).analyze();
    expect(result.violations, label).toEqual([]);
    expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth))).toBeLessThanOrEqual(width);
    await page.screenshot({ path: resolve(output, `private-gate-${label}.png`), fullPage: true });
  }
  await page.getByLabel("Access password", { exact: true }).fill("wrong-local-password");
  const rejected = page.waitForResponse(response => response.url() === `${base}/site-access` && response.request().method() === "POST");
  await page.getByRole("button", { name: "Unlock demo", exact: true }).click();
  expect((await rejected).status()).toBe(401);
  await expect(page.getByRole("alert")).toContainText("password is incorrect");
  expect(await context.cookies()).toEqual([]);
  await expect(page.locator('input[name="next"]')).toHaveValue("/agent/history");
  await page.getByLabel("Access password", { exact: true }).fill(accessPassword);
  const accepted = page.waitForResponse(response => response.url() === `${base}/site-access` && response.request().method() === "POST");
  await page.getByRole("button", { name: "Unlock demo", exact: true }).click();
  expect((await accepted).status()).toBe(303);
  expect((await accepted).headers().location).toBe("/agent/history");
  await expect(page).toHaveURL(`${base}/login`); // Site access is separate from coach login.
  const cookie = (await context.cookies()).find(cookie => cookie.name === "site_access");
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/" });
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
});

test("private gate rate limits a single local client without locking out another client", async ({ request }) => {
  // Empty passwords exercise the real durable limiter without expensive hashing.
  // 25 concurrent attempts exceed two 12-attempt minute windows even at rollover.
  const responses = await Promise.all(Array.from({ length: 25 }, () => post(request, "/site-access", { password: "" })));
  expect(responses.some(response => response.status() === 429)).toBe(true);
  for (const response of responses) {
    expect([401, 429]).toContain(response.status());
    expect(response.headers()["set-cookie"]).toBeUndefined();
    if (response.status() === 429) expect(response.headers()["retry-after"]).toBe("60");
  }
  const fresh = await request.post("/site-access", {
    form: { password: accessPassword }, headers: { Origin: base, "CF-Connecting-IP": clientIP() }, maxRedirects: 0,
  });
  expect(fresh.status()).toBe(303);
});
