#!/usr/bin/env node
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command, CommanderError } from "commander";
import { LeadSignalDetector, type LeadSignalParams } from "../live/feeds/binance-trades.js";
import { leadPerpProducts } from "../live/feeds/btc.js";
import { leadSignalFeed, readRelayKey, type RelayListenerOptions } from "../live/feeds/lead-trades.js";
import { FlowSignalDetector } from "../live/feeds/flow-signal.js";
import type { AssetId, CoreState, HardLimits, LeadVenue, MarketBookSnapshot, MarketInfo, OrderRecord, SettlementResult,
  StrategyAction, TradeFill, TradingEvent, TradingMode } from "../platform/contracts.js";
import { PlatformJournal } from "../platform/journal.js";
import { connectPolymarketPlatform, discoverMarket } from "../platform/polymarket.js";
import { PlatformStore } from "../platform/store.js";
import { createStrategy, normalizeBinanceLeadConfig, presignPrices, regimePause, retryNumber, V1_TARGET_BY_SEC, type BinanceLeadConfig, type BinanceLeadState,
  type BinanceLeadStrategy, type LeadRound, type LeadShadowBuy, type LeadStage, type LeadV1Eval, type LivePrice } from "../strategies/binance-lead.js";
import { PUBLIC_USER_AGENT } from "../live/account-data.js";
import { compositeTick } from "../live/feeds/composite-price.js";
import { createLeadLiveStrategy, LIVE_STATE_SCHEME, type LeadLiveState, type LeadLiveStrategy, type LiveOrder, type LiveRound } from "../strategies/lead-live.js";

/** scheme live: how often the price tick re-prices the round (the backtest's 100 ms grid). */
export const LIVE_PRICE_TICK_MS = 100;
/** The only built-in strategy; also its key in CoreState.strategyStates. */
export const STRATEGY_ID = "binance-lead";
const MARKET_WINDOW_SEC = 300;
const DISCOVERY_PREWARM_MS = 10_000;
const DISCOVERY_PREWARM_RETRY_MS = 250;
const DISCOVERY_POST_BOUNDARY_MS = 20_000;
// A duration/operator stop must still give already-traded rounds a chance to
// reach their terminal boundary and submit settlement. Keep this bounded so a
// broken market or RPC cannot hold the process forever. The control plane
// treats a timeout as pending settlement and can reconcile it on the next run.
export const SETTLEMENT_DRAIN_MAX_MS = 5 * 60_000;
const SETTLEMENT_DRAIN_POLL_MS = 15_000;
export const SHUTDOWN_STAGE_MAX_MS = 30_000;

export function countActiveOrders(state: Pick<CoreState, "orders" | "quarantinedOrderIds">): number {
  return state.orders.filter(order => ["SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(order.status)
    && !state.quarantinedOrderIds?.includes(order.orderId ?? "")).length;
}

export interface SettlementRecoveryCandidate {
  assetId: AssetId;
  marketId: string;
  roundId: string;
  tokenIds: string[];
}

/** Fee sources good enough to publish a round result. rate-derived is the
 * venue's own fee rate applied to the fill; taker fills rarely get a reported
 * fee, and the ledger already accepts it (BUGS P2-9). */
const RESULT_FEE_SOURCES = new Set(["reported", "rate-derived"]);

/** The UP/DOWN outcome columns of one round, from the account's own state. */
export function roundOutcome(round: { upTokenId: string; downTokenId: string },
  state: Pick<CoreState, "positions" | "orders" | "fills"> | undefined) {
  const tokens = new Set([round.upTokenId, round.downTokenId]);
  const positions = (state?.positions ?? []).filter(position => tokens.has(position.tokenId));
  const costUsd = positions.reduce((total, position) => total + position.costUsd, 0);
  const reservedUsd = (state?.orders ?? []).filter(order => tokens.has(order.tokenId))
    .reduce((total, order) => total + order.reservedUsd, 0);
  const fills = (state?.fills ?? []).filter(fill => tokens.has(fill.tokenId) && fill.status !== "FAILED");
  const coveredHoldings = [...tokens].every(token => Math.abs(
    (positions.find(position => position.tokenId === token)?.shares ?? 0)
    - fills.filter(fill => fill.tokenId === token).reduce((shares, fill) => shares + (fill.direction === "BUY" ? fill.shares : -fill.shares), 0)) < 1e-8);
  const feesVerified = coveredHoldings
    && fills.every(fill => RESULT_FEE_SOURCES.has(fill.feeSource ?? "") && fill.status === "CONFIRMED");
  const upShares = positions.find(position => position.tokenId === round.upTokenId)?.shares ?? 0;
  const downShares = positions.find(position => position.tokenId === round.downTokenId)?.shares ?? 0;
  // Core cost basis already includes fill fees. Do not subtract them twice.
  return { costUsd, reservedUsd, upShares, downShares, feesVerified,
    netIfUpUsd: feesVerified ? upShares - costUsd : null,
    netIfDownUsd: feesVerified ? downShares - costUsd : null,
    resultScope: "account_market", resultReason: feesVerified ? null : "成交或实际费用尚待确认" };
}

/** Bound what one platform_status line carries (BUGS P0-3). Every 2 s the engine
 * wrote ALL rounds and every market it had ever seen; none were pruned, so the
 * line grew until the ledger (256 KB per read) and then the journal (1 MB
 * critical write) rejected it and the engine stopped, on every later start too.
 *
 * Keep the current round and every round still needing work (an active order,
 * an unsettled position, a fill not yet final): the console shows the current
 * round, and a settlement takes its coverage from the round it settles. Ended
 * rounds without work stay out (eight recent ones were 14 KB of a 50 KB line,
 * 2026-11-14). This trims the LINE only: the strategy's own state and
 * settlementRecoveryCandidates still see every round, so no pending redemption
 * is ever dropped. The book rides only for the current market. */
export function summaryView<R extends { marketId: string }, M extends { id: string; endsAt: number }>(input: {
  rounds: R[]; currentRound?: R | null; markets: M[]; now: number; needsWork: (marketId: string) => boolean;
  currentMarketId?: string | null;
}): { rounds: R[]; markets: M[]; quotedMarketIds: string[] } {
  const current = input.currentRound?.marketId;
  // currentRound rides on its own; the list holds the other rounds.
  const rounds = input.rounds.filter(round => round.marketId !== current && input.needsWork(round.marketId));
  const keptRoundIds = new Set(rounds.map(round => round.marketId));
  const live = new Set([current, input.currentMarketId].filter((id): id is string => Boolean(id)));
  // The current market (runtime_book takes the book's tokens from its
  // instruments; it is in the line from its first second, before any order, and
  // order/fill lines carry their own slug and round), and a market still needing
  // work that no kept round already names (account recovery of an older run).
  const markets = input.markets.filter(market => (live.has(market.id) && market.endsAt > input.now)
    || (input.needsWork(market.id) && !keptRoundIds.has(market.id)));
  const quotedMarketIds = markets.filter(market => live.has(market.id) && market.endsAt > input.now)
    .map(market => market.id);
  return { rounds, markets, quotedMarketIds };
}

/** Book levels a status line carries per side; the console shows five. */
export const STATUS_BOOK_LEVELS = 5;

type StrategyStatus = ReturnType<BinanceLeadStrategy["getStatus"]>;
/** scheme live: its status in binance-lead's shape for the status line (the
 * console and ledger parse that one shape): rounds carry no stages; their
 * orders ride in `liveOrders` (the last 10), their position in the outcome
 * columns statusRuntime adds from the account. */
export function liveStatus(live: Pick<LeadLiveStrategy, "getStatus"> | undefined): StrategyStatus | undefined {
  if (!live) return undefined;
  const st = live.getStatus();
  const round = (r: (typeof st.rounds)[number]) => ({ assetId: r.assetId, marketId: r.marketId, roundId: r.roundId, name: r.name,
    startsAt: r.startsAt, endsAt: r.endsAt, upTokenId: r.upTokenId, downTokenId: r.downTokenId, config: r.config, status: r.status,
    reason: r.reason, stages: [], configRevision: r.configRevision, isRunning: r.isRunning, attempted: r.attempted,
    scheme: "live" as const, liveOrders: r.orders.slice(-10).map(o => ({ n: o.n, action: o.action, side: o.side, status: o.status,
      price: o.price, shares: o.shares, filledShares: o.filledShares, s: o.eval.s, f: o.eval.f })) });
  return { schemaVersion: 1, strategyId: st.strategyId, instanceId: st.instanceId, config: st.config, paused: st.paused,
    savedRevision: st.savedRevision, rounds: st.rounds.map(round),
    currentRound: st.currentRound ? round(st.currentRound) : null } as unknown as StrategyStatus;
}
type StatusRound = StrategyStatus["rounds"][number];

/** The runtime object of one platform_status line: only what the console reads
 * (scripts/dashboard/ledger.py _runtime_projection, system-dashboard-server.py
 * runtime_book / _modern_runtime, Ledger.position and settlement coverage).
 * The current round is whole; other rounds drop config and latest; markets keep
 * the instrument fields the ledger projects; the current market's paired snapshot
 * keeps five levels a side and none of the legacy flat fields. */
export function statusRuntime(input: {
  status: "starting" | "running" | "stopped" | "failed"; mode: TradingMode; startedAt: number;
  strategyId: string | null; state: CoreState | undefined; strategyStatus: StrategyStatus | undefined;
  markets: MarketInfo[]; snapshots: MarketBookSnapshot[]; now: number; needsWork: (marketId: string) => boolean;
  leadFeedHealthy: boolean | null; leadVenues: string[] | null; leadRelay: boolean | null; leadDirect?: string[] | null;
  leadLines: unknown;
  /** --record-only: carried on every status line as run_mode. */
  recordOnly?: boolean;
  /** The signal source the run places on (2026-12-07), read once at start. */
  signalSource?: "2bp" | "flow" | null;
}) {
  const { state, strategyStatus, now } = input;
  const currentMarket = currentMarketAt(input.markets, now);
  const view = summaryView({
    rounds: strategyStatus?.rounds ?? [], currentRound: strategyStatus?.currentRound ?? null,
    markets: input.markets, now, needsWork: input.needsWork, currentMarketId: currentMarket?.id ?? null,
  });
  const quoted = new Set(view.quotedMarketIds);
  // The round's one order as the ledger projects it (_strategy_projection stages).
  const stageView = (stage: LeadStage) => ({ direction: stage.direction, tokenId: stage.tokenId,
    clientOrderId: stage.clientOrderId, orderId: stage.orderId, status: stage.status, error: stage.error,
    price: stage.price, askAtSignal: stage.askAtSignal, shares: stage.shares, createdAt: stage.createdAt,
    filledShares: stage.filledShares, askGoneAtUnix: stage.askGoneAtUnix,
    signal: { venue: stage.signal.venue, line: stage.signal.line, direction: stage.signal.direction,
      price: stage.signal.price, refPrice: stage.signal.refPrice, moveBp: stage.signal.moveBp,
      openPrice: stage.signal.openPrice, openMean60: stage.signal.openMean60, tradeId: stage.signal.tradeId,
      tradeTimeMs: stage.signal.tradeTimeMs, receivedAtUnix: stage.signal.receivedAtUnix,
      relayRecvMs: stage.signal.relayRecvMs, source: stage.signal.source ?? "2bp", netBtc: stage.signal.netBtc } });
  const enrich = (round: StatusRound) => {
    // The retry shadow goes to the journal, not to the 2 s status line.
    const { isRunning: _running, stages, retryShadow: _shadow, ...rest } = round;
    return { ...rest, stages: stages.map(stageView), ...roundOutcome(round, state) };
  };
  // runtime_book's side (_book_side): top of book, five levels, the venue clocks.
  // Its token comes from the market's instruments, so the side's own id stays out.
  const levels = (side: MarketBookSnapshot["YES"]) => side && { bid: side.bid, ask: side.ask,
    bidSize: side.bidSize, askSize: side.askSize, bids: side.bids?.slice(0, STATUS_BOOK_LEVELS),
    asks: side.asks?.slice(0, STATUS_BOOK_LEVELS), sourceAt: side.sourceAt, expiresAt: side.expiresAt,
    depthSourceAt: side.depthSourceAt, depthExpiresAt: side.depthExpiresAt };
  return { schemaVersion: 1, engine: "platform", execution: strategyStatus ? "strategy" : "observation",
    strategy_id: input.strategyId, status: input.status, mode: input.mode, started_at: input.startedAt,
    run_mode: input.recordOnly ? "record_only" : "live", signal_source: input.signalSource ?? null,
    cash_usd: state?.cashUsd ?? null, positions_count: state?.positions.length ?? null,
    positions: (state?.positions ?? []).map(({ tokenId, shares, costUsd }) => ({ tokenId, shares, costUsd })),
    orders_count: state?.orders.length ?? null,
    // A quarantined UNKNOWN is temporarily isolated; recovery can abandon it
    // locally after a complete account and trade read proves it is absent.
    // Do not present that uncertainty as an active venue order.
    active_orders: state ? countActiveOrders(state) : null,
    fills_count: state?.fills.length ?? null, risk: state?.risk ?? null,
    strategy_runtime: strategyStatus ? {
      schemaVersion: strategyStatus.schemaVersion, strategyId: strategyStatus.strategyId,
      instanceId: strategyStatus.instanceId, paused: strategyStatus.paused, savedRevision: strategyStatus.savedRevision,
      currentRound: strategyStatus.currentRound ? enrich(strategyStatus.currentRound) : null,
      // A round still settling: its identity (the ledger's market map) and the
      // coverage a settlement books against (tokens and shares held). The
      // console shows only the current round's order, config and quote.
      rounds: view.rounds.map(round => ({ assetId: round.assetId, marketId: round.marketId, roundId: round.roundId,
        name: round.name, startsAt: round.startsAt, endsAt: round.endsAt, status: round.status,
        attempted: round.attempted, upTokenId: round.upTokenId, downTokenId: round.downTokenId,
        upShares: roundOutcome(round, state).upShares, downShares: roundOutcome(round, state).downShares })),
    } : null,
    lead_feed_healthy: input.leadFeedHealthy,
    // The running feed's venues and lines (fixed at start; the saved config can differ).
    lead_venues: input.leadVenues, lead_relay: input.leadRelay, lead_direct: input.leadDirect ?? null, lead_lines: input.leadLines,
    markets: view.markets.map(market => ({ id: market.id, assetId: market.assetId, roundId: market.roundId,
      name: market.name, startsAt: market.startsAt, endsAt: market.endsAt,
      instruments: market.instruments.map(({ tokenId, outcome }) => ({ tokenId, outcome })) })),
    // The accepted paired snapshot, cloned by the platform API; the console's
    // book (GET /api/runtime/book) reads it and nothing else.
    snapshots: input.snapshots.filter(snapshot => quoted.has(snapshot.marketId ?? "")).map(snapshot => ({
      assetId: snapshot.assetId, marketId: snapshot.marketId, roundId: snapshot.roundId, sequence: snapshot.sequence,
      sourceAt: snapshot.sourceAt, expiresAt: snapshot.expiresAt, YES: levels(snapshot.YES), NO: levels(snapshot.NO) })),
  };
}

/** The market whose window holds `now`, the latest-starting if several. */
export function currentMarketAt(markets: MarketInfo[], now: number): MarketInfo | undefined {
  return markets.filter(market => market.startsAt <= now && now < market.endsAt)
    .sort((left, right) => right.startsAt - left.startsAt)[0];
}

/** Stdout repeats an unchanged status at most this often. */
export const STATUS_STDOUT_EVERY_MS = 60_000;

/** Print a platform_status line to stdout? The journal gets every one; stdout
 * only on a status or reason change and once a minute otherwise (2 s printing
 * was 42,851 lines, ~90 MB, in two days). The control plane reads the console
 * log only for the last stopped/failed line, so a terminal status always prints. */
export function statusStdoutDue(last: { status: string; reason: string | null; atMs: number } | undefined,
  status: string, reason: string | null, nowMs: number): boolean {
  if (!last || status === "stopped" || status === "failed") return true;
  return status !== last.status || reason !== last.reason || nowMs - last.atMs >= STATUS_STDOUT_EVERY_MS;
}

/** Should this settlement pass look at the market at all? Not before it ends,
 * and never again once this process saw it terminal or confirmed: a confirmed
 * market re-settled every 15 s answered from its record, but each answer ran a
 * full account recovery whose account_recovery_started reset the strategy's
 * quote baselines, 160 times in one live run (BUGS P2-23). */
export function settlementPassWants(market: { id: string; endsAt: number }, now: number,
  done: { has(marketId: string): boolean }): boolean {
  return market.endsAt <= now && !done.has(market.id);
}

/** An error message safe for the journal and the console: bounded, and never a
 * secret. Anything mentioning a credential, or carrying a 64-hex string that
 * could be a private key, is replaced. Undefined when there is no message. */
export function safeErrorMessage(message: string | undefined): string | undefined {
  const value = String(message ?? "").slice(0, 500);
  if (!value) return undefined;
  if (/secret|(?:api|auth|access|bearer|refresh|session)[ _-]?token|passphrase|password|private[ _-]?key|api[ _-]?key|mnemonic|diagnostic stdout/i.test(value)) {
    return "sensitive provider error";
  }
  return value.replace(/(0x)?[0-9a-fA-F]{64}/g, "<redacted-64hex>");
}

/** How long an ended round stays in the state file after it is fully done. A
 * late venue frame for a trade arrives within seconds; an hour is ample. */
export const SETTLED_HISTORY_KEEP_SEC = 3_600;

/** Delete rounds that are completely finished from the persisted state (BUGS
 * P0-3, the state half). Every round, market, order and fill used to stay in
 * the state file forever: 28 rounds and 100 KB after one day, restored and
 * re-validated on every start. A round is deleted only when nothing about it
 * can still matter: ended over an hour ago, no live or unreconciled order, no
 * unsettled fill, no position, and, if it traded, a confirmed settlement.
 * History lives in the journals and the ledger, not here. */
export function pruneSettledHistory(state: CoreState, settlementRecords: Record<string, unknown>, now: number,
  keepSec = SETTLED_HISTORY_KEEP_SEC): { state: CoreState; settlementRecords: Record<string, unknown> } {
  const confirmed = new Set(Object.values(settlementRecords).flatMap(raw => {
    const record = raw as { status?: unknown; assetId?: unknown; marketId?: unknown; roundId?: unknown };
    return record?.status === "confirmed" ? [JSON.stringify([record.assetId, record.marketId, record.roundId])] : [];
  }));
  const strategy = state.strategyStates?.[STRATEGY_ID] as BinanceLeadState | undefined;
  const liveStatuses = ["CREATED", "SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"];
  const dead = new Set<string>();
  for (const market of state.markets ?? []) {
    if (market.endsAt > now - keepSec) continue;
    const tokens = new Set(market.instruments.map(instrument => instrument.tokenId));
    const round = strategy?.rounds.find(item => item.marketId === market.id);
    if (round?.stages.some(stage => liveStatuses.includes(stage.status))) continue;
    if (state.orders.some(order => tokens.has(order.tokenId)
      && (liveStatuses.includes(order.status) || order.reconciliationPending))) continue;
    if (state.fills.some(fill => tokens.has(fill.tokenId) && fill.status && !["CONFIRMED", "FAILED"].includes(fill.status))) continue;
    if (state.positions.some(position => tokens.has(position.tokenId) && position.shares > 0)) continue;
    const traded = state.fills.some(fill => tokens.has(fill.tokenId) && fill.status !== "FAILED")
      || round?.stages.some(stage => stage.filledShares > 0) === true;
    if (traded && !confirmed.has(JSON.stringify([market.assetId ?? "btc", market.id, market.roundId]))) continue;
    dead.add(market.id);
  }
  const deadMarkets = (state.markets ?? []).filter(market => dead.has(market.id));
  const deadTokens = new Set(deadMarkets.flatMap(market => market.instruments.map(instrument => instrument.tokenId)));
  // A confirmed record lives exactly as long as its round: deleted for a round
  // the engine kept, it would be settled again on the next start; kept for a
  // round the state no longer has, nothing can ever read it.
  const keptKeys = new Set((state.markets ?? []).filter(market => !dead.has(market.id))
    .map(market => JSON.stringify([market.assetId ?? "btc", market.id, market.roundId])));
  const keptRecords = Object.fromEntries(Object.entries(settlementRecords).filter(([key, raw]) =>
    (raw as { status?: unknown })?.status !== "confirmed" || keptKeys.has(key)));
  if (dead.size === 0) return { state, settlementRecords: keptRecords };
  // A retired strategy's key (btc-reversal in an older state file) is left as
  // it is, never read: its markets above were judged by the account's own
  // orders, fills, positions and settlement records.
  return { settlementRecords: keptRecords, state: {
    ...state,
    markets: (state.markets ?? []).filter(market => !dead.has(market.id)),
    orders: state.orders.filter(order => !deadTokens.has(order.tokenId)),
    fills: state.fills.filter(fill => !deadTokens.has(fill.tokenId)),
    strategyStates: strategy ? { ...state.strategyStates,
      [STRATEGY_ID]: { ...strategy, rounds: strategy.rounds.filter(round => !dead.has(round.marketId)) } }
      : state.strategyStates,
  } };
}

/** Does this closed market count toward --max-rounds? Only a round that began at
 * or after the run started can have been traded: the strategy admits a round only
 * when it is discovered before it starts (binance-lead discover: now <= startsAt),
 * parks the round already running at startup as waiting_next_round, and old
 * markets restored for settlement recovery ended before the run (BUGS P1-9). */
export function countsTowardRoundLimit(market: Pick<MarketInfo, "startsAt">, runStartedAtSec: number,
  strategyParked?: boolean): boolean {
  // The strategy's own verdict wins when known: a round it parked as
  // waiting_next_round was never tradeable, even if it started a moment after
  // the process did (its boundary passed before discovery finished).
  if (strategyParked === true) return false;
  return market.startsAt >= runStartedAtSec;
}

/** Identify ended traded rounds that still need the idempotent settlement adapter. */
export function settlementRecoveryCandidates(
  strategyState: unknown,
  settlementState: unknown,
  now: number,
): SettlementRecoveryCandidate[] {
  const candidates = new Map<string, SettlementRecoveryCandidate>();
  const add = (candidate: SettlementRecoveryCandidate) => {
    if (!candidate.marketId || !/^\d+$/.test(candidate.roundId)
      || !Number.isSafeInteger(Number(candidate.roundId))
      || Number(candidate.roundId) % MARKET_WINDOW_SEC !== 0
      || now < Number(candidate.roundId) + MARKET_WINDOW_SEC
      || candidate.tokenIds.length !== 2 || new Set(candidate.tokenIds).size !== 2) return;
    candidates.set(JSON.stringify([candidate.assetId, candidate.marketId, candidate.roundId]), candidate);
  };
  const strategy = strategyState && typeof strategyState === "object"
    ? strategyState as { rounds?: unknown } : undefined;
  for (const rawRound of Array.isArray(strategy?.rounds) ? strategy!.rounds : []) {
    if (!rawRound || typeof rawRound !== "object") continue;
    const round = rawRound as { assetId?: unknown; marketId?: unknown; roundId?: unknown;
      upTokenId?: unknown; downTokenId?: unknown; stages?: unknown };
    if (typeof round.marketId !== "string" || typeof round.roundId !== "string"
      || typeof round.assetId !== "string" || typeof round.upTokenId !== "string"
      || typeof round.downTokenId !== "string" || !Array.isArray(round.stages)) continue;
    const traded = round.stages.some(stage => stage && typeof stage === "object"
      && (Number((stage as { filledShares?: unknown }).filledShares) > 0
        || ["PARTIAL", "FILLED"].includes(String((stage as { status?: unknown }).status))));
    if (!traded) continue;
    add({ assetId: round.assetId as AssetId, marketId: round.marketId, roundId: round.roundId,
      tokenIds: [round.upTokenId, round.downTokenId] });
  }
  const records = settlementState && typeof settlementState === "object"
    ? (settlementState as { records?: unknown }).records : undefined;
  const settlementRecords = records && typeof records === "object" ? Object.values(records) : [];
  const terminal = settlementRecords.flatMap(raw => {
    if (!raw || typeof raw !== "object") return [];
    const record = raw as { status?: unknown; assetId?: unknown; marketId?: unknown; roundId?: unknown; tokenIds?: unknown };
    if (!(record.status === "confirmed"
      && typeof record.marketId === "string" && Array.isArray(record.tokenIds))) return [];
    return [{ assetId: typeof record.assetId === "string" ? record.assetId : undefined,
      marketId: record.marketId, roundId: typeof record.roundId === "string" ? record.roundId : undefined,
      tokenIds: record.tokenIds.filter((token): token is string => typeof token === "string") }];
  });
  for (const raw of settlementRecords) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as { status?: unknown; assetId?: unknown; marketId?: unknown; roundId?: unknown; tokenIds?: unknown };
    if (record.status !== "prepared" && record.status !== "submitted") continue;
    if (typeof record.marketId !== "string" || !Array.isArray(record.tokenIds)) continue;
    const tokenIds = record.tokenIds.filter((token): token is string => typeof token === "string");
    if (tokenIds.length !== record.tokenIds.length) continue;
    const roundId = typeof record.roundId === "string" ? record.roundId : undefined;
    const assetId = typeof record.assetId === "string" ? record.assetId : "btc";
    const candidateRound = roundId ?? [...candidates.values()].find(candidate => candidate.marketId === record.marketId
      && candidate.assetId === assetId
      && candidate.tokenIds.every(token => tokenIds.includes(token)))?.roundId;
    if (!candidateRound) continue;
    add({ assetId: assetId as AssetId, marketId: record.marketId, roundId: candidateRound,
      tokenIds });
  }
  return [...candidates.values()].filter(candidate => !terminal.some(record =>
    record.marketId === candidate.marketId
    && (record.assetId === undefined || record.assetId === candidate.assetId)
    && (record.roundId === undefined || record.roundId === candidate.roundId)
    && record.tokenIds.length === candidate.tokenIds.length
    && record.tokenIds.every(token => candidate.tokenIds.includes(token))));
}

const TERMINAL_SETTLEMENT_REASONS = new Set([
  "settlement_asset_identity_missing", "settlement_round_identity_missing", "settlement_invalid_token_id",
  "settlement_asset_identity_changed", "settlement_round_identity_changed", "settlement_token_identity_changed",
  "settlement_market_identity_changed", "settlement_market_token_mismatch_or_unsupported_protocol",
  "settlement_transaction_reverted", "settlement_receipt_balance_or_payout_mismatch",
  // settlement_invalid_payout_vector is not here (2026-11-28): a half-read
  // vector is now pending, and a malformed one is better retried than dropped.
  "neg_risk_redemption_not_supported_by_this_sender",
]);

/** Distinguish durable failure/identity errors from market data that can appear later. */
export function isTerminalSettlementResult(result: Pick<SettlementResult, "state" | "reason" | "transactionId">): boolean {
  if (result.state !== "unsupported") return false;
  const reason = result.reason ?? "";
  return result.transactionId !== undefined || TERMINAL_SETTLEMENT_REASONS.has(reason)
    || reason === "settlement_failed" || reason.startsWith("settlement_relayer_");
}

export function settlementFailureCode(reason: string | undefined): string {
  return reason && /^[a-z0-9_.-]{1,120}$/i.test(reason) ? reason : "settlement_terminal_failure";
}

/**
 * Bound a cleanup operation without losing its eventual rejection. The
 * underlying request still has its own venue/network timeout, but shutdown
 * must continue once this stage's deadline is reached.
 */
export function waitForShutdownStage<T>(operation: Promise<T> | undefined, timeoutMs: number, label: string): Promise<T | undefined> {
  if (!operation) return Promise.resolve(undefined);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new Error(`${label}_timeout`));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(`${label}_timeout`));
    }, timeoutMs);
    operation.then(
      value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); },
      error => { if (settled) return; settled = true; clearTimeout(timer); reject(error); },
    );
  });
}

function isShutdownTimeout(error: unknown, label: string): boolean {
  return error instanceof Error && error.message === `${label}_timeout`;
}

export interface PlatformCliOptions {
  mode: TradingMode;
  /** --record-only (user 2026-12-05): a live connection that places no order,
   * signs nothing ahead and settles nothing. Fixed for the run. */
  recordOnly: boolean;
  limits: HardLimits;
  durationSec: number;
  /** Stop after this many rounds have closed. 0 disables. Preferred over
   * durationSec: rounds are 5 minutes wide, so a minute count can cut off mid
   * round and abandon a position it just opened. */
  maxRounds: number;
  timerMs: number;
  statusSec: number;
  stateFile: string;
  journalFile?: string;
  stopFile?: string;
  controlFile?: string;
  marketsFile?: string;
  expectedMarketIdentity?: { marketId: string; roundId: string };
  strategy?: typeof STRATEGY_ID;
  strategyConfigFile?: string;
  assetId: AssetId;
}

class CliInputError extends Error {}
const SUPPORTED_ASSETS = new Set<AssetId>(["btc", "eth", "sol", "xrp", "doge", "hype", "bnb"]);
const parseAsset = (value: unknown): AssetId => {
  const asset = String(value ?? "btc").trim().toLowerCase();
  if (!SUPPORTED_ASSETS.has(asset as AssetId)) throw new CliInputError(`unsupported --asset ${asset}; choose one of ${[...SUPPORTED_ASSETS].join(", ")}`);
  return asset as AssetId;
};
const positive = (value: unknown, flag: string): number => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new CliInputError(`${flag} must be a finite positive number`);
  return number;
};

export function parsePlatformOptions(argv: string[]): PlatformCliOptions | undefined {
  const command = new Command()
    .name("trading-platform")
    .description("Live Polymarket five-minute Binance-lead trading service")
    .exitOverride()
    .option("--live", "Use authenticated REAL trading services; required and never enabled by environment variables")
    .option("--strategy <name>", `Built-in strategy: ${STRATEGY_ID}`)
    .option("--strategy-config <path>", "Persisted strategy configuration JSON")
    .option("--asset <symbol>", "Selected market asset: btc, eth or sol", "btc")
    .option("--markets <path>", "JSON MarketInfo[] file; defaults to current selected-asset binary market discovery")
    .option("--expected-market-id <id>", "Require the initially discovered market id to match the start request")
    .option("--expected-round-id <round>", "Require the initially discovered round id to match the start request")
    .option("--capital-usd <number>", "Optional capital ceiling; live always respects actual available funds")
    .option("--daily-loss-usd <number>", "Optional daily loss stop; omitted disables this stop")
    .option("--order-usd <number>", "Maximum order notional (defaults to capital ceiling)")
    .option("--max-open-orders <number>", "Shared active-order count ceiling", "100")
    .option("--duration-sec <number>", "Stop after this many seconds; 0 runs until an operator signal", "300")
    .option("--max-rounds <number>", "Stop once this many rounds have closed; 0 disables", "0")
    .option("--timer-ms <number>", "Strategy timer event interval; feed events remain immediate", "1000")
    .option("--status-sec <number>", "JSON status output interval", "30")
    .option("--state-file <path>", "Durable state and exclusive lock file")
    .option("--journal-file <path>", "Append pure JSONL platform status and execution events")
    .option("--stop-file <path>", "Stop normally when this controller-owned file exists")
    .option("--control-file <path>", "Controller JSON containing paused true or false")
    .option("--record-only", "Record-only run: every rule judges every signal, no order is placed, nothing is signed or settled");
  try { command.parse(argv, { from: "user" }); }
  catch (error) {
    if (error instanceof CommanderError && error.code === "commander.helpDisplayed") return undefined;
    throw error;
  }
  const raw = command.opts();
  const mode: TradingMode = "live";
  const assetId = parseAsset(raw.asset);
  if (raw.strategy && raw.strategy !== STRATEGY_ID) throw new CliInputError(`unknown built-in strategy; the only one is ${STRATEGY_ID}`);
  if (!!raw.strategy !== !!raw.strategyConfig) throw new CliInputError("--strategy requires --strategy-config and vice versa");
  if (!!raw.expectedMarketId !== !!raw.expectedRoundId) {
    throw new CliInputError("--expected-market-id and --expected-round-id must be provided together");
  }
  const expectedMarketIdentity = raw.expectedMarketId ? {
    marketId: String(raw.expectedMarketId).trim(),
    roundId: String(raw.expectedRoundId).trim(),
  } : undefined;
  if (expectedMarketIdentity && (!expectedMarketIdentity.marketId
    || !/^\d+$/.test(expectedMarketIdentity.roundId)
    || !Number.isSafeInteger(Number(expectedMarketIdentity.roundId))
    || Number(expectedMarketIdentity.roundId) % MARKET_WINDOW_SEC !== 0)) {
    throw new CliInputError("expected market identity must contain a market id and aligned five-minute round id");
  }
  const capitalUsd = positive(raw.capitalUsd ?? Number.MAX_SAFE_INTEGER, "--capital-usd");
  const dailyLossUsd = raw.dailyLossUsd == null ? null : positive(raw.dailyLossUsd, "--daily-loss-usd");
  const maxOrderUsd = positive(raw.orderUsd ?? capitalUsd, "--order-usd");
  const maxOpenOrders = positive(raw.maxOpenOrders, "--max-open-orders");
  if (!Number.isSafeInteger(maxOpenOrders)) throw new CliInputError("--max-open-orders must be a positive safe integer");
  if (maxOrderUsd > capitalUsd) throw new CliInputError("--order-usd must not exceed --capital-usd");
  const durationSec = Number(raw.durationSec);
  if (!Number.isFinite(durationSec) || durationSec < 0) throw new CliInputError("--duration-sec must be a finite nonnegative number");
  const maxRounds = raw.maxRounds === undefined ? 0 : Number(raw.maxRounds);
  if (!Number.isInteger(maxRounds) || maxRounds < 0) throw new CliInputError("--max-rounds must be a nonnegative integer");
  const timerMs = positive(raw.timerMs, "--timer-ms");
  const statusSec = positive(raw.statusSec, "--status-sec");
  if (durationSec * 1000 > 2_147_483_647 || timerMs > 2_147_483_647 || statusSec * 1000 > 2_147_483_647) {
    throw new CliInputError("timer intervals must fit the Node.js timer range (2147483647 ms)");
  }
  const stateFile = resolve(raw.stateFile ?? `results/platform/${mode}-state.json`);
  const journalFile = raw.journalFile ? resolve(raw.journalFile) : undefined;
  const stopFile = raw.stopFile ? resolve(raw.stopFile) : undefined;
  const controlFile = raw.controlFile ? resolve(raw.controlFile) : undefined;
  const pathKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  if (journalFile && [stateFile, `${stateFile}.lock`, `${stateFile}.next`].some(path => pathKey(path) === pathKey(journalFile))) {
    throw new CliInputError("--journal-file must be separate from state and recovery files");
  }
  if (stopFile && [stateFile, `${stateFile}.lock`, `${stateFile}.next`, journalFile]
    .some(path => path !== undefined && pathKey(path) === pathKey(stopFile))) {
    throw new CliInputError("--stop-file must be separate from state, recovery and journal files");
  }
  if (controlFile && [stateFile, `${stateFile}.lock`, `${stateFile}.next`, journalFile, stopFile]
    .some(path => path !== undefined && pathKey(path) === pathKey(controlFile))) {
    throw new CliInputError("--control-file must be separate from state, recovery, stop and journal files");
  }
  const strategyConfigFile = raw.strategyConfig ? resolve(raw.strategyConfig) : undefined;
  if (strategyConfigFile && [stateFile, `${stateFile}.lock`, `${stateFile}.next`, `${stateFile}.settlements.json`, journalFile, stopFile, controlFile]
    .some(path => path !== undefined && pathKey(path) === pathKey(strategyConfigFile))) {
    throw new CliInputError("--strategy-config must be separate from execution state and control files");
  }
  if (raw.live !== true) throw new CliInputError("--live is required; simulated platform execution has been removed");
  return { mode, recordOnly: raw.recordOnly === true, limits: { capitalUsd, dailyLossUsd, maxOrderUsd, maxOpenOrders }, durationSec, maxRounds, timerMs,
    statusSec, stateFile, journalFile, stopFile, controlFile, strategy: raw.strategy,
    strategyConfigFile,
    marketsFile: raw.markets ? resolve(raw.markets) : undefined,
    expectedMarketIdentity, assetId };
}

/** Compare the request selector against authoritative discovery before connecting the live platform. */
export function assertInitialMarketIdentity(
  market: Pick<MarketInfo, "id" | "roundId"> | undefined,
  expected: { marketId: string; roundId: string } | undefined,
): void {
  if (!expected) return;
  if (!market || market.id !== expected.marketId || market.roundId !== expected.roundId) {
    throw new CliInputError("initial discovered market does not match requested marketId and roundId");
  }
}

/** Check the start request against the market the engine discovered. In the
 * current round's last minutes the console offers only the NEXT round (the
 * current one's book goes one-sided, BUGS P2-5), so a start there always
 * failed (BUGS P1-10). The next round is accepted when the venue confirms its
 * identity; the engine parks the running round and trades from that one. */
export async function checkInitialMarket(
  current: Pick<MarketInfo, "id" | "roundId" | "endsAt"> | undefined,
  expected: { marketId: string; roundId: string } | undefined,
  discoverAt?: (at: number) => Promise<Pick<MarketInfo, "id" | "roundId"> | undefined>,
): Promise<void> {
  if (expected && current && discoverAt && expected.roundId === String(Number(current.roundId) + MARKET_WINDOW_SEC)) {
    assertInitialMarketIdentity(await discoverAt(current.endsAt), expected);
    return;
  }
  assertInitialMarketIdentity(current, expected);
}

/** Validate file input before any market, wallet or gateway connection. */
export function validateMarkets(input: unknown, selectedAsset: AssetId = "btc"): MarketInfo[] {
  if (!Array.isArray(input) || input.length === 0) throw new CliInputError("market list must be a nonempty MarketInfo[]");
  const marketIds = new Set<string>(), tokenIds = new Set<string>();
  const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
  const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  for (const candidate of input) {
    const market = candidate && typeof candidate === "object" ? candidate as MarketInfo & { asset?: unknown } : undefined;
    const marketAsset = typeof market?.assetId === "string" ? market.assetId.toLowerCase()
      : typeof market?.asset === "string" ? market.asset.toLowerCase() : selectedAsset;
    if (!market || !nonempty(market.id) || marketIds.has(market.id) || !nonempty(market.name)
      || !new RegExp(`^${selectedAsset}-updown-5m(?:-|$)`, "i").test(market.name)
      || marketAsset !== selectedAsset
      || !nonempty(market.roundId) || !/^\d+$/.test(market.roundId) || market.roundId !== String(market.startsAt)
      || !number(market.startsAt) || !number(market.endsAt) || market.startsAt < 0
      || market.startsAt % MARKET_WINDOW_SEC !== 0 || market.endsAt - market.startsAt !== MARKET_WINDOW_SEC
      || !Array.isArray(market.instruments) || market.instruments.length !== 2) {
      throw new CliInputError(`each market must be a ${selectedAsset.toUpperCase()} five-minute market with unique identity, aligned timestamps and two instruments`);
    }
    marketIds.add(market.id);
    for (const instrument of market.instruments) {
      if (!instrument || !nonempty(instrument.tokenId) || tokenIds.has(instrument.tokenId)
        || instrument.marketId !== market.id || !nonempty(instrument.outcome)
        || !number(instrument.tickSize) || instrument.tickSize <= 0 || instrument.tickSize >= 1
        || !number(instrument.minOrderSize) || instrument.minOrderSize <= 0) {
        throw new CliInputError("each instrument needs a unique token, matching marketId, outcome and valid venue rules");
      }
      tokenIds.add(instrument.tokenId);
    }
  }
  return structuredClone(input).map(market => ({ ...market as MarketInfo, assetId: selectedAsset }));
}

export function journalMarketIdentity(market: MarketInfo | undefined, tokenId?: string): {
  asset_id: AssetId | null; market_id: string | null; round_id: string | null; market_slug: string | null; side: string | null;
} {
  return { asset_id: market?.assetId ?? null, market_id: market?.id ?? null, round_id: market?.roundId ?? null,
    market_slug: market?.name ?? null, side: tokenId ? market?.instruments.find(instrument => instrument.tokenId === tokenId)?.outcome ?? null : null };
}

export function journalAssetId(event: Extract<TradingEvent, { kind: "order" | "fill" | "settlement" }>, fallback?: AssetId | null): AssetId | null {
  if (event.kind === "order") return event.assetId ?? event.order.assetId ?? fallback ?? null;
  if (event.kind === "fill") return event.assetId ?? event.fill.assetId ?? fallback ?? null;
  return event.result.assetId ?? fallback ?? null;
}

function readMarkets(path: string, selectedAsset: AssetId): MarketInfo[] {
  let input: unknown;
  try { input = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new CliInputError("--markets must refer to a readable JSON file"); }
  return validateMarkets(input, selectedAsset);
}

export interface StrategyConfigFile {
  config: BinanceLeadConfig;
  dailyLossUsd: number | null;
  savedRevision: string;
}

/** Strategy revisions may tighten a run's operator ceilings, but never raise them. */
export function resolveStrategyLimits(operator: Readonly<HardLimits>,
  config: Pick<BinanceLeadConfig, "totalBudgetUsd" | "dailyLossUsd" | "ratchetStepUsd" | "ratchetLiftUsd">): HardLimits {
  const capitalUsd = Math.min(operator.capitalUsd, config.totalBudgetUsd ?? Number.MAX_SAFE_INTEGER);
  const configuredLoss = config.dailyLossUsd ?? null;
  const dailyLossUsd = operator.dailyLossUsd == null ? configuredLoss
    : configuredLoss == null ? operator.dailyLossUsd : Math.min(operator.dailyLossUsd, configuredLoss);
  // The profit ratchet is the config's own (no operator ceiling): it only tightens the stop.
  return { ...operator, capitalUsd, maxOrderUsd: Math.min(operator.maxOrderUsd, capitalUsd), dailyLossUsd,
    ratchetStepUsd: config.ratchetStepUsd ?? null, ratchetLiftUsd: config.ratchetLiftUsd ?? null };
}

/** The control plane's saved strategy file. Its config also carries the run
 * settings durationMinutes/maxRounds/mode, which reach the engine as flags. */
export function readStrategyConfig(path: string): StrategyConfigFile {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new CliInputError("--strategy-config must refer to a readable JSON file"); }
  if (!raw || raw.strategyId !== STRATEGY_ID || !raw.config || typeof raw.config !== "object") {
    throw new CliInputError(`strategy configuration needs strategyId ${STRATEGY_ID} and config`);
  }
  const { durationMinutes: _duration, maxRounds: _rounds, mode: _mode, ...input } = raw.config as Record<string, unknown>;
  input.revision = String(input.revision ?? raw.savedRevision ?? "1");
  for (const key of ["roundBudgetUsd", "totalBudgetUsd"]) if (input[key] == null) delete input[key];
  const dailyLossUsd = input.dailyLossUsd == null ? null : positive(input.dailyLossUsd, "dailyLossUsd");
  let config: BinanceLeadConfig;
  try { config = normalizeBinanceLeadConfig(input as Partial<BinanceLeadConfig>, { legacy: true }); }
  catch (error) { throw new CliInputError(`invalid strategy configuration: ${error instanceof Error ? error.message : "rejected"}`); }
  return { config, dailyLossUsd, savedRevision: String(raw.savedRevision ?? input.revision) };
}

/** The Tokyo relay listener from the environment: PM_RELAY_KEY_FILE (hex or
 * raw key, read once; never logged), PM_RELAY_PORT (default 47001, UDP and
 * TCP), PM_RELAY_BIND (default 0.0.0.0), PM_RELAY_ALLOW_IP (only this source,
 * optional). No key file = no relay line. */
export function relayListenerFromEnv(env: NodeJS.ProcessEnv = process.env): RelayListenerOptions | undefined {
  const keyFile = env.PM_RELAY_KEY_FILE?.trim();
  if (!keyFile) return undefined;
  let key: RelayListenerOptions["key"];
  try { key = readRelayKey(keyFile); }
  catch { throw new CliInputError("PM_RELAY_KEY_FILE must name a readable relay key file (hex, at least 16 bytes)"); }
  const port = env.PM_RELAY_PORT?.trim() ? Number(env.PM_RELAY_PORT) : 47001;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliInputError("PM_RELAY_PORT must be a port number");
  const allowedIp = env.PM_RELAY_ALLOW_IP?.trim();
  return { port, key, ...(env.PM_RELAY_BIND?.trim() ? { host: env.PM_RELAY_BIND.trim() } : {}),
    ...(allowedIp ? { allowedIp } : {}) };
}

/** The lead trades for the run (chosen once, at start; a hot reload that
 * changes the venues or the relay acts on the next run): one detector per
 * venue, each venue on its direct lines and, when given, the relay line.
 * `direct` = the venues given a direct line: directVenues, but only while the
 * relay line runs (without it every venue keeps its direct line). */
export function leadFeedFor(config: Pick<BinanceLeadConfig, "leadVenues" | "tokyoRelay">
  & Partial<Pick<BinanceLeadConfig, "directVenues" | "signalSource" | "flowLiveWindowMs" | "flowLiveNetBtc">>,
  params: LeadSignalParams, assetId: AssetId, relay: RelayListenerOptions | undefined) {
  const detectors: Partial<Record<LeadVenue, LeadSignalDetector>> = {};
  for (const venue of config.leadVenues) detectors[venue] = new LeadSignalDetector(params);
  const products = leadPerpProducts(assetId);
  const relayLine = config.tokyoRelay ? relay : undefined;
  const chosen = config.directVenues;
  const direct = relayLine && chosen ? config.leadVenues.filter(venue => chosen.includes(venue)) : [...config.leadVenues];
  // signalSource "flow" (2026-12-07): the live flow detector over the four
  // feeds. Binance spot and two of the perps arrive only by the Tokyo relay, so
  // a flow run without it is refused at start rather than left trading on Bybit
  // alone. Binance spot is a fourth feed for the flow sum only: never a 2 bp
  // detector (LEAD_SIGNAL_VENUES) and no direct line.
  const flowLive = config.signalSource === "flow";
  if (flowLive && !relayLine) throw new CliInputError("signalSource flow needs the Tokyo relay (tokyoRelay and PM_RELAY_KEY_FILE)");
  const flow = flowLive ? new FlowSignalDetector({ windowMs: config.flowLiveWindowMs ?? 500, minNetBtc: config.flowLiveNetBtc ?? 40 }) : undefined;
  const flowOnly: LeadVenue[] = flowLive ? ["binance-spot"] : [];
  return { detectors, products, relay: relayLine !== undefined, direct, flowOnly, flowLive,
    ...leadSignalFeed(detectors, { venues: config.leadVenues, directVenues: direct, products, flowOnlyVenues: flowOnly,
      ...(relayLine ? { relay: relayLine } : {}) }, flow) };
}

export const leadSignalParams = (config: Pick<BinanceLeadConfig, "windowMs" | "thresholdBp" | "fromSec" | "toSec">): LeadSignalParams =>
  ({ windowMs: config.windowMs, thresholdBp: config.thresholdBp, fromSec: config.fromSec, toSec: config.toSec });

/** One journal line per lead signal: the signal, the round it fell in, and what
 * the strategy did with it (the order it placed, or the round's reason for not
 * placing), so a live run can be lined up against a replay of the same trades.
 * `round` is read after the strategy handled the signal; `note` is the
 * strategy's reason for a declined retry signal (signalNote), which the round's
 * reason does not carry. */
/** fairMode v1's numbers on a lead_signal / lead_order line. A line v1 did
 * not price (every line of a fairMode off run) carries none of these keys, so
 * an off run writes exactly what it wrote before v1. */
export const v1Fields = (v1: Readonly<LeadV1Eval> | undefined) => ({ v1_p: v1?.p ?? null, v1_f: v1?.f ?? null,
  v1_edge: v1?.edge ?? null, v1_edge_up: v1?.edgeUp ?? null, v1_edge_down: v1?.edgeDown ?? null, v1_side: v1?.side ?? null,
  v1_b: v1?.b ?? null, v1_target: v1?.target ?? null, v1_mid: v1?.mid ?? null, v1_d_now: v1?.dNow ?? null,
  v1_same: v1 ? v1.same : null });

export function leadJournalFields(event: Extract<TradingEvent, { kind: "lead" }>,
  round: Pick<LeadRound, "marketId" | "roundId" | "status" | "reason" | "stages"> | undefined,
  stopping: boolean, note?: string,
  /** Record-only: the order this signal would have placed (shadowBuy). */
  shadow?: Readonly<LeadShadowBuy>, recordOnly = false,
  /** fairMode v1: this signal's v1 numbers (BinanceLeadStrategy.v1Eval). */
  v1?: Readonly<LeadV1Eval>): Record<string, unknown> {
  // (source, venue, tradeId) is a signal: one trade can complete a 2 bp and a flow signal.
  const source = event.source ?? "2bp";
  const placed = round?.stages.find(stage => stage.signal.tradeId === event.tradeId && stage.signal.venue === event.venue
    && (stage.signal.source ?? "2bp") === source);
  const would = !stopping && !placed && round ? shadow : undefined;
  return { asset_id: event.assetId, direction: event.direction, price: event.price, ref_price: event.refPrice,
    move_bp: event.moveBp, open_price: event.openPrice ?? null, open_mean60: event.openMean60 ?? null,
    signals300: event.signals300 ?? null, vol300_bp: event.vol300Bp ?? null,
    venue: event.venue, line: event.line, relay_recv_ms: event.relayRecvMs ?? null,
    trade_id: event.tradeId, trade_time_ms: event.tradeTimeMs,
    received_at: event.receivedAtUnix, received_at_mono_ms: event.receivedAtMonoMs,
    market_id: round?.marketId ?? null, round_id: round?.roundId ?? null, round_status: round?.status ?? null,
    outcome: stopping ? "stopping" : placed ? "order_submitted" : would ? "would_order" : round ? "skipped" : "no_round",
    reason: stopping ? "停机中，不处理信号" : placed || would ? round?.reason ?? null : note ?? round?.reason ?? null, attempted: (round?.stages.length ?? 0) > 0,
    client_order_id: placed?.clientOrderId ?? null, token_id: placed?.tokenId ?? would?.tokenId ?? null,
    limit_price: placed?.price ?? would?.price ?? null, ask_at_signal: placed?.askAtSignal ?? would?.askAtSignal ?? null,
    shares: placed?.shares ?? would?.shares ?? null,
    run_mode: recordOnly ? "record_only" : "live", would_order_nth: would?.nth ?? null,
    fair: would?.fair ?? null, edge: would?.edge ?? null,
    signal_source: source, net_btc: event.netBtc ?? null, flow_trades: event.flowTrades ?? null, spot_price: event.spotPrice ?? null,
    ...((placed?.v1 ?? v1) ? v1Fields(placed?.v1 ?? v1) : {}) };
}

/** The CLI's own record-only guard (user 2026-12-05), between the strategy and
 * the core: a submit or replace that reaches here in a record-only run is
 * dropped before any cash is reserved; cancels pass. `dropped` names what was
 * stopped: with the strategy's own guard working it is always empty. */
export function suppressOrderActions(actions: readonly StrategyAction[], recordOnly: boolean):
  { kept: readonly StrategyAction[]; dropped: string[] } {
  if (!recordOnly) return { kept: actions, dropped: [] };
  const dropped = actions.filter(action => action.kind === "submit" || action.kind === "replace")
    .map(action => action.kind === "submit" || action.kind === "replace" ? action.order.clientOrderId : "");
  return { kept: dropped.length ? actions.filter(action => action.kind === "cancel") : actions, dropped };
}

const msOf = (seconds: number | undefined) => seconds === undefined || !Number.isFinite(seconds) ? null : seconds * 1000;
const diffMs = (later: number | null, earlier: number | null) => later === null || earlier === null ? null : later - earlier;

/** One journal line per lead order (`lead_order`), for the console: which
 * venue/line signalled, the stage times, and for a miss how late we were.
 * All *_ms are epoch milliseconds; the clock each comes from:
 * - trade_time_ms: the venue's trade time (venue clock);
 * - relay_recv_ms: the Tokyo relay's receive time (relay clock);
 * - signal_recv_ms: our wall clock when the trade arrived (signal.receivedAtUnix);
 * - decision_ms: our wall clock at the strategy callback that placed the order (stage.createdAt);
 * - post_sent_ms: our wall clock when the CLOB POST started (order.postSentAt, client.ts);
 * - ack_ms: our wall clock when the core took the venue's HTTP reply, a
 *   rejection included (order.venueReplyAt, else httpAckAt; null without a reply);
 * - ask_gone_ms: our receive wall clock of the first book frame after the
 *   signal without our side's ask at or under the limit (stage.askGoneAtUnix);
 * - ask_gone_venue_ms: that frame's venue time for our side (venue clock).
 * t_signal_ms and t_total_ms span the venue clock and ours, so they include
 * the clock offset. late_by_ms only for an order short of its shares. */
export function leadOrderFields(round: Readonly<LeadRound> | undefined, stage: Readonly<LeadStage> | undefined,
  order: Readonly<OrderRecord> | undefined, fills: readonly TradeFill[]): Record<string, unknown> {
  const signal = stage?.signal;
  const config = round?.config;
  const open = signal && config ? (config.openLine === "mean60" ? signal.openMean60 : signal.openPrice) : undefined;
  const bandBp = signal && open !== undefined && open > 0 && signal.price > 0
    ? Math.log(signal.price / open) * 1e4 * (signal.direction === "UP" ? 1 : -1) : null;
  const filled = fills.filter(fill => fill.status !== "FAILED" && fill.shares > 0);
  const filledShares = filled.reduce((total, fill) => total + fill.shares, 0);
  const shares = order?.shares ?? stage?.shares ?? null;
  const orderFilled = order?.filledShares ?? stage?.filledShares ?? null;
  const tradeTimeMs = signal && signal.tradeTimeMs > 0 ? signal.tradeTimeMs : null;
  const signalRecvMs = signal && signal.receivedAtUnix > 0 && signal.tradeTimeMs > 0 ? signal.receivedAtUnix * 1000 : null;
  const decisionMs = msOf(stage?.createdAt);
  const postSentMs = msOf(order?.postSentAt);
  const ackMs = msOf(order?.venueReplyAt ?? order?.httpAckAt);
  const askGoneMs = msOf(stage?.askGoneAtUnix);
  // A retry after a miss (retryMax): its place among the round's retries.
  const retry = stage?.kind === "retry";
  // Every buy is a GTC: its shares bought at once (taker, after the taker
  // delay) and while it rested (maker).
  const sharesBy = (maker: boolean) => filled.filter(fill => fill.isMaker === maker).reduce((total, fill) => total + fill.shares, 0);
  // Shadow regime pause: would this round's signal have been skipped as wild.
  // The round's own line; a round frozen before the field existed uses the default.
  const regime = signal ? regimePause(signal, config?.regimePauseVolBp) : { pause: false, reason: null };
  return { stage: retry ? "retry" : "gtc", retry_n: retry && stage ? retryNumber(stage) : null, rest_mode: stage ? "gtc" : null,
    signals300: signal?.signals300 ?? null, vol300_bp: signal?.vol300Bp ?? null,
    regime_pause: signal && (Number.isFinite(signal.signals300) || Number.isFinite(signal.vol300Bp)) ? regime.pause : null,
    // The fair value and edge at the decision (minEdge gates on the edge, and
    // the flow comparison reads it). `edge_shares` and `edge_sizing` stay null:
    // size by edge was removed 2026-12-04, and older rows keep their values.
    fair: stage?.fair ?? null, edge: stage?.edge ?? null, edge_shares: stage?.edgeShares ?? null,
    edge_sizing: null,
    regime_reason: regime.reason,
    taker_shares: stage ? sharesBy(false) : null,
    maker_shares: stage ? sharesBy(true) : null,
    parent_client_order_id: retry && round ? round.stages[0]?.clientOrderId ?? null : null,
    client_order_id: order?.clientOrderId ?? stage?.clientOrderId ?? null, order_id: order?.orderId ?? stage?.orderId ?? null,
    market_id: order?.marketId ?? round?.marketId ?? null, round_id: order?.roundId ?? round?.roundId ?? null,
    round_start: round?.startsAt ?? null, direction: stage?.direction ?? null, token_id: order?.tokenId ?? stage?.tokenId ?? null,
    status: stage?.status === "ABANDONED" ? "ABANDONED" : order?.status ?? stage?.status ?? null,
    venue_status: order?.venueStatus ?? null, error: safeErrorMessage(order?.error ?? stage?.error) ?? null,
    venue: signal?.venue ?? null, line: signal?.line ?? null, relay_recv_ms: signal?.relayRecvMs ?? null,
    signal_source: signal ? signal.source ?? "2bp" : null, net_btc: signal?.netBtc ?? null, spot_price: signal?.spotPrice ?? null,
    trade_id: signal && signal.tradeTimeMs > 0 ? signal.tradeId : null, trade_time_ms: tradeTimeMs, signal_recv_ms: signalRecvMs,
    move_bp: signal && signal.tradeTimeMs > 0 ? signal.moveBp : null, signal_price: signal && signal.price > 0 ? signal.price : null,
    open_line: config?.openLine ?? null, open_value: open ?? null, band_bp: bandBp,
    sec_since_open: signal && round && signal.tradeTimeMs > 0 ? signal.receivedAtUnix - round.startsAt : null,
    ask_at_signal: stage?.askAtSignal ?? null, limit_price: order?.price ?? stage?.price ?? null, shares,
    filled_shares: orderFilled, avg_fill_price: filledShares > 0
      ? filled.reduce((total, fill) => total + fill.price * fill.shares, 0) / filledShares : null,
    fee_usd: filled.length ? filled.reduce((total, fill) => total + fill.feeUsd, 0) : null,
    decision_ms: decisionMs, post_sent_ms: postSentMs, ack_ms: ackMs,
    ask_gone_ms: askGoneMs, ask_gone_venue_ms: msOf(stage?.askGoneVenueAt),
    t_signal_ms: diffMs(signalRecvMs, tradeTimeMs), t_decide_ms: diffMs(decisionMs, signalRecvMs),
    t_post_ms: diffMs(postSentMs, decisionMs), t_ack_ms: diffMs(ackMs, postSentMs), t_total_ms: diffMs(ackMs, tradeTimeMs),
    ask_gone_after_trade_ms: diffMs(askGoneMs, tradeTimeMs),
    late_by_ms: shares !== null && orderFilled !== null && orderFilled < shares - 1e-8 ? diffMs(ackMs, askGoneMs) : null,
    // fairMode v1 rounds only (an off round's line is unchanged).
    ...(config?.fairMode === "v1" ? { fair_mode: "v1", ...v1Fields(stage?.v1) } : {}) };
}

/** One `lead_retry_shadow` line per round whose retries were off or used up
 * when a signal a further try would have taken came (retryMax; key
 * lead_retry_shadow:<marketId>), written at the round's end: that signal, the
 * side's ask then and the place it would have had. token_id is the side it
 * would have bought, so the console joins it with the round's winner. */
export function leadRetryShadowFields(round: Readonly<LeadRound>): Record<string, unknown> | undefined {
  const record = round.retryShadow;
  if (!record) return undefined;
  return { market_id: round.marketId, round_id: round.roundId, round_start: round.startsAt,
    first_direction: round.stages[0]?.direction ?? null, direction: record.direction,
    token_id: record.direction === "UP" ? round.upTokenId : round.downTokenId,
    at_ms: msOf(record.at), sec_since_open: record.at - round.startsAt, ask: record.ask, nth: record.nth,
    sent: false, skip: record.skip, retry_max: round.config.retryMax,
    // What a shadow retry is scored at: the ask + this premium, this many shares.
    limit_premium: round.config.limitPremium, config_shares: round.config.shares };
}
/** Writes each round's lead_retry_shadow once, when the round has ended; only
 * rounds still open when this run started (as the exit shadow log). */
export function createLeadRetryShadowLog(rounds: () => readonly Readonly<LeadRound>[],
  write: (fields: Record<string, unknown>, eventId: string) => void, startedAt: number) {
  const written = new Set<string>();
  return {
    observe(now: number): void {
      for (const round of rounds()) {
        if (written.has(round.marketId) || round.endsAt <= startedAt || now < round.endsAt) continue;
        written.add(round.marketId);
        const fields = leadRetryShadowFields(round);
        if (fields) write(fields, `lead_retry_shadow:${round.marketId}`);
      }
    },
  };
}
/** scheme live: one `lead_live_order` line per order (key lead_live_order:<clientOrderId>),
 * when it is final (or at once for a record-only paper order): the decision's
 * numbers, the size and price, the position before, the fill and the core's
 * latency fields. */
export function leadLiveOrderFields(round: Readonly<LiveRound> | undefined, order: Readonly<LiveOrder> | undefined,
  record: Readonly<OrderRecord> | undefined, fills: readonly TradeFill[]): Record<string, unknown> {
  const filled = fills.filter(fill => fill.status !== "FAILED" && fill.shares > 0);
  const shares = filled.reduce((t, f) => t + f.shares, 0);
  const avg = shares > 0 ? filled.reduce((t, f) => t + f.price * f.shares, 0) / shares : order?.avgPrice ?? null;
  const e = order?.eval;
  return { market_id: round?.marketId ?? record?.marketId ?? null, round_id: round?.roundId ?? null, round_start: round?.startsAt ?? null,
    client_order_id: order?.clientOrderId ?? record?.clientOrderId ?? null, order_id: record?.orderId ?? order?.orderId ?? null,
    n: order?.n ?? null, action: order?.action ?? null, direction: order?.side ?? null, token_id: order?.tokenId ?? null,
    status: order?.status === "PAPER" ? "PAPER" : record?.status ?? order?.status ?? null, error: safeErrorMessage(record?.error ?? order?.error) ?? null,
    limit_price: order?.price ?? null, shares: order?.shares ?? null, ask_at_decision: order?.askAtDecision ?? null,
    filled_shares: order?.status === "PAPER" ? order.filledShares : shares, avg_fill_price: avg,
    fee_usd: filled.reduce((t, f) => t + f.feeUsd, 0), taker_shares: filled.filter(f => !f.isMaker).reduce((t, f) => t + f.shares, 0),
    held_up: order?.heldUp ?? null, held_down: order?.heldDown ?? null,
    sec_since_open: e?.s ?? null, d_bp: e?.d ?? null, vol300_bp: e?.vol ?? null, p: e?.p ?? null, f: e?.f ?? null, mid: e?.mid ?? null,
    up_bid: e?.upBid ?? null, up_ask: e?.upAsk ?? null, down_bid: e?.downBid ?? null, down_ask: e?.downAsk ?? null,
    edge_up: e?.edgeUp ?? null, edge_down: e?.edgeDown ?? null, close_edge: e?.closeEdge ?? null,
    decision_ms: order ? msOf(order.createdAt) : null, post_sent_ms: msOf(record?.postSentAt),
    ack_ms: msOf(record?.httpAckAt ?? record?.venueReplyAt), ack_latency_ms: record?.ackLatencyMs ?? null,
    total_ack_latency_ms: record?.totalLatencyMs ?? null, trigger_to_post_latency_ms: record?.triggerToPostLatencyMs ?? null,
    venue_status: record?.venueStatus ?? null, run_mode: order?.status === "PAPER" ? "record_only" : "live" };
}
/** scheme live: one `lead_live_round` line per round at its end. */
export function leadLiveRoundFields(round: Readonly<LiveRound>): Record<string, unknown> {
  const filled = round.orders.filter(o => o.filledShares > 0);
  return { market_id: round.marketId, round_id: round.roundId, round_start: round.startsAt, ticks: round.ticks,
    max_edge: round.maxEdge > -1 ? round.maxEdge : null, orders: round.orders.length, filled: filled.length,
    opens: filled.filter(o => o.action === "open").length, closes: filled.filter(o => o.action === "close").length,
    flips: filled.filter(o => o.action === "flip").length, paper_up: round.paperUp, paper_down: round.paperDown,
    paper_cost: round.paperCost, reason: round.reason };
}
/** Writes each lead_live_order once its order is final (and each round's
 * lead_live_round once it ended), like createLeadOrderLog. */
export function createLeadLiveLog(strategy: Pick<LeadLiveStrategy, "orderFor" | "roundList">,
  write: (event: string, fields: Record<string, unknown>, eventId: string) => void, startedAt: number) {
  const pending = new Map<string, OrderRecord>();
  const fillsByOrder = new Map<string, Map<string, TradeFill>>();
  const written = new Set<string>();
  const roundsDone = new Set<string>();
  // Orders restored final from the saved state were written by the run that
  // made them (a restart wrote them again, labelled with this run's price source).
  for (const round of strategy.roundList()) {
    for (const order of round.orders) {
      if (order.createdAt < startedAt && (order.status === "PAPER" || order.status === "ABANDONED" || LEAD_ORDER_TERMINAL.has(order.status))) written.add(order.clientOrderId);
    }
  }
  const emit = (clientOrderId: string) => {
    const record = pending.get(clientOrderId);
    pending.delete(clientOrderId); written.add(clientOrderId);
    const fills = record?.orderId ? [...fillsByOrder.get(record.orderId)?.values() ?? []] : [];
    if (record?.orderId) fillsByOrder.delete(record.orderId);
    const hit = strategy.orderFor(clientOrderId);
    write("lead_live_order", leadLiveOrderFields(hit?.round, hit?.order, record, fills), `lead_live_order:${clientOrderId}`);
  };
  return {
    observe(event: TradingEvent, now: number): void {
      if (event.kind === "order") {
        if (event.order.strategyId === STRATEGY_ID && !written.has(event.order.clientOrderId)) pending.set(event.order.clientOrderId, event.order);
      } else if (event.kind === "fill") {
        // A fill can arrive before its order's record (a FAK's trades beat its
        // HTTP reply): keep it by order id; an order written or never ours is dropped below.
        const fill = event.fill;
        const fills = fillsByOrder.get(fill.orderId) ?? new Map<string, TradeFill>();
        fills.set(fill.tradeId, fill); fillsByOrder.set(fill.orderId, fills);
      }
      // Fills of orders no round of ours can still write are let go (bounded memory).
      if (fillsByOrder.size > 200) {
        const live = new Set([...pending.values()].map(order => order.orderId));
        for (const id of [...fillsByOrder.keys()]) if (!live.has(id)) fillsByOrder.delete(id);
      }
      for (const round of strategy.roundList()) {
        for (const order of round.orders) {
          if (written.has(order.clientOrderId)) continue;
          if (order.status === "PAPER" || order.status === "ABANDONED") { emit(order.clientOrderId); continue; }
          if (order.status === "REJECTED" && !pending.has(order.clientOrderId)) emit(order.clientOrderId);
        }
        if (!roundsDone.has(round.marketId) && round.endsAt > startedAt && now >= round.endsAt) {
          roundsDone.add(round.marketId);
          write("lead_live_round", leadLiveRoundFields(round), `lead_live_round:${round.marketId}`);
        }
      }
      for (const [clientOrderId, order] of pending) {
        const hit = strategy.orderFor(clientOrderId);
        const submitDone = order.status === "REJECTED" || order.httpAckAt !== undefined || order.totalLatencyMs !== undefined;
        if ((LEAD_ORDER_TERMINAL.has(order.status) && submitDone) || (hit && now >= hit.round.endsAt + 5)) emit(clientOrderId);
      }
    },
    flush(): void {
      for (const clientOrderId of [...pending.keys()]) emit(clientOrderId);
      // A round this run traded in that had not ended at shutdown: its line as it stands.
      for (const round of strategy.roundList()) {
        if (roundsDone.has(round.marketId) || round.endsAt <= startedAt || !round.orders.length) continue;
        roundsDone.add(round.marketId);
        write("lead_live_round", leadLiveRoundFields(round), `lead_live_round:${round.marketId}`);
      }
    },
  };
}

const LEAD_ORDER_TERMINAL = new Set(["FILLED", "CANCELLED", "REJECTED"]);
/** Writes `lead_order` once per binance-lead order (key lead_order:<clientOrderId>):
 * when its order reaches FILLED/CANCELLED/REJECTED (after its submit returned)
 * or its stage is ABANDONED, else when its round ends, else at flush()
 * (shutdown), with the status as is. A restart may write a record again under
 * the same key; the ledger keeps one per event_id.
 * observe() runs after the strategy handled the event, so the stage is current. */
export function createLeadOrderLog(lookup: (clientOrderId: string) =>
  Readonly<{ round: Readonly<LeadRound>; stage: Readonly<LeadStage> }> | undefined,
write: (fields: Record<string, unknown>, eventId: string) => void) {
  const pending = new Map<string, OrderRecord>();
  const fillsByOrder = new Map<string, Map<string, TradeFill>>();
  const written = new Set<string>();
  const emit = (clientOrderId: string) => {
    const order = pending.get(clientOrderId);
    pending.delete(clientOrderId);
    written.add(clientOrderId);
    const fills = order?.orderId ? [...fillsByOrder.get(order.orderId)?.values() ?? []] : [];
    if (order?.orderId) fillsByOrder.delete(order.orderId);
    const indexed = lookup(clientOrderId);
    write(leadOrderFields(indexed?.round, indexed?.stage, order, fills), `lead_order:${clientOrderId}`);
  };
  return {
    observe(event: TradingEvent, now: number): void {
      if (event.kind === "order") {
        const order = event.order;
        if (order.strategyId !== STRATEGY_ID || written.has(order.clientOrderId)) return;
        pending.set(order.clientOrderId, order);
      } else if (event.kind === "error" && event.code === "order_not_submitted" && event.clientOrderId
        && !written.has(event.clientOrderId) && !pending.has(event.clientOrderId)) {
        // The core refused it before an order record existed: the stage alone.
        if (lookup(event.clientOrderId)?.stage.status === "REJECTED") emit(event.clientOrderId);
        return;
      } else if (event.kind === "fill" && pending.size) {
        const fill = event.fill;
        if (![...pending.values()].some(order => order.orderId === fill.orderId)) return;
        const fills = fillsByOrder.get(fill.orderId) ?? new Map<string, TradeFill>();
        fills.set(fill.tradeId, fill);
        fillsByOrder.set(fill.orderId, fills);
      }
      for (const [clientOrderId, order] of pending) {
        const indexed = lookup(clientOrderId);
        const abandoned = indexed?.stage.status === "ABANDONED";
        // A fill can beat the HTTP reply: wait for the reply's update so ack_ms is known.
        const submitDone = order.status === "REJECTED" || order.httpAckAt !== undefined || order.totalLatencyMs !== undefined;
        if ((LEAD_ORDER_TERMINAL.has(order.status) && submitDone) || abandoned
          || (event.kind === "error" && event.code === "order_abandoned" && event.clientOrderId === clientOrderId)
          || (indexed && now >= indexed.round.endsAt)) emit(clientOrderId);
      }
    },
    flush(): void { for (const clientOrderId of [...pending.keys()]) emit(clientOrderId); },
  };
}

/** fairMode v1: the round's official target from the page's own endpoint
 * (lead-signal docs/V1-LIVE-PLAN.md §3; it appears ~5 s after the open and
 * equals gamma's priceToBeat). From second TARGET_FIRST_SEC, one request at a
 * time, every TARGET_RETRY_MS, until it arrives or V1_TARGET_BY_SEC passes.
 * Only for a round frozen with v1, so an account that does not run v1 sends
 * nothing; a round the strategy has not registered yet is asked again. Never
 * blocks: the reply becomes a `target` event the strategy validates itself.
 * A record only (2026-12-10): v1 does not wait for it (it cancels out of the
 * fair value); it gives the logged basis b, a check against Chainlink.
 * A price counts only once two answered replies in a row give the same
 * number (account 3 record-only 12-10 01:35: the first reply at 3.03 s said
 * 50527.89, the official target was 50510.57; the endpoint can show a value
 * that is not final yet). A 429 or a timeout between them changes nothing; a
 * different number restarts the count; an empty one clears it. */
export const TARGET_FIRST_SEC = 3, TARGET_RETRY_MS = 1000, TARGET_TIMEOUT_MS = 1500;
export interface LeadTargetDeps {
  now: () => number;
  fetch: (url: URL, init: RequestInit) => Promise<Response>;
  abort: AbortSignal;
  /** Per market: the pending timer; and the markets finished (got it, gave up, not v1). */
  timers: Map<string, ReturnType<typeof setTimeout>>;
  done: Set<string>;
  /** The round's frozen fairMode, undefined while the strategy has no round for it. */
  fairMode: (marketId: string) => string | undefined;
  stopped: () => boolean;
  /** false: the event could not be ingested (the run is stopping). */
  ingest: (event: Extract<TradingEvent, { kind: "target" }>) => boolean;
  journal: (fields: Record<string, unknown>) => void;
  failed: (error: unknown) => void;
}
export function leadTargetUrl(assetId: string, market: Pick<MarketInfo, "startsAt" | "endsAt">): URL {
  const iso = (s: number) => new Date(s * 1000).toISOString().replace(".000Z", "Z");
  const url = new URL("https://polymarket.com/api/crypto/crypto-price");
  url.search = new URLSearchParams({ symbol: assetId.toUpperCase(), eventStartTime: iso(market.startsAt),
    variant: "fiveminute", endDate: iso(market.endsAt), twapEnabled: "true", twapLookbackSeconds: "60" }).toString();
  return url;
}
export function fetchLeadTarget(market: Pick<MarketInfo, "id" | "roundId" | "startsAt" | "endsAt">, assetId: AssetId,
  deps: LeadTargetDeps): void {
  if (deps.done.has(market.id) || deps.timers.has(market.id) || deps.now() / 1000 > market.startsAt + V1_TARGET_BY_SEC) return;
  const url = leadTargetUrl(assetId, market);
  let tries = 0, lastError: string | null = null;
  // The candidate price (seen once, not yet confirmed) and every distinct price seen.
  let candidate: number | undefined;
  const seen: number[] = [];
  const finish = (outcome: "ok" | "gave_up", price: number | null) => {
    deps.timers.delete(market.id); deps.done.add(market.id);
    deps.journal({ market_id: market.id, round_id: market.roundId, round_start: market.startsAt,
      outcome, target: price, tries, last_error: lastError, at_ms: deps.now(),
      // Distinct prices in reply order; more than one means the endpoint changed its answer.
      prices_seen: seen, unconfirmed: outcome === "gave_up" ? candidate ?? null : null });
  };
  const attempt = async (): Promise<void> => {
    deps.timers.delete(market.id);
    if (deps.stopped()) return;
    // The round's frozen config decides; a round not run with v1 is never fetched.
    const mode = deps.fairMode(market.id);
    if (mode !== undefined && mode !== "v1") { deps.done.add(market.id); return; }
    const startedMs = deps.now();
    if (startedMs / 1000 > market.startsAt + V1_TARGET_BY_SEC) {
      if (mode === "v1") finish("gave_up", null); else deps.done.add(market.id);
      return;
    }
    if (mode === undefined) { later(TARGET_RETRY_MS); return; }
    tries += 1;
    // Only the request and its body are caught here; an ingest or journal
    // failure after a price is not a reason to ask again.
    let price: unknown, empty = false;
    try {
      const response = await deps.fetch(url, { headers: { "User-Agent": PUBLIC_USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.any([deps.abort, AbortSignal.timeout(TARGET_TIMEOUT_MS)]) });
      if (response.ok) {
        const body = await response.json() as { openPrice?: unknown } | null;
        price = body?.openPrice;
        if (!(typeof price === "number" && Number.isFinite(price) && price > 0)) { lastError = "open_price_null"; empty = true; }
      } else lastError = `http_${response.status}`;
    } catch (error) {
      lastError = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "fetch_failed";
    }
    if (deps.stopped()) return;
    const valid = typeof price === "number" && Number.isFinite(price) && price > 0;
    if (valid && !seen.includes(price as number)) seen.push(price as number);
    if (empty) candidate = undefined;
    if (valid && price !== candidate) { candidate = price as number; lastError = "unconfirmed"; price = undefined; }
    if (typeof price === "number" && Number.isFinite(price) && price > 0) {
      deps.done.add(market.id);
      if (!deps.ingest({ kind: "target", assetId, marketId: market.id, roundId: market.roundId, price,
        receivedAtUnix: deps.now() / 1000 })) return;
      finish("ok", price); return;
    }
    later(Math.max(0, startedMs + TARGET_RETRY_MS - deps.now()));
  };
  // A failure here (the journal write) is reported, never an unhandled rejection.
  const later = (ms: number) => deps.timers.set(market.id, setTimeout(() => {
    attempt().catch(error => { deps.timers.delete(market.id); deps.done.add(market.id); deps.failed(error); });
  }, ms));
  later(Math.max(0, (market.startsAt + TARGET_FIRST_SEC) * 1000 - deps.now()));
}

export async function runPlatformCli(argv: string[]): Promise<void> {
  const options = parsePlatformOptions(argv);
  if (!options) return;
  const operatorLimits: Readonly<HardLimits> = { ...options.limits };
  const explicitMarkets = options.marketsFile ? readMarkets(options.marketsFile, options.assetId) : undefined;
  let strategy: BinanceLeadStrategy | undefined;
  /** scheme live (2026-12-11): the continuous strategy instead of `strategy`; at most one of the two is set. */
  let liveStrategy: LeadLiveStrategy | undefined;
  /** scheme live: the price source in use, fixed at start (config livePrice). */
  let livePriceSource: LivePrice | undefined;
  /** The attached plugin, whichever scheme. */
  const plugin = () => strategy ?? liveStrategy;
  /** Rounds that traded (a filled share), whichever scheme: settlement and its drain. */
  const tradedRounds = () => strategy
    ? strategy.getStatus().rounds.filter(round => round.stages.some(stage => Number(stage.filledShares) > 0
      || ["PARTIAL", "FILLED"].includes(String(stage.status))))
    : (liveStrategy?.getStatus().rounds ?? []).filter(round => round.orders.some(order => order.filledShares > 0));
  const attemptedMarket = (marketId: string) => strategy
    ? strategy.getStatus().rounds.some(round => round.marketId === marketId && round.stages.length > 0)
    : (liveStrategy?.getStatus().rounds ?? []).some(round => round.marketId === marketId && round.orders.length > 0);
  let leadFeed: ReturnType<typeof leadFeedFor> | undefined;
  let leadOrders: ReturnType<typeof createLeadOrderLog> | undefined;
  let liveOrders: ReturnType<typeof createLeadLiveLog> | undefined;
  let priceTimer: ReturnType<typeof setInterval> | undefined;
  let syncDetector: ((config: Readonly<BinanceLeadConfig>) => void) | undefined;
  let strategyConfig = options.strategyConfigFile ? readStrategyConfig(options.strategyConfigFile) : undefined;
  // fairMode v1 needs each round's official target, fetched only while markets
  // are discovered continuously; with a fixed market list it would never buy.
  if (explicitMarkets && strategyConfig?.config.fairMode === "v1") {
    throw new CliInputError("fairMode v1 needs continuous market discovery; it cannot run with a fixed market list");
  }
  if (strategyConfig) {
    if (strategyConfig.config.assetId !== options.assetId) {
      throw new CliInputError(`strategy configuration asset ${strategyConfig.config.assetId} does not match selected asset ${options.assetId}`);
    }
    Object.assign(options.limits, resolveStrategyLimits(operatorLimits, strategyConfig.config));
  }
  const continuousMarkets = options.strategy === STRATEGY_ID && !explicitMarkets;
  let store: PlatformStore | undefined;
  let journal: PlatformJournal | undefined;
  let connection: Awaited<ReturnType<typeof connectPolymarketPlatform>> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let durationTimer: ReturnType<typeof setTimeout> | undefined;
  let marketTimer: ReturnType<typeof setTimeout> | undefined;
  const marketEndTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const marketEndsProcessed = new Set<string>();
  /** fairMode v1: each market's pending target fetch, and the markets done (got, gave up, or not v1). */
  const targetTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const targetsDone = new Set<string>();
  let discoveryTimer: ReturnType<typeof setInterval> | undefined;
  let discoveryPrewarmStartTimer: ReturnType<typeof setTimeout> | undefined;
  let discoveryBoundaryTimer: ReturnType<typeof setTimeout> | undefined;
  let discoveryPrewarmTimer: ReturnType<typeof setInterval> | undefined;
  let discoveryPrewarmStopTimer: ReturnType<typeof setTimeout> | undefined;
  let controlTimer: ReturnType<typeof setInterval> | undefined;
  let settlementTimer: ReturnType<typeof setInterval> | undefined;
  let settlementJob: Promise<void> | undefined;
  let drainSettlements: (() => Promise<void>) | undefined;
  const confirmedSettlements = new Set<string>();
  const settlementRecoveryMarketIds = new Set<string>();
  let discoveryJob: Promise<void> | undefined;
  const discoveryAbort = new AbortController();
  let stopFileTimer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let signalReason: string | undefined;
  let notifyStop: (() => void) | undefined;
  let primaryFailure: unknown;
  let phase = "initializing";
  let selectedMarkets = explicitMarkets ?? [];
  const startedAt = Date.now() / 1000;
  const knownOrders = new Map<string, OrderRecord>();
  const stopRequested = new Promise<void>(done => { notifyStop = done; });
  const requestStop = (reason: string) => {
    signalReason ??= reason;
    discoveryAbort.abort();
    notifyStop?.();
  };
  // Start the operator-visible duration window at CLI start, rather than
  // after account recovery, market discovery, and websocket setup. Startup
  // latency must not silently extend a requested live-test window.
  if (options.durationSec > 0) {
    durationTimer = setTimeout(() => requestStop("duration_elapsed"), options.durationSec * 1000);
  }
  const checkStopFile = () => {
    if (options.stopFile && existsSync(options.stopFile)) requestStop("controller_stop");
  };
  const watchMarketExpiry = () => {
    if (continuousMarkets) return;
    const lastExpiry = Math.max(...selectedMarkets.map(market => market.endsAt));
    const remainingMs = lastExpiry * 1000 - Date.now();
    if (remainingMs <= 0) { requestStop("markets_expired"); return; }
    marketTimer = setTimeout(watchMarketExpiry, Math.min(remainingMs, 2_147_483_647));
  };
  // Rounds this run could actually trade. marketEndsProcessed also holds the
  // round that was already running when we started (the strategy parks it as
  // waiting_next_round and never trades it) and old markets restored from the
  // state file for settlement recovery; counting those toward --max-rounds made
  // "run N rounds" trade at most N-1, and maxRounds=1 trade none (BUGS P1-9).
  let roundsCounted = 0;
  const scheduleMarketEnd = (market: MarketInfo) => {
    if (!continuousMarkets || signalReason || primaryFailure || marketEndsProcessed.has(market.id) || marketEndTimers.has(market.id)) return;
    const trigger = () => {
      marketEndTimers.delete(market.id);
      if (signalReason || primaryFailure) return;
      const remainingMs = market.endsAt * 1000 - Date.now();
      if (remainingMs > 0) {
        marketEndTimers.set(market.id, setTimeout(trigger, Math.min(remainingMs, 2_147_483_647)));
        return;
      }
      if (marketEndsProcessed.has(market.id) || signalReason) return;
      marketEndsProcessed.add(market.id);
      try { connection?.platform.ingest({ kind: "timer", ts: Math.max(market.endsAt, Date.now() / 1000) }); }
      catch (error) { primaryFailure ??= error; requestStop("market_end_event_failed"); }
      // Stopping after a whole number of rounds is what an operator actually
      // means by "run a few rounds". A wall-clock window cannot express it: the
      // rounds are five minutes wide, so any minute count risks cutting off mid
      // round, buying into a round that then gets abandoned. Counting closed
      // rounds also stops on a boundary, which is when the drain can finish.
      const parked = (strategy?.getStatus().rounds ?? liveStrategy?.getStatus().rounds)
        ?.find(round => round.marketId === market.id)?.status === "waiting_next_round";
      if (countsTowardRoundLimit(market, startedAt, parked)) roundsCounted += 1;
      if (options.maxRounds > 0 && roundsCounted >= options.maxRounds) {
        requestStop("round_limit_reached");
      }
    };
    trigger();
  };
  const scheduleTargetFetch = (market: MarketInfo) => {
    if (!strategy || !continuousMarkets || targetsDone.has(market.id) || targetTimers.has(market.id)) return;
    const lead = strategy;
    fetchLeadTarget(market, options.assetId, {
      now: () => Date.now(), fetch: (url, init) => fetch(url, init), abort: discoveryAbort.signal,
      timers: targetTimers, done: targetsDone,
      fairMode: marketId => lead.roundConfigOf(marketId)?.fairMode,
      stopped: () => Boolean(signalReason || primaryFailure),
      ingest: event => {
        try { connection?.platform.ingest(event); return true; }
        catch (error) { primaryFailure ??= error; requestStop("target_event_failed"); return false; }
      },
      // kept: whether the round took it (a reply after second 20, or for a round
      // joined mid-way, is refused by the strategy).
      journal: fields => journal?.write("lead_target", { ...fields,
        kept: fields.outcome === "ok" ? lead.roundTargetOf(market.id) === fields.target : null }, `lead_target:${market.id}`),
      failed: error => reportError("target", "target_fetch_failed", { market_id: market.id,
        message: safeEventMessage(error instanceof Error ? error.message : String(error)) }),
    });
  };
  const interrupt = () => requestStop("SIGINT");
  const terminate = () => requestStop("SIGTERM");
  const breakSignal = () => requestStop("SIGBREAK");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  process.once("SIGBREAK", breakSignal);
  const reportError = (errorPhase: string, code: string, extra: Record<string, unknown> = {}) => {
    const details = { phase: errorPhase, code, ...extra };
    console.error(JSON.stringify({ kind: "platform_error", ...details }));
    journal?.write("platform_error", details);
  };
  const safeEventMessage = (message: string | undefined): string => safeErrorMessage(message) ?? "platform event failed";
  const marketIdentity = (tokenId: string) => {
    const market = selectedMarkets.find(item => item.instruments.some(instrument => instrument.tokenId === tokenId));
    return journalMarketIdentity(market, tokenId);
  };
  const record = (event: TradingEvent) => {
    if (event.kind === "order") {
      const order = event.order;
      if (order.orderId) knownOrders.set(order.orderId, order);
      journal?.write("order", { client_order_id: order.clientOrderId, order_id: order.orderId ?? null,
        token_id: order.tokenId, strategy_id: order.strategyId, status: order.status,
        venue_status: order.venueStatus ?? null,
        // The venue's own words for a rejection or an unknown outcome.
        error: safeErrorMessage(order.error) ?? null,
        filled_shares: order.filledShares, reserved_usd: order.reservedUsd, reserved_shares: order.reservedShares,
        price: order.price, shares: order.shares, direction: order.direction, created_at: order.createdAt,
        asset_id: journalAssetId(event, marketIdentity(order.tokenId).asset_id),
        market_id: event.marketId ?? order.marketId ?? marketIdentity(order.tokenId).market_id,
        round_id: event.roundId ?? order.roundId ?? marketIdentity(order.tokenId).round_id,
        market_slug: marketIdentity(order.tokenId).market_slug, side: marketIdentity(order.tokenId).side,
        sign_latency_ms: order.signLatencyMs ?? null, risk_metadata_latency_ms: order.riskMetadataLatencyMs ?? null,
        l2_header_latency_ms: order.l2HeaderLatencyMs ?? null, post_latency_ms: order.postLatencyMs ?? null,
        response_headers_latency_ms: order.responseHeadersLatencyMs ?? null,
        response_body_latency_ms: order.responseBodyLatencyMs ?? null,
        failure_phase: order.failurePhase ?? null, ack_latency_ms: order.ackLatencyMs ?? null,
        total_ack_latency_ms: order.totalLatencyMs ?? null,
        venue_status_source: order.venueStatusSource ?? null,
        venue_status_at: order.venueStatusAt ?? null,
        venue_status_latency_ms: order.venueStatusLatencyMs ?? null,
        venue_status_after_ack_latency_ms: order.venueStatusAfterAckLatencyMs ?? null,
        cancellation_source: order.cancellationSource ?? null,
        trigger_to_post_latency_ms: order.triggerToPostLatencyMs ?? null,
        decision_to_post_latency_ms: order.decisionToPostLatencyMs ?? null,
        reaction_latency_ms: order.reactionLatencyMs ?? null,
        durable_commit_latency_ms: order.durableCommitLatencyMs ?? null,
        cancel_requested_at: order.cancelRequestedAt ?? null, cancel_ack_at: order.cancelAckAt ?? null,
        cancel_ack_latency_ms: order.cancelAckLatencyMs ?? null,
        updated_at: order.updatedAt });
    } else if (event.kind === "fill") {
      const fill = event.fill;
      const order = knownOrders.get(fill.orderId) ?? connection?.platform.orders.get(fill.orderId);
      journal?.write("fill", { trade_id: fill.tradeId, order_id: fill.orderId, token_id: fill.tokenId,
        strategy_id: order?.strategyId ?? null, price: fill.price, shares: fill.shares,
        fee: fill.feeUsd, fee_source: fill.feeSource ?? null, trade_status: fill.status ?? "CONFIRMED",
        is_maker: fill.isMaker, direction: fill.direction,
        asset_id: journalAssetId(event, order?.assetId ?? marketIdentity(fill.tokenId).asset_id),
        market_id: event.marketId ?? fill.marketId ?? order?.marketId ?? marketIdentity(fill.tokenId).market_id,
        round_id: event.roundId ?? fill.roundId ?? order?.roundId ?? marketIdentity(fill.tokenId).round_id,
        market_slug: marketIdentity(fill.tokenId).market_slug, side: marketIdentity(fill.tokenId).side,
        created_at: fill.ts, engine_ts: fill.ts }, `fill:${JSON.stringify([fill.tradeId, fill.orderId])}${fill.status ? `:${fill.status}:${fill.feeSource ?? "estimate"}:${fill.feeUsd}` : ""}`);
    } else if (event.kind === "latency") {
      journal?.write("latency", { metric: event.metric, duration_ms: event.durationMs,
        market_id: event.marketId ?? null, token_id: event.tokenId ?? null,
        strategy_id: event.strategyId ?? null, client_order_id: event.clientOrderId ?? null,
        order_id: event.orderId ?? null, outcome: event.outcome ?? null, engine_ts: event.ts });
    } else if (event.kind === "error") {
      if (event.code === "order_abandoned") {
        journal?.write("order_abandoned", { client_order_id: event.clientOrderId ?? null,
          order_id: event.orderId ?? null, strategy_id: event.strategyId ?? null, message: event.message });
      } else {
        reportError("event", event.code ?? "platform_event_failed", {
          strategy_id: event.strategyId ?? null, client_order_id: event.clientOrderId ?? null,
          order_id: event.orderId ?? null, market_id: event.marketId ?? null,
          message: safeEventMessage(event.message),
        });
      }
    } else if (event.kind === "stopped") {
      journal?.write("platform_stopped", { reason: signalReason ?? "run_complete" });
    } else if (event.kind === "settlement") {
      const market = selectedMarkets.find(item => item.id === event.result.marketId);
      journal?.write("platform_settlement", { asset_id: journalAssetId(event, market?.assetId),
        market_id: event.result.marketId, round_id: event.result.roundId ?? market?.roundId ?? null,
        created_at: Date.now() / 1000, market_slug: market?.name ?? null,
        state: event.result.state, reason: event.result.reason ?? null,
        transaction_id: event.result.transactionId ?? null,
        payout_verified: event.result.payoutVerified === true, payout_proof: event.result.payoutProof ?? null,
        credited_usd: event.result.creditedUsd ?? null, expected_payout_usd: event.result.expectedPayoutUsd ?? null,
        cash_before_usd: event.result.cashBeforeUsd ?? null, cash_after_usd: event.result.cashAfterUsd ?? null,
        // The side the payout vector paid, so a lead_order joins its win/loss by market_id.
        winning_token_id: event.result.winningTokenId ?? null,
        winning_side: event.result.winningTokenId ? market?.instruments.find(instrument =>
          instrument.tokenId === event.result.winningTokenId)?.outcome ?? null : null },
      `settlement:${JSON.stringify([event.result.marketId, event.result.roundId ?? market?.roundId ?? null,
        event.result.state, event.result.transactionId ?? null])}`);
    }
  };
  let lastStdoutStatus: { status: string; reason: string | null; atMs: number } | undefined;
  const summary = (status: "starting" | "running" | "stopped" | "failed") => {
    const platform = connection?.platform;
    const state = platform?.account.current();
    const now = Date.now() / 1000;
    const allMarkets = platform?.market.list() ?? selectedMarkets;
    const currentMarket = currentMarketAt(allMarkets, now);
    // A market still needs work while it has an active or reconciliation-pending
    // order, an unsettled position, or a non-terminal fill. Such markets stay in
    // the status line no matter how old (BUGS P0-3).
    const tokenMarket = new Map<string, string>();
    for (const market of allMarkets) {
      for (const instrument of market.instruments) tokenMarket.set(instrument.tokenId, market.id);
    }
    const workMarkets = new Set<string>();
    for (const order of state?.orders ?? []) {
      if (["SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(order.status) || order.reconciliationPending) {
        const id = tokenMarket.get(order.tokenId); if (id) workMarkets.add(id);
      }
    }
    for (const position of state?.positions ?? []) {
      if (position.shares > 0) { const id = tokenMarket.get(position.tokenId); if (id) workMarkets.add(id); }
    }
    for (const fill of state?.fills ?? []) {
      if (fill.status && !["CONFIRMED", "FAILED"].includes(fill.status)) {
        const id = tokenMarket.get(fill.tokenId); if (id) workMarkets.add(id);
      }
    }
    for (const id of settlementRecoveryMarketIds) workMarkets.add(id);
    const runtime = statusRuntime({ status, mode: options.mode, startedAt, strategyId: plugin()?.id ?? null,
      state, strategyStatus: strategy?.getStatus() ?? liveStatus(liveStrategy), markets: allMarkets, snapshots: platform?.market.snapshots() ?? [],
      now, needsWork: marketId => workMarkets.has(marketId),
      leadFeedHealthy: connection?.leadFeedHealthy() ?? null,
      leadVenues: leadFeed ? Object.keys(leadFeed.detectors) : null,
      leadRelay: leadFeed ? leadFeed.relay : null, leadDirect: leadFeed ? leadFeed.direct : null,
      leadLines: leadFeed?.stats() ?? null,
      signalSource: leadFeed ? (leadFeed.flowLive ? "flow" : "2bp") : null,
      recordOnly: options.recordOnly });
    journal?.write("platform_status", { runtime });
    const reason = signalReason ?? null, printedAtMs = Date.now();
    if (!statusStdoutDue(lastStdoutStatus, status, reason, printedAtMs)) return;
    lastStdoutStatus = { status, reason, atMs: printedAtMs };
    console.log(JSON.stringify({ kind: "platform_status", status, mode: options.mode,
      strategy: plugin()?.id ?? null, markets: runtime.markets.map(market => market.id),
      cashUsd: runtime.cash_usd, positions: runtime.positions_count, orders: runtime.orders_count,
      activeOrders: runtime.active_orders, fills: runtime.fills_count, risk: runtime.risk,
      currentMarket: currentMarket ? {
        marketId: currentMarket.id, roundId: currentMarket.roundId, assetId: currentMarket.assetId ?? options.assetId,
        name: currentMarket.name, startsAt: currentMarket.startsAt, endsAt: currentMarket.endsAt,
      } : null,
      currentMarketId: currentMarket?.id ?? null,
      currentRoundId: currentMarket?.roundId ?? null,
      telemetry: platform?.telemetry.snapshot() ?? null, capabilities: platform?.capabilities() ?? null,
      reason }));
  };
  try {
    phase = "journal_open";
    if (options.journalFile) journal = new PlatformJournal(options.journalFile, { onFailure: error => {
      primaryFailure ??= error; requestStop("journal_failed");
    } });
    summary("starting");
    checkStopFile();
    if (options.stopFile) stopFileTimer = setInterval(checkStopFile, 150);
    phase = "state_open";
    store = new PlatformStore(options.stateFile);
    const loaded = store.load();
    const settlementStateFile = `${options.stateFile}.settlements.json`;
    const settlementFile = existsSync(settlementStateFile)
      ? JSON.parse(readFileSync(settlementStateFile, "utf8")) as { records?: Record<string, unknown> } : undefined;
    const pruned = loaded && pruneSettledHistory(loaded, settlementFile?.records ?? {}, Date.now() / 1000);
    const restored = pruned?.state;
    if (settlementFile && pruned
      && Object.keys(pruned.settlementRecords).length !== Object.keys(settlementFile.records ?? {}).length) {
      // Written before the settlement adapter opens the file, the only other writer.
      writeFileSync(`${settlementStateFile}.tmp`, JSON.stringify({ ...settlementFile, records: pruned.settlementRecords }),
        { mode: 0o600 });
      renameSync(`${settlementStateFile}.tmp`, settlementStateFile);
    }
    if (strategyConfig && strategyConfig.config.scheme === "live") {
      // scheme live (2026-12-11): the continuous strategy. It keeps its own
      // state under the same key; a signal-scheme state there is dropped, so a
      // working order the account still has on a market would be orphaned:
      // refuse to start then (stop and settle, or run the signal scheme).
      const restoredState = restored?.strategyStates?.[STRATEGY_ID] as { scheme?: unknown } | undefined;
      if (restoredState && restoredState.scheme !== LIVE_STATE_SCHEME && restored?.orders.some(order =>
        order.strategyId === STRATEGY_ID && (["SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(order.status) || order.reconciliationPending))) {
        throw new CliInputError("scheme live cannot start while a signal-scheme order is still working; settle it first");
      }
      const live = liveStrategy = createLeadLiveStrategy(strategyConfig.config, restoredState as LeadLiveState | undefined,
        { persist: state => connection?.platform.core.setStrategyState(STRATEGY_ID, state), recordOnly: options.recordOnly,
          maxOrderUsd: resolveStrategyLimits(operatorLimits, strategyConfig.config).maxOrderUsd });
      const roundConfig = (now: number) => live.activeRoundConfig(now) ?? strategyConfig!.config;
      // The Bybit perp detector is the price source; the 2 bp signals it would
      // send are not used by this scheme (the strategy ignores lead events).
      const feed = leadFeed = leadFeedFor(strategyConfig.config, leadSignalParams(strategyConfig.config), options.assetId, relayListenerFromEnv());
      if (!feed.detectors.bybit) throw new CliInputError("scheme live needs bybit among leadVenues (its price source)");
      if (strategyConfig.config.livePrice === "composite" && !(feed.detectors.binance && feed.detectors.okx)) {
        throw new CliInputError("livePrice composite needs bybit, binance and okx among leadVenues");
      }
      syncDetector = () => {};
      // The price source is fixed at start (the timer below); a livePrice saved
      // while running applies at the next start, so each line records the one in use.
      const priceSource = livePriceSource = strategyConfig.config.livePrice;
      const liveLog = createLeadLiveLog(live, (event, fields, eventId) =>
        journal?.write(event, { ...fields, price_source: priceSource, engine_ts: Date.now() / 1000 }, eventId), Date.now() / 1000);
      liveOrders = liveLog;
      const onEvent = live.onEvent.bind(live);
      live.onEvent = (event, context) => {
        if (signalReason || primaryFailure) {
          if (["order", "fill", "settlement"].includes(event.kind)) onEvent(event, context);
          return [];
        }
        const actions = onEvent(event, context);
        try { liveLog.observe(event, context.now); } catch { /* Observability is outside execution. */ }
        const config = roundConfig(context.now);
        const limits = resolveStrategyLimits(operatorLimits, config);
        if (connection && (options.limits.dailyLossUsd !== limits.dailyLossUsd || options.limits.capitalUsd !== limits.capitalUsd
          || options.limits.maxOrderUsd !== limits.maxOrderUsd || options.limits.ratchetStepUsd !== limits.ratchetStepUsd
          || options.limits.ratchetLiftUsd !== limits.ratchetLiftUsd)) {
          connection.platform.core.updateLimits(limits);
          Object.assign(options.limits, limits);
        }
        const guarded = suppressOrderActions(actions, options.recordOnly);
        if (guarded.dropped.length) {
          journal?.write("platform_error", { phase: "record_only", code: "order_action_suppressed", client_order_ids: guarded.dropped });
        }
        return guarded.kept;
      };
      if (options.controlFile && existsSync(options.controlFile)) {
        const control = JSON.parse(readFileSync(options.controlFile, "utf8"));
        if (typeof control.paused !== "boolean") throw new CliInputError("invalid pause control");
        live.setPaused(control.paused);
      }
    } else if (strategyConfig) {
      // A live-scheme state is not this strategy's: start fresh, but not over a working live order.
      const saved = restored?.strategyStates?.[STRATEGY_ID] as { scheme?: unknown } | undefined;
      const fromLive = saved?.scheme === LIVE_STATE_SCHEME;
      if (fromLive && restored?.orders.some(order => order.strategyId === STRATEGY_ID
        && (["SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(order.status) || order.reconciliationPending))) {
        throw new CliInputError("the signal scheme cannot start while a live-scheme order is still working; settle it first");
      }
      // Only this strategy's key is read; an older file's btc-reversal key is ignored.
      const lead = strategy = createStrategy(strategyConfig.config,
        (fromLive ? undefined : restored?.strategyStates?.[STRATEGY_ID]) as BinanceLeadState | undefined,
        { persist: state => connection?.platform.core.setStrategyState(STRATEGY_ID, state), recordOnly: options.recordOnly });
      const roundConfig = (now: number) => lead.activeRoundConfig(now) ?? strategyConfig!.config;
      let detectorParams = leadSignalParams(roundConfig(Date.now() / 1000));
      const feed = leadFeed = leadFeedFor(strategyConfig.config, detectorParams, options.assetId, relayListenerFromEnv());
      // Every venue's detector runs the running round's parameters (frozen
      // 10 s before its open), the saved ones between rounds. A hot reload or a
      // new round reaches them on the next event; every round's close has its own timer.
      syncDetector = (config: Readonly<BinanceLeadConfig>) => {
        const next = leadSignalParams(config);
        if (next.windowMs === detectorParams.windowMs && next.thresholdBp === detectorParams.thresholdBp
          && next.fromSec === detectorParams.fromSec && next.toSec === detectorParams.toSec) return;
        detectorParams = next;
        for (const detector of Object.values(feed.detectors)) detector.update(detectorParams);
      };
      // The strategy's verdict is read right after it handled the signal (the
      // next signal may change the round); the line is written once the
      // order is on its way.
      const journalLead = (event: Extract<TradingEvent, { kind: "lead" }>, stopping: boolean) => {
        if (!journal) return;
        const fields = { ...leadJournalFields(event, lead.roundAt(event.receivedAtUnix), stopping, lead.signalNote(event),
          lead.shadowBuy(event), options.recordOnly, lead.v1Eval(event)), engine_ts: Date.now() / 1000 };
        setImmediate(() => journal?.write("lead_signal", fields, `lead:${JSON.stringify((event.source ?? "2bp") === "2bp" ? [event.assetId, event.venue, event.tradeId]
          : [event.assetId, event.source, event.venue, event.tradeId])}`));
      };
      const orderLog = leadOrders = createLeadOrderLog(clientOrderId => lead.stageFor(clientOrderId),
        (fields, eventId) => journal?.write("lead_order", { ...fields, engine_ts: Date.now() / 1000 }, eventId));
      const retryLog = createLeadRetryShadowLog(() => lead.roundList(),
        (fields, eventId) => journal?.write("lead_retry_shadow", { ...fields, engine_ts: Date.now() / 1000 }, eventId), Date.now() / 1000);
      const onEvent = lead.onEvent.bind(lead);
      lead.onEvent = (event, context) => {
        const actions = handleLead(event, context);
        // Read once the strategy has applied the event to its stage.
        try { orderLog.observe(event, context.now); } catch { /* Observability is outside execution. */ }
        if (event.kind === "lead" || event.kind === "timer") {
          try { retryLog.observe(context.now); } catch { /* Observability is outside execution. */ }
        }
        // Record-only: the second guard. With the strategy's own working, nothing is dropped here.
        const guarded = suppressOrderActions(actions, options.recordOnly);
        if (guarded.dropped.length) {
          journal?.write("platform_error", { phase: "record_only", code: "order_action_suppressed", client_order_ids: guarded.dropped });
        }
        return guarded.kept;
      };
      const handleLead: typeof onEvent = (event, context) => {
        // Shutdown is local to this run. Do not persist it as an operator
        // pause, or the next run would inherit a permanent admission lock.
        // Still record order/fill/settlement evidence though: short-circuiting
        // before onEvent left a fill that landed in the shutdown window out of
        // the stage ledger, so the round reported filledShares: 0 and
        // currentRunMarketIds() excluded it — the drain then skipped the very
        // round whose capital was just committed. Suppress the actions, not the
        // bookkeeping.
        if (signalReason || primaryFailure) {
          if (["order", "fill", "settlement"].includes(event.kind)) onEvent(event, context);
          if (event.kind === "lead") journalLead(event, true);
          return [];
        }
        const actions = onEvent(event, context);
        if (event.kind === "lead") journalLead(event, false);
        const config = roundConfig(context.now);
        syncDetector!(config);
        const limits = resolveStrategyLimits(operatorLimits, config);
        if (connection && (options.limits.dailyLossUsd !== limits.dailyLossUsd || options.limits.capitalUsd !== limits.capitalUsd
          || options.limits.maxOrderUsd !== limits.maxOrderUsd || options.limits.ratchetStepUsd !== limits.ratchetStepUsd
          || options.limits.ratchetLiftUsd !== limits.ratchetLiftUsd)) {
          connection.platform.core.updateLimits(limits);
          Object.assign(options.limits, limits);
        }
        return actions;
      };
      if (options.controlFile) {
        // Dashboard starts have a fresh, per-run control path. An existing
        // pause command still wins when recovering the same run.
        let paused = false;
        if (existsSync(options.controlFile)) {
          const control = JSON.parse(readFileSync(options.controlFile, "utf8"));
          if (typeof control.paused !== "boolean") throw new CliInputError("invalid pause control");
          paused = control.paused;
        }
        lead.setPaused(paused);
      }
    }
    phase = "market_discovery";
    const markets = explicitMarkets ?? validateMarkets(await discoverMarket(options.assetId, undefined, false, discoveryAbort.signal), options.assetId);
    await checkInitialMarket(markets[0], options.expectedMarketIdentity, explicitMarkets ? undefined : async at =>
      validateMarkets(await discoverMarket(options.assetId, at, false, discoveryAbort.signal), options.assetId)[0]);
    if (continuousMarkets && restored?.markets) {
      const settlementState = existsSync(settlementStateFile)
        ? JSON.parse(readFileSync(settlementStateFile, "utf8")) as unknown : undefined;
      const settlementCandidates = strategy
        ? settlementRecoveryCandidates(strategy.exportState(), settlementState, Date.now() / 1000)
        : liveStrategy ? settlementRecoveryCandidates({ rounds: liveStrategy.exportState().rounds.map(round => ({ ...round,
          stages: round.orders.filter(order => order.filledShares > 0).map(order => ({ filledShares: order.filledShares })) })) },
        settlementState, Date.now() / 1000) : [];
      const unsettledTokens = new Set([
        ...restored.orders.filter(order => ["SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(order.status)
          || order.reconciliationPending).map(order => order.tokenId),
        ...restored.fills.filter(fill => fill.status && !["CONFIRMED", "FAILED"].includes(fill.status)).map(fill => fill.tokenId),
        ...restored.positions.filter(position => position.shares > 0).map(position => position.tokenId),
      ]);
      for (const previous of restored.markets) {
        if ((previous.assetId ?? "btc") !== options.assetId) continue;
        const tokenIds = previous.instruments.map(instrument => instrument.tokenId);
        const hasUnsettledActivity = previous.instruments.some(instrument => unsettledTokens.has(instrument.tokenId));
        const needsSettlementRecovery = settlementCandidates.some(candidate => candidate.assetId === (previous.assetId ?? "btc")
          && candidate.marketId === previous.id && candidate.roundId === previous.roundId
          && candidate.tokenIds.length === tokenIds.length && candidate.tokenIds.every(token => tokenIds.includes(token)));
        if (needsSettlementRecovery) settlementRecoveryMarketIds.add(previous.id);
        if (!markets.some(market => market.id === previous.id) && (hasUnsettledActivity || needsSettlementRecovery)) {
          markets.push(previous);
        }
      }
    }
    selectedMarkets = markets;
    watchMarketExpiry();
    if (!signalReason) {
      phase = "platform_connect";
      // Record-only (user 2026-12-05): no chain transaction at all, so no
      // settlement adapter; a payout an earlier run left is collected by the
      // next real run (its record stays in the settlements file), and named here.
      if (options.recordOnly && settlementRecoveryMarketIds.size) {
        const marketIds = [...settlementRecoveryMarketIds];
        journal?.write("platform_error", { phase: "record_only", code: "settlement_recovery_skipped", market_ids: marketIds });
        console.error(JSON.stringify({ kind: "platform_error", phase: "record_only", code: "settlement_recovery_skipped", marketIds }));
      }
      const settle = options.mode === "live" && plugin() && !options.recordOnly
        ? await (await import("../platform/live-settlement.js")).createLiveSettlementAdapter({ stateFile: `${options.stateFile}.settlements.json` })
        : undefined;
      connection = await connectPolymarketPlatform({ mode: options.mode, markets, limits: options.limits,
        restored, persist: (state, critical) => store!.save(state, critical),
        deferPersistence: () => store!.defer(),
        persistPreparedOrder: order => store!.savePreparedOrder(order),
        settle,
        // Before connection resolution the adapter records initialization;
        // afterwards the subscription includes publish-only plugin/settlement events.
        record: event => { if (!connection) record(event); },
        durationSec: options.durationSec === 0 ? Infinity : options.durationSec,
        assetId: options.assetId, strategyId: plugin()?.id, leadFeed: leadFeed?.feed,
        recordOnly: options.recordOnly,
        // The saved config's limits; a round frozen with other values signs on the spot.
        // A record-only run signs nothing.
        presignPlan: strategyConfig && !options.recordOnly && !liveStrategy ? market => market.instruments.map(instrument => {
          const plan = presignPrices(strategyConfig!.config, instrument.tickSize);
          const sizes = new Map(plan.map(item => [item.price, item.sizes]));
          return { tokenId: instrument.tokenId, tickSize: instrument.tickSize, prices: plan.map(item => item.price),
            size: (price: number) => sizes.get(price) ?? [strategyConfig!.config.shares] };
        }) : undefined });
      unsubscribe = connection.platform.subscribe(record);
      if (plugin()) connection.platform.core.setStrategyState(STRATEGY_ID, plugin()!.exportState());
    }
    if (connection && !signalReason) {
      if (plugin()) {
        connection.platform.attach(plugin()!);
      }
      phase = "feed_start";
      await connection.start();
    }
    if (connection && !signalReason) {
      phase = "running";
      if (continuousMarkets) {
        for (const market of selectedMarkets) { scheduleMarketEnd(market); scheduleTargetFetch(market); }
        const discover = (target?: number, directOnly = false): Promise<void> => {
          if (discoveryJob || signalReason) return discoveryJob ?? Promise.resolve();
          discoveryJob = (async () => {
            const now = Date.now() / 1000;
            const nextBoundary = target ?? (Math.floor(now / MARKET_WINDOW_SEC) + 1) * MARKET_WINDOW_SEC;
            const candidates = target == null
              ? await Promise.allSettled([
                discoverMarket(options.assetId, now, false, discoveryAbort.signal),
                discoverMarket(options.assetId, nextBoundary, false, discoveryAbort.signal),
              ])
              : await Promise.allSettled([discoverMarket(options.assetId, nextBoundary, directOnly, discoveryAbort.signal)]);
            if (signalReason || primaryFailure) return;
            for (const result of candidates) {
              if (signalReason || primaryFailure) return;
              if (result.status !== "fulfilled") continue;
              const fresh = result.value.filter(market => market.endsAt > now && !selectedMarkets.some(old => old.id === market.id));
              if (fresh.length) {
                if (signalReason || primaryFailure) return;
                await connection!.addMarkets(validateMarkets(fresh, options.assetId), discoveryAbort.signal);
                for (const market of fresh) { scheduleMarketEnd(market); scheduleTargetFetch(market); }
                selectedMarkets = connection!.platform.market.list();
              }
            }
          })().catch(() => { if (!signalReason && !primaryFailure) reportError("market_discovery", "next_market_unavailable"); })
            .finally(() => { discoveryJob = undefined; });
          return discoveryJob;
        };
        const scheduleBoundaryDiscovery = () => {
          if (signalReason || primaryFailure) return;
          const nowMs = Date.now();
          const boundaryMs = (Math.floor(nowMs / (MARKET_WINDOW_SEC * 1000)) + 1) * MARKET_WINDOW_SEC * 1000;
          const boundaryPrepared = () => selectedMarkets.some(market =>
            market.startsAt <= boundaryMs / 1000 && boundaryMs / 1000 < market.endsAt);
          const stopPrewarm = () => {
            clearInterval(discoveryPrewarmTimer);
            discoveryPrewarmTimer = undefined;
          };
          const prewarm = () => {
            void discover(boundaryMs / 1000, true).finally(() => { if (boundaryPrepared()) stopPrewarm(); });
          };
          const beginPrewarm = () => {
            if (signalReason || primaryFailure || discoveryPrewarmTimer || boundaryPrepared()) return;
            prewarm();
            discoveryPrewarmTimer = setInterval(prewarm, DISCOVERY_PREWARM_RETRY_MS);
          };
          discoveryPrewarmStartTimer = setTimeout(beginPrewarm,
            Math.max(0, boundaryMs - DISCOVERY_PREWARM_MS - nowMs));
          discoveryBoundaryTimer = setTimeout(() => { void discover(boundaryMs / 1000, true); }, Math.max(0, boundaryMs - nowMs));
          discoveryPrewarmStopTimer = setTimeout(() => {
            stopPrewarm();
            scheduleBoundaryDiscovery();
          }, Math.max(0, boundaryMs + DISCOVERY_POST_BOUNDARY_MS - nowMs));
        };
        void discover(); discoveryTimer = setInterval(() => { void discover(); }, 15_000); scheduleBoundaryDiscovery();
      }
      if (plugin()) {
        const lead = plugin()!;
        let lastConfig = JSON.stringify(strategyConfig);
        let lastPaused = lead.exportState().paused;
        controlTimer = setInterval(() => {
          try {
            if (options.strategyConfigFile) {
              const next = readStrategyConfig(options.strategyConfigFile);
              if (next.config.assetId !== options.assetId) throw new CliInputError(`strategy configuration asset ${next.config.assetId} does not match selected asset ${options.assetId}`);
              const key = JSON.stringify(next);
              if (key !== lastConfig) {
                lead.updateConfig(next.config); strategyConfig = next; lastConfig = key;
                syncDetector?.(lead.activeRoundConfig(Date.now() / 1000) ?? next.config);
                journal?.write("strategy_config_saved", { saved_revision: next.savedRevision });
              }
            }
            if (options.controlFile && existsSync(options.controlFile)) {
              const control = JSON.parse(readFileSync(options.controlFile, "utf8"));
              if (typeof control.paused !== "boolean") throw new Error("invalid pause control");
              if (control.paused !== lastPaused) { lead.setPaused(control.paused); lastPaused = control.paused; }
            }
          } catch { reportError("strategy_control", "strategy_configuration_unavailable"); }
        }, 1000);
        // Record-only: no settlement pass at all (there is no adapter; without
        // this the pass would retry an "unsupported" redeem every 15 s).
        if (options.mode === "live" && !options.recordOnly) {
          const pendingSettlements = new Set<string>();
          const terminalSettlements = new Set<string>();
          // The account snapshot also contains positions from older runs. They
          // remain visible for recovery, but must not keep this run's bounded
          // shutdown drain alive. A round that starts shortly before this run
          // is included because startup can happen after its five-minute
          // window has already opened.
          const currentRunMarketIds = () => new Set(tradedRounds()
            .filter(round => Number.isFinite(round.startsAt)
              && round.startsAt >= startedAt - MARKET_WINDOW_SEC
              && round.startsAt <= Date.now() / 1000)
            .map(round => round.marketId));
          const settledOrTerminal = { has: (marketId: string) =>
            terminalSettlements.has(marketId) || confirmedSettlements.has(marketId) };
          const runSettlementPass = async (draining = false) => {
            const state = connection!.platform.account.current(), now = Date.now() / 1000;
            const runMarketIds = currentRunMarketIds();
            // Redeem this run's own rounds first. The drain budget is shared with
            // historical recovery, and recovering long-dead markets must never
            // starve the round we just traded out of its only redemption pass.
            const queue = connection!.platform.market.list()
              .map(market => ({ market, mine: runMarketIds.has(market.id) }))
              .sort((left, right) => Number(right.mine) - Number(left.mine)
                || right.market.endsAt - left.market.endsAt);
            for (const { market } of queue) {
              if (!settlementPassWants(market, now, settledOrTerminal)) continue;
              // Historical recovery remains available during normal runtime,
              // but shutdown only waits for markets traded by this run.
              if (draining && !runMarketIds.has(market.id)) continue;
              const tokenIds = market.instruments.map(instrument => instrument.tokenId);
              const hasStrategyRound = attemptedMarket(market.id);
              if (!hasStrategyRound && !settlementRecoveryMarketIds.has(market.id)
                && !state.positions.some(position => tokenIds.includes(position.tokenId) && position.shares > 0)) continue;
              if (state.orders.some(order => tokenIds.includes(order.tokenId)
                && (["SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(order.status) || order.reconciliationPending))) continue;
              if (state.fills.some(fill => tokenIds.includes(fill.tokenId) && fill.status
                && !["CONFIRMED", "FAILED"].includes(fill.status))) continue;
              const result = await connection!.platform.settlement.redeem({ marketId: market.id, assetId: market.assetId, tokenIds });
              if (result.state === "confirmed") {
                await connection!.recoverAccount();
                confirmedSettlements.add(market.id);
                pendingSettlements.delete(market.id);
              } else if (result.state === "pending") {
                pendingSettlements.add(market.id);
              } else {
                if (isTerminalSettlementResult(result)) {
                  pendingSettlements.delete(market.id);
                  terminalSettlements.add(market.id);
                  reportError("settlement", "settlement_terminal_failure", {
                    market_id: market.id, round_id: result.roundId ?? market.roundId,
                    settlement_reason: settlementFailureCode(result.reason),
                  });
                } else pendingSettlements.add(market.id);
              }
            }
          };
          // Settled rounds leave memory while the run goes on, by the start-up
          // rule (pruneSettledHistory). Every strategy save copies the whole
          // state: after 300 kept rounds (877 KB) a lead signal reached its POST
          // in 77 ms instead of 12 ms (server, 2026-10-25).
          const forgetSettled = () => {
            if (signalReason || primaryFailure) return;
            let records: Record<string, unknown> = {};
            try {
              if (existsSync(settlementStateFile)) {
                records = (JSON.parse(readFileSync(settlementStateFile, "utf8")) as { records?: Record<string, unknown> }).records ?? {};
              }
            } catch { return; }   // a write in progress: try on the next pass
            const state = connection!.platform.core.snapshot();
            const kept = new Set(pruneSettledHistory(state, records, Date.now() / 1000).state.markets?.map(market => market.id));
            const dead = new Set((state.markets ?? []).map(market => market.id).filter(id => !kept.has(id)));
            if (!dead.size) return;
            connection!.platform.forgetMarkets(dead);
            lead.forgetRounds(dead);
            for (const id of dead) {
              confirmedSettlements.delete(id); terminalSettlements.delete(id); pendingSettlements.delete(id);
              settlementRecoveryMarketIds.delete(id);
            }
          };
          const settleEndedMarkets = (draining = false): Promise<void> | undefined => {
            if (settlementJob || (!draining && signalReason)) return settlementJob;
            settlementJob = runSettlementPass(draining).catch(() => reportError("settlement", "settlement_reconciliation_pending"))
              .then(() => { if (!draining) forgetSettled(); })
              .catch(() => reportError("settlement", "settled_history_prune_failed"))
              .finally(() => { settlementJob = undefined; });
            return settlementJob;
          };
          drainSettlements = async () => {
            // A round that ends around shutdown cannot be redeemed before it
            // ends, and an on-chain redemption then needs block confirmations.
            // Measure the budget from the last traded round's close, not from
            // the stop request, or the final round loses its only chance.
            const lastClose = Math.max(0, ...connection!.platform.market.list()
              .filter(market => currentRunMarketIds().has(market.id))
              .map(market => market.endsAt * 1000));
            const deadline = Math.max(Date.now(), lastClose) + SETTLEMENT_DRAIN_MAX_MS;
            let needsMore = true;
            while (needsMore && Date.now() < deadline) {
              const remainingMs = Math.max(1, deadline - Date.now());
              try {
                await waitForShutdownStage(settleEndedMarkets(true),
                  Math.min(SHUTDOWN_STAGE_MAX_MS, remainingMs), "settlement_pass");
              } catch (error) {
                const timeout = isShutdownTimeout(error, "settlement_pass");
                reportError("settlement", timeout ? "settlement_pass_timeout" : "settlement_pass_failed", {
                  message: safeEventMessage(error instanceof Error ? error.message : undefined),
                });
                needsMore = true;
                // One slow redeem or RPC stall used to abandon the whole
                // remaining budget, leaving the round just traded with a single
                // attempt and its winnings unredeemed. Keep retrying until the
                // deadline instead.
                const backoffMs = Math.min(SETTLEMENT_DRAIN_POLL_MS, Math.max(1, deadline - Date.now()));
                if (backoffMs <= 1) break;
                await new Promise<void>(resolveWait => setTimeout(resolveWait, backoffMs));
                continue;
              }
              const state = connection!.platform.account.current();
              const runMarketIds = currentRunMarketIds();
              needsMore = connection!.platform.market.list().some(market => {
                if (!runMarketIds.has(market.id)) return false;
                const tokenIds = new Set(market.instruments.map(instrument => instrument.tokenId));
                const hasActivity = state.positions.some(position => tokenIds.has(position.tokenId) && position.shares > 0)
                  || state.fills.some(fill => tokenIds.has(fill.tokenId) && fill.status !== "FAILED" && fill.shares > 0)
                  || state.orders.some(order => tokenIds.has(order.tokenId)
                    && (["SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(order.status) || order.reconciliationPending));
                if (terminalSettlements.has(market.id) || confirmedSettlements.has(market.id)) return false;
                if (!hasActivity && !pendingSettlements.has(market.id)) return false;
                // Keep polling an ended round while a redemption is pending;
                // a single submitted transaction is not yet a cash receipt.
                return true;
              });
              if (needsMore) {
                const waitMs = Math.min(SETTLEMENT_DRAIN_POLL_MS, Math.max(1, deadline - Date.now()));
                await new Promise<void>(resolveWait => setTimeout(resolveWait, waitMs));
              }
            }
            if (needsMore) reportError("settlement", "settlement_drain_timeout");
          };
          settleEndedMarkets(); settlementTimer = setInterval(() => { settleEndedMarkets(); }, 15_000);
        }
      }
      timer = setInterval(() => {
        try { connection!.platform.ingest({ kind: "timer", ts: Date.now() / 1000 }); }
        catch (error) { primaryFailure ??= error; requestStop("timer_event_failed"); }
      }, options.timerMs);
      // scheme live: every 100 ms a `price` event. livePrice "bybit": the Bybit
      // perp detector's latest trade and measures; "composite": the three perps
      // (live/feeds/composite-price.ts), its d carried as price against openMean60.
      // Nothing when no trade arrived yet (or no venue is fresh).
      const bybit = liveStrategy ? leadFeed?.detectors.bybit : undefined;
      const composite = liveStrategy && livePriceSource === "composite" && leadFeed
        ? { bybit: leadFeed.detectors.bybit!, binance: leadFeed.detectors.binance!, okx: leadFeed.detectors.okx! } : undefined;
      if (bybit) {
        priceTimer = setInterval(() => {
          if (signalReason || primaryFailure) return;
          const nowMs = Date.now();
          let event: Extract<TradingEvent, { kind: "price" }> | undefined;
          if (composite) {
            const c = compositeTick(composite, nowMs);
            if (!c) return;
            event = { kind: "price", assetId: options.assetId, price: c.price, tradeTimeMs: c.tradeTimeMs,
              receivedAtUnix: nowMs / 1000, receivedAtMonoMs: performance.now(), openMean60: c.openMean60,
              ...(c.vol300Bp !== undefined ? { vol300Bp: c.vol300Bp } : {}) };
          } else {
            const m = bybit.measures(nowMs);
            if (m.lastPrice === undefined || m.lastTradeMs === undefined) return;
            event = { kind: "price", assetId: options.assetId, price: m.lastPrice, tradeTimeMs: m.lastTradeMs,
              receivedAtUnix: nowMs / 1000, receivedAtMonoMs: performance.now(),
              ...(m.openMean60 !== undefined ? { openMean60: m.openMean60 } : {}), ...(m.vol300Bp !== undefined ? { vol300Bp: m.vol300Bp } : {}) };
          }
          try { connection!.platform.ingest(event); }
          catch (error) { primaryFailure ??= error; requestStop("price_event_failed"); }
        }, LIVE_PRICE_TICK_MS);
      }
      statusTimer = setInterval(() => {
        try { summary("running"); }
        catch (error) { primaryFailure ??= error; requestStop("status_failed"); }
      }, options.statusSec * 1000);
      summary("running");
      await stopRequested;
    }
  } catch (error) {
    const expectedStopAbort = signalReason && error instanceof Error && error.name === "AbortError";
    if (!expectedStopAbort) {
      primaryFailure = error;
      // Keep the cause: four failed starts on 09-29 left only a phase name, and
      // RPC overload, geo check, clock skew and Gamma timeouts all looked alike (BUGS P2-7).
      reportError(phase, "platform_run_failed", { message: safeErrorMessage(error instanceof Error ? error.message : String(error)) });
    }
  } finally {
    discoveryAbort.abort();
    clearInterval(timer); clearInterval(statusTimer); clearInterval(stopFileTimer);
    clearInterval(discoveryTimer); clearInterval(controlTimer); clearInterval(settlementTimer); clearInterval(priceTimer);
    clearTimeout(discoveryPrewarmStartTimer); clearTimeout(discoveryBoundaryTimer);
    clearInterval(discoveryPrewarmTimer); clearTimeout(discoveryPrewarmStopTimer);
    clearTimeout(durationTimer); clearTimeout(marketTimer);
    for (const marketEndTimer of marketEndTimers.values()) clearTimeout(marketEndTimer);
    for (const targetTimer of targetTimers.values()) clearTimeout(targetTimer);
    targetTimers.clear();
    marketEndTimers.clear();
    // Finish any settlement pass that was already in flight before closing the
    // gateway. Pause new strategy decisions and cancel active orders first so
    // the bounded drain can submit the last round's redeem while the adapter
    // is still connected.
    try {
      await waitForShutdownStage(settlementJob, SHUTDOWN_STAGE_MAX_MS, "settlement_shutdown");
    } catch (error) {
      const timeout = isShutdownTimeout(error, "settlement_shutdown");
      if (!timeout) primaryFailure ??= error;
      reportError("shutdown", timeout ? "settlement_shutdown_timeout" : "settlement_shutdown_failed", {
        message: safeEventMessage(error instanceof Error ? error.message : undefined),
      });
    }
    if (plugin()) {
      plugin()!.setPaused(true);
      // Each stage gets its own guard. Chained in one try, a slow cancel_all
      // skipped both the order drain and the account re-read, so the settlement
      // pass then ran against stale order state and refused to redeem anything
      // (it declines any market with a locally-active order).
      for (const [stage, work] of [
        ["cancel_all", async () => { await connection?.platform.orders.cancelAll(STRATEGY_ID); }],
        ["order_idle", async () => { await connection?.platform.idle(); }],
        ["account_recovery", async () => { await connection?.recoverAccount(); }],
      ] as const) {
        try {
          await waitForShutdownStage(work(), SHUTDOWN_STAGE_MAX_MS, stage);
        } catch (error) {
          const timeout = isShutdownTimeout(error, stage);
          if (!timeout) primaryFailure ??= error;
          reportError("shutdown", timeout ? `${stage}_timeout` : `${stage}_failed`, {
            message: safeEventMessage(error instanceof Error ? error.message : undefined),
          });
        }
      }
    }
    try { await drainSettlements?.(); }
    catch (error) {
      primaryFailure ??= error;
      reportError("settlement", "settlement_drain_failed");
    }
    try {
      await waitForShutdownStage(connection?.stop(signalReason ?? (primaryFailure ? "run_failed" : "run_complete")),
        SHUTDOWN_STAGE_MAX_MS, "platform_shutdown");
    }
    catch (error) {
      primaryFailure ??= error;
      const timeout = isShutdownTimeout(error, "platform_shutdown");
      reportError("shutdown", timeout ? "platform_shutdown_timeout" : "platform_shutdown_failed", {
        message: safeEventMessage(error instanceof Error ? error.message : undefined),
      });
    }
    try { await waitForShutdownStage(discoveryJob, SHUTDOWN_STAGE_MAX_MS, "discovery_shutdown"); }
    catch (error) {
      const timeout = isShutdownTimeout(error, "discovery_shutdown");
      if (!timeout) primaryFailure ??= error;
      reportError("shutdown", timeout ? "discovery_shutdown_timeout" : "discovery_shutdown_failed", {
        message: safeEventMessage(error instanceof Error ? error.message : undefined),
      });
    }
    try { await waitForShutdownStage(settlementJob, SHUTDOWN_STAGE_MAX_MS, "settlement_shutdown_final"); }
    catch (error) {
      const timeout = isShutdownTimeout(error, "settlement_shutdown_final");
      if (!timeout) primaryFailure ??= error;
      reportError("shutdown", timeout ? "settlement_shutdown_timeout" : "settlement_shutdown_failed", {
        message: safeEventMessage(error instanceof Error ? error.message : undefined),
      });
    }
    try { store?.close(); }
    catch (error) {
      primaryFailure ??= error;
      reportError("state_close", "platform_state_close_failed");
    }
    try { leadOrders?.flush(); } catch { /* Observability is outside execution. */ }
    try { liveOrders?.flush(); } catch { /* Observability is outside execution. */ }
    // Rounds still waiting for their official result are written without it
    // (winner null), so a stop never loses the last rounds' flow rows.
    try {
    } catch { /* Observability is outside execution. */ }
    try { summary(primaryFailure ? "failed" : "stopped"); }
    catch (error) { primaryFailure ??= error; }
    try { await journal?.close(); }
    catch (error) {
      primaryFailure ??= error;
      reportError("journal_close", "platform_journal_close_failed");
    }
    unsubscribe?.();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGBREAK", breakSignal);
  }
  if (primaryFailure) throw new Error("platform run failed; see the JSON error phase");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await import("dotenv/config");
  try { await runPlatformCli(process.argv.slice(2)); }
  catch (error) {
    console.error(JSON.stringify({ kind: "platform_error", code: "cli_failed",
      message: error instanceof CliInputError || error instanceof CommanderError
        ? error.message : safeErrorMessage(error instanceof Error ? error.message : String(error))
          ?? "platform could not complete; inspect the phase and local configuration" }));
    process.exitCode = 1;
  }
}
