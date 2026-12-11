"""Durable configuration for the binance-lead strategy and its selected asset."""
from __future__ import annotations

import copy
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import tempfile
import uuid

from .config import (ConfigStore, ConfigValidationError, ConfigConflictError,
                     ConfigStoreError, _unique_object)

STRATEGY_ID = "binance-lead"
# binance-lead trades btc only (STRATEGY.md).
ASSET_ID = "btc"
# contracts.ts LEAD_VENUES: the venues whose perpetual trades signal.
LEAD_VENUES = ("bybit", "binance", "okx")
# binance-lead.ts OPEN_LINES: the tick at the open, or the 60 s mean before it.
OPEN_LINES = ("tick", "mean60")


def default_config() -> dict:
    # BINANCE_LEAD_DEFAULTS (backend/engine/src/strategies/binance-lead.ts) plus
    # the control plane's run settings, which reach the engine as flags.
    return {"assetId": ASSET_ID, "shares": 5, "thresholdBp": 2, "windowMs": 250, "limitPremium": 0.03,
            "fromSec": 15, "toSec": 265, "maxAsk": 0.8, "leadVenues": list(LEAD_VENUES), "tokyoRelay": True,
            "directVenues": list(LEAD_VENUES), "openBandBp": 0, "openLine": "tick", "restAfterMissSec": 5, "regimePause": False,
            "minEdge": None, "minAsk": None, "retryMax": 0, "retrySameDirNoBand": False, "regimePauseVolBp": 1.3,
            "signalSource": "2bp", "flowLiveWindowMs": 500, "flowLiveNetBtc": 40,
            "fairMode": "off", "v1MinEdge": 0.05, "v1Shrink": 0.45,
            "scheme": "signal", "liveBuyEdge": 0.02, "liveCloseEdge": 0.08, "liveMaxTrades": 10, "livePrice": "bybit",
            "maxQuoteAgeSeconds": 2, "maxQuoteSkewSeconds": 1.5,
            "roundBudgetUsd": None, "totalBudgetUsd": None, "dailyLossUsd": None,
            "ratchetStepUsd": None, "ratchetLiftUsd": None,
            "durationMinutes": 0, "maxRounds": 0, "mode": "live"}


# binance-lead.ts RETRY_MAX.
RETRY_MAX = 3


# A published file may predate these fields; it gets their defaults, as the
# engine's normalizeBinanceLeadConfig does. Any other missing field is damage.
ADDED_FIELDS = ("maxAsk", "openBandBp", "openLine", "leadVenues", "tokyoRelay", "restAfterMissSec", "regimePause",
                "directVenues", "minEdge", "ratchetStepUsd", "ratchetLiftUsd",
                "retryMax", "retrySameDirNoBand", "minAsk", "regimePauseVolBp",
                "signalSource", "flowLiveWindowMs", "flowLiveNetBtc",
                "fairMode", "v1MinEdge", "v1Shrink",
                "scheme", "liveBuyEdge", "liveCloseEdge", "liveMaxTrades", "livePrice")
# binance-lead.ts / flow-signal.ts: the flow detector's bounds.
FLOW_MIN_NET_BTC = 15
FLOW_MAX_WINDOW_MS = 2000
# Settings the engine dropped (73fd2fd, d2bfb59). The engine ignores them in a
# saved file, so a stored config carrying them loads without them; a submitted
# draft with them is still rejected.
RETIRED_FIELDS = ("makerHoldSec", "leadSource", "midEdge", "midShares", "highEdge", "highShares",
                  "reverseMaxAsk", "reverseToSec",
                  # The 80/40 trailing stop, live 2026-11-25 for ~1 h, replaced by the ratchet.
                  "profitTrailFromUsd", "profitTrailGivebackUsd",
                  # 2026-11-30 (binance-lead.ts RETIRED_CONFIG_KEYS): the FAK entry and
                  # its rest shadow, the exit on a reverse signal, the reverse-only retry.
                  "entryOrder", "restShadow", "exitOnReverse", "retryReverse", "retryReverseBp",
                  # 2026-12-04: size by edge (live 1423 filled orders made +240
                  # against +308 at the configured size, worse on all three
                  # accounts). The flow signal replaces the idea with traded size.
                  "edgeSizing",
                  # 2026-12-07: the always-off flow switch, replaced by signalSource;
                  # the comparison recorder and page (user: 功能太多太耗费资源).
                  "flowLive", "flowShadow", "flowCustomWindowMs", "flowCustomNetBtc")
# Removed in the build being deployed: dropped from a submitted draft instead of
# refused, so a browser page from before the deploy can still publish.
JUST_RETIRED = ("edgeSizing", "flowLive", "flowShadow", "flowCustomWindowMs", "flowCustomNetBtc")


def _stored(config):
    """A persisted config as the engine reads it (normalizeBinanceLeadConfig
    legacy): retired settings dropped, and an older FAK config's
    restAfterMissSec 0 (no rest) read as the default hold, since every buy is a
    GTC now. A submitted draft is not passed through this, so 0 is refused."""
    if not isinstance(config, dict):
        return config
    result = {key: value for key, value in config.items() if key not in RETIRED_FIELDS}
    if result.get("restAfterMissSec") == 0 and type(result["restAfterMissSec"]) in (int, float):
        result["restAfterMissSec"] = default_config()["restAfterMissSec"]
    return result


def validate_config(config: dict) -> dict:
    """The same ranges as the engine's normalizeBinanceLeadConfig."""
    if not isinstance(config, dict):
        raise ConfigValidationError("请提交完整策略参数，不接受未知字段")
    # Just-removed fields only (JUST_RETIRED): a page a browser still has open
    # may send one, and a stale tab must not block publishing. Older retired
    # names stay refused, so a genuinely wrong draft is still caught.
    result = {key: value for key, value in copy.deepcopy(config).items() if key not in JUST_RETIRED}
    defaults = default_config()
    if not set(result) - set(defaults):
        for added in ADDED_FIELDS:
            result.setdefault(added, defaults[added])
    if set(result) != set(defaults):
        raise ConfigValidationError("请提交完整策略参数，不接受未知字段")

    asset_id = result.get("assetId")
    if not isinstance(asset_id, str):
        raise ConfigValidationError("assetId必须是文本")
    asset_id = asset_id.strip().lower()
    if asset_id != ASSET_ID:
        raise ConfigValidationError("binance-lead 只交易 btc")
    result["assetId"] = asset_id

    def number(name, label):
        value = result[name]
        try:
            if type(value) not in (int, float) or not math.isfinite(value):
                raise ConfigValidationError(f"{label}必须填写数字")
        except OverflowError:
            raise ConfigValidationError(f"{label}必须填写数字") from None
        return value

    def within(name, label, low, high, *, low_open=True, high_open=False):
        value = number(name, label)
        if (value <= low if low_open else value < low) or (value >= high if high_open else value > high):
            raise ConfigValidationError(f"{label}必须在{'(' if low_open else '['}{low}, {high}{')' if high_open else ']'}之内")
        return value

    within("shares", "份额", 0, 10_000)
    within("thresholdBp", "阈值bp", 0, 1000)
    within("windowMs", "窗口毫秒", 0, 60_000)
    within("limitPremium", "限价加价", 0, 1, low_open=False, high_open=True)
    start, end = number("fromSec", "起始秒"), number("toSec", "截止秒")
    if not 0 <= start < end <= 300:
        raise ConfigValidationError("起止秒必须满足 0 ≤ 起始秒 < 截止秒 ≤ 300")
    within("maxAsk", "卖价上限", 0, 1, high_open=True)
    # Minimum ask (2026-12-02): null = off, else in (0, maxAsk) (engine normalizeBinanceLeadConfig).
    if result["minAsk"] is not None:
        within("minAsk", "卖价下限", 0, 1, high_open=True)
        if result["minAsk"] >= result["maxAsk"]:
            raise ConfigValidationError("卖价下限必须小于卖价上限")
    venues = result["leadVenues"]
    if (not isinstance(venues, list) or not venues or len(set(map(str, venues))) != len(venues)
            or any(venue not in LEAD_VENUES for venue in venues)):
        raise ConfigValidationError("信号交易所必须是 bybit、binance、okx 中不重复的至少一个")
    if not isinstance(result["tokyoRelay"], bool):
        raise ConfigValidationError("东京中继必须是开或关")
    direct = result["directVenues"]
    if (not isinstance(direct, list) or len(set(map(str, direct))) != len(direct)
            or any(venue not in LEAD_VENUES for venue in direct)):
        raise ConfigValidationError("爱尔兰直连交易所必须是 bybit、binance、okx 中不重复的（可以一个都不选）")
    within("openBandBp", "开盘价范围bp", 0, 1000, low_open=False)
    if result["openLine"] not in OPEN_LINES:
        raise ConfigValidationError("开盘线只能是开盘价或开盘前 60 秒均价")
    # Every buy is a GTC whose remainder is cancelled after this; 0 would rest it to the close.
    within("restAfterMissSec", "挂单秒数", 0, 30)
    if not isinstance(result["regimePause"], bool):
        raise ConfigValidationError("行情太乱就暂停必须是开或关")
    if result["minEdge"] is not None:
        within("minEdge", "优势下限", -1, 1, low_open=False)
    retries = result["retryMax"]
    if type(retries) is not int or not 0 <= retries <= RETRY_MAX:
        raise ConfigValidationError(f"没买到后再试次数必须是 0 到 {RETRY_MAX} 的整数（0 = 不再试）")
    if not isinstance(result["retrySameDirNoBand"], bool):
        raise ConfigValidationError("再试时同方向不看开盘线必须是开或关")
    # The pause's volatility line (2026-12-09), bp a second; the signal count stays 12.
    within("regimePauseVolBp", "行情太乱的波动门槛", 0, 10, low_open=True)
    # The signal that places orders (2026-12-07): 2bp, or the taker flow.
    if result["signalSource"] not in ("2bp", "flow"):
        raise ConfigValidationError("信号源只能是 2bp 或成交流")
    within("flowLiveWindowMs", "成交流下单窗口", 0, FLOW_MAX_WINDOW_MS, low_open=True)
    if number("flowLiveNetBtc", "成交流下单净量") < FLOW_MIN_NET_BTC:
        raise ConfigValidationError(f"成交流下单净量不能低于 {FLOW_MIN_NET_BTC} BTC（更低时 40 天回测由正转负）")
    # Fair value mode (2026-12-09): off, or v1 (the official target and the shrunk fair value decide).
    if result["fairMode"] not in ("off", "v1"):
        raise ConfigValidationError("定价方式只能是 off 或 v1")
    within("v1MinEdge", "v1 优势下限", 0, 1, low_open=False)
    within("v1Shrink", "v1 收缩系数", 0, 1, low_open=True)
    # Which strategy runs (2026-12-11, read once at start): the signal scheme, or the continuous one.
    if result["scheme"] not in ("signal", "live"):
        raise ConfigValidationError("方案只能是 signal（信号来了买一次）或 live（持续定价）")
    within("liveBuyEdge", "持续定价的买入门槛", 0, 1, low_open=False)
    within("liveCloseEdge", "持续定价的平仓门槛", 0, 1, low_open=False)
    trades = result["liveMaxTrades"]
    if type(trades) is not int or not 1 <= trades <= 30:
        raise ConfigValidationError("持续定价每场最多成交次数必须是 1 到 30 的整数")
    if result["scheme"] == "live" and "bybit" not in result["leadVenues"]:
        raise ConfigValidationError("持续定价用 Bybit 的价格，信号交易所必须包含 bybit")
    if result["livePrice"] not in ("bybit", "composite"):
        raise ConfigValidationError("持续定价的价格来源只能是 bybit 或 composite（三家合成）")
    if result["scheme"] == "live" and result["livePrice"] == "composite" and any(v not in result["leadVenues"] for v in LEAD_VENUES):
        raise ConfigValidationError("三家合成要求信号交易所勾上 bybit、binance、okx 三家")
    for key, label in (("maxQuoteAgeSeconds", "盘口最大年龄"), ("maxQuoteSkewSeconds", "盘口两边时间差")):
        if number(key, label) <= 0:
            raise ConfigValidationError(f"{label}必须是正数")
    for key, label in (("roundBudgetUsd", "单场预算"), ("totalBudgetUsd", "总预算"), ("dailyLossUsd", "每日亏损上限"),
                       ("ratchetStepUsd", "盈利保护每赚多少"), ("ratchetLiftUsd", "盈利保护抬高多少")):
        if result[key] is not None and number(key, label) <= 0:
            raise ConfigValidationError(f"{label}必须为空或正数")
    # Profit ratchet: both or neither, and the lift must stay under the step, or
    # the stop line climbs faster than the day's profit (engine stopLine).
    step, lift = result["ratchetStepUsd"], result["ratchetLiftUsd"]
    if (step is None) != (lift is None):
        raise ConfigValidationError("盈利保护的两个数要一起填，或者都留空")
    if step is not None and lift >= step:
        raise ConfigValidationError("盈利保护抬高的数必须小于每赚的数")
    duration = number("durationMinutes", "运行分钟数")
    if duration < 0 or duration * 60_000 > 2_147_483_647:
        raise ConfigValidationError("运行分钟数必须是非负数；持续运行请填0")
    # The agent refuses under 0.1 at start (engine_agent.py _start_trading).
    if 0 < duration < 0.1:
        raise ConfigValidationError("运行分钟数必须是 0（一直运行）或至少 0.1 分钟")
    # Rounds are the natural unit: they are five minutes wide, so a minute count
    # can stop mid round and abandon a position it just opened.
    rounds = number("maxRounds", "运行场次数")
    if rounds != int(rounds) or rounds < 0 or rounds > 10_000:
        raise ConfigValidationError("运行场次数必须是0到10000之间的整数；持续运行请填0")
    result["maxRounds"] = int(rounds)
    if result["mode"] != "live":
        raise ConfigValidationError("策略配置只支持live模式")
    return result


class StrategyConfigStore(ConfigStore):
    """Uses the existing path lock and atomic replacement, with no trading secrets."""

    def _read(self) -> dict:
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError as exc:
            if self._seen_persisted:
                raise ConfigStoreError("策略配置文件丢失，请恢复已保存配置") from exc
            return {"schemaVersion": 1, "strategyId": STRATEGY_ID,
                    "savedRevision": 0, "savedAt": None, "config": default_config()}
        except (OSError, UnicodeError) as exc:
            raise ConfigStoreError("无法读取策略配置") from exc
        self._seen_persisted = True
        try:
            data = json.loads(raw, object_pairs_hook=_unique_object)
            if not isinstance(data, dict) or set(data) != {"schemaVersion", "strategyId", "savedRevision", "savedAt", "config"}:
                raise ValueError("invalid document")
            if type(data["schemaVersion"]) is not int or data["schemaVersion"] != 1 or data["strategyId"] != STRATEGY_ID:
                raise ValueError("invalid schema")
            if type(data["savedRevision"]) is not int or data["savedRevision"] < 1:
                raise ValueError("invalid revision")
            if not isinstance(data["savedAt"], str) or not data["savedAt"].endswith("Z"):
                raise ValueError("invalid saved time")
            datetime.fromisoformat(data["savedAt"][:-1] + "+00:00")
            data["config"] = validate_config(_stored(data["config"]))
            return data
        except (ValueError, TypeError, OverflowError) as exc:
            raise ConfigStoreError("策略配置损坏，未替换成默认参数") from exc

    @staticmethod
    def _public(data: dict) -> dict:
        return copy.deepcopy(data)

    def get(self) -> dict:
        with self._lock:
            return self._public(self._read())

    @property
    def draft_path(self) -> Path:
        return self.path.with_name(f"{self.path.stem}.draft{self.path.suffix}")

    def get_draft(self) -> dict | None:
        with self._lock:
            try:
                raw = self.draft_path.read_text(encoding="utf-8")
            except FileNotFoundError:
                return None
            except (OSError, UnicodeError) as exc:
                raise ConfigStoreError("无法读取策略草稿") from exc
            try:
                data = json.loads(raw, object_pairs_hook=_unique_object)
                if not isinstance(data, dict) or set(data) != {
                    "schemaVersion", "strategyId", "draftId", "expectedRevision", "savedAt", "config",
                }:
                    raise ValueError("invalid draft")
                if type(data["schemaVersion"]) is not int or data["schemaVersion"] != 1 or data["strategyId"] != STRATEGY_ID:
                    raise ValueError("invalid schema")
                if not isinstance(data["draftId"], str) or str(uuid.UUID(data["draftId"])) != data["draftId"]:
                    raise ValueError("invalid draft identity")
                if type(data["expectedRevision"]) is not int or data["expectedRevision"] < 0:
                    raise ValueError("invalid revision")
                if not isinstance(data["savedAt"], str) or not data["savedAt"].endswith("Z"):
                    raise ValueError("invalid saved time")
                datetime.fromisoformat(data["savedAt"][:-1] + "+00:00")
                data["config"] = validate_config(_stored(data["config"]))
                return self._public(data)
            except (ValueError, TypeError, OverflowError) as exc:
                raise ConfigStoreError("策略草稿损坏，未替换成默认参数") from exc

    def save_draft(self, config: dict, expected_revision: int) -> dict:
        if type(expected_revision) is not int or expected_revision < 0:
            raise ConfigValidationError("配置版本必须为非负整数")
        with self._lock:
            current = self._read()
            validated = validate_config({"assetId": current["config"]["assetId"], **config}
                                        if isinstance(config, dict) else config)
            if current["savedRevision"] != expected_revision:
                raise ConfigConflictError(current["savedRevision"])
            data = {"schemaVersion": 1, "strategyId": STRATEGY_ID,
                    "draftId": str(uuid.uuid4()), "expectedRevision": expected_revision,
                    "savedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "config": validated}
            self._write(self.draft_path, data, "策略草稿保存失败")
            return self._public(data)

    def activate_draft(self, expected_revision: int, draft_id: str) -> dict:
        if type(expected_revision) is not int or expected_revision < 0:
            raise ConfigValidationError("配置版本必须为非负整数")
        if not isinstance(draft_id, str) or not draft_id:
            raise ConfigValidationError("激活需要策略草稿编号")
        with self._lock:
            current = self._read()
            if current["savedRevision"] != expected_revision:
                raise ConfigConflictError(current["savedRevision"])
            draft = self.get_draft()
            if draft is None:
                raise ConfigValidationError("请先保存策略草稿")
            if draft["draftId"] != draft_id:
                raise ConfigValidationError("策略草稿已变化，请重新读取后激活")
            if draft["expectedRevision"] != expected_revision:
                raise ConfigConflictError(current["savedRevision"])
            # Publish through the same atomic file the running engine already watches.
            return self.save(draft["config"], expected_revision)

    def save(self, config: dict, expected_revision: int) -> dict:
        if type(expected_revision) is not int or expected_revision < 0:
            raise ConfigValidationError("配置版本必须为非负整数")
        with self._lock:
            current = self._read()
            validated = validate_config({"assetId": current["config"]["assetId"], **config}
                                        if isinstance(config, dict) else config)
            if current["savedRevision"] != expected_revision:
                raise ConfigConflictError(current["savedRevision"])
            data = {"schemaVersion": 1, "strategyId": STRATEGY_ID,
                    "savedRevision": expected_revision + 1,
                    "savedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "config": validated}
            self._write(self.path, data, "策略参数保存失败")
            self._seen_persisted = True
            return self._public(data)

    @staticmethod
    def _write(path: Path, data: dict, failure: str) -> None:
        temporary = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                             prefix=f".{path.name}.", suffix=".tmp", delete=False) as out:
                temporary = Path(out.name)
                json.dump(data, out, ensure_ascii=False, allow_nan=False)
                out.write("\n")
                out.flush()
                os.fsync(out.fileno())
            os.replace(temporary, path)
        except OSError as exc:
            raise ConfigStoreError(failure) from exc
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
