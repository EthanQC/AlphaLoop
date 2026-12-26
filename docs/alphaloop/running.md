# 本机运行：数据库测试与私有部署

引擎自己的安装和部署说明在 `docs/deploy.md`。本文只写两件它没有强调、而本项目必须做对的事。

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

本项目是单用户的私有站点，不对公网开放。`docker-compose.yml` 是引擎文件，它的默认值是给公开站点准备的。下面几项都写在根目录的 `.env` 里（该文件不进仓库），不需要改引擎文件；第一次 `docker compose up` 之前就要设好。

1. **`PORT=127.0.0.1:3000`。** 不设的话，compose 把网站发布到所有网卡的 3000 端口，能连到这台机器的人都能打开。
2. **不启用 `https` profile。** 它会让 Caddy 在所有网卡上开 80 和 443。需要远程访问时走 SSH 隧道或私有网络。
3. **`POSTGRES_PASSWORD` 用随机的强口令，并且在第一次启动之前设好。** 留空时数据库口令是 `aihot`。数据库没有发布端口，只在 compose 的内部网络里可达，但口令是在数据卷初始化时写进数据库的：之后再改 `.env`，已有的数据库不会跟着变，服务会连不上。`node scripts/init-env.ts` 会生成带随机密钥的 `.env`（见 `docs/deploy.md`），生成后要再补上第 1 项。
4. **券商凭据不放进根 `.env`。** compose 用 `env_file` 把这个文件的全部变量注入 `setup`、`api`、`worker` 三个容器。券商凭据只放 `quant/.env`，见根 `AGENTS.md` 第 3 节。

启动前后各核对一次：

```bash
docker compose config    # 启动前：api 的 ports 一项必须带 host_ip: 127.0.0.1，其他服务没有 ports
docker compose ps        # 启动后：api 的端口是 127.0.0.1:3000->3000/tcp，而不是 0.0.0.0:3000
```

不要指望主机防火墙兜底：Docker 发布的端口由它自己写的 iptables 规则放行，不受 ufw 规则限制。一个发布在 `0.0.0.0` 上的端口，ufw 里写了拒绝也照样能从外面连上。
