# shellcheck shell=bash
# Source this file from bash; do not execute it:
#
#   . tools/env.sh
#
# Makes sure that `node` and `npm` on PATH, for the current shell, are a Node.js toolchain the engine
# accepts. The engine needs Node >= 24.22.1 (package.json "engines") and its typecheck script calls
# `npm` from PATH, so node and npm must come from the same install.
#
# Only the 24 line is picked up automatically. The engine's image is built on Node 24 (Dockerfile), and
# under Node 25.8.1 two of its tests fail every time (2026-12-26: the outbound secure-proxy test and the
# disk search test), although "engines" would let 25 through. A newer major on PATH is therefore skipped,
# not used.
#
# Lookup, first match wins:
#   1. ALPHALOOP_NODE_HOME, when set: an install prefix (the directory that contains bin/node and
#      bin/npm). It is used or the script fails; nothing else is tried. This is the one way to run a
#      major other than 24 on purpose: only the minimum version is checked.
#   2. The node already on PATH, when it is a new enough 24 and the npm that PATH resolves sits beside
#      it and runs (nvm, a distribution package, Homebrew, a CI image). PATH is left as it is.
#   3. The official binary tarball from https://nodejs.org/dist/ for this machine, unpacked as
#        ~/.local/share/node-v24.<minor>.<patch>-<os>-<arch>
#      (linux-x64, linux-arm64, darwin-arm64 or darwin-x64). The newest such directory whose node and
#      npm both run is put first on PATH.
#
# Prints nothing on success. Returns 1 with a message on stderr when no usable install is found.

if [ -z "${BASH_VERSION:-}" ]; then
  echo "tools/env.sh: this file only works in bash, and this shell is not bash (macOS defaults to zsh)." >&2
  echo "tools/env.sh: wrap the command instead:  bash -c '. tools/env.sh && npm ...'  (tools/check.sh already runs in bash)." >&2
  return 1 2> /dev/null || exit 1
fi

if [ "${BASH_SOURCE[0]:-}" = "${0:-}" ]; then
  echo "tools/env.sh must be sourced, not executed:  . tools/env.sh" >&2
  exit 2
fi

# Succeeds when version $1 is at least version $2.
_alphaloop_version_at_least() {
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n 1)" = "$2" ]
}

# The <os>-<arch> part of the official tarball's name for this machine; empty when there is none.
_alphaloop_node_platform() {
  local os arch
  case "$(uname -s)" in
    Linux) os="linux" ;;
    Darwin) os="darwin" ;;
    *) return 0 ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch="x64" ;;
    arm64 | aarch64) arch="arm64" ;;
    *) return 0 ;;
  esac
  printf '%s-%s' "$os" "$arch"
}

_alphaloop_node_env() {
  local min="24.22.1" major="24" prefix="${ALPHALOOP_NODE_HOME:-}" dir ver best_ver=""
  local path_node path_npm path_note="none" share_note="none" platform later
  platform="$(_alphaloop_node_platform)"

  if [ -n "$prefix" ]; then
    if [ ! -x "$prefix/bin/node" ] || [ ! -e "$prefix/bin/npm" ]; then
      echo "tools/env.sh: ALPHALOOP_NODE_HOME ($prefix) has no bin/node and bin/npm" >&2
      return 1
    fi
    best_ver="$("$prefix/bin/node" --version)"
    best_ver="${best_ver#v}"
    if ! _alphaloop_version_at_least "$best_ver" "$min"; then
      echo "tools/env.sh: ALPHALOOP_NODE_HOME ($prefix) holds Node.js $best_ver; >= $min is needed" >&2
      return 1
    fi
  else
    path_node="$(type -P node || true)"
    if [ -n "$path_node" ]; then
      path_npm="$(type -P npm || true)"
      ver="$("$path_node" --version 2> /dev/null || true)"
      ver="${ver#v}"
      if [ "$path_npm" != "${path_node%/*}/npm" ]; then
        path_note="$path_node (${ver:-unknown version}), but the npm on PATH is not beside it"
      elif [ -z "$ver" ] || ! _alphaloop_version_at_least "$ver" "$min"; then
        path_note="$path_node (${ver:-unknown version}), too old"
      elif [ "${ver%%.*}" != "$major" ]; then
        path_note="$path_node ($ver), not the $major line the engine is built and tested on"
      elif ! "$path_npm" --version > /dev/null 2>&1; then
        path_note="$path_node ($ver), but the npm beside it does not run"
      else
        return 0
      fi
    fi

    # find, not a shell glob: the caller's shell may have globbing off or failglob on. The version comes
    # from the binary, not the directory name: a half-unpacked tarball has the name and does not run.
    while IFS= read -r dir; do
      if [ ! -x "$dir/bin/node" ] || [ ! -e "$dir/bin/npm" ]; then continue; fi
      ver="$("$dir/bin/node" --version 2> /dev/null || true)"
      ver="${ver#v}"
      if [ -z "$ver" ] || [ "${ver%%.*}" != "$major" ]; then continue; fi
      if ! PATH="$dir/bin:$PATH" "$dir/bin/npm" --version > /dev/null 2>&1; then continue; fi
      if [ -z "$best_ver" ] || _alphaloop_version_at_least "$ver" "$best_ver"; then
        prefix="$dir"
        best_ver="$ver"
      fi
    done < <(find "${HOME:-/nonexistent}/.local/share" -maxdepth 1 \
      -name "node-v$major.*-${platform:-none}" 2> /dev/null)
    if [ -n "$prefix" ] && ! _alphaloop_version_at_least "$best_ver" "$min"; then
      share_note="newest is $best_ver, too old"
      prefix=""
    fi

    if [ -z "$prefix" ]; then
      echo "tools/env.sh: no Node.js $major (>= $min) with npm found." >&2
      echo "tools/env.sh:   node on PATH: $path_note" >&2
      later="$(type -aP node 2> /dev/null | tail -n +2 | tr '\n' ' ' || true)"
      if [ -n "$later" ]; then
        echo "tools/env.sh:   further node binaries on PATH, not tried: $later" >&2
      fi
      echo "tools/env.sh:   ~/.local/share/node-v$major.*-${platform:-<os>-<arch>}: $share_note" >&2
      echo "tools/env.sh: put such a Node.js on PATH, set ALPHALOOP_NODE_HOME to its install prefix, or unpack" >&2
      echo "tools/env.sh: the official ${platform:-<os>-<arch>} tarball from https://nodejs.org/dist/ under ~/.local/share." >&2
      return 1
    fi
  fi

  case "$PATH" in
    "$prefix/bin:"*) ;;
    *) PATH="$prefix/bin:$PATH" ;;
  esac
  export PATH
}

if _alphaloop_node_env; then
  unset -f _alphaloop_node_env _alphaloop_node_platform _alphaloop_version_at_least
else
  unset -f _alphaloop_node_env _alphaloop_node_platform _alphaloop_version_at_least
  return 1
fi
