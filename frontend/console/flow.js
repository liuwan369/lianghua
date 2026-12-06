"use strict";
// 信号源对比 (2026-12-04): the taker-flow sets and the 2 bp rule, all
// accounts on one page. Each account's console answers /api/stats/flow from its
// own ledger. The boxes watch the same market with the same detectors, so their
// rows are near-copies: one account is shown at a time (never summed, which
// would count a round three times), and the accounts table shows they agree.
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
  // The calibrated fill estimate (900 ms rows only, 2026-12-05); older 600 ms rows are counted apart.
  const fillCell = (t) => (num(t.fill_rate) === null
    ? html`<span class="muted">--</span>${num(t.fill_old) ? html` <small class="muted">${fmt.int(t.fill_old)} 场旧口径不算</small>` : ""}`
    : html`${fmt.pct(t.fill_rate)} <small class="muted">${fmt.int(t.fill_known)} 场${num(t.fill_old) ? `，${fmt.int(t.fill_old)} 场旧口径不算` : ""}</small>`);

  const renderMain = (answer, config) => {
    if (!answer) return html`<p class="empty">读不到这个账户</p>`;
    const rows = sorted(answer);
    if (!rows.length) return html`<p class="empty">还没有判过的场。引擎开着「成交流模拟记录」跑起来以后，每场结束、官方结果出来（约 1~2 分钟）这里就有数。${num(answer.rounds_unknown) ? ` 现在有 ${answer.rounds_unknown} 场在等结果。` : ""}</p>`;
    const lead = rows.find((r) => r.source === "lead2bp");
    // The estimated columns cover only the rounds with a 900 ms sample (2026-12-05 on).
    const since = num(answer.fill_since) === null ? "" : `（${fmt.dateTime(answer.fill_since).slice(0, 11)} 起）`;
    return html`<div class="table-wrap"><table class="t compare">
      <thead><tr><th class="l">信号源</th><th>判过的场</th><th>方向对</th><th>打平线</th><th>比 2bp</th><th>卖价中位</th><th>每股（全算买到）</th><th>前半 / 后半</th><th class="muted">买到率（估）${since}</th><th class="muted">只算买到的每股（估）${since}</th><th class="muted">买到的合计（每场 5 股，估）${since}</th></tr></thead>
      <tbody>${rows.map((t) => html`<tr${t.source === "lead2bp" ? html` class="differs"` : ""}>
        <td class="l">${name(t.source, config)}</td>
        <td><span class="${sample(t.rounds)}">${fmt.int(t.rounds)}</span></td>
        <td>${fmt.pct(t.win_rate)} <small class="muted">±${num(t.win_ci) === null ? "--" : (t.win_ci * 100).toFixed(1)}</small></td>
        <td>${num(t.breakeven) === null ? "--" : html`${fmt.pct(t.breakeven)} <small class="${fmt.tone(t.win_rate - t.breakeven)}">${signed((t.win_rate - t.breakeven) * 100, 1)} 点</small>`}</td>
        <td>${t.source === "lead2bp" || num(lead?.win_rate) === null || num(t.win_rate) === null ? ""
          : html`<span class="${fmt.tone(t.win_rate - lead.win_rate)}">${signed((t.win_rate - lead.win_rate) * 100, 1)} 点</span>`}</td>
        <td>${fmt.price(t.ask_median)}</td>
        <td><span class="${fmt.tone(t.per_share)}">${signed(t.per_share)}</span></td>
        <td>${halves(t)}</td>
        <td>${fillCell(t)}</td>
        <td>${num(t.per_share_filled) === null ? "--" : html`<span class="${fmt.tone(t.per_share_filled)}">${signed(t.per_share_filled)}</span>`}</td>
        <td>${num(t.per_share_filled) === null ? "--" : html`<span class="${fmt.tone(t.pnl_filled_5)}">${fmt.money(t.pnl_filled_5)}</span>`}</td></tr>`)}</tbody></table></div>
      <p class="note">每个信号源一场只取<b>第一个</b>过了上面条件的信号（和实盘一样一场一笔），按这一场的<b>官方结果</b>判对错；还没出结果的场不算。
      「方向对」和买不买得到无关，但<b>要和「打平线」比，不是和 50% 比</b>：每股按限价（卖价 + 加价）买、再付吃单费，赢了拿回 1，所以方向对要高过「限价 + 吃单费」的平均才赚钱；打平线后面的数是方向对比它高几个点。实盘 2526 张买到的第一单，成交价平均比信号时卖价高 0.043，几乎都是按限价买到的，所以这样算成本是贴实际的。
      「每股（全算买到）」假设每个信号都按限价买到了，扣吃单费、拿到结算，<b>横着比来源看这一列</b>；前后两半同号才算数，判过不到 ${SMALL} 场的标黄。</p>
      <p class="note">灰色三列是估的，而且<b>只含${num(answer.fill_since) === null ? "有 900 毫秒卖价" : `${fmt.dateTime(answer.fill_since).slice(0, 11)} 以后`}的场</b>，和左边几列不是同一段时间，别直接比；也<b>偏乐观，别当成真能赚的钱</b>。按 11-20~11-30 实盘 2930 单在伦敦录制盘口上逐单重放校准（12-05）：信号后 ${answer.fill_delay_ms ?? 900} 毫秒卖价还在限价以内就算买到，这样估出的买到率 50%，实盘 53%；但<b>具体哪一单买得到，盘口里基本看不出来</b>（逐单只对 54%）。
      实盘里买到的单胜率 46.9%、没买到的 59.2%：好单常被别人先抢走。这条规则只还原了一半，所以「只算买到的」再按胜率低 ${Math.round((answer.fill_win_penalty ?? 0.03) * 100)} 个点修正。
      这是用 2bp 的实盘单校准的，成交流没下过实盘单，它的「好单买不到」可能更重也可能更轻，只有真下单才知道。12-05 之前记的信号只有 600 毫秒的卖价（那时估成 70%，太高），不参与买到率。</p>`;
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

  const BANDS = [[10, 15], [15, 25], [25, 40], [40, 60], [60, null]];
  const renderNet = (answer, config) => {
    const flows = sorted(answer).filter((r) => r.source !== "lead2bp");
    if (!flows.length) return html`<p class="empty">还没有成交流信号</p>`;
    const cell = (t, low) => {
      const b = (t.by_net || []).find((x) => x.from === low);
      return b ? html`<td>${fmt.pct(b.win_rate)} <small class="${sample(b.rounds) || "muted"}">${fmt.int(b.rounds)} 场</small><br><small class="${fmt.tone(b.per_share)}">每股 ${signed(b.per_share)}</small></td>` : html`<td class="muted">--</td>`;
    };
    return html`<div class="table-wrap"><table class="t compare">
      <thead><tr><th class="l">信号源</th>${BANDS.map(([low, high]) => html`<th>净量 ${low}${high ? `~${high}` : " 以上"} BTC</th>`)}</tr></thead>
      <tbody>${flows.map((t) => html`<tr><td class="l">${name(t.source, config)}</td>${BANDS.map(([low]) => cell(t, low))}</tr>`)}</tbody></table></div>
      <p class="note">按信号那一刻窗口里的净吃单量（买量减卖量）分档。如果<b>净量越大每股越赚</b>，样本够、前后两半也一样，以后可以按净量定股数。</p>`;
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

  // Each account's 2 bp and 0.2 s / 20 BTC rows side by side: the boxes record
  // the same market, so these should be close; a box far off has a problem.
  const renderAccounts = (answers, accounts, current) => html`<div class="table-wrap"><table class="t compare">
    <thead><tr><th class="l">账户</th><th>判过的场</th><th>在等结果的场</th><th>2bp 方向对</th><th>成交流 0.2 秒 / 20 BTC 方向对</th><th>状态</th></tr></thead>
    <tbody>${accounts.map((a, k) => {
      const answer = answers[k];
      const of = (source) => (answer?.sources || []).find((s) => s.source === source);
      const rate = (s) => (s ? html`${fmt.pct(s.win_rate)} <small class="muted">${fmt.int(s.won)}/${fmt.int(s.rounds)}</small>` : "--");
      return html`<tr${a.id === current ? html` class="differs"` : ""}><td class="l"><i class="dot" style="background:${P.color(a.color)}"></i> ${a.label} · ${a.box || "--"}</td>
        <td>${answer ? fmt.int(answer.rounds_judged) : "--"}</td>
        <td>${answer ? fmt.int(answer.rounds_unknown) : "--"}</td>
        <td>${rate(of("lead2bp"))}</td><td>${rate(of("w200n20"))}</td>
        <td>${answer === null ? html`<span class="down">读不到</span>` : answer.available === false ? html`<span class="muted">还没有记录</span>` : "正常"}</td></tr>`;
    })}</tbody></table></div>
    <p class="note">黄色那行是上面正在看的账户，点上面的账户名切换。三台引擎机看的是同一个市场、同一套规则，记录应该差不多；某台差很多说明它那段时间行情断过或没开。每个账户都按上面同一组条件算。</p>`;

  window.PolyFlow = Object.freeze({ NAMES, GATES, gatesFrom, name, sorted, renderMain, renderVs, renderNet, renderHourVol, renderRelayDelay, renderAccounts });

  const root = P.mount("flow", "信号源对比", "成交流（四路吃单量）和 2bp 规则放一起比。只记录，不下单。", html`
    <section class="panel"><div class="panel-head"><h2>条件</h2><span class="actions seg" data-pick></span><span class="panel-meta" data-asof></span></div>
      <div class="form">${GATES.map(([key, label]) => html`<label class="field"><span>${label}</span><input type="number" step="any" data-gate="${key}"></label>`)}
        <label class="field"><span>看最近</span><select data-days><option value="1">1 天</option><option value="3">3 天</option><option value="7" selected>7 天</option></select></label>
        <div class="field"><span>行情太乱就暂停</span><div class="checks"><label><input type="checkbox" data-regime> 按它过滤</label></div></div></div>
      <p class="note">打开时填的是这个账户现在实盘的设置。改了立刻重算，用的是同一批记录，不用重新跑。 <button type="button" class="btn small" data-reset>恢复成实盘设置</button></p></section>
    <section class="panel"><div class="panel-head"><h2>每个信号源</h2></div><div data-main></div></section>
    <section class="panel"><div class="panel-head"><h2>和 2bp 比</h2></div><div data-vs></div></section>
    <section class="panel"><div class="panel-head"><h2>按净量分档</h2></div><div data-net></div></section>
    <section class="panel"><div class="panel-head"><h2>按前一小时的行情分档</h2></div><div data-hourvol></div></section>
    <section class="panel"><div class="panel-head"><h2>按交易所忙不忙分档</h2></div><div data-relaydelay></div></section>
    <section class="panel"><div class="panel-head"><h2>各账户</h2></div><div data-accounts></div></section>`);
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
    const answers = await Promise.all(accounts.map((a) => fetchJson(a.id, `/api/stats/flow?${q}`)));
    const answer = answers[accounts.findIndex((a) => a.id === current)] ?? null;
    const config = current ? await configOf(current) : null;
    P.put($("[data-pick]"), accounts.length > 1 ? accounts.map((a) => html`<button type="button" data-account="${a.id}" class="${a.id === current ? "active" : ""}">${a.label}</button>`) : "");
    P.put($("[data-main]"), renderMain(answer, config));
    P.put($("[data-vs]"), renderVs(answer, config));
    P.put($("[data-net]"), renderNet(answer, config));
    P.put($("[data-hourvol]"), renderHourVol(answer, config));
    P.put($("[data-relaydelay]"), renderRelayDelay(answer, config));
    P.put($("[data-accounts]"), renderAccounts(answers, accounts, current));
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
