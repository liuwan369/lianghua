// Record-only runs on the 实盘 page (live.js) and the 总览 card (overview.js), user 2026-12-05:
// - a record-only run reads 只记录（不下单）, paused or not, never 运行中;
//   it allows pause and stop, never a start;
// - a stopped account offers both starts; start-record posts recordOnly: true,
//   a plain start never carries it;
// - the two confirmations cannot be mistaken: the record-only one says no order
//   and no settlement and never 自动下单; the real one still says 真钱 and 自动下单;
//   declining sends nothing;
// - a would_order signal shows 本会下单 with its limit and size;
// - the overview card names a record-only run.
//
// Run:  node frontend/console/regress/record-only.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import vm from "node:vm";

const text = (markup) => String(markup).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const posted = [];
const window = { location: { search: "", href: "http://x/auto-trade.html", pathname: "/console/auto-trade.html" }, setTimeout, clearTimeout,
  setInterval: () => 0, clearInterval, URLSearchParams, URL, AbortController, crypto: webcrypto, console,
  document: { hidden: false, addEventListener() {}, querySelector: () => null } };
window.fetch = async (url, options = {}) => {
  posted.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
  return { ok: true, status: 200, json: async () => ({ accepted: true }) };
};
window.window = window;
const context = vm.createContext(window);
for (const file of ["shared/preview-core.js", "live.js", "overview.js"]) {
  vm.runInContext(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), context, { filename: file });
}
const L = window.PolyLive, O = window.PolyOverview;

// --- state and buttons ---
assert.equal(L.runState({ processRunning: true, status: "running", recordOnly: true }), "record_only");
assert.equal(L.runState({ processRunning: true, status: "paused", recordOnly: true }), "record_only_paused");
assert.equal(L.runState({ processRunning: true, status: "running", recordOnly: false }), "running");
assert.equal(L.runState({ processRunning: true, status: "running", recordOnly: true }, true), "stopping", "a stop in flight still reads 停止中");
assert.match(L.STATES.record_only.text, /只记录/);
assert.match(L.STATES.record_only.text, /不下单/);
assert.notEqual(L.STATES.record_only.tone, "ok", "never the green of a trading run");
assert.deepEqual({ ...L.allowed("record_only") }, { start: false, "start-record": false, pause: true, resume: false, stop: true });
assert.deepEqual({ ...L.allowed("record_only_paused") }, { start: false, "start-record": false, pause: false, resume: true, stop: true });
assert.deepEqual({ ...L.allowed("stopped") }, { start: true, "start-record": true, pause: false, resume: false, stop: false });
assert.equal(L.allowed("running")["start-record"], false, "no record-only start over a real run");

// --- payloads ---
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const record = L.commandPayload("start-record", 7);
assert.equal(record.action, "start");
assert.equal(record.recordOnly, true);
assert.equal(record.revision, 7);
assert.match(record.requestId, UUID);
assert.ok(!("recordOnly" in L.commandPayload("start", 7)), "a real start never carries recordOnly");

// --- the two confirmations ---
const real = L.confirmText("start", 7, { shares: 5 }, "账户 2");
const rec = L.confirmText("start-record", 7, { shares: 5 }, "账户 2");
assert.match(real, /真钱/);
assert.match(real, /自动下单/);
assert.match(rec, /账户 2/);
assert.match(rec, /只记录/);
assert.match(rec, /不会下任何单/);
assert.match(rec, /不结算/);
assert.doesNotMatch(rec, /自动下单/);
assert.doesNotMatch(rec, /真钱/);
assert.ok(!real.includes(rec) && !rec.includes(real));
posted.length = 0;
assert.equal(await L.command("start-record", 7, { shares: 5 }, () => false), null, "declined: nothing sent");
assert.equal(posted.length, 0);
const asked = [];
await L.command("start-record", 7, { shares: 5 }, (q) => { asked.push(q); return true; });
assert.equal(asked.length, 1, "asked once");
assert.equal(posted.length, 1);
assert.match(posted[0].url, /\/api\/runtime\/commands$/);
assert.equal(posted[0].body.action, "start");
assert.equal(posted[0].body.recordOnly, true);
await assert.rejects(L.command("start-record", 0, { shares: 5 }, () => true), /发布/, "no published revision: refused");

// --- a would-be order in the signal list ---
const signals = L.renderSignals([
  { trade_id: 1, venue: "okx", line: "tokyo", direction: "UP", move_bp: 2.2, received_at: 1_800_000_021, round_id: "1",
    market_id: "0xm", outcome: "would_order", reason: "只记录：本会买涨，限价 0.6，5 股（不下单）", limit_price: 0.6,
    ask_at_signal: 0.57, order_shares: 5, would_order_nth: 1 }], "1");
assert.match(text(signals), /本会下单/);
assert.match(text(signals), /0\.60/);
assert.match(text(signals), /5 股/);

// A flow signal (2026-12-07) shows its net taker BTC, not a 0 bp move.
const flowRows = text(L.renderSignals([
  { trade_id: 2, venue: "binance-spot", line: "tokyo", direction: "UP", move_bp: 0, net_btc: 41.5, signal_source: "flow",
    received_at: 1_800_000_030, round_id: "1", market_id: "0xm", outcome: "skipped", reason: "x" }], "1"));
assert.match(flowRows, /成交流 41\.5 BTC/);
assert.match(flowRows, /币安现货/);
assert.doesNotMatch(flowRows, /0\.0 bp/);

// The list on a flow account (2026-12-07): by default only the placing
// source's signals; "all" shows both, the other source tagged 只记录 and dimmed.
{
  const both = [
    { trade_id: 3, venue: "okx", line: "tokyo", direction: "UP", move_bp: 2.1, signal_source: "2bp", received_at: 1_800_000_040,
      round_id: "1", market_id: "0xm", outcome: "skipped", reason: "x" },
    { trade_id: 4, venue: "binance", line: "tokyo", direction: "UP", move_bp: 0, net_btc: 15.9, signal_source: "flow", received_at: 1_800_000_030,
      round_id: "1", market_id: "0xm", outcome: "order_submitted", reason: "买涨" }];
  const placing = String(L.renderSignals(both, "1", { source: "flow" }));
  assert.match(text(placing), /成交流 15\.9 BTC/);
  assert.doesNotMatch(text(placing), /2\.1 bp/, "default: only the placing source");
  const all = String(L.renderSignals(both, "1", { source: "flow", all: true }));
  assert.match(text(all), /2\.1 bp/);
  assert.match(text(all), /2bp · 只记录/, "the other source says it is recorded only");
  assert.match(all, /class="[^"]*recorded/, "and is dimmed");
  // A 2 bp account (or an older engine with no source): as before, no tag.
  const plain = text(L.renderSignals(both, "1", { source: "2bp", all: true }));
  assert.match(plain, /成交流 · 只记录/);
  assert.doesNotMatch(text(L.renderSignals(both, "1")), /只记录/, "no source known: nothing tagged, both shown");
  // Only the other source in the round: the default view says so instead of an empty table.
  assert.match(text(L.renderSignals([both[0]], "1", { source: "flow" })), /本场还没有成交流信号/);
}

// --- the overview card ---
const card = text(O.card({ account_meta: { id: "2", label: "账户 2", color: "#fff", box: "pm-b" },
  status: { processRunning: true, status: "running", recordOnly: true } }));
assert.match(card, /只记录/);
assert.doesNotMatch(card, /运行中/);
console.log("record-only page OK");
