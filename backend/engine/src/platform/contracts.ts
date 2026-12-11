/** Venue-neutral contracts. Strategies never import a venue client or maker configuration. */
export type Direction = "BUY" | "SELL";
export type TimeInForce = "GTC" | "FOK" | "FAK";
export type TradingMode = "live";
/** Asset identity is carried by the runtime; the market-data layer owns the producer mapping. */
export type AssetId = "btc" | "eth" | "sol" | (string & {});
export type PriceLevel = [price: number, shares: number];
export interface Instrument {
  tokenId: string;
  marketId: string;
  outcome: string;
  tickSize: number;
  minOrderSize: number;
  feeRate?: number;
  feeExponent?: number;
  takerDelayMs?: number;
}
export interface MarketInfo {
  id: string;
  /** Canonical selected asset for this market. Legacy callers may omit it only for BTC compatibility. */
  assetId?: AssetId;
  /** Explicit five-minute execution identity from market discovery. */
  roundId: string;
  name: string;
  startsAt: number;
  endsAt: number;
  instruments: Instrument[];
}
export interface Book {
  tokenId: string;
  ts: number;
  /** Exchange timestamp, when the venue supplies one. `ts` remains the ordering key. */
  exchangeTs?: number;
  receivedAt?: number;
  receivedAtMonoMs?: number;
  processedAtMonoMs?: number;
  processingLatencyMs?: number;
  /** Local receive age calculated from exchange and local clocks; may be unavailable. */
  sourceAgeMs?: number;
  source?: "polymarket-ws" | "clob-rest";
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  /** Sorted best first. Strategies may slice(0, 5) for top-five depth. */
  bids?: PriceLevel[];
  asks?: PriceLevel[];
  /** Venue L2 clock; never replaced by a faster top-of-book timestamp. */
  depthSourceAt?: number;
  depthExpiresAt?: number;
}
/** Paired market snapshot accepted by the trading runtime after feed gating. */
export interface RuntimeMarketAssetSnapshot {
  assetId: string;
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  bids?: PriceLevel[];
  asks?: PriceLevel[];
  /** Venue L2 clock; absent means depth is unavailable for execution/display. */
  depthSourceAt?: number;
  depthExpiresAt?: number;
  sourceAt?: number;
  expiresAt?: number;
  sequence?: number;
}
export interface MarketBookSnapshot {
  assetId?: AssetId;
  marketId?: string;
  roundId?: string;
  sequence?: number;
  sourceAt?: number;
  expiresAt?: number;
  YES?: RuntimeMarketAssetSnapshot;
  NO?: RuntimeMarketAssetSnapshot;
  /** Feed receive/processing telemetry. These never replace sourceAt. */
  tsUnix: number;
  receivedAtUnix?: number;
  receivedAtMonoMs?: number;
  processedAtMonoMs?: number;
  marketAgeMs?: number;
  source?: "polymarket-ws" | "clob-rest";
  /** Legacy fields remain readable by old observers only. */
  upExchangeTsUnix?: number;
  downExchangeTsUnix?: number;
  upReceivedAtUnix?: number;
  downReceivedAtUnix?: number;
  upReceivedAtMonoMs?: number;
  downReceivedAtMonoMs?: number;
  upProcessedAtMonoMs?: number;
  downProcessedAtMonoMs?: number;
  upMarketAgeMs?: number;
  downMarketAgeMs?: number;
  upBid?: number;
  upAsk?: number;
  downBid?: number;
  downAsk?: number;
  upBidSz?: number;
  upAskSz?: number;
  downBidSz?: number;
  downAskSz?: number;
  upBidLevels?: PriceLevel[];
  upAskLevels?: PriceLevel[];
  downBidLevels?: PriceLevel[];
  downAskLevels?: PriceLevel[];
}
export interface OrderRequest {
  clientOrderId: string;
  strategyId: string;
  /** Optional caller assertion; the platform fills it from the registered market. */
  marketId?: string;
  roundId?: string;
  assetId?: AssetId;
  tokenId: string;
  direction: Direction;
  price: number;
  shares: number;
  timeInForce: TimeInForce;
  postOnly: boolean;
  /** Optional strategy round cap; execution includes fee and unknown-order reserves. */
  roundBudgetUsd?: number;
}
/** Lead trade venues (USDT perpetuals) and the two lines each arrives on:
 * direct WebSocket here, or relayed from Tokyo. */
export type LeadVenue = "bybit" | "binance" | "okx" | "binance-spot";
export type LeadLine = "direct" | "tokyo";
/** binance-spot is Binance spot BTCUSDT. It is a feed the relay carries so a
 * reader can measure taker flow across more of the market (a tenth of the
 * perp volume, but it lifts a taker-flow rule about 9 % over 40 days:
 * lead-signal results/venue-count.md; Bybit and OKX spot are too small to add
 * anything). It is NOT one of the 2 bp signal venues: the live strategy runs
 * its detectors on LEAD_SIGNAL_VENUES. */
export const LEAD_VENUES: readonly LeadVenue[] = ["bybit", "binance", "okx", "binance-spot"];
/** The venues a 2 bp detector may run on (the USDT perpetuals). */
export const LEAD_SIGNAL_VENUES: readonly LeadVenue[] = ["bybit", "binance", "okx"];
export type OrderStatus = "SUBMITTING" | "OPEN" | "PARTIAL" | "FILLED" | "CANCELLED" | "REJECTED" | "UNKNOWN";
export type VenueOrderStatus = "live" | "matched" | "delayed" | "unmatched" | "canceled" | "cancelled" | "expired";
export type VenueStateSource = "http_ack" | "user_ws" | "account_read";
export type CancellationSource = "local_http" | "user_ws" | "account_read";
const VENUE_ORDER_STATUSES = new Set<VenueOrderStatus>(["live", "matched", "delayed", "unmatched", "canceled", "cancelled", "expired"]);
export function normalizeVenueOrderStatus(value: unknown): VenueOrderStatus | undefined {
  const status = typeof value === "string" ? value.trim().toLowerCase() as VenueOrderStatus : undefined;
  return status && VENUE_ORDER_STATUSES.has(status) ? status : undefined;
}
export interface OrderRecord extends OrderRequest {
  orderId?: string;
  status: OrderStatus;
  /** Last official CLOB order state; it does not replace the local lifecycle. */
  venueStatus?: VenueOrderStatus;
  /** Source and receive time for the latest official venue state. */
  venueStatusSource?: VenueStateSource;
  venueStatusAt?: number;
  venueStatusLatencyMs?: number;
  /** Additional time from the order HTTP ACK until a later venue state report. */
  venueStatusAfterAckLatencyMs?: number;
  /** Wall-clock time at which the CLOB HTTP order response was accepted. */
  httpAckAt?: number;
  /** Wall-clock seconds when the venue's HTTP reply to the order POST arrived:
   * accepted, rejected or unknown. Timing only; nothing decides on it. */
  venueReplyAt?: number;
  /** Wall-clock seconds when the order POST was started (CLOB client). */
  postSentAt?: number;
  filledShares: number;
  reservedUsd: number;
  reservedShares: number;
  createdAt: number;
  updatedAt: number;
  error?: string;
  tradeIds?: string[];
  signLatencyMs?: number;
  riskMetadataLatencyMs?: number;
  l2HeaderLatencyMs?: number;
  responseHeadersLatencyMs?: number;
  responseBodyLatencyMs?: number;
  postLatencyMs?: number;
  failurePhase?: "risk_metadata" | "signing" | "post";
  ackLatencyMs?: number;
  totalLatencyMs?: number;
  triggerToPostLatencyMs?: number;
  decisionToPostLatencyMs?: number;
  reactionLatencyMs?: number;
  durableCommitLatencyMs?: number;
  /** Wall-clock seconds when the core started the venue cancel request. */
  cancelRequestedAt?: number;
  /** Wall-clock seconds when the venue confirmed the cancellation. */
  cancelAckAt?: number;
  cancelAckLatencyMs?: number;
  /** A venue cancel ACK can race with a fill already in flight. */
  reconciliationPending?: boolean;
  /** Distinguishes an engine cancel request from an exchange-side termination. */
  cancellationSource?: CancellationSource;
  /** Signed order identity persisted before HTTP; never exposed in UI journals. */
  prepared?: PreparedOrder;
  identityProtocol?: "signed-before-post";
  preparedReplayAttempts?: number;
}
export interface PreparedOrder { orderHash: string; signedPayload: unknown; preparedAt: number }
export type TradeStatus = "MATCHED" | "MATCHED_NOT_BROADCASTED" | "MINED" | "RETRYING" | "CONFIRMED" | "FAILED";
export interface TradeFill {
  tradeId: string;
  orderId: string;
  /** Market identity carried through authenticated fills. */
  marketId?: string;
  roundId?: string;
  assetId?: AssetId;
  tokenId: string;
  direction: Direction;
  price: number;
  shares: number;
  feeUsd: number;
  ts: number;
  isMaker: boolean;
  status?: TradeStatus;
  feeSource?: "reported" | "rate-derived" | "estimate";
  /** Basis removed by a provisional SELL, retained for an exact failure compensation. */
  accountingBasisUsd?: number;
  accountingInventoryBeforeShares?: number;
  /** Set once an authoritative account read has superseded our local cash for this
   * fill. A later reported-fee correction must then NOT charge cash again: the
   * venue balance already nets the real fee. */
  accountingCashSuperseded?: boolean;
}
export interface Position {
  tokenId: string;
  shares: number;
  costUsd: number;
  realizedPnlUsd: number;
  /** The venue's own mark (Data API curPrice) from the last account read. */
  markPrice?: number;
  /** The market has resolved: markPrice is the payout per share (1 or 0). */
  resolved?: boolean;
}
export interface AccountSnapshot {
  accountId: string;
  at: number;
  /** Cash section observation time; other account queries may finish later. */
  cashAt?: number;
  cashUsd: number;
  positions: Position[];
  openOrders: OrderRecord[];
  /** Queries are ordinary venue reads; no atomic provider is required. */
  complete: boolean;
  cashFlowCoverage?: CashFlowCoverage;
  externalFlows?: ExternalCashFlow[];
}
export interface CashFlowCoverage {
  fromBlock: number;
  toBlock: number;
  /** Unix seconds for the actual scanned block boundaries. */
  fromAt: number;
  toAt: number;
  /** Complete classification of this block window, not a claim of real-time finality. */
  complete: boolean;
  reason?: string;
}
export interface ExternalCashFlow {
  id: string;
  kind: "deposit" | "withdrawal";
  amountUsd: number;
  block: number;
  at: number;
  transactionHash: string;
}
export interface CashFlowTracking {
  baselineAt: number;
  baselineBlock?: number;
  cursorBlock?: number;
  coveredThroughAt?: number;
  complete: boolean;
  reason?: string;
  appliedFlows: ExternalCashFlow[];
}
export interface HardLimits {
  capitalUsd: number;
  /** Unset disables only the optional daily loss stop; cash checks remain active. */
  dailyLossUsd?: number | null;
  /** Profit ratchet (2026-11-25, needs dailyLossUsd, off unless both set):
   * every ratchetStepUsd the day's peak PnL gains lifts the stop line
   * ratchetLiftUsd, and the stop stays dailyLossUsd under that line:
   *   line = floor(max(peak, 0) / step) * lift - dailyLossUsd
   * The line only rises, so a recovery the same day does not lower it. */
  ratchetStepUsd?: number | null;
  ratchetLiftUsd?: number | null;
  maxOrderUsd: number;
  maxOpenOrders: number;
}
export interface RiskView {
  halted: boolean;
  reason?: string;
  /** Number of orders whose venue outcome is not yet confirmed. */
  unresolvedOrderCount?: number;
  /** True while any order still needs authenticated venue evidence. */
  reconciliationRequired?: boolean;
  /** Markets blocked by an unresolved order; other markets may continue. */
  blockedMarketIds?: string[];
  day: string;
  baselineAt: number;
  /** Account observation included in a day boundary baseline, for late flow corrections. */
  baselineAccountAt?: number;
  baselineEquityUsd: number;
  equityUsd: number;
  dailyPnlUsd: number;
  /** The day's highest dailyPnlUsd so far (reset at the day boundary). */
  dailyPeakPnlUsd?: number;
  occupiedUsd: number;
  availableUsd: number;
  cashFlowComplete?: boolean;
  cashFlowReason?: string;
  cashFlowCoverageFrom?: number;
  cashFlowCoverageUntil?: number;
  netExternalFlowUsd?: number;
  pnlVerified?: boolean;
  dailyLossStatus?: "disabled" | "active" | "estimated";
}
export interface CoreState {
  schemaVersion: 1;
  accountId: string;
  /** Last ordinary account snapshot accepted by reconcile(). */
  accountAt?: number;
  /** Observation time of the cash section accepted by reconcile(). */
  cashAt?: number;
  mode: TradingMode;
  cashUsd: number;
  positions: Position[];
  orders: OrderRecord[];
  fills: TradeFill[];
  /** UNKNOWN orders whose complete open-order snapshot excludes them while detail lookup is unavailable. */
  quarantinedOrderIds?: string[];
  risk: RiskView;
  /** Opaque plugin state is persisted in the same commit as the account ledger. */
  strategyStates?: Record<string, unknown>;
  markets?: MarketInfo[];
  cashFlowTracking?: CashFlowTracking;
}
export interface GatewayAck {
  status: "accepted" | "rejected" | "unknown";
  venueStatus?: VenueOrderStatus;
  orderId?: string;
  error?: string;
  tradeIds?: string[];
  signLatencyMs?: number;
  riskMetadataLatencyMs?: number;
  l2HeaderLatencyMs?: number;
  responseHeadersLatencyMs?: number;
  responseBodyLatencyMs?: number;
  postLatencyMs?: number;
  failurePhase?: "risk_metadata" | "signing" | "post";
  ackLatencyMs?: number;
  totalLatencyMs?: number;
  triggerToPostLatencyMs?: number;
  decisionToPostLatencyMs?: number;
  reactionLatencyMs?: number;
  /** Wall-clock seconds when the order POST was started (CLOB client). */
  postSentAt?: number;
}
export interface ExecutionTiming {
  /** Monotonic receive time of the market frame that produced this action. */
  triggerReceivedAtMonoMs?: number;
  /** Monotonic time immediately after the synchronous strategy decision. */
  decisionAtMonoMs?: number;
  /** Called by the gateway once the order's HTTP request has been issued:
   * work that need not precede the POST (broadcasts, journal) runs here. */
  onPostSent?: () => void;
}
export interface OrderGateway {
  readonly mode: TradingMode;
  readonly durableIdentity?: boolean;
  submit(request: OrderRequest, instrument: Instrument, prepared?: (value: PreparedOrder) => void,
    timing?: ExecutionTiming): Promise<GatewayAck>;
  cancel(orderId: string): Promise<boolean>;
  /** No hidden position selection or automatic account-wide cancellation. */
  close?(): Promise<void>;
}
export interface SettlementRequest {
  marketId: string;
  /** Explicit market round when the caller already has it. */
  roundId?: string;
  assetId?: AssetId;
  tokenIds: string[];
}
export interface SettlementResult {
  marketId: string;
  /** Resolved only from the registered market identity, never from time or slug. */
  roundId?: string;
  assetId?: AssetId;
  state: "confirmed" | "pending" | "unsupported";
  transactionId?: string;
  reason?: string;
  /** False for no-holdings completion and pending or failed transactions. */
  payoutVerified?: boolean;
  /** "zero_payout": only losing tokens were held, the payout vector proves 0 and
   * no transaction exists. Every other verified payout carries a tx hash. */
  payoutProof?: "zero_payout";
  /** The token the official payout vector pays in full, once read (absent on 50/50). */
  winningTokenId?: string;
  creditedUsd?: number;
  expectedPayoutUsd?: number;
  /** Balance observations can include unrelated wallet activity; not round PnL. */
  cashBeforeUsd?: number;
  cashAfterUsd?: number;
}
export interface PlatformAdapters {
  gateway: OrderGateway;
  readAccount?: () => Promise<AccountSnapshot>;
  /** Freeze authenticated event sources before the final account read on stop. */
  beforeFinalReconcile?: () => void;
  discoverMarkets?: () => Promise<MarketInfo[]>;
  settle?: (request: SettlementRequest) => Promise<SettlementResult>;
  /** A fee reserve is a venue rule, not a strategy parameter. */
  estimateFee?: (request: OrderRequest) => number;
  /** Hold a pending background snapshot until a signed identity can join it. */
  deferPersistence?: () => void;
  /** Persist only the signed order identity before the venue POST. */
  persistPreparedOrder?: (order: OrderRecord) => void;
  persist?: (state: CoreState, critical: boolean) => void;
  record?: (event: TradingEvent) => void;
}
export type TradingEvent =
  | { kind: "market"; market: MarketInfo }
  | { kind: "book"; book: Book; snapshot?: undefined }
  | { kind: "book"; snapshot: MarketBookSnapshot; marketId: string; roundId: string; assetId?: AssetId; book?: undefined }
  /** Lead signal; receivedAtUnix is when we saw the trade (S). */
  | { kind: "lead"; assetId: AssetId; direction: "UP" | "DOWN"; price: number; refPrice: number; moveBp: number;
      /** The signal's venue's price at the round open (absent if the feed started mid-round). */
      openPrice?: number;
      /** Mean venue price over (R-60, R] (absent unless the feed covered that minute). */
      openMean60?: number;
      /** This venue's signals and 1 s return std (bp) in the 300 s before it (absent without the history). */
      signals300?: number; vol300Bp?: number;
      /** The venue whose detector fired and the line its trade came in on first.
       * tradeId is per venue: (venue, tradeId) identifies a signal. */
      venue: LeadVenue; line: LeadLine;
      /** Tokyo relay receive time (ms) when line is "tokyo". */
      relayRecvMs?: number;
      tradeId: number; tradeTimeMs: number; receivedAtUnix: number; receivedAtMonoMs: number;
      /** Which detector fired (2026-12-07): "2bp" the per-venue 2 bp rule,
       * "flow" the live taker-flow detector over all four feeds (venue is the
       * feed of the trade that completed it, binance-spot possible; it has no
       * 2 bp move: moveBp 0, refPrice = price). Absent = "2bp". (source, venue,
       * tradeId) identifies a signal: one trade can complete both. */
      source?: "2bp" | "flow";
      /** Flow only: the window's net taker BTC (signed) and its trade count. */
      netBtc?: number; flowTrades?: number; spotPrice?: number }
  /** fairMode v1: the round's official price to beat (Polymarket crypto-price
   * openPrice, the 60 s Chainlink TWAP before the open), fetched by the CLI;
   * receivedAtUnix is our wall clock when the reply arrived. */
  | { kind: "target"; assetId: AssetId; marketId: string; roundId: string; price: number; receivedAtUnix: number }
  /** scheme live (2026-12-11): the CLI's 100 ms price tick from the Bybit perp
   * detector: its latest trade, the 60 s mean before the round's open and the
   * 300 s volatility (absent until the history covers them). receivedAtUnix
   * is the tick's wall clock; tradeTimeMs the latest trade's exchange time. */
  | { kind: "price"; assetId: AssetId; price: number; tradeTimeMs: number; receivedAtUnix: number; receivedAtMonoMs: number;
      openMean60?: number; vol300Bp?: number }
  | { kind: "fill"; fill: TradeFill; marketId?: string; roundId?: string; assetId?: AssetId }
  | { kind: "order"; order: OrderRecord; marketId?: string; roundId?: string; assetId?: AssetId }
  | { kind: "account"; snapshot: AccountSnapshot }
  | { kind: "settlement"; result: SettlementResult }
  | { kind: "timer"; ts: number }
  | { kind: "latency"; metric: string; durationMs: number; ts: number; marketId?: string;
      tokenId?: string; strategyId?: string; clientOrderId?: string; orderId?: string; outcome?: string }
  | { kind: "stopped"; reason: string }
  | { kind: "error"; message: string; strategyId?: string; clientOrderId?: string; orderId?: string; marketId?: string; code?: string;
      /** account_recovery_started: the markets whose orders the recovery blocks. */
      marketIds?: string[] };
export type StrategyAction =
  | { kind: "submit"; order: Omit<OrderRequest, "strategyId"> }
  | { kind: "cancel"; orderId: string }
  | { kind: "replace"; orderId: string; order: Omit<OrderRequest, "strategyId"> };
export interface StrategyContext {
  readonly mode: TradingMode;
  readonly now: number;
  readonly markets: readonly MarketInfo[];
  readonly books: readonly Book[];
  readonly account: Readonly<Omit<CoreState, "fills">>;
  readonly estimateFee?: (order: Omit<OrderRequest, "strategyId">) => number;
}
export interface StrategyPlugin {
  readonly id: string;
  onEvent(event: TradingEvent, context: StrategyContext): readonly StrategyAction[];
  onStop?(): void;
}
export interface CoreOptions {
  account: AccountSnapshot;
  instruments: Instrument[];
  limits: HardLimits;
  adapters: PlatformAdapters;
  restored?: CoreState;
  now?: () => number;
  onEvent?: (event: TradingEvent) => void;
}
