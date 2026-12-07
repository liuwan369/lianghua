// Flow signal settings (the live switch 2026-12-07):
//  1  defaults: signal source 2 bp, the live set 500 ms / 40 BTC
//  2  the live set obeys the detector's bounds (15 BTC floor, window <= 2 s)
//  3  retired and dropped, never refused: flowLive (replaced by signalSource),
//     and the comparison recorder's flowShadow / flowCustomWindowMs /
//     flowCustomNetBtc (user 2026-12-07: 功能太多太耗费资源); every account's
//     published file still carries them
//  4  an older config without these fields loads with the defaults
//
//   node scripts/regress/flow-config.mjs
import assert from "node:assert/strict";
import { normalizeBinanceLeadConfig } from "../../dist/strategies/binance-lead.js";

// 1 defaults.
{
  const c = normalizeBinanceLeadConfig({});
  assert.equal(c.signalSource, "2bp");
  assert.equal(c.flowLiveWindowMs, 500);
  assert.equal(c.flowLiveNetBtc, 40);
}
// 2 the live set's bounds.
{
  assert.equal(normalizeBinanceLeadConfig({ flowLiveNetBtc: 15 }).flowLiveNetBtc, 15, "15 is the floor itself");
  assert.throws(() => normalizeBinanceLeadConfig({ flowLiveNetBtc: 14.9 }), /at least 15/);
  assert.throws(() => normalizeBinanceLeadConfig({ flowLiveWindowMs: 0 }), /windowMs/);
  assert.throws(() => normalizeBinanceLeadConfig({ flowLiveWindowMs: 2001 }), /windowMs/);
  assert.equal(normalizeBinanceLeadConfig({ flowLiveWindowMs: 2000 }).flowLiveWindowMs, 2000);
  assert.throws(() => normalizeBinanceLeadConfig({ signalSource: "both" }), /signalSource/);
}
// 3 retired fields: dropped, never a switch.
{
  for (const flowLive of [true, false, "true"]) {
    const c = normalizeBinanceLeadConfig({ flowLive }, { legacy: true });
    assert.equal("flowLive" in c, false, `flowLive ${flowLive} is dropped`);
    assert.equal(c.signalSource, "2bp", "and the source stays 2 bp: only signalSource switches it");
  }
  const published = normalizeBinanceLeadConfig({ flowShadow: true, flowCustomWindowMs: 300, flowCustomNetBtc: 25, signalSource: "flow" },
    { legacy: true });
  for (const key of ["flowShadow", "flowCustomWindowMs", "flowCustomNetBtc"]) assert.equal(key in published, false, `${key} is dropped`);
  assert.equal(published.signalSource, "flow", "the rest of the file is kept");
  assert.equal("flowShadow" in normalizeBinanceLeadConfig({ flowShadow: "garbage" }, { legacy: true }), false, "whatever it held");
}
// 4 an older published file loads.
{
  const old = { shares: 10, thresholdBp: 2, windowMs: 250, limitPremium: 0.04, maxAsk: 0.65, minAsk: 0.1 };
  const c = normalizeBinanceLeadConfig(old, { legacy: true });
  assert.equal(c.signalSource, "2bp");
  assert.equal(c.flowLiveWindowMs, 500);
  assert.equal(c.flowLiveNetBtc, 40);
  assert.equal(c.shares, 10);
}
console.log("flow-config OK");
