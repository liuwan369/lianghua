import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { buildHmacSignature } from "@polymarket/client";
import { createPublicClient, createWalletClient, decodeEventLog, encodeFunctionData, http,
  keccak256, parseAbi, parseAbiItem, TransactionReceiptNotFoundError, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { loadAccountConfig } from "../live/account.js";
import { checkSettlementCredentials, envWalletOverrides, inspectWalletAddress, resolveWallet } from "../live/clob/wallet.js";
import { CTF, CTF_EXCHANGE, EXCHANGE_V3, NEG_RISK_CTF_EXCHANGE, PUSD } from "../live/contracts.js";
import type { AssetId, PlatformAdapters, SettlementRequest, SettlementResult } from "./contracts.js";
import type { MarketVersion } from "../live/discovery.js";
import { COLLATERAL_ADAPTER, POSITION_MANAGER, redemptionPlan, redemptionPlanV2, ROUTER, type RedemptionTransaction } from "./settlement.js";

const ctfAbi = parseAbi([
  "function payoutDenominator(bytes32) view returns (uint256)",
  "function payoutNumerators(bytes32,uint256) view returns (uint256)",
  "function balanceOf(address,uint256) view returns (uint256)",
  "function isApprovedForAll(address,address) view returns (bool)",
  "function setApprovalForAll(address operator,bool approved)",
]);
/** PositionManager (V2 positions): an ERC-1155 ledger plus the payout of a resolved position. */
const positionManagerAbi = parseAbi([
  "function balanceOf(address,uint256) view returns (uint256)",
  "function isApprovedForAll(address,address) view returns (bool)",
  "function setApprovalForAll(address operator,bool approved)",
  "function getPayout(uint256 positionId, uint256 amount) view returns (uint256)",
]);
/** Base units of one share: getPayout of it is the share's payout (1e6 won, 0 lost). */
const ONE_SHARE = 1_000_000n;
const cashAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const transferAbi = parseAbi(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
const singleBurn = parseAbiItem("event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)");
const batchBurn = parseAbiItem("event TransferBatch(address indexed operator,address indexed from,address indexed to,uint256[] ids,uint256[] values)");
const zero = `0x${"0".repeat(40)}` as Address;
const hashPattern = /^0x[0-9a-fA-F]{64}$/;
const depositWalletFactory = "0x00000000000Fb5C9ADea0298D729A0CB3823Cc07" as Address;
const assetIdPattern = /^[a-z0-9_-]{1,32}$/;
/** ~1h of Polygon blocks: a 5m round resolves long before this, and RPC log windows are capped. */
const REDEMPTION_LOOKBACK_BLOCKS = 1800n;
/** Log query size and retries for the payout lookup (see externalPayout). */
const LOG_CHUNK_BLOCKS = 500n;
const LOG_ATTEMPTS = 4;
/** Exchange V2 OrderFilled (live/account-finance.ts FILLED): a match, never a redemption. */
const ORDER_FILLED = "0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee";
/** ExchangeV3 trades Polymarket Protocol V2 markets with the same order struct (and OrderFilled). */
const EXCHANGES = new Set([CTF_EXCHANGE.toLowerCase(), NEG_RISK_CTF_EXCHANGE.toLowerCase(), EXCHANGE_V3.toLowerCase()]);
/** A receipt with an exchange OrderFilled is a match (a sale of the tokens pays
 * pUSD in and moves them out, like a redemption), never a payout. */
export function receiptIsTrade(logs: readonly { address: string; topics: readonly (string | null | undefined)[] }[]): boolean {
  return logs.some(log => EXCHANGES.has(log.address.toLowerCase()) && log.topics[0]?.toLowerCase() === ORDER_FILLED);
}

export interface PreparedSettlementTransaction {
  kind: "eoa" | "deposit";
  rawTransaction?: Hex;
  transactionHash?: Hex;
  body?: string;
  deadline?: number;
}
export interface LiveSettlementRecord {
  marketId: string;
  roundId: string;
  assetId: AssetId;
  tokenIds: string[];
  status: "prepared" | "submitted" | "confirmed" | "failed";
  operation: "approval" | "redeem";
  prepared: PreparedSettlementTransaction;
  fromBlock: string;
  balancesBefore: string[];
  cashBefore: string;
  expectedPayout: string;
  transactionHash?: Hex;
  relayerId?: string;
  creditedPusd?: string;
  cashAfter?: string;
  lastSubmittedAt?: number;
  reason?: string;
  /** Set when the payout is proven 0 without any transaction. */
  payoutProof?: "zero_payout";
  /** The token the payout vector pays in full, when it was read (absent on a 50/50 or unread vector). */
  winningTokenId?: string;
  /** v2: a Polymarket Protocol V2 round (PositionManager / Router). Absent = v1 CTF. */
  version?: MarketVersion;
}
export interface LiveSettlementState {
  schemaVersion: 1;
  wallet: string;
  records: Record<string, LiveSettlementRecord>;
}
interface BalanceView { balances: bigint[]; cash: bigint; block: bigint }
interface MarketResolution { tokenIds: string[]; denominator: bigint; numerators: bigint[]; negRisk: boolean;
  /** Position system (Gamma `version`); absent = v1 CTF, as every market before Polymarket Protocol V2. */
  version?: MarketVersion }
export interface SettlementReceipt {
  transactionHash: Hex;
  status: "success" | "reverted";
  block: bigint;
  creditedPusd: bigint;
  /** An exchange match (a sell of these tokens), not a redemption. */
  trade?: boolean;
}
/** The narrow IO boundary is injectable for fault/restart tests, never a paper sender. */
export interface LiveSettlementBackend {
  wallet: Address;
  market(request: SettlementRequest): Promise<MarketResolution>;
  /** Balances of these tokens on the ledger of their position system: CTF for
   * v1 (the default), PositionManager for v2. */
  balances(tokenIds: string[], block?: bigint, version?: MarketVersion): Promise<BalanceView>;
  /** The redeem route is approved: v1 CTF -> collateral adapter, v2 PositionManager -> Router. */
  approved(version?: MarketVersion): Promise<boolean>;
  prepare(call: RedemptionTransaction): Promise<PreparedSettlementTransaction>;
  submit(tx: PreparedSettlementTransaction): Promise<{ transactionHash?: Hex; relayerId?: string }>;
  receipt(record: LiveSettlementRecord): Promise<SettlementReceipt | undefined>;
  /**
   * pUSD credited by SOMEBODY ELSE redeeming the same positions before us — the
   * venue runs its own auto-redeem relayer and can win the race by a block. Our
   * own transaction then burns nothing and credits nothing, which is a payout we
   * already received, not a payout that went missing.
   */
  /** pUSD the venue's auto-redeem paid this wallet for the record's tokens, and
   * the transaction that paid it, so the payout is verifiable (BUGS P1-4). */
  externalPayout?(record: LiveSettlementRecord, upToBlock: bigint): Promise<{ creditedPusd: bigint; transactionHash: Hex } | undefined>;
  /** True only when the chain clock proves this signed deposit batch can no longer execute. */
  expired?(record: LiveSettlementRecord): Promise<boolean>;
}
export interface LiveSettlementOptions {
  stateFile?: string;
  restore?: LiveSettlementState;
  persist?: (state: LiveSettlementState) => void | Promise<void>;
  backend?: LiveSettlementBackend;
  /** Live strategy processes must fail before trading when settlement cannot be submitted. */
  requireCredentials?: boolean;
}

/** Look a round up on Gamma by condition id. /markets defaults to closed=false,
 * so a round drops out of the default listing the moment it closes, which is
 * exactly when it becomes redeemable (BUGS P1-13). Ask the open listing first
 * (ended but unresolved rounds), then the closed one. */
export async function gammaMarketRow(marketId: string, fetchImpl: typeof fetch = fetch)
  : Promise<Record<string, unknown> | undefined> {
  const base = `https://gamma-api.polymarket.com/markets?condition_ids=${encodeURIComponent(marketId)}&limit=1`;
  for (const url of [base, `${base}&closed=true`]) {
    // A User-Agent, as every public read (the Data API 429'd bare Node fetches 2026-11-04).
    const response = await fetchImpl(url, { headers: { "User-Agent": "pm-system/1.0 (+settlement)" }, signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error("settlement_market_unavailable");
    const rows = await response.json() as Record<string, unknown>[];
    const row = rows.find(item => String(item.conditionId).toLowerCase() === marketId.toLowerCase());
    if (row) return row;
  }
  return undefined;
}

export class UnsupportedSettlement extends Error {}
export class RetryableSettlement extends Error {}

/**
 * Non-blocking, resumable on-chain redemption. Call again to poll pending work.
 * The caller refreshes its ordinary account snapshot after confirmed; this
 * adapter never adds cash to the strategy ledger or treats a relayer ACK as cash.
 */
export async function createLiveSettlementAdapter(options: LiveSettlementOptions = {}): Promise<NonNullable<PlatformAdapters["settle"]>> {
  let backend: LiveSettlementBackend;
  try { backend = options.backend ?? await createBackend(); }
  catch (error) {
    if (!(error instanceof UnsupportedSettlement)) throw error;
    if (options.requireCredentials !== false) throw error;
    return async request => ({ marketId: request.marketId, roundId: request.roundId, assetId: request.assetId, state: "unsupported", reason: error.message });
  }
  const stateFile = resolve(options.stateFile ?? "results/platform/live-settlements.json");
  const state: LiveSettlementState = options.restore ?? (existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, "utf8")) as LiveSettlementState
    : { schemaVersion: 1, wallet: backend.wallet, records: {} });
  if (state.schemaVersion !== 1 || state.wallet.toLowerCase() !== backend.wallet.toLowerCase()
    || !state.records || typeof state.records !== "object"
    || Object.values(state.records).some(record => !record
      || typeof record.roundId !== "string" || !/^\d+$/.test(record.roundId)
      || typeof record.assetId !== "string" || !assetIdPattern.test(record.assetId))) {
    throw new Error("settlement state wallet/schema mismatch");
  }
  const save = async () => {
    if (options.persist) return options.persist(structuredClone(state));
    mkdirSync(dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, stateFile);
  };
  const recordKey = (request: SettlementRequest): string => JSON.stringify([request.assetId, request.marketId, request.roundId]);
  const identityError = (request: SettlementRequest, record: LiveSettlementRecord): string | undefined => {
    if (record.marketId !== request.marketId) return "settlement_market_identity_changed";
    if (record.roundId !== request.roundId) return "settlement_round_identity_changed";
    if (record.assetId !== request.assetId) return "settlement_asset_identity_changed";
    if (!Array.isArray(record.tokenIds) || record.tokenIds.length !== request.tokenIds.length
      || request.tokenIds.some(id => !record.tokenIds.includes(id))) return "settlement_token_identity_changed";
    return undefined;
  };
  /** Records confirmed before payouts carried their evidence (BUGS P1-4) have
   * neither a tx hash nor a zero-payout proof, so they could never be verified.
   * Look once around the block they were written at. */
  const addMissingEvidence = async (record: LiveSettlementRecord) => {
    if (record.operation !== "redeem" || hashPattern.test(record.transactionHash ?? "") || record.payoutProof) return;
    const around = BigInt(record.fromBlock);
    const window = { ...record, fromBlock: (around > REDEMPTION_LOOKBACK_BLOCKS ? around - REDEMPTION_LOOKBACK_BLOCKS : 0n).toString() };
    const external = await backend.externalPayout?.(window, around + REDEMPTION_LOOKBACK_BLOCKS);
    if (external) {
      record.transactionHash = external.transactionHash;
      record.creditedPusd = external.creditedPusd.toString();
      record.expectedPayout = external.creditedPusd.toString();
    } else if (record.creditedPusd === "0" && record.expectedPayout === "0"
      && record.balancesBefore.some(amount => amount !== "0")) {
      // Tokens were held and nothing was ever paid for them: a proven loss.
      record.payoutProof = "zero_payout";
    } else return;
    await save();
  };
  const result = (request: SettlementRequest, status: SettlementResult["state"], reason: string, record?: LiveSettlementRecord): SettlementResult => {
    const usd = (raw: string | undefined): number | undefined => {
      if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
      const units = Number(raw);
      return Number.isSafeInteger(units) ? units / 1_000_000 : undefined;
    };
    const zeroPayout = record?.payoutProof === "zero_payout" && record.creditedPusd === "0" && record.expectedPayout === "0";
    const verified = status === "confirmed" && record?.status === "confirmed" && record.operation === "redeem"
      && (hashPattern.test(record.transactionHash ?? "") || zeroPayout) && usd(record.creditedPusd) !== undefined;
    return { marketId: request.marketId, roundId: request.roundId, assetId: request.assetId, state: status, reason,
      transactionId: record?.transactionHash ?? record?.relayerId,
      payoutVerified: verified,
      ...(record?.winningTokenId ? { winningTokenId: record.winningTokenId } : {}),
      ...(verified && zeroPayout ? { payoutProof: "zero_payout" as const } : {}),
      ...(verified ? { creditedUsd: usd(record!.creditedPusd), expectedPayoutUsd: usd(record!.expectedPayout),
        cashBeforeUsd: usd(record!.cashBefore), cashAfterUsd: usd(record!.cashAfter) } : {}) };
  };
  async function submitRecord(record: LiveSettlementRecord, recovering: boolean): Promise<void> {
    record.lastSubmittedAt = Date.now();
    await save();
    try {
      Object.assign(record, await backend.submit(record.prepared));
      record.status = "submitted";
      record.reason = undefined;
    } catch (error) {
      // A repeated exact batch may be rejected because the first copy already
      // owns the wallet nonce. That is not proof that the original failed.
      if (!recovering && error instanceof RetryableSettlement) {
        // A definite rejection did not consume the nonce. Re-read balance and
        // nonce next time, rather than keeping an unsent request forever.
        delete state.records[JSON.stringify([record.assetId, record.marketId, record.roundId])];
        record.reason = "settlement_relayer_busy_retrying";
      } else if (!recovering && error instanceof UnsupportedSettlement) {
        record.status = "failed";
        record.reason = error.message;
      } else record.reason = "settlement_submit_result_unknown";
    }
    await save();
  }
  async function run(request: SettlementRequest): Promise<SettlementResult> {
    if (!request.assetId || !assetIdPattern.test(request.assetId)) {
      return result(request, "unsupported", "settlement_asset_identity_missing");
    }
    if (!request.roundId || !/^\d+$/.test(request.roundId)) {
      return result(request, "unsupported", "settlement_round_identity_missing");
    }
    redemptionPlan(request); // Validate identity before any IO.
    if (request.tokenIds.some(id => !/^\d+$/.test(id))) return result(request, "unsupported", "settlement_invalid_token_id");
    const key = recordKey(request);
    let record: LiveSettlementRecord | undefined = state.records[key];
    const conflictingAsset = Object.values(state.records).find(item => item.marketId === request.marketId
      && item.roundId === request.roundId && item.assetId !== request.assetId);
    if (conflictingAsset) return result(request, "unsupported", "settlement_asset_identity_changed", conflictingAsset);
    if (record) {
      const reason = identityError(request, record);
      if (reason) return result(request, "unsupported", reason, record);
    }
    if (record?.status === "confirmed") {
      await addMissingEvidence(record).catch(() => undefined);
      return result(request, "confirmed", "pUSD到账已由链上回执确认", record);
    }
    if (record?.status === "failed") return result(request, "unsupported", record.reason ?? "settlement_failed", record);
    if (record) {
      let receipt: SettlementReceipt | undefined;
      try { receipt = await backend.receipt(record); }
      catch (error) {
        if (!(error instanceof UnsupportedSettlement)) throw error;
        record.status = "failed";
        record.reason = error.message;
        await save();
        return result(request, "unsupported", error.message, record);
      }
      // Query first. If an ACK was lost (or the process died before broadcast),
      // replay ONLY the persisted signed bytes, preserving chain nonce and hash.
      // This can never create a second economic redemption with a fresh nonce.
      if (!receipt) {
        if (await backend.expired?.(record)) {
          delete state.records[key];
          await save();
          return result(request, "pending", "原赎回签名已过期，下一次按实际持仓重新提交");
        }
        if (record.status === "prepared" && (!record.lastSubmittedAt || Date.now() - record.lastSubmittedAt >= 30_000)) {
          await submitRecord(record, true);
        }
        return result(request, "pending", "等待原赎回交易回执", record);
      }
      record.transactionHash = receipt.transactionHash;
      if (receipt.status !== "success") {
        record.status = "failed";
        record.reason = "settlement_transaction_reverted";
        await save();
        return result(request, "unsupported", record.reason, record);
      }
      if (record.operation === "approval") {
        if (!await backend.approved(record.version)) return result(request, "pending", "等待授权生效", record);
        delete state.records[key];
        await save();
        record = undefined;
      } else {
        const after = await backend.balances(record.tokenIds, receipt.block, record.version);
        const expected = BigInt(record.expectedPayout);
        let credited = receipt.creditedPusd;
        if (after.balances.every(amount => amount === 0n) && credited < expected) {
          // The positions are gone but our transaction paid nothing: another
          // redeemer (the venue's auto-redeem relayer) burned them first. The
          // payout still reached this wallet, so credit it from THEIR receipt.
          credited = (await backend.externalPayout?.(record, receipt.block))?.creditedPusd ?? credited;
        }
        if (after.balances.some(amount => amount !== 0n) || credited < expected) {
          record.status = "failed";
          record.reason = "settlement_receipt_balance_or_payout_mismatch";
          await save();
          return result(request, "unsupported", record.reason, record);
        }
        record.status = "confirmed";
        record.creditedPusd = credited.toString();
        record.cashAfter = after.cash.toString();
        await save();
        return result(request, "confirmed", credited === receipt.creditedPusd
          ? "pUSD到账已由链上回执确认" : "持仓已由平台自动赎回，pUSD到账已由链上回执确认", record);
      }
    }
    let market: MarketResolution;
    try { market = await backend.market(request); }
    catch (error) {
      if (!(error instanceof UnsupportedSettlement) || error.message !== "settlement_market_not_found") throw error;
      // The venue no longer lists this round, so its payout vector cannot be
      // read. Check what is still held instead: if the wallet holds none of the
      // round's tokens there is nothing left to redeem, so record it settled and
      // stop requeueing it every 15 s (BUGS P2-19). If any token is still held,
      // keep failing so the funds are never silently dropped. request.tokenIds
      // are already validated as this round's pair by the platform wrapper.
      // Its version is unknown once delisted: both ledgers must be empty.
      const held = await backend.balances(request.tokenIds);
      const heldV2 = await backend.balances(request.tokenIds, held.block, "v2");
      if ([...held.balances, ...heldV2.balances].some(amount => amount !== 0n)) throw error;
      const settled: LiveSettlementRecord = {
        marketId: request.marketId, roundId: request.roundId, assetId: request.assetId,
        tokenIds: request.tokenIds, status: "confirmed", operation: "redeem", prepared: { kind: "eoa" },
        fromBlock: held.block.toString(), balancesBefore: held.balances.map(String),
        cashBefore: held.cash.toString(), expectedPayout: "0", creditedPusd: "0", cashAfter: held.cash.toString(),
        reason: "settlement_market_not_found_zero_balance",
      };
      state.records[key] = settled;
      try { await save(); } catch (saveError) { delete state.records[key]; throw saveError; }
      return result(request, "confirmed", "场次已下架，链上已无该场持仓，无需赎回", settled);
    }
    const version = market.version ?? "v1";
    const v2 = version === "v2" ? { version } : {};
    if (market.negRisk && version === "v1") return result(request, "unsupported", "neg_risk_redemption_not_supported_by_this_sender");
    if (market.denominator === 0n) return result(request, "pending", "等待官方结算结果");
    const winnerIndex = market.numerators.length === 2 ? market.numerators.findIndex(value => value === market.denominator) : -1;
    const winner = winnerIndex >= 0 && market.tokenIds[winnerIndex] ? { winningTokenId: market.tokenIds[winnerIndex]! } : {};
    const before = await backend.balances(market.tokenIds, undefined, version);
    if (before.balances.every(amount => amount === 0n)) {
      // Empty by the time we look: either we never held these, or the venue's
      // auto-redeem relayer already cashed them out. Search a bounded window for
      // its receipt so a real payout is recorded instead of silently dropped.
      const lookback = before.block > REDEMPTION_LOOKBACK_BLOCKS ? before.block - REDEMPTION_LOOKBACK_BLOCKS : 0n;
      const scan: LiveSettlementRecord = {
        marketId: request.marketId, roundId: request.roundId, assetId: request.assetId,
        tokenIds: market.tokenIds, status: "confirmed", operation: "redeem", ...winner, ...v2,
        prepared: { kind: "eoa" }, fromBlock: lookback.toString(),
        balancesBefore: before.balances.map(String), cashBefore: before.cash.toString(), expectedPayout: "0",
      };
      const external = await backend.externalPayout?.(scan, before.block);
      // Persist the terminal result, as the redeem path does at :282-285. Without
      // a record the next poll re-queries backend.market(); once the venue stops
      // listing an old round that throws settlement_market_not_found forever, so
      // the round is never recorded as settled and keeps requeueing (BUGS P1-5,
      // the root cause of P2-19). Record both outcomes: a relayer payout, and
      // "never held" (nothing to redeem, expectedPayout 0).
      const confirmed: LiveSettlementRecord = external === undefined
        ? { ...scan, creditedPusd: "0", expectedPayout: "0", cashAfter: before.cash.toString() }
        : { ...scan, creditedPusd: external.creditedPusd.toString(), expectedPayout: external.creditedPusd.toString(),
          cashAfter: before.cash.toString(), transactionHash: external.transactionHash };
      state.records[key] = confirmed;
      try { await save(); } catch (error) { delete state.records[key]; throw error; }
      if (external === undefined) return result(request, "confirmed", "链上无该场持仓，无需赎回；未记录赎回收益", confirmed);
      return result(request, "confirmed", "持仓已由平台自动赎回，pUSD到账已由链上回执确认", confirmed);
    }
    if (market.numerators.length !== 2 || market.numerators.some(value => value < 0n)) {
      return result(request, "unsupported", "settlement_invalid_payout_vector");
    }
    // Two non-negative numerators that do not add up to the denominator: the
    // reads caught the resolution half-written across RPC nodes (live
    // 2026-11-28, pm-b: 0 + 0 != 1 seconds after resolution; 1/1, 0 an hour
    // later). Read again on the next pass, never give the round up: a winning
    // round dropped here is never redeemed.
    if (market.numerators[0]! + market.numerators[1]! !== market.denominator) {
      return result(request, "pending", "官方结算结果还没读全，下一轮再读");
    }
    const expectedPayout = before.balances.reduce((sum, amount, i) => sum + amount * market.numerators[i]! / market.denominator, 0n);
    if (expectedPayout === 0n) {
      // Only losing tokens are held: redeeming pays nothing and would burn gas or
      // relayer quota, and block real redeems behind it (BUGS P1-13 review). The
      // ladder buys both sides, so the winning side may already have been
      // auto-redeemed by the venue: look for that payout before calling it 0.
      const lookback = before.block > REDEMPTION_LOOKBACK_BLOCKS ? before.block - REDEMPTION_LOOKBACK_BLOCKS : 0n;
      const held: LiveSettlementRecord = {
        marketId: request.marketId, roundId: request.roundId, assetId: request.assetId,
        tokenIds: market.tokenIds, status: "confirmed", operation: "redeem", prepared: { kind: "eoa" }, ...winner, ...v2,
        fromBlock: lookback.toString(), balancesBefore: before.balances.map(String),
        cashBefore: before.cash.toString(), expectedPayout: "0", creditedPusd: "0", cashAfter: before.cash.toString(),
      };
      const external = await backend.externalPayout?.(held, before.block);
      const settled: LiveSettlementRecord = external
        ? { ...held, creditedPusd: external.creditedPusd.toString(), expectedPayout: external.creditedPusd.toString(),
          transactionHash: external.transactionHash }
        : { ...held, payoutProof: "zero_payout" };
      state.records[key] = settled;
      try { await save(); } catch (error) { delete state.records[key]; throw error; }
      return result(request, "confirmed", external ? "持仓已由平台自动赎回，pUSD到账已由链上回执确认"
        : "本场持仓全部落败，赎回收益为 0，无需链上交易", settled);
    }
    const otherPending = Object.values(state.records).find(item => (item.assetId !== request.assetId
      || item.marketId !== request.marketId || item.roundId !== request.roundId)
      && (item.status === "prepared" || item.status === "submitted"));
    if (otherPending) return result(request, "pending", "等待钱包上一笔结算交易确认");
    const approved = await backend.approved(version);
    let call: RedemptionTransaction;
    if (version === "v2") {
      // Router redeems one outcome per call: the winner, the amount held of it.
      if (winnerIndex < 0) return result(request, "unsupported", "settlement_v2_split_payout_not_supported");
      call = approved ? redemptionPlanV2(request.marketId, winnerIndex, before.balances[winnerIndex]!) : {
        to: POSITION_MANAGER, value: 0n,
        data: encodeFunctionData({ abi: positionManagerAbi, functionName: "setApprovalForAll", args: [ROUTER, true] }),
      };
    } else {
      call = approved ? redemptionPlan(request) : {
        to: CTF, value: 0n,
        data: encodeFunctionData({ abi: ctfAbi, functionName: "setApprovalForAll", args: [COLLATERAL_ADAPTER, true] }),
      };
    }
    const prepared = await backend.prepare(call);
    record = {
      marketId: request.marketId, roundId: request.roundId, assetId: request.assetId, tokenIds: market.tokenIds, status: "prepared", operation: approved ? "redeem" : "approval", ...winner, ...v2,
      prepared, fromBlock: before.block.toString(), balancesBefore: before.balances.map(String), cashBefore: before.cash.toString(),
      expectedPayout: expectedPayout.toString(), transactionHash: prepared.transactionHash,
    };
    state.records[key] = record;
    // A failed pre-send persistence must not leave an in-memory phantom request.
    try { await save(); } catch (error) { delete state.records[key]; throw error; }
    await submitRecord(record, false);
    return result(request, record.status === "failed" ? "unsupported" : "pending",
      record.reason ?? (approved ? "赎回已提交，等待链上到账" : "授权已提交，确认后自动赎回"), record);
  }
  // Share one serial lane across ALL conditions: deposit wallet and EOA nonces
  // are account-wide, and independent per-market locks would race.
  let lane: Promise<unknown> = Promise.resolve();
  return request => {
    const work = lane.then(async () => {
      try { return await run(request); }
      catch (error) {
        if (error instanceof UnsupportedSettlement) return result(request, "unsupported", error.message);
        // RPC errors can contain credential-bearing URLs. Do not echo them.
        return result(request, "pending", "结算查询暂时失败，稍后自动重试", state.records[recordKey(request)]);
      }
    });
    lane = work.catch(() => undefined);
    return work;
  };
}

async function createBackend(): Promise<LiveSettlementBackend> {
  const config = loadAccountConfig();
  if (!config.ownerPrivateKey || config.errors.length) throw new UnsupportedSettlement("settlement_owner_credentials_missing_or_invalid");
  const account = privateKeyToAccount(config.ownerPrivateKey);
  const rpc = process.env.POLYGON_RPC?.trim() || "https://polygon-bor-rpc.publicnode.com";
  const walletOverrides = envWalletOverrides();
  // Keep settlement bound to the same funder as CLOB orders. With no explicit
  // POLYMARKET_WALLET_ADDRESS/POLY_FUNDER, resolveWallet uses the Gamma
  // profile proxy wallet and falls back to the signer EOA exactly as CLOB does.
  const wallet = (await resolveWallet(account.address, {
    funderOverride: walletOverrides.funder ?? config.depositWallet,
    sigTypeOverride: walletOverrides.sigType,
    rpcUrl: rpc,
  })).funder;
  const inspection = await inspectWalletAddress(wallet, rpc);
  const deposit = inspection.walletKind === "DEPOSIT_WALLET";
  if (inspection.walletKind === "CONTRACT_UNKNOWN") throw new UnsupportedSettlement("settlement_wallet_type_requires_safe_or_proxy_sender");
  const builderKey = process.env.POLY_BUILDER_API_KEY?.trim();
  const builderSecret = process.env.POLY_BUILDER_SECRET?.trim();
  const builderPassphrase = process.env.POLY_BUILDER_PASSPHRASE?.trim();
  const relayKey = process.env.RELAYER_API_KEY?.trim();
  const relayAddress = process.env.RELAYER_API_KEY_ADDRESS?.trim();
  const credentials = checkSettlementCredentials({
    walletKind: inspection.walletKind,
    ownerSignerPresent: true,
    ownerMatchesSigner: deposit
      ? inspection.owner?.toLowerCase() === account.address.toLowerCase()
      : wallet.toLowerCase() === account.address.toLowerCase(),
    builderCredentialsPresent: config.builderCredentialsPresent,
    relayerCredentialsPresent: config.relayerCredentialsPresent,
  });
  if (!credentials.ready) {
    throw new UnsupportedSettlement(`settlement_credentials_${credentials.reason}`);
  }
  const useBuilder = credentials.route === "builder";
  const client = createPublicClient({ chain: polygon, transport: http(rpc, { timeout: 12_000 }) });
  const signer = createWalletClient({ account, chain: polygon, transport: http(rpc, { timeout: 12_000 }) });
  const relayer = "https://relayer-v2.polymarket.com";
  async function relay(path: string, body?: string): Promise<Record<string, unknown>> {
    const method = body === undefined ? "GET" : "POST";
    const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "pm-platform-settlement" };
    if (useBuilder && builderKey && builderSecret && builderPassphrase) {
      const ts = Math.floor(Date.now() / 1000);
      Object.assign(headers, { POLY_BUILDER_API_KEY: builderKey, POLY_BUILDER_PASSPHRASE: builderPassphrase,
        POLY_BUILDER_TIMESTAMP: String(ts), POLY_BUILDER_SIGNATURE: await buildHmacSignature(builderSecret, ts, method, path, body) });
    } else if (relayKey && relayAddress) Object.assign(headers, { RELAYER_API_KEY: relayKey, RELAYER_API_KEY_ADDRESS: relayAddress });
    const response = await fetch(`${relayer}${path}`, { method, headers, body, signal: AbortSignal.timeout(12_000) });
    if (!response.ok) {
      if (method === "POST" && response.status === 429) throw new RetryableSettlement("settlement_relayer_rate_limited");
      if (method === "POST" && response.status === 400) {
        const reason = await response.text();
        if (/wallet busy|wallet has in-flight action|batch nonce\s+\d+\s+does not match on-chain nonce/i.test(reason)) {
          throw new RetryableSettlement("settlement_relayer_wallet_busy_or_nonce_changed");
        }
      }
      if (method === "POST" && response.status >= 400 && response.status < 500 && response.status !== 408) {
        throw new UnsupportedSettlement(`settlement_relayer_submit_http_${response.status}`);
      }
      throw new Error("settlement_relayer_unavailable");
    }
    return await response.json() as Record<string, unknown>;
  }
  async function receiptFor(hash: Hex): Promise<SettlementReceipt | undefined> {
    let receipt;
    try { receipt = await client.getTransactionReceipt({ hash }); }
    catch (error) { if (error instanceof TransactionReceiptNotFoundError) return undefined; throw error; }
    let credited = 0n;
    // A sale moves the tokens out and pays pUSD in too; the exchange's
    // OrderFilled marks it (an older engine's exit sold before the close).
    const trade = receiptIsTrade(receipt.logs);
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== PUSD.toLowerCase()) continue;
      try {
        const parsed = decodeEventLog({ abi: transferAbi, data: log.data, topics: log.topics });
        if (parsed.args.to.toLowerCase() === wallet.toLowerCase()) credited += parsed.args.value;
        if (parsed.args.from.toLowerCase() === wallet.toLowerCase()) credited -= parsed.args.value;
      } catch { /* Other pUSD events do not prove a transfer. */ }
    }
    return { transactionHash: hash, status: receipt.status, block: receipt.blockNumber, creditedPusd: credited, ...(trade ? { trade } : {}) };
  }
  return {
    wallet,
    async market(request) {
      const row = await gammaMarketRow(request.marketId);
      if (!row) throw new UnsupportedSettlement("settlement_market_not_found");
      if (row.version === "v2") {
        // V2: position IDs, and the payout of one share of each outcome from
        // PositionManager (reverts while unresolved; 0 is a valid loser).
        const ids = row.positionIds;
        if (!Array.isArray(ids) || ids.length !== 2 || ids.some(id => typeof id !== "string" || !request.tokenIds.includes(id))) {
          throw new UnsupportedSettlement("settlement_market_token_mismatch_or_unsupported_protocol");
        }
        if (row.resolutionStatus !== "resolved") return { tokenIds: ids as string[], negRisk: false, version: "v2", denominator: 0n, numerators: [0n, 0n] };
        const payouts = await Promise.all((ids as string[]).map(id =>
          client.readContract({ address: POSITION_MANAGER, abi: positionManagerAbi, functionName: "getPayout", args: [BigInt(id), ONE_SHARE] })));
        return { tokenIds: ids as string[], negRisk: false, version: "v2", denominator: ONE_SHARE, numerators: payouts };
      }
      if (row.version != null && row.version !== "v1") throw new UnsupportedSettlement("settlement_market_unsupported_version");
      const ids: unknown = typeof row.clobTokenIds === "string" ? JSON.parse(row.clobTokenIds) : row.clobTokenIds;
      if (!Array.isArray(ids) || ids.length !== 2 || ids.some(id => typeof id !== "string" || !request.tokenIds.includes(id))) {
        throw new UnsupportedSettlement("settlement_market_token_mismatch_or_unsupported_protocol");
      }
      if (typeof row.negRisk !== "boolean") throw new UnsupportedSettlement("settlement_market_neg_risk_unknown");
      const condition = request.marketId as Hex;
      // One block for all three reads: a load-balanced RPC can answer them from
      // nodes at different heights, mixing a written denominator with a not yet
      // written numerator.
      const blockNumber = await client.getBlockNumber();
      const [denominator, first, second] = await Promise.all([
        client.readContract({ address: CTF, abi: ctfAbi, functionName: "payoutDenominator", args: [condition], blockNumber }),
        client.readContract({ address: CTF, abi: ctfAbi, functionName: "payoutNumerators", args: [condition, 0n], blockNumber }),
        client.readContract({ address: CTF, abi: ctfAbi, functionName: "payoutNumerators", args: [condition, 1n], blockNumber }),
      ]);
      return { tokenIds: ids as string[], negRisk: row.negRisk, denominator, numerators: [first, second] };
    },
    async balances(tokenIds, atBlock, version) {
      const block = atBlock ?? await client.getBlockNumber();
      const ledger = version === "v2" ? POSITION_MANAGER : CTF;
      const [cash, ...balances] = await Promise.all([
        client.readContract({ address: PUSD, abi: cashAbi, functionName: "balanceOf", args: [wallet], blockNumber: block }),
        ...tokenIds.map(id => client.readContract({ address: ledger, abi: ctfAbi, functionName: "balanceOf", args: [wallet, BigInt(id)], blockNumber: block })),
      ]);
      return { balances, cash: cash!, block };
    },
    approved: version => version === "v2"
      ? client.readContract({ address: POSITION_MANAGER, abi: positionManagerAbi, functionName: "isApprovedForAll", args: [wallet, ROUTER] })
      : client.readContract({ address: CTF, abi: ctfAbi, functionName: "isApprovedForAll", args: [wallet, COLLATERAL_ADAPTER] }),
    async prepare(call) {
      if (!deposit) {
        const request = await signer.prepareTransactionRequest({ to: call.to, data: call.data, value: call.value });
        const rawTransaction = await signer.signTransaction(request);
        return { kind: "eoa", rawTransaction, transactionHash: keccak256(rawTransaction) };
      }
      const params = await relay(`/v1/account/transactions/params?address=${account.address}&type=WALLET`);
      if (!/^\d+$/.test(String(params.nonce))) throw new Error("settlement_nonce_missing");
      const nonce = BigInt(String(params.nonce));
      const deadline = Math.floor(Date.now() / 1000) + 600;
      const calls = [{ target: call.to, value: call.value, data: call.data }];
      const signature = await account.signTypedData({
        domain: { name: "DepositWallet", version: "1", chainId: 137, verifyingContract: wallet }, primaryType: "Batch",
        types: { Call: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }],
          Batch: [{ name: "wallet", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }, { name: "calls", type: "Call[]" }] },
        message: { wallet, nonce, deadline: BigInt(deadline), calls },
      });
      return { kind: "deposit", deadline, body: JSON.stringify({ type: "WALLET", from: account.address,
        to: depositWalletFactory, nonce: nonce.toString(), signature, metadata: "Platform position redemption",
        depositWalletParams: { depositWallet: wallet, deadline: String(deadline), calls: calls.map(item => ({ ...item, value: item.value.toString() })) } }) };
    },
    async submit(tx) {
      if (tx.kind === "eoa") return { transactionHash: await client.sendRawTransaction({ serializedTransaction: tx.rawTransaction! }) };
      const ack = await relay("/submit", tx.body!);
      const transactionHash = typeof ack.transactionHash === "string" && hashPattern.test(ack.transactionHash) ? ack.transactionHash as Hex : undefined;
      const relayerId = typeof ack.transactionID === "string" ? ack.transactionID : typeof ack.transactionId === "string" ? ack.transactionId : undefined;
      if (!transactionHash && !relayerId) throw new Error("settlement_submit_identity_missing");
      return { transactionHash, relayerId };
    },
    async receipt(record) {
      if (record.transactionHash) return receiptFor(record.transactionHash);
      if (record.relayerId) {
        const tx = await relay(`/v1/account/transactions/${encodeURIComponent(record.relayerId)}`);
        if (tx.state === "STATE_FAILED" || tx.state === "STATE_INVALID") throw new UnsupportedSettlement(`settlement_relayer_${String(tx.state).toLowerCase()}`);
        if (typeof tx.transactionHash === "string" && hashPattern.test(tx.transactionHash)) return receiptFor(tx.transactionHash as Hex);
        return undefined;
      }
      // Lost relayer ACK: adapters first transfer CTF from wallet to themselves
      // and then burn it. Recover that transaction (or a direct burn), then
      // apply the SAME receipt/cash checks as normal.
      if (record.operation === "approval") {
        const event = parseAbiItem("event ApprovalForAll(address indexed account,address indexed operator,bool approved)");
        const v2Record = record.version === "v2";
        const logs = await client.getLogs({ address: v2Record ? POSITION_MANAGER : CTF, event,
          args: { account: wallet, operator: v2Record ? ROUTER : COLLATERAL_ADAPTER }, fromBlock: BigInt(record.fromBlock), toBlock: "latest" });
        const hit = logs.find(log => log.args.approved && log.transactionHash);
        return hit?.transactionHash ? receiptFor(hit.transactionHash) : undefined;
      }
      const fromBlock = BigInt(record.fromBlock);
      const ledger = record.version === "v2" ? POSITION_MANAGER : CTF;
      const [single, batch] = await Promise.all([
        client.getLogs({ address: ledger, event: singleBurn, args: { from: wallet }, fromBlock, toBlock: "latest" }),
        client.getLogs({ address: ledger, event: batchBurn, args: { from: wallet }, fromBlock, toBlock: "latest" }),
      ]);
      // V2: Router pulls the positions and burns them (to its address or zero).
      const isRedemptionTarget = (to?: Address) => to?.toLowerCase() === zero
        || to?.toLowerCase() === (record.version === "v2" ? ROUTER : COLLATERAL_ADAPTER).toLowerCase();
      const hit = single.find(log => isRedemptionTarget(log.args.to) && record.tokenIds.includes(String(log.args.id)))
        ?? batch.find(log => isRedemptionTarget(log.args.to) && log.args.ids?.some(id => record.tokenIds.includes(String(id))));
      return hit?.transactionHash ? receiptFor(hit.transactionHash) : undefined;
    },
    async externalPayout(record, upToBlock) {
      // Find who moved these exact positions out of the wallet before us. The
      // venue's relayer routes them through its own adapter address, so match on
      // the tokenIds leaving the wallet rather than on a burn destination.
      const fromBlock = BigInt(record.fromBlock);
      const held = new Set(record.tokenIds);
      // The public RPC answers "upstream overloaded" for wide or older log
      // ranges, and two parallel queries trip it more often. Ask in small
      // sequential chunks and retry each, so a lookup hours later still works.
      const chunked = async <T>(query: (from: bigint, to: bigint) => Promise<T[]>): Promise<T[]> => {
        const found: T[] = [];
        for (let start = fromBlock; start <= upToBlock; start += LOG_CHUNK_BLOCKS) {
          const end = start + LOG_CHUNK_BLOCKS - 1n < upToBlock ? start + LOG_CHUNK_BLOCKS - 1n : upToBlock;
          for (let attempt = 1; ; attempt += 1) {
            try { found.push(...await query(start, end)); break; }
            catch (error) {
              if (attempt >= LOG_ATTEMPTS) throw error;
              await new Promise(resolveWait => setTimeout(resolveWait, 500 * attempt));
            }
          }
        }
        return found;
      };
      const ledger = record.version === "v2" ? POSITION_MANAGER : CTF;
      const single = await chunked((from, to) =>
        client.getLogs({ address: ledger, event: singleBurn, args: { from: wallet }, fromBlock: from, toBlock: to }));
      const batch = await chunked((from, to) =>
        client.getLogs({ address: ledger, event: batchBurn, args: { from: wallet }, fromBlock: from, toBlock: to }));
      const moved = (hash?: Hex, ids?: readonly bigint[], values?: readonly bigint[]): Hex | undefined =>
        hash && hash !== record.transactionHash
          && ids?.some((id, i) => held.has(String(id)) && (values?.[i] ?? 0n) > 0n) ? hash : undefined;
      const hashes = new Set<Hex>();
      for (const log of single) {
        const hit = moved(log.transactionHash, [log.args.id!], [log.args.value!]);
        if (hit) hashes.add(hit);
      }
      for (const log of batch) {
        const hit = moved(log.transactionHash, log.args.ids, log.args.values);
        if (hit) hashes.add(hit);
      }
      if (!hashes.size) return undefined;
      // Only a settled receipt proves cash arrived; sum every such redemption.
      // A sale of the tokens is a trade the fills already book, not a payout.
      const receipts = (await Promise.all([...hashes].map(hash => receiptFor(hash))))
        .filter(item => item?.status === "success" && item.creditedPusd > 0n && !item.trade);
      if (!receipts.length) return undefined;
      // The first paying transaction identifies the payout; the amount is the sum.
      return { creditedPusd: receipts.reduce((sum, item) => sum + item!.creditedPusd, 0n),
        transactionHash: receipts[0]!.transactionHash };
    },
    async expired(record) {
      if (record.prepared.kind !== "deposit" || !record.prepared.deadline) return false;
      // The original deadline is enforced on chain, not by the local wall clock.
      const block = await client.getBlock();
      return block.timestamp > BigInt(record.prepared.deadline + 30);
    },
  };
}
