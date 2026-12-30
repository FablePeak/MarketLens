import { expect, test } from "@playwright/test";
import { LivingMarket } from "./livingMarket";

// Reported 2026-12-30: the candles of the chart's symbol judged every paper position, so a pick of another
// symbol closed them at their target or stop.
test("a paper position keeps to its own symbol when the chart shows another", async ({ page }) => {
  const market = new LivingMarket(page, Date.parse("2026-12-16T10:02:05Z"));
  await market.open(["EURUSDm", "USDJPYm"]);
  await market.settled();
  const trade = () => page.getByRole("button", { name: "Trade", exact: true }).click();
  const positions = page.getByRole("tab", { name: /^Positions/ });
  const row = page.getByRole("row", { name: /EURUSDM/i }).filter({ has: page.getByTitle("Close 100%") });
  const profit = async () => Number((await row.getByRole("cell").nth(7).innerText()).replace(/[^\d.-]/g, ""));

  // EURUSDm is near 1.08, USDJPYm near 156: far beyond the target.
  await trade();
  await page.getByRole("textbox", { name: "Stop loss", exact: true }).fill("1.05");
  await page.getByRole("textbox", { name: "Take profit", exact: true }).fill("1.2");
  await positions.click();
  await page.keyboard.press("b");
  await expect(positions).toHaveText(/1$/);

  await test.step("its profit goes on while no chart is on the page", async () => {
    await market.advance(60);
    await expect.poll(profit).not.toBe(0);
  });

  await page.getByRole("button", { name: "Chart", exact: true }).click();
  await page.getByRole("listitem", { name: "USDJPYm ·" }).click();
  await expect(page.locator(".chart-hud")).toContainText(/USDJPY/i);
  await market.settled();
  await market.advance(60);
  await trade();
  await expect(positions).toHaveText(/1$/);

  await test.step("it is marked and closed at its own price", async () => {
    const before = await profit();
    await market.advance(120);
    await expect.poll(profit).not.toBe(before);
    expect(Math.abs(await profit())).toBeLessThan(20);
    await row.getByTitle("Close 100%").click();
    await expect(positions).not.toHaveText(/1$/);
    const equity = await page.locator('[aria-label="Account summary"] dd').first().innerText();
    expect(Math.abs(Number(equity.replace(/[^\d.]/g, "")) - 10_000)).toBeLessThan(20);
  });
});
