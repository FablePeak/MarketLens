"use client";
import { useEffect } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { candlesAtom, symbolAtom, timeframeAtom } from "@/store/chartStore";
import { livePositionSymbolsAtom, setTradeMarketAtom } from "@/store/tradeStore";
import { followPositionQuotes } from "@/store/positionQuotes";
import { useMarketSymbols } from "@/store/marketSymbolStore";
import { resolveAlertSymbol } from "@/services/alertSymbols";
import { windowIsComplete } from "@/services/market-data/windowFreshness";
import { useReplayClientProjection } from "@/store/replayClientStore";

/**
 * Feeds only the normal live/simulator market loop. Backend-enabled replay is
 * deliberately excluded so its account and fills can never leak into the
 * normal simulator ledger. Every position follows the quotes of its own
 * symbol; the chart's candles add the highs and lows made since the entry to
 * those of its symbol.
 */
export function useTradeRuntime() {
  const candles = useAtomValue(candlesAtom);
  const symbol = useAtomValue(symbolAtom);
  const timeframe = useAtomValue(timeframeAtom);
  const replay = useReplayClientProjection();
  const setMarket = useSetAtom(setTradeMarketAtom);

  useEffect(() => {
    if (replay.snapshot) return;
    const last = candles[candles.length - 1];
    if (last) setMarket({ symbol, candle: last, outdated: !windowIsComplete(symbol, timeframe) });
  }, [candles, replay.snapshot, symbol, timeframe, setMarket]);

  const catalog = useMarketSymbols();
  const positionSymbols = useAtomValue(livePositionSymbolsAtom);
  const replaying = Boolean(replay.snapshot);
  useEffect(() => {
    if (replaying || !positionSymbols) return;
    const symbols = new Set<string>();
    for (const saved of positionSymbols.split(",")) {
      const resolved = resolveAlertSymbol(saved, catalog);
      if (resolved) symbols.add(resolved);
    }
    return followPositionQuotes([...symbols]);
  }, [catalog, positionSymbols, replaying]);
}
