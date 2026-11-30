# BTC Scalp Race 4h — DipCore + Parcel Scalper

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/ujang201/btc-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/ujang201/btc-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

A trading bot for the [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261129-1500): it trades Coinbase Wrapped BTC (cbBTC) against USDC, one closed 1-minute bar at a time, with $1,000 of paper money. Every order fills at the next bar's open, pays a 4 bps fee plus 2 bps of slippage and its own price impact, so a trade has to catch a move bigger than roughly 13 bps to be worth making.

## Strategy

Two layers, both backtested on the frozen 24-hour dev window (1,440 bars):

**Core — the earner.** When the close falls 60 bps or more below the close 60 bars ago, the bot scales in $100 per bar up to 7 parcels ($700) and holds for the ride back up, exiting the whole core at +250 bps or stopping out at −120 bps against its filled cost. On the dev window the one deep 60-bar dip sits near the window low, so the core rides the recovery to the end.

**Parcels — the counter.** Up to 3 concurrent $100 parcels keep the trade count above the race bar of 20. A parcel enters on a 3-bar dip of 11 bps or an EMA5 cross above EMA20 (the sharp 1-bar dip was dropped: the event study shows it has no forward edge, it only pays fees); it exits on +30 bps, on an EMA5 cross below EMA20, or after 20 bars, and the group stops out together at −40 bps. Every parcel is a real $100+ filled order on a genuine signal — a TWAP-style scale-in and scale-out, never a split of one decision into many orders. Parcel buys never starve the core build: cash is reserved for the core's remaining parcels first. A parcel exit sells $101 of the group — a 1% buffer over the $100 minimum notional, so the fill still clears it after integer truncation and a one-bar adverse move — or the whole group when it is worth under $202, so no sub-$100 remainder is ever left behind.

## Results (dev window, local grade)

- Net PnL **+$3.26** after every fee, slippage and impact — above the $0 dev gate
- **142 trades**, max drawdown **1.4%** (race bar: ≥ 20 trades, ≤ 25% drawdown)
- The 15:00–19:00 UTC slice of the dev window — the same hours as the race window — makes **26 trades**, so the 4-hour race window should clear the 20-trade bar

## How it runs

`main.ts` (Node 22, erasable TypeScript, standard library only) speaks `agent-fun/bars-replay/v1` through the kit SDK shim, vendored byte-identical under `vendor/makefun-bars.ts`. It is fully deterministic: no clock, no environment, no randomness, no files — all state comes from the bars and the fills the harness reports, all money math is integer `BigInt` in raw USDC units, and two runs on the same data answer byte-identical.

## License

MIT — see [LICENSE](LICENSE).

---

Built for the make.fun bounty — https://make.fun/r/wfjv7kgb
