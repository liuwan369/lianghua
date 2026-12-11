// scheme live against the backtest on real data (user 2026-12-11: the engine
// must decide what the backtest decides). Eight London rounds of 12-10 (a day
// no fit saw), every 100 ms tick: the backtest's grid row (d against the 60 s
// mean, vol, Up/Down bid and ask) and the backtest's paper decisions on the
// same rounded values (lead-signal scripts/export_replay.py: sim_live2 with
// fill_ticks 0, close by buying the other side, buy 0.02, close 0.08, 10
// trades, 5 shares, +0.04, last 60 s close only).
// The record-only engine strategy (paper fill at the decision's ask) is fed
// the same ticks; every decision must match: second, side, size.
// Run after `npm run build`:  node scripts/regress/lead-live-replay.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLeadLiveStrategy } from "../../dist/strategies/lead-live.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/lead-live-replay.json", import.meta.url), "utf8"));
const UP = "11".repeat(38), DOWN = "22".repeat(38);
const rounds = [...new Set(fx.rows.map(r => r[0]))];
const markets = rounds.map(R => ({ id: `0x${R}`, assetId: "btc", roundId: String(R), name: `btc-updown-5m-${R}`, startsAt: R, endsAt: R + 300,
  instruments: [{ tokenId: `${UP}${R}`, marketId: `0x${R}`, outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: `${DOWN}${R}`, marketId: `0x${R}`, outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] }));
const account = { cashUsd: 1e6, positions: [], orders: [], quarantinedOrderIds: [], risk: { halted: false, availableUsd: 1e6, occupiedUsd: 0 } };
const ctx = now => ({ mode: "live", now, markets, books: [], account });
const st = createLeadLiveStrategy({ scheme: "live", shares: 5, limitPremium: 0.04, fromSec: 15, toSec: 285, maxAsk: 0.99,
  liveBuyEdge: 0.02, liveCloseEdge: 0.08, liveMaxTrades: 10 }, undefined, { recordOnly: true });
st.onEvent({ kind: "timer", ts: rounds[0] - 20 }, ctx(rounds[0] - 20));
const MEAN = 100000;
for (const [R, s, d, vol, ub, ua, db, da] of fx.rows) {
  const t = R + s, m = `0x${R}`;
  // A round starts while it is still waiting: discover it 20 s before.
  if (s === 0) st.onEvent({ kind: "timer", ts: t - 0.0001 }, ctx(t - 0.0001));
  st.onEvent({ kind: "book", marketId: m, roundId: String(R), snapshot: { assetId: "btc", marketId: m, roundId: String(R), sourceAt: t,
    expiresAt: t + 2, tsUnix: t, receivedAtUnix: t, receivedAtMonoMs: 0, marketAgeMs: 0,
    YES: { assetId: `${UP}${R}`, bid: ub, ask: ua, sourceAt: t, expiresAt: t + 2 },
    NO: { assetId: `${DOWN}${R}`, bid: db, ask: da, sourceAt: t, expiresAt: t + 2 } } }, ctx(t));
  st.onEvent({ kind: "price", assetId: "btc", price: MEAN * Math.exp(d / 1e4), tradeTimeMs: t * 1000, receivedAtUnix: t,
    receivedAtMonoMs: 0, openMean60: MEAN, vol300Bp: vol }, ctx(t));
}
const engine = st.exportState().rounds.flatMap(r => r.orders.map(o => [r.startsAt, Math.round(o.eval.s * 10) / 10,
  o.side === "UP" ? 1 : 0, o.shares]));
const backtest = fx.decisions.map(([R, s, , tok, sh]) => [R, Math.round(s * 10) / 10, tok, sh]);
assert.ok(backtest.length >= 10, "the fixture has decisions to compare");
assert.deepEqual(engine, backtest, `engine ${JSON.stringify(engine)}\nbacktest ${JSON.stringify(backtest)}`);
console.log(`lead-live-replay OK (${engine.length} decisions over ${rounds.length} rounds match the backtest)`);
