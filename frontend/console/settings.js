"use strict";
// 设置: strategy parameters (draft -> activate), the account (read only) and
// the system (health, run log, clearing the statistics).
(() => {
  const P = window.PolyPreview;
  const { html, fmt, num, VENUES, LINES } = P;
  const ALL_VENUES = ["bybit", "binance", "okx"];
  // [key, label, note, step, kind]; kind: number | optional (empty = 不限) | int.
  // Grouped as the form shows them.
  const SIGNAL = [
    ["thresholdBp", "信号阈值（bp）", "成交价在窗口内涨跌这么多算一个信号", "0.1", "number"],
    ["windowMs", "信号窗口（毫秒）", "在多长时间内涨跌到阈值", "10", "number"],
  ];
  const WHEN = [
    ["fromSec", "开盘后起始秒", "开盘后第几秒开始接信号", "1", "number"],
    ["toSec", "开盘后截止秒", "第几秒以后不再下单（≤ 300）", "1", "number"],
    ["openBandBp", "开盘线范围 ±bp", "离开盘线超过这么多就不买；0 = 不限", "0.5", "number"],
    ["minEdge", "优势下限", "优势低于这个数就不买、等下一个信号（实盘建议 −0.02）；刚启动算不出优势时也不买；空 = 不限", "0.01", "optional"],
    // The pause's volatility line (2026-12-09); only used with 行情太乱就暂停 on.
    ["regimePauseVolBp", "行情太乱：波动门槛（bp/秒）", "开着「行情太乱就暂停」时，信号前 5 分钟每秒波动超过这个数就不买；建议 1.3", "0.01", "number"],
  ];
  // Fair value mode v1 (2026-12-09): its two numbers, used only with 定价方式 = v1.
  const V1 = [
    ["v1MinEdge", "v1：优势下限", "定价方式 v1 时用：收缩后的公允价 − 卖价 − 吃单费不到这个数就不买；回测 0.05；0–1", "0.01", "number"],
    ["v1Shrink", "v1：收缩系数", "定价方式 v1 时用：公允价往平台中间价收多少；回测拟合 0.45；大于 0、不超过 1", "0.01", "number"],
  ];
  // scheme live (2026-12-11): the continuous strategy's own numbers.
  const LIVE = [
    ["liveBuyEdge", "持续定价：买入门槛", "我们算的价值 − 卖价 − 吃单费 ≥ 这个数就买（开仓或反手）；回测 0.02；0–1", "0.01", "number"],
    ["liveCloseEdge", "持续定价：平仓门槛", "手里有单时，买对面平仓的优势 ≥ 这个数就平（不卖出，买另一边，两边合起来结算时值 1）；回测 0.08；0–1", "0.01", "number"],
    ["liveMaxTrades", "持续定价：每场最多成交", "一场里最多成交几次（开仓、平仓、反手都算）；回测 10；1–30", "1", "int"],
  ];
  const HOW = [
    ["shares", "每场股数", "每单买多少股", "1", "number"],
    ["limitPremium", "限价加价", "限价 = 信号时卖价 + 这个数", "0.01", "number"],
    ["maxAsk", "卖价上限", "卖价高于这个就不买", "0.01", "number"],
    ["minAsk", "卖价下限", "卖价低于这个就不买、等下一个信号（实盘建议 0.10：更便宜的票几乎都输）；空 = 不限", "0.01", "optional"],
    ["restAfterMissSec", "挂单秒数", "限价单没立即成交的部分挂多少秒后撤（挂单不收手续费）；大于 0、不超过 30", "1", "number"],
    ["retryMax", "没买到后再试：最多几次", "这一单一股没买到、已撤，同一场再来合格信号（不限方向，所有规则照用）就再买一次，买到就停；0 = 不再试，最多 3；回测第 2 单最好，第 3 单很少", "1", "int"],
  ];
  const RISK = [
    ["roundBudgetUsd", "单场预算 $", "一场最多花多少；15 股最多 13.2；空 = 不限", "1", "optional"],
    ["totalBudgetUsd", "总预算 $", "本次运行最多占用多少；空 = 不限", "1", "optional"],
    ["dailyLossUsd", "每日亏损上限 $", "北京时间当天亏到这个数就不下新单；空 = 不限", "1", "optional"],
    ["ratchetStepUsd", "盈利保护：每赚 $", "当天最高盈利每到这个数的整数倍，就把止损线抬高一次；两个都填才生效，空 = 不用", "1", "optional"],
    ["ratchetLiftUsd", "盈利保护：止损线抬高 $", "每满一档把止损线抬这么多；止损线永远在它下方「每日亏损上限」那么多的位置，只升不降，第二天归零", "1", "optional"],
    ["maxRounds", "每次运行场数", "跑满这么多场自动停；0 = 一直跑", "1", "int"],
  ];
  // Signal source (2026-12-07): which signals place orders. With flow the
  // taker-flow set below places and 2 bp is recorded only; read once at start.
  const FLOW_LIVE = [
    ["flowLiveWindowMs", "成交流下单：窗口（毫秒）", "成交流当信号源时用；不超过 2000", "10", "number"],
    ["flowLiveNetBtc", "成交流下单：净量（BTC）", "成交流当信号源时用；不低于 15", "1", "number"],
  ];
  const FIELDS = [...SIGNAL, ...WHEN, ...HOW, ...RISK, ...FLOW_LIVE, ...V1, ...LIVE];
  const ADVANCED = [
    ["maxQuoteAgeSeconds", "盘口最大年龄（秒）", "盘口比这个旧就不下单", "0.1", "number"],
    ["maxQuoteSkewSeconds", "两边盘口时间差（秒）", "UP/DOWN 两边盘口时间相差超过这个就不下单", "0.1", "number"],
  ];
  const PROJECTION_STATES = { catching_up: "在复制运行记录", waiting: "等待运行记录", idle: "没有运行记录", unavailable: "暂不可用" };
  // The switches: [key, name, what it does].
  const SWITCHES = [
    ["regimePause", "行情太乱就暂停", "信号前 5 分钟信号数 > 12 或每秒波动超过下面的「波动门槛」就不下这个信号；刚启动不满 5 分钟算不出时也不下"],
    ["retrySameDirNoBand", "再试时同方向不看开盘线", "只对再试的单：信号和第一单同方向时，超出开盘线范围也买（卖价上限等其他规则照用）；样本少，建议先关着"],
  ];
  // The config is exactly these keys (scripts/dashboard/strategy_config.py default_config).
  const CONFIG_KEYS = ["assetId", "shares", "thresholdBp", "windowMs", "limitPremium", "fromSec", "toSec", "maxAsk", "leadVenues",
    "tokyoRelay", "directVenues", "openBandBp", "openLine", "restAfterMissSec", "regimePause", "minEdge", "minAsk", "retryMax", "retrySameDirNoBand", "regimePauseVolBp", "signalSource", "flowLiveWindowMs", "flowLiveNetBtc", "fairMode", "v1MinEdge", "v1Shrink", "scheme", "liveBuyEdge", "liveCloseEdge", "liveMaxTrades", "livePrice", "maxQuoteAgeSeconds", "maxQuoteSkewSeconds", "roundBudgetUsd", "totalBudgetUsd",
    "dailyLossUsd", "ratchetStepUsd", "ratchetLiftUsd", "durationMinutes", "maxRounds", "mode"];

  // inputs: {<field>: string, openLine, tokyoRelay: bool, leadVenues/directVenues: string[]} -> {config, errors}
  const buildConfig = (inputs, published = {}) => {
    const errors = {};
    const config = { assetId: "btc", durationMinutes: num(published.durationMinutes) ?? 0, mode: "live" };
    for (const [key, labelText, , , kind] of [...FIELDS, ...ADVANCED]) {
      const raw = String(inputs[key] ?? "").trim();
      if (kind === "optional" && raw === "") { config[key] = null; continue; }
      const value = raw === "" ? NaN : Number(raw);
      if (!Number.isFinite(value)) { errors[key] = `${labelText}要填数字`; continue; }
      config[key] = value;
    }
    const check = (key, ok, message) => { if (!errors[key] && !ok(config[key])) errors[key] = message; };
    check("shares", (v) => v > 0 && v <= 10000, "股数在 0–10000 之间");
    check("thresholdBp", (v) => v > 0 && v <= 1000, "阈值在 0–1000 bp 之间");
    check("windowMs", (v) => v > 0 && v <= 60000, "窗口在 0–60000 毫秒之间");
    check("limitPremium", (v) => v >= 0 && v < 1, "加价在 0–1 之间");
    check("maxAsk", (v) => v > 0 && v < 1, "卖价上限在 0–1 之间");
    check("openBandBp", (v) => v >= 0 && v <= 1000, "范围在 0–1000 bp 之间");
    check("fromSec", (v) => v >= 0 && v < 300, "起始秒在 0–300 之间");
    check("toSec", (v) => v > 0 && v <= 300, "截止秒在 0–300 之间");
    if (!errors.fromSec && !errors.toSec && !(config.fromSec < config.toSec)) errors.toSec = "截止秒要大于起始秒";
    for (const key of ["maxQuoteAgeSeconds", "maxQuoteSkewSeconds"]) check(key, (v) => v > 0, "要大于 0");
    for (const key of ["roundBudgetUsd", "totalBudgetUsd", "dailyLossUsd", "ratchetStepUsd", "ratchetLiftUsd"]) check(key, (v) => v === null || v > 0, "空或大于 0");
    if (!errors.ratchetStepUsd && !errors.ratchetLiftUsd) {
      if ((config.ratchetStepUsd === null) !== (config.ratchetLiftUsd === null)) {
        errors[config.ratchetStepUsd === null ? "ratchetStepUsd" : "ratchetLiftUsd"] = "盈利保护两个数要一起填，或者都空着";
      } else if (config.ratchetLiftUsd !== null && config.ratchetLiftUsd >= config.ratchetStepUsd) {
        // Otherwise the line climbs faster than the profit and stops you at once.
        errors.ratchetLiftUsd = "抬高的数要小于每赚的数";
      }
    }
    check("minEdge", (v) => v === null || (v >= -1 && v <= 1), "空或 −1 到 1 之间");
    check("minAsk", (v) => v === null || (v > 0 && v < 1), "空或 0–1 之间");
    if (!errors.minAsk && !errors.maxAsk && config.minAsk !== null && !(config.minAsk < config.maxAsk)) errors.minAsk = "要小于卖价上限";
    check("maxRounds", (v) => Number.isInteger(v) && v >= 0 && v <= 10000, "0–10000 的整数");
    check("restAfterMissSec", (v) => v > 0 && v <= 30, "大于 0、不超过 30 秒");
    check("retryMax", (v) => Number.isInteger(v) && v >= 0 && v <= 3, "0–3 的整数");
    check("regimePauseVolBp", (v) => v > 0 && v <= 10, "大于 0、不超过 10");
    check("flowLiveWindowMs", (v) => v > 0 && v <= 2000, "大于 0、不超过 2000 毫秒");
    check("flowLiveNetBtc", (v) => v >= 15, "不低于 15 BTC");
    check("v1MinEdge", (v) => v >= 0 && v <= 1, "0–1 之间");
    check("v1Shrink", (v) => v > 0 && v <= 1, "大于 0、不超过 1");
    for (const key of ["liveBuyEdge", "liveCloseEdge"]) check(key, (v) => v >= 0 && v <= 1, "0–1 之间");
    check("liveMaxTrades", (v) => Number.isInteger(v) && v >= 1 && v <= 30, "1–30 的整数");
    // The live scheme prices on the Bybit perp: it must be a signal venue.
    const venues = ALL_VENUES.filter((venue) => (inputs.leadVenues || []).includes(venue));
    if (!venues.length) errors.leadVenues = "至少选一家交易所";
    config.leadVenues = venues;
    config.tokyoRelay = inputs.tokyoRelay === true;
    config.directVenues = ALL_VENUES.filter((venue) => (inputs.directVenues || []).includes(venue));
    config.openLine = inputs.openLine === "mean60" ? "mean60" : "tick";
    config.regimePause = inputs.regimePause === true;
    config.retrySameDirNoBand = inputs.retrySameDirNoBand === true;
    config.signalSource = inputs.signalSource === "flow" ? "flow" : "2bp";
    config.fairMode = inputs.fairMode === "v1" ? "v1" : "off";
    config.scheme = inputs.scheme === "live" ? "live" : "signal";
    config.livePrice = inputs.livePrice === "composite" ? "composite" : "bybit";
    if (config.scheme === "live" && config.livePrice === "composite" && ALL_VENUES.some((v) => !config.leadVenues.includes(v))) {
      errors.leadVenues = "三家合成要勾上 Bybit、币安、OKX 三家";
    }
    if (config.scheme === "live" && !config.leadVenues.includes("bybit")) errors.leadVenues = "持续定价用 Bybit 的价格，信号交易所要勾上 Bybit";
    const ordered = Object.fromEntries(CONFIG_KEYS.map((key) => [key, config[key]]));
    return { config: ordered, errors };
  };
  const draftPayload = (config, savedRevision) => ({ strategyId: "binance-lead", config, expectedRevision: savedRevision });
  // Save = draft, then publish that draft. Returns the published revision.
  const save = async (config, savedRevision) => {
    const draft = await P.api.strategyDraft(draftPayload(config, savedRevision));
    const published = await P.api.strategyActivate({ strategyId: "binance-lead", expectedRevision: draft.expectedRevision ?? savedRevision, draftId: draft.draftId });
    return published.savedRevision ?? published.revision;
  };
  const inputsFrom = (config) => {
    const inputs = {};
    for (const [key] of [...FIELDS, ...ADVANCED]) inputs[key] = config?.[key] === null || config?.[key] === undefined ? "" : String(config[key]);
    inputs.leadVenues = Array.isArray(config?.leadVenues) ? config.leadVenues : [...ALL_VENUES];
    inputs.tokyoRelay = config?.tokyoRelay !== false;
    inputs.directVenues = Array.isArray(config?.directVenues) ? config.directVenues : [...ALL_VENUES];
    inputs.openLine = config?.openLine === "mean60" ? "mean60" : "tick";
    inputs.regimePause = config?.regimePause === true;
    inputs.retrySameDirNoBand = config?.retrySameDirNoBand === true;
    // An older config has no flow fields: recording on, the default custom set.
    // An older config has no signal source: 2 bp, the live flow set 0.5 s / 40 BTC.
    inputs.signalSource = config?.signalSource === "flow" ? "flow" : "2bp";
    if (inputs.flowLiveWindowMs === "") inputs.flowLiveWindowMs = "500";
    if (inputs.flowLiveNetBtc === "") inputs.flowLiveNetBtc = "40";
    // An older config has no retryMax: retries off.
    if (inputs.retryMax === "") inputs.retryMax = "0";
    // An older config has no pause line: the engine's default 1.3.
    if (inputs.regimePauseVolBp === "") inputs.regimePauseVolBp = "1.3";
    // An older config has no fair mode: off, the backtest's v1 numbers.
    inputs.fairMode = config?.fairMode === "v1" ? "v1" : "off";
    if (inputs.v1MinEdge === "") inputs.v1MinEdge = "0.05";
    if (inputs.v1Shrink === "") inputs.v1Shrink = "0.45";
    // An older config has no scheme: the signal scheme, the backtest's live numbers.
    inputs.scheme = config?.scheme === "live" ? "live" : "signal";
    inputs.livePrice = config?.livePrice === "composite" ? "composite" : "bybit";
    if (inputs.liveBuyEdge === "") inputs.liveBuyEdge = "0.02";
    if (inputs.liveCloseEdge === "") inputs.liveCloseEdge = "0.08";
    if (inputs.liveMaxTrades === "") inputs.liveMaxTrades = "10";
    return inputs;
  };

  const yesNo = (value, yes = "就绪", no = "未就绪") => value === true ? html`<span class="up">${yes}</span>` : value === false ? html`<span class="bad">${no}</span>` : html`<span class="muted">未知</span>`;
  const shortWallet = (wallet) => wallet ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : "未配置";
  const renderAccount = (status, snapshot) => {
    const check = status?.last_check || {};
    // A settled losing round stays in the venue's list at $0, "redeemable" for
    // nothing: counted in one line, not listed. Since 2026-11-27 the server
    // drops those rows and sends settled_lost (830 rows were 636 KB a second).
    const every = snapshot?.positions?.items || [];
    const lostRows = every.filter((p) => p.redeemable && !(Number(p.currentValue) >= 0.005));
    const positions = every.filter((p) => !lostRows.includes(p));
    const lostCount = (num(snapshot?.positions?.settled_lost) ?? 0) + lostRows.length;
    const orders = snapshot?.open_orders?.items || [];
    const STATE = { ready: "检查通过", stale: "检查过期或未通过", unknown: "还没有检查" };
    return html`<dl class="kv">
      <dt>钱包</dt><dd class="mono" title="${status?.wallet || ""}">${shortWallet(status?.wallet)}</dd>
      <dt>账户检查</dt><dd>${STATE[status?.account_check_state] || "--"} · ${status?.last_check_at ? fmt.dateTime(status.last_check_at) : "--"}${status?.last_check_error ? html` · <span class="bad">${P.label(status.last_check_error)}</span>` : ""}</dd>
      <dt>签名就绪</dt><dd>${yesNo(status?.execution_credentials_ready === true && check.signer_matches !== false ? true : status ? false : null)}</dd>
      <dt>交易授权</dt><dd>${yesNo(check.approvals_ready ?? null, "已授权", "未授权")}</dd>
      <dt>结算凭据</dt><dd>${yesNo(status?.settlement_credentials_ready ?? null)}</dd>
      <dt>服务器允许实盘</dt><dd>${yesNo(status?.server_live_enabled ?? null, "允许", "未开启")}</dd>
      <dt>余额</dt><dd>${fmt.usd(snapshot?.collateral?.value ?? null)}${snapshot?.stale ? html` <span class="warn">（数据过期）</span>` : ""} · 读取 ${fmt.time(snapshot?.asOf)}</dd>
    </dl>
    <h3 class="muted" style="margin:14px 0 6px">持仓（${positions.length}）</h3>
    ${lostCount ? html`<p class="note">另有已结算输掉的 ${fmt.int(lostCount)} 场，价值 $0，不用管（交易所列表里会一直留着）。</p>` : ""}
    ${positions.length ? html`<div class="table-wrap"><table class="t"><thead><tr><th>市场</th><th class="l">方向</th><th>股数</th><th>均价</th><th>现价</th><th>市值</th><th class="l">状态</th></tr></thead><tbody>${positions.map((p) => html`<tr><td class="wrap">${p.title || p.slug || "--"}</td><td class="l">${p.outcome || "--"}</td><td class="num">${fmt.shares(num(Number(p.size)))}</td><td class="num">${fmt.price(num(Number(p.avgPrice)))}</td><td class="num">${fmt.price(num(Number(p.curPrice)))}</td><td class="num">${fmt.usd(num(Number(p.currentValue)))}</td><td class="l">${p.redeemable ? html`<span class="tag warn">可赎回</span>` : "持有中"}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">没有持仓</p>`}
    <h3 class="muted" style="margin:14px 0 6px">挂单（${orders.length}）</h3>
    ${orders.length ? html`<div class="table-wrap"><table class="t"><thead><tr><th>方向</th><th class="l">结果</th><th>价格</th><th>数量</th><th>已成交</th><th>时间</th></tr></thead><tbody>${orders.map((o) => html`<tr><td>${o.side || "--"}</td><td class="l">${o.outcome || "--"}</td><td class="num">${fmt.price(num(Number(o.price)))}</td><td class="num">${fmt.shares(num(Number(o.original_size)))}</td><td class="num">${fmt.shares(num(Number(o.size_matched)))}</td><td class="num">${fmt.dateTime(num(Number(o.created_at)))}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">没有挂单</p>`}
    <p class="note">账户密钥只在服务器上配置，网页不输入、不显示。</p>`;
  };
  const gb = (bytes) => num(bytes) === null ? "--" : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  const proc = (p) => p ? `${p.state || "--"}${p.pid ? ` · pid ${p.pid}` : ""}${num(p.rss_bytes) !== null ? ` · ${(p.rss_bytes / 1024 ** 2).toFixed(0)} MB` : ""}` : "--";
  const renderHealth = (h) => {
    if (!h) return html`<p class="empty">没有读到</p>`;
    const r = h.resources || {};
    const s = h.services || {};
    const feed = h.leadFeed || {};
    const relay = feed.relayListener;
    const lines = [];
    for (const venue of ALL_VENUES) {
      for (const line of ["direct", "tokyo"]) {
        const c = feed.lines?.[venue]?.[line];
        // A direct line this run did not open (feed.direct) is not a fault.
        if (!c || (line === "direct" && Array.isArray(feed.direct) && !feed.direct.includes(venue))) continue;
        const age = num(c.lastTradeAgeSeconds);
        lines.push(html`<dt>${VENUES[venue]} · ${LINES[line]}</dt><dd><span class="dot ${age !== null && age < 10 ? "ok" : "bad"}"></span> ${age === null ? "没有成交" : `${fmt.seconds(age)}前`} · 先到 ${fmt.int(c.delivered)} 笔</dd>`);
      }
    }
    const box = h.engineBox || {};
    const skew = num(box.clockSkewSeconds);
    return html`<p class="${h.status === "ok" ? "up" : "warn"}">${h.status === "ok" ? "一切正常" : `有问题：${P.label(h.error)}`}${h.nodeLabel ? ` · 节点 ${h.nodeLabel}` : ""}</p>
    <dl class="kv">
      <dt>引擎机</dt><dd>${box.reachable === false ? html`<span class="bad">连不上</span>` : box.mismatch ? html`<span class="bad">${box.mismatch}</span>` : html`<span class="up">已连接</span>`}${box.box ? ` · ${box.box}` : ""}${skew === null ? "" : ` · 时钟差 ${(skew * 1000).toFixed(0)} ms`}</dd>
      <dt>引擎机 CPU</dt><dd>${num(r.cpu?.percent) === null ? "--" : `${r.cpu.percent.toFixed(0)}%`} · ${fmt.int(r.cpu?.cores)} 核${num(r.cpu?.steal_percent) === null ? "" : ` · 被抢 ${r.cpu.steal_percent.toFixed(1)}%`}</dd>
      <dt>引擎机内存</dt><dd>${gb(r.memory?.used_bytes)} / ${gb(r.memory?.total_bytes)}${num(r.memory?.percent) === null ? "" : ` · ${r.memory.percent.toFixed(0)}%`}</dd>
      <dt>引擎机硬盘</dt><dd>${gb(r.disk?.used_bytes)} / ${gb(r.disk?.total_bytes)}${num(r.disk?.percent) === null ? "" : ` · ${r.disk.percent.toFixed(0)}%`}</dd>
      <dt>引擎进程</dt><dd>${s.engine?.running ? html`<span class="up">运行中</span>` : s.engine?.running === null ? html`<span class="bad">连不上引擎机（状态未知）</span>` : "没在运行"} · ${proc(s.engine?.process)}${s.engine?.running && s.engine?.runtimeStale ? html` · <span class="warn">运行快照过期</span>` : ""}</dd>
      <dt>账户读取</dt><dd>${s.accountBridge?.stale ? html`<span class="warn">过期</span>` : html`<span class="up">正常</span>`}${s.accountBridge?.error ? ` · ${P.label(s.accountBridge.error)}` : ""} · ${proc(s.accountBridge?.process)}</dd>
      <dt>统计计算</dt><dd>${s.projection?.state === "ready" && !s.projection?.stale ? html`<span class="up">已追上</span>`
        : s.projection?.state === "diverged" ? html`<span class="bad">运行记录副本和引擎机上的不一致，已停止复制，需要处理后才能再启动</span>`
        : html`<span class="warn">${PROJECTION_STATES[s.projection?.state] || s.projection?.state || "--"}</span>`} · ${proc(s.projection?.process)}</dd>
      ${lines.length ? lines : html`<dt>信号源</dt><dd class="muted">${feed.running === null ? "连不上引擎机" : "引擎没在运行"}</dd>`}
      <dt>转发监听</dt><dd>${feed.running === null ? html`<span class="bad">连不上引擎机</span>` : !feed.running ? html`<span class="muted">引擎没在运行</span>` : !feed.relayConfigured ? "本次运行没有开启" : !relay ? "没有数据" : relay.error ? html`<span class="bad">${relay.error}</span>` : relay.listening ? html`<span class="up">监听中</span> 端口 ${relay.port} · 接受 ${fmt.int(relay.accepted)} 条` : html`<span class="bad">没有监听</span>`}</dd>
    </dl>`;
  };
  // The engine writes notices and book gaps on its error channel
  // (kind=error): [tier, what it means] by code, or by code:reason. info is
  // routine, warning a gap that only matters if it keeps coming, error real.
  const EVENT_CODES = {
    account_recovery_started: ["info", "引擎启动或重连时对账：读余额、持仓、挂单，和本地比对"],
    startup_account_recovery_pending: ["info", "启动时账户还在读，读完再下单"],
    "market_feed_unhealthy:connected_waiting_book": ["info", "已连上盘口推送，等第一份完整盘口（几百毫秒）"],
    "market_feed_unhealthy:incomplete_book": ["warning", "盘口一边没有报价，这一刻不下单；快收盘时常见"],
    "market_feed_unhealthy:stale_book": ["warning", "盘口几秒没更新，这一刻不下单"],
    "market_feed_unhealthy:transport_disconnected": ["warning", "盘口推送断了，正在重连"],
    market_feed_unhealthy: ["warning", "盘口暂时不可用，这一刻不下单"],
    "market_snapshot_rejected:invalid_yes_quote": ["warning", "UP 一边盘口是空的或过期，这一刻不下单"],
    "market_snapshot_rejected:invalid_no_quote": ["warning", "DOWN 一边盘口是空的或过期，这一刻不下单"],
    "market_snapshot_rejected:book_unhealthy": ["warning", "盘口暂时不可用，这一刻不下单"],
    market_snapshot_rejected: ["warning", "这一刻的盘口不能用，等下一份"],
    market_feed_disconnected: ["warning", "盘口推送断了，正在重连"],
    order_abandoned: ["info", "对账确认这张单在交易所不存在，本地删掉"],
    settlement_reconciliation_pending: ["warning", "结算还在确认，稍后再试"],
    settlement_drain_timeout: ["error", "停止收尾时等结算超时（5 分钟），有场次没确认赎回"],
  };
  const TIERS = { info: "提示", warning: "注意", error: "错误" };
  const eventInfo = (item) => {
    const reason = String(item.message || "").startsWith(`${item.code}:`) ? String(item.message) : null;
    const known = (reason && EVENT_CODES[reason]) || EVENT_CODES[item.code];
    if (known) return { tier: known[0], text: known[1] };
    const tier = item.severity === "warning" || item.kind === "unresolved" ? "warning" : item.kind === "error" ? "error" : "info";
    return { tier, text: item.message && item.message !== item.code ? item.message : "" };
  };
  const renderEvents = (items, kind) => {
    const list = (items || []).filter((item) => !kind || item.kind === kind);
    if (!list.length) return html`<li class="empty">没有事件</li>`;
    return html`${list.map((item) => {
      const { tier, text } = eventInfo(item);
      const name = item.kind === "error" ? TIERS[tier] : item.kind || "--";
      return html`<li><time>${fmt.dateTime(item.time)}</time><span class="${tier}">${name}</span><span class="${tier}">${text}${item.code ? html` <small class="muted">${item.code}</small>` : ""}</span></li>`;
    })}`;
  };
  // The price source's backtested shrink (lead-signal sim-venues: Bybit 0.45,
  // composite 0.30 as the engine computes it, sim_keying.py): choosing a source moves the shrink to its value while it
  // still holds the other source's, only while the engine is stopped (it is
  // known to be): the shrink applies from the next round, the source only at
  // the next start (review N1). Returns the shrink to show and whether it moved.
  const shrinkForSource = (source, shrink, engineRunning) => {
    const comp = source === "composite";
    if (engineRunning !== false || Number(shrink) !== (comp ? 0.45 : 0.3)) return { shrink, moved: false };
    return { shrink: comp ? "0.30" : "0.45", moved: true };
  };
  window.PolySettings = Object.freeze({ buildConfig, draftPayload, save, inputsFrom, renderAccount, renderHealth, renderEvents, shrinkForSource, CONFIG_KEYS });

  const field = ([key, labelText, note, step, kind]) => html`<label class="field"><span>${labelText}</span><input type="number" step="${step}" data-field="${key}"${kind === "optional" ? html` placeholder="不限"` : ""}><small data-note="${key}">${note}</small></label>`;
  const group = (title, body, hint = "") => html`<div class="group"><h3>${title}${hint ? html`<small>${hint}</small>` : ""}</h3><div class="form">${body}</div></div>`;
  const toggle = ([key, name, note]) => html`<label class="switch"><input type="checkbox" data-field="${key}"><span><b>${name}</b><small>${note}</small></span></label>`;
  const root = P.mount("settings", "设置", "策略参数、账户（只读）和系统状态。", html`
    <section class="panel" data-config>
      <div class="panel-head"><h2>策略参数</h2><span class="panel-meta" data-revision></span></div>
      <div class="group"><h3>方案<small>下次启动生效；只显示所选方案用到的参数，其他参数照样保存原值</small></h3><div class="form">
        <label class="field"><span>用哪个方案</span><select data-field="scheme"><option value="signal">信号来了买一次（2bp 或成交流，拿到结算）</option><option value="live">持续定价（每 100 毫秒算价，能开仓、平仓、反手，一场多次）</option></select><small data-scheme-note></small></label></div></div>
      <div data-scheme-only="live">${group("持续定价", html`${LIVE.map(field)}
        <label class="field"><span>收缩系数</span><input type="number" step="0.01" data-live-shrink><small>和 v1 共用：公允价往平台中间价收多少；只用 Bybit 回测 0.45，三家合成回测 0.30</small></label>
        <label class="field"><span>价格来源</span><select data-field="livePrice"><option value="bybit">只用 Bybit</option><option value="composite">三家合约合成（Bybit、币安、OKX）</option></select><small data-live-price-note>下次启动生效；三家合成时一家 1.5 秒没成交就先不算它</small></label>`,
        "从下一场生效；限价加价、每场股数、卖价上限、起止秒、风控用下面的通用设置")}</div>
      <div data-scheme-only="signal"><div class="group"><h3>开关<small>打勾 = 真的这样交易；不打勾也照样记录，统计页「行情太乱就暂停（模拟）」能看结果</small></h3>
        <div class="switches">${SWITCHES.map(toggle)}</div></div>
      ${group("信号源", html`
        <label class="field"><span>用哪个信号下单</span><select data-field="signalSource"><option value="2bp">2bp（涨跌 2 个基点）</option><option value="flow">成交流（四路吃单量）</option></select><small data-source-note></small></label>
        ${FLOW_LIVE.map(field)}`, "下次启动生效；另一个信号源照样判、照样记，只是不下单")}
      ${group("定价方式", html`
        <label class="field"><span>怎么决定买不买、买哪边</span><select data-field="fairMode"><option value="off">现规则（开盘线、卖价范围、优势下限）</option><option value="v1">v1（收缩公允价，两边比优势）</option></select><small data-fair-note></small></label>
        ${V1.map(field)}`, "从下一场生效；v1 下开盘线范围、行情太乱就暂停、优势下限不起作用，改用 v1 自己的优势下限")}</div>
      ${group("信号", html`
        <div class="field"><span>信号交易所</span><div class="checks">${ALL_VENUES.map((venue) => html`<label><input type="checkbox" data-venue="${venue}"> ${VENUES[venue]}</label>`)}</div><small data-note="leadVenues">哪几家的合约成交算信号；至少一家</small></div>
        <div class="field"><span>东京转发</span><div class="checks"><label><input type="checkbox" data-field="tokyoRelay"> 开启</label></div><small>同时接东京转发的成交，谁先到用谁</small></div>
        <div class="field"><span>爱尔兰直连</span><div class="checks">${ALL_VENUES.map((venue) => html`<label><input type="checkbox" data-direct="${venue}"> ${VENUES[venue]}</label>`)}</div><small>不勾的只走东京转发（省 CPU）；东京转发关着时全部直连</small></div>
        ${SIGNAL.map(field)}`, "交易所和东京转发下次启动才生效")}
      ${group("什么时候买", html`${WHEN.map(field)}
        <label class="field"><span>开盘线</span><select data-field="openLine"><option value="tick">开盘那一笔</option><option value="mean60">开盘前 60 秒均价</option></select><small>开盘线范围从哪条线量</small></label>`)}
      ${group("怎么买", html`${HOW.map(field)}`, "每单都是限价单：能成交的立即成交，剩下的挂着，到时撤单")}
      ${group("风控", RISK.map(field))}
      <details><summary>高级</summary><div class="form" style="margin-top:10px">${ADVANCED.map(field)}</div></details>
      <div class="form-foot"><button class="btn primary" type="button" data-save>保存并发布</button><button class="btn" type="button" data-reset>恢复已发布的值</button><span class="feedback" data-save-feedback role="status"></span></div>
      <p class="note">保存后从下一场生效；信号源、信号交易所和东京转发下次启动才生效。</p>
    </section>
    <section class="panel"><div class="panel-head"><h2>账户（只读）</h2></div><div data-account></div></section>
    <section class="panel"><div class="panel-head"><h2>系统</h2></div><div data-health></div></section>
    <section class="panel">
      <div class="panel-head"><h2>运行日志</h2><span class="actions"><select class="plain" data-kind><option value="">全部类型</option></select></span></div>
      <ol class="log" data-events></ol>
    </section>
    <section class="panel"><div class="panel-head"><h2>清空统计数据</h2></div>
      <p class="note">删除运行记录、引擎状态和统计账本，保留结算记录和策略参数。引擎在跑时服务器会拒绝。删了回不来。</p>
      <div class="form-foot"><button class="btn danger" type="button" data-ledger-reset>清空统计数据</button><span class="feedback" data-reset-feedback role="status"></span></div>
    </section>`);
  if (!root) return;
  const $ = (selector) => root.querySelector(selector);
  const state = { config: null, dirty: false, events: [], status: null, snapshot: null, engineRunning: null };
  const read = () => {
    const inputs = {};
    for (const [key] of [...FIELDS, ...ADVANCED]) inputs[key] = $(`[data-field="${key}"]`).value;
    inputs.openLine = $('[data-field="openLine"]').value;
    inputs.signalSource = $('[data-field="signalSource"]').value;
    inputs.fairMode = $('[data-field="fairMode"]').value;
    inputs.livePrice = $('[data-field="livePrice"]').value;
    inputs.scheme = $('[data-field="scheme"]').value;
    // The live group's shrink box writes the shared v1Shrink when live is chosen.
    if (inputs.scheme === "live" && $("[data-live-shrink]")?.value !== undefined && $("[data-live-shrink]").value !== "") inputs.v1Shrink = $("[data-live-shrink]").value;
    inputs.tokyoRelay = $('[data-field="tokyoRelay"]').checked;
    inputs.regimePause = $('[data-field="regimePause"]').checked;
    inputs.retrySameDirNoBand = $('[data-field="retrySameDirNoBand"]').checked;
    inputs.leadVenues = ALL_VENUES.filter((venue) => $(`[data-venue="${venue}"]`).checked);
    inputs.directVenues = ALL_VENUES.filter((venue) => $(`[data-direct="${venue}"]`).checked);
    return inputs;
  };
  const fill = (config) => {
    const inputs = inputsFrom(config);
    for (const [key] of [...FIELDS, ...ADVANCED]) $(`[data-field="${key}"]`).value = inputs[key];
    $('[data-field="openLine"]').value = inputs.openLine;
    $('[data-field="signalSource"]').value = inputs.signalSource;
    $('[data-field="fairMode"]').value = inputs.fairMode;
    $('[data-field="scheme"]').value = inputs.scheme;
    $('[data-field="livePrice"]').value = inputs.livePrice;
    if ($("[data-live-shrink]")) $("[data-live-shrink]").value = inputs.v1Shrink;
    sourceNote(); fairNote(); schemeView();
    $('[data-field="tokyoRelay"]').checked = inputs.tokyoRelay;
    $('[data-field="regimePause"]').checked = inputs.regimePause;
    $('[data-field="retrySameDirNoBand"]').checked = inputs.retrySameDirNoBand;
    for (const venue of ALL_VENUES) $(`[data-venue="${venue}"]`).checked = inputs.leadVenues.includes(venue);
    for (const venue of ALL_VENUES) $(`[data-direct="${venue}"]`).checked = inputs.directVenues.includes(venue);
    state.dirty = false;
    showErrors({});
  };
  // The source note: red while flow is chosen (it trades real money).
  // The 2 bp rule's own fields: with flow chosen they only shape the 2 bp
  // signals that are recorded, so they are greyed (still saved as they are).
  const TWO_BP_ONLY = ["thresholdBp", "windowMs"];
  const TWO_BP_ONLY_NOTE = "信号源是成交流：这一项只影响 2bp 的记录，不影响下单";
  const flowChosen = () => $('[data-field="signalSource"]').value === "flow";
  const sourceNote = () => {
    const flow = flowChosen();
    const node = $("[data-source-note]");
    node.textContent = flow ? "成交流会用真钱下单，下次启动生效；要东京转发开着（四路 = Bybit、币安合约、OKX、币安现货）" : "2bp 下单";
    node.classList.toggle("bad", flow);
    for (const key of TWO_BP_ONLY) {
      $(`[data-field="${key}"]`).disabled = flow;
      $(`[data-note="${key}"]`).textContent = flow ? TWO_BP_ONLY_NOTE : NOTES[key];
    }
  };
  $('[data-field="signalSource"]').addEventListener("change", sourceNote);
  // The fair mode note: red while v1 is chosen (it decides real orders).
  const fairNote = () => {
    const v1 = $('[data-field="fairMode"]').value === "v1";
    const node = $("[data-fair-note]");
    node.textContent = v1 ? "v1 会用真钱下单：现价比开盘前 60 秒均价，算出公允价往平台中间价收缩，哪边优势够大买哪边（第一版只买和信号同向的）；最后 60 秒不买" : "现规则";
    node.classList.toggle("bad", v1);
  };
  $('[data-field="fairMode"]').addEventListener("change", fairNote);
  const SIGNAL_ONLY_FIELDS = ["openBandBp", "minEdge", "regimePauseVolBp", "openLine", "minAsk", "restAfterMissSec", "retryMax",
    "thresholdBp", "windowMs"];
  // The scheme: only its own groups show (the others keep their values); red while live.
  const schemeView = () => {
    const scheme = $('[data-field="scheme"]').value;
    for (const node of root.querySelectorAll("[data-scheme-only]")) node.hidden = node.dataset.schemeOnly !== scheme;
    // Fields of shared groups that only the signal scheme reads.
    for (const key of SIGNAL_ONLY_FIELDS) $(`[data-field="${key}"]`)?.closest?.(".field")?.toggleAttribute?.("hidden", scheme === "live");
    const note = $("[data-scheme-note]");
    note.textContent = scheme === "live" ? "持续定价会用真钱下单，下次启动生效；平仓用买对面（不卖出），单子都是立即成交、剩下的撤" : "现在的方案";
    note.classList.toggle("bad", scheme === "live");
  };
  $('[data-field="scheme"]').addEventListener("change", schemeView);
  $('[data-field="livePrice"]')?.addEventListener?.("change", () => {
    const box = $("[data-live-shrink]");
    if (!box) return;
    box.value = shrinkForSource($('[data-field="livePrice"]').value, box.value, state.engineRunning).shrink;
    const note = $("[data-live-price-note]");
    if (note) note.textContent = state.engineRunning !== false
      ? "引擎在运行（或状态未知）：价格来源下次启动才换，收缩系数没有自动改（Bybit 用 0.45，三家合成用 0.30，收缩系数下一场就生效）"
      : "下次启动生效；三家合成时一家 1.5 秒没成交就先不算它";
  });
  const NOTES = Object.fromEntries([...FIELDS, ...ADVANCED].map(([key, , note]) => [key, note]));
  NOTES.leadVenues = "哪几家的合约成交算信号；至少一家";
  const showErrors = (errors) => {
    for (const [key, note] of Object.entries(NOTES)) {
      const node = $(`[data-note="${key}"]`);
      if (!node) continue;
      node.textContent = errors[key] || (TWO_BP_ONLY.includes(key) && flowChosen() ? TWO_BP_ONLY_NOTE : note);
      node.classList.toggle("bad", Boolean(errors[key]));
      $(`[data-field="${key}"]`)?.classList.toggle("invalid", Boolean(errors[key]));
    }
  };
  const saveFeedback = (text, bad = false) => { const node = $("[data-save-feedback]"); node.textContent = text; node.classList.toggle("bad", bad); };
  const showRevision = () => {
    const c = state.config;
    $("[data-revision]").textContent = c ? `已发布 r${c.savedRevision || 0}${c.savedAt ? ` · ${fmt.dateTime(c.savedAt)}` : ""}${c.activeRevision ? ` · 当前场用 r${c.activeRevision}` : ""}${c.savedRevision ? "" : " · 还没发布过，启动前要先保存"}` : "";
  };
  // Any input of the strategy panel (the switches sit outside .form) marks it edited.
  const edited = (event) => { if (event.target.closest?.("[data-config]")) { state.dirty = true; showErrors(buildConfig(read(), state.config?.config).errors); } };
  root.addEventListener("input", edited);
  root.addEventListener("change", edited);
  $("[data-reset]").addEventListener("click", () => { if (state.config) fill(state.config.config); saveFeedback(""); });
  $("[data-save]").addEventListener("click", async () => {
    if (!state.config) { saveFeedback("还没读到已发布的参数", true); return; }
    const { config, errors } = buildConfig(read(), state.config.config);
    showErrors(errors);
    if (Object.keys(errors).length) { saveFeedback("有参数不对，看红字", true); return; }
    $("[data-save]").disabled = true;
    try {
      const revision = await save(config, state.config.savedRevision);
      saveFeedback(`已发布 r${revision}。从下一场生效；信号交易所和东京转发下次启动才生效。`);
      state.config = await P.api.strategyConfig();
      fill(state.config.config);
      showRevision();
    } catch (error) {
      saveFeedback(error.status === 409 ? "参数在别处被改过，已重新读取，请再检查一遍" : `保存失败：${error.message}`, true);
      if (error.status === 409) { state.config = await P.api.strategyConfig().catch(() => state.config); fill(state.config.config); showRevision(); }
    } finally { $("[data-save]").disabled = false; }
  });
  $("[data-kind]").addEventListener("change", () => P.put($("[data-events]"), renderEvents(state.events, $("[data-kind]").value)));
  $("[data-ledger-reset]").addEventListener("click", async () => {
    const node = $("[data-reset-feedback]");
    if (!window.confirm("确认清空统计数据？\n\n会删除运行记录、引擎状态和统计账本（保留结算记录和策略参数），删了回不来。引擎必须已停止。")) return;
    try {
      await P.api.ledgerReset();
      node.textContent = "已清空";
      node.classList.remove("bad");
    } catch (error) { node.textContent = `没有清空：${error.message}`; node.classList.add("bad"); }
  });

  P.every(10000, async () => {
    try {
      const config = await P.api.strategyConfig();
      const changed = config.savedRevision !== state.config?.savedRevision;
      state.config = config;
      if (changed && !state.dirty) fill(config.config);
      if (changed && state.dirty) saveFeedback(`服务器上已发布 r${config.savedRevision}，你改的还没保存`, true);
      showRevision();
    } catch (error) { saveFeedback(`读取参数失败：${error.message}`, true); }
  });
  P.every(10000, async () => {
    const [status, snapshot] = await Promise.all([P.api.accountStatus().catch(() => state.status), P.api.accountSnapshot().catch(() => state.snapshot)]);
    state.status = status;
    state.snapshot = snapshot;
    P.put($("[data-account]"), renderAccount(status, snapshot));
  });
  P.every(5000, async () => {
    try {
      const h = await P.api.diagnostics();
      state.engineRunning = h?.services?.engine?.running ?? null;
      P.put($("[data-health]"), renderHealth(h));
    } catch (error) { state.engineRunning = null; P.put($("[data-health]"), html`<p class="error-line">读取失败：${error.message}</p>`); }
  });
  P.every(5000, async () => {
    const data = await P.api.events(200);
    state.events = Array.isArray(data.items) ? data.items : [];
    const select = $("[data-kind]");
    const kinds = [...new Set(state.events.map((item) => item.kind).filter(Boolean))].sort();
    const current = select.value;
    P.put(select, html`<option value="">全部类型</option>${kinds.map((kind) => html`<option value="${kind}">${kind}</option>`)}`);
    select.value = kinds.includes(current) ? current : "";
    P.put($("[data-events]"), data.available === false ? html`<li class="empty">${P.label(data.error) || "没有运行记录"}</li>` : renderEvents(state.events, select.value));
  });
})();
