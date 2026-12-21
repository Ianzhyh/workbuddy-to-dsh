#!/usr/bin/env bash
# WorkBuddy Bridge — macOS / Linux background daemon launcher & CLI (zero dependencies)
# Usage: ./启动.sh [start|stop|restart|status|logs|open]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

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
  echo "[!] Node.js 18+ not found. Install via your package manager or https://nodejs.org/" >&2
  exit 1
fi

CMD="${1:-start}"
case "$CMD" in
  start)
    "$NODE_BIN" tools/tray-start.mjs
    ;;
  open)
    "$NODE_BIN" tools/tray-actions.mjs open
    ;;
  logs|log)
    tail -n 60 -f "$ROOT/dashboard/server.log"
    ;;
  stop)
    "$NODE_BIN" tools/tray-actions.mjs stop-services
    ;;
  restart)
    "$NODE_BIN" tools/tray-actions.mjs restart-services
    ;;
  status)
    "$NODE_BIN" -e '
      const fs = require("node:fs");
      const port = (() => {
        if (process.env.DASHBOARD_PORT) return Number(process.env.DASHBOARD_PORT);
        try {
          const m = /^\s*DASHBOARD_PORT\s*=\s*(\d+)/m.exec(fs.readFileSync(".env","utf8"));
          if (m) return Number(m[1]);
        } catch {}
        return 8792;
      })();
      fetch(`http://127.0.0.1:${port}/api/overview`).then(r => r.json()).then(d => {
        console.log("console : running @" + port + " (pid " + (d.console?.pid || "?") + ")");
        console.log("bridge  : " + (d.bridge?.running ? "running (pid " + d.bridge?.pid + ")" : "stopped") + " -> " + (d.bridge?.endpoint || ""));
        if (d.quota && typeof d.quota.total === "number") console.log("quota   : " + d.quota.total);
      }).catch(() => { console.log("console : stopped"); process.exit(1); });
    '
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|logs|open}" >&2
    exit 1
    ;;
esac
