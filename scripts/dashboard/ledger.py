"""Bounded journal analytics. Never call ingestion from a trading/request loop.

Journal PnL is engine settlement PnL (payout - cost - fees), not wallet cash
reconciliation. Missing order identifiers prevent reliable order lifecycle metrics.
"""
from __future__ import annotations

import bisect
import hashlib
from collections import OrderedDict
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import math
import os
import re
from pathlib import Path
import sqlite3
import threading
import time


SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
 run_id TEXT PRIMARY KEY, mode TEXT NOT NULL, account_id TEXT, path TEXT NOT NULL,
 config_revision INTEGER, created_at REAL NOT NULL, source_identity TEXT,
 byte_offset INTEGER NOT NULL DEFAULT 0, prefix_length INTEGER NOT NULL DEFAULT 0,
 prefix_hash TEXT, tail_hash TEXT, source_error TEXT,
 record_count INTEGER NOT NULL DEFAULT 0, invalid_records INTEGER NOT NULL DEFAULT 0,
 duplicate_records INTEGER NOT NULL DEFAULT 0, event_count INTEGER NOT NULL DEFAULT 0,
 fill_count INTEGER NOT NULL DEFAULT 0, fill_notional REAL NOT NULL DEFAULT 0,
 missing_notional INTEGER NOT NULL DEFAULT 0, known_fees REAL NOT NULL DEFAULT 0,
 missing_fees INTEGER NOT NULL DEFAULT 0, settled_markets INTEGER NOT NULL DEFAULT 0,
 known_settled_pnl REAL NOT NULL DEFAULT 0, missing_pnl INTEGER NOT NULL DEFAULT 0,
 run_mode TEXT NOT NULL DEFAULT 'live'
);
CREATE TABLE IF NOT EXISTS events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(run_id),
 byte_offset INTEGER NOT NULL, kind TEXT NOT NULL, stable_id TEXT, asset_id TEXT NOT NULL DEFAULT 'btc', payload TEXT NOT NULL,
 UNIQUE(run_id, byte_offset)
);
CREATE UNIQUE INDEX IF NOT EXISTS stable_event ON events(run_id, kind, stable_id)
 WHERE stable_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_page ON events(run_id, id);
CREATE INDEX IF NOT EXISTS order_event_page ON events(run_id, kind, id);
CREATE TABLE IF NOT EXISTS markets (
 run_id TEXT NOT NULL REFERENCES runs(run_id), market TEXT NOT NULL, asset_id TEXT NOT NULL DEFAULT 'btc', round_id TEXT,
 fills INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(run_id, market)
);
CREATE TABLE IF NOT EXISTS kind_counts (
 run_id TEXT NOT NULL REFERENCES runs(run_id), kind TEXT NOT NULL, count INTEGER NOT NULL,
 PRIMARY KEY(run_id,kind)
);
CREATE TABLE IF NOT EXISTS market_details (
 run_id TEXT NOT NULL REFERENCES runs(run_id), market TEXT NOT NULL, asset_id TEXT NOT NULL DEFAULT 'btc', round_id TEXT,
 turnover REAL NOT NULL DEFAULT 0, pnl REAL, status TEXT NOT NULL DEFAULT '运行中',
 last_time REAL NOT NULL DEFAULT 0, PRIMARY KEY(run_id,market)
);
CREATE INDEX IF NOT EXISTS latest_markets ON market_details(run_id,last_time DESC);
CREATE TABLE IF NOT EXISTS latency_samples (
 run_id TEXT NOT NULL REFERENCES runs(run_id), metric TEXT NOT NULL,
 byte_offset INTEGER NOT NULL, time REAL NOT NULL, duration_ms REAL NOT NULL,
 PRIMARY KEY(run_id,byte_offset)
);
CREATE INDEX IF NOT EXISTS latency_recent ON latency_samples(run_id,metric,time DESC);
CREATE TABLE IF NOT EXISTS platform_runtime (
 run_id TEXT PRIMARY KEY REFERENCES runs(run_id), source_at REAL NOT NULL, payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS order_details (
 run_id TEXT NOT NULL REFERENCES runs(run_id), client_order_id TEXT NOT NULL, asset_id TEXT NOT NULL DEFAULT 'btc',
 accepted INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0,
 updated_at REAL NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(run_id,client_order_id)
);
CREATE TABLE IF NOT EXISTS trade_details (
 run_id TEXT NOT NULL REFERENCES runs(run_id), trade_id TEXT NOT NULL, order_id TEXT NOT NULL, asset_id TEXT NOT NULL DEFAULT 'btc',
 payload TEXT NOT NULL, PRIMARY KEY(run_id,trade_id,order_id)
);
CREATE TABLE IF NOT EXISTS market_aliases (
 run_id TEXT NOT NULL, market_id TEXT NOT NULL, market TEXT NOT NULL, asset_id TEXT NOT NULL DEFAULT 'btc', round_id TEXT,
 PRIMARY KEY(run_id,market_id)
);
CREATE INDEX IF NOT EXISTS market_alias_slug ON market_aliases(run_id,market);
CREATE TABLE IF NOT EXISTS settlement_details (
 run_id TEXT NOT NULL, market TEXT NOT NULL, market_id TEXT, asset_id TEXT NOT NULL DEFAULT 'btc', round_id TEXT,
 source_at REAL NOT NULL, verified INTEGER NOT NULL DEFAULT 0, pnl REAL, payload TEXT NOT NULL,
 PRIMARY KEY(run_id,market)
);
CREATE INDEX IF NOT EXISTS settlement_period ON settlement_details(run_id,source_at);
CREATE INDEX IF NOT EXISTS order_identity_history ON events(
 run_id,json_extract(payload,'$.client_order_id'),id DESC) WHERE kind='order';
CREATE INDEX IF NOT EXISTS order_market_history ON events(
 run_id,json_extract(payload,'$.market'),id DESC) WHERE kind='order';
CREATE INDEX IF NOT EXISTS fill_order_history ON events(
 run_id,json_extract(payload,'$.order_id'),id) WHERE kind='fill';
CREATE INDEX IF NOT EXISTS trade_market ON trade_details(run_id,json_extract(payload,'$.market'));
CREATE INDEX IF NOT EXISTS trade_economic_id ON trade_details(run_id,json_extract(payload,'$.trade_id'),json_extract(payload,'$.order_id'));
CREATE INDEX IF NOT EXISTS order_economic_id ON order_details(run_id,json_extract(payload,'$.client_order_id'));
CREATE TABLE IF NOT EXISTS projection_migrations (name TEXT PRIMARY KEY);
-- lead_flow_round (cli/platform.ts leadFlowRoundFields): every taker-flow and
-- 2 bp signal of a round, one row each, typed so the comparison page is one
-- query. Its own table, never the events table: a signal a row there grew the
-- ledgers past pm-ire's memory (12-04). Rows older than FLOW_KEEP_DAYS go
-- (_prune_flow_signals); the journal on the box keeps them all.
CREATE TABLE IF NOT EXISTS flow_signals (
 run_id TEXT NOT NULL, market_id TEXT NOT NULL, round_id TEXT, round_start REAL NOT NULL,
 seq INTEGER NOT NULL, source TEXT NOT NULL, direction TEXT NOT NULL,
 trade_time_ms REAL, received_at REAL, sec_since_open REAL, venue TEXT,
 net_btc REAL, window_trades INTEGER, move_bp REAL, ask REAL, other_ask REAL, band_bp REAL,
 signals300 REAL, vol300_bp REAL, fair REAL, edge REAL, ask_after REAL, capped INTEGER NOT NULL DEFAULT 0,
 winner TEXT,
 ask_after_ms REAL,
 relay_recv_ms REAL,
 PRIMARY KEY(run_id, market_id, seq)
);
CREATE INDEX IF NOT EXISTS flow_signal_time ON flow_signals(round_start);
-- Rows written before their market's runtime map (no slug, round or market
-- id): the only rows a new map can backfill. A row that has all three never
-- enters; a backfill that completes one removes it.
CREATE TABLE IF NOT EXISTS identity_pending (
 run_id TEXT NOT NULL, tbl TEXT NOT NULL, rowkey INTEGER NOT NULL,
 market_id TEXT, market TEXT, round_id TEXT,
 PRIMARY KEY(run_id, tbl, rowkey)
);
CREATE TABLE IF NOT EXISTS lead_orders (
 run_id TEXT NOT NULL REFERENCES runs(run_id), client_order_id TEXT NOT NULL,
 market_id TEXT, round_start REAL, recv_ts REAL NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(run_id,client_order_id)
);
CREATE INDEX IF NOT EXISTS lead_order_round ON lead_orders(run_id,round_start);
-- lead_exit_shadow (cli/platform.ts leadExitShadowFields): per held round, the
-- first reverse signal after the fill and the exit sell (exitOnReverse).
CREATE TABLE IF NOT EXISTS lead_exit_shadows (
 run_id TEXT NOT NULL REFERENCES runs(run_id), market_id TEXT NOT NULL,
 round_start REAL, recv_ts REAL NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(run_id,market_id)
);
-- lead_retry_shadow (cli/platform.ts leadRetryShadowFields): per round, the
-- signal a retry after a miss would have taken with retries off or used up
-- (before 2026-11-30: the reverse-only retry's judged signal).
CREATE TABLE IF NOT EXISTS lead_retry_shadows (
 run_id TEXT NOT NULL REFERENCES runs(run_id), market_id TEXT NOT NULL,
 round_start REAL, recv_ts REAL NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(run_id,market_id)
);
CREATE INDEX IF NOT EXISTS settlement_market_id ON settlement_details(market_id);
CREATE TABLE IF NOT EXISTS lead_signals (
 run_id TEXT NOT NULL REFERENCES runs(run_id), byte_offset INTEGER NOT NULL, received_at REAL NOT NULL,
 outcome TEXT, bucket TEXT, signal_source TEXT,
 PRIMARY KEY(run_id,byte_offset)
);
CREATE INDEX IF NOT EXISTS lead_signal_time ON lead_signals(run_id,received_at);
CREATE TABLE IF NOT EXISTS data_version (id INTEGER PRIMARY KEY CHECK (id=1), version INTEGER NOT NULL);
INSERT OR IGNORE INTO data_version VALUES(1, 0);
"""
# platform_status is read by ingest but never stored as an event: only its
# latest runtime matters (platform_runtime). 34,609 status rows were 38 MB of
# the events table after 17 h (2026-11-14).
EVENT_KINDS = frozenset({"quote", "fill", "taker", "cancel", "resolved", "reset", "stopped", "unresolved", "error",
                         "order", "settlement", "lead_signal", "lead_order", "lead_exit_shadow", "lead_retry_shadow"})
# A round's flow rows (cli/platform.ts leadFlowRoundFields): projected into
# flow_signals, never into the events table.
FLOW_SOURCES_RE = re.compile(r"(lead2bp|w\d{2,4}n\d{2,4}|custom)\Z")
# The flow comparison's fill estimate, calibrated 2026-12-05 on 2930 live first
# orders replayed on the London recording (E:/pm-backup/live/day-1205/calib.py):
# "the ask is still within the limit 900 ms after the signal" gave 50% against
# live's 53% (600 ms gave 70%). Live, the orders that filled won 46.9% and those
# that did not would have won 59.2%; the rule's filled ones win 49.6% against
# 55.6%, half that gap, so its filled ones are taken to win 3 points less.
FLOW_FILL_DELAY_MS = 900
# How wild the hour before a round was (user 2026-12-05, to see whether wild
# markets lose): the mean vol300_bp (1 s return std over 300 s, bp) of the 2 bp
# signals in [open - 3600, open), known before the round opens. Fewer than
# FLOW_HOUR_MIN_SIGNALS of them and the round gets no band. Bands in bp a second;
# the live pause line is 0.89, 11-16..12-02 days ran ~1, 12-03..05 2~3.
FLOW_HOUR_VOL_BANDS = ((0, 1.0), (1.0, 2.0), (2.0, 3.0), (3.0, None))
FLOW_HOUR_MIN_SIGNALS = 10
# How busy the exchanges were before a round (user 2026-12-07, a third candidate
# measure of a wild market): the median exchange -> Tokyo push delay (ms) of the
# relayed 2 bp signals in the 5 minutes before its open. Measured from Tokyo
# 12-06/07: calm 4~13 ms, busy Binance 150 ms median and 600 at the 90th.
FLOW_RELAY_DELAY_BANDS = ((0, 20), (20, 100), (100, 250), (250, None))
FLOW_RELAY_MIN_SIGNALS = 10
FLOW_FILL_WIN_PENALTY = 0.03
FLOW_KEEP_DAYS = 7
# lead_signal (cli/platform.ts leadJournalFields): what the strategy did with one lead signal.
# would_order (2026-12-05): a record-only run's signal that passed every rule
# (it would have placed this order; nothing was sent).
LEAD_OUTCOMES = frozenset({"order_submitted", "skipped", "no_round", "stopping", "would_order"})
# contracts.ts LEAD_VENUES / LeadLine.
LEAD_VENUES = ("bybit", "binance", "okx")
# Feeds the relay carries for the taker-flow sum only (contracts.ts
# LEAD_VENUES minus LEAD_SIGNAL_VENUES): shown with the lines, never a 2 bp venue.
FLOW_ONLY_VENUES = ("binance-spot",)
LEAD_LINES = ("direct", "tokyo")
# lead_order (cli/platform.ts leadOrderFields): one record per order.
# binance-lead LeadRetryShadow.skip: "off" / "limit" (retry after a miss);
# the reverse-only retry before 2026-11-30 also wrote too_far / past_line / gate.
RETRY_SKIPS = frozenset({"off", "limit", "too_far", "past_line", "gate"})
# Why an older engine's exit on the first reverse signal did not sell (removed 2026-11-30).
EXIT_SKIPS = frozenset({"off", "paused", "halted", "market_blocked", "buy_working", "no_bid", "no_rules", "below_min_size",
                        "too_late", "restart"})
LEAD_ORDER_STATUSES = frozenset({"CREATED", "SUBMITTING", "OPEN", "PARTIAL", "FILLED", "CANCELLED", "REJECTED",
                                 "UNKNOWN", "ABANDONED"})
LEAD_ORDER_TEXT = ("client_order_id", "order_id", "market_id", "round_id", "token_id", "venue_status", "error",
                   "open_line", "parent_client_order_id")
LEAD_ORDER_NUMBERS = ("round_start", "relay_recv_ms", "trade_time_ms", "signal_recv_ms", "move_bp", "signal_price",
                      "open_value", "band_bp", "sec_since_open", "ask_at_signal", "limit_price", "shares",
                      "filled_shares", "avg_fill_price", "fee_usd", "decision_ms", "post_sent_ms", "ack_ms",
                      "ask_gone_ms", "ask_gone_venue_ms", "t_signal_ms", "t_decide_ms", "t_post_ms", "t_ack_ms",
                      "t_total_ms", "ask_gone_after_trade_ms", "late_by_ms", "rest_shadow_fill_ms",
                      "taker_shares", "maker_shares", "signals300", "vol300_bp",
                      # Size by edge (cli/platform.ts leadOrderFields) and the exit sell (leadExitOrderFields).
                      "fair", "edge", "edge_shares", "bid_at_signal", "proceeds_usd")
LATENCY_METRICS = frozenset({
    "durable_commit", "order_sign", "trigger_to_http_post", "decision_to_http_post",
    "order_submit_roundtrip", "order_http_ack", "reaction", "authenticated_trade_report", "cancel_http_ack",
    "order_risk_metadata",
    # These split order_http_ack into signing, waiting and reading.
    "order_l2_headers", "order_http_post", "order_response_headers", "order_response_body",
})
LATENCY_LIMIT = 5000
# Latency is per-run diagnostic data that is cheap to regenerate by running again,
# so only the newest runs keep samples. Without this the table grows by ~25k rows
# per run forever and dominates the database (243k of 250k rows at 70 MB).
LATENCY_RUN_RETENTION = 5
RUNTIME_MAX_AGE = 10
# The engine appends a status line every 2 s and the projection reads every
# 0.25 s, so it is a line behind ~14 % of the time. That is current, not stale:
# stale means more than one read pass (256 KiB) behind, or unread bytes that
# have waited past RUNTIME_MAX_AGE. Counting any unread byte as stale blanked
# the console's rounds, fills and settlements every few seconds (2026-10-13).
CURRENT_LAG_BYTES = 262_144
JOURNAL_REWRITTEN = "Journal replaced, truncated, or rewritten; register a new run"


def _journal_lag(run) -> tuple[int | None, bool]:
    """(unread bytes, stale) of a run's journal. A journal pruned by retention
    was fully read before it went (retention never removes the newest runs)."""
    try:
        stat = Path(run["path"]).stat()
    except FileNotFoundError:
        return 0, False
    except OSError:
        return None, True
    lag = max(0, stat.st_size - run["byte_offset"])
    waited = time.time() - stat.st_mtime > RUNTIME_MAX_AGE
    return lag, bool(lag and (lag > CURRENT_LAG_BYTES or waited))
ORDER_STATUSES = frozenset({"SUBMITTING", "OPEN", "PARTIAL", "FILLED", "CANCELLED", "REJECTED", "UNKNOWN"})
ASSET_ID_RE = re.compile(r"[a-z][a-z0-9_-]{0,31}\Z")


def _asset_id(value, *, default=None):
    """Unknown or malformed identity must never silently become BTC."""
    if isinstance(value, str):
        value = value.strip().lower()
        if ASSET_ID_RE.fullmatch(value):
            return value
    return default


def _asset_from(value):
    if not isinstance(value, dict):
        return None
    if value.get("asset_identity_invalid"):
        return None
    for key in ("asset_id", "assetId", "asset"):
        if value.get(key) is not None:
            return _asset_id(value[key])
    # Older BTC journals carry an unambiguous market slug, but no asset field.
    for key in ("market_slug", "market", "name", "marketSlug"):
        if re.fullmatch(r"btc-updown-5m-[0-9]+", value.get(key) or ""):
            return "btc"
    return None


def _query_asset(value):
    result = _asset_id(value)
    if value is not None and result is None:
        raise ValueError("invalid asset identity")
    return result


def _business_identity(value):
    return (_asset_from(value), value.get("market_id") or value.get("marketId") or value.get("market"),
            value.get("round_id") or value.get("roundId"))


def _economic_key(event, identifier):
    return json.dumps([*_business_identity(event), identifier], separators=(",", ":"))


def _identity_key(asset, value):
    """Namespace legacy SQLite keys so equal ids cannot cross assets."""
    if not isinstance(value, str) or not value:
        return value
    return value if asset == "btc" else f"{asset or 'unknown'}::{value}"


def _identity_value(asset, value):
    if not isinstance(value, str):
        return value
    prefix = f"{asset or 'unknown'}::"
    return value[len(prefix):] if asset != "btc" and value.startswith(prefix) else value


def _market_value(asset, value):
    if isinstance(value, str) and value.startswith("@round:"):
        value = json.loads(value[len("@round:"):])[0]
    return _identity_value(asset, value)


def _market_key(db, run_id, event):
    """Keep legacy keys unless a source explicitly reuses a market in another round."""
    asset = _asset_from(event) or ""
    key = _identity_key(asset, event.get("market"))
    row = db.execute("SELECT round_id FROM markets WHERE run_id=? AND market=? AND asset_id=?",
                     (run_id, key, asset)).fetchone()
    round_id = event.get("round_id")
    if row and row["round_id"] is not None and round_id is not None and row["round_id"] != round_id:
        return "@round:" + json.dumps([key, round_id], separators=(",", ":"))
    return key


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        result = float(value)
    except (OverflowError, ValueError):
        return None
    return result if math.isfinite(result) else None


def _explicit_zero_coverage(value):
    """Return true only when the runtime supplied a non-empty zero position."""
    return (isinstance(value, dict) and bool(value)
            and all(_number(amount) == 0 for amount in value.values()))


# A 5-minute market disappears from the catalog once it is long expired, so
# settlement can never look it up again. Keeping such a round in
# pending_settlements forever misreports it as actionable work.
# `settlement_market_not_found`: the venue no longer lists the expired market.
# `settlement_receipt_balance_or_payout_mismatch`: the redemption transaction was
# submitted but never mined (verified: neither hash has an on-chain receipt), so
# nothing was ever credited and there is no payout left to reconcile.
_UNRESOLVABLE_SETTLEMENT_REASONS = ("settlement_market_not_found",
                                    "settlement_receipt_balance_or_payout_mismatch")
# Only treat lookup failure as terminal well after the round closed, so a
# transient catalog gap right after expiry still gets retried.
_SETTLEMENT_ABANDON_AFTER_SEC = 6 * 3600


def _settlement_unresolvable(payload, round_id, now=None):
    """True when a settlement can no longer be resolved and must stop pending."""
    if not isinstance(payload, dict):
        return False
    reason = str(payload.get("reason") or payload.get("message") or "")
    if not any(code in reason for code in _UNRESOLVABLE_SETTLEMENT_REASONS):
        return False
    if payload.get("payout_verified") is True or payload.get("credited_usd") is not None:
        return False
    try:
        closed_at = int(str(round_id)) + 300
    except (TypeError, ValueError):
        return False
    return (time.time() if now is None else now) - closed_at >= _SETTLEMENT_ABANDON_AFTER_SEC


def _trade_booked(item):
    """A confirmed trade with its real fee, amount and shares: one a round's
    result can be booked from."""
    return (item.get("trade_status") == "CONFIRMED" and item.get("fee_source") in ("reported", "rate-derived")
            and item.get("amount") is not None and item.get("fee") is not None and item["fee"] >= 0
            and item.get("shares") is not None and item.get("direction") in ("BUY", "SELL")
            and bool(item.get("token_id")))


def _trade_net(trades):
    """Shares left per token, and the net cash out (buys and fees less sales)."""
    net_shares, net_cost = {}, 0.0
    for item in trades:
        sign = 1 if item["direction"] == "BUY" else -1
        net_shares[item["token_id"]] = net_shares.get(item["token_id"], 0.0) + sign * item["shares"]
        net_cost += sign * item["amount"] + item["fee"]
    return net_shares, net_cost


def _explicit_no_redemption(payload):
    """Recognize the live adapter's terminal no-holdings response."""
    if not isinstance(payload, dict):
        return False
    reason = str(payload.get("reason") or payload.get("message") or "").lower()
    return ("无需赎回" in reason or "无该场持仓" in reason
            or "no holdings" in reason or "no redemption" in reason
            or (payload.get("state") == "confirmed"
                and payload.get("payout_verified") is not True
                and not payload.get("transaction_id")
                and payload.get("credited_usd") is None))


def _text(value, maximum=200):
    return value[:maximum] if isinstance(value, str) else None


RISK_DAY_TZ = timezone(timedelta(hours=8))


def _range_start(range_name, now):
    """Start of range=today / 7d / month. The day boundary is 00:00 UTC+8, the
    same one the engine's daily-loss stop uses (core.ts dayOf), so both "today"
    figures always cover the same day (BUGS P1-3). 7d is today and the six
    days before it."""
    if range_name not in ("today", "7d", "month"):
        return None
    midnight = datetime.fromtimestamp(now, RISK_DAY_TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    if range_name == "7d":
        midnight -= timedelta(days=6)
    return (midnight if range_name != "month" else midnight.replace(day=1)).timestamp()


def _exposed_pnl(settled_pnl, unsettled_cost, unsettled_rounds):
    """Known settled PnL minus the cost still committed to unsettled rounds.

    One formula for every range (BUGS P2-4): metrics_summary used to compute
    None - cost when no round had a known PnL yet, and crashed the endpoint."""
    if settled_pnl is not None:
        return settled_pnl - unsettled_cost
    return -unsettled_cost if unsettled_rounds else None


def _trade_revision(prior, event):
    """Merge one economic trade's lifecycle revisions into one projection."""
    if not prior:
        return event
    ranks = {"MATCHED_NOT_BROADCASTED": 1, "MATCHED": 1, "RETRYING": 1,
             "MINED": 2, "CONFIRMED": 3, "FAILED": 0}
    old_status, new_status = prior.get("trade_status"), event.get("trade_status")
    old_rank, new_rank = ranks.get(old_status, -1), ranks.get(new_status, -1)
    old_time = _number(prior.get("engine_ts")) or _number(prior.get("time")) or 0
    new_time = _number(event.get("engine_ts")) or _number(event.get("time")) or 0
    fee_upgrade = (event.get("fee_source") == "reported" and event.get("fee") is not None
                   and event.get("fee") >= 0
                   and (prior.get("fee_source") != "reported" or prior.get("fee") is None))
    recovery = (old_status == "FAILED" and new_status in ranks and new_status != "FAILED"
                and new_time >= old_time)
    # The runtime treats CONFIRMED as terminal. A later journal record from a
    # restart must not regress it to FAILED; FAILED is only a valid transition
    # while the fill is still non-terminal. Every revision of one trade carries
    # the venue's unchanging match_time, so a FAILED at the SAME time is the
    # real failure, not an old record (BUGS P1-6).
    newer_failure = (new_status == "FAILED" and old_status not in ("CONFIRMED", "FAILED")
                     and new_time >= old_time)
    if old_time > 0 and new_time > 0 and new_time < old_time:
        return None
    if new_status == old_status:
        if not fee_upgrade:
            return None
        # Fee-only revisions from the runtime intentionally omit the original
        # market, quantity and price fields. Preserve those economic fields;
        # replacing them with null would make a previously reconcilable fill
        # look incomplete.
        merged = dict(prior)
        for key in ("fee", "fee_source", "trade_status", "engine_ts", "time"):
            if event.get(key) is not None:
                merged[key] = event[key]
        merged["fee_estimate"] = None
        return merged
    if recovery or new_rank > old_rank or newer_failure:
        return {**prior, **{key: value for key, value in event.items() if value is not None}}
    return None


STRATEGY_ID = "binance-lead"
# Signals kept on the runtime view, newest first; the full list is /api/events.
LEAD_SIGNALS_KEPT = 20
# lead_signal events kept per run (the newest); lead_signals keeps every one.
SIGNAL_EVENTS_KEPT = 1000
SIGNAL_PRUNE_EVERY_SEC = 60


def _strategy_projection(value):
    """binance-lead's getStatus(), enriched by cli/platform.ts roundOutcome."""
    if not isinstance(value, dict) or value.get("strategyId") != STRATEGY_ID:
        return None
    def config(source):
        if not isinstance(source, dict):
            return None
        result = {key: _number(source.get(key)) for key in (
            "shares", "thresholdBp", "windowMs", "limitPremium", "fromSec", "toSec", "maxAsk", "openBandBp",
            "maxQuoteAgeSeconds", "maxQuoteSkewSeconds", "roundBudgetUsd", "totalBudgetUsd", "dailyLossUsd",
            "ratchetStepUsd", "ratchetLiftUsd", "restAfterMissSec", "retryMax", "minEdge", "minAsk")}
        venues = source.get("leadVenues")
        result["leadVenues"] = [v for v in venues if v in LEAD_VENUES] if isinstance(venues, list) else None
        result["tokyoRelay"] = source.get("tokyoRelay") if isinstance(source.get("tokyoRelay"), bool) else None
        direct = source.get("directVenues")
        result["directVenues"] = [v for v in direct if v in LEAD_VENUES] if isinstance(direct, list) else None
        result["openLine"] = source.get("openLine") if source.get("openLine") in ("tick", "mean60") else None
        for flag in ("regimePause", "retrySameDirNoBand"):
            result[flag] = source.get(flag) if isinstance(source.get(flag), bool) else None
        result["revision"] = _text(str(source["revision"])) if source.get("revision") is not None else None
        return result
    def signal_view(source):
        if not isinstance(source, dict):
            return None
        result = {key: _number(source.get(key)) for key in (
            "price", "refPrice", "moveBp", "openPrice", "openMean60", "tradeTimeMs", "receivedAtUnix", "relayRecvMs", "netBtc")}
        trade_id = source.get("tradeId")
        result["tradeId"] = _text(trade_id) if isinstance(trade_id, str) else _number(trade_id)
        result["direction"] = source.get("direction") if source.get("direction") in ("UP", "DOWN") else None
        result["venue"] = source.get("venue") if source.get("venue") in LEAD_VENUES + FLOW_ONLY_VENUES else None
        result["line"] = source.get("line") if source.get("line") in LEAD_LINES else None
        result["source"] = "flow" if source.get("source") == "flow" else "2bp"
        return result
    def round_view(source):
        if not isinstance(source, dict):
            return None
        result = {key: _text(source.get(key)) for key in (
            "marketId", "roundId", "round_id", "name", "upTokenId", "downTokenId", "status", "reason",
            "resultScope", "resultReason")}
        result["assetId"] = _asset_from(source)
        result["marketId"] = result.get("marketId") or _text(source.get("market_id"))
        result["name"] = result.get("name") or _text(source.get("market_slug"))
        # `name` is retained as a display/compatibility field. It is not a
        # round identity unless the runtime explicitly supplies roundId.
        result["roundId"] = result.get("roundId") or result.get("round_id")
        result.pop("round_id", None)
        result.update({key: _number(source.get(key)) for key in (
            "startsAt", "endsAt", "costUsd", "reservedUsd", "upShares", "downShares", "netIfUpUsd", "netIfDownUsd")})
        for key in ("feesVerified", "attempted"):
            result[key] = source.get(key) if isinstance(source.get(key), bool) else None
        result["configRevision"] = _text(str(source["configRevision"])) if source.get("configRevision") is not None else None
        result["config"] = config(source.get("config"))
        latest = source.get("latest")
        result["latest"] = {**{key: _number(latest.get(key)) for key in ("upAsk", "downAsk")},
                            **{key: latest.get(key) if isinstance(latest.get(key), bool) else None
                               for key in ("twoSided", "freshOnArrival")},
                            "staleReason": _text(latest.get("staleReason"))} if isinstance(latest, dict) else None
        # The round's buys: its first buy, then its retries after a miss.
        stages = source.get("stages") if isinstance(source.get("stages"), list) else []
        result["stages"] = [{**{key: _text(stage.get(key)) for key in (
            "tokenId", "clientOrderId", "orderId", "status", "error")},
            **{key: _number(stage.get(key)) for key in ("price", "askAtSignal", "shares", "createdAt", "filledShares",
                                                        "askGoneAtUnix")},
            "direction": stage.get("direction") if stage.get("direction") in ("UP", "DOWN") else None,
            "signal": signal_view(stage.get("signal"))}
            for stage in stages[:4] if isinstance(stage, dict)]
        return result
    rounds = value.get("rounds") if isinstance(value.get("rounds"), list) else []
    result = {"strategyId": STRATEGY_ID, "schemaVersion": 1,
              "instanceId": _text(value.get("instanceId")), "paused": value.get("paused") is True,
              "savedRevision": _text(str(value["savedRevision"])) if value.get("savedRevision") is not None else None,
              "config": config(value.get("config")),
              "currentRound": round_view(value.get("currentRound")),
              "rounds": [round_view(r) for r in rounds[-8:] if isinstance(r, dict)],
              "truncated": len(rounds) > 8}
    return result


def _lead_lines(value):
    """lead-trades.ts LeadLinesStats: per venue and line counters, relay listener."""
    if not isinstance(value, dict):
        return None
    venues = {}
    for venue, lines in (value.get("venues") or {}).items() if isinstance(value.get("venues"), dict) else ():
        if venue not in LEAD_VENUES + FLOW_ONLY_VENUES or not isinstance(lines, dict):
            continue
        venues[venue] = {line: {key: _number(counters.get(key)) for key in (
            "frames", "trades", "delivered", "lastAt", "leadSumMs", "leadCount", "leadMeanMs")}
            for line, counters in lines.items() if line in LEAD_LINES and isinstance(counters, dict)}
    relay = value.get("relay")
    if isinstance(relay, dict):
        relay = {**{key: _number(relay.get(key)) for key in (
            "port", "messages", "accepted", "badSource", "badFormat", "badMac", "tcpClients")},
            "listening": relay.get("listening") if isinstance(relay.get("listening"), bool) else None,
            "error": _text(relay.get("error"))}
    else:
        relay = None
    return {"venues": venues, "relay": relay}


def _runtime_projection(value, mode):
    if (not isinstance(value, dict) or type(value.get("schemaVersion")) is not int
            or value.get("schemaVersion") != 1 or value.get("engine") != "platform"
            or value.get("execution") not in ("observation", "strategy")
            or value.get("status") not in ("starting", "running", "stopped", "failed")
            or value.get("mode") != mode):
        return None
    result = {key: value[key] for key in ("schemaVersion", "engine", "execution", "status", "mode")}
    result["assetId"] = _asset_from(value)
    result["strategy_id"] = _text(value.get("strategy_id"))
    result["strategy_runtime"] = _strategy_projection(value.get("strategy_runtime"))
    # Lead feed: true while some venue had a current trade on some line within
    # its idle limit. Venues and the relay line are fixed when the engine starts.
    result["lead_feed_healthy"] = value.get("lead_feed_healthy") if isinstance(value.get("lead_feed_healthy"), bool) else None
    venues = value.get("lead_venues")
    result["lead_venues"] = [v for v in venues if v in LEAD_VENUES] if isinstance(venues, list) else None
    result["lead_relay"] = value.get("lead_relay") if isinstance(value.get("lead_relay"), bool) else None
    direct = value.get("lead_direct")
    result["lead_direct"] = [v for v in direct if v in LEAD_VENUES] if isinstance(direct, list) else None
    result["lead_lines"] = _lead_lines(value.get("lead_lines"))
    # 2026-12-05: "record_only" = the run places no order (--record-only);
    # absent (older engines) = a live run.
    result["run_mode"] = "record_only" if value.get("run_mode") == "record_only" else "live"
    # The flow recorder's counters (flow-shadow.ts stats): rows held, capped
    # rounds, dropped rows, samples waiting. Null when it is off.
    flow = value.get("lead_flow")
    result["lead_flow"] = ({key: _number(flow.get(key)) for key in ("rounds", "rows", "capped", "droppedRows", "pending")}
                           | {"flowOnly": [v for v in flow.get("flowOnly") or [] if v in FLOW_ONLY_VENUES]}
                           if isinstance(flow, dict) else None)
    snapshots = value.get("snapshots") if isinstance(value.get("snapshots"), list) else []
    # Keep the accepted paired snapshot lossless enough for the read-only
    # market DTO. Never rebuild it from the legacy token books below.
    result["snapshots"] = [json.loads(json.dumps(snapshot, allow_nan=False))
                            for snapshot in snapshots[:64] if isinstance(snapshot, dict)]
    positions = value.get("positions") if isinstance(value.get("positions"), list) else []
    result["positions"] = [{"tokenId": _text(p.get("tokenId")),
                            **{key: _number(p.get(key)) for key in ("shares", "costUsd", "realizedPnlUsd")}}
                           for p in positions[:1000] if isinstance(p, dict)]
    result["positions_complete"] = (isinstance(value.get("positions"), list) and len(positions) <= 1000
        and _number(value.get("positions_count")) == len(positions)
        and len(result["positions"]) == len(positions)
        and all(p["tokenId"] and p["shares"] is not None and p["shares"] >= 0
                and p["costUsd"] is not None and p["costUsd"] >= 0 for p in result["positions"]))
    if ((result["execution"] == "observation" and result["strategy_id"] is not None)
            or (result["execution"] == "strategy" and not result["strategy_id"])):
        return None
    for key in ("started_at", "cash_usd", "positions_count", "orders_count", "active_orders", "fills_count"):
        result[key] = _number(value.get(key))
    risk = value.get("risk")
    result["risk"] = None
    if isinstance(risk, dict):
        result["risk"] = {key: _number(risk.get(key)) for key in (
            "baselineAt", "baselineEquityUsd", "equityUsd", "dailyPnlUsd", "dailyPeakPnlUsd", "occupiedUsd", "availableUsd",
            "cashFlowCoverageFrom", "cashFlowCoverageUntil", "netExternalFlowUsd", "unresolvedOrderCount")}
        result["risk"].update(halted=risk.get("halted") if isinstance(risk.get("halted"), bool) else None,
                              reconciliationRequired=risk.get("reconciliationRequired") if isinstance(risk.get("reconciliationRequired"), bool) else None,
                              reason=_text(risk.get("reason")), day=_text(risk.get("day")),
                              cashFlowComplete=risk.get("cashFlowComplete") if isinstance(risk.get("cashFlowComplete"), bool) else None,
                              pnlVerified=risk.get("pnlVerified") if isinstance(risk.get("pnlVerified"), bool) else None,
                              cashFlowReason=_text(risk.get("cashFlowReason")),
                              dailyLossStatus=risk.get("dailyLossStatus") if risk.get("dailyLossStatus") in ("disabled", "active", "estimated") else None)
    limits = value.get("limits")
    result["limits"] = {key: _number(limits.get(key)) for key in (
        "capitalUsd", "dailyLossUsd", "ratchetStepUsd", "ratchetLiftUsd", "maxOrderUsd", "maxOpenOrders")} if isinstance(limits, dict) else None
    markets = value.get("markets") if isinstance(value.get("markets"), list) else []
    books = value.get("books") if isinstance(value.get("books"), list) else []
    result.update(markets=[], books=[], truncated=len(markets) > 8 or len(books) > 16)
    now = time.time()
    def market_priority(market):
        start, end = _number(market.get("startsAt")), _number(market.get("endsAt"))
        return (int(start is not None and end is not None and start <= now < end),
                int(start is not None and start > now), end or 0)
    selected_markets = sorted((m for m in markets if isinstance(m, dict)), key=market_priority, reverse=True)[:8]
    for market in selected_markets:
        if not isinstance(market, dict):
            continue
        item = {key: _text(market.get(key)) for key in ("id", "name", "roundId", "round_id")}
        item["assetId"] = _asset_from(market)
        item["id"] = item.get("id") or _text(market.get("marketId") or market.get("market_id"))
        item["name"] = item.get("name") or _text(market.get("marketSlug") or market.get("market_slug"))
        item["roundId"] = item.get("roundId") or item.get("round_id")
        item.pop("round_id", None)
        item.update({key: _number(market.get(key)) for key in ("startsAt", "endsAt")})
        instruments = market.get("instruments") if isinstance(market.get("instruments"), list) else []
        item["instruments"] = [{**{key: _text(i.get(key)) for key in ("tokenId", "marketId", "outcome")},
                                **{key: _number(i.get(key)) for key in ("tickSize", "minOrderSize")}}
                               for i in instruments[:2] if isinstance(i, dict)]
        result["truncated"] |= len(instruments) > 2
        result["markets"].append(item)
    selected_tokens = {i["tokenId"] for m in result["markets"] for i in m["instruments"]}
    selected_books = sorted((b for b in books if isinstance(b, dict)),
                            key=lambda b: (b.get("tokenId") in selected_tokens, _number(b.get("ts")) or 0), reverse=True)[:16]
    for book in selected_books:
        if not isinstance(book, dict):
            continue
        item = {"tokenId": _text(book.get("tokenId")), "source": _text(book.get("source"))}
        item.update({key: _number(book.get(key)) for key in (
            "ts", "exchangeTs", "receivedAt", "processingLatencyMs", "sourceAgeMs", "received_age_ms",
            "bid", "ask", "bidSize", "askSize")})
        for field in ("market_expired", "stale"):
            item[field] = book.get(field) if isinstance(book.get(field), bool) else None
        for side in ("bids", "asks"):
            levels = book.get(side) if isinstance(book.get(side), list) else []
            item[side] = [[_number(level[0]), _number(level[1])] for level in levels[:10]
                          if isinstance(level, list) and len(level) == 2
                          and all(_number(n) is not None for n in level)]
        result["books"].append(item)
    return result


def _projection(record):
    """Only these typed business fields leave the journal; no raw messages/config."""
    asset_id = _asset_from(record)
    result = {"event": record["event"], "asset_id": asset_id, "assetId": asset_id,
              "market": _text(record.get("market_slug")) or _text(record.get("market_id")),
              "side": record.get("side") if record.get("side") in ("UP", "DOWN", "up", "down") else None,
              "winner": record.get("winner") if record.get("winner") in ("UP", "DOWN", "up", "down") else None}
    if any(record.get(key) is not None and _asset_id(record[key]) is None for key in ("asset_id", "assetId", "asset")):
        result["asset_identity_invalid"] = True
    result["message"] = _text(record.get("message"), 500)
    result["source_event"] = _text(record.get("source_event"))
    if record["event"] in ("order", "fill"):
        result["side"] = _text(record.get("side"))
    for field, source in (("time", "recv_ts"), ("engine_ts", "engine_ts"),
                          ("price", "price"), ("shares", "shares"), ("fee", "fee"), ("pnl", "pnl")):
        result[field] = _number(record.get(source))
    result["is_maker"] = record.get("is_maker") if isinstance(record.get("is_maker"), bool) else None
    result["trade_status"] = record.get("trade_status") if record.get("trade_status") in (
        "MATCHED", "MATCHED_NOT_BROADCASTED", "MINED", "RETRYING", "CONFIRMED", "FAILED") else None
    result["fee_source"] = record.get("fee_source") if record.get("fee_source") in ("reported", "rate-derived", "estimate") else None
    # Polymarket publishes the fee as a deterministic formula, not a post-trade
    # settlement figure: fee = C x feeRate x p x (1-p), applied at match time,
    # rounded to 5 decimals (docs.polymarket.com/polymarket-learn/trading/fees).
    # Crypto markets charge taker 0.07 and maker 0, and the venue never reports a
    # taker fee back on fills. So a "rate-derived" fee — rate taken from the
    # market's own fee metadata, shares and price both exact — is an exact cost,
    # not a guess, and must count as confirmed. Only "estimate" (no rate known at
    # all) stays unconfirmed.
    if result["fee_source"] == "estimate":
        result["fee_estimate"] = result["fee"]
        result["fee"] = None
    for field in ("client_order_id", "order_id", "token_id", "strategy_id", "trade_id", "code", "phase", "failure_phase",
                  "market_id", "round_id", "transaction_id"):
        result[field] = _text(record.get(field))
    result["market_id"] = result["market_id"] or _text(record.get("marketId"))
    result["round_id"] = result["round_id"] or _text(record.get("roundId"))
    result["market"] = result["market"] or _text(record.get("marketSlug")) or result["market_id"]
    result["direction"] = record.get("direction") if record.get("direction") in ("BUY", "SELL") else None
    result["status"] = record.get("status") if isinstance(record.get("status"), str) and record["status"] in ORDER_STATUSES else None
    result["venue_status"] = record.get("venue_status") if record.get("venue_status") in (
        "live", "matched", "delayed", "unmatched", "canceled", "cancelled", "expired") else None
    result["state"] = record.get("state") if record.get("state") in ("confirmed", "pending", "unsupported") else None
    if record["event"] == "settlement":
        result["reason"] = _text(record.get("reason")) or _text(record.get("message"))
        amounts = {field: _number(record.get(field)) for field in
                   ("credited_usd", "expected_payout_usd", "cash_before_usd", "cash_after_usd")}
        credit, expected = amounts["credited_usd"], amounts["expected_payout_usd"]
        # A losing round has no transaction: the payout vector proves it pays 0
        # (engine payoutProof "zero_payout", BUGS P1-4). Every other verified
        # payout needs its transaction hash.
        zero_payout = record.get("payout_proof") == "zero_payout" and credit == 0 and expected == 0
        verified = (record.get("payout_verified") is True and result["state"] == "confirmed"
                    and (bool(re.fullmatch(r"0x[0-9a-fA-F]{64}", result["transaction_id"] or "")) or zero_payout)
                    and credit is not None and expected is not None and credit >= expected >= 0)
        result["payout_verified"] = verified
        result["payout_proof"] = "zero_payout" if verified and zero_payout else None
        result.update({field: amount if verified and amount is not None and amount >= 0 else None
                       for field, amount in amounts.items()})
        result["settlement_required"] = record.get("settlement_required") if isinstance(record.get("settlement_required"), bool) else None
        result["redemption_required"] = record.get("redemption_required") if isinstance(record.get("redemption_required"), bool) else None
        result["settlementRequired"] = result["settlement_required"]
        result["redemptionRequired"] = result["redemption_required"]
        # The side the payout vector paid (cli/platform.ts): a lead_order joins
        # its won/lost by market_id and this token.
        result["winning_token_id"] = _text(record.get("winning_token_id"))
        result["winning_side"] = _text(record.get("winning_side"), 20)
    for field in ("created_at", "average_price", "filled_shares", "reserved_usd", "reserved_shares", "sign_latency_ms", "risk_metadata_latency_ms", "ack_latency_ms", "total_ack_latency_ms",
                  "cancel_requested_at", "cancel_ack_at", "cancel_ack_latency_ms", "venue_status_at",
                  "venue_status_latency_ms", "venue_status_after_ack_latency_ms", "updated_at"):
        result[field] = _number(record.get(field))
    result["venue_status_source"] = record.get("venue_status_source") if record.get("venue_status_source") in (
        "http_ack", "user_ws", "account_read") else None
    result["cancellation_source"] = record.get("cancellation_source") if record.get("cancellation_source") in (
        "local_http", "user_ws", "account_read") else None
    if record["event"] == "lead_signal":
        # The signal's price is the lead venue's BTC price, not an order: never an amount.
        result["side"] = record.get("direction") if record.get("direction") in ("UP", "DOWN") else None
        result["direction"] = result["side"]
        trade_id = record.get("trade_id")
        result["trade_id"] = _text(trade_id) if isinstance(trade_id, str) else _number(trade_id)
        result["venue"] = record.get("venue") if record.get("venue") in LEAD_VENUES + FLOW_ONLY_VENUES else None
        # 2026-12-07: "2bp" or "flow" (the detector the signal came from); older lines are 2 bp.
        result["signal_source"] = "flow" if record.get("signal_source") == "flow" else "2bp"
        result["net_btc"] = _number(record.get("net_btc"))
        result["line"] = record.get("line") if record.get("line") in LEAD_LINES else None
        result["outcome"] = record.get("outcome") if record.get("outcome") in LEAD_OUTCOMES else None
        result["reason"] = _text(record.get("reason"))
        result["round_status"] = _text(record.get("round_status"))
        result["attempted"] = record.get("attempted") if isinstance(record.get("attempted"), bool) else None
        for field in ("move_bp", "ref_price", "open_price", "open_mean60", "received_at", "trade_time_ms",
                      "relay_recv_ms", "limit_price", "ask_at_signal", "would_order_nth", "fair", "edge"):
            result[field] = _number(record.get(field))
        # 2026-12-05: a record-only run's line (outcome would_order: the order it
        # would have sent, never sent). Absent = live.
        result["run_mode"] = "record_only" if record.get("run_mode") == "record_only" else "live"
        # The size the order was sent with (or would have been); `shares` stays
        # None so a signal row never becomes an amount.
        result["order_shares"] = result["shares"]
        result["signal_price"] = result["price"]
        result["price"] = result["shares"] = result["amount"] = result["pnl"] = None
        return result
    if record["event"] == "lead_exit_shadow":
        for field in ("market_id", "round_id", "token_id"):
            result[field] = _text(record.get(field))
        # (A line before 2026-11-17 also carried the 3rd-reverse-signal shadow:
        # opposite_signals, triggered, bid, sell_shares. Retired, not projected.)
        for field in ("round_start", "held_shares", "first_ms", "first_sec_since_open", "first_bid", "first_shares",
                      "first_lead_bp", "exit_price", "exit_shares", "exit_filled"):
            result[field] = _number(record.get(field))
        # Exit on the first reverse signal (exitOnReverse): recorded always, sent when on.
        result["first_triggered"] = record.get("first_triggered") is True
        result["first_sent"] = record.get("first_sent") if isinstance(record.get("first_sent"), bool) else None
        result["first_skip"] = record.get("first_skip") if record.get("first_skip") in EXIT_SKIPS else None
        result["exit_status"] = record.get("exit_status") if record.get("exit_status") in LEAD_ORDER_STATUSES else None
        for field in ("exit_client_order_id", "exit_order_id"):
            result[field] = _text(record.get(field))
        result["direction"] = record.get("direction") if record.get("direction") in ("UP", "DOWN") else None
        result["price"] = result["amount"] = result["pnl"] = None
        return result
    if record["event"] == "lead_retry_shadow":
        for field in ("market_id", "round_id", "token_id", "retry_client_order_id", "retry_order_id", "reason"):
            result[field] = _text(record.get(field))
        for field in ("round_start", "at_ms", "sec_since_open", "pre_bp", "ask", "retry_bp", "retry_price",
                      "retry_shares", "retry_filled", "limit_premium", "config_shares", "nth", "retry_max"):
            result[field] = _number(record.get(field))
        for field in ("first_direction", "direction"):
            result[field] = record.get(field) if record.get(field) in ("UP", "DOWN") else None
        for field in ("sent", "retry_on"):
            result[field] = record.get(field) if isinstance(record.get(field), bool) else None
        result["skip"] = record.get("skip") if record.get("skip") in RETRY_SKIPS else None
        result["retry_status"] = record.get("retry_status") if record.get("retry_status") in LEAD_ORDER_STATUSES else None
        result["price"] = result["amount"] = result["pnl"] = None
        return result
    if record["event"] == "lead_order":
        # Every field of cli/platform.ts leadOrderFields, typed; never an amount
        # (fills are their own events and carry the money).
        for field in LEAD_ORDER_TEXT:
            result[field] = _text(record.get(field))
        for field in LEAD_ORDER_NUMBERS:
            result[field] = _number(record.get(field))
        trade_id = record.get("trade_id")
        result["trade_id"] = _text(trade_id) if isinstance(trade_id, str) else _number(trade_id)
        result["direction"] = record.get("direction") if record.get("direction") in ("UP", "DOWN") else None
        result["side"] = result["direction"]
        result["status"] = record.get("status") if record.get("status") in LEAD_ORDER_STATUSES else None
        result["venue"] = record.get("venue") if record.get("venue") in LEAD_VENUES + FLOW_ONLY_VENUES else None
        # 2026-12-07: "2bp" or "flow" (the detector the signal came from); older lines are 2 bp.
        result["signal_source"] = "flow" if record.get("signal_source") == "flow" else "2bp"
        result["net_btc"] = _number(record.get("net_btc"))
        result["line"] = record.get("line") if record.get("line") in LEAD_LINES else None
        # The round's first buy ("gtc"), or a retry after a miss ("retry",
        # retry_n its place). Before 2026-11-30 also the FAK, its rest order and
        # the exit sell; those records stay readable.
        result["stage"] = record.get("stage") if record.get("stage") in ("rest", "gtc", "exit", "retry") else "fak"
        result["retry_n"] = _number(record.get("retry_n"))
        # The exit sell is the round's one SELL; every other lead order buys.
        result["order_side"] = "SELL" if result["stage"] == "exit" else "BUY"
        result["edge_sizing"] = record.get("edge_sizing") if isinstance(record.get("edge_sizing"), bool) else None
        result["rest_mode"] = record.get("rest_mode") if record.get("rest_mode") in ("live", "shadow", "off", "gtc") else None
        # Shadow regime pause: would the round's signal have been skipped as wild.
        result["regime_pause"] = record.get("regime_pause") if isinstance(record.get("regime_pause"), bool) else None
        result["regime_reason"] = record.get("regime_reason") if record.get("regime_reason") in ("signals", "vol") else None
        result["price"] = result["amount"] = result["pnl"] = None
        return result
    price, shares = result["price"], result["shares"]
    result["amount"] = _number(price * shares) if price is not None and shares is not None and price >= 0 and shares >= 0 else None
    # Only the platform settlement lifecycle can produce final PnL. Legacy
    # resolved events remain useful history, but never become a cash result.
    if record["event"] != "settlement":
        result["pnl"] = None
    return result


LEAD_RANGES = ("run", "today", "7d", "all")
# lead_stats' ledger side per (ledger, run, runs, range start, data_version):
# computed once per business change, not per request (the 实盘 page asks for
# today and run every 10 s, the stats page for its range).
_LEAD_BASE_CACHE: OrderedDict = OrderedDict()
_LEAD_BASE_LOCK = threading.Lock()
HOURS = tuple(range(24))   # lead_stats takes a `range` argument
EPS_SHARES = 1e-8
# An order that ended without a share: the miss the late_by_ms numbers explain.
# UNKNOWN is left out (it may still fill), OPEN/SUBMITTING are still working.
MISSED_STATUSES = frozenset({"CANCELLED", "REJECTED", "ABANDONED"})
# Crypto taker fee rate (official formula fee = C x 0.07 x p x (1-p)).
TAKER_FEE_RATE = 0.07
# Size-by-edge tiers (strategies/binance-lead.ts EDGE_HIGH / EDGE_LOW).
EDGE_HIGH, EDGE_LOW = 0.07, -0.04
EDGE_SHARES_HIGH = 15


def _edge_tier(order):
    """An order's size-by-edge tier: low / mid / high by its edge, and since
    2026-12-01 high_capped for a high edge that picked 5, not 15 (behind the
    line and late: binance-lead.ts LATE_BEHIND_BP). `shares` is what went out
    (raised to the venue's minimum, or a 5-share base), so the pick is read."""
    edge = order["edge"]
    if edge >= EDGE_HIGH:
        return "high_capped" if order["edge_shares"] < EDGE_SHARES_HIGH - 1e-9 else "high"
    return "low" if edge < EDGE_LOW else "mid"

LATE_BUCKETS = (("<0", None, 0), ("0-50", 0, 50), ("50-100", 50, 100), ("100-200", 100, 200),
                ("200-400", 200, 400), (">400", 400, None))
# Skip reasons of binance-lead.ts (decide/fund/roundReason/onEvent) and the
# core's risk halt, by bucket. First match wins, in this order.
SKIP_BUCKETS = ("already_attempted", "paused", "mid_round_start", "time_window", "band", "ask_too_high", "ask_too_low", "book",
                "budget", "other")
SKIP_RULES = (
    # binance-lead roundReason: an older engine's texts, and since 2026-11-30 the
    # latest buy's state ("买涨，..."), a retry's prefixed with its place. A
    # declined retry signal ("第 n 次再试：<rule>") falls to its rule's bucket.
    ("already_attempted", ("本场已尝试", "本场已买到", "已下单（FAK）", "买涨，", "买跌，", "次再试（", "再试次数已用完")),
    ("paused", ("已暂停新增交易",)),
    ("mid_round_start", ("中途启动", "错过本场开始")),
    ("time_window", ("不在本场",)),
    ("band", ("超出 ±", "开盘价未知", "开盘前 60 秒均价未知")),
    ("ask_too_high", ("高于上限", "高于最高限价")),
    ("ask_too_low", ("低于下限",)),
    ("book", ("没有当前盘口", "一边没有卖价", "不新鲜", "行情恢复中")),
    ("budget", ("预算", "可用余额不足", "daily loss")),
)


def _skip_bucket(reason):
    text = reason if isinstance(reason, str) else ""
    for bucket, needles in SKIP_RULES:
        if any(needle in text for needle in needles):
            return bucket
    return "other"


def _signal_time(signal):
    """A lead_signal's time as lead_stats ranges it: received_at, else recv_ts."""
    at = signal.get("received_at")
    return at if at is not None else (signal.get("time") or 0)


def _signal_bucket(signal):
    """A skipped/stopping signal's skip bucket, classified once at ingest."""
    return _skip_bucket(signal.get("reason")) if signal.get("outcome") in ("skipped", "stopping") else None


def _runtime_identities(runtime):
    """(asset, market id, name, round) of every market and round a runtime names."""
    strategy = runtime.get("strategy_runtime") or {}
    rows = list(runtime.get("markets") or [])
    rows += [{"id": item.get("marketId"), "name": item.get("name"), "assetId": item.get("assetId"),
              "roundId": item.get("roundId") or item.get("round_id")}
             for item in strategy.get("rounds", []) if isinstance(item, dict)]
    current = strategy.get("currentRound")
    if isinstance(current, dict):
        rows.append({"id": current.get("marketId"), "name": current.get("name"), "assetId": current.get("assetId"),
                     "roundId": current.get("roundId") or current.get("round_id")})
    identities = []
    for row in rows:
        identity_id = row.get("id") or row.get("marketId") or row.get("market_id")
        identity_name = row.get("name") or row.get("marketSlug") or row.get("market_slug") or identity_id
        asset_id = _asset_from(row) or runtime.get("assetId")
        if identity_id and identity_name and asset_id:
            identities.append((asset_id, identity_id, identity_name, row.get("roundId") or row.get("round_id")))
    return tuple(identities)


def _ratio(part, whole):
    return part / whole if whole else None


def _sum(values):
    known = [value for value in values if value is not None]
    return round(sum(known), 6) if known else None


def _quantile(ordered, q):
    """Linear interpolation between closest ranks; None for no data."""
    if not ordered:
        return None
    position = (len(ordered) - 1) * q
    low = math.floor(position)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def _lead_outcome(order, winning_token):
    """The direction's result for one lead order: won/lost once the round's
    winner is known, else pending; the ledger PnL of what filled (payout minus
    fill cost and fees); for an order without a share, whether it would have won."""
    filled = order.get("filled_shares") or 0
    if winning_token is None or not order.get("token_id"):
        outcome = "pending"
    else:
        outcome = "won" if order["token_id"] == winning_token else "lost"
    pnl = None
    if outcome != "pending" and filled > EPS_SHARES:
        price = order.get("avg_fill_price") if order.get("avg_fill_price") is not None else order.get("limit_price")
        if price is not None:
            pnl = round((filled if outcome == "won" else 0) - filled * price - (order.get("fee_usd") or 0), 6)
    return {"outcome": outcome, "filled": filled > EPS_SHARES, "pnl": pnl,
            "would_have_won": None if filled > EPS_SHARES or outcome == "pending" else outcome == "won"}


def _lead_exit_outcome(sell, winning_token):
    """The exit sell's own row: the held side's result once known (what the
    sale avoided or gave up), never a PnL of its own (the round's buy rows
    carry it)."""
    if winning_token is None or not sell.get("token_id"):
        outcome = "pending"
    else:
        outcome = "won" if sell["token_id"] == winning_token else "lost"
    sold = sell.get("filled_shares") or 0
    # Against holding to the close: a sold winner gave up 1 per share, a sold loser got its proceeds back.
    change = None
    if outcome != "pending" and sold > EPS_SHARES and sell.get("proceeds_usd") is not None:
        change = round(sell["proceeds_usd"] - (sold if outcome == "won" else 0.0), 6)
    return {"outcome": outcome, "filled": sold > EPS_SHARES, "pnl": None, "would_have_won": None,
            "exit_vs_hold_usd": change}


def _apply_exit(buys, sells):
    """Book the round's exit sells into its buy rows' PnL: the shares sold pay
    their proceeds instead of the close's 1 or 0. One buy row (the usual
    round): all of it there; several: by filled shares."""
    sold = sum(s.get("filled_shares") or 0 for s in sells)
    if not buys or sold <= EPS_SHARES:
        return
    if any(s.get("proceeds_usd") is None for s in sells if (s.get("filled_shares") or 0) > EPS_SHARES):
        for buy in buys:
            buy["pnl"] = None
        return
    proceeds = sum(s.get("proceeds_usd") or 0 for s in sells)
    held = sum(b.get("filled_shares") or 0 for b in buys)
    for buy in buys:
        share = (buy.get("filled_shares") or 0) / held if held > EPS_SHARES else 0
        buy["exit_shares"] = round(sold * share, 6)
        buy["exit_proceeds_usd"] = round(proceeds * share, 6)
        if buy["outcome"] == "pending" and sold >= held - EPS_SHARES:
            # Every share sold before the close: the sale fixes the PnL, the
            # winner no longer matters. The box held nothing at the close, so
            # its settlement names no winner (live 11-22/11-23: four rounds
            # left pending); won/lost here is the sale's sign.
            price = buy.get("avg_fill_price") if buy.get("avg_fill_price") is not None else buy.get("limit_price")
            if price is not None:
                buy["pnl"] = round(buy["exit_proceeds_usd"] - buy["filled_shares"] * price - (buy.get("fee_usd") or 0), 6)
                buy["outcome"] = "won" if buy["pnl"] > EPS_SHARES else "lost"
            continue
        if buy.get("pnl") is None or buy["outcome"] == "pending":
            continue
        payout = buy["exit_shares"] if buy["outcome"] == "won" else 0.0
        buy["pnl"] = round(buy["pnl"] - payout + buy["exit_proceeds_usd"], 6)


def _round_attempt(selected):
    """The round's buy the live page describes: the one that got shares (a
    retry after a miss may be it), else the latest one tried. Its signal,
    direction, limit, ask then and fills."""
    stages = [stage for stage in (selected.get("stages") or []) if isinstance(stage, dict)]
    if not stages:
        return None
    stage = next((st for st in stages if (st.get("filledShares") or 0) > EPS_SHARES), stages[-1])
    signal = stage.get("signal") if isinstance(stage.get("signal"), dict) else {}
    return {"direction": stage.get("direction"), "price": stage.get("price"), "askAtSignal": stage.get("askAtSignal"),
            "shares": stage.get("shares"), "filledShares": stage.get("filledShares"), "status": stage.get("status"),
            "error": stage.get("error"), "createdAt": stage.get("createdAt"),
            "moveBp": signal.get("moveBp"), "signalPrice": signal.get("price"), "refPrice": signal.get("refPrice"),
            "venue": signal.get("venue"), "line": signal.get("line"),
            "signalSource": signal.get("source"), "netBtc": signal.get("netBtc"),
            "signalAt": signal.get("receivedAtUnix")}


def _hypothetical_pnl(order):
    """What a missed order would have made filled in full at its limit, after
    the taker fee estimate 0.07 x p x (1-p) x shares."""
    shares, limit = order.get("shares"), order.get("limit_price")
    if shares is None or limit is None or order.get("would_have_won") is None:
        return None
    gross = shares * (1 - limit) if order["would_have_won"] else -shares * limit
    return gross - TAKER_FEE_RATE * limit * (1 - limit) * shares


class Ledger:
    def __init__(self, path, *, readonly=False):
        self.path = Path(path).resolve()
        self.readonly = readonly
        self._idle_sources = OrderedDict()
        if not readonly:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with self._connect() as db:
                db.execute("PRAGMA journal_mode=WAL")
                db.executescript(SCHEMA)
                # Keep existing projection databases readable while adding the
                # runtime-owned round identity.  The journal remains the source
                # of truth; these columns are only indexed projection fields.
                for table, column in (("events", "asset_id"),
                                      ("markets", "asset_id"), ("markets", "round_id"),
                                      ("market_details", "asset_id"),
                                      ("market_details", "round_id"),
                                      ("order_details", "asset_id"),
                                      ("trade_details", "asset_id"),
                                      ("market_aliases", "asset_id"),
                                      ("market_aliases", "round_id"),
                                      ("settlement_details", "asset_id"),
                                      ("settlement_details", "round_id")):
                    columns = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
                    if column not in columns:
                        db.execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT NOT NULL DEFAULT 'btc'" if column == "asset_id"
                                   else f"ALTER TABLE {table} ADD COLUMN {column} TEXT")
                # 2026-12-05: a record-only run (no order placed) is kept out of
                # the today / 7 d / all statistics. Set from the run's own journal.
                if "run_mode" not in {row[1] for row in db.execute("PRAGMA table_info(runs)")}:
                    db.execute("ALTER TABLE runs ADD COLUMN run_mode TEXT NOT NULL DEFAULT 'live'")
                # 2026-12-05: the delay a flow row's ask_after was sampled at
                # (900 ms from then; NULL = the 600 ms of the rows before).
                # 2026-12-07: which detector a lead signal came from (NULL = 2 bp, older lines).
                if "signal_source" not in {row[1] for row in db.execute("PRAGMA table_info(lead_signals)")}:
                    db.execute("ALTER TABLE lead_signals ADD COLUMN signal_source TEXT")
                flow_columns = {row[1] for row in db.execute("PRAGMA table_info(flow_signals)")}
                if "ask_after_ms" not in flow_columns:
                    db.execute("ALTER TABLE flow_signals ADD COLUMN ask_after_ms REAL")
                # 2026-12-07: Tokyo's receive time of the signal's trade (NULL when direct).
                if "relay_recv_ms" not in flow_columns:
                    db.execute("ALTER TABLE flow_signals ADD COLUMN relay_recv_ms REAL")
                db.execute("CREATE INDEX IF NOT EXISTS market_asset ON markets(run_id,asset_id,market)")
                db.execute("CREATE INDEX IF NOT EXISTS market_detail_asset ON market_details(run_id,asset_id,market)")
                db.execute("CREATE INDEX IF NOT EXISTS alias_asset ON market_aliases(run_id,asset_id,market_id,market,round_id)")
                db.execute("CREATE INDEX IF NOT EXISTS settlement_asset ON settlement_details(run_id,asset_id,market)")
                # Rows projected before rate-derived fees were recognised as exact
                # cost kept fee=null with the value parked in fee_estimate, which
                # left pnl permanently null for those rounds. Restore the fee in
                # place; the value is the official deterministic formula result,
                # not a guess. Idempotent: only touches rows still shaped the old
                # way, and never promotes a genuine "estimate".
                repaired_fees = False
                for row in db.execute(
                        "SELECT rowid, payload FROM trade_details "
                        "WHERE json_extract(payload,'$.fee_source')='rate-derived' "
                        "AND json_extract(payload,'$.fee') IS NULL "
                        "AND json_extract(payload,'$.fee_estimate') IS NOT NULL").fetchall():
                    payload = json.loads(row[1])
                    payload["fee"] = payload.get("fee_estimate")
                    payload["fee_estimate"] = None
                    db.execute("UPDATE trade_details SET payload=? WHERE rowid=?",
                               (json.dumps(payload, ensure_ascii=False), row[0]))
                    repaired_fees = True
                # Refresh settlement projections when either the cost basis was
                # just repaired, or rows still carry a state this build now
                # classifies differently (pending rows that are actually
                # terminally unresolvable). _refresh_settlement re-derives pnl and
                # the accounting state from the stored trades.
                stale_states = db.execute(
                    "SELECT COUNT(*) FROM settlement_details WHERE verified=0 "
                    "AND COALESCE(json_extract(payload,'$.accounting_state'),'') "
                    "NOT IN ('no_trade','unresolvable')").fetchone()[0]
                if repaired_fees or stale_states:
                    for row in db.execute(
                            "SELECT DISTINCT run_id, market, asset_id FROM settlement_details").fetchall():
                        try:
                            self._refresh_settlement(db, row[0], row[1], row[2])
                        except (ValueError, TypeError, KeyError, sqlite3.Error):
                            continue
                # identity_pending (2026-12-04) lists rows a later market map
                # may complete. A database from before it lists none: fill it
                # once from the rows still missing a slug, round or market id
                # (a status line's map only backfills listed rows now).
                if not db.execute("SELECT 1 FROM projection_migrations WHERE name='identity_pending_v1'").fetchone():
                    for table, key in (("events", "id"), ("order_details", "rowid"), ("trade_details", "rowid")):
                        db.execute(f"""INSERT OR IGNORE INTO identity_pending
                            SELECT run_id, '{table}', {key}, json_extract(payload,'$.market_id'),
                                   json_extract(payload,'$.market'), json_extract(payload,'$.round_id') FROM {table}
                            WHERE (json_extract(payload,'$.market_id') IS NOT NULL OR json_extract(payload,'$.market') IS NOT NULL
                                   OR json_extract(payload,'$.round_id') IS NOT NULL)
                              AND NOT (json_extract(payload,'$.market_id') IS NOT NULL AND json_extract(payload,'$.round_id') IS NOT NULL
                                       AND json_extract(payload,'$.market') IS NOT NULL
                                       AND json_extract(payload,'$.market') != json_extract(payload,'$.market_id'))""")
                    db.execute("INSERT INTO projection_migrations VALUES('identity_pending_v1')")
                # Keep identity backfill independent from the older settlement
                # migration marker. Existing databases may already have the
                # settlement marker while still lacking round_id projections.
                # v2 is deliberately rerunnable for databases that already
                # recorded v1 before its multi-asset repair was complete.
                if (not db.execute("SELECT 1 FROM projection_migrations WHERE name='round_identity_v1'").fetchone()
                        or not db.execute("SELECT 1 FROM projection_migrations WHERE name='round_identity_v2'").fetchone()):
                    for row in db.execute("SELECT run_id,payload FROM platform_runtime").fetchall():
                        runtime = json.loads(row["payload"])
                        identities = list(runtime.get("markets", []))
                        strategy = runtime.get("strategy_runtime") if isinstance(runtime.get("strategy_runtime"), dict) else {}
                        identities.extend(strategy.get("rounds", []) if isinstance(strategy.get("rounds"), list) else [])
                        if isinstance(strategy.get("currentRound"), dict):
                            identities.append(strategy["currentRound"])
                        for market in identities:
                            if not isinstance(market, dict):
                                continue
                            market_id = market.get("id") or market.get("marketId") or market.get("market_id")
                            market_name = (market.get("name") or market.get("marketSlug")
                                           or market.get("market_slug") or market_id)
                            if market_id and market_name:
                                market_asset = _asset_from(market) or _asset_from(runtime)
                                if market_asset:
                                    stored_id = _identity_key(market_asset, market_id)
                                    stored_name = _identity_key(market_asset, market_name)
                                    db.execute("INSERT INTO market_aliases(run_id,market_id,market,asset_id,round_id) VALUES(?,?,?,?,?) "
                                               "ON CONFLICT(run_id,market_id) DO UPDATE SET market=excluded.market,asset_id=excluded.asset_id,"
                                               "round_id=COALESCE(excluded.round_id,market_aliases.round_id)",
                                               (row["run_id"], stored_id, stored_name, market_asset,
                                                market.get("roundId") or market.get("round_id")))
                                    # market_aliases stores non-BTC identities
                                    # in the namespaced key used by the
                                    # projection tables (for example
                                    # ``eth::condition``). Use that key for
                                    # backfill; the runtime-facing id is only
                                    # the unnamespaced lookup value.
                                    self._backfill_identity(db, row["run_id"], stored_id, market_asset)
                    # Existing settlement rows may have been keyed with the
                    # legacy BTC default. Repair them from the runtime map
                    # before replaying settlement events, so a second
                    # projection is not created during event backfill.
                    for row in db.execute("SELECT run_id,market,market_id,asset_id,round_id,source_at,payload "
                                          "FROM settlement_details").fetchall():
                        payload = json.loads(row["payload"])
                        event = {**payload, "event": "settlement",
                                 "market": payload.get("market") or row["market"],
                                 "market_id": payload.get("market_id") or row["market_id"],
                                 "round_id": payload.get("round_id") or row["round_id"],
                                 # A pre-asset column defaulted to BTC. Treat
                                 # that value as unknown unless the journal
                                 # payload explicitly carried an asset.
                                 "asset_id": payload.get("asset_id"),
                                 "time": payload.get("time") or row["source_at"]}
                        repaired = self._migration_identity(db, row["run_id"], event)
                        if repaired is None or _asset_from(repaired) in (None, row["asset_id"]):
                            continue
                        self._record_settlement(db, row["run_id"], repaired)
                        db.execute("DELETE FROM settlement_details WHERE run_id=? AND asset_id=? AND market=?",
                                   (row["run_id"], row["asset_id"], row["market"]))

                    # Existing journals were already consumed; backfill
                    # settlement projections with explicit asset identity.
                    for row in db.execute("SELECT run_id,byte_offset,payload FROM events WHERE kind='settlement' ORDER BY id").fetchall():
                        event = json.loads(row["payload"])
                        event["event"] = "settlement"
                        event["market"] = event.get("market") or event.get("market_slug") or event.get("market_id")
                        if "asset_id" not in event and "assetId" not in event:
                            event["asset_id"] = None
                        event = self._migration_identity(db, row["run_id"], event) or event
                        asset_id = _asset_from(event)
                        if event.get("market") and asset_id:
                            market_key = _market_key(db, row["run_id"], event)
                            db.execute("INSERT OR IGNORE INTO markets(run_id,market,asset_id,round_id) VALUES(?,?,?,?)",
                                       (row["run_id"], market_key, asset_id, event.get("round_id")))
                            db.execute("INSERT OR IGNORE INTO market_details(run_id,market,asset_id,round_id,last_time) VALUES(?,?,?,?,?)",
                                       (row["run_id"], market_key, asset_id, event.get("round_id"), event.get("time") or 0))
                            self._record_settlement(db, row["run_id"], event)
                            normalized = json.dumps(event, allow_nan=False)
                            db.execute("UPDATE events SET payload=?,asset_id=? WHERE run_id=? AND byte_offset=?",
                                       (normalized, asset_id, row["run_id"], row["byte_offset"]))
                    db.execute("INSERT OR IGNORE INTO projection_migrations VALUES('platform_settlements_v1')")
                    db.execute("INSERT OR IGNORE INTO projection_migrations VALUES('round_identity_v1')")
                    db.execute("INSERT OR IGNORE INTO projection_migrations VALUES('round_identity_v2')")
                # 2026-11-14: platform_status is no longer an event (only its
                # latest runtime is kept), and lead_stats reads a lead_signals
                # table whose skip bucket is classified once. Drop the stored
                # status rows and fill lead_signals from the lead_signal events,
                # in place: on the 95 MB server ledger that is ~35k deletes and
                # ~10k inserts. The freed pages go back on the next ingest pass
                # (_reclaim_free_pages).
                if not db.execute("SELECT 1 FROM projection_migrations WHERE name='status_events_v1'").fetchone():
                    for row in db.execute("SELECT run_id,COUNT(*) AS n FROM events WHERE kind='platform_status' "
                                          "GROUP BY run_id").fetchall():
                        db.execute("UPDATE runs SET event_count=MAX(0,event_count-?) WHERE run_id=?", (row["n"], row["run_id"]))
                    db.execute("DELETE FROM events WHERE kind='platform_status'")
                    db.execute("DELETE FROM kind_counts WHERE kind='platform_status'")
                    db.executemany("INSERT OR IGNORE INTO lead_signals VALUES(?,?,?,?,?,?)", (
                        (row["run_id"], row["byte_offset"], _signal_time(signal), signal.get("outcome"),
                         _signal_bucket(signal), signal.get("signal_source"))
                        for row in db.execute("SELECT run_id,byte_offset,payload FROM events "
                                              "WHERE kind='lead_signal'").fetchall()
                        for signal in (json.loads(row["payload"]),)))
                    db.execute("INSERT INTO projection_migrations VALUES('status_events_v1')")
                # Recompute settlement semantics for rows projected before
                # no-trade/no-redemption was distinguished from pending work.
                # This is idempotent and lets an existing live run converge
                # without replaying its journal or changing payout evidence.
                if not db.execute("SELECT 1 FROM projection_migrations WHERE name='settlement_semantics_v1'").fetchone():
                    for row in db.execute("SELECT run_id,market,asset_id FROM settlement_details").fetchall():
                        self._refresh_settlement(db, row["run_id"], row["market"], row["asset_id"])
                    db.execute("INSERT INTO projection_migrations VALUES('settlement_semantics_v1')")
                # Older projections discarded the settlement reason before it
                # reached the API. Use the indexed journal byte offsets to
                # recover only those settlement records, so terminal
                # no-redemption results can be distinguished from unresolved
                # payouts without scanning whole journals or changing evidence.
                if not db.execute("SELECT 1 FROM projection_migrations WHERE name='settlement_reason_v1'").fetchone():
                    migration_complete = True
                    rows = db.execute("SELECT e.run_id,e.byte_offset,e.asset_id,e.payload,r.path FROM events e "
                                      "JOIN runs r ON r.run_id=e.run_id WHERE e.kind='settlement' "
                                      "AND json_extract(e.payload,'$.reason') IS NULL "
                                      "ORDER BY e.run_id,e.byte_offset").fetchall()
                    for row in rows:
                        try:
                            prior_payload = json.loads(row["payload"])
                            with open(row["path"], "rb") as source:
                                source.seek(row["byte_offset"])
                                raw = source.readline()
                            record = json.loads(raw)
                            if not isinstance(record, dict) or record.get("event") not in ("platform_settlement", "settlement"):
                                migration_complete = False
                                continue
                            projected = _projection({**record, "event": "settlement"})
                            recovered = {**prior_payload,
                                         **{key: value for key, value in projected.items() if value is not None}}
                            recovered = self._migration_identity(db, row["run_id"], recovered) or recovered
                            event_at = _number(record.get("recv_ts"))
                            market = recovered.get("market")
                            asset_id = _asset_from(recovered) or row["asset_id"] or ""
                            if not market or event_at is None:
                                # A valid event with no market identity cannot
                                # have a settlement_details projection. If it
                                # does identify a market, leave the migration
                                # pending when that projection already exists.
                                target = None
                                if market:
                                    market_key = _market_key(db, row["run_id"],
                                        {**recovered, "asset_id": asset_id})
                                    target = db.execute(
                                        "SELECT 1 FROM settlement_details WHERE run_id=? AND asset_id=? AND market=?",
                                        (row["run_id"], asset_id, market_key)).fetchone()
                                if target:
                                    migration_complete = False
                                    continue
                                db.execute("UPDATE events SET payload=?,asset_id=? WHERE run_id=? AND byte_offset=?",
                                           (json.dumps(recovered, allow_nan=False), asset_id,
                                            row["run_id"], row["byte_offset"]))
                                continue
                            asset_id = _asset_from(recovered) or row["asset_id"] or ""
                            db.execute("UPDATE events SET payload=?,asset_id=? WHERE run_id=? AND byte_offset=?",
                                       (json.dumps(recovered, allow_nan=False), asset_id,
                                        row["run_id"], row["byte_offset"]))
                            self._record_settlement(db, row["run_id"], recovered)
                        except (OSError, UnicodeError, ValueError, TypeError, OverflowError):
                            migration_complete = False
                            continue
                    if migration_complete:
                        db.execute("INSERT INTO projection_migrations VALUES('settlement_reason_v1')")

    @contextmanager
    def _connect(self):
        target = self.path.as_uri() + "?mode=ro" if self.readonly else str(self.path)
        db = sqlite3.connect(target, uri=self.readonly, timeout=2)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            with db:
                yield db
        finally:
            db.close()

    @staticmethod
    def _accept_flow_round(db, run_id, record):
        """lead_flow_round -> flow_signals, one row a signal. A restart may
        write the round again: its rows replace the earlier ones. True when
        something was written."""
        market_id = _text(record.get("market_id"))
        round_start = _number(record.get("round_start"))
        rows = record.get("rows")
        if not market_id or round_start is None or not isinstance(rows, list):
            db.execute("UPDATE runs SET invalid_records=invalid_records+1 WHERE run_id=?", (run_id,))
            return False
        capped = 1 if record.get("capped") is True else 0
        # The round's official winner (Gamma), or null when it was not known
        # in time: unknown is never counted as a loss.
        winner = record.get("winner") if record.get("winner") in ("UP", "DOWN") else None
        # Since 12-05 a round comes in parts of up to 100 rows (seq_base = the
        # first row's index); a part replaces only its own rows. A line
        # without parts (before 12-05) is the whole round.
        base = record.get("seq_base")
        parted = isinstance(base, int) and not isinstance(base, bool) and 0 <= base < 100000 \
            and isinstance(record.get("parts"), int) and not isinstance(record.get("parts"), bool)
        base = base if parted else 0
        values = []
        for seq, row in enumerate(rows[:2000], start=base):
            if not isinstance(row, dict):
                continue
            source, direction = row.get("source"), row.get("direction")
            if not isinstance(source, str) or not FLOW_SOURCES_RE.match(source) or direction not in ("UP", "DOWN"):
                continue
            window = _number(row.get("window_trades"))
            values.append((run_id, market_id, _text(record.get("round_id")), round_start, seq, source, direction,
                           *(_number(row.get(k)) for k in ("trade_time_ms", "received_at", "sec_since_open")),
                           _text(row.get("venue")), _number(row.get("net_btc")),
                           int(window) if window is not None else None,
                           *(_number(row.get(k)) for k in ("move_bp", "ask", "other_ask", "band_bp", "signals300",
                                                           "vol300_bp", "fair", "edge", "ask_after")), capped, winner,
                           _number(row.get("ask_after_ms")), _number(row.get("relay_recv_ms"))))
        if parted:
            # The round's earlier writing, whole or in parts: this part's range,
            # and on part 0 everything past the round's new row count too.
            end = base + len(rows) if record.get("part") != 0 else 1 << 30
            db.execute("DELETE FROM flow_signals WHERE run_id=? AND market_id=? AND seq>=? AND seq<?",
                       (run_id, market_id, base, end))
        else:
            db.execute("DELETE FROM flow_signals WHERE run_id=? AND market_id=?", (run_id, market_id))
        db.executemany("INSERT INTO flow_signals VALUES(" + ",".join("?" * 26) + ")", values)
        return bool(values)

    def _prune_flow_signals(self, now=None):
        """Drop flow rows of rounds older than FLOW_KEEP_DAYS (the comparison
        page reads the last week; the trading box keeps every journal line)."""
        cut = (time.time() if now is None else now) - FLOW_KEEP_DAYS * 86400
        try:
            with self._connect() as db:
                if not self._has_table(db, "flow_signals"):
                    return 0
                return db.execute("DELETE FROM flow_signals WHERE round_start < ?", (cut,)).rowcount
        except sqlite3.Error:
            return 0

    def _prune_signal_events(self, now=None):
        """Keep each run's newest SIGNAL_EVENTS_KEPT lead_signal events.

        A run's signals were 94% of the ledger (12-04: 1.2 GB of account 1's
        2 GB, more than pm-ire's memory), and only the newest 20 of a run are
        read (runtime_stats); the statistics read lead_signals, which is kept
        in full. The journal on the trading box keeps every signal, and the
        read offset only moves forward, so a deleted row is never re-read.
        At most once a minute; the freed pages go back in _reclaim_free_pages."""
        if self.readonly:
            return 0
        now = time.monotonic() if now is None else now
        if now - getattr(self, "_signals_pruned_at", -1e9) < SIGNAL_PRUNE_EVERY_SEC:
            return 0
        self._signals_pruned_at = now
        self._prune_flow_signals()
        removed = 0
        try:
            with self._connect() as db:
                for (run_id,) in db.execute("SELECT run_id FROM kind_counts WHERE kind='lead_signal' AND count>?",
                                            (SIGNAL_EVENTS_KEPT,)).fetchall():
                    cut = db.execute("SELECT id FROM events INDEXED BY order_event_page WHERE run_id=? AND kind='lead_signal' "
                                     "ORDER BY id DESC LIMIT 1 OFFSET ?", (run_id, SIGNAL_EVENTS_KEPT - 1)).fetchone()
                    if cut is None:
                        continue
                    gone = db.execute("DELETE FROM events WHERE run_id=? AND kind='lead_signal' AND id<?",
                                      (run_id, cut[0])).rowcount
                    removed += gone
                    # A listed signal row that is gone needs no backfill.
                    db.execute("DELETE FROM identity_pending WHERE run_id=? AND tbl='events' AND rowkey<? "
                               "AND NOT EXISTS (SELECT 1 FROM events e WHERE e.id=identity_pending.rowkey)",
                               (run_id, cut[0]))
        except sqlite3.Error:
            return 0
        return removed

    def _reclaim_free_pages(self):
        """Return space freed by retention pruning to the filesystem.

        Deleting rows only moves pages to SQLite's freelist, so pruning latency
        samples left the file at its high-water mark (70 MB for 36 MB of data).
        VACUUM must run outside a transaction and takes an exclusive lock, so it
        is only attempted when a lot is reclaimable and it is allowed to fail:
        readers use a 2s busy timeout and the next pass will retry.
        """
        if self.readonly:
            return False
        try:
            with self._connect() as db:
                free, total = (db.execute("PRAGMA freelist_count").fetchone()[0],
                               db.execute("PRAGMA page_count").fetchone()[0])
            if total <= 0 or free / total < 0.25 or free < 2000:
                return False
            db = sqlite3.connect(str(self.path), timeout=2, isolation_level=None)
            try:
                db.execute("VACUUM")
            finally:
                db.close()
            return True
        except sqlite3.Error:
            return False

    def register_run(self, run_id, mode, account_id, path, config_revision=None):
        if not isinstance(run_id, str) or not run_id or len(run_id) > 200:
            raise ValueError("Invalid run ID")
        if mode != "live":
            raise ValueError("Invalid run mode")
        if config_revision is not None and (type(config_revision) is not int or config_revision < 0):
            raise ValueError("Invalid config revision")
        values = (mode, account_id, str(Path(path).resolve()), config_revision)
        with self._connect() as db:
            prior = db.execute("SELECT mode,account_id,path,config_revision FROM runs WHERE run_id=?", (run_id,)).fetchone()
            if prior is not None:
                normalized = (prior["mode"], prior["account_id"], prior["path"],
                              int(prior["config_revision"]) if prior["config_revision"] is not None else None)
                if normalized != values:
                    raise ValueError("Run registration is immutable")
                return
            db.execute("INSERT INTO runs(run_id,mode,account_id,path,config_revision,created_at) VALUES(?,?,?,?,?,?)",
                       (run_id, *values, time.time()))

    @staticmethod
    def _run(db, run_id):
        row = db.execute("SELECT * FROM runs WHERE run_id=?", (run_id,)).fetchone()
        if row is None:
            raise KeyError("Run is not registered")
        return row

    @staticmethod
    def _has_table(db, name):
        # Read-only historical APIs can be opened before the new worker migrates a database.
        return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None

    @staticmethod
    def _migration_identity(db, run_id, event):
        """Resolve an old projection/event through the runtime-owned alias map."""
        asset_id = _asset_from(event)
        market_id = event.get("market_id") or event.get("marketId")
        market = event.get("market") or event.get("market_slug") or event.get("marketSlug")
        candidates = []
        for row in db.execute("SELECT market_id,market,asset_id,round_id FROM market_aliases WHERE run_id=?", (run_id,)):
            if asset_id and row["asset_id"] != asset_id:
                continue
            matches_id = market_id and _identity_value(row["asset_id"], row["market_id"]) == market_id
            matches_market = market and market in (row["market"], row["market_id"],
                                                   _identity_value(row["asset_id"], row["market"]),
                                                   _identity_value(row["asset_id"], row["market_id"]))
            if matches_id or matches_market:
                candidates.append(row)
        if len(candidates) != 1:
            return None
        alias = candidates[0]
        result = dict(event)
        result["asset_id"] = result["assetId"] = alias["asset_id"]
        result["market_id"] = _identity_value(alias["asset_id"], alias["market_id"])
        result["market"] = _identity_value(alias["asset_id"], alias["market"])
        result["round_id"] = result.get("round_id") or alias["round_id"]
        return result

    @staticmethod
    def _apply_identity(db, run_id, event):
        """Resolve event identity only from an observed runtime market map.

        A slug, condition id, and round id are deliberately kept separate. If
        the runtime has not published a mapping yet, the unknown fields remain
        null; wall-clock time is never used to infer an old round.
        """
        asset_id = _asset_from(event)
        market_id = event.get("market_id")
        market = event.get("market")
        round_id = event.get("round_id")
        stored_market_id = _identity_key(asset_id, market_id)
        stored_market = _identity_key(asset_id, market)
        row = None
        if asset_id is None and not event.get("asset_identity_invalid"):
            candidates = []
            for candidate in db.execute("SELECT asset_id,market_id,market,round_id FROM market_aliases WHERE run_id=?", (run_id,)):
                candidate_asset = candidate["asset_id"] or None
                if (market_id and _identity_value(candidate_asset, candidate["market_id"]) != market_id
                        or round_id and candidate["round_id"] != round_id
                        or market and market not in (_identity_value(candidate_asset, candidate["market"]),
                                                    _identity_value(candidate_asset, candidate["market_id"]))):
                    continue
                if market_id or market or round_id:
                    candidates.append(candidate)
            if len(candidates) == 1:
                row = candidates[0]
                asset_id = row["asset_id"] or None
                event["asset_id"] = event["assetId"] = asset_id
        if row is None and market_id and asset_id is not None:
            row = db.execute("SELECT market_id,market,round_id FROM market_aliases "
                             "WHERE run_id=? AND asset_id=? AND market_id=?", (run_id, asset_id, stored_market_id)).fetchone()
        if row is None and market and asset_id is not None:
            rows = db.execute("SELECT market_id,market,round_id FROM market_aliases "
                              "WHERE run_id=? AND asset_id=? AND market=? LIMIT 2", (run_id, asset_id, stored_market)).fetchall()
            if len(rows) == 1:
                row = rows[0]
        if row is None and round_id and asset_id is not None:
            rows = db.execute("SELECT market_id,market,round_id FROM market_aliases "
                              "WHERE run_id=? AND asset_id=? AND round_id=? LIMIT 2", (run_id, asset_id, round_id)).fetchall()
            if len(rows) == 1:
                row = rows[0]
        if row is None:
            return event
        if ((market_id and _identity_value(asset_id, row["market_id"]) != market_id)
                or (round_id and row["round_id"] and row["round_id"] != round_id)):
            return event
        event["market_id"] = event.get("market_id") or _identity_value(asset_id, row["market_id"])
        # The observed runtime map is authoritative when a legacy slug and a
        # condition id disagree; never preserve a mixed identity pair.
        event["market"] = _identity_value(asset_id, row["market"])
        # The runtime mapping is authoritative. Never keep a conflicting
        # event round paired with the mapped market condition.
        event["round_id"] = row["round_id"] or event.get("round_id")
        return event

    @staticmethod
    def _revision_identity(db, run_id, event):
        """Fill omitted revision identity only when one observed entity matches."""
        if event["event"] == "fill" and event.get("trade_id") and event.get("order_id"):
            rows = db.execute("SELECT rowid,payload FROM trade_details WHERE run_id=? "
                              "AND json_extract(payload,'$.trade_id')=? AND json_extract(payload,'$.order_id')=?",
                              (run_id, event["trade_id"], event["order_id"])).fetchall()
        elif event["event"] == "order" and event.get("client_order_id"):
            rows = db.execute("SELECT rowid,payload FROM order_details WHERE run_id=? "
                              "AND json_extract(payload,'$.client_order_id')=?",
                              (run_id, event["client_order_id"])).fetchall()
        else:
            return None
        candidates = []
        for row in rows:
            prior = json.loads(row["payload"])
            if any(left is not None and right is not None and left != right
                   for left, right in zip(_business_identity(event), _business_identity(prior))):
                continue
            candidates.append((row["rowid"], prior))
        if len(candidates) != 1 or event.get("asset_identity_invalid"):
            return None
        rowid, prior = candidates[0]
        for key in ("asset_id", "assetId", "market_id", "market", "round_id"):
            if event.get(key) is None and prior.get(key) is not None:
                event[key] = prior[key]
        return rowid

    @staticmethod
    def _note_pending(db, run_id, table, key, event):
        """List a row a later market map may still complete (no slug, round or
        market id yet), or drop it from the list once it has all three. A row
        with no market id, slug or round at all names no market: nothing can
        ever map it."""
        market_id, market, round_id = event.get("market_id"), event.get("market"), event.get("round_id")
        complete = bool(market_id and round_id and market and market != market_id)
        if complete or not (market_id or market or round_id):
            db.execute("DELETE FROM identity_pending WHERE run_id=? AND tbl=? AND rowkey=?", (run_id, table, key))
        else:
            db.execute("INSERT INTO identity_pending VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,tbl,rowkey) DO UPDATE SET "
                       "market_id=excluded.market_id,market=excluded.market,round_id=excluded.round_id",
                       (run_id, table, key, market_id, market, round_id))

    @staticmethod
    def _backfill_identity(db, run_id, market_id, asset_id=None):
        """Backfill events emitted before the first platform_status snapshot."""
        if not asset_id:
            return
        aliases = db.execute("SELECT market_id,market,round_id FROM market_aliases "
                             "WHERE run_id=? AND asset_id=? AND market_id=?", (run_id, asset_id, market_id)).fetchone()
        if aliases is None:
            return

        canonical, old_key, round_id = aliases["market"], aliases["market_id"], aliases["round_id"]
        if canonical and old_key and canonical != old_key:
            # Databases created before asset columns existed contain legacy
            # rows with the column default ``btc``. Re-home one unambiguous
            # legacy key to the runtime-owned asset before normal merging;
            # an existing BTC alias makes the row intentionally ambiguous.
            # A legacy slug carries the asset in its runtime market name and
            # can be moved safely. A bare condition id has no asset evidence,
            # so leave that row untouched rather than guessing its owner.
            legacy_keys = [value for value in (_identity_value(asset_id, canonical),)
                           if isinstance(value, str) and value
                           and re.fullmatch(fr"{re.escape(asset_id)}-updown-5m-[0-9]+", value)]
            for table in ("markets", "market_details"):
                candidates = db.execute(
                    f"SELECT * FROM {table} WHERE run_id=? AND asset_id='btc' "
                    f"AND market IN ({','.join('?' for _ in legacy_keys)})",
                    (run_id, *legacy_keys)).fetchall()
                if len(candidates) != 1:
                    continue
                legacy = candidates[0]
                if db.execute("SELECT 1 FROM market_aliases WHERE run_id=? AND asset_id='btc' AND market=? LIMIT 1",
                              (run_id, legacy["market"])).fetchone():
                    continue
                target = db.execute(f"SELECT * FROM {table} WHERE run_id=? AND asset_id=? AND market=?",
                                    (run_id, asset_id, canonical)).fetchone()
                if target is None:
                    db.execute(f"UPDATE {table} SET market=?,asset_id=?,round_id=COALESCE(round_id,?) "
                               "WHERE run_id=? AND asset_id='btc' AND market=?",
                               (canonical, asset_id, round_id, run_id, legacy["market"]))
                elif table == "markets":
                    db.execute("UPDATE markets SET fills=fills+?,settled=MAX(settled,?),round_id=COALESCE(round_id,?) "
                               "WHERE run_id=? AND asset_id=? AND market=?",
                               (legacy["fills"], legacy["settled"], round_id, run_id, asset_id, canonical))
                    db.execute("DELETE FROM markets WHERE run_id=? AND asset_id='btc' AND market=?",
                               (run_id, legacy["market"]))
                else:
                    db.execute("UPDATE market_details SET turnover=turnover+?,pnl=COALESCE(pnl,?),"
                               "status=CASE WHEN ?='已结算' THEN ? ELSE status END,"
                               "round_id=COALESCE(round_id,?),last_time=MAX(last_time,?) "
                               "WHERE run_id=? AND asset_id=? AND market=?",
                               (legacy["turnover"], legacy["pnl"], legacy["status"], legacy["status"],
                                round_id, legacy["last_time"], run_id, asset_id, canonical))
                    db.execute("DELETE FROM market_details WHERE run_id=? AND asset_id='btc' AND market=?",
                               (run_id, legacy["market"]))
            # Events without market_slug may have created a temporary
            # condition-id bucket before the runtime map arrived. Merge that
            # bucket into the canonical slug instead of splitting fills or
            # making the later settlement look untraded.
            old_market = db.execute("SELECT * FROM markets WHERE run_id=? AND asset_id=? AND market=?",
                                    (run_id, asset_id, old_key)).fetchone()
            new_market = db.execute("SELECT * FROM markets WHERE run_id=? AND asset_id=? AND market=?",
                                    (run_id, asset_id, canonical)).fetchone()
            if old_market and new_market:
                db.execute("UPDATE markets SET fills=fills+?,settled=MAX(settled,?),round_id=COALESCE(round_id,?) "
                           "WHERE run_id=? AND asset_id=? AND market=?",
                           (old_market["fills"], old_market["settled"], round_id, run_id, asset_id, canonical))
                db.execute("DELETE FROM markets WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, old_key))
            elif old_market:
                db.execute("UPDATE markets SET market=?,round_id=? WHERE run_id=? AND asset_id=? AND market=?",
                           (canonical, round_id, run_id, asset_id, old_key))
            old_detail = db.execute("SELECT * FROM market_details WHERE run_id=? AND asset_id=? AND market=?",
                                    (run_id, asset_id, old_key)).fetchone()
            new_detail = db.execute("SELECT * FROM market_details WHERE run_id=? AND asset_id=? AND market=?",
                                    (run_id, asset_id, canonical)).fetchone()
            if old_detail and new_detail:
                db.execute("UPDATE market_details SET turnover=turnover+?,pnl=COALESCE(pnl,?),"
                           "round_id=COALESCE(round_id,?),last_time=MAX(last_time,?) "
                           "WHERE run_id=? AND asset_id=? AND market=?",
                           (old_detail["turnover"], old_detail["pnl"], round_id,
                            old_detail["last_time"], run_id, asset_id, canonical))
                db.execute("DELETE FROM market_details WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, old_key))
            elif old_detail:
                db.execute("UPDATE market_details SET market=?,round_id=? WHERE run_id=? AND asset_id=? AND market=?",
                           (canonical, round_id, run_id, asset_id, old_key))
        db.execute("UPDATE markets SET round_id=COALESCE(round_id,?) WHERE run_id=? AND asset_id=? AND market=?",
                   (round_id, run_id, asset_id, canonical))
        db.execute("UPDATE market_details SET round_id=COALESCE(round_id,?) WHERE run_id=? AND asset_id=? AND market=?",
                   (round_id, run_id, asset_id, canonical))

        def update_payload(payload):
            try:
                event = json.loads(payload)
            except (TypeError, ValueError):
                return payload, False
            before = (event.get("asset_id"), event.get("market_id"), event.get("market"), event.get("round_id"))
            Ledger._apply_identity(db, run_id, event)
            after = (event.get("asset_id"), event.get("market_id"), event.get("market"), event.get("round_id"))
            return (json.dumps(event, allow_nan=False), before != after)

        # Only rows still missing part of their identity can change, and they
        # are listed in identity_pending as they are written (_note_pending):
        # this reads that list, never the run. Reading every row of the run
        # here cost 53 s and ~300 MB a round on a 17 h run (account 2,
        # 2026-12-03) and starved the console under its memory limit.
        names = {value for value in (
            _identity_value(asset_id, market_id), _identity_value(asset_id, old_key),
            _identity_value(asset_id, canonical), market_id, old_key, canonical) if isinstance(value, str) and value}
        for pending in db.execute("SELECT tbl,rowkey,market_id,market,round_id FROM identity_pending WHERE run_id=?",
                                  (run_id,)).fetchall():
            if not (pending["market_id"] in names or pending["market"] in names
                    or (round_id and pending["round_id"] == round_id)):
                continue
            table, key = pending["tbl"], pending["rowkey"]
            where = "id=?" if table == "events" else "rowid=?"
            row = db.execute(f"SELECT payload FROM {table} WHERE {where}", (key,)).fetchone()
            if row is None:
                db.execute("DELETE FROM identity_pending WHERE run_id=? AND tbl=? AND rowkey=?", (run_id, table, key))
                continue
            payload, changed = update_payload(row["payload"])
            if changed:
                db.execute(f"UPDATE {table} SET payload=?,asset_id=? WHERE {where}",
                           (payload, _asset_from(json.loads(payload)) or "", key))
            Ledger._note_pending(db, run_id, table, key, json.loads(payload))
        # A settlement can arrive before the status snapshot and initially be
        # keyed by condition id. Move it to the canonical slug without losing
        # the already projected status or payout evidence.
        for row in db.execute("SELECT market,asset_id,payload FROM settlement_details "
                              "WHERE run_id=? AND asset_id IN (?, '') AND (market_id=? OR market=?)",
                              (run_id, asset_id, _identity_value(asset_id, market_id), canonical)).fetchall():
            payload, changed = update_payload(row["payload"])
            event = json.loads(payload)
            if _asset_from(event) != asset_id:
                continue
            target_market = _market_key(db, run_id, event)
            if event.get("market") and target_market != row["market"]:
                conflict = db.execute("SELECT 1 FROM settlement_details WHERE run_id=? AND asset_id=? AND market=?",
                                      (run_id, asset_id, target_market)).fetchone()
                if conflict is None:
                    db.execute("UPDATE settlement_details SET market=?,market_id=?,round_id=?,payload=?,asset_id=? "
                               "WHERE run_id=? AND asset_id=? AND market=?",
                               (target_market, event.get("market_id"), event.get("round_id"), payload, asset_id,
                                run_id, row["asset_id"], row["market"]))
                else:
                    # Merge payout evidence before removing a temporary condition
                    # bucket; a pending canonical row must not erase confirmation.
                    Ledger._record_settlement(db, run_id, event)
                    db.execute("DELETE FROM settlement_details WHERE run_id=? AND asset_id=? AND market=?",
                               (run_id, row["asset_id"], row["market"]))
            elif changed:
                db.execute("UPDATE settlement_details SET market_id=?,round_id=?,payload=? WHERE run_id=? AND asset_id=? AND market=?",
                           (event.get("market_id"), event.get("round_id"), payload, run_id, asset_id, row["market"]))

    def _accept_runtime(self, db, run_id, at, runtime):
        """Keep the newest runtime of a run, map its markets, and give verified
        settlements their coverage once the runtime shows it. A status line is
        written every 2 s: the market map writes and backfills only an alias
        that is new or changed, and the settlement pass reads only verified
        settlements still without coverage (it refreshed every verified one,
        every line)."""
        accepted = db.execute("""INSERT INTO platform_runtime VALUES(?,?,?)
            ON CONFLICT(run_id) DO UPDATE SET source_at=excluded.source_at,payload=excluded.payload
            WHERE excluded.source_at>=platform_runtime.source_at""",
                              (run_id, at, json.dumps(runtime, allow_nan=False))).rowcount
        if not accepted:
            return
        # The run's own journal says it is record-only (cli --record-only).
        # Set once: one run never changes mode.
        if runtime.get("run_mode") == "record_only":
            db.execute("UPDATE runs SET run_mode='record_only' WHERE run_id=? AND run_mode!='record_only'", (run_id,))
        self._map_identities(db, run_id, _runtime_identities(runtime))
        # A settlement can be emitted before the next status snapshot. Revisit
        # verified settlements still without coverage once positions arrive;
        # one with coverage is final and was refreshed when it got it.
        for settlement in db.execute(
                "SELECT market,market_id,asset_id,round_id,payload FROM settlement_details "
                "WHERE run_id=? AND verified=1 AND json_extract(payload,'$.coverage') IS NULL", (run_id,)).fetchall():
            payload = json.loads(settlement["payload"])
            coverage = self._coverage_from_runtime(runtime, settlement["market_id"],
                _market_value(settlement["asset_id"], settlement["market"]),
                settlement["round_id"], settlement["asset_id"])
            if coverage is None:
                continue
            payload["coverage"] = coverage
            db.execute("UPDATE settlement_details SET payload=? WHERE run_id=? AND market=?",
                       (json.dumps(payload, allow_nan=False), run_id, settlement["market"]))
            self._refresh_settlement(db, run_id, settlement["market"], settlement["asset_id"])
            self._bump_version(db)

    @staticmethod
    def _bump_version(db):
        """Mark a change that the console's cached views (lead_stats, rounds,
        events) depend on. A status line alone does not bump it."""
        db.execute("UPDATE data_version SET version=version+1 WHERE id=1")

    def data_version(self):
        """The ledger's content version: moves on every business write, not on
        a platform_status line. Readers cache heavy views under it."""
        with self._connect() as db:
            if not self._has_table(db, "data_version"):
                return None
            row = db.execute("SELECT version FROM data_version WHERE id=1").fetchone()
            return row[0] if row else None

    @classmethod
    def _map_identities(cls, db, run_id, identities):
        """market_aliases from a runtime's (asset, market id, name, round)
        identities; backfill rows projected before a mapping was known."""
        changed_identity_ids = set()
        for asset_id, identity_id, identity_name, identity_round in identities:
            stored_id = _identity_key(asset_id, identity_id)
            stored_name = _identity_key(asset_id, identity_name)
            prior_alias = db.execute(
                "SELECT market,round_id FROM market_aliases WHERE run_id=? AND asset_id=? AND market_id=?",
                (run_id, asset_id, stored_id)).fetchone()
            if (prior_alias is not None and prior_alias["market"] == stored_name
                    and (identity_round is None or prior_alias["round_id"] == identity_round)):
                continue
            db.execute("INSERT INTO market_aliases(run_id,market_id,market,asset_id,round_id) VALUES(?,?,?,?,?) "
                       "ON CONFLICT(run_id,market_id) DO UPDATE SET market=excluded.market,"
                       "asset_id=excluded.asset_id,round_id=COALESCE(excluded.round_id,market_aliases.round_id)",
                       (run_id, stored_id, stored_name, asset_id, identity_round))
            changed_identity_ids.add((stored_id, asset_id))
        # Only scan historical projection rows when an observed identity
        # actually adds or changes a market/round mapping.
        for identity_id, identity_asset in changed_identity_ids:
            cls._backfill_identity(db, run_id, identity_id, identity_asset)
        if changed_identity_ids:
            cls._bump_version(db)

    @staticmethod
    def _fingerprints(source, offset, prefix_length):
        source.seek(0)
        prefix = hashlib.sha256(source.read(prefix_length)).hexdigest()
        source.seek(max(0, offset - 256))
        tail = hashlib.sha256(source.read(min(offset, 256))).hexdigest()
        return prefix, tail

    def ingest(self, run_id, *, max_bytes=1048576, max_records=2000):
        max_bytes = max(1, min(int(max_bytes), 8 * 1048576))
        max_records = max(1, min(int(max_records), 10000))
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            run = self._run(db, run_id)
            offset = run["byte_offset"]
            result = {"run_id": run_id, "records": 0, "inserted": 0, "bytes": 0,
                      "byte_offset": offset, "pending": False, "error": run["source_error"]}
            pruned_latency_runs = False
            if run["source_error"] and run["source_error"] != JOURNAL_REWRITTEN:
                return result
            try:
                source = open(run["path"], "rb")
            except FileNotFoundError:
                result["pending"] = True
                return result
            with source:
                stat = os.fstat(source.fileno())
                result.update(source_bytes=stat.st_size, lag_bytes=max(0, stat.st_size-offset))
                identity = f"{stat.st_dev}:{stat.st_ino}"
                prefix, tail = self._fingerprints(source, offset, run["prefix_length"])
                # The content fingerprints decide. A new inode with the same bytes
                # is the same journal copied (the 2026-10-10 server move); it was
                # flagged for good and the statistics read 统计待核对 ever since.
                same_content = stat.st_size >= offset and (
                    not offset or (prefix == run["prefix_hash"] and tail == run["tail_hash"]))
                if not same_content or (run["source_identity"] is not None and identity != run["source_identity"]
                                        and not offset):
                    result["error"] = JOURNAL_REWRITTEN
                    db.execute("UPDATE runs SET source_error=? WHERE run_id=?", (result["error"], run_id))
                    if result["error"] != run["source_error"]:
                        self._bump_version(db)
                    return result
                result["error"] = None
                db.execute("UPDATE runs SET source_identity=?, source_error=NULL WHERE run_id=?", (identity, run_id))
                source.seek(offset)
                block = source.read(max_bytes)
                cursor = 0
                latency_metrics = set()
                while result["records"] < max_records:
                    end = block.find(b"\n", cursor)
                    if end < 0:
                        break
                    raw = block[cursor:end]
                    record_offset = offset + cursor
                    cursor = end + 1
                    result["records"] += 1
                    try:
                        record = json.loads(raw)
                        if not isinstance(record, dict):
                            raise ValueError("Record must be an object")
                    except (UnicodeDecodeError, ValueError):
                        db.execute("UPDATE runs SET invalid_records=invalid_records+1 WHERE run_id=?", (run_id,))
                        continue
                    kind = record.get("event")
                    aliases = {"platform_error": "error", "platform_stopped": "stopped", "platform_settlement": "settlement",
                               "order_abandoned": "error"}
                    if isinstance(kind, str) and kind in aliases:
                        source_event = kind
                        kind = aliases[kind]
                        record = {**record, "event": kind, "source_event": source_event}
                    if kind == "latency":
                        metric, duration, at = record.get("metric"), _number(record.get("duration_ms")), _number(record.get("recv_ts"))
                        event_mode = record.get("mode")
                        if (metric in LATENCY_METRICS and duration is not None and duration >= 0
                                and at is not None and at > 0
                                and (event_mode is None or event_mode == "live")):
                            db.execute("INSERT OR IGNORE INTO latency_samples VALUES(?,?,?,?,?)",
                                       (run_id, metric, record_offset, at, duration))
                            latency_metrics.add(metric)
                        continue
                    if kind == "lead_flow_round":
                        if self._accept_flow_round(db, run_id, record):
                            self._bump_version(db)
                        continue
                    if kind == "platform_status":
                        runtime = _runtime_projection(record.get("runtime"), run["mode"])
                        at = _number(record.get("recv_ts"))
                        if runtime is None or at is None or at <= 0:
                            db.execute("UPDATE runs SET invalid_records=invalid_records+1 WHERE run_id=?", (run_id,))
                            continue
                        self._accept_runtime(db, run_id, at, runtime)
                        continue
                    if not isinstance(kind, str) or kind not in EVENT_KINDS:
                        continue
                    projected = _projection(record)
                    self._apply_identity(db, run_id, projected)
                    self._revision_identity(db, run_id, projected)
                    if kind == "resolved":
                        resolved_market_key = _market_key(db, run_id, projected) if projected.get("market") else None
                        prior_market = db.execute("SELECT fills FROM markets WHERE run_id=? AND asset_id=? AND market=?",
                                                  (run_id, projected.get("asset_id") or "", resolved_market_key)).fetchone() \
                            if resolved_market_key else None
                        projected["has_observed_fills"] = bool(prior_market and prior_market["fills"])
                        if not projected["has_observed_fills"]:
                            projected["pnl"] = None
                    stable_id = None
                    for key in ("event_id", "eventId") + (("fill_id", "trade_id", "tradeId") if kind == "fill" else ()):
                        candidate = record.get(key)
                        if isinstance(candidate, (str, int)) and not isinstance(candidate, bool) and str(candidate):
                            stable_id = f"{key}:{candidate}"
                            if (kind == "fill" and key not in ("event_id", "eventId")) or kind in ("lead_order", "lead_exit_shadow", "lead_retry_shadow"):
                                # A trade id identifies the economic fill, not
                                # one status/fee update of it; a lead_order's
                                # event id names the order, and a restart may
                                # rewrite it with newer fields (upserted below).
                                stable_id += ":" + hashlib.sha256(json.dumps(projected, sort_keys=True).encode()).hexdigest()
                            break
                    asset_id = projected.get("asset_id") or ""
                    if stable_id:
                        stable_id = _economic_key(projected, stable_id)
                    cursor_row = db.execute("INSERT OR IGNORE INTO events(run_id,byte_offset,kind,stable_id,asset_id,payload) VALUES(?,?,?,?,?,?)",
                                            (run_id, record_offset, kind, stable_id, asset_id, json.dumps(projected, allow_nan=False)))
                    if not cursor_row.rowcount:
                        db.execute("UPDATE runs SET duplicate_records=duplicate_records+1 WHERE run_id=?", (run_id,))
                        continue
                    self._note_pending(db, run_id, "events", cursor_row.lastrowid, projected)
                    result["inserted"] += 1
                    self._accumulate(db, run_id, projected)
                    self._bump_version(db)
                    if kind == "lead_signal":
                        db.execute("INSERT OR IGNORE INTO lead_signals VALUES(?,?,?,?,?,?)",
                                   (run_id, record_offset, _signal_time(projected), projected.get("outcome"),
                                    _signal_bucket(projected), projected.get("signal_source")))
                new_offset = offset + cursor
                for metric in latency_metrics:
                    db.execute("""DELETE FROM latency_samples WHERE run_id=? AND byte_offset IN
                        (SELECT byte_offset FROM latency_samples WHERE run_id=? AND metric=?
                         ORDER BY time DESC,byte_offset DESC LIMIT -1 OFFSET ?)""",
                               (run_id, run_id, metric, LATENCY_LIMIT))
                # The per-metric cap above is scoped to one run, so the table still
                # grew without bound as runs accumulated. Drop whole older runs, but
                # only once per ingest pass and only when there is something to drop:
                # the full DELETE scans 243k rows and costs ~44ms even as a no-op,
                # while the distinct-run probe is an index lookup.
                if not pruned_latency_runs:
                    # Rank runs that actually hold samples: a newer run with no
                    # latency rows would otherwise consume a retention slot. The
                    # ranking reads `runs` (14 rows) and probes the sample table
                    # once per candidate by primary key, instead of DISTINCT over
                    # 243k rows, which costs ~20ms even when nothing is stale.
                    ranked = [row[0] for row in db.execute(
                        "SELECT run_id FROM runs ORDER BY created_at DESC")]
                    kept = 0
                    for candidate in ranked:
                        has_samples = db.execute(
                            "SELECT 1 FROM latency_samples WHERE run_id=? LIMIT 1", (candidate,)).fetchone()
                        if not has_samples:
                            continue
                        kept += 1
                        if kept > LATENCY_RUN_RETENTION:
                            db.execute("DELETE FROM latency_samples WHERE run_id=?", (candidate,))
                    pruned_latency_runs = True
                if not cursor and len(block) == max_bytes and b"\n" not in block:
                    result["error"] = "Journal line exceeds ingestion byte budget"
                prefix_length = min(new_offset, 256)
                prefix, tail = self._fingerprints(source, new_offset, prefix_length)
                db.execute("""UPDATE runs SET byte_offset=?,prefix_length=?,prefix_hash=?,tail_hash=?,
                    record_count=record_count+?,event_count=event_count+?,source_error=? WHERE run_id=?""",
                           (new_offset, prefix_length, prefix, tail, result["records"], result["inserted"], result["error"], run_id))
                # A view's staleness flag reads source_error and invalid_records.
                after = db.execute("SELECT invalid_records FROM runs WHERE run_id=?", (run_id,)).fetchone()[0]
                if result["error"] != run["source_error"] or after != run["invalid_records"]:
                    self._bump_version(db)
                size = os.fstat(source.fileno()).st_size
                result.update(bytes=cursor, byte_offset=new_offset, source_bytes=size,
                              lag_bytes=max(0, size-new_offset), pending=new_offset < size)
                return result

    @staticmethod
    def _source_stamp(path):
        stat = Path(path).stat()
        return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)

    def ingest_if_changed(self, run_id, **limits):
        """Single-writer worker fast path; pending/error sources always recheck.

        Metadata changes still pass through ingest's identity and content checks.
        Cache only a stable, caught-up source, bounded across historical runs.
        Ordinary ingest remains uncached for callers sharing a writer database.
        """
        cached = self._idle_sources.pop(run_id, None)
        if cached:
            path, stamp, result = cached
            try:
                if self._source_stamp(path) == stamp:
                    self._idle_sources[run_id] = cached
                    return {**result, "records": 0, "inserted": 0, "bytes": 0}
            except OSError:
                pass
        else:
            with self._connect() as db:
                path = self._run(db, run_id)["path"]
        try:
            before = self._source_stamp(path)
        except OSError:
            before = None
        result = self.ingest(run_id, **limits)
        self._prune_signal_events()
        self._reclaim_free_pages()
        if not result["pending"] and not result["error"] and before is not None:
            try:
                if before == self._source_stamp(path):
                    self._idle_sources[run_id] = (path, before, dict(result))
                    while len(self._idle_sources) > 256:
                        self._idle_sources.popitem(last=False)
            except OSError:
                pass
        return result

    @staticmethod
    def _accumulate(db, run_id, event):
        kind, market = event["event"], event["market"]
        asset_id = _asset_from(event) or ""
        market_key = _market_key(db, run_id, event)
        if kind == "fill" and event.get("trade_status") and event.get("trade_id") and event.get("order_id"):
            Ledger._accumulate_trade(db, run_id, event)
            return
        db.execute("INSERT INTO kind_counts VALUES(?,?,1) ON CONFLICT(run_id,kind) DO UPDATE SET count=count+1", (run_id, kind))
        # A signal is not trading activity: no market row, so a round that only
        # saw signals never enters market summaries or settlement handover.
        if kind == "lead_signal":
            return
        if kind == "lead_retry_shadow":
            if event.get("market_id"):
                db.execute("""INSERT INTO lead_retry_shadows(run_id,market_id,round_start,recv_ts,payload) VALUES(?,?,?,?,?)
                    ON CONFLICT(run_id,market_id) DO UPDATE SET round_start=excluded.round_start,recv_ts=excluded.recv_ts,
                    payload=excluded.payload""",
                           (run_id, event["market_id"], event.get("round_start"), event.get("time") or 0,
                            json.dumps(event, allow_nan=False)))
            return
        if kind == "lead_exit_shadow":
            if event.get("market_id"):
                db.execute("""INSERT INTO lead_exit_shadows(run_id,market_id,round_start,recv_ts,payload) VALUES(?,?,?,?,?)
                    ON CONFLICT(run_id,market_id) DO UPDATE SET round_start=excluded.round_start,recv_ts=excluded.recv_ts,
                    payload=excluded.payload""",
                           (run_id, event["market_id"], event.get("round_start"), event.get("time") or 0,
                            json.dumps(event, allow_nan=False)))
            return
        # One row per order; a rewrite under the same key (a restart) replaces it.
        if kind == "lead_order":
            if event.get("client_order_id"):
                db.execute("""INSERT INTO lead_orders(run_id,client_order_id,market_id,round_start,recv_ts,payload)
                    VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,client_order_id) DO UPDATE SET
                    market_id=excluded.market_id,round_start=excluded.round_start,recv_ts=excluded.recv_ts,
                    payload=excluded.payload""",
                           (run_id, event["client_order_id"], event.get("market_id"), event.get("round_start"),
                            event.get("time") or 0, json.dumps(event, allow_nan=False)))
            return
        if kind == "fill" and event["is_maker"] is False:
            db.execute("INSERT INTO kind_counts VALUES(?,'taker_fill',1) ON CONFLICT(run_id,kind) DO UPDATE SET count=count+1", (run_id,))
        if kind == "order" and event["client_order_id"] and event["status"]:
            prior_id = Ledger._revision_identity(db, run_id, event)
            prior = db.execute("SELECT * FROM order_details WHERE rowid=?", (prior_id,)).fetchone() if prior_id else None
            order_key = prior["client_order_id"] if prior else _economic_key(event, event["client_order_id"])
            accepted = bool(event["order_id"] and event["status"] in ("OPEN", "PARTIAL", "FILLED"))
            cancelled = event["status"] == "CANCELLED"
            for name, seen, existing in (("quote", accepted, prior["accepted"] if prior else False),
                                         ("cancel", cancelled, prior["cancelled"] if prior else False)):
                if seen and not existing:
                    db.execute("INSERT INTO kind_counts VALUES(?,?,1) ON CONFLICT(run_id,kind) DO UPDATE SET count=count+1",
                               (run_id, name))
            updated_at = event["updated_at"] if event["updated_at"] is not None else event["time"] or 0
            payload = json.dumps(event, allow_nan=False)
            if prior and updated_at < prior["updated_at"]:
                updated_at, payload = prior["updated_at"], prior["payload"]
            db.execute("""INSERT INTO order_details
                (run_id,client_order_id,asset_id,accepted,cancelled,updated_at,payload) VALUES(?,?,?,?,?,?,?) ON CONFLICT(run_id,client_order_id)
                DO UPDATE SET accepted=excluded.accepted,cancelled=excluded.cancelled,
                updated_at=excluded.updated_at,payload=excluded.payload""",
                       (run_id, order_key, asset_id, int(accepted or bool(prior and prior["accepted"])),
                        int(cancelled or bool(prior and prior["cancelled"])), updated_at, payload))
            rowid = db.execute("SELECT rowid FROM order_details WHERE run_id=? AND client_order_id=?",
                               (run_id, order_key)).fetchone()[0]
            Ledger._note_pending(db, run_id, "order_details", rowid, json.loads(payload))
        if market:
            db.execute("INSERT OR IGNORE INTO markets(run_id,market,asset_id,round_id) VALUES(?,?,?,?)",
                       (run_id, market_key, asset_id, event.get("round_id")))
            db.execute("UPDATE markets SET round_id=COALESCE(round_id,?) WHERE run_id=? AND asset_id=? AND market=?",
                       (event.get("round_id"), run_id, asset_id, market_key))
            db.execute("INSERT INTO market_details(run_id,market,asset_id,round_id,last_time) VALUES(?,?,?,?,?) "
                       "ON CONFLICT(run_id,market) DO UPDATE SET round_id=COALESCE(excluded.round_id,market_details.round_id),"
                       "asset_id=excluded.asset_id,last_time=MAX(last_time,excluded.last_time)",
                       (run_id, market_key, asset_id, event.get("round_id"), event["time"] or 0))
        if kind == "fill":
            db.execute("""UPDATE runs SET fill_count=fill_count+1,fill_notional=fill_notional+?,
                missing_notional=missing_notional+?,known_fees=known_fees+?,missing_fees=missing_fees+? WHERE run_id=?""",
                       (event["amount"] or 0, int(event["amount"] is None), event["fee"] or 0, int(event["fee"] is None), run_id))
            if market:
                db.execute("UPDATE markets SET fills=fills+1 WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, market_key))
                db.execute("UPDATE market_details SET turnover=turnover+? WHERE run_id=? AND asset_id=? AND market=?", (event["amount"] or 0, run_id, asset_id, market_key))
        elif kind == "resolved" and market:
            # Legacy market resolution is not proof of a payout, receipt, or
            # reconciled cost basis. Keep it as pending history until a
            # platform_settlement event supplies the required evidence.
            row = db.execute("SELECT fills,settled FROM markets WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, market_key)).fetchone()
            if not row["fills"]:
                db.execute("UPDATE market_details SET status='无成交' WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, market_key))
            elif not row["settled"]:
                db.execute("UPDATE market_details SET status='待结算',pnl=NULL WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, market_key))
        elif kind == "settlement" and market:
            Ledger._record_settlement(db, run_id, event)
        elif kind in {"stopped", "unresolved"} and market:
            db.execute("UPDATE market_details SET status='未结算（已停止）' WHERE run_id=? AND asset_id=? AND market=? AND pnl IS NULL", (run_id, asset_id, market_key))

    @staticmethod
    def _accumulate_trade(db, run_id, event):
        """A trade's status changes its contribution, never creates a second fill."""
        prior_id = Ledger._revision_identity(db, run_id, event)
        row = db.execute("SELECT * FROM trade_details WHERE rowid=?", (prior_id,)).fetchone() if prior_id else None
        asset_id = _asset_from(event) or ""
        trade_key = row["trade_id"] if row else _economic_key(event, event["trade_id"])
        order_key = row["order_id"] if row else _economic_key(event, event["order_id"])
        prior = json.loads(row["payload"]) if row else None
        event = _trade_revision(prior, event)
        if event is None:
            return
        for item, sign in ((prior, -1), (event, 1)):
            if item is None or item["trade_status"] == "FAILED":
                continue
            amount, fee, market = item.get("amount"), item.get("fee"), item.get("market")
            db.execute("""UPDATE runs SET fill_count=fill_count+?,fill_notional=fill_notional+?,
                missing_notional=missing_notional+?,known_fees=known_fees+?,missing_fees=missing_fees+? WHERE run_id=?""",
                       (sign, sign * (amount or 0), sign * int(amount is None), sign * (fee or 0), sign * int(fee is None), run_id))
            for kind in (["fill", "taker_fill"] if item.get("is_maker") is False else ["fill"]):
                db.execute("INSERT INTO kind_counts VALUES(?,?,?) ON CONFLICT(run_id,kind) DO UPDATE SET count=count+excluded.count",
                           (run_id, kind, sign))
            if market:
                market_key = _market_key(db, run_id, item)
                db.execute("INSERT OR IGNORE INTO markets(run_id,market,asset_id,round_id) VALUES(?,?,?,?)",
                           (run_id, market_key, asset_id, item.get("round_id")))
                db.execute("UPDATE markets SET round_id=COALESCE(round_id,?) WHERE run_id=? AND asset_id=? AND market=?",
                           (item.get("round_id"), run_id, asset_id, market_key))
                db.execute("UPDATE markets SET fills=fills+? WHERE run_id=? AND asset_id=? AND market=?", (sign, run_id, asset_id, market_key))
                db.execute("INSERT OR IGNORE INTO market_details(run_id,market,asset_id,round_id,last_time) VALUES(?,?,?,?,?)",
                           (run_id, market_key, asset_id, item.get("round_id"), item.get("time") or 0))
                db.execute("UPDATE market_details SET round_id=COALESCE(?,round_id),turnover=turnover+?,"
                           "last_time=MAX(last_time,?) WHERE run_id=? AND asset_id=? AND market=?",
                           (item.get("round_id"), sign * (amount or 0), item.get("time") or 0, run_id, asset_id, market_key))
        db.execute("INSERT INTO trade_details(run_id,trade_id,order_id,asset_id,payload) VALUES(?,?,?,?,?) ON CONFLICT(run_id,trade_id,order_id) DO UPDATE SET payload=excluded.payload,asset_id=excluded.asset_id",
                   (run_id, trade_key, order_key, asset_id, json.dumps(event, allow_nan=False)))
        rowid = db.execute("SELECT rowid FROM trade_details WHERE run_id=? AND trade_id=? AND order_id=?",
                           (run_id, trade_key, order_key)).fetchone()[0]
        Ledger._note_pending(db, run_id, "trade_details", rowid, event)
        for item in (prior, event):
            if item and item.get("market"):
                Ledger._refresh_settlement(db, run_id, _market_key(db, run_id, item), asset_id)

    @staticmethod
    def _record_settlement(db, run_id, event):
        asset_id = _asset_from(event) or ""
        market_key = _market_key(db, run_id, event)
        prior = db.execute("SELECT verified,source_at,payload FROM settlement_details WHERE run_id=? AND asset_id=? AND market=?",
                           (run_id, asset_id, market_key)).fetchone()
        verified = event.get("payout_verified") is True
        if prior and (prior["verified"] and not verified or prior["source_at"] > (event.get("time") or 0)):
            return
        payload = dict(event)
        payload["coverage"] = None
        row = db.execute("SELECT source_at,payload FROM platform_runtime WHERE run_id=?", (run_id,)).fetchone()
        if row and event.get("time") and 0 <= event["time"] - row["source_at"] <= RUNTIME_MAX_AGE:
            payload["coverage"] = Ledger._coverage_from_runtime(
                json.loads(row["payload"]), event.get("market_id"), event.get("market"), event.get("round_id"), asset_id)
        if payload["coverage"] is None and prior:
            payload["coverage"] = json.loads(prior["payload"]).get("coverage")
        db.execute("""INSERT INTO settlement_details
            (run_id,market,market_id,asset_id,round_id,source_at,verified,pnl,payload)
            VALUES(?,?,?,?,?,?,?,?,?)
            ON CONFLICT(run_id,market) DO UPDATE SET market_id=COALESCE(excluded.market_id,settlement_details.market_id),
            asset_id=excluded.asset_id,
            round_id=COALESCE(excluded.round_id,settlement_details.round_id),source_at=excluded.source_at,
            verified=excluded.verified,payload=excluded.payload""",
                   (run_id, market_key, event.get("market_id"), asset_id, event.get("round_id"),
                    event.get("time") or 0, int(verified), None, json.dumps(payload, allow_nan=False)))
        Ledger._refresh_settlement(db, run_id, market_key, asset_id)

    @staticmethod
    def _coverage_from_runtime(runtime, market_id, market, round_id=None, asset_id=None):
        if not isinstance(runtime, dict) or runtime.get("positions_complete") is not True:
            return None
        if (runtime.get("risk") or {}).get("reconciliationRequired"):
            return None
        strategy = runtime.get("strategy_runtime") or {}
        rounds = [strategy.get("currentRound")] + strategy.get("rounds", [])
        matches = {}
        for candidate in rounds:
            if not isinstance(candidate, dict):
                continue
            candidate_round = candidate.get("roundId") or candidate.get("round_id")
            # A settlement without an explicit round must not borrow coverage
            # from a runtime round that does have one. This avoids carrying a
            # position across consecutive rounds sharing a condition id.
            if round_id is not None and candidate_round != round_id:
                continue
            if round_id is None and candidate_round is not None:
                continue
            if _asset_from(candidate) != (asset_id or None):
                continue
            if market_id is not None and candidate.get("marketId") != market_id:
                continue
            if market_id is None and (not market or candidate.get("name") != market):
                continue
            tokens = (candidate.get("upTokenId"), candidate.get("downTokenId"))
            shares = (candidate.get("upShares"), candidate.get("downShares"))
            if all(tokens) and all(_number(value) is not None and value >= 0 for value in shares):
                matches.setdefault(_business_identity(candidate), dict(zip(tokens, shares)))
        return next(iter(matches.values())) if len(matches) == 1 else None

    @staticmethod
    def _settle_in_trading_run(db, run_id, row, sold_out=False):
        """Copy a verified settlement into the account's run that holds the fills
        for the same asset and round, and settle it there. True if one was found.
        sold_out: a no-holdings settlement, handed over only to a run whose
        trades of the round net to zero shares (everything bought was sold)."""
        if not row["round_id"]:
            return False
        targets = db.execute("""SELECT m.run_id, m.market FROM markets m JOIN runs r ON r.run_id=m.run_id
            WHERE m.run_id!=? AND m.asset_id=? AND m.round_id=? AND m.fills>0
              AND lower(COALESCE(r.account_id,''))=lower(COALESCE((SELECT account_id FROM runs WHERE run_id=?),''))""",
                             (run_id, row["asset_id"], row["round_id"], run_id)).fetchall()
        # One payout can only be booked once. A round traded by two runs (a
        # restart mid-round) has no single owner: leave it pending, visibly.
        if len(targets) != 1:
            return False
        target = targets[0]
        if sold_out:
            # Only the net shares matter here; the money fields (fee/amount) may
            # be None on an estimate-fee fill, and _trade_net would raise on them.
            trades = Ledger._settlement_trades(db, target["run_id"], target["market"], row["asset_id"], row["round_id"])
            net = {}
            for item in trades:
                if item.get("direction") in ("BUY", "SELL") and item.get("shares") is not None and item.get("token_id"):
                    net[item["token_id"]] = net.get(item["token_id"], 0.0) + (1 if item["direction"] == "BUY" else -1) * item["shares"]
            if not trades or any(abs(value) > 1e-6 for value in net.values()):
                return False
        existing = db.execute("SELECT verified,payload FROM settlement_details WHERE run_id=? AND market=?",
                              (target["run_id"], target["market"])).fetchone()
        if not (existing and existing["verified"]):
            payload = json.loads(row["payload"])
            if payload.get("coverage") is None and existing:
                payload["coverage"] = json.loads(existing["payload"]).get("coverage")
            db.execute("""INSERT INTO settlement_details
                (run_id,market,market_id,asset_id,round_id,source_at,verified,pnl,payload) VALUES(?,?,?,?,?,?,?,?,?)
                ON CONFLICT(run_id,market) DO UPDATE SET market_id=excluded.market_id,asset_id=excluded.asset_id,
                round_id=excluded.round_id,source_at=excluded.source_at,verified=excluded.verified,payload=excluded.payload""",
                       (target["run_id"], target["market"], row["market_id"], row["asset_id"], row["round_id"],
                        row["source_at"], row["verified"], None, json.dumps(payload, allow_nan=False)))
            Ledger._refresh_settlement(db, target["run_id"], target["market"], row["asset_id"])
        return True

    @staticmethod
    def _settlement_trades(db, run_id, market, asset_id, round_id):
        """The round's trades as the settlement books them (failed ones dropped)."""
        trades = [json.loads(item[0]) for item in db.execute(
            "SELECT payload FROM trade_details WHERE run_id=? AND json_extract(payload,'$.market')=? "
            "AND json_extract(payload,'$.round_id') IS ? AND COALESCE(json_extract(payload,'$.asset_id'),asset_id)=?",
            (run_id, _market_value(asset_id, market), round_id, asset_id))]
        return [item for item in trades if item.get("trade_status") != "FAILED"]

    @staticmethod
    def _refresh_settlement(db, run_id, market, asset_id=None):
        if not asset_id:
            return
        row = db.execute("SELECT * FROM settlement_details WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, market)).fetchone()
        if row is None:
            return
        payload = json.loads(row["payload"])
        market_row = db.execute("SELECT fills FROM markets WHERE run_id=? AND asset_id=? AND market=?",
                                (run_id, asset_id, market)).fetchone()
        # The venue usually settles a round after the run that traded it has
        # stopped, so the confirmation lands in the NEXT run, which has no fills
        # for it. Book it where the fills are (BUGS P1-4); here it is a no-trade.
        no_redemption = not row["verified"] and _explicit_no_redemption(payload)
        # A round sold to zero before the close (exitOnReverse) settles as "no
        # holdings to redeem"; it too belongs to the run holding its fills.
        handed_over = ((row["verified"] or no_redemption) and (market_row is None or not market_row["fills"])
                       and Ledger._settle_in_trading_run(db, run_id, row, sold_out=no_redemption))
        no_trade = handed_over or (not row["verified"] and market_row is not None and market_row["fills"] == 0
                                   and (no_redemption or _explicit_zero_coverage(payload.get("coverage"))))
        pnl = None
        reason = "payout_unverified"
        accounting_state = "pending"
        # A long-expired market that the venue no longer lists can never be
        # redeemed or verified. Mark it terminal so it leaves pending_settlements
        # instead of inflating that counter indefinitely; pnl stays null because
        # the payout genuinely was never confirmed.
        unresolvable = (not row["verified"] and not no_trade
                        and _settlement_unresolvable(payload, row["round_id"]))
        if unresolvable:
            reason = "settlement_unresolvable"
            accounting_state = "unresolvable"
        elif no_trade:
            # A confirmed no-holdings response is a terminal no-op. It is not
            # a payout failure and must not keep the run in pending settlement.
            reason = "no_trade"
            accounting_state = "no_trade"
        elif no_redemption:
            # Redemption is terminally unnecessary, but observed fills still
            # need cost/fee reconciliation before they can produce PnL.
            reason = "cost_basis_unverified"
            # Everything bought was sold before the close (exitOnReverse): the
            # wallet held nothing to redeem, so the payout is 0 and the round's
            # result is what the sales got back less what the buys cost.
            trades = Ledger._settlement_trades(db, run_id, market, asset_id, row["round_id"])
            if trades and all(_trade_booked(item) for item in trades):
                net_shares, net_cost = _trade_net(trades)
                if all(abs(value) <= 1e-6 for value in net_shares.values()):
                    pnl = _number(-net_cost)
                    accounting_state, reason = ("confirmed", None) if pnl is not None else ("pending", "invalid_pnl")
        elif row["verified"]:
            accounting_state = "confirmed"
            trades = Ledger._settlement_trades(db, run_id, market, asset_id, row["round_id"])
            coverage = payload.get("coverage")
            reason = "cost_basis_unverified"
            if (trades and isinstance(coverage, dict)
                    and all(_trade_booked(item) and item.get("token_id") in coverage for item in trades)):
                net_shares, net_cost = _trade_net(trades)
                net_shares = {token: net_shares.get(token, 0.0) for token in coverage}
                # Coverage is what the account still held at settlement. A
                # redemption (ours or the venue's) can only lower it, so held
                # <= bought proves no buy is missing; held == bought was wrong
                # for every already-redeemed winner (BUGS P1-4). A payout above
                # 1 USD per bought share would mean a missing fill.
                if (all(shares <= net_shares[token] + 1e-6 for token, shares in coverage.items())
                        and payload["credited_usd"] <= sum(max(0.0, value) for value in net_shares.values()) + 1e-6):
                    pnl = _number(payload["credited_usd"] - net_cost)
                    reason = None if pnl is not None else "invalid_pnl"
        payload.update(pnl=pnl, accounting_state=accounting_state, pnl_error=reason,
                      settlement_required=not no_trade,
                      redemption_required=not (no_trade or no_redemption or unresolvable))
        db.execute("UPDATE settlement_details SET pnl=?,payload=? WHERE run_id=? AND asset_id=? AND market=?",
                   (pnl, json.dumps(payload, allow_nan=False), run_id, asset_id, market))
        prior = db.execute("SELECT m.settled,m.fills,d.pnl FROM markets m JOIN market_details d "
                           "ON d.run_id=m.run_id AND d.asset_id=m.asset_id AND d.market=m.market WHERE m.run_id=? AND m.asset_id=? AND m.market=?",
                           (run_id, asset_id, market)).fetchone()
        # A round sold to zero before the close (no payout to verify) is booked
        # like a verified one once its trades prove the result.
        booked = row["verified"] or (no_redemption and accounting_state == "confirmed")
        if booked and prior and prior["fills"]:
            settled, old_pnl = prior["settled"], prior["pnl"]
            db.execute("UPDATE markets SET settled=1 WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, market))
            db.execute("UPDATE market_details SET pnl=?,status='已结算' WHERE run_id=? AND asset_id=? AND market=?", (pnl, run_id, asset_id, market))
            db.execute("""UPDATE runs SET settled_markets=settled_markets+?,
                known_settled_pnl=known_settled_pnl+?,missing_pnl=missing_pnl+? WHERE run_id=?""",
                       (int(not settled), (pnl or 0) - ((old_pnl or 0) if settled else 0),
                        int(pnl is None) - int(bool(settled) and old_pnl is None), run_id))
        elif prior and not prior["fills"]:
            db.execute("UPDATE market_details SET status='无成交' WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, market))
        elif prior and not prior["settled"]:
            db.execute("UPDATE market_details SET status='待结算' WHERE run_id=? AND asset_id=? AND market=?", (run_id, asset_id, market))

    def orders_page(self, run_id, *, limit=10, offset=0, status=None, market=None, asset_id=None, market_id=None, round_id=None, as_of=None, snapshot_event_id=None):
        """Page order snapshots at one journal cutoff so new events do not shift pages."""
        if type(limit) is not int or limit not in (10, 20, 50) or type(offset) is not int or offset < 0:
            raise ValueError("invalid order page")
        if status is not None and status not in ORDER_STATUSES | {"active", "failed"}:
            raise ValueError("invalid order status")
        if market is not None and (not isinstance(market, str) or len(market) > 200):
            raise ValueError("invalid market")
        asset_id = _query_asset(asset_id)
        stamp = time.time() if as_of is None else _number(as_of)
        if stamp is None or stamp <= 0 or stamp > time.time() + 1:
            raise ValueError("invalid order snapshot time")
        if snapshot_event_id is not None and (type(snapshot_event_id) is not int or snapshot_event_id < 0):
            raise ValueError("invalid snapshot event id")
        cte = """WITH selected AS (
            SELECT e.id,e.payload,e.asset_id,
                   (SELECT MIN(first.id) FROM events first WHERE first.run_id=e.run_id AND first.kind='order'
                    AND json_extract(first.payload,'$.client_order_id')=json_extract(e.payload,'$.client_order_id')
                    AND NULLIF(first.asset_id,'') IS NULLIF(e.asset_id,'')
                    AND COALESCE(json_extract(first.payload,'$.market_id'),json_extract(first.payload,'$.market'))
                        IS COALESCE(json_extract(e.payload,'$.market_id'),json_extract(e.payload,'$.market'))
                    AND json_extract(first.payload,'$.round_id') IS json_extract(e.payload,'$.round_id')) AS first_id
            FROM events e WHERE e.run_id=? AND e.kind='order' AND e.id<=?
              AND json_extract(e.payload,'$.client_order_id') IS NOT NULL
              AND json_extract(e.payload,'$.time')<=?
              AND NOT EXISTS (SELECT 1 FROM events newer WHERE newer.run_id=e.run_id AND newer.kind='order'
                  AND json_extract(newer.payload,'$.client_order_id')=json_extract(e.payload,'$.client_order_id')
                  AND NULLIF(newer.asset_id,'') IS NULLIF(e.asset_id,'')
                  AND COALESCE(json_extract(newer.payload,'$.market_id'),json_extract(newer.payload,'$.market'))
                      IS COALESCE(json_extract(e.payload,'$.market_id'),json_extract(e.payload,'$.market'))
                  AND json_extract(newer.payload,'$.round_id') IS json_extract(e.payload,'$.round_id')
                  AND (COALESCE(json_extract(newer.payload,'$.updated_at'),json_extract(newer.payload,'$.time'))
                         > COALESCE(json_extract(e.payload,'$.updated_at'),json_extract(e.payload,'$.time'))
                       OR (COALESCE(json_extract(newer.payload,'$.updated_at'),json_extract(newer.payload,'$.time'))
                           IS COALESCE(json_extract(e.payload,'$.updated_at'),json_extract(e.payload,'$.time')) AND newer.id>e.id))
                  AND newer.id<=? AND json_extract(newer.payload,'$.time')<=?)
        ), filtered AS (SELECT * FROM selected WHERE 1=1
            AND (? IS NULL OR json_extract(payload,'$.status')=?
              OR (?='active' AND json_extract(payload,'$.status') IN ('SUBMITTING','OPEN','PARTIAL','UNKNOWN'))
              OR (?='failed' AND json_extract(payload,'$.status')='REJECTED'))
            AND (? IS NULL OR asset_id=? )
            AND (? IS NULL OR json_extract(payload,'$.market_id')=?)
            AND (? IS NULL OR json_extract(payload,'$.round_id')=?)
            AND (? IS NULL OR json_extract(payload,'$.market')=?))"""
        with self._connect() as db:
            self._run(db, run_id)
            cutoff = snapshot_event_id if snapshot_event_id is not None else db.execute(
                "SELECT COALESCE(MAX(id),0) FROM events WHERE run_id=?", (run_id,)).fetchone()[0]
            aliases = []
            if market and market_id is None and round_id is None and self._has_table(db, "market_aliases"):
                aliases = [item for item in db.execute("SELECT asset_id,market,market_id,round_id FROM market_aliases "
                           "WHERE run_id=? AND (? IS NULL OR asset_id=?)", (run_id, asset_id, asset_id))
                           if market in (_identity_value(item["asset_id"], item["market"]),
                                         _identity_value(item["asset_id"], item["market_id"]), item["round_id"])]
                if len(aliases) > 1:
                    raise ValueError("ambiguous market identity; supply assetId, marketId and roundId")
            alias = aliases[0] if aliases else None
            legacy_market = (_identity_value(alias["asset_id"], alias["market"]) if alias else market) if market_id is None and round_id is None else None
            args = (run_id, cutoff, stamp, cutoff, stamp, status, status, status, status,
                    asset_id, asset_id, market_id, market_id, round_id, round_id,
                    legacy_market, legacy_market)
            total = db.execute(cte + "SELECT COUNT(*) FROM filtered", args).fetchone()[0]
            rows = db.execute(cte + "SELECT payload FROM filtered ORDER BY first_id DESC LIMIT ? OFFSET ?",
                              (*args, limit, offset)).fetchall()
            orders = [json.loads(row[0]) for row in rows]
            order_ids = [order["order_id"] for order in orders if order.get("order_id")]
            fills = {}
            if order_ids:
                fill_rows = db.execute("SELECT payload FROM events WHERE run_id=? AND kind='fill' AND id<=? "
                    "AND (json_extract(payload,'$.time')<=? OR json_extract(payload,'$.time') IS NULL) "
                    "AND (? IS NULL OR asset_id=?) "
                    f"AND json_extract(payload,'$.order_id') IN ({','.join('?' for _ in order_ids)}) ORDER BY id",
                    (run_id, cutoff, stamp, asset_id, asset_id, *order_ids))
                for row in fill_rows:
                    fill = json.loads(row[0])
                    key = (*_business_identity(fill), fill.get("trade_id"), fill["order_id"])
                    prior = fills.get(key)
                    revision = _trade_revision(prior, fill)
                    if revision is not None:
                        fills[key] = revision
        for order in orders:
            actual = [f for f in fills.values()
                      if f["order_id"] == order.get("order_id")
                      and _business_identity(f) == _business_identity(order)
                      and f.get("trade_status") != "FAILED"]
            complete = abs(sum(f.get("shares") or 0 for f in actual) - (order.get("filled_shares") or 0)) < 1e-6
            order["order_notional"] = order.get("amount")
            order["amount"] = sum(f["amount"] for f in actual) if complete and all(f.get("amount") is not None for f in actual) else None
            order["fee"] = sum(f["fee"] for f in actual) if complete and all(f.get("fee") is not None for f in actual) else None
            order["fills"] = actual
        return {"orders": orders, "total": total, "limit": limit, "offset": offset,
                "has_more": offset + len(orders) < total, "asOf": stamp, "snapshotEventId": cutoff}

    def runtime_stats(self, run_id, *, summary=None):
        """Current binance-lead runtime projection."""
        summary = self.summary(run_id) if summary is None else summary
        with self._connect() as db:
            counts = {r["kind"]: r["count"] for r in db.execute("SELECT kind,count FROM kind_counts WHERE run_id=?", (run_id,))}
            traded = db.execute("SELECT COUNT(*) FROM markets WHERE run_id=? AND fills>0", (run_id,)).fetchone()[0]
            markets = [dict(r) for r in db.execute("""SELECT d.market,d.asset_id,COALESCE(m.round_id,d.round_id) AS round_id,
                m.fills,d.turnover,d.pnl,d.status,d.last_time
                FROM market_details d JOIN markets m ON d.run_id=m.run_id AND d.asset_id=m.asset_id AND d.market=m.market
                WHERE d.run_id=? ORDER BY d.last_time DESC LIMIT 50""", (run_id,))]
            for market in markets:
                market["market"] = _market_value(market.get("asset_id"), market.get("market"))
                market["assetId"] = market.get("asset_id")
            orders, order_count, runtime_row = [], 0, None
            if self._has_table(db, "order_details"):
                orders = [json.loads(row[0]) for row in db.execute(
                    "SELECT payload FROM order_details WHERE run_id=? ORDER BY updated_at DESC,client_order_id LIMIT 50", (run_id,))]
                order_count = db.execute("SELECT COUNT(*) FROM order_details WHERE run_id=?", (run_id,)).fetchone()[0]
            if self._has_table(db, "platform_runtime"):
                runtime_row = db.execute("SELECT source_at,payload FROM platform_runtime WHERE run_id=?", (run_id,)).fetchone()
        runtime = None
        if runtime_row:
            at = runtime_row["source_at"]
            age = max(0, time.time() - at)
            runtime = {**json.loads(runtime_row["payload"]), "source_at": at,
                       "expires_at": at + RUNTIME_MAX_AGE, "age_seconds": age,
                       "stale": age > RUNTIME_MAX_AGE or at > time.time() + 1 or summary["completeness"] != "caught_up"}
            # Why a round placed nothing: the strategy's verdict on each recent signal.
            runtime["lead_signals"] = [
                {key: signal.get(key) for key in ("trade_id", "venue", "line", "direction", "move_bp", "received_at",
                                                  "round_id", "market_id", "outcome", "reason", "limit_price",
                                                  "ask_at_signal", "order_shares", "would_order_nth", "edge", "run_mode",
                                                  "signal_source", "net_btc")}
                for signal in self.events(run_id, limit=LEAD_SIGNALS_KEPT, kinds=["lead_signal"])["events"]]
        events = self.events(run_id, limit=20)["events"]
        for event in events:
            event["side"] = event["side"] or event.get("winner")
            if event["event"] == "resolved" and not event.get("has_observed_fills"):
                event["event"] = "resolved_empty"
        return {"available": True, "file": None, "quotes": counts.get("quote", 0),
                "fills": summary["fill_count"], "takers": counts.get("taker_fill", 0),
                "cancels": counts.get("cancel", 0), "markets": counts.get("reset", 0),
                "traded_markets": traded, "fill_notional": summary["fill_notional"],
                "fees": summary["fees"], "estimated_fees": summary.get("estimated_fees", 0),
                "settled_markets": summary["settled_markets"],
                "pnl": summary["settled_pnl"], "pnl_semantics": summary["pnl_semantics"],
                "settled_wins": summary.get("settled_wins", 0),
                "settled_losses": summary.get("settled_losses", 0),
                "settled_draws": summary.get("settled_draws", 0),
                "pending_settlements": summary.get("pending_settlements", 0),
                "settled_pnl_pending": summary.get("settled_pnl_pending", 0),
                "win_rate": summary.get("win_rate"),
                "last_event": events[0]["event"] if events else None,
                "error": ("交易日志待核对" if summary["error"] or summary["invalid_records"]
                          else "运行日志包含需核对事件" if counts.get("error", 0) else None),
                "events": list(reversed(events)), "market_summaries": markets,
                "latency": summary.get("latency"), "runtime": runtime,
                "orders": orders, "order_count": order_count, "orders_truncated": order_count > len(orders)}

    def position(self, run_id, round_id=None, *, asset_id=None, market_id=None):
        """Return the latest projected binance-lead round position.

        This reads the platform status projection only.  It never queries the
        exchange from an HTTP request and reports an unavailable/stale result
        when the projection has no authoritative position snapshot.
        """
        asset_id = _query_asset(asset_id)
        # The runtime snapshot only exists while the process runs, so every
        # "stopped" answer used to erase what the round actually traded. Fills are
        # durable, so fall back to them and label the result historical rather
        # than reporting 0 shares for a round that really bought.
        def _from_fills(reason):
            if round_id is None or str(round_id).startswith("0x"):
                return None
            try:
                page = self.rounds_page(run_id, round_id=str(round_id), asset_id=asset_id, limit=1)
            except (KeyError, OSError, ValueError, sqlite3.Error):
                return None
            traded = next(iter(page.get("rounds") or []), None)
            if not traded:
                return None
            return {**unavailable, "available": True, "error": reason, "source": "fills",
                    "assetId": traded["assetId"], "roundId": traded["roundId"],
                    "marketId": traded["marketId"], "roundStatus": traded["status"],
                    "yesShares": None, "noShares": None, "totalShares": traded["shares"],
                    "averagePrice": traded["averagePrice"], "occupiedUsd": traded["cost"],
                    "fees": traded["fees"], "estimatedFees": traded["estimatedFees"],
                    "settlementState": traded["settlementState"], "creditedUsd": traded["creditedUsd"],
                    "pnl": traded["pnl"], "updatedAt": traded["lastTime"]}
        def _fill_average():
            if round_id is None or str(round_id).startswith("0x"):
                return None
            try:
                page = self.rounds_page(run_id, round_id=str(round_id), asset_id=asset_id, limit=1)
            except (KeyError, OSError, ValueError, sqlite3.Error):
                return None
            traded = next(iter(page.get("rounds") or []), None)
            return traded["averagePrice"] if traded else None
        unavailable = {"available": False, "stale": True, "runId": run_id, "assetId": asset_id,
                       "roundId": round_id,
                       "marketId": None, "yesShares": None,
                       "noShares": None, "averagePrice": None, "occupiedUsd": None,
                       "attempt": None, "reason": None, "roundStatus": None, "config": None, "latest": None,
                       "outcomePnl": {"yes": None, "no": None}, "updatedAt": None}
        attempt_of = _round_attempt
        with self._connect() as db:
            run = self._run(db, run_id)
            if not self._has_table(db, "platform_runtime"):
                return _from_fills("position projection unavailable") \
                    or {**unavailable, "error": "position projection unavailable"}
            row = db.execute("SELECT source_at,payload FROM platform_runtime WHERE run_id=?", (run_id,)).fetchone()
        if row is None:
            return _from_fills("position projection pending") \
                or {**unavailable, "error": "position projection pending"}
        try:
            runtime = json.loads(row["payload"])
        except (TypeError, ValueError):
            runtime = None
        if not isinstance(runtime, dict):
            return _from_fills("position projection invalid") \
                or {**unavailable, "error": "position projection invalid"}
        now, at = time.time(), row["source_at"]
        error = "position snapshot expired" if now - at > RUNTIME_MAX_AGE or at > now + 1 else None
        if run["source_error"] or run["invalid_records"] or _journal_lag(run)[1]:
            error = "position projection incomplete"
        if runtime.get("status") != "running":
            error = "runtime is not running"
        if (runtime.get("risk") or {}).get("reconciliationRequired"):
            error = "account reconciliation pending"
        strategy = runtime.get("strategy_runtime") if isinstance(runtime, dict) else None
        candidates = []
        if isinstance(strategy, dict):
            current = strategy.get("currentRound")
            if isinstance(current, dict):
                candidates.append(current)
            candidates.extend(item for item in strategy.get("rounds", []) if isinstance(item, dict))
        selected = None
        matches = {}
        legacy_market_lookup = (market_id is None and isinstance(round_id, str) and round_id.startswith("0x"))
        if round_id is None and market_id is None and isinstance(strategy, dict) and isinstance(strategy.get("currentRound"), dict):
            candidates = [strategy["currentRound"]]
        for item in candidates:
            if (((round_id is None or item.get("roundId") == round_id)
                 or (legacy_market_lookup and item.get("marketId") == round_id))
                    and (market_id is None or item.get("marketId") == market_id)
                    and (asset_id is None or _asset_from(item) == asset_id)):
                matches.setdefault(_business_identity(item), item)
        if len(matches) > 1:
            return {**unavailable, "error": "ambiguous round position; supply assetId and marketId", "updatedAt": at}
        selected = next(iter(matches.values()), None)
        if selected is None or not selected.get("roundId"):
            # A stopped run keeps only its final snapshot, which no longer carries
            # the older rounds. Those rounds still traded, so report the fills.
            return _from_fills("round position unavailable") \
                or {**unavailable, "error": "round position unavailable", "updatedAt": at}
        positions = runtime.get("positions") if isinstance(runtime.get("positions"), list) else []
        by_token = {item.get("tokenId"): item for item in positions if isinstance(item, dict)}
        yes = by_token.get(selected.get("upTokenId"), {})
        no = by_token.get(selected.get("downTokenId"), {})
        complete = runtime.get("positions_complete") is True
        # A token with no position row yields {} from by_token.get, and {} is
        # falsy, so a missing side used to report a confident 0 shares. When the
        # round's order says that side filled, 0 is simply wrong: the console
        # showed "NO 份额 0.00 / 均价 --" while the NO order was fully filled.
        # Treat that disagreement as unknown (None -> "--") instead of zero.
        def _filled_for(direction):
            total = 0.0
            for stage in (selected.get("stages") or []):
                if not isinstance(stage, dict):
                    continue
                if str(stage.get("direction") or "").upper() != direction:
                    continue
                filled = _number(stage.get("filledShares"))
                if filled:
                    total += filled
            return total

        def _side_shares(side, token_id, direction):
            if side:
                return _number(side.get("shares"))
            if complete and token_id and _filled_for(direction) <= 0:
                return 0
            # Either the snapshot is incomplete, or the order reports fills this
            # side should have. Do not claim zero.
            return None
        yes_shares = _side_shares(yes, selected.get("upTokenId"), "UP")
        no_shares = _side_shares(no, selected.get("downTokenId"), "DOWN")
        costs = [_number(item.get("costUsd")) if item else 0 if complete else None for item in (yes, no)]
        occupied = sum(costs) if all(value is not None for value in costs) else None
        total_shares = yes_shares + no_shares if yes_shares is not None and no_shares is not None else None
        if not complete:
            error = "position snapshot incomplete"
        # A stopped run's final snapshot no longer carries per-side positions, so
        # the panel showed 0 shares and no average price for rounds that really
        # traded. The fills are durable; prefer them once the snapshot is unusable.
        if error is not None and not total_shares:
            historical = _from_fills(error)
            if historical is not None:
                return {**historical, "attempt": attempt_of(selected), "config": selected.get("config"),
                        "reason": selected.get("reason"), "roundStatus": selected.get("status")}
        return {
            "available": True,
            "stale": error is not None,
            "error": error,
            "runId": run_id,
            # Only the runtime's explicit round identity is returned here.
            "assetId": _asset_from(selected),
            "roundId": selected.get("roundId"),
            "marketId": selected.get("marketId"),
            # The round's one FAK, or None while it waits for a signal; reason
            # says why nothing was placed (or what became of the order).
            "attempt": attempt_of(selected),
            "reason": selected.get("reason"),
            "roundStatus": selected.get("status"),
            "config": selected.get("config"),
            # The book in force at the last frame: is a signal tradeable now.
            "latest": selected.get("latest"),
            "yesShares": yes_shares,
            "noShares": no_shares,
            # One meaning everywhere (BUGS P2-8): fill notional / shares, fees
            # excluded, as in the round table and the fills fallback. Cost with
            # fees is occupiedUsd.
            "averagePrice": _fill_average(),
            "occupiedUsd": occupied,
            "outcomePnl": {"yes": selected.get("netIfUpUsd"), "no": selected.get("netIfDownUsd")},
            "updatedAt": at,
            "expiresAt": at + RUNTIME_MAX_AGE,
        }

    def summary(self, run_id, *, range=None):
        if range not in (None, "run", "today", "month", "all"):
            raise ValueError("invalid metrics range")
        if range in ("today", "month", "all"):
            return self.metrics_summary(run_id, range=range)
        with self._connect() as db:
            run = self._run(db, run_id)
            result = {key: run[key] for key in ("run_id", "mode", "account_id", "config_revision", "created_at",
                      "byte_offset", "record_count", "invalid_records", "duplicate_records", "event_count", "fill_count", "settled_markets")}
            estimated_fees = 0.0
            for row in db.execute("SELECT payload FROM trade_details WHERE run_id=?", (run_id,)):
                trade = json.loads(row[0])
                # A failed/reverted trade is excluded from all final fill
                # totals, including any estimate left on its earlier event.
                if trade.get("trade_status") != "FAILED":
                    estimated_fees += _number(trade.get("fee_estimate")) or 0
            result.update(fill_notional=None if run["missing_notional"] else run["fill_notional"],
                          known_fill_notional=run["fill_notional"],
                          fees=None if run["missing_fees"] else run["known_fees"],
                          known_fees=run["known_fees"], missing_fee_count=run["missing_fees"],
                          estimated_fees=estimated_fees,
                          # Report the PnL that is known rather than withholding all
                          # of it because one round is still unresolved; the pending
                          # count travels with it as settled_pnl_pending.
                          settled_pnl=run["known_settled_pnl"] if run["settled_markets"] else None,
                          pnl_semantics="engine_settlement_net_of_fees; not_wallet_reconciliation",
                          order_count=self._run_order_count(db, run_id),
                          order_lifecycle_available=self._has_table(db, "order_details"),
                          error=run["source_error"])
            settled = db.execute("""SELECT
                    SUM(CASE WHEN pnl > 0.000000001 THEN 1 ELSE 0 END) AS wins,
                    SUM(CASE WHEN pnl < -0.000000001 THEN 1 ELSE 0 END) AS losses,
                    SUM(CASE WHEN ABS(pnl) <= 0.000000001 THEN 1 ELSE 0 END) AS draws
                FROM market_details WHERE run_id=? AND status='已结算' AND pnl IS NOT NULL""", (run_id,)).fetchone()
            wins = int(settled["wins"] or 0)
            losses = int(settled["losses"] or 0)
            result.update(settled_wins=wins, settled_losses=losses,
                          settled_draws=int(settled["draws"] or 0), settled_pnl_pending=run["missing_pnl"],
                          pending_settlements=db.execute(
                              "SELECT COUNT(*) FROM settlement_details WHERE run_id=? AND verified=0 "
                              "AND COALESCE(json_extract(payload,'$.accounting_state'),'') "
                              "NOT IN ('no_trade','unresolvable') "
                              "AND COALESCE(json_extract(payload,'$.redemption_required'),1) != 0",
                              (run_id,)).fetchone()[0] if self._has_table(db, "settlement_details") else 0,
                          win_rate=(wins / (wins + losses) if wins + losses else None))
            # Capital leaves at fill time while proceeds are only provable after
            # settlement, so the settled figure alone treats a spent-but-unresolved
            # round as if it never traded — reading a loss as a profit. Report the
            # committed cost of those rounds too; the two converge on confirmation.
            unsettled = db.execute("""SELECT COUNT(*) AS rounds, COALESCE(SUM(cost),0) AS cost FROM (
                    SELECT json_extract(t.payload,'$.round_id') AS round_id,
                        -- A sale (exitOnReverse) gives its amount back.
                        SUM(CASE WHEN json_extract(t.payload,'$.direction')='SELL' THEN -1 ELSE 1 END
                                * COALESCE(json_extract(t.payload,'$.amount'),0)
                            + COALESCE(json_extract(t.payload,'$.fee'),
                                       json_extract(t.payload,'$.fee_estimate'),0)) AS cost
                    FROM trade_details t
                    WHERE t.run_id=?
                      AND COALESCE(json_extract(t.payload,'$.trade_status'),'') != 'FAILED'
                      AND json_extract(t.payload,'$.round_id') IS NOT NULL
                      -- round_id is the 5-minute window shared by every asset's
                      -- slug, so without the asset match one asset settling that
                      -- window erased another asset's committed cost.
                      AND NOT EXISTS (SELECT 1 FROM market_details m WHERE m.run_id=t.run_id
                          AND m.asset_id=t.asset_id
                          AND m.round_id=json_extract(t.payload,'$.round_id')
                          AND m.status='已结算' AND m.pnl IS NOT NULL)
                    GROUP BY t.asset_id, json_extract(t.payload,'$.round_id'))""", (run_id,)).fetchone() \
                if self._has_table(db, "trade_details") else None
            unsettled_cost = float(unsettled["cost"] or 0) if unsettled else 0.0
            unsettled_rounds = int(unsettled["rounds"] or 0) if unsettled else 0
            settled_pnl = result.get("settled_pnl")
            result.update(unsettled_cost=unsettled_cost, unsettled_rounds=unsettled_rounds,
                          exposed_pnl=_exposed_pnl(settled_pnl, unsettled_cost, unsettled_rounds))
            try:
                source_bytes = Path(run["path"]).stat().st_size
            except OSError:
                source_bytes = None
            lag, behind = _journal_lag(run)
            result.update(source_bytes=source_bytes, lag_bytes=lag,
                          completeness=("incomplete" if run["source_error"] or run["invalid_records"]
                                        else "waiting" if lag is None else "catching_up" if behind else "caught_up"))
            now = time.time()
            grouped = {}
            for row in db.execute("""SELECT metric,time,duration_ms FROM latency_samples
                    WHERE run_id=? AND time>? AND time<=? ORDER BY metric,time,byte_offset""", (run_id, now-300, now)):
                grouped.setdefault(row["metric"], []).append((row["time"], float(row["duration_ms"])))
            # The live window is anchored to now, so a stopped or idle run showed
            # four "--" values and told the operator nothing about execution speed.
            # Fall back to this run's most recent samples and label them historical;
            # last known latency is useful, an empty panel is not.
            window_seconds = 300
            latest_at = db.execute("SELECT MAX(time) FROM latency_samples WHERE run_id=?",
                                   (run_id,)).fetchone()[0]
            if not grouped and latest_at:
                window_seconds = None
                # Order and cancel latencies are far rarer than book samples, so a
                # fixed slice around the newest sample captures the feed metrics
                # but misses the execution ones. Query per metric with a LIMIT so
                # each one yields its own most recent samples. Done as N small
                # indexed queries on purpose: a correlated subquery over this table
                # (218k rows) made the endpoint time out.
                metrics = [row[0] for row in db.execute(
                    "SELECT DISTINCT metric FROM latency_samples WHERE run_id=?", (run_id,))]
                for metric in metrics:
                    rows = db.execute("""SELECT time,duration_ms FROM latency_samples
                            WHERE run_id=? AND metric=? ORDER BY time DESC LIMIT ?""",
                                      (run_id, metric, LATENCY_LIMIT)).fetchall()
                    if rows:
                        grouped[metric] = [(row[0], float(row[1])) for row in reversed(rows)]
            latency = {"run_id": run_id, "mode": run["mode"], "as_of": now,
                       "window_seconds": window_seconds, "sample_limit": LATENCY_LIMIT,
                       # Present but stale: the panel must say these are historical.
                       "historical": window_seconds is None and bool(grouped),
                       "latest_sample_at": latest_at, "metrics": {}}
            for metric, samples in grouped.items():
                values = [sample[1] for sample in samples]
                ordered = sorted(values)
                latency["metrics"][metric] = {"latest_ms": values[-1], "p50_ms": ordered[(len(ordered)-1)//2],
                    "p95_ms": ordered[math.ceil(len(ordered)*.95)-1],
                    "p99_ms": ordered[math.ceil(len(ordered)*.99)-1], "max_ms": ordered[-1], "samples": len(values),
                    "latest_at": samples[-1][0], "expires_at": samples[0][0]+300,
                    "limit_reached": len(values) == LATENCY_LIMIT}
            result["latency"] = latency
            return result

    def _run_order_count(self, db, run_id):
        """Count unique economic orders, including fills whose order row was missed."""
        identities = set()
        if self._has_table(db, "order_details"):
            rows = db.execute("SELECT asset_id,payload FROM order_details WHERE run_id=?", (run_id,))
            for row in rows:
                order = json.loads(row["payload"])
                order_id = order.get("order_id") or order.get("orderId")
                if order_id:
                    identities.add((_asset_from(order) or row["asset_id"], order_id,
                                    order.get("market_id") or order.get("marketId"),
                                    order.get("round_id") or order.get("roundId")))
        if self._has_table(db, "trade_details"):
            rows = db.execute("SELECT asset_id,payload FROM trade_details WHERE run_id=?", (run_id,))
            for row in rows:
                trade = json.loads(row["payload"])
                order_id = trade.get("order_id") or trade.get("orderId")
                if order_id:
                    identities.add((_asset_from(trade) or row["asset_id"], order_id,
                                    trade.get("market_id") or trade.get("marketId"),
                                    trade.get("round_id") or trade.get("roundId")))
        return len(identities)

    def metrics_summary(self, run_id, *, range="today", asset_id=None, market_id=None, round_id=None):
        """Slow, read-only statistics scoped to one account and UTC+8 calendar days."""
        if range not in ("run", "today", "month", "all"):
            raise ValueError("invalid metrics range")
        asset_id = _query_asset(asset_id)
        now = time.time()
        start = _range_start(range, now)
        if range == "run" and asset_id is None and market_id is None and round_id is None:
            return {**self.summary(run_id), "range": range, "from": None, "to": now, "as_of": now}
        with self._connect() as db:
            selected = self._run(db, run_id)
            runs = list(db.execute("SELECT * FROM runs WHERE mode='live' AND lower(account_id)=lower(?)", (selected["account_id"],))) \
                if selected["account_id"] and range != "run" else [selected]
            run_ids = [row["run_id"] for row in runs]
            placeholders = ",".join("?" for _ in run_ids)
            order_count = None
            if self._has_table(db, "order_details"):
                order_sql = ("SELECT run_id,client_order_id,asset_id,payload FROM order_details "
                             f"WHERE run_id IN ({placeholders})")
                order_args = list(run_ids)
                if start is not None:
                    order_sql += " AND updated_at>=? AND updated_at<=?"
                    order_args.extend((start, now))
                if asset_id is not None:
                    order_sql += " AND asset_id=?"
                    order_args.append(asset_id)
                order_rows = db.execute(order_sql, order_args)
                # Keep order identities stable across restarts. Older journal
                # rows may lack market/round mapping while a later run has
                # the same venue order id with that mapping.
                order_entities = []
                for row in order_rows:
                    order = json.loads(row["payload"])
                    order_asset = _asset_from(order) or row["asset_id"]
                    order_market = order.get("market_id") or order.get("marketId")
                    order_round = order.get("round_id") or order.get("roundId")
                    if market_id is not None and order_market != market_id:
                        continue
                    if round_id is not None and order_round != round_id:
                        continue
                    order_id = order.get("order_id") or order.get("orderId")
                    if order_id:
                        candidates = [entity for entity in order_entities
                                      if entity["asset"] == order_asset and entity["order_id"] == order_id]
                        match = None
                        for entity in candidates:
                            if ((entity["market"] is not None and order_market is not None
                                 and entity["market"] != order_market)
                                    or (entity["round"] is not None and order_round is not None
                                        and entity["round"] != order_round)):
                                continue
                            match = entity
                            break
                        if match is None:
                            match = {"asset": order_asset, "order_id": order_id,
                                     "market": order_market, "round": order_round}
                            order_entities.append(match)
                        else:
                            if match["market"] is None and order_market is not None:
                                match["market"] = order_market
                            if match["round"] is None and order_round is not None:
                                match["round"] = order_round
                    else:
                        # Without an exchange order id, a client id is only
                        # safe within its originating run.
                        order_entities.append({"asset": order_asset, "order_id": None,
                                               "market": order_market, "round": order_round,
                                               "run_id": row["run_id"],
                                               "client_order_id": row["client_order_id"]})
                order_count = len(order_entities)
            period = " AND COALESCE(json_extract(payload,'$.engine_ts'),json_extract(payload,'$.time'))>=?" \
                " AND COALESCE(json_extract(payload,'$.engine_ts'),json_extract(payload,'$.time'))<=?" if start is not None else ""
            parameters = (*run_ids, start, now) if start is not None else tuple(run_ids)
            fill_rows = db.execute(f"SELECT run_id,NULL AS id,asset_id,payload FROM trade_details WHERE run_id IN ({placeholders})" + period
                + " UNION ALL SELECT run_id,id,asset_id,payload FROM events "
                + f"WHERE run_id IN ({placeholders}) AND kind='fill' AND (json_extract(payload,'$.trade_status') IS NULL "
                + "OR json_extract(payload,'$.trade_id') IS NULL OR json_extract(payload,'$.order_id') IS NULL)" + period,
                (*parameters, *parameters))
            latest_fills = {}
            for row in fill_rows:
                fill = json.loads(row["payload"])
                if "asset_id" not in fill and "assetId" not in fill:
                    fill["asset_id"] = row["asset_id"] or None
                if asset_id is not None and _asset_from(fill) != asset_id:
                    continue
                if market_id is not None and fill.get("market_id") != market_id:
                    continue
                if round_id is not None and fill.get("round_id") != round_id:
                    continue
                fill_asset = _asset_from(fill)
                # A restart may add market/round identity after the first
                # journal. Merge an unknown identity with its later known
                # form, while keeping genuinely reused ids in distinct
                # markets separate.
                base_key = (fill_asset, fill.get("trade_id"), fill.get("order_id")) \
                    if fill.get("trade_id") and fill.get("order_id") and fill_asset is not None else None
                key = base_key or (row["run_id"], row["id"])
                if base_key is not None and base_key in latest_fills:
                    prior_fill = latest_fills[base_key]
                    prior_market = prior_fill.get("market_id") or prior_fill.get("marketId")
                    prior_round = prior_fill.get("round_id") or prior_fill.get("roundId")
                    current_market = fill.get("market_id") or fill.get("marketId")
                    current_round = fill.get("round_id") or fill.get("roundId")
                    if ((prior_market is not None and current_market is not None and prior_market != current_market)
                            or (prior_round is not None and current_round is not None and prior_round != current_round)):
                        key = (*base_key, current_market, current_round)
                revised = _trade_revision(latest_fills.get(key), fill)
                if revised is not None:
                    latest_fills[key] = revised
            count, notional, fees, estimated_fees, missing_notional, missing_fees = 0, 0.0, 0.0, 0.0, 0, 0
            for fill in latest_fills.values():
                if fill.get("trade_status") == "FAILED":
                    continue
                count += 1
                notional += fill.get("amount") or 0
                fees += fill.get("fee") or 0
                estimated_fees += _number(fill.get("fee_estimate")) or 0
                missing_notional += int(fill.get("amount") is None)
                missing_fees += int(fill.get("fee") is None)
            settled_rows = list(db.execute(f"SELECT d.run_id,d.market,d.asset_id,d.round_id,d.pnl,d.last_time FROM market_details d "
                + f"WHERE d.run_id IN ({placeholders}) AND d.status='已结算'"
                + (" AND d.asset_id=?" if asset_id is not None else "")
                + (" AND d.round_id=?" if round_id is not None else ""),
                (*run_ids, *(([asset_id] if asset_id is not None else [])), *(([round_id] if round_id is not None else [])))))
            settlements = {(row["run_id"], row["market"]): dict(row) for row in db.execute(
                f"SELECT * FROM settlement_details WHERE run_id IN ({placeholders})", run_ids)} \
                if self._has_table(db, "settlement_details") else {}
            settlements = {key: item for key, item in settlements.items()
                           if (asset_id is None or item.get("asset_id") == asset_id)
                           and (market_id is None or item.get("market_id") == market_id)
                           and (round_id is None or item.get("round_id") == round_id)}
            settled_markets = {}
            for row in settled_rows:
                if market_id is not None:
                    modern_market = db.execute("SELECT market_id FROM settlement_details WHERE run_id=? AND asset_id=? AND market=?",
                                               (row["run_id"], row["asset_id"], row["market"])).fetchone()
                    if not modern_market or modern_market["market_id"] != market_id:
                        continue
                modern = settlements.get((row["run_id"], row["market"]))
                if modern:
                    at = modern["source_at"]
                else:
                    stamp = db.execute("SELECT MIN(json_extract(payload,'$.time')) FROM events WHERE run_id=? "
                                       "AND kind='resolved' AND json_extract(payload,'$.market')=?",
                                       (row["run_id"], row["market"])).fetchone()[0]
                    at = stamp if stamp is not None else row["last_time"]
                if start is None or start <= at <= now:
                    key = (row["asset_id"], modern.get("market_id") or row["market"], row["round_id"]) if modern else (row["asset_id"], row["market"], row["round_id"])
                    prior = settled_markets.get(key)
                    if key not in settled_markets or prior is None:
                        settled_markets[key] = row["pnl"]
            pnl_values = list(settled_markets.values())
            def settlement_identity(item):
                return (item["asset_id"], item.get("market_id") or item["market"], item["round_id"])
            def redemption_pending(item):
                payload = json.loads(item["payload"])
                # `unresolvable` is terminal like `no_trade`: the market is gone
                # from the venue, so there is nothing left to redeem or await.
                return (not item["verified"]
                        and payload.get("accounting_state") not in ("no_trade", "unresolvable")
                        and payload.get("redemption_required", True))
            pending_markets = {settlement_identity(item) for item in settlements.values()
                               if redemption_pending(item)
                               and (start is None or start <= item["source_at"] <= now)}
            pending_markets.difference_update(settlement_identity(item)
                                             for item in settlements.values() if item["verified"])
            # Capital leaves the account at fill time, while proceeds are only
            # provable after settlement confirms. Publishing the settled figure
            # alone reports a spent-but-unresolved round as if it never traded,
            # which reads a loss as a profit. Expose the committed cost of those
            # rounds so the worst case is visible next to the confirmed one.
            # A round that settled but whose pnl could not be derived contributes
            # no proceeds, so its spend must stay visible as committed cost;
            # treating it as settled dropped that spend from the exposure figure
            # entirely — optimistic by the full amount.
            settled_keys = {key for key, value in settled_markets.items() if value is not None}
            unsettled_cost, unsettled_rounds = 0.0, set()
            for fill in latest_fills.values():
                if fill.get("trade_status") == "FAILED":
                    continue
                fill_round = fill.get("round_id") or fill.get("roundId")
                fill_market = fill.get("market_id") or fill.get("marketId")
                fill_asset = _asset_from(fill)
                if asset_id is not None and fill_asset != asset_id:
                    continue
                if round_id is not None and fill_round != round_id:
                    continue
                if market_id is not None and fill_market != market_id:
                    continue
                if (fill_asset, fill_market, fill_round) in settled_keys:
                    continue
                # A sale (exitOnReverse) gives its amount back.
                sign = -1 if fill.get("direction") == "SELL" else 1
                unsettled_cost += sign * (fill.get("amount") or 0) + (fill.get("fee") or _number(fill.get("fee_estimate")) or 0)
                unsettled_rounds.add((fill_asset, fill_market, fill_round))
            known_pnl = (sum(value for value in pnl_values if value is not None)
                         if any(value is not None for value in pnl_values) else None)
            wins = sum(value is not None and value > 1e-9 for value in pnl_values)
            losses = sum(value is not None and value < -1e-9 for value in pnl_values)
            draws = sum(value is not None and abs(value) <= 1e-9 for value in pnl_values)
            missing_pnl = sum(value is None for value in pnl_values)
            stale, lag = False, 0
            for run in runs:
                pending, behind = _journal_lag(run)
                stale |= bool(run["source_error"] or run["invalid_records"] or behind)
                lag += pending or 0
            return {"run_id": run_id, "mode": "live", "account_id": selected["account_id"], "range": range,
                    "from": start, "to": now, "as_of": now, "run_count": len(runs),
                    "order_count": order_count, "fill_count": count,
                    "fill_notional": None if missing_notional else notional,
                    "known_fill_notional": notional, "fees": None if missing_fees else fees, "known_fees": fees,
                    "estimated_fees": estimated_fees,
                    "missing_fee_count": missing_fees, "settled_markets": len(pnl_values),
                    # One round without a PnL used to withhold the whole figure, so
                    # 14 settled rounds reported nothing. Publish the sum that IS
                    # known and report the unknown count alongside it.
                    "settled_pnl": known_pnl,
                    "settled_wins": wins, "settled_losses": losses, "settled_draws": draws,
                    "settled_pnl_pending": missing_pnl, "win_rate": wins / (wins + losses) if wins + losses else None,
                    "unsettled_cost": unsettled_cost, "unsettled_rounds": len(unsettled_rounds),
                    # Publish the exposure that IS known. Requiring every round to
                    # have a pnl discarded the confirmed total whenever one round
                    # was incomplete — the same withholding this field exists to
                    # replace. settled_pnl_pending carries the caveat.
                    "exposed_pnl": _exposed_pnl(known_pnl, unsettled_cost, len(unsettled_rounds)),
                    "pending_settlements": len(pending_markets),
                    "pnl_semantics": "engine_settlement_net_of_fees; not_wallet_reconciliation",
                    "completeness": "incomplete" if stale else "caught_up", "lag_bytes": lag,
                    "error": "statistics projection incomplete" if stale else None}

    # --- binance-lead statistics (lead_signal / lead_orders / settlements) ---

    def _lead_scope(self, db, run_id, range_name, now):
        """The runs and time window a lead range covers. run = the run alone;
        today / 7d / all = every live run of the run's account."""
        if range_name not in LEAD_RANGES:
            raise ValueError("invalid lead range")
        selected = self._run(db, run_id)
        run_ids = [run_id]
        if range_name != "run" and selected["account_id"]:
            # Record-only runs (2026-12-05) placed no order: their signals would
            # inflate the counts of the real trading days, so they stay out.
            run_ids = [row[0] for row in db.execute(
                "SELECT run_id FROM runs WHERE mode='live' AND run_mode='live' AND lower(account_id)=lower(?)",
                (selected["account_id"],))]
            if run_id not in run_ids and selected["run_mode"] == "live":
                run_ids.append(run_id)
        return run_ids, _range_start(range_name, now)

    @staticmethod
    def _winners(db, market_ids):
        """market_id -> winning token id. The winner is a fact of the market, and
        a round's settlement usually lands in the next run (BUGS P1-4), so any
        run's settlement record counts."""
        market_ids = [market_id for market_id in set(market_ids) if market_id]
        if not market_ids:
            return {}
        marks = ",".join("?" for _ in market_ids)
        winners = {}
        for row in db.execute(f"SELECT market_id,payload FROM settlement_details WHERE market_id IN ({marks}) "
                              "ORDER BY verified, source_at", market_ids):
            token = json.loads(row["payload"]).get("winning_token_id")
            if token:
                winners[row["market_id"]] = token
        return winners

    def _lead_order_rows(self, db, run_ids, start):
        """lead_orders of these runs whose round starts at or after `start`,
        each joined with its round's outcome. One order per client id: a run
        restarted mid-round may write the same order again."""
        marks = ",".join("?" for _ in run_ids)
        clause, args = "", list(run_ids)
        if start is not None:
            clause = " AND COALESCE(round_start, recv_ts) >= ?"
            args.append(start)
        orders = {}
        for row in db.execute(f"SELECT recv_ts,payload FROM lead_orders WHERE run_id IN ({marks}){clause} "
                              "ORDER BY recv_ts", args):
            order = json.loads(row["payload"])
            order["recv_ts"] = row["recv_ts"]
            orders[order.get("client_order_id")] = order
        winners = self._winners(db, [order.get("market_id") for order in orders.values()])
        # The exit sell (stage exit) of a round: what it sold and got back
        # goes on the round's buy rows; the sell row itself has no outcome.
        exits = {}
        for order in orders.values():
            if order.get("stage") == "exit":
                exits.setdefault(order.get("market_id"), []).append(order)
        for order in orders.values():
            win = winners.get(order.get("market_id"))
            if order.get("stage") == "exit":
                order.update(_lead_exit_outcome(order, win))
                continue
            order.update(_lead_outcome(order, win))
        for market_id, sells in exits.items():
            buys = [o for o in orders.values() if o.get("market_id") == market_id and o.get("stage") != "exit"
                    and (o.get("filled_shares") or 0) > EPS_SHARES]
            _apply_exit(buys, sells)
        return list(orders.values())

    def _lead_base(self, db, run_ids, start):
        """The ledger side of lead_stats: signal counts by outcome and skip
        bucket, and the lead orders joined with their outcome."""
        marks = ",".join("?" for _ in run_ids)
        period, args = "", list(run_ids)
        if start is not None:
            period = " AND received_at>=?"
            args.append(start)
        # One indexed GROUP BY over lead_signals (bucket classified at ingest);
        # this was a Python pass over every lead_signal payload, 0.85-1.1 s per
        # call with 9k signals (2026-11-14).
        signals = in_window = 0
        skips = {bucket: 0 for bucket in SKIP_BUCKETS}
        # The signals of the source each run traded on (2026-12-07): a flow run
        # also records every 2 bp signal as a would-be buy, which would swell the
        # funnel. Flow signals exist only in a run trading on flow (a 2 bp run
        # has no flow detector), so any flow signal makes the run's source flow.
        traded = {row[0]: "flow" for row in db.execute(
            f"SELECT DISTINCT run_id FROM lead_signals WHERE run_id IN ({marks}) AND signal_source='flow'", list(run_ids))}
        for row in db.execute(f"SELECT run_id,outcome,bucket,COALESCE(signal_source,'2bp') AS source,COUNT(*) AS n "
                              f"FROM lead_signals WHERE run_id IN ({marks}){period} GROUP BY run_id,outcome,bucket,source", args):
            if row["source"] != traded.get(row["run_id"], "2bp"):
                continue
            signals += row["n"]
            if row["outcome"] != "no_round":
                in_window += row["n"]
            if row["bucket"] is not None:
                skips[row["bucket"]] += row["n"]
        clause, eargs = "", list(run_ids)
        if start is not None:
            clause = " AND COALESCE(round_start, recv_ts) >= ?"
            eargs.append(start)
        retries = {}
        if self._has_table(db, "lead_retry_shadows"):
            for row in db.execute(f"SELECT payload FROM lead_retry_shadows WHERE run_id IN ({marks}){clause} ORDER BY recv_ts", eargs):
                item = json.loads(row["payload"])
                retries[item.get("market_id")] = item
        won_by = self._winners(db, list(retries))
        for item in retries.values():
            win = won_by.get(item.get("market_id"))
            item["won"] = None if win is None or not item.get("token_id") else item["token_id"] == win
        return {"signals": signals, "in_window": in_window, "skips": skips,
                "orders": self._lead_order_rows(db, run_ids, start), "retries": list(retries.values())}

    def lead_stats(self, run_id, *, range="run", official=None, now=None):
        """GET /api/stats/lead. `official` is {(asset, roundId): {"pnl": ...}}
        from the venue (official_pnl); a round it covers uses that PnL."""
        now = time.time() if now is None else now
        with self._connect() as db:
            run_ids, start = self._lead_scope(db, run_id, range, now)
            runtime_row = db.execute("SELECT payload FROM platform_runtime WHERE run_id=?", (run_id,)).fetchone()
            version = db.execute("SELECT version FROM data_version WHERE id=1").fetchone() \
                if self._has_table(db, "data_version") else None
            key = (str(self.path), run_id, tuple(run_ids), start, version[0] if version else None)
            with _LEAD_BASE_LOCK:
                base = _LEAD_BASE_CACHE.get(key) if version else None
            if base is None:
                base = self._lead_base(db, run_ids, start)
                if version:
                    with _LEAD_BASE_LOCK:
                        _LEAD_BASE_CACHE[key] = base
                        while len(_LEAD_BASE_CACHE) > 16:
                            _LEAD_BASE_CACHE.popitem(last=False)
        signals, in_window, skips = base["signals"], base["in_window"], dict(base["skips"])
        every = [dict(order) for order in base["orders"]]
        # An older engine's exit sell (stage "exit", removed 2026-11-30) is not
        # a buy: its proceeds are already on the round's buy rows.
        every = [o for o in every if o.get("stage") != "exit"]
        # The round's first buy is the order every figure below counts. An older
        # engine's rest after a FAK (stage "rest") was a round's second buy like
        # a retry: its PnL is the account's, never a round's order.
        orders = [o for o in every if o.get("stage") not in ("rest", "retry")]
        rests = [o for o in every if o.get("stage") == "rest"]
        # Retries after a miss (retryMax): never a round's first order, so they
        # change no order count or fill rate; their PnL is the account's and
        # goes into the funnel's PnL below.
        retried = [o for o in every if o.get("stage") == "retry"]
        runtime = json.loads(runtime_row["payload"]) if runtime_row else {}
        official = official or {}

        # The venue's PnL is per round. A round can have the FAK and its rest
        # order; when only one of them filled, the round's PnL is that row's.
        filled_rows = {}
        for order in every:
            if (order.get("filled_shares") or 0) > EPS_SHARES:
                filled_rows.setdefault(str(order.get("round_id")), []).append(order)

        def pnl_of(order):
            """Official round PnL when the venue reports the round and this is
            the round's only filled row, else the ledger's."""
            key = ("btc", str(order.get("round_id")))
            if (key in official and official[key].get("pnl") is not None
                    and len(filled_rows.get(key[1], [])) == 1):
                return official[key]["pnl"], "official"
            return order.get("pnl"), "ledger"

        filled = [o for o in orders if (o.get("filled_shares") or 0) > EPS_SHARES]
        settled = [o for o in filled if o["outcome"] in ("won", "lost")]
        won = [o for o in settled if o["outcome"] == "won"]
        retry_settled = [o for o in retried + rests if (o.get("filled_shares") or 0) > EPS_SHARES and o["outcome"] in ("won", "lost")]
        pnl_values = [pnl_of(o) for o in settled + retry_settled]
        sources = {source for value, source in pnl_values if value is not None}
        funnel = {"signals": signals, "signals_in_window": in_window, "orders": len(orders),
                  "filled": len(filled), "fill_rate": _ratio(len(filled), len(orders)),
                  "settled": len(settled), "won": len(won), "win_rate": _ratio(len(won), len(settled)),
                  "pnl_usd": _sum(value for value, _ in pnl_values),
                  "pnl_source": "official" if sources == {"official"} else "ledger" if sources == {"ledger"}
                  else "mixed" if sources else None,
                  "fees_usd": _sum(o.get("fee_usd") for o in filled + [r for r in retried + rests if (r.get("filled_shares") or 0) > EPS_SHARES])}
        # PnL per settled share: accounts with different share sizes compare on it.
        # The retry's shares with its PnL, so pnl_per_share divides like with like.
        funnel["settled_shares"] = _sum(o.get("filled_shares") for o in settled + retry_settled)
        funnel["pnl_per_share"] = (round(funnel["pnl_usd"] / funnel["settled_shares"], 6)
                                   if funnel["pnl_usd"] is not None and funnel["settled_shares"] else None)

        missed = [o for o in orders if not (o.get("filled_shares") or 0) > EPS_SHARES
                  and o.get("status") in MISSED_STATUSES]
        resolved_misses = [o for o in missed if o["would_have_won"] is not None]
        misses = {"count": len(missed),
                  "resolved": len(resolved_misses),
                  "would_have_won": sum(1 for o in resolved_misses if o["would_have_won"]),
                  "hypothetical_pnl_if_filled": _sum(_hypothetical_pnl(o) for o in resolved_misses)}

        # Size by edge was removed 2026-12-04 (live: 1423 filled orders made
        # +240 against +308 at the configured size). Older orders keep their
        # `edge`, `edge_shares` and `edge_sizing`, which the history page shows.
        # The round's first buy is a GTC: how many bought at all, and how their
        # shares split between the immediate (taker) fill and what the resting
        # remainder later filled (maker).
        gtc_orders = [o for o in orders if o.get("stage") == "gtc"]
        gtc_filled = [o for o in gtc_orders if (o.get("filled_shares") or 0) > EPS_SHARES]
        gtc_rested = [o for o in gtc_filled if (o.get("maker_shares") or 0) > EPS_SHARES]
        gtc = {"orders": len(gtc_orders), "filled": len(gtc_filled),
               "fill_rate": _ratio(len(gtc_filled), len(gtc_orders)),
               "rested_fills": len(gtc_rested),
               "taker_shares": _sum(o.get("taker_shares") for o in gtc_filled),
               "maker_shares": _sum(o.get("maker_shares") for o in gtc_filled)}
        # Shadow regime pause (records only): the round's orders whose signal
        # came in a wild market. What they made is what pausing would have
        # given up (a loss saved when negative).
        judged = [o for o in orders if o.get("regime_pause") is not None]
        paused = [o for o in judged if o.get("regime_pause")]
        paused_got = [o for o in paused if (o.get("filled_shares") or 0) > EPS_SHARES]
        paused_done = [o for o in paused_got if o["outcome"] in ("won", "lost")]
        kept_done = [o for o in judged if not o.get("regime_pause") and (o.get("filled_shares") or 0) > EPS_SHARES
                     and o["outcome"] in ("won", "lost")]
        paused_pnl = _sum(pnl_of(o)[0] for o in paused_done)
        regime = {"judged": len(judged), "would_pause": len(paused), "would_pause_rate": _ratio(len(paused), len(judged)),
                  "by_signals": sum(1 for o in paused if o.get("regime_reason") == "signals"),
                  "by_vol": sum(1 for o in paused if o.get("regime_reason") == "vol"),
                  "paused_filled": len(paused_got), "paused_settled": len(paused_done),
                  "paused_won": sum(1 for o in paused_done if o["outcome"] == "won"),
                  "paused_win_rate": _ratio(sum(1 for o in paused_done if o["outcome"] == "won"), len(paused_done)),
                  "paused_pnl_usd": paused_pnl,
                  "kept_settled": len(kept_done),
                  "kept_win_rate": _ratio(sum(1 for o in kept_done if o["outcome"] == "won"), len(kept_done)),
                  "kept_pnl_usd": _sum(pnl_of(o)[0] for o in kept_done),
                  "net_if_paused_usd": None if paused_pnl is None else -paused_pnl}
        late = sorted(o["late_by_ms"] for o in missed if o.get("late_by_ms") is not None)
        histogram = {label: 0 for label, _, _ in LATE_BUCKETS}
        for value in late:
            for label, low, high in LATE_BUCKETS:
                if (low is None or value >= low) and (high is None or value < high):
                    histogram[label] += 1
                    break
        gone = lambda rows: sorted(o["ask_gone_after_trade_ms"] for o in rows
                                   if o.get("ask_gone_after_trade_ms") is not None)
        late_by = {"n": len(late), "p10": _quantile(late, 0.1), "p50": _quantile(late, 0.5),
                   "p90": _quantile(late, 0.9), "histogram": histogram,
                   "ask_gone_after_trade_ms": {
                       "missed": {"n": len(gone(missed)), "p50": _quantile(gone(missed), 0.5),
                                  "p90": _quantile(gone(missed), 0.9)},
                       "filled": {"n": len(gone(filled)), "p50": _quantile(gone(filled), 0.5),
                                  "p90": _quantile(gone(filled), 0.9)}}}

        latency = {}
        for field in ("t_signal_ms", "t_decide_ms", "t_post_ms", "t_ack_ms", "t_total_ms"):
            values = sorted(o[field] for o in orders if o.get(field) is not None)
            latency[field] = {"n": len(values), "p50": _quantile(values, 0.5), "p90": _quantile(values, 0.9)}

        # By signal source (2026-12-07: 2bp or flow), venue and line.
        groups = {}
        for order in orders:
            groups.setdefault((order.get("signal_source") or "2bp", order.get("venue"), order.get("line")), []).append(order)
        rows = []
        for (source, venue, line), items in sorted(groups.items(), key=lambda item: tuple(str(k) for k in item[0])):
            got = [o for o in items if (o.get("filled_shares") or 0) > EPS_SHARES]
            done = [o for o in got if o["outcome"] in ("won", "lost")]
            wins = sum(1 for o in done if o["outcome"] == "won")
            rows.append({"signal_source": source, "venue": venue, "line": line, "orders": len(items), "filled": len(got),
                         "fill_rate": _ratio(len(got), len(items)), "settled": len(done), "won": wins,
                         "win_rate": _ratio(wins, len(done)), "pnl_usd": _sum(pnl_of(o)[0] for o in done)})
        lines = []
        for venue, counters in ((runtime.get("lead_lines") or {}).get("venues") or {}).items():
            tokyo, direct = counters.get("tokyo") or {}, counters.get("direct") or {}
            total = (tokyo.get("delivered") or 0) + (direct.get("delivered") or 0)
            lines.append({"venue": venue, "tokyo_delivered": tokyo.get("delivered"),
                          "direct_delivered": direct.get("delivered"),
                          "tokyo_first_share": _ratio(tokyo.get("delivered") or 0, total),
                          "tokyo_lead_mean_ms": tokyo.get("leadMeanMs"),
                          "direct_lead_mean_ms": direct.get("leadMeanMs")})

        hours = [{"hour": hour, "orders": 0, "filled": 0, "won": 0, "settled": 0, "pnl_usd": None}
                 for hour in HOURS]
        for order in orders:
            at = order.get("round_start") or order.get("recv_ts")
            if at is None:
                continue
            row = hours[datetime.fromtimestamp(at, RISK_DAY_TZ).hour]
            row["orders"] += 1
            if (order.get("filled_shares") or 0) > EPS_SHARES:
                row["filled"] += 1
                if order["outcome"] in ("won", "lost"):
                    row["settled"] += 1
                    row["won"] += order["outcome"] == "won"
                    value = pnl_of(order)[0]
                    if value is not None:
                        row["pnl_usd"] = round((row["pnl_usd"] or 0) + value, 6)
        # Retry after a miss. Live: the retries sent and what they made, by
        # their place (1st retry, 2nd, ...). Shadow (retries off or used up):
        # the signal a further try would have taken, bought at its ask + the
        # premium and held to the close (fill assumed, no fee): an upper bound.
        # An older engine's reverse-only retry wrote shadows without `nth`;
        # they judged another rule and are left out.
        judged = [dict(item) for item in base.get("retries", []) if item.get("nth") is not None]

        def _paper(item):
            ask, premium, shares = item.get("ask"), item.get("limit_premium"), item.get("config_shares")
            if ask is None or item["won"] is None or premium is None or not shares:
                return None
            price = ask + premium
            return shares * (1 - price) if item["won"] else -shares * price

        def _paper_group(items):
            done = [i for i in items if i["won"] is not None and i.get("ask") is not None]
            return {"rounds": len(done), "won": sum(1 for i in done if i["won"]),
                    "win_rate": _ratio(sum(1 for i in done if i["won"]), len(done)),
                    "pnl_if_filled_usd": _sum(_paper(i) for i in done)}

        def _live_group(rows):
            got = [o for o in rows if (o.get("filled_shares") or 0) > EPS_SHARES]
            done = [o for o in got if o["outcome"] in ("won", "lost")]
            wins = sum(1 for o in done if o["outcome"] == "won")
            return {"sent": len(rows), "filled": len(got), "fill_rate": _ratio(len(got), len(rows)),
                    "settled": len(done), "won": wins, "win_rate": _ratio(wins, len(done)),
                    "shares": _sum(o.get("filled_shares") for o in done),
                    "pnl_usd": _sum(pnl_of(o)[0] for o in done)}
        by_n = {}
        for o in retried:
            n = int(o.get("retry_n") or 1)
            by_n.setdefault(n, []).append(o)
        retry = {"live": {**_live_group(retried), "by_n": {str(n): _live_group(rows) for n, rows in sorted(by_n.items())}},
                 "shadow": {**_paper_group(judged),
                            "off": _paper_group([i for i in judged if i.get("skip") == "off"]),
                            "limit": _paper_group([i for i in judged if i.get("skip") == "limit"])}}
        return {"run_id": run_id, "range": range, "from": start, "to": now, "run_count": len(run_ids),
                "funnel": funnel, "misses": misses, "late_by_ms": late_by, "latency": latency,
                "by_source": {"rows": rows, "lines": lines}, "skips": skips, "by_hour": hours, "gtc": gtc, "regime": regime,
                "retry": retry}

    def flow_compare(self, *, since=None, gates=None, now=None):
        """GET /api/stats/flow: every signal source (the taker-flow sets and
        the 2 bp rule), each round's FIRST signal that passes the gates, judged
        against the round's official result.

        Every source is judged on the same rounds and the same gates, so the
        only difference left is the source. A source takes at most one buy a
        round (as live), its first passing signal; the round counts only when
        its winner is known. Per source: rounds, direction right, the ask,
        whether it would fill (the ask 600 ms later still at or under the
        limit), paper PnL a share at ask + premium with the taker fee, and the
        two halves by time. Also how it compares with the 2 bp rule on the
        rounds both took, and by net size for the flow sets.

        `gates`: fromSec, toSec, openBandBp (|band| over it is skipped), minAsk,
        maxAsk, limitPremium, regimePause (skip > 12 signals or > 0.89 bp a
        second), minEdge. None = not applied."""
        g = {"fromSec": 30, "toSec": 265, "openBandBp": None, "minAsk": None, "maxAsk": 0.65,
             "limitPremium": 0.04, "regimePause": False, "minEdge": None, **(gates or {})}
        now = time.time() if now is None else now
        since = now - FLOW_KEEP_DAYS * 86400 if since is None else since
        with self._connect() as db:
            if not self._has_table(db, "flow_signals"):
                return {"available": False, "sources": [], "gates": g}
            rows = db.execute("""SELECT market_id, round_start, seq, source, direction, trade_time_ms, sec_since_open,
                net_btc, ask, band_bp, signals300, vol300_bp, edge, ask_after, ask_after_ms, winner FROM flow_signals
                WHERE round_start >= ? AND winner IS NOT NULL ORDER BY round_start, market_id, seq""", (since,)).fetchall()
            unknown = db.execute("SELECT COUNT(DISTINCT market_id) FROM flow_signals WHERE round_start >= ? AND winner IS NULL",
                                 (since,)).fetchone()[0]
            # The 2 bp signals' volatility over time, for each round's hour before.
            vol_rows = db.execute("""SELECT received_at, vol300_bp FROM flow_signals
                WHERE source='lead2bp' AND vol300_bp IS NOT NULL AND received_at >= ? ORDER BY received_at""",
                                  (since - 3600,)).fetchall()
            delay_rows = db.execute("""SELECT received_at, relay_recv_ms - trade_time_ms FROM flow_signals
                WHERE source='lead2bp' AND relay_recv_ms IS NOT NULL AND trade_time_ms IS NOT NULL AND received_at >= ?
                ORDER BY received_at""", (since - 300,)).fetchall()

        def passes(r):
            if r["sec_since_open"] is None or not (g["fromSec"] <= r["sec_since_open"] < g["toSec"]):
                return False
            if g["openBandBp"] is not None and (r["band_bp"] is None or not (-g["openBandBp"] <= r["band_bp"] < g["openBandBp"])):
                return False
            if r["ask"] is None or r["ask"] > g["maxAsk"] + 1e-9:
                return False
            if g["minAsk"] is not None and r["ask"] < g["minAsk"] - 1e-9:
                return False
            if g["regimePause"] and ((r["signals300"] or 0) > 12 or (r["vol300_bp"] or 0) > 0.89):
                return False
            if g["minEdge"] is not None and (r["edge"] is None or r["edge"] < g["minEdge"]):
                return False
            return True

        # Each source's first passing signal per round.
        first = {}
        for r in rows:
            key = (r["source"], r["market_id"])
            if key not in first and passes(r):
                first[key] = r
        premium = g["limitPremium"]

        def score(r):
            limit = round(min(0.99, r["ask"] + premium), 2)
            won = r["direction"] == r["winner"]
            fee = TAKER_FEE_RATE * limit * (1 - limit)
            # The fill estimate (2026-12-05): the ask FLOW_FILL_DELAY_MS later
            # still within the limit. Rows sampled at 600 ms before that are
            # not used for it (they called 70% filled against live's 53%).
            calibrated = r["ask_after"] is not None and r["ask_after_ms"] == FLOW_FILL_DELAY_MS
            fills = calibrated and r["ask_after"] <= limit + 1e-9
            return {"won": won, "limit": limit, "cost": limit + fee, "per": (1 - limit - fee) if won else -(limit + fee),
                    "fills": fills, "known_fill": calibrated, "old_fill": r["ask_after"] is not None and not calibrated}

        by_source = {}
        for (source, market), r in first.items():
            by_source.setdefault(source, []).append((r, score(r)))
        starts = sorted({r["round_start"] for r in first.values()})
        mid = starts[len(starts) // 2] if starts else None
        lead = {market: r for (source, market), r in first.items() if source == "lead2bp"}

        def summarize(items):
            if not items:
                return None
            n = len(items)
            won = sum(1 for _, s in items if s["won"])
            filled = [(r, s) for r, s in items if s["fills"]]
            per = [s["per"] for _, s in items]
            per_filled = [s["per"] for _, s in filled]
            mean = sum(per) / n
            sd = (sum((x - mean) ** 2 for x in per) / (n - 1)) ** 0.5 if n > 1 else 0.0
            return {"rounds": n, "won": won, "win_rate": won / n,
                    # The win rate that breaks even: a share costs limit + fee and pays 1.
                    "breakeven": sum(s["cost"] for _, s in items) / n,
                    "win_ci": 1.96 * ((won / n) * (1 - won / n) / n) ** 0.5,
                    "ask_median": sorted(r["ask"] for r, _ in items)[n // 2],
                    # None until a row has the calibrated sample (not 0%: unknown).
                    "fill_rate": (sum(1 for _, s in items if s["known_fill"] and s["fills"])
                                  / sum(1 for _, s in items if s["known_fill"]))
                    if any(s["known_fill"] for _, s in items) else None,
                    "fill_known": sum(1 for _, s in items if s["known_fill"]),
                    "fill_old": sum(1 for _, s in items if s["old_fill"]),
                    "per_share": mean, "t": mean / (sd / n ** 0.5) if sd else 0.0,
                    # The orders the estimate calls filled win less than it can see
                    # (FLOW_FILL_WIN_PENALTY): a win and a loss differ by 1 a share,
                    # so their value a share moves by exactly the penalty.
                    "per_share_filled_raw": sum(per_filled) / len(per_filled) if per_filled else None,
                    "per_share_filled": sum(per_filled) / len(per_filled) - FLOW_FILL_WIN_PENALTY if per_filled else None,
                    "pnl_filled_5": round((sum(per_filled) - FLOW_FILL_WIN_PENALTY * len(per_filled)) * 5, 4)}

        vol_t = [row[0] for row in vol_rows]
        vol_sum = [0.0]
        for row in vol_rows:
            vol_sum.append(vol_sum[-1] + row[1])
        hour_vol = {}
        for (_, market), r in first.items():
            if market in hour_vol:
                continue
            a = bisect.bisect_left(vol_t, r["round_start"] - 3600); b = bisect.bisect_left(vol_t, r["round_start"])
            hour_vol[market] = (vol_sum[b] - vol_sum[a]) / (b - a) if b - a >= FLOW_HOUR_MIN_SIGNALS else None

        delay_t = [row[0] for row in delay_rows]
        relay_delay = {}
        for (_, market), r in first.items():
            if market in relay_delay:
                continue
            a = bisect.bisect_left(delay_t, r["round_start"] - 300); b = bisect.bisect_left(delay_t, r["round_start"])
            window = sorted(row[1] for row in delay_rows[a:b])
            relay_delay[market] = window[len(window) // 2] if len(window) >= FLOW_RELAY_MIN_SIGNALS else None

        def delay_band(market):
            v = relay_delay.get(market)
            if v is None:
                return None
            return next((band for band in FLOW_RELAY_DELAY_BANDS if v >= band[0] and (band[1] is None or v < band[1])), None)

        def hour_band(market):
            v = hour_vol.get(market)
            if v is None:
                return None
            return next((band for band in FLOW_HOUR_VOL_BANDS if v >= band[0] and (band[1] is None or v < band[1])), None)

        sources = []
        for source in sorted(by_source, key=lambda name: (name != "lead2bp", name)):
            items = by_source[source]
            entry = {"source": source, **(summarize(items) or {})}
            if mid is not None:
                entry["first_half"] = (summarize([x for x in items if x[0]["round_start"] < mid]) or {}).get("per_share")
                entry["second_half"] = (summarize([x for x in items if x[0]["round_start"] >= mid]) or {}).get("per_share")
            if source != "lead2bp":
                both = [(r, s) for r, s in items if r["market_id"] in lead]
                earlier = [r["trade_time_ms"] - lead[r["market_id"]]["trade_time_ms"] for r, _ in both
                           if r["trade_time_ms"] is not None and lead[r["market_id"]]["trade_time_ms"] is not None]
                lead_on_same = [score(lead[r["market_id"]]) for r, _ in both]
                entry["vs_2bp"] = {
                    "both": len(both), "only_this": len(items) - len(both),
                    "earlier": sum(1 for d in earlier if d < 0),
                    "earlier_ms_median": sorted(-d for d in earlier if d < 0)[len([d for d in earlier if d < 0]) // 2]
                    if any(d < 0 for d in earlier) else None,
                    "same_direction": sum(1 for r, _ in both if r["direction"] == lead[r["market_id"]]["direction"]),
                    "this_win_rate": sum(1 for _, s in both if s["won"]) / len(both) if both else None,
                    "lead_win_rate": sum(1 for s in lead_on_same if s["won"]) / len(lead_on_same) if lead_on_same else None,
                    "only_this_win_rate": (sum(1 for r, s in items if r["market_id"] not in lead and s["won"])
                                           / (len(items) - len(both))) if len(items) > len(both) else None}
                # By net size: does a bigger burst win more (the case for sizing by it)?
                # 10~15 since 2026-12-05 (the 10 BTC sets).
                bands = ((10, 15), (15, 25), (25, 40), (40, 60), (60, None))
                entry["by_net"] = []
                for low, high in bands:
                    band = [(r, s) for r, s in items if r["net_btc"] is not None
                            and abs(r["net_btc"]) >= low and (high is None or abs(r["net_btc"]) < high)]
                    if band:
                        entry["by_net"].append({"from": low, "to": high, **summarize(band)})
            # By how wild the hour before the round was (FLOW_HOUR_VOL_BANDS).
            entry["by_hour_vol"] = []
            for band in FLOW_HOUR_VOL_BANDS:
                part = [(r, s) for r, s in items if hour_band(r["market_id"]) == band]
                if part:
                    entry["by_hour_vol"].append({"from": band[0], "to": band[1], **summarize(part)})
            # By how busy the exchanges were in the 5 minutes before (FLOW_RELAY_DELAY_BANDS).
            entry["by_relay_delay"] = []
            for band in FLOW_RELAY_DELAY_BANDS:
                part = [(r, s) for r, s in items if delay_band(r["market_id"]) == band]
                if part:
                    entry["by_relay_delay"].append({"from": band[0], "to": band[1], **summarize(part)})
            sources.append(entry)
        return {"available": True, "since": since, "to": now, "gates": g, "rounds_unknown": unknown,
                "hour_vol_bands": [list(band) for band in FLOW_HOUR_VOL_BANDS],
                "hour_vol_unbanded": len({market for (_, market) in first if hour_vol.get(market) is None}),
                "relay_delay_bands": [list(band) for band in FLOW_RELAY_DELAY_BANDS],
                "relay_delay_unbanded": len({market for (_, market) in first if relay_delay.get(market) is None}),
                "fill_delay_ms": FLOW_FILL_DELAY_MS, "fill_win_penalty": FLOW_FILL_WIN_PENALTY,
                # The first round whose rows estimate fills (900 ms samples): the
                # estimated columns cover only the rounds from here on.
                "fill_since": min((r["round_start"] for r in first.values() if score(r)["known_fill"]), default=None),
                "rounds_judged": len({market for (_, market) in first}), "sources": sources}

    def lead_orders_page(self, run_id, *, range="run", limit=200, before=None, official=None, now=None):
        """GET /api/orders/lead: lead orders newest first, with the round's
        outcome and PnL. `before` is the recv_ts of the last row of the
        previous page."""
        limit = max(1, min(int(limit), 500))
        now = time.time() if now is None else now
        with self._connect() as db:
            run_ids, start = self._lead_scope(db, run_id, range, now)
            orders = self._lead_order_rows(db, run_ids, start)
        official = official or {}
        orders.sort(key=lambda o: (o.get("recv_ts") or 0, str(o.get("client_order_id"))), reverse=True)
        if before is not None:
            orders = [o for o in orders if (o.get("recv_ts") or 0) < before]
        page = orders[:limit]
        filled_rows = {}
        for order in orders:
            # The venue's round PnL includes an exit sale: it belongs to the round's buy row.
            if (order.get("filled_shares") or 0) > EPS_SHARES and order.get("stage") != "exit":
                filled_rows[str(order.get("round_id"))] = filled_rows.get(str(order.get("round_id")), 0) + 1
        for order in page:
            key = ("btc", str(order.get("round_id")))
            # The venue's round PnL goes on the round's one filled row; an
            # unfilled FAK whose rest order filled shows none.
            if order.get("stage") == "exit":
                order["pnl_source"] = None
            elif (order["outcome"] in ("won", "lost") and (order.get("filled_shares") or 0) > EPS_SHARES
                    and filled_rows.get(key[1]) == 1 and key in official and official[key].get("pnl") is not None):
                order["pnl"], order["pnl_source"] = official[key]["pnl"], "official"
            elif order["outcome"] in ("won", "lost") and order.get("pnl") is not None:
                order["pnl_source"] = "ledger"
            else:
                order["pnl_source"] = None
        return {"run_id": run_id, "range": range, "items": page,
                "next_before": page[-1].get("recv_ts") if len(orders) > limit else None}

    def run_account_id(self, run_id):
        """Return the durable account owner for access control checks."""
        with self._connect() as db:
            return self._run(db, run_id)["account_id"]

    def events(self, run_id, *, before_id=None, limit=100, kinds=None, asset_id=None, market_id=None, round_id=None):
        limit = max(1, min(int(limit), 200))
        with self._connect() as db:
            self._run(db, run_id)
            args = [run_id]
            clause = ""
            if before_id is not None:
                clause = " AND id < ?"
                args.append(int(before_id))
            if kinds is not None:
                kinds = tuple(kinds)
                if not kinds or any(kind not in EVENT_KINDS for kind in kinds):
                    raise ValueError("invalid event kinds")
                clause += f" AND kind IN ({','.join('?' for _ in kinds)})"
                args.extend(kinds)
            else:
                # Hundreds of signals a day would bury the run log's errors;
                # signals and lead orders are read on their own
                # (kinds=["lead_signal"], lead_orders_page). Named as the kinds
                # kept, not the ones dropped: a NOT IN read the run's rows newest
                # first and skipped every signal (20k rows, 0.6~9.6 s on pm-ire
                # 2026-12-03); an IN reads order_event_page per kind.
                kinds = tuple(sorted(EVENT_KINDS - {"lead_signal", "lead_order", "lead_exit_shadow", "lead_retry_shadow"}))
                clause += f" AND kind IN ({','.join('?' for _ in kinds)})"
                args.extend(kinds)
            if asset_id is not None:
                asset_id = _query_asset(asset_id)
                clause += " AND asset_id=?"
                args.append(asset_id)
            if market_id is not None:
                clause += " AND json_extract(payload,'$.market_id')=?"
                args.append(market_id)
            if round_id is not None:
                clause += " AND json_extract(payload,'$.round_id')=?"
                args.append(round_id)
            args.append(limit + 1)
            # INDEXED BY: the planner prefers event_page (run_id, id) for the
            # ORDER BY and then filters kind row by row.
            rows = list(db.execute("SELECT id,byte_offset,payload FROM events INDEXED BY order_event_page "
                                   "WHERE run_id=? AND kind!='platform_status'"
                                   + clause + " ORDER BY id DESC LIMIT ?", args))
            items = [{"id": row["id"], "byte_offset": row["byte_offset"], **json.loads(row["payload"])} for row in rows[:limit]]
            return {"run_id": run_id, "events": items,
                    "next_before_id": items[-1]["id"] if len(rows) > limit else None}

    def settlements_page(self, run_id, *, before_id=None, limit=100, asset_id=None, market_id=None, round_id=None):
        limit = max(1, min(int(limit), 200))
        with self._connect() as db:
            self._run(db, run_id)
            if not self._has_table(db, "settlement_details"):
                return {"run_id": run_id, "settlements": [], "next_before_id": None,
                        "available": False, "error": "settlement projection unavailable"}
            args = [run_id]
            clause = ""
            if before_id is not None:
                clause = " AND rowid<?"
                args.append(int(before_id))
            if asset_id is not None:
                clause += " AND asset_id=?"
                args.append(_query_asset(asset_id))
            if market_id is not None:
                clause += " AND market_id=?"
                args.append(market_id)
            if round_id is not None:
                clause += " AND round_id=?"
                args.append(round_id)
            args.append(limit + 1)
            rows = list(db.execute("SELECT rowid AS id,payload FROM settlement_details WHERE run_id=?"
                                   + clause + " ORDER BY rowid DESC LIMIT ?", args))
            items = [{"id": row["id"], **json.loads(row["payload"])} for row in rows[:limit]]
            return {"run_id": run_id, "settlements": items,
                    "next_before_id": items[-1]["id"] if len(rows) > limit else None}

    def traded_rounds(self, run_id, *, range="run", asset_id=None, now=None):
        """{(asset, roundId): committed cost} of rounds the engine traded.

        range=run: this run only; today/month/all: every live run of the
        account, rounds starting at or after the range start. Settled results
        come from the venue (official_pnl); this says which rounds are ours and
        what each one has at stake until the venue reports it."""
        asset_id = _query_asset(asset_id)
        start = _range_start(range, time.time() if now is None else now)
        with self._connect() as db:
            selected = self._run(db, run_id)
            if not self._has_table(db, "trade_details"):
                return {}
            run_ids = [run_id]
            if range != "run" and selected["account_id"]:
                run_ids = [row[0] for row in db.execute(
                    "SELECT run_id FROM runs WHERE mode='live' AND lower(account_id)=lower(?)", (selected["account_id"],))]
            marks = ",".join("?" for _ in run_ids)
            args, clause = list(run_ids), ""
            if asset_id is not None:
                clause += " AND asset_id=?"
                args.append(asset_id)
            rows = db.execute(f"""SELECT asset_id, round_id, SUM(cost) AS cost FROM (
                    SELECT asset_id, json_extract(payload,'$.round_id') AS round_id,
                        -- a sale (exitOnReverse) gives its amount back
                        CASE WHEN json_extract(payload,'$.direction')='SELL' THEN -1 ELSE 1 END
                            * COALESCE(json_extract(payload,'$.amount'),0)
                            + COALESCE(json_extract(payload,'$.fee'), json_extract(payload,'$.fee_estimate'),0) AS cost
                    FROM trade_details WHERE run_id IN ({marks})
                      AND COALESCE(json_extract(payload,'$.trade_status'),'') != 'FAILED'
                      AND json_extract(payload,'$.round_id') IS NOT NULL{clause}
                    -- a fill re-journaled by a later run counts once
                    GROUP BY json_extract(payload,'$.trade_id'), json_extract(payload,'$.order_id'))
                GROUP BY asset_id, round_id""", args)
            return {(row["asset_id"], str(row["round_id"])): float(row["cost"] or 0) for row in rows
                    if start is None or int(row["round_id"]) >= start}

    def rounds_page(self, run_id, *, before_round_id=None, limit=50, asset_id=None, round_id=None):
        """Per-round trade history: cost, shares, fees, average price and outcome.

        Aggregated from the confirmed fills rather than the runtime snapshot, so a
        stopped run still reports what it traded. Covers every live run of the
        run's account: the console's history is "the last N rounds", and one
        run usually trades only two or three (UI U5).
        """
        limit = max(1, min(int(limit), 200))
        asset_id = _query_asset(asset_id)
        with self._connect() as db:
            selected = self._run(db, run_id)
            if not self._has_table(db, "trade_details"):
                return {"run_id": run_id, "rounds": [], "next_before_round_id": None,
                        "error": "trade projection unavailable"}
            run_ids = [row[0] for row in db.execute(
                "SELECT run_id FROM runs WHERE mode='live' AND lower(account_id)=lower(?)",
                (selected["account_id"],))] if selected["account_id"] else [run_id]
            if run_id not in run_ids:
                run_ids.append(run_id)
            marks = ",".join("?" for _ in run_ids)
            clause, args = "", list(run_ids)
            if asset_id is not None:
                clause += " AND t.asset_id=?"
                args.append(asset_id)
            if round_id is not None:
                clause += " AND json_extract(t.payload,'$.round_id')=?"
                args.append(round_id)
            if before_round_id is not None:
                clause += " AND json_extract(t.payload,'$.round_id')<?"
                args.append(str(before_round_id))
            args.append(limit + 1)
            rows = list(db.execute(
                """SELECT t.asset_id AS asset_id,
                        json_extract(t.payload,'$.round_id') AS round_id,
                        MIN(json_extract(t.payload,'$.market_id')) AS market_id,
                        COUNT(*) AS fills,
                        SUM(CASE WHEN json_extract(t.payload,'$.direction')='SELL' THEN 0
                                 ELSE COALESCE(json_extract(t.payload,'$.amount'),0) END) AS notional,
                        SUM(CASE WHEN json_extract(t.payload,'$.direction')='SELL' THEN 0
                                 ELSE COALESCE(json_extract(t.payload,'$.filled_shares'),
                                               json_extract(t.payload,'$.shares'),0) END) AS shares,
                        -- what an exit sale (exitOnReverse) got back
                        SUM(CASE WHEN json_extract(t.payload,'$.direction')='SELL'
                                 THEN COALESCE(json_extract(t.payload,'$.amount'),0) ELSE 0 END) AS sold_notional,
                        SUM(CASE WHEN json_extract(t.payload,'$.direction')='SELL'
                                 THEN COALESCE(json_extract(t.payload,'$.filled_shares'),
                                               json_extract(t.payload,'$.shares'),0) ELSE 0 END) AS sold_shares,
                        SUM(COALESCE(json_extract(t.payload,'$.fee'),0)) AS fees,
                        SUM(COALESCE(json_extract(t.payload,'$.fee_estimate'),0)) AS fee_estimates,
                        SUM(json_extract(t.payload,'$.fee') IS NULL) AS missing_fees,
                        MAX(COALESCE(json_extract(t.payload,'$.time'),0)) AS last_time
                    FROM (SELECT * FROM trade_details WHERE run_id IN (""" + marks + """)
                          -- a fill re-journaled by a later run counts once
                          GROUP BY json_extract(payload,'$.trade_id'), json_extract(payload,'$.order_id')) t
                    WHERE COALESCE(json_extract(t.payload,'$.trade_status'),'') != 'FAILED'
                      AND json_extract(t.payload,'$.round_id') IS NOT NULL""" + clause
                + """ GROUP BY t.asset_id, json_extract(t.payload,'$.round_id')
                     ORDER BY json_extract(t.payload,'$.round_id') DESC LIMIT ?""", args))
            rounds = []
            for row in rows[:limit]:
                # The settled outcome lives in the run that traded the round
                # (P1-4); prefer a row that has a PnL, then a verified one.
                outcome = db.execute(f"SELECT status,pnl FROM market_details WHERE run_id IN ({marks}) AND asset_id=? "
                                     "AND round_id=? ORDER BY pnl IS NULL LIMIT 1",
                                     (*run_ids, row["asset_id"], row["round_id"])).fetchone()
                settlement = db.execute(f"SELECT payload,verified FROM settlement_details WHERE run_id IN ({marks}) "
                                        "AND asset_id=? AND json_extract(payload,'$.round_id')=? "
                                        "ORDER BY verified DESC, pnl IS NULL LIMIT 1",
                                        (*run_ids, row["asset_id"], row["round_id"])).fetchone()
                payload = json.loads(settlement["payload"]) if settlement else {}
                shares, notional = row["shares"] or 0, row["notional"] or 0
                fees = row["fees"] or 0
                # A derived fee is not confirmed cost, so keep it separate; total
                # cost falls back to the estimate only to show committed capital.
                sold_notional = row["sold_notional"] or 0
                cost = notional - sold_notional + (fees if not row["missing_fees"] else fees + (row["fee_estimates"] or 0))
                rounds.append({
                    "roundId": row["round_id"], "assetId": row["asset_id"], "marketId": row["market_id"],
                    "fills": row["fills"], "shares": shares or None,
                    # Publish the confirmed fee sum with its caveat count rather
                    # than blanking a round whose fees are mostly known.
                    "notional": notional, "fees": fees, "missingFees": row["missing_fees"],
                    "estimatedFees": row["fee_estimates"] or 0, "cost": cost,
                    "averagePrice": (notional / shares) if shares else None,
                    "soldShares": row["sold_shares"] or 0, "soldNotional": sold_notional,
                    "status": outcome["status"] if outcome else None,
                    "pnl": outcome["pnl"] if outcome else None,
                    "settlementState": payload.get("state"),
                    "creditedUsd": payload.get("credited_usd"),
                    "settlementReason": payload.get("reason"),
                    "settled": bool(settlement["verified"]) if settlement else False,
                    "lastTime": row["last_time"] or None,
                })
            return {"run_id": run_id, "rounds": rounds,
                    "next_before_round_id": rounds[-1]["roundId"] if len(rows) > limit else None}

    def metadata(self, run_id):
        """Return projection freshness without ingesting or reading journal contents."""
        with self._connect() as db:
            run = self._run(db, run_id)
            runtime = db.execute("SELECT source_at FROM platform_runtime WHERE run_id=?", (run_id,)).fetchone() \
                if self._has_table(db, "platform_runtime") else None
            # Every ledger endpoint asks: read the event times only without a
            # runtime (a full payload scan of the run's events otherwise).
            as_of = runtime["source_at"] if runtime else db.execute(
                "SELECT MAX(COALESCE(json_extract(payload,'$.engine_ts'),json_extract(payload,'$.time'))) "
                "FROM events WHERE run_id=?", (run_id,)).fetchone()[0]
        stale = bool(run["source_error"] or run["invalid_records"] or _journal_lag(run)[1] or as_of is None)
        return {"source": "ledger", "asOf": as_of,
                "stale": stale, "error": "ledger_projection_incomplete" if stale else None,
                "runId": run_id}
