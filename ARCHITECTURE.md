# 系统架构

唯一的架构文档。改了架构就同步改这里。行号会漂移，以文件和函数名为准。

## 进程

控制台和交易引擎分在不同机器上（2026-11-22 起）：**控制台**（`system-dashboard-server.py`，`pm-ire` 上每个账户一个进程）只看数据、发命令，不碰私钥；**引擎代理**（`engine_agent.py`，每台交易机一个：`pm-a` 账户 1、`pm-b` 账户 2、`pm-c` 账户 3）管引擎进程、账户私钥、策略参数和运行记录。两者之间只走代理的 HTTP 接口（代理只监听本机，控制台经 SSH 隧道连过去，接口见 [API.md](API.md)「交易机代理接口」）。**东京**（`pm-tokyo`）只做转发：收 Bybit/币安/OKX 成交，签名后发给三台交易机。

```
 浏览器 ──https──> nginx 443（basic auth，读 10 r/s、写 1 r/s）
                      │ X-PM-Authenticated
                      ▼
        pm-ire：控制台 system-dashboard-server.py，每个账户一个（systemd pm-console@<id>，
          127.0.0.1:18766 / 18776 / 18786，不含私钥）
          │ 每秒 GET /state（缓存，网页都读缓存）；运行记录按字节复制到 data/console-<id>/replica/
          │ 子进程: projection_worker.py ── 副本 → data/console-<id>/ledger.sqlite3
          ▼  本机 18777 / 18787 / 18797 ──SSH 隧道 pm-tunnel@pm-a/b/c──> 交易机 127.0.0.1:18767
        pm-a / pm-b / pm-c：引擎代理 engine_agent.py（systemd pm-agent，只监听本机）
          │ 子进程: node dist/cli/account-data.js（账户只读，--max-old-space-size=160）、账户检查
          │ 启停: systemd-run --scope pm-engine-<run_id>（CPUWeight 200，Nice -5）
          ▼
        交易引擎 node dist/cli/platform.js --live ──WS/HTTP──> Polymarket CLOB / Polygon
          │ ← 领先成交：Bybit 直连 + 东京转发（UDP×2 + TCP，端口 47001，HMAC）
          │ 写 results/live/dashboard-<run_id>.jsonl

 东京  pm-relay（systemd，node dist/cli/relay.js）── 三家交易所 WS ──> 签名转发到每台交易机
```

| 进程 | 机器 | 启动方式 | 职责 |
|---|---|---|---|
| 控制台 | pm-ire | systemd `pm-console@<id>`，一个账户一个 | HTTP API、托管前端、SSE 推送、复制运行记录、账本投影；命令转给代理 |
| 隧道 | pm-ire | systemd `pm-tunnel@pm-a/pm-b/pm-c` | 把本机 18777/18787/18797 转到各交易机代理的 18767 |
| 引擎代理 | 交易机 | systemd `pm-agent` | 启停引擎、暂停/继续、账户检查、账户读取、策略参数、按字节提供运行记录、本机 CPU（含被抢比例）和内存 |
| 交易引擎 | 交易机 | 代理 `_start_trading`，一台一个 | 领先信号 → 策略 → 下单 → 成交 → 结算 |
| 账本投影 | pm-ire | 控制台拉起 `scripts/dashboard/projection_worker.py` | 读运行记录副本，写 `data/console-<id>/ledger.sqlite3` |
| 账户读取 | 交易机 | 代理常驻子进程 `dist/cli/account-data.js` | 余额、挂单、持仓、成交、Data API 平仓结果 |
| 转发 | 东京 | systemd `pm-relay` | 收 Bybit/币安/OKX 成交，`venue|id|seq|tradeTimeMs|price|tokyoRecvMs|mac` 发给三台交易机（`relay.env` 的 `PM_RELAY_TARGET_HOST` 逗号分隔，端口 47001） |

引擎下单用自己的行情 WS，市场发现只走 Gamma（`live/discovery.ts`）。

引擎跑在独立 systemd scope `pm-engine-<run_id>` 里，重启代理或控制台都不会停掉引擎；代理重启后按 pid 重新接管（`results/engine-run.json`）。

**连不上 ≠ 停了**：控制台 5 s 内没拿到 `/state`，`processRunning` 为 null，页面显示「连不上引擎机」（盘口、系统状态也一样，不写"没在运行"），启动、发布参数、清空数据一律拒绝（503）；引擎照常交易，风控在引擎里。代理报的 `box` 或钱包和控制台设的 `PM_AGENT_BOX`/`PM_ACCOUNT_WALLET` 不一致时同样拒绝所有写操作。交易机上的配置或草稿文件读不出来时，`/state` 照常回复，只把那一项写成 null 和错误原因（12-02 起），停止照样能用。

**交易机**：`pm-a`（63.35.183.205）、`pm-b`（54.217.184.66）、`pm-c`（34.253.90.237），每台只跑 `pm-agent` 和引擎（`deploy.py engine-a|engine-b|engine-c`，按 `/root/.config/pm-system/box-id` 认机器，发错就拒绝）。pm-ire 经 `pm-tunnel@pm-a/pm-b/pm-c`（`ssh -N -F /root/.ssh/tunnels.config`）把本机 18777、18787、18797 转到各自代理的 18767（`config/accounts.json` 的 `agentUrl`）；这把隧道钥匙在交易机上只准转发 18767（`restrict,permitopen,command=/bin/false`），不能登录也不能执行命令；`HostKeyAlias` 让换 IP 时只改 `HostName` 一行。交易机防火墙（nftables）：只开 22（SSH，钥匙登录）和来自东京的 47001（TCP+UDP）。

**运行记录复制**（`dashboard/replica.py`）：只追加写（不改名，账本对新 inode 会判成重写），最后一行没传完整没关系（账本只读到最后一个换行）。副本落后时投影标 `stale`、`replication_behind`；上一次运行没复制完不准启动下一次，否则那段尾巴会丢。副本和交易机上的不一致（`diverged`）就停止复制，投影状态是 `diverged`，启动被拒并写明要先处理这份记录（等是等不好的）。

行情采集与录制（`cli/market-snapshot.ts`、`cli/market-recorder.ts`、`dashboard/market-projection.ts`）现在不在任何机器上跑：2026-11-12 停了都柏林的录制，爱尔兰不装这个服务；旧录制在本机 `E:/pm-backup/market-history/`（到 11-13）。

伦敦录制机（2026-11-19 起，`pm-rec`）跑的是独立脚本 `backend/engine/scripts/recorder/rec.mjs`（systemd `pm-rec.service`，`Restart=always`），只读公开数据、没有任何密钥，一个时钟（chrony），每个源一个文件 `<UTC 日>/<源>-<启动秒>.jsonl.gz`：`pm`（Polymarket btc 5m 当前场和后两场：全部档位盘口 `book`、档位变化 `pc`、成交 `tr`、最优价 `bbo`、tick 变化）、`meta`（每场代币/条件 ID/tick/最小股数，结算后官方结果 `res`）、`by`（Bybit 合约成交 + 1/50 档盘口）、`bn`（币安合约成交 + 最优价）、`bs`（币安现货成交）、`ok`（OKX 合约成交 + 最优价）、`cl`（RTDS Chainlink BTC/USD，结算价）、`stat`（每分钟计数和内存）。格式见脚本开头。`pm-rec-prune.timer` 每天删 10 天前的；本机 `pull-rec.sh` 拉回 `E:/pm-backup/rec-london/`。

### 启动与停止

启动（`POST /api/runtime/commands {action:"start", requestId, revision}` → 控制台 `strategy_control` → 代理 `POST /commands` → `_start_trading`）必须同时满足：`revision` 等于已发布的版本号（> 0）、`requestId` 是 UUID（同一个编号重发只返回当前状态）、服务器环境 `PM_TRADING_LIVE_UNLOCK=1`、账户检查通过（签名、授权、结算凭据）、没有在跑的引擎（代理记的 pid，和直接问系统有没有 `dist/cli/platform.js` 进程，两个都要没有；问不出来也不启动）、拿到 `deployment.lock`。不选市场：引擎自己从 Gamma 发现当前场，中途启动就等下一场。启动前把旧 run 的 journal 打包进 `results/archive/<run>.tar.gz`，`results/live/` 只留最新 3 个（`prune_run_journals`）。

```
node dist/cli/platform.js --live --duration-sec <N> --status-sec 2 --max-rounds <n>
  --journal-file results/live/dashboard-<run_id>.jsonl --state-file results/live/btc-reversal-<hash>.platform-state.json
  --stop-file <journal>.stop --strategy binance-lead --asset <币> --strategy-config results/dashboard/binance-lead-config.json
  --control-file <journal>.control.json --expected-market-id <id> --expected-round-id <roundId>
  [--record-only]
```

引擎只认 `--strategy binance-lead`；配置文件的 `strategyId` 必须是 `binance-lead`，`config` 里的 `durationMinutes`/`maxRounds`/`mode` 是控制面的运行设置（变成 `--duration-sec`/`--max-rounds`），引擎丢掉，其余字段由 `normalizeBinanceLeadConfig` 校验。控制面 `scripts/dashboard/strategy_config.py` 的 `validate_config` 按同样的范围校验，字段集合必须完全一致。

状态文件名里的 `btc-reversal` 只是历史名字，没改：它按账户跨 run、跨策略共用，结算记录在 `<状态文件>.settlements.json`，换名字会丢掉未完成的赎回和账户的订单/持仓。里面旧的 `strategyStates["btc-reversal"]` 不读也不删。

旧的 `results/dashboard/btc-reversal-config.json` 不再读。没有 `binance-lead-config.json` 时控制面返回 binance-lead 默认值、`savedRevision: 0`，启动要求已发布的版本，所以部署后必须在策略页保存并激活一次才能启动。

暂停/恢复：代理写 `<journal>.control.json` 的 `paused`，引擎每 1 s 读一次（同一个定时器也热加载策略配置）。

只记录运行（`--record-only`，用户 2026-12-05「不下单」，实盘页「启动（只记录）」）：引擎照常连真账户、接行情、每条规则都判，但一张单都不下、不签名、不结算。用意是在不下单的前提下收集成交流信号源的数据（见「成交流信号源」），每条规则的最优值以后能算出来。实盘的前置条件一条不放松（`PM_TRADING_LIVE_UNLOCK`、账户检查、结算凭据、一个钱包一个引擎），所以它照样独占账户状态文件锁。四道互不依赖的闸保证不下单：① 策略 `recordOnly` 下过了全部规则的信号不产出 submit、不进 stages（不占预算、不写 `lead_order`），把本会下的单记进 `lead_signal`（`outcome: would_order`）；② `cli/platform.ts` 的 `suppressOrderActions` 在动作到达 core 前丢掉 submit/replace（正常永不触发，触发了写 `platform_error` 但不停机）；③ `recordOnlyGateway` 把网关的 `submit` 换成「rejected 且不带 orderId」，core 判成 REJECTED、释放预留、不 halt；④ `ClobWrapper.noOrders` 让唯一的 `POST /order` 出口 `postSignedOrder` 直接抛错。`settle` 适配器和 `presignPlan` 都不创建，结算轮询整套不装；启动时若有上次没领的奖金，写 `platform_error {code: settlement_recovery_skipped}` 点名场次，奖金等下次正式运行再领（钱不丢）。只记录运行禁止同时从暂停开始（暂停闸在规则之前，会什么都判不到）。每条 `platform_status` 带 `run_mode`，账本据此把这种 run 从今天/7 天/全部统计里排除（见「账本投影」）。

停止：代理发 SIGTERM。引擎暂停 → 撤掉所有挂单 → 对账 → 最多再等 5 分钟把结算跑完 → 落盘退出。代理最多等 8 s，超时也不 kill 实盘进程。代理自己的账户快照读到零挂单才算"已确认停止"。

启动失败会写进 `<journal>.console.log` 的 `platform_error`（例：2026-11-15 地区检查 `polymarket.com/api/geoblock` 超时一次，`GEO-CHECK FAILED`），引擎不重试，控制台再点启动即可。

## 模块

### `backend/engine/src`

| 文件 | 职责 |
|---|---|
| `cli/platform.ts` | 引擎唯一入口：参数、市场发现与换轮（15 s 发现，提前 10 s 预热下一场）、策略挂载、配置/控制文件 1 s 轮询、结算调度 15 s、写 journal、停机流程 |
| `cli/relay.ts` | 东京转发入口：三家交易所成交 → HMAC 签名 → UDP×2 + TCP 发给每台引擎机（`PM_RELAY_TARGET_HOST` 逗号分隔多个，`createRelayFanout` 每台一个发送器，一台断了不影响别的） |
| `cli/market-snapshot.ts`、`cli/market-recorder.ts` | 行情采集与全量录制（现在不运行；伦敦录制机跑的是独立脚本 `scripts/recorder/rec.mjs`） |
| `cli/account-data.ts` | 账户读取器入口（stdin 收只读命令，JSONL 输出） |
| `cli/account-check.ts` | 一次性账户检查（钱包、签名、授权、余额） |
| `platform/core.ts` | `TradingCore`：资金预留、订单状态机、成交入账、持仓、风控与停机、对账 |
| `platform/platform.ts` | `TradingPlatform`：盘口状态、把事件发布给策略、结算入口 |
| `platform/polymarket.ts` | 实盘连接器：下单网关、行情队列、快照校验、用户 feed、账户恢复、心跳 |
| `platform/snapshot-gate.ts` | 双边盘口快照能否交易（纯函数） |
| `platform/store.ts` | 状态文件原子落盘（`.lock`/`.next`），下单前签名意图 `.intent` |
| `platform/journal.ts` | 异步 JSONL journal |
| `platform/live-settlement.ts`、`settlement.ts` | 收盘后结算：Gamma 查结果、赎回、到账核对；按市场版本走 CTF（V1）或 Polymarket Protocol V2 |
| `platform/cash-flows.ts` | 链上充提分类，调整日内基线 |
| `platform/contracts.ts` | 共享类型 |
| `live/clob/client.ts` | `ClobWrapper`：签名、下单 HTTP（超时 3 s）、撤单、心跳、连接保活（undici Agent，空闲 60 s，每 30 s 触达）；按 `/clob-markets` 的 `v` 记每个 token 走哪个交易所（V1 CTF Exchange 域 "2" / V2 ExchangeV3 域 "3"） |
| `live/clob/wallet.ts` | 钱包、funder、签名类型 |
| `live/feeds/polymarket.ts` | 公共行情 WS：L2 盘口、新鲜度看门狗 |
| `live/feeds/user.ts` | 认证用户 WS：订单与成交，断线补偿（12-02 删掉了从没用过的 `account-event-ledger.ts`） |
| `live/feeds/index.ts` | `FeedQueue`：同一 key 只留最新盘口；币安信号走优先通道，不合并 |
| `live/feeds/lead-trades.ts` | 领先成交：Bybit（stream.bybit.com + stream.bytick.com）、币安 USD-M（`fstream.binance.com/market/ws/btcusdt@aggTrade`）、OKX（`BTC-USDT-SWAP`）直连，加东京转发（`relay` 编解码、监听、HMAC 校验），每家按成交编号去重、谁先到用谁（`VenueIngest`、`runLeadTrades`、`leadSignalFeed`） |
| `live/feeds/binance-trades.ts` | `LeadSignalDetector`：每家一个，250 ms 窗口判信号；带开盘价、开盘前 60 s 均价、信号前 300 s 的信号数和每秒波动 |
| `live/feeds/flow-signal.ts` | `FlowSignalDetector`：成交流信号（窗口内净吃单量 ≥ 阈值），参数检查 `normalizeFlowParams` |
| `live/feeds/flow-shadow.ts` | `FlowShadowRecorder`：成交流各组和 2bp 信号的模拟记录（只记录）；`FlowResultQueue` 收盘后向 Gamma 要官方结果再写 journal |
| `live/feeds/btc.ts` | 各币在交易所的代码 |
| `live/orderbook.ts` | 本地 L2 盘口副本 |
| `live/discovery.ts` | 通过 Gamma 发现 5 分钟盘；按 `version` 取编号（`v1` 读 `clobTokenIds`，`v2` 读 `positionIds`，其他版本拒绝） |
| `live/account*.ts`、`live/onchain.ts`、`live/contracts.ts` | 账户只读数据、北京日（UTC+8）、链上读取、合约地址 |
| `dashboard/market-projection.ts` | 采集器的公共盘口投影（随采集器停用） |
| `strategies/binance-lead.ts` | 策略本体 |
| `models.ts` | 价格量化、手续费公式 `shares × rate × (p(1−p))^exp` |

### `scripts/`

| 文件 | 职责 |
|---|---|
| `system-dashboard-server.py` | 控制台：路由、鉴权、把代理的进程事实和本地投影合起来、PnL 拼装、静态前端；不启停进程、不读私钥 |
| `engine_agent.py` | 引擎代理（交易机）：启停引擎、暂停/继续、账户检查与账户读取、策略参数、运行记录按字节提供、清空本机运行数据 |
| `dashboard/agent.py` | 控制台调代理的客户端：每秒缓存 `/state`，连不上/接错时拒绝写操作，驱动运行记录复制 |
| `dashboard/replica.py` | 运行记录按字节复制（控制台副本 + 代理那头读取），对不上就停 |
| `migrate_console_data.py` | 一次性：把控制台的账本和运行选择从 `backend/engine/results` 复制到 `data/console`（只复制、不删）；多账户后 `data/console` 改名成账户 1 的 `data/console-1` |
| `dashboard/push.py` | `PushHub`：SSE 推送，按路径节奏重渲染 |
| `dashboard/ledger.py` | 账本：journal 解析与查询（场次、订单、成交、结算、统计）；`_strategy_projection` 投影 binance-lead 的 getStatus，`platform_status` 只覆盖 `platform_runtime`（每个 run 一行，不进事件表）；`lead_signal` 进事件表，同时把 outcome 和跳过原因分类存进 `lead_signals`，最近 20 条随运行快照给控制台；`data_version` 每次业务写入加一，控制面按它缓存统计；写入时还缺场次名、场次号或市场号的行记进 `identity_pending`，状态行带来新场次的市场映射时只回填这张表里的行，补全了就删掉；不扫整个运行（12-03 一场要 53 秒、300 MB，撞上控制台的 400 MB 内存上限）。旧账本第一次打开时从现有行补出这张表（迁移 `identity_pending_v1`）。事件表里的 `lead_signal` 每个运行只留最新 1000 条（`SIGNAL_EVENTS_KEPT`，每分钟最多删一次，删完 `VACUUM`）：页面只读最新 20 条，统计读 `lead_signals`（全部保留）；原始信号都在交易机的 journal 里。`lead_signals.signal_source`（2026-12-07，迁移幂等加列，null 是 2bp）：统计漏斗只数每个运行下单用的那个信号源。`runs.run_mode`（2026-12-05，迁移幂等加列）取自每个 run 的 `platform_status.run_mode`：只记录运行（`--record-only`，不下单）是 `record_only`，`_lead_scope` 把它从今天/7 天/全部统计里排除，只有「本次运行」能看它自己（它的 `lead_signal` 带 `outcome: would_order`，没有 `lead_order`）。`lead_flow_round` 不进事件表，每场的行写进 `flow_signals`（同一场再写一次就整场替换），只留 7 天（`FLOW_KEEP_DAYS`，和信号清理一起每分钟最多一次）；`flow_compare()` 读它，条件在读的时候套 |
| `dashboard/projection_worker.py` | 投影子进程，不读账户配置 |
| `dashboard/read_model.py` | 拉起并读取投影快照 |
| `dashboard/official_pnl.py` | 从 Data API 结果按场次算官方盈亏 |
| `dashboard/account_data.py` | 管理 account-data 子进程，缓存快照（代理每 60 秒读一次，控制台看到新成交时让它立即读） |
| `dashboard/strategy_config.py` | binance-lead 配置与草稿持久化（默认值、校验范围同引擎）、支持的币种 |
| `dashboard/config.py` | 配置文件锁与错误类型 |
| `dashboard/system_metrics.py` | 主机与进程指标（CPU 不含被抢部分，被抢单独给 `steal_percent`） |
| `dashboard/timestamps.py` | 时间字段统一成 epoch 秒 |
| `dashboard_account.py` | 账户配置的检查与保存，响应不含秘密 |
| `deploy.py` | 部署：pm-ire 的控制台和隧道、pm-a/b/c 的代理和引擎、东京转发 |
| `backtest.py` | 读录制行情（本机回测用） |

### `frontend/console/`

| 文件 | 职责 |
|---|---|
| `overview.html` + `overview.js` | 总览：每个账户一张卡片（状态、今日、余额、行情、引擎机 CPU 和被抢），参数对比（不同的行标黄），结果对比（买到率、胜率、每股盈亏带样本数，结算不到 20 场标黄）；每 5 s 轮询各账户自己的 `/acct/<id>/api/...` |
| `flow.html` + `flow.js` | 信号对比：成交流各组和 2bp 比（`/api/stats/flow`），条件从当前账户的实盘设置填起、可改；一次看一个账户（三台记的是同一个市场，不相加），只请求这一个账户。主表只有信号本身（场数、方向对、打平线、每股、前后两半）和「能不能用」（`verdict`：≥100 场且两半同号、|t| ≥ 2）；下面是和 2bp 比、三张行情分档。12-07 起不显示估算的买到率、按净量分档、各账户；每 60 s 轮询 |
| `auto-trade.html` + `live.js` | 实盘：启停命令、今日数字、信号源、当前场盘口、本场信号与下单 |
| `stats.html` + `stats.js` | 统计：`/api/stats/lead` 的漏斗、限价单（立即成交和挂着成交）、没买到的单、没买到后再试（实盘按第几次分，加关着时的模拟）、行情太乱就暂停（模拟）、晚了多少毫秒、速度分解、按信号源、跳过原因、按小时；范围本次运行 / 今天 / 7 天 / 全部。 |
| `history.html` + `history.js` | 历史：`/api/orders/lead` 分页，按 `market_id` 合成一场一行（第一单和再试；旧版本的挂单补单、反向卖单照样显示），点一行展开看每张单 |
| `settings.html` + `settings.js` | 设置：策略参数（草稿→发布；分组：开关〔行情太乱就暂停、再试时同方向不看开盘线〕、信号、什么时候买、怎么买〔每场股数、限价加价、卖价上限、卖价下限、挂单秒数、没买到后再试最多几次〕、风控、高级），账户（只读），系统状态，运行日志，清空统计数据。 |
| `console.css` | 全站唯一样式表 |
| `shared/preview-core.js` | 请求（都带本账户前缀 `apiBase` = `/acct/<id>`）、转义模板 `html```、格式化（北京时间）、轮询（标签页隐藏时暂停）、侧栏（账户切换，切过去停在同一页）、每页顶部的账户标记 |
| `shared/stream.js` | 推送客户端：登记页面的 GET，用一条 EventSource 订阅 |

## 数据流

```
行情 WS ─> feeds/polymarket ─> FeedQueue ─> snapshot-gate ─> platform.publish ─> 策略 onEvent
策略 submit ─> core 风控/预留 ─> .intent fsync ─> CLOB POST /order
用户 WS 订单/成交 ─> core 入账（状态 fsync）─> journal
journal（交易机）─> 代理 /journal ─> 控制台副本 ─> projection_worker ─> ledger.sqlite3 ─> 控制台 API ─> /api/stream (SSE) ─> 页面
账户读取器（交易机）─> 代理 /account/snapshot ─> 控制台缓存 ─> /api/account/snapshot、official_pnl ─> 统计与历史
```

成交校验（`TradingCore.applyFill`）：价格不劣于限价；买单按花的钱判断（已成交成本 + 这笔 ≤ 股数 × 限价 + 0.01 USDC），因为买单签的是 USDC 上限，按更便宜的价格成交会多给股数；卖单按股数判断。执行层保留 FAK（策略不再用它下单，预签名按 FAK 的槽位存）：FAK 从不挂单：交易所回 `matched` 后，回执列出的成交（`tradeIds`）都入账了就终结（买满为 `FILLED`，否则 `CANCELLED`，剩余作废、释放预留）；对回 `matched` 的 FAK 不发撤单（交易所会拒），还没到的成交留给账户恢复去扫。

签名后、POST 前把签名和载荷 fsync 到 `<state>.intent`。POST 结果不明时订单进 `UNKNOWN` 并阻断该市场，等对账，绝不为不确定的 POST 再生成一张新单。账户恢复时交易所查不到的 GTC 单，本场未结束前最多原样重发同一份已签名订单两次；FAK 单、只挂单和 binance-lead 的 GTC 从不重发（信号早已过期，`replaysPreparedOrder`）。

FAK 没成交的回复（`fakMatchedNothing`，`live/clob/client.ts`）：交易所报 "no orders found to match with FAK order"（实盘是 HTTP 400 `{error, orderID}`，带我们签名的哈希），或 `success` + `unmatched` + makingAmount/takingAmount 为 0 + 没有 tradeIDs，网关给 `rejected`，订单直接 `REJECTED`、释放预留、不阻断市场。`delayed`（撮合还没发生）照常 `OPEN` 等用户 feed；超时、5xx、连接断开仍是 `UNKNOWN`。账户恢复里，回执拿到过、详情 404、开放订单和成交扫描里都没有、该 token 没持仓的 FAK 当场放弃（`abandonsMissingFak`），不等 `UNKNOWN_ABANDON_AFTER_SEC` 的 5 分钟。journal 的 `order` 行带 `error`（交易所原话，过 `safeErrorMessage`）。

```
Bybit ×2 / 币安 / OKX 直连 + 东京转发 ─> lead-trades 每家去重 ─> 每家一个 LeadSignalDetector ─> leadEvent（全部字段）─> 优先队列 ─> platform.publish ─> 策略 onEvent
```

## 策略 `binance-lead` 的实现

规则、每项设置的意思和默认值都在 [STRATEGY.md](STRATEGY.md)，这里只写实现。

- 信号（`LeadSignalDetector`，在 feed 一侧）：每家交易所一个，按成交时间判信号，同时记下每场开盘价 `openPrice` 和开盘前 60 秒均价 `openMean60`（每整秒最后一笔成交的均价，和官方目标价同一窗口），以及信号前 300 s 的信号数 `signals300` 和每秒对数收益标准差 `vol300Bp`。同一笔成交从直连和东京两条线来，谁先到用谁（`line` 记 `direct`/`tokyo`）；实际开了直连的交易所在运行快照 `lead_direct`。检测器参数跟当前场的配置走。
- 场次：发现新场时复制当前配置，开场前 10 s（`CONFIG_FREEZE_SEC`）之前发布的修改还会跟进，之后冻结；只接 `now <= startsAt` 时发现的场。
- `decide()` 按 STRATEGY.md 第 3 节的顺序判一个信号，不过就写 `round.reason`，不动 `round.stages`（所以被挡不算用掉机会）。过了就生成一张 stage：`kind` 是 `gtc`（第一单，client id `<instanceId>:<marketId>:1`）或 `retry`（`:retry<n>`）。公允价 `leadFairValue()` 和优势在这里算，stage 记 `fair`/`edge`；股数一律是 `shares`（按优势定股数 12-04 删掉，旧状态里带 `edgeShares` 的 stage 照样能恢复）。`fund()` 查预算和余额。
- 再试 `decideRetry()`：本场任何一张单有成交、最后一张不是已结束（CANCELLED / REJECTED / ABANDONED）、核心里本场有在挂、对账中、有预留或有成交的买单、账户持有本场任一 token，都不再试。还有次数就调 `decide(…, retry=n)`；没次数了（含 `retryMax` 0）用同一个 `decide()` 空跑一次（不推 stage、不下单），过了才记 `round.retryShadow`（每场一条），收盘后写 `lead_retry_shadow`（`leadRetryShadowFields`）。被规则挡掉的再试信号，原因放在 `retryNote`，`signalNote()` 只给这个信号的 `lead_signal` 行用，不影响判断。
- 撤单：每张单从交易所接受（OPEN/PARTIAL，或回复不明但已有订单号的 UNKNOWN）起计时，`restAfterMissSec` 秒后撤剩余；本场任何一张单有成交，其他还挂着的马上撤；撤单没确认 1 s 后重发（UNKNOWN 30 s）；场次结束的收尾撤单兜底。
- 下单走预签名：`presignPrices` 按每个可能的限价签好（每个限价一种股数），两个 token 都签（再试可能买对面）；普通 GTC 用 FAK 槽位的预签（签名的订单一样，类型在 POST 里，`takePresigned`）。核心：买够股数，或剩余预算不足 0.01 股（`buyBudgetSpent`）就是 FILLED；交易所回 matched、不在挂单列表、预算已花完、成交都确认的单在账户恢复里直接结束（`closeSpent`）。`replaysPreparedOrder` 不重发 binance-lead 的单。
- 恢复 `restore()`：读旧状态时，`kind` 为空或 `fak` 读成 `gtc`、`rest` 读成 `retry`；client id 认 `:1`、`:retry1..3`，第 1 张再试也认旧的 `:retry`、`:rest`；丢掉 `exitFirst`、`exit`、旧形状的 `retryShadow` 和退役的配置键（`RETIRED_CONFIG_KEYS`）。`adoptOrder()` 认回只在核心里的本场订单，只认作下一张（`stages.length` 正好等于它的编号），认回的单也有按时撤单。
- journal：每个信号一行 `lead_signal`（信号字段、场次、结果 `order_submitted`/`skipped`/`no_round`/`stopping`，只记录运行里过了全部规则的信号是 `would_order`、带本会下的限价/股数/优势和本场第几个过关 `would_order_nth`、`run_mode`、原因、下单的限价和卖价）；每笔订单一行 `lead_order`（`leadOrderFields`，`event_id = lead_order:<clientOrderId>`，到终态时写，否则场次结束或停机时按当时状态写），带信号来源、各阶段时间（`trade_time_ms` 是交易所时钟，`signal_recv_ms`/`decision_ms`/`post_sent_ms`/`ack_ms` 是本机墙钟）、`t_*` 差值、卖价消失时间 `ask_gone_ms` 和没买满时的 `late_by_ms`、`taker_shares`/`maker_shares`、`retry_n`；`platform_settlement` 带 `winning_token_id`/`winning_side`。字段表见 [API.md](API.md)。
- 成交流信号源（2026-12-04，只记录，不下单）：`flowShadow` 开着时，`leadFeedFor()` 给行情流加一个分接（`leadSignalFeed` 的 `tap`，出错只吞掉不影响下单），东京转发多收币安现货（`binance-spot`，只进成交流、不判 2bp 信号、不算行情健康，`flowOnlyVenues`）。四路成交按成交编号去重后进 `FlowShadowRecorder`（`live/feeds/flow-shadow.ts`）：9 组固定参数（12-05 起加了 0.1 秒、0.2 秒的 10 和 15 BTC，固定组下限 `OBSERVE_MIN_NET_BTC` 10，自定义组仍是 `MIN_NET_BTC` 15）加 1 组自定义（`flowCustomWindowMs`/`flowCustomNetBtc`），每组一个 `FlowSignalDetector`（`live/feeds/flow-signal.ts`：定长环形数组，窗口内净吃单量 ≥ 阈值出信号，同方向 1 s 冷却），每笔成交约 310 ns（10 组，伦敦录制 40 万笔实测；5 组时 190 ns）。2bp 信号也同时记下来做对照。每个信号记：场次、开盘后秒数、方向、净量、当时两边卖价、开盘线偏离、`signals300`/`vol300Bp`（`LeadSignalDetector.measures()`，只读不记）、公允价和优势，900 ms 后再记一次这一边的卖价（`ASK_AFTER_MS`，估能不能买到，每行带 `ask_after_ms`；12-05 前是 600 ms）。买到率的估算按实盘校准（12-05，记忆 `fill-calibration-2026-12-05`）：账本 `FLOW_FILL_DELAY_MS` 900 只用 900 ms 的行，600 ms 的旧行计入 `fill_old` 不算；规则判买到的单胜率再扣 `FLOW_FILL_WIN_PENALTY` 3 个点（实盘好单买不到，规则只还原一半）。每场每个来源最多 200 条（`MAX_ROWS_PER_ROUND`）。收盘后 `take()` 交给 `FlowResultQueue`：每 30 s 问一次 Gamma 的官方结果（同时只有一个请求），拿到就写 `lead_flow_round`（`leadFlowRoundLines`，每 100 行一条，约 40 KB；最乱的一场整场一条有 556 KB，超过控制台每次读的 256 KB 和 journal 缓冲的一半），30 分钟还没结果就以 `winner = null` 写；停机时把没结果的都写出去。这是可有可无的数据：`PlatformJournal.fits()` 说缓冲区剩不到一半就跳过这一条（`linesSkipped`），不会像普通写入那样让 journal 失败、停掉引擎。账本按 `seq_base` 只替换这一段的行。
- 信号源（2026-12-07，`signalSource`：`2bp` 或 `flow`，启动时读一次）：`flow` 时 `leadFeedFor()` 另装一个 `FlowSignalDetector`（`flowLiveWindowMs`/`flowLiveNetBtc`），东京转发收币安现货（没有东京转发就拒绝启动，`CliInputError`）。`leadSignalFeed` 把四路每笔去重后的成交喂给它，出信号就发一个 `{kind: "lead", source: "flow"}` 事件：`moveBp` 0、`refPrice` 等于信号价，带 `netBtc`/`flowTrades`/`relayRecvMs`，开盘线和行情数据（`openPrice`/`openMean60`/`signals300`/`vol300Bp`）取那家交易所 2bp 检测器的 `measures()`（币安现货取币安合约）。2bp 事件都带 `source: "2bp"`。策略 `onEvent` 里，来源不是 `config.signalSource` 的信号走只记录分支（`recordThis`：规则全判，过了的记 `would_order`，不进 stages、不占本场机会和再试次数）。按信号认单的 note（`signalNote`/`shadowNote`/`retryNote`）都加了 `source`，因为同一笔币安成交可能同时出两种信号；journal 去重键 2bp 不变（`[asset, venue, tradeId]`），成交流是 `[asset, "flow", venue, tradeId]`。stage 的 `signal` 记 `source`/`netBtc`，`restore` 里没有 source 的按 2bp 读，`binance-spot` 只允许成交流。`lead_signal`/`lead_order` 带 `signal_source`/`net_btc`（信号还有 `flow_trades`），`platform_status` 带 `signal_source`。账本 `lead_signals.signal_source`（迁移幂等加列）；漏斗只数每个运行下单用的那个来源（运行里有成交流信号就是 `flow`，否则 2bp）；`by_source` 多一维 `signal_source`。
- 状态行（`statusRuntime`，约 6 KB）只带控制台读的字段：`strategy_runtime.currentRound` 是当前场的完整 `getStatus()`（`config`、`stages`、`reason`、`latest`，加上 `roundOutcome` 的持仓和两种结果的盈亏）；`rounds` 只有还在结算的其他场；`snapshots` 只有当前场，每边 5 档。

## 风控（`platform/core.ts`）

- 单场预算 `roundBudgetUsd`：本场两个 token 的持仓成本 + 挂单预留 + 新单成本。
- 总预算 `totalBudgetUsd`：全部占用 + 新单成本。可用资金 `availableUsd` 同时受现金和资本上限约束。
- 日内亏损 `dailyLossUsd`：权益 = 现金 + 持仓盯市，按北京日（UTC+8）换日重设基线；权益跌破基线减上限即停止新开仓，换日自动解除。充提按链上记录调整基线。
  - 运行中跨日：基线 = 那一刻的权益。重启时状态文件是前几天的：基线 = 启动时这次账户读取的权益（不是状态文件里旧的现金）；同一天内重启保留当天的基线和亏损。
- 盈利保护（阶梯止损）`ratchetStepUsd` + `ratchetLiftUsd`（2026-11-25，两个都设才开，`Lift < Step`，需要 `dailyLossUsd`）：`risk.dailyPeakPnlUsd` 记当天最高的 `dailyPnlUsd`（换日清零，重启保留）。止损线 `stopLine() = floor(max(peak, 0) / Step) * Lift − dailyLossUsd`，`dailyPnlUsd` 跌到它就停止新开仓；线只升不降（peak 只升），所以当天不会放松。原因取名：线被抬高过就是 `daily profit ratchet`，没抬高还是 `daily loss limit`，两者解除规则相同（权益回到线上方、换日、改小/关掉参数）。不影响已有持仓。
- 盯市优先级：当前买一 → 见过的最后买一 → 场馆给的 mark（重启后保住，不会把未平亏损当成本藏起来）→ 成本；已判定的市场按赔付价。
- 其他停机原因：订单状态未知 / 签名身份 / 重启恢复的订单需对账（对账后自动解除，按市场隔离）；状态持久化失败（不自动解除）。
- 心跳：`startHeartbeat` 每 5 s 一次，单次超时 2 s，失败立即重试一次。场馆 10 s 收不到心跳会撤掉全部挂单。

## 用户 feed 断线补偿（`live/feeds/user.ts`）

断线重连后先关闭下单门，从断线时刻往前 5 s 起，用 REST 拉两次近期成交和未结订单，间隔 250 ms，两次一致才入账并调用 `reconcileAfterReconnect` 对账，然后才恢复。补偿期间到达的 WS 帧会被入账而不是丢弃；不一致或失败就断开重连（2 s 后）。

## 结算

引擎每 15 s 扫已收盘的市场，跳过还有挂单或成交未终结的；用 Gamma（`gamma-api.polymarket.com/markets?condition_ids=`）查判定结果，再赎回。Polymarket 自己的自动赎回常常抢先一个块，结算适配器会查到这笔外部赎回并按实际到账确认。结算状态存在 `<state>.settlements.json`，清空数据时保留（里面有未完成的赎回）。

### Polymarket Protocol V2（2026-11）

官方分批把新市场搬到一套新合约（[迁移指南](https://docs.polymarket.com/migrate/polymarket-v2/overview)）。11-23 起 BNB/DOGE/HYPE/SOL/XRP/ZEC 的 5/15 分钟盘是 V2；BTC 5 分钟盘只在 11-24 1:00–1:15 PM ET（北京 11-25 02:00–02:15）试过一次，正式切换日期待定。老市场（V1，CTF）照旧。引擎两种都能做（7bcfbb2 起，已随后续版本部署，还没在 V2 市场实盘下过单）：

| | V1（CTF） | V2 |
|---|---|---|
| 判断 | Gamma `version` `v1` 或没有 | `v2` |
| 编号 | `clobTokenIds` | `positionIds` |
| 下单签名 | EIP-712 域 `"2"`，CTF Exchange `0xE111…996B` | 域 `"3"`，ExchangeV3 `0xe333…00Aa`（SDK 传 `positionID` 自动选） |
| 持仓账本 | Conditional Tokens `0x4D97…6045` | PositionManager `0x006F…9fEF` |
| 结算结果 | CTF `payoutNumerators` | Gamma `resolutionStatus = resolved` 后 `PositionManager.getPayout(id, 1e6)` |
| 赎回 | 抵押适配器 `redeemPositions`，先 `CTF.setApprovalForAll(adapter)` | `Router.redeem(bytes31 condition, outcome 0/1, 数量)`，先 `PositionManager.setApprovalForAll(Router)` |
| 交易授权 | pUSD → CTF Exchange，CTF → CTF Exchange | pUSD → ExchangeV3，PositionManager → ExchangeV3 |

账户检查多一行「V2 市场授权」，只显示，不挡启动（`live/account.ts` `V2_APPROVALS`）。两个账户 11-25 链上查过三项都已授权。场次下架、版本不明时两个账本都查，都空才记结清。地址常量在 `live/contracts.ts`。测试 `protocol-v2.mjs`、`settlement-v2.mjs`、`v2-approvals.mjs`、`scripts/regress/account-check-v2.py`。还没实盘验证 V2 的下单和赎回。

## 盈亏口径

已结算盈亏以 Polymarket 官方 Data API 为准（`scripts/dashboard/official_pnl.py`）：已平仓（`/v2/positions?status=CLOSED`）的 `realizedPnl`，加上持仓（`/v2/positions`）里已判定未赎回的 `cashPnl + realizedPnl`（输掉的 token 永远在这里），按 slug `<币>-updown-5m-<roundId>` 对到场次。数据来自账户读取器的快照，不额外请求。

Data API v1 在 2026-11-02 停用（410），读取改走 v2（`live/account-data.ts v2Pages`）：返回包一层 `{data, pagination}`，只能按 `next_cursor` 翻页（带 `offset` 直接 400），以 `has_more` 判断有没有下一页；字段是下划线写法，入口处由 `fromV2Row` 转回 v1 名字，下游不改（`token_id→asset`、`current_size→size`、`avg_price→avgPrice`、`current_price→curPrice`、`entry_cost_usdc→initialValue`、`unrealized_pnl→cashPnl`、`total_size→totalBought`、已平仓 `last_event_at→timestamp`）。活动记录 `/v2/activity` 默认不返回充值、提现，要带 `exclude_deposits_withdrawals=false`。

- 账户快照完整且新鲜才算一次有效读取；读取失败时沿用上一次成功结果，标 `stale=true`、`pnl_source_error="official_data_stale"`、`pnl_source_as_of`。
- 从未成功读取时才退回账本口径：`pnl_source="ledger"`、`pnl_source_error="official_data_unavailable"`。
- 账本负责进行中的场次，以及"已交易、已收盘、官方还没出结果"的投入成本（`unsettled_cost`、`exposed_pnl`）。
- 场次表和结算列表里，官方已有结果的场次统一显示为已结算。

## 磁盘上的文件

`E` = `/root/pm-system/backend/engine`。带 `E` 的在交易机上（pm-a/b/c 各一份），带 pm-ire 的在控制台机上。

| 路径 | 说明 |
|---|---|
| `E/results/live/dashboard-<run_id>.jsonl`、`.console.log`、`.control.json`、`.stop` | 每个 run 的 journal 及附属文件；启动新 run 时只留最新 3 个，更早的打包进 `E/results/archive/<run>.tar.gz`。延迟只记下单路径（每笔订单一次），不记每个盘口；platform_status 每 --status-sec 写 journal，stdout（`.console.log`）只在状态或原因变化时、否则每 60 s 打一行，停止/失败那一行必打 |
| `E/results/live/btc-reversal-<hash>.platform-state.json`（含 `.intent` `.lock` `.next`） | 引擎状态，按账户跨 run、跨策略共用（名字是历史遗留，见"启动与停止"） |
| `…platform-state.json.settlements.json` | 结算记录，清空数据时保留 |
| `E/results/dashboard/binance-lead-config.json`、`binance-lead-config.draft.json` | 已发布配置、草稿，在交易机上，引擎热加载（旧的 `btc-reversal-config*.json` 不再读，留在原处） |
| `E/results/engine-run.json` | 代理的当前 run 信息（pid、run_id、停止结果） |
| pm-ire `/root/pm-system/data/console-<id>/ledger.sqlite3`、`snapshot.json`、`heartbeat.json`、`selection.json` | 每个账户的控制台账本投影 |
| pm-ire `/root/pm-system/data/console-<id>/replica/dashboard-<run_id>.jsonl` | 运行记录的逐字节副本 |
| pm-ire `/root/pm-system/data/console-<id>/selection-run.json` | 控制台显示的 run（跟着代理的当前 run） |
| `E/results/account-history/<钱包>.json` | 账户读取器记住的订单详情 |
| `/root/pm-system/data/dashboard/deployment.lock` | 部署与启动共用的 flock |
| `/root/pm-releases/<rev7>-<UTC>/`（东京 `/root/pm-relay-releases/`） | 每次部署的发布目录，`before/` 里是被替换的旧文件 |

行情录制（不再运行，格式供本机回测读旧数据）：每行一个盘口事件：`t` 接收时间、`a` 币、`m` marketId、`r` roundId、`q` 序号、`ue`/`de` 两边交易所时间、`ub`/`ua`/`db`/`da` 两边买一卖一、`ubl`/`ual`/`dbl`/`dal` 五档 `[价, 量]`。同一文件里还有成交行（feed 的 `last_trade_price`）：`{t,a,m,r,k:"t",tok:"u"|"d",p 价,s 量,side 吃单方向 BUY|SELL}`，盘口行没有 `k`。`zcat` 可读，正在写的当天文件末尾报 unexpected end of file 属正常。

秘密只在交易机：`E/.env` 和 `/root/.config/pm-system/account.json`（钱包、签名私钥、Relayer/Builder 凭据、RPC），只有代理和引擎读；`/root/.config/pm-system/agent.env`（`PM_BOX_ID`、实盘解锁、账户 RPC、转发端口，不含密钥值）；控制台机 pm-ire 每个账户一份 `/root/.config/pm-system/console-<id>.env`，只有 `PM_CONSOLE_PORT`、`PM_TRUST_ACCOUNT_PROXY`、`PM_AGENT_URL`、`PM_AGENT_BOX`、`PM_ACCOUNT_WALLET`（公开地址）；交易机的 `/root/.config/pm-system/relay.key`（转发 HMAC 密钥，东京同一份）；pm-ire 的 nginx 口令 `/etc/nginx/pm-console.htpasswd`；东京 `/root/.config/pm-system/relay.env`、`relay.key`。全部 600 权限，不进源码、日志、文档、浏览器。

## 部署与回滚

`python scripts/deploy.py <目标>`：`ireland`（pm-ire 的控制台和隧道）、`engine-a` / `engine-b` / `engine-c`（pm-a/b/c 的代理和引擎，按 `/root/.config/pm-system/box-id` 认机器）、`tokyo`（转发）；`all` 只是 `ireland` + `tokyo`。

1. 工作区里 `backend/engine`、`frontend/console`、`scripts`、`config` 有未提交改动就拒绝。本地用 `git archive HEAD` 在 `.deploy/<rev7>-build` 构建 `dist`，按目标打包（`regress/` 和 `src/` 不上线，`.env`、`results/`、`data/` 不进包），经 `ssh <别名> tar xzf -` 解到发布目录，再把脚本本身用 `ssh <别名> python3 - apply` 送过去执行。
2. pm-ire：拿 `data/dashboard/deployment.lock`；只有这台机器上有引擎进程才拒绝（交易机上的引擎照常交易，不用停）。装 `pm-console@.service`、`pm-tunnel@.service` 和 nginx 站点，停掉退役的 `pm-console`、`pm-agent` 单元；跑 `migrate_console_data.py`（只复制）。检查：三个控制台的状态、健康和页面地址 30 秒内都回 200。
3. 交易机：有活动的 `pm-engine-*`、`dist/cli/platform.js` 进程或代理说在跑就拒绝。装 `pm-agent`。检查：30 秒内代理 `/state` 能读、`box` 对、说没在跑。
4. 东京：只发 `dist` 和 package 文件到 `/root/pm-relay`，单元 `pm-relay.service`。检查：active 且无 `relay_error`，`--wait-status` 等 70 秒内 `sent` > 0。重启期间（约 10 秒）三台交易机只有 Bybit 直连。
5. 都一样：被覆盖或删除的文件先复制到发布目录的 `before/`；只删发布范围内不再发布的文件，`results/`、`node_modules/`、`.env`、`data/` 永不触碰；`package-lock.json` 变了才 `npm ci --omit=dev`。部署前记下每个单元是否启用、是否在跑（`unit_states`）；检查失败就从 `before/` 恢复文件，每个单元恢复成原来的样子（原来在跑的重新启动，原来没启用的不启用），然后非零退出。发布目录 `/root/pm-releases/<rev7>-<UTC>/`（东京 `/root/pm-relay-releases/`）。

一次性准备（Node 24、中继密钥、env 文件、nginx/certbot、防火墙、隧道钥匙）由 `setup-ireland` / `setup-tokyo` / `setup-engine` 打印，手动执行。

## 已知限制与延后

- 没有自动备份（见 ROADMAP）。控制台账本在 pm-ire，引擎状态、结算记录、运行记录在各台交易机，都只在一块盘上；旧 run 的 journal 在交易机 `results/archive/`。
- 研究数据都在本机 `E:/pm-backup/`（录制行情到 11-13、各交易所逐笔成交、research-* 脚本和结论）；predict.fun 历史在都柏林 `pm-new:/root/pf-history/`。
- 账本自己计算已结算盈亏的旧逻辑（`scripts/dashboard/ledger.py`）待官方数据连续稳定、没出现 `ledger` 回退后删除（见 ROADMAP）。
- 旧版本的记录（`stage` 为 `fak`/`rest`/`exit` 的订单、`lead_exit_shadow`）账本还会读，历史页和统计照算；引擎不再写（见 API.md「旧记录（只读）」）。
