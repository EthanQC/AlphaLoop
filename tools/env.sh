# shellcheck shell=bash
# Source this file from bash; do not execute it:
#
#   . tools/env.sh
#
# Puts a Node.js 24.x toolchain (node, npm, npx) first on PATH for the current shell.
# The engine needs Node >= 24.22.1 (package.json "engines") and its typecheck script calls
# `npm` from PATH, so both must come from the same install.
#
# Lookup: the official linux-x64 binary tarball from https://nodejs.org/dist/ unpacked as
#   ~/.local/share/node-v24.<minor>.<patch>-linux-x64
# The newest matching directory that has both node and npm wins. Set ALPHALOOP_NODE_HOME to an
# install prefix (the directory that contains bin/node) to use something else.
#
# Prints nothing on success. Returns 1 with a message on stderr when no usable install is found.

if [ "${BASH_SOURCE[0]:-}" = "${0:-}" ]; then
  echo "tools/env.sh must be sourced, not executed:  . tools/env.sh" >&2
  exit 2
fi

_alphaloop_node_env() {
  local min="24.22.1" prefix="${ALPHALOOP_NODE_HOME:-}" dir ver best_ver=""

  if [ -n "$prefix" ]; then
    if [ ! -x "$prefix/bin/node" ] || [ ! -e "$prefix/bin/npm" ]; then
      echo "tools/env.sh: ALPHALOOP_NODE_HOME has no bin/node and bin/npm" >&2
      return 1
    fi
    best_ver="$("$prefix/bin/node" --version)"
    best_ver="${best_ver#v}"
  else
    for dir in "${HOME:-}"/.local/share/node-v24.*-linux-x64; do
      if [ ! -x "$dir/bin/node" ] || [ ! -e "$dir/bin/npm" ]; then continue; fi
      ver="${dir##*/node-v}"
      ver="${ver%-linux-x64}"
      if [ -z "$best_ver" ] || [ "$(printf '%s\n%s\n' "$best_ver" "$ver" | sort -V | tail -n 1)" = "$ver" ]; then
        prefix="$dir"
        best_ver="$ver"
      fi
    done
  fi

  if [ -z "$prefix" ] || [ "$(printf '%s\n%s\n' "$min" "$best_ver" | sort -V | head -n 1)" != "$min" ]; then
    echo "tools/env.sh: no Node.js >= $min with npm found (looked for ~/.local/share/node-v24.*-linux-x64)." >&2
    echo "tools/env.sh: unpack the official linux-x64 tarball from https://nodejs.org/dist/ there, or set ALPHALOOP_NODE_HOME." >&2
    return 1
  fi

  case "$PATH" in
    "$prefix/bin:"*) ;;
    *) PATH="$prefix/bin:$PATH" ;;
  esac
  export PATH
}

if _alphaloop_node_env; then
  unset -f _alphaloop_node_env
else
  unset -f _alphaloop_node_env
  return 1
fi
