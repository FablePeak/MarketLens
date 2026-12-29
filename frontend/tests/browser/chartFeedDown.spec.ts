import { expect, test, type Page } from "@playwright/test";
import type {} from "../../src/components/chart/chartInteractionTestHarness";
import { ownMarket } from "./ownMarket";

// Reported 2026-12-29 on production: FXCM's login server refused connections, so USDCAD stood at "Loading market
// data" for hours. The API still had 900 bars and answered `stale` + `refreshPending` to every read; only an
// explicit refresh said why. A symbol without any bars answered its error at once, which nobody showed either
// when the read had been started ahead (F5, a pick in the watchlist).
const STEP: Record<string, number> = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1H": 3600, "4H": 14400, "1D": 86400, "1W": 604800 };
const LOGIN_FAILED = "Broker login failed: connection refused";
const OUTAGE_BARS = 1_000;

class Feed {
  down = true;
  /** The bridge answers a refresh only when the broker is back. */
  hangs = false;

  constructor(private readonly page: Page) {}

  private window(symbol: string, timeframe: string, limit: number) {
    const step = STEP[timeframe] ?? 900;
    const newest = Math.floor(Date.now() / 1000 / step) * step;
    const last = this.down ? newest - OUTAGE_BARS * step : newest;
    // Nobody had opened AUDUSDm before the feed went down.
    const count = this.down && symbol === "AUDUSDm" ? 0 : limit;
    const candles = Array.from({ length: count }, (_, index) => {
      const time = last - (count - 1 - index) * step;
      const open = Number((1.08 + 0.002 * Math.sin(time / step / 20)).toFixed(5));
      return { time, open, high: open + 0.0004, low: open - 0.0004, close: open + 0.0001, volume: 100 };
    });
    return { candles, last, newest };
  }

  async install() {
    await ownMarket(this.page, ["EURUSDm", "AUDUSDm"]);
    await this.page.route(/\/api\/v1\/mt5\/history\?/, async (route) => {
      const params = new URL(route.request().url()).searchParams;
      const symbol = params.get("symbol")!;
      const timeframe = params.get("timeframe")!;
      const refresh = params.get("refresh") === "true";
      const base = { connected: true, source: "playwright", symbol, timeframe };
      if (params.has("before")) {
        return route.fulfill({ json: { ...base, candles: [], ...(this.down ? { lastError: LOGIN_FAILED } : { hasMore: false }) } });
      }
      while (this.down && this.hangs && refresh) await new Promise((resolve) => setTimeout(resolve, 100));
      const { candles, last, newest } = this.window(symbol, timeframe, Number(params.get("limit")));
      const proof = candles.length ? { freshnessKnown: true, lastBarTime: last, minimumFreshBarTime: newest } : {};
      const state = !this.down ? {}
        : refresh || !candles.length ? { stale: candles.length > 0, lastError: LOGIN_FAILED }
        : { stale: true, refreshPending: true };
      await route.fulfill({ json: { ...base, candles, ...proof, ...state } });
    });
  }
}

const shown = (page: Page) => page.evaluate(() => {
  const chart = window.__chartInteractionTest;
  const bars = chart?.snapshot().candleCount ?? 0;
  return { bars, first: chart?.candleTimeAt(0) ?? null, last: chart?.candleTimeAt(bars - 1) ?? null };
});
const loading = (page: Page) => page.getByText("Loading market data");
const noLiveData = (page: Page) => page.locator("[data-chart-no-live-data]");
const row = (page: Page, symbol: string) => page.getByRole("listitem", { name: `${symbol} ·` });

async function expectOldBars(page: Page) {
  await expect.poll(async () => (await shown(page)).bars, { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(noLiveData(page)).toBeVisible();
  await expect(loading(page)).toHaveCount(0);
}

/** The window of now without a hole behind the outage: 900 bars can not reach back over it. */
async function expectCurrentBars(page: Page) {
  await expect(noLiveData(page)).toHaveCount(0, { timeout: 20_000 });
  const { first, last } = await shown(page);
  expect(Date.now() / 1000 - last!).toBeLessThan(2 * 86_400);
  expect(await page.evaluate((from) => {
    const chart = window.__chartInteractionTest!;
    const steps = Array.from({ length: chart.snapshot().candleCount - 1 }, (_, index) =>
      chart.candleTimeAt(index + 1)! - chart.candleTimeAt(index)!);
    return from !== null && Math.max(...steps) === Math.min(...steps);
  }, first)).toBe(true);
}

test("feed down: the chart shows the bars the server has, says so, and goes on when the feed is back", async ({ page }) => {
  const feed = new Feed(page);
  await feed.install();
  await page.goto("/");
  await expectOldBars(page);
  feed.down = false;
  await expectCurrentBars(page);

  await test.step("the feed goes down under an open chart", async () => {
    feed.down = true;
    await expect(noLiveData(page)).toBeVisible({ timeout: 40_000 });
    feed.down = false;
    await expectCurrentBars(page);
  });
});

test("feed down: a reload and picks in the watchlist, whose reads start ahead", async ({ page }) => {
  const feed = new Feed(page);
  await feed.install();
  await page.goto("/");
  await expectOldBars(page);
  await page.reload();
  await expectOldBars(page);

  // No bar at all: the chart is empty and says why.
  await row(page, "AUDUSDm").click();
  const notice = page.locator("[data-chart-data-error]");
  await expect(notice).toContainText(LOGIN_FAILED, { timeout: 15_000 });
  await expect(loading(page)).toHaveCount(0);

  await row(page, "EURUSDm").click();
  await expect(notice).toHaveCount(0);
  await expectOldBars(page);

  feed.down = false;
  await expectCurrentBars(page);
  await row(page, "AUDUSDm").click();
  await expect.poll(async () => (await shown(page)).bars, { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(notice).toHaveCount(0);
});

test("a feed that does not answer at all shows its last bars too", async ({ page }) => {
  const feed = new Feed(page);
  feed.hangs = true;
  await feed.install();
  await page.goto("/");
  await expectOldBars(page);
  feed.down = false;
  await expectCurrentBars(page);
});
