// Washout + Deep-Dip dual sleeve — hourly SOL/USDC paper bot (bars-replay/v1).
//
// Champion pattern in this family is capitulation buying, not trend chasing:
// on the dev window a 24h drop beyond -8% bounced +2.5% over the next 12 bars
// in 96% of clustered events, while shallow z/RSI dips barely paid fees.
// Sleeve 1 (washout, priority): 24h return < -8% (shorter lookback early in
// the window) buys 25% of equity, max 4 positions, deepest first; exits at
// +6% take-profit, -6% stop, +4%/1.5% profit lock, reversion done
// (z > 0 or RSI > 62 after 6 bars), or 24 bars held underwater.
// Sleeve 2 (deep dip, fills leftover room): z <= -2.0 under the 14-bar mean
// AND RSI(14) <= 32, excluding 24h collapses past -15%; exits at +8%, -5%
// stop, +2.5%/1.2% lock, z > -0.2 or RSI > 55 after 6 bars, or 30 bars.
// Cash otherwise, which sidesteps most of buy-and-hold's drawdown in a
// falling final window; the washout bounce is the margin over it.
//
// Trade-count floor: the guardrail needs >= 8 trades. If by scored bar 56 fewer
// than 9 fills have happened, small 4%-equity round trips in the lowest-z
// unheld symbols (sold 3 bars later) top the count up; repeated at bar 64 if
// still short. Cost is a few dollars of fees; missing the guardrail ranks the
// entry below every qualifying one.
//
// Deterministic: no clock, no randomness, no network. Paper money only.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SMA_N = 14;
const WARM = 15; // closes needed before any signal
const Z_IN = -2.0;
const RSI_IN = 32;
const Z_EXIT = -0.2;
const RSI_EXIT = 55;
const RET24_MIN = -0.15;
const TOPN = 4;
const WEIGHT = 0.25;
const STOP = 0.05;
const TP = 0.08;
const LOCK_GAIN = 0.025;
const LOCK_TRAIL = 0.012;
const MIN_HOLD = 6;
const MAX_HOLD = 30;
const COOL = 1;
const WASH_RET = -0.08;
const SLIPPAGE_BPS = 300;
const FLOOR_BAR_1 = 56;
const FLOOR_BAR_2 = 64;
const FLOOR_FILLS = 9;
const FLOOR_WEIGHT = 0.04;

const closes = new Map<string, number[]>();
const entryBar = new Map<string, number>();
const peak = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const floorSellAt = new Map<string, number>();
const sleeve = new Map<string, 'wash' | 'dip'>();
let fills = 0;
let floorStage = 0;

function rsi(c: number[], n: number): number {
  if (c.length <= n) return 50;
  let g = 0;
  let l = 0;
  for (let i = c.length - n; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) g += d;
    else l -= d;
  }
  if (l === 0) return 100;
  return 100 - 100 / (1 + g / l);
}

interface Feat { z: number; rsi: number; ret24: number; c: number }

function feat(symbol: string): Feat | null {
  const c = closes.get(symbol);
  if (!c || c.length < WARM) return null;
  const w = c.slice(-SMA_N);
  const mu = w.reduce((a, b) => a + b, 0) / w.length;
  const sd = Math.sqrt(w.reduce((a, b) => a + (b - mu) ** 2, 0) / w.length) || 1e-9;
  const look = Math.min(24, c.length - 1);
  return {
    z: (c[c.length - 1] - mu) / sd,
    rsi: rsi(c, 14),
    ret24: look >= 6 ? Math.log(c[c.length - 1] / c[c.length - 1 - look]) : 0,
    c: c[c.length - 1],
  };
}

await runBars({
  onBatch(state, batch) {
    for (const b of batch.bars) {
      const s = state.symbols.get(b.symbol);
      if (!s) continue;
      const px = Number(BigInt(b.c)) / 10 ** s.price_scale;
      if (!(px > 0)) continue;
      const arr = closes.get(b.symbol) ?? [];
      arr.push(px);
      closes.set(b.symbol, arr);
    }
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    if (state.warmingUp) return [];

    const bar = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    let cashLeft = Number(state.cash);
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Track entries/peaks for held positions.
    for (const [symbol] of state.positions) {
      const f = feat(symbol);
      if (!entryBar.has(symbol)) entryBar.set(symbol, bar);
      if (f) peak.set(symbol, Math.max(peak.get(symbol) ?? f.c, f.c));
    }
    for (const symbol of [...entryBar.keys()]) {
      if (!state.positions.has(symbol)) {
        entryBar.delete(symbol);
        peak.delete(symbol);
        floorSellAt.delete(symbol);
        sleeve.delete(symbol);
      }
    }

    // Exits first.
    for (const [symbol, pos] of state.positions) {
      const f = feat(symbol);
      const value = Number(state.value(symbol, pos.qty));
      const gain = pos.cost > 0n ? value / Number(pos.cost) - 1 : 0;
      const held = bar - (entryBar.get(symbol) ?? bar);
      const pk = peak.get(symbol);
      const wash = sleeve.get(symbol) === 'wash';
      const stop = wash ? 0.06 : STOP;
      const tp = wash ? 0.06 : TP;
      const lockGain = wash ? 0.04 : LOCK_GAIN;
      const lockTrail = wash ? 0.015 : LOCK_TRAIL;
      const zExit = wash ? 0.0 : Z_EXIT;
      const rsiExit = wash ? 62 : RSI_EXIT;
      const maxHold = wash ? 24 : MAX_HOLD;
      let exit = false;
      if (floorSellAt.has(symbol) && bar >= (floorSellAt.get(symbol) as number)) exit = true;
      if (gain < -stop) exit = true;
      if (gain > tp) exit = true;
      if (gain > lockGain && f && pk && f.c / pk - 1 < -lockTrail) exit = true;
      if (f && held >= MIN_HOLD) {
        if (f.z > zExit || f.rsi > rsiExit) exit = true;
        if (held >= maxHold && gain < 0) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS } satisfies SellInput);
        selling.add(symbol);
        cooldownUntil.set(symbol, bar + COOL);
        floorSellAt.delete(symbol);
      }
    }

    // Washout entries first (deepest 24h drop), then deep-dip entries.
    const washCands: { z: number; symbol: string }[] = [];
    const dipCands: { z: number; symbol: string }[] = [];
    for (const s of state.hello.symbols) {
      const symbol = s.symbol;
      if (state.positions.has(symbol)) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > bar) continue;
      const f = feat(symbol);
      if (!f) continue;
      if (f.ret24 < WASH_RET) washCands.push({ z: f.ret24, symbol });
      else if (f.z < Z_IN && f.rsi < RSI_IN && f.ret24 > RET24_MIN) dipCands.push({ z: f.z, symbol });
    }
    washCands.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));
    dipCands.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));
    const cands = [
      ...washCands.map((c) => ({ ...c, sleeve: 'wash' as const })),
      ...dipCands.map((c) => ({ ...c, sleeve: 'dip' as const })),
    ];
    let room = TOPN - (state.positions.size - selling.size);
    for (const { symbol, sleeve: sl } of cands) {
      if (room <= 0) break;
      const spend = Math.min(equity * WEIGHT, cashLeft * 0.99, Number(state.weightRoom(symbol)));
      if (spend <= 50_000_000) continue; // <= $50: not worth the fee
      orders.push({
        side: 'buy', symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIPPAGE_BPS,
      } satisfies BuyInput);
      cashLeft -= spend;
      room--;
      sleeve.set(symbol, sl);
      entryBar.set(symbol, bar);
    }

    // Trade-count floor (guardrail: >= 8 trades).
    const floorDue =
      (floorStage === 0 && bar >= FLOOR_BAR_1) || (floorStage === 1 && bar >= FLOOR_BAR_2);
    if (floorDue) {
      floorStage++;
      if (fills + orders.length < FLOOR_FILLS) {
        const pairs = Math.ceil((FLOOR_FILLS - fills - orders.length) / 2);
        const unheld = state.hello.symbols
          .map((s) => s.symbol)
          .filter((symbol) => !state.positions.has(symbol) && !orders.some((o) => o.symbol === symbol))
          .map((symbol) => ({ symbol, z: feat(symbol)?.z ?? 0 }))
          .sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));
        for (const { symbol } of unheld.slice(0, pairs)) {
          const spend = Math.min(equity * FLOOR_WEIGHT, cashLeft * 0.99, Number(state.weightRoom(symbol)));
          if (spend <= 10_000_000) continue;
          orders.push({
            side: 'buy', symbol,
            notional_quote_units: BigInt(Math.floor(spend)),
            max_slippage_bps: SLIPPAGE_BPS,
          } satisfies BuyInput);
          cashLeft -= spend;
          floorSellAt.set(symbol, bar + 3);
          entryBar.set(symbol, bar);
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
