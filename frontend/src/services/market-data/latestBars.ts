/**
 * Authoritative refresh of the newest bars of a backend feed series (MT5, Binance).
 *
 * Shared by the active chart (`useMarketData`) and the other panes of a
 * multi-chart layout (`ChartLayoutWorkspace`): both read a small latest window
 * through to the current bar, merge it over the tick-moved tail, and fall
 * back to a full window replacement when the cached tail is not contiguous
 * with the fresh bars (stale warm-up window, tab asleep for a long time).
 */
import { MAX_CANDLES_PER_SERIES, getMarketDataState } from "@/store/marketDataStore";
import { invalidateIndicatorHistoryContext } from "@/services/indicatorRuntimeCache";
import type { Timeframe } from "@/types";
import { hasDiscontinuousHistoryTail } from "./candleSeries";
import { getHistoricalDataService } from "./HistoricalDataService";
import { getMarketDataService } from "./MarketDataService";
import {
  initialHistoryBars,
  latestRefreshBars,
  tailContinuitySeconds,
} from "./historyPolicy";
import { canPublishHistoryPage, historyFreshnessError } from "./historyFreshness";
import {
  noteWindowRead,
  noteWindowUnreadable,
  windowMayMissBars,
  windowUnreadMs,
} from "./windowFreshness";

/** The latest window could not be verified as current; retry with a full window. */
export class HistoryNotPublishableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryNotPublishableError";
  }
}

type RefreshOutcome = "merged" | "replaced";

interface SharedRefresh {
  outcome: Promise<RefreshOutcome>;
  controller: AbortController;
  /** Callers that still want the answer; without any the request is dropped. */
  waiting: number;
}

const refreshes = new Map<string, SharedRefresh>();

/**
 * Reads the newest bars into the store. Callers that ask for the same window
 * at the same time (the chart's poll, a pick, a tab that comes back) share one
 * request, so the chart changes once.
 */
export function refreshFeedLatestBars(
  symbol: string,
  timeframe: Timeframe,
  { signal, fullWindow = false }: { signal?: AbortSignal; fullWindow?: boolean } = {},
): Promise<RefreshOutcome> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const key = `${symbol}:${timeframe}:${fullWindow}`;
  let shared = refreshes.get(key);
  if (!shared) {
    const controller = new AbortController();
    const started: SharedRefresh = {
      controller,
      waiting: 0,
      outcome: readLatestBars(symbol, timeframe, fullWindow, controller.signal),
    };
    shared = started;
    refreshes.set(key, started);
    const forget = () => {
      if (refreshes.get(key) === started) refreshes.delete(key);
    };
    started.outcome.then(forget, forget);
  }
  const joined = shared;
  joined.waiting += 1;
  if (!signal) return joined.outcome;
  return new Promise((resolve, reject) => {
    const leave = () => {
      joined.waiting -= 1;
      if (joined.waiting === 0) {
        if (refreshes.get(key) === joined) refreshes.delete(key);
        joined.controller.abort(signal.reason);
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", leave, { once: true });
    joined.outcome
      .finally(() => signal.removeEventListener("abort", leave))
      .then(resolve, reject);
  });
}

/** A server that takes longer counts as unreachable for a chart that waits (production answers in ~100 ms). */
const CATCH_UP_WAIT_MS = 1_500;

/**
 * Brings a stored window up to its current bar before it is shown. Null when
 * no bar is missing. Never rejects: a window that cannot be read soon is shown
 * as it is, and the chart's own refresh reports the error.
 */
export function catchUpWindow(symbol: string, timeframe: Timeframe): Promise<void> | null {
  if (!windowMayMissBars(symbol, timeframe)) return null;
  const read = async () => {
    await refreshFeedLatestBars(symbol, timeframe);
    // It joined a request from before the tab was frozen.
    if (windowMayMissBars(symbol, timeframe)) await refreshFeedLatestBars(symbol, timeframe);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("No answer yet")), CATCH_UP_WAIT_MS);
  });
  return Promise.race([read(), tooLate])
    .catch(() => noteWindowUnreadable(symbol, timeframe))
    .finally(() => clearTimeout(timer));
}

async function readLatestBars(
  symbol: string,
  timeframe: Timeframe,
  wholeWindow: boolean,
  signal: AbortSignal,
): Promise<RefreshOutcome> {
  const history = getHistoricalDataService();
  const marketData = getMarketDataState();
  // An empty series needs a full window, not only the newest few bars.
  const fullWindow = wholeWindow || marketData.getCandles(symbol, timeframe).length === 0;
  const requestedAt = Date.now();
  const limit = latestRefreshBars(timeframe, fullWindow, windowUnreadMs(symbol, timeframe) ?? 0);
  const page = await history.loadHistoryPage({ symbol, timeframe, limit, refresh: true }, { signal });
  if (!canPublishHistoryPage(page)) {
    throw new HistoryNotPublishableError(historyFreshnessError(page, symbol, timeframe));
  }

  const current = marketData.getCandles(symbol, timeframe);
  let result: RefreshOutcome;
  if (hasDiscontinuousHistoryTail(current, page.candles, tailContinuitySeconds(timeframe))) {
    // A small latest page cannot remove a stale or outdated window; merging it
    // would leave a hole (or stale prices) before the fresh bars.
    const replacement = await history.loadHistory(
      {
        symbol,
        timeframe,
        limit: Math.min(
          MAX_CANDLES_PER_SERIES,
          Math.max(initialHistoryBars(timeframe), current.length),
        ),
        refresh: true,
      },
      { signal },
    );
    marketData.replaceCandles(symbol, timeframe, replacement);
    // A replacement can change the whole warm-up window; ordinary tail updates
    // already change the candle-signature cache key.
    invalidateIndicatorHistoryContext(symbol, timeframe);
    result = "replaced";
  } else {
    marketData.setCandles(symbol, timeframe, page.candles);
    if (current.length === 0) invalidateIndicatorHistoryContext(symbol, timeframe);
    result = "merged";
  }
  noteWindowRead(symbol, timeframe, requestedAt, true);
  getMarketDataService().noteSeriesRead(symbol, timeframe, requestedAt);
  return result;
}
