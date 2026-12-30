import { expect, test } from "@playwright/test";
import { LivingMarket } from "./livingMarket";

// Reported 2026-12-31: the high and low of the chart's running bar also judged an order placed later in that bar.
test("a paper position is not stopped by the low its bar made before the entry", async ({ page }) => {
  // The 15m bar goes to 1.0812 in its first two minutes and is above 1.082 from 08:08 on; 1.0815 comes again at 08:26.
  const market = new LivingMarket(page, Date.parse("2026-12-16T08:00:35Z"));
  await market.open(["EURUSDm"]);
  await market.settled();
  const show = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const positions = page.getByRole("tab", { name: /^Positions/ });

  await show("Trade");
  await market.advance(9 * 60 + 30);
  await page.getByRole("textbox", { name: "Stop loss", exact: true }).fill("1.0815");
  await positions.click();
  await page.keyboard.press("b");
  await expect(positions).toHaveText(/1$/);

  await test.step("nor when the chart comes back with its stored bar and then reads the low", async () => {
    await show("Chart");
    await market.settled();
    await market.advance(60);
    await market.settled();
    await show("Trade");
    await expect(positions).toHaveText(/1$/);
  });

  await test.step("the same price after the entry stops it", async () => {
    await show("Chart");
    await market.settled();
    await market.advance(15 * 60);
    await show("Trade");
    await expect(positions).not.toHaveText(/1$/);
    await expect(page.locator('[aria-label="Account summary"] dd').first()).toContainText("9,900");
  });
});
