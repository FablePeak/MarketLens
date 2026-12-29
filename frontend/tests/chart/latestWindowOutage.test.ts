import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { HistoryPageResult } from "../../src/services/market-data/HistoricalDataService";
import type { MarketCandle } from "../../src/types";

type ResolveFilename = (request: string, parent: unknown, isMain: boolean, options?: unknown) => string;
const moduleLoader = Module as unknown as { _resolveFilename: ResolveFilename };
const originalResolveFilename = moduleLoader._resolveFilename.bind(Module);
moduleLoader._resolveFilename = (request, parent, isMain, options) =>
  originalResolveFilename(
    request.startsWith("@/") ? path.resolve(__dirname, "../../src", request.slice(2)) : request, parent, isMain, options,
  );

const load = <T>(file: string) => require(`../../src/${file}`) as T;
const { loadLatestWindow } =
  load<typeof import("../../src/services/market-data/latestWindowLoader")>("services/market-data/latestWindowLoader");
const { getHistoricalDataService } =
  load<typeof import("../../src/services/market-data/HistoricalDataService")>("services/market-data/HistoricalDataService");
const { historyErrorMessage } =
  load<typeof import("../../src/services/market-data/historyFreshness")>("services/market-data/historyFreshness");

const bar = (time: number): MarketCandle => ({ time, open: 1, high: 1, low: 1, close: 1, volume: 1, closed: true });
const OLD = [bar(60), bar(120)];
const NEW = [bar(60_000), bar(60_060)];
const STALE: HistoryPageResult = {
  candles: OLD, stale: true, refreshPending: true, freshnessKnown: true, lastBarTime: 120, minimumFreshBarTime: 60_060,
};
const CURRENT: HistoryPageResult = {
  candles: NEW, freshnessKnown: true, lastBarTime: 60_060, minimumFreshBarTime: 60_060,
};

type Answer = (refresh: boolean, read: number) => HistoryPageResult | Error | "never";

/** Runs one load against a feed that answers `answer`, and records what the chart was told. */
async function run(t: TestContext, symbol: string, answer: Answer, { chart = true, stopAfterMs = 12_000 } = {}) {
  const reads: boolean[] = [];
  const seen = { fresh: [] as MarketCandle[][], old: [] as MarketCandle[][], errors: [] as string[], reads };
  t.mock.method(getHistoricalDataService(), "loadHistoryPage", (request: { refresh?: boolean }) => {
    reads.push(request.refresh === true);
    const page = answer(request.refresh === true, reads.length);
    if (page === "never") return new Promise(() => undefined);
    return page instanceof Error ? Promise.reject(page) : Promise.resolve(page);
  });
  const controller = new AbortController();
  const stop = setTimeout(() => controller.abort(), stopAfterMs);
  const started = performance.now();
  await loadLatestWindow(symbol, "1m", {
    signal: controller.signal,
    publish: (candles) => seen.fresh.push(candles),
    publishOutdated: chart ? (candles) => seen.old.push(candles) : undefined,
    onRetry: (error) => seen.errors.push((error as Error).message),
  }).catch(() => undefined);
  clearTimeout(stop);
  return { ...seen, ms: performance.now() - started };
}

test("a feed that is down: the bars the server has, with the reason, instead of endless polls", async (t) => {
  const outage: Answer = (refresh) => (refresh ? new Error("login failed") : STALE);
  const first = await run(t, "DOWN1", outage);
  assert.deepEqual(first.old, [OLD]);
  assert.deepEqual(first.fresh, []);
  assert.deepEqual(first.errors, ["login failed"]);
  assert.equal(first.reads.filter(Boolean).length, 1, "one question to the feed");
  assert.ok(first.ms > 1_400 && first.ms < 3_000, `${first.ms} ms`);
  // The chart takes over from a read ahead that has just failed: it does not wait a second time.
  const second = await run(t, "DOWN1", outage);
  assert.deepEqual(second.old, [OLD]);
  assert.ok(second.ms < 500, `${second.ms} ms`);
});

test("a fill that takes a moment still comes in one step", async (t) => {
  const { fresh, old, errors } = await run(t, "SLOWFILL", (_, read) => (read < 4 ? STALE : CURRENT));
  assert.deepEqual([fresh, old, errors], [[NEW], [], []]);
});

test("a seed is not old: it waits for its full window however long that takes", async (t) => {
  const seed: HistoryPageResult = { ...CURRENT, refreshPending: true };
  const { fresh, old, reads } = await run(t, "SEED", (_, read) => (read < 8 ? seed : CURRENT));
  assert.deepEqual([fresh, old], [[NEW], []]);
  assert.equal(reads.some(Boolean), false, "a refresh would cancel the fill");
});

test("a feed that never answers the refresh does not hold the chart", async (t) => {
  const { old, ms } = await run(t, "HANGS", (refresh) => (refresh ? "never" : STALE));
  assert.deepEqual(old, [OLD]);
  assert.ok(ms < 4_500, `${ms} ms`);
});

test("a read ahead tells its failure and goes on until the feed is back", async (t) => {
  let down = true;
  setTimeout(() => { down = false; }, 2_000);
  const { fresh, old, errors } = await run(
    t, "AHEAD", (refresh) => (!down ? CURRENT : refresh ? new Error("login failed") : STALE), { chart: false },
  );
  assert.deepEqual([fresh, old], [[NEW], []]);
  assert.ok(errors.length >= 1);
});

test("the login of the server's broker account stays out of the chart", () => {
  assert.equal(
    historyErrorMessage(new Error("FXCM login failed: HTTP request failed object='/Hosts.jsp?ID=1&LN=D000000000&AT=PLAIN' errorCode=7")),
    "FXCM login failed: HTTP request failed errorCode=7",
  );
  assert.equal(historyErrorMessage(undefined), "The market data server is not reachable.");
});
