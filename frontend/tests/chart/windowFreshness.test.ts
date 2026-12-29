import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { MarketCandle } from "../../src/types";

type ResolveFilename = (request: string, parent: unknown, isMain: boolean, options?: unknown) => string;
const moduleLoader = Module as unknown as { _resolveFilename: ResolveFilename };
const originalResolveFilename = moduleLoader._resolveFilename.bind(Module);
moduleLoader._resolveFilename = (request, parent, isMain, options) =>
  originalResolveFilename(
    request.startsWith("@/") ? path.resolve(__dirname, "../../src", request.slice(2)) : request, parent, isMain, options,
  );

const load = <T>(file: string) => require(`../../src/${file}`) as T;
const { noteWindowRead, noteWindowUnreadable, windowMayMissBars, windowRefreshedWithin } =
  load<typeof import("../../src/services/market-data/windowFreshness")>("services/market-data/windowFreshness");
const { catchUpWindow, refreshFeedLatestBars } =
  load<typeof import("../../src/services/market-data/latestBars")>("services/market-data/latestBars");
const { getHistoricalDataService } =
  load<typeof import("../../src/services/market-data/HistoricalDataService")>("services/market-data/HistoricalDataService");
const { getMarketDataState } = load<typeof import("../../src/store/marketDataStore")>("store/marketDataStore");

const HOUR = Date.parse("2026-12-16T10:00:00Z");
const at = (minutes: number, seconds = 0) => HOUR + (minutes * 60 + seconds) * 1_000;

test("a stored window is current until a bar opens or a minute has passed", () => {
  assert.equal(windowMayMissBars("NEVERREAD", "1m", at(2, 5)), true);
  noteWindowRead("EURUSDm", "1m", at(2, 5));
  assert.equal(windowMayMissBars("eurusdM", "1m", at(2, 50)), false, "one window, however the symbol is written");
  assert.equal(windowMayMissBars("EURUSDm", "1m", at(3, 1)), true, "a bar opened");
  noteWindowRead("EURUSDm", "5m", at(2, 5));
  assert.equal(windowMayMissBars("EURUSDm", "5m", at(3, 1)), false);
  assert.equal(windowMayMissBars("EURUSDm", "5m", at(3, 6)), true, "high and low of a minute may be missing");
  // A daily bar opens on a whole hour, whichever one it is for the broker.
  noteWindowRead("EURUSDm", "1D", at(59, 50));
  assert.equal(windowMayMissBars("EURUSDm", "1D", at(60, 1)), true);
});

test("a read that is late to finish does not make a window older, and a failed one is not asked again at once", () => {
  noteWindowRead("GBPUSDm", "1m", at(8, 30), true);
  noteWindowRead("GBPUSDm", "1m", at(7, 0));
  assert.equal(windowMayMissBars("GBPUSDm", "1m", at(8, 40)), false);
  assert.equal(windowRefreshedWithin("GBPUSDm", "1m", 2_000, at(8, 31)), true);
  assert.equal(windowRefreshedWithin("GBPUSDm", "1m", 2_000, at(8, 33)), false);
  noteWindowUnreadable("GBPUSDm", "1m", at(9, 5));
  assert.equal(windowMayMissBars("GBPUSDm", "1m", at(9, 10)), false);
  assert.equal(windowMayMissBars("GBPUSDm", "1m", at(9, 16)), true);
});

interface Read {
  limit?: number;
  signal?: AbortSignal;
  answer: (candles: MarketCandle[]) => void;
  fail: (error: Error) => void;
}
const reads: Read[] = [];
getHistoricalDataService().loadHistoryPage = ((request: { limit?: number }, options?: { signal?: AbortSignal }) =>
  new Promise((resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(options.signal!.reason));
    reads.push({
      limit: request.limit, signal: options?.signal, fail: reject,
      answer: (candles) => resolve({ candles, hasMore: true }),
    });
  })) as never;
const step = 60;
const newest = at(2) / 1_000;
/** The clock stands: no bar opens during a test. */
const stopClock = (t: TestContext, apis: ("Date" | "setTimeout")[] = ["Date"]) =>
  t.mock.timers.enable({ apis, now: at(2, 30) });
const bars = (count: number, end = newest): MarketCandle[] => Array.from({ length: count }, (_, i) => (
  { time: end - (count - 1 - i) * step, open: 1, high: 2, low: 0.5, close: 1, volume: 1 }
));
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("everybody who needs the newest bars shares one request; it is dropped with the last of them", async (t) => {
  stopClock(t);
  const market = getMarketDataState();
  market.replaceCandles("SHARED", "1m", bars(30, newest - 40 * step));
  noteWindowRead("SHARED", "1m", Date.now() - 40 * 60_000);
  const poll = new AbortController();
  const pick = catchUpWindow("SHARED", "1m");
  assert.ok(pick, "forty bars are missing");
  const polled = refreshFeedLatestBars("SHARED", "1m", { signal: poll.signal });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].limit, 45);
  poll.abort(new Error("the chart left"));
  await assert.rejects(polled, /the chart left/);
  assert.equal(reads[0].signal?.aborted, false, "the pick still waits");
  reads.shift()!.answer(bars(45));
  await pick;
  assert.equal(market.getCandles("SHARED", "1m").at(-1)?.time, newest);
  assert.equal(market.getCandles("SHARED", "1m").length, 70, "merged without a hole");

  const alone = new AbortController();
  const dropped = refreshFeedLatestBars("SHARED", "1m", { signal: alone.signal });
  const { signal } = reads.shift()!;
  alone.abort(new Error("gone"));
  await assert.rejects(dropped, /gone/);
  assert.equal(signal?.aborted, true);
  const next = refreshFeedLatestBars("SHARED", "1m");
  assert.equal(reads.length, 1, "a later caller starts its own");
  reads.shift()!.answer(bars(20));
  assert.equal(await next, "merged");
});

test("a window that cannot be read is shown as it is", async (t) => {
  stopClock(t);
  getMarketDataState().replaceCandles("OFFLINE", "1m", bars(30, newest - 5 * step));
  const waiting = catchUpWindow("OFFLINE", "1m");
  assert.ok(waiting);
  reads.shift()!.fail(new Error("offline"));
  await waiting;
  await flush();
  assert.equal(reads.length, 0);
  assert.equal(catchUpWindow("OFFLINE", "1m"), null, "the next pick does not wait again");
});

test("a server that does not answer holds nobody up; its late answer still counts", async (t) => {
  stopClock(t, ["Date", "setTimeout"]);
  getMarketDataState().replaceCandles("SLOW", "1m", bars(30, newest - 5 * step));
  const waiting = catchUpWindow("SLOW", "1m");
  assert.ok(waiting);
  t.mock.timers.tick(1_500);
  await waiting;
  assert.equal(catchUpWindow("SLOW", "1m"), null);
  reads.shift()!.answer(bars(20));
  await flush();
  assert.equal(getMarketDataState().getCandles("SLOW", "1m").at(-1)?.time, newest);
});
