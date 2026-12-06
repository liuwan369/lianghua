// 信号源对比 (flow.js, 2026-12-04):
// - the page is in the nav;
// - the gates start from the account's live settings (openBandBp 0 = off ->
//   empty), and every account is asked with the same query;
// - one account is shown at a time (never summed); 2 bp first, then the sets;
//   the custom set is named by its settings;
// - small samples are flagged; the halves say when they disagree;
// - vs 2 bp and the net bands show what the answer holds;
// - an account that cannot be read says so.
//
// Run:  node frontend/console/regress/flow.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const text = (markup) => String(markup).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const ACCOUNTS = { schemaVersion: 1, current: "2", accounts: [
  { id: "1", label: "账户 1", color: "#3b82f6", box: "pm-a" }, { id: "2", label: "账户 2", color: "#f59e0b", box: "pm-b" }] };
const CONFIG = { savedRevision: 4, config: { fromSec: 30, toSec: 265, openBandBp: 0, minAsk: 0.1, maxAsk: 0.65,
  limitPremium: 0.04, minEdge: null, regimePause: false, flowCustomWindowMs: 300, flowCustomNetBtc: 25 } };
const entry = (source, rounds, won, extra = {}) => ({ source, rounds, won, win_rate: won / rounds, win_ci: 0.05,
  ask_median: 0.45, fill_rate: 0.8, fill_known: rounds, per_share: 0.021, t: 1.2, per_share_filled: 0.03,
  pnl_filled_5: 4.2, first_half: 0.02, second_half: -0.01, ...extra });
const ANSWER = (k) => ({ schemaVersion: 1, available: true, rounds_unknown: 2, rounds_judged: 120 + k, gates: {}, sources: [
  entry("custom", 50, 30),
  entry("w200n20", 100, 60, { vs_2bp: { both: 70, only_this: 30, earlier: 40, earlier_ms_median: 12, same_direction: 63,
    this_win_rate: 0.6, lead_win_rate: 0.55, only_this_win_rate: 0.5 },
    by_net: [{ from: 15, to: 25, rounds: 60, won: 33, win_rate: 0.55, per_share: -0.01 }, { from: 60, to: null, rounds: 12, won: 9, win_rate: 0.75, per_share: 0.2 }] }),
  entry("lead2bp", 110, 55, { first_half: 0.01, second_half: 0.02 }),
  entry("w100n40", 12, 8)] });

const boot = (replies) => {
  const requests = [];
  const nodes = new Map();
  const node = (selector) => {
    // The days <select> starts on its selected option, as in the browser.
    if (!nodes.has(selector)) nodes.set(selector, { innerHTML: "", value: selector === "[data-days]" ? "7" : "", checked: false, textContent: "", listeners: {},
      addEventListener(type, fn) { this.listeners[type] = fn; } });
    return nodes.get(selector);
  };
  const root = { querySelector: node, querySelectorAll: () => [] };
  // The page polls once a minute: its timers must not keep the test running.
  const later = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; };
  const window = { location: { search: "", href: "http://x/acct/2/console/flow.html", pathname: "/acct/2/console/flow.html" },
    setTimeout: later, clearTimeout, setInterval: () => 0, clearInterval, URLSearchParams, URL, AbortController, console,
    __POLY_PREVIEW_CONFIG__: { apiBase: "/acct/2", account: "2" },
    document: { hidden: false, addEventListener() {}, querySelector: (s) => (s === "#app" ? { set innerHTML(v) {}, querySelector: node, querySelectorAll: () => [] } : null) } };
  window.fetch = async (url) => {
    const path = String(url);
    requests.push(path);
    const key = Object.keys(replies).find((prefix) => path.startsWith(prefix));
    if (key && replies[key] === "fail") return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(replies[key] ?? { available: false })) };
  };
  window.window = window;
  const context = vm.createContext(window);
  for (const file of ["shared/preview-core.js", "flow.js"]) {
    vm.runInContext(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), context, { filename: file });
  }
  return { window, requests, node, root };
};

// --- the pieces ---
{
  const { window } = boot({});
  const F = window.PolyFlow;
  assert.ok(window.PolyPreview.NAV.some((item) => item.key === "flow" && item.href === "flow.html"), "the page is in the nav");
  const gates = F.gatesFrom(CONFIG.config);
  assert.equal(gates.openBandBp, "", "openBandBp 0 is off: empty, not applied");
  assert.equal(gates.minEdge, "", "minEdge null: empty");
  assert.equal(gates.minAsk, "0.1");
  assert.equal(gates.maxAsk, "0.65");
  assert.equal(F.gatesFrom({ ...CONFIG.config, openBandBp: 4, regimePause: true }).openBandBp, "4");
  assert.equal(F.gatesFrom({ ...CONFIG.config, regimePause: true }).regimePause, true);
  // 2 bp first, then by window and net (0.1 s before 0.2 s, since 2026-12-05), the custom set last.
  assert.deepEqual([...F.sorted(ANSWER(0)).map((s) => s.source)], ["lead2bp", "w100n40", "w200n20", "custom"], "2 bp first, then the sets in order");
  assert.equal(F.NAMES.w100n10, "成交流 0.1 秒 / 10 BTC", "the 10 BTC sets are named");
  assert.equal(F.NAMES.w200n15, "成交流 0.2 秒 / 15 BTC");
  assert.equal(F.name("custom", CONFIG.config), "成交流 自定义 0.3 秒 / 25 BTC", "the custom set is named by its settings");

  const main = String(F.renderMain(ANSWER(0), CONFIG.config));
  const plain = text(main);
  assert.ok(plain.indexOf("2bp") < plain.indexOf("0.2 秒 / 20 BTC"), "2 bp row first");
  assert.ok(plain.includes("60.0%") && plain.includes("+10.0 点"), `w200n20 60% vs 2 bp 50%: ${plain}`);
  assert.match(main, /class="small-sample">12</, "12 rounds are flagged as a small sample");
  assert.ok(plain.includes("不一致"), "halves of opposite sign are marked");
  // 2026-12-05: the fill estimate is calibrated on live orders (900 ms, a 3 point
  // penalty on the filled ones) and the note says it is optimistic and why.
  assert.ok(plain.includes("官方结果") && plain.includes("横着比来源看这一列"), "the note says what to compare sources on");
  assert.ok(plain.includes("900 毫秒") && plain.includes("2930 单") && plain.includes("偏乐观"), `the calibration is stated: ${plain}`);
  assert.ok(plain.includes("低 3 个点"), "the penalty is stated");
  assert.ok(plain.includes("80.0%"), "the estimated fill rate is shown");
  // 2026-12-06: the break-even win rate beside the direction, and the date the
  // estimated columns start from (they cover fewer rounds than the rest).
  const be = text(F.renderMain({ ...ANSWER(0), fill_since: 1_800_000_000,
    sources: [entry("lead2bp", 100, 44, { breakeven: 0.474 })] }, CONFIG.config));
  assert.ok(be.includes("打平线") && be.includes("47.4%") && be.includes("-3.4 点"), `break-even shown: ${be}`);
  assert.ok(be.includes("不是和 50% 比"), "the note says what to compare the direction with");
  assert.ok(/以后的场/.test(be) && be.includes("起）"), "the estimated columns say when they start");
  // Only old (600 ms) rows: no estimate, and they are counted apart.
  const old = text(F.renderMain({ ...ANSWER(0), fill_delay_ms: 900, fill_win_penalty: 0.03,
    sources: [entry("lead2bp", 10, 5, { fill_rate: null, fill_known: 0, fill_old: 10, per_share_filled: null })] }, CONFIG.config));
  assert.ok(old.includes("10 场旧口径不算"), `old rows counted apart: ${old}`);
  assert.ok(text(F.renderMain({ available: false, sources: [], rounds_unknown: 3 }, null)).includes("3 场在等结果"), "empty with rounds waiting");
  assert.ok(text(F.renderMain(null, null)).includes("读不到"));

  const vs = text(F.renderVs(ANSWER(0), CONFIG.config));
  assert.ok(vs.includes("70") && vs.includes("57.1%") && vs.includes("12 ms") && vs.includes("90.0%"), `vs 2 bp: ${vs}`);
  assert.ok(!vs.includes("2bp（现在实盘用的）"), "the 2 bp rule is not compared with itself");
  // 2026-12-05: by how wild the hour before the round was, every source on the same rounds.
  const hv = { ...ANSWER(0), hour_vol_bands: [[0, 1], [1, 2], [2, 3], [3, null]], hour_vol_unbanded: 4,
    sources: [entry("lead2bp", 20, 9, { by_hour_vol: [{ from: 3, to: null, rounds: 20, won: 9, win_rate: 0.45, per_share: -0.05 }] }),
              entry("w200n30", 12, 7, { by_hour_vol: [{ from: 0, to: 1, rounds: 12, won: 7, win_rate: 0.583, per_share: 0.11 }] })] };
  const hourVol = text(F.renderHourVol(hv, CONFIG.config));
  assert.ok(hourVol.includes("前一小时波动 3 以上 bp/秒") && hourVol.includes("前一小时波动 0~1 bp/秒"), `bands: ${hourVol}`);
  assert.ok(hourVol.includes("2bp") && hourVol.includes("-0.050"), "the 2 bp rule is banded too");
  assert.ok(hourVol.includes("58.3%") && hourVol.includes("+0.110"), "a flow set's band");
  assert.ok(hourVol.includes("开盘前一小时") && hourVol.includes("现在 4 场"), "the note says how and how many are unbanded");
  assert.ok(text(F.renderHourVol({ sources: [] }, null)).includes("还没有数据"));
  // 2026-12-07: by how busy the exchanges were before the round (push delay).
  const rd = text(F.renderRelayDelay({ ...ANSWER(0), relay_delay_bands: [[0, 20], [20, 100], [100, 250], [250, null]], relay_delay_unbanded: 7,
    sources: [entry("lead2bp", 20, 9, { by_relay_delay: [{ from: 250, to: null, rounds: 20, won: 9, win_rate: 0.45, per_share: -0.07 }] })] }, CONFIG.config));
  assert.ok(rd.includes("交易所推送 250 毫秒以上") && rd.includes("交易所推送 0~20 毫秒"), `bands: ${rd}`);
  assert.ok(rd.includes("-0.070") && rd.includes("开盘前 5 分钟") && rd.includes("现在 7 场没分档"), "values and the note");
  const net = text(F.renderNet(ANSWER(0), CONFIG.config));
  assert.ok(net.includes("净量 60 以上 BTC") && net.includes("75.0%") && net.includes("+0.200"), `net bands: ${net}`);

  const accounts = text(F.renderAccounts([ANSWER(0), null], ACCOUNTS.accounts, "2"));
  assert.ok(accounts.includes("120") && accounts.includes("读不到"), `accounts: ${accounts}`);
  assert.ok(accounts.includes("55/110"), "each account's 2 bp row");
}

// --- the page: one query for every account, the current one shown ---
{
  const { requests, node } = boot({ "/acct/2/api/accounts": ACCOUNTS, "/acct/2/api/strategy/config": CONFIG,
    "/acct/1/api/stats/flow": ANSWER(1), "/acct/2/api/stats/flow": ANSWER(2) });
  for (let i = 0; i < 20 && !node("[data-accounts]").innerHTML; i += 1) await new Promise((r) => setTimeout(r, 5));
  const flows = requests.filter((r) => r.includes("/api/stats/flow"));
  assert.equal(flows.length, 2, `both accounts asked: ${requests.join(" ")}`);
  assert.equal(new Set(flows.map((r) => r.split("?")[1])).size, 1, "with the same gates");
  const q = new URLSearchParams(flows[0].split("?")[1]);
  assert.equal(q.get("minAsk"), "0.1", "from the live settings");
  assert.equal(q.get("openBandBp"), null, "an empty gate is not sent");
  assert.equal(q.get("regimePause"), null);
  assert.equal(q.get("days"), "7");
  assert.ok(text(node("[data-accounts]").innerHTML).includes("122"), "account 2's judged rounds");
  assert.match(node("[data-accounts]").innerHTML, /class="differs"[^>]*>[\s\S]*?账户 2/, "the shown account is marked");
  assert.ok(text(node("[data-main]").innerHTML).includes("自定义 0.3 秒"), "the main table is drawn");
}
console.log("flow page ok");
