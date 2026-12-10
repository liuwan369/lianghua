// fairMode v1's target fetch (cli/platform.ts fetchLeadTarget), with a fake
// clock-free fetch: real timers, a round starting now so the waits are short.
// - the URL is the page's own (twapEnabled, 60 s lookback, ISO without millis);
// - a round frozen off: no request at all, the market is done;
// - a round the strategy has not registered yet: asked again, then fetched;
// - 429 and a null openPrice are retried; a price counts once two answered
//   replies in a row agree (a 429 between them is fine); it is ingested once,
//   journaled ok with the prices seen, and nothing more is requested;
// - a first value that changes (12-10 01:35: 50527.89, then the official
//   50510.57) is never ingested; the confirmed one is;
// - a price, an empty reply, the price again: the count restarts;
// - one price seen once by second 20: gave_up, not ingested;
// - one request in flight at a time;
// - nothing arrives by second 20: gave_up journaled, no ingest;
// - stopped: no request, no ingest;
// - a journal failure is reported, not an unhandled rejection.
// Run after `npm run build`:  node scripts/regress/fair-v1-fetch.mjs
import assert from "node:assert/strict";
import { fetchLeadTarget, leadTargetUrl } from "../../dist/cli/platform.js";

const url = leadTargetUrl("btc", { startsAt: 1796817000, endsAt: 1796817300 });
assert.equal(url.toString(), "https://polymarket.com/api/crypto/crypto-price?symbol=BTC&eventStartTime=2026-12-09T11%3A50%3A00Z"
  + "&variant=fiveminute&endDate=2026-12-09T11%3A55%3A00Z&twapEnabled=true&twapLookbackSeconds=60");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// A market whose open was `ago` (+ under 1 s: startsAt is whole seconds) seconds ago; `clock` shifts wall time so the
// fetch's own seconds (3 s first try, 1 s retries, 20 s give-up) can be crossed fast.
const harness = ({ ago = 3, replies = [], mode = () => "v1", stopped = () => false, journalThrows = false, delayMs = 0 } = {}) => {
  let shift = 0;
  const start = Math.floor(Date.now() / 1000) - ago;
  const market = { id: "0xm", roundId: String(start), startsAt: start, endsAt: start + 300 };
  const h = { market, calls: 0, inFlight: 0, maxInFlight: 0, ingested: [], journaled: [], failed: [], timers: new Map(), done: new Set(),
    advance: s => { shift += s * 1000; } };
  fetchLeadTarget(market, "btc", {
    now: () => Date.now() + shift,
    fetch: async (_url, init) => {
      assert.ok(init.signal instanceof AbortSignal, "every request can be aborted");
      h.calls += 1; h.inFlight += 1; h.maxInFlight = Math.max(h.maxInFlight, h.inFlight);
      if (delayMs) await sleep(delayMs);
      h.inFlight -= 1;
      const reply = replies[Math.min(h.calls - 1, replies.length - 1)] ?? { status: 200, body: { openPrice: null } };
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 });
    },
    abort: new AbortController().signal, timers: h.timers, done: h.done,
    fairMode: mode, stopped,
    ingest: event => { h.ingested.push(event); return true; },
    journal: fields => { if (journalThrows) throw new Error("disk full"); h.journaled.push(fields); },
    failed: error => h.failed.push(error),
  });
  return h;
};

// Off: nothing requested.
{
  const h = harness({ mode: () => "off" });
  await sleep(100);
  assert.equal(h.calls, 0, "off: no request");
  assert.ok(h.done.has("0xm") && h.timers.size === 0, "off: done, no timer");
}
// 429, null, the price, 429, the price again: confirmed on the fifth request.
const P = 48500.263460402384;
{
  const h = harness({ replies: [{ status: 429 }, { body: { openPrice: null } }, { body: { openPrice: P } }, { status: 429 }, { body: { openPrice: P } }],
    delayMs: 50 });
  await sleep(2400);
  assert.equal(h.calls, 3, `three requests so far, got ${h.calls}`);
  assert.equal(h.ingested.length, 0, "seen once: not yet");
  await sleep(2300);
  assert.equal(h.calls, 5, `five requests, got ${h.calls}`);
  assert.equal(h.maxInFlight, 1, "one request at a time");
  assert.equal(h.ingested.length, 1);
  assert.deepEqual({ ...h.ingested[0], receivedAtUnix: 0 }, { kind: "target", assetId: "btc", marketId: "0xm", roundId: h.market.roundId,
    price: P, receivedAtUnix: 0 });
  assert.equal(h.journaled.length, 1);
  assert.equal(h.journaled[0].outcome, "ok"); assert.equal(h.journaled[0].tries, 5);
  assert.deepEqual(h.journaled[0].prices_seen, [P]);
  await sleep(1200);
  assert.equal(h.calls, 5, "nothing more after the price");
  assert.ok(h.done.has("0xm") && h.timers.size === 0);
}
// 12-10 01:35: a first value that is not final, then the official one twice.
{
  const h = harness({ ago: 2, replies: [{ body: { openPrice: 50527.88764274014 } }, { body: { openPrice: 50510.565840216776 } }] });
  await sleep(4000);
  assert.equal(h.ingested.length, 1);
  assert.equal(h.ingested[0].price, 50510.565840216776, "the changed first value is never used");
  assert.deepEqual(h.journaled[0].prices_seen, [50527.88764274014, 50510.565840216776]);
  assert.equal(h.journaled[0].tries, 3);
}
// The price, an empty reply, the price: the empty one restarts the count.
{
  const h = harness({ ago: 2, replies: [{ body: { openPrice: P } }, { body: { openPrice: null } }, { body: { openPrice: P } }] });
  await sleep(3000);
  assert.equal(h.calls, 3); assert.equal(h.ingested.length, 0, "not confirmed across an empty reply");
  await sleep(1200);
  assert.equal(h.ingested.length, 1, "confirmed by the fourth");
}
// Not registered yet: no request until the round is known.
{
  let known = false;
  const h = harness({ mode: () => known ? "v1" : undefined, replies: [{ body: { openPrice: 100000 } }] });
  await sleep(300);
  assert.equal(h.calls, 0, "unregistered: no request");
  assert.ok(!h.done.has("0xm") && h.timers.size === 1, "unregistered: asked again");
  known = true;
  await sleep(2200);
  assert.equal(h.calls, 2, "registered: fetched, then confirmed");
  assert.equal(h.ingested.length, 1);
}
// Seen once, then only 429s to second 20: gave up, never ingested.
{
  const h = harness({ ago: 18, replies: [{ body: { openPrice: P } }, { status: 429 }] });
  await sleep(200);
  h.advance(3);
  await sleep(1200);
  assert.equal(h.ingested.length, 0, "one reply is not enough");
  assert.equal(h.journaled[0].outcome, "gave_up"); assert.equal(h.journaled[0].unconfirmed, P);
}
// Never arrives: past second 20 gives up, journaled, no ingest.
{
  const h = harness({ ago: 18 });
  await sleep(200);
  assert.ok(h.calls >= 1);
  h.advance(3);                                  // now 21 s after the open
  await sleep(1200);
  assert.equal(h.ingested.length, 0);
  assert.equal(h.journaled.length, 1); assert.equal(h.journaled[0].outcome, "gave_up");
  assert.ok(h.done.has("0xm") && h.timers.size === 0);
  // Called again for the same market (rediscovery): nothing.
}
// Too late to start at all: no timer.
{
  const h = harness({ ago: 25 });
  assert.equal(h.timers.size, 0, "after second 20: never scheduled");
}
// Stopped: no request.
{
  const h = harness({ stopped: () => true });
  await sleep(100);
  assert.equal(h.calls, 0); assert.equal(h.ingested.length, 0);
}
// Journal failure: reported, not thrown out of a timer.
{
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  const h = harness({ ago: 4, replies: [{ body: { openPrice: 100000 } }], journalThrows: true });
  await sleep(1400);
  process.off("unhandledRejection", onUnhandled);
  assert.equal(unhandled, 0, "no unhandled rejection");
  assert.equal(h.failed.length, 1, "the failure is reported");
  assert.ok(h.done.has("0xm") && h.timers.size === 0);
}
console.log("fair-v1-fetch OK");
