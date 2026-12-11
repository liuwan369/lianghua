// The composite end to end on real data (user 2026-12-11: "test it clearly"):
// the three perps' raw trades for 7 minutes of a London round (12-08,
// lead-signal scripts/export_trades_e2e.py) are pushed, in arrival order,
// through real LeadSignalDetectors, exactly as the live feed does: each trade
// carries its exchange time and arrives at exchange time + the engine's delay
// (lib/grid3 ENGINE_DELAY_MS). At 30 ticks of the round compositeTick (what the
// CLI's 100 ms timer calls) must give the composite as the engine computes it
// (lead-signal sim_keying.engine_cols, review L1): the last trade received by
// the tick, the per-second history (60 s mean, vol) keyed on exchange time.
// The backtest's grid3 keys that history on arrival too (d_cf, vol_c): within
// 0.5 bp and 15 % of it.
// Run after `npm run build`:  node scripts/regress/composite-e2e.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LeadSignalDetector } from "../../dist/live/feeds/binance-trades.js";
import { compositeTick } from "../../dist/live/feeds/composite-price.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/composite-e2e.json", import.meta.url), "utf8"));
const params = { windowMs: 250, thresholdBp: 2, fromSec: 15, toSec: 285 };
const det = { bybit: new LeadSignalDetector(params), binance: new LeadSignalDetector(params), okx: new LeadSignalDetector(params) };
const key = { by: "bybit", bn: "binance", ok: "okx" };
// One stream of all trades in arrival order: [arrival ms, price, exchange ms].
const stream = Object.entries(fx.trades).flatMap(([v, rows]) => rows.map(([at, p, t], i) => ({ v: key[v], at, t, p, id: i })))
  .sort((a, b) => a.at - b.at);
let k = 0, compared = 0, worstD = 0, worstV = 0, worstBtD = 0, worstBtV = 0;
for (const tick of fx.ticks) {
  while (k < stream.length && stream[k].at <= tick.t) {
    const s = stream[k++];
    det[s.v].push({ venue: s.v, id: s.id, price: s.p, tradeTimeMs: s.t, receivedAtUnix: s.at / 1000, receivedAtMonoMs: 0, line: "direct" }, s.at / 1000);
  }
  const c = compositeTick(det, tick.t);
  if (tick.d_engine === null) { assert.equal(c, undefined, `no fresh venue at ${tick.t}`); continue; }
  assert.ok(c, `a composite at ${tick.t}`);
  worstD = Math.max(worstD, Math.abs(c.d - tick.d_engine)); worstV = Math.max(worstV, Math.abs(c.vol300Bp - tick.vol_engine));
  worstBtD = Math.max(worstBtD, Math.abs(c.d - tick.d_cf)); worstBtV = Math.max(worstBtV, Math.abs(c.vol300Bp - tick.vol_c) / tick.vol_c);
  compared += 1;
}
assert.ok(compared >= 25, `compared ${compared}`);
assert.ok(worstD < 1e-3, `d within 0.001 bp of the engine keying (worst ${worstD})`);
// The reference also counts a trade stamped before the window's last second
// but still on its way at the tick; the engine has not got it yet.
assert.ok(worstV < 1e-2, `vol within 0.01 bp (worst ${worstV})`);
assert.ok(worstBtD < 0.5 && worstBtV < 0.15, `near grid3's arrival keying (d ${worstBtD} bp, vol ${worstBtV})`);
console.log(`composite-e2e OK (${compared} ticks; worst d ${worstD.toExponential(1)} bp, vol ${worstV.toExponential(1)} bp; vs grid3 d ${worstBtD.toFixed(2)} bp, vol ${(worstBtV * 100).toFixed(1)} %)`);
