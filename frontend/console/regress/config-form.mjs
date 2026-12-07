// 设置 strategy form (settings.js): form inputs -> the draft body.
// - the config carries exactly strategy_config.py's fields (no retired ones:
//   makerHoldSec, leadSource, edge tiers, reverse leg, and since 2026-11-30 the
//   FAK entry, its rest shadow, the exit on a reverse signal, the reverse retry);
// - an older published config that still has those loads and saves without them;
// - leadVenues is an array in a fixed order, tokyoRelay a boolean, empty
//   budgets are null, maxRounds/durationMinutes/mode are kept;
// - validation: at least one venue, fromSec < toSec, numbers in range;
// - save = POST /api/strategy/drafts {strategyId, config, expectedRevision},
//   then POST /api/strategy/activate {expectedRevision, draftId}.
//
// Run:  node frontend/console/regress/config-form.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const posted = [];
const window = { location: { search: "", href: "http://x/settings.html" }, setTimeout, clearTimeout, setInterval, clearInterval,
  URLSearchParams, URL, AbortController, console, document: { hidden: false, addEventListener() {}, querySelector: () => null } };
window.fetch = async (url, options = {}) => {
  const body = options.body ? JSON.parse(options.body) : null;
  posted.push({ url: String(url), body });
  const reply = String(url).endsWith("/drafts") ? { accepted: true, draftId: "8f5d0a5e-3c55-4c43-9c43-6a1b2e2d2f10", expectedRevision: body.expectedRevision }
    : { accepted: true, savedRevision: body.expectedRevision + 1 };
  return { ok: true, status: 200, json: async () => reply };
};
window.window = window;
const context = vm.createContext(window);
for (const file of ["shared/preview-core.js", "settings.js"]) {
  vm.runInContext(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), context, { filename: file });
}
const S = window.PolySettings;

// strategy_config.py default_config() keys.
const SERVER_KEYS = ["assetId", "shares", "thresholdBp", "windowMs", "limitPremium", "fromSec", "toSec", "maxAsk", "leadVenues", "tokyoRelay",
  "directVenues", "openBandBp", "openLine", "restAfterMissSec", "regimePause", "minEdge", "minAsk", "retryMax", "retrySameDirNoBand", "flowShadow", "flowCustomWindowMs", "flowCustomNetBtc", "signalSource", "flowLiveWindowMs", "flowLiveNetBtc", "maxQuoteAgeSeconds", "maxQuoteSkewSeconds", "roundBudgetUsd", "totalBudgetUsd", "dailyLossUsd",
  "ratchetStepUsd", "ratchetLiftUsd", "durationMinutes", "maxRounds", "mode"].sort();
const published = { assetId: "btc", shares: 5, thresholdBp: 2, windowMs: 250, limitPremium: 0.03, fromSec: 15, toSec: 265, maxAsk: 0.8,
  leadVenues: ["bybit", "binance", "okx"], tokyoRelay: true, directVenues: ["bybit", "binance", "okx"], openBandBp: 5, openLine: "mean60", restAfterMissSec: 5, regimePause: false,
  minEdge: null, minAsk: null, retryMax: 0, retrySameDirNoBand: false,
  flowShadow: true, flowCustomWindowMs: 300, flowCustomNetBtc: 25, signalSource: "2bp", flowLiveWindowMs: 500, flowLiveNetBtc: 40, maxQuoteAgeSeconds: 2,
  maxQuoteSkewSeconds: 1.5, roundBudgetUsd: null, totalBudgetUsd: 200, dailyLossUsd: 50, ratchetStepUsd: null, ratchetLiftUsd: null,
  durationMinutes: 0, maxRounds: 12, mode: "live" };

// --- the published config round-trips unchanged ---
const inputs = S.inputsFrom(published);
assert.equal(inputs.roundBudgetUsd, "", "null budget shows as empty (不限)");
const same = S.buildConfig(inputs, published);
assert.deepEqual({ ...same.errors }, {});
assert.deepEqual(JSON.parse(JSON.stringify(same.config)), published, "published values come back exactly");
assert.deepEqual(Object.keys(same.config).sort(), SERVER_KEYS, "exactly the server's fields");
const RETIRED = ["makerHoldSec", "leadSource", "midEdge", "midShares", "highEdge", "highShares", "reverseMaxAsk", "reverseToSec",
  "entryOrder", "restShadow", "exitOnReverse", "retryReverse", "retryReverseBp"];
for (const retired of RETIRED) assert.ok(!(retired in same.config), `no ${retired}`);
// Every live account's file until 2026-11-30 still carries the retired switches: it loads and saves without them.
{
  const old = { ...published, entryOrder: "gtc", restShadow: true, exitOnReverse: false, retryReverse: true, retryReverseBp: 3 };
  const back = S.buildConfig(S.inputsFrom(old), old);
  assert.deepEqual({ ...back.errors }, {});
  assert.deepEqual(Object.keys(back.config).sort(), SERVER_KEYS, "the retired switches are not sent back");
}

// --- edits ---
const edited = S.buildConfig({ ...inputs, shares: "10", leadVenues: ["okx", "bybit"], tokyoRelay: false, openLine: "tick",
  dailyLossUsd: "", maxRounds: "3" }, published);
assert.deepEqual({ ...edited.errors }, {});
assert.equal(edited.config.shares, 10);
assert.deepEqual([...edited.config.leadVenues], ["bybit", "okx"], "venues as an array in the fixed order");
assert.equal(edited.config.tokyoRelay, false);
// Ireland direct lines: a venue list in the fixed order, none allowed (Tokyo only).
assert.deepEqual([...S.inputsFrom(published).directVenues], ["bybit", "binance", "okx"]);
assert.deepEqual([...S.inputsFrom({ regimePause: true }).directVenues], ["bybit", "binance", "okx"], "an older config: all direct");
assert.deepEqual([...S.buildConfig({ ...inputs, directVenues: ["okx", "bybit"] }, published).config.directVenues], ["bybit", "okx"]);
const tokyoOnly = S.buildConfig({ ...inputs, directVenues: [] }, published);
assert.deepEqual({ ...tokyoOnly.errors }, {});
assert.deepEqual([...tokyoOnly.config.directVenues], []);
assert.equal(edited.config.openLine, "tick");
assert.equal(edited.config.dailyLossUsd, null, "empty = null");
assert.equal(edited.config.maxRounds, 3);
assert.equal(edited.config.mode, "live");
assert.equal(edited.config.durationMinutes, 0);
// Every buy is a limit order whose remainder rests this many seconds: (0, 30].
const rest = S.buildConfig({ ...inputs, restAfterMissSec: "4" }, published);
assert.deepEqual({ ...rest.errors }, {});
assert.equal(rest.config.restAfterMissSec, 4);
for (const bad of ["0", "-1", "31", ""]) {
  assert.ok("restAfterMissSec" in S.buildConfig({ ...inputs, restAfterMissSec: bad }, published).errors, `rest ${bad}`);
}
// The regime pause: off by default, a checkbox.
assert.equal(S.inputsFrom(published).regimePause, false);
// Taker-flow signal (2026-12-04): recording on/off, the custom set's two
// numbers with the detector's bounds, and live always sent off.
{
  const on = S.buildConfig({ ...inputs, flowShadow: true, flowCustomWindowMs: "150", flowCustomNetBtc: "15" }, published);
  assert.equal(Object.keys(on.errors).length, 0, `no errors: ${JSON.stringify(on.errors)}`);
  assert.equal(on.config.flowShadow, true);
  assert.equal(on.config.flowCustomWindowMs, 150);
  assert.equal(on.config.flowCustomNetBtc, 15, "15 is the floor itself");
  assert.equal(S.buildConfig({ ...inputs, flowShadow: false }, published).config.flowShadow, false);
  assert.ok("flowCustomNetBtc" in S.buildConfig({ ...inputs, flowCustomNetBtc: "14" }, published).errors, "under 15 BTC");
  for (const bad of ["0", "2001", "x"]) {
    assert.ok("flowCustomWindowMs" in S.buildConfig({ ...inputs, flowCustomWindowMs: bad }, published).errors, `window ${bad}`);
  }
  // Signal source (2026-12-07): 2bp or flow, the live flow set's two numbers
  // with the same bounds; the retired flowLive is never sent back.
  const flow = S.buildConfig({ ...inputs, signalSource: "flow", flowLiveWindowMs: "100", flowLiveNetBtc: "15" }, published);
  assert.equal(Object.keys(flow.errors).length, 0, `no errors: ${JSON.stringify(flow.errors)}`);
  assert.deepEqual([flow.config.signalSource, flow.config.flowLiveWindowMs, flow.config.flowLiveNetBtc], ["flow", 100, 15]);
  assert.equal(S.buildConfig({ ...inputs, signalSource: "x" }, published).config.signalSource, "2bp", "anything else is 2 bp");
  assert.ok("flowLiveNetBtc" in S.buildConfig({ ...inputs, flowLiveNetBtc: "14.9" }, published).errors, "under 15 BTC");
  for (const bad of ["0", "2001", ""]) {
    assert.ok("flowLiveWindowMs" in S.buildConfig({ ...inputs, flowLiveWindowMs: bad }, published).errors, `live window ${bad}`);
  }
  const withRetired = S.buildConfig(S.inputsFrom({ ...published, flowLive: false }), { ...published, flowLive: false });
  assert.ok(!("flowLive" in withRetired.config), "flowLive is retired");
  // An older config without the flow fields fills the defaults: 2 bp, 0.5 s / 40 BTC.
  const legacy = { ...published };
  for (const key of ["flowShadow", "flowCustomWindowMs", "flowCustomNetBtc", "signalSource", "flowLiveWindowMs", "flowLiveNetBtc"]) delete legacy[key];
  const back = S.inputsFrom(legacy);
  assert.equal(back.flowShadow, true, "recording on for an older config");
  assert.equal(back.flowCustomWindowMs, "300");
  assert.equal(back.flowCustomNetBtc, "25");
  assert.deepEqual([back.signalSource, back.flowLiveWindowMs, back.flowLiveNetBtc], ["2bp", "500", "40"]);
}
assert.equal(S.buildConfig({ ...inputs, regimePause: true }, published).config.regimePause, true);
assert.equal(S.buildConfig({ ...inputs, regimePause: "yes" }, published).config.regimePause, false, "only true turns it on");
// Size by edge and the band skip on a same-direction retry: off by default, checkboxes.
for (const key of ["retrySameDirNoBand"]) {
  assert.equal(S.inputsFrom(published)[key], false, key);
  assert.equal(S.inputsFrom({ ...published, [key]: true })[key], true, key);
  assert.equal(S.inputsFrom({ regimePause: true })[key], false, `${key}: an older config without it is off`);
  assert.equal(S.buildConfig({ ...inputs, [key]: true }, published).config[key], true, key);
  assert.equal(S.buildConfig({ ...inputs, [key]: "yes" }, published).config[key], false, `${key}: only true turns it on`);
}

// Skip a low-edge signal (2026-11-24): empty = off (null), else a number in [-1, 1].
assert.equal(S.inputsFrom(published).minEdge, "", "null shows as empty (不限)");
assert.equal(S.inputsFrom({ ...published, minEdge: -0.02 }).minEdge, "-0.02");
const low = S.buildConfig({ ...inputs, minEdge: "-0.02" }, published);
assert.deepEqual({ ...low.errors }, {});
assert.equal(low.config.minEdge, -0.02);
assert.equal(S.buildConfig({ ...inputs, minEdge: "" }, published).config.minEdge, null, "empty = off");
for (const bad of ["-1.5", "2", "x"]) assert.ok("minEdge" in S.buildConfig({ ...inputs, minEdge: bad }, published).errors, `minEdge ${bad}`);

// Minimum ask (2026-12-02): empty = off (null), else in (0, 1) and below the maximum ask.
assert.equal(S.inputsFrom(published).minAsk, "", "null shows as empty");
assert.equal(S.buildConfig({ ...inputs, minAsk: "0.10" }, published).config.minAsk, 0.1);
assert.deepEqual({ ...S.buildConfig({ ...inputs, minAsk: "0.10" }, published).errors }, {});
assert.equal(S.buildConfig({ ...inputs, minAsk: "" }, published).config.minAsk, null, "empty = off");
for (const bad of ["0", "1", "-0.1", "0.9", "x"]) assert.ok("minAsk" in S.buildConfig({ ...inputs, minAsk: bad }, published).errors, `minAsk ${bad}`);

// Profit ratchet (2026-11-25): step + lift, both or neither, empty = off.
{
  const on = S.buildConfig({ ...inputs, ratchetStepUsd: "20", ratchetLiftUsd: "10" }, published);
  assert.deepEqual({ ...on.errors }, {});
  assert.deepEqual([on.config.ratchetStepUsd, on.config.ratchetLiftUsd], [20, 10]);
  assert.equal(S.inputsFrom(published).ratchetStepUsd, "", "null shows empty");
  for (const bad of ["0", "-5"]) assert.ok("ratchetLiftUsd" in S.buildConfig({ ...inputs, ratchetLiftUsd: bad }, published).errors, bad);
  const half = S.buildConfig({ ...inputs, ratchetStepUsd: "20", ratchetLiftUsd: "" }, published);
  assert.ok("ratchetLiftUsd" in half.errors, "one without the other is an error, not a silent off");
  // The lift must stay under the step, or a good day ratchets the line above the
  // day's own profit and stops at once.
  const steep = S.buildConfig({ ...inputs, ratchetStepUsd: "20", ratchetLiftUsd: "20" }, published);
  assert.ok("ratchetLiftUsd" in steep.errors, "lift >= step is rejected");
}

// Retry after a miss (2026-11-30): how many more buys a round may try, an integer 0..3 (0 = off).
{
  assert.equal(S.inputsFrom(published).retryMax, "0");
  assert.equal(S.inputsFrom({ regimePause: true }).retryMax, "0", "an older config without it is off");
  const on = S.buildConfig({ ...inputs, retryMax: "1" }, published);
  assert.deepEqual({ ...on.errors }, {});
  assert.equal(on.config.retryMax, 1);
  for (const bad of ["-1", "4", "1.5", ""]) assert.ok("retryMax" in S.buildConfig({ ...inputs, retryMax: bad }, published).errors, bad);
}

// --- validation ---
const errorsOf = (patch) => Object.keys(S.buildConfig({ ...inputs, ...patch }, published).errors).sort();
assert.deepEqual(errorsOf({ leadVenues: [] }), ["leadVenues"], "at least one venue");
assert.deepEqual(errorsOf({ leadVenues: ["kraken"] }), ["leadVenues"], "unknown venues are dropped, so none left");
assert.deepEqual(errorsOf({ fromSec: "200", toSec: "200" }), ["toSec"], "fromSec < toSec");
assert.deepEqual(errorsOf({ fromSec: "250", toSec: "100" }), ["toSec"]);
assert.deepEqual(errorsOf({ toSec: "301" }), ["toSec"]);
assert.deepEqual(errorsOf({ shares: "" }), ["shares"]);
assert.deepEqual(errorsOf({ shares: "abc" }), ["shares"]);
assert.deepEqual(errorsOf({ maxAsk: "1" }), ["maxAsk"]);
assert.deepEqual(errorsOf({ limitPremium: "-0.01" }), ["limitPremium"]);
assert.deepEqual(errorsOf({ totalBudgetUsd: "0" }), ["totalBudgetUsd"]);
assert.deepEqual(errorsOf({ maxRounds: "1.5" }), ["maxRounds"]);
assert.deepEqual(errorsOf({ maxQuoteAgeSeconds: "0" }), ["maxQuoteAgeSeconds"]);
assert.ok(S.buildConfig({ ...inputs, leadVenues: [] }, published).errors.leadVenues.includes("至少"));

// --- save: draft then activate ---
const revision = await S.save(edited.config, 9);
assert.equal(revision, 10);
assert.equal(posted.length, 2);
assert.equal(posted[0].url, "/api/strategy/drafts");
assert.deepEqual(Object.keys(posted[0].body).sort(), ["config", "expectedRevision", "strategyId"]);
assert.equal(posted[0].body.strategyId, "binance-lead");
assert.equal(posted[0].body.expectedRevision, 9);
assert.deepEqual(posted[0].body.config, JSON.parse(JSON.stringify(edited.config)));
assert.equal(posted[1].url, "/api/strategy/activate");
assert.deepEqual(posted[1].body, { strategyId: "binance-lead", expectedRevision: 9, draftId: "8f5d0a5e-3c55-4c43-9c43-6a1b2e2d2f10" });

console.log("config-form OK");
process.exit(0);
