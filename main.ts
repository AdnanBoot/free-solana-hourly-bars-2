// Free Solana Hourly Bars Sprint II — MACD trend + RSI dip bot.
//
// Long only, no leverage, no shorts. Every hourly bar the bot replays the
// bars the harness sends and keeps, per symbol, a MACD(12, 26, 9) and a
// Wilder RSI(14). It buys only an oversold dip inside an upturning trend:
// the MACD sits above its signal line while the RSI is under 40. A dip
// with the MACD under its signal line is a falling knife, not a bounce,
// and the bot leaves it alone. Nothing else enters: no momentum chase, no
// breakout buy. On the dev window the dip is the only entry with a
// positive expectancy, and only when the MACD confirms the turn.
//
// Exits, checked on every bar: take profit at +3% over cost, stop at
// -2.5%, a 4% trailing stop under the peak close since entry, RSI over 72,
// or a 24-bar time stop. A bounce that does not pay within a day is not
// held into the next leg down. A position is never resized and never
// averaged down.
//
// Sizing: equity over the 7 symbols, capped by the harness's 25% per-symbol
// weight cap and the 1 USDC minimum notional. Sells go out first in a reply
// and buys behind them, funded by the cash already on hand (a sell's
// proceeds only fund the next bar's buys). Slippage is capped at 3% so a
// gapped open refuses the order instead of filling it far from the close the
// decision was made on; a refused order is retried while its signal holds.
// A bar with zero volume signals nothing.
//
// Deterministic: no clock, no environment, no unseeded randomness. All
// decisions come from the bars the harness replays, in fixed order, with
// universe order breaking every tie. The indicators run in float64 on
// + - * / alone, so the same bars give the same orders, run after run.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";

/** MACD spans, in bars. */
const FAST_BARS = 12;
const SLOW_BARS = 26;
const SIGNAL_BARS = 9;
/** RSI lookback, in bars. */
const RSI_BARS = 14;
/** Entry: RSI at or under this (oversold) while MACD is above its signal. */
const RSI_ENTRY_AT_MOST = 40;
/** Exit: RSI over this (overbought). */
const RSI_EXIT_AT_LEAST = 72;
/** Take profit: position worth this over its cost (3%). */
const TAKE_PROFIT_NUM = 103n;
const TAKE_PROFIT_DEN = 100n;
/** Stop loss: position worth this under its cost (2.5%). */
const STOP_NUM = 975n;
const STOP_DEN = 1000n;
/** Trailing stop: close this far under its peak since entry (4%). */
const TRAIL_BPS = 400;
/** Time stop: exit a position this many bars after it opened (24). */
const MAX_HOLD_BARS = 24;
/** Sizing: equity over this many slots (each buy still capped at 25% weight). */
const SIZE_SLOTS = 5;
/** Most symbols held at once (the universe). */
const MAX_SLOTS = 7;
/** Slippage caps, in bps. */
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 300;

interface Series {
  /** The first SLOW_BARS closes, until the EMAs start. */
  warm: number[];
  fast: number | null;
  slow: number | null;
  /** The first SIGNAL_BARS MACD values, until the signal line starts. */
  macds: number[];
  signal: number | null;
  /** RSI state: last close, first changes, then Wilder averages. */
  last: number | null;
  first: number[];
  gain: number | null;
  loss: number | null;
}

const series = new Map<string, Series>();
/** Highest close seen while holding a symbol (trailing stop). */
const peaks = new Map<string, number>();
/** Bar seq each position first appeared on (time stop). */
const opened = new Map<string, number>();
/** Symbols held on the previous batch, to spot fresh fills. */
let prevHeld = new Set<string>();

const mean = (xs: readonly number[]): number => xs.reduce((a, x) => a + x, 0) / xs.length;
const ema = (last: number, x: number, bars: number): number => (x - last) * (2 / (bars + 1)) + last;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { warm: [], fast: null, slow: null, macds: [], signal: null, last: null, first: [], gain: null, loss: null };
    series.set(symbol, s);
  }
  return s;
}

function rsi(s: Series): number | null {
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

/** Fold a bar into its symbol's indicators; true when MACD confirms an oversold dip. */
function push(bar: Bar): boolean {
  const s = getSeries(bar.symbol);
  const c = Number(bar.c);
  if (s.slow === null || s.fast === null) {
    s.warm.push(c);
    if (s.warm.length === SLOW_BARS) {
      s.slow = mean(s.warm);
      s.fast = mean(s.warm.slice(SLOW_BARS - FAST_BARS));
    }
  } else {
    s.fast = ema(s.fast, c, FAST_BARS);
    s.slow = ema(s.slow, c, SLOW_BARS);
  }
  let macd: number | null = null;
  if (s.slow !== null && s.fast !== null) {
    macd = s.fast - s.slow;
    if (s.signal !== null) {
      s.signal = ema(s.signal, macd, SIGNAL_BARS);
    } else {
      s.macds.push(macd);
      if (s.macds.length === SIGNAL_BARS) s.signal = mean(s.macds);
    }
  }
  if (s.last !== null) {
    const change = c - s.last;
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === RSI_BARS) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_BARS;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_BARS;
      }
    } else {
      s.gain = (s.gain * (RSI_BARS - 1) + (change > 0 ? change : 0)) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + (change < 0 ? -change : 0)) / RSI_BARS;
    }
  }
  s.last = c;

  if (macd === null || s.signal === null || bar.v === "0") return false;
  if (macd <= s.signal) return false;
  const r = rsi(s);
  return r !== null && r <= RSI_ENTRY_AT_MOST;
}

/** Whether a held position exits on this bar's close. */
function exits(state: BarsState, seq: number, symbol: string, held: { qty: bigint; cost: bigint }): boolean {
  const r = rsi(getSeries(symbol));
  if (r !== null && r >= RSI_EXIT_AT_LEAST) return true;
  const value = state.value(symbol, held.qty);
  if (value * TAKE_PROFIT_DEN >= held.cost * TAKE_PROFIT_NUM) return true;
  if (value * STOP_DEN <= held.cost * STOP_NUM) return true;
  const peak = peaks.get(symbol);
  const now = state.close(symbol);
  if (peak !== undefined && now !== null && Number(now) < peak * (1 - TRAIL_BPS / 10000)) return true;
  const since = opened.get(symbol);
  if (since !== undefined && seq - since >= MAX_HOLD_BARS) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.side === "buy" && f.status === "filled") opened.set(f.symbol, batch.seq);
    }
    const signals = new Map<string, boolean>();
    for (const bar of batch.bars) signals.set(bar.symbol, push(bar));

    // Track the peak close of every fresh fill for the trailing stop.
    for (const symbol of state.positions.keys()) {
      const now = state.close(symbol);
      if (now === null) continue;
      if (!prevHeld.has(symbol)) peaks.set(symbol, Number(now));
      const peak = peaks.get(symbol);
      if (peak !== undefined && Number(now) > peak) peaks.set(symbol, Number(now));
    }
    for (const symbol of prevHeld) {
      if (!state.positions.has(symbol)) {
        peaks.delete(symbol);
        opened.delete(symbol);
      }
    }
    prevHeld = new Set(state.positions.keys());

    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!signals.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (exits(state, batch.seq, symbol, held)) {
          sells.push({ side: "sell", symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      } else if (signals.get(symbol)) {
        entries.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(MAX_SLOTS, state.hello.symbols.length, caps.max_open_positions);
    const stake = state.equity / BigInt(SIZE_SLOTS);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: "buy", symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
