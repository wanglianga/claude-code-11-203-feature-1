#!/usr/bin/env bash
# 203 / 203-1 热像复核：一键本地验收（构建 + 三套 Chromium 协议核对）。
# 不依赖 Docker；使用容器内预装的 Node 22 与全局 Playwright Chromium。
set -euo pipefail
cd "$(dirname "$0")/.."

export PATH="/opt/node-22/bin:${PATH:-}"

echo "[verify] 1/4 类型检查"
npm run typecheck

echo "[verify] 2/4 生产构建"
npm run build

echo "[verify] 3/4 对照入口（逐步 + 160ms 连发两趟）"
node scripts/verify-acceptance.mjs --serve

echo "[verify] 4/4 温区复核（逐步 + 90ms 快调两趟）"
node scripts/verify-region.mjs --serve
node scripts/verify-region-rapid.mjs --serve

echo "[verify] 完成，证据见 verify-out/：report.json / VERIFY-REPORT.md、region-report.json / REGION-VERIFY-REPORT.md、region-rapid-report.json"
