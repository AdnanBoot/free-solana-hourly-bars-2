# free-solana-hourly-bars-2

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/AdnanBoot/free-solana-hourly-bars-2/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/AdnanBoot/free-solana-hourly-bars-2/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

Entry for [Free Solana Hourly Bars Sprint II: 72h Net PnL (10 Paid Places)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b) on make.fun.

## Strategy

MACD trend + RSI dip bot (Node 22, `agent-fun/bars-replay/v1`). Long only, no
leverage, no shorts, $10,000 across 7 Solana assets (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF) over 72h of forward hourly bars.

- **Entry:** MACD(12, 26, 9) above its signal line while RSI(14) is under 40
  — an oversold dip inside an upturning trend. A dip with the MACD under its
  signal line is a falling knife, not a bounce.
- **Exits:** take profit +3%, stop loss −2.5%, 4% trailing stop under the
  peak close since entry, RSI over 72, or a 24-bar time stop.
- **Sizing:** equity over 5 slots, capped at the 25% per-symbol weight cap,
  1 USDC minimum notional. Sells first, buys behind them, funded by cash on
  hand. Slippage capped at 3%.

## Dev grade

Local grade on the kit's dev window (`grade-local --driver process`):
net PnL **+$255.84** (return +2.56%), 16 trades over 6 symbols, win rate
80%, max drawdown 1.68%, guardrails met. Buy-and-hold on the same window
loses about −8.5% per symbol on average, so the bot beats the baseline by a
wide margin.

## Run

The grader runs `node /bot/main.ts` with this directory mounted at `/bot`.
`vendor/makefun-bars.ts` is the kit's bars-replay SDK shim (byte-identical
copy from the competition kit), speaking the line protocol on stdin/stdout.
Deterministic: no clock, no environment, no unseeded randomness.
