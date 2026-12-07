// The live taker-flow signal on the real feed (signalSource flow, 2026-12-07):
// the real relay sender -> listener -> leadFeedFor.
//  1  a 2 bp run takes no Binance spot from the relay (no fourth feed): spot is
//     dropped, the perps reach their 2 bp detectors, every event is source 2bp
//  2  a flow run takes Binance spot for the flow sum (never a 2 bp detector,
//     never a direct line) and emits source "flow" lead events, which spot can
//     complete (priced on the Binance perp: the open line is the perp's);
//     without the relay a flow run is refused at start
//
//   node scripts/regress/flow-feed.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leadFeedFor } from "../../dist/cli/platform.js";
import { createRelaySender, readRelayKey } from "../../dist/live/feeds/lead-trades.js";

const dir = mkdtempSync(join(tmpdir(), "flow-feed-"));
const keyFile = join(dir, "relay.key");
writeFileSync(keyFile, `${"6a".repeat(32)}\n`);
const key = readRelayKey(keyFile);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (ok, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await sleep(10); } return ok(); };
const params = { windowMs: 250, thresholdBp: 2, fromSec: 0, toSec: 300 };
const config = { leadVenues: ["bybit", "binance", "okx"], directVenues: [], tokyoRelay: true };

async function run(cfg) {
  const relay = { port: 0, host: "127.0.0.1", key, allowedIp: "127.0.0.1" };
  const lead = leadFeedFor(cfg, params, "btc", relay);
  const events = [];
  const control = lead.feed(e => events.push(e));
  await control.ready;
  const sender = createRelaySender({ host: "127.0.0.1", port: control.stats().relay.port, key });
  assert.ok(await until(() => sender.stats().tcpConnected), "TCP connects");
  return { lead, control, sender, events };
}

try {
  // 1 a 2 bp run: spot is ignored as before the recorder.
  {
    const r = await run({ ...config, signalSource: "2bp" });
    assert.deepEqual(r.lead.flowOnly, [], "no fourth feed");
    assert.equal(r.lead.flowLive, false);
    const now = Date.now();
    r.sender.send({ venue: "binance-spot", id: 7002, price: 80000, tradeTimeMs: now - 20, size: 50, side: "B" }, now - 5);
    r.sender.send({ venue: "okx", id: 9002, price: 80000, tradeTimeMs: now - 18, size: 1, side: "B" }, now - 3);
    r.sender.send({ venue: "okx", id: 9003, price: 80100, tradeTimeMs: now - 17, size: 1, side: "B" }, now - 2);
    assert.ok(await until(() => r.events.some(e => e.kind === "lead")), "the okx move is a 2 bp signal");
    await sleep(60);
    assert.equal(r.control.stats().venues["binance-spot"], undefined, "spot has no ingest");
    assert.ok(r.events.filter(e => e.kind === "lead").every(e => e.source === "2bp" && e.venue !== "binance-spot"));
    r.sender.close(); r.control.stop();
  }
  // 2 signalSource flow (2026-12-07): the live flow detector on the real feed
  //   emits source "flow" lead events (binance-spot can complete one), with the
  //   open and regime measures from the venue's 2 bp detector; 2 bp events are
  //   stamped "2bp". Without the relay a flow source is refused at start.
  {
    const relay = { port: 0, host: "127.0.0.1", key, allowedIp: "127.0.0.1" };
    const liveCfg = { ...config, signalSource: "flow", flowLiveWindowMs: 500, flowLiveNetBtc: 20 };
    const lead = leadFeedFor(liveCfg, params, "btc", relay);
    assert.deepEqual(lead.flowOnly, ["binance-spot"], "flow source: spot is taken for the flow sum");
    assert.equal(lead.flowLive, true);
    const events = [];
    const control = lead.feed(e => events.push(e));
    await control.ready;
    const sender = createRelaySender({ host: "127.0.0.1", port: control.stats().relay.port, key });
    assert.ok(await until(() => sender.stats().tcpConnected));
    const now = Date.now();
    sender.send({ venue: "binance", id: 5001, price: 80000, tradeTimeMs: now - 30, size: 12, side: "B" }, now - 10);
    // Spot trades ~6.5 bp over the perp (measured from Tokyo 2026-12-07).
    sender.send({ venue: "binance-spot", id: 6001, price: 80052, tradeTimeMs: now - 29, size: 9, side: "B" }, now - 9);
    assert.ok(await until(() => events.some(e => e.source === "flow")), `a flow event: ${JSON.stringify(events)}`);
    const f = events.find(e => e.source === "flow");
    assert.equal(f.kind, "lead");
    assert.equal(f.venue, "binance-spot", "the trade that completed it");
    assert.equal(f.direction, "UP");
    assert.equal(f.netBtc, 21);
    assert.equal(f.moveBp, 0, "a flow signal has no 2 bp move");
    assert.equal(f.refPrice, f.price);
    // A spot-completed signal is priced on the Binance perp (2026-12-07): its
    // open line and regime measures are the perp's, and the spot premium
    // (6~7 bp) would read as a move away from the open, failing the band.
    assert.equal(f.price, 80000, "the Binance perp's last trade, not the spot print");
    assert.equal(f.spotPrice, 80052, "the spot print is kept beside it");
    assert.ok(events.filter(e => e.kind === "lead" && e.source !== "flow").every(e => e.source === "2bp"), "2 bp events are stamped");
    sender.close(); control.stop();
    // Flow source without the relay: refused, never a run that silently cannot trade.
    assert.throws(() => leadFeedFor(liveCfg, params, "btc", undefined), /Tokyo relay/);
    assert.throws(() => leadFeedFor({ ...liveCfg, tokyoRelay: false }, params, "btc", relay), /Tokyo relay/);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("flow-feed OK");
process.exit(0);
