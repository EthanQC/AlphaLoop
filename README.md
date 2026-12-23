# AlphaLoop

AlphaLoop 是一个个人、单用户的美股研究与决策平台：把资讯、行情和自己的判断放在一处，每一条判断都留下可回看的记录。它不是交易机器人，不会自动下单。

代码公开；部署是私有的，新产生的数据（持仓、账户、凭据、私人笔记）不进本仓库。仓库里现有的例外都是从旧树带来的：`legacy/reports/` 里历史上生成的报告（带有账户净资产和持仓一类的数字，报告里标为模拟盘；待删除，见 [`legacy/README.md`](legacy/README.md)），和 `knowledge/` 里的流程与模板笔记。

> **English.** AlphaLoop is a personal, single-user research and decision platform for US stocks. This repository is being rebuilt: the previous code base now lives in `legacy/` for reference only, and the root is a vendored snapshot of an MIT-licensed news engine that serves as the new skeleton. The finance work has not started yet. The code is public; the deployment is private and no new data is committed (old generated reports under `legacy/reports/` are leftovers awaiting deletion). Nothing here is financial advice. Nothing here places orders: the only code that can write to a broker is old code under `legacy/`, which is never installed or run, and no such code may be written, merged, enabled or run until the owner explicitly asks for it.

## 当前状态

重构进行中，目前只完成了仓库结构这一步。

- 旧代码（提交 `346dba1` 里除 `knowledge/` 以外的整棵树）搬进了 `legacy/`，只供查阅和逐块移植，不安装、不构建、不运行。
- 第三方资讯引擎以快照方式放在根目录，通过 `engine-upstream` 分支跟随上游；版本记录在 `ENGINE_VERSION`。
- `industry/`、`site/` 目前仍是引擎自带的示例内容，尚未改写成本项目自己的。
- 金融部分（行情、模型、判断台账、提醒）尚未开始。

## 目录

| 路径 | 内容 | 归属 |
| --- | --- | --- |
| `apps/`、`packages/`、`database/`、`tests/`、`scripts/`、`deploy/`、`assets/`、`docs/`（不含 `docs/alphaloop/`） | 资讯引擎：采集、筛选、归组、网页与 API | 引擎，随上游同步 |
| `industry/`、`site/`、`modules/` | 行业知识与提示词、站点配置、扩展模块 | 叠加层，由本项目改写 |
| `tools/` | 环境、检查、引擎同步脚本 | 自有 |
| `docs/alphaloop/` | 本项目自己的文档 | 自有 |
| `docs/upstream/` | 引擎原本的 `README.md` 与 `AGENTS.md` | 引擎 |
| `knowledge/` | 流程与模板笔记 | 自有 |
| `legacy/` | 重构前的旧树，见 `legacy/README.md` | 自有，最终清空 |
| `quant/`（尚未建立） | Python：行情数据、模型、判断台账、提醒 | 自有 |

给 Agent 和贡献者的规则（目录归属、交易安全规则、隐私、范围）在 [`AGENTS.md`](AGENTS.md)。

## 运行检查

需要 Node.js >= 24.22.1（含 npm）。`tools/env.sh` 依次尝试：

1. 环境变量 `ALPHALOOP_NODE_HOME` 指向的安装目录（里面有 `bin/node` 和 `bin/npm`）；设了就只用它。
2. `PATH` 上已有的 Node.js：版本够新、旁边的 npm 能运行就直接采用（nvm、发行版软件包、Homebrew、CI 镜像都属于这种）。
3. `~/.local/share/node-v24.*-linux-x64` 下的官方二进制包，取最新的一个放到 `PATH` 最前。

```bash
. tools/env.sh
tools/check.sh
```

`tools/check.sh` 依次执行类型检查、网页构建、免数据库测试和架构测试。它不跑需要数据库的测试（`npm test`，需要 PostgreSQL 17 服务端和 17 版的 `pg_dump`、`pg_restore`）、浏览器测试和 Docker 构建，脚本开头有完整说明。

- 数据库测试怎么跑、用 docker compose 启动前必须改的设置：[`docs/alphaloop/running.md`](docs/alphaloop/running.md)。
- 引擎如何跟随上游更新：[`docs/alphaloop/engine-sync.md`](docs/alphaloop/engine-sync.md)。

## 许可与署名

- **引擎代码**的版权归其作者数字生命卡兹克所有，按 MIT 许可证使用，见 [`LICENSE`](LICENSE) 和 [`NOTICE`](NOTICE)。上游仓库：<https://github.com/KKKKhazix/AIHOT>。字体等第三方素材各有自己的许可，同见 `NOTICE`。
- 本项目不使用上游站点的名字和 Logo 作为自己的名称或标识（`NOTICE` 写明这两样不在 MIT 许可范围内）。`site/` 里目前还留着引擎自带的示例站文件，尚未改写。
- **仓库所有者自己的代码**（`tools/`、`docs/alphaloop/`、`knowledge/`、`legacy/` 以及将来的 `quant/` 等）采用什么许可证：由仓库所有者决定（to be decided by the owner），目前尚未决定。根目录的 `LICENSE` 文件是引擎的许可证文本。
