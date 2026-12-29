'use client';
/**
 * useCandles (Phase 1, Step 9).
 *
 * Read-only selector over `marketDataStore`. Returns the candle series for a
 * symbol+timeframe (defaults to the active selection). Atomic selector → the
 * component only re-renders when that specific series array changes. Never opens
 * a socket — connection lifecycle is owned by MarketDataService.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { whenChartWindowReady } from '@/services/market-data/chartHistoryPrefetch';
import { serverNow } from '@/services/market-data/serverClock';
import { marketCandleSeriesAtom } from '@/store/marketDataStore';
import type { IndicatorConfig, MarketCandle, Timeframe } from '@/types';

/** Longest wait for the missed bars and their indicators when the tab comes back. */
const RETURN_HOLD_MS = 1_500;
/** Nobody waits for a hidden chart. */
const HIDDEN_HOLD_MS = 15_000;
/** A hidden chart is redrawn once a minute, when the new bar has just opened. */
const HIDDEN_REDRAW_MS = 60_000;
const BAR_OPENED_MS = 1_500;

export function useCandles(symbol?: string, timeframe?: Timeframe): MarketCandle[] {
  return useAtomValue(marketCandleSeriesAtom(symbol, timeframe));
}

/**
 * The candles a chart draws. Only the picture pauses while the tab is hidden:
 * the feed and the other readers stay live. When the tab comes back, the bars
 * it missed appear together with their indicators, in one step.
 * `indicators`: those the chart draws; null when it shows no live bars (Replay).
 */
export function useChartCandles(
  symbol: string,
  timeframe: Timeframe,
  indicators: readonly IndicatorConfig[] | null,
): MarketCandle[] {
  const store = useStore();
  const view = useMemo(
    () => chartCandleView(store, symbol, timeframe, indicators),
    [indicators, store, symbol, timeframe],
  );
  return useSyncExternalStore(view.subscribe, view.snapshot, view.snapshot);
}

function chartCandleView(
  store: ReturnType<typeof useStore>,
  symbol: string,
  timeframe: Timeframe,
  indicators: readonly IndicatorConfig[] | null,
) {
  const source = marketCandleSeriesAtom(symbol, timeframe);
  const read = () => store.get(source);
  /** The picture that stays on screen; undefined while the chart follows the store. */
  let held: MarketCandle[] | undefined;
  return {
    snapshot: () => held ?? read(),
    subscribe(notify: () => void) {
      // Counts the times the tab was hidden, shown or left: what was prepared for an earlier one is dropped.
      let turn = 0;
      let redraw: number | undefined;
      const prepare = (maxWaitMs: number) =>
        indicators && whenChartWindowReady(symbol, timeframe, maxWaitMs, indicators, undefined, 'display');
      const show = () => {
        held = document.hidden ? read() : undefined;
        notify();
      };
      const redrawWhileHidden = () => {
        const sinceBar = serverNow() % HIDDEN_REDRAW_MS;
        redraw = window.setTimeout(async () => {
          const started = turn;
          await prepare(HIDDEN_HOLD_MS);
          if (turn !== started) return;
          show();
          redrawWhileHidden();
        }, HIDDEN_REDRAW_MS - sinceBar + BAR_OPENED_MS);
      };
      const visibility = () => {
        turn += 1;
        window.clearTimeout(redraw);
        if (document.hidden) {
          held ??= read();
          if (indicators) redrawWhileHidden();
          return;
        }
        const ready = prepare(RETURN_HOLD_MS);
        if (!ready) {
          show();
          return;
        }
        const started = turn;
        void ready.then(() => {
          if (turn === started) show();
        });
      };
      document.addEventListener('visibilitychange', visibility);
      const unsubscribe = store.sub(source, () => {
        if (!held) notify();
        // A tab opened in the background: its first window is there now.
        else if (held.length === 0) show();
      });
      if (document.hidden) visibility();
      return () => {
        turn += 1;
        window.clearTimeout(redraw);
        document.removeEventListener('visibilitychange', visibility);
        unsubscribe();
        held = undefined;
      };
    },
  };
}
