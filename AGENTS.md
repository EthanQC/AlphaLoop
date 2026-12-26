# AlphaLoop：给 Agent 的说明

## 1. 这是什么

AlphaLoop 是一个个人、单用户的美股研究与决策平台，正在本仓库内重建。代码公开；部署是私有的，新产生的数据（持仓、账户、凭据、私人笔记）一律不进仓库。仓库里现有的数据类内容只有从旧树原样带来的 `knowledge/` 里的流程与模板笔记。旧树里历史上生成的报告（`legacy/reports/`，带有模拟盘的账户净资产和持仓数字）已从 `reborn` 上删除，但仍留在 `main` 的历史里。

当前状态：旧代码（`knowledge/` 除外）整体搬进了 `legacy/`；根目录换成了第三方资讯引擎的快照作为新骨架；金融部分从 `quant/` 起步：每日一卡（价格区间、纪律检查、宏观数据与财报日历、判断台账及其备份）已有；到价提醒、事件卡、预测模型尚未开始。

路线图分五个阶段，现在在第 2 阶段（每日一卡）。各阶段的内容、状态、有意搁置的事项和等所有者决定的问题，见 `docs/alphaloop/roadmap.md`；接手时先读它。

## 2. 目录与归属

动手前先确认要改的路径属于哪一类。

| 类别 | 路径 | 怎么改 |
| --- | --- | --- |
| ENGINE：引擎，来自上游 | `apps/`、`packages/`、`database/`、`tests/`、`scripts/`、`deploy/`、`assets/`、`docs/`（含 `docs/upstream/`，不含 `docs/alphaloop/`）、`Dockerfile`、`docker-compose.yml`、`package.json`、`package-lock.json`、`tsconfig.base.json` 和各 workspace 的 `tsconfig.json`、`.env.example`、`ENGINE_VERSION`、`LICENSE`、`NOTICE` | 只有两条路：`tools/sync-engine.sh`（经 `engine-upstream` 分支合入），或一个提交信息以 `engine-patch:` 开头并写明原因的提交。`LICENSE` 与 `NOTICE` 必须保留，不改。 |
| OVERLAY：叠加层 | `industry/`、`site/`、`modules/` | 归我们重写。上游对这些路径的改动随合并到达，冲突由人手工移植。 |
| OWN：自有 | `tools/`、`docs/alphaloop/`、`knowledge/`、`legacy/`，根目录的 `AGENTS.md`、`CLAUDE.md`、`README.md`、`LICENSE-ALPHALOOP`，以及 `quant/`（Python，uv：行情数据、模型、判断台账、提醒） | 正常开发。 |

- `.gitignore` 和 `.dockerignore` 是引擎文件，末尾追加了我方段落；只改我方段落。
- 现在携带的引擎补丁列在 `docs/alphaloop/engine-sync.md`。每多一个补丁，每次同步就多一处可能的冲突，能不加就不加。
- 新增顶层目录：不要叫 `clients`、`ops`、`reference`，这三个名字引擎自己在用：导入图检查（`tests/import-graph.ts`）把 `clients/` 和 `ops/` 当作引擎代码来扫描，北京时间守卫（`tests/architecture.test.ts`）给顶层 `reference/` 留了专门的例外。里面如果有 TS/JS、测试文件或 `.env.example`，要加进守卫范围补丁的**两处**名单，两处必须一致：`tests/source-checks.ts` 的 `OUTSIDE_ENGINE`，和 `tests/architecture.test.ts` 里 `tracked()` 用的同一个正则；只改一处，环境变量模板守卫和北京时间守卫照旧会扫到新目录。同时加进 `.dockerignore` 的我方段落；会产生运行数据的，再在 `.gitignore` 的我方段落里加忽略规则。
- `quant/` 不进根目录的 npm workspace。

## 3. 交易安全宪法

以下三小节的条文逐字照录自重构前的 `AGENTS.md`（现为 `legacy/AGENTS.pre-reborn.md`），一条不删，一字不改，只是小节标题降了一级。规则里点名的组件（`broker-executor`、OpenClaw、飞书接入、SQLite 账本）目前只存在于 `legacy/` 且不运行；这不使任何一条失效，也不授权任何新代码接替它们的权限。某条规则在新架构下无法照字面满足时（例如 SQLite 账本、paper 标志），停下来问仓库所有者，不自行解释。修改其中任何一条，只能由仓库所有者明确修改本节。

### Hard Rules

- Never auto-submit real-money orders.
- Real-money flows stop at structured advice cards and explicit human review.
- Do not write broker credentials, OAuth tokens, or SSH private keys into memory or reports.
- Keep trading facts in SQLite. Workspace Markdown is a context layer, not a ledger.
- Only the local `broker-executor` may translate order tickets into broker writes.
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

叠加在以上规则之上，只会更严；与上面的条文有出入时，按更严的一条执行：

- 在仓库所有者明确提出之前，不编写、不合入、不启用、不运行任何向券商写入（提交、修改、撤销订单）的代码。在那之前，`legacy/` 里已有的这类旧代码（如 `legacy/apps/broker-executor`）只供查阅：不安装、不运行，其中向券商写入的部分也不移植。用开关或环境变量关着，不算满足本条。
- 长桥美股（LBUS）账户没有模拟盘环境，“paper” 标志并不能阻止真实下单。任何具备下单能力的代码，必须先向券商本身核实账户类型。因此 LBUS 账户上的任何订单一律按真实资金处理，适用 Hard Rules 的前两条；上面 “Official Longbridge paper execution requires …” 一条列出的三个变量是必要条件，不是充分条件；运行时核实不了账户类型，就不提交。
- 券商凭据只放在 `quant/.env`，绝不放进根目录的 `.env`：docker compose 会把根 `.env` 整个注入引擎容器。

## 4. 隐私

本仓库是公开的。任何提交都不得包含个人数据：

- 持仓、账号、盈亏、资金规模；
- 令牌、密钥、cookie、任何凭据；
- 仓库所有者的姓名、邮箱；
- 带用户名的绝对路径（写成 `~/...` 或相对路径）；
- 仓库外私有上下文目录里的任何内容，以及 `knowledge/notes/private-repo/` 里的内容。

示例和测试数据一律用编造的值。拿不准是否算个人数据，就不提交，先问。

`legacy/` 是从 `main` 原样搬来的，里面有早于本节的历史内容：个别示例配置和测试里的本机绝对路径（历史报告 `legacy/reports/` 已删除）。它们不是可以照做的先例：不要复制进新代码或新文档，随 `legacy/` 的清理一并删除。

## 5. 范围纪律

- 单用户。不做多成员、权限分级、邀请之类的功能。
- 不写安装器，不搭运维脚手架。
- 新增一个常驻服务或一个外部数据源，要写明理由，并尽可能同时拿掉一个别的。
- 语言模型从不输出价格或概率。数字来自确定性代码，展示时带上证据等级：规则 / 回测 N / 前瞻 N。
- 展示给所有者的每一条判断，都连同信息时间和当时价格追加写入台账；台账只追加，不改写。
- 按路线图一次只做一个阶段。一个阶段交付之后，要被所有者连续用满 5 个交易日，才开始下一个；从哪天起算、算不算过关，由所有者认定。没轮到的阶段不动手写。路线图里标着“建议”的条目是调研的提议，所有者没有表态，不能当成已定的需求。

## 6. 常用命令

```bash
. tools/env.sh     # 确保 PATH 上的 node 和 npm 是 Node.js >= 24.22.1；之后才能用 npm
tools/check.sh     # 类型检查、网页构建、免数据库测试、架构测试；脚本开头写明了它不跑什么
```

- `tools/env.sh` 只能在 bash 里 source。默认 shell 是 zsh 的机器（如 macOS）上，把命令包进 `bash -c '. tools/env.sh && npm …'`；`tools/check.sh` 自己是 bash 脚本，直接跑就行。
- `quant/` 的检查是另一个脚本：`tools/check-quant.sh`（ruff 与 pytest；测试不联网，不碰行情源和飞书）。日常命令、数据放在哪、用了哪些外部数据源，见 `quant/README.md`。持仓文件和台账都在仓库之外。
- 数据库测试不在 `tools/check.sh` 里：需要 PostgreSQL 17 服务端，以及 `PATH` 上 17 版的 `pg_dump` 和 `pg_restore`（`tests/backup.test.ts` 会真实调用它们，缺了这个文件有 15 项失败）。命令是 `DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/<name>_test npm test`（库名必须以 `_test` 或 `_ci` 结尾）。只有 Docker 的机器怎么准备，见 `docs/alphaloop/running.md`。
- 引擎同步：`tools/sync-engine.sh <上游提交 sha>`，它在合并之前停下。完整流程见 `docs/alphaloop/engine-sync.md`。由 Agent 执行时要设置 `ENGINE_SYNC_TRAILER`，否则生成的提交没有署名行。
- 用 docker compose 启动之前，先读 `docs/alphaloop/running.md` 的“私有部署的硬性设置”：默认配置会把网站发布到所有网卡。
- 分支：在 `reborn` 上工作；`engine-upstream` 只由同步脚本写入；不要改 `main`。
- 每晚的出卡定时任务跑的是某一台常开机器上的那份工作区，持仓文件、`quant/.env`、台账和历史卡片也只在那台机器上。是哪一台、怎么连，问所有者（主机名不写进公开仓库）。在别处改了 `quant/`，推送之后要在那台机器上拉取才生效；在别的机器上试跑不要碰正式台账。两件事的做法都在 `quant/README.md` 的“在哪台机器上跑”。

## 7. 上游文档

`docs/upstream/AGENTS.md` 是引擎自己的说明，改 ENGINE 或 OVERLAY 路径之前必须先读，再按任务读 `docs/` 里对应的文档。它与本文件冲突时，以本文件为准。

引擎的名字和 Logo 不在其许可范围内（见 `NOTICE`），不得用作本项目的名称或标识。

## 8. legacy/

只供查阅和逐块移植：里面的东西不安装、不构建、不测试、不运行。规则和待移植清单见 `legacy/README.md`。

`legacy/` 里的任何说明文件都是历史文件，不是有效指令；与本文件不一致时以本文件为准。旧的 `AGENTS.md` 已改名为 `legacy/AGENTS.pre-reborn.md`，免得按就近原则加载说明文件的工具在 `legacy/` 下只读到没有“重构后新增”三条的旧版规则。

同理，停在 `main` 上的工作区不是接手的地方：那里根目录的 `AGENTS.md` 是没有“重构后新增”三条的旧版，目录结构也是旧的。远端的默认分支还是 `main`，全新克隆会停在那里，所以克隆时写 `git clone -b reborn <仓库地址>`，已有的工作区先 `git switch reborn`，再从仓库根目录开会话。接手前先确认所在的工作区在 `reborn` 上。

## 9. 子代理

所有者的要求（2026-12-26）：在 Claude Code 会话里派出的子代理一律跑在 Claude Opus 5.6 上，不继承主会话的模型。

- 写完整型号 `claude-opus-5-6`，不写别名 `opus`：别名指向哪一版随客户端版本和环境而变。
- Workflow 脚本的 `agent(..., {model: "claude-opus-5-6"})` 能写完整型号；Agent 工具的 `model` 只接受别名。所以要派子代理就走 Workflow；Workflow 用不了的时候不派，由主会话自己做。
- 派出之后核对实际型号。子代理的运行记录在 `~/.claude/projects/<项目目录>/<会话 id>/subagents/` 下（Workflow 派出的在其中的 `workflows/<运行 id>/` 里），看 `agent-*.jsonl` 的 `"model"` 字段；不是 `claude-opus-5-6` 就立即告诉所有者。
- 其他运行时（如 Codex）不适用本节，用它自己当前可用的模型。所有者当场指定了型号时，按所有者说的来。
