# 本机运行：工具链、数据库测试与私有部署

引擎自己的安装和部署说明在 `docs/deploy.md`。本文只写它没有强调、而本项目必须做对的事。

## 工具链：Node.js 24

`tools/env.sh` 只自动选用 24 这一条线的 Node.js（不低于 24.22.1）。引擎的 `package.json` 只写了下限，25 也放行，但 2026-12-26 实测 Node 25.8.1 下有两项引擎测试每次都失败（对外安全代理一项、磁盘搜索一项），换成 24.24.0 全部通过；引擎的镜像也是用 24 构建的。所以 `PATH` 上是别的大版本时，脚本会跳过它去找 24，找不到就报错，不会凑合用。

机器上没有 24 时，不用动系统自带的版本：从 <https://nodejs.org/dist/> 下载本机对应的官方压缩包（文件名里的 `linux-x64`、`linux-arm64`、`darwin-arm64` 或 `darwin-x64`），对照同目录的 `SHASUMS256.txt` 核对校验和，解压到 `~/.local/share/`，脚本会自己找到 `~/.local/share/node-v24.*-<系统>-<架构>`。确实要用别的版本试，设 `ALPHALOOP_NODE_HOME` 指向它的安装目录。

## 数据库测试

`tools/check.sh` 不跑需要数据库的测试。整套测试（`npm test`）需要三样东西：

1. 一个 PostgreSQL 17 服务端。
2. `DATABASE_URL` 指向这个服务端上一个名字以 `_test` 或 `_ci` 结尾的库。库不存在会自动创建并执行迁移；名字不符合时测试拒绝运行。
3. `PATH` 上 17 版的 `pg_dump` 和 `pg_restore`。`tests/backup.test.ts` 会真实调用这两个程序；缺少时这个文件有 15 项失败，报错是 `spawn pg_dump ENOENT`。只用 Docker 起了数据库的机器并没有这两个程序；Ubuntu 24.04 自带的客户端是 16 版，不能给 17 版的服务端做备份。

只有 Docker 的机器可以这样做（本仓库的验证就是这样跑通的；容器只绑定本机回环地址，用完即删）：

```bash
# 1. 临时数据库
docker run -d --rm --name alphaloop-test-pg \
  -e POSTGRES_PASSWORD=<随机口令> -p 127.0.0.1:<端口>:5432 postgres:17

# 2. 从同一个镜像里取出 17 版的 pg_dump 和 pg_restore（连同动态库），放到仓库外的一个目录
dest=<仓库外的目录>
mkdir -p "$dest/root" "$dest/bin"
docker run --rm postgres:17 sh -c '
  cd / && bins="usr/lib/postgresql/17/bin/pg_dump usr/lib/postgresql/17/bin/pg_restore"
  libs=$(ldd $bins | awk "\$2 == \"=>\" && \$3 ~ /^\\// { print substr(\$3, 2) }" | sort -u)
  tar -chf - $bins $libs lib64/ld-linux-x86-64.so.2' | tar -xf - -C "$dest/root"
for tool in pg_dump pg_restore; do
  cat > "$dest/bin/$tool" << EOF
#!/bin/sh
exec "$dest/root/lib64/ld-linux-x86-64.so.2" --library-path "$dest/root/usr/lib/x86_64-linux-gnu:$dest/root/lib/x86_64-linux-gnu" "$dest/root/usr/lib/postgresql/17/bin/$tool" "\$@"
EOF
  chmod +x "$dest/bin/$tool"
done

# 3. 跑测试，然后删掉临时数据库
. tools/env.sh
PATH="$dest/bin:$PATH" \
  DATABASE_URL=postgres://postgres:<随机口令>@127.0.0.1:<端口>/alphaloop_test npm test
docker stop alphaloop-test-pg
```

第 2 步只适用于 x86-64 的 Linux。有 root 权限的机器可以改为从 PostgreSQL 官方软件源安装 `postgresql-client-17`；macOS 上可以改为安装 17 版的客户端（如 Homebrew 的 `postgresql@17`），把它的 `bin` 放到 `PATH` 最前。这两条路都没有在本仓库的验证里用过。

`tools/check.sh` 里按名字跳过的两项架构守卫（表和列是否都被代码用到、每张表是否声明了保留类别），只在这里运行。

## 私有部署的硬性设置

本项目是单用户的私有站点，不对公网开放。`docker-compose.yml` 是引擎文件，它的默认值是给公开站点准备的。引擎没有读者登录：网页、API、RSS 和 MCP 接口对任何连得上的人都开放，所以**只发布到本机回环地址是唯一的访问控制**。

下面几项都写在根目录的 `.env` 里（该文件不进仓库），不需要改引擎文件；第一次 `docker compose up` 之前就要设好。照着做的最短路径：

```bash
cp tools/private-deploy.env.example .env && chmod 600 .env   # 然后把三处占位符换成各不相同的随机值
tools/preflight-private.py                                   # 不通过就不要启动
```

`tools/private-deploy.env.example` 是按下面几项写好的模板，采集、模型调用和对外推送全部关着。`tools/preflight-private.py` 读 compose 自己解析出来的配置（等于 `docker compose config`），逐项核对下面的设置，只打印变量名、不打印值，不启动也不修改任何东西；加 `--no-content` 还会要求采集、模型调用、推送全关且没有付费密钥。它还会只读引擎的 `docker-compose.yml` 再解析一遍，两份不一样就判失败：说明有别的文件被合并了进来，不管那个文件里写的是什么。根 `.env` 里引擎模板没有的变量名会列出来提醒，名字像券商凭据的直接判失败。改过这个脚本之后跑一遍它的回归用例 `tools/preflight-private.cases.sh`（需要 docker，同样不启动任何东西）。引擎自己启动时只检查密钥是否缺失和开发用登录变量，不检查发布到哪块网卡、数据库口令、`https` profile，也不管根 `.env` 里混进了什么。

1. **`PORT=127.0.0.1:3000`。** 不设的话，compose 把网站发布到所有网卡的 3000 端口，能连到这台机器的人都能打开。
2. **不启用 `https` profile。** 它会让 Caddy 在所有网卡上开 80 和 443。需要远程访问时走 SSH 隧道或私有网络。
3. **`POSTGRES_PASSWORD` 用随机的强口令，并且在第一次启动之前设好。** 留空时数据库口令是 `aihot`。数据库没有发布端口，只在 compose 的内部网络里可达，但口令是在数据卷初始化时写进数据库的：之后再改 `.env`，已有的数据库不会跟着变，服务会连不上。口令会被原样拼进连接串，所以只用十六进制字符（`openssl rand -hex 32`）。不要用 `node scripts/init-env.ts` 生成 `.env`：它照抄 `.env.example`，采集和模型调用两个总开关都是开的，也不设第 1 项。
4. **券商凭据不放进根 `.env`。** compose 用 `env_file` 把这个文件的全部变量注入 `setup`、`api`、`worker` 三个容器。券商凭据只放 `quant/.env`，见根 `AGENTS.md` 第 3 节。
5. **根目录不放 compose 的覆盖文件，也不设 `COMPOSE_FILE`、`COMPOSE_PROFILES`。** `compose.yaml`、`docker-compose.override.yml` 这类文件会被 compose 自动合并进来，能把端口和服务改掉，而它们目前没有被 git 忽略。

启动前后各核对一次：

```bash
docker compose config    # 启动前：api 的 ports 一项必须带 host_ip: 127.0.0.1，其他服务没有 ports
docker compose ps        # 启动后：api 的端口是 127.0.0.1:3000->3000/tcp，而不是 0.0.0.0:3000
```

上面两条命令做的核对，`tools/preflight-private.py` 在启动前会替你做第一条；第二条仍要在启动后亲眼看一次。

不要指望主机防火墙兜底：Docker 发布的端口由它自己写的 iptables 规则放行，不受 ufw 规则限制。一个发布在 `0.0.0.0` 上的端口，ufw 里写了拒绝也照样能从外面连上。

### 第一次启动（还没有做过）

引擎在本项目里一次也没有构建和启动过；放在哪台机器上跑也还没定（见 `docs/alphaloop/roadmap.md` 的“等所有者决定的”）。下面是 2026-12-26 读代码整理出来的预期，**没有实际验证过**，第一次做的时候逐条核对，对不上的改这里。

- **两个总开关都关着也能启动。** `COLLECT_ENABLED` 和 `MODEL_CALLS_ENABLED` 只有写成 `true` 才算开；关着的时候采集和正文提取的任务不注册，没有语言模型密钥也不会报错退出。这种状态能验证的是：镜像构建、数据库迁移、密钥检查、网页和 API、MCP 握手、后台任务进程的启动和心跳。验证不了采集、提取、分析、归组和日报。
- **开关关着，初始化照样会写入示范信源。** `setup` 容器每次启动都执行迁移和 `scripts/seed.ts`，把 `industry/sources.json` 里的信源插进数据库，只插入、不更新也不删除。现在那个文件还是引擎自带的 18 个示范信源，全部启用。所以要么在第一次正式启动之前先把它换成财经版（路线图阶段 3 的工作），要么第一次只当试启动，结束后连数据卷一起删掉（`docker compose down -v`）。
- **需要的东西：** 两个镜像（`postgres:17-alpine`、`node:24-trixie-slim`）；构建时要联网装系统包和 npm 依赖，npm 镜像可以用构建参数 `NPM_REGISTRY` 换；引擎文档写的最低配置是 2 核 4 GB；主机端口只用 3000 一个。两个数据卷 `db` 和 `data`，`docker compose down` 不删，加 `-v` 才删。后台任务进程收到停止信号后最多会等约 515 秒才退出。
- **启动之后怎么确认：**

  ```bash
  docker compose ps -a                              # setup 退出码 0；api 的端口是 127.0.0.1:3000->3000/tcp
  curl -fsS http://127.0.0.1:3000/api/health        # 只说明 API 和数据库通了，不说明后台任务进程
  docker compose exec -T api node scripts/smoke.ts --base http://127.0.0.1:3000   # 逐页检查，失败时退出码 1
  docker compose logs worker | grep '"worker started"'
  ```

  日志里每半小时会有一条日报任务的报错（空站点上没有可写的内容），这是预期的，不要把每一行报错都当成启动失败。
- **没有密钥时留下的痕迹。** 如果在没有语言模型密钥的情况下打开了采集，文章会在约 14 小时内重试 8 次后标为失败；之后补上密钥，这些文章不会自己恢复。所以先配密钥，再开采集。
- **不会自动备份。** 引擎的数据库备份要配齐对象存储的四个变量才会运行。

