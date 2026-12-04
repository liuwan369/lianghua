"""A new round's market map backfills only the rows that need it (2026-12-04).

Every round the engine's status line names a new market; the ledger records
the alias and backfilled identity into rows projected before it. It read and
re-encoded EVERY event, order and trade row of the run for each new round:
account 2 on 12-03 (173k rows, 17 h) spent 53 s and ~300 MB a round, hit the
console unit's MemoryHigh (400 MB), was throttled to ~0 rows/s and fell hours
behind; the page showed every feed line "23938 秒前" and the box unreachable.

- a row already carrying the round's identity is not rewritten;
- a row projected before the map (condition id only) still gets the slug and
  round, and its market bucket is merged into the slug's;
- the backfill cost does not grow with the run's already-mapped rows: it
  reads identity_pending (rows still missing a slug, round or market id),
  never the run; a row leaves the list once complete;
- a database from before the list fills it once from its incomplete rows.

Run:  python scripts/regress/identity-backfill-scale.py
"""
import json, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import dashboard.ledger as ledger_module  # noqa: E402
from dashboard.ledger import Ledger  # noqa: E402

R0 = 1_800_000_000


def status(at, rounds):
    """A platform_status line whose strategy runtime names these rounds' markets."""
    return {"event": "platform_status", "recv_ts": at, "runtime": {
        "schemaVersion": 1, "engine": "platform", "execution": "strategy", "strategy_id": "binance-lead",
        "status": "running", "mode": "live", "started_at": R0, "markets": [],
        "strategy_runtime": {"strategyId": "binance-lead", "rounds": [{"marketId": f"0xm{r}", "name": f"btc-updown-5m-{r}", "assetId": "btc",
                                         "roundId": str(r)} for r in rounds]}}}


def signal(i, r):
    return {"event": "lead_signal", "event_id": f"lead:{i}", "recv_ts": r + 40 + i * 1e-4, "received_at": r + 40 + i * 1e-4,
            "asset_id": "btc", "venue": "bybit", "line": "direct", "trade_id": i, "direction": "UP", "move_bp": 2.1,
            "price": 100000, "market_id": f"0xm{r}", "round_id": str(r), "outcome": "skipped", "reason": "x"}


def build(tmp, signals_per_round, rounds):
    journal = Path(tmp) / "j.jsonl"
    lines, n = [], 0
    for k in range(rounds):
        r = R0 + 300 * k
        lines.append(status(r - 20, [r]))
        for _ in range(signals_per_round):
            lines.append(signal(n, r)); n += 1
    journal.write_text("".join(json.dumps(x) + "\n" for x in lines))
    led = Ledger(Path(tmp) / "ledger.sqlite3")
    led.register_run("run1", "live", "0xabc", str(journal), 1)
    while led.ingest("run1", max_bytes=8 << 20, max_records=10000)["pending"]:
        pass
    return journal, led


def next_round_cost(tmp, signals_per_round, rounds):
    """Time and rows re-encoded when one more round's map arrives."""
    journal, led = build(tmp, signals_per_round, rounds)
    r = R0 + 300 * rounds
    encoded = 0
    real = ledger_module.json.dumps

    def counting(*a, **k):
        nonlocal encoded
        encoded += 1
        return real(*a, **k)
    with journal.open("a") as fh:
        fh.write(json.dumps(status(r - 20, [r])) + "\n")
    ledger_module.json.dumps = counting
    try:
        t = time.monotonic()
        led.ingest("run1")
        took = time.monotonic() - t
    finally:
        ledger_module.json.dumps = real
    return took, encoded


class Case:
    pass


def main():
    # 1. Cost of one more round does not grow with the run's mapped rows.
    with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
        small_t, small_n = next_round_cost(a, 20, 10)      # 200 mapped signals
        big_t, big_n = next_round_cost(b, 200, 40)         # 8,000 mapped signals
    print(f"one more round: 200 rows -> {small_n} encodes {small_t*1000:.0f} ms; "
          f"8000 rows -> {big_n} encodes {big_t*1000:.0f} ms")
    assert big_n <= small_n + 5, f"re-encodes grow with the run: {small_n} -> {big_n}"
    assert big_n < 50, f"a new round re-encodes the run's rows: {big_n}"
    assert big_t < max(0.05, small_t * 3), f"time grows with the run: {small_t*1000:.0f} -> {big_t*1000:.0f} ms"

    # 2. A row projected before its round's map still gets the slug and round.
    with tempfile.TemporaryDirectory() as tmp:
        journal = Path(tmp) / "j.jsonl"
        r = R0
        early_fill = {"event": "fill", "recv_ts": r + 41, "event_id": "f1", "trade_id": "t1", "order_id": "o1",
                      "market_id": f"0xm{r}", "asset_id": "btc", "side": "UP", "token_id": "1", "shares": 5,
                      "price": 0.6, "trade_status": "CONFIRMED"}
        early_order = {"event": "order", "recv_ts": r + 40, "event_id": "o1", "client_order_id": "c1", "order_id": "o1",
                       "market_id": f"0xm{r}", "asset_id": "btc", "status": "FILLED", "side": "UP", "shares": 5,
                       "price": 0.6}
        lines = [signal(1, r), early_order, early_fill, status(r + 60, [r])]
        journal.write_text("".join(json.dumps(x) + "\n" for x in lines))
        led = Ledger(Path(tmp) / "ledger.sqlite3")
        led.register_run("run1", "live", "0xabc", str(journal), 1)
        led.ingest("run1")
        with led._connect() as db:
            fill = json.loads(db.execute("SELECT payload FROM events WHERE kind='fill'").fetchone()[0])
            order = json.loads(db.execute("SELECT payload FROM order_details").fetchone()[0])
            trade = json.loads(db.execute("SELECT payload FROM trade_details").fetchone()[0])
            markets = [tuple(x) for x in db.execute("SELECT market, round_id, fills FROM markets WHERE run_id='run1'")]
            pending = db.execute("SELECT COUNT(*) FROM identity_pending").fetchone()[0]
        for name, row in (("fill event", fill), ("order", order), ("trade", trade)):
            assert row.get("market") == f"btc-updown-5m-{r}", f"{name} gets the slug: {row}"
            assert row.get("round_id") == str(r), f"{name} gets the round: {row}"
        assert markets == [(f"btc-updown-5m-{r}", str(r), 1)], f"one market bucket, under the slug: {markets}"
        assert pending == 0, f"completed rows leave the list: {pending} left"

    # 3. An older database (no list yet) is listed once, then backfilled.
    with tempfile.TemporaryDirectory() as tmp:
        journal = Path(tmp) / "j.jsonl"
        r = R0
        early_fill = {"event": "fill", "recv_ts": r + 41, "event_id": "f1", "trade_id": "t1", "order_id": "o1",
                      "market_id": f"0xm{r}", "asset_id": "btc", "side": "UP", "token_id": "1", "shares": 5,
                      "price": 0.6, "trade_status": "CONFIRMED"}
        journal.write_text("".join(json.dumps(x) + "\n" for x in (signal(1, r), early_fill)))
        led = Ledger(Path(tmp) / "ledger.sqlite3")
        led.register_run("run1", "live", "0xabc", str(journal), 1)
        led.ingest("run1")
        with led._connect() as db:               # as a database written before the list existed
            db.execute("DELETE FROM identity_pending")
            db.execute("DELETE FROM projection_migrations WHERE name='identity_pending_v1'")
        led = Ledger(Path(tmp) / "ledger.sqlite3")
        with led._connect() as db:
            listed = db.execute("SELECT tbl FROM identity_pending ORDER BY tbl").fetchall()
        # The signal and the fill came before any map: both name only the condition id.
        assert sorted(x[0] for x in listed) == ["events", "events", "trade_details"],             f"the migration lists the signal, the fill and its trade: {[tuple(x) for x in listed]}"
        with journal.open("a") as fh:
            fh.write(json.dumps(status(r + 60, [r])) + "\n")
        led.ingest("run1")
        with led._connect() as db:
            fill = json.loads(db.execute("SELECT payload FROM events WHERE kind='fill'").fetchone()[0])
            left = db.execute("SELECT COUNT(*) FROM identity_pending").fetchone()[0]
        assert fill.get("market") == f"btc-updown-5m-{r}" and fill.get("round_id") == str(r), fill
        assert left == 0, f"{left} left"
    print("identity-backfill-scale OK")


if __name__ == "__main__":
    main()
