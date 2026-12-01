# Pump6h Momentum

Paper-trading bot for the make.fun bounty
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05).

![bounty](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)
![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/konzlodon74-dot/pump6h-momentum/rank.svg)
![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/konzlodon74-dot/pump6h-momentum/reward.svg)

## Strategy

The bot speaks `agent-fun/replay/v2` over stdin/stdout via the vendored
shim in `vendor/makefun-bot.ts`. It is fully deterministic: no clock, no
environment, no randomness — every decision comes from the `hello`/`batch`
state and the current slot.

- **Tracking.** For every mint it records, from each batch's events: age in
  slots since create, trade count, buy/sell streaks, and virtual quote
  reserve movement (last change and peak).
- **Entries.** Young coins (≤2000 slots old) with at least 3 trades, a buy
  streak of 2+ (or buys clearly ahead of sells), and non-falling reserves
  get a small clip: 0.12 SOL, or 0.20 SOL on a 4+ buy streak — always
  clamped to the per-batch cap (`maxBuyLamports`, 1% of real reserves) and
  to free cash minus a 0.5 SOL buffer. At most 2 new buys per batch, at
  most 5 open positions, at most 2 entries per mint, with a cooldown after
  an exit — diversification toward the 20-coin round-trip guardrail.
- **Exits.** Positions are valued with a constant-product sell estimate
  (net of ~125 bps curve fees) and sold in full on: +30% take-profit,
  −25% stop-loss, 3000-slot time stop, or momentum reversal (3+ sells in a
  row, a sharp reserve drop, or reserves ≥18% below their peak) while not
  already well in profit.

## Run

```
node main.ts
```

Node 22 runs the TypeScript as-is; there are no dependencies and no build
step.
