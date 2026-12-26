# legacy/

这里是重构前的完整旧树：提交 `346dba1` 时仓库根目录下除 `knowledge/` 以外的全部内容，原样搬入，只为查阅和逐块移植而保留。

**这里的任何东西都不会被安装、构建、测试或运行。** 根目录的 workspace、tsconfig、检查脚本和 Docker 构建上下文都不包含本目录。

说明：有两个文件改了名，内容未动，其余路径与 `346dba1` 一致。

- 旧的根 `README.md` → `README.pre-reborn.md`，给本文件让位。
- 旧的根 `AGENTS.md` → `AGENTS.pre-reborn.md`。它的全部条文已逐字写进根 `AGENTS.md` 第 3 节；改名是为了不让按就近原则加载 `AGENTS.md` 的工具把这份缺少新增规则的旧版当成有效指令。

## 规则

1. 移植 = 在新结构里重写，不是把文件搬回去。
2. 一块内容移植完成后，从 `legacy/` 里删掉对应的旧文件。
3. 判断为不值得移植的内容，同样直接删掉。
4. `legacy/` 最终必须清空并移除；它不是长期归档，历史在 git 里。

## 待移植候选

只列下面这些；清单之外的内容默认不移植。

| 候选 | 旧位置（供查阅） |
| --- | --- |
| 交易安全规则（已写入根 `AGENTS.md`） | `AGENTS.pre-reborn.md` |
| action / watch / quiet 三态决策卡的数据契约，含 `whyShown` 字段 | `packages/shared-types/src/decision.ts`、`decision-cards.ts` |
| 论点（thesis）与只追加的判断历史 | `packages/shared-types/src/domain.ts`、`database.ts`，`apps/openclaw-config/scripts/thesis-outcome.mjs` |
| 预测台账与按计划评分 | `apps/openclaw-config/scripts/prediction-outcome.mjs` |
| “先出事实表，模型给出的数字对照事实表核验”的报告设计 | `apps/openclaw-config/scripts/report-facts.mjs`、`stock-facts-store.mjs` |
| 持仓 / 关注列表相关性的思路（规则要重写） | `apps/openclaw-config/scripts/news-relevance.mjs` |
| 作为纯函数的提醒规则引擎 | `apps/openclaw-config/scripts/market-alerts-engine.mjs` |
| longport SDK 适配层：只限读取行情和账户的部分。向券商写入（提交、修改、撤销订单）的部分，在仓库所有者明确提出之前不移植，见根 `AGENTS.md` 第 3 节 | `apps/longbridge-cli/src/longport-adapter.ts`、`sdk-mapping.ts` |
| 任务运行记录、心跳、失败分类与备份的思路 | `apps/openclaw-config/scripts/job-run-log.mjs`、`scheduled-job-heartbeat.mjs`、`backup-trading-data.mjs` |
| 数据时间、新鲜度、降级状态的展示纪律 | `packages/shared-types/src/decision.ts`，`apps/openclaw-config/scripts/stock-analysis-freshness.mjs` |
| 设计 token。配色、字体、圆角和浮层阴影已移植到 `site/brand/theme.css`（2026-12-25）。没有移植的是强调色和琥珀色的边框、外框的浅色值、暗色的页面底色、浅色的半透明导航底色，以及旧应用的结构样式（版式、卡片、标签）。旧文件因此还留着 | `apps/platform-app/src/render/tokens.ts` |

## 已删除与待清理

`reports/`（历史上生成的日报、周报、个股分析、模拟盘记录，共 26 个文件，带有模拟盘的账户净资产、现金和持仓数字）已按仓库所有者的决定从 `reborn` 上删除。

另有 6 个文件（示例配置和测试，在 `apps/openclaw-config/` 与 `packages/shared-types/` 下）写着形如 `/Users/<用户名>/...` 的本机绝对路径，同样早于现在的隐私规则；所在的文件删除或移植时一并去掉，不要带进新代码。

以上内容即使从 `reborn` 上删掉，也仍然留在 `main` 的历史里。
