#!/usr/bin/env bash
# WorkBuddy Bridge — macOS Finder double-click launcher (zero dependencies)
set -euo pipefail

cd "$(dirname "$0")"

find_node() {
  # 显式覆盖最高优先（与 lib/node-runtime.mjs 的 WORKBUDDY_NODE_PATH 同口径）
  if [ -n "${WORKBUDDY_NODE_PATH:-}" ] && [ -x "${WORKBUDDY_NODE_PATH}" ]; then
    printf '%s\n' "${WORKBUDDY_NODE_PATH}"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for p in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /usr/bin/node \
    "$HOME/.volta/bin/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.nvm/current/bin/node"; do
    if [ -x "$p" ]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  # WorkBuddy / CodeBuddy 会话自带的版本化 Node：没装系统 Node 的机器上，
  # 桥/控制台实际就是靠它在跑，启动器必须认识它。glob 无匹配时保持字面量、
  # -x 检查失败跳过；多版本并存时字典序最后一个即最新版本。
  local latest=""
  for p in "$HOME"/.workbuddy*/binaries/node/platforms/*/versions/*/bin/node \
           "$HOME"/.codebuddy*/binaries/node/platforms/*/versions/*/bin/node; do
    if [ -x "$p" ]; then
      latest="$p"
    fi
  done
  if [ -n "$latest" ]; then
    printf '%s\n' "$latest"
    return 0
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo ""
  echo "  [!] 未找到 Node.js 18+。"
  echo "  请先安装：brew install node  或前往 https://nodejs.org/"
  echo ""
  read -r -p "按回车键关闭窗口..." _
  exit 1
fi

"$NODE_BIN" tools/tray-start.mjs
sleep 2
