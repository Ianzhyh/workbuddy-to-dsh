#!/usr/bin/env bash
# Optional macOS SwiftBar / xbar menu bar widget (zero dependencies)
# Copy or symlink into your SwiftBar plugin folder and adjust WORKBUDDY_ROOT if needed.
#
# <xbar.title>WorkBuddy Bridge</xbar.title>
# <xbar.version>v1.0</xbar.version>
# <xbar.desc>Shows WorkBuddy Bridge status, active quota, pooled accounts, and quick actions.</xbar.desc>

PORT="${DASHBOARD_PORT:-8792}"
JSON="$(curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/overview" 2>/dev/null || true)"

if [ -z "$JSON" ]; then
  echo "WB off | color=#8e8e93"
  echo "---"
  echo "控制台未运行 | color=#8e8e93"
  echo "打开本地地址 | href=http://127.0.0.1:${PORT}/"
  exit 0
fi

node -e '
const data = JSON.parse(process.argv[1]);
const b = data.bridge || {};
const q = data.quota;
const p = data.pool || {};
const port = process.argv[2];
const running = Boolean(b.running);
const creditStr = q ? (q.unlimited ? "∞" : Math.round(Number(q.total) || 0)) : "—";
const dotColor = running ? "#34c759" : "#ff9f0a";
console.log(`WB ${creditStr} | color=${dotColor}`);
console.log("---");
console.log(`桥状态: ${running ? "运行中 (PID " + (b.pid || "?") + ")" : "未运行"}`);
if (q) console.log(`当前号余额: ${q.unlimited ? "不限量" : q.total}`);
if (p.pooledCount > 1) console.log(`协同共享池: ${p.pooledCount} 个号 · 合计 ${Math.round((Number(p.pooledTotal) || 0) * 100) / 100} 积分`);
console.log("---");
console.log(`打开控制台 | href=http://127.0.0.1:${port}/`);
console.log(`刷新积分 | bash=curl param1=-s param2=-X param3=POST param4=-H param5="x-workbuddy-panel: 1" param6=http://127.0.0.1:${port}/api/quota/refresh terminal=false refresh=true`);
console.log(`重启桥 | bash=curl param1=-s param2=-X param3=POST param4=-H param5="x-workbuddy-panel: 1" param6=http://127.0.0.1:${port}/api/bridge/restart terminal=false refresh=true`);
' "$JSON" "$PORT"
