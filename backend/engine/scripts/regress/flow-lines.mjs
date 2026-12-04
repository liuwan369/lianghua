// A round's flow rows go to the journal in bounded lines (2026-12-05).
// One line a round reached ~556 KB in a wild round (7 sources x 200 rows):
// over the console's 256 KB read budget, so the ledger stalled on it, and over
// half the journal's 1 MB buffer, whose overflow stops the engine.
//  1  leadFlowRoundLines splits a round into lines of at most FLOW_ROWS_PER_LINE
//     rows, each well under 64 KB, with part / parts / seq_base
//  2  the first line keeps the old event id; a round with no rows is one empty line
//  3  PlatformJournal.fits(bytes) says whether a line fits with room to spare,
//     without failing the journal, so recording can skip a line instead of
//     stopping trading
//
//   node scripts/regress/flow-lines.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FLOW_ROWS_PER_LINE, leadFlowRoundLines } from "../../dist/cli/platform.js";
import { PlatformJournal } from "../../dist/platform/journal.js";

const R = 1_796_400_000;
const row = (source, i) => ({ source, direction: i % 2 ? "UP" : "DOWN", tradeTimeMs: R * 1000 + 123_456 + i,
  receivedAtUnix: R + 123.4567891, secSinceOpen: 123.456, venue: "binance-spot", leadPrice: 92123.45,
  netBtc: -23.456789, windowTrades: 31, moveBp: 2.1234567, ask: 0.45, otherAsk: 0.56, bandBp: -1.23456789,
  signals300: 12, vol300Bp: 0.456789123, fair: 0.61234567, edge: 0.0512345678, askAfter: 0.47,
  askAfterAtMs: R * 1000 + 124_056 });

// 1 + 2 the worst round: every source at its 200-row cap.
{
  const rows = [];
  for (const source of ["lead2bp", "w200n20", "w500n30", "w100n40", "w500n40", "w200n30", "custom"]) {
    for (let i = 0; i < 200; i += 1) rows.push(row(source, i));
  }
  const round = { marketId: "0x" + "a".repeat(64), roundId: String(R), startsAt: R, endsAt: R + 300, rows };
  const lines = leadFlowRoundLines(round, true, "UP");
  assert.equal(lines.length, Math.ceil(1400 / FLOW_ROWS_PER_LINE));
  let total = 0;
  lines.forEach((line, part) => {
    const bytes = JSON.stringify({ ...line.fields, event: "lead_flow_round", recv_ts: R, event_id: line.eventId }).length;
    assert.ok(bytes < 64 * 1024, `line ${part} is ${bytes} bytes`);
    assert.equal(line.fields.part, part);
    assert.equal(line.fields.parts, lines.length);
    assert.equal(line.fields.seq_base, part * FLOW_ROWS_PER_LINE);
    assert.equal(line.fields.winner, "UP");
    assert.equal(line.fields.capped, true);
    total += line.fields.rows.length;
  });
  assert.equal(total, 1400, "every row is written once");
  assert.equal(lines[0].eventId, `lead_flow_round:${round.marketId}`, "part 0 keeps the old id");
  assert.equal(lines[1].eventId, `lead_flow_round:${round.marketId}:1`);
  assert.equal(lines[0].fields.rows[0].source, "lead2bp", "rows keep their order");

  const empty = leadFlowRoundLines({ ...round, rows: [] }, false, null);
  assert.equal(empty.length, 1);
  assert.deepEqual([...empty[0].fields.rows], []);
}

// 3 the journal says when a line would not fit, and stays healthy.
{
  const dir = mkdtempSync(join(tmpdir(), "flow-lines-"));
  let failed = null;
  const journal = new PlatformJournal(join(dir, "j.jsonl"), { onFailure: error => { failed = error; }, maxBufferedBytes: 100_000 });
  assert.equal(journal.fits(40_000), true, "an empty buffer has room");
  assert.equal(journal.fits(60_000), false, "more than half the buffer: no");
  journal.write("filler", { pad: "x".repeat(30_000) });
  assert.equal(journal.fits(40_000), false, "30 KB still buffered + 40 KB is over half");
  assert.equal(failed, null, "asking never fails the journal");
  await journal.close();
  assert.equal(journal.fits(10), false, "a closed journal takes nothing");
  rmSync(dir, { recursive: true, force: true });
}
console.log("flow-lines OK");
