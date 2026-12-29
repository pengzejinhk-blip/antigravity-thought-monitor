#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/thought-monitor"

mkdir -p "$TARGET_DIR"

for item in plugin.json README.md LICENSE assets skills sidecars; do
  if [ -e "${SCRIPT_DIR}/${item}" ]; then
    rm -rf "${TARGET_DIR}/${item}"
    cp -R "${SCRIPT_DIR}/${item}" "${TARGET_DIR}/${item}"
  fi
done

SIDECAR_JSON="${TARGET_DIR}/sidecars/monitor/sidecar.json"
if command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
  NODE_MAJOR="$("$NODE_BIN" -e "console.log(Number(process.versions.node.split('.')[0]))" 2>/dev/null || echo 0)"
  if [ "$NODE_MAJOR" -ge 22 ] 2>/dev/null && [ -f "$SIDECAR_JSON" ]; then
    "$NODE_BIN" -e "
      const fs = require('node:fs');
      const p = process.argv[1];
      const cmd = process.argv[2];
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
      cfg.command = cmd;
      fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    " "$SIDECAR_JSON" "$NODE_BIN"
    echo "已检测到 Node.js (>= 22): ${NODE_BIN}"
  else
    echo "警告：检测到 Node.js 版本低于 22，sidecar.json 保留默认 \"node\"。" >&2
  fi
else
  echo "警告：未检测到 node 命令，sidecar.json 保留默认 \"node\"。请安装 Node.js >= 22 并加入 PATH。" >&2
fi

echo "已安装 thought-monitor -> ${TARGET_DIR}"
echo "未修改 config.json，也未关闭正在运行的 Antigravity。"
echo "请在完成当前任务后重启一次 Antigravity 以加载 Sidecar 面板。"
