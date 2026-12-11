// scheme live journal (cli/platform.ts): lead_live_order once per order when
// it is final (a record-only paper order at once), with the decision's
// numbers and the fill; lead_live_round once per round at its end; the
// status adapter liveStatus gives the status line binance-lead's shape (no
// stages) plus the last orders.
// Run after `npm run build`:  node scripts/regress/lead-live-journal.mjs
import assert from "node:assert/strict";
import { createLeadLiveLog, leadLiveOrderFields, liveStatus } from "../../dist/cli/platform.js";
import { createLeadLiveStrategy } from "../../dist/strategies/lead-live.js";

const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), MID = "0xm";
const market = { id: MID, assetId: "btc", roundId: String(START), name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: MID, outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: DOWN, marketId: MID, outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
const acct = { cashUsd: 100, positions: [], orders: [], quarantinedOrderIds: [], risk: { halted: false, availableUsd: 100, occupiedUsd: 0 } };
const ctx = now => ({ mode: "live", now, markets: [market], books: [], account: acct });
const book = t => ({ kind: "book", marketId: MID, roundId: String(START), snapshot: { assetId: "btc", marketId: MID, roundId: String(START),
  sourceAt: t, expiresAt: t + 2, tsUnix: t, receivedAtUnix: t, receivedAtMonoMs: 0, marketAgeMs: 50,
  YES: { assetId: UP, bid: 0.49, ask: 0.5, sourceAt: t, expiresAt: t + 2 }, NO: { assetId: DOWN, bid: 0.49, ask: 0.51, sourceAt: t, expiresAt: t + 2 } } });
const tick = t => ({ kind: "price", assetId: "btc", price: 100080.3, tradeTimeMs: t * 1000, receivedAtUnix: t, receivedAtMonoMs: 1,
  openMean60: 100000, vol300Bp: 1 });
const LIVE = { scheme: "live", shares: 5, limitPremium: 0.04, fromSec: 15, toSec: 285, maxAsk: 0.99 };

// Live: the line waits for the final order, then carries fill and numbers.
{
  const st = createLeadLiveStrategy(LIVE);
  const lines = [];
  const log = createLeadLiveLog(st, (event, fields, id) => lines.push({ event, fields, id }), START - 30);
  const on = (e, t) => { st.onEvent(e, ctx(t)); log.observe(e, t); };
  on({ kind: "timer", ts: START - 20 }, START - 20);
  on(book(START + 59.5), START + 59.5);
  const [action] = st.onEvent(tick(START + 60), ctx(START + 60)); log.observe(tick(START + 60), START + 60);
  assert.ok(action?.kind === "submit");
  assert.equal(lines.filter(l => l.event === "lead_live_order").length, 0, "not before the order is final");
  const id = action.order.clientOrderId;
  const record = { ...action.order, strategyId: "binance-lead", orderId: "0xo", status: "FILLED", filledShares: 5, reservedUsd: 0, reservedShares: 0,
    createdAt: START + 60, updatedAt: START + 61, httpAckAt: START + 61.1, totalLatencyMs: 1100 };
  const fill = { tradeId: "t", orderId: "0xo", tokenId: UP, direction: "BUY", price: 0.51, shares: 5, feeUsd: 0.09, ts: START + 61, isMaker: false };
  on({ kind: "fill", fill }, START + 61);
  on({ kind: "order", order: record }, START + 61.1);
  const order = lines.filter(l => l.event === "lead_live_order");
  assert.equal(order.length, 1);
  assert.equal(order[0].id, `lead_live_order:${id}`);
  const f = order[0].fields;
  assert.deepEqual([f.action, f.direction, f.status, f.filled_shares, f.avg_fill_price, f.limit_price, f.ask_at_decision],
    ["open", "UP", "FILLED", 5, 0.51, 0.54, 0.5]);
  assert.ok(Number.isFinite(f.f) && Number.isFinite(f.edge_up) && Number.isFinite(f.d_bp), "the decision's numbers");
  assert.equal(f.total_ack_latency_ms, 1100);
  on({ kind: "timer", ts: START + 300 }, START + 300);
  const rounds = lines.filter(l => l.event === "lead_live_round");
  assert.equal(rounds.length, 1); assert.equal(rounds[0].fields.orders, 1);
  on({ kind: "timer", ts: START + 301 }, START + 301);
  assert.equal(lines.filter(l => l.event === "lead_live_round").length, 1, "once a round");
  // Status adapter.
  const status = liveStatus(st);
  assert.equal(status.rounds[0].stages.length, 0);
  assert.equal(status.rounds[0].liveOrders.length, 1);
  assert.equal(status.rounds[0].scheme, "live");
}
// Record-only: the paper order is written at once.
{
  const st = createLeadLiveStrategy(LIVE, undefined, { recordOnly: true });
  const lines = [];
  const log = createLeadLiveLog(st, (event, fields, id) => lines.push({ event, fields, id }), START - 30);
  st.onEvent({ kind: "timer", ts: START - 20 }, ctx(START - 20));
  st.onEvent(book(START + 59.5), ctx(START + 59.5));
  const e = tick(START + 60);
  assert.equal(st.onEvent(e, ctx(START + 60)).length, 0);
  log.observe(e, START + 60);
  const order = lines.filter(l => l.event === "lead_live_order");
  assert.equal(order.length, 1);
  assert.deepEqual([order[0].fields.status, order[0].fields.run_mode, order[0].fields.filled_shares, order[0].fields.avg_fill_price],
    ["PAPER", "record_only", 5, 0.5]);
}
// A restart: the saved state's final orders are not written again (the new run
// would label them with its own price source); a new order is.
{
  const st = createLeadLiveStrategy(LIVE, undefined, { recordOnly: true });
  st.onEvent({ kind: "timer", ts: START - 20 }, ctx(START - 20));
  st.onEvent(book(START + 59.5), ctx(START + 59.5));
  st.onEvent(tick(START + 60), ctx(START + 60));
  const again = createLeadLiveStrategy(LIVE, st.exportState(), { recordOnly: true });
  assert.equal(again.roundList()[0].orders.length, 1, "restored");
  const lines = [];
  const log = createLeadLiveLog(again, (event, fields, id) => lines.push({ event, fields, id }), START + 70);
  log.observe({ kind: "timer", ts: START + 70 }, START + 70);
  assert.equal(lines.filter(l => l.event === "lead_live_order").length, 0, "the restored order is not written again");
}
assert.equal(leadLiveOrderFields(undefined, undefined, undefined, []).action, null, "no order: nulls, no throw");
console.log("lead-live-journal OK");
