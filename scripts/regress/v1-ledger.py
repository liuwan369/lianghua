"""fairMode v1's journal fields reach the ledger projection (2026-12-09).

- a lead_signal / lead_order line with v1 numbers keeps them, typed: numbers,
  v1_side UP/DOWN, v1_same a bool, fair_mode v1;
- a malformed value is dropped to None, never kept as text;
- a line without them (every fairMode off line) projects them as None and
  fair_mode as off.

Run:  python scripts/regress/v1-ledger.py
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from dashboard.ledger import LEAD_V1_NUMBERS, _projection  # noqa: E402

V1 = {"v1_p": 0.8738, "v1_f": 0.7095, "v1_edge": 0.172, "v1_edge_up": 0.172, "v1_edge_down": -0.227,
      "v1_b": 8.696, "v1_target": 100000.0, "v1_mid": 0.51, "v1_d_now": 16.27, "v1_side": "UP", "v1_same": True}
BASE = {"market_id": "0xm", "round_id": "1800000000", "asset_id": "btc", "direction": "UP", "venue": "bybit",
        "line": "direct", "recv_ts": 1800000060.0}

for event in ("lead_signal", "lead_order"):
    got = _projection({**BASE, **V1, "event": event, "fair_mode": "v1"})
    for key, value in V1.items():
        assert got[key] == value, (event, key, got[key])
    if event == "lead_order":
        assert got["fair_mode"] == "v1"
    bad = _projection({**BASE, "event": event, "v1_p": "0.8", "v1_side": "up?", "v1_same": 1, "v1_edge": float("nan"),
                       "fair_mode": "v2"})
    assert bad["v1_p"] is None and bad["v1_side"] is None and bad["v1_same"] is None and bad["v1_edge"] is None, (event, bad)
    off = _projection({**BASE, "event": event})
    assert all(off[key] is None for key in (*LEAD_V1_NUMBERS, "v1_side", "v1_same")), (event, off)
    if event == "lead_order":
        assert bad["fair_mode"] == "off" and off["fair_mode"] == "off"
print("v1-ledger OK")
