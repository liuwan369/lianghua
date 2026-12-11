"""The control plane's binance-lead strategy config.

- default_config() is BINANCE_LEAD_DEFAULTS plus the control plane's run
  settings (mode/durationMinutes/maxRounds/assetId), read from the built engine;
- validate_config() accepts exactly what the engine's readStrategyConfig
  (normalizeBinanceLeadConfig) accepts, checked case by case against the engine;
- a file the store writes is read by the engine as written;
- a published config from before maxAsk / openBandBp / openLine / leadVenues /
  tokyoRelay loads with the engine's defaults for them;
- a published config that still carries the retired settings (makerHoldSec,
  leadSource, the edge tiers, the reverse leg, and since 2026-11-30 the FAK
  entry, its rest shadow, the exit on a reverse signal and the reverse-only
  retry) loads without them, as the engine reads it; a draft submitting them
  is rejected;
- only btc is accepted;
- a reversal config is never loaded: not at the new path (ConfigStoreError,
  never replaced by defaults), not as a draft (ConfigValidationError).

Needs `cd backend/engine && npm run build` first.
Run:  python scripts/regress/lead-config.py
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from dashboard.config import ConfigStoreError, ConfigValidationError  # noqa: E402
from dashboard.strategy_config import (JUST_RETIRED, RETIRED_FIELDS, STRATEGY_ID, StrategyConfigStore,  # noqa: E402
                                       _stored, default_config, validate_config)

RUN_SETTINGS = {"mode", "durationMinutes", "maxRounds", "assetId"}
DIST = ROOT / "backend" / "engine" / "dist"


def engine(script_body: str, payload) -> object:
    """Run an ES module against the built engine; payload in, JSON out."""
    with tempfile.TemporaryDirectory() as tmp:
        script = Path(tmp) / "probe.mjs"
        script.write_text(
            "import { pathToFileURL } from 'node:url';\n"
            f"const dist = {json.dumps(str(DIST))};\n"
            "const load = (p) => import(pathToFileURL(`${dist}/${p}`).href);\n"
            "const payload = JSON.parse(await new Promise((r) => { let s = ''; process.stdin.on('data', (c) => s += c);"
            " process.stdin.on('end', () => r(s)); }));\n"
            + script_body, encoding="utf-8")
        done = subprocess.run(["node", str(script)], input=json.dumps(payload), capture_output=True,
                              text=True, encoding="utf-8", timeout=60)
        assert done.returncode == 0, done.stderr
        return json.loads(done.stdout)


def document(config):
    return {"schemaVersion": 1, "strategyId": STRATEGY_ID, "savedRevision": 1,
            "savedAt": "2026-10-25T00:00:00Z", "config": config}


def rejected(config):
    try:
        validate_config(config)
    except ConfigValidationError:
        return True
    return False


# --- defaults are the engine's ---
assert STRATEGY_ID == "binance-lead"
defaults = default_config()
engine_defaults = engine("const { BINANCE_LEAD_DEFAULTS } = await load('strategies/binance-lead.js');\n"
                         "console.log(JSON.stringify(BINANCE_LEAD_DEFAULTS));", None)
strategy_fields = {k: v for k, v in defaults.items() if k not in RUN_SETTINGS}
for key in ("instanceId", "revision", "assetId"):
    engine_defaults.pop(key)
assert {k: v for k, v in strategy_fields.items() if v is not None or k in engine_defaults} == engine_defaults, (strategy_fields, engine_defaults)
assert {k for k, v in strategy_fields.items() if v is None} == {"roundBudgetUsd", "totalBudgetUsd", "dailyLossUsd", "minEdge", "minAsk",
                                                                "ratchetStepUsd", "ratchetLiftUsd"}
assert defaults["assetId"] == "btc" and defaults["mode"] == "live"
assert defaults["durationMinutes"] == 0 and defaults["maxRounds"] == 0
validate_config(defaults)

# --- every boundary is judged the same way by the control plane and the engine ---
CASES = [("shares", v) for v in (0, -1, 0.5, 5, 10000, 10000.1, "5", True, None)]
CASES += [("thresholdBp", v) for v in (0, 0.1, 2, 1000, 1000.5, -2)]
CASES += [("windowMs", v) for v in (0, 1, 250, 60000, 60001)]
CASES += [("limitPremium", v) for v in (-0.01, 0, 0.03, 0.99, 1)]
CASES += [("maxAsk", v) for v in (0, -0.1, 0.01, 0.8, 0.99, 1, 1.5, "0.8", None)]
CASES += [("leadVenues", v) for v in (["bybit"], ["okx", "binance"], ["bybit", "binance", "okx"], [], ["bybit", "bybit"],
                                      ["kraken"], "bybit", None)]
CASES += [("tokyoRelay", v) for v in (True, False, 1, "true", None)]
CASES += [("directVenues", v) for v in (["bybit"], [], ["bybit", "binance", "okx"], ["bybit", "bybit"], ["kraken"], "bybit", None)]
CASES += [("openBandBp", v) for v in (0, 5, 1000, -1, 1001, "5", None)]
CASES += [("openLine", v) for v in ("tick", "mean60", "close", None)]
CASES += [(("fromSec", "toSec"), v) for v in ((0, 300), (-1, 265), (265, 265), (270, 265), (15, 301), (0, 0.5), (299, 300))]
CASES += [("maxQuoteAgeSeconds", v) for v in (0, 0.1, 2, -1)]
CASES += [("retryMax", v) for v in (0, 1, 3, 4, -1, 1.5, "1", True, None)]
CASES += [("retrySameDirNoBand", v) for v in (True, False, 1, "on", None)]
CASES += [("restAfterMissSec", v) for v in (0, 0.5, 5, 30, 31, -1, None)]
CASES += [("maxQuoteSkewSeconds", v) for v in (0, 1.5, -1)]
CASES += [(key, v) for key in ("roundBudgetUsd", "totalBudgetUsd", "dailyLossUsd") for v in (None, 0, -5, 5)]
CASES += [(("ratchetStepUsd", "ratchetLiftUsd"), v) for v in ((None, None), (20, 10), (20, 20), (20, 30), (20, None), (None, 10), (10, 0))]
configs, python_ok = [], []
for key, value in CASES:
    config = dict(defaults)
    if isinstance(key, tuple):
        config.update(zip(key, value))
    else:
        config[key] = value
    configs.append(config)
    # A published file, read as both sides read one (legacy values mapped).
    python_ok.append(not rejected(_stored(config)))
with tempfile.TemporaryDirectory() as tmp:
    paths = []
    for index, config in enumerate(configs):
        path = Path(tmp) / f"case-{index}.json"
        path.write_text(json.dumps(document(config)), encoding="utf-8")
        paths.append(str(path))
    engine_ok = engine("const { readStrategyConfig } = await load('cli/platform.js');\n"
                       "console.log(JSON.stringify(payload.map((p) => { try { readStrategyConfig(p); return true; }"
                       " catch { return false; } })));", paths)
for (key, value), mine, theirs in zip(CASES, python_ok, engine_ok):
    assert mine == theirs, f"{key}={value!r}: control plane {'accepts' if mine else 'rejects'}, engine {'accepts' if theirs else 'rejects'}"
assert python_ok.count(False) >= 25 and python_ok.count(True) >= 20, "both sides of every boundary are exercised"
assert [ok for (key, _), ok in zip(CASES, python_ok) if key == "leadVenues"] == [True, True, True, False, False, False, False, False]
assert [ok for (key, _), ok in zip(CASES, python_ok) if key == "tokyoRelay"] == [True, True, False, False, False]
assert [ok for (key, _), ok in zip(CASES, python_ok) if key == "directVenues"] == [True, True, True, False, False, False, False]

# Values JSON cannot carry, and the control plane's own run settings.
for key, value in (("shares", float("nan")), ("thresholdBp", float("inf")), ("durationMinutes", -1),
                   ("maxRounds", 1.5), ("maxRounds", 10001), ("mode", "paper"), ("assetId", "eth"),
                   ("assetId", "doge2")):
    assert rejected({**defaults, key: value}), f"{key}={value!r} must be rejected"
assert validate_config({**defaults, "assetId": "BTC "})["assetId"] == "btc"
assert validate_config({**defaults, "maxRounds": 3.0})["maxRounds"] == 3

# --- the exact field set: no retired field, nothing missing ---
for extra in ("triggerPrice", "stageShares", "firstTriggerFromSec", "confirmationPrice",
              *(f for f in RETIRED_FIELDS if f not in JUST_RETIRED)):
    assert rejected({**defaults, extra: 0}), f"{extra} is not a binance-lead field"
# JUST_RETIRED (removed in the build being deployed): a draft from a browser
# page opened before the deploy still publishes, with the field dropped.
for just in JUST_RETIRED:
    accepted = validate_config({**defaults, just: True})
    assert just not in accepted, f"{just} is dropped from a draft, not kept"
    assert set(accepted) == set(defaults), f"{just}: the rest of the draft is unchanged"
ADDED = ("maxAsk", "openBandBp", "openLine", "leadVenues", "tokyoRelay", "restAfterMissSec", "regimePause",
         "directVenues", "minEdge", "ratchetStepUsd", "ratchetLiftUsd",
         "retryMax", "retrySameDirNoBand", "minAsk",
         "regimePauseVolBp", "signalSource", "flowLiveWindowMs", "flowLiveNetBtc",
         "fairMode", "v1MinEdge", "v1Shrink",
         "scheme", "liveBuyEdge", "liveCloseEdge", "liveMaxTrades", "livePrice")
for missing in defaults:
    if missing in ADDED:
        continue                     # added after a revision was published: backfilled, below
    assert rejected({k: v for k, v in defaults.items() if k != missing}), f"a config without {missing} must be rejected"
old = validate_config({k: v for k, v in defaults.items() if k not in ADDED})
# Every buy is a GTC: its remainder is cancelled restAfterMissSec after it rests.
assert old["restAfterMissSec"] == 5, "an older config without the hold gets the engine's 5 s"
assert rejected({**defaults, "restAfterMissSec": 0}), "0 s would rest a GTC to the close"
assert old["regimePause"] is False, "an older config keeps trading in a wild market"
assert validate_config({**defaults, "regimePause": True})["regimePause"] is True
# The pause's volatility line (2026-12-09): 1.3 by default, (0, 10]; an older file gets 1.3.
assert defaults["regimePauseVolBp"] == 1.3 and old["regimePauseVolBp"] == 1.3
assert validate_config({**defaults, "regimePauseVolBp": 0.89})["regimePauseVolBp"] == 0.89
for bad in (0, -1, 10.01, "1.3", True, None):
    assert rejected({**defaults, "regimePauseVolBp": bad}), f"regimePauseVolBp={bad!r}"
assert rejected({**defaults, "regimePause": "on"})
# Size by edge was removed 2026-12-04: a stored edgeSizing is dropped, not an error.
assert "edgeSizing" not in old, "the retired field is not published any more"
assert "edgeSizing" not in validate_config({**defaults, "edgeSizing": True}), "a sent edgeSizing is dropped"
for field in ("retrySameDirNoBand",):
    assert validate_config({**defaults, field: True})[field] is True, field
    assert rejected({**defaults, field: "on"}), field
    assert rejected({**defaults, field: 1}), field
# The comparison recorder and its settings are gone (2026-12-07), as flowLive.
for gone in ("flowLive", "flowShadow", "flowCustomWindowMs", "flowCustomNetBtc"):
    assert gone not in defaults, gone
    assert gone not in validate_config({**defaults, gone: 15}), f"a sent {gone} is dropped"
# Fair mode (2026-12-09): off by default; v1 with v1MinEdge [0, 1] and v1Shrink (0, 1]; an older file is off.
assert (defaults["fairMode"], defaults["v1MinEdge"], defaults["v1Shrink"]) == ("off", 0.05, 0.45)
assert (old["fairMode"], old["v1MinEdge"], old["v1Shrink"]) == ("off", 0.05, 0.45)
assert validate_config({**defaults, "fairMode": "v1", "v1MinEdge": 0, "v1Shrink": 1})["fairMode"] == "v1"
for key, bad in (("fairMode", "on"), ("fairMode", None), ("v1MinEdge", -0.01), ("v1MinEdge", 1.01), ("v1MinEdge", "0.05"),
                 ("v1MinEdge", None), ("v1Shrink", 0), ("v1Shrink", 1.2), ("v1Shrink", True)):
    assert rejected({**defaults, key: bad}), f"{key}={bad!r}"
# Scheme (2026-12-11): signal by default; live with its three numbers; an older file is signal.
assert (defaults["scheme"], defaults["liveBuyEdge"], defaults["liveCloseEdge"], defaults["liveMaxTrades"]) == ("signal", 0.02, 0.08, 10)
assert (old["scheme"], old["liveMaxTrades"]) == ("signal", 10)
assert validate_config({**defaults, "scheme": "live", "liveBuyEdge": 0, "liveCloseEdge": 1, "liveMaxTrades": 30})["scheme"] == "live"
for key, bad in (("scheme", "fast"), ("scheme", None), ("liveBuyEdge", -0.01), ("liveBuyEdge", 1.01), ("liveCloseEdge", "0.08"),
                 ("liveMaxTrades", 0), ("liveMaxTrades", 31), ("liveMaxTrades", 2.5), ("liveMaxTrades", True)):
    assert rejected({**defaults, key: bad}), f"{key}={bad!r}"
assert rejected({**defaults, "scheme": "live", "leadVenues": ["okx"]}), "live needs bybit"
# livePrice (2026-12-11): bybit by default; composite needs all three perps under live.
assert defaults["livePrice"] == "bybit" and old["livePrice"] == "bybit"
assert validate_config({**defaults, "scheme": "live", "livePrice": "composite"})["livePrice"] == "composite"
assert rejected({**defaults, "livePrice": "binance"})
assert rejected({**defaults, "scheme": "live", "livePrice": "composite", "leadVenues": ["bybit", "okx"]}), "composite needs all three"
assert validate_config({**defaults, "scheme": "signal", "livePrice": "composite", "leadVenues": ["bybit"]})["livePrice"] == "composite"
assert validate_config({**defaults, "scheme": "signal", "leadVenues": ["okx"]})["leadVenues"] == ["okx"], "signal does not"
# The signal source (2026-12-07): 2 bp by default; flow places with its own detector.
assert (defaults["signalSource"], defaults["flowLiveWindowMs"], defaults["flowLiveNetBtc"]) == ("2bp", 500, 40)
assert validate_config({**defaults, "signalSource": "flow"})["signalSource"] == "flow"
assert rejected({**defaults, "signalSource": "bybit"})
assert rejected({**defaults, "flowLiveNetBtc": 14.9}), "under 15 BTC"
assert rejected({**defaults, "flowLiveWindowMs": 2001}), "over 2 s"
# flowLive is just retired: a draft from a page opened before the deploy publishes, without it.
assert "flowLive" not in validate_config({**defaults, "flowLive": False}), "a sent flowLive is dropped"
assert validate_config({**defaults, "flowLiveNetBtc": 15})["flowLiveNetBtc"] == 15, "15 is the floor"
# The console and the engine agree on every flow value (accept and reject alike).
flow_cases = ([("regimePauseVolBp", v) for v in (0, 0.01, 0.89, 1.3, 10, 10.01)]
              + [("flowLiveNetBtc", v) for v in (14.99, 15, 40, 1000)]
              + [("flowLiveWindowMs", v) for v in (0, 0.5, 500, 2000, 2001)]
              + [("signalSource", v) for v in ("2bp", "flow", "bybit", None)]
              + [("fairMode", v) for v in ("off", "v1", "on", None)]
              + [("v1MinEdge", v) for v in (-0.01, 0, 0.05, 1, 1.01)]
              + [("v1Shrink", v) for v in (0, 0.01, 0.45, 1, 1.01)]
              + [("scheme", v) for v in ("signal", "live", "fast", None)]
              + [("liveBuyEdge", v) for v in (-0.01, 0, 0.02, 1, 1.01)]
              + [("liveMaxTrades", v) for v in (0, 1, 10, 30, 31, 2.5)]
              + [("livePrice", v) for v in ("bybit", "composite", "binance", None)])
engine_says = engine(
    "const { normalizeBinanceLeadConfig } = await load('strategies/binance-lead.js');\n"
    "console.log(JSON.stringify(payload.map(([k, v]) => { try { normalizeBinanceLeadConfig({ [k]: v }); return true; }"
    " catch { return false; } })));", flow_cases)
for (key, value), engine_ok in zip(flow_cases, engine_says):
    console_ok = not rejected({**defaults, key: value})
    assert console_ok == engine_ok, f"{key}={value!r}: console {console_ok}, engine {engine_ok}"
# Skip a low-edge signal (2026-11-24): null = off, else a number in [-1, 1] (engine normalizeBinanceLeadConfig).
assert old["minEdge"] is None, "an older config buys whatever the edge"
assert validate_config({**defaults, "minEdge": -0.02})["minEdge"] == -0.02
for bad in ("-0.02", 2, -1.5, True, float("nan")):
    assert rejected({**defaults, "minEdge": bad}), f"minEdge={bad!r}"
# Run length (review 2026-12-02): 0 or at least 0.1, as the agent requires at start.
assert rejected({**defaults, "durationMinutes": 0.05}), "under 0.1 minute"
assert validate_config({**defaults, "durationMinutes": 0.1})["durationMinutes"] == 0.1
# Minimum ask (2026-12-02): null = off, else in (0, 1) and below maxAsk.
assert old["minAsk"] is None, "an older config buys at any ask"
assert validate_config({**defaults, "minAsk": 0.1})["minAsk"] == 0.1
for bad in (0, 1, -0.1, "0.1", True, float("nan")):
    assert rejected({**defaults, "minAsk": bad}), f"minAsk={bad!r}"
assert rejected({**defaults, "maxAsk": 0.65, "minAsk": 0.7}), "minAsk must be below maxAsk"
# Retry after a miss (2026-11-30): off in an older config; an integer 0..3.
assert old["retryMax"] == 0 and old["retrySameDirNoBand"] is False, "an older config never retries"
assert validate_config({**defaults, "retryMax": 2})["retryMax"] == 2
for bad in (4, -1, 1.5, "1", True):
    assert rejected({**defaults, "retryMax": bad}), f"retryMax={bad!r}"
# Profit ratchet (2026-11-25): both or neither, each positive, lift below step.
assert old["ratchetStepUsd"] is None and old["ratchetLiftUsd"] is None
ok = validate_config({**defaults, "ratchetStepUsd": 20, "ratchetLiftUsd": 10})
assert (ok["ratchetStepUsd"], ok["ratchetLiftUsd"]) == (20, 10)
for key in ("ratchetStepUsd", "ratchetLiftUsd"):
    for bad in (0, -5, "10", True):
        assert rejected({**defaults, key: bad, **({"ratchetLiftUsd": 10} if key == "ratchetStepUsd" else {"ratchetStepUsd": 20})}), f"{key}={bad!r}"
assert rejected({**defaults, "ratchetStepUsd": 20}), "step without lift"
assert rejected({**defaults, "ratchetLiftUsd": 10}), "lift without step"
assert rejected({**defaults, "ratchetStepUsd": 20, "ratchetLiftUsd": 20}), "lift must stay below step"
assert (old["maxAsk"], old["openBandBp"], old["openLine"], old["leadVenues"], old["tokyoRelay"]) == \
    (0.8, 0, "tick", ["bybit", "binance", "okx"], True)
assert old["directVenues"] == ["bybit", "binance", "okx"], "an older config keeps every direct line"

REVERSAL = {"assetId": "btc", "triggerPrice": .67, "confirmationPrice": .70, "maxBuyPrice": .70,
            "stageShares": [5], "maxStages": 1, "roundBudgetUsd": 5, "totalBudgetUsd": 10, "dailyLossUsd": 10,
            "durationMinutes": 0, "maxRounds": 3, "mode": "live", "maxQuoteAgeSeconds": 2,
            "maxQuoteSkewSeconds": 1.5, "firstTriggerFromSec": 0}
with tempfile.TemporaryDirectory() as tmp:
    store = StrategyConfigStore(Path(tmp) / "binance-lead-config.json")
    # --- nothing published: new defaults, revision 0 ---
    fresh = store.get()
    assert fresh["strategyId"] == STRATEGY_ID and fresh["savedRevision"] == 0 and fresh["config"] == defaults
    # --- a reversal draft is rejected, nothing written ---
    try:
        store.save_draft(REVERSAL, 0)
    except ConfigValidationError:
        pass
    else:
        raise AssertionError("a reversal config cannot be saved as a binance-lead draft")
    assert store.get_draft() is None
    # --- save -> the engine reads exactly what was saved ---
    chosen = {**defaults, "shares": 7, "thresholdBp": 2.5, "windowMs": 300, "limitPremium": 0.02, "fromSec": 20,
              "toSec": 260, "maxAsk": 0.75, "leadVenues": ["okx", "bybit"], "tokyoRelay": False, "directVenues": ["bybit"], "openBandBp": 5,
              "openLine": "mean60", "roundBudgetUsd": 5, "totalBudgetUsd": 50, "dailyLossUsd": 10, "maxRounds": 3}
    draft = store.save_draft(chosen, 0)
    saved = store.activate_draft(0, draft["draftId"])
    assert saved["savedRevision"] == 1 and saved["config"] == chosen
    on_disk = json.loads(store.path.read_text(encoding="utf-8"))
    assert on_disk["strategyId"] == "binance-lead" and on_disk["config"] == chosen
    read = engine("const { readStrategyConfig } = await load('cli/platform.js');\n"
                  "console.log(JSON.stringify(readStrategyConfig(payload)));", str(store.path))
    assert read["savedRevision"] == "1" and read["dailyLossUsd"] == 10
    expected = {k: v for k, v in chosen.items() if k not in {"mode", "durationMinutes", "maxRounds"}}
    assert read["config"] == {**expected, "instanceId": "binance-lead", "revision": "1"}, read["config"]
    # --- the server's published file still carries retired settings: both sides drop them ---
    retired = {**chosen, "makerHoldSec": 0, "leadSource": "bybit-perp", "midEdge": 0.08, "midShares": 0,
               "highEdge": 0.13, "highShares": 0, "reverseMaxAsk": 0, "reverseToSec": 285,
               # A file published during the hour the 80/40 trailing stop was live.
               "profitTrailFromUsd": 80, "profitTrailGivebackUsd": 40,
               # Every live account's file until 2026-11-30.
               "entryOrder": "gtc", "restShadow": True, "exitOnReverse": False, "retryReverse": True, "retryReverseBp": 3}
    retired.pop("leadVenues")
    retired.pop("tokyoRelay")
    retired.pop("directVenues")
    store.path.write_text(json.dumps(document(retired)), encoding="utf-8")
    loaded = StrategyConfigStore(store.path).get()
    assert loaded["config"] == {**chosen, "leadVenues": ["bybit", "binance", "okx"], "tokyoRelay": True,
                                "directVenues": ["bybit", "binance", "okx"]}, loaded["config"]
    read = engine("const { readStrategyConfig } = await load('cli/platform.js');\n"
                  "console.log(JSON.stringify(readStrategyConfig(payload)));", str(store.path))
    assert read["config"]["leadVenues"] == loaded["config"]["leadVenues"] and read["config"]["tokyoRelay"] is True
    assert not set(RETIRED_FIELDS) & set(read["config"]), "the engine drops them too"
    # An older FAK config with no rest stored restAfterMissSec 0: both sides read
    # it as the default 5 s hold (every buy is a GTC now), never as damage.
    store.path.write_text(json.dumps(document({**chosen, "restAfterMissSec": 0, "entryOrder": "fak"})), encoding="utf-8")
    assert StrategyConfigStore(store.path).get()["config"]["restAfterMissSec"] == 5
    read = engine("const { readStrategyConfig } = await load('cli/platform.js');\n"
                  "console.log(JSON.stringify(readStrategyConfig(payload)));", str(store.path))
    assert read["config"]["restAfterMissSec"] == 5
    assert rejected({**chosen, "restAfterMissSec": 0}), "a new draft with 0 is still refused"
    # --- a reversal document at the new path is damage, never silently replaced ---
    store.path.write_text(json.dumps({"schemaVersion": 1, "strategyId": "btc-reversal", "savedRevision": 22,
                                      "savedAt": "2026-10-20T00:00:00Z", "config": REVERSAL}), encoding="utf-8")
    for read_old in (StrategyConfigStore(store.path).get, store.get):
        try:
            read_old()
        except ConfigStoreError:
            continue
        raise AssertionError("a reversal document is not a binance-lead config")
    store.path.write_text(json.dumps(document(REVERSAL)), encoding="utf-8")
    try:
        StrategyConfigStore(store.path).get()
    except ConfigStoreError:
        pass
    else:
        raise AssertionError("reversal fields under the new strategy id are rejected too")
    # Only the added fields are filled in: a file with any other gap is still damage.
    store.path.write_text(json.dumps(document({k: v for k, v in chosen.items() if k != "shares"})), encoding="utf-8")
    try:
        StrategyConfigStore(store.path).get()
    except ConfigStoreError:
        pass
    else:
        raise AssertionError("a config missing another field is not backfilled")
print("lead-config OK")
