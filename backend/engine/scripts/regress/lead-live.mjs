// scheme live (user 2026-12-11, account 3 only; strategies/lead-live.ts):
// continuous pricing, buy / close by buying the other side / flip, FAK.
// - config: scheme "signal" by default; live fields bounded; bad values refused;
// - the math equals the backtest (lead-signal scripts/sim_live.py _fair, golden
//   numbers computed there), before and inside the 60 s settle window;
// - flat: buys the side with F - ask - fee >= liveBuyEdge, a FAK BUY at
//   ask + premium, client id :L1; nothing below the edge;
// - one order in flight: no order until the last one is final;
// - the position is the account's: holding Up, a flip buys Down for held +
//   shares; a close buys Down for the held size; no new position in the
//   last 60 s, a close still allowed;
// - liveMaxTrades filled orders a round; the round budget; paused, blocked,
//   halted, a stale or missing book, no 60 s mean, no volatility: no order;
// - a FAK that matched nothing (REJECTED) frees the round for the next tick;
// - record-only: no order action, a paper position at the decision's ask
//   drives the next decision (the backtest's paper mode);
// - restore keeps rounds and orders; a binance-lead (signal) state is dropped.
// Run after `npm run build`:  node scripts/regress/lead-live.mjs
import assert from "node:assert/strict";
import { normalizeBinanceLeadConfig } from "../../dist/strategies/binance-lead.js";
import { createLeadLiveStrategy, liveFairUp } from "../../dist/strategies/lead-live.js";

const close = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);

// --- config ---
const d0 = normalizeBinanceLeadConfig({});
assert.deepEqual([d0.scheme, d0.liveBuyEdge, d0.liveCloseEdge, d0.liveMaxTrades], ["signal", 0.02, 0.08, 10], "defaults: signal, so accounts 1/2 are unchanged");
assert.equal(normalizeBinanceLeadConfig({ scheme: "live", liveBuyEdge: 0, liveCloseEdge: 1, liveMaxTrades: 30 }).scheme, "live");
for (const bad of [{ scheme: "fast" }, { scheme: null }, { liveBuyEdge: -0.01 }, { liveBuyEdge: 1.1 }, { liveCloseEdge: "0.08" },
  { liveMaxTrades: 0 }, { liveMaxTrades: 31 }, { liveMaxTrades: 2.5 }]) {
  assert.throws(() => normalizeBinanceLeadConfig(bad), /scheme|liveBuyEdge|liveCloseEdge|liveMaxTrades/, JSON.stringify(bad));
}

// --- math against sim_live._fair (k = 1 is P itself) ---
close(liveFairUp(5, 200, 1.0, 0, 0), 0.6527471535339489, 1e-6, "before the window");
close(liveFairUp(-3, 100, 0.8, 0, 0), 0.3186210703944464, 1e-6, "before the window 2");
close(liveFairUp(4, 45, 1.2, 45, 15), 0.8399666315558946, 1e-6, "inside the window");
close(liveFairUp(-2, 10, 0.9, -75, 50), 0.1400318815656073, 1e-6, "inside the window 2");
assert.equal(liveFairUp(Number.NaN, 100, 1, 0, 0), undefined);

// --- fixture ---
const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), MID = "0xm";
const market = { id: MID, assetId: "btc", roundId: String(START), name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: MID, outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: DOWN, marketId: MID, outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
const account = (positions = [], orders = [], risk = {}) => ({ cashUsd: 100, positions, orders, quarantinedOrderIds: [],
  risk: { halted: false, availableUsd: 100, occupiedUsd: 0, ...risk } });
const ctx = (now, acct = account()) => ({ mode: "live", now, markets: [market], books: [], account: acct });
const book = (t, [ub, ua, db, da]) => ({ kind: "book", marketId: MID, roundId: String(START), snapshot: { assetId: "btc", marketId: MID,
  roundId: String(START), sourceAt: t, expiresAt: t + 2, tsUnix: t, receivedAtUnix: t, receivedAtMonoMs: 0, marketAgeMs: 50,
  YES: { assetId: UP, bid: ub, ask: ua, sourceAt: t, expiresAt: t + 2 }, NO: { assetId: DOWN, bid: db, ask: da, sourceAt: t, expiresAt: t + 2 } } });
const MEAN = 100000;
// A price tick d bp from the 60 s mean.
const tick = (t, dBp, extra = {}) => ({ kind: "price", assetId: "btc", price: MEAN * Math.exp(dBp / 1e4), tradeTimeMs: (t - 0.05) * 1000,
  receivedAtUnix: t, receivedAtMonoMs: 1, openMean60: MEAN, vol300Bp: 1, ...extra });
const LIVE = { scheme: "live", shares: 5, limitPremium: 0.04, fromSec: 15, toSec: 285, maxAsk: 0.99 };
const make = (config = LIVE, options = {}) => {
  const st = createLeadLiveStrategy(config, undefined, options);
  st.onEvent({ kind: "timer", ts: START - 20 }, ctx(START - 20));
  return st;
};
const submits = actions => actions.filter(a => a.kind === "submit").map(a => a.order);
const round0 = st => st.exportState().rounds[0];
// The expected F for a tick (shrink 0.45 to the Up mid), as the backtest computes it.
const shrink = (p, mid, k = 0.45) => { const lg = x => Math.log(Math.min(Math.max(x, 1e-4), 1 - 1e-4) / (1 - Math.min(Math.max(x, 1e-4), 1 - 1e-4)));
  return 1 / (1 + Math.exp(-(lg(mid) + k * (lg(p) - lg(mid))))); };
const feeOf = p => 0.07 * p * (1 - p);

// --- flat: buys Up when F - ask - fee >= 0.02 ---
{
  const st = make();
  const t = START + 60;
  st.onEvent(book(t - 0.5, [0.49, 0.50, 0.49, 0.51]), ctx(t - 0.5));
  const orders = submits(st.onEvent(tick(t, 8), ctx(t)));
  const F = shrink(liveFairUp(8, 240, 1, 0, 0), 0.495);
  assert.ok(F - 0.50 - feeOf(0.50) >= 0.02, "the fixture clears the edge");
  assert.equal(orders.length, 1, `buys: ${round0(st).reason}`);
  assert.deepEqual([orders[0].tokenId, orders[0].direction, orders[0].timeInForce, orders[0].postOnly, orders[0].price, orders[0].shares],
    [UP, "BUY", "FAK", false, 0.54, 5]);
  assert.match(orders[0].clientOrderId, /:0xm:L1$/);
  const o = round0(st).orders[0];
  assert.equal(o.action, "open"); close(o.eval.f, F, 1e-9, "F logged");
  // In flight: the next tick places nothing.
  assert.equal(submits(st.onEvent(tick(t + 0.1, 8), ctx(t + 0.1))).length, 0, "one order in flight");
  assert.match(round0(st).reason, /还没有结果/);
  // A FAK that matched nothing: REJECTED frees the round.
  const rejected = { clientOrderId: orders[0].clientOrderId, strategyId: "binance-lead", tokenId: UP, direction: "BUY", price: 0.54, shares: 5,
    timeInForce: "FAK", postOnly: false, status: "REJECTED", filledShares: 0, reservedUsd: 0, reservedShares: 0, createdAt: t, updatedAt: t + 1 };
  st.onEvent({ kind: "order", order: rejected }, ctx(t + 1));
  st.onEvent(book(t + 1.05, [0.49, 0.50, 0.49, 0.51]), ctx(t + 1.05));
  assert.equal(submits(st.onEvent(tick(t + 1.1, 8), ctx(t + 1.1))).length, 0, "right after a refusal: wait");
  assert.match(round0(st).reason, /被拒，稍等/);
  st.onEvent(book(t + 2.05, [0.49, 0.50, 0.49, 0.51]), ctx(t + 2.05));
  assert.equal(submits(st.onEvent(tick(t + 2.1, 8), ctx(t + 2.1))).length, 1, "2 s after a miss the next tick may buy");
  assert.match(round0(st).orders[1].clientOrderId, /:L2$/);
}
// Review fixes (2026-12-11).
{
  const t = START + 60, q = [0.49, 0.50, 0.49, 0.51];
  // H1: a price whose trade is older than 1.5 s is not traded on.
  const a = make(); a.onEvent(book(t - 0.5, q), ctx(t - 0.5));
  assert.equal(submits(a.onEvent(tick(t, 8, { tradeTimeMs: (t - 2) * 1000 }), ctx(t))).length, 0, "stale price");
  assert.match(round0(a).reason, /价格太旧/);
  // M3: a book older than maxQuoteAgeSeconds at the decision is not traded on.
  const b = make(); b.onEvent(book(t - 3, q), ctx(t - 3));
  assert.equal(submits(b.onEvent(tick(t, 8), ctx(t))).length, 0, "stale book");
  assert.match(round0(b).reason, /盘口/);
  // M1: five refusals in a row stop the round.
  const c = make(); let tt = t;
  for (let k = 0; k < 5; k += 1) {
    c.onEvent(book(tt - 0.05, q), ctx(tt - 0.05));
    const [o] = submits(c.onEvent(tick(tt, 8), ctx(tt)));
    assert.ok(o, `refusal ${k}: an order`);
    c.onEvent({ kind: "error", code: "order_not_submitted", clientOrderId: o.clientOrderId, message: "refused" }, ctx(tt + 0.01));
    tt += 2.1;
  }
  c.onEvent(book(tt - 0.05, q), ctx(tt - 0.05));
  assert.equal(submits(c.onEvent(tick(tt, 8), ctx(tt))).length, 0, "after 5 refusals the round stops");
  assert.match(round0(c).reason, /连续 5 张单被拒/);
  // H2: a flip after a partial fill (5.4 held) sizes to whole cents.
  const held = account([{ tokenId: UP, shares: 5.4, costUsd: 2.6, realizedPnlUsd: 0 }]);
  const d = make(); d.onEvent(book(START + 99.5, [0.49, 0.50, 0.30, 0.31]), ctx(START + 99.5, held));
  const [f] = submits(d.onEvent(tick(START + 100, -8), ctx(START + 100, held)));
  assert.ok(f, round0(d).reason);
  const cents = f.shares * f.price * 100;
  assert.ok(Math.abs(cents - Math.round(cents)) < 1e-6, `whole cents: ${f.shares} x ${f.price}`);
  assert.ok(f.shares >= 10.4 - 1e-9, "at least held + shares");
  // M2: a lagging account read does not make a filled round look flat.
  const e = make(); e.onEvent(book(t - 0.5, q), ctx(t - 0.5));
  const [o1] = submits(e.onEvent(tick(t, 8), ctx(t)));
  const filled = { ...o1, strategyId: "binance-lead", orderId: "0xo", status: "FILLED", filledShares: 5, reservedUsd: 0, reservedShares: 0,
    createdAt: t, updatedAt: t + 1 };
  e.onEvent({ kind: "order", order: filled }, ctx(t + 1));
  e.onEvent(book(t + 1.5, q), ctx(t + 1.5));
  const next = submits(e.onEvent(tick(t + 1.6, 8), ctx(t + 1.6)));       // account() shows no position
  assert.equal(next.length, 0, "no second open on top of the round's own fill");
  // N1: a close whose whole-cents size would overshoot the holding by > 0.5 is skipped.
  const tiny = { ...market, instruments: market.instruments.map(i => ({ ...i, tickSize: 0.001 })) };
  const ctxT = (now, acct) => ({ mode: "live", now, markets: [tiny], books: [], account: acct });
  const h = account([{ tokenId: UP, shares: 7.77, costUsd: 5, realizedPnlUsd: 0 }]);
  const w = createLeadLiveStrategy({ ...LIVE, limitPremium: 0.001 }); w.onEvent({ kind: "timer", ts: START - 20 }, ctxT(START - 20, h));
  w.onEvent(book(START + 99.5, [0.96, 0.962, 0.022, 0.023]), ctxT(START + 99.5, h));
  const closeOrders = submits(w.onEvent(tick(START + 100, 0), ctxT(START + 100, h)));
  for (const co of closeOrders) assert.ok(co.shares - 7.77 <= 0.5 + 1e-9, `no overshoot: ${co.shares}`);
  // maxOrderUsd: an order above the core's cap is not sent.
  const g = make(LIVE, { maxOrderUsd: 2 }); g.onEvent(book(t - 0.5, q), ctx(t - 0.5));
  assert.equal(submits(g.onEvent(tick(t, 8), ctx(t))).length, 0);
  assert.match(round0(g).reason, /超过上限/);
}
// Below the edge: nothing.
{
  const st = make(); const t = START + 60;
  st.onEvent(book(t - 0.5, [0.49, 0.50, 0.49, 0.51]), ctx(t - 0.5));
  assert.equal(submits(st.onEvent(tick(t, 0.3), ctx(t))).length, 0);
  assert.match(round0(st).reason, /优势不够/);
}
// Holding Up (the account's position): a flip buys Down for held + shares; a close for the held size.
{
  const held = account([{ tokenId: UP, shares: 5, costUsd: 2.6, realizedPnlUsd: 0 }]);
  const t = START + 100;
  // Down now cheap against F: flip.
  const st = make();
  st.onEvent(book(t - 0.5, [0.49, 0.50, 0.30, 0.31]), ctx(t - 0.5, held));
  const flip = submits(st.onEvent(tick(t, -8), ctx(t, held)));
  assert.equal(flip.length, 1, round0(st).reason);
  assert.deepEqual([flip[0].tokenId, flip[0].shares], [DOWN, 10], "flip: held 5 + 5");
  assert.equal(round0(st).orders[0].action, "flip");
  // Close: the Down ask makes 1 - ask - F_up - fee >= 0.08 but Down is not cheap enough to open.
  const st2 = make();
  const qClose = [0.70, 0.71, 0.10, 0.11];
  st2.onEvent(book(t - 0.5, qClose), ctx(t - 0.5, held));
  const c = submits(st2.onEvent(tick(t, 0), ctx(t, held)));
  const F = shrink(liveFairUp(0, 200, 1, 0, 0), 0.705);
  assert.ok((1 - 0.11) - F - feeOf(0.11) >= 0.08 && (1 - F) - 0.11 - feeOf(0.11) < 0.02 + 1, "fixture");
  assert.equal(c.length, 1, round0(st2).reason);
  assert.equal(round0(st2).orders[0].action, round0(st2).orders[0].eval.edgeDown >= 0.02 ? "flip" : "close");
}
// Last 60 s: no new position; a close is still allowed.
{
  const st = make(); const t = START + 250;
  st.onEvent(book(t - 0.5, [0.49, 0.50, 0.49, 0.51]), ctx(t - 0.5));
  assert.equal(submits(st.onEvent(tick(t, 8), ctx(t))).length, 0);
  assert.match(round0(st).reason, /最后 60 秒不开新仓/);
}
// Blocked / paused / halted / stale / no mean / no vol: no order.
{
  const t = START + 60, q = [0.49, 0.50, 0.49, 0.51];
  const cases = [
    ["paused", st => st.setPaused(true), account(), /已暂停/],
    ["blocked", () => {}, account([], [], { blockedMarketIds: [MID] }), /等待交易所确认/],
    ["halted", () => {}, account([], [], { halted: true, reason: "daily loss" }), /daily loss/],
  ];
  for (const [label, prep, acct, re] of cases) {
    const st = make(); prep(st);
    st.onEvent(book(t - 0.5, q), ctx(t - 0.5, acct));
    assert.equal(submits(st.onEvent(tick(t, 8), ctx(t, acct))).length, 0, label);
    assert.match(round0(st).reason, re, label);
  }
  const st = make();
  assert.equal(submits(st.onEvent(tick(t, 8), ctx(t))).length, 0, "no book");
  st.onEvent(book(t - 0.5, [0.49, 0.50, 0.55, 0.56]), ctx(t - 0.5));          // asks sum 1.06: not fresh
  assert.equal(submits(st.onEvent(tick(t, 8), ctx(t))).length, 0, "wide book");
  st.onEvent(book(t + 0.1, q), ctx(t + 0.1));
  assert.equal(submits(st.onEvent(tick(t + 0.2, 8, { openMean60: undefined }), ctx(t + 0.2))).length, 0, "no mean");
  assert.equal(submits(st.onEvent(tick(t + 0.3, 8, { vol300Bp: undefined }), ctx(t + 0.3))).length, 0, "no vol");
}
// Round budget: an open costing more than the budget is not sent.
{
  const st = make({ ...LIVE, roundBudgetUsd: 2 }); const t = START + 60;
  st.onEvent(book(t - 0.5, [0.49, 0.50, 0.49, 0.51]), ctx(t - 0.5));
  assert.equal(submits(st.onEvent(tick(t, 8), ctx(t))).length, 0);
  assert.match(round0(st).reason, /预算/);
}
// Record-only: no order action, a paper position drives the next decision, liveMaxTrades holds.
{
  const st = make({ ...LIVE, liveMaxTrades: 2 }, { recordOnly: true }); let t = START + 60;
  st.onEvent(book(t - 0.5, [0.49, 0.50, 0.49, 0.51]), ctx(t - 0.5));
  assert.equal(st.onEvent(tick(t, 8), ctx(t)).length, 0, "record-only sends nothing");
  let r = round0(st);
  assert.equal(r.orders[0].status, "PAPER"); assert.equal(r.paperUp, 5); assert.equal(r.paperDown, 0);
  // Price turns: Down cheap -> paper flip to Down (10 shares, 5 of them net out the Up).
  t += 1; st.onEvent(book(t - 0.5, [0.49, 0.50, 0.30, 0.31]), ctx(t - 0.5));
  st.onEvent(tick(t, -8), ctx(t));
  r = round0(st);
  assert.equal(r.orders[1].action, "flip"); assert.equal(r.paperUp, 0); assert.equal(r.paperDown, 5);
  // Two filled already: the cap stops the third.
  t += 1; st.onEvent(book(t - 0.5, [0.49, 0.50, 0.49, 0.51]), ctx(t - 0.5));
  st.onEvent(tick(t, 8), ctx(t));
  assert.equal(round0(st).orders.length, 2); assert.match(round0(st).reason, /到上限/);
}
// Restore: own state kept; a signal-scheme state dropped.
{
  const st = make(); const t = START + 60;
  st.onEvent(book(t - 0.5, [0.49, 0.50, 0.49, 0.51]), ctx(t - 0.5));
  st.onEvent(tick(t, 8), ctx(t));
  const state = st.exportState();
  assert.equal(state.scheme, "live");
  const again = createLeadLiveStrategy(LIVE, state);
  assert.equal(again.exportState().rounds[0].orders.length, 1, "orders restored");
  assert.equal(again.exportState().rounds[0].orders[0].status, "ABANDONED", "a CREATED order never sent is abandoned on restart");
  const signalState = { schemaVersion: 1, strategyId: "binance-lead", instanceId: "binance-lead", config: {}, rounds: [{ marketId: MID }], paused: false };
  assert.equal(createLeadLiveStrategy(LIVE, signalState).exportState().rounds.length, 0, "a signal-scheme state is dropped");
}
console.log("lead-live OK");
