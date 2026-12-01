// Size by edge (user 2026-11-17, off by default): off, the edge is only
// recorded; on, it picks the shares. (Split from edge-exit.mjs 2026-11-30 when
// the exit on a reverse signal was removed.)
// - leadFairValue: at the line it is 0.5; ahead of the line with little time
//   left near 1; behind it near 0; without openMean60 or a volatility none;
// - edgeShares: >= 0.07 -> 15, < -0.04 -> 5, else the configured shares;
// - behind and late (user 2026-12-01): a high edge whose signal is still more
//   than 1.5 bp behind the 60 s pre-open mean with under 150 s left picks 5,
//   not 15 (live 11-17..12-01: those 15-share buys won 0 of 17); ahead, only
//   1 bp behind, or with 150 s or more left keeps 15; the signal's own side
//   (a DOWN is behind when the price is above the mean);
// - off: the order is 10 shares, the stage records fair / edge / edgeShares;
//   on: the order carries the picked shares; the state restores either way;
// - presignPrices signs 5 / 10 / 15 at each limit when edgeSizing is on;
// - a fair value of exactly 0 or 1 (the normal CDF saturates) restores;
// - settlement: a receipt with an exchange OrderFilled is a trade, never a payout.
// Run after `npm run build`:  node scripts/regress/edge-sizing.mjs
import assert from "node:assert/strict";
import { createStrategy, normalizeBinanceLeadConfig, leadFairValue, edgeShares, presignPrices,
  EDGE_HIGH, EDGE_LOW, LATE_BEHIND_BP, LATE_LEFT_SEC } from "../../dist/strategies/binance-lead.js";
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

// --- fair value and the edge tiers ---
{
  close(leadFairValue({ price: 100000, openMean60: 100000, vol300Bp: 0.5, direction: "UP" }, 200), 0.5, "at the line");
  assert.ok(leadFairValue({ price: 100100, openMean60: 100000, vol300Bp: 0.5, direction: "UP" }, 60) > 0.95, "10 bp ahead, 60 s left");
  assert.ok(leadFairValue({ price: 100100, openMean60: 100000, vol300Bp: 0.5, direction: "DOWN" }, 60) < 0.05, "the other side");
  assert.equal(leadFairValue({ price: 100000, vol300Bp: 0.5, direction: "UP" }, 200), undefined, "no open mean");
  assert.equal(leadFairValue({ price: 100000, openMean60: 100000, direction: "UP" }, 200), undefined, "no volatility");
  assert.equal(edgeShares(EDGE_HIGH, 10), 15); assert.equal(edgeShares(EDGE_HIGH - 1e-9, 10), 10);
  assert.equal(edgeShares(EDGE_LOW, 10), 10); assert.equal(edgeShares(EDGE_LOW - 1e-9, 10), 5);
  assert.equal(edgeShares(undefined, 10), 10, "no edge: configured");
  const d = normalizeBinanceLeadConfig({});
  assert.equal(d.edgeSizing, false);
  assert.throws(() => normalizeBinanceLeadConfig({ edgeSizing: "on" }), /edgeSizing/);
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
  assert.equal(off.buy.shares, 10, "edgeSizing off: the configured shares");
  const st = off.s.exportState().rounds[0].stages[0];
  assert.ok(st.fair > 0.5 && st.fair < 1, `fair recorded: ${st.fair}`);
  close(st.edge, st.fair - 0.63 - 0.07 * 0.63 * 0.37, "edge = fair - limit - fee");
  assert.ok([5, 10, 15].includes(st.edgeShares), "the shares it would pick are recorded");
  // Far ahead and late: a big edge picks 15 when on.
  const hi = placed({ edgeSizing: true }, { price: 100200, openMean60: 100000, vol300Bp: 0.3 });
  const hst = hi.s.exportState().rounds[0].stages[0];
  assert.ok(hst.edge >= EDGE_HIGH, `big edge ${hst.edge}`);
  assert.equal(hi.buy.shares, 15, "edgeSizing on: 15 shares");
  // Behind the line: a low edge picks 5.
  const lo = placed({ edgeSizing: true }, { price: 99980, openMean60: 100000, vol300Bp: 0.3 });
  assert.equal(lo.buy.shares, 5, "edgeSizing on, behind the line: 5 shares");
  // 15 shares over the round budget: falls back to the configured 10, not skipped.
  const capped = placed({ edgeSizing: true, roundBudgetUsd: 8 }, { price: 100200, openMean60: 100000, vol300Bp: 0.3 });
  assert.equal(capped.buy?.shares, 10, "over budget at 15: 10");
  const tight = placed({ edgeSizing: true, roundBudgetUsd: 3 }, { price: 100200, openMean60: 100000, vol300Bp: 0.3 });
  assert.equal(tight.buy, undefined, "10 does not fit either: no order");
  // Restores with any tier.
  for (const r of [hi, lo, off]) assert.doesNotThrow(() => createStrategy({}, r.s.exportState()), "restores");
  // Presign covers the tiers.
  const plan = presignPrices({ maxAsk: 0.8, limitPremium: 0.08, shares: 10, edgeSizing: true }, 0.01);
  assert.deepEqual(plan.find(p => p.price === 0.63).sizes, [5, 10, 15]);
  assert.deepEqual(presignPrices({ maxAsk: 0.8, limitPremium: 0.08, shares: 10 }, 0.01).find(p => p.price === 0.63).sizes, [10]);
}
// Behind and late: a high edge does not add shares; it buys 5.
{
  assert.equal(LATE_BEHIND_BP, 1.5); assert.equal(LATE_LEFT_SEC, 150);
  assert.equal(edgeShares(0.2, 10, true), 5, "high edge, behind and late: 5");
  assert.equal(edgeShares(0.2, 10, false), 15);
  assert.equal(edgeShares(0, 10, true), 10, "a middle edge keeps the configured size");
  assert.equal(edgeShares(-0.1, 10, true), 5);
  // A cheap UP (ask 0.20, limit 0.28: 5 shares clear the $1 minimum) on a signal `behindBp` under the mean, `left` s before the close.
  const cheap = (config, behindBp, left, direction = "UP") => {
    const s = createStrategy({ limitPremium: 0.08, shares: 10, restAfterMissSec: 4, maxAsk: 0.8, ...config });
    const now = START + 300 - left;
    at(s, { kind: "timer", ts: START - 20 }, START - 20);
    at(s, book(now - 1, direction === "UP" ? 0.20 : 0.82, direction === "UP" ? 0.82 : 0.20), now - 1);
    const sign = direction === "UP" ? -1 : 1;
    const [buy] = submits(at(s, lead(now, direction, { price: 100000 * (1 + sign * behindBp / 1e4), openMean60: 100000, vol300Bp: 1 }), now + 0.002));
    return { buy, stage: s.exportState().rounds[0].stages[0] };
  };
  const late = cheap({ edgeSizing: true }, 2, 120);
  assert.ok(late.stage.edge >= EDGE_HIGH, `precondition: a high edge ${late.stage.edge}`);
  assert.equal(late.buy.shares, 5, "2 bp behind, 120 s left: 5 shares");
  assert.equal(late.stage.edgeShares, 5, "and the stage records it");
  assert.equal(cheap({ edgeSizing: true }, 2, 120, "DOWN").buy.shares, 5, "a DOWN above the mean is behind too");
  const early = cheap({ edgeSizing: true }, 2, 160);
  assert.ok(early.stage.edge >= EDGE_HIGH, `precondition: ${early.stage.edge}`);
  assert.equal(early.buy.shares, 15, "150 s or more left: 15");
  const near = cheap({ edgeSizing: true }, 1, 120);
  assert.ok(near.stage.edge >= EDGE_HIGH, `precondition: ${near.stage.edge}`);
  assert.equal(near.buy.shares, 15, "only 1 bp behind: 15");
  // Off: only recorded.
  const off = cheap({}, 2, 120);
  assert.equal(off.buy.shares, 10, "edgeSizing off: the configured shares");
  assert.equal(off.stage.edgeShares, 5, "the 5 it would pick is recorded");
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
console.log("edge-sizing OK");
process.exit(0);
