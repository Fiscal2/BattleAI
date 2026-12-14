import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

for (const theme of ["dark", "light"] as const) {
  test(`AI practice selection, completed replay and rematch work in ${theme} mode`, async ({ page, context }) => {
    const fixture = await (await page.request.post("/__test/coaching-tools")).json();
    await context.addCookies([{ name: "session", value: fixture.session, url: "http://127.0.0.1:3108" }]);
    await page.addInitScript(theme => localStorage.setItem("battleai-theme", theme), theme);
    await page.setViewportSize({ width: theme === "light" ? 390 : 1280, height: 900 });
    await page.goto("/matches#create-match");
    const modes = page.getByRole("group", { name: "Choose how to play" });
    await modes.locator('input[value="ranked"]').focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(modes.locator('input[value="ai-practice"]')).toBeChecked();
    await expect(modes).toContainText("Gemini 3.8 Flash");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.getByRole("button", { name: "Create match" }).click();
    await expect(page.locator("#connection-status")).toHaveText("Match complete");
    await expect(page.locator(".match-meta")).toContainText("AI practice · Unranked");
    await expect(page.locator("#summary-content")).not.toContainText(/forfeit/i);
    await expect(page.locator(".snapshot").first()).toContainText("Patient coaching fixture");
    await page.getByRole("button", { name: "Previous event" }).click();
    await expect(page.locator("#replay-position")).not.toContainText("Latest position");
    await page.getByRole("button", { name: "Return to latest" }).click();
    const completed = page.url();
    await page.getByRole("button", { name: "Create rematch" }).click();
    await expect(page).not.toHaveURL(completed);
    await expect(page.locator("#connection-status")).toHaveText("Match complete");
    await expect(page.locator(".match-meta")).toContainText("AI practice · Unranked");
  });
}
