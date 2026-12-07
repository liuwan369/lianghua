# 接口

两套 HTTP 接口：控制台（浏览器经 nginx 访问）和交易机代理（控制台经隧道访问）。

## 控制台

`scripts/system-dashboard-server.py`，pm-ire 上每个账户一个进程，只监听本机：账户 1 / 2 / 3 是 `127.0.0.1:18766` / `18776` / `18786`。外部经 nginx（`config/pm-console-nginx.conf`）的 `/acct/<id>/` 访问，nginx 去掉前缀；裸路径 `/api/`、`/console/` 是账户 1。路由在 `make_handler` 的 `_get` / `do_POST`。引擎进程、账户和策略参数在交易机的代理上（见下文「交易机代理接口」），控制台每秒缓存它的 `/state`，写操作转给它。引擎机连不上时写操作返回 503，`processRunning` 为 null（不是停了）。

### 通用

- `/api/*`（除 `/api/account/status`）的 JSON 响应都带 `schemaVersion`、`source`、`asOf`（Unix 秒）、`stale`、`error`。
- 数据暂不可用时返回 200 + `available=false`、`stale=true`，不返回零值。查询参数非法 400，记录不存在 404，数据源异常 503。
- 场次、成交、结算、事件、统计、领先单接口的上一次成功响应会被缓存；之后出 5xx 时返回缓存并标 `stale=true`。`/api/stats/lead`、`/api/orders/lead` 另按账本的 `data_version`、官方结果的版本和日期范围的起点缓存，账本没写、没过零点就不重算。
- 身份字段：`marketId` 是 conditionId，`roundId` 是五分钟起点的 Unix 秒字符串，`assetId` 只有 `btc`。
- `range`：`run` 当前（或最后一次）运行；`today` / `7d` / `month` 按北京时间 00:00 切天（`7d` 是今天和前六天）；`all` 全部。`today/7d/month/all` 覆盖该账户的所有运行。

### 鉴权

- 登录只有一道：nginx 对整个站点做 HTTPS + Basic Auth（`/etc/nginx/pm-console.htpasswd`），转发时覆盖 `X-PM-Authenticated: $remote_user` 和 `X-Forwarded-Proto: $scheme`。没有控制密码，也没有会话 cookie。
- GET 没有应用层鉴权（依赖 nginx）。
- 写操作（`POST /api/runtime/commands`、`/api/strategy/drafts`、`/api/strategy/activate`、`/api/ledger/reset`）在 nginx 限速每秒 1 次（突发 5），读每秒 10 次。全部要满足：`Content-Type: application/json`（否则 415）；`Origin` 存在、是 `https` 且 host 等于 `Host`（否则 403）；服务器 `PM_TRUST_ACCOUNT_PROXY=1` 且带 `X-PM-Authenticated`、`X-Forwarded-Proto: https`（否则 401）。本机直连没有这些头，写操作一律拒绝；测试自己带上这些头。
- 账户在控制台只读：账户文件（`PM_ACCOUNT_PROFILE`，默认 `/root/.config/pm-system/account.json`，权限 600）由运维在交易机上写，只有代理读它给引擎和账户读取器用，控制台不读。
- 启动还要满足业务条件：UUID `requestId`、当前已保存的配置版本、服务器 `PM_TRADING_LIVE_UNLOCK=1`、15 分钟内的账户检查通过（后台每 10 分钟刷新一次）。

### GET

| 路径 | 用途与主要字段 |
|---|---|
| `/` | 302 到 `/console/` |
| `/console/*` 静态文件（`frontend/console/`） | HTML 不缓存并注入 `window.__POLY_PREVIEW_CONFIG__`；JS/CSS 用 ETag 协商 |
| `/api/stream?p=<GET 路径>&p=…` | SSE 推送，见下文 |
| `/api/runtime/status` | 引擎状态，见下文 |
| `/api/runtime/book` | 正在跑的引擎当前场次的盘口，见下文；没有引擎时 `{running:false, available:false}`，连不上引擎机时 `running` 为 null |
| `/api/strategy/config` | 见下文 |
| `/api/account/status` | 账户就绪情况，不含任何秘密：`wallet`、`account_check_state`（ready/stale/unknown）、`account_check_ready`、`last_check`（最近一次检查报告：余额、授权、签名人是否匹配等）、`last_check_at`、`last_check_error`、`server_live_enabled`、`execution_credentials_ready`、`live_start_ready`、`settlement_credentials_ready`、各凭据 `*_configured` 布尔、`node_label` |
| `/api/account/snapshot` | 余额 `collateral`、占用 `occupancy`、持仓 `positions`（含可赎回 `redeemable`）、挂单 `open_orders`；每段 `{available, complete, items}`；不含成交史、链上活动、平仓记录 |
| `/api/diagnostics/health` | 见下文 |
| `/api/accounts` | 见下文 |
| `/api/stats/lead?range=run\|today\|7d\|all` | 领先策略统计，见下文 |
| `/api/orders/lead?range=&limit=200&before=` | 领先单列表，见下文 |
| `/api/stats/flow?days=&fromSec=&toSec=&openBandBp=&minAsk=&maxAsk=&limitPremium=&minEdge=&regimePause=1` | 信号源对比（成交流各组和 2bp），见下文 |
| `/api/metrics/summary?range=run\|today\|month\|all&runId=&assetId=&marketId=&roundId=` | 统计：`fill_count`、`order_count`、`fill_notional`、`fees`、`settled_pnl`/`pnl`、`settled_wins`/`settled_losses`、`win_rate`、`unsettled_cost`、`unsettled_rounds`、`exposed_pnl`、`pending_settlements`、`pnl_source`、`pnl_source_error`、`pnl_source_as_of` |
| `/api/rounds?runId=&roundId=&beforeRoundId=&limit=` | 按场次聚合：投入、份额、手续费、均价、`status`、`settled`、`pnl`、`pnlSource`；官方已结算的场次 `status="已结算"` |
| `/api/rounds/{roundId}/orders?marketId=&limit=&offset=` | 该场订单 `orders[]`（含 `fills`）、`total` |
| `/api/rounds/{roundId}/position?marketId=` | 该场持仓：`yesShares/noShares/averagePrice/occupiedUsd/outcomePnl`；`attempt`（本场那一笔，没下单时 null）：`direction/price`（限价）`/askAtSignal/shares/filledShares/status/moveBp/signalPrice/refPrice/venue/line/signalAt`；`reason`、`roundStatus`、`config`、`latest`（`upAsk/downAsk/twoSided/freshOnArrival/staleReason`）。运行快照已无此场时 `source="fills"` 由成交回落 |
| `/api/events?runId=&cursor=&limit=` | 事件分页 `items[]`、`cursor`。信号（`lead_signal`）和领先单（`lead_order`）不在这里 |
| `/api/fills?…` | 成交事件分页（同一成交可能有多条修订） |
| `/api/settlements?…` | 每场最新结算；`pnl` 取官方结果、`pnlSource`；`winning_token_id`、`winning_side`（`Up`/`Down`） |

#### `/api/runtime/status`

`status`/`state`（starting/running/paused/stopped/failed；连不上引擎机时 `unknown`）、`serviceState`（多一个 `unknown`：连不上引擎机）、`commandStatus`（executing/confirmed/failed）、`processRunning`（null = 连不上引擎机或接错了机器，不是停了）、`remoteOrdersState`、`stopResult`（`{confirmed, process_stopped, remote_orders_state, reason, message}` 或 null）、`runId`、`strategyId`（`binance-lead`）、`assetId`（`btc`）、`configRevision`、`startedAt`、`paused`、`risk`、`funds`（`availableUsd/occupiedUsd/reservedUsd/positionCostUsd/...`，未知为 null）、`currentRound`（策略当前场：`marketId/roundId/startsAt/endsAt/status/reason/attempted/stages（第一单和再试，最多 4 张）/latest/config/upShares/downShares/netIfUpUsd/netIfDownUsd`）、`markets`（引擎正在看的场：`marketId/roundId/name/startsAt/endsAt/instruments`）、`projection`。

领先行情：`leadFeedHealthy`（某个交易所某条线路 10 s 内有当前成交，null=未知）、`leadVenues`（引擎启动时的交易所，如 `["bybit","binance","okx"]`）、`leadRelay`（是否接东京中继）、`leadDirect`（开了爱尔兰直连的交易所；null = 旧引擎，按全部直连）、`leadLines`（`{venues: {<venue>: {direct|tokyo: {frames, trades, delivered, lastAt, leadSumMs, leadCount, leadMeanMs}}}, relay: {listening, port, error, messages, accepted, badSource, badFormat, badMac, tcpClients}}`）、`leadSignals[]`（最近 20 个信号，最新在前：`trade_id/venue/line/direction/move_bp/received_at/market_id/round_id/outcome`（`order_submitted`/`skipped`/`no_round`/`stopping`）（只记录运行多一个 `would_order`：过了全部规则但没下单）`/reason/limit_price/ask_at_signal/order_shares/would_order_nth/edge/run_mode/signal_source/net_btc`；`venue` 可以是 `binance-spot`，只有成交流信号会）。`signalSource`（2026-12-07：这次运行下单用的信号源 `2bp`/`flow`，启动时定；旧引擎 null）。`recordOnly`（这个运行是不是只记录、不下单；不在运行时 null）、`recordOnlyMismatch`（引擎记录的运行方式和启动时选的不一致，页面红字提示先停机）。

#### `/api/runtime/book`

取自引擎每 2 s 一行的 `platform_status`（只带当前场的配对快照，每边 5 档），推送和页面每 1 s 刷新，所以盘口最多比交易所晚约 3 s。

```
{running, available, stale, error,            // error: runtime_snapshot_pending / no_current_round / book_snapshot_unavailable / book_snapshot_stale
 marketId, roundId, name, startsAt, endsAt,
 sequence, sourceAt, expiresAt, runtimeAt, ageMs,
 up:   {tokenId, bid, ask, bidSize, askSize, bids: [[价, 量]×≤5], asks: [[价, 量]×≤5], sourceAt, expiresAt, depthSourceAt, depthExpiresAt},
 down: {同上},
 twoSided,                                    // 两边都有卖价
 strategyView: {upAsk, downAsk, twoSided, freshOnArrival, staleReason} | null,   // 策略最后一帧看到的
 projection: {state, stale, age_seconds}}
```

`stale=true`：没有快照、快照过期或运行快照过期。

#### `/api/strategy/config`

`strategyId="binance-lead"`、已发布配置 `config`、`savedRevision`、`savedAt`、`draft`、`activeRevision`、`nextRoundRevision`、`activationScope="future_uncreated_round"`。`config` 字段恰好是：`assetId`（只能 `btc`）、`shares`、`thresholdBp`、`windowMs`、`limitPremium`、`fromSec`、`toSec`、`maxAsk`、`minAsk`（null = 不限，或 (0, `maxAsk`) 的数；信号那边卖价低于它就不下、等下一个信号）、`leadVenues`（`bybit/binance/okx` 中不重复的至少一个）、`tokyoRelay`（布尔）、`directVenues`（开爱尔兰直连的交易所，`leadVenues` 同样的取值、可以为空 = 只走东京；旧配置补成三家）、`openBandBp`、`openLine`（`tick` 开盘价 / `mean60` 开盘前 60 秒均价）、`restAfterMissSec`（限价单没成交的部分挂多少秒后撤，(0, 30]）、`regimePause`（布尔，默认 false；行情太乱就暂停：开着时跳过前 5 分钟信号数 > 12 或每秒波动 > 0.89 bp 的信号，以及算不出这两个数的信号〔启动不满 5 分钟〕）、`minEdge`（null = 不限，或 [−1, 1] 的数；本场那一单的优势低于它就不下、等下一个信号；算不出优势时也不下）、`retryMax`（0~3 的整数，默认 0；没买到后再试：一单 0 成交撤单并对账确认后，同一场下一个通过全部买入规则的信号（不限方向）再买一次，买到就停，最多这么多次）、`retrySameDirNoBand`（布尔，默认 false；只对再试的单，和第一单同方向时不看开盘线范围）、`flowShadow`、`flowCustomWindowMs`、`flowCustomNetBtc`（成交流模拟记录和自定义组）、`signalSource`（2026-12-07，`2bp` 或 `flow`，默认 `2bp`：用哪个信号下单，另一个只记录；`flow` 要 `tokyoRelay` 开着；引擎启动时生效）、`flowLiveWindowMs`（(0, 2000]，默认 500）、`flowLiveNetBtc`（≥ 15，默认 40）：成交流下单那一组、`maxQuoteAgeSeconds`、`maxQuoteSkewSeconds`、`roundBudgetUsd`、`totalBudgetUsd`、`dailyLossUsd`（后三个可为 null）、`ratchetStepUsd`、`ratchetLiftUsd`（盈利保护，null 或正数，两个都设才生效，`ratchetLiftUsd` 必须小于 `ratchetStepUsd`，且要先设 `dailyLossUsd`：止损线 = `floor(max(当天最高盈亏, 0) / ratchetStepUsd) * ratchetLiftUsd − dailyLossUsd`，跌到它就停新单，停止原因 `daily profit ratchet`，换日归零），和控制面的 `mode`、`durationMinutes`、`maxRounds`。`leadVenues`、`tokyoRelay` 在引擎启动时生效。已发布文件缺 `maxAsk/openBandBp/openLine/leadVenues/tokyoRelay/restAfterMissSec/regimePause/edgeSizing/minEdge/ratchetStepUsd/ratchetLiftUsd/retryMax/retrySameDirNoBand/minAsk` 时按引擎默认值读（0.80/0/tick/三家全开/开/5/关/关/null/null/null/0/关/null）；文件里残留的已退役字段（`makerHoldSec`、`leadSource`、分档、反转腿、追踪止盈，以及 2026-11-30 去掉的 `entryOrder`、`restShadow`、`exitOnReverse`、`retryReverse`、`retryReverseBp`，2026-12-04 去掉的 `edgeSizing`，2026-12-07 去掉的 `flowLive`）读时丢弃，和引擎一样。从没发布过时返回默认值、`savedRevision: 0`，此时启动被拒。

#### `/api/diagnostics/health`

```
{status: "ok"|"degraded", nodeLabel, error: "问题1; 问题2" | null,
 engineBox: {box, reachable, mismatch, clockSkewSeconds},
 services: {engine: {running, pid, state, runId, runtimeStale, runtimeAsOf, process},
            accountBridge: {available, stale, error, cacheAgeSeconds, process},
            projection: {state, stale, age_seconds, worker_alive, ..., process},
            console: {process}},
 leadFeed: {running, healthy, venues, relayConfigured, asOf,
            lines: {<venue>: {direct|tokyo: {frames, trades, delivered, lastAt, leadMeanMs, lastTradeAgeSeconds, ...}}},
            relayListener: {listening, port, error, messages, accepted, badSource, badFormat, badMac, tcpClients} | null},
 resources: {cpu: {percent, steal_percent, cores}, load, memory: {used_bytes, total_bytes, percent}, disk: {...}, services: {...}},   // 引擎机
 consoleResources: {...}}                                                                                                             // 控制台机
```

`process` 是 `{state, pid, rss_bytes, uptime_seconds}`。问题代码：`engine_box_unreachable`、`engine_box_mismatch`、`clock_skew`（两台机器差 1 s 以上）、`trading_runtime_unavailable`、`ledger_projection_unavailable`、`resource_snapshot_stale`、`lead_feed_unhealthy`、`relay_listener_down`、`account_bridge_unavailable`。

#### `/api/stats/lead`

全部在账本里算（`lead_signals` 表、`lead_orders` 表、结算），按账本 `data_version` 缓存。一笔单的输赢：方向那一边的 token 等于结算的 `winning_token_id` 就是赢；结算还没来是 pending。结算常落在下一次运行里，按 `market_id` 跨运行找。

```
{range, from, to, run_count, runId,
 funnel: {signals,              // 范围内 lead_signal 条数
          signals_in_window,    // outcome != no_round
          orders,               // 每场第一单的条数（再试、旧版本的挂单补单不算）
          filled,               // filled_shares > 0
          fill_rate,            // filled / orders
          settled, won,         // 已成交且已出结果 / 其中赢
          win_rate,             // won / settled
          pnl_usd,              // 官方场次盈亏优先，否则账本：赢 filled×1 − filled×均价 − 费；输 −filled×均价 − 费
          pnl_source,           // official / ledger / mixed / null
          fees_usd,
          settled_shares,       // 已出结果的单的成交股数（含再试）
          pnl_per_share},       // pnl_usd / settled_shares
 misses: {count,                // filled_shares == 0 且 status ∈ CANCELLED/REJECTED/ABANDONED
          resolved,             // 其中已出结果的
          would_have_won,
          hypothetical_pnl_if_filled},   // Σ 赢 shares×(1−limit) / 输 −shares×limit，再减 0.07×limit×(1−limit)×shares
 late_by_ms: {n, p10, p50, p90,         // 未成交单的 late_by_ms
              histogram: {"<0", "0-50", "50-100", "100-200", "200-400", ">400"},
              ask_gone_after_trade_ms: {missed: {n, p50, p90}, filled: {n, p50, p90}}},
 latency: {t_signal_ms|t_decide_ms|t_post_ms|t_ack_ms|t_total_ms: {n, p50, p90}},
 by_source: {rows: [{signal_source, venue, line, orders, filled, fill_rate, settled, won, win_rate, pnl_usd}],   // signal_source 2bp/flow（2026-12-07）
             lines: [{venue, tokyo_delivered, direct_delivered,
                      tokyo_first_share,          // tokyo.delivered / (tokyo + direct)，取当前运行最新的 lead_lines
                      tokyo_lead_mean_ms, direct_lead_mean_ms}]},
 skips: {time_window, band, ask_too_high, ask_too_low, book, budget, paused, mid_round_start, already_attempted, other},
 by_hour: [24 × {hour, orders, filled, settled, won, pnl_usd}],   // 北京时间小时，按场次开始时间
 gtc: {orders, filled, fill_rate, rested_fills, taker_shares, maker_shares},   // 每场第一单（都是限价单）立即成交和挂着成交
 regime: {...},
 retry: {live: {sent, filled, fill_rate, settled, won, win_rate, shares, pnl_usd,
                by_n: {"1"|"2"|"3": 同样的字段}},          // 按第几次再试分
         shadow: {rounds, won, win_rate, pnl_if_filled_usd,   // 关着或次数用完时会买的信号（12-02 起按全部买入规则判），按卖价 + 加价、持有到结算、假设全买到
                  off: {...}, limit: {...}}}}
```

`retry`：一场里再试的单（`lead_order` 的 `stage = retry`，`retry_n` 是第几次）。它们不算漏斗的单数和买到率（漏斗只数每场第一单），盈亏算进 `funnel.pnl_usd`。`shadow` 只读带 `nth` 的 `lead_retry_shadow`（2026-11-30 起）。按优势定股数的 `edge_sizing` 块 12-04 起不再输出。`regime`：`judged`、`would_pause`、`would_pause_rate`、`by_signals`、`by_vol`、`paused_*`、`kept_*`、`net_if_paused_usd`。

分位数用相邻秩线性插值，没有数据为 null。`skips` 数 `outcome` 为 `skipped`/`stopping` 的信号，入账时按原因归类一次存进 `lead_signals.bucket`（`dashboard/ledger.py` `SKIP_RULES`，对应 `binance-lead.ts` 的中文原因）：`time_window`「不在本场」；`band`「超出 ±」「开盘价未知」「开盘前 60 秒均价未知」；`ask_too_high`「高于上限」「高于最高限价」；`ask_too_low`「低于下限」（2026-12-02 起）；`book`「没有当前盘口」「一边没有卖价」「不新鲜」「行情恢复中」；`budget`「预算」「可用余额不足」「daily loss」；`paused`「已暂停新增交易」；`mid_round_start`「中途启动」「错过本场开始」；`already_attempted`「本场已尝试」「本场已买到」「已下单（FAK）」和 2026-11-30 起的「买涨，」「买跌，」「次再试（」「再试次数已用完」（被规则拦下的再试信号写成「第 n 次再试：<原因>」，按那条规则归类）；其余 `other`（如「交易所规则暂不可用」「停机中」）。

#### `/api/orders/lead`

```
{range, items: [lead_order 全部字段 + {recv_ts, outcome: "won"|"lost"|"pending", filled, pnl, pnl_source, would_have_won}],
 next_before}
```

最新在前，`limit` 1-500（默认 200）；下一页把 `next_before`（上一页最后一条的 `recv_ts`）作为 `before` 传回，没有下一页时为 null。`pnl` 只对已成交且已出结果的单有值（官方优先）；`would_have_won` 只对未成交且已出结果的单有值。同一 `client_order_id` 被重启后重写时，后写的替换先写的。

`lead_order` 字段（`cli/platform.ts leadOrderFields`）：`client_order_id, order_id, market_id, round_id, round_start, direction, token_id, status, venue_status, error, venue, line, relay_recv_ms, trade_id, trade_time_ms, signal_recv_ms, move_bp, signal_price, open_line, open_value, band_bp, sec_since_open, ask_at_signal, limit_price, shares, filled_shares, avg_fill_price, fee_usd, decision_ms, post_sent_ms, ack_ms, ask_gone_ms, ask_gone_venue_ms, t_signal_ms, t_decide_ms, t_post_ms, t_ack_ms, t_total_ms, ask_gone_after_trade_ms, late_by_ms, stage, retry_n, rest_mode, parent_client_order_id, taker_shares, maker_shares, signals300, vol300_bp, regime_pause, regime_reason, fair, edge, edge_shares, edge_sizing`。

- `stage`：`gtc` 本场第一单，`retry` 再试（`retry_n` 是第几次，`parent_client_order_id` 指向本场第一单）。`rest_mode` 现在总是 `gtc`。`taker_shares` 立即成交、`maker_shares` 挂着时成交的股数。
- `fair`/`edge`：下单时的公允价和优势（公允价 − 限价 − 吃单费）；没有开盘均价或波动时为 null。`edge_shares`、`edge_sizing` 只在 2026-12-04 以前的单上有值（按优势定股数那时还在），新单一律 null。
- `signals300`/`vol300_bp`：信号那家交易所信号前 300 秒的信号数和每秒对数收益标准差（bp），没有 300 秒历史时为 null；`regime_pause`：行情太乱就暂停会不会停这单，`regime_reason` 为 `signals`/`vol`/null。
- `band_bp`：信号离开盘线多少 bp，按信号方向取正负。

**旧记录（只读）**：引擎不再写、账本还会读的旧数据，历史页和统计照算。`stage` 为 `fak`（旧的吃单）、`rest`（没买到后的只挂单，`parent_client_order_id` 指向 FAK）、`exit`（反向信号卖单，`side = SELL`，`client_order_id` 以 `:exit` 结尾，带 `bid_at_signal`、`proceeds_usd`；账本给它 `order_side = SELL`、`pnl = null`、`exit_vs_hold_usd`，收回的钱并进同场买单行的 `pnl`，买单行带 `exit_shares`、`exit_proceeds_usd`，不进 `funnel`；收盘前全部卖光的场，交易机收盘时没有持仓、结算记录不写赢家，买单行按卖出算 `pnl`，`outcome` 按它的正负记 `won`/`lost`，不再一直 `pending`）；`rest_mode` 的 `live`/`shadow`/`off`；`rest_shadow_fill_ms`；journal 的 `lead_exit_shadow`（每场一行，存在 `lead_exit_shadows` 表）；没有 `nth` 的旧 `lead_retry_shadow`。统计里的 `rest`、`exit_first`、`switches` 三块 11-30 起不再输出。

#### `/api/stats/flow`

成交流信号源的模拟记录（2026-12-04，只记录不下单）对 2bp 规则，账本 `flow_signals` 表里算（`ledger.flow_compare`）。`days` 0.25~7，默认 7。条件都从查询参数来，不传就不套（`fromSec` 30、`toSec` 265、`maxAsk` 0.65、`limitPremium` 0.04 有默认值）：信号在 `[fromSec, toSec)`，`-openBandBp <= band_bp < openBandBp`，`minAsk <= ask <= maxAsk`，`regimePause=1` 时挡掉 `signals300 > 12` 或 `vol300_bp > 0.89` 的，`edge >= minEdge`。参数不是有限数字回 400 `invalid_flow_query`。按查询和账本版本缓存，每分钟最多重算一次。

```
{available, since, to, gates, rounds_unknown,   // 还没官方结果的场（不算输）
 fill_delay_ms, fill_win_penalty, fill_since,  // 买到率估算的口径：900 ms、买到的胜率扣 0.03；估算几列从哪一场起（有 900 ms 卖价的第一场）
 rounds_judged,                                 // 至少一个来源有信号、有结果的场
 sources: [{source,                             // lead2bp | w100n10 | w100n15 | w100n40 | w200n10 | w200n15 | w200n20 | w200n30 | w500n30 | w500n40 | custom
   rounds, won, win_rate, win_ci, breakeven,    // 每场只取第一个过了条件的信号，按官方结果判；breakeven 打平的胜率 = 平均（限价 + 吃单费）
   ask_median, fill_rate, fill_known, fill_old, // 信号后 900 ms 卖价 <= 限价算买得到（null = 还没有 900 ms 的行）；fill_known 有这个卖价的场数，fill_old 只有 12-05 前 600 ms 卖价、不算的场数
   per_share, t, per_share_filled, per_share_filled_raw, pnl_filled_5,// 按限价（卖价 + 加价）买、扣吃单费的纸面每股；只算买得到的（已扣 fill_win_penalty，raw 是没扣的）；买得到的 5 股合计
   first_half, second_half,                     // 按场次时间分前后两半的每股
   vs_2bp: {both, only_this, earlier, earlier_ms_median, same_direction,
            this_win_rate, lead_win_rate, only_this_win_rate},   // 只有成交流各组有
   by_net: [{from, to, rounds, won, win_rate, per_share, …}],     // 净量 10~15、15~25、25~40、40~60、60 以上，只有成交流各组有
   by_hour_vol: [{from, to, rounds, won, win_rate, per_share, …}]}], // 按开盘前一小时 2bp 信号的平均 vol300_bp 分档，2bp 也有
 hour_vol_bands, hour_vol_unbanded,           // 档位（bp/秒），前一小时信号不到 10 个、不分档的场数
 relay_delay_bands, relay_delay_unbanded}     // 按开盘前 5 分钟经东京的 2bp 信号「成交 → 东京收到」中位延迟分档（毫秒），每个来源的 by_relay_delay；12-07 前没有这个时间
```

journal 的 `lead_flow_round`（`cli/platform.ts leadFlowRoundLines`，每场按每 100 行一条分开写，`event_id = lead_flow_round:<marketId>`，第 2 条起加 `:<part>`）：`market_id, round_id, round_start, round_end, winner`（`UP`/`DOWN`，30 分钟没拿到官方结果为 null）`, capped`（有来源到了每场 200 条的上限）`, part, parts, seq_base`（这一条第一行在整场里的序号；12-04 的旧行没有这三个字段，是整场一条）`, rows[]`；journal 缓冲区剩不到一半时这一条跳过不写（运行快照 `lead_flow.linesSkipped` 计数），不会因为它停引擎；每行 `source, direction, trade_time_ms, received_at, sec_since_open, venue, lead_price, net_btc, window_trades, move_bp, ask, other_ask, band_bp, signals300, vol300_bp, fair, edge, ask_after, ask_after_at_ms, ask_after_ms, relay_recv_ms`（`ask_after` 是信号后几毫秒采的，12-05 起 900，之前没有这个字段 = 600；`relay_recv_ms` 是这个信号那笔成交东京收到的时间，直连来的为 null，12-07 起）。

#### `/api/accounts`

这台控制台机上的全部账户（`config/accounts.json`），给侧栏切换和总览页用：`{current, accounts: [{id, label, color, box}]}`。端口和代理地址不出服务器。每个账户一个控制台进程（`pm-console@<id>`），nginx 把 `/acct/<id>/` 转给它并去掉前缀；页面注入 `apiBase: "/acct/<id>"`。裸路径（`/console/`、`/api/`）仍是账户 1，旧书签照常能用。

### POST

| 路径 | 用途 |
|---|---|
| `POST /api/runtime/commands` | `{action: start\|pause\|resume\|stop, requestId, revision\|expectedRevision, startPaused?}`。`startPaused: true` 让引擎从暂停开始（只收行情、出信号、记跳过原因，按「继续」前不下单）。启动不选市场：引擎自己发现当前场次，中途启动就等下一场。同一 `requestId` 再发返回已有运行。返回 `accepted`、`status`、`commandStatus`、`serviceState`、`remoteOrdersState`。最终状态看 `/api/runtime/status` |
| `POST /api/strategy/drafts` | `{strategyId:"binance-lead", config, expectedRevision}` 保存草稿；`config` 必须恰好是上面的字段，范围同引擎 `normalizeBinanceLeadConfig`（`scripts/dashboard/strategy_config.py validate_config`）：股数 (0,10000]、阈值 (0,1000] bp、窗口 (0,60000] ms、加价 [0,1)、0 ≤ fromSec < toSec ≤ 300、卖价上限 (0,1)、卖价下限空或 (0, 卖价上限)、`leadVenues` 非空不重复、`directVenues` 不重复、`tokyoRelay` 布尔、开盘线范围 [0,1000]、`openLine` ∈ {tick, mean60}、`restAfterMissSec` ∈ (0, 30]、三个开关布尔、优势下限空或 [−1,1]、`retryMax` 0~3 的整数、两个盘口门 > 0、预算和日亏损空或 > 0、盈利保护两个一起填且抬高 < 每赚、`durationMinutes` 0 或 ≥ 0.1、`maxRounds` 0~10000 的整数。不合法 400；版本冲突 409 |
| `POST /api/strategy/activate` | `{expectedRevision, draftId}` 发布草稿，对之后尚未冻结的场次生效；`effectiveRoundId` 非空返回 501 |
| `POST /api/ledger/reset` | `{confirm:"RESET"}`，引擎在跑或无法确认已停时 409，连不上引擎机 503。先让代理删交易机上的 journal、引擎状态，再删控制台的账本和副本；保留结算记录和配置 |

### 推送 `/api/stream`

`scripts/dashboard/push.py` 的 `PushHub`。页面把要轮询的 GET 路径作为 `p` 参数订阅（每连接最多 24 个路径，全站最多 50 条连接，满了返回 503）。每条消息是 `data: {"path","version","body"}`，`body` 与直接 GET 该路径完全相同（同一个 handler 渲染）。新连接先收每个路径的当前值，之后只推变化；内容没变每 5 s 重发一次，空闲每 15 s 发 `: ping`；`retry: 2000`。

重渲染节奏（秒）：

| 路径前缀 | 节奏 |
|---|---|
| `/api/runtime/status`、`/api/runtime/book`、`/api/settlements`、`/api/account/snapshot` | 1 |
| `/api/fills`、`/api/account/status`、`/api/strategy/config` | 2 |
| `/api/orders/lead` | 3 |
| `/api/rounds`、`/api/events`、`/api/diagnostics/health` | 5 |
| `/api/metrics/summary`、`/api/stats/lead` | 10 |

`/api/stats/flow` 不走推送，页面每 60 s 直接请求。

`/api/runtime/book` 在 `ledger.sqlite3`/WAL/`snapshot.json` 变了就重渲染（每条状态行都会变）。其余账本类路径（`/api/rounds`、`/api/fills`、`/api/settlements`、`/api/events`、`/api/metrics/*`、`/api/stats/lead`、`/api/orders/lead`）看账本的 `data_version`（每次信号、订单、成交、结算等业务写入加一，状态行不加）和投影状态，没变就不重渲染；`/api/stats/lead`、`/api/orders/lead`、`/api/rounds`、`/api/events`、`/api/fills` 的账本部分也按它缓存在内存里，`asOf`/`stale` 每次现取。账户快照看控制台从代理拿到的快照有没有换新。推送断开时 `shared/stream.js` 让页面退回普通轮询。

## 交易机代理接口

`scripts/engine_agent.py`（`make_handler`），每台交易机一个，只监听 `127.0.0.1:18767`；控制台经隧道访问（pm-ire 本机 18777 / 18787 / 18797 → pm-a / pm-b / pm-c），客户端是 `scripts/dashboard/agent.py`。回复里不含任何秘密；没有应用层鉴权，靠只监听本机和隧道钥匙只准转发这个端口。

| 路径 | 用途 |
|---|---|
| `GET /state` | 一次拿全：`box`、`now`、`status`（进程事实：`running`、`pid`、`run_id`、`stop_result`、`account.wallet` 等）、`config` 和 `draft`（读不出来时为 null，原因在 `configError` / `draftError`）、`accountSnapshot`（`version`、`stale`、`error`、`cacheAgeSeconds`）、`metrics`（本机 CPU 含被抢比例、内存、磁盘）、`runs`（运行记录列表 `run_id`、`bytes`）。控制台每秒拉一次 |
| `GET /account/snapshot` | 账户快照；控制台只在 `accountSnapshot.version` 变了时拉 |
| `GET /journal?run=&offset=&tail=&max=` | 按运行编号读运行记录的一段（`data` base64）；`tail` 是控制台副本末尾 256 字节的 sha256，对不上返回 `diverged`；读不完给 `behind`。编号格式不对 400，没有这个 run 404 |
| `POST /commands` | `{action, strategy_id, revision, request_id, ...}`，`action` 是 start / pause / resume / stop；启动的条件见 ARCHITECTURE.md「启动与停止」 |
| `POST /config/draft`、`/config/activate` | 保存草稿、发布 |
| `POST /account/refresh` | 让账户读取器立即读一次 |
| `POST /reset` | `{confirm:"RESET"}`，删本机运行记录、日志和引擎状态，保留结算记录；有引擎进程或确认不了时 409 |

错误码：没有实盘解锁、没确认 403；参数错 400；版本冲突、已有引擎、停止还在进行 409；账户检查忙按它自己的状态码；其他内部错误 500（12-02 起，不会直接断开连接）。
