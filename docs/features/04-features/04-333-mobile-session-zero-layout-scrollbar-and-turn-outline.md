# 4.333 移动端对话正文零布局占用滚动指示线与跨端同源回合目录抽屉（.no-scrollbar 根除气泡换行抖动 · 2px 纯浮层自动淡出进度线 · 标题菜单回合目录抽屉 · 全量历史轻量大纲 RPC · 契约 474）

- 涉及文件：
  - `src/shared/turnOutline.ts`（新建：下沉 `MIN_TURNS = 2` 与 `collectTurnOutline` 提取逻辑为跨端单一真源）
  - `src/shared/turnOutline.test.ts`（新建：回合提取、turnId 配对、位置兜底、乐观去重与图片/文档提问单测）
  - `src/shared/remote.ts`（补充 `RemoteTurnOutlineItem`、`RemoteTurnOutlineResult` 接口）
  - `src/renderer/src/components/TurnRail.tsx`（重构：迁移至 `@shared/turnOutline`，删除本地重复提取逻辑）
  - `src/renderer/src/i18n/domains/transcript.ts`（补充 `turnOutline*` 桌面端中英文字典）
  - `src/main/remote/sessionMessageReads.ts`（新建：拆分会话消息切片与回合大纲提炼叶子模块）
  - `src/main/remote/rpcHandler.ts`（新增 `session.getTurnOutline` 只读路由，委托叶子模块降低复杂度）
  - `src/main/remote/rpcHandler.turnOutline.test.ts`（新建：大纲 RPC 放行正常/归档/sidechat 会话与拒绝赛马会话单测）
  - `mobile/src/rpc/protocol.ts`（补充同构 `RemoteTurnOutlineItem`、`RemoteTurnOutlineResult` 投影，R3 parity 对账）
  - `mobile/src/i18n/types.ts`、`mobile/src/i18n/zh.ts`、`mobile/src/i18n/en.ts`（补充移动端中英文字典与 `turnRailPending` 补齐）
  - `mobile/src/components/OverlayScrollThumb.tsx`（新建：2px 纯浮层自动淡出滚动位置指示线）
  - `mobile/src/components/OverlayScrollThumb.test.tsx`（新建：几何边界比例、滚动点亮、600ms 淡出与切会话归零单测）
  - `mobile/src/components/SessionTitleMenu.tsx`（新建：从 `SessionPage` 抽离标题菜单叶子组件，补齐回合目录入口）
  - `mobile/src/components/TurnOutlineSheet.tsx`（新建：半屏贴底回合目录抽屉、搜索/排序、当前轮高亮与全量大纲合并）
  - `mobile/src/components/TurnOutlineSheet.test.tsx`（新建：抽屉单测、当前轮指示、筛选排序与远端大纲合并）
  - `mobile/src/components/SideChatOverlay.tsx`（正文挂载 `no-scrollbar` + `OverlayScrollThumb`）
  - `mobile/src/pages/SessionPage.tsx`（正文挂载 `no-scrollbar` + `OverlayScrollThumb`，接线 `SessionTitleMenu` 与 `TurnOutlineSheet`）
  - `mobile/src/pages/SessionPage.scrollbar.test.tsx`（新增：正文零槽位抖动、浮层指示线挂载、标题菜单 1 轮隐/2 轮显及抽屉拉起端到端测试）
  - `docs/agents/mobile.md`（沉淀契约 474）
  - `AGENTS.md`（同步契约 474 索引）
- 关联文档：
  - [4.3 对话流](04-03-conversation.md)
  - [4.15 回合导航刻度条（TurnRail）](04-15-turn-rail.md)
  - [4.120 移动端会话选项网格节奏与等高设计](04-120-mobile-session-options-grid-rhythm-polish.md)
  - [00-changelog.md](../00-changelog.md)
  - [index.md](../index.md)

---

## 一、用户报障与诉求

用户在手机端（移动端 PWA / 局域网 Web）使用长对话时报障并讨论交互设计：
> **“手机端对话页没有滚动条，出现滚动条会影响提问气泡位置和宽度造成里面内容换行。做成滚动条出现与否不影响正文的”**
> **“移动端对话页隐藏滚动条，会引起用户不知道滚动位置的情况吗？怎么设计呢？需要引入桌面端对话左侧那个缩略导航吗？说说你的想法”**
> **“2应该加到对话标题弹出菜单里更合适？怎么设计sheet内容与样式”**
> **“和桌面保持一致，大于等于3轮就有？可以。全部实施”**

---

## 二、底层机制与根因分析（Root Cause）

通过代码排查与真实 Chromium（Electron Blink 引擎）离屏像素探针实测，锁定了核心根因与移动端交互冲突：

### 1. Chromium 自绘滚动条非 overlay 导致内容区宽度突变
- 移动端会话正文滚动容器（`.session-scroll`）此前未声明专用滚动条策略类，因而沿用了全局自绘样式 `::-webkit-scrollbar { width: 4px }`。
- 在 Chromium 内核中，一旦启用了 `::-webkit-scrollbar`，浏览器便会关闭移动端原生的浮动滚动条机制，退化为经典**占用布局宽度的实体滚动条**。
- 当对话内容短于视口时，`overflow` 未激活，`gutter = 0px`；而当长内容溢出生成滚动条时，滑块显形**实打实吃掉 4px 视口宽度**（`clientWidth` 从 360px 突变为 356px）。
- 提问气泡使用 `max-w-[85%]` 并右对齐，4px 宽度收缩迫使气泡整体向左推移，且在临界宽度边界上的文字被强行多折一行，导致气泡高度陡增、画面跳动。挂载 `.scroll-quiet` 亦无法解决，因其仅将滑块置为透明，4px 槽位依然存在。

### 2. 桌面侧边缩略条（TurnRail）与移动端特性的硬冲突
- **触屏无 hover**：桌面 `TurnRail` 依赖鼠标悬停展开 `w-64` 浮卡看清提问再点击跳转；手机端点击若直接跳转为盲跳，点开浮层再跳则操作繁琐；
- **系统边缘手势冲突**：桌面刻度位于左边缘 `left-0 pl-1.5 w-9`，恰好撞死 iOS / Android 系统的边缘滑动返回热区（0~20px），极易误触退出；
- **窄屏正文无页边距**：桌面采用 `max-w-3xl mx-auto px-6`，两侧留白充裕；移动端全屏正文仅有 16px 留白，塞入刻度线会直接压在气泡与代码块边缘；
- **触控热区过小**：刻度垂直步进仅 14px，远低于触屏 36~44px 最小操作热区。

---

## 三、架构设计与工程落地

遵循「正文宽度绝对恒定、位置感知零布局挤占、跨轮导航大字触控」的原则，分层实施：

### 1. 正文滚动容器消除滚动条占位（契约 96 / 357）
- `mobile/src/pages/SessionPage.tsx` 与 `mobile/src/components/SideChatOverlay.tsx` 的 `.session-scroll` 显式挂载 `.no-scrollbar`（`scrollbar-width: none` + `::-webkit-scrollbar { display: none }`，槽位恒为 0px），手势与惯性滚动完整保留；
- 左右呼吸留白由对称 `px-4`（16px）承担，彻底切断滚动条出现/消失与正文可用宽度之间的耦合，气泡几何在全生命周期内保持稳定。

### 2. 2px 纯浮层自动淡出滚动指示线（`OverlayScrollThumb.tsx`）
- 在滚动容器的外层 `relative` 容器右缘挂载绝对定位指示线（`pointer-events-none absolute right-[2px] w-[2px]`），完全脱离正文盒模型；
- 在 `scroll` 事件与 `ResizeObserver` 回调中经 `requestAnimationFrame` 直接计算并写入 DOM ref（`height` / `translate3d` / `opacity`），**滚动期间零 React 状态更新、零重渲染（契约 315）**；
- 微溢出（$\le 24\text{px}$）不出指示线；滚动中淡显（`opacity: 1`），停手 600ms 自动平滑淡出（`opacity: 0`，220ms ease）；切换会话时基线立即重置并不显形。

### 3. 跨端回合目录单一真源下沉（`src/shared/turnOutline.ts`）
- 提炼 `@shared/turnOutline.ts`：显示门槛统一为 `MIN_TURNS = 2`（与桌面 `TurnRail` 2026-10-04 下调口径严格同源，契约 202）；
- 统一回合提取算法 `collectTurnOutline`：提问判据复用 `@shared/questionPin`（排除系统级 `raceResult`，纯图片/纯文档标 `imageOnly`），提问按 `turnId` 去重，回答优先匹配同 `turnId` 首条 text 并提取首个 Markdown 标题与剥离后的纯文本摘要（180 字封顶），`turnId=0` 时退化为相邻提问间的位置配对。
- 桌面端 `TurnRail.tsx` 整体重构，移除重复代码，直接引入共享模块。

### 4. 主进程全量历史轻量大纲 RPC（`session.getTurnOutline`）
- 移动端 `MessageWindow` 默认只加载尾部小窗，为避免长会话因历史未全量拉取而导致回合目录缺页或编号错位，在主进程提供轻量只读 RPC `session.getTurnOutline`；
- 抽取 `src/main/remote/sessionMessageReads.ts` 叶子模块处理消息切片与大纲提炼，`rpcHandler.ts` 中仅做委托，有效降低主路由复杂度与文件体量（契约 448 / 452）；
- 支持普通会话与已归档会话（`requireRemoteSessionOrSidechatAllowArchived`），sidechat 分支自动剔除 `forkSeedCount` 种子历史。

### 5. 标题操作菜单「回合目录」入口与半屏贴底抽屉
- 从 `SessionPage.tsx` 抽离 `SessionTitleMenu.tsx` 叶子组件；在第四功能区块（导出对话上方，契约 119）新增「回合目录」操作项，当 `collectTurnOutline(shown).length >= 2 || hasOlderMessages(msgWindow)` 时呈现，1 轮时隐藏；
- 新建 `TurnOutlineSheet.tsx`：
  - 顶层使用 `<Sheet dock portal cardClassName="bg-bg text-ink flex max-h-[78vh] flex-col">`（契约 42 / 57）；
  - 顶栏配备轮数微标、正倒序切换按钮（`ArrowUpDown`）与关闭按钮；
  - 轮数 $\ge 8$ 时按需渲染 `rounded-[14px]` 同心圆角搜索框（无 autoFocus 避免虚拟键盘侵占屏幕）；
  - 回合行去嵌套框（契约 2），当前视口所在轮次仅在左槽亮起品牌金圆点与金色序号（契约 149 消除彩色行底），打开抽屉自动平滑居中对准当前轮；
  - 点击某轮时关闭抽屉，调用 `handleJumpToTurn`：若目标在本地窗口则平滑直达并触发 2s `.search-flash` 脉冲高亮；若目标在未加载的历史深处，通过 `loadAllOlder` 或受控 `loadOlder` 循环拉齐数据后由 ResizeObserver 精确落位。

### 6. 回合目录范围与消息流同源（2026-11-30 修订）
- 原实现把 `meta.forkSeedCount` 无条件传给 `buildRemoteTurnOutline`，等于假设「所有带种子历史的派生会话都应隐藏前缀」；实际只有 `sidechat: true` 临时分支在 UI 上隐藏继承历史，普通 fork / worktree 派生 / 切引擎在主消息流里完整渲染继承轮次。
- `sessionGetTurnOutline` 收窄为 `const skipSeed = meta.sidechat ? meta.forkSeedCount : 0`，目录 `#1` 与消息流第一条提问同源；`buildRemoteTurnOutline` 的切片与 `msgIndex` 还原逻辑不变。
- 回归：`rpcHandler.turnOutline.test.ts` 修正 sidechat 夹具字段（`sidechatOf` → `sidechat: true` + `parentId`）并新增非 sidechat 用例（普通 fork + `chained` 切引擎链），断言两者目录与源会话完全一致；修复前该用例红（只剩 `u-2`，`turnIndex` 归零）。

---

## 四、验证结果

1. **真实 Chromium（Electron Blink）像素探针**：
   - 验证短内容（375×600，无滚动）、长内容溢出（2400px）以及滚动中（`scrollTop = 600`，指示线 `opacity = 1`）三态；
   - 测得 `.session-scroll` 的 `clientWidth` 恒为 375px，右浮动提问气泡的 `left: 43.453125px`、`width: 315.546875px`、`height: 63.875px` 在三态间保持绝对一致（**0.00px 偏移、零换行跳变**）；
   - 指示线命中测试确认 `pointer-events: none` 生效，坐标点下穿透命中底层容器。
2. **自动化测试**（11 文件 / 39 用例全绿）：
   - `src/shared/turnOutline.test.ts`（门槛、配对、去重、图片提问验证）；
   - `src/renderer/src/components/TurnRail.test.tsx`（桌面刻度条重构后回归）；
   - `src/main/remote/rpcHandler.turnOutline.test.ts`（全量大纲 RPC、归档放行、sidechat 种子裁剪与赛马隔离）；
   - `test/i18nParity.test.ts`（双端 i18n 占位符一致性）；
   - `mobile/src/components/OverlayScrollThumb.test.tsx`（纯几何计算、指示线挂载、滚动显隐、600ms 自动淡出、切会话重置）；
   - `mobile/src/components/TurnOutlineSheet.test.tsx`（抽屉渲染、当前轮圆点、正倒序、关键词搜索、RPC 远端大纲合并）；
   - `mobile/src/pages/SessionPage.scrollbar.test.tsx`（正文滚动条隐藏、对称留白、指示线挂载、标题菜单 1 轮隐/2 轮显及拉起抽屉端到端测试）；
   - `mobile/src/pages/SessionPage.titleMenu.test.tsx`、`SessionPage.archived.test.tsx`、`SideChatOverlay.attachments.test.tsx` 回归通过。
3. **架构与质量门禁**：
   - `typecheck:node`、`typecheck:mobile`、`typecheck:tests`、`typecheck:web`（tsc）全部通过；
   - `hooks-guard`、`airspace-guard`、`check-reuse`（含 114 条 R3 wire 协议 parity）、`ui-guard`（U1~U8）、`check-deps`、`lint` 全部通过；
   - `arch-budget-guard` 零增长：`SessionPage.tsx` 净减 3 分支 / 8,317 字节，`rpcHandler.ts` 净减 13 分支 / 20 语句 / 547 字节，均低于祖父基线；
   - `npm run build:mobile` 打包成功，`mobile-guard` 验证新鲜度通过；
   - `scope-guard` 验证本次修改的 20 个文件完全在允许面之内。
4. **2026-11-30 回合目录范围修订回归**：定向 `npx vitest run` 6 文件 / 49 例全绿（新增非 sidechat 全量目录用例先红后绿）；`npm run typecheck` 四段 exit 0；`oxlint` 0/0；按契约 417 未跑全量。
