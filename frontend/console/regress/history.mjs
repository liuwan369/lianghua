// 历史 (history.js): rows from /api/orders/lead, one per round, and a click that expands one.
// - a row shows time (Beijing), round, venue/line, direction, ask, limit,
//   bought / shares, the reverse-signal sell, the round's result
//   (赢/输/待结算/没买到/卖了（拿着会赢/会输）), PnL, total ms, late ms;
// - the buy and its sell (stage exit) are one row (user 2026-11-19);
// - clicking a row adds its detail row (each order's t_* fields, open line,
//   ask gone times, error text); clicking again closes it;
// - 再看 100 条 asks for the next page with before = next_before.
//
// Run:  node frontend/console/regress/history.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const T0 = 1763000100; // 2025-11-13 02:15:00 UTC = 10:15:00 北京时间
const order = (patch) => ({ client_order_id: "c1", market_id: `0xm-${patch.client_order_id ?? "c1"}`, order_id: "0xabc", round_id: String(T0 - 100), round_start: T0 - 100, recv_ts: T0,
  direction: "UP", venue: "bybit", line: "tokyo", ask_at_signal: 0.55, limit_price: 0.58, shares: 5, filled_shares: 5, status: "FILLED",
  outcome: "won", pnl: 2.1234, pnl_source: "official", avg_fill_price: 0.56, fee_usd: 0.07, move_bp: 2.4, signal_price: 98765.4,
  open_line: "mean60", open_value: 98700.12, band_bp: 1.8, sec_since_open: 100.2, trade_time_ms: T0 * 1000 - 120, relay_recv_ms: T0 * 1000 - 113,
  signal_recv_ms: T0 * 1000 - 108, decision_ms: T0 * 1000 - 107, post_sent_ms: T0 * 1000 - 106, ack_ms: T0 * 1000 - 20,
  t_signal_ms: 12, t_decide_ms: 1, t_post_ms: 1, t_ack_ms: 86, t_total_ms: 100, ask_gone_ms: null, ask_gone_venue_ms: null,
  ask_gone_after_trade_ms: null, late_by_ms: null, error: null, would_have_won: null, ...patch });
const page1 = { available: true, items: [
  order({}),
  order({ client_order_id: "c2", direction: "DOWN", venue: "okx", line: "direct", filled_shares: 0, status: "CANCELLED", outcome: "lost", pnl: null,
    would_have_won: true, ask_gone_ms: T0 * 1000 - 60, ask_gone_after_trade_ms: 60, late_by_ms: 40, error: "no orders found to match with FAK order" }),
  order({ client_order_id: "c3", outcome: "pending", pnl: null }),
  order({ client_order_id: "c4", outcome: "lost", pnl: -2.9 }),
], next_before: T0 - 500 };
const page2 = { available: true, items: [order({ client_order_id: "c5", recv_ts: T0 - 600 })], next_before: null };

// --- a stub DOM: nodes by selector, innerHTML recorded, handlers kept ---
const nodes = new Map();
const node = (selector) => {
  if (!nodes.has(selector)) nodes.set(selector, { selector, innerHTML: "", textContent: "", hidden: false, handlers: {}, classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn) { this.handlers[type] = fn; }, querySelector: (s) => node(s), querySelectorAll: () => [] });
  return nodes.get(selector);
};
const requests = [];
const window = { location: { search: "", href: "http://x/history.html" }, setTimeout, clearTimeout, setInterval, clearInterval,
  URLSearchParams, URL, AbortController, console, document: { hidden: false, addEventListener() {}, querySelector: (s) => node(s) } };
window.fetch = async (url) => {
  // The shell asks for the account list; this test counts the page's own requests.
  if (String(url).startsWith("/api/accounts")) return { ok: true, status: 200, json: async () => ({ accounts: [] }) };
  requests.push(String(url));
  const body = String(url).includes("before=") ? page2 : page1;
  return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) };
};
window.window = window;
const context = vm.createContext(window);
for (const file of ["shared/preview-core.js", "history.js"]) {
  vm.runInContext(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), context, { filename: file });
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
await wait(20);
const text = (markup) => String(markup).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const rows = () => node("[data-rows]").innerHTML;

// --- first page ---
assert.equal(requests[0], "/api/orders/lead?range=run&limit=100");
const rowTexts = [...rows().matchAll(/<tr class="row-click"[\s\S]*?<\/tr>/g)].map((m) => text(m[0]));
assert.equal(rowTexts.length, 4);
assert.equal(rowTexts[0], "11-13 10:15:00 10:13 Bybit · 东京转发 涨 UP 0.55 0.58 5 / 5 赢 +$2.12 100 ms --");
assert.ok(rowTexts[1].includes("OKX · 爱尔兰直连 跌 DOWN") && rowTexts[1].includes("没买到（买到会赢）") && rowTexts[1].endsWith("-- 100 ms 40 ms"), rowTexts[1]);
assert.ok(rowTexts[2].includes("待结算") && rowTexts[2].includes(" -- "), rowTexts[2]);
assert.ok(rowTexts[3].includes("输 -$2.90"), rowTexts[3]);
assert.ok(!rows().includes('class="detail"'), "collapsed at first");
assert.equal(node("[data-more]").hidden, false, "another page exists");

// --- click a row: its detail opens ---
const click = (key) => node("[data-rows]").handlers.click({ target: { closest: () => ({ dataset: { key } }) } });
click("0xm-c2");
const detail = text(rows().match(/<tr class="detail">[\s\S]*?<\/tr>/)[0]);
for (const piece of ["成交→收到 t_signal 12 ms", "收到→决策 t_decide 1 ms", "决策→发出 t_post 1 ms", "发出→回复 t_ack 86 ms", "总计 t_total 100 ms",
  "开盘线 开盘前 60 秒均价 98700.12", "离开盘线 1.8 bp", "卖单消失（我们收到） 10:14:59.940", "成交后多久卖单消失 60 ms", "晚了 40 ms",
  "交易所成交 10:14:59.880", "错误：no orders found to match with FAK order"]) {
  assert.ok(detail.includes(piece), `detail has ${piece}: ${detail}`);
}
assert.equal((rows().match(/<tr class="detail">/g) || []).length, 1, "only that row expands");
const index = rows().indexOf('data-key="0xm-c2"');
assert.ok(rows().indexOf('class="detail"') > index && rows().indexOf('class="detail"') < rows().indexOf('data-key="0xm-c3"'), "the detail sits under its row");
click("0xm-c2");
assert.ok(!rows().includes('class="detail"'), "a second click closes it");

// --- next page ---
await node("[data-more]").handlers.click();
await wait(10);
assert.equal(requests.at(-1), `/api/orders/lead?range=run&limit=100&before=${T0 - 500}`);
assert.equal((rows().match(/class="row-click"/g) || []).length, 5, "appended");
assert.equal(node("[data-more]").hidden, true, "no further page");

// --- one row per round: the buy and its reverse-signal sell together (user 2026-11-19) ---
const H = window.PolyHistory;
// 17:35 on 11-19: UP bought 10 at 0.59, sold 10 at 0.81 on the reverse signal, UP lost: +2.90.
const buy = order({ client_order_id: "b1", market_id: "0xr", stage: "gtc", round_start: T0 - 90, recv_ts: T0 - 60, ask_at_signal: 0.51, limit_price: 0.59,
  shares: 10, filled_shares: 10, avg_fill_price: 0.59, outcome: "lost", pnl: 2.9, exit_shares: 10, exit_proceeds_usd: 8.78,
  fair: 0.66, edge: 0.012, edge_shares: 10, edge_sizing: false });
const sell = { stage: "exit", client_order_id: "b1x", market_id: "0xr", recv_ts: T0 - 40, round_start: T0 - 90, direction: "UP", status: "FILLED",
  bid_at_signal: 0.89, limit_price: 0.81, shares: 10, filled_shares: 10, avg_fill_price: 0.81, outcome: "lost", pnl: null,
  proceeds_usd: 8.78, exit_vs_hold_usd: 8.78 };
const rounds = H.groupRounds([sell, buy]);
assert.equal(rounds.length, 1, "the buy and its sell are one round");
const one = text(H.renderRows(rounds));
assert.equal((String(H.renderRows(rounds)).match(/class="row-click"/g) || []).length, 1, "one row");
// The exit on a reverse signal is retired (2026-11-30): its column is gone,
// an older engine's sale still shows in the result and the detail.
for (const piece of ["Bybit · 东京转发 涨 UP 0.51 0.59 10 / 10", "卖了（拿着会输）", "+$2.90"]) {
  assert.ok(one.includes(piece), `round row: ${piece}: ${one}`);
}
assert.ok(!one.includes("反向卖出 卖出持仓"), "no separate sell row");
// The other results.
const res = (b, s) => H.roundResult({ buy: b, retries: [], sell: s }).text;
assert.equal(res({ ...buy, outcome: "won" }, { ...sell, outcome: "won" }), "卖了（拿着会赢）", "sold, would have won");
assert.equal(res({ ...buy, outcome: "won", pnl: 4.1 }, null), "赢");
assert.equal(res(buy, { ...sell, filled_shares: 0, status: "REJECTED" }), "输", "the sell did not fill: held to the close");
assert.equal(res({ ...buy, filled_shares: 0, status: "CANCELLED", outcome: "lost", pnl: null, would_have_won: true }, null), "没买到（买到会赢）");
// Its detail shows both orders.
const open = String(H.renderRows(rounds, new Set(["0xr"])));
const opened = text(open.match(/<tr class="detail">[\s\S]*?<\/tr>/)[0]);
for (const piece of ["第一单", "反向信号卖出（旧版本）", "信号时买一 0.89 · 收回 $8.78 · 比拿到结算 +$8.78", "公允价 0.66 · 优势 +0.012 · 当时会按优势买 10 股"]) {
  assert.ok(opened.includes(piece), `detail: ${piece}: ${opened}`);
}
// Size by edge was removed 2026-12-04: an order placed while it was on still
// shows the shares it picked, a newer one (no edge_shares) only its edge.
assert.ok(text(H.detail({ ...buy, edge: -0.05, edge_shares: 5, edge_sizing: true }))
  .includes("优势 -0.050 · 当时已按优势买 5 股"));
assert.ok(text(H.detail({ ...buy, edge: -0.05, edge_shares: null, edge_sizing: null }))
  .includes("优势 -0.050"), "a newer order shows the edge alone");
assert.ok(!text(H.detail({ ...buy, edge: -0.05, edge_shares: null, edge_sizing: null })).includes("按优势买"),
  "and no sizing line");

// Retry after a miss (2026-11-30): up to three retries in one round. The row
// shows the buy that got shares (else the last one tried), tagged with its
// place; the detail lists every buy in order; the PnL adds them all.
{
  const first = order({ client_order_id: "g1", market_id: "0xp", stage: "gtc", direction: "UP", round_start: T0 - 90, recv_ts: T0 - 80,
    ask_at_signal: 0.40, limit_price: 0.44, shares: 10, filled_shares: 0, status: "CANCELLED", outcome: "lost", pnl: null, would_have_won: false });
  const r1 = order({ client_order_id: "g1r1", market_id: "0xp", stage: "retry", retry_n: 1, direction: "DOWN", round_start: T0 - 90, recv_ts: T0 - 60,
    ask_at_signal: 0.55, limit_price: 0.59, shares: 10, filled_shares: 0, status: "CANCELLED", outcome: "won", pnl: null, would_have_won: true,
    parent_client_order_id: "g1" });
  const r2 = order({ client_order_id: "g1r2", market_id: "0xp", stage: "retry", retry_n: 2, direction: "DOWN", round_start: T0 - 90, recv_ts: T0 - 40,
    ask_at_signal: 0.50, limit_price: 0.54, shares: 10, filled_shares: 10, avg_fill_price: 0.52, status: "FILLED", outcome: "won", pnl: 4.8,
    parent_client_order_id: "g1" });
  const rows = H.groupRounds([r2, first, r1]);
  assert.equal(rows.length, 1, "the first buy and both retries are one round");
  assert.equal(rows[0].retries.map((o) => o.client_order_id).join(","), "g1r1,g1r2", "retries in their order");
  const shown = text(H.renderRows(rows));
  for (const piece of ["第 2 次再试", "跌 DOWN", "0.50 0.54", "10 / 10", "赢", "+$4.80"]) {
    assert.ok(shown.includes(piece), `retry row: ${piece}: ${shown}`);
  }
  assert.ok(!shown.includes("反向卖出"), "the retired exit column is gone");
  const openRow = text(String(H.renderRows(rows, new Set(["0xp"]))).match(/<tr class="detail">[\s\S]*?<\/tr>/)[0]);
  for (const piece of ["第一单", "第 1 次再试", "第 2 次再试", "第 2 次再试 · 前面的单没买到，跟在 g1 后面"]) {
    assert.ok(openRow.includes(piece), `detail: ${piece}: ${openRow}`);
  }
  assert.ok(openRow.indexOf("第一单") < openRow.indexOf("第 1 次再试") && openRow.indexOf("第 1 次再试") < openRow.indexOf("第 2 次再试"),
    "buys listed in order");
  // Every buy missed: the round says it bought nothing, by the last one tried.
  const none = H.groupRounds([{ ...r2, filled_shares: 0, status: "CANCELLED", pnl: null, would_have_won: true }, first, r1]);
  assert.equal(H.roundResult(none[0]).text, "没买到（买到会赢）");
}
// An older engine's rounds keep showing: a FAK with its rest order, and a
// reverse retry (":retry", no retry_n) count as the round's retry 1.
{
  const fak = order({ client_order_id: "h1", market_id: "0xo", stage: "fak", direction: "UP", round_start: T0 - 90, recv_ts: T0 - 80,
    limit_price: 0.44, shares: 5, filled_shares: 0, status: "CANCELLED", outcome: "won", pnl: null, would_have_won: true });
  const rest = order({ client_order_id: "h1rest", market_id: "0xo", stage: "rest", direction: "UP", round_start: T0 - 90, recv_ts: T0 - 75,
    limit_price: 0.44, shares: 5, filled_shares: 5, avg_fill_price: 0.44, status: "FILLED", outcome: "won", pnl: 2.8, parent_client_order_id: "h1" });
  const rows = H.groupRounds([rest, fak]);
  assert.equal(rows.length, 1);
  const shown = text(H.renderRows(rows));
  for (const piece of ["挂单补单", "5 / 5", "+$2.80"]) assert.ok(shown.includes(piece), `old rest: ${piece}: ${shown}`);
}
// Retry on a reverse signal (2026-11-27..30, an older engine's ":retry"):
// the missed first buy and the retry are one round; the row shows the retry
// (what was bought), tagged, with its PnL; the detail shows both.
{
  const first = order({ client_order_id: "f1", market_id: "0xq", stage: "gtc", direction: "UP", round_start: T0 - 90, recv_ts: T0 - 60,
    ask_at_signal: 0.40, limit_price: 0.44, shares: 10, filled_shares: 0, status: "CANCELLED", outcome: "lost", pnl: null, would_have_won: false });
  const retry = order({ client_order_id: "f1r", market_id: "0xq", stage: "retry", direction: "DOWN", round_start: T0 - 90, recv_ts: T0 - 30,
    ask_at_signal: 0.31, limit_price: 0.35, shares: 10, filled_shares: 10, avg_fill_price: 0.35, status: "FILLED", outcome: "won", pnl: 6.5,
    parent_client_order_id: "f1" });
  const rows = H.groupRounds([retry, first]);
  assert.equal(rows.length, 1, "first buy and retry are one round");
  assert.equal(rows[0].retries[0].client_order_id, "f1r");
  const shown = text(H.renderRows(rows));
  for (const piece of ["第 1 次再试", "跌 DOWN", "0.31 0.35", "10 / 10", "赢", "+$6.50"]) {
    assert.ok(shown.includes(piece), `retry row: ${piece}: ${shown}`);
  }
  assert.equal(H.roundResult(rows[0]).text, "赢", "the round's result is the retry's");
  const openRow = text(String(H.renderRows(rows, new Set(["0xq"]))).match(/<tr class="detail">[\s\S]*?<\/tr>/)[0]);
  for (const piece of ["第一单", "第 1 次再试", "跟在 f1 后面"]) assert.ok(openRow.includes(piece), `detail: ${piece}: ${openRow}`);
  // A retry that missed too: the round says it bought nothing.
  const both = H.groupRounds([{ ...retry, filled_shares: 0, status: "CANCELLED", pnl: null, outcome: "won", would_have_won: true }, first]);
  assert.equal(H.roundResult(both[0]).text, "没买到（买到会赢）", "the retry's would-have-won, the order the round last tried");
  // A late fill on the first buy after the retry went out: both sides held; the
  // row shows the earliest buy that got shares and names the other side.
  const late = text(H.renderRows(H.groupRounds([retry, { ...first, filled_shares: 3, avg_fill_price: 0.44 }])));
  assert.ok(late.includes("3 / 10 两边都有：跌 10 股"), `both sides: ${late}`);
  // The same side twice (a late fill on the first buy and an UP retry): not "both sides".
  const same = text(H.renderRows(H.groupRounds([{ ...retry, direction: "UP" }, { ...first, filled_shares: 3, avg_fill_price: 0.44 }])));
  assert.ok(!same.includes("两边都有"), `same side: ${same}`);
  assert.ok(same.includes("另一单也买到"), `the other fill is still named: ${same}`);
}

// Signal source (2026-12-07): a flow order says so in its row, with the Binance
// spot trade that completed it; the detail shows the net taker BTC. A 2 bp
// order (and every older one) has no source tag.
{
  const flow = order({ client_order_id: "f1", market_id: "0xf", stage: "gtc", round_start: T0 - 90, recv_ts: T0 - 60, venue: "binance-spot",
    line: "tokyo", signal_source: "flow", net_btc: 41.5, move_bp: 0, shares: 5, filled_shares: 5, avg_fill_price: 0.6, outcome: "won", pnl: 2 });
  const shown = text(H.renderRows(H.groupRounds([flow])));
  assert.ok(shown.includes("成交流 限价单 币安现货 · 东京转发"), `flow row: ${shown}`);
  const info = text(H.detail(flow));
  assert.ok(info.includes("成交流") && info.includes("41.5 BTC"), `flow detail: ${info}`);
  assert.ok(!info.includes("信号涨跌"), "a flow signal has no 2 bp move");
  assert.ok(text(H.detail({ ...flow, spot_price: 92060.5 })).includes("币安现货成交价 92060.50"), "the spot print beside the perp price");
  assert.ok(!info.includes("币安现货成交价"), "only when there is one");
  assert.ok(!one.includes("成交流"), "a 2 bp row has no source tag");
  assert.ok(text(H.detail(buy)).includes("信号源2bp") || text(H.detail(buy)).includes("2bp"), "the detail names 2 bp");
}
console.log("history OK");
process.exit(0);
