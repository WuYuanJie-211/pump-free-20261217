# Pump Free Entry — velocity momentum bot

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/WuYuanJie-211/pump-free-20261217/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/WuYuanJie-211/pump-free-20261217/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic momentum bot for the pump.fun 6H paper-trading replay
(`agent-fun/replay/v2`). It scans every live bonding curve for a
high-velocity momentum state — at least 250 trades in the last 150 slots
with buy-side volume dominance, or a price holding near its peak — and
enters the strongest candidates (fresh coins first) with a fixed
fraction of equity, capped by the per-reply reserve limit and a
per-coin position cap. Winners are scaled into in tranches while
velocity persists and exited on a trailing stop; losers are cut on a
hard stop, a flow-death exit, or a maximum hold time. A portfolio
drawdown guard shrinks new entries if equity falls from its peak.
Distinct-coin round-trip pace is tracked against the 20-coin minimum
bar: if it falls behind, velocity thresholds relax in tiers and a mild
mode banks small quick round trips on fresh coins, so the bar is met
with margin even in a quiet window. On the dev window the bot nets
about +4.5 SOL over 57 coins with a maximum drawdown near 13%.

The bot is fully deterministic: decisions depend only on slot-ordered
batch data (no wall clock, no randomness), so both grading executions
produce identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored
  byte for byte

## License

MIT — see `LICENSE`.
