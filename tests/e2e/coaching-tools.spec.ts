import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

const base = "http://127.0.0.1:3108";
const games = ["tictactoe", "four", "checkers", "fleet"] as const;
let originalVersionId: number;

test.beforeEach(async ({ page, context }) => {
  const response = await page.request.post("/__test/coaching-tools");
  expect(response.ok()).toBe(true);
  const fixture = await response.json();
  originalVersionId = fixture.versionId;
  await context.addCookies([{ name: "session", value: fixture.session, url: base }]);
});

async function tabTo(page: Page, target: Locator) {
  for (let index = 0; index < 80; index++) {
    if (await target.evaluate(node => node === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}
async function keyboardActivate(page: Page, target: Locator) {
  await tabTo(page, target);
  await page.keyboard.press("Enter");
}
async function completedPractice(page: Page, gameId: string) {
  const response = await page.request.post("/matches", { form: { gameId, mode: "practice" }, maxRedirects: 0 });
  expect(response.status()).toBe(303);
  const path = response.headers().location;
  await page.goto(path);
  await expect(page.getByRole("heading", { name: "Final match summary" })).toBeVisible();
  await expect(page.locator("#connection-status")).toHaveText("Match complete");
  await expect(page.locator("#summary-content")).not.toContainText(/forfeit/i);
  return path;
}

test("keyboard loads an unsaved preset, customizes and saves it, then restores immutable history", async ({ page }) => {
  await page.goto("/agent");
  const presets = page.getByRole("group", { name: "Agent preset", exact: true });
  const ticPreset = presets.locator('input[type="radio"][name="preset"][value="tictactoe"]');
  const fourPreset = presets.locator('input[type="radio"][name="preset"][value="four"]');
  await expect(ticPreset).toBeChecked();
  await tabTo(page, ticPreset);
  await expect(ticPreset).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(fourPreset).toBeChecked();
  await expect(fourPreset).toBeFocused();
  await keyboardActivate(page, page.getByRole("button", { name: "Load preset", exact: true }));
  await expect(page).toHaveURL(/\/agent\?preset=four$/);
  await expect(fourPreset).toBeChecked();
  await expect(page.getByRole("status")).toContainText("loaded into a draft");
  const playbook = await page.getByRole("textbox", { name: "Playbook", exact: true }).inputValue();
  expect(playbook).not.toBe("Check legal moves");
  await keyboardActivate(page, page.getByRole("link", { name: "Version history", exact: true }));
  await expect(page.locator("tbody tr")).toHaveCount(2); // initial empty revision + fixture save
  await page.goto("/agent");
  await expect(page.getByRole("textbox", { name: "Playbook", exact: true })).toHaveValue("Check legal moves");
  await tabTo(page, ticPreset);
  await page.keyboard.press("ArrowDown");
  await expect(fourPreset).toBeChecked();
  await keyboardActivate(page, page.getByRole("button", { name: "Load preset", exact: true }));
  const persona = page.getByRole("textbox", { name: "Persona", exact: true });
  await tabTo(page, persona);
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText("Keyboard coach <precise> & patient");
  await keyboardActivate(page, page.getByRole("button", { name: "Save agent", exact: true }));
  await expect(page.getByRole("status")).toHaveText("Agent saved.");
  await page.reload();
  await expect(persona).toHaveValue("Keyboard coach <precise> & patient");
  const path = await completedPractice(page, "four");
  await expect(page.locator(".snapshot").first()).toContainText("Keyboard coach <precise> & patient");
  await page.goto("/agent");
  await keyboardActivate(page, page.getByRole("link", { name: "Version history", exact: true }));
  await expect(page.locator("tbody tr")).toHaveCount(3);
  const versionRow = page.locator("tbody tr").first();
  await expect(versionRow.locator("td").nth(1)).toHaveText("0"); // Ranked played
  await expect(versionRow.locator("td").nth(3)).toHaveText("1"); // Practice played
  const playedVersion = await versionRow.getByRole("link").getAttribute("href");
  await keyboardActivate(page, page.locator(`a[href="/agent/versions/${originalVersionId}"]`));
  await expect(page.getByRole("region", { name: "Saved instructions" })).toContainText("Patient coaching fixture");
  await keyboardActivate(page, page.getByRole("button", { name: "Restore this version", exact: true }));
  await expect(page).toHaveURL(/\/agent\?saved=1$/);
  await expect(persona).toHaveValue("Patient coaching fixture");
  await page.goto("/agent/history");
  await expect(page.locator("tbody tr")).toHaveCount(4);
  expect(await page.locator("tbody tr").first().getByRole("link").getAttribute("href")).not.toBe(`/agent/versions/${originalVersionId}`);
  await page.goto(playedVersion!);
  await expect(page.getByRole("region", { name: "Saved instructions" })).toContainText("Keyboard coach <precise> & patient");
  await page.goto(path);
  await expect(page.locator(".snapshot").first()).toContainText("Keyboard coach <precise> & patient");
});

test.describe("presets without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("loads a selected radio into an unsaved draft, then explicitly saves edited fields", async ({ page }) => {
    await page.goto("/agent");
    const presets = page.getByRole("group", { name: "Agent preset", exact: true });
    await expect(presets.getByRole("radio")).toHaveCount(4);
    const fleet = presets.locator('input[type="radio"][name="preset"][value="fleet"]');
    await expect(fleet).toHaveAccessibleName("Fleet · Hunt and follow");
    await fleet.check();
    await expect(fleet).toBeChecked();
    await page.getByRole("button", { name: "Load preset", exact: true }).click();
    await expect(page).toHaveURL(/\/agent\?preset=fleet$/);
    await expect(fleet).toBeChecked();
    await expect(page.getByRole("status")).toContainText("loaded into a draft");
    const persona = page.getByRole("textbox", { name: "Persona", exact: true });
    const playbook = page.getByRole("textbox", { name: "Playbook", exact: true });
    const context = page.getByRole("textbox", { name: "Context", exact: true });
    await expect(persona).toHaveValue(/revealed information about enemy ships/);
    await expect(playbook).toHaveValue(/Fleet: place ships of lengths 5, 4, 3, 3 and 2/);
    await expect(context).toHaveValue(/visible shot history/);
    const draft = { persona: await persona.inputValue(), playbook: await playbook.inputValue(), context: await context.inputValue() };
    await page.reload();
    await expect(fleet).toBeChecked();
    await expect(persona).toHaveValue(draft.persona);
    await expect(playbook).toHaveValue(draft.playbook);
    await expect(context).toHaveValue(draft.context);

    await page.getByRole("link", { name: "Version history", exact: true }).click();
    await expect(page.locator("tbody tr")).toHaveCount(2);
    await page.goto("/agent");
    await expect(playbook).toHaveValue("Check legal moves");
    await fleet.check();
    await page.getByRole("button", { name: "Load preset", exact: true }).click();
    await expect(fleet).toBeChecked();
    const edited = `${draft.playbook}\nMy next match: review each revealed hit.`;
    await playbook.fill(edited);
    await page.getByRole("button", { name: "Save agent", exact: true }).click();
    await expect(page).toHaveURL(/\/agent\?saved=1$/);
    await expect(page.getByRole("status")).toHaveText("Agent saved.");
    await page.reload();
    await expect(persona).toHaveValue(draft.persona);
    await expect(playbook).toHaveValue(edited);
    await expect(context).toHaveValue(draft.context);
    await page.getByRole("link", { name: "Version history", exact: true }).click();
    await expect(page.locator("tbody tr")).toHaveCount(3);
  });
});

for (const game of games) {
  test(`${game} preset and practice form complete a local match, notes and practice rematch`, async ({ page }) => {
    await page.goto("/agent");
    const presets = page.getByRole("group", { name: "Agent preset", exact: true });
    const preset = presets.locator(`input[type="radio"][name="preset"][value="${game}"]`);
    await preset.check();
    await expect(preset).toBeChecked();
    await page.getByRole("button", { name: "Load preset", exact: true }).click();
    await expect(preset).toBeChecked();
    await expect(page.getByRole("status")).toContainText("loaded into a draft");
    const playbook = page.getByRole("textbox", { name: "Playbook", exact: true });
    const value = await playbook.inputValue();
    expect(value.length).toBeGreaterThan(0);
    await playbook.fill(`${value}\nMy next match: use only legal actions.`);
    await page.getByRole("button", { name: "Save agent", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Agent saved.");
    await page.goto("/matches");
    const gameRadio = page.locator(`input[name="gameId"][value="${game}"]`);
    await page.locator("label.game-option").filter({ has: gameRadio }).click();
    await expect(gameRadio).toBeChecked();
    await page.getByRole("radio", { name: /^Practice opponent/ }).check();
    await page.getByRole("button", { name: "Create match" }).click();
    await expect(page).toHaveURL(/\/matches\/[^/?]+$/);
    const path = new URL(page.url()).pathname;
    await expect(page.getByRole("heading", { name: "Final match summary" })).toBeVisible();
    await expect(page.locator("#connection-status")).toHaveText("Match complete");
    await expect(page.locator("#summary-content")).not.toContainText(/forfeit/i);
    await expect(page.locator(".match-meta")).toContainText("AI practice · Unranked");
    await expect(page.locator(".snapshot").first()).toContainText("My next match: use only legal actions.");
    await page.getByRole("link", { name: "Coaching notes", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Coaching notes", exact: true })).toBeVisible();
    await expect(page.getByRole("main")).toContainText("No instructions are changed automatically");
    const link = page.getByRole("link", { name: /^View event #/ }).last();
    const href = await link.getAttribute("href");
    const seq = new URL(href!, base).searchParams.get("seq")!;
    await link.click();
    await expect(page).toHaveURL(`${base}${href}`);
    await expect(page.locator("#replay-seek")).toHaveValue(seq);
    await expect(page.locator("#replay-position")).toContainText(`#${seq}`);
    await page.reload();
    await expect(page.locator("#replay-seek")).toHaveValue(seq);
    await page.getByRole("link", { name: "Coaching notes", exact: true }).click();
    await page.getByRole("link", { name: "Edit agent", exact: true }).click();
    await expect(playbook).toHaveValue(`${value}\nMy next match: use only legal actions.`);
    await page.goto("/agent/history");
    await expect(page.locator("tbody tr")).toHaveCount(3); // Viewing notes never saves.
    await page.goto(path);
    await page.getByRole("button", { name: "Create rematch", exact: true }).click();
    await expect(page).not.toHaveURL(`${base}${path}`);
    await expect(page.locator(".match-meta")).toContainText("AI practice · Unranked");
    await expect(page.locator("#connection-status")).toHaveText("Match complete");
    await expect(page.locator("#summary-content")).not.toContainText(/forfeit/i);
    await page.goto("/rankings");
    await expect(page.getByRole("main")).not.toContainText("Coaching fixture");
  });
}

test("coaching observation deep links select a historical action and malformed sequences stay at latest", async ({ page }) => {
  // First-legal Tic play against the tactical baseline produces a cited mistake.
  const path = await completedPractice(page, "tictactoe");
  const latest = await page.locator("#replay-seek").getAttribute("max");
  await page.getByRole("link", { name: "Coaching notes", exact: true }).click();
  const observation = page.locator(".coaching-notes li").filter({ has: page.getByRole("heading", { name: /Immediate win/ }) }).first();
  await expect(observation).toBeVisible();
  const link = observation.getByRole("link", { name: /^View event #/ });
  const href = await link.getAttribute("href");
  const seq = new URL(href!, base).searchParams.get("seq")!;
  expect(Number(seq)).toBeLessThan(Number(latest));
  await keyboardActivate(page, link);
  await expect(page.locator("#replay-seek")).toHaveValue(seq);
  await expect(page.locator("#replay-position")).toHaveText(`Position after #${seq}`);
  await expect(page.locator(`.event-item[data-seq="${seq}"]`)).toBeVisible();
  await page.reload();
  await expect(page.locator("#replay-seek")).toHaveValue(seq);
  for (const invalid of ["-1", "1.5", "bogus", "9007199254740992", "999999"]) {
    await page.goto(`${path}?seq=${invalid}#replay-controls`);
    await expect(page.locator("#replay-seek")).toHaveValue(latest!);
    await expect(page.locator("#connection-status")).toHaveText("Match complete");
  }
});

test("history pagination retains versions across the twenty-row boundary", async ({ page }) => {
  for (let index = 0; index < 22; index++) {
    const response = await page.request.post("/agent", { form: { persona: `Revision ${index}`, playbook: "", context: "coaching-tools-fixture" }, maxRedirects: 0 });
    expect(response.status()).toBe(303);
  }
  await page.goto("/agent/history");
  await expect(page.locator("tbody tr")).toHaveCount(20);
  await expect(page.locator("tbody tr").first()).toContainText("Version 24");
  const first = await page.locator("tbody a").evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
  await keyboardActivate(page, page.getByRole("link", { name: "Next", exact: true }));
  await expect(page.locator("tbody tr")).toHaveCount(4);
  await expect(page.locator("tbody tr").first()).toContainText("Version 4");
  const second = await page.locator("tbody a").evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
  expect(new Set([...first, ...second]).size).toBe(24);
  await keyboardActivate(page, page.getByRole("link", { name: "Previous", exact: true }));
  await expect(page.locator("tbody tr")).toHaveCount(20);
});

for (const theme of ["light", "dark"] as const) {
  for (const width of [1440, 390]) {
    test(`coaching pages pass axe in ${theme} at ${width}px`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.setViewportSize({ width, height: 1000 });
      await page.addInitScript(value => localStorage.setItem("battleai-theme", value), theme);
      const path = await completedPractice(page, "tictactoe");
      for (const route of ["/agent?preset=fleet", "/agent/history", `/agent/versions/${originalVersionId}`, `${path}/coaching`]) {
        await page.goto(route);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await page.evaluate(() => document.fonts.ready);
        const result = await new AxeBuilder({ page }).options({ rules: { "label-content-name-mismatch": { enabled: true } } }).analyze();
        expect(result.violations, `${theme} ${width}px ${route}: ${JSON.stringify(result.violations)}`).toEqual([]);
        const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) }));
        expect(dimensions.content, `${route} viewport overflow`).toBeLessThanOrEqual(dimensions.viewport);
      }
    });
  }
}
