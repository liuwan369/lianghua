"""scheme live's journal lines reach the ledger projection (2026-12-11):
lead_live_order and lead_live_round are known event kinds, their numbers
typed, action/direction/status validated, garbage dropped to None.

Run:  python scripts/regress/live-ledger.py
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from dashboard.ledger import EVENT_KINDS, _projection  # noqa: E402

assert {"lead_live_order", "lead_live_round"} <= EVENT_KINDS
BASE = {"market_id": "0xm", "round_id": "1800000000", "asset_id": "btc", "recv_ts": 1800000060.0}
o = _projection({**BASE, "event": "lead_live_order", "action": "flip", "direction": "DOWN", "status": "FILLED", "n": 2,
                 "limit_price": 0.35, "shares": 10, "filled_shares": 10, "avg_fill_price": 0.31, "f": 0.62, "edge_down": 0.05,
                 "total_ack_latency_ms": 1100, "run_mode": "live", "price_source": "composite"})
assert (o["action"], o["direction"], o["status"], o["n"], o["filled_shares"], o["f"], o["run_mode"], o["price_source"]) == ("flip", "DOWN", "FILLED", 2, 10, 0.62, "live", "composite")
p = _projection({**BASE, "event": "lead_live_order", "status": "PAPER", "run_mode": "record_only"})
assert (p["status"], p["run_mode"]) == ("PAPER", "record_only")
bad = _projection({**BASE, "event": "lead_live_order", "action": "sell", "direction": "up", "status": "WHAT", "f": "0.6", "price_source": "kraken"})
assert bad["action"] is None and bad["direction"] is None and bad["status"] is None and bad["f"] is None and bad["price_source"] is None, bad
r = _projection({**BASE, "event": "lead_live_round", "ticks": 2700, "max_edge": 0.07, "orders": 4, "filled": 3, "flips": 1,
                 "reason": "优势不够", "price_source": "bybit"})
assert (r["ticks"], r["filled"], r["flips"], r["reason"], r["price_source"]) == (2700, 3, 1, "优势不够", "bybit")
print("live-ledger OK")
