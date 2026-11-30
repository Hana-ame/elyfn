#!/usr/bin/env bash
set -euo pipefail

# .env 由 config.js 内部安全解析加载，不在 Shell 中 source，避免恶意字符触发命令执行
exec node index.js
