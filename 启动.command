#!/usr/bin/env bash
# WorkBuddy Bridge — macOS Finder double-click launcher (zero dependencies)
set -euo pipefail

cd "$(dirname "$0")"

find_node() {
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
