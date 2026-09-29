# 4.78 手机端 UI 品牌化升级 · 过程瀑布流 · 审批弹窗卡 · 工作区卡片与已读账收口

## 1. 概述与背景

把手机端（PWA `mobile/`）从初期「纯紧凑工具型界面」整体拉升到与桌面端一致的品牌与交互水准，并收口五处深层体验断裂与设计遗漏：

1. **视觉与情绪设计**：移植桌面拉霸仪式动效（BrandHero）与全套进/离场动画体系（`useEnterLeave` + `Sheet`），空状态、列表页大标题与 FAB、引擎图标浅底全量品牌化。
2. **过程明细瀑布流**：展开区从简版单行升级为桌面同款 `ToolLine`（可展开输出手风琴）+ `ShellCard`（命令卡带 `card-sweep` 扫描线与输出贴底查看）+ `ToolSummary` 瀑布流，投影层补齐命中数、退出码与输出截断。
3. **权限审批与提问弹窗卡**：将桌面端 `PermissionSheet` 拦截与流内记录体系移植手机端——流内 `PermissionWaitRow`（琥珀 spinner + 流光）/ `QuestionRecordCard`（加粗题面 + 多态作答记录），挂起审批自动弹出卡片，点记录行精确重开（`approvalId` 锚定防串卡）。
4. **会话列表卡片工作区**：元信息行升级为 **where · what · when** 三段层次——前置文件夹图标 + mono 基名，多根工作区带 `+N` 徽标，时间右对齐。
5. **已读状态双源判定（功能设计遗漏收口）**：桌面失焦置未读机制在手机正在查看会话时会误标黄点——引入 `locallyRead` 本机已读账（同源时间戳比较，零跨设备钟差），卡片双源压制误标。
6. **交互位置优化**：工作区管理从 ＋ 菜单归位至 ⋯ 标题菜单；详情页左侧去重复转圈；引擎选择弹框改为图标上方 4px 锚定弹出。

---

## 2. 详细设计与实现

### ① 进离场动画体系与品牌动效（`useEnterLeave.ts` / `Sheet.tsx` / `BrandHero.tsx` / `index.css`）

- **`useEnterLeave(open, duration)` 状态机**：
  - 基于 `useLayoutEffect` 实现进/离场状态翻转（严格遵循 AGENTS.md useLayoutEffect 红线，避免 useEffect 绘制后才翻转导致的「闪一帧硬切消失 + 离场动画未播」问题）。
  - 返回 `{ mounted, leaving }`，离开期间挂 `pointer-events: none`。
- **`BrandHero` 移动端移植**（`mobile/src/components/BrandHero.tsx`）：
  - 3.2s 循环拉霸仪式（拉杆下压 100° → 弹性回弹 → 机身微震 → 三星逐颗点亮 → 齐亮熄灭），渐变走 `--brand-*` Onyx 香槟金 token。
  - 应用于空会话页（`SessionPage.tsx`：BrandHero 64px + 引导文案 `hero-in` 错峰入场，替代原单行灰字）。
- **`Sheet` 底部弹层共享壳**（`mobile/src/components/Sheet.tsx`）：
  - 支持 `float`（悬浮卡片式）与 `dock`（贴底抽屉式）双变体。
  - 遮罩淡入淡出（`sheet-overlay-in/out` 240ms）+ 卡片上浮/滑入（`sheet-card-in/out` / `sheet-dock-in/out`）。
  - `dismissable=false` 为编辑类弹窗（重命名）禁用点击外部关闭，防误触丢数据。
- **列表页重构**（`HomePage.tsx`）：
  - Display 级大标题（随 tab 切换播 `title-swap`）+ 折叠式会话搜索。
  - 右下角常驻金色 ✦ FAB（`fab-in` 进场 + 按压缩放反馈）。
  - `SessionCard` 引擎图标改为圆形浅底（`bg-hover` 40px 圆片）。

### ② Function Call 过程瀑布流（桌面像素级同构）

- **数据链路投影增强**：
  - `src/shared/remote.ts` + `mobile/src/rpc/protocol.ts`：`tool_call` 消息类型扩充 `detail?: string`（输出正文）、`matches?: number`（搜索命中数）、`exitCode?: number`（退出码）、`locations?: string[]`（文件路径）。
  - `src/main/remote/settingsProjection.ts`：投影时输出正文**尾截 4KB**（`…${text.slice(-4096)}`，防超大 stdout 撑爆传输包），经既有 `tool.upsert` 节流推送实时到达。
- **组件像素级移植**（`mobile/src/components/TurnParts.tsx`）：
  - **`ToolLine`**：无框明细行，进行中 BrandSpinner（12px，`translate-y-[1.5px]` 对齐修正）/ 完成态 3px 刻度 + 动词 + mono 对象 + 命中数；有输出时点击展开 max-h-56 mono `<pre>` 手风琴（`border-l-2 pl-3`）。
  - **`ShellCard`**：圆角边框命令卡 + 终端图标 + mono 命令 + 状态机标签（`Running…` 流光 / `Failed` / `Canceled` / `Exit N` / `Ran`）；进行中卡缘 accent 35% + `card-sweep` 底缘扫描线；输出 `<pre>` max-h-64 自动贴底。
  - **`ToolStandalone`**：独立工具分派（execute → ShellCard，其余 → ToolLine）。
  - **`ToolSummary`**：完成态摘要展开区从简版紧凑行升级为 ThinkingBlock / ShellCard / ToolLine 完整瀑布流；**折叠箭头紧贴文本收口** —— 移除 `<button>` 的 `w-full` 与摘要 `<span>` 的 `flex-1`，折叠展开箭头（`chevR`/`chevD`）紧跟在摘要文本（`Explored N files` / `Ran N commands`）与失败数徽标后方，消除箭头被顶到视口右边缘的视觉断裂缺陷（与 `WorkedForRow` 及桌面端设计规范完全同构）。

### ③ 权限审批与 AskUserQuestion 弹窗卡

- **requestId 贯通**：
  - `RemoteMessage` 的 `permission` 与 `ask_user` 变体补充 `requestId: string`（主进程消息 id 是随机 UUID，审批卡关联需精确 requestId）。
  - `settingsProjection.ts` 两处投影同步带出 `raw.requestId`。
- **流内记录行**（`TurnParts.tsx`）：
  - **`PermissionWaitRow`**：warn 琥珀 BrandSpinner + 双层流光 `"Waiting for approval"` + mono 标题，点击打开对应审批卡；已答 permission 由 `buildStream` 跳过不留痕（同桌面）。
  - **`QuestionRecordCard`**：加粗问题上下文 + ✓ 选项名 / Other: 原文 / 跳过灰字多态回答行。
- **弹窗卡状态机与锚定**（`SessionPage.tsx`）：
  - **自动弹出**：`sessionApprovals` 队首新 `requestId` 首次出现自动弹 Sheet；`seenApprovalIdsRef` 去重防用户手动关闭后重复弹出。
  - **精确锚定**：`approvalId` 状态锚定当前弹出的卡片——多张审批排队时，点击流内任意一行精确打开对应卡片不串卡；应答成功随 `approval.resolved` 推送移除后**自动收起或续显下一张**。
  - **组件隔离**：`ApprovalCard` 挂载 `key={currentApproval.requestId}`，切卡自动重置内部 `checked`/`note`/`answered` 状态。
  - 清理 `MessageBubble.tsx` 内旧版锁卡死分支。

### ④ 会话列表卡片工作区与多根徽标（`SessionCard.tsx`）

- **数据链路补齐**：
  - `SessionSummary`（`remote.ts` / `protocol.ts`）新增 `workspaceRoots?: string[]`。
  - `settingsProjection.ts:toSessionSummary`（`session.list` 拉取）与 `remoteService.ts:toSummary`（`session.updated` 推送）两处同步透传。
- **卡片元信息行重构**（**where · what · when**）：
  - **where**：`Ic.folder`（lucide 路径）+ mono 10.5px 基名（Consolas 路径语义）；多根工作区追加 `+N` 圆徽（`session.workspaceRoots.filter(r => r !== cwd).length`，除当前目录外的其余工作目录数）。
  - **what**：引擎名称（`session.engine`）前置分隔点 `·`。
  - **when**：相对时间（`relative()`）推至行尾右对齐。
  - 行内对齐：行容器 `items-baseline` + 图标与徽标 `self-center`。

> **演进（2026-09-28，§4.274）**：本节确立的「行内显示**当前 active 目录** + `+N`」分工保持不变，
> 但**组头**从此承担「工作区身份」：首页按位置分组新增命名工作区一级组（`workspaceId` 聚合、
> Layers 图标 + 实体名 + 「N 目录」胶囊 + 左滑设置），桌面自定义的工作区名不再在手机端不可见。
> 数据链路相应补齐 `SessionSummary.workspaceId` 与 `PublicSettings.workspaces`。

### ⑤ 本机已读账（功能设计遗漏收口）

- **问题根因**：
  - 桌面 `session.unread` 标志由「回合结束时桌面窗口失焦」置位。当用户在手机端打开会话实时看着任务跑完时，桌面必然处于失焦态——任务完成时桌面把会话置为 `unread=true` 并推送回手机，导致手机返回列表后卡片残留未读黄点。
  - 属「未读状态只按桌面单端焦点规划、漏掉了多端同步时『当前活跃查看端不应被判未读』」的功能设计遗漏。
- **架构方案（同源时间戳比较）**：
  - `remoteStore.ts` 引入 `locallyRead: Record<sessionId, updatedAt>`，纳入 zustand persist 持久化（上限 ~300 会话裁剪）。
  - 记录的是**桌面生成的 `updatedAt` 整数时间戳**，而非手机本地时钟——完全规避跨设备时钟差。
  - `SessionPage.tsx`：
    1. 页面挂载及查看期间（`session.updatedAt` 跳变时）持续更新 `locallyRead[sessionId] = session.updatedAt`。
    2. 页面卸载时再次记账 + 补调 `session.markRead` RPC（清理桌面端未读标志 + 刷新列表）。
  - `SessionCard.tsx`：未读黄点显示条件收敛为 `session.unread && locallyRead[session.id] !== session.updatedAt`，彻底消除误标。

### ⑥ 交互位置收口

- **工作区管理入口归位**（`SessionPage.tsx`）：
  - 从输入框 ＋ 菜单移除，移入 ⋯ 标题操作菜单（与「重命名对话」并列，保留 `chatMode === 'work'` 门控）。
  - `openWorkspaceSheet` 关闭目标同步改为 `setShowTitleMenu(false)`。
- **详情页头部去重**（`SessionPage.tsx:1035`）：
  - 标题左侧 `StatusBadge` 在 `starting`/`running` 时隐藏，不再与右侧「启动中/执行中」胶囊双份转圈；保留 awaiting（黄问号）、interrupted、error、idle 纯状态指示。
- **引擎选择锚定弹出**（`SessionPage.tsx:217`）：
  - 从贴底 Sheet 改为锚定引擎图标上方 4px 弹出（`bottom = innerHeight - r.top + 4`），左缘对齐，宽 300px 封顶，永不覆盖引擎图标；接入 `useEnterLeave` 动画。


### ⑦ 工作区文件树 .gitignore 节点置灰与嵌套 git 仓库识别（2026-08-29，桌面同构）

- **双端同构置灰弱化与嵌套子仓库发现**（`WorkspaceFilesSheet.tsx` / `fsService.ts`）：
  - 移动端工作区文件树接入远程 RPC `fs.gitStatus` 返回的 `ignored: string[]` 清单（由主进程 `git status --porcelain -z --ignored=matching` 采集，目录整条折叠、叶子逐条）；
  - 支持外层无 git 仓库的多子项目/嵌套 git 仓库自动发现（主进程 `findNestedRepos` 3 层有界扫描 + 并行合并），子项目内部 `.gitignore` 规则与变更状态完整识别；
  - 维护 `ignoredKeys` 归一化集合，通过自身或祖先路径前缀判定节点是否命中忽略；
  - 命中 ignored 的文件夹图标（Folder/FolderOpen）、文件图标与节点文本统一降级为 `var(--ink-faint)` 置灰，置灰优先级压过 git 状态色；与桌面端 FileTree 体验完全对齐。

### ⑧ 手机端 Markdown 裸围栏代码块渲染收口（2026-09-01，桌面同构）

- **问题背景与根因**：
  - 用户反馈手机端在查看包含 ASCII 架构/顺序结构图的回答时，结构图代码块完全消失没有渲染出来。
  - 根因分析：模型产出的 Markdown 围栏代码块如果不带语言标识（即裸 ``` 围栏，如 ASCII 结构图、纯文本等），react-markdown 对此类裸围栏生成的 `<code>` 节点的 props 中 `className` 为 `undefined`。移动端 `mobile/src/components/MdCodeBlock.tsx` 之前在查找子节点时，错误地按 `typeof c.props?.className === 'string'` 进行了过滤，导致裸围栏子节点永远找不到，`rawText` 恒为空字符串，从而触发 `if (!rawText.trim()) return null` 兜底将整个代码块丢弃。
  - 桌面端已在 2026-08-31 修复了相同问题，移动端移植时遗漏了这一边界。
- **实现细节**（`mobile/src/components/MdCodeBlock.tsx` / `mobile/src/components/MdCodeBlock.test.tsx`）：
  - 移除按 className 字符串筛选的限制，统一取首个有效 ReactElement 子节点（`isValidElement(c)`）；
  - 仅当 `className` 为字符串时再通过正则提取 `language-`，无 className 或裸围栏时语言标签安全回退为「代码」，正文内容完整渲染；
  - 在 `MdCodeBlock.test.tsx` 补充回归测试：断言无 className 的裸围栏 `<code>` 正常渲染且正文包含对应内容；
  - 并在 `AGENTS.md` 沉淀移动端第 31 条 Markdown 裸围栏提取规范。
---

## 3. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/hooks/useEnterLeave.ts` | 新增 | `useLayoutEffect` 进离场状态机，防硬切闪帧 |
| `mobile/src/components/BrandHero.tsx` | 新增 | 移动端 3.2s 拉霸仪式动效组件 |
| `mobile/src/components/Sheet.tsx` | 新增 | 底部弹层共享壳（float / dock 双变体 + 过渡动画） |
| `mobile/src/styles/index.css` | 修改 | 品牌 keyframes + `sheet-*` / `pop-*` / `fab-*` / `card-sweep` 动画类 |
| `mobile/src/components/TurnParts.tsx` | 修改 | `Ic` 补 `x`/`folder`；新增 `ToolLine`/`ShellCard`/`ToolStandalone`/`PermissionWaitRow`/`QuestionRecordCard` |
| `mobile/src/components/turnFold.ts` | 修改 | 已答 permission 跳过不留痕（同桌面） |
| `mobile/src/components/SessionCard.tsx` | 修改 | 元信息行 where·what·when 重排；多根 `+N` 徽标；`locallyRead` 双源未读判定 |
| `mobile/src/pages/HomePage.tsx` | 修改 | 大标题 + 搜索展开 + 金色 ✦ FAB + 引擎图标圆形浅底 |
| `mobile/src/pages/SessionPage.tsx` | 修改 | 空状态 BrandHero；瀑布流分流；审批 Sheet 自动弹出与精确重开；已读账接线；工作区移入 ⋯ 菜单；左侧去重；引擎图标上方弹出 |
| `mobile/src/components/MessageBubble.tsx` | 修改 | 清理已被接管的旧 permission/ask_user 锁卡死分支 |
| `mobile/src/store/remoteStore.ts` | 修改 | `locallyRead` 状态、`markLocallyRead` action、persist 白名单 |
| `mobile/src/rpc/protocol.ts` | 修改 | `ToolCallMsg` 补 4 字段；`RemoteMessage` 补 `requestId`；`SessionSummary` 补 `workspaceRoots` |
| `src/shared/remote.ts` | 修改 | 共享类型同步补齐上述字段 |
| `src/main/remote/settingsProjection.ts` | 修改 | `toRemoteMessages` 补 tool_call 明细与 requestId；`toSessionSummary` 补 `workspaceRoots` |
| `src/main/remote/remoteService.ts` | 修改 | `toSummary` 推送投影补齐 `workspaceRoots` |
| `mobile/src/components/MdCodeBlock.tsx` | 修改 | 修复裸围栏子节点因无 className 被过滤丢弃的缺陷（与桌面同构） |
| `mobile/src/components/MdCodeBlock.test.tsx` | 修改 | 补充裸围栏（无 className）代码块正常渲染单测用例 |

---

## 4. 验证记录

- **手机端编译构建**：`cd mobile && npm run build`（tsc + vite）通过，零警告/零类型错误。
- **桌面端双配置类型检查**：`npm run typecheck`（`typecheck:node` + `typecheck:web`）双配置通过，零错误。
- **数据流一致性**：`session.list`、`session.updated` 推送、`session.getMeta` 三通道 `workspaceRoots` 投影字段完全对齐。
- **移动端代码块回归测试**：`npx vitest run mobile/src/components/MdCodeBlock.test.tsx` 5/5 全部 PASS。
