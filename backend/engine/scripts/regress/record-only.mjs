// Record-only runs (user 2026-12-05 "不下单"): every rule judged, no order.
//  1  --record-only parses (default off) and still needs --live
//  2  a signal that passes every rule produces no submit and no stage; the
//     round's reason says what would have been bought; shadowBuy() gives the
//     order it would have sent
//  3  a signal a rule declines is declined with exactly the reason a live run
//     writes (band, ask cap, ask floor, regime, edge, round and total budget,
//     balance), and has no shadow buy
//  4  every passing signal of a round is judged (no stage stops the round):
//     their shadows count 1, 2, 3
//  5  leadJournalFields writes outcome "would_order", run_mode and the would-be
//     order; without a shadow a declined signal is still "skipped"
//  6  statusRuntime carries run_mode; execution stays "strategy"
//  7  suppressOrderActions drops submit/replace, keeps cancel (the CLI guard)
//
// Run after `npm run build`:  node scripts/regress/record-only.mjs
import assert from "node:assert/strict";
import { createStrategy } from "../../dist/strategies/binance-lead.js";
import { leadJournalFields, parsePlatformOptions, statusRuntime, suppressOrderActions } from "../../dist/cli/platform.js";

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
const lead = (S, direction = "UP", extra = {}) => ({ kind: "lead", assetId: "btc", venue: "okx", line: "tokyo", direction,
  price: 100030, refPrice: 100000, moveBp: direction === "UP" ? 3 : -3, tradeId: ++tradeId, tradeTimeMs: (S - 0.125) * 1000,
  receivedAtUnix: S, receivedAtMonoMs: 1234.5, ...extra });
const submits = actions => actions.filter(a => a.kind === "submit");
const begin = (config, recordOnly) => {
  const s = createStrategy(config, undefined, recordOnly ? { recordOnly: true } : {});
  s.onEvent({ kind: "timer", ts: START - 20 }, ctx(START - 20));
  return s;
};
const on = (s, event, acct) => s.onEvent(event, ctx(event.kind === "lead" ? event.receivedAtUnix + 0.002 : event.snapshot.tsUnix, acct));
const round = s => s.exportState().rounds[0];

// 1 the flag.
{
  const base = ["--live", "--strategy", "binance-lead", "--strategy-config", "c.json"];
  assert.equal(parsePlatformOptions(base).recordOnly, false, "off unless asked");
  assert.equal(parsePlatformOptions([...base, "--record-only"]).recordOnly, true);
  assert.throws(() => parsePlatformOptions(["--record-only", "--strategy", "binance-lead", "--strategy-config", "c.json"]), /--live is required/,
    "a record-only run is still a live connection: --live stays required");
}

// 2 a passing signal: no order, the would-be order recorded.
{
  const s = begin({}, true);
  on(s, book(START + 20, 0.57, 0.45));
  const event = lead(START + 21, "UP");
  const actions = on(s, event);
  assert.deepEqual(submits(actions), [], "no submit");
  assert.equal(round(s).stages.length, 0, "no stage: nothing reserved, no lead_order");
  assert.match(round(s).reason, /^只记录：本会买涨，限价 0\.6，5 股/);
  const shadow = s.shadowBuy(event);
  assert.equal(shadow.direction, "UP");
  assert.equal(shadow.tokenId, UP);
  assert.equal(shadow.price, 0.6, "ask 0.57 + 0.03");
  assert.equal(shadow.shares, 5);
  assert.equal(shadow.askAtSignal, 0.57);
  assert.equal(shadow.nth, 1);
  assert.equal(s.shadowBuy({ venue: "okx", tradeId: 999999 }), undefined, "only for the signal just judged");
  // The live strategy, same inputs: it does place. Same price and size.
  const live = begin({}, false);
  on(live, book(START + 20, 0.57, 0.45));
  const [order] = submits(on(live, lead(START + 21, "UP")));
  assert.equal(order.order.price, shadow.price);
  assert.equal(order.order.shares, shadow.shares);
  assert.equal(order.order.tokenId, shadow.tokenId);
}

// 3 a declined signal: the live reason, word for word, and no shadow.
{
  const t = START + 21;
  const cases = [
    ["band", { openBandBp: 4, openLine: "mean60" }, () => lead(t, "UP", { openMean60: 99000, price: 100030 }), account()],
    ["ask cap", { maxAsk: 0.5 }, () => lead(t, "UP"), account()],
    ["ask floor", { minAsk: 0.6 }, () => lead(t, "UP"), account()],
    ["regime", { regimePause: true }, () => lead(t, "UP", { signals300: 40, vol300Bp: 0.3 }), account()],
    ["edge", { minEdge: 0.5 }, () => lead(t, "UP", { openMean60: 100000, vol300Bp: 0.5, signals300: 1 }), account()],
    ["round budget", { roundBudgetUsd: 3 }, () => lead(t, "UP"), account()],
    ["total budget", { totalBudgetUsd: 10 }, () => lead(t, "UP"), account({ risk: { occupiedUsd: 8 } })],
  ];
  for (const [name, config, signal, acct] of cases) {
    const live = begin(config, false), rec = begin(config, true);
    for (const s of [live, rec]) on(s, book(START + 20, 0.57, 0.45), acct);
    tradeId -= 0;
    const a = signal(), b = { ...a };
    assert.deepEqual(submits(on(live, a, acct)), [], `${name}: live declines`);
    on(rec, b, acct);
    assert.equal(round(rec).reason, round(live).reason, `${name}: the same reason as live`);
    assert.doesNotMatch(round(rec).reason, /只记录/, `${name}: not a would-be buy`);
    assert.equal(rec.shadowBuy(b), undefined, `${name}: no shadow`);
  }
}

// 3b the balance (user 2026-12-05, account 3 at $0): a record-only run spends
// nothing, so "可用余额不足" does not stop its record; live still declines.
// The budgets are rules of the strategy and stay judged (3 above).
{
  const empty = account({ cashUsd: 0, risk: { availableUsd: 0 } });
  const live = begin({}, false), rec = begin({}, true);
  for (const s of [live, rec]) on(s, book(START + 20, 0.57, 0.45), empty);
  const a = lead(START + 21, "UP"), b = { ...a };
  assert.deepEqual(submits(on(live, a, empty)), []);
  assert.equal(round(live).reason, "可用余额不足", "live: no money, no buy");
  assert.deepEqual(submits(on(rec, b, empty)), [], "record-only still sends nothing");
  assert.match(round(rec).reason, /^只记录：本会买涨/, "record-only: the would-be buy is recorded");
  assert.equal(rec.shadowBuy(b).price, 0.6);
}

// 4 every passing signal of a round is judged.
{
  const s = begin({}, true);
  on(s, book(START + 20, 0.57, 0.45));
  const shadows = [lead(START + 21, "UP"), lead(START + 40, "DOWN"), lead(START + 60, "UP")].map(event => {
    assert.deepEqual(submits(on(s, event)), []);
    return s.shadowBuy(event);
  });
  assert.deepEqual(shadows.map(x => x.nth), [1, 2, 3]);
  assert.deepEqual(shadows.map(x => x.direction), ["UP", "DOWN", "UP"]);
  assert.equal(shadows[1].tokenId, DOWN);
  assert.equal(round(s).stages.length, 0);
}

// 5 the journal line.
{
  const s = begin({}, true);
  on(s, book(START + 20, 0.57, 0.45));
  const event = lead(START + 21, "UP");
  on(s, event);
  const fields = leadJournalFields(event, round(s), false, undefined, s.shadowBuy(event), true);
  assert.equal(fields.outcome, "would_order");
  assert.equal(fields.run_mode, "record_only");
  assert.equal(fields.attempted, false);
  assert.equal(fields.limit_price, 0.6);
  assert.equal(fields.shares, 5);
  assert.equal(fields.ask_at_signal, 0.57);
  assert.equal(fields.token_id, UP);
  assert.equal(fields.would_order_nth, 1);
  assert.equal(fields.client_order_id, null, "no order id: nothing was sent");
  assert.match(fields.reason, /只记录：本会买涨/);
  assert.ok("fair" in fields && "edge" in fields);
  // A declined one: still "skipped", with the live reason.
  const d = begin({ maxAsk: 0.5 }, true);
  on(d, book(START + 20, 0.57, 0.45));
  const no = lead(START + 21, "UP");
  on(d, no);
  const declined = leadJournalFields(no, round(d), false, undefined, d.shadowBuy(no), true);
  assert.equal(declined.outcome, "skipped");
  assert.equal(declined.run_mode, "record_only");
  assert.equal(declined.would_order_nth, null);
  // The old four-argument call (a live run) is unchanged, now with run_mode live.
  const legacy = leadJournalFields(no, round(d), false);
  assert.equal(legacy.outcome, "skipped");
  assert.equal(legacy.run_mode, "live");
}

// 6 the status line.
{
  const base = { status: "running", mode: "live", startedAt: START, strategyId: "binance-lead", state: undefined,
    strategyStatus: undefined, markets: [market], snapshots: [], now: START + 1, needsWork: () => false,
    leadFeedHealthy: true, leadVenues: ["okx"], leadRelay: true, leadLines: null };
  assert.equal(statusRuntime({ ...base, recordOnly: true }).run_mode, "record_only");
  assert.equal(statusRuntime({ ...base, recordOnly: false }).run_mode, "live");
  assert.equal(statusRuntime(base).run_mode, "live", "absent = live");
  // The run's signal source (2026-12-07), fixed at start; null without a lead feed.
  assert.equal(statusRuntime({ ...base, signalSource: "flow" }).signal_source, "flow");
  assert.equal(statusRuntime({ ...base, signalSource: "2bp" }).signal_source, "2bp");
  assert.equal(statusRuntime(base).signal_source, null);
}

// 7 the CLI guard.
{
  const actions = [{ kind: "submit", order: { clientOrderId: "a" } }, { kind: "cancel", orderId: "0x1" },
    { kind: "replace", orderId: "0x2", order: { clientOrderId: "b" } }];
  assert.deepEqual(suppressOrderActions(actions, true).kept, [{ kind: "cancel", orderId: "0x1" }]);
  assert.deepEqual(suppressOrderActions(actions, true).dropped, ["a", "b"]);
  assert.equal(suppressOrderActions(actions, false).kept, actions, "a live run passes them through untouched");
  assert.deepEqual(suppressOrderActions(actions, false).dropped, []);
}
console.log("record-only OK");
