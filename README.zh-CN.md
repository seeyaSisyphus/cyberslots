<div align="center">
  <img src="resources/icon.png" alt="CyberSlots" width="80" height="80" />
  <h1>CyberSlots · 赛博老虎机</h1>
  <p><em>One-Man Army</em></p>
  <p><strong>把主流 AI 编程 Agent 装进同一个桌面与手机工作台——多模型赛马、跨引擎子代理、手机全功能远控，一屏掌控。</strong></p>

  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>

  <p>
    <a href="#download"><strong>下载最新版</strong></a> &nbsp;·&nbsp;
    <a href="https://github.com/seeyaSisyphus/cyberslots/releases">全部版本</a> &nbsp;·&nbsp;
    <a href="#核心亮点">核心亮点</a> &nbsp;·&nbsp;
    <a href="#quick-start">源码构建</a> &nbsp;·&nbsp;
    <a href="./CHANGELOG.md">更新日志</a>
  </p>

  <p>
    <a href="https://github.com/seeyaSisyphus/cyberslots/releases/latest"><img src="https://img.shields.io/github/v/release/seeyaSisyphus/cyberslots?style=flat-square&amp;label=release&amp;color=d97706" alt="最新版本" /></a>
    <a href="https://github.com/seeyaSisyphus/cyberslots/releases"><img src="https://img.shields.io/github/downloads/seeyaSisyphus/cyberslots/total?style=flat-square&amp;label=downloads&amp;color=2563eb" alt="总下载量" /></a>
    <img src="https://img.shields.io/badge/Platform-Win%20%7C%20macOS%20%7C%20Linux-4a5568?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Mobile-PWA-d97706?style=flat-square" alt="Mobile PWA" />
    <img src="https://img.shields.io/badge/Engines-8%20CLIs-2563eb?style=flat-square" alt="8 Local CLIs" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-16a34a?style=flat-square" alt="MIT License" /></a>
    <a href="https://linux.do"><img src="https://img.shields.io/badge/Community-LINUX%20DO-FFB003?style=flat-square" alt="LINUX DO" /></a>
  </p>

  </div>
  <video src="https://github.com/user-attachments/assets/37e4ca7e-fe2c-44dc-9945-4c9ac2f77282" controls></video>

## 为什么做 CyberSlots

单一 AI Agent 总有盲区、会撞配额限流，还会困在自己的首稿假设里反复返工，最后只能由你来兜底修 Bug。

**CyberSlots 把你本机的 8 大顶级 AI Agent 编排成一支协同工程团队。** 让对手只读盲跑、互相挑刺反驳，通过内置 MCP 后台并行派活，对话中途无损切换 Agent，并坚守一条铁律：**写代码的人绝不自审** —— 离开工位也能用手机掌控 One-Man Army 全流程。

<p align="center">
  <img src="docs/images/explainer-01-why-zh.png" alt="核心思想：单一 Agent 返工死循环 vs 8 大本地 Agent 协同编排" width="100%" />
</p>
<p align="center">
  <img src="docs/images/explainer-02-race-zh.png" alt="多 Agent 对抗赛马：三路盲跑、交叉反驳、裁判融合、Worktree 隔离施工与独立盲审" width="100%" />
</p>
<p align="center">
  <img src="docs/images/explainer-03-collab-zh.png" alt="跨 Agent MCP 后台派活与对话中途 100% 上下文无损切人" width="100%" />
</p>
<p align="center">
  <img src="docs/images/explainer-04-loop-zh.png" alt="One-Man-Army 研发闭环：总控台、内置研发浏览器与影子 Git、全功能手机端 PWA" width="100%" />
</p>

---

<a id="download"></a>

## 下载与安装

直接前往 [**GitHub Releases（最新版）**](https://github.com/seeyaSisyphus/cyberslots/releases/latest) 下载预编译安装包，**无需安装 Node.js**。只需本机装有至少一款受支持的 CLI（`claude`、`codex`、`kimi`、`opencode`、`omp`、`pi`、`dsh` 或 `agy`）。

| 平台 | 架构与安装包 | 下载 | 说明 |
| :--- | :--- | :--- | :--- |
| **Windows** | x64 · `*-win-x64-setup.exe`（NSIS 安装包）/ `*-win-x64-portable.zip`（免安装便携版） | [**最新版**](https://github.com/seeyaSisyphus/cyberslots/releases/latest) | 当前为未签名包；若弹出 SmartScreen 提示，点「**更多信息 → 仍要运行**」。 |
| **macOS** | Apple 芯片（`arm64`）&amp; Intel（`x64`）· macOS 13.0+ · `.dmg` / `.zip` | [**最新版**](https://github.com/seeyaSisyphus/cyberslots/releases/latest) | 若当次发布为 ad-hoc 自签名（未经 Apple 公证），展开下方说明。 |
| **Linux** | x64 · `.AppImage` / `.deb` / `.tar.gz` | [**最新版**](https://github.com/seeyaSisyphus/cyberslots/releases/latest) | `.AppImage` 需先 `chmod +x CyberSlots-*.AppImage`（缺少依赖可装 `libfuse2` / `libfuse2t64`，或改用 `.deb` / `.tar.gz`）。 |
| **手机端 PWA** | iOS &amp; Android · 任意现代浏览器 | 桌面端内置 | 打开桌面端「设置 → 远程连接」扫码即连，无需额外安装 App。 |

<details>
  <summary><strong>macOS 首次打开提示</strong>（未公证的 ad-hoc 自签名构建）</summary>

当发布构建未配置 Apple Developer ID 公证证书时，包体采用 ad-hoc 自签名，Gatekeeper 可能提示无法验证开发者或应用已损坏。将 `CyberSlots.app` 拖入 `/Applications` 后，可在「**系统设置 → 隐私与安全性 → 仍要打开**」中放行，或在终端执行：

```bash
xattr -cr /Applications/CyberSlots.app
```

</details>

历史版本与完整更新说明见 [**Releases 页面**](https://github.com/seeyaSisyphus/cyberslots/releases)，客户端也内置了基于 GitHub Releases 的更新检查。如果想从源码运行或打包，请看下方 [快速开始（源码构建）](#quick-start)。

---

## 核心亮点

- **8 大引擎直连本机 CLI** — 支持 **Claude Code、Codex、Kimi Code、opencode、Oh My Pi (omp)、Pi、DeepSeek Harness (DSH)、Antigravity (agy)**。零中转代理，直接复用本机配置与登录态；支持**对话中途无感换引擎**、统一 MCP / Skill 投射与 CLI 版本管理。
- **跨引擎子代理（XAgent）与原生协作看板** — 通过内置 MCP 让任意引擎调度另一引擎充当子代理（实时任务卡、权限回传、Worktree 隔离、结果自动回灌）；深度适配 **Claude 动态 Workflow / Agent Teams**、**Kimi Tower + 收件箱**、**Antigravity Swarm 实时看板**与**多账号自动切号**。
- **多模型「赛马」** — 2～3 位选手（支持跨引擎混搭）同台竞速：只读盲跑规划 → 交叉反驳 → 裁判带溯源融合 → 施工 → 独立审计与自动打回修复，并给出分阶段 Token 与费用拆解。
- **手机全功能 PWA 远控** — 扫码即连（局域网直连 + 自托管轻量中继自动切换）：发起会话与赛马、**运行中实时插话纠偏**、带 AI 风险解读的权限审批、看 Diff / 改代码 / 合流 Worktree、远程监控电脑负载、Web Push 推送，以及**实时查看并远程操控电脑与浏览器**。
- **研发内置浏览器 & 三端 Computer Use** — 面向前端研发的内置浏览器，支持操作录制回放、页面框选批注、Console/Network 抓包一键发给 Agent，以及全套 DevTools / Playwright MCP 工具（性能追踪、无障碍/SEO 审计、像素比对、接口 Mock）。**Windows / macOS / Linux** 桌面控制采用「控件树优先 + 像素变化自校验」，更快、更省 Token。
- **影子 Git & Worktree 隔离** — 仓库外影子 Git 每轮无感快照，零污染 `.git`，支持**提问级一键回退**（代码、对话与草稿同步还原）；会话级 Git Worktree 隔离多任务并行改代码并安全合流。
- **IDE 级工作区与效率工具** — 内置 CodeMirror 6 编辑器、三视图 Diff、HTML / 自动纠错 Mermaid 实时预览、**总控台（One-Man-Army，支持中断任务一键继续）**、分支侧聊（Sidechat）、排队与中途纠偏（Steer）、可视化定时任务、**SlotBot** 桌面萌宠，以及含缓存命中与真实 `tok/s` 的精细用量费用统计（`¥` / `$`）。

## 界面一览

### 桌面端

<p align="center">
  <img src="docs/images/desktop-new-session.png" alt="CyberSlots 八引擎新建会话与 Worktree 隔离" width="100%" /><br />
  <sub><strong>新建会话启动器</strong> — 8 大本地引擎直连、Worktree 隔离与多目录工作区</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-workspace.png" alt="主对话与分支侧聊" width="100%" /><br />
  <sub><strong>工作区 &amp; Sidechat</strong> — 并行审计汇总表与右侧隔离分支侧聊</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-xagent.png" alt="XAgent 跨引擎互相调度" width="100%" /><br />
  <sub><strong>XAgent 跨引擎互相调度</strong> — 通过内置 MCP 并行派发 Codex、Antigravity 与 DeepSeek Harness 子代理</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-switch-engine.png" alt="对话中途随时切换引擎" width="100%" /><br />
  <sub><strong>多引擎中途互切</strong> — 对话里随时切往 8 大本地引擎，完整保留上下文</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-race-plans.png" alt="多模型赛马三路规划" width="100%" /><br />
  <sub><strong>多模型赛马 — 三路盲跑规划</strong> — Claude Code、Codex 与 Antigravity 独立出方案后进入融合裁决</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-race-rebuttal.png" alt="多模型赛马交叉反驳" width="100%" /><br />
  <sub><strong>多模型赛马 — 交叉反驳与辩护</strong> — 三位选手互读方案，吸纳对手亮点、指出盲区并捍卫取舍</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-race-audit.png" alt="赛马独立审计通过与费用拆解" width="100%" /><br />
  <sub><strong>多模型赛马 — 独立审计与费用拆解</strong> — 独立盲审通过交付 &amp; 分阶段 Token / 缓存 / 费用统计</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-mission-control.png" alt="总控台" width="100%" /><br />
  <sub><strong>总控台（One-Man-Army）</strong> — 跨引擎在途任务与已完成会话一屏统管</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-browser-annotate.png" alt="内置浏览器网页批注与抓包" width="100%" /><br />
  <sub><strong>研发内置浏览器数据直通 Agent</strong> — 页面框选批注 &amp; HTTP 500 抓包直达左侧对话</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-changes.png" alt="影子 Git 变更与 Diff 对照" width="100%" /><br />
  <sub><strong>影子 Git 与 Diff 对比</strong> — 暖白语法高亮差异视图、未提交变更跟踪与一键回退</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-editor.png" alt="内置代码编辑器" width="100%" /><br />
  <sub><strong>内置代码编辑器</strong> — CodeMirror 6 宣纸墨韵配色 + 实时 Git Gutter 变更标记</sub>
</p>

### 手机端 PWA

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-home.png" alt="移动端首页" width="360" /><br />
      <sub><strong>多引擎实时会话</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-xagent.png" alt="跨引擎子代理" width="360" /><br />
      <sub><strong>跨引擎子代理（XAgent）</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-xagent-picker.png" alt="手机端跨引擎子代理选择器" width="360" /><br />
      <sub><strong>XAgent 引擎与思考深度选择</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-race-launch.png" alt="手机发起多模型赛马" width="360" /><br />
      <sub><strong>发起多模型赛马</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-race-rebuttal.png" alt="手机端赛马交叉反驳" width="360" /><br />
      <sub><strong>赛马实时交叉反驳</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-live-steer.png" alt="运行中实时插话纠偏" width="360" /><br />
      <sub><strong>运行中实时插话</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-diff.png" alt="手机端 Diff 对比" width="360" /><br />
      <sub><strong>手机端 Diff 对比</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-worktree.png" alt="Worktree 隔离区合流" width="360" /><br />
      <sub><strong>Worktree 隔离区合流</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/mobile-pc-monitor.png" alt="手机监控电脑性能" width="360" /><br />
      <sub><strong>远程电脑负载监控</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/mobile-usage.png" alt="用量与费用统计" width="360" /><br />
      <sub><strong>用量与费用统计</strong></sub>
    </td>
  </tr>
</table>

<details>
  <summary><strong>展开更多截图</strong>（赛马发令台、战报海报、引擎管理、子代理路由、浏览器操作录制与 Network 详情、自动任务、SlotBot、Swarm 与手机端编辑器）</summary>
  <br />
  <p align="center">
    <img src="docs/images/desktop-race-setup.png" alt="赛马发令台单列界面" width="100%" /><br />
    <sub><strong>赛马发令台</strong> — 单列静谧布局，统一配置规划 / 初审 / 执行 / 多路审计与修复轮次</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-zh-race-poster.png" alt="赛马战报分享图（暖白典藏主题）" width="440" /><br />
    <sub><strong>赛马战报分享图</strong> — 可直接导出的纯矢量 SVG / 2× PNG 战报海报（暖白典藏浅色主题）</sub>
  </p>
  <p align="center">
    <img src="docs/images/mobile-switch-engine.png" alt="手机端中途切换引擎（将 fork 新会话）" width="480" /><br />
    <sub><strong>手机端中途切换引擎</strong> — 完整保留上下文 fork 至 8 大任意引擎</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-browser-recording.png" alt="内置浏览器操作录制" width="800" /><br />
    <sub><strong>浏览器操作录制回放</strong> — 多步骤带图自动打包发给 Agent</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-browser-network.png" alt="内置浏览器 Network 请求详情直发" width="760" /><br />
    <sub><strong>Network 请求详情直发</strong> — 勾选 HTTP 500 请求头与响应体一键发给 Agent 排障</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-engines.png" alt="引擎管理与兼容性诊断" width="100%" /><br />
    <sub><strong>引擎管理</strong> — 版本更新、排序、自定义 ACP 与协议兼容性诊断</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-subagent-models.png" alt="子代理角色路由设置" width="100%" /><br />
    <sub><strong>子代理角色路由</strong> — 按角色配置默认模型与思考深度</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-automations.png" alt="可视化自动任务" width="100%" /><br />
    <sub><strong>可视化自动任务</strong> — 绑定多会话或无头运行、可视化配置触发周期</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-slotbot.png" alt="SlotBot 桌面萌宠与任务完成提示" width="480" /><br />
    <sub><strong>SlotBot 桌面萌宠</strong> — 主窗最小化时悬浮桌面并推送任务完成提醒</sub>
  </p>
  <table>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/mobile-swarm.png" alt="Swarm 实时看板" width="360" /><br />
        <sub><strong>Swarm 实时看板</strong></sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/mobile-race-audit.png" alt="手机端赛马审计交付" width="360" /><br />
        <sub><strong>赛马审计交付与产物</strong></sub>
      </td>
    </tr>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/mobile-race-roles.png" alt="中途调整赛马角色" width="360" /><br />
        <sub><strong>中途热切换赛马角色</strong></sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/mobile-thinking.png" alt="模型与思考深度" width="360" /><br />
        <sub><strong>模型与思考深度滑杆</strong></sub>
      </td>
    </tr>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/mobile-editor.png" alt="手机端代码编辑器" width="360" /><br />
        <sub><strong>手机端代码编辑器</strong></sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/mobile-changes.png" alt="手机端会话变更" width="360" /><br />
        <sub><strong>会话变更清单</strong></sub>
      </td>
    </tr>
  </table>
</details>

<a id="quick-start"></a>

## 快速开始

> 只想直接体验？请前往上方 [**下载与安装**](#download) 获取预编译安装包。

**环境要求（源码构建）**：Node.js `>= 22.19`（或 `>= 24`），并至少安装一款支持的本机 CLI（`claude` / `codex` / `kimi` / `opencode` / `omp` / `pi` / `dsh` / `agy`，首次启动自动检测）。

```bash
# 安装依赖并启动开发模式
npm install
npm run dev

# 打包分发安装包
npm run dist                    # Windows（NSIS 安装包 + 绿色便携版）
npm run dist:mac                # macOS（dmg + zip，arm64 & x64）
node scripts/dist.mjs --linux   # Linux（AppImage + deb + tar.gz）
```

> **手机远控**：桌面端打开「设置 → 远程连接」开启开关，手机浏览器扫码即连（同局域网自动直连；跨网访问可按 [`resources/relay-server/`](resources/relay-server/) 自托管轻量中继）。

## 开发文档

```bash
npm run build               # 构建（先自动执行 typecheck）
npm run typecheck           # 全量类型检查
npx vitest run <file...>    # 定向单测
npm run scope:check         # 改动面边界检查
npm run check:ci            # 全部 CI 门禁（调度器：scripts/run-gates.mjs ci-all）
```

- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 架构与模块职责：[docs/agents/architecture.md](docs/agents/architecture.md)
- 子系统指南索引：[docs/agents/INDEX.md](docs/agents/INDEX.md)
- 日志系统规范：[docs/logging.md](docs/logging.md)
- 仓库协作规范：[AGENTS.md](AGENTS.md)

## 项目结构

- `src/main/` — Electron 主进程：会话与消息、引擎适配、远程中继、浏览器与电脑控制、存储等
- `src/preload/` — 预加载脚本与 IPC 桥接
- `src/renderer/src/` — 桌面端界面（React + Tailwind CSS + zustand）
- `src/shared/` — 桌面端与移动端共享的类型和纯逻辑
- `mobile/` — 手机端 PWA 客户端
- `resources/` — 应用图标、桌面侧车与自托管中继服务
- `scripts/` — 开发、构建、打包与质量门禁脚本
- `test/` — 自动化测试
- `docs/` — 架构、规范与功能文档

## 常见问题排查

- **未检测到引擎** — 确认至少一款受支持的 CLI 已安装、完成登录并位于 `PATH` 中（`claude`、`codex`、`kimi`、`opencode`、`omp`、`pi`、`dsh` 或 `agy`）。
- **构建或启动失败** — 确认使用 Node.js `>= 22.19`（或 `>= 24`），重新安装依赖（`npm ci`，手机端运行 `npm ci --prefix mobile`），再运行 `npm run typecheck` 定位错误。
- **需要诊断日志** — 应用日志写入 `userData/logs/`（`main-*.jsonl`、`renderer-*.jsonl`）；分享前请先脱敏密钥与私有路径，详见 [docs/logging.md](docs/logging.md)。
- **手机远控无法连接** — 在桌面端「设置 → 远程连接」确认已开启，且手机与桌面位于同一局域网；跨网访问请按 [`resources/relay-server/`](resources/relay-server/) 自托管中继。

## 配置

运行配置通过应用内「设置」完成，持久化到 Electron `userData/settings.json`；日志写入 `userData/logs/`。CyberSlots 直接复用本机引擎 CLI 的配置与登录态，不在仓库中保存密钥。

## 开源协议

[MIT](LICENSE)
