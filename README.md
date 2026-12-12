# Flow-Rider — Pump.fun 6h Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/exc-ana/pumpfun-6h-paper-sprint-20261212/rank.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/exc-ana/pumpfun-6h-paper-sprint-20261212/reward.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Paper-trading bot for the make.fun bounty "Pump.fun 6h Paper Sprint: Sharpest
Trading Bot Wins" (`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`).
It manages 10 SOL of paper money on the house pump.fun replay; no real funds.

Strategy: buy bonding-curve coins with strongly positive net SOL inflow from
many distinct buyers while the real reserve is deep enough for a meaningful
order under the size cap but not near completion; one pyramid add if inflow
persists; exit on trailing stop, hard stop, inflow death, or time stop.
Deterministic, no network, no clock, no randomness.

Run: `node main.ts` (Node 22.18+), speaking agent-fun/replay/v2 on stdin/stdout.
