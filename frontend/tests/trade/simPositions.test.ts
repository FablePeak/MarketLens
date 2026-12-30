import "../shims/alias";
import assert from "node:assert/strict";
import test from "node:test";
import { getDefaultStore } from "jotai";
import type { Candle, OrderRequest, Position } from "../../src/types";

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

function quote(symbol: string, bid: number, timestamp = Date.now(), ask?: number) {
  store.set(market.updateQuoteAtom, { symbol, last: bid + 1, bid, ask, change: 0, changePct: 0, volume: 0, timestamp });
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
  const shown = () => store.get(trade.tradePriceAtom("NZDUSD", "short"));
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

test("a buy pays the ask and a sell gets the bid, at the entry and at the close", () => {
  publish();
  const order = { symbol: "EURGBP", type: "market", riskPct: 1, quantity: 1 } as const;
  const read = () => store.get(trade.positionsAtom)[0];
  quote("EURGBP", 0.85018, Date.now(), 0.85018 + 0.00012);
  assert.equal(store.get(trade.tradePriceAtom("EURGBP", "long")), 0.8503);
  assert.equal(store.get(trade.tradePriceAtom("EURGBP", "short")), 0.85018);
  store.set(trade.placeOrderAtom, { ...order, side: "long" });
  assert.equal(read().entry, 0.8503, "the price on the button, without a rounding rest");

  quote("EURGBP", 100, Date.now(), 102);
  store.set(trade.placeOrderAtom, { ...order, side: "long" });
  assert.deepEqual([read().entry, read().fills[0].price, read().unrealizedPnl], [102, 102, -2]);
  store.set(trade.closePositionAtom, { id: read().id });
  assert.equal(read().realizedPnl, -2);

  store.set(trade.placeOrderAtom, { ...order, side: "short", quantity: 2 });
  assert.deepEqual([read().entry, read().unrealizedPnl], [100, -4]);
  store.set(trade.closePositionAtom, { id: read().id, fraction: 0.5 });
  assert.deepEqual([read().fills[1].price, read().realizedPnl, read().unrealizedPnl], [102, -2, -2]);

  // The chart's candle is newer than the quote: it is a bid, the last spread comes on top.
  quote("EURGBP", 100, Date.now() - 10 * 60_000, 102);
  tick(candle(Math.floor(Date.now() / 1000), 90), "EURGBP");
  assert.equal(read().unrealizedPnl, 8);
  store.set(trade.closePositionAtom, { id: read().id });
  assert.deepEqual([read().fills[2].price, read().realizedPnl], [92, 6]);
});

test("buy orders and the exits of a short wait for the ask, those of a long for the bid", () => {
  const pending: Partial<Position> = { status: "pending", fills: [] };
  const reached = (side: Position["side"], patch: Partial<Position>, bid: number) => {
    publish(position("a", { symbol: "EURCHF", side, ...patch }));
    quote("EURCHF", bid, Date.now(), bid + 2);
    tick(candle(20, bid), "EURCHF");
    const [after] = store.get(trade.positionsAtom);
    return after.fills.length > (patch.fills ?? [1]).length ? after.fills.at(-1)!.price : null;
  };
  // [side, order or bracket, last bid that does nothing, bid that reaches it, price]
  const cases: [Position["side"], Partial<Position>, number, number, number][] = [
    ["long", { ...pending, type: "limit", entry: 98 }, 97, 96, 98],
    ["long", { ...pending, type: "stop", entry: 105 }, 102, 103, 105],
    ["short", { stopLoss: 110 }, 107, 108, 110],
    ["short", { takeProfit: 90 }, 89, 88, 90],
    ["short", { ...pending, type: "limit", entry: 105 }, 104, 105, 105],
    ["short", { ...pending, type: "stop", entry: 98 }, 99, 98, 98],
    ["long", { stopLoss: 95 }, 96, 95, 95],
    ["long", { takeProfit: 108 }, 107, 108, 108],
  ];
  for (const [side, patch, before, at, price] of cases) {
    const name = `${side} ${JSON.stringify(patch)}`;
    assert.equal(reached(side, patch, before), null, `${name} at ${before}`);
    assert.equal(reached(side, patch, at), price, `${name} at ${at}`);
  }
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

  publish(position("short", { symbol: "USDJPY", side: "short" }));
  quote("USDJPY", 90, Date.now(), 91);
  assert.equal(read().unrealizedPnl, 18, "a short is bought back at the ask");
  quote("USDJPY", 90, Date.now(), 93);
  assert.equal(read().unrealizedPnl, 14, "also when only the spread changes");

  stop();
  assert.deepEqual(store.get(market.subRefsAtom), {});
});

const NOW = Math.floor(Date.now() / 1000);
/** The running 1H bar: it was at 101 and 90 before any order of these tests. */
const HOUR_AGO = NOW - 3_600;
const old = (patch: Partial<Candle> = {}): Candle =>
  ({ time: HOUR_AGO, open: 100, high: 101, low: 90, close: 100, volume: 1, ...patch });
const first = () => store.get(trade.positionsAtom)[0];
let symbols = 0;

/** An order at a bid of 100 for a symbol that no other case used. */
function placed(side: Position["side"], patch: Partial<OrderRequest>, { seen = false, ask = 100 } = {}) {
  const symbol = `TEST${symbols += 1}`;
  publish();
  quote(symbol, 100, NOW * 1000, ask);
  if (seen) tick(old(), symbol);
  store.set(trade.placeOrderAtom, { symbol, side, type: "market", riskPct: 1, quantity: 1, ...patch });
  return symbol;
}

/** [side, order, what the running bar adds after the order, the price it is filled or closed at] */
const REACHED_BEFORE: [Position["side"], Partial<OrderRequest>, Partial<Candle>, number][] = [
  ["long", { stopLoss: 95 }, { low: 89 }, 95],
  ["long", { stopLoss: 95 }, { close: 94 }, 95],
  ["long", { takeProfit: 100.5 }, { high: 102 }, 100.5],
  ["short", { stopLoss: 100.5 }, { high: 102 }, 100.5],
  ["short", { takeProfit: 95 }, { low: 89 }, 95],
  ["long", { type: "limit", price: 95 }, { low: 89 }, 95],
  ["long", { type: "stop", price: 100.5 }, { high: 102 }, 100.5],
  ["short", { type: "limit", price: 100.5 }, { high: 102 }, 100.5],
  ["short", { type: "stop", price: 95 }, { close: 94 }, 95],
];

test("what the running bar did before an order neither fills, stops nor targets it; what it adds does", () => {
  for (const seen of [false, true]) {
    for (const [side, order, adds, price] of REACHED_BEFORE) {
      const name = `${side} ${JSON.stringify(order)}, chart ${seen ? "before" : "after"} the order`;
      const symbol = placed(side, order, { seen });
      const { status, fills } = first();
      tick(old(), symbol);
      tick(old({ volume: 2 }), symbol);
      assert.deepEqual([first().status, first().fills.length], [status, fills.length], name);
      tick(old(adds), symbol);
      assert.equal(first().fills.at(-1)?.price, price, `${name}, then ${JSON.stringify(adds)}`);
      assert.equal(first().fills.length, fills.length + 1, name);
    }
  }
});

test("the ask judges what the running bar adds for a buy and for the exit of a short", () => {
  const symbol = placed("short", { stopLoss: 103 }, { ask: 101 });
  tick(old({ high: 104 }), symbol);
  tick(old({ high: 104, close: 101.5 }), symbol);
  assert.equal(first().status, "open");
  tick(old({ high: 104, close: 102 }), symbol);
  assert.deepEqual([first().status, first().fills.at(-1)?.price], ["closed", 103]);
});

test("a bar that opened after the order counts in full, also when it is seen late", () => {
  for (const [side, order, , price] of REACHED_BEFORE) {
    const symbol = placed(side, order);
    tick(old({ time: NOW + 60 }), symbol);
    assert.equal(first().fills.at(-1)?.price, price, `${side} ${JSON.stringify(order)}`);
  }
});

test("an order that fills in the running bar is not stopped by what the bar did before the fill", () => {
  const order = { type: "stop", price: 110, stopLoss: 95 } as const;
  const later = { time: NOW + 60 };
  const symbol = placed("long", order);
  tick(old({ ...later, low: 94 }), symbol);
  tick(old({ ...later, low: 94, high: 111, close: 111 }), symbol);
  assert.deepEqual([first().status, first().fills.length], ["open", 1]);
  tick(old({ ...later, low: 94, high: 112, close: 100 }), symbol);
  assert.equal(first().status, "open");
  tick(old({ ...later, low: 93, high: 112, close: 100 }), symbol);
  assert.deepEqual([first().status, first().realizedPnl], ["closed", -15]);

  // Filled by a quote of its own symbol, between two updates of the chart.
  const quoted = placed("long", order);
  tick(old({ low: 94 }), quoted);
  const stop = quotes.followPositionQuotes([quoted]);
  quote(quoted, 111);
  stop();
  tick(old({ low: 94, high: 111, close: 111 }), quoted);
  assert.deepEqual([first().status, first().fills.length], ["open", 1]);
});

test("a chart that comes back does not judge an order by what happened before it", () => {
  // The chart leaves the page, the market goes to 90 and back, then the order comes.
  const symbol = `TEST${symbols += 1}`;
  publish();
  quote(symbol, 100, (NOW - 60) * 1000);
  tick(old({ low: 99 }), symbol);
  quote(symbol, 100, (NOW - 30) * 1000);
  store.set(trade.placeOrderAtom, { symbol, side: "long", type: "market", riskPct: 1, quantity: 1, stopLoss: 95 });
  quote(symbol, 100, NOW * 1000);

  // First its stored bars, then those of the server.
  store.set(trade.setTradeMarketAtom, { symbol, candle: old({ low: 94, close: 94 }), outdated: true });
  assert.equal(first().status, "open", "an old close is no price");
  tick(old(), symbol);
  assert.equal(first().status, "open", "the server's low is older than the order");
  tick(old({ low: 89 }), symbol);
  assert.equal(first().status, "closed");

  // Outdated or not, a bar from after the order has only later prices.
  const next = placed("long", { stopLoss: 95 });
  store.set(trade.setTradeMarketAtom, { symbol: next, candle: old({ time: NOW + 60 }), outdated: true });
  assert.equal(first().status, "closed");
});

test("an order in a closed market is not judged by the last bar of a shorter interval", () => {
  const symbol = `TEST${symbols += 1}`;
  const lastQuote = NOW - 86_400;
  publish();
  quote(symbol, 100, lastQuote * 1000);
  tick(old({ time: lastQuote - 50_000 }), symbol);
  store.set(trade.placeOrderAtom, { symbol, side: "long", type: "market", riskPct: 1, quantity: 1, stopLoss: 95 });
  assert.equal(first().openTime, lastQuote);
  tick(old({ time: lastQuote - 1_000 }), symbol);
  assert.equal(first().status, "open");
});

test("an order for a symbol without any price yet does not count the bar its chart then shows", () => {
  const symbol = `TEST${symbols += 1}`;
  publish();
  store.set(trade.placeOrderAtom, { symbol, side: "long", type: "limit", price: 95, riskPct: 1, quantity: 1 });
  quote(symbol, 100);
  tick(old(), symbol);
  assert.equal(first().status, "pending");
  tick(old({ low: 89 }), symbol);
  assert.deepEqual([first().status, first().entry], ["open", 95]);
});

test("the close of a bar that stands still is older than a live quote", () => {
  // Daily bars of a US stock keep the regular close, its quotes go on.
  const symbol = placed("long", { stopLoss: 95 });
  tick(old({ close: 94 }), symbol);
  assert.deepEqual([first().status, first().unrealizedPnl], ["open", 0]);
});
