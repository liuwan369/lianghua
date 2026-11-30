"use strict";
// 设置: strategy parameters (draft -> activate), the account (read only) and
// the system (health, run log, clearing the statistics).
(() => {
  const P = window.PolyPreview;
  const { html, fmt, num, VENUES, LINES } = P;
  const ALL_VENUES = ["bybit", "binance", "okx"];
  // The form follows the chain a round goes through (user 2026-11-30): where
  // the signal comes from, the checks in the order decide() runs them, how it
  // buys, what happens after a miss, holding, and the day's risk. Each setting
  // says what it does (管什么), what a signal that fails it gets (不满足), and
  // the data it rests on (依据).
  // A number: [key, label, step, kind, what, ifNot, why]; kind: number | optional (empty = 不限) | int.
  // A switch: [key, label, null, "switch", what, ifNot, why].
  const STEPS = [
    { id: "signal", title: "① 收信号", lead: "从哪几家交易所的合约成交里找信号，涨跌多快算一个信号。", items: [
      ["thresholdBp", "信号阈值（bp）", "0.1", "number", "成交价在窗口内涨或跌这么多 bp，算一个涨或跌的信号", "不算信号，什么都不做", "实盘 2 bp；1.8、1.5 bp 观察过，没有更好"],
      ["windowMs", "信号窗口（毫秒）", "10", "number", "多长时间内涨跌到阈值才算", "不算信号", "实盘 250 毫秒"],
    ] },
    { id: "gates", title: "② 要不要买这个信号", lead: "按引擎检查的顺序排。任何一条不过：跳过这个信号，等本场下一个，不算用掉本场的机会。", items: [
      ["fromSec", "开盘后起始秒", "1", "number", "开盘后第几秒开始接信号", "太早的信号跳过", "回放：开盘后 5~15 秒下的单每股 −0.066；15 秒和 30 秒持平，实盘用 30"],
      ["toSec", "开盘后截止秒", "1", "number", "第几秒以后不再下单（≤ 300）", "太晚的信号跳过", "实盘 265：最后半分钟盘口薄、几乎买不到"],
      ["openBandBp", "开盘线范围 ±bp", "0.5", "number", "信号时价格离开盘线超过这么多就不买；0 = 不限", "跳过，等下一个信号", "离线太远结果基本已定、票也贵；实盘 ±4 比 ±5 多赚 84（t 2.2）"],
      ["maxQuoteAgeSeconds", "盘口最大年龄（秒）", "0.1", "number", "盘口比这个旧就不下单", "跳过，等新盘口", "实盘 2 秒"],
      ["maxQuoteSkewSeconds", "两边盘口时间差（秒）", "0.1", "number", "UP/DOWN 两边盘口时间相差超过这个就不下单", "跳过，等新盘口", "实盘 1.5 秒"],
      ["maxAsk", "卖价上限", "0.01", "number", "信号那一边的卖价高于这个就不买", "跳过，等下一个信号", "卖价越高赚得越少；实盘 0.65 以上那档是亏的（t −2.2）"],
      ["regimePause", "行情太乱就暂停", null, "switch", "信号前 5 分钟信号数 > 12 或每秒波动 > 0.89 bp 就不买；刚启动不满 5 分钟算不出时也不买", "跳过，等不乱的信号", "实盘复查被挡下的单每场约 +0.04，基本打平"],
      ["minEdge", "优势下限", "0.01", "optional", "优势 = 公允价 − 限价 − 手续费；低于这个数就不买；刚启动算不出优势也不买；空 = 不限", "跳过，等下一个信号", "11-26~30 同条件：优势 < −0.02 的单每股 −0.031，两半都负；建议 −0.02"],
    ] },
    { id: "buy", title: "③ 怎么买", lead: "每一单都是限价单：能成交的立即成交（收手续费），剩下的挂着（不收手续费），到时撤掉。", items: [
      ["shares", "每场股数", "1", "number", "每一单买多少股；按优势定股数开着时是中间那档", "--", "实盘 10"],
      ["edgeSizing", "按优势定股数", null, "switch", "优势 ≥ 0.07 买 15 股，< −0.04 买 5 股，其余按每场股数", "关着：都按每场股数", "29 天回测 +182（t 1.96）；实盘还没有定论"],
      ["limitPremium", "限价加价", "0.01", "number", "限价 = 信号时卖价 + 这个数", "--", "实盘 0.04；0.08 时实盘每单少赚 0.19"],
      ["restAfterMissSec", "挂单秒数", "1", "number", "没立即成交的部分挂多少秒后撤；大于 0、不超过 30", "--", "实盘 4~5 秒；挂越久，买到的越差"],
    ] },
    { id: "miss", title: "④ 没买到怎么办", lead: "一单一股没买到、已撤、交易所确认这场的单都结束了，才会考虑再试。", items: [
      ["retryMax", "没买到后再试：最多几次", "1", "int", "同一场再来合格信号（不限方向，②③ 的规则全部照用）就再买一次，买到就停；0 = 不再试，最多 3", "被规则挡掉的信号不算用掉次数", "回放：第 2 单胜率 61%、每股 +0.213；第 3 单只有 16 次、每股 −0.104；建议 1"],
      ["retrySameDirNoBand", "再试时同方向不看开盘线", null, "switch", "只对再试的单：和第一单同方向时，超出开盘线范围也买（卖价上限等其他规则照用）", "关着：再试也要在开盘线范围内", "回放只有 23 单（胜率 77%），样本太少，建议先关着"],
    ] },
    { id: "hold", title: "⑤ 持有到结算", lead: "买到就拿到结算，由引擎自动赎回。一场只持有一边：任何一单买到了，这场就不再买。这里没有可设的项。", items: [] },
    { id: "risk", title: "⑥ 全天风控", lead: "贯穿全程，和上面的规则一起生效。", items: [
      ["dailyLossUsd", "每日亏损上限 $", "1", "optional", "北京时间当天亏到这个数就不下新单；空 = 不限", "停止下新单，持仓照常结算", "实盘 40~60"],
      ["ratchetStepUsd", "盈利保护：每赚 $", "1", "optional", "当天最高盈利每到这个数的整数倍，就把止损线抬高一次；两个都填才生效，空 = 不用", "--", "回放 20/10 比只用每日上限多 +16.7"],
      ["ratchetLiftUsd", "盈利保护：止损线抬高 $", "1", "optional", "每满一档把止损线抬这么多；止损线只升不降，第二天归零", "跌到止损线就停止下新单", "要小于每赚的数"],
      ["roundBudgetUsd", "单场预算 $", "1", "optional", "一场最多花多少（含再试）；15 股最多 13.2；空 = 不限", "这一单不下", "按优势定股数开着时至少 14"],
      ["totalBudgetUsd", "总预算 $", "1", "optional", "本次运行最多占用多少；空 = 不限", "这一单不下", "--"],
      ["maxRounds", "每次运行场数", "1", "int", "跑满这么多场自动停；0 = 一直跑", "到数就停", "--"],
    ] },
  ];
  // The tables buildConfig and the form readers use: [key, label, note, step, kind].
  const NUMBERS = STEPS.flatMap((step) => step.items).filter((item) => item[3] !== "switch");
  const FIELDS = NUMBERS.filter(([key]) => key !== "maxQuoteAgeSeconds" && key !== "maxQuoteSkewSeconds")
    .map(([key, label, step, kind, what]) => [key, label, what, step, kind]);
  const ADVANCED = NUMBERS.filter(([key]) => key === "maxQuoteAgeSeconds" || key === "maxQuoteSkewSeconds")
    .map(([key, label, step, kind, what]) => [key, label, what, step, kind]);
  const SWITCHES = STEPS.flatMap((step) => step.items).filter((item) => item[3] === "switch")
    .map(([key, label, , , what]) => [key, label, what]);
  // The config is exactly these keys (scripts/dashboard/strategy_config.py default_config).
  const CONFIG_KEYS = ["assetId", "shares", "thresholdBp", "windowMs", "limitPremium", "fromSec", "toSec", "maxAsk", "leadVenues",
    "tokyoRelay", "directVenues", "openBandBp", "openLine", "restAfterMissSec", "regimePause", "edgeSizing", "minEdge", "retryMax", "retrySameDirNoBand", "maxQuoteAgeSeconds", "maxQuoteSkewSeconds", "roundBudgetUsd", "totalBudgetUsd",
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
    check("maxRounds", (v) => Number.isInteger(v) && v >= 0 && v <= 10000, "0–10000 的整数");
    check("restAfterMissSec", (v) => v > 0 && v <= 30, "大于 0、不超过 30 秒");
    check("retryMax", (v) => Number.isInteger(v) && v >= 0 && v <= 3, "0–3 的整数");
    const venues = ALL_VENUES.filter((venue) => (inputs.leadVenues || []).includes(venue));
    if (!venues.length) errors.leadVenues = "至少选一家交易所";
    config.leadVenues = venues;
    config.tokyoRelay = inputs.tokyoRelay === true;
    config.directVenues = ALL_VENUES.filter((venue) => (inputs.directVenues || []).includes(venue));
    config.openLine = inputs.openLine === "mean60" ? "mean60" : "tick";
    config.regimePause = inputs.regimePause === true;
    config.edgeSizing = inputs.edgeSizing === true;
    config.retrySameDirNoBand = inputs.retrySameDirNoBand === true;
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
    inputs.edgeSizing = config?.edgeSizing === true;
    inputs.retrySameDirNoBand = config?.retrySameDirNoBand === true;
    // An older config has no retryMax: retries off.
    if (inputs.retryMax === "") inputs.retryMax = "0";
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
      <dt>引擎进程</dt><dd>${s.engine?.running ? html`<span class="up">运行中</span>` : "没在运行"} · ${proc(s.engine?.process)}${s.engine?.running && s.engine?.runtimeStale ? html` · <span class="warn">运行快照过期</span>` : ""}</dd>
      <dt>账户读取</dt><dd>${s.accountBridge?.stale ? html`<span class="warn">过期</span>` : html`<span class="up">正常</span>`}${s.accountBridge?.error ? ` · ${P.label(s.accountBridge.error)}` : ""} · ${proc(s.accountBridge?.process)}</dd>
      <dt>统计计算</dt><dd>${s.projection?.state === "ready" && !s.projection?.stale ? html`<span class="up">已追上</span>` : html`<span class="warn">${s.projection?.state || "--"}</span>`} · ${proc(s.projection?.process)}</dd>
      ${lines.length ? lines : html`<dt>信号源</dt><dd class="muted">引擎没在运行</dd>`}
      <dt>转发监听</dt><dd>${!feed.running ? html`<span class="muted">引擎没在运行</span>` : !feed.relayConfigured ? "本次运行没有开启" : !relay ? "没有数据" : relay.error ? html`<span class="bad">${relay.error}</span>` : relay.listening ? html`<span class="up">监听中</span> 端口 ${relay.port} · 接受 ${fmt.int(relay.accepted)} 条` : html`<span class="bad">没有监听</span>`}</dd>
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
  window.PolySettings = Object.freeze({ buildConfig, draftPayload, save, inputsFrom, renderAccount, renderHealth, renderEvents, CONFIG_KEYS });

  // One setting: its input, then 管什么 / 不满足 / 依据. data-note keeps the
  // first line, where a validation error replaces it.
  const explain = (what, ifNot, why, key) => html`<dl class="why">
    <dt>管什么</dt><dd${key ? html` data-note="${key}"` : ""}>${what}</dd>
    ${ifNot && ifNot !== "--" ? html`<dt>不满足</dt><dd>${ifNot}</dd>` : ""}
    ${why && why !== "--" ? html`<dt>依据</dt><dd>${why}</dd>` : ""}</dl>`;
  const setting = ([key, labelText, step, kind, what, ifNot, why]) => kind === "switch"
    ? html`<div class="setting"><label class="switch"><input type="checkbox" data-field="${key}"><span><b>${labelText}</b></span></label>${explain(what, ifNot, why)}</div>`
    : html`<div class="setting"><label class="field"><span>${labelText}</span><input type="number" step="${step}" data-field="${key}"${kind === "optional" ? html` placeholder="不限"` : ""}></label>${explain(what, ifNot, why, key)}</div>`;
  // The signal step also holds the venue choices and the open line sits with the band.
  const signalExtras = html`
    <div class="setting"><div class="field"><span>信号交易所</span><div class="checks">${ALL_VENUES.map((venue) => html`<label><input type="checkbox" data-venue="${venue}"> ${VENUES[venue]}</label>`)}</div></div>
      ${explain("哪几家的合约成交算信号；至少一家", "", "下次启动才生效", "leadVenues")}</div>
    <div class="setting"><div class="field"><span>东京转发</span><div class="checks"><label><input type="checkbox" data-field="tokyoRelay"> 开启</label></div></div>
      ${explain("同时接东京转发的成交，谁先到用谁", "", "下次启动才生效")}</div>
    <div class="setting"><div class="field"><span>爱尔兰直连</span><div class="checks">${ALL_VENUES.map((venue) => html`<label><input type="checkbox" data-direct="${venue}"> ${VENUES[venue]}</label>`)}</div></div>
      ${explain("不勾的只走东京转发（省 CPU）；东京转发关着时全部直连", "", "下次启动才生效")}</div>`;
  const openLine = html`<div class="setting"><label class="field"><span>开盘线</span><select data-field="openLine"><option value="tick">开盘那一笔</option><option value="mean60">开盘前 60 秒均价</option></select></label>
    ${explain("开盘线范围从哪条线量", "", "开盘前 60 秒均价和官方目标价同一个窗口，21 天回测更好")}</div>`;
  const stepBody = (step) => step.items.flatMap((item) => item[0] === "openBandBp" ? [setting(item), openLine] : [setting(item)]);
  const stepMap = html`<ol class="steps">${STEPS.map((step) => html`<li><a href="#step-${step.id}">${step.title}</a></li>`)}</ol>`;
  const stepSection = (step) => html`<div class="group step" id="step-${step.id}"><h3>${step.title}<small>${step.lead}</small></h3>
    ${step.items.length || step.id === "signal" ? html`<div class="settings">${step.id === "signal" ? signalExtras : ""}${stepBody(step)}</div>` : ""}</div>`;
  const root = P.mount("settings", "设置", "策略参数、账户（只读）和系统状态。", html`
    <section class="panel" data-config>
      <div class="panel-head"><h2>策略参数</h2><span class="panel-meta" data-revision></span></div>
      <p class="note">按一场里发生的顺序排：从收到信号，到决定买不买、怎么买、没买到怎么办，再到全天风控。</p>
      ${stepMap}
      ${STEPS.map(stepSection)}
      <div class="form-foot"><button class="btn primary" type="button" data-save>保存并发布</button><button class="btn" type="button" data-reset>恢复已发布的值</button><span class="feedback" data-save-feedback role="status"></span></div>
      <p class="note">保存后从下一场生效；信号交易所和东京转发下次启动才生效。</p>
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
  const state = { config: null, dirty: false, events: [], status: null, snapshot: null };
  const read = () => {
    const inputs = {};
    for (const [key] of [...FIELDS, ...ADVANCED]) inputs[key] = $(`[data-field="${key}"]`).value;
    inputs.openLine = $('[data-field="openLine"]').value;
    inputs.tokyoRelay = $('[data-field="tokyoRelay"]').checked;
    inputs.regimePause = $('[data-field="regimePause"]').checked;
    inputs.edgeSizing = $('[data-field="edgeSizing"]').checked;
    inputs.retrySameDirNoBand = $('[data-field="retrySameDirNoBand"]').checked;
    inputs.leadVenues = ALL_VENUES.filter((venue) => $(`[data-venue="${venue}"]`).checked);
    inputs.directVenues = ALL_VENUES.filter((venue) => $(`[data-direct="${venue}"]`).checked);
    return inputs;
  };
  const fill = (config) => {
    const inputs = inputsFrom(config);
    for (const [key] of [...FIELDS, ...ADVANCED]) $(`[data-field="${key}"]`).value = inputs[key];
    $('[data-field="openLine"]').value = inputs.openLine;
    $('[data-field="tokyoRelay"]').checked = inputs.tokyoRelay;
    $('[data-field="regimePause"]').checked = inputs.regimePause;
    $('[data-field="edgeSizing"]').checked = inputs.edgeSizing;
    $('[data-field="retrySameDirNoBand"]').checked = inputs.retrySameDirNoBand;
    for (const venue of ALL_VENUES) $(`[data-venue="${venue}"]`).checked = inputs.leadVenues.includes(venue);
    for (const venue of ALL_VENUES) $(`[data-direct="${venue}"]`).checked = inputs.directVenues.includes(venue);
    state.dirty = false;
    showErrors({});
  };
  const NOTES = Object.fromEntries([...FIELDS, ...ADVANCED].map(([key, , note]) => [key, note]));
  NOTES.leadVenues = "哪几家的合约成交算信号；至少一家";
  const showErrors = (errors) => {
    for (const [key, note] of Object.entries(NOTES)) {
      const node = $(`[data-note="${key}"]`);
      if (!node) continue;
      node.textContent = errors[key] || note;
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
    try { P.put($("[data-health]"), renderHealth(await P.api.diagnostics())); } catch (error) { P.put($("[data-health]"), html`<p class="error-line">读取失败：${error.message}</p>`); }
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
