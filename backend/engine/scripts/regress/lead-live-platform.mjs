// scheme live through the real TradingPlatform and core, with a fake gateway:
// - a price tick reaches the strategy; its FAK BUY reaches the gateway with
//   the tick's receive time as the trigger;
// - while that order is unanswered nothing else is sent;
// - a FAK the venue rejected (matched nothing) frees the round;
// - a partial fill: the core's position (3 Up) is what the next decision
//   reads; a close buys Down for exactly those 3 (not the 5 asked);
// - the strategy never sends a SELL.
// Run after `npm run build`:  node scripts/regress/lead-live-platform.mjs
import assert from "node:assert/strict";
import { TradingPlatform } from "../../dist/platform/platform.js";
import { createLeadLiveStrategy } from "../../dist/strategies/lead-live.js";

const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), ROUND = String(START);
const market = { id: "0xm", assetId: "btc", roundId: ROUND, name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: "0xm", outcome: "Up", tickSize: 0.01, minOrderSize: 1 },
                { tokenId: DOWN, marketId: "0xm", outcome: "Down", tickSize: 0.01, minOrderSize: 1 }] };
let now = START - 20;
const calls = [];
const replies = [];
const gateway = { mode: "live", durableIdentity: false,
  submit(request, instrument, prepared, timing) {
    calls.push({ request, timing });
    return new Promise(resolve => replies.push(resolve));
  },
  async cancel() { return true; } };
const platform = new TradingPlatform({ account: { accountId: "t", at: START - 60, cashAt: START - 60, cashUsd: 100, positions: [],
  openOrders: [], complete: true }, instruments: market.instruments,
  limits: { capitalUsd: 100, maxOrderUsd: 50, maxOpenOrders: 10, dailyLossUsd: null }, now: () => now,
  adapters: { gateway, estimateFee: request => 0.07 * request.price * (1 - request.price) * request.shares } });
platform.ingest({ kind: "market", market });
const strategy = createLeadLiveStrategy({ scheme: "live", shares: 5, limitPremium: 0.04, fromSec: 15, toSec: 285, maxAsk: 0.99 });
platform.attach(strategy);
platform.ingest({ kind: "timer", ts: now });
const side = (tokenId, bid, ask) => ({ assetId: tokenId, bid, ask, bidSize: 100, askSize: 100, sourceAt: now, expiresAt: now + 2 });
const quote = ([ub, ua, db, da]) => platform.ingest({ kind: "book", marketId: "0xm", roundId: ROUND, snapshot: { assetId: "btc", marketId: "0xm",
  roundId: ROUND, sourceAt: now, expiresAt: now + 2, tsUnix: now, receivedAtUnix: now, receivedAtMonoMs: performance.now(), marketAgeMs: 40,
  YES: side(UP, ub, ua), NO: side(DOWN, db, da) } });
const MEAN = 100000;
const price = dBp => ({ kind: "price", assetId: "btc", price: MEAN * Math.exp(dBp / 1e4), tradeTimeMs: (now - 0.05) * 1000,
  receivedAtUnix: now, receivedAtMonoMs: performance.now() - 2, openMean60: MEAN, vol300Bp: 1 });

// 1. A tick buys Up (FAK).
now = START + 60; quote([0.49, 0.50, 0.49, 0.51]);
now += 0.1; const p1 = price(8); platform.ingest(p1);
await new Promise(r => setTimeout(r, 20));
assert.equal(calls.length, 1, "the tick's order reached the gateway");
assert.deepEqual([calls[0].request.tokenId, calls[0].request.direction, calls[0].request.timeInForce, calls[0].request.shares],
  [UP, "BUY", "FAK", 5]);
assert.equal(calls[0].timing?.triggerReceivedAtMonoMs, p1.receivedAtMonoMs, "trigger = the tick's receive time");
// 2. Unanswered: the next tick sends nothing.
now += 0.1; platform.ingest(price(8));
await new Promise(r => setTimeout(r, 20));
assert.equal(calls.length, 1, "one order in flight");
// 3. The venue rejects it (a FAK that matched nothing): the next tick may buy again.
replies.shift()({ status: "rejected", error: "no orders found to match with FAK order" });
await platform.idle();
now += 0.1; platform.ingest(price(8));
await new Promise(r => setTimeout(r, 20));
assert.equal(calls.length, 1, "right after the miss: wait");
now += 2; quote([0.49, 0.50, 0.49, 0.51]);
now += 0.1; platform.ingest(price(8));
await new Promise(r => setTimeout(r, 20));
assert.equal(calls.length, 2, "2 s after the miss a new order");
// 4. It matches 3 of 5: the position is 3 Up.
replies.shift()({ status: "accepted", orderId: "0xo2", venueStatus: "matched", tradeIds: ["t1"] });
await platform.idle();
platform.ingest({ kind: "fill", fill: { tradeId: "t1", orderId: "0xo2", marketId: "0xm", roundId: ROUND, assetId: "btc", tokenId: UP,
  direction: "BUY", price: 0.5, shares: 3, feeUsd: 0.03, ts: now, isMaker: false, status: "MATCHED" } });
await platform.idle();
assert.equal(platform.account.current().positions.find(p => p.tokenId === UP)?.shares, 3, "the core holds 3 Up");
// 5. The book turns: Down cheap enough to close (not to flip): a BUY Down for exactly 3.
now += 1; quote([0.70, 0.71, 0.10, 0.11]);
now += 0.1; platform.ingest(price(0));
await new Promise(r => setTimeout(r, 20));
assert.equal(calls.length, 3, "a close was sent");
const last = calls[2].request;
assert.deepEqual([last.tokenId, last.direction, last.timeInForce], [DOWN, "BUY", "FAK"], "closes by buying the other side");
const o = strategy.exportState().rounds[0].orders[2];
assert.equal(last.shares, o.action === "flip" ? 3 + 5 : 3, `the held 3 (action ${o.action})`);
assert.ok(calls.every(c => c.request.direction === "BUY"), "never a SELL");
console.log("lead-live-platform OK");
