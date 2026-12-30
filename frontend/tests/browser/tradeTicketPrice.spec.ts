import { expect, test, type Page } from "@playwright/test";
import { LivingMarket } from "./livingMarket";

// Reported 2026-12-30: the Trade page has no chart, so the ticket kept the chart's last price while the market
// went on, and an order in a quiet market was filled at it.
async function ticketFollowsTheMarket(page: Page) {
  const market = new LivingMarket(page, Date.parse("2026-12-16T10:02:05Z"));
  await market.open(["EURUSDm", "USDJPYm"]);
  await market.settled();
  await page.getByRole("button", { name: "Trade", exact: true }).click();

  const ticket = page.locator("[data-order-ticket]");
  const header = ticket.locator("header .tabular").first();
  const number = async (text: Promise<string>) => Number((await text).replace(/[^\d.]/g, ""));
  const bid = () => number(ticket.getByRole("button", { name: /^Sell/ }).innerText());
  const shown = () => number(header.innerText());
  const size = () => number(ticket.locator("dl > div").filter({ hasText: /^Size/ }).locator("dd").innerText());
  await ticket.getByRole("textbox", { name: "Stop loss", exact: true }).fill("1.05");
  const risk = 10_000 * await number(ticket.getByRole("textbox", { name: /^Risk %/ }).inputValue()) / 100;

  const chartPrice = await shown();
  await market.advance(240);
  const quoted = market.price("EURUSDm", market.now / 1000);
  expect(quoted).not.toBe(chartPrice);
  await expect.poll(bid).toBe(quoted);
  expect(await shown()).toBe(quoted);
  expect(Math.abs(await size() / (risk / (quoted - 1.05)) - 1)).toBeLessThan(0.001);

  // No tick for longer than a quote counts as live.
  await market.advance(180, { quotes: false });
  await ticket.getByRole("button", { name: /^Buy/ }).click();
  await page.getByRole("tab", { name: /^Positions/ }).click();
  return quoted.toFixed(5);
}

test("the ticket and its order follow the market without a chart", async ({ page }) => {
  const quoted = await ticketFollowsTheMarket(page);
  const row = page.getByRole("row", { name: /EURUSDM/i }).filter({ has: page.getByTitle("Close 100%") });
  await expect(row).toContainText(quoted);
});

test.describe("on a phone", () => {
  test.use({ deviceScaleFactor: 3, hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("the ticket and its order follow the market without a chart", async ({ page }) => {
    const quoted = await ticketFollowsTheMarket(page);
    await expect(page.locator(".mobile-trade-content")).toContainText(quoted);
  });
});
