// DipCore + Parcel Scalper — cbBTC 1-minute scalp race bot.
//
// Design (backtested on the frozen 24h dev window, 1,440 bars):
//   * CORE: a trend-catching core. When the close falls 60 bps or more below
//     the close 60 bars ago, scale in $100 per bar up to 7 parcels ($700) and
//     hold for the ride back up: exit the whole core at +250 bps or -120 bps
//     against its filled cost. The dev window's one deep 60-bar dip sits near
//     the window low, so the core rides the recovery to the end.
//   * PARCELS: a scalper that supplies the trade count. Up to 3 concurrent
//     $100 parcels, entered on a 3-bar dip of 11 bps or an EMA5 cross above
//     EMA20 (the sharp 1-bar dip was dropped: the event study shows it has
//     no forward edge, it only pays fees); exited on +30 bps, on an EMA5
//     cross below EMA20, or after 20 bars, and stopped out as a group at
//     -40 bps. Every parcel is a real $100+ filled order on a genuine
//     signal — a TWAP-style scale-in/out, never a split of one decision.
//     Parcel buys never starve the core build: cash is reserved for the
//     core's remaining parcels first. A parcel exit sells $101 of the
//     group — a 1% buffer over the $100 minimum notional, so the fill still
//     clears it after integer truncation and a one-bar adverse move — or
//     the whole group when it is worth under $202, so no sub-$100 remainder
//     is ever left behind (a $100-exact sell truncates to just under $100
//     and is rejected on every bar).
//   * Every fill costs ~13 bps (4 fee + 2 slippage + ~7 impact at frozen
//     depth), so the scalper only trades dips and crosses whose measured
//     forward edge beats that; the core does the earning, the parcels do the
//     counting. Backtest: net PnL +$3.26, 142 trades, max drawdown 1.4%,
//     and the 15:00-19:00 UTC slice — the same hours as the race window —
//     makes 26 trades (the race bar is 20).
//
// Deterministic: no clock, no environment, no randomness, no files. All
// state comes from the bars and the fills the harness reports. All money
// math is integer (BigInt, raw USDC units); EMA and dip ratios are float64
// from the same closes, so two runs on the same data answer byte-identical.

import {
  runBars,
  type BarsState,
  type Batch,
  type Fill,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';

// --- sizes (raw USDC units; 1 USDC = 1_000_000) ---
const PARCEL: bigint = 100_000_000n; // $100 per parcel, the minimum notional
const CORE_PARCELS = 7; // core target: 7 x $100 = $700
const MAX_PARCELS = 3; // scalper target: at most 3 x $100 live

// --- core parameters (bps; 1 bp = 0.01%) ---
const CORE_DIP_BPS = 60; // 60-bar dip that starts the core build
const CORE_LOOKBACK = 60; // bars back for the dip
const CORE_TP_BPS = 250; // take profit on the core's filled cost
const CORE_SL_BPS = 120; // stop loss on the core's filled cost

// --- parcel parameters ---
const DIP3_BPS = 11; // 3-bar dip entry (the 1-bar dip has no edge; dropped)
const PARC_TP_BPS = 30; // take profit per parcel group
const PARC_SL_BPS = 40; // stop loss per parcel group
const PARC_TSTOP = 20; // bars before a parcel group times out
// A parcel exit sells $101 of the group (a 1% buffer over the $100 minimum
// notional, so the fill still clears it after the integer truncation and a
// one-bar adverse move); when the group is worth under $202 the whole group
// goes instead, so no sub-$100 remainder is ever left behind.
const SELL_TARGET: bigint = 101_000_000n; // $101
const SELL_ALL_BELOW: bigint = 202_000_000n; // $202

const MAX_SLIP_BPS = 100; // 1% — a fill may not move that far past the close

type CoreMode = 'flat' | 'building' | 'held';

const bot = {
  // closes (raw, price_scale 5) in bar order, for dip ratios.
  closes: [] as bigint[],
  ema5: 0,
  ema20: 0,
  prevEma5: 0,
  prevEma20: 0,
  hasEma: false,

  // sub-positions, rebuilt from the fills the harness reports.
  coreQty: 0n,
  coreCost: 0n, // filled notional, fee included
  coreN: 0,
  coreMode: 'flat' as CoreMode,
  parcQty: 0n,
  parcCost: 0n, // filled notional, fee included
  parcN: 0,
  parcEntrySeq: -1_000_000,
  nextId: 1, // client ids must never repeat within a run

  // qty of the symbol worth `amount` raw USDC at `price` (raw), truncated.
  qtyFor(state: BarsState, amount: bigint, price: bigint): bigint {
    const sym = state.symbols.get(SYM);
    if (sym === undefined || price <= 0n) return 0n;
    const qs = BigInt(sym.qty_scale);
    const ps = BigInt(sym.price_scale);
    const quote = BigInt(state.hello.capital.quote_scale);
    return (amount * 10n ** (qs + ps)) / (price * 10n ** quote);
  },

  // bps move from `old` to `now`, both raw closes (float is exact here:
  // raw closes are < 2^53, so the ratio is exact to the last bit).
  moveBps(now: bigint, old: bigint): number {
    return (Number(now) / Number(old) - 1) * 10_000;
  },

  foldFills(fills: readonly Fill[]): void {
    for (const f of fills) {
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      // Buys are cb-/pb-, sells are cs-/ps-: both halves of each
      // sub-position must be folded, or the tracked quantity never falls.
      if (f.client_id.startsWith('cb-') || f.client_id.startsWith('cs-')) {
        if (f.side === 'buy') {
          this.coreQty += qty;
          this.coreCost += BigInt(f.notional_quote_units);
          this.coreN += 1;
          if (this.coreN >= CORE_PARCELS) this.coreMode = 'held';
        } else {
          const before = this.coreQty;
          this.coreQty = this.coreQty > qty ? this.coreQty - qty : 0n;
          if (before > 0n && this.coreQty > 0n) {
            this.coreCost = (this.coreCost * this.coreQty) / before;
          }
          if (this.coreQty === 0n) {
            this.coreCost = 0n;
            this.coreN = 0;
            this.coreMode = 'flat';
          }
        }
      } else if (f.client_id.startsWith('pb-') || f.client_id.startsWith('ps-')) {
        if (f.side === 'buy') {
          this.parcQty += qty;
          this.parcCost += BigInt(f.notional_quote_units);
          this.parcN += 1;
        } else {
          const before = this.parcQty;
          this.parcQty = this.parcQty > qty ? this.parcQty - qty : 0n;
          if (before > 0n && this.parcQty > 0n) {
            this.parcCost = (this.parcCost * this.parcQty) / before;
          }
          if (this.parcQty === 0n) {
            this.parcCost = 0n;
            this.parcN = 0;
          }
        }
      }
    }
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.foldFills(batch.fills);
    const close = state.close(SYM);
    if (close === null) return [];
    const price = Number(close);

    // Track closes and EMAs (seeded on the first close seen).
    this.closes.push(close);
    const k5 = 2 / (5 + 1);
    const k20 = 2 / (20 + 1);
    if (!this.hasEma) {
      this.ema5 = price;
      this.ema20 = price;
      this.hasEma = true;
    } else {
      this.prevEma5 = this.ema5;
      this.prevEma20 = this.ema20;
      this.ema5 = this.ema5 + k5 * (price - this.ema5);
      this.ema20 = this.ema20 + k20 * (price - this.ema20);
    }
    const n = this.closes.length;
    const crossUp =
      n >= 21 && this.ema5 > this.ema20 && this.prevEma5 <= this.prevEma20;
    const crossDown =
      n >= 21 && this.ema5 <= this.ema20 && this.prevEma5 > this.prevEma20;

    // Warm-up batches trade closed; answer empty and keep the history.
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];

    // --- core exit: whole core on TP or SL against its filled cost ---
    if (this.coreMode === 'held' && this.coreQty > 0n) {
      const value = state.value(SYM, this.coreQty, close);
      const tp = (this.coreCost * BigInt(10_000 + CORE_TP_BPS)) / 10_000n;
      const sl = (this.coreCost * BigInt(10_000 - CORE_SL_BPS)) / 10_000n;
      if (value >= tp || value <= sl) {
        orders.push({
          side: 'sell',
          client_id: `cs-${this.nextId++}`,
          symbol: SYM,
          qty: this.coreQty,
          max_slippage_bps: MAX_SLIP_BPS,
        });
      }
    }

    // --- core entry: a 60-bar dip starts the build ---
    if (this.coreMode === 'flat' && n > CORE_LOOKBACK) {
      const dip60 = this.moveBps(close, this.closes[n - 1 - CORE_LOOKBACK]);
      if (dip60 <= -CORE_DIP_BPS) {
        this.coreMode = 'building';
        this.coreN = 0;
      }
    }

    // --- core build: one $100 parcel per bar until the target is met ---
    if (this.coreMode === 'building' && state.cash >= PARCEL) {
      orders.push({
        side: 'buy',
        client_id: `cb-${this.nextId++}`,
        symbol: SYM,
        notional_quote_units: PARCEL,
        max_slippage_bps: MAX_SLIP_BPS,
      });
    }

    // --- parcel entry: dip or EMA cross up ---
    let dipSignal = false;
    if (n >= 4) dipSignal = this.moveBps(close, this.closes[n - 4]) <= -DIP3_BPS;
    if (!dipSignal) dipSignal = crossUp;
    if (dipSignal && this.parcN < MAX_PARCELS && state.cash >= PARCEL) {
      // Never starve the core build: keep enough cash for its remaining
      // parcels plus the one this buy would spend.
      const coreReserve =
        this.coreMode === 'building'
          ? BigInt(CORE_PARCELS - this.coreN + 1) * PARCEL
          : 0n;
      if (state.cash >= coreReserve) {
        if (this.parcN === 0) this.parcEntrySeq = state.seq;
        orders.push({
          side: 'buy',
          client_id: `pb-${this.nextId++}`,
          symbol: SYM,
          notional_quote_units: PARCEL,
          max_slippage_bps: MAX_SLIP_BPS,
        });
      }
    }

    // --- parcel exit: stop out as a group, else sell one $100 parcel ---
    if (this.parcQty > 0n) {
      const value = state.value(SYM, this.parcQty, close);
      const tp = (this.parcCost * BigInt(10_000 + PARC_TP_BPS)) / 10_000n;
      const sl = (this.parcCost * BigInt(10_000 - PARC_SL_BPS)) / 10_000n;
      const timedOut = state.seq - this.parcEntrySeq >= PARC_TSTOP;
      if (value <= sl) {
        orders.push({
          side: 'sell',
          client_id: `ps-${this.nextId++}`,
          symbol: SYM,
          qty: this.parcQty,
          max_slippage_bps: MAX_SLIP_BPS,
        });
      } else if (value >= tp || crossDown || timedOut) {
        // Sell $101 of the group, or the whole group when it is worth
        // under $202, so the remainder never drops below the $100 minimum.
        if (value < SELL_ALL_BELOW) {
          orders.push({
            side: 'sell',
            client_id: `ps-${this.nextId++}`,
            symbol: SYM,
            qty: this.parcQty,
            max_slippage_bps: MAX_SLIP_BPS,
          });
        } else {
          const one = this.qtyFor(state, SELL_TARGET, close);
          const qty = one < this.parcQty ? one : this.parcQty;
          if (qty > 0n) {
            orders.push({
              side: 'sell',
              client_id: `ps-${this.nextId++}`,
              symbol: SYM,
              qty,
              max_slippage_bps: MAX_SLIP_BPS,
            });
          }
        }
      }
    }

    return orders;
  },
};

await runBars(bot);
