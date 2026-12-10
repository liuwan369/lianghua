// fairMode v1 (user 2026-12-09, account 3; lead-signal docs/V1-LIVE-PLAN.md).
// P = Phi(d / sqrt(vol^2 (left - 40) + 1.44^2)) with d = ln(price / the
// venue's 60 s pre-open mean) 1e4 (the backtest's ln(price/T) - b with
// b = ln(mean/T): the official target T cancels); F shrinks P toward the book's Up mid; the
// side with the larger F - ask - fee is bought when that edge >= v1MinEdge and
// it is the signal's direction.
// - config: off by default, v1MinEdge [0, 1], v1Shrink (0, 1]; bad values refused;
// - the math equals the backtest's (lead-signal scripts/entry_v2.py, scipy),
//   golden numbers computed there;
// - same-direction edge >= minimum: one GTC at ask + premium, stage.v1 kept;
// - opposite side favoured, edge under the minimum, inside the last 60 s, no
//   60 s mean or no volatility: no order, the reason says why, the round keeps
//   its attempt;
// - the official target is a record (2026-12-10): with none, or a wrong one,
//   the same order with the same numbers; a valid one adds target and b only;
//   only the first, in-time, same-round one is kept;
// - under v1 the open band, the regime pause and minEdge do not apply; maxAsk does;
// - fairMode off: target events change nothing (same actions, same state);
// - the round's config is frozen: a v1 round stays v1 after the live config turns off;
// - restore keeps the target and stage.v1; a malformed target is dropped;
// - the journal fields (cli/platform.ts v1Fields, leadOrderFields).
// Run after `npm run build`:  node scripts/regress/fair-v1.mjs
import assert from "node:assert/strict";
import { createStrategy, normalizeBinanceLeadConfig, v1FairUp, v1Shrink } from "../../dist/strategies/binance-lead.js";
import { leadOrderFields, leadJournalFields, v1Fields } from "../../dist/cli/platform.js";

const close = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);

// --- config ---
const defaults = normalizeBinanceLeadConfig({});
assert.equal(defaults.fairMode, "off", "off by default");
assert.equal(defaults.v1MinEdge, 0.05);
assert.equal(defaults.v1Shrink, 0.45);
assert.equal(normalizeBinanceLeadConfig({ fairMode: "v1", v1MinEdge: 0, v1Shrink: 1 }).fairMode, "v1");
for (const bad of [{ fairMode: "on" }, { fairMode: null }, { v1MinEdge: -0.01 }, { v1MinEdge: 1.01 }, { v1MinEdge: "0.05" },
  { v1MinEdge: Number.NaN }, { v1Shrink: 0 }, { v1Shrink: 1.2 }, { v1Shrink: Number.NaN }]) {
  assert.throws(() => normalizeBinanceLeadConfig(bad), /fairMode|v1MinEdge|v1Shrink/, JSON.stringify(bad));
}

// --- math against entry_v2.py (scipy norm.cdf; the engine's erf is within 1.5e-7) ---
close(v1FairUp(5, 200, 1.0), 0.6527471535339489, 1e-6, "P(5, 200, 1)");
close(v1FairUp(-3, 100, 0.8), 0.3186210703944464, 1e-6, "P(-3, 100, 0.8)");
close(v1FairUp(0, 250, 1.5), 0.5, 1e-6, "P(0, 250, 1.5)");
close(v1FairUp(12, 61, 2.0), 0.9020705254248187, 1e-6, "P(12, 61, 2)");
assert.equal(v1FairUp(12, 60, 2.0), undefined, "inside the 60 s window: no price");
assert.equal(v1FairUp(Number.NaN, 200, 1), undefined);
close(v1Shrink(0.8738387669015151, 0.51, 0.45), 0.7094890426409182, 1e-9, "shrink 0.45");
close(v1Shrink(0.8738387669015151, 0.51, 1), 0.8738387669015151, 1e-9, "shrink 1 = P");
close(v1Shrink(0.99999, 0.5, 1), 1 - 1e-4, 1e-9, "logit clipped at 1e-4 like the backtest");

// --- fixture ---
const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), MID = "0xm", OTHER = "0xn";
const mkMarket = (id, start) => ({ id, assetId: "btc", roundId: String(start), name: `btc-updown-5m-${start}`, startsAt: start, endsAt: start + 300,
  instruments: [{ tokenId: id === MID ? UP : "33".repeat(38), marketId: id, outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: id === MID ? DOWN : "44".repeat(38), marketId: id, outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] });
const market = mkMarket(MID, START);
const ctx = now => ({ mode: "live", now, markets: [market], books: [], estimateFee: () => 0.02,
  account: { cashUsd: 1000, positions: [], orders: [], quarantinedOrderIds: [], risk: { halted: false, availableUsd: 1000, occupiedUsd: 0 } } });
// Up bid/ask and Down ask; the Down bid is 1 - Up ask (never read by v1).
const book = (t, [upBid, upAsk, downAsk]) => ({ kind: "book", marketId: MID, roundId: String(START), snapshot: { assetId: "btc", marketId: MID, roundId: String(START),
  sourceAt: t, expiresAt: t + 2, tsUnix: t, receivedAtUnix: t, receivedAtMonoMs: 0, marketAgeMs: 50,
  YES: { assetId: UP, bid: upBid, ask: upAsk, sourceAt: t, expiresAt: t + 2 },
  NO: { assetId: DOWN, bid: Math.round((1 - upAsk) * 100) / 100, ask: downAsk, sourceAt: t, expiresAt: t + 2 } } });
const TARGET = 100000, MEAN = 100087;           // b = 8.696 bp
const target = (at, extra = {}) => ({ kind: "target", assetId: "btc", marketId: MID, roundId: String(START), price: TARGET, receivedAtUnix: at, ...extra });
const lead = (S, direction, price, extra = {}) => ({ kind: "lead", assetId: "btc", direction, price, refPrice: price, moveBp: 3,
  venue: "bybit", line: "direct", tradeId: Math.round(S * 1000), tradeTimeMs: (S - 0.1) * 1000, receivedAtUnix: S, receivedAtMonoMs: 1,
  openMean60: MEAN, openPrice: MEAN, vol300Bp: 1, signals300: 2, ...extra });
const V1 = { fairMode: "v1", limitPremium: 0.08, maxAsk: 0.99, fromSec: 15, toSec: 285 };
const S = START + 60;                            // 240 s left
// Steps: config -> optional target -> book -> the signal; returns the strategy and the signal's actions.
const run = ({ config = V1, tgt = target(START + 5.4), quote = [0.50, 0.52, 0.50], signal = lead(S, "UP", 100250) } = {}) => {
  const st = createStrategy(config);
  st.onEvent({ kind: "timer", ts: START - 20 }, ctx(START - 20));
  st.onEvent(book(START + 1, quote), ctx(START + 1));
  const targetActions = tgt ? st.onEvent(tgt, ctx(tgt.receivedAtUnix)) : [];
  st.onEvent(book(signal.receivedAtUnix - 0.5, quote), ctx(signal.receivedAtUnix - 0.5));
  return { st, targetActions, actions: st.onEvent(signal, ctx(signal.receivedAtUnix + 0.002)) };
};
const submits = actions => actions.filter(a => a.kind === "submit");
const round0 = st => st.exportState().rounds[0];

// --- buy: UP signal 16.3 bp over the target less b, book near 0.5 ---
const buy = run();
assert.deepEqual(buy.targetActions, [], "a target places nothing");
assert.equal(round0(buy.st).target.price, TARGET, "the target is kept");
assert.equal(buy.st.roundTargetOf(MID), TARGET, "roundTargetOf reads it");
assert.equal(run({ tgt: target(START + 20.5) }).st.roundTargetOf(MID), undefined, "a refused target is not kept");
const [order] = submits(buy.actions);
assert.ok(order, `v1 buys: ${round0(buy.st).reason}`);
assert.equal(order.order.tokenId, UP);
assert.equal(order.order.direction, "BUY");
close(order.order.price, 0.60, 1e-9, "limit = Up ask 0.52 + 0.08");
const v1 = round0(buy.st).stages[0].v1;
close(v1.b, 8.696217693578017, 1e-9, "b");
close(v1.dNow, 16.27258429229344, 1e-9, "d_now");
close(v1.p, 0.8738387669015151, 1e-6, "P");
close(v1.mid, 0.51, 1e-12, "mid");
close(v1.f, 0.7094890426409182, 1e-6, "F");
close(v1.edgeUp, 0.17201704264091816, 1e-6, "edge up");
close(v1.edgeDown, -0.22698904264091818, 1e-6, "edge down");
close(v1.edge, v1.edgeUp, 0, "edge = the better side");
assert.equal(v1.side, "UP"); assert.equal(v1.same, true);
assert.equal(v1.target, TARGET); close(v1.left, 240, 1e-9, "left"); assert.equal(v1.vol, 1);
assert.deepEqual(buy.st.v1Eval(lead(S, "UP", 100250)), v1, "v1Eval returns this signal's numbers");
assert.equal(buy.st.v1Eval(lead(S + 1, "UP", 100250)), undefined, "and not another signal's");
// Shrink 1: F = P.
const k1 = run({ config: { ...V1, v1Shrink: 1 } });
close(round0(k1.st).stages[0].v1.f, 0.8738387669015151, 1e-6, "k 1");

// --- DOWN buy: price 15.7 bp under ---
const down = run({ quote: [0.48, 0.50, 0.52], signal: lead(S, "DOWN", 99930) });
assert.equal(submits(down.actions)[0]?.order.tokenId, DOWN, `v1 buys Down: ${round0(down.st).reason}`);
close(submits(down.actions)[0].order.price, 0.60, 1e-9, "limit = Down ask 0.52 + 0.08");
close(round0(down.st).stages[0].v1.edgeDown, 0.1649666597017509, 1e-6, "edge down");

// --- the target is a record only: no target, or a wrong one, buys the same ---
{
  const strip = v => { const { target: _t, b: _b, ...rest } = v; return rest; };
  for (const [label, tgt] of [["no target", null], ["other market", target(START + 5.4, { marketId: OTHER })],
    ["other round", target(START + 5.4, { roundId: String(START + 300) })], ["late", target(START + 20.5)],
    ["zero", target(START + 5.4, { price: 0 })], ["NaN", target(START + 5.4, { price: Number.NaN })],
    ["other asset", target(START + 5.4, { assetId: "eth" })]]) {
    const r = run({ tgt });
    assert.deepEqual(r.actions, buy.actions, `${label}: the same order`);
    const got = round0(r.st).stages[0].v1;
    assert.equal(got.target, undefined, `${label}: no target recorded`); assert.equal(got.b, undefined, `${label}: no b`);
    assert.deepEqual(got, strip(v1), `${label}: the same numbers but target and b`);
    assert.equal(round0(r.st).target, undefined, `${label}: not kept`);
  }
  // A wrong target (1 % off; 12-10 01:35 was 3.4 bp off) changes only the logged b.
  const wrong = run({ tgt: target(START + 5.4, { price: 99000 }) });
  assert.deepEqual(wrong.actions, buy.actions, "a wrong target: the same order");
  assert.deepEqual(strip(round0(wrong.st).stages[0].v1), strip(v1), "a wrong target: the same numbers");
  close(round0(wrong.st).stages[0].v1.b, Math.log(MEAN / 99000) * 1e4, 1e-9, "b against the target received");
}

// --- skips: the round keeps its attempt ---
const skip = (label, result, pattern) => {
  assert.equal(submits(result.actions).length, 0, `${label}: no order`);
  assert.match(round0(result.st).reason, pattern, `${label}: reason`);
  assert.equal(round0(result.st).stages.length, 0, `${label}: the round keeps its attempt`);
};
// Opposite: v1 favours Up, the signal is DOWN.
const opp = run({ signal: lead(S, "DOWN", 100250) });
skip("opposite", opp, /v1 看好涨，和信号方向相反/);
assert.equal(opp.st.v1Eval(lead(S, "DOWN", 100250)).same, false, "an opposite signal still has its numbers");
// Low edge: the book has already moved (edge up 0.062 under a 0.07 minimum; 0.06 trades).
skip("low edge", run({ quote: [0.70, 0.72, 0.30], config: { ...V1, v1MinEdge: 0.07 } }), /v1 优势 0\.062 低于 0\.07/);
assert.equal(submits(run({ quote: [0.70, 0.72, 0.30], config: { ...V1, v1MinEdge: 0.06 } }).actions).length, 1, "0.062 >= 0.06 trades");
// Edge at the minimum trades (>=), just over it does not.
const exact = round0(run().st).stages[0].v1.edge;
assert.equal(submits(run({ config: { ...V1, v1MinEdge: exact } }).actions).length, 1, "edge == minimum trades");
assert.equal(submits(run({ config: { ...V1, v1MinEdge: exact + 1e-9 } }).actions).length, 0, "edge just under trades not");
// A target at second 20 is still kept (the record).
assert.equal(round0(run({ tgt: target(START + 20) }).st).target?.price, TARGET, "a target at second 20 still counts");
// Only the first target counts.
{
  const st = createStrategy(V1);
  st.onEvent({ kind: "timer", ts: START - 20 }, ctx(START - 20));
  st.onEvent(book(START + 1, [0.5, 0.52, 0.5]), ctx(START + 1));
  st.onEvent(target(START + 5), ctx(START + 5));
  st.onEvent(target(START + 6, { price: 200000 }), ctx(START + 6));
  assert.equal(round0(st).target.price, TARGET, "a second target is ignored");
}
// Inside the settle window (left <= 60).
skip("window", run({ signal: lead(START + 240, "UP", 100250) }), /已进结算均价窗口/);
// No 60 s mean, a mean from another round, no volatility.
skip("no mean", run({ signal: lead(S, "UP", 100250, { openMean60: undefined }) }), /开盘前 60 秒均价未知/);
skip("old mean", run({ signal: lead(S, "UP", 100250, { tradeTimeMs: (START - 1) * 1000 }) }), /开盘前 60 秒均价未知/);
skip("no vol", run({ signal: lead(S, "UP", 100250, { vol300Bp: undefined }) }), /算不出波动/);

// --- under v1: open band, regime pause, minEdge off; maxAsk still on ---
assert.equal(submits(run({ config: { ...V1, openBandBp: 1 } }).actions).length, 1, "the open band does not apply");
assert.equal(submits(run({ config: { ...V1, regimePause: true }, signal: lead(S, "UP", 100250, { signals300: 50, vol300Bp: 1 }) }).actions).length, 1,
  "the regime pause does not apply");
assert.equal(submits(run({ config: { ...V1, minEdge: 0.9 } }).actions).length, 1, "minEdge does not apply");
skip("maxAsk", run({ config: { ...V1, maxAsk: 0.5 } }), /高于上限/);
// Same config off: the band blocks (the fixture's band check is live there).
assert.equal(submits(run({ config: { ...V1, fairMode: "off", openBandBp: 1 } }).actions).length, 0, "off: the open band applies");

// --- fairMode off: a target event changes nothing ---
{
  const off = { ...V1, fairMode: "off" };
  const a = run({ config: off }), b = run({ config: off, tgt: null });
  assert.deepEqual(a.targetActions, []);
  assert.deepEqual(a.actions, b.actions, "off: same actions with or without a target");
  assert.deepEqual(a.st.exportState(), b.st.exportState(), "off: same state with or without a target");
  assert.equal(round0(a.st).target, undefined, "off: no target kept");
  assert.equal(round0(a.st).stages[0].v1, undefined, "off: no v1 numbers on the stage");
  assert.equal(a.st.v1Eval(lead(S, "UP", 100250)), undefined, "off: no v1 note");
}

// --- the round's config is frozen ---
{
  const st = createStrategy(V1);
  st.onEvent({ kind: "timer", ts: START - 20 }, ctx(START - 20));
  st.onEvent({ kind: "timer", ts: START - 5 }, ctx(START - 5));   // inside CONFIG_FREEZE_SEC (10 s)
  st.updateConfig({ fairMode: "off" });
  assert.equal(st.roundConfigOf(MID).fairMode, "v1", "a round frozen with v1 stays v1");
  st.onEvent(book(START + 1, [0.5, 0.52, 0.5]), ctx(START + 1));
  st.onEvent(target(START + 5), ctx(START + 5));
  st.onEvent(book(S - 0.5, [0.5, 0.52, 0.5]), ctx(S - 0.5));
  const actions = st.onEvent(lead(S, "UP", 100250), ctx(S + 0.002));
  assert.ok(round0(st).stages[0]?.v1, "and buys by v1");
  assert.equal(submits(actions).length, 1);
}

// --- restore ---
{
  const state = buy.st.exportState();
  const again = createStrategy(V1, state);
  assert.equal(round0(again).target.price, TARGET, "the target restores");
  assert.deepEqual(round0(again).stages[0].v1, v1, "stage.v1 restores");
  const broken = structuredClone(state);
  broken.rounds[0].target = { price: "x", receivedAtUnix: START + 5 };
  assert.equal(round0(createStrategy(V1, broken)).target, undefined, "a malformed target is dropped");
  const badStage = structuredClone(state);
  badStage.rounds[0].stages[0].v1 = { ...v1, f: "x" };
  assert.throws(() => createStrategy(V1, badStage), "a malformed stage.v1 is refused");
}

// --- journal fields ---
{
  const fields = v1Fields(v1);
  assert.deepEqual(Object.keys(fields).sort(), ["v1_b", "v1_d_now", "v1_edge", "v1_edge_down", "v1_edge_up", "v1_f", "v1_mid", "v1_p",
    "v1_same", "v1_side", "v1_target"]);
  assert.equal(fields.v1_f, v1.f); assert.equal(fields.v1_side, "UP"); assert.equal(fields.v1_same, true);
  assert.ok(Object.values(v1Fields(undefined)).every(value => value === null), "no v1: all null");
  const r = round0(buy.st);
  const orderFields = leadOrderFields(r, r.stages[0], undefined, []);
  assert.equal(orderFields.fair_mode, "v1");
  assert.equal(orderFields.v1_edge, v1.edge);
  const signalFields = leadJournalFields(lead(S, "UP", 100250), r, false);
  assert.equal(signalFields.v1_p, v1.p, "the placed signal's line carries its stage's v1");
  const oppRound = round0(opp.st);
  const oppFields = leadJournalFields(lead(S, "DOWN", 100250), oppRound, false, undefined, undefined, false, opp.st.v1Eval(lead(S, "DOWN", 100250)));
  assert.equal(oppFields.v1_same, false, "a skipped signal's line carries v1Eval");
  const offRound = round0(run({ config: { ...V1, fairMode: "off" } }).st);
  const offOrder = leadOrderFields(offRound, offRound.stages[0], undefined, []);
  assert.ok(!Object.keys(offOrder).some(key => key === "fair_mode" || key.startsWith("v1_")), "off: the order line has no v1 keys");
  const offSignal = leadJournalFields(lead(S, "UP", 100250), offRound, false);
  assert.ok(!Object.keys(offSignal).some(key => key.startsWith("v1_")), "off: the signal line has no v1 keys");
}
console.log("fair-v1 OK");
