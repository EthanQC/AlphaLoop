# AlphaLoop：给 Agent 的说明

## 1. 这是什么

AlphaLoop 是一个个人、单用户的美股研究与决策平台，正在本仓库内重建。代码公开；部署和全部数据都是私有的，不进仓库。

当前状态：旧代码整体搬进了 `legacy/`；根目录换成了第三方资讯引擎的快照作为新骨架；金融部分尚未开始。

## 2. 目录与归属

动手前先确认要改的路径属于哪一类。

| 类别 | 路径 | 怎么改 |
| --- | --- | --- |
| ENGINE：引擎，来自上游 | `apps/`、`packages/`、`database/`、`tests/`、`scripts/`、`deploy/`、`assets/`、`docs/`（含 `docs/upstream/`，不含 `docs/alphaloop/`）、`Dockerfile`、`docker-compose.yml`、`package.json`、`package-lock.json`、`tsconfig.base.json` 和各 workspace 的 `tsconfig.json`、`.env.example`、`ENGINE_VERSION`、`LICENSE`、`NOTICE` | 只有两条路：`tools/sync-engine.sh`（经 `engine-upstream` 分支合入），或一个提交信息以 `engine-patch:` 开头并写明原因的提交。`LICENSE` 与 `NOTICE` 必须保留，不改。 |
| OVERLAY：叠加层 | `industry/`、`site/`、`modules/` | 归我们重写。上游对这些路径的改动随合并到达，冲突由人手工移植。 |
| OWN：自有 | `tools/`、`docs/alphaloop/`、`knowledge/`、`legacy/`，根目录的 `AGENTS.md`、`CLAUDE.md`、`README.md`，以及将来的 `quant/`（Python，uv：行情数据、模型、判断台账、提醒） | 正常开发。 |

- `.gitignore` 和 `.dockerignore` 是引擎文件，末尾追加了我方段落；只改我方段落。
- 现在携带的引擎补丁列在 `docs/alphaloop/engine-sync.md`。每多一个补丁，每次同步就多一处可能的冲突，能不加就不加。
- 新增顶层目录：不要叫 `clients`、`ops`、`reference`（引擎测试会扫描这些名字）；里面如果有 TS/JS、测试文件或 `.env.example`，要同时加进守卫范围补丁（`tests/source-checks.ts`）和 `.dockerignore`。
- `quant/` 不进根目录的 npm workspace。

## 3. 交易安全宪法

以下三小节原文照录自重构前的 `AGENTS.md`（现为 `legacy/AGENTS.md`），一条不删、不弱化。规则约束的是职责，不是文件名：其中提到的组件（`broker-executor`、OpenClaw、飞书接入、SQLite 账本）目前只存在于 `legacy/` 且不运行，将来承担同样职责的任何新代码同样受约束。要改其中任何一条，只能由仓库所有者明确修改本节，Agent 不得自行解释或放宽。

### Hard Rules

- Never auto-submit real-money orders.
- Real-money flows stop at structured advice cards and explicit human review.
- Do not write broker credentials, OAuth tokens, or SSH private keys into memory or reports.
- Keep trading facts in SQLite. Workspace Markdown is a context layer, not a ledger.
- Only the local `broker-executor` (now `legacy/apps/broker-executor`, not installed or run) may translate order tickets into broker writes.
- Options are analysis-only inputs. Option execution stays disabled permanently.
- OpenClaw may run with `agents.defaults.sandbox.mode=off` only inside the local trusted-user boundary.
- Live execution and option automation remain disabled even if an environment variable is misconfigured.
- Official Longbridge paper execution requires `LONGBRIDGE_ACCOUNT_MODE=paper`, `LONGBRIDGE_OFFICIAL_PAPER_ENABLED=true`, and `ALLOW_LIVE_EXECUTION=false`.
- Feishu group access must stay allowlisted; untrusted group members must not trigger high-risk tools.
- OpenClaw paper budget stays <= 10% of total assets, enforced server-side against a fresh snapshot.
- Exactly one process holds the Feishu event connection; callbacks are acknowledged within seconds and processed asynchronously.

### Reporting

- Every automated paper execution must produce a per-trade report.
- Every trading day must produce a daily report.
- Every rule proposal must include old-vs-new rule comparisons and explicit human activation.

### Human Control

- Any live advice marked high-risk requires a second confirmation step.
- Rules merged through CI remain inactive until explicit activation.
- If model auth, broker auth, or channel auth is unhealthy, degrade safely and stop autonomous actions.

### 重构后新增

叠加在以上规则之上，只会更严：

- 在仓库所有者明确提出之前，不启用任何下单（提交订单）代码。
- 长桥美股（LBUS）账户没有模拟盘环境，“paper” 标志并不能阻止真实下单。任何具备下单能力的代码，必须先向券商本身核实账户类型。
- 券商凭据只放在 `quant/.env`，绝不放进根目录的 `.env`：docker compose 会把根 `.env` 整个注入引擎容器。

## 4. 隐私

本仓库是公开的。任何提交都不得包含个人数据：

- 持仓、账号、盈亏、资金规模；
- 令牌、密钥、cookie、任何凭据；
- 仓库所有者的姓名、邮箱；
- 带用户名的绝对路径（写成 `~/...` 或相对路径）；
- 仓库外私有上下文目录里的任何内容，以及 `knowledge/notes/private-repo/` 里的内容。

示例和测试数据一律用编造的值。拿不准是否算个人数据，就不提交，先问。

## 5. 范围纪律

- 单用户。不做多成员、权限分级、邀请之类的功能。
- 不写安装器，不搭运维脚手架。
- 新增一个常驻服务或一个外部数据源，要写明理由，并尽可能同时拿掉一个别的。
- 语言模型从不输出价格或概率。数字来自确定性代码，展示时带上证据等级：规则 / 回测 N / 前瞻 N。
- 展示给所有者的每一条判断，都连同信息时间和当时价格追加写入台账；台账只追加，不改写。

## 6. 常用命令

```bash
. tools/env.sh     # 把 Node.js 24.x（>= 24.22.1，含 npm）放到 PATH 最前；之后才能用 npm
tools/check.sh     # 类型检查、网页构建、免数据库测试、架构测试；脚本开头写明了它不跑什么
```

- 数据库测试不在 `tools/check.sh` 里：需要 PostgreSQL 17，`DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/<name>_test npm test`（库名必须以 `_test` 或 `_ci` 结尾）。
- 引擎同步：`tools/sync-engine.sh <上游提交 sha>`，它在合并之前停下。完整流程见 `docs/alphaloop/engine-sync.md`。
- 分支：在 `reborn` 上工作；`engine-upstream` 只由同步脚本写入；不要改 `main`。

## 7. 上游文档

`docs/upstream/AGENTS.md` 是引擎自己的说明，改 ENGINE 或 OVERLAY 路径之前必须先读，再按任务读 `docs/` 里对应的文档。它与本文件冲突时，以本文件为准。

引擎的名字和 Logo 不在其许可范围内（见 `NOTICE`），不得用作本项目的名称或标识。

## 8. legacy/

只供查阅和逐块移植：里面的东西不安装、不构建、不测试、不运行。规则和待移植清单见 `legacy/README.md`。
