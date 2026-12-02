// Minimum ask (user 2026-12-02, minAsk, null = off): a signal whose side's ask
// is below minAsk is not bought; the round waits for a later signal, as with
// maxAsk. Live 11-18..12-02 (three accounts, orders minEdge -0.02 still
// takes): ask < 0.10 filled 83, won 3, -64.0, both halves negative, 11 of 13
// days (E:/pm-backup/live/day-1202/min_ask.py). The fair value overrates these
// cheap tickets, so minEdge lets them through.
//
//  1  config: null by default; null or (0, 1); below maxAsk; else rejected
//  2  ask below minAsk: no order, the reason names it; at minAsk: bought
//  3  the declined signal does not use the round's try: a later signal at a
//     normal ask buys
//  4  a retry obeys it too, and the journal names the rule for that signal
//  5  off (null): a cheap ask is bought as before
//  6  an older saved config without minAsk restores as null
//
// Run after `npm run build`:  node scripts/regress/min-ask.mjs
import assert from "node:assert/strict";
import { createStrategy, normalizeBinanceLeadConfig } from "../../dist/strategies/binance-lead.js";
import { leadJournalFields } from "../../dist/cli/platform.js";

const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), ROUND = String(START);
const market = { id: "0xm", assetId: "btc", roundId: ROUND, name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: "0xm", outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: DOWN, marketId: "0xm", outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
const BASE = { limitPremium: 0.04, shares: 5, restAfterMissSec: 5, maxAsk: 0.65 };
const submits = actions => actions.filter(a => a.kind === "submit").map(a => a.order);

function harness(config = {}) {
  const s = createStrategy({ ...BASE, ...config });
  const orders = new Map();
  const ctx = (now) => ({ mode: "live", now, markets: [market], books: [], estimateFee: () => 0.02,
    account: { cashUsd: 1000, positions: [], orders: [...orders.values()], quarantinedOrderIds: [],
      risk: { halted: false, availableUsd: 1000, occupiedUsd: 0 } } });
  let now = START - 20;
  s.onEvent({ kind: "timer", ts: now }, ctx(now));
  const at = (sec) => { now = START + sec; };
  const book = (ua, da) => s.onEvent({ kind: "book", marketId: "0xm", roundId: ROUND,
    snapshot: { assetId: "btc", marketId: "0xm", roundId: ROUND, sourceAt: now, expiresAt: now + 2, tsUnix: now, receivedAtUnix: now,
      receivedAtMonoMs: 0, marketAgeMs: 50, YES: { assetId: UP, bid: Math.max(0.01, ua - 0.01), ask: ua, sourceAt: now, expiresAt: now + 2 },
      NO: { assetId: DOWN, bid: Math.max(0.01, da - 0.01), ask: da, sourceAt: now, expiresAt: now + 2 } } }, ctx(now));
  let trade = 1;
  const signal = (direction) => ({ kind: "lead", assetId: "btc", direction, price: 100030, refPrice: 100000,
    moveBp: direction === "UP" ? 3 : -3, venue: "bybit", line: "direct", tradeId: trade++, tradeTimeMs: (now - 0.1) * 1000,
    receivedAtUnix: now, receivedAtMonoMs: 1 });
  const lead = (direction) => { const event = signal(direction); return { event, actions: s.onEvent(event, ctx(now)) }; };
  const update = (sent, status, filled = 0) => {
    const order = { ...sent, strategyId: "binance-lead", orderId: `o-${sent.clientOrderId}`, status, filledShares: filled,
      reservedUsd: 0, reservedShares: 0, createdAt: now, updatedAt: now };
    orders.set(sent.clientOrderId, order);
    s.onEvent({ kind: "order", order }, ctx(now));
  };
  return { s, at, book, lead, update, round: () => s.exportState().rounds[0] };
}

// 1 config
{
  assert.equal(normalizeBinanceLeadConfig({}).minAsk, null, "off by default");
  assert.equal(normalizeBinanceLeadConfig({ minAsk: 0.1 }).minAsk, 0.1);
  for (const bad of [0, 1, -0.1, 1.2, "0.1", Number.NaN]) {
    assert.throws(() => normalizeBinanceLeadConfig({ minAsk: bad }), /minAsk/, `rejects ${bad}`);
  }
  assert.throws(() => normalizeBinanceLeadConfig({ minAsk: 0.7, maxAsk: 0.65 }), /minAsk/, "must be below maxAsk");
}
// 2 below minAsk: skipped with its reason; at minAsk: bought.
{
  const h = harness({ minAsk: 0.1 });
  h.at(40); h.book(0.09, 0.92);
  assert.deepEqual(submits(h.lead("UP").actions), [], "ask 0.09 under 0.10: no order");
  assert.equal(h.round().reason, "卖价 0.09 低于下限 0.10，等下一个信号");
  assert.equal(h.round().stages.length, 0, "the round's try is not used");
  // 3 a later signal at a normal ask buys.
  h.at(50); h.book(0.10, 0.91);
  const [buy] = submits(h.lead("UP").actions);
  assert.equal(buy?.price, 0.14, "ask exactly at minAsk: bought at 0.10 + 0.04");
}
// 4 a retry obeys it; the journal names the rule.
{
  const h = harness({ minAsk: 0.1, retryMax: 1 });
  h.at(40); h.book(0.40, 0.61);
  const [first] = submits(h.lead("UP").actions);
  h.update(first, "OPEN");
  h.update(first, "CANCELLED");
  h.at(60); h.book(0.95, 0.05);
  const { event, actions } = h.lead("DOWN");
  assert.deepEqual(submits(actions), [], "a retry at ask 0.05: no order");
  assert.equal(h.round().stages.length, 1, "and the retry is not used up");
  const fields = leadJournalFields(event, h.s.roundAt(event.receivedAtUnix), false, h.s.signalNote(event));
  assert.equal(fields.reason, "第 1 次再试：卖价 0.05 低于下限 0.10，等下一个信号");
}
// 5 off: a cheap ask is bought.
{
  const h = harness();
  h.at(40); h.book(0.05, 0.96);
  assert.equal(submits(h.lead("UP").actions).length, 1, "minAsk null: bought");
}
// 6 an older saved state without minAsk restores as null.
{
  const h = harness();
  const state = h.s.exportState();
  delete state.config.minAsk;
  for (const round of state.rounds) delete round.config.minAsk;
  const restored = createStrategy({}, state);
  assert.equal(restored.exportState().config.minAsk, null);
}
console.log("min-ask OK");
process.exit(0);
