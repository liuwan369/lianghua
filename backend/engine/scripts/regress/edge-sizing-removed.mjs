// Size by edge is gone (user 2026-12-04). Live evidence: with it on, 1423
// filled orders made +240 against +308 at the configured size, worse on all
// three accounts; the >= 0.07 tier was -105.5 against -37.8, because the fair
// value overrates its own extremes (11-23: it scored a high edge at +0.086 a
// share against +0.003 live). The flow signal replaces the idea with real
// traded size.
//
//  1  a buy is always the configured shares, whatever the edge
//  2  the edge and the fair value are still computed and recorded (the flow
//     comparison reads them, and minEdge still gates on the edge)
//  3  presign signs one size per price, not three
//  4  the config no longer takes edgeSizing; an old file with it still loads
//  5  an old 15-share order (placed when sizing was on) still restores
//
//   node scripts/regress/edge-sizing-removed.mjs
import assert from "node:assert/strict";
import { createStrategy, normalizeBinanceLeadConfig, presignPrices, leadShares }
  from "../../dist/strategies/binance-lead.js";

const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), ROUND = String(START);
const market = { id: "0xm", assetId: "btc", roundId: ROUND, name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: "0xm", outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: DOWN, marketId: "0xm", outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
const BASE = { shares: 10, limitPremium: 0.04, maxAsk: 0.65, openBandBp: 0, openLine: "mean60", fromSec: 30, toSec: 265 };
const OPEN = 100_000;

function harness(config = {}) {
  const s = createStrategy({ ...BASE, ...config });
  const orders = new Map();
  const ctx = (now) => ({ mode: "live", now, markets: [market], books: [], estimateFee: () => 0.02,
    account: { cashUsd: 10_000, positions: [], orders: [...orders.values()], quarantinedOrderIds: [],
      risk: { halted: false, availableUsd: 10_000, occupiedUsd: 0 } } });
  let now = START - 20;
  s.onEvent({ kind: "timer", ts: now }, ctx(now));
  const at = (sec) => { now = START + sec; };
  const book = (ua, da) => s.onEvent({ kind: "book", marketId: "0xm", roundId: ROUND,
    snapshot: { assetId: "btc", marketId: "0xm", roundId: ROUND, sourceAt: now, expiresAt: now + 2, tsUnix: now,
      receivedAtUnix: now, receivedAtMonoMs: 0, marketAgeMs: 50,
      YES: { assetId: UP, bid: ua - 0.01, ask: ua, sourceAt: now, expiresAt: now + 2 },
      NO: { assetId: DOWN, bid: da - 0.01, ask: da, sourceAt: now, expiresAt: now + 2 } } }, ctx(now));
  let trade = 1;
  // `vol` drives the fair value: a small vol with a price far from the line
  // gives a big edge, a large vol a small one.
  const lead = (direction, atBp, vol) => s.onEvent({ kind: "lead", assetId: "btc", direction,
    price: OPEN * (1 + (direction === "UP" ? 1 : -1) * atBp / 1e4),
    refPrice: OPEN, moveBp: (direction === "UP" ? 1 : -1) * 2.02, venue: "bybit", line: "direct",
    tradeId: trade++, tradeTimeMs: (now - 0.1) * 1000, receivedAtUnix: now, receivedAtMonoMs: 1,
    openPrice: OPEN, openMean60: OPEN, vol300Bp: vol, signals300: 4 }, ctx(now))
    .filter(a => a.kind === "submit").map(a => a.order);
  return { s, at, book, lead, round: () => s.exportState().rounds[0] };
}

// 1 whatever the edge, the order is the configured shares.
for (const [label, atBp, vol] of [["a big edge", 8, 0.3], ["a small edge", 0.2, 3.0], ["a negative edge", -8, 0.3]]) {
  const h = harness();
  h.at(40); h.book(0.40, 0.61);
  const [order] = h.lead("UP", atBp, vol);
  assert.ok(order, `${label}: an order went out`);
  assert.equal(order.shares, leadShares(BASE.shares, order.price), `${label}: the configured size`);
  const stage = h.round().stages[0];
  // 2 the edge is still recorded, and no shares were picked from it.
  assert.ok(stage.edge !== undefined && stage.fair !== undefined, `${label}: fair value and edge recorded`);
  assert.equal(stage.edgeShares, undefined, `${label}: no edge-picked size is stored`);
}
// The edges really differ, so case 1 is not vacuous.
{
  const edges = [];
  for (const [atBp, vol] of [[8, 0.3], [0.2, 3.0], [-8, 0.3]]) {
    const h = harness();
    h.at(40); h.book(0.40, 0.61);
    h.lead("UP", atBp, vol);
    edges.push(h.round().stages[0].edge);
  }
  assert.ok(Math.max(...edges) - Math.min(...edges) > 0.1, `the edges span a range: ${edges.map(e => e.toFixed(3))}`);
}

// 2b minEdge still gates on that edge.
{
  const h = harness({ minEdge: 0.5 });          // unreachably high: nothing may be bought
  h.at(40); h.book(0.40, 0.61);
  assert.deepEqual(h.lead("UP", 1, 1.0), [], "minEdge still declines on the edge");
  assert.match(h.round().reason, /优势/);
}

// 3 presign signs one size per price.
{
  const prices = presignPrices(normalizeBinanceLeadConfig(BASE), 0.01);
  assert.ok(prices.length > 0);
  for (const price of prices) {
    assert.equal(price.sizes.length, 1, `one size per price, got ${price.sizes.length}`);
    assert.equal(price.sizes[0], price.shares);
  }
}

// 4 the config no longer takes edgeSizing, and an old file with it still loads.
{
  const config = normalizeBinanceLeadConfig(BASE);
  assert.equal("edgeSizing" in config, false, "edgeSizing is not a config field any more");
  const legacy = normalizeBinanceLeadConfig({ ...BASE, edgeSizing: true }, { legacy: true });
  assert.equal("edgeSizing" in legacy, false, "a stored edgeSizing is dropped, not an error");
  assert.equal(legacy.shares, BASE.shares);
  // A draft (strict input) must not fail on it either: the console may still send it once.
  assert.equal("edgeSizing" in normalizeBinanceLeadConfig({ ...BASE, edgeSizing: false }), false);
}

// 5 an old 15-share order from when sizing was on still restores.
{
  const h = harness();
  h.at(40); h.book(0.40, 0.61);
  h.lead("UP", 1, 1.0);
  const state = h.s.exportState();
  const stage = state.rounds[0].stages[0];
  // As the engine wrote it then: 15 shares picked by the edge.
  stage.shares = leadShares(15, stage.price);
  stage.edgeShares = 15;
  const restored = createStrategy(normalizeBinanceLeadConfig(BASE), state);
  const back = restored.exportState().rounds[0].stages[0];
  assert.equal(back.shares, stage.shares, "the order's own size is kept");
  assert.equal(back.edgeShares, 15, "and what the edge had picked, for the history page");
}

console.log("edge-sizing-removed OK");
