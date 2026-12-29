/**
 * First load of a backend feed series (MT5, Binance) the browser does not hold
 * yet (cold symbol or interval), shared by the active chart (`useMarketData`)
 * and the other panes of a multi-chart layout (`ChartLayoutWorkspace`).
 *
 * The Go API answers a cold read with a small seed (e.g. 24 of 60 monthly bars)
 * plus `refreshPending` while it fills the full window on the single MT5
 * history slot (Binance answers from its kline cache or one REST read). Reads
 * can fail while that slot is busy. The loader:
 *
 *  - publishes once, the complete window that contains the current bar. The
 *    seed is never painted: indicators computed on it (an EMA over 24 bars)
 *    looked wrong, and the chart visibly loaded in two steps;
 *  - polls a pending fill without `refresh=true`, which would cancel it:
 *    quickly at first (the fill usually lands 100-180 ms after the seed),
 *    then backing off for a cold M1 download that takes seconds;
 *  - asks for one explicit refresh only when a finished read still lacks the
 *    current bar, or when a window without it stays "pending" for longer than
 *    a fill takes: a feed that is down answers `stale` + `refreshPending` to
 *    every ordinary read, and only the refresh says why;
 *  - when that fails and the server still has bars, hands them to
 *    `publishOutdated` and ends. The chart then shows them as not current, and
 *    the latest-bars refresh, which retries a failing feed every few seconds,
 *    brings the missing ones;
 *  - otherwise retries every failure with backoff until the window is complete
 *    or the caller aborts.
 */
import type { MarketCandle, Timeframe } from "@/types";
import { getHistoricalDataService, type HistoryPageResult } from "./HistoricalDataService";
import { initialHistoryBars, pendingFillPollDelayMs } from "./historyPolicy";
import { canPublishHistoryPage, historyFreshnessError, isCurrentHistorySnapshot } from "./historyFreshness";
import { noteWindowRead, noteWindowUnreadable, windowUnreadable } from "./windowFreshness";

/**
 * The server holds a pending answer this long for the full window, which saves
 * a poll and its round trip. A server without `waitMs` answers the seed at
 * once and the polls below take over.
 */
const FILL_WAIT_MS = 400;

/** A window that lacks its current bar is replaced within 200 ms (production); one that still waits after this is asked about. */
const OUTDATED_PROBE_MS = 1_500;
/** How long that question may take while there are bars to show. */
const OUTDATED_PROBE_WAIT_MS = 1_500;

/** Backoff after a failed or unusable read; the last value repeats. */
export const COLD_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 10_000] as const;

export interface LatestWindowLoadOptions {
  signal: AbortSignal;
  /**
   * Receives the complete window, once. `requestedAt` is when its read
   * started (ticks received after it must be re-applied).
   */
  publish: (candles: MarketCandle[], requestedAt: number) => void;
  /**
   * Receives the bars the server still has when the feed cannot bring the
   * current one, once and instead of `publish`. Without it the loader keeps trying.
   */
  publishOutdated?: (candles: MarketCandle[], error: unknown) => void;
  /** Called for every failed or unusable read; `failures` counts from 1. */
  onRetry?: (error: unknown, failures: number) => void;
  /** Runs each read, e.g. through the serialized pane queue. */
  schedule?: <T>(read: () => Promise<T>) => Promise<T>;
  /** Bars the chart's indicators run on (`indicatorContextBars`). */
  contextBars?: number;
  /** Added to each retry delay (spreads several panes apart). */
  retryJitterMs?: number;
}

export function coldRetryDelayMs(failures: number): number {
  const index = Math.min(Math.max(failures, 1), COLD_RETRY_DELAYS_MS.length) - 1;
  return COLD_RETRY_DELAYS_MS[index];
}

export async function loadLatestWindow(
  symbol: string,
  timeframe: Timeframe,
  options: LatestWindowLoadOptions,
): Promise<void> {
  const { signal, publish, publishOutdated, onRetry, retryJitterMs = 0 } = options;
  const schedule = options.schedule ?? ((read) => read());
  const history = getHistoricalDataService();
  const limit = initialHistoryBars(timeframe);
  let failures = 0;
  let pendingPolls = 0;
  let explicitRefresh = false;
  // The newest bars the server answered without the current one, and since when it does.
  let outdated: MarketCandle[] | null = null;
  let outdatedSince = 0;
  // Another read of this window has just found out that the feed is down.
  const probeAfterMs = windowUnreadable(symbol, timeframe) ? 0 : OUTDATED_PROBE_MS;

  /** True when the caller took the old bars and the loader is done. */
  const failed = (error: unknown): boolean => {
    failures += 1;
    pendingPolls = 0;
    noteWindowUnreadable(symbol, timeframe);
    onRetry?.(error, failures);
    if (!outdated || !publishOutdated) return false;
    publishOutdated(outdated, error);
    return true;
  };

  for (;;) {
    throwIfAborted(signal);
    const refresh: boolean = explicitRefresh;
    explicitRefresh = false;
    const requestedAt = Date.now();
    let page: HistoryPageResult;
    try {
      const read = schedule(() =>
        history.loadHistoryPage(
          { symbol, timeframe, limit, refresh: refresh || undefined },
          { signal, waitMs: FILL_WAIT_MS, contextBars: options.contextBars },
        ),
      );
      page = await (refresh && outdated ? answeredWithin(read, OUTDATED_PROBE_WAIT_MS) : read);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error;
      if (failed(error)) return;
      await delay(coldRetryDelayMs(failures) + retryJitterMs, signal);
      continue;
    }
    throwIfAborted(signal);

    if (canPublishHistoryPage(page)) {
      noteWindowRead(symbol, timeframe, requestedAt, refresh);
      publish(page.candles, requestedAt);
      return;
    }
    if (page.candles.length > 0 && !isCurrentHistorySnapshot(page)) {
      if (!outdated) outdatedSince = performance.now();
      outdated = page.candles;
    } else {
      outdated = null;
    }
    if (page.refreshPending && !page.lastError) {
      // A seed or an outdated cache while the backend fills the window.
      if (outdated && performance.now() - outdatedSince >= probeAfterMs) {
        explicitRefresh = true;
        continue;
      }
      failures = 0;
      pendingPolls += 1;
      await delay(pendingFillPollDelayMs(pendingPolls), signal);
      continue;
    }
    if (page.lastError) {
      if (failed(new Error(page.lastError))) return;
    } else {
      // The backend finished without the current bar: one explicit refresh.
      failures += 1;
      pendingPolls = 0;
      onRetry?.(new Error(historyFreshnessError(page, symbol, timeframe)), failures);
    }
    explicitRefresh = !refresh;
    await delay(coldRetryDelayMs(failures) + retryJitterMs, signal);
  }
}

function answeredWithin<T>(read: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The market data feed does not answer.")), ms);
    read.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function isAbortError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof DOMException) return error.name === "AbortError";
  return (error as { name?: string }).name === "AbortError";
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
