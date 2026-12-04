"""A run keeps its newest SIGNAL_EVENTS_KEPT lead_signal events (2026-12-04).

Signals were 94% of the console ledgers (account 1: 1.2 GB of 2 GB, more than
pm-ire's memory) and only the newest 20 of a run are read. Pruning the older
ones must change nothing the console shows:
- the newest SIGNAL_EVENTS_KEPT signal events stay, older ones go;
- lead_signals (the statistics' signal table) keeps every signal, so the
  funnel and skip buckets of /api/stats/lead are the same before and after;
- the live page's 20 newest signals are the same;
- non-signal events are untouched; a later ingest adds new signals normally;
- at most once a minute.

Run:  python scripts/regress/signal-prune.py
"""
import json, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import dashboard.ledger as ledger_module  # noqa: E402
from dashboard.ledger import Ledger  # noqa: E402

R0 = 1_800_000_000
KEPT = 50
ledger_module.SIGNAL_EVENTS_KEPT = KEPT


def signal(i):
    r = R0 + 300 * (i // 100)
    reason = "信号离开盘前 60 秒均价 落后 9.0 bp，超出 ±4 bp，等下一个信号" if i % 3 else "卖价 0.80 高于上限 0.65，等下一个信号"
    return {"event": "lead_signal", "event_id": f"lead:{i}", "recv_ts": r + 40 + i * 0.01, "received_at": r + 40 + i * 0.01,
            "asset_id": "btc", "venue": "bybit", "line": "direct", "trade_id": i, "direction": "UP", "move_bp": 2.1,
            "price": 100000, "market_id": f"0xm{r}", "round_id": str(r), "outcome": "skipped", "reason": reason}


def error(i):
    return {"event": "platform_error", "recv_ts": R0 + i, "phase": "event", "code": "market_feed_unhealthy",
            "message": f"market_feed_unhealthy:{i}"}


def main():
    with tempfile.TemporaryDirectory() as tmp:
        journal = Path(tmp) / "j.jsonl"
        lines = []
        for i in range(400):
            lines.append(signal(i))
            if i % 40 == 0:
                lines.append(error(i))
        journal.write_text("".join(json.dumps(x) + "\n" for x in lines))
        led = Ledger(Path(tmp) / "ledger.sqlite3")
        led.register_run("run1", "live", "0xabc", str(journal), 1)
        while led.ingest("run1", max_bytes=8 << 20, max_records=10000)["pending"]:
            pass
        now = R0 + 400 * 300
        before_stats = led.lead_stats("run1", range="all", now=now)
        before_recent = [e["trade_id"] for e in led.events("run1", limit=20, kinds=["lead_signal"])["events"]]
        before_other = [e["id"] for e in led.events("run1", limit=200)["events"]]

        removed = led._prune_signal_events(now=1000.0)
        assert removed == 400 - KEPT, f"removed {removed}"
        assert led._prune_signal_events(now=1030.0) == 0, "not again within a minute"
        with led._connect() as db:
            kept = [r[0] for r in db.execute("SELECT json_extract(payload,'$.trade_id') FROM events "
                                             "WHERE kind='lead_signal' ORDER BY id")]
            table = db.execute("SELECT COUNT(*) FROM lead_signals").fetchone()[0]
        assert kept == list(range(400 - KEPT, 400)), f"the newest {KEPT} stay: {kept[:3]}..{kept[-3:]}"
        assert table == 400, f"lead_signals keeps every signal: {table}"

        after_stats = led.lead_stats("run1", range="all", now=now)
        for key in ("funnel", "skips"):
            assert after_stats[key] == before_stats[key], f"{key} changed: {before_stats[key]} -> {after_stats[key]}"
        assert [e["trade_id"] for e in led.events("run1", limit=20, kinds=["lead_signal"])["events"]] == before_recent
        assert [e["id"] for e in led.events("run1", limit=200)["events"]] == before_other, "other events untouched"

        with journal.open("a") as fh:
            fh.write(json.dumps(signal(400)) + "\n")
        led.ingest("run1")
        newest = led.events("run1", limit=1, kinds=["lead_signal"])["events"][0]["trade_id"]
        assert newest == 400, f"a new signal is added: {newest}"
        with led._connect() as db:
            assert db.execute("SELECT COUNT(*) FROM lead_signals").fetchone()[0] == 401
        assert led._prune_signal_events(now=1100.0) == 1, "the next minute trims to the newest again"
    print("signal-prune OK")


if __name__ == "__main__":
    main()
