// 2026-12-11 07:35 live, account 2: a GTC BUY 5 @ 0.52 matched two legs,
// 1.354167 CONFIRMED and 3.64 FAILED (matched on the book, reverted on chain).
// The cancel of the rest went unconfirmed, the order went UNKNOWN, and the
// order detail lookup kept answering "unavailable" for hours. No path could end
// it: abandonUnknown refuses an order with a real fill, closeMatched needs the
// venue detail, closeSpent a spent budget (0.70 of 2.60 spent). The market
// stayed blocked and every restart reported reconciliation required.
//
// closeSettled() ends such an order on trade evidence alone: a complete trade
// scan and a complete open-order read without it, every leg terminal (CONFIRMED
// or FAILED), the order older than the abandon wait. The confirmed part is
// filled, the rest void, the reservation released. Any leg still on its way,
// an incomplete scan, or the order still open keeps it as it is.
//
// Real TradingPlatform/Core/Store, only the gateway faked.
// Run after `npm run build`:  node scripts/regress/failed-leg-close.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TradingPlatform } from "../../dist/platform/platform.js";
import { PlatformStore } from "../../dist/platform/store.js";
import { closesSettled } from "../../dist/platform/polymarket.js";

const START = 1_800_000_000, UP = "11".repeat(38), DOWN = "22".repeat(38), HASH = "0x" + "ef".repeat(32);
const market = { id: "0xm", assetId: "btc", roundId: String(START), name: `btc-updown-5m-${START}`, startsAt: START, endsAt: START + 300,
  instruments: [{ tokenId: UP, marketId: "0xm", outcome: "Up", tickSize: 0.01, minOrderSize: 5 },
                { tokenId: DOWN, marketId: "0xm", outcome: "Down", tickSize: 0.01, minOrderSize: 5 }] };
const limits = { capitalUsd: 100, maxOrderUsd: 50, maxOpenOrders: 10, dailyLossUsd: null };
const settle = () => new Promise(r => setTimeout(r, 50));

async function stuck({ second = "FAILED", secondShares = 3.64 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "failed-leg-")); const store = new PlatformStore(join(dir, "state.json"));
  let now = START + 35;
  const gateway = { mode: "live", durableIdentity: true,
    async submit(request, instrument, prepared) {
      prepared({ orderHash: HASH, signedPayload: { sig: "s" }, preparedAt: now });
      return { status: "accepted", orderId: HASH, venueStatus: "LIVE" };
    },
    async cancel() { return false; } };                  // the cancel is never confirmed
  const platform = new TradingPlatform({ account: { accountId: "t", at: START, cashAt: START, cashUsd: 100, positions: [], openOrders: [], complete: true },
    instruments: market.instruments, limits, restored: store.load(), now: () => now,
    adapters: { gateway, estimateFee: () => 0, persist: (s, c) => store.save(s, c), deferPersistence: () => store.defer(),
      persistPreparedOrder: o => store.savePreparedOrder(o) } });
  platform.ingest({ kind: "market", market });
  await platform.core.submit({ clientOrderId: "binance-lead:0xm:1", strategyId: "binance-lead", tokenId: UP, direction: "BUY", price: 0.52, shares: 5,
    timeInForce: "GTC", postOnly: false });
  await settle();
  platform.core.applyFill({ tradeId: "t1", orderId: HASH, tokenId: UP, direction: "BUY", price: 0.52, shares: 1.354167, feeUsd: 0, ts: now,
    status: "CONFIRMED", isMaker: true });
  platform.core.applyFill({ tradeId: "t2", orderId: HASH, tokenId: UP, direction: "BUY", price: 0.52, shares: secondShares, feeUsd: 0, ts: now,
    status: second, isMaker: true });
  now = START + 40;
  await platform.core.cancel(HASH).catch(() => undefined);
  await settle();
  now = START + 4 * 3600;                                // hours later: the detail lookup still failing
  return { dir, store, platform, at: () => now };
}
const evidence = (h, over = {}) => ({ tradeScanComplete: true, open: false, accountAt: h.at(), ...over });

// --- the stuck state (precondition) ---
{
  const h = await stuck();
  const order = h.platform.core.order(HASH);
  assert.equal(order.status, "UNKNOWN", "precondition: the unconfirmed cancel left it UNKNOWN");
  assert.ok(Math.abs(order.filledShares - 1.354167) < 1e-9, "precondition: only the confirmed leg counts");
  assert.equal(h.platform.core.quarantineUnknown(HASH), true, "precondition: recovery quarantines it");
  assert.equal(h.platform.core.abandonUnknown(HASH, "x", false), false, "precondition: abandon refuses an order with a real fill");
  assert.equal(h.platform.core.closeSpent(HASH), false, "precondition: the budget is not spent (0.70 of 2.60)");
  // --- fix: terminal legs + complete scan + not open: closed at the confirmed size ---
  assert.equal(h.platform.core.closeSettled(HASH, evidence(h)), true, "every leg terminal, scan complete, not open: closed");
  const done = h.platform.core.order(HASH);
  assert.equal(done.status, "CANCELLED", "the unfilled rest is void");
  assert.ok(Math.abs(done.filledShares - 1.354167) < 1e-9, "the confirmed 1.354167 shares stay");
  assert.equal(done.reservedUsd, 0, "the reservation is released");
  assert.equal(done.reconciliationPending, false, "nothing left to reconcile");
  assert.equal(h.platform.core.isOrderQuarantined(HASH), false, "out of quarantine");
  assert.equal(h.platform.core.risk().reconciliationRequired, false, "the market is no longer blocked");
  assert.equal(h.platform.core.closeSettled(HASH, evidence(h)), false, "closing twice is a no-op");
  h.store.close(); rmSync(h.dir, { recursive: true, force: true });
}
// --- every guard keeps it as it is ---
for (const [why, over, setup] of [
  // A small leg still MINED (counted, not yet final): the order stays UNKNOWN, and must not be closed.
  ["a leg still on its way (MINED)", {}, { second: "MINED", secondShares: 1 }],
  ["the trade scan incomplete", { tradeScanComplete: false }, {}],
  ["still in the open orders", { open: true }, {}],
  ["the account read older than the order", { accountAt: START + 10 }, {}],
]) {
  const h = await stuck(setup);
  h.platform.core.quarantineUnknown(HASH);
  assert.equal(h.platform.core.closeSettled(HASH, evidence(h, over)), false, `${why}: kept`);
  assert.equal(h.platform.core.order(HASH).status, "UNKNOWN", `${why}: still UNKNOWN`);
  h.store.close(); rmSync(h.dir, { recursive: true, force: true });
}
// --- no real fill: left to abandonUnknown (which also checks the position) ---
{
  const h = await stuck({ second: "FAILED" });
  // Turn the confirmed leg into a failed one too: no real fill at all.
  h.platform.core.applyFill({ tradeId: "t1", orderId: HASH, tokenId: UP, direction: "BUY", price: 0.52, shares: 1.354167, feeUsd: 0, ts: START + 35,
    status: "FAILED", isMaker: true });
  h.platform.core.quarantineUnknown(HASH);
  const before = h.platform.core.order(HASH);
  if (before.status === "UNKNOWN" && before.filledShares < 1e-9) {
    assert.equal(h.platform.core.closeSettled(HASH, evidence(h)), false, "zero confirmed shares: not closed here");
  }
  h.store.close(); rmSync(h.dir, { recursive: true, force: true });
}
// --- after closing, a late status on a leg changes nothing ---
{
  const h = await stuck();
  h.platform.core.quarantineUnknown(HASH);
  h.platform.core.closeSettled(HASH, evidence(h));
  const cash = h.platform.core.risk().availableUsd, pos = h.platform.portfolio.positions().find(p => p.tokenId === UP)?.shares ?? 0;
  for (const status of ["CONFIRMED", "FAILED"]) {
    try {
      h.platform.core.applyFill({ tradeId: "t2", orderId: HASH, tokenId: UP, direction: "BUY", price: 0.52, shares: 3.64, feeUsd: 0, ts: START + 36,
        status, isMaker: true });
    } catch { /* a closed order may refuse it */ }
  }
  assert.ok(Math.abs((h.platform.portfolio.positions().find(p => p.tokenId === UP)?.shares ?? 0) - pos) < 1e-9, "the position is unchanged");
  assert.ok(Math.abs(h.platform.core.risk().availableUsd - cash) < 1e-9, "the cash is unchanged");
  assert.ok(Math.abs(h.platform.core.order(HASH).filledShares - 1.354167) < 1e-9, "the filled size is unchanged");
  h.store.close(); rmSync(h.dir, { recursive: true, force: true });
}
// --- too soon after the order: kept (a leg may still arrive) ---
{
  const h = await stuck();
  h.platform.core.quarantineUnknown(HASH);
  assert.equal(h.platform.core.closeSettled(HASH, evidence(h, { now: START + 60 })), false, "a minute after the order: wait");
  h.store.close(); rmSync(h.dir, { recursive: true, force: true });
}
// --- recovery's side (polymarket.ts closesSettled): when it may try ---
{
  const order = { status: "UNKNOWN", createdAt: START + 35 }, now = START + 4 * 3600;
  assert.equal(closesSettled(order, { open: false, accountAt: now - 5 }, now), true, "a fresh read without it: try");
  assert.equal(closesSettled(order, { open: true, accountAt: now - 5 }, now), false, "still open: no");
  assert.equal(closesSettled(order, { open: false, accountAt: now - 300 }, now), false, "an account read 5 min old: no");
  assert.equal(closesSettled(order, { open: false, accountAt: START + 10 }, now), false, "a read from before the order: no");
  assert.equal(closesSettled({ ...order, status: "OPEN" }, { open: false, accountAt: now - 5 }, now), false, "only an UNKNOWN");
}
// --- the closed state restores cleanly ---
{
  const h = await stuck();
  h.platform.core.quarantineUnknown(HASH);
  h.platform.core.closeSettled(HASH, evidence(h));
  h.store.close();
  const again = new PlatformStore(join(h.dir, "state.json")).load();
  const p2 = new TradingPlatform({ account: { accountId: "t", at: START + 4 * 3600 + 1, cashAt: START + 4 * 3600 + 1, cashUsd: 99.3, positions: [],
    openOrders: [], complete: true },
    instruments: market.instruments, limits, restored: again, now: () => START + 4 * 3600 + 10,
    adapters: { gateway: { mode: "live", durableIdentity: true, async submit() {}, async cancel() { return true; } }, estimateFee: () => 0 } });
  assert.equal(p2.core.risk().reconciliationRequired, false, "a restart does not ask to reconcile it again");
  assert.equal(p2.core.risk().halted, false);
  rmSync(h.dir, { recursive: true, force: true });
}
console.log("failed-leg-close OK");
