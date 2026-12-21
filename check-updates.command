#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
node tools/check-upstream.mjs || true
echo ""
read -r -p "按回车键关闭窗口..." _
