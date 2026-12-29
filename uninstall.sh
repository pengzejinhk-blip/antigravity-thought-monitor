#!/bin/sh
set -eu

TARGET_DIR="${HOME}/.gemini/config/plugins/thought-monitor"
if [ -e "$TARGET_DIR" ]; then
  rm -rf "$TARGET_DIR"
  echo "已卸载 thought-monitor (${TARGET_DIR})"
else
  echo "未找到已安装的 thought-monitor (${TARGET_DIR})"
fi
echo "本地会话日志与 Antigravity 配置均未受影响。"
