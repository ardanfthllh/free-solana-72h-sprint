# Free Solana 72h Sprint — Selective Momentum Rider, Cash in Chop

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/ardanfthllh/free-solana-72h-sprint/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/ardanfthllh/free-solana-72h-sprint/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the make.fun competition **Free Solana Hourly Bars Sprint: 72h
Net PnL (Top 10 Paid)** ($2.01 reward pool across the top 10 places) on
[make.fun](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e):
10,000 USDC of paper capital over a 72-hour forward window of hourly
bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, ranked by
net PnL, with guardrails of at least 8 trades and at most 25% maximum
drawdown, and a prize only above the buy-and-hold baseline. Paper
money only; nothing is traded for real.

## Strategy

Trend rider, not scalper. Fees plus slippage cost about 15 bps a side
before pool impact and the window is only 72 bars, so churning hourly
noise cannot beat holding. The two structural edges over an
equal-weight buy-and-hold are concentration and abstention, and this
bot is built around both.

The book is reviewed every four bars. A name is eligible only in a
confirmed uptrend — 8h and 16h momentum positive (or a strong 4h leg
when cold-starting without warm-up history), price above a rising
12-bar EMA, the last three hours not already vertical, no single
blow-off bar, and price not far below its recent high. Eligible names
are ranked by volatility-normalised momentum across 4h/8h/16h/32h with
a breakout-pressure bonus near the recent high, and at most three are
held, weighted toward the leader near the 25% weight cap and trimmed
for volatility and shallow pools. Total exposure follows market
breadth: broad strength means nearly fully invested in the leaders
(the only way to beat a fully invested baseline), narrow strength
means small, and a universe mostly trending down is sat out in cash
rather than buying bear-market rallies. An equity drawdown brake cuts
exposure further after real damage. Between reviews the bot only
manages risk: a −5.5% hard stop, a trailing stop once a position is
up 10%, a staged take-profit at +22%, and a trend-break exit.
Rotation sells settle a bar before the buys they fund, and a
late-window guardrail trade guarantees the eight-trade minimum even
in a trendless window.

The bot is fully deterministic (no clock, no randomness, no network)
and uses only the vendored make.fun SDK shim in
`vendor/makefun-bars.ts`.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the TypeScript
types) and speaks the `agent-fun/bars-replay/v1` protocol over
stdin/stdout: a `hello` line, one `batch` of hourly bars at a time,
and one reply of `orders` per batch.

## Local validation

Graded locally against the kit's dev window with
`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`
(docker is not available on the build machine): status finished,
guardrails met (29 trades over 5 symbols, max drawdown 3.14%, 0
rejected orders), net PnL −134.68 USDC on the dev window versus
−869.34 USDC for the buy-and-hold baseline on the same window, and
the L1 regrade reproduced the action log byte for byte, confirming
determinism. The dev window is a falling tape, so the result mainly
exercises the abstention edge; it is not a promise about the final
forward window.
