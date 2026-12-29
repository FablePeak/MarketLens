import { expect, test, type Page } from "@playwright/test";
import { LivingMarket, type ShownFrame } from "./livingMarket";

// Reported 2026-12-29, measured on production: a tab that was hidden for five minutes redrew its chart three
// times when it came back, and a pick of an interval or symbol seen before 5 to 15 times (old bars, then the
// missing ones without their plot, then the plot).
const START = Date.parse("2026-12-16T10:02:05Z");
const FIVE_MINUTES = 300;

async function openChart(page: Page) {
  const market = new LivingMarket(page, START);
  await market.open(["EURUSDm", "AUDUSDm"]);
  await market.addIndicator("Fixture pane");
  await page.keyboard.press("Escape");
  await pickInterval(page, "1m");
  await expect(page.locator(".chart-hud").getByText("1", { exact: true })).toBeVisible();
  await market.settled();
  return market;
}

const pickInterval = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).first().click();

async function pass(market: LivingMarket, seconds: number) {
  for (let passed = 0; passed < seconds; passed += 10) await market.advance(10);
}

/** The old picture, then the new one whole: its newest bar as the server has it, and the plot of that bar. */
function expectOneStep(frames: ShownFrame[], market: LivingMarket, step: number) {
  expect(frames.length, JSON.stringify(frames, null, 1)).toBeLessThanOrEqual(2);
  const shown = frames.at(-1)!;
  expect(shown.lastBar).toBe(Math.floor(market.now / 1000 / step) * step);
  const [, high, low] = shown.legend.match(/H([\d.]+)L([\d.]+)/)!.map(Number);
  expect(high).toBeGreaterThan(low);
  expect(Math.abs(Number(shown.plot) - (high + low) / 2)).toBeLessThan(0.0001);
}

test("a tab that comes back draws the missed bars and their plots in one step", async ({ page }) => {
  const market = await openChart(page);
  await market.setHidden(true);
  await pass(market, FIVE_MINUTES);
  expectOneStep(await market.watch(() => market.setHidden(false)), market, 60);

  await test.step("a frozen tab gets its quotes only now", async () => {
    await market.setHidden(true);
    await market.advance(FIVE_MINUTES, { quotes: false });
    expectOneStep(await market.watch(async () => {
      await market.setHidden(false);
      await market.sendMissedTicks();
    }), market, 60);
  });
});

test("a hidden chart follows the market, so nothing changes when it is seen again", async ({ page }) => {
  const market = await openChart(page);
  await market.advance(50);
  await market.settled();
  await market.setHidden(true);
  // The next bar opens; the chart redraws itself seconds later.
  await market.advance(10);
  await expect.poll(() => page.evaluate(() => window.__chartInteractionTest!.snapshot().candleCount), { timeout: 15_000 })
    .toBe(901);
  const frames = await market.watch(() => market.setHidden(false));
  expect(frames.length, JSON.stringify(frames, null, 1)).toBe(1);
  expectOneStep(frames, market, 60);
});

test("a pick of an interval or symbol seen minutes ago changes the chart once", async ({ page }) => {
  const market = await openChart(page);
  await pass(market, FIVE_MINUTES);
  await market.settled();
  expectOneStep(await market.watch(() => pickInterval(page, "5m")), market, 300);
  expectOneStep(await market.watch(() => pickInterval(page, "1m")), market, 60);

  const row = (symbol: string) => page.getByRole("listitem", { name: `${symbol} ·` });
  await row("AUDUSDm").click();
  await expect(page.locator(".chart-hud")).toContainText("AUDUSD");
  await market.settled();
  await pass(market, FIVE_MINUTES);
  await market.settled();
  expectOneStep(await market.watch(() => row("EURUSDm").click()), market, 60);
  expectOneStep(await market.watch(() => row("AUDUSDm").click()), market, 60);
});
