import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test as baseTest, type APIRequestContext, type Page } from "@playwright/test";

const base = "http://127.0.0.1:8787";
const password = "Local-worker-demo-2026!";
const sitePassword = "classroom-demo-local-only";

// Wrangler accepts this controlled local header; production Cloudflare supplies
// the real client IP. Isolate each test's quota without disabling rate limiting.
const test = baseTest.extend<{ clientIP: string }>({
  clientIP: async ({}, use) => {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 24).match(/.{4}/g)!.join(":");
    await use(`2001:db8:${suffix}`);
  },
  extraHTTPHeaders: async ({ clientIP }, use) => {
    await use({ "CF-Connecting-IP": clientIP });
  },
});

async function enterSite(request: APIRequestContext) {
  const response = await request.post("/site-access", {
    form: { password: sitePassword },
    headers: { Origin: base },
    maxRedirects: 0,
  });
  expect(response.status(), "Local site-access password must be accepted").toBe(303);
}

// Use public forms and fresh accounts against persisted local D1. No fixture
// routes, session injection, mocked responses, or direct store/runner calls.
async function register(page: Page, label: string, next?: string) {
  const id = randomUUID();
  const account = { email: `cf-${id}@example.test`, name: `${label} ${id}` };
  const response = await page.goto(`/register${next ? `?next=${encodeURIComponent(next)}` : ""}`);
  expect(response?.status(), "Worker registration page must be available").toBe(200);
  await page.getByLabel("Email", { exact: true }).fill(account.email);
  await page.getByLabel("Display name", { exact: true }).fill(account.name);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page).toHaveURL(`${base}${next ?? "/agent"}`);
  await expect(page.locator(".who")).toHaveText(account.name);
  return account;
}

async function createMatch(page: Page, game: string, mode: "practice" | "ranked") {
  await page.goto("/matches");
  const radio = page.locator(`input[name="gameId"][value="${game}"]`);
  await page.locator("label.game-option").filter({ has: radio }).click();
  await expect(radio).toBeChecked();
  await page.locator(`input[name="mode"][value="${mode}"]`).check();
  await page.getByRole("button", { name: "Create match", exact: true }).click();
  await expect(page).toHaveURL(/\/matches\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname;
}

async function expectFinished(page: Page) {
  // Fleet advances through real one-turn Durable Object alarms, not a fast fixture.
  await expect(page.locator("#connection-status")).toHaveText("Match complete", { timeout: 140_000 });
  await expect(page.getByRole("heading", { name: "Final match summary", exact: true })).toBeVisible();
  await expect(page.locator("#summary-content")).not.toContainText(/forfeit/i);
  const sequences = await page.locator(".event-item").evaluateAll(nodes => nodes.map(node => Number(node.getAttribute("data-seq"))));
  expect(sequences.length).toBeGreaterThan(4);
  expect(sequences).toEqual(sequences.map((_, index) => index + 1));
  return sequences.at(-1)!;
}

test.beforeEach(async ({ request, context }) => {
  await enterSite(context.request);
  await enterSite(request);
  const health = await request.get("/health");
  expect(health.ok()).toBe(true);
  expect(await health.json()).toEqual({ status: "ok", mode: "deterministic-demo" });
});

test("registration, login/logout, preset drafts and immutable version restoration persist in D1", async ({ page }) => {
  const account = await register(page, "Versions");
  const persona = page.getByRole("textbox", { name: "Persona", exact: true });
  const original = "Patient coach <precise> & careful";
  await persona.fill(original);
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Agent saved.");
  await page.getByRole("link", { name: "Version history", exact: true }).click();
  await expect(page.locator("tbody tr")).toHaveCount(2);
  const originalLink = await page.locator("tbody tr").first().getByRole("link").getAttribute("href");
  expect(originalLink).toMatch(/^\/agent\/versions\/\d+$/);

  await page.goto("/agent");
  await page.locator('input[name="preset"][value="four"]').check();
  await page.getByRole("button", { name: "Load preset", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("loaded into a draft");
  const playbook = await page.getByRole("textbox", { name: "Playbook", exact: true }).inputValue();
  expect(playbook.length).toBeGreaterThan(0);
  await page.goto("/agent");
  await expect(persona).toHaveValue(original);
  await page.locator('input[name="preset"][value="four"]').check();
  await page.getByRole("button", { name: "Load preset", exact: true }).click();
  await persona.fill("Second saved revision");
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  await page.goto("/agent/history");
  await expect(page.locator("tbody tr")).toHaveCount(3);
  const secondLink = await page.locator("tbody tr").first().getByRole("link").getAttribute("href");
  await page.goto(originalLink!);
  await expect(page.getByRole("region", { name: "Saved instructions" })).toContainText(original);
  await page.getByRole("button", { name: "Restore this version", exact: true }).click();
  await expect(persona).toHaveValue(original);
  await page.goto("/agent/history");
  await expect(page.locator("tbody tr")).toHaveCount(4);
  expect(await page.locator("tbody tr").first().getByRole("link").getAttribute("href")).not.toBe(originalLink);
  await page.goto(secondLink!);
  await expect(page.getByRole("region", { name: "Saved instructions" })).toContainText("Second saved revision");

  await page.getByRole("button", { name: "Log out", exact: true }).click();
  await page.goto("/agent");
  await expect(page).toHaveURL(`${base}/login`);
  await page.getByLabel("Email", { exact: true }).fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill("incorrect-password");
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Email or password is wrong");
  await page.getByLabel("Email", { exact: true }).fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await page.goto("/agent");
  await expect(persona).toHaveValue(original);
  await expect(page.locator(".who")).toHaveText(account.name);
});

for (const game of ["tictactoe", "four", "checkers", "fleet"]) {
  test(`${game} practice completes through alarms with persisted replay and private coaching`, async ({ page, browser, clientIP }) => {
    const account = await register(page, `Practice ${game}`);
    const path = await createMatch(page, game, "practice");
    await expect(page.locator(".match-meta")).toContainText("Practice · Unranked");
    await expect(page.locator(".coaching-section > .section-heading .snapshot-tag")).toContainText(/ignored in demo mode/i);
    // Hold an earlier position while SSE continues, including automatic reconnects.
    await expect(page.locator('.event-item[data-seq="2"] .event-select')).toBeVisible();
    await page.locator('.event-item[data-seq="2"] .event-select').click();
    await expect(page.locator("#replay-position")).toHaveText("Position after #2");
    const last = await expectFinished(page);
    const speed = page.getByRole("combobox", { name: "Playback speed" });
    await speed.focus();
    await speed.press("End");
    await speed.press("Enter");
    await expect(speed).toHaveText("2×");
    await expect(page.locator("#replay-speed")).toHaveValue("2");
    await expect(page.locator("#replay-position")).toHaveText("Position after #2");
    const persisted = await page.request.get(`${path}/position?seq=${last}`);
    expect(persisted.ok()).toBe(true);
    expect(persisted.headers()["cache-control"]).toContain("no-store");
    const final = await persisted.json();
    expect(final.view.game).toBe(game);
    expect(final.view.outcome).not.toBe("ongoing");
    expect(final.result.result).toBe(final.view.outcome === "draw" ? "draw" : "decided");
    expect(final.result.winnerSeat).toBe(final.view.outcome === "draw" ? null : final.view.outcome.winner);
    await page.getByRole("button", { name: "Return to latest", exact: true }).click();
    await expect(page.locator("#replay-seek")).toHaveValue(String(last));
    await page.reload();
    await expect(page.locator("#connection-status")).toHaveText("Match complete");
    await expect(page.locator("#replay-seek")).toHaveValue(String(last));

    await page.getByRole("link", { name: "Coaching notes", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Coaching notes", exact: true })).toBeVisible();
    await expect(page.getByRole("main")).toContainText("No instructions are changed automatically");
    const citation = page.getByRole("link", { name: /^View event #/ }).first();
    const href = await citation.getAttribute("href");
    const seq = new URL(href!, base).searchParams.get("seq")!;
    await citation.click();
    await expect(page.locator("#replay-seek")).toHaveValue(seq);
    await expect(page.locator("#replay-position")).toContainText(`#${seq}`);

    const spectator = await browser.newContext({ baseURL: base, extraHTTPHeaders: { "CF-Connecting-IP": clientIP } });
    try {
      await enterSite(spectator.request);
      const anonymous = await spectator.newPage();
      await anonymous.goto(path);
      await expect(anonymous.locator("#connection-status")).toHaveText("Match complete");
      await expect(anonymous.getByRole("link", { name: "Coaching notes", exact: true })).toHaveCount(0);
      const notes = await spectator.request.get(`${path}/coaching`, { maxRedirects: 0 });
      expect(notes.status()).toBe(302);
      expect(notes.headers().location).toBe("/login");
      if (game === "fleet") {
        // Sequence 4 is both placements, before any shots. Spectators intentionally
        // see both fleets; seated coaches must not receive the opponent's cells.
        await page.goto(`${path}?seq=4`);
        await expect(page.locator("#replay-seek")).toHaveValue("4");
        await expect(page.locator(".oceans > div").nth(0).locator(".ship")).toHaveCount(17);
        await expect(page.locator(".oceans > div").nth(1).locator(".ship, .sunk")).toHaveCount(0);
        const privatePosition = await (await page.request.get(`${path}/position?seq=4`)).json();
        expect(privatePosition.view.ships).toHaveLength(5);
        expect(privatePosition.view.ships.every((ship: { seat: number }) => ship.seat === 0)).toBe(true);
        await anonymous.goto(`${path}?seq=4`);
        await expect(anonymous.locator(".ship")).toHaveCount(34);
        const publicPosition = await (await spectator.request.get(`${path}/position?seq=4`)).json();
        expect(publicPosition.view.ships).toHaveLength(10);
        const stream = await page.request.get(`${path}/events?after=2`);
        expect(stream.headers()["content-type"]).toContain("text/event-stream");
        const frames = (await stream.text()).split("\n\n").filter(frame => frame.startsWith("id:"))
          .map(frame => JSON.parse(frame.split("data: ")[1]));
        expect(frames.map(frame => frame.event.seq)).toEqual(Array.from({ length: last - 2 }, (_, i) => i + 3));
        expect(frames.find(frame => frame.event.seq === 4).event.payload.action).toEqual({ placed: true });
        expect(frames.find(frame => frame.event.seq === 4).view.ships).toHaveLength(5);
      }
    } finally {
      await spectator.close();
    }
    await page.goto("/agent/history");
    const row = page.locator("tbody tr").first();
    await expect(row.locator("td").nth(1)).toHaveText("0"); // No ranked result.
    await expect(row.locator("td").nth(3)).toHaveText("1"); // One persisted practice result.
    await page.goto("/matches");
    await expect(page.locator(`a.record[href="${path}"]`)).toContainText("View replay");
    await expect(page.locator(".who")).toHaveText(account.name);
  });
}

test("two new accounts follow an invitation, explicitly join, finish and appear in rankings", async ({ page, browser, clientIP }) => {
  const creator = await register(page, "Inviter");
  const path = await createMatch(page, "tictactoe", "ranked");
  await expect(page.locator("#match-status")).toHaveText("Waiting for opponent");
  await expect(page.getByLabel("Match link", { exact: true })).toHaveValue(`${base}${path}`);
  const guestContext = await browser.newContext({ baseURL: base, extraHTTPHeaders: { "CF-Connecting-IP": clientIP } });
  try {
    await enterSite(guestContext.request);
    const guest = await guestContext.newPage();
    await guest.goto(path);
    await guest.getByRole("link", { name: "Log in to join", exact: true }).click();
    await guest.getByRole("link", { name: "Create a coach", exact: true }).click();
    await expect(guest.locator('input[name="next"]')).toHaveValue(path);
    const invitee = await register(guest, "Invitee", path);
    await expect(guest.locator("#match-status")).toHaveText("Waiting for opponent");
    await expect(guest.getByRole("button", { name: "Join match", exact: true })).toBeVisible();
    await guest.getByRole("button", { name: "Join match", exact: true }).click();
    await expect(page.locator(".participant-name").nth(1)).toHaveText(invitee.name);
    const [last] = await Promise.all([expectFinished(page), expectFinished(guest)]);
    const final = await (await page.request.get(`${path}/position?seq=${last}`)).json();
    await page.goto("/rankings?game=tictactoe");
    const pending = new Map([[creator.name, 0], [invitee.name, 1]]);
    const visited = new Set<string>();
    // D1 persists across runs. Find these unique coaches across real pagination.
    while (pending.size) {
      expect(visited.has(page.url()), "Ranking pagination must advance").toBe(false);
      visited.add(page.url());
      for (const [name, seat] of pending) {
        const row = page.locator("tbody tr").filter({ has: page.locator("th", { hasText: name }) });
        if (await row.count() === 0) continue;
        const cells = row.locator("td");
        await expect(cells.nth(1)).toHaveText(final.result.winnerSeat === seat ? "1" : "0");
        await expect(cells.nth(2)).toHaveText(final.result.winnerSeat !== null && final.result.winnerSeat !== seat ? "1" : "0");
        await expect(cells.nth(3)).toHaveText(final.result.result === "draw" ? "1" : "0");
        await expect(cells.nth(4)).toHaveText("1");
        await expect(cells.nth(6)).toHaveText("0");
        pending.delete(name);
      }
      if (!pending.size) break;
      const next = page.getByRole("link", { name: "Next", exact: true });
      await expect(next, `Missing ranked coaches: ${[...pending.keys()].join(", ")}`).toBeVisible();
      await next.click();
    }
  } finally {
    await guestContext.close();
  }
});

for (const width of [1440, 390]) {
  test(`Worker assets, theme persistence and axe on public/coach pages at ${width}px`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/login");
    for (const asset of ["/app.css", "/theme.js", "/select.js", "/client.js", "/fonts/geist-400.woff2", "/fonts/geist-mono-400.woff2"]) {
      const response = await page.request.get(asset);
      expect(response.ok(), asset).toBe(true);
      const body = await response.body();
      expect(body.length, asset).toBeGreaterThan(100);
      if (asset.endsWith(".woff2")) expect(body.subarray(0, 4).toString(), asset).toBe("wOF2");
      expect(response.headers()["content-type"], asset).toMatch(asset.endsWith(".woff2") ? /font|woff/ : asset.endsWith(".css") ? /text\/css/ : /javascript/);
    }
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    for (const theme of ["light", "dark"] as const) {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(async () => (await document.fonts.load("16px Geist")).length)).toBeGreaterThan(0);
      expect(await page.evaluate(async () => (await document.fonts.load('16px "Geist Mono"')).length)).toBeGreaterThan(0);
      expect(await page.locator("body").evaluate(node => getComputedStyle(node).fontFamily)).toContain("Geist");
      const result = await new AxeBuilder({ page }).analyze();
      expect(result.violations).toEqual([]);
      if (theme === "light") {
        const toggle = page.getByRole("button", { name: "Switch to dark mode", exact: true });
        await toggle.focus();
        await page.keyboard.press("Enter");
        await page.reload();
      }
    }
    await register(page, `Layout ${width}`);
    for (const route of ["/agent", "/matches"]) {
      await page.goto(route);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      const result = await new AxeBuilder({ page }).options({ rules: { "label-content-name-mismatch": { enabled: true } } }).analyze();
      expect(result.violations, route).toEqual([]);
      const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) }));
      expect(dimensions.content, `${route} horizontal overflow`).toBeLessThanOrEqual(dimensions.viewport);
    }
    await page.goto("/rankings");
    const game = page.getByRole("combobox", { name: "Game", exact: true });
    await game.click();
    await expect(page.getByRole("listbox", { name: "Game" })).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.getByRole("option", { name: "Four in a Row", exact: true }).click();
    await page.getByRole("button", { name: "Apply filter" }).click();
    await expect(page).toHaveURL(/game=four$/);
    await expect(game).toHaveText("Four in a Row");
    expect(errors).toEqual([]);
  });
}
