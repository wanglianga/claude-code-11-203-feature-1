#!/usr/bin/env bash
# 203 热像复核：一键本地验收（构建 + 两趟 Chromium 协议核对）。
# 不依赖 Docker；使用容器内预装的 Node 22 与全局 Playwright Chromium。
set -euo pipefail
cd "$(dirname "$0")/.."

export PATH="/opt/node-22/bin:${PATH:-}"

echo "[verify] 1/3 类型检查"
npm run typecheck

echo "[verify] 2/3 生产构建"
npm run build

echo "[verify] 3/3 Playwright 验收（900x700，CPU x4；逐步 + 160ms 连发两趟）"
node scripts/verify-acceptance.mjs --serve

echo "[verify] 完成，证据见 verify-out/report.json 与 verify-out/VERIFY-REPORT.md"
