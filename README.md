# Hourly SOL/USDC Paper Trading Challenge (Dec 25)

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Joppy26/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Joppy26/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Bounty: https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc

## Strategy

A capital-preservation, low-turnover momentum-rotation bot for the
hourly bars-replay universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF), written as a single self-contained `main.ts` that speaks the
agent-fun/bars-replay/v1 line protocol on stdin/stdout. It is fully
deterministic: no clock, no environment, no randomness, no network, so
both grading runs produce byte-identical replies.

The idea is to stay partly invested (60% on the preset entry, at most
80% at the four-name momentum target, the rest in cash) while
concentrating in the names with the strongest recent momentum, topping
up only names with positive blended momentum, and cutting losers with a
trailing stop instead of churning on every rank change. Cash is kept
deliberately: in a falling hourly tape, losing less than a fully
invested book is the edge, while the invested portion and the
minimum-trades guard keep the entry active enough to stay
prize-eligible.

How it trades:

- **Warmup:** batches before the first tradable bar only build close
  history; no orders are sent.
- **Entry (first tradable bar):** if at least 13 closes of history exist,
  symbols are ranked by blended trailing return (0.6 x 12-bar return +
  0.4 x 24-bar return when 25 closes exist, otherwise the 12-bar return)
  and the top 4 are bought at 20% of equity each (80% invested, a buffer
  under the 25% per-symbol weight cap). With less history, a preset
  basket is bought instead: SOL 18%, WETH 18%, JITOSOL 9%, RAY 9%,
  FARTCOIN 2%, POPCAT 2%, WIF 2% of equity (60% total, 40% kept in
  cash).
- **Rebalance (every 24 tradable bars, first at tradable bar 24, once
  13 closes exist):** re-rank by blended return; the top 4 are the
  wanted set. A held symbol outside the top 4 is sold in full only if
  its own 12-bar return is below -3% (hysteresis, so a name that merely
  slips in rank is not churned). If anything was sold, that bar sends
  only sells and the next bar redeploys; otherwise redeployment happens
  the same bar. Redeployment tops each wanted symbol up toward 20% of
  equity, only when its blended return is above 0% and the shortfall
  exceeds 5% of equity, keeping a 6% cash buffer (reserved so the
  minimum-trades guard still has cash for its $120 buys).
- **Trailing stop (every tradable bar after the first 12):** the peak
  close since each position was first seen held is tracked; a close
  below 90% of that peak (a 10% trailing stop) sells the whole
  position. Stops take priority over rebalances and redeployment that
  bar.
- **Crash guard:** at a rebalance where the mean 12-bar return across the
  universe is below -4%, everything except the top 2 ranked symbols is
  sold, and the next bar redeploys only into those two, toward 20% of
  equity each and only if their blended return is above 0%.
- **Minimum-trades guard:** at tradable bars 40, 54 and 64, if fewer than 10
  trades are filled or pending, $120 buys are placed in up to 3 symbols
  not currently held (best momentum first), so the entry clears the
  8-trade guardrail without distorting the book.

All orders respect the caps (at most 16 orders per bar, 10 open
positions, 25% weight per symbol, no shorts or leverage), buys are
bounded by available cash and weight room and skipped below the larger of
the harness minimum notional and $10, sells never exceed the held
quantity, and amounts are integer decimal strings. Orders use a wide
`max_slippage_bps` so fills at the next bar's open are not rejected for
price movement; the fixed fee and slippage charges still apply.
