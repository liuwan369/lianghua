// Flow signal settings (user 2026-12-04):
//  1  defaults: recording on, custom 300 ms / 25 BTC, live off
//  2  the custom set obeys the detector's bounds (15 BTC floor, window <= 2 s)
//  3  flowLive cannot be switched on: flow signals are recorded only for now
//  4  an older config without these fields loads with the defaults
//
//   node scripts/regress/flow-config.mjs
import assert from "node:assert/strict";
import { normalizeBinanceLeadConfig } from "../../dist/strategies/binance-lead.js";

// 1 defaults.
{
  const c = normalizeBinanceLeadConfig({});
  assert.equal(c.flowShadow, true, "recording is on by default");
  assert.equal(c.flowCustomWindowMs, 300);
  assert.equal(c.flowCustomNetBtc, 25);
  assert.equal(c.flowLive, false);
}
// 2 the custom set's bounds.
{
  assert.equal(normalizeBinanceLeadConfig({ flowCustomNetBtc: 15 }).flowCustomNetBtc, 15, "15 is the floor itself");
  assert.throws(() => normalizeBinanceLeadConfig({ flowCustomNetBtc: 14.9 }), /at least 15/);
  assert.throws(() => normalizeBinanceLeadConfig({ flowCustomWindowMs: 0 }), /windowMs/);
  assert.throws(() => normalizeBinanceLeadConfig({ flowCustomWindowMs: 2001 }), /windowMs/);
  assert.equal(normalizeBinanceLeadConfig({ flowCustomWindowMs: 2000 }).flowCustomWindowMs, 2000);
  assert.throws(() => normalizeBinanceLeadConfig({ flowShadow: "yes" }), /flowShadow/);
}
// 3 live stays off.
{
  assert.throws(() => normalizeBinanceLeadConfig({ flowLive: true }), /not available yet/);
  assert.throws(() => normalizeBinanceLeadConfig({ flowLive: "true" }), /not available yet/);
  assert.equal(normalizeBinanceLeadConfig({ flowShadow: false }).flowShadow, false, "recording can be turned off");
}
// 4 an older published file loads.
{
  const old = { shares: 10, thresholdBp: 2, windowMs: 250, limitPremium: 0.04, maxAsk: 0.65, minAsk: 0.1 };
  const c = normalizeBinanceLeadConfig(old, { legacy: true });
  assert.equal(c.flowShadow, true);
  assert.equal(c.flowLive, false);
  assert.equal(c.shares, 10);
}
console.log("flow-config OK");
