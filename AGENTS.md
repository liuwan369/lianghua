# 工作规则

本仓库是 Polymarket 五分钟币安领先（binance-lead）实盘系统，真钱。这一份是规则和常用命令的唯一出处；系统是什么看 [README.md](README.md)，当前状态看 [HANDOFF.md](HANDOFF.md)。

## 铁律

- 禁止过度工程化、过早抽象：先写具体可用的代码，不为假想需求留扩展点。
- 禁止流程主义、审计驱动开发：不拿报告、清单、评审文档代替改代码。
- 禁止用安全门槛替代交付：拦住不显示不是修复，要交付能用的行为。
- 分轻重缓急：先修会亏钱、会漏单、会卡交易的问题。
- 热路径用最快的实现；动手前查业界做法对照。
- 对话用中文，简洁明了。**每一条回复从第一个字到最后一个字都用中文**，包括表格、标题、结论；跑完回测或长时间工具后的第一条回复最容易写成英文，发出前先检查。代码名、文件路径、提交号可以保留原样。
- 系统只有一份：新的替换旧的，旧代码、旧脚本、旧文档在同一个或紧接着的提交里删干净。读旧运行记录、旧状态文件要用的兼容代码保留。
- 服务器上的运行数据（journal、账本、状态文件、结算记录、发布备份、录制行情）删了回不来：先列清单和影响，用户同意后再删。
- 小额实盘验证必须用户明确同意后才跑；不经用户要求不启动、不停止账户。
- 秘密（私钥、API 凭证、控制密码、basic auth 口令）不进源码、日志、文档、浏览器，也不在对话里打印。
- 修 bug 先写测试：测试在旧代码上失败，修好后通过。
- 策略结论拿真实数据说话，同一口径、同一时段、按信号去重，前后两半都要成立；规则逐条和用户确认后才写进 [STRATEGY.md](STRATEGY.md)。
- 改了架构或接口，同步更新 [ARCHITECTURE.md](ARCHITECTURE.md) / [API.md](API.md)；改页面布局先截图给用户看。

## 命令

- 构建：`cd backend/engine && npm run typecheck && npm run build`
- 测试（没有框架，逐个运行，退出码 0 即通过）：
  - 引擎：`node backend/engine/scripts/regress/<名字>.mjs`（先 build）
  - 控制台和部署：`python scripts/regress/<名字>.py`
  - 页面：`node frontend/console/regress/<名字>.mjs`
- 部署：先提交，再 `python scripts/deploy.py <目标>`，只部署已提交的 HEAD，部署路径下有未提交改动就拒绝。
  - `ireland`：三个控制台和隧道，不用停账户。
  - `engine-a` / `engine-b` / `engine-c`：交易机代理和引擎；引擎在跑就拒绝，所以先在场末（开盘后 272 秒左右）停账户，部署完再启动。
  - `tokyo`：转发；重启约 10 秒，选一场开盘后 266 秒以后不下单的时段。
  - `all` 只是 `ireland` + `tokyo`，交易机必须单独点名。
  - `--dry-run` 只构建并列出远端步骤；`setup-ireland` / `setup-tokyo` / `setup-engine` 打印一次性准备步骤。
- 推送：`git -c http.proxy=http://127.0.0.1:10808 push origin main`（直连会被重置）。
- 服务器（`~/.ssh/config` 里的名字）：
  - `pm-ire`：控制台；控制面只在本机 `127.0.0.1:18766/18776/18786`（账户 1/2/3），GET 可以直接 `curl`。
  - `pm-a` / `pm-b` / `pm-c`：账户 1/2/3 的交易机。
  - `pm-tokyo`：转发；`pm-rec`：伦敦录制；`pm-new`：都柏林旧机器，只做研究下载。
  - `pm-baxet-retired`：已退役，不部署、不启动任何东西。
- 写操作（启动、停止、发布设置）走 nginx：本机 `E:/pm-backup/aws-probe/pm-cmd.py`、`pm-set.py`，口令从 stdin 读 `.console_user` / `.console_pw`，不打印。
- 在服务器上跑脚本：写成本地文件 `scp` 过去再执行，跑完删掉。长任务用 `setsid nohup ... &`；**不要用 `pkill -f <名字>`**（会把 ssh 自己一起杀掉，查 pid 再 kill）。分析一律在本机跑，不在交易机上跑。
- 本机：Windows 下 bash 和 python 的 `/tmp` 不是同一个目录，临时文件放项目里的 `.deploy/`；`python` 是 3.14（带 numpy），`python3` 没有。

## 去哪看

- 策略：`backend/engine/src/strategies/binance-lead.ts`
- 信号：`backend/engine/src/live/feeds/binance-trades.ts`（检测器）、`lead-trades.ts`（三家交易所 + 东京转发）
- 下单与风控：`backend/engine/src/platform/core.ts`、`platform/polymarket.ts`、`live/clob/client.ts`
- 引擎入口：`backend/engine/src/cli/platform.ts`；转发入口：`cli/relay.ts`
- 交易机代理：`scripts/engine_agent.py`
- 控制面：`scripts/system-dashboard-server.py`；账本：`scripts/dashboard/ledger.py`；设置校验：`scripts/dashboard/strategy_config.py`
- 页面：`frontend/console/`
- 部署：`scripts/deploy.py`；systemd 和 nginx：`config/`
