// Taker-flow recorder on the real feed (2026-12-04): the real relay sender ->
// listener -> leadFeedFor with a tap.
//  1  Binance spot from the relay reaches the tap (a fourth feed), but no 2 bp
//     detector and no direct line; without a tap it is dropped as before
//  2  the three perps reach both their 2 bp detector and the tap
//  3  a tap that throws never stops the feed
//  4  leadFlowRoundFields: one journal line per round with every row's fields
//
//   node scripts/regress/flow-feed.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leadFeedFor, leadFlowRoundFields } from "../../dist/cli/platform.js";
import { createRelaySender, readRelayKey } from "../../dist/live/feeds/lead-trades.js";

const dir = mkdtempSync(join(tmpdir(), "flow-feed-"));
const keyFile = join(dir, "relay.key");
writeFileSync(keyFile, `${"6a".repeat(32)}\n`);
const key = readRelayKey(keyFile);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (ok, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await sleep(10); } return ok(); };
const params = { windowMs: 250, thresholdBp: 2, fromSec: 0, toSec: 300 };
const config = { leadVenues: ["bybit", "binance", "okx"], directVenues: [], tokyoRelay: true };

async function run(tap) {
  const relay = { port: 0, host: "127.0.0.1", key, allowedIp: "127.0.0.1" };
  const lead = leadFeedFor(config, params, "btc", relay, tap);
  const events = [];
  const control = lead.feed(e => events.push(e));
  await control.ready;
  const sender = createRelaySender({ host: "127.0.0.1", port: control.stats().relay.port, key });
  assert.ok(await until(() => sender.stats().tcpConnected), "TCP connects");
  return { lead, control, sender, events };
}

try {
  // 1 + 2 with a tap.
  {
    const seen = [];
    const r = await run((trade, signal) => seen.push([trade.venue, trade.size, trade.side, Boolean(signal)]));
    assert.deepEqual(r.lead.flowOnly, ["binance-spot"], "spot is taken from the relay for the flow sum");
    assert.equal(r.lead.detectors["binance-spot"], undefined, "and has no 2 bp detector");
    assert.ok(!r.lead.direct.includes("binance-spot"), "and no direct line");
    const now = Date.now();
    r.sender.send({ venue: "binance-spot", id: 7001, price: 80000, tradeTimeMs: now - 20, size: 3.5, side: "B" }, now - 5);
    r.sender.send({ venue: "bybit", id: "u-1", seq: 1, price: 80000, tradeTimeMs: now - 19, size: 1.25, side: "S" }, now - 4);
    r.sender.send({ venue: "okx", id: 9001, price: 80000, tradeTimeMs: now - 18, size: 0.5, side: "B" }, now - 3);
    assert.ok(await until(() => seen.length === 3), `three trades tapped once each: ${JSON.stringify(seen)}`);
    await sleep(60);
    assert.deepEqual(seen.map(x => x[0]).sort(), ["binance-spot", "bybit", "okx"]);
    const spot = seen.find(x => x[0] === "binance-spot");
    assert.deepEqual(spot, ["binance-spot", 3.5, "B", false], "spot's size and side survive the relay; never a 2 bp signal");
    assert.equal(r.events.filter(e => e.kind === "lead" && e.venue === "binance-spot").length, 0,
      "spot never reaches the strategy as a lead signal");
    assert.equal(r.control.stats().venues["binance-spot"].tokyo.delivered, 1, "spot is deduplicated like the others");
    r.sender.close(); r.control.stop();
  }
  // 1b without a tap, spot is ignored exactly as before.
  {
    const r = await run(undefined);
    assert.deepEqual(r.lead.flowOnly, [], "no recorder: no fourth feed");
    const now = Date.now();
    r.sender.send({ venue: "binance-spot", id: 7002, price: 80000, tradeTimeMs: now - 20, size: 1, side: "B" }, now - 5);
    r.sender.send({ venue: "okx", id: 9002, price: 80000, tradeTimeMs: now - 18, size: 1, side: "B" }, now - 3);
    assert.ok(await until(() => r.control.stats().relay.accepted >= 6));
    await sleep(60);
    assert.equal(r.control.stats().venues["binance-spot"], undefined, "spot has no ingest without a recorder");
    r.sender.close(); r.control.stop();
  }
  // 3 a throwing tap never stops the feed.
  {
    let calls = 0;
    const r = await run(() => { calls += 1; throw new Error("recorder broke"); });
    const now = Date.now();
    r.sender.send({ venue: "okx", id: 9100, price: 80000, tradeTimeMs: now - 20, size: 1, side: "B" }, now - 5);
    r.sender.send({ venue: "okx", id: 9101, price: 80001, tradeTimeMs: now - 19, size: 1, side: "B" }, now - 4);
    assert.ok(await until(() => calls === 2), "both trades reach the tap");
    assert.equal(r.control.isHealthy(), true, "the feed stays healthy");
    assert.equal(r.control.stats().venues.okx.tokyo.delivered, 2, "and keeps delivering");
    r.sender.close(); r.control.stop();
  }
  // 4 the journal line of one round.
  {
    const fields = leadFlowRoundFields({ marketId: "0xm", roundId: "1800000000", startsAt: 1_800_000_000, endsAt: 1_800_000_300,
      rows: [{ source: "w200n20", marketId: "0xm", roundId: "1800000000", direction: "UP", tradeTimeMs: 1_800_000_040_000,
        receivedAtUnix: 1_800_000_040.1, secSinceOpen: 40.1, venue: "okx", leadPrice: 80000, netBtc: 21.5, windowTrades: 14,
        ask: 0.42, otherAsk: 0.6, bandBp: 1.2, signals300: 8, vol300Bp: 0.6, fair: 0.55, edge: 0.07, askAfter: 0.45,
        askAfterAtMs: 1_800_000_040_900, askAfterMs: 900 }] }, false);
    assert.equal(fields.market_id, "0xm");
    assert.equal(fields.capped, false);
    assert.equal(fields.rows.length, 1);
    assert.deepEqual(fields.rows[0], { source: "w200n20", direction: "UP", trade_time_ms: 1_800_000_040_000,
      received_at: 1_800_000_040.1, sec_since_open: 40.1, venue: "okx", lead_price: 80000, net_btc: 21.5, window_trades: 14,
      move_bp: null, ask: 0.42, other_ask: 0.6, band_bp: 1.2, signals300: 8, vol300_bp: 0.6, fair: 0.55, edge: 0.07,
      ask_after: 0.45, ask_after_at_ms: 1_800_000_040_900, ask_after_ms: 900, relay_recv_ms: null });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("flow-feed OK");
process.exit(0);
