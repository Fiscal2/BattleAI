import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { chooseOption } from "./select-helpers.js";

test("ranking menu supports keyboard exploration, cancellation, typeahead and form submission", async ({ page, browserName }) => {
  await page.goto("/rankings");
  const control = page.getByRole("combobox", { name: "Game", exact: true });
  const menu = page.getByRole("listbox", { name: "Game", exact: true });
  await control.focus();
  await control.press("ArrowDown");
  await expect(menu).toBeVisible();
  await expect(control).toBeFocused();
  await control.press("End");
  await expect(page.getByRole("option", { name: "Fleet", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#ranking-game")).toHaveValue("all");
  await control.press("Escape");
  await expect(menu).toBeHidden();
  await expect(control).toHaveText("All games");
  await control.press("Space");
  await control.press("ArrowDown");
  await control.press("ArrowDown");
  await control.press("Enter");
  await expect(control).toHaveText("Four in a Row");
  await control.press("c");
  await expect(page.getByRole("option", { name: "Checkers", exact: true })).toHaveAttribute("aria-selected", "true");
  // macOS WebKit uses Option-Tab to include buttons in default keyboard navigation.
  await control.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
  await expect(page.getByRole("button", { name: "Apply filter" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/game=checkers$/);
  await expect(page.getByRole("heading", { name: "No finished matches yet" })).toBeVisible();
  await control.press("Home");
  await control.press("Enter");
  await expect(control).toHaveText("All games");
  await control.press("f");
  await expect(page.getByRole("option", { name: "Four in a Row", exact: true })).toHaveAttribute("aria-selected", "true");
  await control.press("f");
  await expect(page.getByRole("option", { name: "Fleet", exact: true })).toHaveAttribute("aria-selected", "true");
  await control.press("Escape");
  await control.blur();
  await control.click();
  await expect(control).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await control.click();
  await page.getByRole("heading", { name: "Rankings", exact: true }).click();
  await expect(menu).toBeHidden();
  await expect(control).toHaveText("All games");
  await chooseOption(page, "Game", "Fleet");
  await page.getByRole("button", { name: "Apply filter" }).click();
  await expect(page).toHaveURL(/game=fleet$/);
  await expect(page.locator(".rankings-table tbody tr")).toHaveCount(50);
});

for (const theme of ["dark", "light"] as const) {
  test(`open menus use the ${theme} theme, fit small viewports and pass axe`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    const { ids } = await (await page.request.get("/__test/fixtures")).json();
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 752 });
      for (const [path, name] of [["/rankings", "Game"], [`/matches/${ids.tic}`, "Playback speed"]]) {
        await page.goto(path!);
        const control = page.getByRole("combobox", { name, exact: true });
        await control.click();
        const menu = page.getByRole("listbox", { name, exact: true });
        await expect(menu).toBeVisible();
        await expect(menu).toHaveCSS("background-color", theme === "dark" ? "rgb(10, 10, 10)" : "rgb(250, 250, 249)");
        const box = (await menu.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(8);
        expect(box.x + box.width).toBeLessThanOrEqual(width - 8);
        expect(box.y).toBeGreaterThanOrEqual(8);
        expect(box.y + box.height).toBeLessThanOrEqual(744);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
        await page.screenshot({ path: info.outputPath(`${name}-${width}-${theme}.png`) });
        await control.press("Escape");
      }
    }
  });
}

test("menu opens above the pill near the viewport bottom and keeps options visible", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 752 });
  await page.goto("/rankings?game=fleet");
  const control = page.getByRole("combobox", { name: "Game", exact: true });
  await control.scrollIntoViewIfNeeded();
  // Exercise the actual page at a shallow viewport, where the list must flip upward.
  await page.setViewportSize({ width: 390, height: 340 });
  await control.focus();
  await control.press("End");
  const menu = page.getByRole("listbox", { name: "Game", exact: true });
  const box = (await menu.boundingBox())!;
  const pill = (await control.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(pill.y - 7);
  await expect(page.getByRole("option", { name: "Fleet", exact: true })).toBeInViewport();
  await control.press("Enter");
  await expect(control).toHaveText("Fleet");
});

test("touch selection updates the filter without dismissing before the tap completes", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    await page.goto("http://127.0.0.1:3108/rankings");
    const control = page.getByRole("combobox", { name: "Game", exact: true });
    await control.tap();
    await page.getByRole("option", { name: "Fleet", exact: true }).tap();
    await expect(control).toHaveText("Fleet");
    await expect(control).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "Apply filter" }).tap();
    await expect(page).toHaveURL(/game=fleet$/);
  } finally { await context.close(); }
});

for (const fallback of ["no JavaScript", "failed enhancement asset"] as const) {
  test(`ranking native fallback works with ${fallback}`, async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: fallback !== "no JavaScript" });
    try {
      const page = await context.newPage();
      if (fallback === "failed enhancement asset") await page.route("**/select.js", route => route.abort());
      await page.goto("http://127.0.0.1:3108/rankings");
      const control = page.getByRole("combobox", { name: "Game", exact: true });
      await expect(control).toHaveJSProperty("tagName", "SELECT");
      await control.selectOption("four");
      await page.getByRole("button", { name: "Apply filter" }).click();
      await expect(page).toHaveURL(/game=four$/);
      await expect(page.locator(".rankings-table tbody tr")).toHaveCount(2);
      if (fallback === "failed enhancement asset") {
        const { ids } = await (await page.request.get("http://127.0.0.1:3108/__test/fixtures")).json();
        await page.goto(`http://127.0.0.1:3108/matches/${ids.tic}`);
        await page.getByRole("combobox", { name: "Playback speed" }).selectOption("2");
        await page.getByRole("button", { name: "Play", exact: true }).click();
        await expect(page.locator("#replay-position")).toHaveText("Before the match");
        await expect(page.locator("#replay-position")).toHaveText("Position after #8", { timeout: 10_000 });
      }
    } finally { await context.close(); }
  });
}
