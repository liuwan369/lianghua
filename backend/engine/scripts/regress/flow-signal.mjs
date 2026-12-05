// Taker flow detector (user 2026-12-04): the three venues' taker sizes added
// up by side over a window, a net past the threshold fires a signal.
//
//  1  a taker buy adds, a taker sell subtracts; the net fires at the threshold
//  2  trades older than the window leave it, so a stale burst does not fire
//  3  the same direction waits out the cooldown; the other direction may fire
//  4  all four feeds' sizes add up (BTC on all four, Binance spot included);
//     an unknown venue is counted, not rejected (the relay may add a feed)
//  5  a trade without size or side is ignored, not counted as zero
//  6  a trade before the window's start is dropped (it would change a reported net)
//  7  the threshold floor and the window bound are enforced
//  8  the net carried equals a re-sum of the window (no drift)
//  9  the hot path allocates nothing per trade: 200k trades stay under budget
//
//   node scripts/regress/flow-signal.mjs
import assert from "node:assert/strict";
import { FlowSignalDetector, normalizeFlowParams, MIN_NET_BTC, OBSERVE_MIN_NET_BTC, COOLDOWN_MS, MAX_WINDOW_MS } from "../../dist/live/feeds/flow-signal.js";

const T0 = 1_800_000_000_000;
const trade = (ms, size, side, venue = "bybit", id = `${venue}-${ms}-${size}`) =>
  ({ venue, id, price: 60000, tradeTimeMs: ms, size, side });

// 1 the net fires at the threshold, not before.
{
  const d = new FlowSignalDetector({ windowMs: 500, minNetBtc: 20 });
  assert.equal(d.push(trade(T0, 10, "B")), undefined, "10 BTC is under the threshold");
  assert.equal(d.push(trade(T0 + 100, 9.9, "B")), undefined, "19.9 still under");
  const up = d.push(trade(T0 + 200, 0.1, "B"));
  assert.equal(up?.direction, "UP", "20.0 fires UP");
  assert.equal(up.netBtc, 20, "the net it fired on");
  assert.equal(up.trades, 3);
  assert.equal(up.tradeTimeMs, T0 + 200, "the trade that completed it");
}
// a taker sell subtracts: the same sizes the other way fire DOWN.
{
  const d = new FlowSignalDetector({ windowMs: 500, minNetBtc: 20 });
  d.push(trade(T0, 10, "S"));
  assert.equal(d.push(trade(T0 + 100, 10, "S"))?.direction, "DOWN");
}
// buys and sells cancel: the net is what fires, not the gross.
{
  const d = new FlowSignalDetector({ windowMs: 500, minNetBtc: 20 });
  d.push(trade(T0, 12, "B"));
  assert.equal(d.push(trade(T0 + 10, 10, "S")), undefined, "net 2 does not fire");
  assert.equal(d.push(trade(T0 + 20, 8, "B")), undefined, "net 10 does not fire");
  assert.equal(d.push(trade(T0 + 30, 10, "B"))?.direction, "UP", "net 20 fires");
}

// 2 a burst that has left the window does not fire.
{
  const d = new FlowSignalDetector({ windowMs: 200, minNetBtc: 20 });
  d.push(trade(T0, 19, "B"));
  assert.equal(d.push(trade(T0 + 201, 19, "B")), undefined, "the first 19 expired: net is 19");
  assert.equal(d.push(trade(T0 + 202, 1, "B"))?.direction, "UP", "19 + 1 within the window");
}

// 3 cooldown: the same direction waits, the opposite does not.
{
  const d = new FlowSignalDetector({ windowMs: 1000, minNetBtc: 20 });
  assert.equal(d.push(trade(T0, 20, "B"))?.direction, "UP");
  assert.equal(d.push(trade(T0 + 10, 20, "B")), undefined, "same direction inside the cooldown");
  assert.equal(d.push(trade(T0 + COOLDOWN_MS - 1, 20, "B")), undefined, "still inside");
  // A big sell takes the window's net to -40 (+20 +20 +20 -100) and fires DOWN
  // even inside UP's cooldown.
  assert.equal(d.push(trade(T0 + 500, 100, "S"))?.direction, "DOWN", "the other direction is free");
}
// past the cooldown the same direction fires again, once the window's net is back.
{
  const d = new FlowSignalDetector({ windowMs: 1000, minNetBtc: 20 });
  assert.equal(d.push(trade(T0, 20, "B"))?.direction, "UP", "fires at T0");
  // At T0+1100 the first buy has left the 1000 ms window, so this 20 is the net.
  assert.equal(d.push(trade(T0 + 1100, 20, "B"))?.direction, "UP", "fires again past the cooldown");
}

// 4 all four feeds add up; Binance spot is a feed of its own.
{
  const d = new FlowSignalDetector({ windowMs: 500, minNetBtc: 20 });
  d.push(trade(T0, 8, "B", "bybit"));
  d.push(trade(T0 + 1, 7, "B", "binance"));
  d.push(trade(T0 + 2, 3, "B", "okx"));
  const up = d.push(trade(T0 + 3, 2, "B", "binance-spot"));
  assert.equal(up?.direction, "UP", "8 + 7 + 3 + 2 = 20 across the four feeds");
  assert.equal(up.venue, "binance-spot", "the feed of the completing trade");
}
// Binance futures and spot keep separate trade ids: the same id on both feeds
// is two trades, so both count (the relay deduplicates each feed on its own).
{
  const d = new FlowSignalDetector({ windowMs: 500, minNetBtc: 20 });
  d.push({ venue: "binance", id: 12345, price: 60000, tradeTimeMs: T0, size: 11, side: "B" });
  const up = d.push({ venue: "binance-spot", id: 12345, price: 60000, tradeTimeMs: T0 + 1, size: 9, side: "B" });
  assert.equal(up?.direction, "UP", "11 + 9 = 20: the shared id is not a duplicate here");
}
// An unknown venue (a feed added later) is counted, never rejected.
{
  const d = new FlowSignalDetector({ windowMs: 500, minNetBtc: 20 });
  const up = d.push({ venue: "some-new-feed", id: "n1", price: 60000, tradeTimeMs: T0, size: 20, side: "B" });
  assert.equal(up?.direction, "UP", "an unknown venue still counts toward the net");
}

// 5 a trade without size or side is ignored.
{
  const d = new FlowSignalDetector({ windowMs: 500, minNetBtc: 20 });
  assert.equal(d.push({ venue: "bybit", id: "x", price: 60000, tradeTimeMs: T0 }), undefined);
  assert.equal(d.push(trade(T0 + 1, 0, "B")), undefined, "a zero size is not a trade");
  assert.equal(d.push({ venue: "bybit", id: "y", price: 60000, tradeTimeMs: T0 + 2, size: 30 }), undefined, "no side");
  assert.equal(d.stats().trades, 0, "none of them entered the window");
  assert.equal(d.push(trade(T0 + 3, 20, "B"))?.direction, "UP", "a complete trade still fires");
}

// 6 a trade before the window's start is dropped, one inside is kept.
{
  const d = new FlowSignalDetector({ windowMs: 200, minNetBtc: 20 });
  d.push(trade(T0 + 1000, 10, "B"));
  assert.equal(d.push(trade(T0 + 700, 10, "B")), undefined, "300 ms older than the newest: dropped");
  assert.equal(d.stats().lateDrops, 1);
  assert.equal(d.stats().trades, 1, "not counted");
  const up = d.push(trade(T0 + 900, 10, "B"));
  assert.equal(up?.direction, "UP", "100 ms older is inside the window and counts");
}

// 7 the floor and the bound.
{
  assert.throws(() => normalizeFlowParams({ windowMs: 200, minNetBtc: MIN_NET_BTC - 0.01 }), /at least 15/);
  assert.deepEqual(normalizeFlowParams({ windowMs: 200, minNetBtc: MIN_NET_BTC }), { windowMs: 200, minNetBtc: 15 });
  // The fixed observation sets (user 2026-12-05) go down to 10 BTC; the floor
  // a setting may take stays 15 (the research's 40 days turned negative under it).
  assert.equal(OBSERVE_MIN_NET_BTC, 10);
  assert.deepEqual(normalizeFlowParams({ windowMs: 100, minNetBtc: 10 }, OBSERVE_MIN_NET_BTC), { windowMs: 100, minNetBtc: 10 });
  assert.throws(() => normalizeFlowParams({ windowMs: 100, minNetBtc: 9.99 }, OBSERVE_MIN_NET_BTC), /at least 10/);
  assert.throws(() => normalizeFlowParams({ windowMs: 100, minNetBtc: 10 }), /at least 15/, "without the observation floor: 15");
  const ten = new FlowSignalDetector({ windowMs: 100, minNetBtc: 10 }, OBSERVE_MIN_NET_BTC);
  assert.equal(ten.push(trade(T0, 10.5, "B"))?.direction, "UP", "a 10 BTC set fires on 10.5 net");
  assert.throws(() => new FlowSignalDetector({ windowMs: 100, minNetBtc: 10 }), /at least 15/, "a detector refuses 10 unless asked");
  assert.throws(() => normalizeFlowParams({ windowMs: 0, minNetBtc: 20 }), /windowMs/);
  assert.throws(() => normalizeFlowParams({ windowMs: MAX_WINDOW_MS + 1, minNetBtc: 20 }), /windowMs/);
  assert.throws(() => normalizeFlowParams({ windowMs: 200, minNetBtc: NaN }), /minNetBtc/);
}

// 8 the carried net equals a re-sum of the window, over a long random run.
{
  const windowMs = 500;
  const d = new FlowSignalDetector({ windowMs, minNetBtc: 1e9 });   // never fires: only the net matters
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const kept = [];
  for (let i = 0; i < 50_000; i += 1) {
    const ms = T0 + i * 3;
    const size = Number((rand() * 5 + 0.001).toFixed(3));
    const side = rand() < 0.5 ? "B" : "S";
    d.push(trade(ms, size, side));
    kept.push({ ms, signed: side === "B" ? size : -size });
    while (kept.length && kept[0].ms < ms - windowMs) kept.shift();
  }
  const expected = kept.reduce((total, x) => total + x.signed, 0);
  assert.ok(Math.abs(d.stats().netBtc - expected) < 1e-6,
    `carried net ${d.stats().netBtc} vs re-sum ${expected}`);
  assert.equal(d.stats().trades, kept.length, "window size matches");
  assert.equal(d.stats().ringDrops, 0, "a 500 ms window at 333 trades/s never fills the ring");
}

// 9 the hot path allocates nothing per trade.
{
  const d = new FlowSignalDetector({ windowMs: 1000, minNetBtc: 20 });
  for (let i = 0; i < 20_000; i += 1) d.push(trade(T0 + i, 0.5, i % 2 ? "B" : "S"));
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  const started = process.hrtime.bigint();
  for (let i = 0; i < 200_000; i += 1) d.push(trade(T0 + 100_000 + i, 0.5, i % 3 ? "B" : "S"));
  const perTrade = Number(process.hrtime.bigint() - started) / 200_000;
  const grew = process.memoryUsage().heapUsed - before;
  // The `trade()` helper itself allocates an object per call, so only the
  // detector's own retained growth is bounded here.
  assert.ok(grew < 8 << 20, `heap grew ${(grew / 1048576).toFixed(1)} MB over 200k trades`);
  assert.ok(perTrade < 2000, `${perTrade.toFixed(0)} ns a trade`);
  console.log(`  200k trades: ${perTrade.toFixed(0)} ns each, heap +${(grew / 1048576).toFixed(1)} MB`);
}

console.log("flow-signal OK");
