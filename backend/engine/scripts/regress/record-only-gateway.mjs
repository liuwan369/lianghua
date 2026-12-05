// Record-only runs (user 2026-12-05 "不下单"): the last two of four guards.
//  1  recordOnlyGateway: every submit is answered "rejected" without an order
//     id, never thrown and never "unknown", and the real gateway is never asked
//  2  on the real TradingCore that answer ends the order REJECTED with nothing
//     reserved and the account NOT halted (a throw or "unknown" would halt it)
//  3  cancels still reach the venue (an order left by an earlier run must stay cancellable)
//  4  ClobWrapper with noOrders: neither submitOrder nor resubmitPrepared ever
//     sends POST /order
//
// Run after `npm run build`:  node scripts/regress/record-only-gateway.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { ClobClient } from "@polymarket/clob-client-v2";
import { ClobWrapper } from "../../dist/live/clob/client.js";
import { recordOnlyGateway } from "../../dist/platform/polymarket.js";
import { TradingPlatform } from "../../dist/platform/platform.js";

const T = "1".repeat(77), DOWN = "2".repeat(77), START = 1_800_000_000;
const request = { tokenId: T, price: 0.42, shares: 5, direction: "BUY", timeInForce: "GTC", postOnly: false };
const instrument = { tokenId: T, marketId: "0xm", tickSize: 0.01, minOrderSize: 5 };

// 1 + 3 the wrapper alone.
{
  const calls = { submit: 0, cancel: [] };
  const inner = { mode: "live", durableIdentity: true,
    async submit() { calls.submit += 1; return { status: "accepted", orderId: "0xreal" }; },
    async cancel(id) { calls.cancel.push(id); return true; } };
  const gateway = recordOnlyGateway(inner);
  assert.equal(gateway.durableIdentity, false, "no signed identity to wait for");
  assert.equal(gateway.mode, "live");
  let prepared = 0;
  const ack = await gateway.submit(request, instrument, () => { prepared += 1; });
  assert.equal(ack.status, "rejected");
  assert.equal(ack.orderId, undefined, "no order id: the core must not treat it as maybe-on-the-venue");
  assert.equal(ack.postSentAt, undefined);
  assert.match(ack.error, /record_only/);
  assert.equal(prepared, 0, "nothing was signed");
  assert.equal(calls.submit, 0, "the real gateway never saw it");
  assert.equal(await gateway.cancel("0xold"), true);
  assert.deepEqual(calls.cancel, ["0xold"], "cancels go through");
}

// 2 on the real core: REJECTED, nothing reserved, the account still trades.
{
  const market = { id: "0xm", assetId: "btc", roundId: String(START), name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
    instruments: [{ tokenId: T, marketId: "0xm", outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                  { tokenId: DOWN, marketId: "0xm", outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
  let reached = 0;
  const inner = { mode: "live", durableIdentity: true, async submit() { reached += 1; return { status: "accepted", orderId: "0xreal" }; },
    async cancel() { return true; } };
  const platform = new TradingPlatform({ account: { accountId: "t", at: START, cashAt: START, cashUsd: 100, positions: [], openOrders: [], complete: true },
    instruments: market.instruments, limits: { capitalUsd: 100, maxOrderUsd: 50, maxOpenOrders: 10, dailyLossUsd: null }, now: () => START + 21,
    adapters: { gateway: recordOnlyGateway(inner), estimateFee: () => 0.05 } });
  platform.ingest({ kind: "market", market });
  const before = platform.core.risk();
  const order = await platform.core.submit({ clientOrderId: "binance-lead:0xm:1", strategyId: "binance-lead", ...request });
  const risk = platform.core.risk();
  assert.equal(order.status, "REJECTED");
  assert.equal(order.reservedUsd, 0, "reservation released");
  assert.equal(order.orderId, undefined);
  assert.equal(risk.halted, false, "the account is not halted");
  assert.equal(risk.reason, before.reason);
  assert.equal(risk.reconciliationRequired, false);
  assert.deepEqual(risk.blockedMarketIds, []);
  assert.equal(risk.availableUsd, before.availableUsd, "no cash held");
  assert.equal(reached, 0);
}

// 4 the CLOB client: no POST /order, by either path.
{
  const account = privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`);
  const signer = createWalletClient({ account, chain: polygon, transport: http("http://127.0.0.1:9") });
  const creds = { key: "k", passphrase: "p", secret: randomBytes(32).toString("base64url") };
  const sdk = new ClobClient({ host: "https://clob.polymarket.com", chain: 137, signer, creds, signatureType: 0, funderAddress: account.address });
  sdk.tickSizes[T] = "0.01";
  const wrapper = new ClobWrapper(sdk, account.address, account.address, creds, 0);
  wrapper.negRiskByToken.set(T, false);
  wrapper.requestTimeoutMs = 200;
  wrapper.noOrders = true;
  const posts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if ((init?.method ?? "GET").toUpperCase() === "POST") posts.push(String(url));
    return new Response(JSON.stringify({ success: true, orderID: "0xhash", status: "live" }), { status: 200 });
  };
  let signed;
  try {
    // A real signed order (so resubmitPrepared passes its identity check and
    // reaches the post): signing is local, the post is what must not happen.
    const reply = await wrapper.submitOrder({ tokenId: T, price: 0.42, size: 5, tickSize: 0.01, direction: "BUY",
      timeInForce: "GTC", postOnly: false, onPrepared: value => { signed = value; } });
    assert.ok(!(reply.success && reply.orderId), "never accepted");
    assert.ok(signed?.orderHash, "the order was signed locally");
    const again = await wrapper.resubmitPrepared(signed, { tokenId: T, timeInForce: "GTC", postOnly: false })
      .catch(error => ({ thrown: String(error?.message ?? error) }));
    assert.ok(!(again.success && again.orderId), "a replay is never accepted either");
  } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(posts.filter(url => url.endsWith("/order")), [], "no POST /order ever left");
  // Control: the same client without noOrders does post (the stub is not just deaf).
  wrapper.noOrders = false;
  globalThis.fetch = async (url, init) => {
    if ((init?.method ?? "GET").toUpperCase() === "POST") posts.push(String(url));
    return new Response(JSON.stringify({ success: true, orderID: signed.orderHash, status: "live" }), { status: 200 });
  };
  try { await wrapper.resubmitPrepared(signed, { tokenId: T, timeInForce: "GTC", postOnly: false }); }
  finally { globalThis.fetch = realFetch; }
  assert.equal(posts.filter(url => url.endsWith("/order")).length, 1, "control: without noOrders the replay posts");
}
// 5 a record-only connection refuses to be built with signing or settlement,
// before anything connects.
{
  const { connectPolymarketPlatform } = await import("../../dist/platform/polymarket.js");
  const base = { mode: "live", markets: [], limits: { capitalUsd: 1, maxOrderUsd: 1, maxOpenOrders: 1, dailyLossUsd: null }, recordOnly: true };
  await assert.rejects(connectPolymarketPlatform({ ...base, settle: async () => ({}) }), /must not presign or settle/);
  await assert.rejects(connectPolymarketPlatform({ ...base, presignPlan: () => [] }), /must not presign or settle/);
}
console.log("record-only-gateway OK");
