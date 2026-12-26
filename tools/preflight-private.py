#!/usr/bin/env python3
"""Check, before `docker compose up`, that the engine would start as a private site.

    tools/preflight-private.py [--no-content] [--root DIR]

The engine has no reader login: its pages, API, RSS and MCP endpoint answer anyone who can connect, so
publishing the port on the loopback address is the only access control there is. docker-compose.yml is an
engine file whose defaults are those of a public site (every interface, database password "aihot"). The
engine itself refuses to start on a few bad settings (missing secrets, DEV_AUTH_*), but nothing checks the
bind address, the database password, the https profile or what else is in the root .env. This does.

It reads what compose itself resolves (`docker compose config`), so shell variables, the .env file and
profiles are seen the way `docker compose up` would see them, and it resolves the engine's
docker-compose.yml a second time on its own: if the two differ, some other file is being merged in, and
that is a failure whatever the file says. Run it from the same shell as the start command. It starts
nothing and changes nothing. It prints the names of settings, never their values.

  --no-content  also fail when collection, model calls, any push switch or any paid key is on: the state
                for a first start that must fetch nothing and spend nothing.

Exit status: 0 nothing failed (warnings may be printed); 1 at least one failure; 2 the check itself could
not run (no docker, no root .env, an unreadable file, compose could not read the configuration).
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

SERVICES = {"db", "setup", "api", "worker"}
BACKEND = ("setup", "api", "worker")
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
# Compose merges these into the engine's file without being asked (the first two replace it outright).
EXTRA_COMPOSE_FILES = (
    "compose.yaml",
    "compose.yml",
    "docker-compose.override.yml",
    "docker-compose.override.yaml",
    "compose.override.yml",
    "compose.override.yaml",
)
# In the shell these change which files, profiles or variables compose reads.
COMPOSE_SWITCHES = ("COMPOSE_FILE", "COMPOSE_PROFILES", "COMPOSE_ENV_FILES")
SECRETS = ("SESSION_SECRET", "IMG_PROXY_SIGN_SECRET")
VALVES = ("COLLECT_ENABLED", "MODEL_CALLS_ENABLED")
PUSH_SWITCHES = (
    "FEISHU_CONTENT_PUSH_ENABLED",
    "FEISHU_INTERNAL_ENABLED",
    "DINGTALK_CONTENT_PUSH_ENABLED",
    "INDEXNOW_SUBMIT_ENABLED",
    "BAIDU_PUSH_ENABLED",
)
PAID_KEYS = (
    "LLM_API_KEY",
    "EMBEDDING_API_KEY",
    "DASHSCOPE_API_KEY",
    "DEEPSEEK_API_KEY",
    "ZHIPU_API_KEY",
    "XIAOMI_MIMO_API_KEY",
    "JINA_API_KEY",
    "SOCIALDATA_API_KEY",
)
# The engine also reads its keys from files in this directory, where this script cannot see them.
CREDENTIALS_DIR = "AIHOT_CREDENTIALS_DIR"
WORTH_A_LOOK = ("INGEST_TOKEN", "WEBHOOK_HUB_URL", CREDENTIALS_DIR)
# Names from this project's old trading code. No pattern can list every broker: whatever it misses is
# reported by the comparison with the engine's own template (see unknown names below).
BROKER = re.compile(r"LONGBRIDGE|LONGPORT|BROKER|LIVE_EXECUTION|ACCOUNT_MODE|^LB_", re.IGNORECASE)
URL_SAFE = re.compile(r"[A-Za-z0-9_-]+")  # goes into the database URL as it is
SECRET_SAFE = re.compile(r"[A-Za-z0-9+/=_-]+")  # hex or base64
# What the engine itself calls a placeholder (packages/backend/src/config.ts) and refuses to start on.
PLACEHOLDER = re.compile(r"changeme|placeholder|dummy|test|xxx+|your[-_ ].*|<.*>", re.IGNORECASE)

FAIL, WARN, OK, INFO = "FAIL", "WARN", " ok ", "info"


class CannotCheck(Exception):
    """The check could not be carried out; nothing is known about the deployment."""


def env_of(service: dict) -> dict:
    """A service's environment as a dict; compose writes a mapping, older versions a list of KEY=VALUE."""
    raw = service.get("environment") or {}
    if isinstance(raw, list):
        raw = dict(item.split("=", 1) if "=" in item else (item, "") for item in raw)
    if not isinstance(raw, dict):
        raise CannotCheck("compose 给出的 environment 不是预期的形状")
    return {str(key): "" if value is None else str(value) for key, value in raw.items()}


def is_on(value: str | None) -> bool:
    return value == "true"  # the engine's rule: only the exact string turns a switch on


def weak(value: str, shortest: int, allowed: re.Pattern, why_allowed: str) -> list[str]:
    """Why a password or secret is not acceptable; empty when it is."""
    if not value:
        return ["没有设置"]
    if "<" in value or ">" in value or PLACEHOLDER.fullmatch(value):
        return ["还是占位符"]
    problems = []
    if not allowed.fullmatch(value):
        problems.append(why_allowed)
    if len(value) < shortest:
        problems.append(f"不到 {shortest} 个字符")
    if len(set(value)) < 8:
        problems.append("字符种类太少，不像随机值")
    return problems


def is_loopback(host_ip: object) -> bool:
    try:
        return ipaddress.ip_address(str(host_ip)).is_loopback
    except ValueError:
        return False


def check_config(config: dict, no_content: bool, known: set[str] | None = None) -> list[tuple[str, str]]:
    """Findings for a resolved compose configuration. Pure: no docker, no files.

    `known` is the set of variable names the engine's own files mention; None when it could not be read.
    """
    out: list[tuple[str, str]] = []
    services = config.get("services")
    if not isinstance(services, dict) or not services:
        raise CannotCheck("compose 给出的配置里没有 services")

    extra, missing = sorted(set(services) - SERVICES), sorted(SERVICES - set(services))
    if extra:
        out.append(
            (FAIL, f"多出了服务：{'、'.join(extra)}。caddy 会在所有网卡上开 80 和 443（https profile）")
        )
    if missing:
        out.append((FAIL, f"少了服务：{'、'.join(missing)}，这不是引擎自带的那份 compose 配置"))
    if not extra and not missing:
        out.append((OK, "服务只有 db、setup、api、worker"))

    published = False
    for name, service in services.items():
        if service.get("network_mode") == "host":
            out.append((FAIL, f"{name} 用了主机网络（network_mode: host），它监听的端口全部直接暴露"))
        ports = service.get("ports") or []
        if not isinstance(ports, list):
            raise CannotCheck(f"{name} 的 ports 不是预期的形状")
        for port in ports:
            if not isinstance(port, dict):
                raise CannotCheck(f"{name} 的端口不是预期的形状，看不出发布在哪块网卡上")
            published = True
            host_ip = port.get("host_ip")
            shown = f"{name} 的端口 {port.get('published', '?')}"
            if name != "api":
                out.append((FAIL, f"{shown} 被发布了：只有 api 该有发布端口"))
            elif not is_loopback(host_ip):
                where = f"发布在 {host_ip}" if host_ip else "没有限定网卡，会发布到所有网卡"
                out.append((FAIL, f"{shown} {where}。在根 .env 里写 PORT=127.0.0.1:3000"))
            else:
                out.append((OK, f"{shown} 只发布在 {host_ip}"))
    if not published:
        out.append((WARN, "没有任何发布端口：网站从主机上打不开"))

    db_env = env_of(services.get("db", {}))
    password = db_env.get("POSTGRES_PASSWORD", "")
    if password == "aihot":
        problems = ["是默认的 aihot"]
    else:
        problems = weak(password, 24, URL_SAFE, "含有字母、数字、- 和 _ 以外的字符，会弄坏数据库连接串")
    if problems:
        out.append((FAIL, f"POSTGRES_PASSWORD {'；'.join(problems)}。用 openssl rand -hex 32"))
    else:
        out.append((OK, "POSTGRES_PASSWORD 已设置，够长，只含连接串里安全的字符"))

    api_env = env_of(services.get("api", {}))
    backend_envs = {name: env_of(services[name]) for name in BACKEND if name in services}
    for name in ("api", "worker"):
        if backend_envs.get(name, {}).get("NODE_ENV") != "production":
            out.append((FAIL, f"{name} 的 NODE_ENV 不是 production：引擎自己的启动检查不会生效"))

    seen: dict[str, str] = {"POSTGRES_PASSWORD": password}
    for key in SECRETS:
        value = api_env.get(key, "")
        problems = weak(value, 32, SECRET_SAFE, "含有十六进制和 base64 以外的字符（空格、引号之类）")
        if problems:
            out.append((FAIL, f"{key} {'；'.join(problems)}。用 openssl rand -hex 32"))
            continue
        same = [other for other, used in seen.items() if used and used == value]
        if same:
            out.append((FAIL, f"{key} 和 {same[0]} 用了同一个值，各用各的随机值"))
        else:
            out.append((OK, f"{key} 已设置"))
        seen[key] = value

    everything = sorted({key for env in backend_envs.values() for key in env})
    dev_auth = [key for key in everything if key.startswith("DEV_AUTH_")]
    if dev_auth:
        out.append((FAIL, f"出现了开发用的登录变量：{'、'.join(dev_auth)}。整行删掉，留空也不行"))
    if any(is_on(env.get("ALLOW_PRIVATE_NETWORK_FETCH")) for env in backend_envs.values()):
        out.append((FAIL, "ALLOW_PRIVATE_NETWORK_FETCH 开着：采集器可以去抓内网地址"))
    broker = [key for key in everything if BROKER.search(key)]
    if broker:
        names = "、".join(broker)
        out.append(
            (FAIL, f"根 .env 里有券商相关的变量：{names}。券商凭据只放 quant/.env（根 AGENTS.md 第 3 节）")
        )
    else:
        out.append((OK, "注入容器的变量里没有券商相关的名字"))
    if known is not None:
        unknown = [key for key in everything if key not in known and key not in broker]
        if unknown:
            names = "、".join(unknown)
            text = f"引擎的 .env.example 里没有这些名字，它们却会被注入容器：{names}。确认不是别的系统的凭据"
            out.append((WARN, text))

    site = api_env.get("SITE_URL", "")
    host = urlsplit(site).hostname if site else None
    if host not in LOCAL_HOSTS:
        out.append((WARN, "SITE_URL 的主机不是 localhost：页面里的链接会指向别处，确认这是有意的"))

    on = [key for key in (*VALVES, *PUSH_SWITCHES) if is_on(api_env.get(key))]
    paid = [key for key in PAID_KEYS if any(env.get(key) for env in backend_envs.values())]
    key_files = any(env.get(CREDENTIALS_DIR) for env in backend_envs.values())
    if no_content:
        if on:
            out.append((FAIL, f"--no-content：这些开关开着：{'、'.join(on)}"))
        if paid:
            out.append((FAIL, f"--no-content：这些付费密钥已设置：{'、'.join(paid)}"))
        if key_files:
            out.append(
                (FAIL, f"--no-content：设置了 {CREDENTIALS_DIR}，付费密钥可能放在那个目录里，这里查不到")
            )
        if not on and not paid and not key_files:
            out.append((OK, "采集、模型调用、推送全部关闭，没有付费密钥：不会抓取，也不会花钱"))
    else:
        valves = "、".join(f"{key}={'开' if is_on(api_env.get(key)) else '关'}" for key in VALVES)
        out.append((INFO, f"总开关：{valves}"))
        pushes = [key for key in PUSH_SWITCHES if is_on(api_env.get(key))]
        if pushes:
            out.append((WARN, f"对外推送或提交开着：{'、'.join(pushes)}"))
        if paid:
            out.append((INFO, f"已设置的付费密钥：{'、'.join(paid)}"))
    look = [key for key in everything if key in WORTH_A_LOOK or key.startswith("DB_BACKUP_STORE_")]
    look = [key for key in look if any(env.get(key) for env in backend_envs.values())]
    if no_content and key_files:
        look.remove(CREDENTIALS_DIR)  # already a failure above
    if look:
        out.append((WARN, f"这些变量已设置，确认是有意的：{'、'.join(look)}"))
    return out


def known_names(root: Path) -> set[str] | None:
    """Variable names the engine's template and compose file mention; None when the template is missing."""
    template = root / ".env.example"
    if not template.is_file():
        return None
    names = set(
        re.findall(r"^#?[ \t]*([A-Z][A-Z0-9_]*)=", template.read_text(encoding="utf-8"), re.MULTILINE)
    )
    compose = (root / "docker-compose.yml").read_text(encoding="utf-8")
    return names | set(re.findall(r"^[ \t]+([A-Z][A-Z0-9_]*):", compose, re.MULTILINE))


def check_host(root: Path) -> list[tuple[str, str]]:
    """Findings about the files and the shell around compose."""
    out: list[tuple[str, str]] = []
    env_path = root / ".env"
    if not env_path.is_file():
        raise CannotCheck(
            "根目录没有 .env：compose 会用默认值（端口发布到所有网卡、数据库口令 aihot）。"
            "先 cp tools/private-deploy.env.example .env"
        )
    mode = stat.S_IMODE(env_path.stat().st_mode)
    if mode & 0o077:
        out.append((FAIL, f".env 的权限是 {mode:o}，别的用户读得到。chmod 600 .env"))
    else:
        out.append((OK, ".env 只有本人可读"))
    try:
        ignored = subprocess.run(
            ["git", "-C", str(root), "check-ignore", "-q", ".env"], capture_output=True, check=False
        ).returncode
    except FileNotFoundError:
        ignored = None
    if ignored == 1:
        out.append((FAIL, ".env 没有被 git 忽略，可能被提交进公开仓库"))
    elif ignored != 0:
        out.append((WARN, "没法确认 .env 被 git 忽略（找不到 git，或这里不是 git 仓库）"))
    here = [name for name in EXTRA_COMPOSE_FILES if (root / name).exists()]
    if here:
        out.append((FAIL, f"根目录有会被 compose 自动合并的文件：{'、'.join(here)}。它们能改掉端口和服务"))
    in_shell = [name for name in COMPOSE_SWITCHES if os.environ.get(name)]
    if in_shell:
        out.append((FAIL, f"shell 里设置了会改变 compose 读哪些文件的变量：{'、'.join(in_shell)}。去掉它们"))
    return out


def resolved_config(root: Path, only_engine_file: bool = False) -> dict:
    """What compose resolves: as `docker compose up` would, or from the engine's compose file alone."""
    files = ["-f", "docker-compose.yml"] if only_engine_file else []
    try:
        done = subprocess.run(
            ["docker", "compose", *files, "config", "--format", "json"],
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
    except FileNotFoundError:
        raise CannotCheck("找不到 docker 命令") from None
    except subprocess.TimeoutExpired:
        raise CannotCheck("docker compose config 两分钟没有返回") from None
    if done.returncode != 0:
        # compose's own message may quote a line of .env: say what failed, not what it printed.
        raise CannotCheck(f"docker compose config 失败（退出码 {done.returncode}）。直接运行它看原因")
    try:
        config = json.loads(done.stdout)
    except ValueError:
        raise CannotCheck("docker compose config 的输出不是 JSON：compose 版本太旧？") from None
    if not isinstance(config, dict):
        raise CannotCheck("docker compose config 的输出不是预期的形状")
    return config


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--no-content", action="store_true", help="also require collection, models, pushes off"
    )
    parser.add_argument(
        "--root", type=Path, default=Path(__file__).resolve().parent.parent, help="repository root"
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")  # the messages are Chinese in any locale
    try:
        findings = check_host(root)
        config = resolved_config(root)
        if config != resolved_config(root, only_engine_file=True):
            text = (
                "compose 实际会用的配置，和只读引擎的 docker-compose.yml 得到的不一样：有别的文件被合并进来了"
                "（根目录的覆盖文件，或 .env 里的 COMPOSE_FILE）。下面检查的是实际会用的那份"
            )
            findings.append((FAIL, text))
        findings += check_config(config, args.no_content, known_names(root))
        volume = f"{config.get('name', 'aihot')}_db"
        exists = subprocess.run(["docker", "volume", "inspect", volume], capture_output=True, check=False)
        if exists.returncode == 0:
            findings.append(
                (INFO, f"数据卷 {volume} 已存在：POSTGRES_PASSWORD 以它初始化时的为准，改 .env 不会生效")
            )
    except CannotCheck as exc:
        print(f"无法检查：{exc}", file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"无法检查：读不了需要的文件或命令（{type(exc).__name__}）", file=sys.stderr)
        return 2
    except (AttributeError, KeyError, TypeError, ValueError) as exc:
        # An unforeseen shape is not a pass.
        print(f"无法检查：compose 的配置不是预期的形状（{type(exc).__name__}）", file=sys.stderr)
        return 2

    for level, text in findings:
        print(f"[{level}] {text}")
    failures = sum(1 for level, _ in findings if level == FAIL)
    warnings = sum(1 for level, _ in findings if level == WARN)
    if failures:
        print(f"\n不通过：{failures} 项失败，{warnings} 项提醒。先改好再启动。")
        return 1
    print(f"\n通过：0 项失败，{warnings} 项提醒。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
