# 引擎同步

根目录的骨架是第三方资讯引擎 AIHOT（MIT，上游 <https://github.com/KKKKhazix/AIHOT>）的快照。本文说明它怎么进来、我们改了它什么、怎么跟上游更新。

## 模型：vendor 分支

```
上游某个提交 ──(git archive，整棵树)──▶ engine-upstream ──(普通 git merge)──▶ reborn
```

- `engine-upstream` 是一个孤儿分支，每次同步在上面加一个提交，内容是上游某个提交的整棵树（外加下面的布局调整）。它只由 `tools/sync-engine.sh` 写入，没有任何我方改动。
- `reborn` 通过普通的 `git merge engine-upstream` 接收更新。我方的引擎补丁、对 `industry/`、`site/`、`modules/` 的改写都是 `reborn` 上的普通提交；上游新增和删除的文件自动传播，冲突只出现在双方都改过的地方，也就是本来就该人工移植的地方。
- 不把上游仓库加为 remote，不导入上游历史。同步脚本每次临时克隆一份，用完即删。
- 当前快照的上游地址、完整提交 sha、提交时间记录在根目录的 `ENGINE_VERSION`（三行）。

首次导入：`fdfc5bc`（`engine: AIHOT @5744633`），合并提交 `f1ce871`。

## vendor 分支上的布局调整

每次快照都做同样的调整，由 `tools/sync-engine.sh` 执行：

| 处理 | 路径 | 原因 |
| --- | --- | --- |
| 删除 | `.github/` | 上游的 CI 工作流和 Issue、PR 模板。工作流会在本仓库的每次 push 上跑整套引擎 CI，行业包一改写就必然失败。 |
| 删除 | `.claude/` | 上游自己的本地 Agent 启动配置。 |
| 删除 | `README.en.md`、`README.ja.md` | 上游说明的译本，不需要。 |
| 删除 | `CONTRIBUTING.md`、`SECURITY.md` | 讲的是向上游贡献和报告漏洞的流程，留在本仓库会指错地方。 |
| 删除 | `CLAUDE.md` | 根目录的 `CLAUDE.md` 是我方的。 |
| 移动 | `AGENTS.md`、`README.md` → `docs/upstream/` | 根目录的这两个文件是我方的；上游原文保留备查。它们里面的相对链接按仓库根目录书写，在新位置点不开。 |
| 新增 | `ENGINE_VERSION` | 记录快照来源。 |
| 保留不动 | `LICENSE`、`NOTICE` | 许可证要求保留；缺任何一个脚本都会停下。 |

首次导入前检查过：引擎的 `tests/`、`scripts/`、`packages/`、`apps/` 里没有代码读取上述被删除或移动的文件。以后如果上游加了这样的依赖，同步脚本会打印 WARNING；那时把该文件留在 vendor 分支的原位，在 `reborn` 上覆盖它。

## 我们对引擎的改动

改引擎路径只有两条路：同步，或提交信息以 `engine-patch:` 开头并写明原因的提交。补丁越少，同步越省事。

### 引擎补丁

| 补丁 | 提交 | 文件 | 原因 |
| --- | --- | --- | --- |
| 守卫范围 | `f604522` | `tests/source-checks.ts`、`tests/architecture.test.ts` | 引擎的仓库形态守卫测试扫描整棵 git 树，会把 `legacy/` 里的旧文件当成引擎代码来检查（时钟守卫、北京时间守卫），`quant/.env.example` 出现后环境变量模板守卫也会失败。补丁让 `sourceFiles()` 和 `tracked()` 跳过以 `legacy/`、`quant/`、`knowledge/` 开头的路径，对引擎路径的检查不变。 |

目前只有这一个。合并后用 `git grep -n "engine-patch" tests/` 确认两处标记都还在。

### 追加了我方段落的引擎文件

| 文件 | 提交 | 内容 |
| --- | --- | --- |
| `.gitignore` | `c71f396` | 文件末尾追加：`.env` 类文件、`runtime/`、`logs/`、SQLite 文件、`quant/.venv/`、`quant/data/`、`knowledge/notes/private-repo/`。 |
| `.dockerignore` | `c71f396` | 文件末尾追加：`legacy`、`quant`、`knowledge`、`docs/alphaloop`、`tools`（`Dockerfile` 用 `COPY . .`，镜像不需要这些）。 |

## 同步步骤

前提：在 `reborn` 上，工作区干净，已执行 `. tools/env.sh`。

1. 选定要同步到的上游提交，记下它的 sha。
2. 预览：`tools/sync-engine.sh --dry-run <sha>`。它临时克隆上游（需要能访问上游仓库），打印“手工移植清单”，不提交任何东西。
3. 执行：`tools/sync-engine.sh <sha>`。它在 `engine-upstream` 上生成提交 `engine: AIHOT @<短 sha>`，然后停下：不合并，不推送。
4. 引擎回归。在纯上游的树上跑，用来区分“上游这个提交本身有问题”和“我们的改动与它不兼容”：

   ```bash
   git worktree add <临时目录> engine-upstream
   cd <临时目录>
   npm ci && npm run typecheck && npm run build -w @aihot/web && npm run test:standalone
   DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/<name>_test npm test   # 需要 PostgreSQL 17
   cd - && git worktree remove <临时目录>
   ```

5. 过一遍移植清单（见下一节）。
6. 合并：`git switch reborn && git merge engine-upstream`。冲突的处理：
   - `industry/`、`site/`、`modules/` 里我方改写过的文件：保留我方版本，把上游这次改动的意图手工移植进来。
   - 带引擎补丁的文件：以上游版本为底，重新套上补丁。
   - `package-lock.json`：取上游版本（`git checkout --theirs package-lock.json`），再执行 `npm install --package-lock-only`。
   - `.gitignore`、`.dockerignore`：两边都保留，我方段落仍在末尾。
7. `npm ci`，然后 `tools/check.sh`；有数据库时再跑 `npm test`。
8. 补丁有增减时更新本文的表格。

脚本从不推送。是否推送、何时推送，由仓库所有者另行决定。

## 同步后要检查什么

- **提示词文件是运行时才读取的。** `packages/backend/src/editorial/prompts.ts` 按名字读 `industry/prompts/<名字>.md`。上游新增了提示词而我方的 `industry/prompts/` 里没有，或上游删掉、改名了某个文件，类型检查和免数据库测试都不会报错，要等 worker 运行到那一步才失败。对照清单里 `industry/prompts/` 的 A、D、R 条目，逐个确认。
- **迁移可能是破坏性的。** `database/migrations/` 里的新文件会在下次启动时由 `setup` 服务自动执行（`node scripts/migrate.ts`）。合并前逐个读清单里新增的迁移，留意 `DROP`、改列类型和数据回填；对照 `docs/deploy.md` 的“更新”一节看上游有没有写明会删数据。对真实数据库执行前先备份。
- **锁文件要重新生成。** 任何 `package.json` 变了，或者锁文件冲突过，都执行 `npm install --package-lock-only`，再从干净状态 `npm ci` 一次，确认锁文件自洽。我方模块加进 workspace 之后，锁文件里会有我方条目，不能整个照搬上游的。
- **环境变量与部署文件。** 清单里 `.env.example`、`docker-compose.yml`、`Dockerfile` 有变化时，对照私有部署的 `.env` 和覆盖文件：新增的变量要不要设，改名或删除的变量要不要清理。
- **站点与行业包的接口。** `site/`、`industry/` 里上游改了导出的字段或类型时，类型检查会报错，按报错逐个修；只改了文案或示例内容时，通常不需要跟。
- **`ENGINE_VERSION`** 的三行已经是新快照的。
