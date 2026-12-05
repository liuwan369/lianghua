import { createHmac } from "node:crypto";
import diagnosticsChannel from "node:diagnostics_channel";
import {
  AssetType,
  ClobClient,
  isV2Order,
  OrderType,
  orderToJsonV1,
  orderToJsonV2,
  getContractConfig,
  Side as ClobSide,
  type ApiKeyCreds,
  type OrderResponse,
  type SignedOrder,
  type TickSize,
} from "@polymarket/clob-client-v2";
import {
  createWalletClient,
  hashTypedData,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import {
  envWalletOverrides,
  resolveWallet,
  rpcTransport,
  signatureTypeLabel,
} from "./wallet.js";
import { normalizeVenueOrderStatus, type PreparedOrder, type VenueOrderStatus } from "../../platform/contracts.js";

export type { ApiKeyCreds };

const DEFAULT_RPC = "https://polygon-bor-rpc.publicnode.com";

export const DEFAULT_HOST =
  process.env.CLOB_HOST ?? "https://clob.polymarket.com";

/** Measured on the Dublin host against clob.polymarket.com: a fresh connection
 * costs 80-139ms to first byte, a reused one 24-29ms. Node's default dispatcher
 * drops an idle socket after 4s, so a five-minute round always paid the full
 * handshake on its one and only order — the probe saw 5 reconnects in 6 requests.
 * With these settings the same probe reused a single socket across a 60s idle
 * gap, which is the whole point: the round's one order starts warm. */
const TRANSPORT_KEEPALIVE_TIMEOUT_MS = 60_000;
const TRANSPORT_KEEPALIVE_MAX_TIMEOUT_MS = 600_000;
/** Order posting is order-sensitive; pipelining would head-of-line block it.
 * `connections` is deliberately left unset: on an Agent it caps concurrent
 * sockets per origin, and market discovery alone runs four CLOB reads at once,
 * so any cap would let the order POST queue behind them and time out unsent. */
const TRANSPORT_PIPELINING = 1;
/** With the Agent installed the probe kept one socket across a 60s idle gap but
 * reconnected after 180s — our own keepAliveTimeout expiring. Rounds are 300s
 * apart, so the Agent alone cannot carry a warm socket from one order to the
 * next; the touch renews it inside the 60s window. */
const TRANSPORT_TOUCH_INTERVAL_MS = 30_000;
const TRANSPORT_TOUCH_TIMEOUT_MS = 2_000;

let transportInstalled = false;

/** "The request has left": undici publishes `undici:request:bodySent` once a
 * request's body is written to the socket. fetch() returning only queues it:
 * work run right after fetch() delayed the bytes by its own duration (review
 * 2026-10-29: 20 ms of work after fetch(), the server got the request at
 * +20.7 ms, also after a microtask; with bodySent, +0.6 ms). One waiter per
 * POST path; a body-sent POST to that path fires the oldest waiter. */
const bodySentWaiters = new Map<string, Array<() => void>>();
let bodySentSubscribed = false;
function onBodySent(path: string, run: () => void): () => void {
  if (!bodySentSubscribed) {
    bodySentSubscribed = true;
    diagnosticsChannel.subscribe("undici:request:bodySent", message => {
      const request = (message as { request?: { method?: string; path?: string } }).request;
      if (request?.method !== "POST" || !request.path) return;
      const queue = bodySentWaiters.get(request.path);
      const next = queue?.shift();
      if (queue && !queue.length) bodySentWaiters.delete(request.path);
      try { next?.(); } catch { /* post-send work never fails the order */ }
    });
  }
  const queue = bodySentWaiters.get(path) ?? [];
  queue.push(run);
  bodySentWaiters.set(path, queue);
  return () => {
    const list = bodySentWaiters.get(path);
    const at = list?.indexOf(run) ?? -1;
    if (list && at >= 0) list.splice(at, 1);
    if (list && !list.length) bodySentWaiters.delete(path);
  };
}

/** Reuse one warm TLS connection per origin for the whole process.
 *
 * Node's global `fetch` reads its dispatcher from a well-known symbol shared
 * with the npm `undici` copy, so replacing it here reaches the order POST in
 * `fetchJson` without touching the call sites. An `Agent` (not a `Pool`) is
 * required: this process also fetches Gamma, the Polygon RPCs, the relayer and
 * polymarket.com through the same global `fetch`, and a `Pool` is bound to a
 * single origin and would fail every one of them.
 *
 * Keep-alive is an optimisation, never a precondition for trading, so any
 * failure here degrades to the default dispatcher instead of refusing orders. */
async function installKeepAliveTransport(): Promise<void> {
  if (transportInstalled) return;
  transportInstalled = true;
  try {
    const { Agent, setGlobalDispatcher } = await import("undici");
    setGlobalDispatcher(new Agent({
      keepAliveTimeout: TRANSPORT_KEEPALIVE_TIMEOUT_MS,
      keepAliveMaxTimeout: TRANSPORT_KEEPALIVE_MAX_TIMEOUT_MS,
      pipelining: TRANSPORT_PIPELINING,
      connect: { timeout: 10_000, keepAlive: true, keepAliveInitialDelay: 10_000 },
    }));
    console.info(`CLOB transport keep-alive installed (idle ${TRANSPORT_KEEPALIVE_TIMEOUT_MS / 1000}s)`);
  } catch (error) {
    console.warn(`CLOB transport keep-alive unavailable (${error instanceof Error ? error.message : String(error)})`);
  }
}

/** Presigned orders are FAK, not post-only; the key carries both so a GTC or
 * post-only order never posts a FAK's signature. */
const presignKey = (tokenId: string, direction: "BUY" | "SELL", price: number, size: number,
  timeInForce: "GTC" | "FOK" | "FAK", postOnly: boolean) =>
  `${tokenId}|${direction}|${Number(price.toFixed(6))}|${Number(size.toFixed(6))}|${timeInForce}|${postOnly}`;

export interface ClobWrapperOptions {
  key: string;
  /** Optional override — auto-detected via Gamma + on-chain when omitted. */
  sigType?: number;
  funder?: Address;
}

export interface SubmitOrderArgs {
  tokenId: string;
  price: number;
  size: number;
  tickSize: number;
  direction?: "BUY" | "SELL";
  timeInForce?: "GTC" | "FOK" | "FAK";
  postOnly?: boolean;
  onPrepared?: (prepared: PreparedOrder) => void;
  triggerReceivedAtMonoMs?: number;
  decisionAtMonoMs?: number;
  /** Runs right after the POST is issued (fetch called), once per order. */
  onPostSent?: () => void;
}

/** /clob-markets "v": "v2" is a Polymarket Protocol V2 market (ExchangeV3);
 * "v1" or absent a CTF market. */
export function marketExchange(version: unknown): 2 | 3 { return version === "v2" ? 3 : 2; }

/** The SDK signs for ExchangeV3 when given a positionID, for the CTF exchange
 * when given a tokenID (clob-client-v2 >= 1.3, resolveOrderRouting). */
function orderAsset(tokenId: string, exchange: 2 | 3): { tokenID: string } | { positionID: string } {
  return exchange === 3 ? { positionID: tokenId } : { tokenID: tokenId };
}

/** Mirrors the installed SDK's typed-data hash of a signed order. exchange 2:
 * a CTF (V1) market's order, domain "2" on CTF Exchange V2 (neg risk or not);
 * exchange 3: a Polymarket Protocol V2 market's, domain "3" on ExchangeV3 (no
 * neg-risk variant). Same order struct for both (docs migrate/polymarket-v2). */
export function signedV2OrderHash(order: SignedOrder, negRisk: boolean, exchange: 2 | 3 = 2): string {
  if (!isV2Order(order)) throw new Error("durable order identity requires v2 order");
  const config = getContractConfig(137);
  const fields = [
    ["salt", "uint256"], ["maker", "address"], ["signer", "address"], ["tokenId", "uint256"],
    ["makerAmount", "uint256"], ["takerAmount", "uint256"], ["side", "uint8"], ["signatureType", "uint8"],
    ["timestamp", "uint256"], ["metadata", "bytes32"], ["builder", "bytes32"],
  ].map(([name, type]) => ({ name, type }));
  const verifyingContract = exchange === 3 ? config.exchangeV3 : negRisk ? config.negRiskExchangeV2 : config.exchangeV2;
  return hashTypedData({ domain: { name: "Polymarket CTF Exchange", version: String(exchange), chainId: 137,
    verifyingContract: verifyingContract as Address },
    primaryType: "Order", types: { Order: fields }, message: { ...order, side: order.side === ClobSide.BUY ? 0 : 1 } });
}

export interface SubmitOrderResult {
  success: boolean;
  orderId?: string;
  status?: VenueOrderStatus;
  errorMsg?: string;
  latencyMs?: number;
  signLatencyMs?: number;
  ackLatencyMs?: number;
  /** Time spent generating the authenticated L2 headers for the POST. */
  l2HeaderLatencyMs?: number;
  /** Time from POST write until CLOB response headers arrive. */
  responseHeadersLatencyMs?: number;
  /** Time spent consuming the CLOB response body after headers arrive. */
  responseBodyLatencyMs?: number;
  /** HTTP POST round trip, including response body consumption. */
  postLatencyMs?: number;
  triggerToPostLatencyMs?: number;
  decisionToPostLatencyMs?: number;
  reactionLatencyMs?: number;
  /** Wall clock (Date.now() s) when the order POST was started, the instant
   * trigger/decisionToPostLatencyMs measure to on the monotonic clock. */
  postSentAt?: number;
  /** Time spent resolving signing metadata before the order was built. */
  riskMetadataLatencyMs?: number;
  /** Last phase reached when a submission failed or became unknown. */
  failurePhase?: "risk_metadata" | "signing" | "post";
  tradeIds?: string[];
  /** The request may have reached CLOB even though no ACK was received. */
  stateUnknown?: boolean;
  /** The venue's answer proves this order never rests and never fills: a FAK
   * that matched nothing, or a post-only order refused for crossing. It is over. */
  venueRefused?: boolean;
  /** The order posted was signed ahead (presign), not on the spot. */
  presigned?: boolean;
}

const DEFAULT_WARM_TIMEOUT_MS = 3_000;
/** The reconnect recovery window starts 5s before the observed gap, so an offset
 * beyond that can place the window after the disconnect and lose the fills it
 * exists to recover. Measured skew on a healthy NTP-synced host is 0-1s. */
const MAX_VENUE_CLOCK_SKEW_SECONDS = 3;
const DEFAULT_WARM_ATTEMPTS = 2;
const DEFAULT_ORDER_TIMEOUT_MS = 3_000;
/** The V2 payload's `deferExec` (docs: "Whether to defer execution", server
 * effect undocumented). False, as every official SDK sends it: with true (our
 * default until 2026-10-30) 4 of 7 live FAKs took 1.9-2.9 s to match (10-29);
 * with false 19 of 19 replied within 0.8 s, median 303 ms (10-30). CLOB_DEFER_EXEC=1
 * sends true again. */
const deferExec = () => process.env.CLOB_DEFER_EXEC === "1";
const POST_ORDER_PATH = "/order";
/** Signing settles at ~3ms by the fourth call in a fresh process. */
const SIGNING_WARM_ITERATIONS = 6;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const complete = (callback: () => void) => {
      if (done) return;
      done = true;
      cleanup();
      callback();
    };
    const onAbort = () => complete(() => reject(signal?.reason));
    const timer = setTimeout(() => complete(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`))), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => complete(() => resolve(value)),
      (error) => complete(() => reject(error)),
    );
  });
}

interface RequestTiming {
  requestStartMonoMs: number;
  l2HeaderLatencyMs?: number;
  responseHeadersLatencyMs?: number;
  responseBodyLatencyMs?: number;
  postLatencyMs?: number;
}

type RequestTimingSink = (timing: RequestTiming) => void;

function isVersionMismatch(value: unknown): boolean {
  try {
    return JSON.stringify(value).includes("order_version_mismatch");
  } catch {
    return false;
  }
}

function responseError(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const error = record.error ?? record.errorMsg ?? record.error_msg;
  if (error == null || error === "") return undefined;
  return typeof error === "string" ? error : JSON.stringify(error);
}

const FAK_NO_MATCH = /no orders found to match with FAK order/i;
const zeroAmount = (value: unknown) => value === undefined || value === "" || Number(value) === 0;

/** A FAK the venue's answer proves matched nothing: the no-match error (HTTP
 * 400 `{error, orderID}` live, docs/resources/error-codes), or an accepted
 * `unmatched` with nothing made, taken or traded. `delayed` is not one: its
 * matching has not happened yet. */
export function fakMatchedNothing(response: unknown, error: string | undefined): boolean {
  const record = response && typeof response === "object" ? response as Record<string, unknown> : {};
  // Words alone are not proof: a reply that names a trade or an amount made
  // matched something, whatever its error text says (review C F5).
  const nothingMade = zeroAmount(record.makingAmount) && zeroAmount(record.takingAmount) && responseTradeIds(response).length === 0;
  if (error !== undefined) return FAK_NO_MATCH.test(error) && nothingMade;
  return normalizeVenueOrderStatus(record.status) === "unmatched" && nothingMade;
}

const POST_ONLY_CROSSED = /invalid post-only order: order crosses book/i;

/** A post-only order refused because it would take: HTTP 400 "invalid post-only
 * order: order crosses book" (docs/resources/error-codes). The refusal means it
 * was never placed; a reply naming a trade or an amount is not that proof. */
export function postOnlyCrossed(response: unknown, error: string | undefined): boolean {
  const record = response && typeof response === "object" ? response as Record<string, unknown> : {};
  return error !== undefined && POST_ONLY_CROSSED.test(error)
    && zeroAmount(record.makingAmount) && zeroAmount(record.takingAmount) && responseTradeIds(response).length === 0;
}

function responseTradeIds(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const raw = (value as Record<string, unknown>).tradeIDs;
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
}

function requestStateUnknown(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = Number((error as Error & { status?: number }).status);
  const code = String((error as Error & { code?: string }).code ?? "");
  return (
    error.name === "TimeoutError" ||
    error.name === "AbortError" ||
    error instanceof TypeError ||
    status >= 500 ||
    /ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR/i.test(code) ||
    /timed out|timeout|aborted|fetch failed|connection reset|socket hang up/i.test(error.message)
  );
}

function sdkTickSize(value: number): TickSize {
  const tick = String(value);
  if (["0.1", "0.01", "0.005", "0.0025", "0.001", "0.0001"].includes(tick)) {
    return tick as TickSize;
  }
  throw new Error(`unsupported CLOB tick size ${tick}`);
}

/** Thin wrapper over @polymarket/clob-client-v2 + viem. */
export class ClobWrapper {
  readonly client: ClobClient;
  readonly signerAddress: Address;
  readonly funder: Address;
  readonly creds: ApiKeyCreds;
  readonly signatureType: number;

  private readonly hmacKey: Buffer;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private transportKeepAliveTimer?: ReturnType<typeof setInterval>;
  private heartbeatId?: string;
  private orderVersion: 2 = 2;
  private requestTimeoutMs = DEFAULT_ORDER_TIMEOUT_MS;
  /** Record-only run (user 2026-12-05): POST /order is refused here, the one
   * place an order leaves the process (submitOrder and resubmitPrepared both
   * come through postSignedOrder). The last of four guards; reaching it means
   * the three before it failed, and then a halted account is the right result. */
  noOrders = false;
  private negRiskByToken = new Map<string, boolean>();
  /** Exchange a token's orders are signed for, from /clob-markets "v": 2 a CTF
   * (V1) market (CTF Exchange V2), 3 a Polymarket Protocol V2 market
   * (ExchangeV3, the token is a position ID). Unknown = 2, as before V2. */
  private exchangeByToken = new Map<string, 2 | 3>();
  /** Local clock minus venue clock, in seconds. Undefined until measured. */
  private venueClockOffsetSeconds?: number;
  private feeRulesByToken = new Map<string, { rate: number; exponent: number; takerDelayMs: number }>();
  /** Signed orders ready to post, by token|side|price|size (presign). */
  private presigned = new Map<string, { order: SignedOrder; hash: string; negRisk: boolean; version: number }>();
  private presignJobs = new Map<string, Promise<void>>();

  private constructor(
    client: ClobClient,
    signerAddress: Address,
    funder: Address,
    creds: ApiKeyCreds,
    signatureType: number,
  ) {
    this.client = client;
    this.signerAddress = signerAddress;
    this.funder = funder;
    this.creds = creds;
    this.signatureType = signatureType;
    if (!creds.secret) throw new Error("CLOB API secret unavailable");
    // The secret is URL-safe base64; decode it once instead of on every order.
    this.hmacKey = Buffer.from(creds.secret.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  }

  static async connect(opts: ClobWrapperOptions): Promise<ClobWrapper> {
    // Install before the first request so wallet resolution and the transport
    // warmup below already run on the pooled connection.
    await installKeepAliveTransport();
    const pk = (opts.key.startsWith("0x") ? opts.key : `0x${opts.key}`) as Hex;
    const account = privateKeyToAccount(pk);
    const rpc = process.env.POLYGON_RPC ?? DEFAULT_RPC;

    const env = envWalletOverrides();
    const resolved = await resolveWallet(account.address, {
      funderOverride: opts.funder ?? env.funder,
      sigTypeOverride: opts.sigType ?? env.sigType,
      rpcUrl: rpc,
    });

    console.info(
      `wallet resolved: signer=${resolved.signer} funder=${resolved.funder} ` +
        `sig_type=${signatureTypeLabel(resolved.signatureType)} (${resolved.source})`,
    );

    const walletClient = createWalletClient({
      account,
      chain: polygon,
      transport: rpcTransport(rpc),
    }) as WalletClient;

    const l1 = new ClobClient({
      host: DEFAULT_HOST,
      chain: polygon.id,
      signer: walletClient,
    });
    // The account reader and the live connector must use the already-issued
    // account credentials. `createOrDeriveApiKey()` tries POST /auth/api-key
    // first; that endpoint is rejected for accounts that already have a key
    // (and may be region/rate limited), even though the read-only derive route
    // is available. Creating credentials is not part of runtime startup.
    const creds: ApiKeyCreds = await l1.deriveApiKey();

    const client = new ClobClient({
      host: DEFAULT_HOST,
      chain: polygon.id,
      signer: walletClient,
      creds,
      signatureType: resolved.signatureType,
      funderAddress: resolved.funder,
    });

    const wrapper = new ClobWrapper(
      client,
      account.address,
      resolved.funder,
      creds,
      resolved.signatureType,
    );
    await wrapper.warmTransport();
    await wrapper.syncCollateralBalance();
    return wrapper;
  }

  /** Establish the CLOB HTTP connection before the first signed order. */
  private async warmTransport(): Promise<void> {
    const started = performance.now();
    try {
      const response = await fetch(`${DEFAULT_HOST}/time`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(DEFAULT_WARM_TIMEOUT_MS),
      });
      const body = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      // The reconnect recovery window is computed from OUR clock but filters the
      // venue's trades by VENUE time, so a fast local clock makes the window start
      // after the disconnect and the missed fills are never fetched. This response
      // was previously read and discarded; keep the offset so the caller can refuse
      // to trade when it exceeds what that window's 5s slack absorbs.
      const venueUnix = Number(body.trim());
      if (Number.isFinite(venueUnix) && venueUnix > 0) {
        this.venueClockOffsetSeconds = Date.now() / 1000 - venueUnix;
      }
      console.info(`CLOB HTTP connection ready in ${(performance.now() - started).toFixed(1)}ms`);
    } catch (error) {
      // The SDK balance sync below remains authoritative. A failed optional
      // warmup must not make a valid account unusable.
      console.warn(`CLOB HTTP warmup unavailable (${error instanceof Error ? error.message : String(error)})`);
    }
    // Checked outside the try: an unusable clock is a refusal, not a warmup miss.
    const offset = this.venueClockOffsetSeconds;
    if (offset !== undefined && Math.abs(offset) > MAX_VENUE_CLOCK_SKEW_SECONDS) {
      throw new Error(`server clock is ${offset.toFixed(1)}s off the venue clock; `
        + "reconnect trade recovery would miss fills — fix time synchronisation before trading");
    }
    if (offset !== undefined && Math.abs(offset) > 1) {
      console.warn(`CLOB venue clock offset ${offset.toFixed(1)}s`);
    }
  }

  /** Push on-chain USDC balance to CLOB and log tradable collateral. */
  async syncCollateralBalance(): Promise<number> {
    try {
      await this.client.updateBalanceAllowance({
        asset_type: AssetType.COLLATERAL,
      });
      const bal = await this.client.getBalanceAllowance({
        asset_type: AssetType.COLLATERAL,
      });
      const raw = Number.parseFloat(String(bal.balance ?? "0"));
      const usdc = Number.isFinite(raw) ? raw / 1e6 : 0;
      console.info(`CLOB tradable balance (pUSD): $${usdc.toFixed(2)}`);
      if (usdc < 2) {
        console.warn(
          "CLOB balance < $2 — deposit on polymarket.com or wrap USDC.e → pUSD",
        );
      }
      return usdc;
    } catch (e) {
      console.warn(`CLOB balance sync failed (${e}) — orders may reject until synced`);
      return 0;
    }
  }

  /** Keep CLOB session alive. Returns stop fn.
   *
   * Once an account heartbeats, the venue cancels ALL its open orders when 10 s
   * pass without the next one. 25 s let every resting order die ~14 s after a
   * heartbeat (BUGS P1-12). Beat every 5 s as the venue recommends, and retry a
   * failed beat at once: waiting a full period after one blip crosses 10 s.
   * The SDK request has no timeout, so each beat gets its own: a half-open
   * socket would otherwise hold the in-flight guard and stop every later beat. */
  startHeartbeat(intervalMs = 5_000, beatTimeoutMs = 2_000): () => void {
    this.stopHeartbeat();
    let inFlight = false;
    const beat = async () => {
      // A timed-out reply is dropped by withTimeout, so it can never rewind the id.
      const resp = await withTimeout(this.client.postHeartbeat(this.heartbeatId), beatTimeoutMs, "CLOB heartbeat");
      // The SDK returns HTTP failures as { error } instead of throwing; the venue
      // may still hand back the id to continue the chain.
      const failed = resp && typeof resp === "object" && "error" in resp
        ? (resp as { error?: unknown }).error : undefined;
      const nextId = resp?.heartbeat_id
        ?? (failed && typeof failed === "object" ? (failed as { heartbeat_id?: string }).heartbeat_id : undefined);
      if (nextId) this.heartbeatId = nextId;
      if (failed) throw new Error(typeof failed === "string" ? failed : JSON.stringify(failed));
      if (resp?.error_msg) {
        console.warn(`CLOB heartbeat: ${resp.error_msg}`);
      }
    };
    const tick = async () => {
      // A slow beat must not overlap the next one and resend a stale id.
      if (inFlight) return;
      inFlight = true;
      try {
        await beat();
      } catch (e) {
        console.warn(`CLOB heartbeat failed, retrying: ${e}`);
        try {
          await beat();
        } catch (retry) {
          console.warn(`CLOB heartbeat retry failed: ${retry}`);
        }
      } finally {
        inFlight = false;
      }
    };
    void tick();
    this.heartbeatTimer = setInterval(() => void tick(), intervalMs);
    return () => this.stopHeartbeat();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer != null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** Keep the order POST's own connection warm.
   *
   * `startHeartbeat` above posts through the SDK, which uses axios and therefore
   * a different connection than the one `fetchJson` opens for `POST /order`.
   * Keeping the SDK session alive never kept the order path's socket alive, so
   * every round still paid a fresh handshake. This touches the same origin the
   * order uses, through the same global `fetch`. */
  private async touchTransport(): Promise<void> {
    try {
      const response = await fetch(`${DEFAULT_HOST}/time`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TRANSPORT_TOUCH_TIMEOUT_MS),
      });
      // The body must be consumed for the socket to return to the idle pool.
      // Abandoning it leaks the connection and would eventually starve the
      // order POST of the very pool this exists to keep warm.
      await response.text();
    } catch {
      // A missed touch only costs the next order its handshake. The order path
      // reports its own failures; this must never surface as a trading error.
    }
  }

  startTransportKeepAlive(intervalMs = TRANSPORT_TOUCH_INTERVAL_MS): () => void {
    this.stopTransportKeepAlive();
    // `connect()` just fetched /time through warmTransport, so the connection is
    // already warm; an immediate touch here would be a redundant request.
    this.transportKeepAliveTimer = setInterval(() => void this.touchTransport(), intervalMs);
    this.transportKeepAliveTimer.unref?.();
    return () => this.stopTransportKeepAlive();
  }

  stopTransportKeepAlive(): void {
    if (this.transportKeepAliveTimer != null) {
      clearInterval(this.transportKeepAliveTimer);
      this.transportKeepAliveTimer = undefined;
    }
  }

  private async fetchJson(
    path: string,
    init: RequestInit,
    timeoutMs = this.requestTimeoutMs,
    onRequestStart?: (atMonoMs: number) => void,
    onTiming?: (timing: Omit<RequestTiming, "requestStartMonoMs" | "l2HeaderLatencyMs">) => void,
    onSent?: () => void,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const request: RequestInit = { ...init,
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout };
    const requestStartMonoMs = performance.now();
    const deadline = requestStartMonoMs + timeoutMs;
    onRequestStart?.(requestStartMonoMs);
    // AbortSignal.timeout does not guarantee that consuming an already-open
    // response body returns promptly. Race both phases against the same hard
    // deadline so an exchange-side delay cannot block the strategy loop.
    const remaining = () => Math.max(1, deadline - performance.now());
    // The caller's post-send work runs once the body is on the socket, while
    // the venue holds and matches the order; or, if the channel never fires
    // (another fetch implementation, an error before sending), at the reply.
    let sentOnce = false;
    const runSent = () => { if (sentOnce) return; sentOnce = true; try { onSent?.(); } catch { /* never fails the order */ } };
    const unwatch = onSent ? onBodySent(path, runSent) : () => {};
    let response: Response;
    try {
      response = await withTimeout(fetch(`${DEFAULT_HOST}${path}`, request), remaining(), `CLOB ${init.method ?? "GET"} ${path}`,
        request.signal ?? undefined,
      );
    } finally { unwatch(); runSent(); }
    const responseHeadersAt = performance.now();
    const text = await withTimeout(
      response.text(), remaining(), `CLOB ${init.method ?? "GET"} ${path} response body`, request.signal ?? undefined,
    );
    const completedAt = performance.now();
    onTiming?.({ responseHeadersLatencyMs: Math.max(0, responseHeadersAt - requestStartMonoMs),
      responseBodyLatencyMs: Math.max(0, completedAt - responseHeadersAt),
      postLatencyMs: Math.max(0, completedAt - requestStartMonoMs) });
    let payload: unknown = {};
    if (text) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        payload = { error: text };
      }
    }
    if (response.status >= 500) {
      const error = new Error(
        responseError(payload) ??
          `CLOB ${init.method ?? "GET"} ${path} failed (${response.status})`,
      ) as Error & { status: number };
      error.status = response.status;
      throw error;
    }
    if (!response.ok && !responseError(payload)) {
      throw new Error(`CLOB ${init.method ?? "GET"} ${path} failed (${response.status})`);
    }
    return payload;
  }

  /** Same headers as the SDK's `createL2Headers`, computed synchronously.
   *
   * The SDK imports the HMAC key through WebCrypto on every call and awaits
   * three promises; on the server that measured 4.2-4.7ms per order against
   * 0.4ms here. The message and the URL-safe base64 output are identical — the
   * equivalence is asserted in scripts/check-l2-headers.mjs. */
  private l2Headers(method: string, requestPath: string, body: string | undefined): Record<string, string> {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", this.hmacKey)
      .update(`${timestamp}${method}${requestPath}${body ?? ""}`)
      .digest("base64").replace(/\+/g, "-").replace(/\//g, "_");
    return {
      POLY_ADDRESS: this.signerAddress,
      POLY_SIGNATURE: signature,
      POLY_TIMESTAMP: `${timestamp}`,
      POLY_API_KEY: this.creds.key,
      POLY_PASSPHRASE: this.creds.passphrase,
    };
  }

  private async l2Json(
    path: string,
    method: "POST" | "DELETE",
    data?: unknown,
    onRequestStart?: (atMonoMs: number) => void,
    onTiming?: RequestTimingSink,
    onSent?: () => void,
  ): Promise<unknown> {
    const body = data == null ? undefined : JSON.stringify(data);
    const headerStarted = performance.now();
    const headers = this.l2Headers(method, path, body);
    const l2HeaderLatencyMs = Math.max(0, performance.now() - headerStarted);
    onTiming?.({ requestStartMonoMs: 0, l2HeaderLatencyMs });
    return this.fetchJson(path, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      body,
    }, this.requestTimeoutMs, onRequestStart, timing => onTiming?.({ requestStartMonoMs: 0, ...timing }), onSent);
  }

  private async currentVersion(signal?: AbortSignal): Promise<2> {
    const payload = await this.fetchJson("/version", { method: "GET", signal });
    const version = (payload as Record<string, unknown>)?.version;
    if (version !== 2) {
      throw new Error("unsupported CLOB order version: this executor requires V2");
    }
    return version;
  }

  private async postSignedOrder(
    order: SignedOrder,
    orderType: OrderType,
    postOnly: boolean,
    onRequestStart?: (atMonoMs: number) => void,
    onTiming?: RequestTimingSink,
    onSent?: () => void,
  ): Promise<OrderResponse> {
    if (this.noOrders) throw new Error("record_only_run_places_no_orders");
    const payload = isV2Order(order)
      ? orderToJsonV2(order, this.creds.key, orderType, postOnly, deferExec())
      : orderToJsonV1(order, this.creds.key, orderType, postOnly, deferExec());
    return (await this.l2Json(POST_ORDER_PATH, "POST", payload, onRequestStart, onTiming, onSent)) as OrderResponse;
  }

  /** Warm all metadata used by the signing path before the first order. */
  async warmMarket(
    conditionId: string,
    timeoutMs = DEFAULT_WARM_TIMEOUT_MS,
    attempts = DEFAULT_WARM_ATTEMPTS,
    signal?: AbortSignal,
  ): Promise<number> {
    const started = performance.now();
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      signal?.throwIfAborted();
      try {
        await withTimeout(
          (async () => {
            const [market, version] = await Promise.all([
              this.client.getClobMarketInfo(conditionId),
              this.currentVersion(signal),
            ]);
            signal?.throwIfAborted();
            const tokenId = market.t?.find((token) => token?.t)?.t;
            if (!tokenId) throw new Error(`market ${conditionId} has no tradable token`);
            const tickSize = sdkTickSize(Number(market.mts));
            const minOrderSize = Number(market.mos);
            if (!Number.isFinite(minOrderSize) || minOrderSize <= 0) {
              throw new Error(`market ${conditionId} has no valid minimum order size`);
            }
            for (const token of market.t) {
              if (token?.t) {
                const rate = market.fd?.r ?? 0, exponent = market.fd?.e ?? 0;
                if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(exponent) || exponent < 0) {
                  throw new Error("invalid market fee metadata");
                }
                const delaySeconds = Number(market.sd);
                const takerDelayMs = market.itode === true && Number.isFinite(delaySeconds) && delaySeconds >= 0
                  ? delaySeconds * 1000 : 0;
                this.feeRulesByToken.set(token.t, { rate, exponent, takerDelayMs });
              }
            }
            this.orderVersion = version;
            // The SDK treats a missing `nr` field as false and caches that
            // result while loading the market. Mirror that behavior locally.
            // Leaving the entry empty makes the first order issue a second
            // metadata request on the hot path; if that request waits for its
            // timeout, it is added directly to the order round trip.
            const negRisk = market.nr === true;
            // The SDK type has no `v` yet; the API sends it ("v1"/"v2", 2026-11).
            const exchange = marketExchange((market as { v?: unknown }).v);
            for (const token of market.t) {
              if (token?.t) { this.negRiskByToken.set(token.t, negRisk); this.exchangeByToken.set(token.t, exchange); }
            }
            // Run the exact pre-POST work of submitOrder on a throwaway order,
            // several times: sign, derive the durable identity hash, serialise,
            // and build the L2 headers. A fresh process measured 15-17ms for its
            // first signature and ~3ms from the fourth, and a round sends only
            // one order, so without this every order paid the cold path.
            // Nothing here is sent; the signed payloads are discarded.
            for (let warm = 0; warm < SIGNING_WARM_ITERATIONS; warm += 1) {
              const order = await this.client.createOrder(
                { ...orderAsset(tokenId, exchange), price: 0.5, size: minOrderSize, side: ClobSide.BUY },
                { tickSize, negRisk, version },
              );
              signedV2OrderHash(order, negRisk, exchange);
              const payload = isV2Order(order)
                ? orderToJsonV2(order, this.creds.key, OrderType.GTC, false, deferExec())
                : orderToJsonV1(order, this.creds.key, OrderType.GTC, false, deferExec());
              this.l2Headers("POST", POST_ORDER_PATH, JSON.stringify(payload));
              signal?.throwIfAborted();
            }
          })(),
          timeoutMs,
          "CLOB market warmup",
          signal,
        );
        return performance.now() - started;
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  updateTickSize(tokenId: string, tickSize: number): void {
    if (!Number.isFinite(tickSize) || tickSize <= 0) return;
    this.client.tickSizes[tokenId] = sdkTickSize(tickSize);
  }
  feeRule(tokenId: string): { rate: number; exponent: number; takerDelayMs: number } | undefined {
    const rule = this.feeRulesByToken.get(tokenId);
    return rule && { ...rule };
  }

  /** The exchange this token's orders are signed for (see exchangeByToken). */
  exchange(tokenId: string): 2 | 3 { return this.exchangeByToken.get(tokenId) ?? 2; }

  private async negRisk(tokenId: string): Promise<boolean> {
    const cached = this.negRiskByToken.get(tokenId);
    if (cached != null) return cached;
    const value = await withTimeout(this.client.getNegRisk(tokenId), this.requestTimeoutMs, "CLOB risk metadata");
    const result = Boolean(value);
    this.negRiskByToken.set(tokenId, result);
    return result;
  }

  /** Sign ahead: BUY orders of `token` at `prices` x `sizes`, so a signal posts
   * an order already signed (2026-10-29 server: signing 3.6 ms and its hash 0.9
   * ms were 38% of the hot path). The signature carries no expiry for a FAK, and
   * its timestamp is only for uniqueness (docs order-lifecycle); a cached order
   * is used once and dropped. Signing yields between orders so feeds keep
   * flowing. A failure here never reaches trading: submitOrder signs on the spot. */
  presign(tokenId: string, prices: readonly number[], sizes: (price: number) => number | readonly number[], tickSize: number): Promise<void> {
    const key = `${tokenId}|${tickSize}`;
    const previous = this.presignJobs.get(key) ?? Promise.resolve();
    const job = previous.then(async () => {
      const negRisk = await this.negRisk(tokenId);
      for (const price of prices) {
        // One size, or each share count the strategy can send at this limit.
        const wanted = sizes(price);
        for (const size of typeof wanted === "number" ? [wanted] : wanted) {
          const slot = presignKey(tokenId, "BUY", price, size, "FAK", false);
          if (this.presigned.has(slot)) continue;
          const version = this.orderVersion;
          const exchange = this.exchange(tokenId);
          const order = await this.client.createOrder({ ...orderAsset(tokenId, exchange), price, size, side: ClobSide.BUY },
            { tickSize: sdkTickSize(tickSize), negRisk, version });
          if (version === this.orderVersion && exchange === this.exchange(tokenId)) {
            this.presigned.set(slot, { order, hash: signedV2OrderHash(order, negRisk, exchange), negRisk, version });
          }
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      }
    }).catch(() => { /* on-the-spot signing remains */ });
    this.presignJobs.set(key, job);
    void job.finally(() => { if (this.presignJobs.get(key) === job) this.presignJobs.delete(key); });
    return job;
  }
  /** Drop every pre-signed order of these tokens (a round ended). */
  forgetPresigned(tokenIds: Iterable<string>): void {
    const tokens = new Set(tokenIds);
    for (const slot of [...this.presigned.keys()]) if (tokens.has(slot.split("|", 1)[0]!)) this.presigned.delete(slot);
  }
  presignedCount(): number { return this.presigned.size; }
  private takePresigned(tokenId: string, direction: "BUY" | "SELL", price: number, size: number,
    timeInForce: "GTC" | "FOK" | "FAK", postOnly: boolean, negRisk: boolean) {
    // The signed order is the same for FAK and GTC (createOrder, limit-order
    // amounts); the type and postOnly go in the POST envelope (orderToJsonV2).
    // A plain GTC (every binance-lead buy) posts the presign signed for the
    // FAK slot; a post-only order never does.
    const slot = presignKey(tokenId, direction, price, size, timeInForce === "GTC" && !postOnly ? "FAK" : timeInForce, postOnly);
    const hit = this.presigned.get(slot);
    if (!hit) return undefined;
    this.presigned.delete(slot);
    // A version change (CLOB upgrade) or a negRisk flip makes the signature stale.
    return hit.version === this.orderVersion && hit.negRisk === negRisk ? hit : undefined;
  }

  async submitOrder(args: SubmitOrderArgs): Promise<SubmitOrderResult> {
    const started = performance.now();
    let postAttempted = false;
    let failurePhase: SubmitOrderResult["failurePhase"] = "risk_metadata";
    let riskMetadataLatencyMs: number | undefined;
    let l2HeaderLatencyMs = 0;
    let responseHeadersLatencyMs = 0;
    let responseBodyLatencyMs = 0;
    let postLatencyMs = 0;
    let activePostStarted: number | undefined;
    let postSentAt: number | undefined;
    const riskStarted = performance.now();
    try {
      const negRisk = await this.negRisk(args.tokenId);
      riskMetadataLatencyMs = performance.now() - riskStarted;
      let signLatencyMs = 0;
      let ackLatencyMs = 0;
      let triggerToPostLatencyMs: number | undefined;
      let decisionToPostLatencyMs: number | undefined;
      let presignedUsed = false;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        failurePhase = "signing";
        const signStarted = performance.now();
        // The first attempt takes a pre-signed order when one matches exactly;
        // a retry after a version mismatch always signs anew.
        const ready = attempt === 0 ? this.takePresigned(args.tokenId, args.direction ?? "BUY", args.price, args.size,
          args.timeInForce ?? "GTC", args.postOnly ?? false, negRisk) : undefined;
        const exchange = this.exchange(args.tokenId);
        const order = ready?.order ?? await withTimeout(this.client.createOrder(
          {
            ...orderAsset(args.tokenId, exchange),
            price: args.price,
            size: args.size,
            side: args.direction === "SELL" ? ClobSide.SELL : ClobSide.BUY,
          },
          {
            tickSize: sdkTickSize(args.tickSize),
            negRisk,
            version: this.orderVersion,
          },
        ), this.requestTimeoutMs, "CLOB order signing");
        signLatencyMs += performance.now() - signStarted;
        presignedUsed ||= ready !== undefined;

        if (args.onPrepared) {
          args.onPrepared({ orderHash: ready?.hash ?? signedV2OrderHash(order, negRisk, exchange), signedPayload: order, preparedAt: Date.now() / 1000 });
        }

        let ackStarted: number | undefined;
        let postStarted: number | undefined;
        let measuredPostLatency: number | undefined;
        failurePhase = "post";
        const orderType = args.timeInForce === "FOK" ? OrderType.FOK
          : args.timeInForce === "FAK" ? OrderType.FAK : OrderType.GTC;
        const resp = await this.postSignedOrder(order, orderType, args.postOnly ?? false, requestStartedAt => {
          ackStarted = requestStartedAt;
          postStarted = requestStartedAt;
          activePostStarted = requestStartedAt;
          postSentAt ??= Date.now() / 1000;
          triggerToPostLatencyMs ??= args.triggerReceivedAtMonoMs == null
            ? undefined : Math.max(0, requestStartedAt - args.triggerReceivedAtMonoMs);
          decisionToPostLatencyMs ??= args.decisionAtMonoMs == null
            ? undefined : Math.max(0, requestStartedAt - args.decisionAtMonoMs);
          postAttempted = true;
        }, timing => {
          measuredPostLatency = timing.postLatencyMs;
          if (timing.postLatencyMs != null) activePostStarted = undefined;
          if (timing.l2HeaderLatencyMs != null) l2HeaderLatencyMs += timing.l2HeaderLatencyMs;
          if (timing.responseHeadersLatencyMs != null) responseHeadersLatencyMs += timing.responseHeadersLatencyMs;
          if (timing.responseBodyLatencyMs != null) responseBodyLatencyMs += timing.responseBodyLatencyMs;
        }, args.onPostSent && (() => { const sent = args.onPostSent!; args.onPostSent = undefined; sent(); }));
        postAttempted = false;
        if (measuredPostLatency != null) postLatencyMs += measuredPostLatency;
        else if (postStarted != null) postLatencyMs += Math.max(0, performance.now() - postStarted);
        activePostStarted = undefined;
        if (ackStarted != null) ackLatencyMs += performance.now() - ackStarted;
        const orderId = resp?.orderID;
        const apiError = responseError(resp);
        const success = !apiError && Boolean(resp?.success ?? orderId);
        if (success || attempt > 0 || !isVersionMismatch(resp)) {
          return {
            success,
            orderId,
            ...((args.timeInForce === "FAK" && fakMatchedNothing(resp, apiError))
              || (args.postOnly === true && postOnlyCrossed(resp, apiError)) ? { venueRefused: true } : {}),
            status: normalizeVenueOrderStatus(resp?.status),
            errorMsg: apiError ?? resp?.errorMsg,
            latencyMs: performance.now() - started,
            signLatencyMs,
            ackLatencyMs,
            l2HeaderLatencyMs: l2HeaderLatencyMs || undefined,
            responseHeadersLatencyMs: responseHeadersLatencyMs || undefined,
            responseBodyLatencyMs: responseBodyLatencyMs || undefined,
            postLatencyMs: postLatencyMs || undefined,
            triggerToPostLatencyMs,
            decisionToPostLatencyMs,
            postSentAt,
            reactionLatencyMs: success && args.triggerReceivedAtMonoMs != null
              ? Math.max(0, performance.now() - args.triggerReceivedAtMonoMs) : undefined,
            riskMetadataLatencyMs,
            tradeIds: responseTradeIds(resp),
            presigned: presignedUsed,
          };
        }

        this.orderVersion = await this.currentVersion();

      }
      throw new Error("order submission exhausted retries");
    } catch (e) {
      if (riskMetadataLatencyMs == null && failurePhase === "risk_metadata") {
        riskMetadataLatencyMs = performance.now() - riskStarted;
      }
      if (activePostStarted != null) postLatencyMs += Math.max(0, performance.now() - activePostStarted);
      return {
        success: false,
        errorMsg: e instanceof Error ? e.message : String(e),
        latencyMs: performance.now() - started,
        stateUnknown: postAttempted && requestStateUnknown(e),
        l2HeaderLatencyMs: l2HeaderLatencyMs || undefined,
        responseHeadersLatencyMs: responseHeadersLatencyMs || undefined,
        responseBodyLatencyMs: responseBodyLatencyMs || undefined,
        postLatencyMs: postLatencyMs || undefined,
        postSentAt,
        riskMetadataLatencyMs,
        failurePhase,
      };
    }
  }

  async cancel(orderId: string): Promise<boolean> {
    const resp = (await this.l2Json(POST_ORDER_PATH, "DELETE", {
      orderID: orderId,
    })) as Record<string, unknown>;
    const error = responseError(resp);
    if (error) throw new Error(`CLOB cancel failed: ${error}`);
    const canceled = resp?.canceled;
    if (!Array.isArray(canceled)) {
      throw new Error("CLOB cancel response did not include a canceled order list");
    }
    return canceled.includes(orderId);
  }

  async getTradesByIds(ids: string[]): Promise<unknown[]> {
    const unique = [...new Set(ids)].filter(Boolean);
    const pages = await Promise.all(
      unique.map((id) =>
        withTimeout(this.client.getTrades({ id }, true), 3_000, `trade ${id} reconcile`)
          .catch(() => []),
      ),
    );
    return pages.flat().filter((trade) => unique.includes(String(trade.id)));
  }

  async getRecentTrades(conditionId: string, afterUnix: number): Promise<unknown[]> {
    return withTimeout(
      this.client.getTrades(
        { market: conditionId, after: String(Math.max(0, Math.floor(afterUnix))) },
        false,
      ),
      3_000,
      "recent trade reconciliation",
    );
  }

  async getOpenOrders(conditionId: string): Promise<unknown[]> {
    return withTimeout(
      this.client.getOpenOrders({ market: conditionId }, false),
      3_000,
      "open order reconciliation",
    );
  }

  async getOrder(orderId: string): Promise<unknown> {
    return withTimeout(this.client.getOrder(orderId), 3_000, "order identity reconciliation");
  }
  async resubmitPrepared(prepared: PreparedOrder, args: Pick<SubmitOrderArgs, "tokenId" | "timeInForce" | "postOnly">): Promise<SubmitOrderResult> {
    const signed = prepared.signedPayload as SignedOrder;
    const negRisk = await this.negRisk(args.tokenId);
    if (signedV2OrderHash(signed, negRisk) !== prepared.orderHash || signed.tokenId !== args.tokenId) {
      throw new Error("persisted signed payload identity mismatch");
    }
    const type = args.timeInForce === "FOK" ? OrderType.FOK : args.timeInForce === "FAK" ? OrderType.FAK : OrderType.GTC;
    try {
      const response = await this.postSignedOrder(signed, type, args.postOnly ?? false);
      const error = responseError(response);
      return { success: !error && Boolean(response?.success ?? response?.orderID), orderId: response.orderID,
        status: normalizeVenueOrderStatus(response?.status), tradeIds: responseTradeIds(response), errorMsg: error };
    } catch (error) {
      return { success: false, stateUnknown: true, errorMsg: error instanceof Error ? error.message : "signed replay pending" };
    }
  }

}

// Official geoblock docs list these countries as close-only on the frontend;
// the API itself remains available. Keep this separate from account eligibility.
const FRONTEND_ONLY_RESTRICTED_COUNTRIES = new Set(["IE", "JP", "MT", "NL"]);

export function apiOrderRegionAllowed(v: {
  blocked?: boolean;
  country?: string;
}): boolean {
  const country = String(v.country ?? "").toUpperCase();
  return v.blocked === false || (
    v.blocked === true && FRONTEND_ONLY_RESTRICTED_COUNTRIES.has(country)
  );
}

export async function geocheck(): Promise<void> {
  try {
    const resp = await fetch("https://polymarket.com/api/geoblock", httpClientInit());
    if (!resp.ok) {
      throw new Error(`GEO-CHECK FAILED: HTTP ${resp.status}`);
    }
    const v = (await resp.json()) as { blocked?: boolean; country?: string };
    if (typeof v.blocked !== "boolean" || typeof v.country !== "string") {
      throw new Error("GEO-CHECK FAILED: response fields are missing");
    }
    console.info(
      `geoblock: country=${v.country ?? "?"} blocked=${v.blocked ?? false}`,
    );
    if (!apiOrderRegionAllowed(v)) {
      throw new Error(
        "GEO-BLOCKED: official rules restrict API order placement from this IP",
      );
    }
    if (v.blocked) {
      console.warn(
        "FRONTEND-ONLY RESTRICTION: official docs currently allow API orders from this country; account eligibility still applies.",
      );
    }
    console.warn(
      "NOTE: /api/geoblock allowed != CLOB order acceptance — datacenter/VPN IPs are often 403'd at order time.",
    );
  } catch (e) {
    if (
      e instanceof Error &&
      (e.message.startsWith("GEO-BLOCKED") || e.message.startsWith("GEO-CHECK FAILED"))
    ) {
      throw e;
    }
    throw new Error(`GEO-CHECK FAILED: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function httpClientInit(): RequestInit {
  return { signal: AbortSignal.timeout(10_000) };
}
