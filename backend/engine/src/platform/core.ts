import type { AccountSnapshot, Book, CashFlowTracking, CancellationSource, CoreOptions, CoreState, ExecutionTiming, GatewayAck, Instrument, MarketInfo, OrderRecord,
  OrderRequest, Position, RiskView, TradeFill, TradingEvent, VenueStateSource } from "./contracts.js";
import { accountDayKey as dayOf } from "../live/account-day.js";

const EPS = 1e-8;
/** Rounding allowed above a BUY's budget (shares x limit), in USDC. The venue
 * spends at most the signed budget (2026-10-26: 5.176466 x 0.85 = 4.3999961 of
 * 4.40); this only absorbs rounding in the reported trade price and size. */
const BUY_BUDGET_TOLERANCE_USD = 0.01;
/** A trade leg's price is the venue's matched USDC / shares, not a tick: a
 * maker leg at a 0.23 limit came back 0.2300000681417075 (2026-11-14). USDC
 * has 6 decimals, so one unit of rounding moves a leg's price by 1e-6 / shares:
 * a 0.142858 mint leg at a 0.65 limit paid 0.092858 and came back
 * 0.6500020999874001 (2026-11-17). The limit check allows both; a real tick
 * over it is still refused. */
const FILL_PRICE_TOLERANCE = 1e-6;
const USDC_UNIT = 1e-6;
const fillPriceTolerance = (shares: number) => FILL_PRICE_TOLERANCE + USDC_UNIT / shares;
/** Shares trade in steps of 0.01 (official precision table, every tick). */
const SHARE_STEP = 0.01;
const active = (order: OrderRecord) => ["SUBMITTING", "OPEN", "PARTIAL", "UNKNOWN"].includes(order.status);
const reservationPending = (order: OrderRecord) => active(order) || order.reconciliationPending === true;
const copy = <T>(value: T): T => structuredClone(value);
const finite = (value: number) => Number.isFinite(value);
/** Marks a caller-demanded halt. Deliberately avoids the word "reconciliation"
 * so no substring test can mistake it for one this core may clear on its own. */
const OPERATOR_HALT_SUFFIX = "operator halt requires manual release";
const FAK_AWAITS_RECOVERY = "FAK has nothing resting; account recovery reads its trades";

/** Account-wide accounting and execution. No price selection or strategy lifecycle rules. */
export class TradingCore {
  private state: CoreState;
  private instruments = new Map<string, Instrument>();
  private books = new Map<string, Book>();
  private jobs = new Set<Promise<unknown>>();
  private submissions = new Map<string, Promise<OrderRecord>>();
  private submissionRequests = new Map<string, OrderRequest>();
  private cancellations = new Map<string, Promise<OrderRecord>>();
  private preparationTail: Promise<void> = Promise.resolve();
  private fillByKey = new Map<string, TradeFill>();
  private fillIndexByKey = new Map<string, number>();
  /** One venue trade can match SEVERAL of our resting orders (the ladder rests
   * same-token rungs at one price), and the venue then reports one maker leg per
   * matched order, all sharing the trade id. Track every order a trade touched
   * rather than assuming a single one. */
  private fillOrderByTradeId = new Map<string, Set<string>>();
  /** Last bid ever seen per token, so a position stays markable when the book
   * goes quiet. Without it an illiquid position is valued at cost and reports no
   * loss, which is exactly when the daily-loss halt must still fire. */
  private lastBidByToken = new Map<string, number>();
  private clock: () => number;
  private stopped = false;
  private recovering = false;
  /** Markets being reconciled; an empty set means all markets are available. */
  private recoveringMarkets = new Set<string>();

  constructor(private readonly options: CoreOptions) {
    this.clock = options.now ?? (() => Date.now() / 1000);
    for (const n of Object.values(options.limits)) {
      if (n == null) continue;
      if (!finite(n) || n <= 0) throw new Error("hard limits must be positive and finite");
    }
    if (!Number.isInteger(options.limits.maxOpenOrders)) throw new Error("maxOpenOrders must be an integer");
    this.validateAccount(options.account);
    this.register(options.instruments);
    const initial = options.account;
    // Valued like updateRisk's equity (markValue): at cost, a held position
    // opened a restored day with a fake gain or loss (review C F3). No book
    // is known yet, so the venue mark is the price; without one, the cost.
    const equity = initial.cashUsd + initial.positions.reduce((n, p) =>
      n + (p.markPrice != null ? p.shares * p.markPrice : p.costUsd), 0);
    this.state = options.restored ? copy(options.restored) : {
      schemaVersion: 1, accountId: initial.accountId, accountAt: initial.at, cashAt: initial.cashAt ?? initial.at, mode: options.adapters.gateway.mode,
      cashUsd: initial.cashUsd, positions: copy(initial.positions), orders: copy(initial.openOrders), fills: [], quarantinedOrderIds: [],
      risk: { halted: false, day: dayOf(this.clock()), baselineAt: initial.at,
        baselineAccountAt: initial.cashAt ?? initial.at,
        baselineEquityUsd: equity, equityUsd: equity, dailyPnlUsd: 0, occupiedUsd: 0, availableUsd: 0 },
    };
    if (this.state.schemaVersion !== 1 || this.state.accountId !== initial.accountId
      || this.state.mode !== options.adapters.gateway.mode) throw new Error("platform state identity mismatch");
    if (this.state.accountAt !== undefined && (!finite(this.state.accountAt) || this.state.accountAt < 0)) {
      throw new Error("invalid persisted account snapshot time");
    }
    this.state.accountAt ??= initial.at;
    this.state.cashAt ??= this.state.accountAt;
    if (!finite(this.state.cashAt) || this.state.cashAt < 0 || this.state.cashAt > this.state.accountAt + EPS) {
      throw new Error("invalid persisted cash observation time");
    }
    this.validateAccount({ ...initial, cashUsd: this.state.cashUsd, positions: this.state.positions,
      openOrders: this.state.orders });
    if (!Array.isArray(this.state.fills) || !this.state.risk || typeof this.state.risk.halted !== "boolean"
      || !/^\d{4}-\d{2}-\d{2}$/.test(this.state.risk.day)
      || ![this.state.risk.baselineAt, this.state.risk.baselineEquityUsd].every(finite)) {
      throw new Error("invalid persisted platform state");
    }
    this.state.quarantinedOrderIds ??= [];
    if (!Array.isArray(this.state.quarantinedOrderIds)
      || this.state.quarantinedOrderIds.some(id => typeof id !== "string" || !id)
      || new Set(this.state.quarantinedOrderIds).size !== this.state.quarantinedOrderIds.length
      || this.state.quarantinedOrderIds.some(id => !this.state.orders.some(order => order.orderId === id))) {
      throw new Error("invalid persisted quarantined orders");
    }
    this.state.risk.baselineAccountAt ??= this.state.risk.baselineAt;
    if (!finite(this.state.risk.baselineAccountAt) || this.state.risk.baselineAccountAt < 0) throw new Error("invalid persisted cash baseline time");
    if (this.state.risk.dailyPeakPnlUsd !== undefined && !finite(this.state.risk.dailyPeakPnlUsd)) throw new Error("invalid persisted daily peak");
    this.state.cashFlowTracking ??= { baselineAt: options.restored ? this.state.risk.baselineAt : initial.cashAt ?? initial.at, complete: false,
      reason: "external_cash_flow_coverage_unavailable", appliedFlows: [] };
    if (this.state.risk.reason === "platform stopped") {
      this.state.risk.halted = false; delete this.state.risk.reason;
    }
    this.validateCashFlowTracking(this.state.cashFlowTracking);
    if (!options.restored) this.applyCashFlowEvidence(this.state, initial);
    // A restored state from an earlier day holds that day's cash; the start-up
    // read is today's. Open the new day at the read's equity, not at the stale
    // cash updateRisk() would otherwise value (2026-10-26: a 10-02 baseline of
    // 209.53 against a 164.35 balance, -45.18 from the first second). A restart
    // within the day keeps the day's start.
    if (options.restored && this.state.risk.day !== dayOf(this.clock())) {
      const risk = this.state.risk;
      risk.day = dayOf(this.clock()); risk.baselineAt = this.clock(); risk.baselineEquityUsd = equity;
      risk.baselineAccountAt = initial.cashAt ?? initial.at;
      risk.dailyPeakPnlUsd = 0;
      if (this.isStopLineReason(risk.reason)) { risk.halted = false; delete risk.reason; }
    }
    this.state.fills.forEach((fill, index) => {
      if (!fill.tradeId || !fill.orderId) throw new Error("invalid persisted fill identity");
      // Distinct legs of one trade are distinct fills, keyed by (tradeId, orderId)
      // below; only a repeat of the SAME pair is a duplicate.
      const legs = this.fillOrderByTradeId.get(fill.tradeId) ?? new Set<string>();
      if (legs.has(fill.orderId)) throw new Error("duplicate persisted trade identity");
      legs.add(fill.orderId);
      this.fillOrderByTradeId.set(fill.tradeId, legs);
      const key = this.fillKey(fill);
      this.fillByKey.set(key, fill);
      this.fillIndexByKey.set(key, index);
    });
    for (const order of this.state.orders) {
      if (order.status !== "SUBMITTING") continue;
      if (order.identityProtocol === "signed-before-post" && !order.prepared) {
        // In this protocol HTTP cannot begin until the signed identity commit.
        order.status = "REJECTED"; order.error = "process interrupted before signed submission";
        order.reservedUsd = 0; order.reservedShares = 0; order.reconciliationPending = false;
      } else {
        // A restored process has no in-memory submission promise to await. A
        // durable order identity means the POST may already have reached the
        // venue, so continue through UNKNOWN/reconciliation instead of leaving
        // stop() stuck on an ACK that can never arrive in this process.
        order.status = "UNKNOWN";
        order.error ??= "process interrupted before order acknowledgement";
      }
    }
    // Restored in-flight requests must be reconciled with the venue before another submission.
    if (options.restored && this.state.orders.some(order => active(order) && !this.isOrderQuarantined(order.orderId ?? ""))) {
      this.state.risk.halted = true;
      this.state.risk.reason = "restored orders require reconciliation";
    }
    this.updateRisk();
  }

  private validateAccount(account: AccountSnapshot): void {
    if (!account.complete || !account.accountId || !finite(account.at) || !finite(account.cashUsd)
      || account.at < 0 || (account.cashAt !== undefined && (!finite(account.cashAt) || account.cashAt < 0 || account.cashAt > account.at + EPS))
      || account.cashUsd < 0 || !Array.isArray(account.positions) || !Array.isArray(account.openOrders)) {
      throw new Error("complete ordinary account balance, positions and orders are required");
    }
    const coverage = account.cashFlowCoverage;
    if (coverage && (!Number.isSafeInteger(coverage.fromBlock) || coverage.fromBlock < 0
      || !Number.isSafeInteger(coverage.toBlock) || coverage.toBlock < coverage.fromBlock
      || !finite(coverage.fromAt) || !finite(coverage.toAt) || coverage.fromAt < 0 || coverage.toAt < coverage.fromAt
      || typeof coverage.complete !== "boolean")) throw new Error("invalid cash flow coverage");
    if (account.externalFlows !== undefined && (!Array.isArray(account.externalFlows) || !coverage)) {
      throw new Error("external flows require a coverage interval");
    }
    const flowIds = new Set<string>();
    for (const flow of account.externalFlows ?? []) {
      if (!flow.id || flowIds.has(flow.id) || !["deposit", "withdrawal"].includes(flow.kind)
        || !finite(flow.amountUsd) || flow.amountUsd <= 0 || !Number.isSafeInteger(flow.block)
        || flow.block < coverage!.fromBlock || flow.block > coverage!.toBlock
        || !finite(flow.at) || flow.at < coverage!.fromAt || flow.at > coverage!.toAt || flow.at > (account.cashAt ?? account.at) + EPS
        || !/^0x[0-9a-f]{64}$/i.test(flow.transactionHash)) throw new Error("invalid external cash flow evidence");
      flowIds.add(flow.id);
    }
    const tokens = new Set<string>();
    for (const p of account.positions) {
      if (!p.tokenId || tokens.has(p.tokenId) || ![p.shares, p.costUsd, p.realizedPnlUsd].every(finite)
        || p.shares < 0 || p.costUsd < 0) throw new Error("invalid account position");
      tokens.add(p.tokenId);
    }
    const clientIds = new Set<string>(), orderIds = new Set<string>();
    for (const o of account.openOrders) {
      if (!o.clientOrderId || !o.tokenId || !["BUY", "SELL"].includes(o.direction)
        || !o.strategyId || clientIds.has(o.clientOrderId) || orderIds.has(o.clientOrderId)
        || (o.orderId && (orderIds.has(o.orderId) || clientIds.has(o.orderId)))
        || !["SUBMITTING", "OPEN", "PARTIAL", "FILLED", "CANCELLED", "REJECTED", "UNKNOWN"].includes(o.status)
        || !["GTC", "FOK", "FAK"].includes(o.timeInForce) || typeof o.postOnly !== "boolean"
        || ![o.shares, o.price, o.filledShares, o.reservedUsd, o.reservedShares, o.createdAt, o.updatedAt].every(finite)
        || o.shares <= 0 || o.price <= 0 || o.price >= 1 || o.filledShares < 0
        // A BUY is bounded by its budget, checked per fill (applyFill): a
        // better price buys more shares than it asked for.
        || (o.direction === "SELL" && o.filledShares > o.shares + EPS) || o.reservedUsd < 0 || o.reservedShares < 0
        || (o.reconciliationPending !== undefined && typeof o.reconciliationPending !== "boolean")
        || (o.cancelRequestedAt !== undefined && (!finite(o.cancelRequestedAt) || o.cancelRequestedAt < 0))
        || (o.cancelAckAt !== undefined && (!finite(o.cancelAckAt) || o.cancelAckAt < 0))
        || (o.cancelAckLatencyMs !== undefined && (!finite(o.cancelAckLatencyMs) || o.cancelAckLatencyMs < 0))
        || (o.venueStatusAt !== undefined && (!finite(o.venueStatusAt) || o.venueStatusAt < 0))
        || (o.venueStatusLatencyMs !== undefined && (!finite(o.venueStatusLatencyMs) || o.venueStatusLatencyMs < 0))
        || (o.venueStatusAfterAckLatencyMs !== undefined && (!finite(o.venueStatusAfterAckLatencyMs) || o.venueStatusAfterAckLatencyMs < 0))
        || (o.httpAckAt !== undefined && (!finite(o.httpAckAt) || o.httpAckAt < 0))
        || (o.venueReplyAt !== undefined && (!finite(o.venueReplyAt) || o.venueReplyAt < 0))
        || (o.postSentAt !== undefined && (!finite(o.postSentAt) || o.postSentAt < 0))
        || (o.venueStatusSource !== undefined && !["http_ack", "user_ws", "account_read"].includes(o.venueStatusSource))
        || (o.cancellationSource !== undefined && !["local_http", "user_ws", "account_read"].includes(o.cancellationSource))
        || [o.signLatencyMs, o.ackLatencyMs, o.totalLatencyMs, o.triggerToPostLatencyMs, o.reactionLatencyMs,
          o.riskMetadataLatencyMs, o.l2HeaderLatencyMs, o.responseHeadersLatencyMs, o.responseBodyLatencyMs,
          o.postLatencyMs, o.decisionToPostLatencyMs, o.durableCommitLatencyMs]
          .some(value => value !== undefined && (!finite(value) || value < 0))
        || (o.failurePhase !== undefined && !["risk_metadata", "signing", "post"].includes(o.failurePhase))
        || (o.cancelAckAt !== undefined && o.cancelRequestedAt === undefined)
        || (o.cancelAckLatencyMs !== undefined && o.cancelAckAt === undefined)
        || (reservationPending(o) && o.direction === "BUY" && o.reservedUsd + EPS < (o.shares - o.filledShares) * o.price)
        || (reservationPending(o) && o.direction === "SELL" && Math.abs(o.reservedShares - (o.shares - o.filledShares)) > EPS)
        || (!reservationPending(o) && (o.reservedUsd > EPS || o.reservedShares > EPS))) {
        throw new Error("invalid account order");
      }
      clientIds.add(o.clientOrderId); if (o.orderId) orderIds.add(o.orderId);
    }
  }

  private validateCashFlowTracking(tracking: CashFlowTracking): void {
    if (!finite(tracking.baselineAt) || tracking.baselineAt < 0 || typeof tracking.complete !== "boolean"
      || !Array.isArray(tracking.appliedFlows) || new Set(tracking.appliedFlows.map(flow => flow.id)).size !== tracking.appliedFlows.length
      || (tracking.cursorBlock != null && (!Number.isSafeInteger(tracking.cursorBlock) || tracking.cursorBlock < 0))
      || (tracking.baselineBlock != null && (!Number.isSafeInteger(tracking.baselineBlock) || tracking.baselineBlock < 0))
      || (tracking.coveredThroughAt != null && (!finite(tracking.coveredThroughAt) || tracking.coveredThroughAt < 0))) {
      throw new Error("invalid persisted cash flow tracking");
    }
    for (const flow of tracking.appliedFlows) {
      if (!flow.id || !["deposit", "withdrawal"].includes(flow.kind) || !finite(flow.amountUsd) || flow.amountUsd <= 0
        || !Number.isSafeInteger(flow.block) || flow.block < 0 || !finite(flow.at) || flow.at < 0
        || !/^0x[0-9a-f]{64}$/i.test(flow.transactionHash)) throw new Error("invalid persisted external cash flow");
    }
  }

  private applyCashFlowEvidence(next: CoreState, account: AccountSnapshot): void {
    const tracking = next.cashFlowTracking!;
    const coverage = account.cashFlowCoverage;
    if (!coverage) {
      tracking.complete = false;
      tracking.reason = "external_cash_flow_coverage_unavailable";
      return;
    }
    if (coverage.reason === "confirmation_window_empty" && tracking.cursorBlock !== undefined
      && coverage.toBlock <= tracking.cursorBlock && !(account.externalFlows?.length)) return;
    for (const flow of account.externalFlows ?? []) {
      const previous = tracking.appliedFlows.find(item => item.id === flow.id);
      if (previous) {
        if (["kind", "amountUsd", "block", "at", "transactionHash"].some(key =>
          previous[key as keyof typeof previous] !== flow[key as keyof typeof flow])) throw new Error("external cash flow identity changed");
        continue;
      }
      if (flow.at <= tracking.baselineAt) continue;
      tracking.appliedFlows.push(copy(flow));
      // A day-boundary baseline already includes account reads at/before this
      // observation. Late confirmations must not shift the new day twice.
      if (flow.at > (next.risk.baselineAccountAt ?? next.risk.baselineAt)) {
        next.risk.baselineEquityUsd += flow.kind === "deposit" ? flow.amountUsd : -flow.amountUsd;
      }
    }
    const contiguous = tracking.cursorBlock === undefined
      ? coverage.fromAt <= tracking.baselineAt + EPS
      : coverage.fromBlock <= tracking.cursorBlock + 1;
    if (tracking.baselineBlock === undefined && coverage.fromAt > 0 && coverage.fromAt <= tracking.baselineAt + EPS) {
      // Retain a located start block even if later transfer classification is
      // incomplete; repeated reads need not binary-search the chain again.
      tracking.baselineBlock = coverage.fromBlock;
    }
    if (coverage.complete && contiguous) {
      tracking.baselineBlock ??= coverage.fromBlock;
      if (tracking.cursorBlock === undefined || coverage.toBlock >= tracking.cursorBlock) {
        tracking.cursorBlock = coverage.toBlock; tracking.coveredThroughAt = coverage.toAt;
      }
      tracking.complete = true; tracking.reason = coverage.reason;
    } else {
      tracking.complete = false;
      tracking.reason = !contiguous ? "external_cash_flow_scan_gap" : coverage.reason ?? "external_cash_flow_classification_incomplete";
    }
  }

  register(instruments: Instrument[]): void {
    for (const item of instruments) {
      if (!item.tokenId || !item.marketId || !finite(item.tickSize) || item.tickSize <= 0
        || item.tickSize >= 1 || !finite(item.minOrderSize) || item.minOrderSize <= 0) {
        throw new Error("invalid instrument rules");
      }
      this.instruments.set(item.tokenId, copy(item));
    }
  }

  instrument(tokenId: string): Instrument | undefined {
    const value = this.instruments.get(tokenId);
    return value && copy(value);
  }

  mark(book: Book): boolean {
    return this.markBatch([book]);
  }

  /** Validate and apply one venue frame as a single state transition. */
  markBatch(books: readonly Book[]): boolean {
    if (!books.length || new Set(books.map(book => book.tokenId)).size !== books.length) return false;
    const staged = new Map(this.books);
    for (const book of books) {
      if (!this.validBook(book, staged.get(book.tokenId))) return false;
      staged.set(book.tokenId, copy(book));
    }
    // Stage a single cloned map and publish it only after every book passes
    // validation. This keeps the bilateral update atomic while avoiding a
    // second clone/write pass on every websocket frame.
    this.books = staged;
    for (const book of books) {
      if (book.bid != null) this.lastBidByToken.set(book.tokenId, book.bid);
    }
    this.updateRisk();
    return true;
  }

  private validBook(book: Book, previous?: Book): boolean {
    if (!this.instruments.has(book.tokenId) || !finite(book.ts) || book.ts < (previous?.ts ?? -Infinity)) return false;
    if ([book.bid, book.ask].some(p => p != null && (!finite(p) || p < 0 || p > 1))
      || [book.bidSize, book.askSize].some(s => s != null && (!finite(s) || s < 0))
      || (book.bid != null && book.ask != null && book.bid > book.ask)
      || !this.validDepth(book.bids, true) || !this.validDepth(book.asks, false)
      || (book.bid != null && book.bids?.[0] != null && Math.abs(book.bid - book.bids[0][0]) > EPS)
      || (book.ask != null && book.asks?.[0] != null && Math.abs(book.ask - book.asks[0][0]) > EPS)
      || (book.bidSize != null && book.bids?.[0] != null && Math.abs(book.bidSize - book.bids[0][1]) > EPS)
      || (book.askSize != null && book.asks?.[0] != null && Math.abs(book.askSize - book.asks[0][1]) > EPS)
      || (book.sourceAgeMs != null && !finite(book.sourceAgeMs))
      || (book.processingLatencyMs != null && (!finite(book.processingLatencyMs) || book.processingLatencyMs < 0))) return false;
    return true;
  }

  private validDepth(levels: Book["bids"], descending: boolean): boolean {
    if (levels == null) return true;
    if (!Array.isArray(levels)) return false;
    let previous: number | undefined;
    return levels.every(level => {
      if (!Array.isArray(level) || level.length !== 2 || !finite(level[0]) || !finite(level[1])
        || level[0] <= 0 || level[0] >= 1 || level[1] <= 0) return false;
      if (previous != null && (descending ? level[0] >= previous : level[0] <= previous)) return false;
      previous = level[0];
      return true;
    });
  }

  snapshot(): CoreState { this.updateRisk(); return copy(this.state); }
  /** Drop ended, fully settled markets from the live state: their market
   * record, orders, fills, empty positions and indexes. The caller decides
   * which (cli pruneSettledHistory, the start-up rule); every persist copies
   * the whole state, so a run that kept them all grew slower each round. */
  forgetMarkets(marketIds: ReadonlySet<string>): void {
    if (!marketIds.size) return;
    const now = this.clock();
    const markets = (this.state.markets ?? []).filter(market => marketIds.has(market.id));
    if (markets.length !== marketIds.size || markets.some(market => market.endsAt > now)) {
      throw new Error("forgetMarkets: every market must be known and ended");
    }
    const tokens = new Set(markets.flatMap(market => market.instruments.map(instrument => instrument.tokenId)));
    if (this.state.orders.some(order => tokens.has(order.tokenId) && reservationPending(order))
      || this.state.positions.some(position => tokens.has(position.tokenId) && position.shares > EPS)
      || this.state.fills.some(fill => tokens.has(fill.tokenId) && fill.status && !["CONFIRMED", "FAILED"].includes(fill.status))) {
      throw new Error("forgetMarkets: a market still has an order, position or unsettled fill");
    }
    const orderIds = new Set(this.state.orders.filter(order => tokens.has(order.tokenId)).map(order => order.orderId));
    this.state.markets = (this.state.markets ?? []).filter(market => !marketIds.has(market.id));
    this.state.orders = this.state.orders.filter(order => !tokens.has(order.tokenId));
    this.state.fills = this.state.fills.filter(fill => !tokens.has(fill.tokenId));
    this.state.positions = this.state.positions.filter(position => !tokens.has(position.tokenId));
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(id => !orderIds.has(id));
    for (const token of tokens) { this.instruments.delete(token); this.books.delete(token); this.lastBidByToken.delete(token); }
    this.reindexFills();
    this.persist();
  }
  /** Public account view includes the in-memory recovery gate without persisting it. */
  view(): CoreState { this.updateRisk(); return copy({ ...this.state, risk: this.recoveryRisk() }); }
  setRecovering(recovering: boolean, marketIds?: readonly string[]): void {
    this.recovering = recovering;
    this.recoveringMarkets = recovering
      ? new Set(marketIds ?? ["*"])
      : new Set<string>();
  }
  /** Operator/caller-demanded halt. Unlike the scoped reconciliation halts this
   * core raises for itself, it is NEVER cleared automatically: the caller
   * declared the account unsafe, so only an explicit clear may release it. */
  requireReconciliation(reason: string): void {
    this.state.risk.halted = true;
    this.state.risk.reason = `${reason}: ${OPERATOR_HALT_SUFFIX}`;
    this.persist(true);
  }
  isOrderQuarantined(id: string): boolean { return this.state.quarantinedOrderIds?.includes(id) === true; }
  private refreshReconciliationRisk(): void {
    const blockedMarketIds = this.reconciliationMarketIds();
    const unmapped = this.hasUnmappedReconciliation();
    this.state.risk.blockedMarketIds = blockedMarketIds;
    this.state.risk.reconciliationRequired = this.state.orders.some(candidate =>
      ["SUBMITTING", "UNKNOWN"].includes(candidate.status) || candidate.reconciliationPending === true);
    // An unresolved order reserves only its own market's capital.  Do not
    // turn a delayed venue response for one five-minute round into a global
    // strategy halt that suppresses the next round.
    if (unmapped && (!this.state.risk.reason || this.isScopedReconciliationReason(this.state.risk.reason))) {
      this.state.risk.halted = true;
      this.state.risk.reason = "unknown order requires reconciliation";
    } else if (this.state.orders.some(candidate => candidate.status === "SUBMITTING"
        // Our own POST in flight is not a restored order. A WS "live" arriving
        // before the ACK (the norm here) used to reach this branch and halt the
        // whole account until a recovery happened to succeed. Orders restored
        // from disk never reach it as SUBMITTING: the constructor (:104-118)
        // turns them into UNKNOWN or REJECTED, and a mapped UNKNOWN is then
        // blocked per market by updateRisk rather than halting globally.
        && !this.submissions.has(candidate.clientOrderId))
      && (!this.state.risk.reason || this.isScopedReconciliationReason(this.state.risk.reason))) {
      this.state.risk.halted = true;
      this.state.risk.reason = "restored orders require reconciliation";
    } else if (blockedMarketIds.length > 0 && this.isScopedReconciliationReason(this.state.risk.reason)) {
      this.state.risk.halted = false;
      delete this.state.risk.reason;
    } else if (blockedMarketIds.length === 0 && !unmapped && this.state.risk.reason?.includes("reconciliation")
      && !(this.state.risk.reason === "restored orders require reconciliation" && this.state.orders.some(active))) {
      this.state.risk.halted = false;
      delete this.state.risk.reason;
    }
  }
  private reconciliationMarketIds(): string[] {
    return [...new Set(this.reconciliationCandidates()
      .filter(candidate => !this.localCancellationPending(candidate))
      .map(candidate => this.instruments.get(candidate.tokenId)?.marketId)
      .filter((id): id is string => !!id))];
  }
  private reconciliationCandidates(): OrderRecord[] {
    return this.state.orders.filter(candidate => (candidate.status === "UNKNOWN" || candidate.reconciliationPending === true)
      && !this.isOrderQuarantined(candidate.orderId ?? "")
      && !["canceled", "cancelled", "expired"].includes(candidate.venueStatus ?? ""));
  }
  private hasUnmappedReconciliation(): boolean {
    return this.reconciliationCandidates()
      .filter(candidate => !this.localCancellationPending(candidate))
      .some(candidate => !this.instruments.get(candidate.tokenId)?.marketId);
  }
  /**
   * A successful local cancel ACK proves the order is no longer open. Keep its
   * reservation until the user stream/account read settles any raced fill, but
   * do not stop the whole market while that evidence arrives.
   */
  private localCancellationPending(order: OrderRecord): boolean {
    return order.status === "CANCELLED" && order.reconciliationPending === true
      && order.cancellationSource === "local_http" && order.cancelAckAt !== undefined;
  }
  private isScopedReconciliationReason(reason: string | undefined): boolean {
    // An operator-demanded halt is never self-clearing. It used to end with
    // "reconciliation required", which the trailing substring test below treated
    // as scoped, so the next refresh silently resumed trading on a condition the
    // caller had declared unsafe.
    if (reason?.endsWith(OPERATOR_HALT_SUFFIX)) return false;
    return reason === "unknown order requires reconciliation"
      || reason === "signed identity requires reconciliation"
      || reason === "failed trade requires reconciliation"
      || reason === "restored orders require reconciliation"
      || reason?.includes("reconciliation required") === true;
  }
  private recoveryRisk(): RiskView {
    if (!this.recovering) return this.state.risk;
    const blockedMarketIds = [...new Set([...(this.state.risk.blockedMarketIds ?? []),
      ...[...this.recoveringMarkets].filter(id => id !== "*")])];
    return this.recoveringMarkets.has("*")
      ? { ...this.state.risk, halted: true, reason: "账户恢复中", blockedMarketIds }
      : { ...this.state.risk,
          ...(this.isScopedReconciliationReason(this.state.risk.reason) ? { halted: false } : {}),
          blockedMarketIds };
  }
  private marketReconciliationBlocked(tokenId: string): boolean {
    if (this.hasUnmappedReconciliation()) return true;
    const marketId = this.instruments.get(tokenId)?.marketId;
    return marketId != null && (this.reconciliationMarketIds().includes(marketId)
      || this.recoveringMarkets.has("*") || this.recoveringMarkets.has(marketId));
  }
  /**
   * Keep an UNKNOWN order and its reservation, but stop a temporarily
   * unavailable detail endpoint from permanently blocking new verification.
   * The caller must have a complete authenticated open-order snapshot and no
   * terminal venue evidence before invoking this method.
   */
  quarantineUnknown(id: string, reason = "order detail unavailable; venue outcome pending"): boolean {
    const order = this.find(id);
    if (!order?.orderId || order.status !== "UNKNOWN"
      || ["canceled", "cancelled", "expired"].includes(order.venueStatus ?? "")) return false;
    this.state.quarantinedOrderIds ??= [];
    if (!this.state.quarantinedOrderIds.includes(order.orderId)) this.state.quarantinedOrderIds.push(order.orderId);
    order.reconciliationPending = true;
    order.error = reason;
    this.refreshReconciliationRisk();
    const result = this.notify(order, true);
    return result.orderId === order.orderId;
  }
  /**
   * Drop a quarantined UNKNOWN from the local active ledger after a complete
   * account and trade read proves that it has no venue-visible consequence.
   * This is deliberately a local abandonment, never a venue cancellation.
   */
  abandonUnknown(id: string, reason = "account snapshot confirmed no open order, position, or fill", persist = true): boolean {
    const order = this.find(id);
    // A FAILED leg was reversed: it is not a fill (review C F2).
    if (!order?.orderId || order.status !== "UNKNOWN" || !this.isOrderQuarantined(order.orderId)
      || order.filledShares > EPS || this.state.fills.some(fill => fill.orderId === order.orderId && fill.shares > EPS
        && fill.status !== "FAILED")) return false;
    const { orderId, clientOrderId, strategyId } = order;
    this.state.orders = this.state.orders.filter(candidate => candidate.orderId !== orderId);
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(candidate => candidate !== orderId);
    this.refreshReconciliationRisk();
    this.updateRisk();
    if (persist) this.persist(true);
    this.emit({ kind: "error", strategyId, clientOrderId, orderId, code: "order_abandoned", message: reason });
    return true;
  }
  /**
   * End an order the venue reports MATCHED that a complete open-order read no
   * longer lists. The venue refuses to cancel such an order (2026-10-14: a GTC
   * hedge filled 9 of 13 at the round's end; the cancel came back without it,
   * the order went UNKNOWN and was retried every second with its reservation
   * held and its market blocked). It is finished: the matched part is filled
   * and the rest never trades. Only when the venue's matched size equals the
   * fills we hold and every one of them is settled; otherwise a fill is still
   * on its way and the order stays open. The caller supplies the venue detail.
   */
  closeMatched(id: string, venueMatchedShares: number): boolean {
    const order = this.find(id);
    if (!order?.orderId || !["UNKNOWN", "OPEN", "PARTIAL"].includes(order.status)
      || !finite(venueMatchedShares) || Math.abs(venueMatchedShares - order.filledShares) > EPS) return false;
    const fills = this.state.fills.filter(fill => fill.orderId === order.orderId && fill.shares > EPS && fill.status !== "FAILED");
    if (fills.some(fill => fill.status !== undefined && fill.status !== "CONFIRMED")) return false;
    order.status = order.filledShares >= order.shares - EPS ? "FILLED" : "CANCELLED";
    order.venueStatus = "matched";
    order.venueStatusSource = "account_read";
    order.venueStatusAt = this.clock();
    order.reconciliationPending = false;
    order.reservedUsd = 0; order.reservedShares = 0;
    order.error = "venue reports matched and no longer open; unfilled rest is void";
    order.updatedAt = Math.max(order.updatedAt, this.clock());
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
    this.refreshReconciliationRisk();
    this.updateRisk();
    this.notify(order, true);
    return true;
  }
  /**
   * End a quarantined UNKNOWN on trade evidence alone, when the venue's order
   * detail keeps failing (2026-12-11 07:35, account 2: a BUY 5 matched 1.354167
   * CONFIRMED and 3.64 FAILED; the cancel was never confirmed and the detail
   * lookup answered "unavailable" for hours, so neither closeMatched nor
   * closeSpent nor abandonUnknown could end it and its market stayed blocked).
   * Only with a complete trade scan for the order, a complete open-order read
   * (at or after the order) that does not list it, every leg terminal
   * (CONFIRMED or FAILED), at least one CONFIRMED leg, and the order older
   * than `minAgeSec`: the confirmed part is filled, the rest void. An order
   * without a real fill is left to abandonUnknown, which also checks the
   * position. The caller supplies the evidence.
   */
  closeSettled(id: string, evidence: { tradeScanComplete: boolean; open: boolean; accountAt: number; now?: number },
    minAgeSec = 5 * 60): boolean {
    const order = this.find(id);
    if (!order?.orderId || order.status !== "UNKNOWN" || !this.isOrderQuarantined(order.orderId)) return false;
    const now = evidence.now ?? this.clock();
    if (!evidence.tradeScanComplete || evidence.open || !(evidence.accountAt + 1e-8 >= order.createdAt)
      || now - order.createdAt < minAgeSec) return false;
    const legs = this.state.fills.filter(fill => fill.orderId === order.orderId && fill.shares > EPS);
    if (legs.some(fill => fill.status !== undefined && fill.status !== "CONFIRMED" && fill.status !== "FAILED")) return false;
    const confirmed = legs.filter(fill => fill.status !== "FAILED").reduce((sum, fill) => sum + fill.shares, 0);
    if (!(confirmed > EPS) || Math.abs(confirmed - order.filledShares) > EPS) return false;
    order.status = order.filledShares >= order.shares - EPS ? "FILLED" : "CANCELLED";
    order.reconciliationPending = false;
    order.reservedUsd = 0; order.reservedShares = 0;
    order.error = "every trade settled (confirmed or failed) and not open; unfilled rest is void";
    order.updatedAt = Math.max(order.updatedAt, this.clock());
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
    this.refreshReconciliationRisk();
    this.updateRisk();
    this.notify(order, true);
    return true;
  }
  /** A BUY signs a USD budget (shares x limit). Spent to under one share step
   * at the limit, nothing it has left can trade: it is filled (2026-11-14
   * 19:05: a rest order matched 4.99753 of 5 at 0.23, the venue reported it
   * matched and refused the cancel; it stayed UNKNOWN). */
  private buyBudgetLeftUsd(order: OrderRecord): number {
    let spent = 0, recorded = 0;
    for (const item of this.state.fills) {
      if (item.orderId !== order.orderId || item.status === "FAILED") continue;
      spent += item.shares * item.price; recorded += item.shares;
    }
    // Matched shares without a fill record (an order imported from the account
    // read carries the venue's size_matched only) spent at most the limit.
    spent += Math.max(0, order.filledShares - recorded) * order.price;
    return Math.max(0, order.shares * order.price - spent);
  }
  /** A BUY's reservation: its unspent budget, never under the unfilled shares
   * at the limit (validateAccount's floor; a fill a hair over the limit spends
   * more than shares x limit), plus the fee estimate of what is left. */
  private buyReservationUsd(order: OrderRecord, feeUsd: number): number {
    return Math.max(this.buyBudgetLeftUsd(order), Math.max(0, order.shares - order.filledShares) * order.price) + feeUsd;
  }
  private buyBudgetSpent(order: OrderRecord): boolean {
    return order.direction === "BUY" && !!order.orderId && order.filledShares > EPS
      && this.buyBudgetLeftUsd(order) < SHARE_STEP * order.price - EPS;
  }
  /** End a BUY the venue reports matched, that a complete open-order read no
   * longer lists, whose budget is spent (buyBudgetSpent) and whose every fill
   * is settled: filled. The order detail is not needed (2026-11-14 19:05: the
   * lookup kept failing for that order). */
  closeSpent(id: string): boolean {
    const order = this.find(id);
    if (!order?.orderId || !["UNKNOWN", "OPEN", "PARTIAL"].includes(order.status) || order.venueStatus !== "matched"
      || order.direction !== "BUY" || !this.buyBudgetSpent(order)) return false;
    const fills = this.state.fills.filter(fill => fill.orderId === order.orderId && fill.shares > EPS && fill.status !== "FAILED");
    if (fills.some(fill => fill.status !== undefined && fill.status !== "CONFIRMED")) return false;
    order.status = "FILLED";
    order.reconciliationPending = false;
    order.reservedUsd = 0; order.reservedShares = 0;
    order.error = "venue reports matched; budget spent, nothing left to trade";
    order.updatedAt = Math.max(order.updatedAt, this.clock());
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
    this.refreshReconciliationRisk();
    this.updateRisk();
    this.notify(order, true);
    return true;
  }
  /** A FAK never rests on the book. Answered `matched`, it is over once every
   * trade the answer named is applied. */
  private matchedFakComplete(order: OrderRecord): boolean {
    return order.timeInForce === "FAK" && order.venueStatus === "matched" && !!order.orderId && !!order.tradeIds?.length
      && order.tradeIds.every(tradeId => {
        const fill = this.fillByKey.get(JSON.stringify([tradeId, order.orderId]));
        return fill !== undefined && fill.status !== "FAILED";
      });
  }
  /** End a finished FAK: what it bought stays, the unfilled rest is void. */
  private voidFakRest(order: OrderRecord): void {
    order.status = order.filledShares >= order.shares - EPS ? "FILLED" : "CANCELLED";
    if (order.status === "CANCELLED") order.error = "FAK matched; unfilled rest is void";
    order.reconciliationPending = false;
    order.reservedUsd = 0; order.reservedShares = 0;
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
    this.refreshReconciliationRisk();
  }
  /** Flush a state mutation that was intentionally held until synchronous observers updated their state. */
  commit(): void { this.persist(true); }
  /** Background funding scans do not replace the live cash/position ledger.
   * A newly classified deposit/withdrawal requests an ordinary reconciliation. */
  observeCashFlowCoverage(account: AccountSnapshot): boolean {
    this.validateAccount(account);
    if (account.accountId !== this.state.accountId) throw new Error("cash flow account identity mismatch");
    if (account.at < (this.state.accountAt ?? -Infinity) || (account.cashAt ?? account.at) < (this.state.cashAt ?? -Infinity)) return true;
    const tracking = this.state.cashFlowTracking!;
    if (account.cashFlowCoverage && tracking.cursorBlock !== undefined && account.cashFlowCoverage.toBlock < tracking.cursorBlock) return true;
    if ((account.externalFlows ?? []).some(flow => flow.at > tracking.baselineAt
      && !tracking.appliedFlows.some(previous => previous.id === flow.id))) return false;
    const next = copy(this.state);
    this.applyCashFlowEvidence(next, account);
    // This path never applies a new flow. Commit only its independently
    // staged cursor so an in-flight submit/cancel keeps its live order object.
    this.state.cashFlowTracking = next.cashFlowTracking;
    this.updateRisk(); this.persist(true);
    return true;
  }
  setStrategyState(strategyId: string, state: unknown): void {
    this.state.strategyStates ??= {};
    // The strategy hands over `exportState()`, already its own fresh clone, and
    // keeps no reference to it; copying it a second time was redundant.
    this.state.strategyStates[strategyId] = state;
    // A live signed-order commit immediately following this update makes the
    // stage and order identity durable together. Non-order changes batch normally.
    this.persist();
  }
  rememberMarket(market: MarketInfo): void {
    const legacyAsset = /^([a-z0-9_-]+)-updown-5m-\d+$/i.exec(market.name)?.[1]?.toLowerCase();
    if (market.assetId === undefined && legacyAsset) market = { ...market, assetId: legacyAsset };
    if (!market.id || !/^\d+$/.test(market.roundId) || market.roundId !== String(market.startsAt)
      || !Number.isFinite(market.startsAt) || market.endsAt - market.startsAt !== 300) {
      throw new Error("market round identity is required");
    }
    if (market.assetId !== undefined && (typeof market.assetId !== "string" || !/^[a-z0-9_-]{1,32}$/.test(market.assetId))) {
      throw new Error("market asset identity is invalid");
    }
    const tokens = new Set(market.instruments.map(instrument => instrument.tokenId));
    for (const order of this.state.orders) {
      if (tokens.has(order.tokenId)
        && ((order.marketId !== undefined && order.marketId !== market.id)
          || (order.roundId !== undefined && order.roundId !== market.roundId))) {
        throw new Error("order market identity changed");
      }
    }
    for (const fill of this.state.fills) {
      if (tokens.has(fill.tokenId)
        && ((fill.marketId !== undefined && fill.marketId !== market.id)
          || (fill.roundId !== undefined && fill.roundId !== market.roundId))) {
        throw new Error("fill market identity changed");
      }
    }
    this.state.markets ??= [];
    const index = this.state.markets.findIndex(item => item.id === market.id);
    if (index >= 0) {
      // States written before round identity was added have the market, start,
      // end and token set but no roundId. The next discovery supplies the
      // authoritative identity. Backfill only after those durable anchors
      // match; never infer a round from a slug or from the current clock.
      const persisted = this.state.markets[index] as unknown as {
        roundId?: unknown;
        startsAt?: unknown;
        endsAt?: unknown;
        instruments?: unknown;
      };
      if (persisted.roundId !== undefined
        && (typeof persisted.roundId !== "string" || persisted.roundId !== market.roundId)) {
        throw new Error("market round identity changed");
      }
      const persistedAsset = (persisted as { assetId?: unknown }).assetId;
      if (persistedAsset !== undefined && persistedAsset !== market.assetId) {
        throw new Error("market asset identity changed");
      }
      if (persisted.startsAt !== market.startsAt || persisted.endsAt !== market.endsAt
        || !Array.isArray(persisted.instruments)) {
        throw new Error("market identity changed");
      }
      const persistedTokens = persisted.instruments.map(item =>
        item && typeof item === "object" && "tokenId" in item && typeof item.tokenId === "string"
          ? item.tokenId : undefined);
      if (persistedTokens.some(token => token === undefined)
        || new Set(persistedTokens).size !== tokens.size
        || persistedTokens.some(token => !tokens.has(token!))) {
        throw new Error("market token identity changed");
      }
    }
    if (index >= 0) this.state.markets[index] = copy(market);
    else this.state.markets.push(copy(market));
    for (const order of this.state.orders) {
      if (tokens.has(order.tokenId)) {
        order.marketId ??= market.id;
        order.roundId ??= market.roundId;
        order.assetId ??= market.assetId;
      }
    }
    for (const fill of this.state.fills) {
      if (tokens.has(fill.tokenId)) {
        fill.marketId ??= market.id;
        fill.roundId ??= market.roundId;
        fill.assetId ??= market.assetId;
      }
    }
    this.persist();
  }

  contextSnapshot(): Omit<CoreState, "fills"> {
    this.updateRisk();
    return copy({ schemaVersion: this.state.schemaVersion, accountId: this.state.accountId,
      mode: this.state.mode, cashUsd: this.state.cashUsd, positions: this.state.positions,
      orders: this.state.orders.filter(reservationPending),
      quarantinedOrderIds: this.state.quarantinedOrderIds,
      risk: this.recoveryRisk() });
  }
  orders(): OrderRecord[] { return copy(this.state.orders); }
  positions(): Position[] { return copy(this.state.positions); }
  risk(): RiskView { this.updateRisk(); return copy(this.recoveryRisk()); }
  order(id: string): OrderRecord | undefined {
    const order = this.find(id);
    return order && copy(order);
  }
  markPreparedReplay(id: string): void {
    const order = this.find(id);
    if (!order?.prepared || !["SUBMITTING", "UNKNOWN"].includes(order.status)) throw new Error("order is not eligible for signed replay");
    if ((order.preparedReplayAttempts ?? 0) >= 2) throw new Error("signed replay attempt limit");
    order.preparedReplayAttempts = (order.preparedReplayAttempts ?? 0) + 1;
    this.notify(order, true);
  }
  recoverPreparedAck(id: string, ack: GatewayAck): void {
    const order = this.find(id);
    if (!order?.prepared || ack.status !== "accepted" || ack.orderId !== order.prepared.orderHash) return;
    order.orderId = ack.orderId; order.tradeIds = [...new Set([...(order.tradeIds ?? []), ...(ack.tradeIds ?? [])])];
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
    order.reconciliationPending = false;
    if (ack.venueStatus && !order.venueStatus) {
      order.venueStatus = ack.venueStatus;
      order.venueStatusSource = "http_ack";
      order.venueStatusAt = this.clock();
      order.venueStatusLatencyMs = Math.max(0, (order.venueStatusAt - order.createdAt) * 1000);
      order.venueStatusAfterAckLatencyMs = 0;
    }
    if (["SUBMITTING", "UNKNOWN"].includes(order.status)) order.status = order.filledShares > 0 ? "PARTIAL" : "OPEN";
    this.refreshReconciliationRisk();
    this.notify(order, true);
  }
  observeVenueStatus(id: string, status: NonNullable<OrderRecord["venueStatus"]>, metadata: {
    source?: VenueStateSource;
    observedAt?: number;
  } = {}): boolean {
    const order = this.find(id);
    const observedAt = metadata.observedAt ?? this.clock();
    if (!finite(observedAt) || observedAt < 0) return false;
    // A confirmed cancel is final: a resting status after it is the venue's
    // report of a match from before the cancel (order UPDATEs skip the trade
    // queue). Its trade is still on the way and needs the reservation the
    // cancel kept; releasing it here made that fill "unowned" and lost it
    // (maker review 2026-10-27).
    if (order?.status === "CANCELLED" && ["live", "delayed", "unmatched"].includes(status)) return false;
    if (!order || (order.venueStatus === status && !this.isOrderQuarantined(order.orderId ?? "") && order.reconciliationPending !== true
      && !(["live", "delayed", "unmatched"].includes(status) && order.status === "UNKNOWN"))) return false;
    order.venueStatus = status;
    if (metadata.source) order.venueStatusSource = metadata.source;
    order.venueStatusAt = observedAt;
    order.venueStatusLatencyMs = Math.max(0, (observedAt - order.createdAt) * 1000);
    if (order.httpAckAt !== undefined) {
      order.venueStatusAfterAckLatencyMs = Math.max(0, (observedAt - order.httpAckAt) * 1000);
    }
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
    if (status !== "canceled" && status !== "cancelled" && status !== "expired") {
      order.reconciliationPending = false;
      // Clearing the flag on an already-terminal order stops it counting as a
      // pending reservation, so updateRisk() released its capital while the
      // cancel/fill race was still open — and it also broke the "no reservation
      // on a settled order" invariant, after which every reconcile() threw.
      if (!active(order)) { order.reservedUsd = 0; order.reservedShares = 0; }
    }
    if (["live", "delayed", "unmatched"].includes(status) && order.status === "UNKNOWN") {
      order.status = order.filledShares > 0 ? "PARTIAL" : "OPEN";
    }
    this.refreshReconciliationRisk();
    order.updatedAt = Math.max(order.updatedAt, this.clock());
    this.notify(order, false);
    return true;
  }
  private find(id: string): OrderRecord | undefined {
    return this.state.orders.find(order => order.orderId === id || order.clientOrderId === id);
  }
  private position(tokenId: string): Position {
    let position = this.state.positions.find(p => p.tokenId === tokenId);
    if (!position) {
      position = { tokenId, shares: 0, costUsd: 0, realizedPnlUsd: 0 };
      this.state.positions.push(position);
    }
    return position;
  }
  /** Mark-to-market value of a position, falling back to the last bid ever seen
   * and only then to cost. Valuing an unmarkable position at cost reports zero
   * loss on it, so the daily-loss halt went silent precisely on stale or illiquid
   * exposure: the same 100 shares halted at a 0.10 bid and did not halt once the
   * bid was gone. */
  private markValue(position: Position): number {
    // A resolved market is worth its payout, not the last bid (a 0.98 bid on a
    // winner under-reported it, BUGS A4). Without a quote, the venue's own mark
    // survives a restart; valuing at cost hid an open loss from the daily-loss
    // stop until the venue resolved the round, 13-18 minutes later (BUGS H1).
    if (position.resolved && position.markPrice != null) return position.shares * position.markPrice;
    const mark = this.books.get(position.tokenId)?.bid ?? this.lastBidByToken.get(position.tokenId) ?? position.markPrice;
    return mark == null ? position.costUsd : position.shares * mark;
  }
  private updateRisk(): void {
    const held = this.state.positions.reduce((sum, p) => sum + p.costUsd, 0);
    const reserved = this.state.orders.filter(reservationPending).reduce((sum, o) => sum + o.reservedUsd, 0);
    // Valuing an unmarkable position at cost reports zero loss on it, so the
    // daily-loss halt went silent precisely on stale or illiquid exposure: the
    // same 100 shares halted at a 0.10 bid and did not halt once the bid was
    // gone. Retain the last observed bid as the mark; cost is only a fallback
    // when this token has never had one.
    const equity = this.state.cashUsd + this.state.positions.reduce((sum, p) => sum + this.markValue(p), 0);
    const risk = this.state.risk;
    // An observed day boundary establishes a new baseline; it is not a claim of a midnight snapshot.
    const day = dayOf(this.clock());
    if (risk.day !== day) {
      risk.day = day; risk.baselineAt = this.clock(); risk.baselineEquityUsd = equity;
      risk.baselineAccountAt = this.state.cashAt ?? this.state.accountAt ?? risk.baselineAt;
      risk.dailyPeakPnlUsd = 0;
      if (this.isStopLineReason(risk.reason)) { risk.halted = false; delete risk.reason; }
    }
    risk.equityUsd = equity;
    risk.dailyPnlUsd = equity - risk.baselineEquityUsd;
    risk.dailyPeakPnlUsd = Math.max(risk.dailyPeakPnlUsd ?? 0, risk.dailyPnlUsd);
    const flowTracking = this.state.cashFlowTracking;
    risk.cashFlowComplete = flowTracking?.complete === true;
    risk.cashFlowReason = flowTracking?.reason;
    risk.cashFlowCoverageFrom = flowTracking?.baselineAt;
    risk.cashFlowCoverageUntil = flowTracking?.coveredThroughAt;
    risk.netExternalFlowUsd = (flowTracking?.appliedFlows ?? []).filter(flow => flow.at > (risk.baselineAccountAt ?? risk.baselineAt))
      .reduce((total, flow) => total + (flow.kind === "deposit" ? flow.amountUsd : -flow.amountUsd), 0);
    risk.pnlVerified = risk.cashFlowComplete
      && (flowTracking?.coveredThroughAt ?? -Infinity) + EPS >= (this.state.cashAt ?? this.state.accountAt ?? this.clock());
    risk.dailyLossStatus = this.options.limits.dailyLossUsd == null ? "disabled" : risk.pnlVerified ? "active" : "estimated";
    risk.occupiedUsd = held + reserved;
    risk.availableUsd = Math.max(0, Math.min(this.state.cashUsd - reserved,
      this.options.limits.capitalUsd - risk.occupiedUsd));
    risk.unresolvedOrderCount = this.state.orders.filter(order => order.status === "UNKNOWN" || order.reconciliationPending === true).length;
    risk.blockedMarketIds = this.reconciliationMarketIds();
    risk.reconciliationRequired = risk.unresolvedOrderCount > 0;
    if (this.hasUnmappedReconciliation() && (!risk.reason || this.isScopedReconciliationReason(risk.reason))) {
      risk.halted = true;
      risk.reason = "unknown order requires reconciliation";
    } else if (risk.blockedMarketIds.length > 0 && this.isScopedReconciliationReason(risk.reason)) {
      risk.halted = false;
      delete risk.reason;
    }
    // The stop line: -dailyLossUsd, lifted by the profit ratchet once the day's
    // peak has gained whole steps. Only the ratchet's own lift names it so.
    const line = this.stopLine();
    const reason = line !== undefined && line > -this.options.limits.dailyLossUsd! + EPS ? "daily profit ratchet" : "daily loss limit";
    if (line !== undefined && risk.dailyPnlUsd <= line + EPS && (!risk.halted || this.isStopLineReason(risk.reason))) {
      risk.halted = true; risk.reason = reason;
    } else if (this.isStopLineReason(risk.reason)
      && (line === undefined || risk.dailyPnlUsd > line + EPS)) {
      // The stop no longer holds: the limit was removed or raised, including a
      // restart with a new limit (2026-11-15: a state halted at the 40 limit,
      // restarted with no limit, stayed halted; updateLimits only saw changes
      // during the run).
      risk.halted = false; delete risk.reason;
    }
  }
  /** Where new orders stop today, or undefined with no daily loss limit. */
  private stopLine(): number | undefined {
    const { dailyLossUsd, ratchetStepUsd: step, ratchetLiftUsd: lift } = this.options.limits;
    if (dailyLossUsd == null) return undefined;
    if (step == null || lift == null) return -dailyLossUsd;
    const peak = Math.max(this.state.risk.dailyPeakPnlUsd ?? 0, 0);
    return Math.floor(peak / step) * lift - dailyLossUsd;
  }
  private isStopLineReason(reason: string | undefined): boolean {
    return reason === "daily loss limit" || reason === "daily profit ratchet";
  }
  updateLimits(limits: Partial<CoreOptions["limits"]>): void {
    // A retired field (the 2026-11-25 profitTrail*, replaced by the ratchet) must not pass as a no-op.
    for (const key of Object.keys(limits)) {
      if (!(key in this.options.limits)) throw new Error(`unknown hard limit: ${key}`);
    }
    const next = { ...this.options.limits, ...limits };
    for (const value of Object.values(next)) {
      if (value != null && (!finite(value) || value <= 0)) throw new Error("hard limits must be positive and finite");
    }
    if (!Number.isInteger(next.maxOpenOrders)) throw new Error("maxOpenOrders must be an integer");
    Object.assign(this.options.limits, next);
    if (next.dailyLossUsd == null && this.isStopLineReason(this.state.risk.reason)) {
      this.state.risk.halted = false; delete this.state.risk.reason;
    }
    this.updateRisk(); this.persist(true);
  }
  private persist(critical = false): void {
    try { this.options.adapters.persist?.(this.snapshot(), critical); }
    catch (error) {
      this.state.risk.halted = true; this.state.risk.reason = "state persistence failed";
      throw error;
    }
  }
  private emit(event: TradingEvent): void {
    try { this.options.adapters.record?.(copy(event)); } catch { /* Observability is outside execution. */ }
    this.options.onEvent?.(copy(event));
  }
  private emitOrder(order: OrderRecord): void {
    this.emit({ kind: "order", order: copy(order), marketId: order.marketId, roundId: order.roundId, assetId: order.assetId });
  }
  private emitFill(fill: TradeFill): void {
    this.emit({ kind: "fill", fill: copy(fill), marketId: fill.marketId, roundId: fill.roundId, assetId: fill.assetId });
  }
  private notify(order: OrderRecord, critical = false): OrderRecord {
    order.updatedAt = Math.max(order.updatedAt, this.clock());
    this.persist(critical); this.emitOrder(order);
    return copy(order);
  }
  private track<T>(job: Promise<T>): Promise<T> {
    this.jobs.add(job);
    void job.then(() => this.jobs.delete(job), () => this.jobs.delete(job));
    return job;
  }
  private async acquirePreparation(): Promise<() => void> {
    const previous = this.preparationTail;
    let release!: () => void;
    this.preparationTail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    let released = false;
    return () => { if (!released) { released = true; release(); } };
  }
  submit(request: OrderRequest, timing?: ExecutionTiming): Promise<OrderRecord> {
    // Identity assertions are optional at the API boundary. Compare the same
    // registered identity for both in-flight and durable idempotency checks.
    try { request = this.normalizeOrderIdentity(request); }
    catch (error) { return Promise.reject(error); }
    const pending = this.submissions.get(request.clientOrderId);
    if (pending) {
      const original = this.submissionRequests.get(request.clientOrderId)
        ?? this.state.orders.find(order => order.clientOrderId === request.clientOrderId);
      if (original && ["strategyId", "marketId", "roundId", "assetId", "tokenId", "direction", "price", "shares", "timeInForce", "postOnly", "roundBudgetUsd"]
        .some(field => original[field as keyof OrderRequest] !== request[field as keyof OrderRequest])) {
        return Promise.reject(new Error("clientOrderId reused for a different order"));
      }
      return pending;
    }
    const job = this.submitOrder(copy(request), timing && copy(timing));
    this.submissions.set(request.clientOrderId, job);
    this.submissionRequests.set(request.clientOrderId, copy(request));
    const release = () => {
      if (this.submissions.get(request.clientOrderId) === job) {
        this.submissions.delete(request.clientOrderId);
        this.submissionRequests.delete(request.clientOrderId);
      }
    };
    void job.then(release, release);
    return this.track(job);
  }
  private normalizeOrderIdentity(request: OrderRequest): OrderRequest {
    const instrument = this.instruments.get(request.tokenId);
    if (!instrument) throw new Error("invalid order or instrument rules");
    if (request.marketId !== undefined && request.marketId !== instrument.marketId) {
      throw new Error("order market identity mismatch");
    }
    const market = this.state.markets?.find(item => item.id === instrument.marketId);
    if (!market?.roundId) throw new Error("market round identity unavailable");
    if (request.roundId !== undefined && request.roundId !== market.roundId) {
      throw new Error("order round identity mismatch");
    }
    if (request.assetId !== undefined && request.assetId !== market.assetId) {
      throw new Error("order asset identity mismatch");
    }
    return { ...request, marketId: instrument.marketId, roundId: market.roundId, assetId: market.assetId };
  }
  private async submitOrder(request: OrderRequest, timing?: ExecutionTiming): Promise<OrderRecord> {
    const previous = this.state.orders.find(o => o.clientOrderId === request.clientOrderId);
    if (previous) {
      for (const field of ["strategyId", "marketId", "roundId", "assetId", "tokenId", "direction", "price", "shares", "timeInForce", "postOnly", "roundBudgetUsd"] as const) {
        if (previous[field] !== request[field]) throw new Error("clientOrderId reused for a different order");
      }
      return copy(previous);
    }
    if (this.state.orders.some(o => o.orderId === request.clientOrderId)) {
      throw new Error("clientOrderId conflicts with a venue order ID");
    }
    this.updateRisk();
    if (this.recovering && this.recoveringMarkets.has("*")) throw new Error("account recovery in progress");
    if (this.marketReconciliationBlocked(request.tokenId)) throw new Error("market reconciliation in progress");
    const reducingAfterLoss = this.state.risk.reason === "daily loss limit" && request.direction === "SELL";
    const scopedRecovery = this.recovering && !this.recoveringMarkets.has("*")
      && this.isScopedReconciliationReason(this.state.risk.reason);
    if (this.stopped || (this.state.risk.halted && !scopedRecovery && !reducingAfterLoss)) throw new Error(this.state.risk.reason ?? "platform stopped");
    const instrument = this.instruments.get(request.tokenId);
    if (!instrument || !request.clientOrderId || !request.strategyId || request.strategyId === "external"
      || !["BUY", "SELL"].includes(request.direction) || !["GTC", "FOK", "FAK"].includes(request.timeInForce)
      || typeof request.postOnly !== "boolean" || (request.postOnly && request.timeInForce !== "GTC")
      || ![request.price, request.shares].every(finite) || request.price <= 0 || request.price >= 1
      || request.shares < instrument.minOrderSize - EPS
      || Math.abs(request.price / instrument.tickSize - Math.round(request.price / instrument.tickSize)) > 1e-6) {
      throw new Error("invalid order or instrument rules");
    }
    const amount = request.price * request.shares;
    const fee = this.options.adapters.estimateFee?.(request) ?? 0;
    if (!finite(fee) || fee < 0) throw new Error("invalid fee reserve");
    if (request.roundBudgetUsd != null) {
      if (!finite(request.roundBudgetUsd) || request.roundBudgetUsd <= 0) throw new Error("invalid round budget");
      const tokens = new Set([...this.instruments.values()].filter(item => item.marketId === instrument.marketId).map(item => item.tokenId));
      const occupied = this.state.positions.filter(position => tokens.has(position.tokenId)).reduce((sum, position) => sum + position.costUsd, 0)
        + this.state.orders.filter(order => tokens.has(order.tokenId) && reservationPending(order)).reduce((sum, order) => sum + order.reservedUsd, 0);
      if (request.direction === "BUY" && occupied + amount + fee > request.roundBudgetUsd + EPS) {
        throw new Error("round budget including fees and pending orders exceeded");
      }
    }
    if (amount > this.options.limits.maxOrderUsd + EPS) throw new Error("per-order limit");
    if (this.state.orders.filter(active).length >= this.options.limits.maxOpenOrders) throw new Error("open-order limit");
    if (request.direction === "BUY" && amount + fee > this.state.risk.availableUsd + EPS) throw new Error("insufficient cash or capital");
    if (request.direction === "SELL") {
      const reservedShares = this.state.orders.filter(o => reservationPending(o) && o.tokenId === request.tokenId)
        .reduce((sum, o) => sum + o.reservedShares, 0);
      if (request.shares > this.position(request.tokenId).shares - reservedShares + EPS) throw new Error("insufficient sellable shares");
      const reservedUsd = this.state.orders.filter(reservationPending).reduce((sum, o) => sum + o.reservedUsd, 0);
      if (fee > this.state.cashUsd - reservedUsd + EPS) throw new Error("insufficient fee balance");
    }
    const releasePreparation = this.options.adapters.gateway.durableIdentity === true
      ? await this.acquirePreparation() : undefined;
    try {
      // Another order can reserve cash while this request waits for the short
      // signed-identity commit lock. Recheck every mutable execution gate here.
      this.updateRisk();
      if (this.recovering && this.recoveringMarkets.has("*")) throw new Error("account recovery in progress");
      if (this.marketReconciliationBlocked(request.tokenId)) throw new Error("market reconciliation in progress");
      const reducingAfterWait = this.state.risk.reason === "daily loss limit" && request.direction === "SELL";
      const scopedRecovery = this.recovering && !this.recoveringMarkets.has("*")
        && this.isScopedReconciliationReason(this.state.risk.reason);
      if (this.stopped || (this.state.risk.halted && !scopedRecovery && !reducingAfterWait)) {
        throw new Error(this.state.risk.reason ?? "platform stopped");
      }
      if (request.roundBudgetUsd != null) {
        const tokens = new Set([...this.instruments.values()].filter(item => item.marketId === instrument.marketId).map(item => item.tokenId));
        const occupied = this.state.positions.filter(position => tokens.has(position.tokenId)).reduce((sum, position) => sum + position.costUsd, 0)
          + this.state.orders.filter(order => tokens.has(order.tokenId) && reservationPending(order)).reduce((sum, order) => sum + order.reservedUsd, 0);
        if (request.direction === "BUY" && occupied + amount + fee > request.roundBudgetUsd + EPS) {
          throw new Error("round budget including fees and pending orders exceeded");
        }
      }
      if (this.state.orders.filter(active).length >= this.options.limits.maxOpenOrders) throw new Error("open-order limit");
      if (request.direction === "BUY" && amount + fee > this.state.risk.availableUsd + EPS) throw new Error("insufficient cash or capital");
      if (request.direction === "SELL") {
        const reservedShares = this.state.orders.filter(o => reservationPending(o) && o.tokenId === request.tokenId)
          .reduce((sum, o) => sum + o.reservedShares, 0);
        if (request.shares > this.position(request.tokenId).shares - reservedShares + EPS) throw new Error("insufficient sellable shares");
        const reservedUsd = this.state.orders.filter(reservationPending).reduce((sum, o) => sum + o.reservedUsd, 0);
        if (fee > this.state.cashUsd - reservedUsd + EPS) throw new Error("insufficient fee balance");
      }
    } catch (error) {
      releasePreparation?.();
      throw error;
    }
    const order: OrderRecord = { ...request,
      status: "SUBMITTING", filledShares: 0,
      identityProtocol: this.options.adapters.gateway.durableIdentity ? "signed-before-post" : undefined,
      reservedUsd: request.direction === "BUY" ? amount + fee : fee,
      reservedShares: request.direction === "SELL" ? request.shares : 0,
      createdAt: this.clock(), updatedAt: this.clock() };
    this.state.orders.push(order);
    // A live durable-identity gateway cannot POST until its signed identity is
    // committed. Keep this reservation in the pending snapshot and fsync once
    // from the prepared callback, together with the strategy stage and hash.
    try {
      if (this.options.adapters.gateway.durableIdentity === true) this.options.adapters.deferPersistence?.();
      else this.persist(true);
    }
    catch (error) {
      releasePreparation?.();
      order.status = "REJECTED"; order.error = "reservation persistence failed before submission";
      order.reservedUsd = 0; order.reservedShares = 0;
      this.emitOrder(order);
      throw error;
    }
    let ackOutcome: GatewayAck["status"] | undefined;
    // The order's SUBMITTING and signed-identity broadcasts (journal, strategy,
    // user-feed registration) are observability, not the order's path: on the
    // server they cost ~2 ms before the POST (2026-10-29 bench). They now run
    // once the gateway has issued the POST (onPostSent), or when its submit
    // settles if it never did (an error before the POST, a test gateway). The
    // reservation and the signed identity are still committed before the POST.
    let broadcastPending = true;
    const broadcast = () => {
      if (!broadcastPending) return;
      broadcastPending = false;
      this.emitOrder(order);
      if (order.durableCommitLatencyMs !== undefined) this.emitLatency("durable_commit", order.durableCommitLatencyMs, order);
    };
    try {
      const ack = await this.options.adapters.gateway.submit(request, copy(instrument), prepared => {
        if (!prepared.orderHash || !prepared.signedPayload) throw new Error("signed order identity missing");
        if (this.state.orders.some(existing => existing !== order
          && (existing.orderId === prepared.orderHash || existing.clientOrderId === prepared.orderHash))) {
          throw new Error("duplicate signed order identity");
        }
        order.prepared = copy(prepared); order.orderId = prepared.orderHash;
        order.updatedAt = Math.max(order.updatedAt, this.clock());
        const started = performance.now();
        try {
          if (this.options.adapters.persistPreparedOrder) this.options.adapters.persistPreparedOrder(copy(order));
          else this.persist(true);
        } catch (error) {
          this.state.risk.halted = true; this.state.risk.reason = "state persistence failed";
          throw error;
        }
        releasePreparation?.();
        order.durableCommitLatencyMs = Math.max(0, performance.now() - started);
      }, { ...timing, onPostSent: broadcast });
      broadcast();
      ackOutcome = ack.status;
      // User WebSocket can report a newer venue state before the HTTP ACK
      // arrives. An ACK only fills an unknown state; it must not move it back.
      if (ack.venueStatus && !order.venueStatus) {
        order.venueStatus = ack.venueStatus;
        order.venueStatusSource = "http_ack";
        order.venueStatusAt = this.clock();
        order.venueStatusLatencyMs = Math.max(0, (order.venueStatusAt - order.createdAt) * 1000);
        order.venueStatusAfterAckLatencyMs = 0;
      }
      order.tradeIds = ack.tradeIds; order.signLatencyMs = ack.signLatencyMs;
      order.riskMetadataLatencyMs = ack.riskMetadataLatencyMs; order.l2HeaderLatencyMs = ack.l2HeaderLatencyMs;
      order.responseHeadersLatencyMs = ack.responseHeadersLatencyMs;
      order.responseBodyLatencyMs = ack.responseBodyLatencyMs;
      order.postLatencyMs = ack.postLatencyMs; order.failurePhase = ack.failurePhase;
      order.ackLatencyMs = ack.ackLatencyMs;
      // Only a reply the venue actually sent is an ACK. A POST that timed out,
      // reset or got a 5xx comes back with failurePhase "post" and may still be
      // matching: no httpAckAt, so the slow UNKNOWN rules apply (review C F1).
      if (ack.status === "accepted" || (ack.status === "unknown" && ack.failurePhase !== "post")) order.httpAckAt = this.clock();
      // A rejection the venue sent (a FAK that matched nothing) is a reply too,
      // but not an ACK: httpAckAt drives the UNKNOWN rules, so its time goes in
      // venueReplyAt (timing only). A refusal before the POST has no
      // postSentAt; a failed POST, signing or metadata step has a failurePhase.
      if (order.httpAckAt !== undefined
        || (ack.status === "rejected" && ack.postSentAt !== undefined && ack.failurePhase === undefined)) {
        order.venueReplyAt = order.httpAckAt ?? this.clock();
      }
      if (order.venueStatusAt !== undefined && order.httpAckAt !== undefined) {
        order.venueStatusAfterAckLatencyMs = Math.max(0, (order.venueStatusAt - order.httpAckAt) * 1000);
      }
      order.totalLatencyMs = ack.totalLatencyMs; order.triggerToPostLatencyMs = ack.triggerToPostLatencyMs;
      order.decisionToPostLatencyMs = ack.decisionToPostLatencyMs; order.reactionLatencyMs = ack.reactionLatencyMs;
      if (ack.postSentAt !== undefined) order.postSentAt = ack.postSentAt;
      if (order.prepared && ack.orderId && order.prepared.orderHash !== ack.orderId) {
        order.orderId = ack.orderId;
        order.status = "UNKNOWN"; order.error = "signed hash differs from venue order ID";
        this.state.risk.halted = true; this.state.risk.reason = "signed identity requires reconciliation";
        return this.notify(order, true);
      }
      if (ack.orderId && (ack.orderId === order.clientOrderId || this.state.orders.some(o => o !== order
        && (o.orderId === ack.orderId || o.clientOrderId === ack.orderId)))) {
        order.status = "UNKNOWN";
        order.error = "duplicate venue order ID requires reconciliation";
        this.state.risk.halted = true;
        this.state.risk.reason = "unknown order requires reconciliation";
        return this.notify(order, true);
      }
      if (ack.orderId) order.orderId = ack.orderId;
      if (ack.status === "accepted" && ack.orderId
        && ["canceled", "cancelled", "expired"].includes(order.venueStatus ?? "")
        && ["SUBMITTING", "UNKNOWN"].includes(order.status)) {
        // The venue already reported this order terminal (via the User WS)
        // before the ACK returned. Promoting it to OPEN would leave OPEN with
        // venueStatus=canceled and the reservation held forever. Settle it as
        // cancelled and keep the reservation pending until reconciliation
        // proves no fill raced the cancel.
        this.confirmCancelled(order.clientOrderId, false, order.venueStatusSource === "user_ws" ? "user_ws" : "account_read", order.venueStatusAt);
      }
      else if (ack.status === "accepted" && ack.orderId && ["SUBMITTING", "UNKNOWN"].includes(order.status)) {
        order.status = "OPEN";
      }
      else if (ack.status === "accepted" && ack.orderId) { /* A fill can arrive before the HTTP ACK. */ }
      // The gateway rejects an order with an order id only when the venue's
      // answer proves it never traded: a FAK that matched nothing (2026-10-26:
      // 400 {error, orderID}) or a post-only order refused for crossing. Any
      // other order id without acceptance stays UNKNOWN below.
      else if (ack.status === "rejected" && (!ack.orderId
        || ((order.timeInForce === "FAK" || order.postOnly) && order.filledShares <= EPS))) {
        order.status = "REJECTED"; order.reservedUsd = 0; order.reservedShares = 0;
      } else if (ack.status === "unknown" && order.orderId && ["FILLED", "PARTIAL"].includes(order.status)) {
        // Authenticated fills already proved this signed order reached the venue.
      } else {
        order.status = "UNKNOWN"; this.state.risk.halted = true; this.state.risk.reason = "unknown order requires reconciliation";
      }
      order.error = ack.error;
      // Its trades can arrive before the answer that names them.
      if (ack.status === "accepted" && active(order) && this.matchedFakComplete(order)) this.voidFakRest(order);
    } catch (error) {
      releasePreparation?.();
      // Observers saw nothing yet if the gateway threw before the POST.
      broadcast();
      if (!(order.orderId && ["FILLED", "PARTIAL"].includes(order.status))) {
        order.status = "UNKNOWN"; this.state.risk.halted = true; this.state.risk.reason = "unknown order requires reconciliation";
      }
      order.error = error instanceof Error ? error.message : "submission failed";
    } finally {
      // Every completion releases preparation, including early ACK returns or
      // a gateway which fails before invoking the prepared callback.
      releasePreparation?.();
    }
    for (const [metric, duration] of [
      ["order_risk_metadata", order.riskMetadataLatencyMs],
      ["order_sign", order.signLatencyMs], ["order_submit_roundtrip", order.totalLatencyMs],
      ["order_l2_headers", order.l2HeaderLatencyMs], ["order_http_post", order.postLatencyMs],
      // Measured in the CLOB client and carried through the gateway, but never
      // emitted, so the POST could not be split into time-to-first-byte versus
      // body read. That split tells us whether the ~200ms above the measured
      // 32ms venue floor is spent waiting on the venue or parsing its reply.
      ["order_response_headers", order.responseHeadersLatencyMs],
      ["order_response_body", order.responseBodyLatencyMs],
      ["trigger_to_http_post", order.triggerToPostLatencyMs],
      ["decision_to_http_post", order.decisionToPostLatencyMs],
    ] as const) this.emitLatency(metric, duration, order, ackOutcome);
    if (ackOutcome === "accepted") {
      this.emitLatency("order_http_ack", order.ackLatencyMs, order, ackOutcome);
      this.emitLatency("reaction", order.reactionLatencyMs, order, ackOutcome);
    }
    return this.notify(order, order.status === "REJECTED" || !order.prepared);
  }

  cancel(id: string): Promise<OrderRecord> {
    const order = this.find(id);
    const key = order?.clientOrderId ?? id;
    const pending = this.cancellations.get(key);
    if (pending) return pending;
    const job = this.cancelOrder(id);
    this.cancellations.set(key, job);
    const clear = () => { if (this.cancellations.get(key) === job) this.cancellations.delete(key); };
    void job.then(clear, clear);
    return this.track(job);
  }
  private async cancelOrder(id: string): Promise<OrderRecord> {
    const order = this.find(id);
    if (!order) throw new Error("order not found");
    if (!active(order)) return copy(order);
    if (order.status === "SUBMITTING") {
      const pending = this.submissions.get(order.clientOrderId);
      if (pending) {
        await pending;
        if (order.status === "SUBMITTING") throw new Error("order ACK pending");
        return this.cancelOrder(id);
      }
      // After a restart the in-memory submission map is empty. A persisted
      // order identity proves the POST may have reached the venue, so cancel
      // it through the normal UNKNOWN/reconciliation path instead of waiting
      // forever for an ACK that belongs to the previous process.
      if (!order.orderId) throw new Error("unidentified submission requires reconciliation");
      order.status = "UNKNOWN";
    }
    if (!order.orderId) throw new Error("unidentified order requires reconciliation");
    // A matched FAK has nothing resting: the venue refuses the cancel (2026-10-26,
    // the order then went UNKNOWN on "cancellation not confirmed"). One still
    // active has trades on their way; account recovery reads them.
    if (order.timeInForce === "FAK" && order.venueStatus === "matched") {
      if (order.status === "UNKNOWN" && order.error === FAK_AWAITS_RECOVERY) return copy(order);
      order.status = "UNKNOWN"; order.error = FAK_AWAITS_RECOVERY;
      this.refreshReconciliationRisk();
      return this.notify(order, true);
    }
    const cancelRequestedAt = this.clock();
    const cancelStarted = performance.now();
    try {
      if (!(await this.options.adapters.gateway.cancel(order.orderId))) throw new Error("cancellation not confirmed");
      order.cancelRequestedAt = cancelRequestedAt;
      order.cancelAckAt = this.clock();
      order.cancelAckLatencyMs = Math.max(0, performance.now() - cancelStarted);
      order.cancellationSource = "local_http";
      if (order.status !== "FILLED") {
        // The CLOB DELETE response includes this order in `canceled`, so it
        // is already venue evidence for cancellation. Keep the reservation
        // pending for a possible fill race, but do not wait for a later User
        // WS event before exposing the cancellation state or latency.
        order.venueStatus = "canceled";
        order.venueStatusSource = "http_ack";
        order.venueStatusAt = order.cancelAckAt;
        order.venueStatusLatencyMs = Math.max(0, (order.venueStatusAt - order.createdAt) * 1000);
        if (order.httpAckAt !== undefined) {
          order.venueStatusAfterAckLatencyMs = Math.max(0, (order.venueStatusAt - order.httpAckAt) * 1000);
        }
        order.status = "CANCELLED";
        this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
        // Keep the reservation pending exactly when one is still held, so a fill
        // that raced the cancel is reconciled. This must track the reservation,
        // not use `??=`: an order whose reservation was cleared to false by a WS
        // "live" (:614) or a partial fill (:1177) would, under `??=`, stay
        // CANCELLED-with-a-reservation and be rejected by validateAccount on the
        // next reconcile and every restart; and an order whose reservation was
        // already released to 0 (:619) must NOT be forced back to pending, or
        // validateAccount rejects a pending order that holds no reservation.
        order.reconciliationPending = order.reservedUsd > EPS || order.reservedShares > EPS;
      }
    } catch (error) {
      if (!active(order)) return copy(order);
      order.cancelRequestedAt = cancelRequestedAt;
      delete order.cancelAckAt;
      delete order.cancelAckLatencyMs;
      order.status = "UNKNOWN"; order.error = error instanceof Error ? error.message : "cancellation failed";
      this.state.risk.halted = true; this.state.risk.reason = "unknown order requires reconciliation";
    }
    const result = this.notify(order, true);
    this.emitLatency("cancel_http_ack", order.cancelAckLatencyMs, order);
    return result;
  }

  private emitLatency(metric: string, durationMs: number | undefined, order: OrderRecord, outcome?: string): void {
    if (durationMs == null || !finite(durationMs) || durationMs < 0) return;
    this.emit({ kind: "latency", metric, durationMs, ts: this.clock(),
      marketId: this.instruments.get(order.tokenId)?.marketId, tokenId: order.tokenId,
      strategyId: order.strategyId, clientOrderId: order.clientOrderId, orderId: order.orderId, outcome });
  }
  async replace(id: string, request: OrderRequest): Promise<OrderRecord> {
    const old = this.find(id);
    if (!old || old.clientOrderId === request.clientOrderId) throw new Error("replacement requires a new clientOrderId");
    const cancelled = await this.cancel(id);
    if (cancelled.status !== "CANCELLED") throw new Error("replacement requires confirmed cancellation");
    return this.submit(request);
  }
  async cancelAll(strategyId?: string): Promise<OrderRecord[]> {
    return Promise.all(this.state.orders.filter(o => active(o) && (strategyId ? o.strategyId === strategyId : o.strategyId !== "external"))
      .map(o => this.cancel(o.orderId ?? o.clientOrderId)));
  }

  private fillKey(fill: TradeFill): string { return JSON.stringify([fill.tradeId, fill.orderId]); }
  /** Record that this trade touched one more of our orders. */
  private registerTradeLeg(tradeId: string, orderId: string): void {
    const legs = this.fillOrderByTradeId.get(tradeId);
    if (legs) legs.add(orderId);
    else this.fillOrderByTradeId.set(tradeId, new Set([orderId]));
  }
  confirmCancelled(id: string, releaseReservation = false, source: CancellationSource = "account_read", observedAt?: number): void {
    const order = this.find(id);
    if (!order) throw new Error("unowned cancellation");
    if (order.status === "FILLED") return;
    order.status = "CANCELLED";
    // A delayed User WS/account event confirms the venue state, but must not
    // overwrite a local HTTP cancellation that already received its ACK.
    order.cancellationSource = order.cancelAckAt !== undefined ? "local_http" : source;
    if (observedAt !== undefined && finite(observedAt)) {
      order.venueStatusAt = observedAt;
      order.venueStatusLatencyMs = Math.max(0, (observedAt - order.createdAt) * 1000);
      if (order.httpAckAt !== undefined) {
        order.venueStatusAfterAckLatencyMs = Math.max(0, (observedAt - order.httpAckAt) * 1000);
      }
      order.venueStatusSource = source === "user_ws" ? "user_ws" : "account_read";
    }
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
    if (releaseReservation) {
      order.reconciliationPending = false;
      order.reservedUsd = 0; order.reservedShares = 0;
    } else {
      order.reconciliationPending = true;
    }
    this.notify(order, true);
  }
  applyFill(fill: TradeFill): boolean {
    if (!fill.tradeId || !fill.orderId) throw new Error("invalid trade identity");
    // A second leg of the same trade against a DIFFERENT order of ours is normal:
    // one taker can sweep several of our resting rungs. Rejecting it threw out of
    // the feed consumer and lost both legs, after which reconcile() refused the
    // market forever. Order ownership is still verified by this.find() below.
    const key = this.fillKey(fill);
    const previous = this.fillByKey.get(key);
    if (previous) return this.updateFill(previous, fill);
    const order = this.find(fill.orderId);
    if (fill.status === "FAILED") {
      if (!order || order.tokenId !== fill.tokenId || order.direction !== fill.direction || !fill.tradeId) {
        throw new Error("invalid or unowned failed trade");
      }
      if (fill.marketId !== undefined && fill.marketId !== order.marketId
        || fill.roundId !== undefined && fill.roundId !== order.roundId
        || fill.assetId !== undefined && fill.assetId !== order.assetId) {
        throw new Error("trade market identity changed");
      }
      fill = { ...fill, marketId: order.marketId, roundId: order.roundId, assetId: order.assetId };
      order.status = "UNKNOWN"; order.reconciliationPending = true;
      this.state.risk.halted = true; this.state.risk.reason = "failed trade requires reconciliation";
      const saved = copy(fill), failedKey = this.fillKey(saved);
      this.fillIndexByKey.set(failedKey, this.state.fills.length);
      this.fillByKey.set(failedKey, saved);
      this.registerTradeLeg(saved.tradeId, saved.orderId);
      this.state.fills.push(saved);
      this.notify(order, true); this.emitFill(fill); return true;
    }
    // A BUY signs a USDC budget (makerAmount = shares x limit) and receives at
    // least `shares`; a better price buys more shares with the same budget
    // (2026-10-26: 5 @ 0.42 filled 5.25 @ 0.40). Bound a BUY by what it spent,
    // a SELL by its shares.
    const spentUsd = order && fill.direction === "BUY" ? this.state.fills.reduce((sum, item) =>
      item.orderId === order.orderId && item.status !== "FAILED" ? sum + item.shares * item.price : sum, 0) : 0;
    if (!order || order.tokenId !== fill.tokenId || order.direction !== fill.direction
      || (order.status === "FILLED" && order.direction === "SELL")
      // A matched FAK ended on the trades its answer listed still owns another
      // leg of the same order; the USDC budget below caps it (review C F6).
      || (order.status === "CANCELLED" && !order.reconciliationPending
        && !(order.timeInForce === "FAK" && order.venueStatus === "matched"))
      || !fill.tradeId || ![fill.shares, fill.price, fill.feeUsd, fill.ts].every(finite)
      || fill.shares <= 0 || fill.price <= 0 || fill.price >= 1 || fill.feeUsd < 0
      || (fill.direction === "BUY" ? fill.price > order.price + fillPriceTolerance(fill.shares)
        : fill.price < order.price - fillPriceTolerance(fill.shares))
      || (fill.direction === "BUY"
        ? spentUsd + fill.shares * fill.price > order.shares * order.price + BUY_BUDGET_TOLERANCE_USD
        : order.filledShares + fill.shares > order.shares + EPS)) throw new Error("invalid or unowned fill");
    if (fill.marketId !== undefined && fill.marketId !== order.marketId
      || fill.roundId !== undefined && fill.roundId !== order.roundId
      || fill.assetId !== undefined && fill.assetId !== order.assetId) {
      throw new Error("trade market identity changed");
    }
    fill = { ...fill, marketId: order.marketId, roundId: order.roundId, assetId: order.assetId };
    this.state.quarantinedOrderIds = (this.state.quarantinedOrderIds ?? []).filter(item => item !== order.orderId);
    order.reconciliationPending = order.status === "CANCELLED";
    const position = this.position(fill.tokenId);
    const amount = fill.shares * fill.price;
    if (fill.direction === "BUY") {
      position.shares += fill.shares; position.costUsd += amount + fill.feeUsd;
      this.state.cashUsd -= amount + fill.feeUsd;
    } else {
      if (fill.shares > position.shares + EPS) throw new Error("sell fill exceeds recorded inventory; reconciliation required");
      const basis = position.shares > EPS ? position.costUsd * fill.shares / position.shares : 0;
      fill = { ...fill, accountingBasisUsd: basis, accountingInventoryBeforeShares: position.shares };
      position.shares = Math.max(0, position.shares - fill.shares);
      position.costUsd = Math.max(0, position.costUsd - basis);
      position.realizedPnlUsd += amount - fill.feeUsd - basis;
      this.state.cashUsd += amount - fill.feeUsd;
    }
    const remainingBefore = Math.max(0, order.shares - order.filledShares);
    // A BUY's reservation follows its unspent budget: at a better price a
    // fill spends less than its shares x limit and the rest of the budget
    // still rests (a GTC buys more shares with it).
    const budgetBefore = order.direction === "BUY" ? Math.max(0, order.shares * order.price - spentUsd) : 0;
    order.filledShares += fill.shares;
    const left = Math.max(0, order.shares - order.filledShares);
    const budgetAfter = Math.max(0, budgetBefore - amount);
    // Never under the unfilled shares at the limit (validateAccount): a fill a
    // hair over the limit (FILL_PRICE_TOLERANCE) spends more than that per share.
    order.reservedUsd = order.direction === "BUY"
      ? Math.max(order.reservedUsd * (budgetBefore > EPS ? budgetAfter / budgetBefore : 0), left * order.price)
      : order.reservedUsd * (remainingBefore > EPS ? left / remainingBefore : 0);
    order.reservedShares = order.direction === "SELL" && reservationPending(order) ? left : 0;
    const saved = copy(fill), savedKey = this.fillKey(saved);
    this.fillIndexByKey.set(savedKey, this.state.fills.length);
    this.fillByKey.set(savedKey, saved);
    this.registerTradeLeg(saved.tradeId, saved.orderId);
    this.state.fills.push(saved);
    // Filled on its shares, or a BUY whose budget is spent to under one share
    // step (19:05 dust). A GTC matched below its limit gets its shares, not
    // more, and nothing of it rests (live 2026-11-15: 5 @ 0.30 filled 5 @ 0.27,
    // venue matched, the cancel refused).
    if (left <= EPS || this.buyBudgetSpent(order)) {
      order.status = "FILLED";
      order.reconciliationPending = false;
      order.reservedUsd = 0; order.reservedShares = 0;
    }
    else if (this.matchedFakComplete(order)) this.voidFakRest(order);
    // A late leg never re-opens a terminal order (a FILLED GTC that was closed
    // on its spent budget would go back to resting and get a refused cancel).
    else if (order.status !== "CANCELLED" && order.status !== "FILLED") order.status = "PARTIAL";
    order.updatedAt = this.clock();
    this.persist(true);
    // Inventory is authoritative in the event context before the strategy sees the fill.
    this.emitFill(fill);
    this.emitOrder(order);
    return true;
  }

  private updateFill(previous: TradeFill, incoming: TradeFill): boolean {
    if ((incoming.marketId !== undefined && incoming.marketId !== previous.marketId)
      || (incoming.roundId !== undefined && incoming.roundId !== previous.roundId)
      || (incoming.assetId !== undefined && incoming.assetId !== previous.assetId)) {
      throw new Error("trade market identity changed");
    }
    const oldStatus = previous.status ?? "CONFIRMED", nextStatus = incoming.status ?? "CONFIRMED";
    const improvesFee = incoming.feeSource === "reported" && previous.feeSource !== "reported" && nextStatus !== "FAILED";
    if (oldStatus === "FAILED" || (oldStatus === "CONFIRMED" && (nextStatus !== "CONFIRMED" || !improvesFee))
      || (oldStatus === nextStatus && !improvesFee)) return false;
    if (["tokenId", "direction", "shares", "price"].some(key =>
      previous[key as keyof TradeFill] !== incoming[key as keyof TradeFill])) throw new Error("trade identity changed during status update");
    if (nextStatus !== "FAILED") {
      const rank = { MATCHED_NOT_BROADCASTED: 0, MATCHED: 1, RETRYING: 1, MINED: 2, CONFIRMED: 3, FAILED: 3 };
      if (rank[nextStatus] < rank[oldStatus]) return false;
      if (!finite(incoming.feeUsd) || incoming.feeUsd < 0) throw new Error("invalid confirmed trade fee");
      if (incoming.feeSource === "reported" && previous.feeSource !== "reported") {
        const delta = incoming.feeUsd - previous.feeUsd;
        const position = this.position(previous.tokenId);
        if (previous.direction === "BUY") {
          let retained = 1;
          const previousIndex = this.fillIndexByKey.get(this.fillKey(previous));
          const subsequentSells = this.state.fills.slice((previousIndex ?? -1) + 1)
            .filter(later => later.tokenId === previous.tokenId && later.direction === "SELL" && later.status !== "FAILED");
          if (subsequentSells.some(later => !later.accountingInventoryBeforeShares || later.accountingBasisUsd == null)) {
            throw new Error("fee correction requires historical sell inventory reconciliation");
          }
          for (const later of subsequentSells) {
            const fraction = Math.min(1, later.shares / later.accountingInventoryBeforeShares!);
            later.accountingBasisUsd! += delta * retained * fraction;
            retained *= 1 - fraction;
          }
          position.costUsd += delta * retained;
          position.realizedPnlUsd -= delta * (1 - retained);
        }
        else position.realizedPnlUsd -= delta;
        // Charge cash only if no authoritative read has already priced this fill.
        // reconcile() overwrites cashUsd with the venue balance, which nets the
        // real fee, so charging the delta again subtracted the same fee twice.
        // The cost-basis and realized-PnL reallocation above applies either way.
        if (!previous.accountingCashSuperseded) this.state.cashUsd -= delta;
        previous.feeUsd = incoming.feeUsd; previous.feeSource = "reported";
      }
      previous.status = nextStatus;
      this.persist(true); this.emitFill(previous); return true;
    }
    const order = this.find(previous.orderId);
    if (!order) throw new Error("failed trade has no owned order");
    const position = this.position(previous.tokenId), amount = previous.shares * previous.price;
    if (previous.direction === "BUY") {
      if (position.shares + EPS < previous.shares || position.costUsd + EPS < amount + previous.feeUsd) {
        this.state.risk.halted = true; this.state.risk.reason = "failed trade requires account reconciliation";
        this.persist(true); throw new Error("failed provisional buy was already disposed; account reconciliation required");
      }
      position.shares = Math.max(0, position.shares - previous.shares);
      position.costUsd = Math.max(0, position.costUsd - (amount + previous.feeUsd));
      this.state.cashUsd += amount + previous.feeUsd;
    } else {
      const basis = previous.accountingBasisUsd;
      if (basis == null) throw new Error("failed provisional sell has no basis");
      position.shares += previous.shares; position.costUsd += basis;
      position.realizedPnlUsd -= amount - previous.feeUsd - basis;
      this.state.cashUsd -= amount - previous.feeUsd;
    }
    previous.status = "FAILED";
    order.filledShares = Math.max(0, order.filledShares - previous.shares);
    order.status = "UNKNOWN"; order.reconciliationPending = true;
    // A BUY can hold more shares than it ordered (a better price): never a
    // negative remainder.
    const remaining = Math.max(0, order.shares - order.filledShares);
    const fee = remaining > EPS ? this.options.adapters.estimateFee?.({ ...order, shares: remaining }) ?? 0 : 0;
    order.reservedUsd = order.direction === "BUY" ? this.buyReservationUsd(order, fee) : fee;
    order.reservedShares = order.direction === "SELL" ? remaining : 0;
    this.state.risk.halted = true; this.state.risk.reason = "failed trade requires reconciliation";
    this.notify(order, true); this.emitFill(previous);
    return true;
  }

  reconcile(account: AccountSnapshot, netCashFlowUsd = 0, cancelledOrderIds: readonly string[] = []): void {
    this.validateAccount(account);
    if (!finite(netCashFlowUsd)) throw new Error("invalid external cash flow adjustment");
    if (account.accountId !== this.state.accountId || this.jobs.size) throw new Error("reconciliation requires the same account and no requests in flight");
    const lastAccountAt = this.state.accountAt ?? -Infinity;
    if (account.at + EPS < lastAccountAt) throw new Error("account snapshot is older than the last accepted snapshot");
    if ((account.cashAt ?? account.at) + EPS < (this.state.cashAt ?? -Infinity)) throw new Error("cash observation is older than the last accepted snapshot");
    if (this.state.orders.some(o => o.status === "UNKNOWN" && !o.orderId)) {
      throw new Error("unidentified submission must be resolved before replacing account state");
    }
    // Reconciliation may reject late in validation. Stage every mutation so a
    // rejected read cannot release reservations or double-count a later fill.
    const next = copy(this.state);
    const cancelled = new Set(cancelledOrderIds);
    const newlyCancelled = new Set<string>();
    const quarantined = new Set(next.quarantinedOrderIds ?? []);
    const openIds = new Set(account.openOrders.map(o => o.orderId));
    for (const order of next.orders.filter(active)) {
      if (!order.orderId) throw new Error("active order without identity requires reconciliation");
      if (!openIds.has(order.orderId)) {
        if (quarantined.has(order.orderId) && order.status === "UNKNOWN") continue;
        if (!cancelled.has(order.orderId)) throw new Error("missing order needs trade/cancel evidence before reconciliation");
        // Keep the reservation for one subsequent account read in case a
        // fill is still in flight from the disconnect window.
        order.status = "CANCELLED";
        order.cancellationSource = "account_read";
        order.venueStatus = order.venueStatus ?? "canceled";
        order.venueStatusSource = "account_read";
        order.venueStatusAt = account.at;
        order.venueStatusLatencyMs = Math.max(0, (account.at - order.createdAt) * 1000);
        if (order.httpAckAt !== undefined) {
          order.venueStatusAfterAckLatencyMs = Math.max(0, (account.at - order.httpAckAt) * 1000);
        }
        order.reconciliationPending = true;
        quarantined.delete(order.orderId);
        newlyCancelled.add(order.orderId);
        continue;
      }
      const incoming = account.openOrders.find(o => o.orderId === order.orderId)!;
      // Compare with a tolerance, not `!==`: filledShares is a running float sum
      // of fills (97.85 + 4.1 = 101.94999999999999) and the venue's size_matched
      // is a fresh decimal (101.95). A strict compare made every reconcile throw
      // "apply missing fills" and blocked the market forever. A genuine missing
      // fill is far larger than EPS, so it is still caught.
      if (Math.abs(incoming.filledShares - order.filledShares) > EPS) throw new Error("apply missing fills before reconciliation");
    }
    for (const order of next.orders.filter(o => o.reconciliationPending)) {
      if (!order.orderId) throw new Error("cancelled order without identity requires reconciliation");
      const incoming = account.openOrders.find(o => o.orderId === order.orderId);
      if (!incoming) {
        if (quarantined.has(order.orderId) && order.status === "UNKNOWN") continue;
        if (newlyCancelled.has(order.orderId)) continue;
        order.reconciliationPending = false;
        order.reservedUsd = 0;
        order.reservedShares = 0;
      }
    }
    next.cashUsd = account.cashUsd; next.positions = copy(account.positions); next.accountAt = account.at; next.cashAt = account.cashAt ?? account.at;
    // This balance is authoritative and already nets the real fees of every fill
    // it observed, so those fills must never charge cash again when a reported
    // fee arrives late.
    const pricedThrough = account.cashAt ?? account.at;
    for (const fill of next.fills) {
      // Only a settled fill is known to be inside the venue balance. A MATCHED/
      // MINED/RETRYING fill may not be reflected yet (BUGS P1-7); marking it
      // superseded would let the stale balance erase it permanently, since a
      // later CONFIRMED only updates status. A fill with no status is a legacy
      // or already-settled record.
      const settled = fill.status === undefined || fill.status === "CONFIRMED" || fill.status === "FAILED";
      if (settled && fill.ts <= pricedThrough + EPS) fill.accountingCashSuperseded = true;
    }
    for (const incoming of account.openOrders) {
      const current = incoming.orderId && next.orders.find(o => o.orderId === incoming.orderId || o.clientOrderId === incoming.orderId);
      if (current) {
        if (current.reconciliationPending) {
          if (Math.abs(incoming.filledShares - current.filledShares) > EPS) {
            throw new Error("apply missing fills before reconciliation");
          }
          if (quarantined.has(current.orderId!)) {
            quarantined.delete(current.orderId!);
            current.reconciliationPending = false;
          } else {
            // A venue may still list an order after a cancel ACK. Keep the
            // local cancelled state until a later read removes it.
            continue;
          }
        }
        if (!active(current) && !current.reconciliationPending) {
          throw new Error("terminal order reappeared in account snapshot");
        }
        Object.assign(current, copy(incoming), { clientOrderId: current.clientOrderId,
          strategyId: current.strategyId, reconciliationPending: false });
      }
      else next.orders.push(copy(incoming));
    }
    next.quarantinedOrderIds = [...quarantined];
    this.validateAccount({ ...account, openOrders: next.orders });
    const reconciliationBlocked = next.orders.some(order =>
      (order.status === "UNKNOWN" || order.reconciliationPending === true)
      && !quarantined.has(order.orderId ?? "")
      && !["canceled", "cancelled", "expired"].includes(order.venueStatus ?? ""));
    if (next.risk.reason?.includes("reconciliation") && !reconciliationBlocked) {
      next.risk.halted = false; delete next.risk.reason;
    }
    if (netCashFlowUsd !== 0 && (account.cashFlowCoverage || account.externalFlows)) {
      throw new Error("external cash flow adjustment must use either classified evidence or an explicit amount");
    }
    this.applyCashFlowEvidence(next, account);
    const priorBaseline = this.state.risk.baselineEquityUsd;
    next.risk.baselineEquityUsd += netCashFlowUsd;
    if (next.risk.reason === "daily loss limit" && next.risk.baselineEquityUsd !== priorBaseline) {
      const equity = next.cashUsd + next.positions.reduce((sum, position) =>
        sum + this.markValue(position), 0);
      if (this.options.limits.dailyLossUsd != null && equity - next.risk.baselineEquityUsd > -this.options.limits.dailyLossUsd + EPS) {
        next.risk.halted = false; delete next.risk.reason;
      }
    }
    this.state = next;
    // `copy` is a structuredClone, so every fill in `next` is a NEW object. The
    // fill indexes still referenced the discarded ones, so a later fee
    // correction or FAILED reversal mutated a detached copy while applying its
    // cash side effects to live state — leaving the persisted fill ledger
    // permanently disagreeing with cash and realized PnL.
    this.reindexFills();
    this.persist(true); this.emit({ kind: "account", snapshot: copy(account) });
  }
  private reindexFills(): void {
    this.fillByKey.clear(); this.fillIndexByKey.clear(); this.fillOrderByTradeId.clear();
    this.state.fills.forEach((fill, index) => {
      this.registerTradeLeg(fill.tradeId, fill.orderId);
      const key = this.fillKey(fill);
      this.fillByKey.set(key, fill);
      this.fillIndexByKey.set(key, index);
    });
  }
  async idle(): Promise<void> { while (this.jobs.size) await Promise.allSettled([...this.jobs]); }
  async stop(reason = "operator stop"): Promise<void> {
    this.stopped = true;
    if (!this.state.risk.halted) { this.state.risk.halted = true; this.state.risk.reason = "platform stopped"; }
    await this.idle();
    // A quarantined UNKNOWN order has already had a complete authenticated
    // open-order snapshot and has no venue terminal evidence.  Its outcome is
    // still unresolved, but retrying cancel on every local shutdown cannot
    // make that evidence appear and used to turn every otherwise clean run
    // into a process failure.  Keep its reservation and reconciliation flag;
    // only orders that are still actionable are sent through cancel here.
    const isQuarantined = (order: OrderRecord) =>
      order.orderId != null && this.isOrderQuarantined(order.orderId);
    const ownedActive = () => this.state.orders.filter(o =>
      active(o) && o.strategyId !== "external" && !isQuarantined(o));
    let failure: unknown;
    try {
      const result = await Promise.allSettled(ownedActive().map(o => this.cancel(o.orderId ?? o.clientOrderId)));
      if (result.some(item => item.status === "rejected")) throw new Error("stop left unresolved orders");
      this.options.adapters.beforeFinalReconcile?.();
      let unresolved = this.state.orders.some(o =>
        reservationPending(o) && o.strategyId !== "external" && !isQuarantined(o));
      if (unresolved && this.options.adapters.readAccount) {
        try {
          this.reconcile(await this.options.adapters.readAccount());
        } catch {
          // Keep the fail-closed state when the final ordinary account read
          // cannot prove every cancellation and fill outcome.
        }
        unresolved = this.state.orders.some(o =>
          reservationPending(o) && o.strategyId !== "external" && !isQuarantined(o));
      }
      if (unresolved) throw new Error("stop left unresolved orders");
    } catch (error) {
      failure = error;
    }
    // Operators and the control plane need a terminal event even when a
    // venue timeout leaves an order unresolved. The risk state remains closed
    // and the original error is still returned to the caller.
    try { this.persist(true); } catch (error) { failure ??= error; }
    this.emit({ kind: "stopped", reason: failure ? `${reason}: unresolved orders` : reason });
    if (failure) throw failure instanceof Error ? failure : new Error("stop failed");
  }
}
