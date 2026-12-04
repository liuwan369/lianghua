// A round's flow rows wait for the official result (Gamma), then are written
// with it (2026-12-04). Every signal in a round is judged against it, traded
// or not, so the comparison never needs an order to know who won.
//  1  gammaWinner reads outcomePrices "1"/"0" against outcomes, only when closed
//  2  the queue writes a round once its winner is known, with that winner
//  3  an unresolved round is asked again later, not hammered
//  4  after GIVE_UP_MS it is written without a winner (null), not dropped
//  5  a lookup that throws is retried; one request at a time
//  6  flush() writes every waiting round without a winner (shutdown)
//
//   node scripts/regress/flow-results.mjs
import assert from "node:assert/strict";
import { FlowResultQueue, gammaWinner } from "../../dist/live/feeds/flow-shadow.js";

// 1 the winner parser, on Gamma's real shape.
{
  const row = (prices, closed = true, outcomes = '["Up", "Down"]') => ({ closed, outcomes, outcomePrices: prices });
  assert.equal(gammaWinner(row('["1", "0"]')), "UP");
  assert.equal(gammaWinner(row('["0", "1"]')), "DOWN");
  assert.equal(gammaWinner(row('["0.9995", "0.0005"]', false)), undefined, "not closed: still trading");
  assert.equal(gammaWinner(row('["0.9995", "0.0005"]')), undefined, "closed but not a clean 1/0");
  assert.equal(gammaWinner(row('["1", "1"]')), undefined, "two winners is not a result");
  assert.equal(gammaWinner(row('["1", "0"]', true, '["Down", "Up"]')), "DOWN", "outcomes in the other order");
  assert.equal(gammaWinner(row(["1", "0"], true, ["Up", "Down"])), "UP", "arrays as well as JSON strings");
  assert.equal(gammaWinner(row("not json")), undefined);
  assert.equal(gammaWinner(undefined), undefined, "not found yet");
}

const round = (id) => ({ marketId: id, roundId: "1", startsAt: 0, endsAt: 300, rows: [{ source: "w200n20" }], capped: false });
const settle = () => new Promise(r => setImmediate(r));

// 2 + 3 written once resolved, with its winner; asked again only after ASK_EVERY_MS.
{
  const answers = { a: undefined };
  const asked = [];
  const written = [];
  const q = new FlowResultQueue(async id => { asked.push(id); return answers[id]; }, (r, w) => written.push([r.marketId, w]));
  q.add(round("a"), 0);
  q.poll(0); await settle();
  assert.deepEqual(asked, ["a"]);
  assert.deepEqual(written, [], "not resolved: held");
  q.poll(1000); await settle();
  assert.deepEqual(asked, ["a"], "not asked again within ASK_EVERY_MS");
  answers.a = { closed: true, outcomes: '["Up", "Down"]', outcomePrices: '["0", "1"]' };
  q.poll(FlowResultQueue.ASK_EVERY_MS); await settle();
  assert.deepEqual(written, [["a", "DOWN"]], "written with its winner");
  assert.equal(q.size, 0, "and leaves the queue");
}

// 4 given up after GIVE_UP_MS: written without a winner.
{
  const written = [];
  const q = new FlowResultQueue(async () => undefined, (r, w) => written.push([r.marketId, w]));
  q.add(round("b"), 0);
  q.poll(0); await settle();
  q.poll(FlowResultQueue.GIVE_UP_MS); await settle();
  assert.deepEqual(written, [["b", null]], "unknown is written as null, never dropped and never a loss");
}

// 5 a throwing lookup is retried; never two requests at once.
{
  let calls = 0, inFlight = 0, most = 0;
  let resolveIt;
  const written = [];
  const q = new FlowResultQueue(id => {
    calls += 1; inFlight += 1; most = Math.max(most, inFlight);
    if (calls === 1) return Promise.reject(new Error("timeout")).finally(() => { inFlight -= 1; });
    return new Promise(r => { resolveIt = () => { inFlight -= 1; r({ closed: true, outcomes: '["Up","Down"]', outcomePrices: '["1","0"]' }); }; });
  }, (r, w) => written.push([r.marketId, w]));
  q.add(round("c"), 0);
  q.add(round("d"), 0);
  q.poll(0); await settle(); await settle();
  assert.deepEqual(written, [], "the failure is not a result");
  // The oldest due round goes first: c, whose first ask failed, is retried.
  q.poll(FlowResultQueue.ASK_EVERY_MS);
  q.poll(FlowResultQueue.ASK_EVERY_MS);         // busy: no second request
  q.poll(FlowResultQueue.ASK_EVERY_MS);
  assert.equal(most, 1, "one request in flight at a time");
  resolveIt(); await settle(); await settle();
  assert.deepEqual(written, [["c", "UP"]], "the failed lookup was retried and resolved");
  assert.equal(q.size, 1, "d still waits its turn");
}

// 6 shutdown writes everything still waiting, without a winner.
{
  const written = [];
  const q = new FlowResultQueue(async () => undefined, (r, w) => written.push([r.marketId, w]));
  q.add(round("e"), 0);
  q.add(round("f"), 0);
  q.flush();
  assert.deepEqual(written, [["e", null], ["f", null]]);
  assert.equal(q.size, 0);
}
console.log("flow-results OK");
