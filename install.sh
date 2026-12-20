#!/usr/bin/env sh
set -eu

# agy-fast one-command installer for macOS / Linux
# Local usage:
#   ./install.sh
#   ./install.sh --project /path/to/repo
#   ./install.sh doctor
#   ./install.sh uninstall
# Remote usage:
#   curl -fsSL https://raw.githubusercontent.com/INK-Q/agy-fast/main/install.sh | sh

PLUGIN_NAME="agy-fast"
DEFAULT_REPO="https://github.com/INK-Q/agy-fast.git"
if [ -n "${HOME:-}" ]; then
  DEFAULT_TARGET="${HOME}/.gemini/config/plugins/${PLUGIN_NAME}"
else
  DEFAULT_TARGET=""
fi

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "${NODE_BIN}" ]; then
  for cand in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /home/linuxbrew/.linuxbrew/bin/node \
    /opt/local/bin/node \
    /usr/bin/node \
    "${HOME:+${HOME}/.local/bin/node}" \
    "${HOME:+${HOME}/.volta/bin/node}" \
    "${HOME:+${HOME}/.local/share/fnm/aliases/default/bin/node}" \
    "${HOME:+${HOME}/.nvm/current/bin/node}" \
    "${ANTIGRAVITY_NODE_PATH:-}" \
    "${HOME:+${HOME}/Library/Application Support/Antigravity/bin/agy-node}"; do
    if [ -n "${cand}" ] && [ -f "${cand}" ] && [ -x "${cand}" ]; then
      NODE_BIN="${cand}"
      break
    fi
  done
fi

if [ -z "${NODE_BIN}" ]; then
  echo "Error: Node.js >= 20 is required. Install Node.js first: https://nodejs.org/" >&2
  exit 1
fi

NODE_MAJOR="$("${NODE_BIN}" -p "process.versions.node.split('.')[0]")"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (found $("${NODE_BIN}" -v))." >&2
  exit 1
fi

HAS_SUBCMD=0
SUBCMD=""
EXPECT_VAL=0
for arg in "$@"; do
  if [ "${EXPECT_VAL}" -eq 1 ]; then
    EXPECT_VAL=0
    continue
  fi
  case "${arg}" in
    --)
      break
      ;;
    --target|--project|--bin-shim-dir|--auto-update|--interval|--channel|--repo|--edits-format|--tool-loading|--profile|--rules-profile|--node-path|--spill|--swarm-rules|--skip-version|--host|--tools|--schema-compat)
      EXPECT_VAL=1
      ;;
    -h|--help)
      HAS_SUBCMD=1
      SUBCMD="${arg}"
      break
      ;;
    -*)
      ;;
    install|update|config|mcp|mcp-config|swarm-brief|uninstall|status|doctor)
      HAS_SUBCMD=1
      SUBCMD="${arg}"
      break
      ;;
    *)
      break
      ;;
  esac
done

# In `curl ... | sh`, $0 is the shell name rather than the installer path.
# Never infer a local plugin from the current workspace in that case.
# Explicit paths and `sh install.sh` remain supported on macOS / Linux.
SCRIPT_DIR=""
case "$0" in
  */*|*.sh)
    if [ -f "$0" ]; then
      case "$0" in
        */*) script_parent=${0%/*} ;;
        *)   script_parent=. ;;
      esac
      SCRIPT_DIR="$(CDPATH= cd -P "${script_parent:-/}" 2>/dev/null && pwd -P)" || SCRIPT_DIR=""
    fi
    ;;
esac

# Verify plugin identity before running a local scripts/install.mjs. A different
# plugin in the current workspace must never be mistaken for agy-fast.
if [ -n "$SCRIPT_DIR" ] &&
   [ -f "${SCRIPT_DIR}/plugin.json" ] &&
   [ -f "${SCRIPT_DIR}/scripts/install.mjs" ] &&
   "${NODE_BIN}" -e 'const fs = require("node:fs"); try { if (JSON.parse(fs.readFileSync(process.argv[1], "utf8")).name !== "agy-fast") process.exit(1); } catch { process.exit(1); }' "${SCRIPT_DIR}/plugin.json"; then
  if [ "${HAS_SUBCMD}" -eq 1 ]; then
    exec "${NODE_BIN}" "${SCRIPT_DIR}/scripts/install.mjs" "$@"
  else
    exec "${NODE_BIN}" "${SCRIPT_DIR}/scripts/install.mjs" install "$@"
  fi
fi

# Allow running doctor/status/uninstall directly against an existing install
if [ "${HAS_SUBCMD}" -eq 1 ] && [ "${SUBCMD}" != "install" ] && [ -n "${DEFAULT_TARGET}" ] && [ -f "${DEFAULT_TARGET}/scripts/install.mjs" ]; then
  exec "${NODE_BIN}" "${DEFAULT_TARGET}/scripts/install.mjs" "$@"
fi

# Remote clone mode when executed via pipe (e.g. curl -fsSL ... | sh)
REPO_URL="${AGY_FAST_REPO:-${DEFAULT_REPO}}"
case "${REPO_URL}" in
  ""|-*)
    echo "Error: Invalid AGY_FAST_REPO URL: ${REPO_URL}" >&2
    exit 1
    ;;
esac
if ! "${NODE_BIN}" -e 'const u = process.argv[1]; if (!u || !u.trim() || u.trim().startsWith("-") || /[\0\r\n]/.test(u)) process.exit(1);' -- "${REPO_URL}"; then
  echo "Error: Invalid AGY_FAST_REPO URL: ${REPO_URL}" >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required for remote installation." >&2
  exit 1
fi

TMP_CLONE="$(mktemp -d "${TMPDIR:-/tmp}/agy-fast-install.XXXXXX")"
cleanup() {
  rm -rf "${TMP_CLONE}"
}
trap cleanup EXIT INT TERM

echo "Cloning agy-fast from ${REPO_URL}..."
git clone --depth 1 -- "${REPO_URL}" "${TMP_CLONE}"

if [ "${HAS_SUBCMD}" -eq 1 ]; then
  "${NODE_BIN}" "${TMP_CLONE}/scripts/install.mjs" "$@"
else
  "${NODE_BIN}" "${TMP_CLONE}/scripts/install.mjs" install "$@"
fi
