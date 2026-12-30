import { expect, test } from "@playwright/test";
import { LivingMarket } from "./livingMarket";

const CATALOG = {
  shortcuts: [{ id: "1D", timeframe: "1m", tooltip: "1 day in 1 minute intervals" }],
  goTo: { hotkey: { label: "Alt+G", key: "g", altKey: true }, specificTimeTimeframes: ["1m"] },
};

// Seen once on 2026-12-30: an answer without `goTo` took the whole page down.
for (const [name, answer, ranges] of [["not one", {}, 0], ["complete", CATALOG, 1]] as const) {
  test(`the chart works when the time navigation catalog is ${name}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/time-navigation/shortcuts", (route) => route.fulfill({ json: answer }));
    const answered = page.waitForResponse("**/time-navigation/shortcuts");
    await new LivingMarket(page, Date.parse("2026-12-16T10:02:05Z")).open(["EURUSDm"]);
    await answered;
    await expect(page.locator('[data-name^="date-range-tab-"]')).toHaveCount(ranges);
    await page.locator('[data-name="go-to-date"]').click();
    await expect(page.getByRole("dialog", { name: "Go to" })).toBeVisible();
    expect(errors).toEqual([]);
  });
}
