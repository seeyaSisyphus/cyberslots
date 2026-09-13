# 4.184 双端会话操作菜单四大逻辑区块分组与通透微线重构

## 业务背景与用户诉求

在 CyberSlots 的日常会话管理中，随着会话生命周期与周边工具生态的不断演进，会话标题栏「⋯」更多操作菜单以及移动端（`mobile/` PWA）会话操作菜单承载了多项功能：
- 重命名会话（Rename）
- 添加项目 / 管理工作区（Workspace）
- 置顶 / 取消置顶（Pin）
- 锁定 / 解锁（Lock）
- 创建分支（Fork / Sidechat）
- 归档对话（Archive）
- 添加定时任务 / 查看定时任务（Cron）
- 导出为 Markdown / 导出对话日志（Export）
- 用量统计（Usage）

此前双端的菜单项呈现为单列平铺列表，缺乏清晰的视觉边界与语义层级：
1. **分类与心智模型偏离**：旧版菜单中功能混杂，破坏性/移出性的「归档对话」若随意混排在常规状态操作（如置顶/锁定）之间，会给用户带来误触心理压力；
2. **缺乏视觉分组层次**：长列表缺少逻辑分块与分割线，用户在频繁执行置顶、分支或定时任务等操作时扫视成本高；
3. **移动端能力与分组未完全对齐**：移动端会话详情页内的标题操作菜单此前缺少在会话内直接归档的便捷入口，且选项排列较为零散。

为了建立清晰、直观、安全的会话操作心智模型，本轮对桌面端与移动端的会话操作菜单进行了四大逻辑业务区块重构，并为下拉菜单组件引入通透微线分隔支持。

---

## 核心设计与四大逻辑分区体系

双端统一遵循「由基础配置 $\to$ 到状态分支 $\to$ 到自动化扩展 $\to$ 到数据流出与归档出池」的层级流向：

```
┌───────────────────────────────────────┐
│ ✏️  重命名会话                         │ ── 组 1：基础配置与工作区（Basics & Workspace）
│ 📁  添加项目到本会话… / 🗂 管理工作区  │
├───────────────────────────────────────┤ ── 淡淡的分隔线（Subtle Divider）
│ 📌  置顶对话 / 取消置顶                │
│ 🔒  锁定对话 / 解锁对话                │ ── 组 2：状态、分支与生命周期（Status, Branch & Lifecycle）
│ 🌿  创建分支 (Fork / Sidechat)        │
│ 🗃️  归档对话                          │
├───────────────────────────────────────┤ ── 淡淡的分隔线（Subtle Divider）
│ ➕  添加定时任务                      │ ── 组 3：定时任务自动化（Automation & Cron）
│ ⏰  查看本会话定时任务                │
├───────────────────────────────────────┤ ── 淡淡的分隔线（Subtle Divider）
│ 📄  导出为 Markdown                   │ ── 组 4：数据导出与统计（Data Out & Stats）
│ 🐞  导出对话日志                      │
└───────────────────────────────────────┘
```

### 1. 为什么将「归档」收归在状态与生命周期组末尾？
- **心智模型一致**：重命名与工作区配置属于「基础设定」；置顶、锁定、创建分支属于「状态与结构」；归档属于「移出日常视线/生命周期管理」。
- **防误触与认知流向**：将归档作为该区块的最后一步收尾，既保证了生命周期操作的完整性，又避免将移出性操作插在添加项目与置顶之间打断高频操作心智。
- **任务与导出分流**：定时任务属于活跃自动化（Automation），排在导出（Data Out）之前，符合「运行 $\to$ 产出」的标准认知。

---

## 落地实现细节

### 1. 桌面端下拉菜单通用组件（`src/renderer/src/components/DotMenu.tsx`）
- `DotMenuItem` 接口扩展可选属性 `divider?: boolean`：
  ```ts
  export interface DotMenuItem {
    icon: React.ReactNode;
    label: string;
    danger?: boolean;
    disabled?: boolean;
    title?: string;
    /** 在此项上方显示一条淡淡的分隔线（用于对菜单项进行逻辑分组）。 */
    divider?: boolean;
    confirmLabel?: string;
    onClick: () => void;
  }
  ```
- 渲染层在 `item.divider && idx > 0` 时自动插入 `<div className="my-1 border-t border-line/50" />`，保持通透轻盈视觉质感。

### 2. 桌面端会话标题栏菜单（`src/renderer/src/components/ChatView.tsx`）
- 按照四大逻辑区块全面重构 `DotMenu` 的 `items` 数组：
  - **组 1**：`renameChat`、`menuWorkspaceAdd / menuWorkspaceManage`；
  - **组 2**（带 `divider: true`）：`pinChat / unpinChat`、`lockChat / unlockChat`、`forkChat`、`archiveChat / unarchiveChat`；
  - **组 3**（带 `divider: true`）：`cronStripAdd`、`cronViewForChat`；
  - **组 4**（带 `divider: true`）：`exportChat`、`exportLogs`。

### 3. 移动端标题操作菜单（`mobile/src/pages/SessionPage.tsx`）
- 按照同构的四大逻辑区块组织菜单按钮，并在各区块之间插入 `<div className="my-1 mx-1 border-t border-line/40" />`：
  - **组 1**：✏️ 重命名 / 🗂 工作区与目录 / 📄 文件与变更 / 🖥 终端；
  - **组 2**：📌 置顶与取消置顶 / 🔒 锁定与解锁 / 🌿 分支 (Sidechat) / 🗃️ 归档对话（补齐锁定守卫与会话内归档跳转）；
  - **组 3**：➕ 新建定时任务 / ⏰ 查看定时任务；
  - **组 4**：📊 用量统计。
- 遵循移动端无生硬硬线与一体化规范，分隔线采用极淡透明度微线。

---

## 验证与测试

1. **类型检查与静态守卫**：
   - `npm run typecheck`（Node + Web 双配置 + hooks-guard 守卫 162 个文件）100% 零错误通过；
   - 移动端 `cd mobile && npx tsc --noEmit` 零错误通过。
2. **全量回归测试**：
   - 运行全量 `npm test`（Vitest 套件 144 个测试文件、1332 个用例全部通过）。
