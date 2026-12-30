"use client";
import { atom, getDefaultStore, type Atom, type Getter } from "jotai";
import { useAtomValue } from "jotai";
import { useMemo } from "react";
import type { Candle, MarketQuote, OrderPrefill, OrderRequest, Position, Side } from "@/types";
import {
  checkExit,
  checkPendingTrigger,
  computeRisk,
  pricesSince,
  realizedFor,
  rMultiple,
  unrealized,
  type SeenBar,
} from "@/services/tradeEngine";
import { uid } from "@/utils/id";
import { addJournalEntryAtom } from "./journalStore";
import { marketQuoteAtom } from "./marketDataStore";
import { pushToastAtom } from "./toastStore";
import { logAtom } from "./uiStore";
import { isLiveAlertQuote } from "@/services/alertConditions";
import { normalizeAlertSymbol } from "@/services/alertSymbols";
import { serverNow } from "@/services/market-data/serverClock";
import { resolveMarketSymbolId } from "@/services/market-data/symbols";
import {
  positionToWrite,
  resetSimAccount,
  upsertSimPosition,
  type SimAccount,
} from "@/services/api/resources/simTradingApi";
import { reportFrontendError } from "@/services/feedback/errorReporter";

const STARTING_EQUITY = 10_000;

// ── Individual state atoms ───────────────────────────────────────────────────
export const equityAtom = atom(STARTING_EQUITY);
export const startingEquityAtom = atom(STARTING_EQUITY);
export const positionsAtom = atom<Position[]>([]);
export const activeSimAccountAtom = atom<SimAccount | null>(null);
export const activeSimOwnerAtom = atom<string | null>(null);
export const simTradingHydratedAtom = atom(false);
export const simMutationVersionAtom = atom(0);
export const priceAtom = atom(0);
export const timeAtom = atom(0);
export const tradeSymbolAtom = atom("");
/** Time (ms) of the symbol's quote when the chart gave its last candle. */
const quoteTimeAtCandleAtom = atom(0);
/** The chart's running bar as the positions of its symbol were last judged by it. */
const seenBarAtom = atom<(SeenBar & { market: string }) | null>(null);
const orderPrefillVersionAtom = atom(0);
export type OrderPrefillState = OrderPrefill & { version: number };
export const orderPrefillAtom = atom<OrderPrefillState | null>(null);

const pendingRemoteSync = new Map<string, ReturnType<typeof setTimeout>>();
const remoteSyncQueues = new Map<string, Promise<void>>();

function enqueueRemote(accountId: string, task: () => Promise<void>): Promise<void> {
  const previous = remoteSyncQueues.get(accountId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  remoteSyncQueues.set(accountId, next);
  void next.then(
    () => { if (remoteSyncQueues.get(accountId) === next) remoteSyncQueues.delete(accountId); },
    () => { if (remoteSyncQueues.get(accountId) === next) remoteSyncQueues.delete(accountId); },
  );
  return next;
}

function cancelDebouncedSync(accountId: string) {
  for (const [key, timer] of pendingRemoteSync) {
    if (!key.startsWith(`${accountId}:`)) continue;
    clearTimeout(timer);
    pendingRemoteSync.delete(key);
  }
}

function syncPosition(accountId: string | undefined, position: Position, immediate = false) {
  if (!accountId || typeof window === "undefined") return;
  const key = `${accountId}:${position.id}`;
  const existing = pendingRemoteSync.get(key);
  if (existing) clearTimeout(existing);
  const run = () => {
    pendingRemoteSync.delete(key);
    void enqueueRemote(accountId, async () => {
      try {
        await upsertSimPosition(accountId, positionToWrite(position));
        const store = getDefaultStore();
        store.set(simMutationVersionAtom, store.get(simMutationVersionAtom) + 1);
      } catch (error) {
        reportFrontendError(error, { title: "Trade sync failed", logPrefix: "Sim position sync failed" });
      }
    });
  };
  if (immediate) run();
  else pendingRemoteSync.set(key, setTimeout(run, 500));
}

/** A position saved as `EURUSD` belongs to the broker's `EURUSDm`, as in the chart. */
function positionMarket(symbol: string): string {
  return normalizeAlertSymbol(resolveMarketSymbolId(symbol));
}

/** The price candles are built from: the bid, or the last trade of a feed without one. */
export function quoteMark(quote: MarketQuote | undefined): number | null {
  const price = quote?.bid || quote?.last;
  return price && Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * What a buyer pays while the candles are at `price`: the spread of the symbol's
 * last quote comes on top. A feed without bid and ask has one price for both.
 */
function buyPrice(price: number, quote: MarketQuote | undefined): number {
  if (!quote?.bid || !quote.ask || !(quote.ask > quote.bid)) return price;
  // 1.00001 + 1.00002 - 1.00001 is 1.0000199999999997.
  return Number((price + quote.ask - quote.bid).toPrecision(12));
}

const closingSide = (position: Position): Side => (position.side === "long" ? "short" : "long");

/**
 * The latest price for a buy ("long") or a sell of a symbol: its live quote, else
 * what came last, the quote or the candle of a chart with this symbol. The Trade
 * page takes the chart off the page: its candle stands still there, and a quiet
 * market has no live quote.
 */
function latestMark(get: Getter, symbol: string, side: Side): { price: number; time: number } | null {
  const quote = get(marketQuoteAtom(positionMarket(symbol)));
  const mark = latestBid(get, symbol, quote);
  return mark && side === "long" ? { ...mark, price: buyPrice(mark.price, quote) } : mark;
}

function latestBid(
  get: Getter,
  symbol: string,
  quote: MarketQuote | undefined,
): { price: number; time: number } | null {
  const price = quoteMark(quote);
  const quoted = quote && price
    ? { price, time: Math.floor(quote.timestamp / 1000) }
    : null;
  if (quote && quoted && isLiveAlertQuote(quote.timestamp, Date.now())) return quoted;
  if (get(priceAtom) <= 0 || positionMarket(symbol) !== positionMarket(get(tradeSymbolAtom))) return quoted;
  // A feed can repeat a quote from before the candle.
  const quoteIsLater = quote && quoted &&
    quote.timestamp > get(quoteTimeAtCandleAtom) && quoted.time >= get(timeAtom);
  if (quoteIsLater) return quoted;
  // The candle's own time is when its bar opened, maybe long before this price.
  return { price: get(priceAtom), time: Math.max(get(timeAtom), Math.floor(get(quoteTimeAtCandleAtom) / 1000)) };
}

const tradePriceAtoms = new Map<string, Atom<number>>();

/** The price a simulator order of this symbol and side gets now; 0 without one. */
export function tradePriceAtom(symbol: string, side: Side): Atom<number> {
  const key = `${side}:${symbol}`;
  const cached = tradePriceAtoms.get(key);
  if (cached) return cached;
  const selected = atom((get) => latestMark(get, symbol, side)?.price ?? 0);
  tradePriceAtoms.set(key, selected);
  return selected;
}

function noPriceToast(symbol: string) {
  return {
    title: `No price for ${symbol}`,
    message: "Open its chart and try again.",
    variant: "warn" as const,
  };
}

/** Symbols with an open or pending position, as one sorted key. */
export const livePositionSymbolsAtom = atom((get) => {
  const symbols = get(positionsAtom)
    .filter((position) => position.status === "open" || position.status === "pending")
    .map((position) => position.symbol);
  return [...new Set(symbols)].sort().join(",");
});

// ── Write atoms (actions) ────────────────────────────────────────────────────

/** When an update of a candle was made, as far as known: its own time is when the bar opened. */
function updateTime(candle: Candle, quote: MarketQuote | undefined): number {
  return Math.max(candle.time, Math.floor((quote?.timestamp ?? 0) / 1000));
}

/**
 * Feed the latest candle of the chart: its price is the mark for new orders.
 * `outdated`: the bar may lack prices the market already had (a stored window
 * shown before its read), so what it gains next can be older than a position.
 */
export const setTradeMarketAtom = atom(
  null,
  (get, set, payload: { symbol: string; candle: Candle; outdated?: boolean }) => {
    const { symbol, candle, outdated } = payload;
    const market = positionMarket(symbol);
    const quote = get(marketQuoteAtom(market));
    set(quoteTimeAtCandleAtom, quote?.timestamp ?? 0);
    set(tradeSymbolAtom, symbol);
    set(priceAtom, candle.close);
    set(timeAtom, candle.time);
    set(advancePositionsAtom, payload);
    if (outdated) return;
    const { time, high, low, close } = candle;
    set(seenBarAtom, { market, time, high, low, close, asOf: updateTime(candle, quote) });
  },
);

/**
 * Refresh the marks of one symbol's positions and process their pending/exit
 * triggers, each by the prices since it exists (`pricesSince`). Candles are
 * bids: whatever buys (a long's entry, a short's exit) is judged by the same
 * prices at the ask.
 */
export const advancePositionsAtom = atom(
  null,
  (get, set, payload: { symbol: string; candle: Candle; outdated?: boolean }) => {
    const { symbol, candle, outdated } = payload;
    const market = positionMarket(symbol);
    const quote = get(marketQuoteAtom(market));
    const time = updateTime(candle, quote);
    const lastSeen = get(seenBarAtom);
    const seen = lastSeen?.market === market && lastSeen.time === candle.time ? lastSeen : null;
    const price = latestBid(get, symbol, quote)?.price ?? candle.close;
    const forSide = (prices: Candle, side: Side): Candle => side === "short" ? prices : {
      ...prices,
      open: buyPrice(prices.open, quote),
      high: buyPrice(prices.high, quote),
      low: buyPrice(prices.low, quote),
      close: buyPrice(prices.close, quote),
    };
    const isOwn = (position: Position) => positionMarket(position.symbol) === market;
    const current = get(positionsAtom);
    const justClosed: Position[] = [];
    let equityDelta = 0;

    const next = current.map((position) => {
      let p = position;
      if ((p.status !== "open" && p.status !== "pending") || !isOwn(p)) return p;
      const openedLater = candle.time > p.openTime;
      if (outdated && !openedLater) return p;
      let prices = pricesSince(p.openTime, candle, seen, price);
      // Never before the entry, also when a clock disagrees.
      const eventTime = Math.max(time, p.openTime);
      if (p.status === "pending") {
        const trig = checkPendingTrigger(p, forSide(prices, p.side));
        if (trig?.type === "fill") {
          p = {
            ...p,
            status: "open",
            openTime: eventTime,
            fills: [
              ...p.fills,
              { time: eventTime, price: trig.price, quantity: p.quantity, kind: "open" },
            ],
          };
          // What the bar already had at its last update came before this fill.
          if (openedLater && seen) prices = pricesSince(seen.time, candle, seen, price);
          getDefaultStore().set(
            logAtom,
            "info",
            `${p.side.toUpperCase()} ${p.symbol} filled @ ${trig.price}`,
          );
        }
      }
      if (p.status !== "open") return p;

      const exitCandle = forSide(prices, closingSide(p));
      const exit = checkExit(p, exitCandle);
      if (!exit) {
        const unrealizedPnl = unrealized(p, exitCandle.close);
        return unrealizedPnl === p.unrealizedPnl ? p : { ...p, unrealizedPnl };
      }
      const pnl = realizedFor(p, exit.price, p.remaining);
      equityDelta += pnl;
      const closed: Position = {
        ...p,
        status: "closed",
        closeTime: eventTime,
        realizedPnl: p.realizedPnl + pnl,
        unrealizedPnl: 0,
        remaining: 0,
        fills: [
          ...p.fills,
          { time: eventTime, price: exit.price, quantity: -p.remaining, kind: "close" },
        ],
      };
      justClosed.push(closed);
      getDefaultStore().set(
        logAtom,
        exit.type === "target" ? "info" : "warn",
        `${p.symbol} ${exit.type} hit @ ${exit.price} (${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)})`,
      );
      return closed;
    });
    // This runs on every candle update: a new array for the same positions
    // would re-render every reader of positionsAtom, also without a trade.
    const positions = next.some((p, index) => p !== current[index]) ? next : current;

    justClosed.forEach((p) => journalize(p));

    set(positionsAtom, positions);
    set(equityAtom, get(equityAtom) + equityDelta);
    const accountId = get(activeSimAccountAtom)?.id;
    for (const position of positions) {
      if (!isOwn(position)) continue;
      if (position.status === "open" || position.status === "pending" || justClosed.includes(position)) {
        syncPosition(accountId, position, position.status === "closed");
      }
    }
  },
);

export const placeOrderAtom = atom(null, (get, set, order: OrderRequest) => {
  const symbol = order.symbol || get(tradeSymbolAtom);
  // The chart may still hold the candle of the symbol shown before.
  const mark = latestMark(get, symbol, order.side);
  const price = mark?.price ?? 0;
  // A symbol without any price yet: the chart's time belongs to another one.
  const time = mark?.time ?? Math.floor(serverNow() / 1000);
  const equity = get(equityAtom);
  const entryPrice = order.price ?? price;
  const risk = computeRisk(order, price, equity);
  const isMarket = order.type === "market";
  if (isMarket ? !mark : !entryPrice) {
    set(pushToastAtom, noPriceToast(symbol));
    return;
  }

  const pos: Position = {
    id: uid("pos"),
    symbol,
    side: order.side,
    type: order.type,
    status: isMarket ? "open" : "pending",
    entry: isMarket ? price : entryPrice,
    quantity: risk.positionSize,
    remaining: risk.positionSize,
    stopLoss: order.stopLoss,
    takeProfit: order.takeProfit,
    riskPct: order.riskPct,
    riskAmount: risk.riskAmount,
    openTime: time,
    realizedPnl: 0,
    unrealizedPnl: 0,
    fills: isMarket
      ? [{ time, price, quantity: risk.positionSize, kind: "open" }]
      : [],
    notes: order.notes,
  };
  // The spread is lost at once, also when no quote comes for a while.
  if (isMarket) {
    pos.unrealizedPnl = unrealized(pos, latestMark(get, symbol, closingSide(pos))?.price ?? price);
  }

  set(positionsAtom, [pos, ...get(positionsAtom)]);
  syncPosition(get(activeSimAccountAtom)?.id, pos, true);
  getDefaultStore().set(
    logAtom,
    "info",
    `${isMarket ? "Market" : order.type} ${order.side.toUpperCase()} ${pos.symbol} ${risk.positionSize.toFixed(4)} @ ${pos.entry.toFixed(5)}`,
  );
});

export const closePositionAtom = atom(
  null,
  (get, set, payload: { id: string; fraction?: number }) => {
    const { id, fraction = 1 } = payload;
    const current = get(positionsAtom);
    const open = current.find((x) => x.id === id);
    if (!open || open.status !== "open") return;
    const mark = latestMark(get, open.symbol, closingSide(open));
    if (!mark) {
      set(pushToastAtom, noPriceToast(open.symbol));
      return;
    }
    const { price, time } = mark;
    const p: Position = { ...open, fills: [...open.fills] };

    const qty = Math.min(p.remaining, p.remaining * fraction);
    const pnl = realizedFor(p, price, qty);
    p.realizedPnl += pnl;
    p.remaining -= qty;
    p.fills.push({
      time,
      price,
      quantity: -qty,
      kind: p.remaining > 1e-9 ? "partial" : "close",
    });

    if (p.remaining <= 1e-9) {
      p.remaining = 0;
      p.status = "closed";
      p.closeTime = Math.max(time, p.openTime);
      p.unrealizedPnl = 0;
      journalize(p);
    } else {
      p.unrealizedPnl = unrealized(p, price);
    }

    set(positionsAtom, current.map((x) => (x.id === id ? p : x)));
    set(equityAtom, get(equityAtom) + pnl);
    syncPosition(get(activeSimAccountAtom)?.id, p, true);
    getDefaultStore().set(
      logAtom,
      "info",
      `Closed ${(fraction * 100).toFixed(0)}% ${p.symbol} (${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)})`,
    );
  },
);

export const cancelPendingAtom = atom(null, (get, set, id: string) => {
  let cancelled: Position | undefined;
  set(
    positionsAtom,
    get(positionsAtom).map((p) => {
      if (p.id !== id || p.status !== "pending") return p;
      cancelled = { ...p, status: "cancelled" as const };
      return cancelled;
    }),
  );
  if (cancelled) syncPosition(get(activeSimAccountAtom)?.id, cancelled, true);
});

export const closeAllAtom = atom(null, (get, set) => {
  const positions = get(positionsAtom);
  for (const p of positions.filter((p) => p.status === "open")) {
    set(closePositionAtom, { id: p.id, fraction: 1 });
  }
});

export const resetTradeAtom = atom(null, (get, set) => {
  set(positionsAtom, []);
  set(equityAtom, get(startingEquityAtom));
  set(priceAtom, 0);
  set(timeAtom, 0);
  set(tradeSymbolAtom, "");
  set(orderPrefillAtom, null);
  set(orderPrefillVersionAtom, get(orderPrefillVersionAtom) + 1);
});

export const resetPersistedTradeAtom = atom(null, async (get, set) => {
  const account = get(activeSimAccountAtom);
  set(resetTradeAtom);
  if (!account) return;
  try {
    cancelDebouncedSync(account.id);
    let updated: SimAccount | undefined;
    await enqueueRemote(account.id, async () => { updated = await resetSimAccount(account.id); });
    if (!updated) return;
    set(activeSimAccountAtom, updated);
    set(simMutationVersionAtom, get(simMutationVersionAtom) + 1);
  } catch (error) {
    reportFrontendError(error, { title: "Account reset failed", logPrefix: "Sim account reset failed" });
  }
});

export const applyRemoteSimTradingAtom = atom(
  null,
  (_get, set, payload: { ownerId: string; account: SimAccount; positions: Position[] }) => {
    set(activeSimOwnerAtom, payload.ownerId);
    set(activeSimAccountAtom, payload.account);
    set(startingEquityAtom, payload.account.startingEquity);
    set(equityAtom, payload.account.equity);
    set(positionsAtom, payload.positions);
    set(simTradingHydratedAtom, true);
  },
);

export const clearRemoteSimTradingAtom = atom(null, (_get, set) => {
  const account = _get(activeSimAccountAtom);
  if (account) cancelDebouncedSync(account.id);
  set(startingEquityAtom, STARTING_EQUITY);
  set(resetTradeAtom);
  set(activeSimAccountAtom, null);
  set(activeSimOwnerAtom, null);
  set(simTradingHydratedAtom, false);
});

export const setOrderPrefillAtom = atom(
  null,
  (get, set, prefill: OrderPrefill) => {
    const version = get(orderPrefillVersionAtom) + 1;
    set(orderPrefillVersionAtom, version);
    set(orderPrefillAtom, { ...prefill, version });
  },
);

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Persist a closed position as a journal entry. */
function journalize(p: Position) {
  if (p.status !== "closed") return;
  const closeFills = p.fills.filter((f) => f.kind !== "open");
  const exitQty =
    closeFills.reduce((s, f) => s + Math.abs(f.quantity), 0) || p.quantity;
  const exitPrice =
    closeFills.reduce((s, f) => s + f.price * Math.abs(f.quantity), 0) /
    (exitQty || 1);

  getDefaultStore().set(addJournalEntryAtom, {
    id: uid("jrn"),
    symbol: p.symbol,
    side: p.side,
    entryTime: p.openTime,
    exitTime: p.closeTime ?? p.openTime,
    entryPrice: p.entry,
    exitPrice,
    quantity: p.quantity,
    pnl: p.realizedPnl,
    rr: rMultiple(p.realizedPnl, p.riskAmount),
    riskAmount: p.riskAmount,
    notes: p.notes,
  });
}

// ── Combined state (read-only derived atom) ──────────────────────────────────
export interface TradeState {
  equity: number;
  startingEquity: number;
  positions: Position[];
  price: number;
  time: number;
  symbol: string;
}

export interface TradeActions {
  setMarket: (symbol: string, candle: Candle) => void;
  place: (order: OrderRequest) => void;
  closePosition: (id: string, fraction?: number) => void;
  cancelPending: (id: string) => void;
  closeAll: () => void;
  reset: () => void;
}

type TradeStoreInterface = TradeState & TradeActions;

const tradeStateAtom = atom<TradeState>((get) => ({
  equity: get(equityAtom),
  startingEquity: get(startingEquityAtom),
  positions: get(positionsAtom),
  price: get(priceAtom),
  time: get(timeAtom),
  symbol: get(tradeSymbolAtom),
}));

const tradeCombinedAtom = atom<TradeStoreInterface>((get) => {
  const state = get(tradeStateAtom);
  const store = getDefaultStore();
  return {
    ...state,
    setMarket: (symbol, candle) =>
      store.set(setTradeMarketAtom, { symbol, candle }),
    place: (order) => store.set(placeOrderAtom, order),
    closePosition: (id, fraction = 1) =>
      store.set(closePositionAtom, { id, fraction }),
    cancelPending: (id) => store.set(cancelPendingAtom, id),
    closeAll: () => store.set(closeAllAtom),
    reset: () => store.set(resetTradeAtom),
  };
});

// ── Compatibility hook ───────────────────────────────────────────────────────
export function useTradeStore(): TradeStoreInterface;
export function useTradeStore<T>(
  selector: (state: TradeStoreInterface) => T,
): T;
export function useTradeStore<T>(
  selector?: (state: TradeStoreInterface) => T,
): TradeStoreInterface | T {
  const combined = useAtomValue(tradeCombinedAtom);
  // One unconditional hook: without a selector the whole state comes back.
  return useMemo(() => (selector ? selector(combined) : combined), [combined, selector]);
}

// ── Non-React accessor ───────────────────────────────────────────────────────
export function getTradeState(): TradeStoreInterface {
  return getDefaultStore().get(tradeCombinedAtom);
}
