#!/usr/bin/env bash
# Regression cases for tools/preflight-private.py: one good private configuration, and the unsafe or
# awkward ones it must not let through (among them every bypass a review found in its first version).
#
#   tools/preflight-private.cases.sh
#
# Needs docker (compose), git, python3 and openssl. It works in a throwaway directory with a copy of the
# engine's compose file and fabricated .env files, calls only `docker compose config`, and starts
# nothing. Not part of tools/check.sh, which must run without docker: run it after changing the check.
# Exit status: 0 when every case came out as expected.
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
S="$(mktemp -d)"
trap 'cd /; chmod -R u+rw "$S" 2> /dev/null; rm -rf "$S"' EXIT
mkdir -p "$S/tools"
cp "$REPO/docker-compose.yml" "$REPO/.env.example" "$S/"
cp "$REPO/tools/preflight-private.py" "$REPO/tools/private-deploy.env.example" "$S/tools/"
cd "$S" || exit 2
git init -q . && printf '.env\n' > .gitignore

P=(python3 tools/preflight-private.py)
wrong=0
good() {
  cp tools/private-deploy.env.example .env
  python3 - << 'EOF'
import re, secrets
s = open(".env", encoding="utf-8").read()
open(".env", "w", encoding="utf-8").write(re.sub(r"<random-hex-\d>", lambda m: secrets.token_hex(32), s))
EOF
  chmod 600 .env
}
edit() { python3 - "$1" "$2" << 'EOF'
import re, sys
s = open(".env", encoding="utf-8").read()
key, line = sys.argv[1], sys.argv[2]
s, n = re.subn(rf"(?m)^{key}=.*$", lambda m: line, s)
assert n == 1, key
open(".env", "w", encoding="utf-8").write(s)
EOF
}
t() {
  local want="$1" label="$2" out rc
  shift 2
  out="$("$@" 2>&1)"
  rc=$?
  if [ "$rc" = "$want" ]; then
    printf 'ok    exit %s  %s\n' "$rc" "$label"
  else
    printf 'WRONG exit %s (want %s)  %s\n%s\n' "$rc" "$want" "$label" "$out"
    wrong=$((wrong + 1))
  fi
}
has() { # has <text> <label>: the last configuration's output mentions <text>
  if "${P[@]}" 2>&1 | grep -q "$1"; then printf 'ok    says: %s\n' "$2"; else printf 'WRONG does not say: %s\n' "$2"; wrong=$((wrong + 1)); fi
}

rm -f .env
t 2 "no .env" "${P[@]}"
good
t 0 "good" "${P[@]}"
t 0 "good --no-content" "${P[@]}" --no-content
if "${P[@]}" | grep -q WARN; then echo "WRONG the good configuration gives a warning"; wrong=$((wrong + 1)); else echo "ok    the good configuration gives no warning"; fi
t 1 "https profile in the shell" env COMPOSE_PROFILES=https "${P[@]}"
t 1 "COMPOSE_PROFILES=* in the shell" env 'COMPOSE_PROFILES=*' "${P[@]}"
good; edit PORT ""; t 1 "no PORT line" "${P[@]}"
good; edit PORT "PORT=0.0.0.0:3000"; t 1 "0.0.0.0" "${P[@]}"
good; edit PORT "PORT=[::]:3000"; t 1 "[::]" "${P[@]}"
good; edit PORT "PORT=192.168.1.5:3000"; t 1 "a LAN address" "${P[@]}"
good; edit PORT "PORT=127.0.0.2:3000"; t 0 "127.0.0.2 is loopback" "${P[@]}"
good; edit PORT "PORT=[0:0:0:0:0:0:0:1]:3000"; t 0 "the long form of ::1" "${P[@]}"
good; t 1 "PORT=3000 in the shell over a good .env" env PORT=3000 "${P[@]}"

good; printf 'services:\n  api:\n    ports:\n      - "8080:3000"\n' > docker-compose.override.yml
t 1 "an override file" "${P[@]}"; has "不一样" "the configuration differs from the engine's file"
rm docker-compose.override.yml
printf 'services:\n  api:\n    privileged: true\n' > evil.yml
good; printf 'COMPOSE_FILE: docker-compose.yml:evil.yml\n' >> .env
t 1 "COMPOSE_FILE in .env, colon form" "${P[@]}"; has "不一样" "the configuration differs from the engine's file"
good; { printf '\xef\xbb\xbfCOMPOSE_FILE=docker-compose.yml:evil.yml\n'; cat .env; } > .env.new && mv .env.new .env && chmod 600 .env
t 1 "COMPOSE_FILE after a byte order mark" "${P[@]}"
good; printf 'COMPOSE_FILE=docker-compose.yml:evil.yml\nPORT=127.0.0.1:3000\n' > other.env
t 1 "COMPOSE_ENV_FILES in the shell" env COMPOSE_ENV_FILES=.env,other.env "${P[@]}"
rm other.env
good; printf 'COMPOSE_FILE=docker-compose.yml\n' >> .env; t 0 "COMPOSE_FILE in .env naming only the engine's file" "${P[@]}"
good; printf 'COMPOSE_PROFILES=\n' >> .env; t 0 "an empty COMPOSE_PROFILES= in .env" "${P[@]}"
good; printf 'COMPOSE_PROFILES: https\n' >> .env; t 1 "the https profile in .env, colon form" "${P[@]}"

for name in ALPHALOOP_BROKER_ACCOUNT_ID longbridge_app_key LIVE_EXECUTION_ENABLED ACCOUNT_MODE LB_APP_KEY LONGPORT_APP_KEY BROKER_TOKEN ALLOW_LIVE_EXECUTION; do
  good; printf '%s=fabricated\n' "$name" >> .env; t 1 "broker name $name" "${P[@]}"
done
good; printf 'LONGBRIDGE_APP_KEY=\n' >> .env; t 1 "an empty broker variable" "${P[@]}"
good; printf 'IBKR_ACCOUNT=fabricated\nHTTPS_PROXY=http://proxy.example:8080\n' >> .env
t 0 "names the engine does not know" "${P[@]}"; has "IBKR_ACCOUNT、HTTPS_PROXY\|HTTPS_PROXY、IBKR_ACCOUNT" "a warning that names both"

good; edit POSTGRES_PASSWORD "POSTGRES_PASSWORD=aaaaaaaaaaaaaaaaaaaaaaaa"; t 1 "a password of one repeated letter" "${P[@]}"
good; edit POSTGRES_PASSWORD "POSTGRES_PASSWORD=aihotaihotaihotaihotaihot"; t 1 "the default password repeated" "${P[@]}"
good; edit POSTGRES_PASSWORD 'POSTGRES_PASSWORD="0123456789abcdef0123456789abcdef\n"'; t 1 "a password ending in a newline" "${P[@]}"
good; edit POSTGRES_PASSWORD "POSTGRES_PASSWORD=p@ss/word:0123456789abcdef0123"; t 1 "a password that breaks the URL" "${P[@]}"
good; edit POSTGRES_PASSWORD ""; t 1 "no password (the default)" "${P[@]}"
good; edit SESSION_SECRET "SESSION_SECRET=your-session-secret-here-changeme"; t 1 "a secret the engine calls a placeholder" "${P[@]}"
good; edit SESSION_SECRET 'SESSION_SECRET="                                abcdefgh"'; t 1 "a secret padded with spaces" "${P[@]}"
good; edit IMG_PROXY_SIGN_SECRET "$(grep '^SESSION_SECRET=' .env | sed 's/^SESSION_SECRET/IMG_PROXY_SIGN_SECRET/')"; t 1 "two secrets with the same value" "${P[@]}"
good; edit SESSION_SECRET "SESSION_SECRET=$(openssl rand -base64 32)"; t 0 "a base64 secret" "${P[@]}"

good; printf 'AIHOT_CREDENTIALS_DIR=/data/creds\n' >> .env
t 1 "--no-content with a credentials directory" "${P[@]}" --no-content
t 0 "the same without --no-content" "${P[@]}"; has "AIHOT_CREDENTIALS_DIR" "a warning that names it"
good; printf 'COLLECT_ENABLED=true\n' >> .env; t 1 "--no-content with collection on" "${P[@]}" --no-content
good; printf 'LLM_API_KEY=fabricated\n' >> .env; t 1 "--no-content with a paid key" "${P[@]}" --no-content
good; printf 'FEISHU_CONTENT_PUSH_ENABLED=true\n' >> .env; t 1 "--no-content with a push switch on" "${P[@]}" --no-content
good; printf 'DEV_AUTH_USER=\n' >> .env; t 1 "an empty dev-login variable" "${P[@]}"
good; printf 'ALLOW_PRIVATE_NETWORK_FETCH=true\n' >> .env; t 1 "private network fetch on" "${P[@]}"

good
t 0 "a latin-1 locale" env LC_ALL=en_US.ISO8859-1 "${P[@]}"
t 0 "ascii output" env PYTHONIOENCODING=ascii "${P[@]}"
mkdir -p nogit && ln -sf "$(command -v docker)" nogit/docker
t 0 "no git on PATH" env PATH="$PWD/nogit" "$(command -v python3)" tools/preflight-private.py
chmod 644 .env; t 1 ".env readable by others" "${P[@]}"
chmod 000 .env; t 2 "an unreadable .env" "${P[@]}"; chmod 600 .env
printf '' > .gitignore; t 1 ".env not ignored by git" "${P[@]}"; printf '.env\n' > .gitignore

good
python3 - << 'EOF'
import importlib.util, json, subprocess, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("pre", "tools/preflight-private.py")
pre = importlib.util.module_from_spec(spec); spec.loader.exec_module(pre)
def resolved():
    done = subprocess.run(["docker", "compose", "config", "--format", "json"], capture_output=True, text=True, check=True)
    return json.loads(done.stdout)
wrong = 0
cfg = resolved(); cfg["services"]["api"]["ports"] = ["127.0.0.1:3000:3000"]
try:
    pre.check_config(cfg, False); print("WRONG ports as strings did not stop the check"); wrong += 1
except pre.CannotCheck:
    print("ok    ports as strings: cannot check")
cfg = resolved()
for svc in cfg["services"].values():
    svc["environment"] = [f"{k}={v}" for k, v in (svc.get("environment") or {}).items()]
bad = [f for f in pre.check_config(cfg, True, pre.known_names(Path("."))) if f[0] in (pre.FAIL, pre.WARN)]
print("ok    environment as a list" if not bad else f"WRONG environment as a list: {bad}"); wrong += bool(bad)
cfg = resolved(); cfg["services"]["db"]["network_mode"] = "host"
bad = [f for f in pre.check_config(cfg, False) if f[0] == pre.FAIL]
print("ok    host networking fails" if bad else "WRONG host networking passes"); wrong += not bad
sys.exit(1 if wrong else 0)
EOF
wrong=$((wrong + $?))
echo
echo "cases that went wrong: $wrong"
exit $((wrong > 0))
