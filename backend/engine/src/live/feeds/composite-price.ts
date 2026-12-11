/** scheme live's composite price (user 2026-12-11; lead-signal
 * results/sim-venues.md: +1484 vs Bybit-only +1343 over 22 London days, stops
 * 7.2 % -> 0.06 %; sim-venues-fresh.md, sim_stale.py).
 *
 * The three USDT perps (Bybit, Binance, OKX), each with its own per-second
 * history (the lead detectors). The tick's value d is the mean, over the
 * venues that traded within COMPOSITE_FRESH_MS (lib/grid3b, the backtest's
 * "comp_fresh"), of each venue's ln(last price / its own 60 s pre-open mean):
 * a venue that stalled drops out until it trades again, so a stale price never
 * drags the composite. A venue whose trades arrive late (exchange time far
 * behind our clock) counts as stale too. The volatility is the 300 s std of
 * 1 s returns of the geometric mean of the alive venues' per-second prices
 * (lib/grid3.py vol_c when all three are alive).
 *
 * Pure: the CLI feeds it the detectors and the clock.
 */

/** A venue's per-second history, as LeadSignalDetector provides it. */
export interface PriceHistory {
  priceAt(g: number): number | undefined;
  measures(t: number): { lastPrice?: number; lastTradeMs?: number };
}

/** A venue counts in d while its last trade is at most this old (ms, on our clock). */
export const COMPOSITE_FRESH_MS = 1500;
/** A venue silent this long is a dead feed, not a quiet market (the detectors
 * restart their history after 60 s; Bybit's longest quiet gap is ~29 s): it is
 * left out of the composite's mean and volatility too, which are then taken on
 * the venues still alive (review H1: a frozen price added zero returns and cut
 * the volatility by a third per dead venue). */
export const COMPOSITE_DEAD_MS = 30_000;
/** With three fresh venues, one whose d is this far from the other two's median
 * is left out of d (review M3). Over 22 London days 0.03 % of ticks: a venue
 * whose own pre-open mean was off (OKX, 11-23, one round 124 bp) or that lagged
 * a fast move (Binance, 12-03). With two fresh venues nothing is left out; a bad
 * print in a venue's per-second history still reaches its mean and the vol. */
export const COMPOSITE_OUTLIER_BP = 20;
/** The window of 1 s returns behind the volatility (as the detectors' vol300Bp). */
export const COMPOSITE_VOL_SEC = 300;

export interface CompositeTick {
  /** Mean over the fresh venues of ln(last / own 60 s mean), bp. */
  d: number;
  /** A positive reference the event carries with price = openMean60 x e^(d/1e4):
   * the strategy reads only their ratio (d). The geometric mean of the alive
   * venues' own 60 s means. */
  openMean60: number;
  price: number;
  /** Std of the alive venues' composite 1 s returns over the 300 s before, bp. */
  vol300Bp?: number;
  /** The newest of the fresh venues' last trade times (ms): the tick's trade time. */
  tradeTimeMs: number;
  /** Venues counted in d, and in the volatility. */
  venues: string[];
  volVenues: string[];
}

const mean60 = (h: PriceHistory, R: number): number | undefined => {
  let sum = 0;
  for (let g = R - 59; g <= R; g += 1) {
    const p = h.priceAt(g);
    if (p === undefined || !(p > 0)) return undefined;
    sum += p;
  }
  return sum / 60;
};

/** Std of the 1 s returns of the geometric mean of `hs` over the 300 s ending
 * at whole second `end`, or undefined if any of them misses a second. */
const compositeVol = (hs: readonly PriceHistory[], end: number): number | undefined => {
  const at = (g: number): number | undefined => {
    let logSum = 0;
    for (const h of hs) {
      const p = h.priceAt(g);
      if (p === undefined || !(p > 0)) return undefined;
      logSum += Math.log(p);
    }
    return logSum / hs.length;
  };
  let prev = at(end - COMPOSITE_VOL_SEC);
  if (prev === undefined) return undefined;
  let k = 0, s1 = 0, s2 = 0;
  for (let g = end - COMPOSITE_VOL_SEC + 1; g <= end; g += 1) {
    const l = at(g);
    if (l === undefined) return undefined;
    const r = (l - prev) * 1e4; prev = l;
    k += 1; s1 += r; s2 += r * r;
  }
  const m = s1 / k;
  return Math.sqrt(Math.max(0, s2 / k - m * m));
};

/** The tick at our wall clock nowMs, or undefined when no venue is fresh. */
export function compositeTick(venues: Readonly<Record<string, PriceHistory>>, nowMs: number): CompositeTick | undefined {
  const R = Math.floor(nowMs / 300_000) * 300;
  const end = Math.floor(nowMs / 1000);
  type V = { name: string; h: PriceHistory; age: number; last: number; lastMs: number; own?: number };
  const all: V[] = [];
  for (const [name, h] of Object.entries(venues)) {
    const m = h.measures(nowMs);
    if (m.lastPrice === undefined || m.lastTradeMs === undefined || !(m.lastPrice > 0)) continue;
    all.push({ name, h, age: nowMs - m.lastTradeMs, last: m.lastPrice, lastMs: m.lastTradeMs, own: mean60(h, R) });
  }
  // d: the fresh venues with this round's own 60 s mean, bad prints left out.
  let fresh = all.filter(v => v.age <= COMPOSITE_FRESH_MS && v.own !== undefined)
    .map(v => ({ ...v, d: Math.log(v.last / v.own!) * 1e4 }));
  if (fresh.length >= 3) {
    const sorted = fresh.map(v => v.d).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    fresh = fresh.filter(v => Math.abs(v.d - median) <= COMPOSITE_OUTLIER_BP);
  }
  if (!fresh.length) return undefined;
  const d = fresh.reduce((t, v) => t + v.d, 0) / fresh.length;
  // Mean and volatility: the alive venues (traded within COMPOSITE_DEAD_MS).
  const alive = all.filter(v => v.age <= COMPOSITE_DEAD_MS);
  const withMean = alive.filter(v => v.own !== undefined);
  const openMean60 = Math.exp(withMean.reduce((t, v) => t + Math.log(v.own!), 0) / withMean.length);
  // The volatility over the alive venues; if one of them misses a second of the
  // window, over the alive venues whose history covers it (review M2).
  let volVenues = alive.map(v => v.name);
  let vol300Bp = compositeVol(alive.map(v => v.h), end);
  if (vol300Bp === undefined) {
    const covered = alive.filter(v => compositeVol([v.h], end) !== undefined);
    if (covered.length) { vol300Bp = compositeVol(covered.map(v => v.h), end); volVenues = covered.map(v => v.name); }
    else volVenues = [];
  }
  return { d, openMean60, price: openMean60 * Math.exp(d / 1e4), ...(vol300Bp !== undefined ? { vol300Bp } : {}),
    tradeTimeMs: Math.max(...fresh.map(v => v.lastMs)), venues: fresh.map(v => v.name), volVenues };
}
