---
name: thought-monitor
description: 当用户想打开、查看或实时监控当前会话的 AI 思维链（思考过程/thinking）面板时使用。
---

# 思维链实时监视器

本插件通过 Sidecar 在 Antigravity 右侧辅助面板提供 `thought-monitor/monitor` 实时思维链监视界面。

## 使用步骤

1. 确认 `thought-monitor` 插件已启用并正在运行（若尚未重启客户端加载新 Sidecar，提醒用户重启一次 Antigravity）。
2. 在回复中提供可左键点击打开/切换右侧面板的 `sidecar://` 链接：

[思维链实时监视器](sidecar://thought-monitor/monitor/ui.html)

3. 不要在未确认运行状态时重复输出多个相同链接；如需说明刷新时机，提示用户：长任务执行期间，每一步思考摘要写入本地 `transcript.jsonl` 后会自动更新到面板中。
