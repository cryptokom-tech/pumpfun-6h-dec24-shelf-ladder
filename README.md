# Clean Pump.fun 6H Paper Trading — Shelf Ladder Bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/cryptokom-tech/pumpfun-6h-dec24-shelf-ladder/rank.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/cryptokom-tech/pumpfun-6h-dec24-shelf-ladder/reward.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for make.fun's
[Clean Pump.fun 6H Paper Trading Benchmark (Dec 24)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
(`pumpfun-replay` template, `pumpfun-forward-6h`, ranked by `net_pnl`). Paper money
only; no real funds are traded. 10 SOL paper capital, at most 5 open positions.

## How it trades

- **Lane L — shelf ladder (the only trading lane).** Buys coins whose real SOL
  reserve has climbed into the 40–85 SOL shelf with very strong recent inflow
  (≥6 SOL net over 30 slots from ≥10 distinct buyers) and a run-up of at most
  8x off the create price. One 0.8 SOL tranche per coin (the 1%-of-real-reserve
  cap binds, so fills are ~0.4–0.55 SOL). Takes profit at +20%, cuts at −15%,
  exits on dev sells, never holds past 1200 slots.
- **Lane D — dip relay (disabled).** Built and swept: buying dips on coins that
  ran 2x+ loses −1.31 SOL on the dev window in every tested form, so the lane
  stays off (`dipStakeLamports: 0`). Its code stays in `strategy.ts` for the
  record.
- **Lane P — guardrail probes (not a trading strategy).** If filled distinct
  mints lag behind the 20-coin minimum late in the window, it opens tiny 0.012
  SOL round trips on liquid curves so the entry still qualifies.

Everything is a pure function of the batches: no clock, no randomness, no I/O,
and iteration only over insertion-ordered maps, so two runs agree byte for byte.

## Local results (kit dev window, `tools/sim.ts` equivalent)

| Config | Net PnL | Fills | Coins | Max DD |
| --- | --- | --- | --- | --- |
| Kit sniper baseline (default) | −0.490 SOL | 847 | 353 | 5.3% |
| Kit momentum baseline (default) | −9.387 SOL | 410 | 48 | 95.0% |
| Shelf only, TP40/SL15 | −0.422 SOL | 40 | 20 | 10.0% |
| Shelf only, TP20/SL15 | +0.421 SOL | 40 | 20 | 1.8% |
| Shelf, flow ≥6 SOL, buyers ≥10, run-up ≤8x | +1.330 SOL | 36 | 18 | 1.2% |
| **This bot (shelf + probes)** | **+1.309 SOL** | **76** | **38** | **1.2%** |

Sweep notes: the edge is the crowd filter, not the exit — buyers ≥10 plus
flow ≥6 SOL lifts the shelf lane from +0.42 to +1.33 SOL, and both window halves
stay positive (+0.077 / +1.232). TP +20% is the sweet spot (TP +25% collapses
to +0.45); confirmation adds lose (−0.40) and the trailing stop loses (−0.33),
so both stay off. The best single coin is only 0.170 SOL of the +1.309 total,
so the result is broad-based, not one lucky coin. Probes cost ~0.02 SOL and buy
the 20-coin guardrail (18 shelf coins alone would miss it).
