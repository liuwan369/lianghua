import { normalizeFlowParams } from "../live/feeds/flow-signal.js";
import { LEAD_SIGNAL_VENUES, type AssetId, type Instrument, type LeadVenue, type MarketInfo, type OrderRecord, type OrderRequest,
  type OrderStatus, type StrategyAction, type StrategyContext, type StrategyPlugin, type TradingEvent } from "../platform/contracts.js";

/** Binance lead (rule frozen 2026-10-25, E:/pm-backup/forward-binance-agg.py):
 * the round's first valid lead signal whose book in force is two-sided and was
 * fresh on arrival gets one GTC BUY on the signal's side at ask + premium; what
 * does not match at once rests restAfterMissSec, then is cancelled. What it
 * bought is held to the close. A buy that got nothing leaves the round open
 * for up to retryMax more buys on later signals (retryAfterMiss). The windows
 * live in one LeadSignalDetector per venue on the feed side; this plugin only
 * sees the rare signals. */
export type LeadDirection = "UP" | "DOWN";
export type OpenLine = "tick" | "mean60";
export const OPEN_LINES: readonly OpenLine[] = ["tick", "mean60"];
export interface BinanceLeadConfig {
  instanceId: string;
  assetId: AssetId;
  revision: string;
  shares: number;
  /** Detector parameters; the strategy also holds the round to [fromSec, toSec). */
  thresholdBp: number;
  windowMs: number;
  limitPremium: number;
  fromSec: number;
  toSec: number;
  /** Highest ask (inclusive) of the signal's side that is bought (user 2026-10-26). */
  maxAsk: number;
  /** Minimum ask (user 2026-12-02, null = off): a signal whose side's ask is
   * below this is not bought; the round waits for a later signal, as with
   * maxAsk. The fair value overrates these cheap tickets, so minEdge lets them
   * through: live 11-18..12-02, ask < 0.10 with minEdge -0.02 still buying:
   * filled 83, won 3, -64.0, both halves and 11 of 13 days negative
   * (E:/pm-backup/live/day-1202/min_ask.py). */
  minAsk: number | null;
  /** Venues whose USDT perpetual trades signal, each with its own detector
   * (non-empty, unique). Read when the engine starts. */
  leadVenues: LeadVenue[];
  /** Also take each venue's trades relayed from Tokyo (first copy wins).
   * Read when the engine starts; needs PM_RELAY_KEY_FILE there. */
  tokyoRelay: boolean;
  /** The venues that also get an Ireland direct line (distinct, may be empty);
   * the rest come over Tokyo only. Read when the engine starts, and only with
   * the Tokyo line running: without it every venue keeps its direct line.
   * User 2026-11-21: Bybit only (OKX/Binance direct almost never arrive first),
   * to keep the burstable AWS box under its CPU baseline. */
  directVenues: LeadVenue[];
  /** Trade only a signal whose lead price is within this many bp of the round's
   * opening lead price, signed by the signal (+ = its side already ahead):
   * -openBandBp <= d < openBandBp. 0 = no filter. User 2026-11-01: 5 (backtest
   * E:/pm-backup/research-1101/band.py, fills calibrated on 169 live orders:
   * +525 vs +406 unfiltered, 16/16 days, ±4..±6 a plateau). Far from the open the
   * price has already priced the outcome (edge +4 points vs +13..16 near it). */
  openBandBp: number;
  /** What openBandBp is measured from (user 2026-11-07): "tick" the last trade at
   * or before the open (openPrice), "mean60" the mean over (R-60, R]
   * (openMean60), the window of the official price to beat. Backtest
   * E:/pm-backup/research-1107/band_width.py, 21 days, ±5: +760 vs +626 tick;
   * on unseen 11-02..06 mean60 won all 12 cells. */
  openLine: OpenLine;
  /** Every buy is a GTC BUY (user 2026-11-15; the FAK entry and its post-only
   * rest were retired 2026-11-30): what matches after the taker delay is a
   * taker fill, what does not rests on the book (maker, no fee) from the
   * venue's reply, cancelled this many seconds after it. In (0, 30]. */
  restAfterMissSec: number;
  /** Regime pause (user 2026-11-16, off by default): skip a signal that came
   * in a wild market (regimePause: more than REGIME_PAUSE_SIGNALS signals or a
   * 1 s std above REGIME_PAUSE_VOL_BP in the 300 s before it); the round waits
   * for a later signal; so does a signal without both measures (the first
   * 300 s after a restart, user 2026-11-28). Off, the decision is still journalled (shadow). Live
   * 11-16 01:40-10:00: the 20 orders it would have skipped won 6, -41.97; the
   * 39 kept +3.71. */
  regimePause: boolean;
  /** Skip a low-edge signal (user 2026-11-24, null = off): the round's order
   * is not sent when its edge (the one edgeSizing reads) is below this; the
   * round waits for a later signal. A signal without a fair value (after a
   * restart) is skipped too (user 2026-11-28).
   * Live 1105 orders 11-14..11-23: the 229 under -0.02 made -0.067 a share
   * (t -2.41); E:/pm-backup/research-1123/live_filters.py. */
  minEdge: number | null;
  /** Retry after a miss (user 2026-11-30, replaces the reverse-only retry):
   * once the round's latest buy ended with 0 shares and is settled, the next
   * signal in either direction that passes every rule of the first buy gets
   * another buy (client id :retry<n>), up to this many a round; 0 = off. A
   * signal a rule declines does not use a try up; any shares end the round.
   * Off or used up, the first signal a further try would have taken is
   * recorded (round.retryShadow). Replay E:/pm-backup/live/day-1130/
   * retry_multi.py (London 11-19..11-30, each account's settings): the 2nd
   * order +0.213 a share, won 61%; a 3rd only 16 times. Integer in [0, 3]. */
  retryMax: number;
  /** On a retry only, a signal in the FIRST buy's direction skips the open
   * band; every other rule applies (user 2026-11-30, replay 23 orders, won
   * 77%, too few to trust: off by default). */
  retrySameDirNoBand: boolean;
  /** regimePause's volatility line, bp a second over the 300 s before a
   * signal (user 2026-12-09: 1.3 on both accounts; London 11-19..12-07 and
   * 10-04..11-12, the 0.89..1.3 band still made money). The signal-count
   * line stays REGIME_PAUSE_SIGNALS. (0, 10]. */
  regimePauseVolBp: number;
  /** Which signal places orders (user 2026-12-07: "直接小额实盘"): "2bp" the
   * 2 bp rule (every account unless switched), "flow" the taker flow detector
   * below. The other one is judged by every rule and recorded only, never
   * placed. Read when the engine starts (the flow detector sits on the feed),
   * as leadVenues; a change takes effect at the next start. */
  signalSource: SignalSource;
  /** The live flow detector (signalSource "flow"): window ms (<= 2000) and net
   * taker BTC (>= 15) over the four feeds. Read when the engine starts. */
  flowLiveWindowMs: number;
  flowLiveNetBtc: number;
  /** Fair value mode (user 2026-12-09, account 3; lead-signal docs/V1-LIVE-PLAN.md):
   * "off" today's rules; "v1" the shrunk fair value and its edge decide which
   * side is bought and whether (openBand, regimePause and minEdge do not
   * apply). The price is measured against the venue's own 60 s pre-open mean:
   * the official target cancels out of d_now (ln(price/T) - ln(mean/T)), so
   * it is not waited for; it is only logged (b) when it has arrived. Frozen
   * per round like every field. Backtest: lead-signal baselines/v1-entry-2026-12-09. */
  fairMode: FairMode;
  /** v1: the least edge (F - ask - taker fee) bought, [0, 1]. */
  v1MinEdge: number;
  /** v1: shrink k in F = logit^-1(logit mid + k (logit P - logit mid)), (0, 1];
   * 0.45 was fitted on London 11-19..11-25 and frozen. */
  v1Shrink: number;
  /** Which strategy runs (user 2026-12-11, read once at start): "signal" this
   * one (a 2 bp or flow signal buys once a round); "live" the continuous
   * pricing of strategies/lead-live.ts (buy, close by buying the other side,
   * flip, every 100 ms). The four live fields are read only under "live". */
  scheme: LeadScheme;
  /** live: least edge F - ask - fee that opens or flips, [0, 1]. */
  liveBuyEdge: number;
  /** live: least close edge (1 - other ask) - F_held - fee that closes, [0, 1]. */
  liveCloseEdge: number;
  /** live: filled orders a round, 1..30. */
  liveMaxTrades: number;
  /** live: the price the CLI ticks (read once at start): "bybit" the Bybit perp
   * alone; "composite" the three perps (live/feeds/composite-price.ts), which
   * needs all three in leadVenues. */
  livePrice: LivePrice;
  maxQuoteAgeSeconds: number;
  maxQuoteSkewSeconds: number;
  roundBudgetUsd?: number;
  totalBudgetUsd?: number;
  dailyLossUsd?: number | null;
  /** Profit ratchet (user 2026-11-25, needs dailyLossUsd, off unless both set):
   * every ratchetStepUsd the day's peak PnL gains lifts the stop line
   * ratchetLiftUsd (platform core, HardLimits). */
  ratchetStepUsd?: number | null;
  ratchetLiftUsd?: number | null;
}
/** Config keys an older engine or console saved, dropped on load (2026-11-30:
 * the FAK entry, its rest and rest shadow, the exit on a reverse signal, the
 * reverse-only retry). */
export const RETIRED_CONFIG_KEYS = ["entryOrder", "restShadow", "exitOnReverse", "retryReverse", "retryReverseBp",
  "edgeSizing", "flowLive",
  // 2026-12-07: the comparison page and its recorder are gone (user: 功能太多太耗费资源).
  "flowShadow", "flowCustomWindowMs", "flowCustomNetBtc"] as const;
/** The signal that places orders (BinanceLeadConfig.signalSource). */
export type SignalSource = "2bp" | "flow";
/** How a signal is priced (BinanceLeadConfig.fairMode). */
export type FairMode = "off" | "v1";
/** Which strategy runs (BinanceLeadConfig.scheme). */
export type LeadScheme = "signal" | "live";
/** scheme live's price source (BinanceLeadConfig.livePrice). */
export type LivePrice = "bybit" | "composite";
type TargetEvent = Extract<TradingEvent, { kind: "target" }>;
/** v1: the round's official target (TargetEvent), kept from its first valid copy. */
export interface LeadTarget { price: number; receivedAtUnix: number }
/** v1's numbers for one signal: bp, seconds, probabilities. target and b
 * (the 60 s mean against it) are records only, absent before it arrived. */
export interface LeadV1Eval {
  target?: number; b?: number; dNow: number; vol: number; left: number; mid: number;
  p: number; f: number; edgeUp: number; edgeDown: number; edge: number; side: LeadDirection; same: boolean;
}
/** Most retries a round can be configured for. */
export const RETRY_MAX = 3;
type LeadEvent = Extract<TradingEvent, { kind: "lead" }>;
export type LeadSignalRecord = Omit<LeadEvent, "kind" | "assetId">;
export interface LeadStage {
  /** "gtc" the round's first buy (client id :1); "retry" a buy after the
   * previous one got nothing (client id :retry<n>, n = its place among the
   * round's retries; an older engine's reverse retry is ":retry", its n 1). */
  kind: "gtc" | "retry";
  direction: LeadDirection;
  tokenId: string;
  clientOrderId: string;
  /** Limit: ask at the signal + limitPremium, on tick, at most 0.99. */
  price: number;
  shares: number;
  createdAt: number;
  status: OrderStatus | "CREATED" | "ABANDONED";
  orderId?: string;
  filledShares: number;
  /** Estimate reserved before core dispatch; not an actual fill fee. */
  feeReserveUsd?: number;
  error?: string;
  cancelRequestedAt?: number;
  signal: LeadSignalRecord;
  askAtSignal: number;
  /** Receive time (wall s) of the round's first frame after the signal whose
   * ask on this side was gone or above the limit, within ASK_GONE_WATCH_SEC of
   * createdAt; askGoneVenueAt is that side's venue time (s). */
  askGoneAtUnix?: number;
  askGoneVenueAt?: number;
  /** When this stage first held shares (the order update's time). */
  firstFillAt?: number;
  /** When its timed cancel is due (strategy clock), set once the venue
   * accepted it: restAfterMissSec after the acceptance. */
  cancelAt?: number;
  /** Its fair value (leadFairValue) and edge (fair - limit - taker fee) at the
   * decision. Absent without a fair value. `edgeShares` is read from older
   * states only: size by edge was removed 2026-12-04 (live: 1423 filled orders
   * made +240 against +308 at the configured size, and the >= 0.07 tier -105.5
   * against -37.8, because the fair value overrates its own extremes). */
  fair?: number;
  edge?: number;
  edgeShares?: number;
  /** fairMode v1's numbers at the decision (absent unless the round ran v1). */
  v1?: LeadV1Eval;
}
/** Retry after a miss: the first signal after a 0-share buy that a retry
 * would have been sent on, recorded when none was (the switch off, or the
 * round's tries used up). One a round; never replaced. */
export interface LeadRetryShadow {
  /** Receive time (s) and direction of the signal. */
  at: number;
  direction: LeadDirection;
  /** That side's ask then. */
  ask: number;
  /** The place among the round's retries it would have had (1 = the first). */
  nth: number;
  sent: false;
  /** "off" retryMax 0, "limit" the round's retryMax already used. */
  skip: "off" | "limit";
}
/** Summary of the round's latest frame; never restored across a restart. */
export interface LeadQuote {
  upAsk?: number;
  downAsk?: number;
  upBid?: number;
  downBid?: number;
  twoSided: boolean;
  freshOnArrival: boolean;
  staleReason?: string;
}
export interface LeadRound {
  assetId: AssetId;
  marketId: string;
  roundId: string;
  name: string;
  startsAt: number;
  endsAt: number;
  upTokenId: string;
  downTokenId: string;
  config: BinanceLeadConfig;
  status: "waiting_start" | "waiting_next_round" | "running" | "ended";
  reason: string;
  /** The round's buys in order: its first buy, then its retries (each sent
   * only after the one before ended with 0 shares). */
  stages: LeadStage[];
  retryShadow?: LeadRetryShadow;
  latest?: LeadQuote;
  /** fairMode v1: the official target, once a valid copy arrived. */
  target?: LeadTarget;
}
export interface BinanceLeadState {
  schemaVersion: 1;
  strategyId: "binance-lead";
  instanceId: string;
  config: BinanceLeadConfig;
  rounds: LeadRound[];
  paused: boolean;
}
export interface BinanceLeadOptions {
  persist?: (state: BinanceLeadState) => void;
  restoredState?: BinanceLeadState;
  /** Record-only run (cli --record-only, user 2026-12-05): every rule judges
   * every signal, nothing is placed. A run's mode, never a config field: the
   * config hot-reloads and is published from the console. */
  recordOnly?: boolean;
}
/** Shadow regime pause (user 2026-11-15, records only): a round's order whose
 * signal came with more than REGIME_PAUSE_SIGNALS of its venue's signals, or a
 * 1 s return std above REGIME_PAUSE_VOL_BP, in the 300 s before it would have
 * been skipped. Thresholds: the 90th percentile of the first 14 of 28 days
 * (E:/pm-backup/research-1115/regime.py: +48 / +64 over 28 days, t 0.5 / 0.7). */
export const REGIME_PAUSE_SIGNALS = 12;
/** The default volatility line (regimePauseVolBp); 0.89 until 2026-12-09. */
export const REGIME_PAUSE_VOL_BP = 1.3;
/** The order a record-only run would have sent for a signal (shadowBuy). */
export interface LeadShadowBuy {
  direction: LeadDirection; tokenId: string; price: number; shares: number; askAtSignal: number;
  /** This round's passing signals so far, this one included: 1 is the one a live run buys. */
  nth: number;
  fair?: number; edge?: number; v1?: LeadV1Eval;
}

export const BINANCE_LEAD_DEFAULTS: Readonly<BinanceLeadConfig> = Object.freeze({
  instanceId: "binance-lead", assetId: "btc", revision: "1", shares: 5, thresholdBp: 2, windowMs: 250,
  limitPremium: 0.03, fromSec: 15, toSec: 265, maxAsk: 0.8, leadVenues: [...LEAD_SIGNAL_VENUES], tokyoRelay: true,
  directVenues: [...LEAD_SIGNAL_VENUES], openBandBp: 0, openLine: "tick", restAfterMissSec: 5, regimePause: false, minEdge: null, minAsk: null,
  retryMax: 0, retrySameDirNoBand: false, regimePauseVolBp: REGIME_PAUSE_VOL_BP,
  signalSource: "2bp", flowLiveWindowMs: 500, flowLiveNetBtc: 40, fairMode: "off", v1MinEdge: 0.05, v1Shrink: 0.45,
  scheme: "signal", liveBuyEdge: 0.02, liveCloseEdge: 0.08, liveMaxTrades: 10, livePrice: "bybit",
  maxQuoteAgeSeconds: 2, maxQuoteSkewSeconds: 1.5,
});
/** Every config field; anything else in a saved config (retired settings) is dropped. */
const CONFIG_KEYS = [...Object.keys(BINANCE_LEAD_DEFAULTS), "roundBudgetUsd", "totalBudgetUsd", "dailyLossUsd",
  "ratchetStepUsd", "ratchetLiftUsd"];
const EPS = 1e-8;
/** A round keeps its config from this many seconds before it starts. */
const CONFIG_FREEZE_SEC = 10;
/** A frame whose two asks sum above this was not fresh on arrival (backtest `ok`). */
const WIDE_SUM = 1.05;
const MAX_LIMIT = 0.99;
/** How long after a stage's decision its side's ask is watched for going away. */
export const ASK_GONE_WATCH_SEC = 10;
/** A timed cancel not yet confirmed is re-sent after this long. */
const CANCEL_RETRY_SEC = 1;
/** An order whose cancel the venue refused is UNKNOWN until account recovery
 * settles it; its cancel is re-sent only this often (2026-11-14 19:06: a
 * partly filled rest with nothing left resting was cancelled every second for
 * 13 minutes, each refusal halting the account again). */
const UNKNOWN_CANCEL_RETRY_SEC = 30;
const cancelDue = (stage: LeadStage, now: number) => stage.cancelRequestedAt === undefined
  || now - stage.cancelRequestedAt >= (stage.status === "UNKNOWN" ? UNKNOWN_CANCEL_RETRY_SEC : CANCEL_RETRY_SEC);
/** Whether the shadow pause would have skipped this signal, and why. */
export function regimePause(signal: Pick<LeadSignalRecord, "signals300" | "vol300Bp">, volLineBp: number = REGIME_PAUSE_VOL_BP):
  { pause: boolean; reason: "signals" | "vol" | null } {
  if (finite(signal.signals300) && signal.signals300 > REGIME_PAUSE_SIGNALS) return { pause: true, reason: "signals" };
  if (finite(signal.vol300Bp) && signal.vol300Bp > volLineBp) return { pause: true, reason: "vol" };
  return { pause: false, reason: null };
}
/** The close is the 60 s mean before it: the remaining variance of that mean
 * is the variance to its start plus a third of its own 60 s, i.e. the time
 * left minus 40 s. */
const TWAP_DISCOUNT_SEC = 40;
const normalCdf = (x: number): number => {
  // Abramowitz-Stegun 7.1.26 erf, |error| < 1.5e-7.
  const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
};
/** P(the signal's side wins) from the signal price against the 60 s pre-open
 * mean, the 1 s return std of the 300 s before (bp) and the seconds left;
 * undefined without the mean or a volatility. */
export function leadFairValue(signal: Pick<LeadSignalRecord, "price" | "openMean60" | "vol300Bp" | "direction">,
  secondsLeft: number): number | undefined {
  if (!positive(signal.openMean60) || !positive(signal.vol300Bp) || !positive(signal.price) || !finite(secondsLeft)) return undefined;
  const sigma = signal.vol300Bp / 1e4;
  const sd = sigma * Math.sqrt(Math.max(1, secondsLeft - TWAP_DISCOUNT_SEC));
  const up = normalCdf(Math.log(signal.price / signal.openMean60) / sd);
  return signal.direction === "UP" ? up : 1 - up;
}
/** v1 (lead-signal scripts/entry_v2.py fair()): the settle is the 60 s TWAP. */
export const V1_TWAP_SEC = 60;
/** The error between "venue price less its basis" and Chainlink, bp (measured
 * on London 11-19..11-26). */
export const V1_BASIS_SD_BP = 1.44;
/** A target counts only if it arrived within this many seconds of the open;
 * the CLI stops fetching then. It is a record: v1 does not wait for it. */
export const V1_TARGET_BY_SEC = 20;
/** P(Up) before the TWAP window (left > 60 s): mu = d_now, var = vol^2 (left -
 * 40) plus the basis error; undefined inside the window, where v1 does not buy. */
export function v1FairUp(dNowBp: number, secondsLeft: number, volBp: number): number | undefined {
  if (!finite(dNowBp) || !finite(volBp) || !finite(secondsLeft) || !(secondsLeft > V1_TWAP_SEC)) return undefined;
  const v = Math.max(volBp, 0.01);                       // backtest: max(var, 1e-4)
  const variance = v * v * (secondsLeft - (2 * V1_TWAP_SEC) / 3);
  return normalCdf(dNowBp / Math.sqrt(Math.max(variance, 1e-6) + V1_BASIS_SD_BP ** 2));
}
const logitClipped = (p: number) => { const q = Math.min(1 - 1e-4, Math.max(1e-4, p)); return Math.log(q / (1 - q)); };
/** F = logit^-1(logit mid + k (logit P - logit mid)), logits clipped at 1e-4. */
export function v1Shrink(p: number, mid: number, k: number): number {
  return 1 / (1 + Math.exp(-(logitClipped(mid) + k * (logitClipped(p) - logitClipped(mid)))));
}
/** The round's buy that holds its position: the one that got shares (a retry
 * is only sent after the buys before it got none), else the first buy. */
export function heldBuy(round: Pick<LeadRound, "stages">): LeadStage | undefined {
  return round.stages.find(stage => stage.filledShares > EPS) ?? round.stages[0];
}
/** A retry's place among the round's retries, from its client id (":retry"
 * of an older engine is 1); 0 for the first buy. */
export function retryNumber(stage: Pick<LeadStage, "kind" | "clientOrderId">): number {
  if (stage.kind !== "retry") return 0;
  // An older engine's :rest (restored as a retry) was the round's second buy.
  if (stage.clientOrderId.endsWith(":rest")) return 1;
  const match = /:retry(\d*)$/.exec(stage.clientOrderId);
  return match ? Number(match[1] || 1) : 0;
}
/** Crypto taker fee rate (official 0.07 x p x (1 - p) per share). */
const TAKER_FEE_RATE = 0.07;
/** The venue refuses a marketable BUY under this many USD (2026-10-26 live:
 * "invalid amount for a marketable BUY order ($0.65), min size: 1"). */
const MIN_MARKETABLE_BUY_USD = 1;
const WAITING = "等待领先信号";
const clone = <T>(value: T): T => structuredClone(value);
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const positive = (n: unknown): n is number => finite(n) && n > 0;
const unitPrice = (n: unknown): n is number => positive(n) && n < 1;
/** 0.8 -> "0.80"; a finer tick keeps its digits (0.805). */
const priceText = (n: number) => Number(n.toFixed(2)) === n ? n.toFixed(2) : String(n);
const validDirection = (value: unknown): value is LeadDirection => value === "UP" || value === "DOWN";
const activeOrder = (status: string) => ["CREATED", "SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(status);
/** The stage's order may still have something on the book: active, short of
 * its shares. */
const hasRemainder = (stage: Readonly<LeadStage>) => activeOrder(stage.status) && !!stage.orderId
  && stage.filledShares < stage.shares - EPS;
const STAGE_STATUSES = ["CREATED", "SUBMITTING", "OPEN", "PARTIAL", "FILLED", "CANCELLED", "REJECTED", "UNKNOWN", "ABANDONED"];

/** Ask + premium, rounded down to the tick (never pays more than the rule), capped at 0.99. */
export function leadLimitPrice(ask: number, premium: number, tickSize: number): number {
  const decimals = Math.max(0, Math.ceil(-Math.log10(tickSize) - 1e-9));
  const onTick = Math.floor((ask + premium) / tickSize + 1e-9) * tickSize;
  return Number(Math.min(MAX_LIMIT, onTick).toFixed(decimals));
}

/** The configured size, raised to the fewest whole shares worth the venue's
 * marketable-BUY minimum at the limit: a cheap side (ask 0.10, limit 0.13)
 * buys 8 shares instead of being refused. Backtest (PMData 09-15..10-04): 51
 * of 442 fills cost under 1 USD at 5 shares and made 68.6 of the 241.2. */
export function leadShares(configured: number, price: number): number {
  let shares = Math.max(configured, Math.ceil(MIN_MARKETABLE_BUY_USD / price - 1e-9));
  // A marketable BUY's USD amount (shares x price) may have 2 decimals at most
  // (live 2026-11-14, tick 0.001: 12 x 0.086 = 1.032 was refused). At a
  // 3-4 decimal price take the next whole share count whose cost is whole cents.
  for (let n = shares; n < shares + 10_000; n += 1) {
    const cents = n * price * 100;
    if (Math.abs(cents - Math.round(cents)) < 1e-6) return n;
  }
  return shares;
}

/** The limits a round can send on each side, for signing ahead: every ask the
 * strategy would buy (one tick up to maxAsk) gives leadLimitPrice(ask), at
 * leadShares(shares). The same list serves both tokens, so a retry on the
 * other side finds its limit signed too. 0.01 tick, cap 0.80: 80 prices a side. */
export function presignPrices(config: Pick<BinanceLeadConfig, "maxAsk" | "limitPremium" | "shares">,
  tickSize: number) {
  if (!(tickSize > 0)) return [];
  const prices = new Set<number>();
  const decimals = Math.max(0, Math.ceil(-Math.log10(tickSize) - 1e-9));
  for (let n = 1; n * tickSize <= config.maxAsk + EPS; n += 1) {
    const ask = Number((n * tickSize).toFixed(decimals));
    const limit = leadLimitPrice(ask, config.limitPremium, tickSize);
    if (limit >= ask - EPS) prices.add(limit);
  }
  return [...prices].map(price => ({ price, shares: leadShares(config.shares, price),
    sizes: [leadShares(config.shares, price)] }));
}

/** `legacy`: a config an older engine or console stored (a published file, the
 * saved strategy state). Its restAfterMissSec 0 meant a FAK with no rest; every
 * buy is a GTC now, so it reads as the default hold instead of being refused.
 * New input (a draft, a live update) stays strict. */
export function normalizeBinanceLeadConfig(input: Partial<BinanceLeadConfig> = {}, options: { legacy?: boolean } = {}): BinanceLeadConfig {
  const merged: Record<string, unknown> = { ...clone(BINANCE_LEAD_DEFAULTS), ...clone(input) };
  if (options.legacy && merged.restAfterMissSec === 0) merged.restAfterMissSec = BINANCE_LEAD_DEFAULTS.restAfterMissSec;
  const config = Object.fromEntries(CONFIG_KEYS.filter(key => merged[key] !== undefined)
    .map(key => [key, merged[key]])) as unknown as BinanceLeadConfig;
  if (typeof config.instanceId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(config.instanceId)
    || typeof config.revision !== "string" || !config.revision.trim()) throw new Error("invalid strategy instance or revision");
  if (typeof config.assetId !== "string" || !/^[a-z0-9_-]{1,32}$/.test(config.assetId)) {
    throw new Error("invalid strategy asset identity");
  }
  if (!positive(config.shares) || config.shares > 10_000) throw new Error("shares must be positive");
  if (!positive(config.thresholdBp) || config.thresholdBp > 1000) throw new Error("thresholdBp must be in (0, 1000]");
  if (!positive(config.windowMs) || config.windowMs > 60_000) throw new Error("windowMs must be in (0, 60000]");
  if (!finite(config.limitPremium) || config.limitPremium < 0 || config.limitPremium >= 1) {
    throw new Error("limitPremium must be in [0, 1)");
  }
  if (!finite(config.fromSec) || !finite(config.toSec) || config.fromSec < 0 || config.fromSec >= config.toSec
    || config.toSec > 300) throw new Error("fromSec/toSec must satisfy 0 <= fromSec < toSec <= 300");
  if (!unitPrice(config.maxAsk)) throw new Error("maxAsk must be in (0, 1)");
  if (config.minAsk !== null && !(unitPrice(config.minAsk) && config.minAsk < config.maxAsk)) {
    throw new Error("minAsk must be null or in (0, maxAsk)");
  }
  if (!Array.isArray(config.leadVenues) || !config.leadVenues.length
    || config.leadVenues.some((venue, k) => !LEAD_SIGNAL_VENUES.includes(venue) || config.leadVenues.indexOf(venue) !== k)) {
    throw new Error(`leadVenues must be a non-empty list of distinct venues from ${LEAD_SIGNAL_VENUES.join(", ")}`);
  }
  if (typeof config.tokyoRelay !== "boolean") throw new Error("tokyoRelay must be true or false");
  if (!Array.isArray(config.directVenues)
    || config.directVenues.some((venue, k) => !LEAD_SIGNAL_VENUES.includes(venue) || config.directVenues.indexOf(venue) !== k)) {
    throw new Error(`directVenues must be a list of distinct venues from ${LEAD_SIGNAL_VENUES.join(", ")}`);
  }
  if (!finite(config.openBandBp) || config.openBandBp < 0 || config.openBandBp > 1000) {
    throw new Error("openBandBp must be in [0, 1000]");
  }
  if (!OPEN_LINES.includes(config.openLine)) throw new Error(`openLine must be one of ${OPEN_LINES.join(", ")}`);
  // The GTC's remainder is cancelled after restAfterMissSec: 0 would rest it to the close.
  if (!finite(config.restAfterMissSec) || !(config.restAfterMissSec > 0) || config.restAfterMissSec > 30) {
    throw new Error("restAfterMissSec must be in (0, 30]");
  }
  if (typeof config.regimePause !== "boolean") throw new Error("regimePause must be true or false");
  if (config.minEdge !== null && !(finite(config.minEdge) && config.minEdge >= -1 && config.minEdge <= 1)) {
    throw new Error("minEdge must be null or in [-1, 1]");
  }
  if (!Number.isInteger(config.retryMax) || config.retryMax < 0 || config.retryMax > RETRY_MAX) {
    throw new Error(`retryMax must be an integer in [0, ${RETRY_MAX}]`);
  }
  if (typeof config.retrySameDirNoBand !== "boolean") throw new Error("retrySameDirNoBand must be true or false");
  if (!positive(config.regimePauseVolBp) || config.regimePauseVolBp > 10) throw new Error("regimePauseVolBp must be in (0, 10]");
  if (config.signalSource !== "2bp" && config.signalSource !== "flow") throw new Error("signalSource must be 2bp or flow");
  normalizeFlowParams({ windowMs: config.flowLiveWindowMs, minNetBtc: config.flowLiveNetBtc });
  if (config.fairMode !== "off" && config.fairMode !== "v1") throw new Error("fairMode must be off or v1");
  if (!finite(config.v1MinEdge) || config.v1MinEdge < 0 || config.v1MinEdge > 1) throw new Error("v1MinEdge must be in [0, 1]");
  if (!finite(config.v1Shrink) || !(config.v1Shrink > 0) || config.v1Shrink > 1) throw new Error("v1Shrink must be in (0, 1]");
  if (config.scheme !== "signal" && config.scheme !== "live") throw new Error("scheme must be signal or live");
  for (const key of ["liveBuyEdge", "liveCloseEdge"] as const) {
    if (!finite(config[key]) || config[key] < 0 || config[key] > 1) throw new Error(`${key} must be in [0, 1]`);
  }
  if (!Number.isInteger(config.liveMaxTrades) || config.liveMaxTrades < 1 || config.liveMaxTrades > 30) {
    throw new Error("liveMaxTrades must be an integer in [1, 30]");
  }
  if (config.scheme === "live" && !config.leadVenues.includes("bybit")) throw new Error("scheme live needs bybit in leadVenues (its price source)");
  if (config.livePrice !== "bybit" && config.livePrice !== "composite") throw new Error("livePrice must be bybit or composite");
  if (config.scheme === "live" && config.livePrice === "composite" && LEAD_SIGNAL_VENUES.some(venue => !config.leadVenues.includes(venue))) {
    throw new Error("livePrice composite needs bybit, binance and okx in leadVenues");
  }
  for (const key of ["roundBudgetUsd", "totalBudgetUsd"] as const) {
    if (config[key] !== undefined && !positive(config[key])) throw new Error(`${key} must be positive when supplied`);
  }
  if (config.dailyLossUsd !== undefined && config.dailyLossUsd !== null && !positive(config.dailyLossUsd)) {
    throw new Error("dailyLossUsd must be positive or null");
  }
  if (!positive(config.maxQuoteAgeSeconds) || !positive(config.maxQuoteSkewSeconds)) throw new Error("invalid quote freshness limits");
  for (const key of ["ratchetStepUsd", "ratchetLiftUsd"] as const) {
    if (config[key] != null && !positive(config[key])) throw new Error(`${key} must be positive or null`);
  }
  if ((config.ratchetStepUsd == null) !== (config.ratchetLiftUsd == null)) throw new Error("ratchetStepUsd and ratchetLiftUsd go together");
  if (config.ratchetStepUsd != null && config.ratchetLiftUsd! >= config.ratchetStepUsd) throw new Error("ratchetLiftUsd must be below ratchetStepUsd");
  return config;
}

/** Only emits order intentions. Execution, fees, fills and settlement belong to the platform. */
export class BinanceLeadStrategy implements StrategyPlugin {
  readonly id = "binance-lead";
  private state: BinanceLeadState;
  private restoredWaitingMarkets = new Set<string>();
  private latestNow?: number;
  private readonly roundsByMarket = new Map<string, LeadRound>();
  private readonly stagesByClient = new Map<string, { round: LeadRound; stage: LeadStage }>();
  private readonly workingRounds = new Map<string, LeadRound>();
  private readonly createdStages = new Map<string, LeadStage>();
  /** Rounds whose reason currently shows a pause/risk block. */
  private readonly blockNoted = new Set<string>();
  /** Why the latest retry signal was declined, for its lead_signal line only
   * (the round's reason keeps the previous buy's state). Not persisted. */
  private retryNote?: { source: string; venue: string; tradeId: number; text: string };
  /** Record-only: the latest passing signal's would-be order, for its
   * lead_signal line only, and each round's count of them. Not persisted. */
  private shadowNote?: { source: string; venue: string; tradeId: number; buy: LeadShadowBuy };
  private readonly shadowCounts = new Map<string, number>();
  /** fairMode v1: the latest signal's v1 numbers, for its lead_signal line only. Not persisted. */
  private v1Note?: { source: string; venue: string; tradeId: number; v1: LeadV1Eval };
  /** Strategy clock of the latest event; updateConfig has no context of its own. */
  private lastNow = 0;
  private pendingSave = false;

  constructor(config: Partial<BinanceLeadConfig> = {}, private readonly options: BinanceLeadOptions = {}) {
    if (options.restoredState) {
      this.state = this.restore(options.restoredState);
      if (config.instanceId !== undefined && config.instanceId !== this.state.instanceId) throw new Error("strategy instance identity mismatch");
      if (Object.keys(config).length) this.updateConfig(config);
      for (const round of this.state.rounds) {
        if (round.status === "waiting_start") this.restoredWaitingMarkets.add(round.marketId);
        // A signal is gone by the time the process is back: never replay it.
        for (const stage of round.stages) if (stage.status === "CREATED") {
          stage.status = "ABANDONED"; stage.error = "重启时意图尚未提交，信号已过期，已放弃";
          if (round.status !== "ended") round.reason = BinanceLeadStrategy.roundReason(round);
          this.pendingSave = true;
        }
      }
    } else {
      const normalized = normalizeBinanceLeadConfig(config);
      this.state = { schemaVersion: 1, strategyId: this.id, instanceId: normalized.instanceId,
        config: normalized, rounds: [], paused: false };
    }
    for (const round of this.state.rounds) this.indexRound(round);
  }

  exportState(): BinanceLeadState { return clone(this.state); }
  /** Drop ended rounds the platform has forgotten (cli pruneSettledHistory). */
  forgetRounds(marketIds: ReadonlySet<string>): void {
    if (!marketIds.size) return;
    const kept = this.state.rounds.filter(round => !marketIds.has(round.marketId));
    if (kept.length === this.state.rounds.length) return;
    for (const round of this.state.rounds) {
      if (!marketIds.has(round.marketId)) continue;
      this.roundsByMarket.delete(round.marketId); this.workingRounds.delete(round.marketId); this.blockNoted.delete(round.marketId);
      this.shadowCounts.delete(round.marketId);
      for (const stage of round.stages) { this.stagesByClient.delete(stage.clientOrderId); this.createdStages.delete(stage.clientOrderId); }
    }
    this.state.rounds = kept;
    this.save();
  }
  /** The round whose window holds `ts`, without cloning the state. Callers must not mutate it. */
  roundAt(ts: number): Readonly<LeadRound> | undefined {
    return this.state.rounds.find(round => round.startsAt <= ts && ts < round.endsAt);
  }
  /** Every kept round, without cloning. Callers must not mutate them. */
  roundList(): readonly Readonly<LeadRound>[] { return this.state.rounds; }
  /** The stage that placed this order and its round, without cloning. Callers must not mutate it. */
  stageFor(clientOrderId: string): Readonly<{ round: Readonly<LeadRound>; stage: Readonly<LeadStage> }> | undefined {
    return this.stagesByClient.get(clientOrderId);
  }
  /** Why this retry signal was declined, when it was the latest one judged. */
  signalNote(event: Pick<LeadEvent, "venue" | "tradeId" | "source">): string | undefined {
    const note = this.retryNote;
    return note && note.source === (event.source ?? "2bp") && note.venue === event.venue && note.tradeId === event.tradeId
      ? note.text : undefined;
  }
  /** Record-only: the order this signal would have placed, when it was the latest one judged. */
  shadowBuy(event: Pick<LeadEvent, "venue" | "tradeId" | "source">): Readonly<LeadShadowBuy> | undefined {
    const note = this.shadowNote;
    return note && note.source === (event.source ?? "2bp") && note.venue === event.venue && note.tradeId === event.tradeId
      ? note.buy : undefined;
  }
  /** fairMode v1: this signal's v1 numbers, when it was the latest one judged. */
  v1Eval(event: Pick<LeadEvent, "venue" | "tradeId" | "source">): Readonly<LeadV1Eval> | undefined {
    const note = this.v1Note;
    return note && note.source === (event.source ?? "2bp") && note.venue === event.venue && note.tradeId === event.tradeId
      ? note.v1 : undefined;
  }
  /** The running round's config without cloning the state. Callers must not mutate it. */
  activeRoundConfig(now: number): Readonly<BinanceLeadConfig> | undefined {
    return this.roundAt(now)?.config;
  }
  /** The frozen config of the round of this market (any status), for the CLI's
   * target fetch: whether the round runs v1. Callers must not mutate it. */
  roundConfigOf(marketId: string): Readonly<BinanceLeadConfig> | undefined {
    return this.roundsByMarket.get(marketId)?.config;
  }
  /** fairMode v1: the official target the round kept (recordTarget), if any. */
  roundTargetOf(marketId: string): number | undefined {
    return this.roundsByMarket.get(marketId)?.target?.price;
  }
  snapshot(): BinanceLeadState { return this.exportState(); }
  getStatus() {
    const state = this.exportState();
    const rounds = state.rounds.map(round => ({ ...round, configRevision: round.config.revision,
      isRunning: round.status === "running" && !state.paused, attempted: round.stages.length > 0 }));
    const currentRound = [...rounds].sort((a, b) => b.startsAt - a.startsAt).find(round =>
      (round.status === "running" || round.status === "waiting_next_round")
      && (this.latestNow === undefined || (round.startsAt <= this.latestNow && this.latestNow < round.endsAt)));
    return { ...state, rounds, savedRevision: state.config.revision, currentRound: currentRound ?? null };
  }
  updateConfig(input: Partial<BinanceLeadConfig>): void {
    const next = normalizeBinanceLeadConfig({ ...this.state.config, ...input });
    if (next.instanceId !== this.state.instanceId) throw new Error("cannot change the running strategy instance");
    this.state.config = next;
    // A round that has not started follows the live config until
    // CONFIG_FREEZE_SEC before its start, then keeps it to the end.
    for (const round of this.workingRounds.values()) {
      if (round.status === "waiting_start" && round.startsAt - this.lastNow > CONFIG_FREEZE_SEC) round.config = clone(next);
    }
    this.save();
  }
  setPaused(paused: boolean): void {
    if (this.state.paused === paused) return;
    this.state.paused = paused;
    this.save();
  }
  /** Feed disconnect/unhealthy or account recovery: the book in force is unknown. */
  resetQuoteReference(marketId?: string): void {
    for (const round of this.workingRounds.values()) {
      if (round.status !== "running" || (marketId !== undefined && round.marketId !== marketId)) continue;
      round.latest = undefined;
      if (!round.stages.length && !this.blockNoted.has(round.marketId)) round.reason = "行情恢复中，等待新盘口";
    }
  }
  onStop(): void { this.resetQuoteReference(); this.save(); }

  onEvent(event: TradingEvent, context: StrategyContext): readonly StrategyAction[] {
    if (!Number.isFinite(context.now)) return [];
    this.latestNow = context.now;
    if ((event.kind === "lead" || event.kind === "target") && event.assetId !== this.state.config.assetId) return [];
    this.lastNow = context.now;
    let changed = this.discover(context) || this.pendingSave;
    this.pendingSave = false;
    // A durable intent can outlive its market if the process dies between
    // persisting it and handing it to the execution layer.
    for (const [clientOrderId, stage] of this.createdStages) {
      const indexed = this.stagesByClient.get(clientOrderId);
      if (!indexed || context.now < indexed.round.endsAt) continue;
      stage.status = "ABANDONED";
      stage.error ??= "场次已结束，未提交的意图已放弃";
      this.createdStages.delete(clientOrderId);
      changed = true;
    }
    if (event.kind === "order") changed = this.recordOrder(event.order) || changed;
    // Context recovery may already contain an order before its first callback reaches the plugin.
    const knownClients = new Set<string>();
    for (const order of context.account.orders) {
      knownClients.add(order.clientOrderId);
      changed = this.recordOrder(order) || changed;
    }
    if (event.kind === "error" && event.code === "order_abandoned" && event.clientOrderId) {
      const indexed = this.stagesByClient.get(event.clientOrderId);
      if (indexed && activeOrder(indexed.stage.status)) {
        indexed.stage.status = "ABANDONED"; indexed.stage.error = event.message;
        this.createdStages.delete(indexed.stage.clientOrderId);
        this.noteAttempt(indexed.round, indexed.stage);
        changed = true;
      }
    }
    if (event.kind === "error" && event.clientOrderId) {
      const indexed = this.stagesByClient.get(event.clientOrderId);
      if (indexed && indexed.stage.error !== event.message) { indexed.stage.error = event.message; changed = true; }
      if (indexed?.stage.status === "CREATED" && event.code === "order_not_submitted") {
        indexed.stage.status = "REJECTED"; this.createdStages.delete(indexed.stage.clientOrderId);
        this.noteAttempt(indexed.round, indexed.stage);
        changed = true;
      }
    }
    const quoteGateBlocked = event.kind === "error" && (event.code === "market_feed_unhealthy" || event.code === "feed_processing_failed"
      || event.code === "market_snapshot_rejected"
      || event.message === "market_feed_disconnected"
      || event.message === "market_feed_unhealthy"
      || event.message.startsWith("market_feed_unhealthy:")
      || event.message === "account_recovery_started");
    if (quoteGateBlocked) {
      if (event.kind === "error" && event.message === "account_recovery_started" && Array.isArray(event.marketIds)) {
        for (const marketId of event.marketIds) this.resetQuoteReference(marketId);
      } else {
        this.resetQuoteReference(event.marketId);
      }
    }
    if (event.kind === "stopped") this.resetQuoteReference();

    const actions: StrategyAction[] = [];
    for (const round of this.workingRounds.values()) {
      // Any buy of the round whose hold is up: pull what still rests (the
      // ended branch below keeps retrying once the round is over).
      if (context.now < round.endsAt) {
        // A fill anywhere in the round (a late fill on an earlier buy while a
        // retry rests) holds the round's one position: pull every other buy
        // now, not at its hold (review 2026-12-02).
        const holding = round.stages.find(stage => stage.filledShares > EPS);
        for (const stage of round.stages) {
          const due = stage.cancelAt !== undefined && context.now >= stage.cancelAt;
          if (!(due || (holding !== undefined && stage !== holding)) || !hasRemainder(stage)
            || context.account.quarantinedOrderIds?.includes(stage.orderId!) || !cancelDue(stage, context.now)) continue;
          stage.cancelRequestedAt = context.now; changed = true;
          actions.push({ kind: "cancel", orderId: stage.orderId! });
        }
      }
      if (this.restoredWaitingMarkets.delete(round.marketId) && round.startsAt < context.now) {
        round.status = "waiting_next_round"; round.reason = "重启时已错过本场开始，等待下一场"; changed = true;
      }
      if (context.now >= round.endsAt) {
        if (round.status !== "ended") { round.status = "ended"; round.reason = "本场已结束，处理余单与结算"; round.latest = undefined; changed = true; }
        let working = false;
        const quarantined = new Set(context.account.quarantinedOrderIds ?? []);
        for (const stage of round.stages) {
          if (!hasRemainder(stage)) continue;
          working = true;
          // A complete authenticated snapshot already excluded this UNKNOWN order.
          if (quarantined.has(stage.orderId!)) continue;
          // Retry an unconfirmed cancel on later timers, without recursive callback storms.
          if (!cancelDue(stage, context.now)) continue;
          stage.cancelRequestedAt = context.now; changed = true;
          actions.push({ kind: "cancel", orderId: stage.orderId! });
        }
        // Late acknowledgements or failed-fill corrections can wake this round again.
        if (!working) { this.workingRounds.delete(round.marketId); this.blockNoted.delete(round.marketId); }
        continue;
      }
      if (context.now < round.startsAt || round.status === "waiting_next_round") continue;
      if (round.status === "waiting_start") {
        // The config is frozen by updateConfig's warm-window rule.
        round.status = "running"; round.reason = WAITING; changed = true;
      }
      // The book in force is tracked while paused or blocked too.
      if (event.kind === "book") changed = this.updateLatest(round, event, context.now) || changed;
      // fairMode v1's target is a fact of the round: kept while paused or blocked too.
      if (event.kind === "target") changed = this.recordTarget(round, event) || changed;
      const marketBlocked = context.account.risk.blockedMarketIds?.includes(round.marketId) === true;
      const blocked = this.state.paused ? "已暂停新增交易"
        : marketBlocked ? "本场订单等待交易所确认"
        : context.account.risk.halted ? context.account.risk.reason ?? "账户暂不可交易" : undefined;
      if (blocked) {
        if (!round.stages.length) { round.reason = blocked; this.blockNoted.add(round.marketId); }
        continue;
      }
      if (this.blockNoted.delete(round.marketId) && !round.stages.length) round.reason = WAITING;
      if (event.kind !== "lead") continue;
      const seenAt = event.receivedAtUnix;
      if (!(round.startsAt <= seenAt && seenAt < round.endsAt)) continue;
      // The signal source (2026-12-07): only the configured detector's signals
      // place; the other's are judged by every rule and recorded, never sent,
      // and never take a stage or a retry. A record-only run records them all.
      const recordThis = this.options.recordOnly === true || (event.source ?? "2bp") !== round.config.signalSource;
      // One position a round: after a buy, only a retry (retryMax) once the
      // latest buy got nothing. A recorded-only signal never retries.
      if (round.stages.length && recordThis) continue;
      if (round.stages.length) {
        const retry = this.decideRetry(round, event, context, knownClients);
        if (retry.changed) changed = true;
        if (retry.decision) {
          round.stages.push(retry.decision.stage);
          round.reason = BinanceLeadStrategy.roundReason(round);
          this.indexStage(round, retry.decision.stage);
          actions.push({ kind: "submit", order: retry.decision.order });
        }
        continue;
      }
      const decision = this.decide(round, event, context, knownClients);
      if (!decision) continue;
      if (recordThis) {
        // Every rule passed: what would have been sent is recorded, nothing is.
        // No stage, so nothing is reserved, no lead_order is written, and the
        // round's later signals are judged too (as the first buy would be).
        const nth = (this.shadowCounts.get(round.marketId) ?? 0) + 1;
        this.shadowCounts.set(round.marketId, nth);
        const { stage } = decision;
        this.shadowNote = { source: event.source ?? "2bp", venue: event.venue, tradeId: event.tradeId, buy: { direction: stage.direction, tokenId: stage.tokenId,
          price: stage.price, shares: stage.shares, askAtSignal: stage.askAtSignal, nth,
          ...(stage.fair !== undefined ? { fair: stage.fair } : {}), ...(stage.edge !== undefined ? { edge: stage.edge } : {}),
          ...(stage.v1 ? { v1: stage.v1 } : {}) } };
        round.reason = `只记录：本会买${stage.direction === "UP" ? "涨" : "跌"}，限价 ${stage.price}，${stage.shares} 股（不下单）`;
        changed = true;
        continue;
      }
      round.stages.push(decision.stage);
      round.reason = BinanceLeadStrategy.roundReason(round);
      this.indexStage(round, decision.stage);
      changed = true;
      actions.push({ kind: "submit", order: decision.order });
    }
    // Write the economic stage key before returning an action to the execution layer.
    if (changed) this.save();
    return actions;
  }

  /** Rules 4-5 for one signal; writes the skip reason when nothing is placed.
   * `retry` is the place among the round's retries (0 = the first buy). */
  private decide(round: LeadRound, event: LeadEvent, context: StrategyContext, knownClients: ReadonlySet<string>,
    retry = 0): { stage: LeadStage; order: Omit<OrderRequest, "strategyId"> } | undefined {
    const config = round.config;
    // fairMode v1 replaces the open band, the regime pause and minEdge with its
    // own fair value and edge; every other rule still applies.
    const v1Mode = config.fairMode === "v1";
    const sinceOpen = event.receivedAtUnix - round.startsAt;
    if (!(sinceOpen >= config.fromSec && sinceOpen < config.toSec)) {
      round.reason = `信号在开盘后 ${sinceOpen.toFixed(1)} 秒，不在本场 [${config.fromSec}, ${config.toSec}) 秒内`;
      return undefined;
    }
    // retrySameDirNoBand: a retry in the first buy's direction skips the band.
    const bandFree = retry > 0 && config.retrySameDirNoBand && event.direction === round.stages[0]?.direction;
    if (config.openBandBp > 0 && !bandFree && !v1Mode) {
      // The open must be this round's: the detector keys it by trade time.
      const mean = config.openLine === "mean60";
      const open = mean ? event.openMean60 : event.openPrice;
      const label = mean ? "开盘前 60 秒均价" : "开盘价";
      if (!positive(open) || Math.floor(event.tradeTimeMs / 300_000) * 300 !== round.startsAt) {
        round.reason = mean ? "本场开盘前 60 秒均价未知（行情不满开盘前一分钟），等下一个信号"
          : "本场开盘价未知（行情在本场中途才连上），等下一个信号";
        return undefined;
      }
      const d = Math.log(event.price / open) * 1e4 * (event.direction === "UP" ? 1 : -1);
      if (!(d >= -config.openBandBp && d < config.openBandBp)) {
        round.reason = `信号离${label} ${d >= 0 ? "领先" : "落后"} ${Math.abs(d).toFixed(1)} bp，超出 ±${config.openBandBp} bp，等下一个信号`;
        return undefined;
      }
    }
    const latest = round.latest;
    if (!latest) { round.reason = "信号到达时没有当前盘口，等下一个信号"; return undefined; }
    if (!latest.twoSided) { round.reason = "当前盘口一边没有卖价，等下一个信号"; return undefined; }
    if (!latest.freshOnArrival) {
      round.reason = `当前盘口到达时不新鲜（${latest.staleReason ?? "未知"}），等下一个信号`; return undefined;
    }
    // fairMode v1 (lead-signal scripts/entry_v2.py trade()): buy the side F
    // favours; the first version buys only a signal in that same direction.
    // Judged after the book checks and before maxAsk, so every signal v1 could
    // price has its numbers on its lead_signal line.
    let v1: LeadV1Eval | undefined;
    if (v1Mode) {
      const judged = this.judgeV1(round, event, latest);
      if (typeof judged === "string") { round.reason = judged; return undefined; }
      v1 = judged;
      this.v1Note = { source: event.source ?? "2bp", venue: event.venue, tradeId: event.tradeId, v1 };
      if (!(v1.edge >= config.v1MinEdge)) {
        round.reason = `v1 优势 ${v1.edge.toFixed(3)} 低于 ${config.v1MinEdge}，等下一个信号`; return undefined;
      }
      if (!v1.same) {
        round.reason = `v1 看好${v1.side === "UP" ? "涨" : "跌"}，和信号方向相反，第一版不买，等下一个信号`; return undefined;
      }
    }
    const direction = event.direction;
    const tokenId = direction === "UP" ? round.upTokenId : round.downTokenId;
    const ask = (direction === "UP" ? latest.upAsk : latest.downAsk)!;
    // A side already this dear is near decided: backtest fills above 0.9 made
    // +0.004 a share (t 0.15). Keep the round's attempt for a later signal.
    if (ask > config.maxAsk + EPS) {
      round.reason = `卖价 ${priceText(ask)} 高于上限 ${priceText(config.maxAsk)}，等下一个信号`; return undefined;
    }
    if (config.minAsk !== null && ask < config.minAsk - EPS) {
      round.reason = `卖价 ${priceText(ask)} 低于下限 ${priceText(config.minAsk)}，等下一个信号`; return undefined;
    }
    if (config.regimePause && !v1Mode) {
      // Without both measures (under 300 s of history: the first 5 min after a
      // restart) the market cannot be judged calm; the pause is on, so skip
      // (user 2026-11-28: 11-27 22:45, account 3 4 min after a restart bought
      // a round with 383 signals in 5 min).
      if (!finite(event.signals300) || !finite(event.vol300Bp)) {
        round.reason = "行情数据不满 5 分钟（刚启动），开着行情太乱就暂停，等下一个信号"; return undefined;
      }
      const wild = regimePause(event, config.regimePauseVolBp);
      if (wild.pause) {
        round.reason = wild.reason === "signals"
          ? `行情太乱：前 5 分钟 ${event.signals300} 个信号（> ${REGIME_PAUSE_SIGNALS}），等下一个信号`
          : `行情太乱：前 5 分钟每秒波动 ${event.vol300Bp!.toFixed(2)} bp（> ${config.regimePauseVolBp}），等下一个信号`;
        return undefined;
      }
    }
    const instrument = context.markets.find(m => m.id === round.marketId)?.instruments.find(i => i.tokenId === tokenId);
    if (!instrument || !positive(instrument.tickSize) || !positive(instrument.minOrderSize)) {
      round.reason = "交易所规则暂不可用"; return undefined;
    }
    const price = leadLimitPrice(ask, config.limitPremium, instrument.tickSize);
    // A limit under the ask (capped at MAX_LIMIT) would only rest: keep the
    // round's attempt for a later signal.
    if (price < ask - EPS) { round.reason = `卖价 ${ask} 高于最高限价 ${MAX_LIMIT}，等下一个信号`; return undefined; }
    const left = round.endsAt - event.receivedAtUnix;
    const fair = leadFairValue(event, left);
    const edge = fair === undefined ? undefined : fair - price - TAKER_FEE_RATE * price * (1 - price);
    if (config.minEdge !== null && edge === undefined && !v1Mode) {
      // No fair value (no 60 s open mean or no volatility yet, e.g. after a
      // restart): the edge cannot be checked against the minimum; skip.
      round.reason = "算不出优势（行情数据不全，刚启动），开着优势下限，等下一个信号"; return undefined;
    }
    if (config.minEdge !== null && edge !== undefined && edge < config.minEdge && !v1Mode) {
      round.reason = `优势 ${edge.toFixed(2)} 低于 ${config.minEdge}，等下一个信号`; return undefined;
    }
    const shares = leadShares(config.shares, price);
    if (!this.validSizeAndPrice(instrument, shares, price)) {
      round.reason = "数量或限价不符合交易所规则"; return undefined;
    }
    const { kind: _kind, assetId: _assetId, ...signal } = event;
    // A retry is a GTC like the first buy, pulled after restAfterMissSec, under
    // its own client id.
    const stage: LeadStage = { kind: retry ? "retry" : "gtc",
      direction, tokenId, clientOrderId: `${this.state.instanceId}:${round.marketId}:${retry ? `retry${retry}` : "1"}`,
      price, shares, createdAt: context.now, status: "CREATED", filledShares: 0,
      signal: { ...signal }, askAtSignal: ask,
      ...(fair !== undefined && edge !== undefined ? { fair, edge } : {}), ...(v1 ? { v1 } : {}) };
    const funded = this.fund(round, stage, context, knownClients);
    return funded;
  }

  /** fairMode v1: keep the round's official target from its first valid copy:
   * this round's market and id, a positive price, arrived within
   * V1_TARGET_BY_SEC of the open. Anything else is ignored. */
  private recordTarget(round: LeadRound, event: TargetEvent): boolean {
    if (round.config.fairMode !== "v1" || round.target || event.marketId !== round.marketId || event.roundId !== round.roundId
      || !positive(event.price) || !finite(event.receivedAtUnix)
      || !(event.receivedAtUnix >= round.startsAt && event.receivedAtUnix <= round.startsAt + V1_TARGET_BY_SEC)) return false;
    round.target = { price: event.price, receivedAtUnix: event.receivedAtUnix };
    return true;
  }

  /** v1's numbers for this signal (lead-signal scripts/entry_v2.py), or why
   * they cannot be had (the round's reason). d_now is the signal's price
   * against the venue's own 60 s pre-open mean (the backtest's ln(price/T) - b
   * with b = ln(mean/T): T cancels); the fair value is shrunk toward the
   * book's Up mid. The official target, when it has arrived, only adds b. */
  private judgeV1(round: LeadRound, event: LeadEvent, latest: LeadQuote): LeadV1Eval | string {
    const left = round.endsAt - event.receivedAtUnix;
    if (!(left > V1_TWAP_SEC)) return `v1：已进结算均价窗口（剩 ${left.toFixed(1)} 秒），第一版不买`;
    // The mean must be this round's: the detector keys it by trade time.
    if (!positive(event.openMean60) || Math.floor(event.tradeTimeMs / 300_000) * 300 !== round.startsAt) {
      return "v1：本场开盘前 60 秒均价未知，算不出离开盘多远，等下一个信号";
    }
    if (!finite(event.vol300Bp)) return "v1：行情数据不满 5 分钟，算不出波动，等下一个信号";
    const { upBid, upAsk, downAsk } = latest;
    if (!unitPrice(upBid) || !unitPrice(upAsk) || !unitPrice(downAsk)) return "v1：涨的一边没有买价，算不出中间价，等下一个信号";
    const dNow = Math.log(event.price / event.openMean60) * 1e4;
    const target = round.target?.price;
    const basis = positive(target) ? { target, b: Math.log(event.openMean60 / target) * 1e4 } : {};
    const p = v1FairUp(dNow, left, event.vol300Bp);
    if (p === undefined) return "v1：算不出公允价，等下一个信号";
    const mid = (upBid + upAsk) / 2;
    const f = v1Shrink(p, mid, round.config.v1Shrink);
    const fee = (a: number) => TAKER_FEE_RATE * a * (1 - a);
    const edgeUp = f - upAsk - fee(upAsk), edgeDown = (1 - f) - downAsk - fee(downAsk);
    const side: LeadDirection = edgeUp >= edgeDown ? "UP" : "DOWN";   // backtest: eU >= eD
    return { ...basis, dNow, vol: event.vol300Bp, left, mid, p, f, edgeUp, edgeDown,
      edge: Math.max(edgeUp, edgeDown), side, same: side === event.direction };
  }

  private static isV1Eval(value: unknown): value is LeadV1Eval {
    const r = value as Partial<LeadV1Eval> | null;
    return !!r && typeof r === "object"
      && [r.dNow, r.vol, r.left, r.mid, r.p, r.f, r.edgeUp, r.edgeDown, r.edge].every(finite)
      && (r.target === undefined || finite(r.target)) && (r.b === undefined || finite(r.b))
      && validDirection(r.side) && typeof r.same === "boolean";
  }

  /** Retry after a miss (retryMax). Judged only once the round's latest buy
   * ended with no shares (CANCELLED / REJECTED / ABANDONED, nothing of it
   * working) and the core has settled it: a cancel it is still reconciling can
   * still take a fill that raced it, and buying again then would hold two
   * sides. The next signal, either direction, then goes through decide() as
   * the round's next retry; one decide() declines (window, band, book, maxAsk,
   * regime, minEdge, budget, cash) does not use a try up. With no try left
   * (retryMax, or 0) the first such signal is recorded once (retryShadow). */
  private decideRetry(round: LeadRound, event: LeadEvent, context: StrategyContext, knownClients: ReadonlySet<string>):
    { changed: boolean; decision?: { stage: LeadStage; order: Omit<OrderRequest, "strategyId"> } } {
    const config = round.config;
    const latest = round.stages[round.stages.length - 1];
    if (!latest) return { changed: false };
    // Any shares anywhere in the round: it holds a position and is done.
    if (round.stages.some(stage => stage.filledShares > EPS)) return { changed: false };
    if (!["CANCELLED", "REJECTED", "ABANDONED"].includes(latest.status)) return { changed: false };
    // The core's view of the round, not only the latest buy (review 2026-11-30):
    // an earlier buy's cancel can reopen for reconciliation (a late WS cancel),
    // an order may still be active or reserved, or the account may already hold
    // shares the strategy has not seen yet. Any of these: no further buy.
    const tokens = new Set([round.upTokenId, round.downTokenId]);
    if (context.account.orders.some(order => tokens.has(order.tokenId) && order.direction === "BUY"
      && (activeOrder(order.status) || order.reconciliationPending === true || order.reservedUsd > EPS || order.filledShares > EPS))) {
      return { changed: false };
    }
    if (context.account.positions.some(position => tokens.has(position.tokenId) && position.shares > EPS)) return { changed: false };
    const nth = round.stages.length;                      // 1 = the first retry
    if (nth > config.retryMax) {
      if (config.retryMax > 0) this.retryNote = { source: event.source ?? "2bp", venue: event.venue, tradeId: event.tradeId,
        text: `再试次数已用完（最多 ${config.retryMax} 次），本场不再买` };
      if (round.retryShadow) return { changed: false };
      // Only a signal a retry would really have been sent on (every rule of
      // decide(), as a dry run: nothing is pushed or sent; review 2026-12-02).
      const kept = round.reason;
      const would = this.decide(round, event, context, knownClients, nth);
      round.reason = kept;
      if (!would) return { changed: false };
      round.retryShadow = { at: event.receivedAtUnix, direction: event.direction, ask: would.stage.askAtSignal, nth,
        sent: false, skip: config.retryMax > 0 ? "limit" : "off" };
      return { changed: true };
    }
    // The previous buy's reason is the round's until this one is placed.
    const before = round.reason;
    const decision = this.decide(round, event, context, knownClients, nth);
    if (!decision) {
      if (round.reason !== before) this.retryNote = { source: event.source ?? "2bp", venue: event.venue, tradeId: event.tradeId, text: `第 ${nth} 次再试：${round.reason}` };
      round.reason = before; return { changed: false };
    }
    return { changed: true, decision };
  }

  /** Fee reserve, round/total budget and cash for a new stage. */
  private fund(round: LeadRound, stage: LeadStage, context: StrategyContext, knownClients: ReadonlySet<string>):
    { stage: LeadStage; order: Omit<OrderRequest, "strategyId"> } | undefined {
    const config = round.config;
    const price = stage.price;
    const order = this.orderIntent(round, stage);
    let feeReserve: number;
    try { feeReserve = context.estimateFee?.(order) ?? 0; }
    catch { round.reason = "当前交易费用暂不可用"; return undefined; }
    if (!Number.isFinite(feeReserve) || feeReserve < 0) { round.reason = "当前交易费用暂不可用"; return undefined; }
    stage.feeReserveUsd = feeReserve;
    const cost = stage.shares * price + feeReserve;
    const pendingCost = (item: LeadStage) => item.price * item.shares + (item.feeReserveUsd ?? 0);
    const unreservedStages = [...this.createdStages.values()].filter(item => !knownClients.has(item.clientOrderId));
    const unreserved = unreservedStages.reduce((total, item) => total + pendingCost(item), 0);
    const tokens = new Set([round.upTokenId, round.downTokenId]);
    const roundCost = context.account.positions.filter(position => tokens.has(position.tokenId))
      .reduce((total, position) => total + position.costUsd, 0)
      + context.account.orders.filter(item => tokens.has(item.tokenId)
        && (activeOrder(item.status) || item.reconciliationPending === true))
        .reduce((total, item) => total + item.reservedUsd, 0)
      + unreservedStages.filter(item => tokens.has(item.tokenId)).reduce((total, item) => total + pendingCost(item), 0);
    if (config.roundBudgetUsd !== undefined && roundCost + cost > config.roundBudgetUsd + EPS) {
      round.reason = "超过单场预算，本场不下"; return undefined;
    }
    if (config.totalBudgetUsd !== undefined && context.account.risk.occupiedUsd + unreserved + cost > config.totalBudgetUsd + EPS) {
      round.reason = "超过总资金预算，本场不下"; return undefined;
    }
    // A record-only run spends nothing (user 2026-12-05: account 3 at $0 must
    // record too): the balance is not one of the strategy's rules there. The
    // budgets above are, and stay judged.
    if (!this.options.recordOnly && cost + unreserved > context.account.risk.availableUsd + EPS) {
      round.reason = "可用余额不足"; return undefined;
    }
    return { stage, order };
  }

  /** Every frame of this round replaces the book in force, one-sided included.
   * True when the round's FAK stage just recorded a time (ask gone, shadow fill). */
  private updateLatest(round: LeadRound, event: Extract<TradingEvent, { kind: "book" }>, now: number): boolean {
    const snapshot = event.snapshot;
    if (!snapshot || event.marketId !== round.marketId || event.roundId !== round.roundId
      || snapshot.marketId !== round.marketId || snapshot.roundId !== round.roundId
      || snapshot.assetId !== undefined && snapshot.assetId !== round.assetId
      || round.assetId !== "btc" && snapshot.assetId !== round.assetId) return false;
    // Only frames of the round itself (backtest: start <= t < start + 300).
    const receivedAt = snapshot.receivedAtUnix ?? now;
    if (receivedAt < round.startsAt) return false;
    const yes = snapshot.YES, no = snapshot.NO;
    if ((yes && yes.assetId !== round.upTokenId) || (no && no.assetId !== round.downTokenId)) return false;
    const upAsk = yes?.ask, downAsk = no?.ask, upBid = yes?.bid, downBid = no?.bid;
    // The first frame after the signal where the ask we bought at is gone: a
    // missed buy was late by (its ACK - this frame). Watched ASK_GONE_WATCH_SEC.
    let askGone = false;
    const stage = round.stages[round.stages.length - 1];
    if (stage && stage.askGoneAtUnix === undefined && receivedAt > stage.signal.receivedAtUnix
      && receivedAt <= stage.createdAt + ASK_GONE_WATCH_SEC) {
      const side = stage.direction === "UP" ? yes : no;
      const ask = side?.ask;
      if (ask === undefined || ask > stage.price + EPS) {
        stage.askGoneAtUnix = receivedAt;
        if (finite(side?.sourceAt)) stage.askGoneVenueAt = side.sourceAt;
        askGone = true;
      }
    }
    const twoSided = unitPrice(upAsk) && unitPrice(downAsk);
    let staleReason: string | undefined;
    if (twoSided) {
      const maxAgeMs = round.config.maxQuoteAgeSeconds * 1000;
      if (!finite(snapshot.marketAgeMs) || !(snapshot.marketAgeMs <= maxAgeMs)) {
        staleReason = `行情年龄 ${finite(snapshot.marketAgeMs) ? Math.round(snapshot.marketAgeMs) : "?"} ms 超过 ${maxAgeMs} ms`;
      } else if (!finite(yes!.sourceAt) || !finite(no!.sourceAt)
        || !(Math.abs(yes!.sourceAt - no!.sourceAt) <= round.config.maxQuoteSkewSeconds)) {
        staleReason = `两边时间差超过 ${round.config.maxQuoteSkewSeconds} 秒`;
      } else if (upAsk + downAsk > WIDE_SUM) {
        staleReason = `两边卖价之和 ${(upAsk + downAsk).toFixed(2)} 超过 ${WIDE_SUM}`;
      }
    }
    round.latest = { upAsk, downAsk, upBid, downBid, twoSided, freshOnArrival: twoSided && staleReason === undefined,
      ...(staleReason ? { staleReason } : {}) };
    return askGone;
  }

  private discover(context: StrategyContext): boolean {
    let changed = false;
    for (const market of context.markets) {
      if (this.roundsByMarket.has(market.id) || context.now >= market.endsAt) continue;
      const instruments = this.marketInstruments(market);
      if (!instruments) continue;
      const eligible = context.now <= market.startsAt;
      const round: LeadRound = { assetId: market.assetId ?? this.state.config.assetId, marketId: market.id,
        roundId: market.roundId, name: market.name, startsAt: market.startsAt, endsAt: market.endsAt,
        upTokenId: instruments.UP.tokenId, downTokenId: instruments.DOWN.tokenId, config: clone(this.state.config),
        status: eligible ? "waiting_start" : "waiting_next_round", stages: [],
        reason: eligible ? "等待本场开始" : "中途启动，等待下一场" };
      this.state.rounds.push(round);
      this.indexRound(round);
      changed = true;
    }
    return changed;
  }

  private marketInstruments(market: MarketInfo): Record<LeadDirection, Instrument> | undefined {
    const asset = market.assetId ?? this.state.config.assetId;
    if (asset !== this.state.config.assetId) return undefined;
    const match = /^([a-z0-9_-]+)-updown-5m-(\d+)$/.exec(market.name.toLowerCase());
    if (!match || match[1] !== asset || Number(match[2]) !== market.startsAt || market.endsAt - market.startsAt !== 300
      || market.instruments.length !== 2) return undefined;
    const up = market.instruments.find(i => ["UP", "YES"].includes(i.outcome.toUpperCase()));
    const down = market.instruments.find(i => ["DOWN", "NO"].includes(i.outcome.toUpperCase()));
    if (!up || !down || up.tokenId === down.tokenId || up.marketId !== market.id || down.marketId !== market.id) return undefined;
    return { UP: up, DOWN: down };
  }

  private orderIntent(round: LeadRound, stage: LeadStage): Omit<OrderRequest, "strategyId"> {
    return { clientOrderId: stage.clientOrderId, assetId: round.assetId, marketId: round.marketId, roundId: round.roundId,
      tokenId: stage.tokenId, direction: "BUY", price: stage.price, shares: stage.shares,
      timeInForce: "GTC", postOnly: false,
      ...(round.config.roundBudgetUsd === undefined ? {} : { roundBudgetUsd: round.config.roundBudgetUsd }) };
  }
  private validSizeAndPrice(instrument: Instrument, shares: number, price: number): boolean {
    return unitPrice(price) && shares + EPS >= instrument.minOrderSize
      && Math.abs(price / instrument.tickSize - Math.round(price / instrument.tickSize)) < 1e-6;
  }
  private recordOrder(order: OrderRecord): boolean {
    if (order.strategyId !== this.id || order.direction === "SELL") return false;
    const indexed = this.stagesByClient.get(order.clientOrderId) ?? this.adoptOrder(order);
    if (!indexed) return false;
    const { round, stage } = indexed;
    if (order.tokenId !== stage.tokenId || order.direction !== "BUY" || Math.abs(order.shares - stage.shares) > EPS
      || Math.abs(order.price - stage.price) > EPS) {
      // The core's order is the truth; a throw here would fail every later event.
      const error = `订单与本场记录不一致（token/价格/股数），以订单为准等对账：${order.orderId ?? order.clientOrderId}`;
      if (stage.error === error) return false;
      stage.error = error;
      return true;
    }
    if (stage.orderId === order.orderId && stage.status === order.status && stage.filledShares === order.filledShares
      && stage.error === order.error) return false;
    stage.orderId = order.orderId; stage.status = order.status; stage.filledShares = order.filledShares; stage.error = order.error;
    this.createdStages.delete(stage.clientOrderId);
    if (stage.firstFillAt === undefined && stage.filledShares > EPS) {
      stage.firstFillAt = finite(order.updatedAt) ? order.updatedAt : this.lastNow;
    }
    // An UNKNOWN order (POST reply lost) may be resting on the venue: it gets
    // the same hold (review 2026-12-02: it rested to the round's end).
    if (stage.cancelAt === undefined && (["OPEN", "PARTIAL"].includes(stage.status)
      || (stage.status === "UNKNOWN" && !!stage.orderId))) {
      // The hold runs from the venue's acceptance, else the order's own time.
      const accepted = finite(order.httpAckAt) ? order.httpAckAt : finite(order.updatedAt) ? order.updatedAt
        : finite(order.createdAt) ? order.createdAt : this.lastNow;
      stage.cancelAt = accepted + round.config.restAfterMissSec;
    }
    this.noteAttempt(round, stage);
    if (round.status === "ended" && hasRemainder(stage)) this.workingRounds.set(round.marketId, round);
    return true;
  }
  /** The core holds this round's order but the strategy has no stage: the
   * process died after the signed order was saved (.intent, before POST) and
   * before the strategy state was. The order is the round's one attempt. The
   * signal it came from is gone; its fields are zero, the ask is the limit. */
  private adoptOrder(order: OrderRecord): { round: LeadRound; stage: LeadStage } | undefined {
    // An older engine's :rest (its post-only after a FAK) is the round's retry 1,
    // as restore() reads it: adopted, so its hold runs and nothing is bought on top.
    const match = /^(.+):([^:]+):(1|rest|retry[1-3]?)$/.exec(order.clientOrderId);
    if (!match || match[1] !== this.state.instanceId || order.direction !== "BUY") return undefined;
    const round = this.roundsByMarket.get(match[2]!);
    if (!round) return undefined;
    const retry = match[3] === "1" ? 0 : retryNumber({ kind: "retry", clientOrderId: order.clientOrderId });
    // :1 only into an empty round; :retry<n> only as the round's n-th retry, so
    // the count an adopted order implies can never exceed retryMax.
    if (round.stages.length !== retry) return undefined;
    const direction = order.tokenId === round.upTokenId ? "UP" : order.tokenId === round.downTokenId ? "DOWN" : undefined;
    if (!direction) return undefined;
    const stage: LeadStage = { kind: retry ? "retry" : "gtc", cancelAt: order.createdAt + round.config.restAfterMissSec,
      direction, tokenId: order.tokenId, clientOrderId: order.clientOrderId,
      price: order.price, shares: order.shares, createdAt: order.createdAt, status: order.status, filledShares: order.filledShares,
      ...(order.orderId ? { orderId: order.orderId } : {}),
      error: retry ? "重启时再试的订单已在交易所记录中，策略记录丢失，按订单恢复"
        : "重启时本场订单已在交易所记录中，策略记录丢失，按订单恢复",
      signal: { direction, price: 0, refPrice: 0, moveBp: 0, venue: "bybit", line: "direct", tradeId: 0, tradeTimeMs: 0,
        receivedAtUnix: order.createdAt, receivedAtMonoMs: 0 },
      askAtSignal: order.price };
    round.stages.push(stage);
    this.indexStage(round, stage);
    if (round.status === "ended") this.workingRounds.set(round.marketId, round);
    this.noteAttempt(round, stage);
    return { round, stage };
  }
  private noteAttempt(round: LeadRound, _stage: LeadStage): void {
    if (round.status !== "ended") round.reason = BinanceLeadStrategy.roundReason(round);
  }
  /** The round's buy state: its latest buy, named by its place (the first buy,
   * or the n-th retry after a miss). */
  private static roundReason(round: LeadRound): string {
    const stage = round.stages[round.stages.length - 1];
    if (!stage) return round.reason;
    const text = BinanceLeadStrategy.buyReason(stage);
    const nth = retryNumber(stage);
    return nth ? `第 ${nth} 次再试（前 ${nth} 单没买到）：${text}` : text;
  }
  private static buyReason(stage: LeadStage): string {
    const got = `${Number(stage.filledShares.toFixed(4))}/${stage.shares}`;
    const side = stage.direction === "UP" ? "涨" : "跌";
    if (stage.status === "CREATED" || stage.status === "SUBMITTING") return `买${side}，已下单（限价单），等待成交回报`;
    if (stage.status === "OPEN") return `买${side}，未立即成交，挂在 ${priceText(stage.price)}，到时撤单`;
    if (stage.status === "PARTIAL") return `买${side}，已买到 ${got} 股，剩余挂着，到时撤单`;
    if (stage.status === "ABANDONED") return `买${side}，意图已放弃`;
    if (stage.status === "REJECTED") return `买${side}，订单被拒`;
    if (stage.status === "UNKNOWN") return `买${side}，订单状态待确认`;
    if (stage.filledShares > EPS) return `买${side}，已买到 ${got} 股，持有到结算`;
    return `买${side}，未成交，已撤`;
  }
  private indexStage(round: LeadRound, stage: LeadStage): void {
    this.stagesByClient.set(stage.clientOrderId, { round, stage });
    if (stage.status === "CREATED") this.createdStages.set(stage.clientOrderId, stage);
  }
  private indexRound(round: LeadRound): void {
    this.roundsByMarket.set(round.marketId, round);
    for (const stage of round.stages) this.indexStage(round, stage);
    if (round.status !== "ended" || round.stages.some(hasRemainder)) this.workingRounds.set(round.marketId, round);
  }
  private save(): void { this.options.persist?.(this.exportState()); }

  private restore(input: BinanceLeadState): BinanceLeadState {
    const state = clone(input);
    if (state.schemaVersion !== 1 || state.strategyId !== this.id || !Array.isArray(state.rounds)
      || typeof state.paused !== "boolean") throw new Error("invalid binance-lead state");
    state.config = normalizeBinanceLeadConfig(state.config, { legacy: true });
    if (state.instanceId !== state.config.instanceId) throw new Error("invalid binance-lead state identity");
    const markets = new Set<string>();
    for (const round of state.rounds) {
      round.config = normalizeBinanceLeadConfig(round.config, { legacy: true });
      if (!round.marketId || markets.has(round.marketId) || round.config.instanceId !== state.instanceId
        || round.assetId !== state.config.assetId
        || !Number.isFinite(round.startsAt) || round.endsAt - round.startsAt !== 300
        || typeof round.roundId !== "string" || !round.roundId.trim()
        || !round.upTokenId || !round.downTokenId || round.upTokenId === round.downTokenId
        || !Array.isArray(round.stages) || round.stages.length > 1 + RETRY_MAX
        || !["waiting_start", "waiting_next_round", "running", "ended"].includes(round.status)
        || typeof round.reason !== "string"
        || (round.retryShadow !== undefined && !BinanceLeadStrategy.isRetryShadow(round.retryShadow)
          && !BinanceLeadStrategy.isOldRetryShadow(round.retryShadow))) throw new Error("invalid persisted binance-lead round");
      // The book seen by a previous process is not the book in force now.
      delete round.latest;
      // A malformed v1 target is dropped: the round then waits as if none came.
      if (round.target !== undefined && !(positive(round.target?.price) && finite(round.target?.receivedAtUnix))) delete round.target;
      // Records an older engine kept: the 3rd-reverse-signal shadow exit
      // (removed 2026-11-17), the exit on a reverse signal and its sell, and the
      // reverse-only retry's shadow (removed 2026-11-30).
      const old = round as LeadRound & { exitShadow?: unknown; exitFirst?: unknown; exit?: unknown };
      delete old.exitShadow; delete old.exitFirst; delete old.exit;
      if (round.retryShadow && !BinanceLeadStrategy.isRetryShadow(round.retryShadow)) delete round.retryShadow;
      markets.add(round.marketId);
      round.stages.forEach((stage, index) => {
        const signal = stage.signal;
        // Fields an older engine wrote: the stage number (always 1 now), the
        // fair-value edge, and the FAK's rest bookkeeping are dropped.
        const legacy = stage as LeadStage & { stage?: unknown; fairEdge?: unknown; restShadowFillAt?: unknown;
          missedAt?: unknown; restDecided?: unknown };
        // The FAK entry (and an older engine's kind-less stage) and its rest are
        // gone: an older round that used them is history; its first buy reads as
        // the round's buy and a rest as its second (both ended long ago).
        if ((stage.kind as string | undefined) === undefined || (stage.kind as string) === "fak") stage.kind = "gtc";
        if ((stage.kind as string) === "rest") stage.kind = "retry";
        const retry = index > 0;
        const ids = retry ? [`retry${index}`, ...(index === 1 ? ["retry", "rest"] : [])] : ["1"];
        if ((legacy.stage !== undefined && legacy.stage !== 1)
          || stage.kind !== (retry ? "retry" : "gtc")
          || !ids.some(id => stage.clientOrderId === `${state.instanceId}:${round.marketId}:${id}`)
          || (stage.cancelAt !== undefined && !finite(stage.cancelAt))
          || !validDirection(stage.direction)
          || stage.tokenId !== (stage.direction === "UP" ? round.upTokenId : round.downTokenId)
          || !unitPrice(stage.price) || stage.price > MAX_LIMIT + EPS
          // A buy is the configured shares. An adopted one (its signal gone),
          // an old rest, or one placed while size by edge was on (removed
          // 2026-12-04, its edgeShares recorded) may be any positive size.
          || ((stage.signal.tradeTimeMs === 0 || stage.clientOrderId.endsWith(":rest") || stage.edgeShares !== undefined)
            ? !(stage.shares > 0)
            : stage.shares !== leadShares(round.config.shares, stage.price))
          || (stage.fair !== undefined && !(finite(stage.fair) && stage.fair >= 0 && stage.fair <= 1))
          || (stage.edge !== undefined && !finite(stage.edge))
          || (stage.edgeShares !== undefined && !positive(stage.edgeShares))
          || (stage.v1 !== undefined && !BinanceLeadStrategy.isV1Eval(stage.v1))
          || (stage.firstFillAt !== undefined && !finite(stage.firstFillAt))
          || !unitPrice(stage.askAtSignal) || stage.price > stage.askAtSignal + round.config.limitPremium + EPS
          // A BUY below its limit gets more than `shares` for the same budget
          // (2026-10-26: 5.25 of 5); the core bounds every fill by that budget.
          || !Number.isFinite(stage.createdAt) || !Number.isFinite(stage.filledShares) || stage.filledShares < 0
          || (stage.feeReserveUsd !== undefined && (!Number.isFinite(stage.feeReserveUsd) || stage.feeReserveUsd < 0))
          || (stage.askGoneAtUnix !== undefined && !finite(stage.askGoneAtUnix))
          || (stage.askGoneVenueAt !== undefined && !finite(stage.askGoneVenueAt))
          || !STAGE_STATUSES.includes(stage.status)
          || !signal || signal.direction !== stage.direction
          || ![signal.price, signal.refPrice, signal.moveBp, signal.tradeId, signal.tradeTimeMs,
            signal.receivedAtUnix, signal.receivedAtMonoMs].every(finite)
          || (signal.signals300 !== undefined && !finite(signal.signals300))
          || (signal.vol300Bp !== undefined && !finite(signal.vol300Bp))
          // A flow signal (2026-12-07) can be completed by a Binance spot trade;
          // a 2 bp signal is always one of the three perps.
          || (signal.source !== undefined && signal.source !== "2bp" && signal.source !== "flow")
          || (signal.venue !== undefined && !(LEAD_SIGNAL_VENUES.includes(signal.venue)
            || (signal.source === "flow" && signal.venue === "binance-spot")))
          || (signal.netBtc !== undefined && !finite(signal.netBtc))
          || (signal.spotPrice !== undefined && !positive(signal.spotPrice))
          || (signal.line !== undefined && signal.line !== "direct" && signal.line !== "tokyo")) throw new Error("invalid persisted binance-lead stage");
        // A signal saved before venues existed was Bybit's, direct.
        signal.venue ??= "bybit"; signal.line ??= "direct";
        delete legacy.stage; delete legacy.fairEdge;
        delete legacy.restShadowFillAt; delete legacy.missedAt; delete legacy.restDecided;
        delete (signal as LeadSignalRecord & { fairUp?: unknown }).fairUp;
      });
    }
    return state;
  }
  private static isRetryShadow(value: unknown): value is LeadRetryShadow {
    const r = value as Partial<LeadRetryShadow> | null;
    return !!r && finite(r.at) && validDirection(r.direction) && unitPrice(r.ask) && Number.isInteger(r.nth)
      && r.nth! >= 1 && r.nth! <= RETRY_MAX + 1 && r.sent === false && (r.skip === "off" || r.skip === "limit");
  }
  /** The reverse-only retry's record (2026-11-27..30): dropped on restore. */
  private static isOldRetryShadow(value: unknown): boolean {
    const r = value as { at?: unknown; direction?: unknown; preBp?: unknown; sent?: unknown } | null;
    return !!r && finite(r.at) && validDirection(r.direction) && finite(r.preBp) && typeof r.sent === "boolean";
  }
}

export function createStrategy(config: Partial<BinanceLeadConfig> = {}, restored?: BinanceLeadState,
  options: Omit<BinanceLeadOptions, "restoredState"> = {}): BinanceLeadStrategy {
  return new BinanceLeadStrategy(config, { ...options, restoredState: restored });
}
