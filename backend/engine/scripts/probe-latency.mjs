// Measure the exchange's own processing time with orders that cannot fill
// (user 2026-11-29, to decide whether to restart after the 11-27 CLOB release
// made order and cancel replies ~2-4x slower).
//
// Places N post-only BUY orders at 0.01 on the current BTC 5-min round's UP
// token, each cancelled at once, and times the POST (place) and the DELETE
// (cancel). Post-only at 0.01 never matches (the best ask is far above), so no
// money moves and the 250 ms taker delay does not apply: the times are the
// exchange's handling of the order itself. Minimum size 5 shares x 0.01 = $0.05
// reserved per order while it rests (milliseconds).
//
// RUN ONLY WITH THAT ACCOUNT'S ENGINE STOPPED: the engine reconciles the
// account's orders and would treat these as unknown.
//
//   node scripts/probe-latency.mjs [N=10]     (on an engine box, from backend/engine)
import { ClobWrapper } from "../dist/live/clob/client.js";
import { ownerSignerPrivateKey } from "../dist/live/account.js";

const N = Number(process.argv[2] ?? 10);
const now = Math.floor(Date.now() / 1000);
const round = Math.floor(now / 300) * 300 + 300;      // next round: open, not about to close
const slug = `btc-updown-5m-${round}`;
const gamma = await (await fetch(`https://gamma-api.polymarket.com/markets?slug=${slug}`, { headers: { "User-Agent": "pm-system/1.0 (+probe)" } })).json();
const market = gamma[0];
if (!market) throw new Error(`no market ${slug}`);
const tokens = typeof market.clobTokenIds === "string" ? JSON.parse(market.clobTokenIds) : market.clobTokenIds;
const up = tokens?.[0];
if (!up) throw new Error("no UP token");

const key = ownerSignerPrivateKey();
if (!key) throw new Error("no signing key in the environment");
const client = await ClobWrapper.connect({ key });
const tick = Number(market.orderPriceMinTickSize ?? 0.01);
const size = Math.max(5, Number(market.orderMinSize ?? 5));
// Load the market's rules (tick, fee, exchange version) as the engine does before trading.
await client.warmMarket(market.conditionId);

const place = [], cancel = [], placed = [];
for (let i = 0; i < N; i += 1) {
  const t0 = performance.now();
  const result = await client.submitOrder({ tokenId: up, price: 0.01, size, tickSize: tick, direction: "BUY",
    timeInForce: "GTC", postOnly: true });
  const t1 = performance.now();
  if (!result.orderId) { console.log(`#${i} not placed: ${result.errorMsg ?? JSON.stringify(result).slice(0, 160)}`); continue; }
  placed.push(result.orderId);
  let ok = false;
  try { ok = await client.cancel(result.orderId); } catch (error) { console.log(`#${i} cancel error: ${error.message}`); }
  const t2 = performance.now();
  place.push(t1 - t0); cancel.push(t2 - t1);
  console.log(`#${i} place ${(t1 - t0).toFixed(0)} ms  cancel ${(t2 - t1).toFixed(0)} ms  ${ok ? "cancelled" : "CANCEL NOT CONFIRMED " + result.orderId}`);
  await new Promise(r => setTimeout(r, 300));
}
// Safety net: nothing this probe placed may stay on the book.
const open = (await client.getOpenOrders(market.conditionId).catch(() => [])) ?? [];
for (const order of open) {
  const id = order?.id ?? order?.orderID;
  if (id && placed.includes(id)) {
    console.log(`still open after the run, cancelling: ${id}`);
    await client.cancel(id).catch(error => console.log(`  cancel failed: ${error.message}`));
  }
}
const left = ((await client.getOpenOrders(market.conditionId).catch(() => [])) ?? []).filter(o => placed.includes(o?.id ?? o?.orderID));
console.log(left.length ? `WARNING: ${left.length} probe order(s) still open` : "no probe order left open");
const med = v => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)].toFixed(0) : "--"; };
console.log(`\n${slug}: ${place.length} orders  place median ${med(place)} ms  cancel median ${med(cancel)} ms`);
process.exit(0);
