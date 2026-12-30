import "../shims/alias";
import assert from "node:assert/strict";
import test from "node:test";
import { getDefaultStore } from "jotai";
import type { Candle, Position } from "../../src/types";

const trade = require("../../src/store/tradeStore") as typeof import("../../src/store/tradeStore");
const market = require("../../src/store/marketDataStore") as typeof import("../../src/store/marketDataStore");
const quotes = require("../../src/store/positionQuotes") as typeof import("../../src/store/positionQuotes");
const toasts = require("../../src/store/toastStore") as typeof import("../../src/store/toastStore");
const store = getDefaultStore();

function candle(time: number, close: number, low = close, high = close): Candle {
  return { time, open: close, high, low, close, volume: 1 };
}

function position(id: string, patch: Partial<Position> = {}): Position {
  return {
    id,
    symbol: "EURUSD",
    side: "long",
    type: "market",
    status: "open",
    entry: 100,
    quantity: 2,
    remaining: 2,
    riskAmount: 10,
    openTime: 1,
    realizedPnl: 0,
    unrealizedPnl: 0,
    fills: [{ time: 1, price: 100, quantity: 2, kind: "open" }],
    ...patch,
  };
}

/** Freezes what was published: writing to an older state then throws. */
function publish(...positions: Position[]) {
  for (const item of positions) {
    item.fills.forEach((fill) => Object.freeze(fill));
    Object.freeze(item.fills);
    Object.freeze(item);
  }
  store.set(trade.equityAtom, 1_000);
  store.set(trade.positionsAtom, Object.freeze(positions) as Position[]);
}

function tick(next: Candle, symbol = "EURUSD") {
  store.set(trade.setTradeMarketAtom, { symbol, candle: next });
}

function quote(symbol: string, bid: number, timestamp = Date.now()) {
  store.set(market.updateQuoteAtom, { symbol, last: bid + 1, bid, change: 0, changePct: 0, volume: 0, timestamp });
}

test("candle updates that change no position do not notify its readers", () => {
  let notified = 0;
  const stop = store.sub(trade.positionsAtom, () => { notified += 1; });

  publish();
  notified = 0;
  for (let i = 0; i < 20; i += 1) tick(candle(i, 100 + i));
  assert.equal(notified, 0, "no positions");

  publish(
    position("closed", { status: "closed", remaining: 0 }),
    position("cancelled", { status: "cancelled", type: "limit", entry: 50, fills: [] }),
    position("waiting", { status: "pending", type: "limit", entry: 50, fills: [] }),
  );
  notified = 0;
  for (let i = 0; i < 20; i += 1) tick(candle(i, 100 + i));
  assert.equal(notified, 0, "only closed, cancelled and waiting positions");
  stop();
});

test("a price change renews the open position only", () => {
  publish(position("open"), position("closed", { status: "closed", remaining: 0 }));
  const [open, closed] = store.get(trade.positionsAtom);
  tick(candle(2, 103));
  const after = store.get(trade.positionsAtom);
  assert.equal(after[0].unrealizedPnl, 6);
  assert.notEqual(after[0], open);
  assert.equal(after[1], closed);
  tick(candle(3, 103));
  assert.equal(store.get(trade.positionsAtom), after, "same price, same array");
});

test("a fill and a stop in one candle leave the earlier state as it was", () => {
  publish(position("order", { status: "pending", type: "limit", entry: 98, stopLoss: 95, fills: [] }));
  const [before] = store.get(trade.positionsAtom);
  tick(candle(5, 96, 94, 99));

  const [after] = store.get(trade.positionsAtom);
  assert.equal(after.status, "closed");
  assert.equal(after.openTime, 5);
  assert.equal(after.closeTime, 5);
  assert.equal(after.remaining, 0);
  assert.equal(after.realizedPnl, -6);
  assert.deepEqual(after.fills, [
    { time: 5, price: 98, quantity: 2, kind: "open" },
    { time: 5, price: 95, quantity: -2, kind: "close" },
  ]);
  assert.equal(store.get(trade.equityAtom), 994);
  assert.equal(before.status, "pending");
  assert.deepEqual(before.fills, []);
});

test("closing in parts leaves the earlier state and other positions as they were", () => {
  publish(position("a"), position("b"));
  tick(candle(6, 110));
  const [a, b] = store.get(trade.positionsAtom);

  store.set(trade.closePositionAtom, { id: "a", fraction: 0.5 });
  const [half, sameB] = store.get(trade.positionsAtom);
  assert.deepEqual([half.remaining, half.realizedPnl, half.unrealizedPnl], [1, 10, 10]);
  assert.equal(half.fills.length, 2);
  assert.equal(half.fills[1].kind, "partial");
  assert.equal(a.fills.length, 1);
  assert.equal(sameB, b);

  store.set(trade.closePositionAtom, { id: "a" });
  const [closed] = store.get(trade.positionsAtom);
  assert.deepEqual([closed.status, closed.remaining, closed.realizedPnl], ["closed", 0, 20]);
  assert.equal(closed.fills.length, 3);
  assert.equal(half.fills.length, 2);
  assert.equal(store.get(trade.equityAtom), 1_020);
});

test("candles of another symbol neither fill, mark nor close a position", () => {
  publish(
    position("open", { stopLoss: 95, takeProfit: 105 }),
    position("order", { status: "pending", type: "stop", entry: 110, fills: [] }),
  );
  const before = store.get(trade.positionsAtom);
  tick(candle(7, 90_000), "BTCUSDT");
  tick(candle(8, 1), "BTCUSDT");
  assert.equal(store.get(trade.positionsAtom), before);
  assert.equal(store.get(trade.equityAtom), 1_000);

  tick(candle(9, 104, 95, 104));
  assert.equal(store.get(trade.positionsAtom)[0].status, "closed", "its own candle still does");
});

test("a position of another symbol is closed by hand at its own price", () => {
  publish(position("a", { symbol: "GBPUSD" }));
  tick(candle(10, 90_000), "BTCUSDT");
  store.set(toasts.toastsAtom, []);
  store.set(trade.closePositionAtom, { id: "a" });
  assert.equal(store.get(trade.positionsAtom)[0].status, "open", "no price, no close");
  assert.equal(store.get(toasts.toastsAtom)[0]?.title, "No price for GBPUSD");

  quote("GBPUSD", 107, 1_800_000_000_000);
  store.set(trade.closePositionAtom, { id: "a" });
  const [closed] = store.get(trade.positionsAtom);
  assert.deepEqual([closed.status, closed.realizedPnl, closed.closeTime], ["closed", 14, 1_800_000_000]);
});

test("a market order never takes the price of the symbol shown before", () => {
  publish();
  tick(candle(11, 90_000), "BTCUSDT");
  const order = { side: "long", type: "market", riskPct: 1, quantity: 1 } as const;
  store.set(trade.placeOrderAtom, { ...order, symbol: "AUDUSD" });
  assert.equal(store.get(trade.positionsAtom).length, 0);
  quote("AUDUSD", 66);
  store.set(trade.placeOrderAtom, { ...order, symbol: "AUDUSD" });
  assert.equal(store.get(trade.positionsAtom)[0].entry, 66);
  store.set(trade.placeOrderAtom, { ...order, symbol: "BTCUSDT" });
  assert.equal(store.get(trade.positionsAtom)[0].entry, 90_000);

  // The Trade workspace has no chart: a live quote is newer than its last candle.
  quote("BTCUSDT", 90_500);
  store.set(trade.placeOrderAtom, { ...order, symbol: "BTCUSDT" });
  assert.equal(store.get(trade.positionsAtom)[0].entry, 90_500);
  tick(candle(12, 80_000), "BTCUSDT");
  quote("BTCUSDT", 80_000, Date.now() - 10 * 60_000);
  tick(candle(12, 81_000), "BTCUSDT");
  const [last] = store.get(trade.positionsAtom);
  store.set(trade.closePositionAtom, { id: last.id });
  const [closed] = store.get(trade.positionsAtom);
  assert.equal(closed.realizedPnl, -9_500, "an old quote is not newer than the candle");
  assert.equal(closed.closeTime, closed.openTime, "never before the entry");
});

test("without a chart the price is the last quote, also in a quiet market", () => {
  publish();
  const quiet = (seconds: number) => Date.now() - 5 * 60_000 + seconds * 1000;
  const barTime = Math.floor(quiet(0) / 1000);
  const shown = () => store.get(trade.tradePriceAtom("NZDUSD"));
  const order = { symbol: "NZDUSD", side: "long", type: "market", riskPct: 1, quantity: 1 } as const;

  quote("NZDUSD", 60, quiet(0));
  tick(candle(barTime, 60), "NZDUSD");
  assert.equal(shown(), 60);

  // The chart leaves the page, its last candle stays. The quotes go on, then nothing for minutes.
  quote("NZDUSD", 61, quiet(10));
  assert.equal(shown(), 61);
  store.set(trade.placeOrderAtom, order);
  assert.equal(store.get(trade.positionsAtom)[0].entry, 61);
  quote("NZDUSD", 63, quiet(20));
  store.set(trade.closePositionAtom, { id: store.get(trade.positionsAtom)[0].id });
  assert.equal(store.get(trade.positionsAtom)[0].realizedPnl, 2);

  // A chart that goes on without quotes is newer; a repeated quote from before its bar is not.
  tick(candle(barTime + 60, 64), "NZDUSD");
  assert.equal(shown(), 64);
  quote("NZDUSD", 62, quiet(30));
  assert.equal(shown(), 64);
  tick(candle(barTime, 90_000), "BTCUSDT");
  assert.equal(shown(), 62, "the candle of another symbol is no price");
});

test("positions follow the live quotes of their own symbol", () => {
  publish(position("a", { symbol: "USDJPY", stopLoss: 95 }), position("b"));
  assert.equal(store.get(trade.livePositionSymbolsAtom), "EURUSD,USDJPY");
  const stop = quotes.followPositionQuotes(["USDJPY"]);
  const read = () => store.get(trade.positionsAtom)[0];
  assert.equal(Object.values(store.get(market.subRefsAtom)).reduce((sum, refs) => sum + refs, 0), 1);

  quote("USDJPY", 90, Date.now() - 10 * 60_000);
  assert.equal(read().status, "open", "an old quote repeated by the feed closes nothing");
  quote("USDJPY", 103);
  assert.equal(read().unrealizedPnl, 6);
  quote("USDJPY", 94);
  assert.deepEqual([read().status, read().realizedPnl], ["closed", -10]);
  assert.equal(store.get(trade.positionsAtom)[1].status, "open");

  stop();
  assert.deepEqual(store.get(market.subRefsAtom), {});
});
