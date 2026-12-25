<div align="center">
  <img src="resources/icon.png" alt="CyberSlots" width="80" height="80" />
  <h1>CyberSlots · 赛博老虎机</h1>
  <p><strong>把主流 AI 编程 Agent 装进同一个桌面与手机工作台——多模型赛马、跨引擎子代理、手机全功能远控，一屏掌控。</strong></p>

  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4a5568?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Mobile-PWA%20Full%20Client-d97706?style=flat-square" alt="Mobile PWA" />
    <img src="https://img.shields.io/badge/Engines-8%20Local%20CLIs-2563eb?style=flat-square" alt="8 Local CLIs" />
    <img src="https://img.shields.io/badge/License-MIT-16a34a?style=flat-square" alt="MIT License" />
    <a href="https://linux.do" alt="LINUX DO"><img src="https://img.shields.io/badge/Community-LINUX%20DO-FFB003?style=flat-square" alt="LINUX DO" /></a>
  </p>

  </div>
  <video src="https://github.com/user-attachments/assets/dbb4f331-2c3a-4c16-b03d-6375b03954a6" controls></video>
  <div align="center">
    <img src="docs/images/desktop-new-session.png" alt="CyberSlots 八引擎新建会话与 Worktree 隔离" width="100%" />
</div>

---

## 为什么做 CyberSlots

单一 AI Agent 总有盲区、会撞配额限流，还会困在自己的首稿假设里反复返工，最后只能由你来兜底修 Bug。

**CyberSlots 把你本机的 8 大顶级 AI Agent 编排成一支协同工程团队。** 让对手只读盲跑、互相挑刺反驳，通过内置 MCP 后台并行派活，对话中途无损切换 Agent，并坚守一条铁律：**写代码的人绝不自审** —— 离开工位也能用手机掌控 One-Man-Army 全流程。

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

## 核心亮点

- **8 大引擎直连本机 CLI** — 支持 **Claude Code、Codex、Kimi Code、opencode、Oh My Pi (omp)、Pi、DeepSeek Harness (DSH)、Antigravity (agy)**。零中转代理，直接复用本机配置与登录态；支持**对话中途无感换引擎**、统一 MCP / Skill 投射与 CLI 版本管理。
- **跨引擎子代理（XAgent）与原生协作看板** — 通过内置 MCP 让任意引擎调度另一引擎充当子代理（实时任务卡、权限回传、Worktree 隔离、结果自动回灌）；深度适配 **Claude 动态 Workflow / Agent Teams**、**Kimi Tower + 收件箱**、**Antigravity Swarm 实时看板**与**多账号自动切号**。
- **多模型「赛马」** — 2～3 位选手（支持跨引擎混搭）同台竞速：只读盲跑规划 → 交叉反驳 → 裁判带溯源融合 → 施工 → 独立审计与自动打回修复，并给出分阶段 Token 与费用拆解。
- **手机全功能 PWA 远控** — 扫码即连（局域网直连 + 自托管轻量中继自动切换）：发起会话与赛马、**运行中实时插话纠偏**、带 AI 风险解读的权限审批、看 Diff / 改代码 / 合流 Worktree、远程监控电脑负载、Web Push 推送，以及**实时查看并远程操控电脑与浏览器**。
- **研发内置浏览器 & 三端 Computer Use** — 面向前端研发的内置浏览器，支持操作录制回放、页面框选批注、Console/Network 抓包一键发给 Agent，以及全套 DevTools / Playwright MCP 工具（性能追踪、无障碍/SEO 审计、像素比对、接口 Mock）。**Windows / macOS / Linux** 桌面控制采用「控件树优先 + 像素变化自校验」，更快、更省 Token。
- **影子 Git & Worktree 隔离** — 仓库外影子 Git 每轮无感快照，零污染 `.git`，支持**提问级一键回退**（代码、对话与草稿同步还原）；会话级 Git Worktree 隔离多任务并行改代码并安全合流。
- **IDE 级工作区与效率工具** — 内置 CodeMirror 6 编辑器、三视图 Diff、HTML / 自动纠错 Mermaid 实时预览、**总控台（One-Man-Army，支持中断任务一键继续）**、分支侧聊（Sidechat）、排队与中途纠偏（Steer）、可视化定时任务、**SlotBot** 桌面萌宠，以及含缓存命中与真实 `tok/s` 的精细用量费用统计（`¥` / `$`）。

## 界面一览

### 桌面端（浅色 &amp; 深色主题）

<p align="center">
  <img src="docs/images/desktop-switch-engine.png" alt="对话中途随时切换引擎" width="720" /><br />
  <sub><strong>多引擎中途互切</strong> — 对话里随时切往或分叉至 8 大本地引擎（含 DeepSeek Harness 四种模式），完整保留上下文</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-xagent.png" alt="XAgent 跨引擎互相调度" width="780" /><br />
  <sub><strong>XAgent 跨引擎互相调度</strong> — 任意引擎通过内置 MCP 并行派发其他引擎子代理（如 Oh My Pi 同时调度 DSH 与 Antigravity）</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-race-plans.png" alt="深色主题多模型赛马" /><br />
  <sub><strong>多模型赛马 — 盲审规划与交叉反驳</strong> — 三大引擎同台独立出方案并互读互挑刺</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-race-audit.png" alt="深色赛马审计通过与统计" /><br />
  <sub><strong>多模型赛马 — 独立审计与费用拆解</strong> — 独立审计通过交付 &amp; 分阶段 Token / 缓存 / 费用统计</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-browser-annotate.png" alt="内置浏览器网页批注与抓包" /><br />
  <sub><strong>研发内置浏览器数据直通 Agent</strong> — 页面框选批注 &amp; Network 抓包一键直达左侧对话</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-en-changes.png" alt="影子 Git 变更与 Diff 对照" /><br />
  <sub><strong>影子 Git 与多会话 Diff 对比</strong> — 三栏差异视图、多会话外部变更归属识别与一键回退</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-en-editor.png" alt="内置代码编辑器" /><br />
  <sub><strong>内置代码编辑器</strong> — 品牌图标文件树 + CodeMirror 6（Git Gutter 变更标记）</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-mission-control.png" alt="总控台" /><br />
  <sub><strong>总控台（One-Man-Army）</strong> — 跨引擎并行任务一屏统管</sub>
</p>

<p align="center">
  <img src="docs/images/desktop-workspace.png" alt="主对话与分支侧聊" /><br />
  <sub><strong>工作区 &amp; Sidechat</strong> — 实时过程流、模型提问与分支侧聊</sub>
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
  <summary><strong>展开更多截图</strong>（手机中途切引擎、浏览器操作录制与 Network 详情、中断一键继续、自动任务、SlotBot、Swarm 与手机端编辑器）</summary>
  <br />
  <p align="center">
    <img src="docs/images/mobile-switch-engine.png" alt="手机端中途切换引擎（将 fork 新会话）" width="480" /><br />
    <sub><strong>手机端中途切换引擎</strong> — 完整保留上下文 fork 至 8 大任意引擎</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-browser-recording.png" alt="内置浏览器操作录制" /><br />
    <sub><strong>浏览器操作录制回放</strong> — 多步骤带图自动打包发给 Agent</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-en-browser-network.png" alt="内置浏览器 Network 请求详情直发" width="720" /><br />
    <sub><strong>Network 请求详情直发</strong> — 勾选请求头/Payload 一键发给 Agent 排障</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-dark-resume.png" alt="深色总控台中断任务一键继续" /><br />
    <sub><strong>中断任务一键恢复（深色）</strong> — 一键续跑未完成的赛马与任务</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-automations.png" alt="可视化自动任务" /><br />
    <sub><strong>可视化自动任务</strong> — 绑定多会话、切引擎与定时/手动触发</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-slotbot.png" alt="SlotBot 桌面萌宠与任务完成提示" width="420" /><br />
    <sub><strong>SlotBot 桌面萌宠</strong> — 主窗最小化时悬浮桌面并推送任务完成提醒</sub>
  </p>
  <p align="center">
    <img src="docs/images/desktop-changes.png" alt="浅色主题影子 Git 变更清单" /><br />
    <sub><strong>浅色主题变更清单</strong> — 未提交 / 已提交分流与多会话归属标注</sub>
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

## 快速开始

**环境要求**：Node.js `>= 22.19`（或 `>= 24`），并至少安装一款支持的本机 CLI（`claude` / `codex` / `kimi` / `opencode` / `omp` / `pi` / `dsh` / `agy`，首次启动自动检测）。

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
```

- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 架构与模块职责：[docs/agents/architecture.md](docs/agents/architecture.md)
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
