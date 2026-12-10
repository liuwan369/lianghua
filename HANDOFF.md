# 交接

当前状态和服务器的特殊情况。规则和命令看 [AGENTS.md](AGENTS.md)，系统结构看 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 用户

操盘人，用中文沟通，懂交易、不写代码，会逐条追问逻辑，经常指出算错的地方（多数时候他是对的）。原则："宁可少交易，也不能因为交易多而亏钱"。账户的设置由他自己改、自己启动；不经他要求不启动、不停止账户。

## 当前状态（2026-12-02）

三个账户 12-02 15:32 由用户在网页上停下，等用户自己再启动。12-05 pm-ire 和三台交易机部署 582586d（删按优势定股数、成交流模拟记录、「信号对比」页）；东京转发是 9dd1f7a（已发四路，含币安现货）。12-02 19:30 按实盘复查（STRATEGY.md 第 3~5 节）发布新设置：没买到后再试 2 → 0、优势下限 −0.02 → 不限、再试时同方向不看开盘线关；三台交易机的配置文件已确认。

| | 账户 1（`pm-a`） | 账户 2（`pm-b`） | 账户 3（`pm-c`） |
|---|---|---|---|
| 设置版本 | r49 | r14 | r19 |
| 每场股数 | 5 | 5 | 10 |
| 开盘线范围 | ±4 bp | ±6 bp | ±6 bp |

其余设置三个账户一样：限价加价 0.04、卖价 0.10~0.65、优势下限不限、行情太乱就暂停开、没买到后不再试、挂单 5 秒、开盘后 30~265 秒、单场预算 20、总预算 60、每日亏损上限 40、盈利保护每赚 20 抬 10、三家交易所 + 东京转发、只开 Bybit 直连。每项的意思见 [STRATEGY.md](STRATEGY.md)。

## 在观察的

- 只记录运行（12-05 起）：账户停着也能收数据。实盘页「启动（只记录）」跑引擎，不下单、不签名、不结算；2bp 每个信号的完整判决和成交流都记进账本，统计页不算这次。详见 STRATEGY.md「只记录运行」。
- 信号源可切换（12-07 起）：设置里「信号源」选 2bp 或成交流（默认 0.5 秒 / 40 BTC），另一个只记录不下单，下次启动生效。三个账户都还是 2bp；用户决定直接小额实盘看真数据，**切到成交流和启动都由用户自己做**。用户开了以后核对第一张成交流单（journal `signal_source: flow`、限价、股数、统计页分得开）。规则见 STRATEGY.md「信号源」。
- 成交流对比（12-04 ~ 12-07）已删：引擎不再模拟记录 10 组，控制台没有「信号对比」页了（用户：功能太多太耗费资源）。旧数据在交易机 journal（`lead_flow_round`）和爱尔兰账本 `flow_signals` 表里，没删；要删先问用户。删前两天的结论见 STRATEGY.md「成交流信号」。
- 卖价下限 0.10（12-02 10:50 起）：几天后用实盘盈亏看挡掉了多少单、有没有变好。统计页跳过原因里的「卖价低于下限」就是它挡掉的。
- 账户 3 的 10 股和账户 1、2 的 5 股，开盘线 ±4 和 ±6：按信号配对比较。
- 交易所变慢：11-27 23 点（北京）CLOB 维护后，所有人的下单回复从 700~800 ms 变成 1100~1600 ms，买到率跟着下降；Polymarket 的新撮合 NEX 在测试中，BTC 5 分钟盘还在 V1。
- Polymarket Protocol V2：代码在 ARCHITECTURE.md「结算 / Polymarket Protocol V2」，等官方公布 BTC 切换日期。

## 服务器的特殊情况

- Lightsail 没有静态 IP：面板上「停止」再「启动」IP 会变。交易机 IP 变了，要改三处：本机 `~/.ssh/config`、pm-ire 的 `/root/.ssh/tunnels.config` 里的 `HostName`、东京 `/root/.config/pm-system/relay.env` 的 `PM_RELAY_TARGET_HOST`。
- **东京 IP 变了**（12-05：52.195.223.179 → 54.250.246.15；12-11：→ 54.199.128.112，和爱尔兰同时被 AWS 重启，约 4 小时没收到转发；三台交易机约 6 小时没收到转发，引擎仍显示行情正常，因为 Bybit 直连还通；币安、OKX、币安现货只走东京，全断）：每台交易机改两处，`/etc/nftables.conf` 里放行 47001 的来源 IP（TCP、UDP 各一行，改完 `nft -c -f` 检查再 `nft -f` 加载），`/root/.config/pm-system/agent.env` 的 `PM_RELAY_ALLOW_IP`（这个文件是 Windows 换行，替换别带行尾锚点），然后 `systemctl restart pm-agent`（代理启动时读这个文件），再启动引擎；本机还有 `~/.ssh/config`、`scripts/deploy.py` 的 `TOKYO_IP`。建议在 Lightsail 面板给东京绑静态 IP（绑在运行中的实例上免费）。
- **爱尔兰控制台 IP 变了**（12-11：3.254.138.119 → 54.74.238.125）：网址是 IP 拼出来的（sslip.io），旧网址立刻打不开，交易不受影响（交易机不连控制台，是控制台经隧道去拉）。要改：本机 `~/.ssh/config` 的 pm-ire；新证书 `certbot certonly --webroot -w /var/www/html -d <新-IP-用横线>.sslip.io`（先签证书、再改 nginx，否则 nginx 起不来）；`/etc/nginx/sites-available/pm-console` 里的网址和证书路径，`nginx -t` 后 reload；仓库 `config/pm-console-nginx.conf`、`scripts/deploy.py` 的 `SITE`/`IRELAND_IP`、README。隧道（pm-ire 去连交易机）不用改。建议也给 pm-ire 绑静态 IP。
- pm-ire、pm-a/b/c 不在同一个 AWS 账户，没有内网，走公网（都在 eu-west-1，延迟约 1 ms）。交易机的防火墙（nftables）只开 22（SSH，只认钥匙）和 47001（只收东京 54.199.128.112 的转发）。
- pm-ire 是 2 核可突发 CPU，保底每核 20%：积分用光会被限速，直连行情会卡，所以只开 Bybit 直连、账户 60 秒读一次。pm-a 比 pm-b 慢约两成（所在物理机忙，不是代码）。
- 伦敦 `pm-rec` 是 t3.micro（945 MB + 2 GB swap），只跑录制，别在上面分析。数据在 `/root/rec/data/<UTC 日>/`，留 10 天；本机 `bash backend/engine/scripts/recorder/pull-rec.sh` 拉到 `E:/pm-backup/rec-london/`。
- 都柏林旧机器 `pm-new`（本机走代理 127.0.0.1:10808）只做研究下载：predict.fun 的 key 在 `/root/.config/pm-system/predictfun.key`，历史在 `/root/pf-history/`。
- Baxet `pm-baxet-retired` 11-21 退役，`deploy.py` 拒绝往它部署。

## 本机的数据

- `E:/pm-backup/rec-london/`：伦敦录制（11-19 起，盘口 `pm-*`、Bybit `by-*`、币安 `bn-*`、OKX `ok-*`、`meta-*`）。
- `E:/pm-backup/market-history/btc/`：旧的盘口录制（10-05~11-13）。
- `E:/pm-backup/bybit-trades/`、`binance-futures-aggtrades/`、`okx-swap-trades/`：逐笔成交（次日发布，下载走代理）。
- `E:/pm-backup/live/day-<月日>/`：每次分析的脚本和拉下来的实盘订单（`lead-<账户>.json`，用 `aws-probe/pull-orders.py` 拉）。
- 谁赢：官方 `https://gamma-api.polymarket.com/events?slug=btc-updown-5m-<场次>` 的 `outcomePrices`（带 `User-Agent: curl/8`）；官方按 Chainlink 价结算。实收手续费：Data API `/v2/activity` 的 `usdc_size − size × price`。

## 其他

记忆目录 `C:\Users\Administrator\.claude\projects\c--Users-Administrator-Desktop-polymarket\memory\` 有更多背景：每次研究的结论、账本口径、时区、费率等。改参数前先看对应的研究条目。
