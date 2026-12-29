<div align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Antigravity Thought Monitor Logo" />
  <h1>Antigravity Thought Monitor</h1>
  <p><strong>Google Antigravity 右侧面板实时思维链监视器（支持 0-Token 免费机翻）</strong></p>
  <p>
    <a href="https://github.com/pengzejinhk-blip/antigravity-thought-monitor/releases/latest"><img src="https://img.shields.io/github/v/release/pengzejinhk-blip/antigravity-thought-monitor?color=2563eb" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16a34a" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933" alt="Node.js >= 22" />
    <img src="https://img.shields.io/badge/Dependencies-Zero-64748b" alt="Zero Dependencies" />
  </p>
</div>

在 Google Antigravity 右侧辅助面板（Sidecar Aux Pane）实时查看当前会话的 AI 思维链（`thinking` 思考摘要）与工具执行步骤，方便在长任务执行期间随时审阅思路、发现方向偏差并及时介入。

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/preview-dark-bilingual.png" alt="深色 · 中英双语模式" width="100%" /><br />
      <sub><strong>深色模式 · 中英双语</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/preview-light-zh.png" alt="浅色 · 纯中文译文模式" width="100%" /><br />
      <sub><strong>浅色模式 · 纯中文译文</strong></sub>
    </td>
  </tr>
</table>

<sub>以上截图使用虚构演示会话渲染，不包含任何真实对话或个人信息。</sub>

## 主要功能

- **自动跟随最新会话**：默认锁定最近更新的会话，也可通过下拉框切换历史会话。
- **按轮次与步骤分组**：清晰展示每轮用户请求摘要，以及每一步的模型名称、时间戳、思考摘要、Token 用量与工具调用预览。
- **可选 0-Token 免费机翻（默认关闭）**：`v1.1.0` 新增右上角「`原文` / `双语` / `译文`」三态切换；开启后调用免费翻译接口（Google GTX + MyMemory 回退），自动保护反引号代码、URL 与文件路径，优先翻译最新步骤并缓存到本地 `~/.gemini/antigravity/plugin_data/thought-monitor/translate-cache.json`，不消耗任何 AI Token。
- **关键词搜索与过滤**：支持搜索并高亮思考内容/工具名（同时匹配原文与译文）、「仅看有思考」、一键折叠/展开全部。
- **智能滚动**：开启「自动滚到底部」后自动跟随新步骤；手动上滑查看历史时自动暂停，点击「↓ 回到最新」恢复。
- **一键纠偏模板**：每步卡片提供「复制纠偏」按钮，一键复制带有步骤编号与摘要的纠偏话术（译文模式下优先摘取中文摘要）。
- **自适应主题**：支持跟随系统、深色、浅色三种模式切换，专为右侧窄栏（320px–520px）优化。

## 隐私与安全设计

- **默认纯本地只读**：默认仅读取本机 `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`，不联网、不上传任何数据；仅在你主动切换至「双语」或「译文」模式时，才会将待翻译的英文思考摘要发送给 HTTPS 白名单翻译接口（`translate.googleapis.com` / `api.mymemory.translated.net`）。
- **无侵入安装**：不修改 Antigravity 安装包（`app.asar`）和全局 `config.json`。
- **零第三方依赖**：后端为纯 Node.js（>= 22）ESM 服务，前端为原生 HTML/CSS/JS。
- **严格本地隔离**：仅绑定 `127.0.0.1`，启用 `Host` / `Origin` 校验、`X-Sidecar-Token` 恒定时间鉴权、会话 ID 白名单与严格 CSP。

## 环境要求

- **Google Antigravity** 桌面端（支持 Sidecar Aux Pane 插件机制）
- **Node.js >= 22**

## 安装

可以直接前往 [GitHub Releases](https://github.com/pengzejinhk-blip/antigravity-thought-monitor/releases/latest) 下载最新的 `antigravity-thought-monitor-v1.1.0.zip` 解压，或克隆仓库后在项目根目录运行对应平台的安装脚本（安装过程不会关闭当前 Antigravity，也不会改动 `config.json`）：

### Windows (PowerShell)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

### macOS / Linux

```sh
sh ./install.sh
```

安装脚本会自动将插件复制到 `~/.gemini/config/plugins/thought-monitor`，并检测本机 `node`（>= 22）可执行文件路径写入 `sidecars/monitor/sidecar.json`。

## 启用与打开

1. **重启一次 Antigravity**，让客户端发现并启动 `thought-monitor` Sidecar 服务。
2. 前往 **Plugins / Customizations** 确认 **思维链实时监视器（`thought-monitor`）** 已启用。
3. 在聊天中输入 **「打开思维链实时监视器面板」**，点击返回的 `sidecar://` 链接即可在右侧面板打开（或直接从右侧面板列表打开「思维链监视器」）。

## 更新时机说明

监视器基于文件指纹（`conversationId:mtimeMs:size`）执行轻量短轮询（前台 1 秒 / 后台 4 秒，无常驻 SSE 长连接）：在多步长任务执行过程中，**每完成一步推理/工具调用并落盘到 `transcript.jsonl` 后，该步思考摘要就会自动出现在右侧面板中**，方便你在步骤之间及时审阅方向并介入。

## 卸载

### Windows (PowerShell)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

### macOS / Linux

```sh
sh ./uninstall.sh
```

## 目录结构

```text
antigravity-thought-monitor/
├── plugin.json                        # Antigravity 插件清单
├── assets/logo.svg                    # 插件图标
├── docs/screenshots/                  # README 界面预览截图
├── skills/thought-monitor/SKILL.md    # 聊天唤起右侧面板 Skill
├── sidecars/monitor/
│   ├── sidecar.json                   # Sidecar Aux Pane 配置
│   ├── server.mjs                     # 本地 HTTP 服务（零依赖）
│   ├── translate.mjs                  # 可选 0-Token 免费机翻与本地缓存模块
│   ├── ui.html                        # 面板页面
│   ├── styles.css                     # 样式（深浅自适应）
│   └── app.js                         # 轮询与交互逻辑
├── install.ps1 / uninstall.ps1        # Windows 安装/卸载脚本
├── install.sh / uninstall.sh          # macOS/Linux 安装/卸载脚本
├── LICENSE                            # MIT License
└── README.md
```

## License

[MIT](./LICENSE)
