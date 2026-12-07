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

  // 2026-12-07 (user: "净化统计页", estimates are not data): the main table
  // shows only the signal itself and a verdict; no estimated fills.
  const main = String(F.renderMain(ANSWER(0), CONFIG.config));
  const plain = text(main);
  assert.ok(plain.indexOf("2bp") < plain.indexOf("0.2 秒 / 20 BTC"), "2 bp row first");
  for (const head of ["判过的场", "方向对", "打平线", "每股", "前半 / 后半", "能不能用"]) assert.ok(plain.includes(head), `column ${head}`);
  for (const gone of ["买到率", "只算买到", "买到的合计", "卖价中位", "比 2bp", "估"]) assert.ok(!plain.includes(gone), `no ${gone}: ${plain}`);
  assert.match(main, /class="small-sample">12</, "12 rounds are flagged as a small sample");
  // The verdict: 能用 = >= 100 rounds, per share > 0, both halves > 0, t >= 2;
  // 不能用 = >= 100 rounds, per share < 0, both halves < 0, t <= -2; otherwise 还看不出.
  const v = (extra) => F.verdict({ rounds: 150, per_share: 0.03, first_half: 0.02, second_half: 0.04, t: 2.5, ...extra }).text;
  assert.equal(v({}), "能用");
  assert.equal(v({ rounds: 99 }), "还看不出", "under 100 rounds");
  assert.equal(v({ t: 1.5 }), "还看不出", "positive but could be luck");
  assert.equal(v({ second_half: -0.01 }), "还看不出", "halves disagree");
  assert.equal(v({ per_share: -0.03, first_half: -0.02, second_half: -0.04, t: -2.5 }), "不能用");
  assert.equal(v({ per_share: -0.03, first_half: -0.02, second_half: 0.01, t: -1 }), "还看不出", "negative but halves disagree");
  assert.equal(v({ per_share: -0.006, first_half: -0.003, second_half: -0.008, t: -0.2 }), "还看不出", "a hair under, could be luck: not condemned");
  assert.ok(plain.includes("还看不出"), "the fixture's rows are too few to call");
  assert.ok(plain.includes("官方结果") && plain.includes("打平线"), "the note says how a round is judged and what break-even is");
  assert.ok(plain.includes("能用」") && plain.includes("100 场"), "the note states the verdict rule");
  const be = text(F.renderMain({ ...ANSWER(0), sources: [entry("lead2bp", 100, 44, { breakeven: 0.474 })] }, CONFIG.config));
  assert.ok(be.includes("47.4%") && be.includes("-3.4 点"), `break-even shown: ${be}`);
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
  assert.equal(F.renderNet, undefined, "the net-size table is gone");
  assert.equal(F.renderAccounts, undefined, "the accounts table is gone");
}

// --- the page: one query for every account, the current one shown ---
{
  const { requests, node } = boot({ "/acct/2/api/accounts": ACCOUNTS, "/acct/2/api/strategy/config": CONFIG,
    "/acct/1/api/stats/flow": ANSWER(1), "/acct/2/api/stats/flow": ANSWER(2) });
  for (let i = 0; i < 20 && !node("[data-main]").innerHTML; i += 1) await new Promise((r) => setTimeout(r, 5));
  // 2026-12-07: the accounts table is gone, so only the shown account is asked.
  const flows = requests.filter((r) => r.includes("/api/stats/flow"));
  assert.deepEqual(flows.map((r) => r.split("/api/")[0]), ["/acct/2"], "only the shown account is asked: " + requests.join(" "));
  const q = new URLSearchParams(flows[0].split("?")[1]);
  assert.equal(q.get("minAsk"), "0.1", "from the live settings");
  assert.equal(q.get("openBandBp"), null, "an empty gate is not sent");
  assert.equal(q.get("regimePause"), null);
  assert.equal(q.get("days"), "7");
  assert.ok(text(node("[data-main]").innerHTML).includes("自定义 0.3 秒"), "the main table is drawn");
  assert.equal(node("[data-accounts]").innerHTML, "", "no accounts table");
}
console.log("flow page ok");
