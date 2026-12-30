import { expect, type Page, type WebSocketRoute } from "@playwright/test";
import type {} from "../../src/components/chart/chartInteractionTestHarness";
import { fulfillIndicatorRuntimeCompute } from "./indicatorRuntimeRoute";
import { ownMarket } from "./ownMarket";

const STEP: Record<string, number> = {
  "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1H": 3600, "2H": 7200, "4H": 14400,
  "1D": 86400, "1W": 604800, "1M": 2592000,
};
const TICK_SECONDS = 10;
const LINE = { inputs: [], styles: [], requiresHistoryContext: false, sourceAvailable: false };

/** What the chart showed in one animation frame. */
export interface ShownFrame {
  at: number;
  /** Symbol, interval and OHLC of the legend. */
  legend: string;
  /** Right edge of the view. */
  to: number | null;
  bars: number;
  lastBar: number | null;
  /** Value of the indicator pane's legend: the middle of the newest bar it was computed for. */
  plot: string;
}

/**
 * A market that goes on: bars, quotes and plots all follow `now`, which only the spec moves. The rates of the
 * server have a little more range than the ticks (the stream misses some), as those of MT5 do.
 */
export class LivingMarket {
  /** Requests for the newest bars, as "EURUSD 5m". */
  readonly reads: string[] = [];
  latencyMs = 150;
  plotLatencyMs = 150;
  private readonly sockets = new Set<WebSocketRoute>();
  private symbols: readonly string[] = [];
  private tickedUntil: number;
  private lastRequestAt = Date.now();
  /** The market's time at the last read of bars. */
  private readFor = 0;

  constructor(readonly page: Page, public now: number) {
    this.tickedUntil = now;
  }

  /** The bid at that second. */
  price(symbol: string, seconds: number) {
    const base = symbol.startsWith("GBP") ? 1.27 : symbol.startsWith("USDJPY") ? 156 : 1.08;
    return Number((base + 0.002 * Math.sin(seconds / 5000) + 0.0006 * Math.sin(seconds / 330) + 0.0002 * Math.sin(seconds / 47)).toFixed(5));
  }

  private bars(symbol: string, timeframe: string, limit: number) {
    const step = STEP[timeframe];
    const nowSec = Math.floor(this.now / 1000);
    const newest = Math.floor(nowSec / step) * step;
    const sample = Math.max(TICK_SECONDS, step / 30);
    return Array.from({ length: limit }, (_, index) => {
      const time = newest - (limit - 1 - index) * step;
      const prices: number[] = [];
      for (let at = time; at < Math.min(time + step, nowSec + 1); at += sample) prices.push(this.price(symbol, at));
      return {
        time, open: prices[0], close: prices.at(-1)!, volume: prices.length * 3,
        high: Number((Math.max(...prices) + 0.00004).toFixed(5)), low: Number((Math.min(...prices) - 0.00004).toFixed(5)),
      };
    });
  }

  async install(symbols: readonly string[]) {
    const { page } = this;
    this.symbols = symbols;
    await ownMarket(page, symbols);
    await page.clock.setFixedTime(this.now);
    await page.route(/\/api\/v1\/mt5\/history\?/, async (route) => {
      const params = new URL(route.request().url()).searchParams;
      const symbol = params.get("symbol")!;
      const timeframe = params.get("timeframe")!;
      if (params.has("before")) {
        return route.fulfill({ json: { connected: true, source: "playwright", candles: [], hasMore: false } });
      }
      this.lastRequestAt = Date.now();
      this.readFor = this.now;
      this.reads.push(`${symbol} ${timeframe}`);
      const candles = this.bars(symbol, timeframe, Number(params.get("limit")));
      const lastBarTime = candles.at(-1)!.time;
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
      await route.fulfill({ json: {
        connected: true, source: "playwright", symbol, timeframe, candles,
        freshnessKnown: true, lastBarTime, minimumFreshBarTime: lastBarTime,
      } }).catch(() => undefined);
    });
    await page.routeWebSocket(/\/api\/v1\/mt5\/stream/, (socket) => {
      this.sockets.add(socket);
      socket.onClose(() => this.sockets.delete(socket));
      socket.onMessage(() => socket.send(JSON.stringify({
        type: "snapshot", connected: true, ticks: symbols.map((symbol) => this.tick(symbol, this.now / 1000)),
      })));
    });
    await page.route("**/api/v1/indicator-runtime/**", async (route) => {
      if (route.request().url().endsWith("/catalog")) {
        return route.fulfill({ json: { errors: [], indicators: [
          { ...LINE, type: "fixture-line", name: "Fixture line", shortTitle: "Line", overlay: true },
          { ...LINE, type: "fixture-pane", name: "Fixture pane", shortTitle: "Pane", overlay: false },
        ] } });
      }
      this.lastRequestAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, this.plotLatencyMs));
      await fulfillIndicatorRuntimeCompute(route, ({ indicatorId, candles = [] }) => ({
        errors: [],
        result: { id: indicatorId, series: [{
          key: "line", type: "line", color: "#818cf8",
          data: candles.map(({ time, high, low }) => ({ time, value: (high + low) / 2 })),
        }] },
      })).catch(() => undefined);
    });
  }

  private tick(symbol: string, seconds: number) {
    const bid = this.price(symbol, seconds);
    return { symbol, bid, ask: bid + 0.00001, timestamp: seconds, time_msc: seconds * 1000, received_at: this.now };
  }

  /** Lets time pass; `quotes: false` when the page gets none (a frozen tab). They wait for `sendMissedTicks`. */
  async advance(seconds: number, { quotes = true } = {}) {
    this.now += seconds * 1000;
    await this.page.clock.setFixedTime(this.now);
    if (quotes) await this.sendMissedTicks();
  }

  /** One message for each tick since the last one sent. */
  async sendMissedTicks() {
    for (let at = this.tickedUntil + TICK_SECONDS * 1000; at <= this.now; at += TICK_SECONDS * 1000) {
      for (const socket of this.sockets) {
        for (const symbol of this.symbols) {
          socket.send(JSON.stringify({ type: "tick", tick: this.tick(symbol, at / 1000) }));
        }
      }
      this.tickedUntil = at;
    }
  }

  async setHidden(hidden: boolean) {
    await this.page.evaluate((value) => {
      Object.defineProperties(document, {
        hidden: { configurable: true, value },
        visibilityState: { configurable: true, value: value ? "hidden" : "visible" },
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  }

  /** Records what each frame shows while `act` runs and for `ms` after it; frames that look the same count once. */
  async watch(act: () => Promise<unknown>, ms = 1_800): Promise<ShownFrame[]> {
    await this.page.evaluate(() => {
      const frames: ShownFrame[] = [];
      const started = performance.now();
      const look = () => {
        const shown = window.__chartInteractionTest?.snapshot();
        const bars = shown?.paneSeriesPointCounts[0]?.[0] ?? 0;
        const text = (selector: string) => document.querySelector(selector)?.textContent ?? "";
        const frame = {
          at: Math.round(performance.now() - started),
          legend: text(".chart-hud"),
          to: shown?.actualLogicalRange ? Math.round(shown.actualLogicalRange.to * 100) / 100 : null,
          bars,
          lastBar: window.__chartInteractionTest?.candleTimeAt(bars - 1) ?? null,
          plot: text("[data-indicator-pane-legend] [data-indicator-status-value]"),
        };
        const last = frames.at(-1);
        if (!last || JSON.stringify({ ...last, at: 0 }) !== JSON.stringify({ ...frame, at: 0 })) frames.push(frame);
        handle = requestAnimationFrame(look);
      };
      let handle = requestAnimationFrame(look);
      (window as unknown as { __stopWatch: () => ShownFrame[] }).__stopWatch = () => {
        cancelAnimationFrame(handle);
        return frames;
      };
    });
    await act();
    await this.page.waitForTimeout(ms);
    return this.page.evaluate(() => (window as unknown as { __stopWatch: () => ShownFrame[] }).__stopWatch());
  }

  async addIndicator(name: string) {
    await this.page.getByRole("button", { name: "Indicators", exact: true }).click();
    await this.page.getByRole("button", { name, exact: true }).click();
  }

  async open(symbols: readonly string[]) {
    await this.install(symbols);
    await this.page.goto("/");
    await expect(this.page.getByTestId("current-price-marker")).toBeVisible({ timeout: 60_000 });
  }

  /** The chart has its bars of now (its own poll comes every 3 s), its plots and everything read ahead. */
  async settled() {
    await expect.poll(() => this.readFor, { timeout: 30_000 }).toBe(this.now);
    await expect.poll(() => Date.now() - this.lastRequestAt, { timeout: 30_000 }).toBeGreaterThan(2_000);
  }
}
