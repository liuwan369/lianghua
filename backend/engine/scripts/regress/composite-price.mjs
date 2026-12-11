// scheme live's composite price (live/feeds/composite-price.ts) against the
// backtest (lead-signal lib/grid3.py, lib/grid3b.py; fixture from
// scripts/export_composite.py: 12 ticks of 3 London rounds of 12-08, every
// perp's per-second price and its last trade at each tick):
// - d (the fresh venues' mean of ln(last / own 60 s mean)) equals d_cf;
// - vol300Bp (the geometric-mean series' 1 s returns) equals vol_c;
// - a venue that has not traded within 1.5 s drops out of d; none fresh: no tick;
// - a venue whose history misses this round's 60 s mean drops out of d, the
//   others still price (review M1);
// - a venue silent over 30 s drops out of the volatility too, which stays the
//   live venues' (review H1); a venue missing a second of the 300 s window
//   leaves it to the venues that cover it (review M2);
// - a fresh venue 20 bp off the others' median is a bad print, left out (M3).
// Run after `npm run build`:  node scripts/regress/composite-price.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compositeTick, COMPOSITE_FRESH_MS } from "../../dist/live/feeds/composite-price.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/composite-price.json", import.meta.url), "utf8"));
const close = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
const first = fx.secs[0];
// A venue as the detector looks to the composite: priceAt(g) from the recorded
// per-second prices, measures(t) the last trade at the tick.
const venue = (name, last, gap) => ({
  priceAt: g => (gap && gap.includes(g)) ? undefined : fx.hist[name][g - first],
  measures: () => ({ lastPrice: last[0], lastTradeMs: last[1] }),
});
const NAMES = { bybit: "by", binance: "bn", okx: "ok" };
const make = (tick, edit = {}) => Object.fromEntries(Object.entries(NAMES).map(([k, v]) =>
  [k, edit[k] ?? venue(v, tick.last[v])]));

let compared = 0;
for (const tick of fx.ticks) {
  const c = compositeTick(make(tick), tick.t);
  const fresh = Object.values(tick.age).filter(a => a <= COMPOSITE_FRESH_MS).length;
  if (!fresh) { assert.equal(c, undefined); continue; }
  assert.ok(c, `a tick at ${tick.t}`);
  close(c.d, tick.d_cf, 1e-4, `d at ${tick.t}`);
  close(c.vol300Bp, tick.vol_c, 1e-4, `vol at ${tick.t}`);
  assert.equal(c.venues.length, fresh, "every fresh venue counted");
  compared += 1;
}
assert.ok(compared >= 10, `compared ${compared} ticks`);

// A stalled venue drops out of d.
{
  const tick = fx.ticks[1];
  const all = compositeTick(make(tick), tick.t);
  const stalled = compositeTick(make(tick, { okx: venue("ok", [tick.last.ok[0], tick.t - 2000]) }), tick.t);
  assert.deepEqual(stalled.venues, ["bybit", "binance"]);
  close(stalled.d, (tick.d.by + tick.d.bn) / 2, 1e-4, "d without okx");
  assert.ok(Math.abs(all.d - stalled.d) < 5, "close to the three-venue d");
  // All stalled: no tick.
  const dead = Object.fromEntries(Object.entries(NAMES).map(([k, v]) => [k, venue(v, [tick.last[v][0], tick.t - 5000])]));
  assert.equal(compositeTick(dead, tick.t), undefined, "no fresh venue: no tick");
}
// A missing second in one venue's 60 s pre-open window: that venue leaves d, the others price.
{
  const tick = fx.ticks[0];
  const R = Math.floor(tick.t / 300_000) * 300;
  const c = compositeTick(make(tick, { binance: venue("bn", tick.last.bn, [R - 30]) }), tick.t);
  assert.ok(c, "still a tick");
  assert.deepEqual(c.venues, ["bybit", "okx"]);
  close(c.d, (tick.d.by + tick.d.ok) / 2, 1e-4, "d of the other two");
}
// A venue dead for minutes (frozen price): left out of the volatility (review H1).
{
  const tick = fx.ticks[5];
  const base = compositeTick(make(tick), tick.t);
  const two = compositeTick(make(tick, { okx: venue("ok", [tick.last.ok[0], tick.t - 400_000]) }), tick.t);
  assert.deepEqual(two.volVenues, ["bybit", "binance"], "the dead venue is out of the vol");
  assert.ok(two.vol300Bp > 0.6 * base.vol300Bp, `vol not dragged down: ${two.vol300Bp} vs ${base.vol300Bp}`);
}
// A venue missing a second in the 300 s window: the vol comes from the venues that cover it (review M2).
{
  const tick = fx.ticks[4];
  const end = Math.floor(tick.t / 1000);
  const c = compositeTick(make(tick, { okx: venue("ok", tick.last.ok, [end - 100]) }), tick.t);
  assert.ok(c && Number.isFinite(c.vol300Bp), "a vol");
  assert.deepEqual(c.volVenues, ["bybit", "binance"]);
}
// A bad print: 1 % off on one fresh venue is left out of d (review M3).
{
  const tick = fx.ticks[6];
  const good = compositeTick(make(tick), tick.t);
  const bad = compositeTick(make(tick, { okx: venue("ok", [tick.last.ok[0] * 1.01, tick.last.ok[1]]) }), tick.t);
  assert.deepEqual(bad.venues, ["bybit", "binance"], "the bad print is out");
  assert.ok(Math.abs(bad.d - good.d) < 2, `d stays: ${bad.d} vs ${good.d}`);
}
console.log(`composite-price OK (${compared} ticks match the backtest)`);
