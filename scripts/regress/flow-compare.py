"""The taker-flow comparison (2026-12-04): lead_flow_round journal lines ->
the flow_signals table -> flow_compare().

- a round's rows land in flow_signals, typed, never in the events table;
- a restart that writes the round again replaces its rows;
- rows older than FLOW_KEEP_DAYS go;
- a source takes its FIRST passing signal of a round, judged against the
  round's official winner; a round without a winner is counted apart, never
  as a loss;
- the gates (window, band, ask range, regime, edge) are applied at read time,
  so the same rows answer any setting;
- paper PnL a share at ask + premium with the taker fee; the fill estimate is
  the ask 900 ms later at or under the limit (calibrated on live orders
  2026-12-05; 600 ms rows from before are counted apart), and the filled ones'
  value a share takes the live penalty;
- vs the 2 bp rule: rounds both took, who was earlier, and the win rate of each
  on those same rounds; by net size for the flow sets.

Run:  python scripts/regress/flow-compare.py
"""
import json, sys, tempfile, time, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import dashboard.ledger as ledger_module  # noqa: E402
from dashboard.ledger import FLOW_KEEP_DAYS, Ledger  # noqa: E402

NOW = 1_800_100_000.0
R = 1_800_000_000


def row(source, direction, sec, ask, *, band=1.0, net=None, signals=4, vol=0.5, edge=0.05, after=None, ttm=None):
    return {"source": source, "direction": direction, "trade_time_ms": ttm if ttm is not None else (R + sec) * 1000,
            "received_at": R + sec, "sec_since_open": sec, "venue": "okx", "lead_price": 80000,
            "net_btc": net, "window_trades": 10, "move_bp": 2.1 if source == "lead2bp" else None,
            "ask": ask, "other_ask": round(1 - ask, 2), "band_bp": band, "signals300": signals, "vol300_bp": vol,
            "fair": 0.5, "edge": edge, "ask_after": after, "ask_after_at_ms": None, "ask_after_ms": 900}


def flow_round(k, winner, rows, *, start=None):
    start = start if start is not None else R + 300 * k
    for r in rows:
        r["sec_since_open"] = r["sec_since_open"]
    return {"event": "lead_flow_round", "recv_ts": start + 400, "event_id": f"lead_flow_round:0xm{k}",
            "market_id": f"0xm{k}", "round_id": str(start), "round_start": start, "round_end": start + 300,
            "capped": False, "winner": winner, "rows": rows}


class FlowCompare(unittest.TestCase):
    def ledger(self, records):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        journal = root / "j.jsonl"
        journal.write_text("".join(json.dumps(r) + "\n" for r in records))
        led = Ledger(root / "ledger.sqlite3")
        led.register_run("run1", "live", "0xabc", str(journal), 1)
        while led.ingest("run1", max_bytes=8 << 20, max_records=10000)["pending"]:
            pass
        return led, journal

    def tearDown(self):
        self.tmp.cleanup()

    def test_projection(self):
        led, journal = self.ledger([flow_round(0, "UP", [row("w200n20", "UP", 40, 0.42, net=21.0),
                                                         row("lead2bp", "DOWN", 60, 0.55)])])
        with led._connect() as db:
            got = [tuple(r) for r in db.execute("SELECT source, direction, net_btc, winner FROM flow_signals ORDER BY seq")]
            events = db.execute("SELECT COUNT(*) FROM events WHERE kind='lead_flow_round'").fetchone()[0]
        self.assertEqual(got, [("w200n20", "UP", 21.0, "UP"), ("lead2bp", "DOWN", None, "UP")])
        self.assertEqual(events, 0, "never in the events table")
        # A restart writes the round again with fewer rows: they replace.
        with journal.open("a") as fh:
            again = flow_round(0, "UP", [row("w200n20", "UP", 40, 0.42, net=21.0)])
            again["event_id"] = "lead_flow_round:0xm0:again"
            fh.write(json.dumps(again) + "\n")
        led.ingest("run1")
        with led._connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM flow_signals").fetchone()[0], 1)

    def test_parts(self):
        # 12-05: a round in parts of up to 100 rows. Each part adds its own rows;
        # writing the round again replaces them, and a shorter rewrite drops the rest.
        def part(k, rows, base, parts, winner="UP", suffix=""):
            line = flow_round(0, winner, rows)
            line.update(part=k, parts=parts, seq_base=base, event_id=f"lead_flow_round:0xm0{':' + str(k) if k else ''}{suffix}")
            return line
        first = [row("w200n20", "UP", 40 + i, 0.42, net=21.0) for i in range(100)]
        second = [row("lead2bp", "DOWN", 60, 0.55)]
        led, journal = self.ledger([part(0, first, 0, 2), part(1, second, 100, 2)])
        with led._connect() as db:
            self.assertEqual(tuple(db.execute("SELECT COUNT(*), MIN(seq), MAX(seq) FROM flow_signals").fetchone()), (101, 0, 100))
        out = {s["source"]: s["rounds"] for s in led.flow_compare(since=R - 1, now=NOW)["sources"]}
        self.assertEqual(out, {"w200n20": 1, "lead2bp": 1}, "both parts count as one round")
        # Written again in parts (a restart): same rows, not doubled.
        with journal.open("a") as fh:
            fh.write(json.dumps(part(0, first, 0, 2, suffix=":again")) + "\n")
            fh.write(json.dumps(part(1, second, 100, 2, suffix=":again")) + "\n")
        led.ingest("run1")
        with led._connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM flow_signals").fetchone()[0], 101)
        # Rewritten shorter, in one part: part 0 drops the old part 1's rows.
        with journal.open("a") as fh:
            fh.write(json.dumps(part(0, first[:3], 0, 1, suffix=":short")) + "\n")
        led.ingest("run1")
        with led._connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM flow_signals").fetchone()[0], 3)

    def test_fill_calibration(self):
        # 2026-12-05: the fill estimate is the ask 900 ms later (calibrated on
        # 2930 live first orders); rows sampled at 600 ms before that are left
        # out of it and counted apart. The orders it calls filled win 3 points
        # less a share than it shows (live: filled 46.9%, not filled 59.2%; the
        # rule recovers half of that gap), which moves their value a share by
        # exactly -0.03 (a win and a loss differ by 1).
        new = lambda k, d, ask, after: flow_round(k, "UP", [{**row("w200n20", d, 40, ask, net=21.0, after=after), "ask_after_ms": 900}])
        old = lambda k, d, ask, after: flow_round(k, "UP", [{**row("w200n20", d, 40, ask, net=21.0, after=after), "ask_after_ms": None}])   # before: 600
        led, _ = self.ledger([new(0, "UP", 0.40, 0.42), new(1, "UP", 0.40, 0.50), new(2, "DOWN", 0.40, 0.41),
                              old(3, "UP", 0.40, 0.41), old(4, "UP", 0.40, 0.60)])
        with led._connect() as db:
            self.assertEqual(sorted((r[0] or 0) for r in db.execute("SELECT ask_after_ms FROM flow_signals")), [0, 0, 900, 900, 900])
        s = led.flow_compare(since=R - 1, now=NOW)["sources"][0]
        self.assertEqual(s["rounds"], 5, "the direction is judged on every round, old ones too")
        self.assertEqual(s["fill_known"], 3, "only the 900 ms rows estimate fills")
        self.assertEqual(s["fill_old"], 2, "the 600 ms rows are counted apart")
        self.assertAlmostEqual(s["fill_rate"], 2 / 3, msg="0.42 and 0.41 within the 0.44 limit, 0.50 not")
        fee = 0.07 * 0.44 * 0.56
        raw = ((1 - 0.44 - fee) - (0.44 + fee)) / 2           # round 0 won, round 2 lost
        self.assertAlmostEqual(s["per_share_filled_raw"], raw, places=9)
        self.assertAlmostEqual(s["per_share_filled"], raw - 0.03, places=9, msg="3 points off the filled ones' win rate")
        self.assertAlmostEqual(s["pnl_filled_5"], round((raw - 0.03) * 2 * 5, 4), places=4)
        self.assertEqual(led.flow_compare(since=R - 1, now=NOW)["fill_win_penalty"], 0.03)
        # 2026-12-06: the break-even win rate (mean limit + taker fee a share:
        # buy at that, win 1) and when the 900 ms rows start, so the page can
        # say which rounds the estimated columns cover.
        self.assertAlmostEqual(s["breakeven"], 0.44 + fee, places=9, msg="every round at limit 0.44 here")
        out = led.flow_compare(since=R - 1, now=NOW)
        self.assertEqual(out["fill_since"], R, "round 0 is the first with a 900 ms row")
        # Only old rows: no estimate yet (None, never a 0% fill rate).
        led2, _ = self.ledger([old(0, "UP", 0.40, 0.41)])
        only_old = led2.flow_compare(since=R - 1, now=NOW)["sources"][0]
        self.assertIsNone(only_old["fill_rate"])
        self.assertIsNone(only_old["per_share_filled"])
        self.assertEqual(only_old["fill_old"], 1)

    def test_by_hour_vol(self):
        # 2026-12-05 (user: a way to see wild markets): each round is put in a
        # band by how wild the HOUR BEFORE its open was, known before it opens:
        # the mean vol300_bp of the 2 bp signals in [start - 3600, start). A
        # round with too few of them (under FLOW_HOUR_MIN_SIGNALS) has no band.
        # Every source is cut by the same rounds, so the bands compare sources.
        def at(r, start, sec):     # row() stamps times off R; move them to this round
            return {**r, "received_at": start + sec, "trade_time_ms": (start + sec) * 1000, "sec_since_open": sec}
        def rnd(k, winner, d, vol_before, n_before=20):
            start = R + 7200 * (k + 1)
            # n_before 2 bp signals spread over the hour before the open (the 5-min rounds before it).
            before = flow_round(100 + k, None, [at(row("lead2bp", "UP", 0, 0.40, vol=vol_before), start - 3600, 60 + 150 * i)
                                                for i in range(n_before)], start=start - 3600)
            this = flow_round(k, winner, [at(row("w200n20", d, 0, 0.40, net=21.0), start, 40),
                                          at(row("lead2bp", d, 0, 0.40), start, 41)], start=start)
            return [before, this]
        records = rnd(0, "UP", "UP", 0.5) + rnd(1, "UP", "DOWN", 3.0) + rnd(2, "UP", "UP", 3.2) + rnd(3, "UP", "UP", 1.0, n_before=3)
        led, _ = self.ledger(records)
        out = led.flow_compare(since=R - 1, now=R + 10 ** 6)
        self.assertEqual(out["hour_vol_bands"], [[0, 1.0], [1.0, 2.0], [2.0, 3.0], [3.0, None]])
        flow = {s["source"]: s for s in out["sources"]}["w200n20"]
        bands = {(b["from"], b["to"]): (b["rounds"], b["won"]) for b in flow["by_hour_vol"]}
        self.assertEqual(bands, {(0, 1.0): (1, 1), (3.0, None): (2, 1)},
                         "0.5 calm and right; 3.0 and 3.2 wild, one right; round 3 has too few signals before it")
        lead = {s["source"]: s for s in out["sources"]}["lead2bp"]
        self.assertEqual(sum(b["rounds"] for b in lead["by_hour_vol"]), 3, "the 2 bp rule is banded on the same rounds")
        self.assertEqual(out["hour_vol_unbanded"], 1)

    def test_by_relay_delay(self):
        # 2026-12-07 (user: is the exchange's push queue a measure of a wild
        # market?): each round is put in a band by the median exchange -> Tokyo
        # delay of the relayed 2 bp signals in the 5 minutes before its open
        # (known before it opens). Rounds without enough of them get no band.
        def at(r, start, sec, relay=None):
            out = {**r, "received_at": start + sec, "trade_time_ms": (start + sec) * 1000, "sec_since_open": sec}
            if relay is not None:
                out["relay_recv_ms"] = out["trade_time_ms"] + relay
            return out
        def rnd(k, winner, d, delay, n_before=12):
            start = R + 7200 * (k + 1)
            before = flow_round(100 + k, None, [at(row("lead2bp", "UP", 0, 0.40), start - 300, 10 + 20 * i, relay=delay)
                                                for i in range(n_before)], start=start - 300)
            this = flow_round(k, winner, [at(row("w200n20", d, 0, 0.40, net=21.0), start, 40),
                                          at(row("lead2bp", d, 0, 0.40), start, 41)], start=start)
            return [before, this]
        records = rnd(0, "UP", "UP", 8) + rnd(1, "UP", "DOWN", 300) + rnd(2, "UP", "UP", 120) + rnd(3, "UP", "UP", 8, n_before=2)
        led, _ = self.ledger(records)
        with led._connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM flow_signals WHERE relay_recv_ms IS NOT NULL").fetchone()[0], 38)
        out = led.flow_compare(since=R - 1, now=R + 10 ** 6)
        self.assertEqual(out["relay_delay_bands"], [[0, 20], [20, 100], [100, 250], [250, None]])
        flow = {s["source"]: s for s in out["sources"]}["w200n20"]
        bands = {(b["from"], b["to"]): (b["rounds"], b["won"]) for b in flow["by_relay_delay"]}
        self.assertEqual(bands, {(0, 20): (1, 1), (100, 250): (1, 1), (250, None): (1, 0)},
                         "8 ms calm and right; 120 busy and right; 300 very busy and wrong; round 3 too few")
        self.assertEqual(out["relay_delay_unbanded"], 1)

    def test_bad_rows_are_skipped(self):
        led, _ = self.ledger([flow_round(0, "UP", [row("w200n20", "UP", 40, 0.42),
                                                   {**row("w200n20", "SIDEWAYS", 41, 0.4)},
                                                   {**row("not-a-source", "UP", 42, 0.4)}])])
        with led._connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM flow_signals").fetchone()[0], 1)

    def test_prune(self):
        old = R - FLOW_KEEP_DAYS * 86400 - 600
        led, _ = self.ledger([flow_round(0, "UP", [row("w200n20", "UP", 40, 0.42)], start=old),
                              flow_round(1, "UP", [row("w200n20", "UP", 40, 0.42)], start=R)])
        removed = led._prune_flow_signals(now=R + 1000)
        self.assertEqual(removed, 1, "only the round older than the window")
        with led._connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM flow_signals").fetchone()[0], 1)

    def test_compare(self):
        # Four rounds. The flow set fires first in rounds 0-2; the 2 bp rule in 0, 1 and 3.
        records = [
            # 0: both, flow 100 ms earlier and right; 2 bp wrong.
            flow_round(0, "UP", [row("w200n20", "UP", 40, 0.40, net=22.0, after=0.42, ttm=(R + 40) * 1000),
                                 row("lead2bp", "DOWN", 40.1, 0.60, after=0.62, ttm=(R + 40) * 1000 + 100)]),
            # 1: both, same direction, both right; flow's fill estimate fails (ask ran past the limit).
            flow_round(1, "DOWN", [row("w200n20", "DOWN", 50, 0.30, net=-45.0, after=0.50),
                                   row("lead2bp", "DOWN", 70, 0.35, after=0.36)]),
            # 2: flow only, wrong.
            flow_round(2, "UP", [row("w200n20", "DOWN", 90, 0.50, net=-18.0, after=0.50)]),
            # 3: 2 bp only; its first signal is outside the window (10 s), the second counts.
            flow_round(3, "DOWN", [row("lead2bp", "UP", 10, 0.50), row("lead2bp", "DOWN", 100, 0.45, after=0.45)]),
            # 4: no winner yet: counted apart.
            flow_round(4, None, [row("w200n20", "UP", 40, 0.40, net=30.0)]),
        ]
        led, _ = self.ledger(records)
        out = led.flow_compare(since=R - 1, now=NOW)
        self.assertTrue(out["available"])
        self.assertEqual(out["rounds_unknown"], 1, "the round without a winner is counted apart")
        src = {s["source"]: s for s in out["sources"]}
        flow, lead = src["w200n20"], src["lead2bp"]
        self.assertEqual(flow["rounds"], 3)
        self.assertEqual(flow["won"], 2)
        self.assertEqual(lead["rounds"], 3, "round 3's first signal was outside the window: the second counts")
        self.assertEqual(lead["won"], 2, "rounds 1 and 3")
        # Paper PnL a share: round 0 UP at 0.40+0.04 won, round 1 DOWN at 0.34 won, round 2 at 0.54 lost.
        fee = lambda p: 0.07 * p * (1 - p)
        expected = ((1 - 0.44 - fee(0.44)) + (1 - 0.34 - fee(0.34)) - (0.54 + fee(0.54))) / 3
        self.assertAlmostEqual(flow["per_share"], expected, places=9)
        # Fill estimate: round 1's ask after (0.50) is over the 0.34 limit.
        self.assertEqual(flow["fill_known"], 3)
        self.assertAlmostEqual(flow["fill_rate"], 2 / 3)
        vs = flow["vs_2bp"]
        self.assertEqual((vs["both"], vs["only_this"]), (2, 1))
        # Earlier in both: round 0 by 100 ms, round 1 by 20 s (50 s against 70 s).
        self.assertEqual(vs["earlier"], 2, "the flow set fired first in both shared rounds")
        self.assertEqual(vs["earlier_ms_median"], 20_000, "the upper of the two (100 ms, 20 000 ms)")
        self.assertEqual(vs["same_direction"], 1)
        self.assertEqual(vs["this_win_rate"], 1.0, "on the rounds both took, the flow was right twice")
        self.assertEqual(vs["lead_win_rate"], 0.5, "the 2 bp rule once")
        self.assertEqual(vs["only_this_win_rate"], 0.0)
        nets = {(b["from"], b["to"]): b["rounds"] for b in flow["by_net"]}
        self.assertEqual(nets, {(15, 25): 2, (40, 60): 1}, "by |net|: 22 and 18 under 25, 45 in 40-60")

    def test_gates_apply_at_read_time(self):
        records = [flow_round(0, "UP", [row("w200n20", "UP", 40, 0.70, net=22.0),       # ask over 0.65
                                        row("w200n20", "UP", 60, 0.40, net=21.0, band=5.0),   # outside +-4
                                        row("w200n20", "UP", 80, 0.40, net=20.0, signals=30)]),  # wild
                   ]
        led, _ = self.ledger(records)
        take = lambda **g: {s["source"]: s.get("rounds") for s in led.flow_compare(since=R - 1, now=NOW, gates=g)["sources"]}
        self.assertEqual(take(), {"w200n20": 1}, "defaults: max ask 0.65, so the 60 s signal is the first that passes")
        self.assertEqual(take(openBandBp=4), {"w200n20": 1}, "+-4 skips the 5 bp one; the wild one still passes")
        self.assertEqual(take(openBandBp=4, regimePause=True), {}, "and the pause skips the wild one: nothing left")
        self.assertEqual(take(maxAsk=0.8), {"w200n20": 1})
        first = led.flow_compare(since=R - 1, now=NOW, gates={"maxAsk": 0.8})["sources"][0]
        self.assertEqual(first["ask_median"], 0.70, "with the cap raised, the 40 s signal is the first")


if __name__ == "__main__":
    unittest.main()
