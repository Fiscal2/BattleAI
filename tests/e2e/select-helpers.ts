import { expect, type Page } from "@playwright/test";

export async function chooseOption(page: Page, name: string, option: string) {
  const control = page.getByRole("combobox", { name, exact: true });
  await control.click();
  await page.getByRole("option", { name: option, exact: true }).click();
  await expect(control).toHaveText(option);
  await expect(control).toHaveAttribute("aria-expanded", "false");
}
