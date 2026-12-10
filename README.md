# Polymarket 五分钟币安领先系统

真钱实盘系统：在 Polymarket 的 BTC 5 分钟涨跌盘（`btc-updown-5m-<roundId>`）上跑 `binance-lead` 策略。Bybit / 币安 / OKX 任一家 BTC 永续合约成交价在很短时间内明显涨或跌，就在 Polymarket 上买同方向那一边，持有到结算。三个账户各跑一份，设置可以不同，方便对比。规则和每项设置见 [STRATEGY.md](STRATEGY.md)。

## 服务器

| 机器 | 地址 | 跑什么 |
|---|---|---|
| `pm-ire` 爱尔兰 | 54.74.238.125（12-11 起，之前 3.254.138.119） | 三个账户的控制台（网页）和到交易机的隧道，不交易、没有私钥 |
| `pm-a` / `pm-b` / `pm-c` 爱尔兰 | 63.35.183.205 / 54.217.184.66 / 34.253.90.237 | 账户 1 / 2 / 3 的交易引擎和代理，私钥只在各自机器上 |
| `pm-tokyo` 东京 | 54.199.128.112（12-11 起，之前 54.250.246.15） | 转发：收三家交易所成交，签名后发给三台交易机 |
| `pm-rec` 伦敦 | 16.60.186.91 | 录制盘口和成交，供本机回放 |

网页：https://54-74-238-125.sslip.io/ （nginx basic auth），每个账户在 `/acct/<编号>/console/` 下，有总览、实盘、统计、历史、设置五页，左边栏切换账户。

## 目录

- `backend/engine/`：TypeScript 交易引擎、东京转发、账户读取器、录制器（Node ≥ 24）。
- `scripts/`：控制面 `system-dashboard-server.py`、账本和读模型 `dashboard/`、交易机代理 `engine_agent.py`、部署 `deploy.py`、录制回放 `backtest.py`。
- `frontend/console/`：控制台页面，由控制面托管。
- `config/`：账户列表、systemd 单元、nginx 配置。

## 文档

| 文档 | 写什么 |
|---|---|
| [AGENTS.md](AGENTS.md) | 工作规则和常用命令（构建、测试、部署、推送、登录服务器） |
| [HANDOFF.md](HANDOFF.md) | 当前状态：各账户设置版本、在查的问题、服务器的特殊情况 |
| [STRATEGY.md](STRATEGY.md) | 交易规则，每项设置的默认值和实盘值 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 进程、数据流、风控、结算、文件、部署和回滚 |
| [API.md](API.md) | 控制台接口和交易机代理接口 |
| [ROADMAP.md](ROADMAP.md) | 还没做的、在观察的，和已完成的 |
