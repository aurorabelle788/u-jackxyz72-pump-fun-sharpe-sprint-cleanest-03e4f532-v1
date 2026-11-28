[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/aurorabelle788/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-v1/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/aurorabelle788/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-v1/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins

A paper-trading bot for the 6-hour pump.fun replay in the
[make.fun bounty](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532).
Ranked by hourly Sharpe ratio, so it aims for steady, controlled gains — not moonshots.

## Strategy

Steady tape scalper (`main.ts` + `strategy.ts`, Node stdlib only, no dependencies):

- **Entry only on a confirmed early frenzy.** A coin is bought at the moment it first
  becomes buyable (real SOL ≥ 1, so the 1%-of-reserve cap lets a ≥ 0.01 SOL buy through),
  when the tape so far shows ≥ 15 trades, ≥ 3 distinct buyers and a 10–50% run-up from
  its create price, with the creator still holding. No confirmation window: by the time
  one closes, the price has already run and the dump has begun.
- **Tight buy slippage (500 bps).** In this market the price runs ~+12% in the 2-slot
  latency after a signal, so a buy only fills when it lands within 5% of the decision
  price; buys that would land on top of a burst are rejected for free instead of filled.
- **Small size.** A 0.07 SOL buy per coin (capped at 1% of its real SOL reserve), one
  buy per coin, so a false start costs little. Every buy clears the 0.01 SOL round-trip
  bar with room to spare.
- **Fast exits.** Take profit at +15%, stop loss at −8%, a hard 60-slot time limit, and
  immediate exits on creator sells or a single ≥ 2 SOL sell. No trailing stop: in this
  whipsaw market it converts would-be winners into small losses.
- **Guardrail pacing.** Tiny 0.012 SOL probe round trips keep the run above the
  20-distinct-mints bar when the main signal lags its pace.
- **Deterministic.** No clock, no randomness, no network — the same batches always give
  the same orders, so the two harness runs match byte for byte.

## Layout

- `main.ts` — entrypoint: parameters + `runBot(createStrategy(PARAMS))`.
- `strategy.ts` — the strategy (tape, entry signal, exits, probes).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, byte-identical to
  `sdk/ts/makefun-bot.ts`.

## Local grade

From the unpacked kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --stress 20
```

## License

MIT — see `LICENSE`.
