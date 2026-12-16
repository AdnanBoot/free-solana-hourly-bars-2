// Free Solana Hourly Bars Sprint II — trend-dip bot on MACD + RSI.
//
// The bot only ever goes long, never uses leverage and never shorts. Each
// hourly bar it replays the bars the harness sends, keeps one MACD(12, 26,
// 9) and one Wilder RSI(14) per symbol, and buys a dip only when the
// trend has already turned: the MACD line sits above its signal line
// while the RSI is at or under 40. A cheap price with the MACD still below
// its signal is a falling knife, not a bounce, and the bot stays out.
// There is no momentum chase and no breakout buy anywhere in here —
// across the dev window the confirmed dip is the only entry that pays,
// and only when the MACD says the turn is real.
//
// Every held position is re-judged on each bar and sold when any of these
// fires: +3% over its cost, -2.5% under its cost, a 4% pullback from the
// best close since entry, RSI at or over 72, or 24 bars held. A bounce
// that has not paid within a day is not carried into the next leg down.
// Positions are never topped up and never averaged down.
//
// Sizing splits equity five ways, then caps each buy at the harness's 25%
// weight limit and the 1 USDC minimum notional. Replies list sells first
// and buys after them, paid for with cash already in hand — a sell's
// proceeds only fund buys on a later bar. Slippage is capped at 3%, so a
// gapped open refuses the order instead of filling far from the close the
// decision was made on, and a refused order is retried while its signal
// holds. A zero-volume bar signals nothing.
//
// Everything is deterministic: no clock, no environment, no unseeded
// randomness. Decisions come only from the replayed bars, in fixed order,
// with universe order breaking every tie. Indicators run in float64 on
// + - * / alone, so the same bars always produce the same orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";

/** MACD spans, in bars. */
const MACD_FAST = 12;
const MACD_SLOW = 26;
const MACD_SIGNAL = 9;
/** RSI lookback, in bars. */
const RSI_LEN = 14;
/** Buy only while the RSI is at or under this (oversold) with MACD above signal. */
const RSI_BUY_MAX = 40;
/** Sell when the RSI reaches this (overbought). */
const RSI_SELL_MIN = 72;
/** Take profit: position worth this much over its cost (3%). */
const TP_NUM = 103n;
const TP_DEN = 100n;
/** Stop loss: position worth this much under its cost (2.5%). */
const SL_NUM = 975n;
const SL_DEN = 1000n;
/** Trailing stop: sell this far under the peak close since entry (4%). */
const TRAIL_STOP_BPS = 400;
/** Time stop: exit this many bars after the position opened (24). */
const HOLD_LIMIT = 24;
/** Sizing: equity split this many ways (each buy still capped at 25% weight). */
const EQUITY_SPLITS = 5;
/** Most symbols held at once (the universe). */
const MAX_HELD = 7;
/** Slippage caps, in bps. */
const BUY_SLIP_BPS = 300;
const SELL_SLIP_BPS = 300;

interface Tracker {
  /** The first MACD_SLOW closes, until the EMAs seed. */
  seedCloses: number[];
  fastEma: number | null;
  slowEma: number | null;
  /** The first MACD_SIGNAL MACD values, until the signal line seeds. */
  seedMacds: number[];
  signalEma: number | null;
  /** RSI state: previous close, first changes, then Wilder averages. */
  prevClose: number | null;
  seedChanges: number[];
  avgGain: number | null;
  avgLoss: number | null;
}

const trackers = new Map<string, Tracker>();
/** Best close seen while holding a symbol (trailing stop). */
const highs = new Map<string, number>();
/** Bar seq each position first appeared on (time stop). */
const entryBar = new Map<string, number>();
/** Symbols held on the previous batch, to spot fresh fills. */
let heldBefore = new Set<string>();

const average = (xs: readonly number[]): number => xs.reduce((a, x) => a + x, 0) / xs.length;
const emaStep = (prev: number, x: number, bars: number): number => (x - prev) * (2 / (bars + 1)) + prev;

function seriesFor(symbol: string): Tracker {
  let t = trackers.get(symbol);
  if (t === undefined) {
    t = { seedCloses: [], fastEma: null, slowEma: null, seedMacds: [], signalEma: null, prevClose: null, seedChanges: [], avgGain: null, avgLoss: null };
    trackers.set(symbol, t);
  }
  return t;
}

function rsiValue(t: Tracker): number | null {
  if (t.avgGain === null || t.avgLoss === null) return null;
  const moved = t.avgGain + t.avgLoss;
  return moved === 0 ? 50 : (100 * t.avgGain) / moved;
}

/** Fold one bar into its symbol's indicators; true when MACD confirms an oversold dip. */
function ingest(bar: Bar): boolean {
  const t = seriesFor(bar.symbol);
  const c = Number(bar.c);
  if (t.slowEma === null || t.fastEma === null) {
    t.seedCloses.push(c);
    if (t.seedCloses.length === MACD_SLOW) {
      t.slowEma = average(t.seedCloses);
      t.fastEma = average(t.seedCloses.slice(MACD_SLOW - MACD_FAST));
    }
  } else {
    t.fastEma = emaStep(t.fastEma, c, MACD_FAST);
    t.slowEma = emaStep(t.slowEma, c, MACD_SLOW);
  }
  let macd: number | null = null;
  if (t.slowEma !== null && t.fastEma !== null) {
    macd = t.fastEma - t.slowEma;
    if (t.signalEma !== null) {
      t.signalEma = emaStep(t.signalEma, macd, MACD_SIGNAL);
    } else {
      t.seedMacds.push(macd);
      if (t.seedMacds.length === MACD_SIGNAL) t.signalEma = average(t.seedMacds);
    }
  }
  if (t.prevClose !== null) {
    const change = c - t.prevClose;
    if (t.avgGain === null || t.avgLoss === null) {
      t.seedChanges.push(change);
      if (t.seedChanges.length === RSI_LEN) {
        t.avgGain = t.seedChanges.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_LEN;
        t.avgLoss = t.seedChanges.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_LEN;
      }
    } else {
      t.avgGain = (t.avgGain * (RSI_LEN - 1) + (change > 0 ? change : 0)) / RSI_LEN;
      t.avgLoss = (t.avgLoss * (RSI_LEN - 1) + (change < 0 ? -change : 0)) / RSI_LEN;
    }
  }
  t.prevClose = c;

  if (macd === null || t.signalEma === null || bar.v === "0") return false;
  if (macd <= t.signalEma) return false;
  const r = rsiValue(t);
  return r !== null && r <= RSI_BUY_MAX;
}

/** Whether a held position exits on this bar's close. */
function shouldExit(state: BarsState, seq: number, symbol: string, held: { qty: bigint; cost: bigint }): boolean {
  const r = rsiValue(seriesFor(symbol));
  if (r !== null && r >= RSI_SELL_MIN) return true;
  const value = state.value(symbol, held.qty);
  if (value * TP_DEN >= held.cost * TP_NUM) return true;
  if (value * SL_DEN <= held.cost * SL_NUM) return true;
  const peak = highs.get(symbol);
  const now = state.close(symbol);
  if (peak !== undefined && now !== null && Number(now) < peak * (1 - TRAIL_STOP_BPS / 10000)) return true;
  const since = entryBar.get(symbol);
  if (since !== undefined && seq - since >= HOLD_LIMIT) return true;
  return false;
}

/** Refresh each held symbol's peak close; drop bookkeeping for sold symbols. */
function refreshPeaks(state: BarsState): void {
  for (const symbol of state.positions.keys()) {
    const now = state.close(symbol);
    if (now === null) continue;
    const close = Number(now);
    if (!heldBefore.has(symbol)) highs.set(symbol, close);
    const peak = highs.get(symbol);
    if (peak !== undefined && close > peak) highs.set(symbol, close);
  }
  for (const symbol of heldBefore) {
    if (!state.positions.has(symbol)) {
      highs.delete(symbol);
      entryBar.delete(symbol);
    }
  }
  heldBefore = new Set(state.positions.keys());
}

function handleBatch(state: BarsState, batch: { seq: number; bars: Bar[]; fills: { side: string; status: string; symbol: string }[] }): (SellInput | BuyInput)[] {
  for (const f of batch.fills) {
    if (f.side === "buy" && f.status === "filled") entryBar.set(f.symbol, batch.seq);
  }
  const dips = new Map<string, boolean>();
  for (const bar of batch.bars) dips.set(bar.symbol, ingest(bar));
  refreshPeaks(state);

  if (state.warmingUp) return [];

  const { caps, fees } = state.hello;
  const exitOrders: SellInput[] = [];
  const buyCandidates: string[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (!dips.has(symbol)) continue;
    const held = state.positions.get(symbol);
    if (held !== undefined) {
      if (shouldExit(state, batch.seq, symbol, held)) {
        exitOrders.push({ side: "sell", symbol, qty: held.qty, max_slippage_bps: SELL_SLIP_BPS });
      }
    } else if (dips.get(symbol)) {
      buyCandidates.push(symbol);
    }
  }

  const orders: (SellInput | BuyInput)[] = exitOrders.slice(0, caps.max_orders_per_bar);
  const slots = Math.min(MAX_HELD, state.hello.symbols.length, caps.max_open_positions);
  const perSlot = state.equity / BigInt(EQUITY_SPLITS);
  const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  let openSlots = slots - state.positions.size;
  let spendable = state.cash;
  for (const symbol of buyCandidates) {
    if (openSlots <= 0 || orders.length >= caps.max_orders_per_bar) break;
    let slice = perSlot < weightCap ? perSlot : weightCap;
    if (spendable < slice) slice = spendable;
    if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
    orders.push({ side: "buy", symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIP_BPS });
    spendable -= slice;
    openSlots--;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    return handleBatch(state, batch);
  },
});
