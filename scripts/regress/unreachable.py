"""An engine box the console cannot reach is "unknown", never "stopped"
(review 2026-12-02): its engine may well be trading.

- GET /api/runtime/book says running null, not false;
- the runtime view's state is "unknown", not "stopped";
- health reports the engine's running as null.

Run:  python scripts/regress/unreachable.py
"""
import importlib.util
import sys
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
spec = importlib.util.spec_from_file_location("dashboard_server", SCRIPTS / "system-dashboard-server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class FakeAgent:
    def view(self):
        return {"state": None, "reachable": False, "mismatch": None, "error": "timed out",
                "clockSkewSeconds": None, "ageSeconds": None}

    def process_running(self):
        return None


class Unreachable(unittest.TestCase):
    def setUp(self):
        self.saved = server.agent
        server.agent = lambda: FakeAgent()

    def tearDown(self):
        server.agent = self.saved

    def test_book(self):
        self.assertIsNone(server.runtime_book()["running"], "unknown, not false")

    def test_runtime_state(self):
        view = server._modern_runtime(server.trading_status(include_stats=False))
        self.assertEqual(view["state"], "unknown")
        self.assertIsNone(view["processRunning"])

    def test_feed(self):
        self.assertIsNone(server._lead_feed_view({}, None)["running"])
        self.assertIsNone(server._lead_feed_view({"lead_feed_healthy": True}, None)["healthy"])

    def test_stopped_is_still_stopped(self):
        view = server._modern_runtime({"running": False, "stop_result": {}})
        self.assertEqual(view["state"], "stopped")


class LeadCacheKey(unittest.TestCase):
    """The lead stats cache (review 2026-12-02): "today" moves at Beijing
    midnight even while idle, and new venue results get a new key, not one
    that can reuse a freed object's id()."""

    def test_today_moves_at_midnight(self):
        before = server._lead_cache_key("/api/stats/lead?range=today", "run-1", "today", 0, now=1796140800 - 1)
        after = server._lead_cache_key("/api/stats/lead?range=today", "run-1", "today", 0, now=1796140800 + 1)
        self.assertNotEqual(before, after)
        run_a = server._lead_cache_key("/api/stats/lead?range=run", "run-1", "run", 0, now=1796140800 - 1)
        run_b = server._lead_cache_key("/api/stats/lead?range=run", "run-1", "run", 0, now=1796140800 + 1)
        self.assertEqual(run_a, run_b, "range=run has no day boundary")

    def test_results_version(self):
        a = server._lead_cache_key("/x", "run-1", "run", 1, now=0)
        b = server._lead_cache_key("/x", "run-1", "run", 2, now=0)
        self.assertNotEqual(a, b)


if __name__ == "__main__":
    unittest.main()
