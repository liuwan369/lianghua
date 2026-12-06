// Taker-flow recorder (user 2026-12-04): runs the flow sets beside the live
// 2 bp rule, records every signal, places nothing.
//
//  1  a flow signal is recorded with the round, both clocks, the ask, the net
//  2  NOTHING is filtered: a signal outside 30..265 s, outside the open band,
//     with an ask out of range, in a wild market or with a negative edge is
//     still recorded, with those measures on the row (the console re-filters)
//  3  the 2 bp rule's signal is recorded on the same terms, same clock
//  4  the ask is sampled again ASK_AFTER_MS later (the fill estimate)
//  5  every set counts all four feeds (Binance spot included); the custom set
//     comes from the config beside the fixed ones
//  6  a round's rows leave on take(); memory does not grow with the run
//  7  rows are capped per source, so a flood of one never crowds out another;
//     the round says it was capped
//  8  no round at that time: nothing recorded, no throw
//
//   node scripts/regress/flow-shadow.mjs
import assert from "node:assert/strict";
import { FlowShadowRecorder, ASK_AFTER_MS, MAX_ROWS_PER_ROUND, FLOW_SETS, flowSets } from "../../dist/live/feeds/flow-shadow.js";

const R = 1_800_000_000;            // round start (unix s)
const T = R * 1000;                 // ms
const ROUND = { marketId: "0xm", roundId: String(R), startsAt: R, endsAt: R + 300 };

function harness({ asks = { upAsk: 0.42, downAsk: 0.60 }, sets } = {}) {
  let current = ROUND;
  let book = asks;
  const context = {
    roundAt: (ts) => (current && current.startsAt <= ts && ts < current.endsAt ? current : undefined),
    asksFor: () => book,
    edgeFor: ({ ask, vol300Bp }) => (ask === undefined || vol300Bp === undefined
      ? undefined : { fair: 0.5, edge: Number((0.5 - ask - 0.02).toFixed(4)) }),
  };
  const rec = new FlowShadowRecorder(context, sets);
  const trade = (msOffset, size, side, venue = "bybit") =>
    rec.onTrade({ venue, id: `${venue}-${msOffset}-${size}`, price: 60000, tradeTimeMs: T + msOffset, size, side },
      R + msOffset / 1000);
  return { rec, trade, setBook: (next) => { book = next; }, setRound: (next) => { current = next; } };
}

const ONE = [{ id: "w200n20", windowMs: 200, minNetBtc: 20 }];

// 1 a flow signal is recorded with everything the console needs.
{
  const h = harness({ sets: ONE });
  h.trade(40_000, 12, "B");
  h.trade(40_050, 8, "B");
  const [round] = h.rec.take(R + 301);
  assert.equal(round.rows.length, 1, "one signal");
  const row = round.rows[0];
  assert.equal(row.source, "w200n20");
  assert.equal(row.direction, "UP");
  assert.equal(row.roundId, String(R));
  assert.equal(row.tradeTimeMs, T + 40_050, "venue trade time: the shared clock");
  assert.equal(row.receivedAtUnix, R + 40.05, "our receive time, kept separately");
  assert.equal(row.secSinceOpen, 40.05);
  assert.equal(row.ask, 0.42, "the signal side's ask");
  assert.equal(row.otherAsk, 0.60);
  assert.equal(row.netBtc, 20);
  assert.equal(row.windowTrades, 2);
}

// 2 nothing is filtered: every gate's measure is recorded, the row stays.
{
  const h = harness({ sets: ONE, asks: { upAsk: 0.90, downAsk: 0.09 } });   // ask far outside 0.10..0.65
  h.trade(5_000, 20, "B");                                                   // 5 s: before the 30 s gate
  h.trade(290_000, 20, "B");                                                 // 290 s: after the 265 s gate
  const [round] = h.rec.take(R + 301);
  assert.equal(round.rows.length, 2, "both recorded: the window gate is not applied here");
  assert.deepEqual(round.rows.map(r => r.secSinceOpen), [5, 290]);
  assert.equal(round.rows[0].ask, 0.90, "an ask over the live cap is recorded, not dropped");
}
// the 2 bp rule's wild-market and band measures ride along, unfiltered.
{
  // An expensive ask (0.56) makes the harness's edge 0.5 - 0.56 - 0.02 negative.
  const h = harness({ sets: ONE, asks: { upAsk: 0.56, downAsk: 0.45 } });
  h.rec.onLeadSignal({ direction: "UP", price: 60030, refPrice: 60000, moveBp: 5.0, venue: "binance",
    line: "tokyo", tradeId: 1, tradeTimeMs: T + 60_000, receivedAtUnix: R + 60.1, receivedAtMonoMs: 1,
    openMean60: 60000, signals300: 400, vol300Bp: 3.5 });
  const [round] = h.rec.take(R + 301);
  const row = round.rows[0];
  assert.equal(row.source, "lead2bp");
  assert.equal(row.signals300, 400, "a wild market is recorded, not skipped");
  assert.equal(row.vol300Bp, 3.5);
  assert.equal(row.bandBp, 5.0, "5 bp past the open line: recorded even though +-4 would drop it");
  assert.equal(row.edge, -0.08, "a negative edge is recorded, not skipped");
  assert.equal(row.fair, 0.5);
  assert.equal(row.moveBp, 5.0);
}

// 3 both sources share the venue trade clock, with local time kept apart.
{
  const h = harness({ sets: ONE });
  h.trade(50_000, 20, "B");
  h.rec.onLeadSignal({ direction: "DOWN", price: 59970, refPrice: 60000, moveBp: -5, venue: "okx", line: "direct",
    tradeId: 2, tradeTimeMs: T + 50_100, receivedAtUnix: R + 50.3, receivedAtMonoMs: 1, openMean60: 60000 });
  const [round] = h.rec.take(R + 301);
  const [flow, lead] = round.rows;
  assert.ok(flow.tradeTimeMs < lead.tradeTimeMs, "ordered by the venue clock");
  assert.ok(Math.abs(lead.receivedAtUnix - lead.tradeTimeMs / 1000 - 0.2) < 1e-6,
    "relay delivery is visible, not mixed in");
}

// 3b the relay delay (user 2026-12-07: how busy the exchange was): a row keeps
// the completing trade's Tokyo receive time; the 2 bp rule's row keeps its
// signal's. A trade that came direct (no relay) leaves it unset.
{
  const h = harness({ sets: ONE });
  h.rec.onTrade({ venue: "binance", id: "a1", price: 60000, tradeTimeMs: T + 40_000, size: 12, side: "B", relayRecvMs: T + 40_030 }, R + 40.13);
  h.rec.onTrade({ venue: "binance", id: "a2", price: 60000, tradeTimeMs: T + 40_050, size: 9, side: "B", relayRecvMs: T + 40_210 }, R + 40.31);
  h.rec.onLeadSignal({ kind: "lead", assetId: "btc", direction: "UP", price: 60010, refPrice: 60000, moveBp: 2.1,
    venue: "okx", line: "tokyo", tradeId: 7, tradeTimeMs: T + 41_000, receivedAtUnix: R + 41.1, receivedAtMonoMs: 0, relayRecvMs: T + 41_020 });
  h.trade(60_000, 21, "S");                              // direct: no relay time
  const [round] = h.rec.take(R + 301);
  const by = Object.fromEntries(round.rows.map(r => [`${r.source}:${r.direction}`, r]));
  assert.equal(by["w200n20:UP"].relayRecvMs, T + 40_210, "the completing trade's Tokyo receive time");
  assert.equal(by["lead2bp:UP"].relayRecvMs, T + 41_020, "the 2 bp signal's");
  assert.equal(by["w200n20:DOWN"].relayRecvMs, undefined, "a direct trade has none");
}

// 4 the ask is sampled again ASK_AFTER_MS later.
{
  const h = harness({ sets: ONE });
  h.trade(70_000, 20, "B");
  h.setBook({ upAsk: 0.51, downAsk: 0.51 });
  h.trade(70_000 + ASK_AFTER_MS - 1, 0.1, "B");      // not due yet
  let rows = h.rec.stats();
  assert.equal(rows.pending, 1, "still waiting");
  h.trade(70_000 + ASK_AFTER_MS, 0.1, "B");          // due
  const [round] = h.rec.take(R + 301);
  const row = round.rows[0];
  assert.equal(row.askAfter, 0.51, `the ask ${ASK_AFTER_MS} ms later`);
  assert.equal(row.ask, 0.42, "the signal's own ask is unchanged");
  // 2026-12-05: 900 ms, calibrated on 2930 live first orders replayed on the
  // London recording (the delay whose fill rate matches live), and each row
  // says which delay it was sampled at, so older 600 ms rows stay readable.
  assert.equal(ASK_AFTER_MS, 900);
  assert.equal(row.askAfterMs, 900, "the row carries its sampling delay");
}

// 5 every set counts all four feeds, Binance spot included.
{
  const h = harness({ sets: ONE });
  h.trade(80_000, 12, "B", "bybit");
  h.trade(80_010, 8, "B", "binance-spot");
  const [round] = h.rec.take(R + 301);
  assert.equal(round.rows.length, 1, "spot's 8 completes the 20");
  assert.equal(round.rows[0].netBtc, 20);
  assert.equal(round.rows[0].venue, "binance-spot");
}
// the custom set runs beside the fixed ones, under its own id.
{
  const sets = flowSets({ windowMs: 300, minNetBtc: 25 });
  assert.deepEqual(sets.map(x => x.id), [...FLOW_SETS.map(x => x.id), "custom"]);
  const h = harness({ sets });
  h.trade(90_000, 25, "B");
  const [round] = h.rec.take(R + 301);
  const fired = round.rows.map(r => r.source).sort();
  // 25 BTC clears every fixed set at 10, 15 and 20 but not those at 30 or 40, and the custom set at 25.
  assert.deepEqual(fired, ["custom", "w100n10", "w100n15", "w200n10", "w200n15", "w200n20"].sort(), `fired: ${fired}`);
  assert.throws(() => new FlowShadowRecorder({ roundAt: () => undefined, asksFor: () => undefined, edgeFor: () => undefined },
    [{ id: "x", windowMs: 100, minNetBtc: 20 }, { id: "x", windowMs: 200, minNetBtc: 30 }]), /twice/,
    "a duplicate id is refused");
}

// 6 rounds leave on take(): memory does not grow with the run.
{
  const h = harness({ sets: ONE });
  for (let k = 0; k < 20; k += 1) {
    h.setRound({ marketId: `0xm${k}`, roundId: String(R + 300 * k), startsAt: R + 300 * k, endsAt: R + 300 * k + 300 });
    h.trade(300_000 * k + 40_000, 20, "B");
    const done = h.rec.take(R + 300 * k + 301);
    assert.equal(done.length <= 1, true);
  }
  const stats = h.rec.stats();
  assert.ok(stats.rounds <= 1, `only the open round is held: ${stats.rounds}`);
  assert.ok(stats.pending <= 1, `pending samples bounded: ${stats.pending}`);
}

// 7 the cap is per source: a flood of 2 bp signals cannot crowd out a flow row.
{
  const h = harness({ sets: ONE });
  for (let k = 0; k < MAX_ROWS_PER_ROUND + 50; k += 1) {
    h.rec.onLeadSignal({ direction: "UP", price: 60030, refPrice: 60000, moveBp: 5, venue: "bybit", line: "direct",
      tradeId: k, tradeTimeMs: T + 40_000 + k, receivedAtUnix: R + 40 + k / 1000, receivedAtMonoMs: 1 });
  }
  // After the flood, a flow burst still records.
  h.trade(200_000, 20, "B");
  const stats = h.rec.stats();
  assert.equal(stats.capped, 1, "the round is marked capped");
  assert.equal(stats.droppedRows, 50, "the 2 bp rows over the cap are counted");
  const [round] = h.rec.take(R + 301);
  const by = {};
  for (const row of round.rows) by[row.source] = (by[row.source] ?? 0) + 1;
  assert.equal(by.lead2bp, MAX_ROWS_PER_ROUND, "2 bp rows stop at the cap");
  assert.equal(by.w200n20, 1, "the flow row is kept despite the flood");
  // The 2 bp rows kept are the round's FIRST ones, the ones its first buy is judged on.
  const kept = round.rows.filter(r => r.source === "lead2bp").map(r => r.tradeTimeMs);
  assert.equal(kept[0], T + 40_000, "the first 2 bp signal is kept");
  assert.equal(kept[kept.length - 1], T + 40_000 + MAX_ROWS_PER_ROUND - 1, "the later ones are the dropped ones");
}

// 8 outside a round: nothing recorded, no throw.
{
  const h = harness({ sets: ONE });
  h.setRound(undefined);
  h.trade(40_000, 20, "B");
  h.rec.onLeadSignal({ direction: "UP", price: 60030, refPrice: 60000, moveBp: 5, venue: "bybit", line: "direct",
    tradeId: 9, tradeTimeMs: T + 40_000, receivedAtUnix: R + 40, receivedAtMonoMs: 1 });
  assert.deepEqual(h.rec.take(R + 301), [], "no round, no rows");
  assert.equal(h.rec.stats().rows, 0);
}

// The shipped sets: ids unique, thresholds at or above the observation floor
// (10 BTC, user 2026-12-05), windows bounded, each id saying its own window and net.
{
  assert.equal(new Set(FLOW_SETS.map(s => s.id)).size, FLOW_SETS.length, "ids are unique");
  for (const set of FLOW_SETS) {
    assert.ok(set.minNetBtc >= 10, `${set.id} is at or above the 10 BTC observation floor`);
    assert.ok(set.windowMs > 0 && set.windowMs <= 2000, `${set.id} window ${set.windowMs}`);
    assert.equal(set.id, `w${set.windowMs}n${set.minNetBtc}`, `${set.id} names its parameters`);
  }
  // 2026-12-05: 0.1 s and 0.2 s at 10 and 15 BTC, beside the five research sets.
  assert.deepEqual(FLOW_SETS.map(s => s.id).sort(),
    ["w100n10", "w100n15", "w100n40", "w200n10", "w200n15", "w200n20", "w200n30", "w500n30", "w500n40"].sort());
  // The recorder builds them all (a 10 BTC set is accepted there).
  const all = new FlowShadowRecorder(harness().context, flowSets({ windowMs: 300, minNetBtc: 25 }));
  assert.equal(all.stats().rows, 0);
}

console.log("flow-shadow OK");
