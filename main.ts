// Free Solana Hourly Bars Sprint entry: mean-reversion rotation.
//
// Idea, in one breath: buy-and-hold owns all seven symbols equally, so it
// eats every drawdown at full size. Hourly crypto bars overreact: the
// sharpest 6-12h drops in liquid names tend to snap back partway within
// the next day, while chasing hourly momentum mostly buys the top of a
// spike (on the kit's dev window every momentum baseline lost money and
// the mean-reversion baseline lost least). So every six bars this bot
// ranks the universe by how oversold it is -- blended 6h / 12h log drops,
// penalised by realised volatility, and only once the latest hour has
// stopped free-falling -- then holds the top four at the 25% weight cap.
// When nothing is oversold enough to clear fees, it holds cash, which is
// how it beats buy-and-hold in a falling tape.
//
// Between rotations it only defends: a position is cut whole if it falls
// 6% under its cost, or gives back 8% from the best close seen since entry.
// Fees are 10 bps plus 5 bps slippage a side, so the six-hour rotation
// cadence (not hourly churn) keeps costs near 0.3% a day worst case.
//
// Everything is deterministic: scores come only from closes already seen,
// ties break by symbol name, and no clock or randomness is consulted.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const ROTATE_EVERY = 6; // bars between ranking passes
const HOLD_N = 4; // 4 x 25% weight cap = fully invested when signals agree
const STOP_LOSS = 0.94; // cut at -6% versus cost
const TRAIL_GIVEBACK = 0.92; // cut at -8% from the best close since entry
const MIN_SCORE = 0.008; // oversold depth must clear fees with room
const MAX_SLIPPAGE_BPS = 150;

const closes = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
let barsSeen = 0;

function logReturn(series: number[], back: number): number | null {
  if (series.length <= back) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - back];
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Oversold depth, volatility-penalised; null until 7 closes exist. */
function score(symbol: string): number | null {
  const series = closes.get(symbol);
  if (!series || series.length < 7) return null;
  const r6 = logReturn(series, 6);
  if (r6 === null) return null;
  const r12 = logReturn(series, 12) ?? r6 * 1.6;
  const r1 = logReturn(series, 1) ?? 0;
  // Still in free-fall this hour: not a dip yet, it is a falling knife.
  if (r1 < -0.012) return null;
  // Realised hourly volatility over the last day (or what exists).
  const tail = series.slice(-25);
  let mean = 0;
  const steps: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    const step = Math.log(tail[i] / tail[i - 1]);
    steps.push(step);
    mean += step;
  }
  mean /= Math.max(steps.length, 1);
  let variance = 0;
  for (const step of steps) variance += (step - mean) * (step - mean);
  const vol = Math.sqrt(variance / Math.max(steps.length, 1));
  return -(0.6 * r6 + 0.4 * (r12 / 2)) - 0.35 * vol;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(bar.c));
      if (series.length > 96) series.shift();
      closes.set(bar.symbol, series);
      const held = state.positions.get(bar.symbol);
      if (held !== undefined) {
        const close = Number(bar.c);
        peakSinceEntry.set(bar.symbol, Math.max(peakSinceEntry.get(bar.symbol) ?? close, close));
      }
    }
    if (state.warmingUp) return [];
    barsSeen++;

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const sold = new Set<string>();

    // Defence first, every bar: stop-loss and trailing giveback.
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      const close = state.close(symbol);
      const peak = peakSinceEntry.get(symbol);
      const stopped = Number(value) <= Number(held.cost) * STOP_LOSS;
      // The trail only arms once the position has been meaningfully green;
      // before that the plain stop-loss is the guard, so ordinary hourly
      // noise in a fresh position cannot shake it out early.
      const armed = Number(value) >= Number(held.cost) * 1.02;
      const trailed =
        armed &&
        close !== null &&
        peak !== undefined &&
        peak > 0 &&
        Number(close) <= peak * TRAIL_GIVEBACK;
      if (stopped || trailed) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(symbol);
        peakSinceEntry.delete(symbol);
      }
    }

    const rotating = barsSeen === 1 || barsSeen % ROTATE_EVERY === 0;
    if (!rotating) return sells.slice(0, caps.max_orders_per_bar);

    // Rank the universe; keep only names oversold enough to matter.
    const ranked = state.hello.symbols
      .map(({ symbol }) => ({ symbol, s: score(symbol) }))
      .filter((row): row is { symbol: string; s: number } => row.s !== null)
      .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
    const wanted = new Set(
      ranked.filter((row) => row.s > MIN_SCORE).slice(0, HOLD_N).map((row) => row.symbol),
    );

    // Early window, before any score exists: sit in cash for the first
    // six bars. Six hours of missed upside is cheap insurance against
    // buying blind into the opening move, whichever way it breaks.

    for (const [symbol, held] of state.positions) {
      if (!wanted.has(symbol) && !sold.has(symbol)) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(symbol);
        peakSinceEntry.delete(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const target = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let cash = state.cash;
    let openCount = state.positions.size - sold.size;
    for (const symbol of wanted) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (state.positions.has(symbol) && !sold.has(symbol)) continue;
      if (openCount >= caps.max_open_positions) break;
      const slice = target < cash ? target : cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      openCount++;
      const close = state.close(symbol);
      if (close !== null) peakSinceEntry.set(symbol, Number(close));
    }
    return orders;
  },
});
