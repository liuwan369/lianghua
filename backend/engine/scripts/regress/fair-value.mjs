// Fair value and the edge recorded on every buy. (Was edge-sizing.mjs; size by
// edge was removed 2026-12-04, the fair value stays: minEdge gates on this edge
// and the flow-signal comparison records it.)
// - leadFairValue: at the line it is 0.5; ahead of the line with little time
//   left near 1; behind it near 0; without openMean60 or a volatility none;
// - a buy records fair and edge = fair - limit - taker fee, and is always the
//   configured shares;
// - a fair value of exactly 0 or 1 (the normal CDF saturates) restores;
// - settlement: a receipt with an exchange OrderFilled is a trade, never a payout.
// Run after `npm run build`:  node scripts/regress/fair-value.mjs
import assert from "node:assert/strict";
import { createStrategy, leadFairValue, presignPrices } from "../../dist/strategies/binance-lead.js";
import { receiptIsTrade } from "../../dist/platform/live-settlement.js";
import { CTF_EXCHANGE, PUSD } from "../../dist/live/contracts.js";

const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), ROUND = String(START);
const market = { id: "0xm", assetId: "btc", roundId: ROUND, name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: "0xm", outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: DOWN, marketId: "0xm", outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
const account = ({ risk = {}, positions = [], ...rest } = {}) => ({ cashUsd: 1000, positions, orders: [], quarantinedOrderIds: [],
  risk: { halted: false, availableUsd: 1000, occupiedUsd: 0, ...risk }, ...rest });
const ctx = (now, acct = account()) => ({ mode: "live", now, markets: [market], books: [], account: acct, estimateFee: () => 0.02 });
const book = (t, ua, da, ub = 0.4, db = 0.4) => ({ kind: "book", marketId: "0xm", roundId: ROUND,
  snapshot: { assetId: "btc", marketId: "0xm", roundId: ROUND, sourceAt: t, expiresAt: t + 2, tsUnix: t, receivedAtUnix: t,
    receivedAtMonoMs: 0, marketAgeMs: 50, YES: { assetId: UP, bid: ub, ask: ua, sourceAt: t, expiresAt: t + 2 },
    NO: { assetId: DOWN, bid: db, ask: da, sourceAt: t, expiresAt: t + 2 } } });
const lead = (S, direction = "UP", extra = {}) => ({ kind: "lead", assetId: "btc", direction, price: 100030, refPrice: 100000,
  moveBp: 3, venue: "bybit", line: "direct", tradeId: Math.round(S * 1000), tradeTimeMs: (S - 0.1) * 1000, receivedAtUnix: S,
  receivedAtMonoMs: 1, openMean60: 100020, vol300Bp: 0.5, ...extra });
const at = (s, e, now, acct) => s.onEvent(e, ctx(now, acct));
const submits = actions => actions.filter(a => a.kind === "submit").map(a => a.order);
const record = (o, status, filled, orderId, now) => ({ ...o, strategyId: "binance-lead", orderId, status, filledShares: filled,
  reservedUsd: 0, reservedShares: 0, createdAt: now, updatedAt: now });
const S = START + 60;
const close = (a, b, m, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${m}: ${a} vs ${b}`);

// --- fair value ---
{
  close(leadFairValue({ price: 100000, openMean60: 100000, vol300Bp: 0.5, direction: "UP" }, 200), 0.5, "at the line");
  assert.ok(leadFairValue({ price: 100100, openMean60: 100000, vol300Bp: 0.5, direction: "UP" }, 60) > 0.95, "10 bp ahead, 60 s left");
  assert.ok(leadFairValue({ price: 100100, openMean60: 100000, vol300Bp: 0.5, direction: "DOWN" }, 60) < 0.05, "the other side");
  assert.equal(leadFairValue({ price: 100000, vol300Bp: 0.5, direction: "UP" }, 200), undefined, "no open mean");
  assert.equal(leadFairValue({ price: 100000, openMean60: 100000, direction: "UP" }, 200), undefined, "no volatility");
}
// A round with a signal 3 bp ahead of the line, 240 s left, ask 0.55 (limit 0.63).
const placed = (config, extra, direction = "UP") => {
  const s = createStrategy({ limitPremium: 0.08, shares: 10, restAfterMissSec: 4, ...config });
  at(s, { kind: "timer", ts: START - 20 }, START - 20);
  at(s, book(S - 1, 0.55, 0.47), S - 1);
  const [buy] = submits(at(s, lead(S, direction, extra), S + 0.002));
  return { s, buy };
};
{
  const off = placed({});
  assert.equal(off.buy.shares, 10, "the configured shares, whatever the edge");
  const st = off.s.exportState().rounds[0].stages[0];
  assert.ok(st.fair > 0.5 && st.fair < 1, `fair recorded: ${st.fair}`);
  close(st.edge, st.fair - 0.63 - 0.07 * 0.63 * 0.37, "edge = fair - limit - fee");
  assert.equal(st.edgeShares, undefined, "no size is picked from the edge");
  // A far bigger edge still buys the configured size.
  const hi = placed({}, { price: 100200, openMean60: 100000, vol300Bp: 0.3 });
  assert.ok(hi.s.exportState().rounds[0].stages[0].edge > st.edge, "a bigger edge");
  assert.equal(hi.buy.shares, 10, "still the configured shares");
  for (const r of [hi, off]) assert.doesNotThrow(() => createStrategy({}, r.s.exportState()), "restores");
  // Presign signs one size per limit.
  assert.deepEqual(presignPrices({ maxAsk: 0.8, limitPremium: 0.08, shares: 10 }, 0.01).find(p => p.price === 0.63).sizes, [10]);
}
{
  // The normal CDF saturates: a fair value of exactly 0 or 1 is recorded and restores.
  const r = placed({}, { price: 100600, openMean60: 100000, vol300Bp: 0.3 });
  const st = r.s.exportState().rounds[0].stages[0];
  assert.equal(st.fair, 1, "60 bp ahead with a calm 5 minutes: 1");
  assert.doesNotThrow(() => createStrategy({}, r.s.exportState()), "fair 1 restores");
  const d = placed({}, { price: 99400, openMean60: 100000, vol300Bp: 0.3 });
  assert.equal(d.s.exportState().rounds[0].stages[0].fair, 0, "60 bp behind: 0");
  assert.doesNotThrow(() => createStrategy({}, d.s.exportState()), "fair 0 restores");
}
{
  // Settlement: a sale's receipt (exchange OrderFilled) is never a redemption payout.
  const filledTopic = "0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee";
  assert.equal(receiptIsTrade([{ address: CTF_EXCHANGE.toLowerCase(), topics: [filledTopic] }, { address: PUSD, topics: ["0xdd"] }]), true);
  assert.equal(receiptIsTrade([{ address: PUSD, topics: ["0xdd"] }]), false, "a redemption: pUSD only");
  assert.equal(receiptIsTrade([{ address: "0x" + "ab".repeat(20), topics: [filledTopic] }]), false, "OrderFilled from another contract");
}
console.log("fair-value OK");
process.exit(0);
