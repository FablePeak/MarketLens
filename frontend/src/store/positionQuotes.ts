"use client";
import { getDefaultStore } from "jotai";
import { isLiveAlertQuote } from "@/services/alertConditions";
import { getMarketDataState, marketQuoteAtom } from "./marketDataStore";
import { advancePositionsAtom, quoteMark } from "./tradeStore";

/**
 * Keeps simulator positions on the live quotes of their own symbols, whatever
 * the chart shows and also without a chart on the page. The market data store
 * counts subscriptions, so a symbol that is also charted, in the watchlist or
 * has an alert shares one stream. Returns the stop.
 */
export function followPositionQuotes(symbols: readonly string[]): () => void {
  const store = getDefaultStore();
  const stops = symbols.map((symbol) => {
    const quoteAtom = marketQuoteAtom(symbol);
    const stopReading = store.sub(quoteAtom, () => {
      const quote = store.get(quoteAtom);
      const price = quoteMark(quote);
      // A feed first repeats its last quote after a subscribe: old prices fill nothing.
      if (!quote || !price || !isLiveAlertQuote(quote.timestamp, Date.now())) return;
      store.set(advancePositionsAtom, {
        symbol,
        candle: {
          time: Math.floor(quote.timestamp / 1000),
          open: price,
          high: price,
          low: price,
          close: price,
          volume: 0,
        },
      });
    });
    getMarketDataState().subscribe({ symbol, channels: ["ticker"] });
    return () => {
      stopReading();
      getMarketDataState().unsubscribe(symbol);
    };
  });
  return () => stops.forEach((stop) => stop());
}
