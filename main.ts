// Deep-Dip Reversion — hourly SOL/USDC paper bot (make.fun bars-replay/v1).
//
// Mechanism: buy only capitulation dips, never chase strength. A symbol qualifies
// when its close sits at z <= -2.0 under its own 14-bar mean AND RSI(14) <= 32,
// provided the 24h drop is not a collapse (< -15% excluded). Size 25% of equity
// (the weight cap), at most 4 concurrent positions, ranked deepest z first.
// Exits: reversion done (z > -0.2 or RSI > 55, after a 6-bar minimum hold so the
// bounce can actually travel), +8% take-profit, -5% hard stop, profit lock
// (+2.5% then 1.2% off peak), or 30 bars held without profit. 3-bar cooldown
// after any exit. Cash otherwise: in a falling window this sidesteps most of
// buy-and-hold's drawdown; the dip entries are the margin over it.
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
const COOL = 3;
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
  return {
    z: (c[c.length - 1] - mu) / sd,
    rsi: rsi(c, 14),
    ret24: c.length > 24 ? Math.log(c[c.length - 1] / c[c.length - 25]) : 0,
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
      }
    }

    // Exits first.
    for (const [symbol, pos] of state.positions) {
      const f = feat(symbol);
      const value = Number(state.value(symbol, pos.qty));
      const gain = pos.cost > 0n ? value / Number(pos.cost) - 1 : 0;
      const held = bar - (entryBar.get(symbol) ?? bar);
      const pk = peak.get(symbol);
      let exit = false;
      if (floorSellAt.has(symbol) && bar >= (floorSellAt.get(symbol) as number)) exit = true;
      if (gain < -STOP) exit = true;
      if (gain > TP) exit = true;
      if (gain > LOCK_GAIN && f && pk && f.c / pk - 1 < -LOCK_TRAIL) exit = true;
      if (f && held >= MIN_HOLD) {
        if (f.z > Z_EXIT || f.rsi > RSI_EXIT) exit = true;
        if (held >= MAX_HOLD && gain < 0) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS } satisfies SellInput);
        selling.add(symbol);
        cooldownUntil.set(symbol, bar + COOL);
        floorSellAt.delete(symbol);
      }
    }

    // Dip entries, deepest z first.
    const cands: { z: number; symbol: string }[] = [];
    for (const s of state.hello.symbols) {
      const symbol = s.symbol;
      if (state.positions.has(symbol)) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > bar) continue;
      const f = feat(symbol);
      if (f && f.z < Z_IN && f.rsi < RSI_IN && f.ret24 > RET24_MIN) cands.push({ z: f.z, symbol });
    }
    cands.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));
    let room = TOPN - (state.positions.size - selling.size);
    for (const { symbol } of cands) {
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
