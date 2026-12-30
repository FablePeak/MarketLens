/**
 * How current the stored candle windows are.
 *
 * Windows stay in `marketDataStore` after the chart left them (another symbol
 * or interval) and while the browser tab is hidden or frozen. Such a window
 * lacks the bars that opened since: painted as it is, the chart jumped once
 * for the live tick, once for the missing bars and once for the indicators.
 * Whoever is about to show one asks here first and reads the missing bars
 * before the paint (`catchUpWindow` in `latestBars.ts`).
 */
import { TF_SECONDS, type Timeframe } from "../../types";
import { latestBarsRefreshMs } from "./historyPolicy";
import { serverNow } from "./serverClock";

/** Within one bar the ticks keep a window right for this long (`RECENT_TICKS_MS` holds them). */
const TRUSTED_MS = 60_000;
/** After a failed read the window is shown as it is for a while: a feed that is down must not slow every pick. */
const UNREADABLE_MS = 10_000;

interface WindowRead {
  /** When the last successful read started. */
  at: number;
  /** It asked the broker (`refresh`), not the server's memory. */
  refreshed: boolean;
}

const reads = new Map<string, WindowRead>();
const failures = new Map<string, number>();

function windowKey(symbol: string, timeframe: Timeframe): string {
  return `${symbol.trim().toUpperCase()}:${timeframe}`;
}

/** A read that started at `at` left the window with its current bar. */
export function noteWindowRead(symbol: string, timeframe: Timeframe, at: number, refreshed = false): void {
  const key = windowKey(symbol, timeframe);
  failures.delete(key);
  if (at >= (reads.get(key)?.at ?? 0)) reads.set(key, { at, refreshed });
}

export function noteWindowUnreadable(symbol: string, timeframe: Timeframe, now = Date.now()): void {
  failures.set(windowKey(symbol, timeframe), now);
}

/** Whether a read failed a moment ago and none succeeded since. */
export function windowUnreadable(symbol: string, timeframe: Timeframe, now = Date.now()): boolean {
  const failedAt = failures.get(windowKey(symbol, timeframe));
  return failedAt !== undefined && now - failedAt < UNREADABLE_MS;
}

/** Time since the last successful read, null when there was none. */
export function windowUnreadMs(symbol: string, timeframe: Timeframe, now = Date.now()): number | null {
  const read = reads.get(windowKey(symbol, timeframe));
  return read ? Math.max(0, now - read.at) : null;
}

/** Whether the broker itself was asked within the last `ms`. */
export function windowRefreshedWithin(symbol: string, timeframe: Timeframe, ms: number, now = Date.now()): boolean {
  const read = reads.get(windowKey(symbol, timeframe));
  return read !== undefined && read.refreshed && now - read.at < ms;
}

/**
 * Whether the running bar of the stored window has every price up to now: the
 * broker was read a moment ago, and the ticks since then are kept.
 */
export function windowIsComplete(symbol: string, timeframe: Timeframe, now = Date.now()): boolean {
  return windowRefreshedWithin(symbol, timeframe, TRUSTED_MS, now);
}

/** Whether bars may be missing from the stored window: a bar began since it was read, or it is too old. */
export function windowMayMissBars(symbol: string, timeframe: Timeframe, now = Date.now()): boolean {
  if (windowUnreadable(symbol, timeframe, now)) return false;
  const read = reads.get(windowKey(symbol, timeframe));
  if (!read) return true;
  // The chart's own window is polled: allow it two polls (1W and 1M are read every five minutes).
  if (now - read.at >= Math.max(TRUSTED_MS, 2 * latestBarsRefreshMs(timeframe))) return true;
  // Longer bars open on whole hours too, wherever the broker's day starts. Both times take the correction of
  // the computer's clock as it is now: after a sleep only the difference between them is reliable.
  const step = Math.min(TF_SECONDS[timeframe], 3_600) * 1_000;
  const correction = serverNow() - Date.now();
  return Math.floor((read.at + correction) / step) !== Math.floor((now + correction) / step);
}
