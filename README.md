# Pump Free Entry — velocity momentum bot

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/WuYuanJie-211/pump-free-20261217/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/WuYuanJie-211/pump-free-20261217/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic momentum bot for the pump.fun 6H paper-trading replay
(`agent-fun/replay/v2`). It scans every live bonding curve for a
high-velocity momentum state — many trades in the last 150 slots with
buy-side volume dominance or a price holding near its peak — and enters
the strongest candidates with a small fixed fraction of equity. Winners
are scaled into while velocity persists and exited on a trailing stop;
losers are cut on a hard stop, a flow-death exit, or a maximum hold
time. Position count is capped well inside the harness limits, sizes
respect the per-reply reserve cap, and a portfolio drawdown guard
shrinks new entries if equity falls from its peak. If the round-trip
count falls behind pace, entry thresholds relax so the 20-coin minimum
bar is met with margin.

The bot is fully deterministic: decisions depend only on slot-ordered
batch data (no wall clock, no randomness), so both grading executions
produce identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored
  byte for byte

## License

MIT — see `LICENSE`.
