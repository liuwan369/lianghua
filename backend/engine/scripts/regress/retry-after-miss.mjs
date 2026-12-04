// Retry after a miss (user 2026-11-30, replaces retryReverse): a round's buy
// that ended with 0 shares no longer ends the round. The next signal, in
// either direction, that passes every rule of the first buy gets another buy,
// up to retryMax more (0 = off). A signal a rule declines does not use a try
// up; once any buy got shares the round is done (one position a round).
// retrySameDirNoBand: on a retry only, a signal in the FIRST buy's direction
// skips the open band (every other rule still applies).
// Replay E:/pm-backup/live/day-1130/retry_multi.py (London 11-19..11-30,
// each account's own settings): the 2nd order +0.213 a share, won 61%; a 3rd
// only 16 times, -0.104.
//
// Off (or tries used up), the first signal that would have been sent is
// recorded (round.retryShadow) and journalled at the round's end.
//
//  1  off: nothing sent, the shadow names the signal that would have been
//  2  on (1): any direction; the retry is GTC at its own ask + premium,
//     client id :retry1, timed cancel restAfterMissSec after acceptance
//  3  retryMax 1: after the retry misses, no third buy; the shadow then
//     records the signal a further try would have taken
//  4  retryMax 3: :retry1 .. :retry3, then no more
//  5  same direction as the first buy also retries
//  6  a signal a rule declines (maxAsk, band, toSec) does not use a try up
//  7  any shares on a buy end the round (FILLED, PARTIAL, a cancel with a fill)
//  8  the latest buy still working, or its cancel still reconciling: wait
//  9  retrySameDirNoBand: same direction as the first buy skips the band,
//     the opposite direction does not, the first buy never does; maxAsk still applies
// 10  edge sizing, minEdge and the regime pause apply to a retry
// 11  paused / halted / market blocked: no retry
// 12  the round's end cancels a retry still resting
// 13  restart: retry stages restore; a :retryN only the core holds is adopted
//     and the count is kept, so the round never exceeds retryMax
// 14  state from the old engine (exitFirst, exit, old retryShadow, retired
//     config keys) restores; the retired keys are dropped
// 15  config: retryMax an integer 0..3, retrySameDirNoBand a boolean;
//     retired keys (retryReverse, exitOnReverse, entryOrder, restShadow) dropped
// 16  journal: lead_order stage "retry" with retry_n and the parent;
//     lead_retry_shadow at the round's end, once
// 17  presign covers both tokens (a retry may buy the other side)
// 19  review 2026-12-02: a buy whose POST reply is unknown still gets its timed
//     cancel; a fill on any buy pulls the round's other resting buys at once;
//     the retry shadow is only a signal a retry would really have been sent on
// 18  journal: a retry signal a rule declined says why (lead_signal reason),
//     not the previous buy's state (live 2026-11-30 22:27:18, account 1);
//     tries used up says so; the round's own reason is unchanged
//
// Run after `npm run build`:  node scripts/regress/retry-after-miss.mjs
import assert from "node:assert/strict";
import { createStrategy, normalizeBinanceLeadConfig, presignPrices } from "../../dist/strategies/binance-lead.js";
import { leadJournalFields, leadOrderFields, leadRetryShadowFields, createLeadRetryShadowLog } from "../../dist/cli/platform.js";

const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), ROUND = String(START);
const market = { id: "0xm", assetId: "btc", roundId: ROUND, name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: "0xm", outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: DOWN, marketId: "0xm", outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
const BASE = { limitPremium: 0.04, shares: 10, restAfterMissSec: 5, maxAsk: 0.65, openLine: "mean60", openBandBp: 4 };
const OPEN = 100000;
const bpPrice = (n) => OPEN * (1 + n / 1e4);
const FIRST = "binance-lead:0xm:1", R1 = "binance-lead:0xm:retry1", R2 = "binance-lead:0xm:retry2", R3 = "binance-lead:0xm:retry3";
const submits = actions => actions.filter(a => a.kind === "submit").map(a => a.order);
const cancels = actions => actions.filter(a => a.kind === "cancel").map(a => a.orderId);

function harness(config = {}) {
  const s = createStrategy({ ...BASE, ...config });
  const orders = new Map();
  let positions = [];
  let risk = { halted: false, availableUsd: 1000, occupiedUsd: 0 };
  const account = () => ({ cashUsd: 1000, positions, orders: [...orders.values()], quarantinedOrderIds: [], risk });
  const ctx = (now) => ({ mode: "live", now, markets: [market], books: [], account: account(), estimateFee: () => 0.02 });
  let now = START - 20;
  s.onEvent({ kind: "timer", ts: now }, ctx(now));
  const at = (sec) => { now = START + sec; };
  const tick = () => s.onEvent({ kind: "timer", ts: now }, ctx(now));
  const book = (ua, da) => s.onEvent({ kind: "book", marketId: "0xm", roundId: ROUND,
    snapshot: { assetId: "btc", marketId: "0xm", roundId: ROUND, sourceAt: now, expiresAt: now + 2, tsUnix: now, receivedAtUnix: now,
      receivedAtMonoMs: 0, marketAgeMs: 50, YES: { assetId: UP, bid: ua - 0.01, ask: ua, sourceAt: now, expiresAt: now + 2 },
      NO: { assetId: DOWN, bid: da - 0.01, ask: da, sourceAt: now, expiresAt: now + 2 } } }, ctx(now));
  let trade = 1;
  // A 2 bp signal whose price ends `atBp` from the open in the signal's own
  // sense (+ = its side ahead of the line).
  const lead = (direction, atBp = 0, extra = {}) => {
    const sign = direction === "UP" ? 1 : -1;
    return s.onEvent({ kind: "lead", assetId: "btc", direction, price: bpPrice(sign * atBp), refPrice: bpPrice(sign * (atBp - 2.02)),
      moveBp: sign * 2.02, venue: "bybit", line: "direct", tradeId: trade++, tradeTimeMs: (now - 0.1) * 1000,
      receivedAtUnix: now, receivedAtMonoMs: 1, openPrice: OPEN, openMean60: OPEN, vol300Bp: 0.5, signals300: 4, ...extra }, ctx(now));
  };
  const update = (sent, status, filled = 0, extra = {}) => {
    const record = { ...sent, strategyId: "binance-lead", orderId: `o-${sent.clientOrderId}`, status, filledShares: filled,
      reservedUsd: 0, reservedShares: 0, createdAt: now, updatedAt: now, httpAckAt: now, venueReplyAt: now, ...extra };
    orders.set(sent.clientOrderId, record);
    return s.onEvent({ kind: "order", order: record }, ctx(now));
  };
  const round = () => s.exportState().rounds[0];
  const setRisk = (next) => { risk = { ...risk, ...next }; };
  const hold = (tokenId, shares, costUsd) => { positions = [{ tokenId, shares, costUsd }]; };
  return { s, at, tick, book, lead, update, round, setRisk, hold, ctx: () => ctx(now), orders };
}

// One buy at `sec` in `direction`, resting 5 s, cancelled with 0 shares.
function miss(h, sec, direction, sent) {
  h.at(sec + 6); h.update(sent, "CANCELLED");
}
// The round's first UP buy at 40 s, missed (cancelled 46 s); the book then.
function missedUp(h) {
  h.at(40); h.book(0.40, 0.61);
  const [first] = submits(h.lead("UP", 1));
  assert.equal(first?.clientOrderId, FIRST, "precondition: the round's first buy");
  h.update(first, "OPEN");
  miss(h, 40, "UP", first);
  h.at(60); h.book(0.45, 0.56);
  return first;
}

// 1 off: nothing sent; the shadow names the signal that would have been.
{
  const h = harness();
  missedUp(h);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "off: no second buy");
  const shadow = h.round().retryShadow;
  assert.ok(shadow, "recorded with the switch off");
  assert.equal(shadow.direction, "DOWN");
  assert.equal(shadow.ask, 0.56, "that side's ask then");
  assert.equal(shadow.nth, 1, "it would have been the first retry");
  assert.equal(shadow.sent, false);
  assert.equal(shadow.skip, "off");
  assert.equal(h.round().stages.length, 1);
  // Later signals do not replace the first one judged.
  h.at(70);
  h.lead("UP", 1);
  assert.equal(h.round().retryShadow.direction, "DOWN", "the shadow keeps the first one");
}
// 2 on: the reverse direction retries; GTC at its own ask + premium; timed cancel.
{
  const h = harness({ retryMax: 1 });
  missedUp(h);
  const [retry, ...more] = submits(h.lead("DOWN", 1));
  assert.equal(more.length, 0);
  assert.equal(retry?.clientOrderId, R1, "client id :retry1");
  assert.equal(retry.tokenId, DOWN);
  assert.equal(retry.price, 0.60, "DOWN's ask 0.56 + 0.04");
  assert.equal(retry.shares, 10);
  assert.equal(retry.timeInForce, "GTC");
  assert.equal(retry.postOnly, false);
  const stage = h.round().stages[1];
  assert.equal(stage.kind, "retry");
  assert.equal(stage.direction, "DOWN");
  h.update(retry, "OPEN");
  h.at(66);
  assert.deepEqual(cancels(h.tick()), [`o-${R1}`], "the retry rests restAfterMissSec, then is cancelled");
  assert.match(h.round().reason, /再试/, "the round's reason names the retry");
}
// 3 retryMax 1: no third buy; the shadow then names the signal a further try would have taken.
{
  const h = harness({ retryMax: 1 });
  missedUp(h);
  const [retry] = submits(h.lead("DOWN", 1));
  h.update(retry, "OPEN");
  miss(h, 60, "DOWN", retry);
  h.at(80); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("UP", 1)), [], "tries used up: no third buy");
  assert.equal(h.round().stages.length, 2);
  const shadow = h.round().retryShadow;
  assert.equal(shadow.nth, 2, "the shadow is what a second retry would have been");
  assert.equal(shadow.skip, "limit");
  assert.equal(shadow.direction, "UP");
}
// 4 retryMax 3: three retries, then no more.
{
  const h = harness({ retryMax: 3 });
  const first = missedUp(h);
  const ids = [];
  let sec = 60;
  for (const direction of ["DOWN", "UP", "DOWN"]) {
    h.at(sec); h.book(0.45, 0.56);
    const [r] = submits(h.lead(direction, 1));
    assert.ok(r, `retry at ${sec} s`);
    ids.push(r.clientOrderId);
    h.update(r, "OPEN");
    miss(h, sec, direction, r);
    sec += 20;
  }
  assert.deepEqual(ids, [R1, R2, R3]);
  h.at(sec); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("UP", 1)), [], "a fourth retry is never sent");
  assert.equal(h.round().stages.length, 4);
  assert.equal(h.round().stages[0].clientOrderId, first.clientOrderId);
}
// 5 the same direction as the first buy also retries.
{
  const h = harness({ retryMax: 1 });
  missedUp(h);
  const [retry] = submits(h.lead("UP", 1));
  assert.equal(retry?.clientOrderId, R1);
  assert.equal(retry.tokenId, UP);
  assert.equal(retry.price, 0.49, "UP's ask 0.45 + 0.04");
}
// 6 a signal a rule declines does not use a try up.
{
  const h = harness({ retryMax: 1 });
  missedUp(h);
  h.book(0.30, 0.71);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "DOWN's ask 0.71 over maxAsk 0.65");
  assert.deepEqual(submits(h.lead("UP", 5)), [], "UP 5 bp ahead, outside the ±4 band");
  assert.equal(h.round().stages.length, 1);
  h.at(70); h.book(0.45, 0.56);
  assert.equal(submits(h.lead("DOWN", 1))[0]?.clientOrderId, R1, "a later signal that passes still gets the retry");
}
{
  const h = harness({ retryMax: 1, toSec: 100 });
  missedUp(h);
  h.at(120); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "past toSec: no retry");
}
// 7 any shares end the round.
for (const [status, filled] of [["FILLED", 10], ["PARTIAL", 4], ["CANCELLED", 0.93]]) {
  const h = harness({ retryMax: 3 });
  h.at(40); h.book(0.40, 0.61);
  const [first] = submits(h.lead("UP", 1));
  h.update(first, "OPEN");
  h.at(46); h.update(first, status, filled);
  h.at(60); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], `${status} ${filled}: the round holds shares, no retry`);
  assert.equal(h.round().retryShadow, undefined, "a held round records no retry shadow");
}
{
  // A retry that bought ends the round too.
  const h = harness({ retryMax: 3 });
  missedUp(h);
  const [r1] = submits(h.lead("DOWN", 1));
  h.update(r1, "OPEN");
  h.at(66); h.update(r1, "CANCELLED", 6);
  h.at(80); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("UP", 1)), [], "the retry got shares: no further buy");
}
// 8 the latest buy still working, or its cancel still reconciling.
{
  const h = harness({ retryMax: 1, restAfterMissSec: 30 });
  h.at(40); h.book(0.40, 0.61);
  const [first] = submits(h.lead("UP", 1));
  h.update(first, "OPEN");
  h.at(50); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "the first buy still rests: no retry");
  assert.equal(h.round().retryShadow, undefined, "nothing judged while it works");
}
{
  const h = harness({ retryMax: 1 });
  h.at(40); h.book(0.40, 0.61);
  const [first] = submits(h.lead("UP", 1));
  h.update(first, "OPEN");
  h.at(46); h.update(first, "CANCELLED", 0, { reconciliationPending: true, reservedUsd: 4.4 });
  h.at(60); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "a cancel still reconciling: a fill may still land");
  h.update(first, "CANCELLED", 0, { reconciliationPending: false, reservedUsd: 0 });
  h.at(62); h.book(0.45, 0.56);
  assert.equal(submits(h.lead("DOWN", 1)).length, 1, "settled at 0 shares: the retry goes");
}
{
  // The same guard on a retry before the next one.
  const h = harness({ retryMax: 2 });
  missedUp(h);
  const [r1] = submits(h.lead("DOWN", 1));
  h.update(r1, "OPEN");
  h.at(66); h.update(r1, "CANCELLED", 0, { reconciliationPending: true, reservedUsd: 6 });
  h.at(80); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("UP", 1)), [], "retry1's cancel still reconciling: no retry2");
}
{
  // Created but not yet known to the core (no order record): no retry.
  const h = harness({ retryMax: 1 });
  h.at(40); h.book(0.40, 0.61);
  submits(h.lead("UP", 1));
  h.at(41); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "the first buy only CREATED: no retry");
}
{
  // Review 2026-11-30: an EARLIER buy's cancel reopened for reconciliation (a
  // late WS cancel) while the latest is settled: no further retry.
  const h = harness({ retryMax: 2 });
  const first = missedUp(h);
  const [r1] = submits(h.lead("DOWN", 1));
  h.update(r1, "OPEN");
  h.at(66); h.update(r1, "CANCELLED");
  h.update(first, "CANCELLED", 0, { reconciliationPending: true, reservedUsd: 4.4 });
  h.at(80); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("UP", 1)), [], "an earlier buy still reconciling: no retry2");
}
{
  // The account already holds shares of this round's tokens (a fill the
  // strategy has not seen yet): no retry.
  const h = harness({ retryMax: 1 });
  missedUp(h);
  h.hold(UP, 3, 1.3);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "a position on the round: no retry");
}
{
  // An older engine's :rest order the core holds without its stage is adopted
  // as the round's retry 1: its timed cancel runs and no :retry1 is sent on top.
  const h = harness({ retryMax: 2 });
  const first = missedUp(h);
  const state = h.s.exportState();
  const again = createStrategy({ ...BASE, retryMax: 2 }, state);
  const rest = { ...first, clientOrderId: "binance-lead:0xm:rest", strategyId: "binance-lead", orderId: "o-rest", status: "OPEN",
    filledShares: 0, reservedUsd: 2.2, reservedShares: 0, timeInForce: "GTC", postOnly: true, createdAt: START + 47, updatedAt: START + 47 };
  const ctx = { mode: "live", now: START + 48, markets: [market], books: [], estimateFee: () => 0.02,
    account: { cashUsd: 1000, positions: [], orders: [rest], quarantinedOrderIds: [], risk: { halted: false, availableUsd: 1000, occupiedUsd: 0 } } };
  again.onEvent({ kind: "order", order: rest }, ctx);
  const r = again.exportState().rounds[0];
  assert.equal(r.stages.length, 2, "the :rest order is adopted");
  assert.equal(r.stages[1].kind, "retry");
  const later = { ...ctx, now: START + 60 };
  const actions = again.onEvent({ kind: "timer", ts: START + 60 }, later);
  assert.deepEqual(cancels(actions), ["o-rest"], "its hold runs out and it is cancelled");
}
// 9 retrySameDirNoBand.
{
  const h = harness({ retryMax: 1, retrySameDirNoBand: true });
  missedUp(h);
  assert.deepEqual(submits(h.lead("DOWN", 6)), [], "opposite direction outside the band: still refused");
  assert.equal(submits(h.lead("UP", 6))[0]?.clientOrderId, R1, "first buy's direction, 6 bp ahead: the band is skipped");
}
{
  const h = harness({ retryMax: 1, retrySameDirNoBand: true });
  h.at(40); h.book(0.40, 0.61);
  assert.deepEqual(submits(h.lead("UP", 6)), [], "the first buy never skips the band");
}
{
  const h = harness({ retryMax: 1, retrySameDirNoBand: true });
  missedUp(h);
  h.book(0.70, 0.31);
  assert.deepEqual(submits(h.lead("UP", 6)), [], "skipping the band does not skip maxAsk (UP ask 0.70)");
}
{
  const h = harness({ retryMax: 1 });
  missedUp(h);
  assert.deepEqual(submits(h.lead("UP", 6)), [], "switch off: same direction outside the band is refused");
}
// 10 edge sizing, minEdge and the regime pause apply to a retry.
{
  const h = harness({ retryMax: 1, minEdge: 0.5 });
  h.at(40); h.book(0.40, 0.61);
  assert.deepEqual(submits(h.lead("UP", 1)), [], "precondition: minEdge 0.5 refuses the first buy too");
}
{
  const h = harness({ retryMax: 1, minEdge: -0.02 });
  missedUp(h);
  // DOWN at 0.56 + 0.04 with the price 1 bp the DOWN way: fair well under 0.60.
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "a retry under minEdge is refused");
  assert.equal(h.round().stages.length, 1, "and does not use the try up");
}
{
  const h = harness({ retryMax: 1, regimePause: true });
  missedUp(h);
  assert.deepEqual(submits(h.lead("DOWN", 1, { signals300: 40 })), [], "a wild market refuses the retry");
  assert.equal(submits(h.lead("DOWN", 1))[0]?.clientOrderId, R1, "a calm signal after it gets it");
}
{
  // A retry is the configured shares, whatever its edge (size by edge removed 2026-12-04).
  const h = harness({ retryMax: 1 });
  missedUp(h);
  h.book(0.45, 0.20);
  // DOWN cheap (0.20 + 0.04) with the price 3 bp the DOWN way: a high edge.
  const [retry] = submits(h.lead("DOWN", 3));
  assert.equal(retry?.shares, 10, "the configured shares");
  assert.ok(h.round().stages[1]?.edge > 0, "its edge is still recorded");
}
// 11 paused / halted / market blocked.
{
  const h = harness({ retryMax: 1 });
  missedUp(h);
  h.s.setPaused(true);
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "paused: no retry");
  h.s.setPaused(false);
  h.setRisk({ halted: true, reason: "daily loss limit" });
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "halted by the day's stop: no retry");
  h.setRisk({ halted: false, reason: undefined, blockedMarketIds: ["0xm"] });
  assert.deepEqual(submits(h.lead("DOWN", 1)), [], "market blocked: no retry");
  h.setRisk({ blockedMarketIds: [] });
  assert.equal(submits(h.lead("DOWN", 1))[0]?.clientOrderId, R1, "unblocked: the retry goes");
}
// 12 the round's end cancels a retry still resting.
{
  const h = harness({ retryMax: 1, restAfterMissSec: 30 });
  missedUp(h);
  h.at(280); h.book(0.45, 0.56);
  const [retry] = submits(h.lead("DOWN", 1, { }));
  assert.equal(retry, undefined, "precondition: 280 s is past toSec 265");
  h.at(250); h.book(0.45, 0.56);
  const [r] = submits(h.lead("DOWN", 1));
  h.update(r, "OPEN");
  h.at(301);
  assert.deepEqual(cancels(h.tick()), [`o-${R1}`], "the close cancels what still rests");
}
// 13 restart.
{
  const h = harness({ retryMax: 2 });
  missedUp(h);
  const [r1] = submits(h.lead("DOWN", 1));
  h.update(r1, "OPEN");
  const state = h.s.exportState();
  const again = createStrategy({ ...BASE, retryMax: 2 }, state);
  assert.equal(again.exportState().rounds[0].stages[1].kind, "retry", "the retry stage is restored");
  assert.equal(again.stageFor(R1)?.stage.direction, "DOWN");
  // Saved before retry1 went out; the core holds :retry1.
  const before = structuredClone(state);
  before.rounds[0].stages = before.rounds[0].stages.slice(0, 1);
  delete before.rounds[0].retryShadow;
  const adopted = createStrategy({ ...BASE, retryMax: 2 }, before);
  const orphan = { ...r1, strategyId: "binance-lead", orderId: "o-r1", status: "CANCELLED", filledShares: 0,
    reservedUsd: 0, reservedShares: 0, createdAt: START + 60, updatedAt: START + 66 };
  const ctx = { mode: "live", now: START + 70, markets: [market], books: [], estimateFee: () => 0.02,
    account: { cashUsd: 1000, positions: [], orders: [orphan], quarantinedOrderIds: [], risk: { halted: false, availableUsd: 1000, occupiedUsd: 0 } } };
  adopted.onEvent({ kind: "order", order: orphan }, ctx);
  const r = adopted.exportState().rounds[0];
  assert.equal(r.stages.length, 2, "the orphan :retry1 is adopted");
  assert.equal(r.stages[1].kind, "retry");
  // retryMax 2: one more try is left, and it is :retry2, never a second :retry1.
  adopted.onEvent({ kind: "book", marketId: "0xm", roundId: ROUND, snapshot: { assetId: "btc", marketId: "0xm", roundId: ROUND,
    sourceAt: START + 70, expiresAt: START + 72, tsUnix: START + 70, receivedAtUnix: START + 70, receivedAtMonoMs: 0, marketAgeMs: 50,
    YES: { assetId: UP, bid: 0.44, ask: 0.45, sourceAt: START + 70, expiresAt: START + 72 },
    NO: { assetId: DOWN, bid: 0.55, ask: 0.56, sourceAt: START + 70, expiresAt: START + 72 } } }, ctx);
  const next = submits(adopted.onEvent({ kind: "lead", assetId: "btc", direction: "UP", price: bpPrice(1), refPrice: bpPrice(-1),
    moveBp: 2.02, venue: "bybit", line: "direct", tradeId: 900, tradeTimeMs: (START + 69.9) * 1000, receivedAtUnix: START + 70,
    receivedAtMonoMs: 1, openPrice: OPEN, openMean60: OPEN, vol300Bp: 0.5, signals300: 4 }, ctx));
  assert.equal(next[0]?.clientOrderId, R2, "after adoption the next retry is :retry2");
  // A lone :retry orphan without the round's first buy is not adopted.
  const empty = structuredClone(state);
  empty.rounds[0].stages = [];
  delete empty.rounds[0].retryShadow;
  const lone = createStrategy({ ...BASE, retryMax: 2 }, empty);
  lone.onEvent({ kind: "order", order: orphan }, ctx);
  assert.equal(lone.exportState().rounds[0].stages.length, 0, "no first buy: the retry is not adopted");
}
{
  // A late fill lands on the first buy after the retry went out (the race the
  // reconciliation check narrows, a venue can still produce): the round holds
  // both sides, sends nothing more, and its state still restores.
  const h = harness({ retryMax: 2 });
  const first = missedUp(h);
  const [r1] = submits(h.lead("DOWN", 1));
  h.update(r1, "FILLED", 10);
  h.at(70); h.update(first, "CANCELLED", 3);
  const state = h.s.exportState();
  assert.equal(state.rounds[0].stages[0].filledShares, 3, "precondition: the first buy got a late fill");
  assert.doesNotThrow(() => createStrategy({ ...BASE, retryMax: 2 }, state), "both sides held still restores");
  h.at(80); h.book(0.45, 0.56);
  assert.deepEqual(submits(h.lead("UP", 1)), [], "and nothing more is bought");
}
// 14 state from the old engine.
{
  const h = harness({ retryMax: 1 });
  missedUp(h);
  const state = h.s.exportState();
  const old = structuredClone(state);
  Object.assign(old.config, { entryOrder: "gtc", restShadow: true, exitOnReverse: false, retryReverse: true, retryReverseBp: 3 });
  Object.assign(old.rounds[0].config, { entryOrder: "gtc", restShadow: true, exitOnReverse: false, retryReverse: true, retryReverseBp: 3 });
  old.rounds[0].exitFirst = { at: START + 50, bid: 0.4, shares: 10, sent: false, skip: "off" };
  old.rounds[0].retryShadow = { at: START + 60, direction: "DOWN", preBp: -2, ask: 0.31, sent: false, skip: "off" };
  delete old.rounds[0].stages[0].kind; old.rounds[0].stages[0].kind = "gtc";
  const restored = createStrategy({}, old).exportState();
  for (const key of ["entryOrder", "restShadow", "exitOnReverse", "retryReverse", "retryReverseBp"]) {
    assert.equal(key in restored.config, false, `retired ${key} dropped from the config`);
    assert.equal(key in restored.rounds[0].config, false, `retired ${key} dropped from the round's config`);
  }
  assert.equal(restored.rounds[0].exitFirst, undefined, "the old exit record is dropped");
  assert.equal(restored.rounds[0].retryShadow, undefined, "the old reverse-retry shadow is dropped");
  // An old reverse retry (:retry) restores as the round's retry 1.
  const legacy = structuredClone(old);
  const r = structuredClone(legacy.rounds[0].stages[0]);
  Object.assign(r, { kind: "retry", direction: "DOWN", tokenId: DOWN, clientOrderId: "binance-lead:0xm:retry", signal: { ...r.signal, direction: "DOWN" } });
  legacy.rounds[0].stages.push(r);
  const back = createStrategy({}, legacy).exportState().rounds[0];
  assert.equal(back.stages.length, 2, "an old :retry stage is kept");
  assert.equal(back.stages[1].kind, "retry");
}
// 15 config.
{
  const d = normalizeBinanceLeadConfig({});
  assert.equal(d.retryMax, 0, "off by default");
  assert.equal(d.retrySameDirNoBand, false);
  for (const bad of [-1, 4, 1.5, "1", null]) {
    assert.throws(() => normalizeBinanceLeadConfig({ retryMax: bad }), /retryMax/, `retryMax ${bad}`);
  }
  assert.doesNotThrow(() => normalizeBinanceLeadConfig({ retryMax: 3 }));
  assert.throws(() => normalizeBinanceLeadConfig({ retrySameDirNoBand: "yes" }), /retrySameDirNoBand/);
  const old = normalizeBinanceLeadConfig({ retryReverse: true, retryReverseBp: 3, exitOnReverse: true, entryOrder: "fak", restShadow: true });
  for (const key of ["retryReverse", "retryReverseBp", "exitOnReverse", "entryOrder", "restShadow"]) {
    assert.equal(key in old, false, `retired ${key} is dropped, not refused`);
  }
  assert.throws(() => normalizeBinanceLeadConfig({ restAfterMissSec: 0 }), /restAfterMissSec/, "a GTC needs its hold");
  // An older engine's 0 meant "FAK, no rest": a saved config or state with it
  // still loads (review 2026-11-30), as the default hold.
  assert.equal(normalizeBinanceLeadConfig({ restAfterMissSec: 0, entryOrder: "fak" }, { legacy: true }).restAfterMissSec, 5);
}
{
  const h = harness();
  missedUp(h);
  const old = h.s.exportState();
  old.config.restAfterMissSec = 0; old.rounds[0].config.restAfterMissSec = 0;
  const back = createStrategy({}, old).exportState();
  assert.equal(back.config.restAfterMissSec, 5, "an older state's 0 restores as the default hold");
  assert.equal(back.rounds[0].config.restAfterMissSec, 5);
}
// 16 journal.
{
  const h = harness({ retryMax: 2 });
  missedUp(h);
  const [r1] = submits(h.lead("DOWN", 1));
  const indexed = h.s.stageFor(R1);
  const fields = leadOrderFields(indexed.round, indexed.stage, undefined, []);
  assert.equal(fields.stage, "retry");
  assert.equal(fields.retry_n, 1);
  assert.equal(fields.direction, "DOWN");
  assert.equal(fields.parent_client_order_id, FIRST, "a retry names the round's first buy");
  const first = leadOrderFields(h.s.stageFor(FIRST).round, h.s.stageFor(FIRST).stage, undefined, []);
  assert.equal(first.stage, "gtc");
  assert.equal(first.retry_n, null);
  h.update(r1, "FILLED", 10);
  const g = leadRetryShadowFields(h.round());
  assert.equal(g, undefined, "a sent retry with no further judged signal leaves no shadow");
}
{
  const h = harness();
  missedUp(h);
  h.lead("DOWN", 1);
  const f = leadRetryShadowFields(h.round());
  assert.equal(f.market_id, "0xm");
  assert.equal(f.round_start, START);
  assert.equal(f.first_direction, "UP");
  assert.equal(f.direction, "DOWN");
  assert.equal(f.token_id, DOWN, "the token the retry would buy (joins the winner)");
  assert.equal(f.ask, 0.56);
  assert.equal(f.nth, 1);
  assert.equal(f.sent, false);
  assert.equal(f.skip, "off");
  assert.equal(f.retry_max, 0);
  assert.equal(f.sec_since_open, 60);
  assert.equal(f.limit_premium, 0.04);
  assert.equal(f.config_shares, 10);
  const lines = [];
  const log = createLeadRetryShadowLog(() => [h.round()], (fields, id) => lines.push([id, fields]), START - 10);
  log.observe(START + 200);
  assert.equal(lines.length, 0, "not before the round ends");
  log.observe(START + 301); log.observe(START + 302);
  assert.equal(lines.length, 1, "once");
  assert.equal(lines[0][0], "lead_retry_shadow:0xm");
}
// 17 presign covers both tokens.
{
  const plan = presignPrices({ ...normalizeBinanceLeadConfig(BASE), retryMax: 1 }, 0.01);
  assert.ok(plan.some(p => p.price === 0.60) && plan.some(p => p.price === 0.49), "limits for any ask up to maxAsk, used on both tokens");
}
// 18 the journal names why a retry signal was declined.
{
  const h = harness({ retryMax: 1, minEdge: -0.02 });
  missedUp(h);
  const before = h.round().reason;
  const event = { kind: "lead", assetId: "btc", direction: "DOWN", price: bpPrice(-1), refPrice: bpPrice(-1 + 2.02), moveBp: -2.02,
    venue: "okx", line: "direct", tradeId: 900, tradeTimeMs: (START + 60 - 0.1) * 1000, receivedAtUnix: START + 60, receivedAtMonoMs: 1,
    openPrice: OPEN, openMean60: OPEN, vol300Bp: 0.5, signals300: 4 };
  assert.deepEqual(submits(h.s.onEvent(event, { mode: "live", now: START + 60, markets: [market], books: [], estimateFee: () => 0.02,
    account: { cashUsd: 1000, positions: [], orders: [], quarantinedOrderIds: [], risk: { halted: false, availableUsd: 1000, occupiedUsd: 0 } } })), []);
  const fields = leadJournalFields(event, h.s.roundAt(event.receivedAtUnix), false, h.s.signalNote(event));
  assert.equal(fields.outcome, "skipped");
  assert.match(fields.reason, /^第 1 次再试：优势 -0\.\d+ 低于 -0\.02/, `the retry's own reason: ${fields.reason}`);
  assert.equal(h.round().reason, before, "the round still shows the previous buy's state");
  // Another signal (other trade id) has no note: the round's reason.
  const other = { ...event, tradeId: 901 };
  assert.equal(h.s.signalNote(other), undefined);
  assert.equal(leadJournalFields(other, h.s.roundAt(other.receivedAtUnix), false, h.s.signalNote(other)).reason, before);
}
{
  const h = harness({ retryMax: 1 });
  missedUp(h);
  const [retry] = submits(h.lead("DOWN", 1));
  h.update(retry, "OPEN");
  miss(h, 60, "DOWN", retry);
  h.at(80); h.book(0.45, 0.56);
  h.lead("UP", 1);
  const event = { kind: "lead", venue: "bybit", tradeId: 3 };   // the harness's third signal
  assert.match(h.s.signalNote(event) ?? "", /再试次数已用完（最多 1 次）/, `tries used up: ${h.s.signalNote(event)}`);
}
// 19a a buy whose POST reply is unknown (UNKNOWN, an order id) is cancelled after the hold.
{
  const h = harness({ retryMax: 1 });
  h.at(40); h.book(0.40, 0.61);
  const [first] = submits(h.lead("UP", 1));
  h.update(first, "UNKNOWN", 0, { httpAckAt: undefined, venueReplyAt: undefined });
  h.at(44);
  assert.deepEqual(cancels(h.tick()), [], "not before the hold is up");
  h.at(46);
  assert.deepEqual(cancels(h.tick()), [`o-${FIRST}`], "the hold runs from the order's time: cancelled at 45+");
}
// 19b a late fill on the first buy pulls a resting retry at once.
{
  const h = harness({ retryMax: 1, restAfterMissSec: 5 });
  const first = missedUp(h);
  const [r1] = submits(h.lead("DOWN", 1));
  h.update(r1, "OPEN");
  h.at(61);
  const after = h.update(first, "CANCELLED", 3);
  assert.deepEqual(cancels(after), [`o-${R1}`], "the round holds shares: the other buy is cancelled now, not at 65");
  h.at(61.5);
  assert.deepEqual(cancels(h.tick()), [], "not again within CANCEL_RETRY_SEC (1 s), as a timed cancel");
}
// 19c the retry shadow is a signal a retry would really have been sent on.
{
  const h = harness();                      // retryMax 0, maxAsk 0.65
  missedUp(h);
  h.book(0.45, 0.71);
  h.lead("DOWN", 1);
  assert.equal(h.round().retryShadow, undefined, "DOWN at 0.71 is over maxAsk: no shadow");
  h.book(0.45, 0.56);
  const before = h.round().reason;
  h.lead("UP", 1);
  assert.equal(h.round().retryShadow?.direction, "UP", "the first signal that passes every rule");
  assert.equal(h.round().stages.length, 1, "nothing sent, no stage");
  assert.equal(h.round().reason, before, "the round's reason is unchanged");
}
console.log("retry-after-miss OK");
