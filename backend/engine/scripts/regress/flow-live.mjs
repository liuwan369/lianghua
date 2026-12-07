// The signal source (user 2026-12-07: "直接小额实盘"): an account trades on
// either the 2 bp rule or the taker flow; the other is judged and recorded only.
//  1  config: signalSource 2bp (default) | flow, flowLiveWindowMs 500 and
//     flowLiveNetBtc 40 by default, net >= 15 BTC, window <= 2000 ms; the
//     retired flowLive is dropped from an older config, never an error
//  2  signalSource flow: a flow lead event places; a 2 bp one in the same round
//     is recorded as a would-be buy and takes no stage
//  3  a flow event is judged by every rule exactly as a 2 bp event with the same
//     fields (band, ask cap and floor, regime, edge, round and total budget)
//  4  one buy a round and the retry rule hold for the flow source; a 2 bp event
//     never uses a retry while flow is the source
//  5  signalSource 2bp (every existing account): a flow event is recorded only
//     and a 2 bp event places, as before
//  6  shadow notes are per source: a 2 bp and a flow signal on the same trade
//     are told apart
//  7  a flow stage, venue binance-spot included, restores; an older state
//     (stages without a source) restores as 2 bp
//
// Run after `npm run build`:  node scripts/regress/flow-live.mjs
import assert from "node:assert/strict";
import { createStrategy, normalizeBinanceLeadConfig } from "../../dist/strategies/binance-lead.js";

const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), ROUND = String(START);
const market = { id: "0xm", assetId: "btc", roundId: ROUND, name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: "0xm", outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: DOWN, marketId: "0xm", outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
const account = ({ risk = {}, ...rest } = {}) => ({ cashUsd: 1000, positions: [], orders: [], quarantinedOrderIds: [],
  risk: { halted: false, availableUsd: 1000, occupiedUsd: 0, ...risk }, ...rest });
const ctx = (now, acct = account()) => ({ mode: "live", now, markets: [market], books: [], account: acct, estimateFee: () => 0.02 });
const book = (t, up, down) => ({ kind: "book", marketId: "0xm", roundId: ROUND,
  snapshot: { assetId: "btc", marketId: "0xm", roundId: ROUND, sourceAt: t, expiresAt: t + 2, tsUnix: t,
    receivedAtUnix: t, receivedAtMonoMs: 0, marketAgeMs: 50,
    YES: { assetId: UP, bid: up - 0.01, ask: up, sourceAt: t, expiresAt: t + 2 },
    NO: { assetId: DOWN, bid: down - 0.01, ask: down, sourceAt: t, expiresAt: t + 2 } } });
let tradeId = 0;
// A 2 bp event, or the same fields as a flow event (no move: refPrice = price, moveBp 0).
const lead2 = (S, direction = "UP", extra = {}) => ({ kind: "lead", assetId: "btc", venue: "okx", line: "tokyo", direction,
  price: 100030, refPrice: 100000, moveBp: direction === "UP" ? 3 : -3, tradeId: ++tradeId, tradeTimeMs: (S - 0.125) * 1000,
  receivedAtUnix: S, receivedAtMonoMs: 1234.5, source: "2bp", ...extra });
const flow = (S, direction = "UP", extra = {}) => ({ ...lead2(S, direction), refPrice: 100030, moveBp: 0, source: "flow",
  netBtc: direction === "UP" ? 41.5 : -41.5, flowTrades: 37, ...extra });
const submits = actions => actions.filter(a => a.kind === "submit");
const begin = (config = {}) => {
  const s = createStrategy(config);
  s.onEvent({ kind: "timer", ts: START - 20 }, ctx(START - 20));
  return s;
};
const on = (s, event, acct) => s.onEvent(event, ctx(event.kind === "lead" ? event.receivedAtUnix + 0.002
  : event.kind === "order" ? event.order.updatedAt : event.snapshot.tsUnix, acct));
const round = s => s.exportState().rounds[0];
const orderRecord = (o, status, filledShares, at) => ({ ...o, strategyId: "binance-lead", orderId: "0xorder", status, filledShares,
  reservedUsd: 0, reservedShares: 0, createdAt: at, updatedAt: at });

// 1 the config.
{
  const c = normalizeBinanceLeadConfig({});
  assert.equal(c.signalSource, "2bp", "every account stays on 2 bp unless switched");
  assert.equal(c.flowLiveWindowMs, 500);
  assert.equal(c.flowLiveNetBtc, 40);
  assert.equal("flowLive" in c, false, "flowLive is retired");
  assert.equal(normalizeBinanceLeadConfig({ signalSource: "flow" }).signalSource, "flow");
  assert.throws(() => normalizeBinanceLeadConfig({ signalSource: "bybit" }), /signalSource/);
  assert.throws(() => normalizeBinanceLeadConfig({ flowLiveNetBtc: 14.9 }), /at least 15/);
  assert.throws(() => normalizeBinanceLeadConfig({ flowLiveWindowMs: 2001 }), /windowMs/);
  assert.throws(() => normalizeBinanceLeadConfig({ flowLiveWindowMs: 0 }), /windowMs/);
  assert.equal(normalizeBinanceLeadConfig({ flowLiveWindowMs: 100, flowLiveNetBtc: 15 }).flowLiveNetBtc, 15);
  const old = normalizeBinanceLeadConfig({ flowLive: false }, { legacy: true });
  assert.equal(old.signalSource, "2bp", "a config saved with flowLive loads, as 2 bp");
}

// 2 flow is the source: the flow event places, the 2 bp one is recorded only.
{
  const s = begin({ signalSource: "flow" });
  on(s, book(START + 20, 0.57, 0.45));
  const b = lead2(START + 21, "UP");
  assert.deepEqual(submits(on(s, b)), [], "2 bp does not place while flow is the source");
  assert.equal(round(s).stages.length, 0, "and takes no stage");
  assert.equal(s.shadowBuy(b).price, 0.6, "it is recorded as a would-be buy");
  const f = flow(START + 40, "UP");
  const [order] = submits(on(s, f));
  assert.ok(order, "the flow signal places");
  assert.equal(order.order.price, 0.6, "ask 0.57 + 0.03");
  assert.equal(order.order.tokenId, UP);
  const stage = round(s).stages[0];
  assert.equal(stage.signal.source, "flow", "the stage says which source placed it");
  assert.equal(stage.signal.netBtc, 41.5);
}

// 3 every rule, flow judged exactly as 2 bp with the same fields.
{
  const t = START + 21;
  const cases = [
    ["band", { openBandBp: 4, openLine: "mean60" }, { openMean60: 99000 }, account()],
    ["band tick", { openBandBp: 4, openLine: "tick" }, { openPrice: 99000 }, account()],
    ["ask cap", { maxAsk: 0.5 }, {}, account()],
    ["ask floor", { minAsk: 0.6 }, {}, account()],
    ["regime", { regimePause: true }, { signals300: 40, vol300Bp: 0.3 }, account()],
    ["regime missing", { regimePause: true }, {}, account()],
    ["edge", { minEdge: 0.5 }, { openMean60: 100000, vol300Bp: 0.5, signals300: 1 }, account()],
    ["round budget", { roundBudgetUsd: 3 }, {}, account()],
    ["total budget", { totalBudgetUsd: 10 }, {}, account({ risk: { occupiedUsd: 8 } })],
    ["balance", {}, {}, account({ risk: { availableUsd: 3 } })],
    ["passes", { openBandBp: 4, openLine: "mean60", regimePause: true, minEdge: -1 },
      { openMean60: 100020, signals300: 3, vol300Bp: 0.4 }, account()],
  ];
  for (const [name, config, fields, acct] of cases) {
    const as2 = begin({ ...config, signalSource: "2bp" }), asFlow = begin({ ...config, signalSource: "flow" });
    for (const s of [as2, asFlow]) on(s, book(START + 20, 0.57, 0.45), acct);
    const a = on(as2, lead2(t, "UP", fields), acct);
    const b = on(asFlow, flow(t, "UP", fields), acct);
    assert.equal(submits(b).length, submits(a).length, `${name}: flow places exactly when 2 bp would`);
    assert.equal(round(asFlow).reason, round(as2).reason, `${name}: the same reason`);
  }
}

// 4 one buy a round; the retry follows the flow source; 2 bp never uses a try.
{
  const s = begin({ signalSource: "flow", retryMax: 1 });
  on(s, book(START + 20, 0.57, 0.45));
  const [first] = submits(on(s, flow(START + 40, "UP")));
  assert.ok(first);
  assert.deepEqual(submits(on(s, flow(START + 45, "UP"))), [], "one buy at a time");
  on(s, { kind: "order", order: orderRecord(first.order, "CANCELLED", 0, START + 47) }, account());
  assert.deepEqual(submits(on(s, lead2(START + 50, "DOWN"))), [], "a 2 bp signal never retries while flow is the source");
  assert.equal(round(s).stages.length, 1, "and takes no stage");
  const [retry] = submits(on(s, flow(START + 60, "DOWN")));
  assert.ok(retry, "the flow signal retries");
  assert.match(retry.order.clientOrderId, /:retry1$/);
  on(s, { kind: "order", order: orderRecord(retry.order, "FILLED", 5, START + 62) }, account());
  assert.deepEqual(submits(on(s, flow(START + 70, "UP"))), [], "a filled round buys no more");
}

// 5 2 bp is the source (every existing account): unchanged.
{
  const s = begin({});
  on(s, book(START + 20, 0.57, 0.45));
  const f = flow(START + 21, "UP");
  assert.deepEqual(submits(on(s, f)), [], "a flow event is recorded only");
  assert.equal(round(s).stages.length, 0);
  assert.equal(s.shadowBuy(f).price, 0.6, "with its would-be buy");
  const [order] = submits(on(s, lead2(START + 40, "UP")));
  assert.ok(order, "2 bp places as before");
  // An event without a source is a 2 bp event (older callers, older journals).
  const t = begin({});
  on(t, book(START + 20, 0.57, 0.45));
  const { source: _drop, ...plain } = lead2(START + 21, "UP");
  assert.equal(submits(on(t, plain)).length, 1, "no source = 2 bp");
}

// 6 the same trade signalling both ways: notes are per source.
{
  const s = begin({ signalSource: "2bp" });
  on(s, book(START + 20, 0.57, 0.45));
  const f = flow(START + 21, "UP", { tradeId: 777 });
  on(s, f);
  const b = { ...lead2(START + 21, "UP"), tradeId: 777 };
  assert.ok(s.shadowBuy(f), "the flow note");
  assert.equal(s.shadowBuy(b), undefined, "is not the 2 bp signal's on the same trade");
}

// 7 restore.
{
  const s = begin({ signalSource: "flow" });
  on(s, book(START + 20, 0.57, 0.45));
  assert.equal(submits(on(s, flow(START + 40, "UP", { venue: "binance-spot" }))).length, 1, "a spot-completed flow signal places");
  const saved = s.exportState();
  const back = createStrategy({ signalSource: "flow" }, saved);
  assert.equal(back.exportState().rounds[0].stages[0].signal.venue, "binance-spot", "and restores");
  // An older state: stages without a source.
  const t = begin({});
  on(t, book(START + 20, 0.57, 0.45));
  on(t, lead2(START + 40, "UP"));
  const old = t.exportState();
  delete old.rounds[0].stages[0].signal.source;
  const oldBack = createStrategy({}, old);
  assert.equal(oldBack.exportState().rounds[0].stages[0].signal.source ?? "2bp", "2bp", "an older stage reads as 2 bp");
}
console.log("flow-live OK");
