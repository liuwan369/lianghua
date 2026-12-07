"use strict";
// 信号源对比 (2026-12-04): the taker-flow sets and the 2 bp rule. Each account's
// console answers /api/stats/flow from its own ledger; the boxes watch the same
// market with the same detectors, so one account is shown at a time (never
// summed, which would count a round three times). 2026-12-07 (user: "净化统计页"):
// only the signal itself and a verdict, no estimated fills.
// Every source is judged on the same rounds, the same gates and the round's
// official result, so the only difference left is the source.
// Recorded only: nothing here placed an order.
(() => {
  const P = window.PolyPreview;
  const { html, fmt, num } = P;
  const SMALL = 30;   // fewer judged rounds than this: the rates are noise
  // Row order on the page: 2bp, then each window from small net to large, then the custom set.
  const NAMES = {
    lead2bp: "2bp（现在实盘用的）",
    // 2026-12-05: 10 and 15 BTC at 0.1 s and 0.2 s (under the research's 15 BTC floor too).
    w100n10: "成交流 0.1 秒 / 10 BTC", w100n15: "成交流 0.1 秒 / 15 BTC", w100n40: "成交流 0.1 秒 / 40 BTC",
    w200n10: "成交流 0.2 秒 / 10 BTC", w200n15: "成交流 0.2 秒 / 15 BTC", w200n20: "成交流 0.2 秒 / 20 BTC",
    w200n30: "成交流 0.2 秒 / 30 BTC",
    w500n30: "成交流 0.5 秒 / 30 BTC", w500n40: "成交流 0.5 秒 / 40 BTC",
    custom: "成交流 自定义",
  };
  const name = (source, config) => (source === "custom" && num(config?.flowCustomWindowMs) !== null
    ? `成交流 自定义 ${config.flowCustomWindowMs / 1000} 秒 / ${config.flowCustomNetBtc} BTC` : NAMES[source] || source);
  const signed = (value, digits = 3) => (num(value) === null ? "--" : `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`);
  // One account's answer in a fixed order: 2 bp first, then the sets.
  const ORDER = Object.keys(NAMES);
  const rank = (source) => (ORDER.indexOf(source) === -1 ? 99 : ORDER.indexOf(source));
  const sorted = (answer) => [...(answer?.sources || [])].sort((a, b) => rank(a.source) - rank(b.source));

  // The gates the page applies, each starting from the live config key of the
  // same name. regimePause is a switch; the rest are numbers, empty = not applied.
  const GATES = [
    ["fromSec", "开盘后从第几秒"], ["toSec", "到第几秒为止"], ["openBandBp", "开盘线范围 ±bp（空=不限）"],
    ["minAsk", "卖价下限（空=不限）"], ["maxAsk", "卖价上限"], ["limitPremium", "限价加价"], ["minEdge", "优势下限（空=不限）"],
  ];
  // A live config -> the gate values (openBandBp 0 means off there).
  const gatesFrom = (config) => {
    const out = {};
    for (const [key] of GATES) {
      const v = num(config?.[key]);
      out[key] = v === null || (key === "openBandBp" && v === 0) ? "" : String(v);
    }
    out.regimePause = config?.regimePause === true;
    return out;
  };

  const halves = (row) => {
    const a = num(row.first_half), b = num(row.second_half);
    if (a === null || b === null) return "--";
    const agree = (a > 0 && b > 0) || (a < 0 && b < 0);
    return html`<span class="${agree ? (a > 0 ? "up" : "down") : "muted"}">${signed(a)} / ${signed(b)}</span>${agree ? "" : html` <small class="muted">不一致</small>`}`;
  };
  const sample = (n) => (num(n) !== null && n < SMALL ? "small-sample" : "");
  // Whether a source can be used (user 2026-12-07: "净化统计页", the page must
  // say it plainly). Usable: enough rounds, a share earns, both halves earn, and
  // not likely luck (t >= 2). Not usable: enough rounds and it loses in both
  // halves. Anything else: too early to tell.
  const VERDICT_ROUNDS = 100;
  // The same bar both ways: "can't use" also needs it to be unlikely luck
  // (t <= -2), or a source a hair under break-even in both halves would be
  // condemned on noise (12-07: three sets at -0.006..-0.031, t -0.2..-0.8).
  const verdict = (t) => {
    const n = num(t.rounds) ?? 0, per = num(t.per_share), a = num(t.first_half), b = num(t.second_half), tt = num(t.t);
    if (n >= VERDICT_ROUNDS && per !== null && a !== null && b !== null && tt !== null) {
      if (per > 0 && a > 0 && b > 0 && tt >= 2) return { text: "能用", tone: "up" };
      if (per < 0 && a < 0 && b < 0 && tt <= -2) return { text: "不能用", tone: "down" };
    }
    return { text: "还看不出", tone: "muted" };
  };

  const renderMain = (answer, config) => {
    if (!answer) return html`<p class="empty">读不到这个账户</p>`;
    const rows = sorted(answer);
    if (!rows.length) return html`<p class="empty">还没有判过的场。引擎跑起来以后，每场结束、官方结果出来（约 1~2 分钟）这里就有数。${num(answer.rounds_unknown) ? ` 现在有 ${answer.rounds_unknown} 场在等结果。` : ""}</p>`;
    return html`<div class="table-wrap"><table class="t compare">
      <thead><tr><th class="l">信号源</th><th>判过的场</th><th>方向对</th><th>打平线</th><th>每股</th><th>前半 / 后半</th><th>能不能用</th></tr></thead>
      <tbody>${rows.map((t) => {
        const v = verdict(t);
        return html`<tr${t.source === "lead2bp" ? html` class="differs"` : ""}>
        <td class="l">${name(t.source, config)}</td>
        <td><span class="${sample(t.rounds)}">${fmt.int(t.rounds)}</span></td>
        <td>${fmt.pct(t.win_rate)}</td>
        <td>${num(t.breakeven) === null ? "--" : html`${fmt.pct(t.breakeven)} <small class="${fmt.tone(t.win_rate - t.breakeven)}">${signed((t.win_rate - t.breakeven) * 100, 1)} 点</small>`}</td>
        <td><span class="${fmt.tone(t.per_share)}">${signed(t.per_share)}</span></td>
        <td>${halves(t)}</td>
        <td><b class="${v.tone}">${v.text}</b></td></tr>`;
      })}</tbody></table></div>
      <p class="note">每个信号源一场只取<b>第一个</b>过了上面条件的信号（和实盘一样一场一笔），按这一场的<b>官方结果</b>判对错。
      每股按限价（卖价 + 加价）买、付吃单费、拿到结算，所以方向对要高过<b>打平线</b>（限价 + 吃单费的平均）才赚钱，打平线后面是高出几个点。
      这是信号本身的成绩，不是真下单的盈亏：真下单好单常被别人先抢走，实盘会比这个差。
      「能用」：判过 ${VERDICT_ROUNDS} 场以上、每股赚、前后两半都赚、而且不太可能是运气；「不能用」：${VERDICT_ROUNDS} 场以上、每股亏、前后两半都亏、也不太可能是运气；其余「还看不出」（多数时候是样本还不够）。判过不到 ${SMALL} 场的标黄。</p>`;
  };

  const renderVs = (answer, config) => {
    const flows = sorted(answer).filter((r) => r.source !== "lead2bp");
    if (!flows.length) return html`<p class="empty">还没有成交流信号</p>`;
    return html`<div class="table-wrap"><table class="t compare">
      <thead><tr><th class="l">信号源</th><th>两边都出信号的场</th><th>它先出</th><th>先出多少（中位）</th><th>方向一样</th><th>这些场它对</th><th>这些场 2bp 对</th><th>只有它出的场</th><th>其中它对</th></tr></thead>
      <tbody>${flows.map((t) => {
        const v = t.vs_2bp || {};
        return html`<tr><td class="l">${name(t.source, config)}</td>
          <td><span class="${sample(v.both)}">${fmt.int(v.both)}</span></td>
          <td>${fmt.int(v.earlier)} <small class="muted">${num(v.both) ? fmt.pct(v.earlier / v.both) : ""}</small></td>
          <td>${fmt.ms(v.earlier_ms_median)}</td>
          <td>${num(v.both) ? fmt.pct(v.same_direction / v.both) : "--"}</td>
          <td>${fmt.pct(v.this_win_rate)}</td>
          <td>${fmt.pct(v.lead_win_rate)}</td>
          <td><span class="${sample(v.only_this)}">${fmt.int(v.only_this)}</span></td>
          <td>${fmt.pct(v.only_this_win_rate)}</td></tr>`;
      })}</tbody></table></div>
      <p class="note">同一场里两边都出了信号：按交易所成交时间比谁先、谁的方向对。「只有它出的场」是 2bp 这一场没出过条件的信号、它出了的，也就是它多挑出来的场。
      研究里同一笔行情成交流只比 2bp 早几毫秒（实盘 207 单中位 8 毫秒），要看的主要是它挑的场准不准。</p>`;
  };

  // By how wild the hour before the round was (2026-12-05): every source, 2 bp
  // included, on the same rounds, so a band that loses for all says "wild market".
  const renderHourVol = (answer, config) => {
    const rows = sorted(answer);
    const bands = answer?.hour_vol_bands || [];
    if (!rows.length || !bands.length) return html`<p class="empty">还没有数据</p>`;
    const label = ([low, high]) => (high === null ? `${low} 以上` : `${low}~${high}`);
    const cell = (t, low) => {
      const b = (t.by_hour_vol || []).find((x) => x.from === low);
      return b ? html`<td>${fmt.pct(b.win_rate)} <small class="${sample(b.rounds) || "muted"}">${fmt.int(b.rounds)} 场</small><br><small class="${fmt.tone(b.per_share)}">每股 ${signed(b.per_share)}</small></td>` : html`<td class="muted">--</td>`;
    };
    return html`<div class="table-wrap"><table class="t compare">
      <thead><tr><th class="l">信号源</th>${bands.map((b) => html`<th>前一小时波动 ${label(b)} bp/秒</th>`)}</tr></thead>
      <tbody>${rows.map((t) => html`<tr${t.source === "lead2bp" ? html` class="differs"` : ""}><td class="l">${name(t.source, config)}</td>${bands.map(([low]) => cell(t, low))}</tr>`)}</tbody></table></div>
      <p class="note">每场按<b>开盘前一小时</b>的行情有多乱分档：那一小时里 2bp 信号的「信号前 5 分钟每秒波动」取平均（开盘前就知道，将来真要用它挡单也来得及）。行情太乱就暂停的门槛是 0.89；11-16~12-02 平常的日子大约 1，12-03~05 剧烈时 2~3。
      所有信号源都按同一批场次分档，所以能横着比：如果某一档<b>大家都亏</b>、样本够、前后两半也一样，才说明那种行情该躲。前一小时 2bp 信号不到 10 个的场不分档${num(answer.hour_vol_unbanded) ? `（现在 ${answer.hour_vol_unbanded} 场）` : ""}。</p>`;
  };

  // By how busy the exchanges were in the 5 minutes before the round (2026-12-07,
  // a third candidate measure of a wild market, beside the two volatility ones).
  const renderRelayDelay = (answer, config) => {
    const rows = sorted(answer);
    const bands = answer?.relay_delay_bands || [];
    if (!rows.length || !bands.length) return html`<p class="empty">还没有数据</p>`;
    const label = ([low, high]) => (high === null ? `${low} 毫秒以上` : `${low}~${high} 毫秒`);
    const cell = (t, low) => {
      const b = (t.by_relay_delay || []).find((x) => x.from === low);
      return b ? html`<td>${fmt.pct(b.win_rate)} <small class="${sample(b.rounds) || "muted"}">${fmt.int(b.rounds)} 场</small><br><small class="${fmt.tone(b.per_share)}">每股 ${signed(b.per_share)}</small></td>` : html`<td class="muted">--</td>`;
    };
    return html`<div class="table-wrap"><table class="t compare">
      <thead><tr><th class="l">信号源</th>${bands.map((b) => html`<th>交易所推送 ${label(b)}</th>`)}</tr></thead>
      <tbody>${rows.map((t) => html`<tr${t.source === "lead2bp" ? html` class="differs"` : ""}><td class="l">${name(t.source, config)}</td>${bands.map(([low]) => cell(t, low))}</tr>`)}</tbody></table></div>
      <p class="note">每场按<b>开盘前 5 分钟</b>交易所有多忙分档：那段时间经东京转发的 2bp 信号，从交易所成交到东京收到用了多久，取中位数。交易所越忙，推送排队越久（东京实测：平静时 4~13 毫秒，币安剧烈时中位 150、慢的 600 毫秒）。
      它量的是交易所忙不忙，不完全等于行情难做，交易所自己出状况也会变慢。和上面两种波动分档一起看，等平静和剧烈的数据都攒够，看哪一种最能挑出亏钱的场。12-07 之前记的信号没有这个时间，不分档${num(answer.relay_delay_unbanded) ? `（现在 ${answer.relay_delay_unbanded} 场没分档）` : ""}。</p>`;
  };

  window.PolyFlow = Object.freeze({ NAMES, GATES, gatesFrom, name, sorted, verdict, renderMain, renderVs, renderHourVol, renderRelayDelay });

  const root = P.mount("flow", "信号源对比", "成交流（四路吃单量）和 2bp 规则放一起比。只记录，不下单。", html`
    <section class="panel"><div class="panel-head"><h2>条件</h2><span class="actions seg" data-pick></span><span class="panel-meta" data-asof></span></div>
      <div class="form">${GATES.map(([key, label]) => html`<label class="field"><span>${label}</span><input type="number" step="any" data-gate="${key}"></label>`)}
        <label class="field"><span>看最近</span><select data-days><option value="1">1 天</option><option value="3">3 天</option><option value="7" selected>7 天</option></select></label>
        <div class="field"><span>行情太乱就暂停</span><div class="checks"><label><input type="checkbox" data-regime> 按它过滤</label></div></div></div>
      <p class="note">打开时填的是这个账户现在实盘的设置。改了立刻重算，用的是同一批记录，不用重新跑。 <button type="button" class="btn small" data-reset>恢复成实盘设置</button></p></section>
    <section class="panel"><div class="panel-head"><h2>每个信号源</h2></div><div data-main></div></section>
    <section class="panel"><div class="panel-head"><h2>和 2bp 比</h2></div><div data-vs></div></section>
    <section class="panel"><div class="panel-head"><h2>按前一小时的行情分档</h2></div><div data-hourvol></div></section>
    <section class="panel"><div class="panel-head"><h2>按交易所忙不忙分档</h2></div><div data-relaydelay></div></section>`);
  if (!root) return;
  const $ = (selector) => root.querySelector(selector);
  const fetchJson = async (id, path) => {
    try {
      const response = await window.fetch(`/acct/${encodeURIComponent(id)}${path}`, { headers: { Accept: "application/json" } });
      return response.ok ? await response.json() : null;
    } catch { return null; }
  };
  let accounts = null;
  let current = null;          // the account shown
  const configs = new Map();   // account id -> its live config
  const fill = (values) => {
    for (const [key] of GATES) $(`[data-gate="${key}"]`).value = values[key];
    $("[data-regime]").checked = values.regimePause;
  };
  const query = () => {
    const params = new URLSearchParams({ days: $("[data-days]").value });
    for (const [key] of GATES) {
      const raw = $(`[data-gate="${key}"]`).value.trim();
      if (raw !== "" && Number.isFinite(Number(raw))) params.set(key, raw);
    }
    if ($("[data-regime]").checked) params.set("regimePause", "1");
    return params.toString();
  };
  const configOf = async (id) => {
    if (!configs.has(id)) configs.set(id, (await fetchJson(id, "/api/strategy/config"))?.config || null);
    return configs.get(id);
  };
  const load = async () => {
    if (!accounts) {
      const listed = await P.api.accounts().catch(() => null);
      accounts = listed?.accounts || [];
      current = accounts.some((a) => a.id === listed?.current) ? listed.current : accounts[0]?.id ?? null;
      // The gates start from the live settings, once; switching accounts keeps them.
      if (current) fill(gatesFrom(await configOf(current)));
    }
    const q = query();
    // Only the account shown (the accounts table is gone, 2026-12-07).
    const answer = current ? await fetchJson(current, `/api/stats/flow?${q}`) : null;
    const config = current ? await configOf(current) : null;
    P.put($("[data-pick]"), accounts.length > 1 ? accounts.map((a) => html`<button type="button" data-account="${a.id}" class="${a.id === current ? "active" : ""}">${a.label}</button>`) : "");
    P.put($("[data-main]"), renderMain(answer, config));
    P.put($("[data-vs]"), renderVs(answer, config));
    P.put($("[data-hourvol]"), renderHourVol(answer, config));
    P.put($("[data-relaydelay]"), renderRelayDelay(answer, config));
    $("[data-asof]").textContent = `更新于 ${fmt.time(Date.now() / 1000)}`;
  };
  // A round lands every 5 minutes; once a minute is plenty (the console caches the answer).
  const refresh = P.every(60_000, load);
  for (const input of root.querySelectorAll("[data-gate], [data-days], [data-regime]")) input.addEventListener("change", () => refresh());
  $("[data-reset]").addEventListener("click", async () => { fill(gatesFrom(await configOf(current))); refresh(); });
  $("[data-pick]").addEventListener("click", (event) => {
    const id = event.target?.closest?.("[data-account]")?.dataset.account;
    if (!id || id === current) return;
    current = id;
    refresh();
  });
})();
