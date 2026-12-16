# Pump.fun 6H Paper Trading Sprint — selective momentum bot

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Mastomy2/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-entry/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Mastomy2/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-entry/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Competition: https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5

Deterministic paper-trading bot for the `pumpfun-replay/v2` template, ranked
by net PnL over a forward 6-hour window. No network, no randomness, no clock
reads: decisions depend only on the harness batches. `main.ts` speaks the
JSON-lines replay protocol directly, with no vendored code.

## Strategy

Graduation-channel momentum with a short horizon. Offline analysis of the
dev dataset showed forward returns are strongest in the tens of slots after
a curve's real SOL reserve crosses large levels with buy-dominated flow, and
decay (then reverse) over hundreds of slots. So the bot:

- enters only curves with real reserve of at least 30 SOL, recent (~220
  slot) buy volume of at least 4 SOL and at least 2x sell volume, from at
  least 15 distinct buyers, no single wallet over 55% of the bid, price
  within 12% of its peak;
- uses tight slippage limits (150 bps buys, 300 bps sells) so orders act
  like limit orders instead of chasing dumps through the 2-slot latency;
- pyramids into proven winners only (position in profit or reserve grown
  past entry): cap-sized add-on buys every few slots, per-mint cap scaling
  with marked equity, at most 5 open positions;
- banks 45% of a position at +40%, +100% and +250% gain, plus staged
  harvests as reserve approaches graduation (~85 SOL);
- exits fast otherwise: −8% stop-loss, collapse from peak, sell-flow flip,
  a 120-slot stagnant exit and a 350-slot hard stop.

If selective entries are too few late in the window, criteria relax with
small filler buys so the distinct-mints guardrail (20) is met. On the dev
kit (process driver) this scored +3.41 SOL net PnL over 58 coins with
guardrails met; the final window is forward data, so that is a dev figure,
not a promise.
