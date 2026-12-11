/** Continuous pricing, scheme "live" (user 2026-12-10/11, account 3 only;
 * lead-signal results/sim-live.md, sim-reallat.md, sim-more.md).
 *
 * Every `price` event (the CLI ticks one every 100 ms: the Bybit perp's latest
 * trade, this round's 60 s pre-open mean and the 300 s volatility) re-prices
 * the round: P = Phi(d / sqrt(vol^2 (left - 40) + 1.44^2)), d = ln(price /
 * mean60) bp; inside the last 60 s the settle is the window's mean, the locked
 * whole seconds plus d for the rest. F shrinks P toward the Up mid (v1).
 *   flat:     buy the side with F - ask - fee >= liveBuyEdge
 *   holding:  if the other side passes liveBuyEdge, flip (buy it, held + shares);
 *             else close if (1 - other ask) - F_held - fee >= liveCloseEdge
 *             (buy the other side for the held size: Up + Down pay 1 at the close)
 * Never sells. Every order is a FAK BUY at ask + limitPremium (<= 0.99); its
 * unfilled rest is void. One order in flight at a time; liveMaxTrades filled
 * orders a round; no new position in the last 60 s (closing allowed).
 * The position is the account's own (context.account.positions) once an
 * order is final; a record-only run keeps a paper position instead, filled
 * whole at the decision's ask, so later decisions follow (the backtest's
 * paper mode: lead-signal scripts/sim_budget.py).
 *
 * Shares the binance-lead config (scheme, liveBuyEdge, liveCloseEdge,
 * liveMaxTrades and the usual shares, limitPremium, fromSec, toSec, budgets,
 * quote age/skew); its id is binance-lead so the control plane, ledger and
 * record-only guard treat it as the one strategy. A different `scheme` in a
 * restored state is dropped (see LeadLiveStrategy constructor).
 */
import type { MarketInfo, OrderRecord, OrderRequest, StrategyAction, StrategyContext, StrategyPlugin, TradingEvent } from "../platform/contracts.js";
import { V1_BASIS_SD_BP, V1_TWAP_SEC, leadLimitPrice, leadShares, normalizeBinanceLeadConfig, v1Shrink,
  type BinanceLeadConfig } from "./binance-lead.js";

export const LIVE_STATE_SCHEME = "live";
type PriceEvent = Extract<TradingEvent, { kind: "price" }>;
type Side = "UP" | "DOWN";
const EPS = 1e-9;
const TAKER_FEE_RATE = 0.07;
const WIDE_SUM = 1.05;
/** Venue rule: a marketable BUY is worth at least this (binance-lead MIN_MARKETABLE_BUY_USD). */
const MIN_BUY_USD = 1;
/** Orders a round may hold in its list: the filled ones plus misses. */
export const LIVE_ORDERS_MAX = 60;
/** A price older than this (receive time - its trade's time) is not traded on:
 * a silent Bybit line would otherwise freeze d while the book moves (review H1). */
export const LIVE_PRICE_MAX_AGE_SEC = 1.5;
/** After a refused order (REJECTED with nothing filled: a FAK that met nothing,
 * or the core's own refusal) wait this long; after this many in a row the
 * round sends nothing more (review M1: a refusal repeated every 100 ms). */
export const LIVE_REJECT_BACKOFF_SEC = 2;
export const LIVE_REJECTS_MAX = 5;
/** A holding under this many shares is too small to close (the venue minimum
 * is 5): treated as flat, it rides to the settle. */
const DUST_SHARES = 0.5;
const fee = (p: number) => TAKER_FEE_RATE * p * (1 - p);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const unit = (v: unknown): v is number => finite(v) && v > 0 && v < 1;
const clone = <T>(v: T): T => structuredClone(v);

const normalCdf = (x: number): number => {
  // Abramowitz-Stegun 7.1.26 erf (binance-lead.ts), |error| < 1.5e-7.
  const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
};

/** P(Up) at `left` seconds: before the 60 s window mean d, variance
 * vol^2 (left - 40); inside it the window mean of the locked seconds and d for
 * the rest, variance vol^2 left^3 / (3 * 60^2) (lead-signal entry_v2.fair). */
export function liveFairUp(dBp: number, left: number, volBp: number, lockedSum: number, lockedN: number): number | undefined {
  if (!finite(dBp) || !finite(left) || !finite(volBp) || !(left > 0)) return undefined;
  const v = Math.max(volBp, 0.01);
  let mu: number, variance: number;
  if (left > V1_TWAP_SEC) {
    mu = dBp; variance = v * v * (left - (2 * V1_TWAP_SEC) / 3);
  } else {
    mu = (lockedSum + dBp * (V1_TWAP_SEC - lockedN)) / V1_TWAP_SEC;
    variance = v * v * left ** 3 / (3 * V1_TWAP_SEC * V1_TWAP_SEC);
  }
  return normalCdf(mu / Math.sqrt(Math.max(variance, 1e-6) + V1_BASIS_SD_BP ** 2));
}

/** Why a tick placed nothing (the round's last reason), or the order. */
export type LiveAction = "open" | "close" | "flip";
export interface LiveEval {
  s: number; left: number; d: number; vol: number; p: number; f: number; mid: number;
  upAsk: number; downAsk: number; upBid: number; downBid: number;
  edgeUp: number; edgeDown: number; closeEdge?: number;
}
export interface LiveOrder {
  n: number; clientOrderId: string; action: LiveAction; side: Side; tokenId: string;
  price: number; shares: number; askAtDecision: number; createdAt: number;
  /** Held before the order (Up, Down). */
  heldUp: number; heldDown: number;
  status: OrderRecord["status"] | "CREATED" | "ABANDONED" | "PAPER";
  orderId?: string; filledShares: number; avgPrice?: number; error?: string;
  eval: LiveEval;
}
export interface LiveRound {
  assetId: string; marketId: string; roundId: string; name: string; startsAt: number; endsAt: number;
  upTokenId: string; downTokenId: string; config: BinanceLeadConfig;
  status: "waiting_start" | "waiting_next_round" | "running" | "ended";
  reason: string; orders: LiveOrder[];
  /** Record-only paper position (Up, Down shares) and its cost. */
  paperUp: number; paperDown: number; paperCost: number;
  /** The settle window: sum and count of d at whole seconds from 240. */
  lockedSum: number; lockedN: number; lockedLastSec: number;
  ticks: number; maxEdge: number;
  latest?: { upBid: number; upAsk: number; downBid: number; downAsk: number; fresh: boolean; at: number; expiresAt?: number };
  /** Kept for the status line's shape (binance-lead's rounds carry stages). */
  stages: never[];
}
export interface LeadLiveState {
  schemaVersion: 1; scheme: typeof LIVE_STATE_SCHEME; strategyId: string; instanceId: string;
  config: BinanceLeadConfig; rounds: LiveRound[]; paused: boolean;
}
export interface LeadLiveOptions {
  persist?: (state: LeadLiveState) => void;
  recordOnly?: boolean;
  /** The core's per-order cap (--order-usd): an order above it is not sent. */
  maxOrderUsd?: number;
}

const LIVE_STATUSES = new Set(["CREATED", "SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"]);
const isWorking = (o: LiveOrder) => LIVE_STATUSES.has(o.status);

export class LeadLiveStrategy implements StrategyPlugin {
  readonly id = "binance-lead";
  private state: LeadLiveState;
  private readonly byMarket = new Map<string, LiveRound>();
  private readonly byClient = new Map<string, { round: LiveRound; order: LiveOrder }>();
  private lastNow = 0;
  private pendingSave = false;
  /** The latest decision or skip, for the CLI's journal (not persisted). */
  private note?: { marketId: string; order?: LiveOrder; reason?: string };

  constructor(config: Partial<BinanceLeadConfig> = {}, restored?: unknown, private readonly options: LeadLiveOptions = {}) {
    const normalized = normalizeBinanceLeadConfig(config);
    const r = restored as Partial<LeadLiveState> | undefined;
    // Only a state this strategy wrote is restored. A binance-lead state (no
    // scheme) is dropped: the CLI refuses to start this scheme while the
    // account has a working order on the strategy's markets (LIVE_START_CHECK).
    if (r && r.scheme === LIVE_STATE_SCHEME && r.schemaVersion === 1 && r.instanceId === normalized.instanceId
      && Array.isArray(r.rounds) && typeof r.paused === "boolean") {
      this.state = { schemaVersion: 1, scheme: LIVE_STATE_SCHEME, strategyId: this.id, instanceId: normalized.instanceId,
        config: normalized, rounds: r.rounds.filter(LeadLiveStrategy.validRound).map(clone), paused: r.paused };
      for (const round of this.state.rounds) {
        round.latest = undefined;
        // An order only this process knew was never sent.
        for (const o of round.orders) if (o.status === "CREATED") { o.status = "ABANDONED"; o.error ??= "重启时尚未提交，已放弃"; }
      }
    } else {
      this.state = { schemaVersion: 1, scheme: LIVE_STATE_SCHEME, strategyId: this.id, instanceId: normalized.instanceId,
        config: normalized, rounds: [], paused: false };
    }
    for (const round of this.state.rounds) this.index(round);
  }

  private static validRound(raw: unknown): raw is LiveRound {
    const r = raw as Partial<LiveRound> | null;
    return !!r && typeof r === "object" && typeof r.marketId === "string" && typeof r.roundId === "string"
      && finite(r.startsAt) && finite(r.endsAt) && r.endsAt - r.startsAt === 300
      && typeof r.upTokenId === "string" && typeof r.downTokenId === "string" && r.upTokenId !== r.downTokenId
      && Array.isArray(r.orders) && r.orders.length <= LIVE_ORDERS_MAX && !!r.config
      && r.orders.every(o => !!o && typeof o.clientOrderId === "string" && finite(o.price) && finite(o.shares) && finite(o.filledShares)
        && finite(o.n) && typeof o.status === "string" && (o.action === "open" || o.action === "close" || o.action === "flip")
        && !!o.eval && finite(o.eval.s) && finite(o.eval.f)
        && (o.side === "UP" || o.side === "DOWN") && o.tokenId === (o.side === "UP" ? r.upTokenId : r.downTokenId));
  }

  private index(round: LiveRound): void {
    this.byMarket.set(round.marketId, round);
    for (const order of round.orders) this.byClient.set(order.clientOrderId, { round, order });
  }

  private save(): void { this.options.persist?.(clone(this.state)); }

  // --- The surface the CLI reads (the same names binance-lead has) ---
  exportState(): LeadLiveState { return clone(this.state); }
  snapshot(): LeadLiveState { return this.exportState(); }
  roundAt(ts: number): Readonly<LiveRound> | undefined {
    return this.state.rounds.find(round => round.startsAt <= ts && ts < round.endsAt);
  }
  roundList(): readonly Readonly<LiveRound>[] { return this.state.rounds; }
  activeRoundConfig(now: number): Readonly<BinanceLeadConfig> | undefined { return this.roundAt(now)?.config; }
  roundConfigOf(marketId: string): Readonly<BinanceLeadConfig> | undefined { return this.byMarket.get(marketId)?.config; }
  liveNote(): Readonly<{ marketId: string; order?: LiveOrder; reason?: string }> | undefined { return this.note; }
  orderFor(clientOrderId: string): Readonly<{ round: Readonly<LiveRound>; order: Readonly<LiveOrder> }> | undefined {
    return this.byClient.get(clientOrderId);
  }
  forgetRounds(marketIds: ReadonlySet<string>): void {
    if (!marketIds.size) return;
    this.state.rounds = this.state.rounds.filter(round => {
      if (!marketIds.has(round.marketId)) return true;
      this.byMarket.delete(round.marketId);
      for (const o of round.orders) this.byClient.delete(o.clientOrderId);
      return false;
    });
    this.save();
  }
  getStatus() {
    const state = this.exportState();
    const rounds = state.rounds.map(round => ({ ...round, configRevision: round.config.revision,
      isRunning: round.status === "running" && !state.paused, attempted: round.orders.length > 0 }));
    const now = this.lastNow;
    const currentRound = [...rounds].sort((a, b) => b.startsAt - a.startsAt).find(round =>
      (round.status === "running" || round.status === "waiting_next_round") && round.startsAt <= now && now < round.endsAt);
    return { ...state, rounds, savedRevision: state.config.revision, currentRound: currentRound ?? null };
  }
  updateConfig(input: Partial<BinanceLeadConfig>): void {
    const next = normalizeBinanceLeadConfig({ ...this.state.config, ...input });
    if (next.instanceId !== this.state.instanceId) throw new Error("cannot change the running strategy instance");
    this.state.config = next;
    for (const round of this.state.rounds) {
      if (round.status === "waiting_start" && round.startsAt - this.lastNow > 10) round.config = clone(next);
    }
    this.save();
  }
  setPaused(paused: boolean): void {
    if (this.state.paused === paused) return;
    this.state.paused = paused; this.save();
  }
  resetQuoteReference(marketId?: string): void {
    for (const round of this.state.rounds) if (marketId === undefined || round.marketId === marketId) round.latest = undefined;
  }
  onStop(): void { this.resetQuoteReference(); this.save(); }

  // --- Events ---
  onEvent(event: TradingEvent, context: StrategyContext): readonly StrategyAction[] {
    if (!finite(context.now)) return [];
    this.lastNow = context.now;
    if ((event.kind === "price" || event.kind === "lead") && event.assetId !== this.state.config.assetId) return [];
    let changed = this.discover(context) || this.pendingSave;
    this.pendingSave = false;
    if (event.kind === "order") changed = this.recordOrder(event.order) || changed;
    for (const order of context.account.orders) changed = this.recordOrder(order) || changed;
    if (event.kind === "error" && event.clientOrderId) {
      const hit = this.byClient.get(event.clientOrderId);
      if (hit && (event.code === "order_not_submitted" || event.code === "order_abandoned") && isWorking(hit.order)) {
        hit.order.status = event.code === "order_abandoned" ? "ABANDONED" : "REJECTED";
        hit.order.error = event.message; changed = true;
      }
    }
    if (event.kind === "error" && (event.code === "market_feed_unhealthy" || event.code === "account_recovery_started")) {
      this.resetQuoteReference(event.marketId);
    }
    const actions: StrategyAction[] = [];
    for (const round of this.state.rounds) {
      if (round.status === "ended") continue;
      if (context.now >= round.endsAt) {
        round.status = "ended"; round.latest = undefined; round.reason = "本场已结束";
        for (const o of round.orders) if (o.status === "CREATED") { o.status = "ABANDONED"; o.error ??= "场次已结束，未提交"; }
        changed = true; continue;
      }
      if (context.now < round.startsAt || round.status === "waiting_next_round") continue;
      if (round.status === "waiting_start") { round.status = "running"; round.reason = "等待价格"; changed = true; }
      if (event.kind === "book" && event.snapshot && event.marketId === round.marketId) this.updateLatest(round, event.snapshot, context.now);
      if (event.kind !== "price") continue;
      const decision = this.decide(round, event, context);
      if (!decision) continue;
      changed = true;
      if (decision.paper) continue;
      actions.push({ kind: "submit", order: decision.request });
    }
    if (changed) this.save();
    return actions;
  }

  private discover(context: StrategyContext): boolean {
    let changed = false;
    for (const market of context.markets) {
      if (this.byMarket.has(market.id) || context.now >= market.endsAt) continue;
      const tokens = LeadLiveStrategy.tokens(market, this.state.config.assetId);
      if (!tokens) continue;
      const eligible = context.now <= market.startsAt;
      const round: LiveRound = { assetId: market.assetId ?? this.state.config.assetId, marketId: market.id, roundId: market.roundId,
        name: market.name, startsAt: market.startsAt, endsAt: market.endsAt, upTokenId: tokens.up, downTokenId: tokens.down,
        config: clone(this.state.config), status: eligible ? "waiting_start" : "waiting_next_round",
        reason: eligible ? "等待本场开始" : "中途启动，等待下一场", orders: [], paperUp: 0, paperDown: 0, paperCost: 0,
        lockedSum: 0, lockedN: 0, lockedLastSec: -1, ticks: 0, maxEdge: -1, stages: [] };
      this.state.rounds.push(round);
      this.index(round);
      changed = true;
    }
    return changed;
  }

  private static tokens(market: MarketInfo, asset: string): { up: string; down: string } | undefined {
    const a = market.assetId ?? asset;
    const match = /^([a-z0-9_-]+)-updown-5m-(\d+)$/.exec(market.name.toLowerCase());
    if (a !== asset || !match || match[1] !== asset || Number(match[2]) !== market.startsAt
      || market.endsAt - market.startsAt !== 300 || market.instruments.length !== 2) return undefined;
    const up = market.instruments.find(i => ["UP", "YES"].includes(i.outcome.toUpperCase()));
    const down = market.instruments.find(i => ["DOWN", "NO"].includes(i.outcome.toUpperCase()));
    return up && down && up.tokenId !== down.tokenId ? { up: up.tokenId, down: down.tokenId } : undefined;
  }

  private updateLatest(round: LiveRound, snap: NonNullable<Extract<TradingEvent, { kind: "book" }>["snapshot"]>, now: number): void {
    if (snap.roundId !== round.roundId) return;
    const yes = snap.YES, no = snap.NO;
    if (!yes || !no || yes.assetId !== round.upTokenId || no.assetId !== round.downTokenId) return;
    const c = round.config;
    const skew = finite(yes.sourceAt) && finite(no.sourceAt) ? Math.abs(yes.sourceAt - no.sourceAt) : Infinity;
    const age = finite(snap.marketAgeMs) ? snap.marketAgeMs : Infinity;
    const two = unit(yes.ask) && unit(no.ask) && unit(yes.bid) && unit(no.bid);
    const fresh = two && age <= c.maxQuoteAgeSeconds * 1000 && skew <= c.maxQuoteSkewSeconds && yes.ask! + no.ask! <= WIDE_SUM;
    round.latest = { upBid: yes.bid ?? NaN, upAsk: yes.ask ?? NaN, downBid: no.bid ?? NaN, downAsk: no.ask ?? NaN, fresh,
      at: finite(snap.receivedAtUnix) ? snap.receivedAtUnix : now, ...(finite(snap.expiresAt) ? { expiresAt: snap.expiresAt } : {}) };
  }

  /** Held shares (Up, Down): the account's for a real run, the paper ones record-only. */
  private held(round: LiveRound, context: StrategyContext): { up: number; down: number } {
    if (this.options.recordOnly) return { up: round.paperUp, down: round.paperDown };
    // The account's position, never below the round's own filled shares: a
    // mid-round account read that lags a fill must not make the round look
    // flat (it would open on top of the position: review M2).
    const own = (side: Side) => round.orders.filter(o => o.side === side).reduce((t, o) => t + o.filledShares, 0);
    const pos = (token: string) => context.account.positions.find(p => p.tokenId === token)?.shares ?? 0;
    return { up: Math.max(pos(round.upTokenId), own("UP")), down: Math.max(pos(round.downTokenId), own("DOWN")) };
  }

  private skip(round: LiveRound, reason: string): undefined {
    round.reason = reason; this.note = { marketId: round.marketId, reason }; return undefined;
  }

  private decide(round: LiveRound, event: PriceEvent, context: StrategyContext): { request: Omit<OrderRequest, "strategyId">; paper: boolean } | undefined {
    const c = round.config;
    const now = event.receivedAtUnix;
    if (!(round.startsAt <= now && now < round.endsAt)) return undefined;
    const s = now - round.startsAt, left = round.endsAt - now;
    round.ticks += 1;
    // The settle window's locked seconds: d at each whole second from 240 (the
    // backtest locks the grid's whole-second rows).
    const d = finite(event.openMean60) && event.openMean60 > 0 && finite(event.price) && event.price > 0
      && Math.floor(event.tradeTimeMs / 300_000) * 300 === round.startsAt
      ? Math.log(event.price / event.openMean60) * 1e4 : NaN;
    const sec = Math.floor(s);
    // One value per whole second, the first tick in it (a missed second is not
    // filled in: the window mean then rests on the seconds seen).
    if (sec >= 240 && sec > round.lockedLastSec && finite(d)) {
      round.lockedSum += d; round.lockedN += 1; round.lockedLastSec = sec;
    }
    if (this.state.paused) return this.skip(round, "已暂停新增交易");
    if (context.account.risk.blockedMarketIds?.includes(round.marketId)) return this.skip(round, "本场订单等待交易所确认");
    if (context.account.risk.halted) return this.skip(round, context.account.risk.reason ?? "账户暂不可交易");
    if (!(s >= c.fromSec && s < c.toSec) || left <= 1) return this.skip(round, `开盘后 ${s.toFixed(1)} 秒，不在 [${c.fromSec}, ${c.toSec}) 秒内`);
    if (round.orders.some(isWorking)) return this.skip(round, "上一张单还没有结果");
    if (!(now - event.tradeTimeMs / 1000 <= LIVE_PRICE_MAX_AGE_SEC)) return this.skip(round, "交易所价格太旧（行情可能断了）");
    // Refused orders: wait after one; stop the round after several in a row.
    let refused = 0;
    const missed = (o: LiveOrder) => ["REJECTED", "CANCELLED", "ABANDONED"].includes(o.status) && o.filledShares <= EPS;
    for (let k = round.orders.length - 1; k >= 0 && missed(round.orders[k]!); k -= 1) refused += 1;
    if (refused >= LIVE_REJECTS_MAX) return this.skip(round, `连续 ${refused} 张单被拒，本场不再下单`);
    if (refused > 0 && now - round.orders[round.orders.length - 1]!.createdAt < LIVE_REJECT_BACKOFF_SEC) return this.skip(round, "上一张单被拒，稍等再试");
    const filled = round.orders.filter(o => o.filledShares > EPS || o.status === "PAPER").length;
    if (filled >= c.liveMaxTrades) return this.skip(round, `本场已成交 ${filled} 次，到上限`);
    if (round.orders.length >= LIVE_ORDERS_MAX) return this.skip(round, "本场下单次数到上限");
    if (!finite(d)) return this.skip(round, "本场开盘前 60 秒均价未知");
    if (!finite(event.vol300Bp)) return this.skip(round, "行情数据不满 5 分钟，算不出波动");
    const q = round.latest;
    if (!q || !q.fresh) return this.skip(round, q ? "当前盘口不新鲜" : "还没有本场盘口");
    if (now - q.at > c.maxQuoteAgeSeconds || (q.expiresAt !== undefined && now > q.expiresAt)) return this.skip(round, "盘口太久没有更新");
    const p = liveFairUp(d, left, event.vol300Bp, round.lockedSum, round.lockedN);
    if (p === undefined) return this.skip(round, "算不出公允价");
    const mid = (q.upBid + q.upAsk) / 2;
    const f = v1Shrink(p, mid, c.v1Shrink);
    const edgeUp = f - q.upAsk - fee(q.upAsk), edgeDown = (1 - f) - q.downAsk - fee(q.downAsk);
    round.maxEdge = Math.max(round.maxEdge, edgeUp, edgeDown);
    const ev: LiveEval = { s, left, d, vol: event.vol300Bp, p, f, mid, upAsk: q.upAsk, downAsk: q.downAsk, upBid: q.upBid, downBid: q.downBid,
      edgeUp, edgeDown };
    const held = this.held(round, context);
    const rawNet = held.up - held.down;
    const net = Math.abs(rawNet) < DUST_SHARES ? 0 : rawNet;
    const in60 = left <= V1_TWAP_SEC;
    let action: LiveAction | undefined, side: Side | undefined, size = 0;
    if (Math.abs(net) < EPS) {
      if (in60) return this.skip(round, "最后 60 秒不开新仓");
      if (Math.max(edgeUp, edgeDown) >= c.liveBuyEdge) {
        action = "open"; side = edgeUp >= edgeDown ? "UP" : "DOWN"; size = c.shares;
      }
    } else {
      const heldSide: Side = net > 0 ? "UP" : "DOWN";
      const other: Side = heldSide === "UP" ? "DOWN" : "UP";
      const otherEdge = other === "UP" ? edgeUp : edgeDown;
      const otherAsk = other === "UP" ? q.upAsk : q.downAsk;
      const fHeld = heldSide === "UP" ? f : 1 - f;
      const closeEdge = (1 - otherAsk) - fHeld - fee(otherAsk);
      ev.closeEdge = closeEdge;
      if (otherEdge >= c.liveBuyEdge && !in60) { action = "flip"; side = other; size = Math.abs(net) + c.shares; }
      else if (closeEdge >= c.liveCloseEdge) { action = "close"; side = other; size = Math.abs(net); }
    }
    if (!action || !side) return this.skip(round, `优势不够（涨 ${edgeUp.toFixed(3)}，跌 ${edgeDown.toFixed(3)}）`);
    const tokenId = side === "UP" ? round.upTokenId : round.downTokenId;
    const ask = side === "UP" ? q.upAsk : q.downAsk;
    if (ask > c.maxAsk + EPS) return this.skip(round, `卖价 ${ask.toFixed(2)} 高于上限`);
    const instrument = context.markets.find(m => m.id === round.marketId)?.instruments.find(i => i.tokenId === tokenId);
    if (!instrument || !(instrument.tickSize > 0) || !(instrument.minOrderSize > 0)) return this.skip(round, "交易所规则暂不可用");
    const price = leadLimitPrice(ask, c.limitPremium, instrument.tickSize);
    if (price < ask - EPS) return this.skip(round, "卖价太高，限价到不了");
    // Size: an open is raised to the venue's minimums; a close or flip of a
    // holding the venue would refuse is not sent (the position rides to the close).
    // Every BUY's USD amount must be whole cents (live 2026-11-14: refused at
    // 3 decimals): opens via leadShares; closes and flips round their size
    // down to 2 decimals, then up to the next size whose cost is whole cents.
    let shares = Math.floor(size * 100 + 1e-6) / 100;
    if (action === "open") shares = Math.max(leadShares(shares, price), instrument.minOrderSize);
    else {
      shares = wholeCents(shares, price);
      // Rounding up for whole cents must not turn a close into a new position
      // (at a 0.001 tick it can need 10 shares more): skip it then.
      if (shares - size > DUST_SHARES) return this.skip(round, `平仓数量 ${size.toFixed(2)} 凑不成整分钱（要 ${shares} 股），这次不平`);
    }
    if (shares < instrument.minOrderSize - EPS || shares * price < MIN_BUY_USD - EPS) return this.skip(round, `数量 ${shares} 低于交易所最小值`);
    const amount = shares * price;
    if (this.options.maxOrderUsd !== undefined && amount > this.options.maxOrderUsd + EPS) return this.skip(round, `单张 ${amount.toFixed(2)} 美元超过上限`);
    // The fee the core will reserve for this order (its venue fee rule), else the worst case p = 0.5.
    let feeReserve = fee(0.5) * shares;
    try {
      const estimate = context.estimateFee?.({ clientOrderId: "", tokenId, direction: "BUY", price, shares, timeInForce: "FAK", postOnly: false });
      if (finite(estimate) && estimate >= 0) feeReserve = estimate;
    } catch { /* keep the worst case */ }
    const cost = amount + feeReserve;
    if (c.roundBudgetUsd !== undefined && c.roundBudgetUsd !== null) {
      const tokens = new Set([round.upTokenId, round.downTokenId]);
      const spent = this.options.recordOnly ? round.paperCost
        : context.account.positions.filter(pos => tokens.has(pos.tokenId)).reduce((t, pos) => t + pos.costUsd, 0);
      if (spent + cost > c.roundBudgetUsd + EPS) return this.skip(round, `本场预算不够（已用 ${spent.toFixed(2)}）`);
    }
    if (!this.options.recordOnly && cost > context.account.risk.availableUsd + EPS) return this.skip(round, "可用资金不够");
    const n = round.orders.length + 1;
    const order: LiveOrder = { n, clientOrderId: `${this.state.instanceId}:${round.marketId}:L${n}`, action, side, tokenId, price, shares,
      askAtDecision: ask, createdAt: context.now, heldUp: held.up, heldDown: held.down,
      status: this.options.recordOnly ? "PAPER" : "CREATED", filledShares: this.options.recordOnly ? shares : 0, eval: ev };
    if (this.options.recordOnly) {
      // Paper fill at the decision's ask, so later decisions follow the backtest's paper mode.
      order.avgPrice = ask;
      if (side === "UP") round.paperUp += shares; else round.paperDown += shares;
      round.paperCost += shares * ask + fee(ask) * shares;
      // A matched pair pays exactly 1 at the close: net it out.
      const hedged = Math.min(round.paperUp, round.paperDown);
      round.paperUp -= hedged; round.paperDown -= hedged;
    }
    round.orders.push(order);
    this.byClient.set(order.clientOrderId, { round, order });
    round.reason = `${action === "open" ? "开仓" : action === "close" ? "平仓" : "反手"}：买${side === "UP" ? "涨" : "跌"} ${shares} 股，限价 ${price}`;
    this.note = { marketId: round.marketId, order };
    const request: Omit<OrderRequest, "strategyId"> = { clientOrderId: order.clientOrderId, marketId: round.marketId,
      roundId: round.roundId, assetId: round.assetId, tokenId, direction: "BUY", price, shares, timeInForce: "FAK", postOnly: false,
      ...(c.roundBudgetUsd !== undefined && c.roundBudgetUsd !== null ? { roundBudgetUsd: c.roundBudgetUsd } : {}) };
    return { request, paper: this.options.recordOnly === true };
  }

  private recordOrder(record: OrderRecord): boolean {
    if (record.strategyId !== this.id || record.direction !== "BUY") return false;
    const hit = this.byClient.get(record.clientOrderId);
    if (!hit) return false;
    const o = hit.order;
    const before = JSON.stringify([o.status, o.orderId, o.filledShares, o.error]);
    if (record.tokenId !== o.tokenId || Math.abs(record.price - o.price) > EPS || Math.abs(record.shares - o.shares) > EPS) {
      o.error = "交易所订单与本地意图不一致";
    } else {
      o.status = record.status; o.orderId = record.orderId ?? o.orderId; o.filledShares = record.filledShares;
      if (record.error) o.error = record.error;
    }
    return JSON.stringify([o.status, o.orderId, o.filledShares, o.error]) !== before;
  }
}

/** The smallest size >= shares (2 decimals) whose cost at `price` is whole cents. */
export function wholeCents(shares: number, price: number): number {
  for (let k = 0; k < 10_000; k += 1) {
    const n = Math.round(shares * 100 + k) / 100;
    const cents = n * price * 100;
    if (Math.abs(cents - Math.round(cents)) < 1e-6) return n;
  }
  return shares;
}

export function createLeadLiveStrategy(config: Partial<BinanceLeadConfig> = {}, restored?: unknown, options: LeadLiveOptions = {}): LeadLiveStrategy {
  return new LeadLiveStrategy(config, restored, options);
}
