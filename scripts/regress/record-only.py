"""Record-only runs (user 2026-12-05 "不下单"): the agent, the console API and the ledger.

Agent (scripts/engine_agent.py, real start path, Popen stubbed):
- a record-only start appends --record-only and keeps every other argument;
  the run params and /state say record_only; a plain start has neither;
- record-only together with start_paused is refused (a paused run judges no
  signal), and nothing is spawned;
- every live precondition still holds (unlock, fresh account check);
- the built engine parses that exact command line as recordOnly.

Console (scripts/system-dashboard-server.py):
- POST /api/runtime/commands {recordOnly: true} reaches the agent as record_only;
- /api/runtime/status says recordOnly from the engine's own run_mode, and
  flags a disagreement with what the agent started (recordOnlyMismatch).

Ledger (scripts/dashboard/ledger.py):
- a status line with run_mode record_only marks the run; an older one stays live;
- a would_order signal is kept with its would-be order, its bucket empty;
- today / 7 d / all count only live runs; "this run" on a record-only run
  shows its signals and no order;
- a ledger from before the column migrates with its rows.

Needs `cd backend/engine && npm run build` first.
Run:  python scripts/regress/record-only.py
"""
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
DIST = SCRIPTS.parent / "backend" / "engine" / "dist"
sys.path.insert(0, str(SCRIPTS))
from dashboard.ledger import Ledger  # noqa: E402

WALLET = "0x" + "ab" * 20


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Child:
    pid = 4343

    def poll(self):
        return None


class AgentStart(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.engine = root / "backend" / "engine"
        (self.engine / "dist" / "cli").mkdir(parents=True)
        (self.engine / "dist" / "cli" / "platform.js").write_text("", encoding="utf-8")
        (self.engine / "results" / "dashboard").mkdir(parents=True)
        s = self.agent = load("engine_agent", "engine_agent.py")
        self.real_status = s.account_config_status
        s.TRADING_ROOT = self.engine
        s.DEPLOYMENT_LOCK_PATH = root / "data" / "deployment.lock"
        s._trading_state_loaded = True
        s._engine_process_present = lambda: False
        s.account_config_status = lambda: {"execution_credentials_ready": True, "account_check_ready": True, "record_only_ready": True,
                                           "settlement_credentials_ready": True, "live_start_ready": True,
                                           "wallet": WALLET}
        s._account_values = lambda: {}
        s._remote_orders_empty_from_fresh_snapshot = lambda: False
        self.spawned = []
        self.popen = s.subprocess.Popen
        s.subprocess.Popen = lambda args, **kw: self.spawned.append(args) or Child()
        self.environ = dict(os.environ)
        os.environ["PM_TRADING_LIVE_UNLOCK"] = "1"
        os.environ.pop("INVOCATION_ID", None)
        store = s.strategy_config_store()
        draft = store.save_draft(store.get()["config"], store.get()["savedRevision"])
        store.activate_draft(draft["expectedRevision"], draft["draftId"])

    def tearDown(self):
        self.agent.subprocess.Popen = self.popen
        os.environ.clear()
        os.environ.update(self.environ)
        self.tmp.cleanup()

    def start(self, **extra):
        return self.agent.strategy_control({"action": "start", "strategy_id": "binance-lead", "revision": 1,
                                            "request_id": str(uuid.uuid4()), **extra})

    def reset(self):
        s = self.agent
        s._trading_process = s._trading_pid = s._trading_log = None

    def test_record_only_start(self):
        status = self.start(record_only=True)
        args = self.spawned[-1]
        self.assertIn("--record-only", args)
        for flag in ("--live", "--strategy", "--asset", "--strategy-config", "--control-file", "--state-file"):
            self.assertIn(flag, args, f"{flag} is still passed")
        self.assertIs(status["record_only"], True)
        self.assertIs(status["params"]["recordOnly"], True)
        control = json.loads(Path(args[args.index("--control-file") + 1]).read_text(encoding="utf-8"))
        self.assertEqual(control, {"paused": False}, "a record-only run judges every signal")
        # The built engine parses this exact command line as record-only.
        self.agent.subprocess.Popen = self.popen
        probe = Path(self.tmp.name) / "probe.mjs"
        probe.write_text("import { pathToFileURL } from 'node:url';\n"
                         f"const dist = {json.dumps(str(DIST))};\n"
                         "const { parsePlatformOptions } = await import(pathToFileURL(`${dist}/cli/platform.js`).href);\n"
                         "console.log(JSON.stringify(parsePlatformOptions(JSON.parse(process.argv[2])).recordOnly));\n",
                         encoding="utf-8")
        done = subprocess.run(["node", str(probe), json.dumps(args[2:])], capture_output=True, text=True,
                              encoding="utf-8", cwd=self.engine, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), True)
        # A plain start has none of it.
        self.agent.subprocess.Popen = lambda args, **kw: self.spawned.append(args) or Child()
        self.reset()
        status = self.start()
        self.assertNotIn("--record-only", self.spawned[-1])
        self.assertIs(status["record_only"], False)
        self.assertIs(status["params"]["recordOnly"], False)

    def test_record_only_and_paused_refused(self):
        with self.assertRaisesRegex(ValueError, "不能同时从暂停开始"):
            self.start(record_only=True, start_paused=True)
        self.assertEqual(self.spawned, [], "nothing is started")

    def report(self, **checks):
        """An account-check report as account-check.ts writes it; every check
        passes unless named."""
        names = ["账户地址", "签名账户", "凭据安全", "链上余额", "网络手续费", "交易授权", "V2 市场授权", "结算凭据"]
        rows = [{"name": name, "ok": checks.get(name, True), **({"informational": True} if name == "V2 市场授权" else {})}
                for name in names]
        ready = all(row["ok"] for row in rows if not row.get("informational"))
        return {"wallet": WALLET, "signer_matches": checks.get("签名账户", True), "compromised": not checks.get("凭据安全", True),
                "approvals_ready": checks.get("交易授权", True), "settlement_credentials_ready": checks.get("结算凭据", True),
                "account_ready": ready, "checks": rows,
                "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}

    def with_report(self, report):
        s = self.agent
        s.account_config_status = self.real_status
        s._account_values = lambda: {"POLYMARKET_WALLET_ADDRESS": WALLET, "POLYMARKET_OWNER_PRIVATE_KEY": "0x" + "1" * 64}
        s._account_report = report
        s._account_report_identity = s._account_identity(s._account_values())
        s._account_startup_check_error = None

    def test_record_only_starts_with_no_money(self):
        # Account 3 (user 2026-12-05): every check passed but 链上余额 ($0.00).
        self.with_report(self.report(**{"链上余额": False}))
        status = self.agent.account_config_status()
        self.assertIs(status["account_check_ready"], False, "a real start is still refused without money")
        self.assertIs(status["record_only_ready"], True, "a record-only run spends nothing")
        with self.assertRaises(PermissionError):
            self.start()
        self.assertEqual(self.spawned, [], "the real start was refused")
        self.start(record_only=True)
        self.assertIn("--record-only", self.spawned[-1], "the record-only run starts")

    def test_record_only_needs_every_other_check(self):
        for failing in ("账户地址", "签名账户", "凭据安全", "网络手续费", "交易授权", "结算凭据"):
            self.with_report(self.report(**{failing: False, "链上余额": False}))
            self.assertIs(self.agent.account_config_status()["record_only_ready"], False, f"{failing} still blocks it")
            with self.assertRaises(PermissionError, msg=failing):
                self.start(record_only=True)
        self.assertEqual(self.spawned, [])
        # A stale report blocks it too.
        old = self.report(**{"链上余额": False})
        old["checked_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 3600))
        self.with_report(old)
        self.assertIs(self.agent.account_config_status()["record_only_ready"], False, "an hour-old check is not fresh")

    def test_live_preconditions_still_hold(self):
        os.environ.pop("PM_TRADING_LIVE_UNLOCK")
        with self.assertRaisesRegex(PermissionError, "实盘解锁"):
            self.start(record_only=True)
        os.environ["PM_TRADING_LIVE_UNLOCK"] = "1"
        self.agent.account_config_status = lambda: {"execution_credentials_ready": True, "account_check_ready": False, "record_only_ready": False,
                                                    "settlement_credentials_ready": True, "live_start_ready": False,
                                                    "wallet": WALLET}
        with self.assertRaises(PermissionError):
            self.start(record_only=True)
        self.assertEqual(self.spawned, [])


class ConsoleApi(unittest.TestCase):
    def setUp(self):
        self.console = load("console_server", "system-dashboard-server.py")

    def runtime(self, run_mode, agent_record_only, running=True):
        stats = {"runtime": {"status": "running", "run_mode": run_mode} if run_mode else {}, "projection": {}}
        return self.console._modern_runtime({"running": running, "record_only": agent_record_only, "stats": stats})

    def test_record_only_status(self):
        self.assertIs(self.runtime("record_only", True)["recordOnly"], True)
        self.assertIs(self.runtime("record_only", True)["recordOnlyMismatch"], False)
        self.assertIs(self.runtime("live", False)["recordOnly"], False)
        self.assertIs(self.runtime(None, True)["recordOnly"], True, "no status line yet: what the agent started")
        self.assertIs(self.runtime("live", True)["recordOnlyMismatch"], True, "agent says record-only, engine says live")
        self.assertIs(self.runtime("record_only", False)["recordOnlyMismatch"], True)
        self.assertIsNone(self.runtime("live", False, running=False)["recordOnly"], "not running: no mode")

    def test_signal_source_status(self):
        # 2026-12-07: the engine's own status line says which signal it places on.
        status = lambda source: self.console._modern_runtime({"running": True, "stats": {
            "runtime": {"status": "running", "run_mode": "live", **({"signal_source": source} if source else {})}, "projection": {}}})
        self.assertEqual(status("flow")["signalSource"], "flow")
        self.assertEqual(status("2bp")["signalSource"], "2bp")
        self.assertIsNone(status(None)["signalSource"], "an older engine: unknown")
        self.assertIsNone(status("x")["signalSource"])

    def test_command_translation(self):
        # The POST handler is a closure inside the server's main; its
        # translation of the browser's camelCase is checked in the source.
        source = (SCRIPTS / "system-dashboard-server.py").read_text(encoding="utf-8")
        block = source[source.index('if path == "/api/runtime/commands":'):]
        block = block[:block.index("strategy_control(translated)")]
        self.assertIn('"record_only": payload.get("recordOnly") is True', block)
        self.assertIn('"start_paused": payload.get("startPaused") is True', block)


class LedgerRuns(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.led = Ledger(self.root / "ledger.sqlite3")

    def tearDown(self):
        # Windows keeps a sqlite file open until its connections are collected.
        import gc
        self.led = None
        gc.collect()
        self.tmp.cleanup()

    def run_journal(self, name, records):
        path = self.root / f"{name}.jsonl"
        path.write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")
        self.led.register_run(name, "live", WALLET, str(path), 1)
        while self.led.ingest(name, max_bytes=8 << 20, max_records=10000)["pending"]:
            pass

    @staticmethod
    def status(at, run_mode=None, signal_source=None):
        runtime = {"schemaVersion": 1, "engine": "platform", "execution": "strategy", "strategy_id": "binance-lead",
                   "status": "running", "mode": "live", "positions": [], "positions_count": 0, "markets": []}
        if run_mode:
            runtime["run_mode"] = run_mode
        if signal_source:
            runtime["signal_source"] = signal_source
        return {"event": "platform_status", "recv_ts": at, "event_id": f"s{at}", "runtime": runtime}

    @staticmethod
    def signal(at, outcome, k, **extra):
        return {"event": "lead_signal", "recv_ts": at, "event_id": f"lead:{k}", "asset_id": "btc", "direction": "UP",
                "price": 92000, "ref_price": 91980, "move_bp": 2.2, "venue": "okx", "line": "tokyo", "trade_id": k,
                "trade_time_ms": at * 1000, "received_at": at, "market_id": "0xm", "round_id": "1",
                "outcome": outcome, "reason": "x", "attempted": False, **extra}

    def test_record_only_run_is_kept_apart(self):
        now = time.time()
        self.run_journal("live1", [self.status(now - 60), self.signal(now - 50, "skipped", 1)])
        self.run_journal("rec1", [self.status(now - 40, "record_only"),
                                  self.signal(now - 30, "would_order", 2, run_mode="record_only", limit_price=0.6,
                                              ask_at_signal=0.57, shares=5, would_order_nth=1, fair=0.66, edge=0.03),
                                  self.signal(now - 20, "skipped", 3, run_mode="record_only")])
        with self.led._connect() as db:
            modes = dict(db.execute("SELECT run_id, run_mode FROM runs").fetchall())
            self.assertEqual(modes, {"live1": "live", "rec1": "record_only"})
            row = db.execute("SELECT outcome, bucket FROM lead_signals WHERE run_id='rec1' ORDER BY received_at").fetchall()
            self.assertEqual([tuple(r) for r in row][0], ("would_order", None), "would_order kept, no skip bucket")
            self.assertEqual(db.execute("SELECT COUNT(*) FROM lead_orders WHERE run_id='rec1'").fetchone()[0], 0,
                             "a record-only run writes no order")
        kept = [e for e in self.led.events("rec1", limit=10, kinds=["lead_signal"])["events"] if e.get("outcome") == "would_order"]
        self.assertEqual(len(kept), 1)
        self.assertEqual((kept[0]["limit_price"], kept[0]["order_shares"], kept[0]["would_order_nth"], kept[0]["edge"],
                          kept[0]["run_mode"]), (0.6, 5, 1, 0.03, "record_only"))
        today = self.led.lead_stats("live1", range="today")
        self.assertEqual(today["funnel"]["signals"], 1, "today counts the live run's signal only")
        from_record = self.led.lead_stats("rec1", range="today")
        self.assertEqual(from_record["funnel"]["signals"], 1, "selected on the record-only run, today is still the live days")
        this_run = self.led.lead_stats("rec1", range="run")
        self.assertEqual(this_run["funnel"]["signals"], 2, "this run: its own signals")
        self.assertEqual(this_run["funnel"]["orders"], 0)

    def test_signal_source(self):
        # 2026-12-07: an account trading on the taker flow. Its orders carry
        # signal_source flow and may sit on venue binance-spot (the trade that
        # completed the flow signal); the funnel counts only the signals of
        # the source that trades (the other source's would-be buys are not orders).
        now = time.time()
        order = {"event": "lead_order", "event_id": "lead_order:binance-lead:0xm:1", "recv_ts": now - 40,
                 "client_order_id": "binance-lead:0xm:1", "market_id": "0xm", "round_id": "1", "round_start": now - 200,
                 "direction": "UP", "token_id": "tok", "status": "FILLED", "venue": "binance-spot", "line": "tokyo",
                 "signal_source": "flow", "net_btc": 41.5, "spot_price": 92060, "limit_price": 0.6, "shares": 5, "filled_shares": 5,
                 "avg_fill_price": 0.6, "stage": "gtc", "trade_time_ms": (now - 60) * 1000, "signal_recv_ms": (now - 60) * 1000 + 100}
        self.run_journal("flow1", [self.status(now - 300, signal_source="flow"),
                                   self.signal(now - 70, "would_order", 11, signal_source="2bp"),
                                   self.signal(now - 69, "would_order", 12, signal_source="2bp"),
                                   self.signal(now - 60, "order_submitted", 13, signal_source="flow", venue="binance-spot",
                                               net_btc=41.5),
                                   self.signal(now - 50, "skipped", 14, signal_source="flow"),
                                   order])
        with self.led._connect() as db:
            rows = [tuple(r) for r in db.execute("SELECT signal_source, outcome FROM lead_signals WHERE run_id='flow1' ORDER BY received_at")]
        self.assertEqual(rows, [("2bp", "would_order"), ("2bp", "would_order"), ("flow", "order_submitted"), ("flow", "skipped")])
        events = {e["trade_id"]: e for e in self.led.events("flow1", limit=10, kinds=["lead_signal"])["events"]}
        self.assertEqual((events[13]["venue"], events[13]["signal_source"], events[13]["net_btc"]), ("binance-spot", "flow", 41.5))
        stats = self.led.lead_stats("flow1", range="run")
        self.assertEqual(stats["funnel"]["signals"], 2, "only the flow signals: the 2 bp would-be buys are not counted")
        self.assertEqual(stats["funnel"]["orders"], 1)
        self.assertEqual([(r["signal_source"], r["venue"], r["orders"]) for r in stats["by_source"]["rows"]],
                         [("flow", "binance-spot", 1)], "the by-source table names the signal source")
        orders = self.led.lead_orders_page("flow1", range="run")["items"]
        self.assertEqual((orders[0]["venue"], orders[0]["signal_source"]), ("binance-spot", "flow"), "a spot-completed flow order keeps its venue")
        self.assertEqual(orders[0]["spot_price"], 92060, "and the spot print (its signal price is the Binance perp's)")
        # The live page's recent signals carry the source and the net, and the
        # flow ones are kept even behind a wall of newer 2 bp signals (a flow
        # run records every 2 bp signal too): newest 20 of each source.
        runtime = self.led.runtime_stats("flow1")["runtime"]
        # The run's placing source, from its status line through the ledger's
        # projection (the console reads it as signalSource; 2026-12-07 it was dropped here).
        self.assertEqual(runtime.get("signal_source"), "flow")
        recent = {item["trade_id"]: item for item in runtime["lead_signals"]}
        self.assertEqual((recent[13]["signal_source"], recent[13]["net_btc"]), ("flow", 41.5))
        flood = [self.signal(now - 40 + i * 0.01, "skipped", 100 + i, signal_source="2bp") for i in range(30)]
        self.run_journal("flood", [self.status(now - 300),
                                   self.signal(now - 60, "order_submitted", 71, signal_source="flow", venue="binance-spot", net_btc=22),
                                   *flood])
        kept = self.led.runtime_stats("flood")["runtime"]["lead_signals"]
        by_src = {}
        for sig in kept:
            by_src.setdefault(sig["signal_source"], []).append(sig["trade_id"])
        self.assertIn(71, by_src.get("flow", []), "the one flow signal survives 30 newer 2 bp ones")
        self.assertEqual(len(by_src.get("2bp", [])), 20, "newest 20 of the 2 bp source")
        self.assertEqual([s["trade_id"] for s in kept], sorted([s["trade_id"] for s in kept], reverse=True), "newest first")
        # The round card: a flow stage on a Binance spot trade keeps its venue and source.
        from dashboard.ledger import _strategy_projection
        stage = {"direction": "UP", "tokenId": "tok", "clientOrderId": "c", "status": "FILLED", "price": 0.6, "shares": 5,
                 "filledShares": 5, "signal": {"venue": "binance-spot", "line": "tokyo", "direction": "UP", "price": 92000,
                                               "refPrice": 92000, "moveBp": 0, "tradeId": 13, "source": "flow", "netBtc": 41.5}}
        view = _strategy_projection({"strategyId": "binance-lead", "rounds": [{"marketId": "0xm", "roundId": "1", "stages": [stage]}]})
        signal = view["rounds"][0]["stages"][0]["signal"]
        self.assertEqual((signal["venue"], signal["source"], signal["netBtc"]), ("binance-spot", "flow", 41.5))
        # A 2 bp run (no signal_source anywhere, the older lines) counts every signal, as before.
        self.run_journal("old1", [self.status(now - 300), self.signal(now - 60, "skipped", 21), self.signal(now - 50, "skipped", 22)])
        self.assertEqual(self.led.lead_stats("old1", range="run")["funnel"]["signals"], 2)
        self.assertIsNone(self.led.runtime_stats("old1")["runtime"].get("signal_source"), "an older engine: unknown")

    def test_old_ledger_migrates(self):
        path = self.root / "old.sqlite3"
        self.led = Ledger(path)
        now = time.time()
        self.run_journal("live1", [self.status(now - 60), self.signal(now - 50, "skipped", 1)])
        db = sqlite3.connect(path)
        try:
            db.execute("ALTER TABLE runs DROP COLUMN run_mode")
            db.commit()
            self.assertNotIn("run_mode", {r[1] for r in db.execute("PRAGMA table_info(runs)")})
        finally:
            db.close()
        again = Ledger(path)
        with again._connect() as db:
            self.assertEqual(db.execute("SELECT run_mode FROM runs WHERE run_id='live1'").fetchone()[0], "live")
            self.assertEqual(db.execute("SELECT COUNT(*) FROM lead_signals").fetchone()[0], 1, "rows kept")


if __name__ == "__main__":
    unittest.main()
