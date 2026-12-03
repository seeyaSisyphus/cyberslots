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
  </p>

  <img src="docs/images/desktop-new-session.png" alt="CyberSlots 八引擎新建会话与 Worktree 隔离" width="100%" />
</div>

---

## 核心亮点

- **8 大引擎直连本机 CLI** — 支持 **Claude Code、Codex、Kimi Code、opencode、Oh My Pi (omp)、Pi、DeepSeek Harness (DSH)、Antigravity (agy)**。零中转代理，直接复用本机配置与登录态；支持**对话中途无感换引擎**、统一 MCP / Skill 投射与 CLI 版本管理。
- **跨引擎子代理（XAgent）与原生协作看板** — 通过内置 MCP 让任意引擎调度另一引擎充当子代理（实时任务卡、权限回传、Worktree 隔离、结果自动回灌）；深度适配 **Claude 动态 Workflow / Agent Teams**、**Kimi Tower + 收件箱**、**Antigravity Swarm 实时看板**与**多账号自动切号**。
- **多模型「赛马」** — 2～3 位选手（支持跨引擎混搭）同台竞速：只读盲跑规划 → 交叉反驳 → 裁判带溯源融合 → 施工 → 独立审计与自动打回修复，并给出分阶段 Token 与费用拆解。
- **手机全功能 PWA 远控** — 扫码即连（局域网直连 + 自托管轻量中继自动切换）：发起会话与赛马、**运行中实时插话纠偏**、带 AI 风险解读的权限审批、看 Diff / 改代码 / 合流 Worktree、远程监控电脑负载、Web Push 推送，以及**实时查看并远程操控电脑与浏览器**。
- **研发内置浏览器 & 三端 Computer Use** — 面向前端研发的内置浏览器，支持操作录制回放、页面框选批注、Console/Network 抓包一键发给 Agent，以及全套 DevTools / Playwright MCP 工具（性能追踪、无障碍/SEO 审计、像素比对、接口 Mock）。**Windows / macOS / Linux** 桌面控制采用「控件树优先 + 像素变化自校验」，更快、更省 Token。
- **影子 Git & Worktree 隔离** — 仓库外影子 Git 每轮无感快照，零污染 `.git`，支持**提问级一键回退**（代码、对话与草稿同步还原）；会话级 Git Worktree 隔离多任务并行改代码并安全合流。
- **IDE 级工作区与效率工具** — 内置 CodeMirror 6 编辑器、三视图 Diff、HTML / 自动纠错 Mermaid 实时预览、**总控台（One-Man Army，支持中断任务一键继续）**、分支侧聊（Sidechat）、排队与中途纠偏（Steer）、可视化定时任务、**SlotBot** 桌面萌宠，以及含缓存命中与真实 `tok/s` 的精细用量费用统计（`¥` / `$`）。

## 界面一览

### 桌面端（浅色 & 深色主题）

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/desktop-race-plans.png" alt="深色主题多模型赛马" /><br />
      <sub><strong>多模型赛马（深色）</strong> — 三大引擎同台盲跑规划与交叉反驳</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/desktop-browser-annotate.png" alt="内置浏览器网页批注与抓包" /><br />
      <sub><strong>研发内置浏览器（深色）</strong> — 网页框选批注 &amp; Network 抓包直送对话</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/desktop-mission-control.png" alt="总控台" /><br />
      <sub><strong>总控台（One-Man Army）</strong> — 跨引擎并行任务一屏统管</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/desktop-workspace.png" alt="主对话与分支侧聊" /><br />
      <sub><strong>工作区 &amp; Sidechat</strong> — 实时过程流、模型提问与分支侧聊</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/desktop-editor.png" alt="内置代码编辑器" /><br />
      <sub><strong>代码编辑器</strong> — 品牌图标文件树 + CodeMirror 6（Git Gutter）</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/desktop-changes.png" alt="会话文件变更" /><br />
      <sub><strong>影子 Git 变更清单</strong> — 未提交 / 已提交分流与一键回退</sub>
    </td>
  </tr>
</table>

### 手机端 PWA

<table>
  <tr>
    <td align="center" width="25%">
      <img src="docs/images/mobile-home.png" alt="移动端首页" /><br />
      <sub><strong>多引擎实时会话</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-xagent.png" alt="跨引擎子代理" /><br />
      <sub><strong>跨引擎子代理（XAgent）</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-race-launch.png" alt="手机发起多模型赛马" /><br />
      <sub><strong>发起多模型赛马</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-race-rebuttal.png" alt="手机端赛马交叉反驳" /><br />
      <sub><strong>赛马实时交叉反驳</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="25%">
      <img src="docs/images/mobile-live-steer.png" alt="运行中实时插话纠偏" /><br />
      <sub><strong>运行中实时插话</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-diff.png" alt="手机端 Diff 对比" /><br />
      <sub><strong>手机端 Diff 对比</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-worktree.png" alt="Worktree 隔离区合流" /><br />
      <sub><strong>Worktree 隔离区合流</strong></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/images/mobile-usage.png" alt="用量与费用统计" /><br />
      <sub><strong>用量与费用统计</strong></sub>
    </td>
  </tr>
</table>

<details>
  <summary><strong>展开更多截图</strong>（赛马审计与费用拆解、中断一键继续、浏览器操作录制、自动任务、Swarm、手机端编辑器与电脑监控）</summary>
  <br />
  <table>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/desktop-race-audit.png" alt="深色赛马审计通过与统计" /><br />
        <sub><strong>独立审计与开销拆解（深色）</strong> — 审计通过交付 &amp; 分阶段 Token/费用统计</sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/desktop-dark-resume.png" alt="深色总控台中断任务一键继续" /><br />
        <sub><strong>中断任务一键恢复（深色）</strong> — 一键续跑未完成的赛马与任务</sub>
      </td>
    </tr>
    <tr>
      <td align="center" width="50%">
        <img src="docs/images/desktop-browser-recording.png" alt="内置浏览器操作录制" /><br />
        <sub><strong>浏览器操作录制回放</strong> — 多步骤带图自动打包发给 Agent</sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/images/desktop-automations.png" alt="可视化自动任务" /><br />
        <sub><strong>可视化自动任务</strong> — 绑定多会话、切引擎与定时/手动触发</sub>
      </td>
    </tr>
  </table>
  <p align="center">
    <img src="docs/images/desktop-slotbot.png" alt="SlotBot 桌面萌宠与任务完成提示" width="420" /><br />
    <sub><strong>SlotBot 桌面萌宠</strong> — 主窗最小化时悬浮桌面并推送任务完成提醒</sub>
  </p>
  <table>
    <tr>
      <td align="center" width="25%">
        <img src="docs/images/mobile-swarm.png" alt="Swarm 实时看板" /><br />
        <sub><strong>Swarm 实时看板</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-race-audit.png" alt="手机端赛马审计交付" /><br />
        <sub><strong>赛马审计交付与产物</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-race-roles.png" alt="中途调整赛马角色" /><br />
        <sub><strong>中途热切换赛马角色</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-thinking.png" alt="模型与思考深度" /><br />
        <sub><strong>模型与思考深度滑杆</strong></sub>
      </td>
    </tr>
    <tr>
      <td align="center" width="25%">
        <img src="docs/images/mobile-editor.png" alt="手机端代码编辑器" /><br />
        <sub><strong>手机端代码编辑器</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-changes.png" alt="手机端会话变更" /><br />
        <sub><strong>会话变更清单</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-pc-monitor.png" alt="手机监控电脑性能" /><br />
        <sub><strong>远程电脑负载监控</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="docs/images/mobile-race.png" alt="赛马默认配置" /><br />
        <sub><strong>赛马默认配置</strong></sub>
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

## 开源协议

[MIT](LICENSE)
