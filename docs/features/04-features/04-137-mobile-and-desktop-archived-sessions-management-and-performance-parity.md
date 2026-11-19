# 4.137 移动端与桌面端归档会话管理全链路体验与性能升级 · 归档时间排序双端对齐 · 文件夹/平铺分段选择器 · 双向手势（左滑删除/右滑还原）· 批量清理抽屉与预览模式 · 危险管理卡片化重构 · 消除会话内按钮重复 · 450+ 节点流式分页与折叠卸载

## 1. 业务背景与用户痛点

随着用户日常使用 CyberSlots 进行多引擎对话分发与赛马演进，积累了大量（超 450+ 条）已归档会话。在真机使用移动端（`mobile/` PWA / 手机浏览器）与桌面端已归档会话查看器时，用户截取多张实机操作画面提出了一系列明确诉求与交互体验痛点：
1. **排序心智失配**：「归档的排序应该加一按 归档时间先后排」——用户进入已归档会话列表，最直观的核心诉求是“找到我刚刚归档的那个会话”；原先仅提供更新时间与标题排序，无法按实际归档发生的先后顺序精确浏览；
2. **视图切换语义不明**：「另外，按文件夹/不按的按钮我觉得语义不明，再设计一版」——原先工具栏左侧仅放置一个抽象的图层图标（`Layers`），用户无法辨识到底是图层概念还是按项目文件夹分组，也无法直观获知当前所处的模式；且按钮受限于失效类名存在塌陷变小、间隙过窄（6px）的误触缺陷；
3. **滑动手势体验与边界问题**：「左滑露出删除，点击或者继续左滑则删除。右滑是还原，类似首页」——原设计左滑同时塞入还原与删除两个挤压小按钮；并且在手势操作时，用户进一步反馈：「还原和删除都顶到上下边缘了，有高亮效果时更是被截断了」——44px 大圆盘在 56px 紧凑卡片中上下顶格，深滑 1.15 倍放大与 6px 发光光晕在 `overflow: hidden` 下被生硬横切削顶削底；
4. **大量会话下的严重掉帧与卡顿**：「怎么文件夹和平铺点击切换的时候有点卡，文件夹全部展开折叠时也卡」——在单项目高达 396 条、全量 459 条归档会话的真实数据下，切换平铺一次性全量挂载 4,500+ 个 DOM 节点导致主线程长时间冻结，全部展开/折叠时 10 个分组同时跑 CSS Grid 逐帧重排导致严重掉帧；动画机械线性（`200ms ease-out`）缺乏空间视差；
5. **桌面端清理逻辑缺失与交互粗糙**：「桌面端清理归档对话的逻辑，交互移植到手机端。界面要优雅美观和其他模块搭配协调，不要有功能bug」；并在弹出清理抽屉后反馈：「清除全部归档会话不应该是下面的一个小字，怎么重新设计下」——清空全部作为不可逆操作，以一行孤零零的暗红小字丢在抽屉底部，显得廉价且易误判；
6. **删除确认弹窗假死卡顿**：「这个刚弹出时就点击删除没反应，要等1秒呢」——弹窗点击「删除」后，界面被卡在远程网络 RPC（`session.delete`，耗时 500ms~1500ms）等待中，弹窗死卡在屏幕中央 1 秒不消失，造成极强的假死感；同时滑动防抖误伤了删除按钮的正常点击；
7. **详情页操作按钮冗余重复**：「点进归档会话里底下有还原和删除，上边也有是不是重复」——已归档会话详情页顶部挤占了导出、还原、删除、刷新 4 个小图标，底部又常驻通栏还原与删除大按钮，产生 100% 的视觉与认知混乱。

---

## 2. 根因分析与判据结论

- **黄金判据归类**：
  - **功能设计遗漏与补齐**：归档时间戳追踪字段缺失；移动端批量清理与预览能力缺失；视图切换抽象图标缺乏语义；
  - **性能架构重构与交互收口**：450+ 节点无分页全量渲染；CSS Grid 批量过渡卡顿；删除确认弹窗网络阻塞关弹窗；上下操作按钮 100% 冗余堆叠；
  - **几何与视觉公理修复**：背景圆盘尺寸超额引发的截断顶格；失效类名导致的按钮塌陷。

---

## 3. 全链路落地细节与架构设计

### 3.1 归档时间戳追踪与双端同构排序（`archivedAt`）

1. **底层数据溯源（`src/shared/types.ts` & `src/shared/remote.ts` & `SessionManager.ts`）**：
   - 会话元数据 `SessionMeta` 与跨端投影 `SessionSummary` 正式引入可选毫秒时间戳 `archivedAt?: number`；
   - 主进程 `SessionManager.ts` 在 `setArchived(sessionId, archived)` 时精准打标：
     ```ts
     s.meta.archived = archived;
     s.meta.archivedAt = archived ? Date.now() : undefined;
     this.touch(s.meta);
     this.forward(sessionId, { type: 'session.meta', patch: { archived, archivedAt: s.meta.archivedAt, unread: s.meta.unread } });
     ```
   - 桌面端渲染层 `chatStore.ts` 的 `archiveSession` 与远程投影 `toSessionSummary` / `toSafeMeta` / `toSummary` 全链路透传 `archivedAt`；
   - **历史数据兼容**：对历史既有归档会话，排序算法优雅回退至 `updatedAt`（`s.archivedAt ?? s.updatedAt`），全量无缝兼容。
2. **排序模式扩展与默认升级（`ArchivePage.tsx` & `ArchivedView.tsx`）**：
   - 排序类型增加 `'archivedAt'`（最近归档）与 `'archivedAtAsc'`（最早归档）；
   - 移动端 `ArchivePage` 与桌面端 `ArchivedView` 默认排序统一升级为 **`archivedAt`（最近归档，最新归档在前）**；
   - 国际化字典（中英双语）补齐 `sortArchivedRecent` 与 `sortArchivedOldest`。

### 3.2 文件夹/平铺分段视图选择器（Segmented View Switcher）

- 彻底移除抽象图层按钮 `Layers`，在工具栏第二排左侧设计高品质分段胶囊：
  ```
  ┌─────────────────────────┐
  │  📁 文件夹   │  ☰ 平铺   │   ( ⌃⌄ )
  └─────────────────────────┘
  ```
- **形态与触感**：高度固定 $32\text{px}$，`rounded-full p-0.5` 内嵌底槽，选中项呈现高光微卡片（`bg-bg text-ink shadow-sm`），未选中态呈现中性淡色，切换时伴随微触感振动（`haptics.selection()`）；
- **语义零歧义**：文字与图标并存，一目了然当前浏览维度；
- **折叠按钮联动**：仅在选中「文件夹」且分组 $>1$ 时，选择器右侧平滑浮现 `( ⌃⌄ )` 全部展开/折叠圆钮；平铺模式下自动隐去。

### 3.3 双向滑动手势重构（左滑删除，右滑还原，对齐首页）

1. **左滑（Swipe Left）$\to$ 删除**：
   - 短滑（$|x| \ge 32\text{px}$）：卡片停留在 $-80\text{px}$，右侧露出红色「删除」圆盘，点击直接触发删除；
   - 深滑贯穿（$|x| \ge 135\text{px}$）：触发触觉震动，红色圆盘获得 `.disc-deep-armed-err` 红色实心发光并放大，标签跳变为「松手删除」，松手直接贯穿执行删除；
2. **右滑（Swipe Right）$\to$ 还原**：
   - 短滑（$x \ge 32\text{px}$）：卡片停留在 $+80\text{px}$，左侧露出金色「还原」圆盘，点击直接执行还原；
   - 深滑贯穿（$x \ge 135\text{px}$）：触发触觉震动，金色圆盘获得 `.disc-deep-armed` 金色实心发光并放大，标签跳变为「松手还原」，松手直接贯穿执行还原；
3. **尺寸与抗截断重构**：
   - 卡片正面高度舒展至 $\sim 64\text{px}$（`rounded-[20px] px-3 py-3`）；
   - 背景动作圆盘由 44px 收敛为 **`h-[34px] w-[34px]`（34px）**，内部图标微调为 `size={15}`，间隙收敛为 `gap-1`；
   - 默认态总高仅 $48\text{px}$，卡片上下各有 $8\text{px}$ 充裕留白；
   - 深滑放大系数优化为 `scale(1.08)`，外扩发光优化为 `box-shadow: 0 0 0 3.5px`，深滑激活总高度仅 $57.7\text{px}$，距离 $64\text{px}$ 容器上下边缘保留 $>6\text{px}$ 安全距离，彻底消除光晕与文字削顶削底截断。

### 3.4 450+ 节点大规模列表性能架构与顶级物理动效

1. **平铺模式渐进流式分页（首屏秒开）**：
   - 平铺模式引入 `flatLimit`（首屏 50 条，耗时 $< 10\text{ms}$，首帧瞬间呈现）；
   - 滚动容器 `onScroll` 在距底 $< 350\text{px}$ 时自动静默追加下一批 50 条，彻底消除 4,500+ 个 DOM 节点一次性全量挂载卡死主线程；
2. **文件夹折叠延迟卸载（`FolderCollapsibleGroup`）**：
   - 文件夹折叠合拢后，内部卡片自动从 DOM 树中安全卸载，396 条卡片的重排与内存开销归零；
3. **超大项目渐进展开（`GroupSessionList`）**：
   - 对单个包含数百条的巨型文件夹，展开时首屏加载 50 条，底部配有 `显示剩余 N 个会话…` 增量展开按钮；
4. **全部展开/折叠批量操作跳过 CSS Transition**：
   - 点击 `( ⌃⌄ )` 时临时跳过逐帧 CSS 过渡（`transition: none`），**1 帧内瞬间完成切换**，彻底消灭 10 组同时跑 200ms Grid 逐帧重排引起的严重掉帧；
5. **顶级物理动效重塑（House Curve + Parallax）**：
   - 全局缓动曲线升级为产品标准 **`220ms cubic-bezier(0.32, 0.72, 0, 1)`**（House Curve）；
   - 增加 `.folder-collapsible-inner` 视差图层：展开时抽屉下落、卡片伴随 $-8\text{px} \to 0\text{px}$ 伴随透明度 $0 \to 1$ 浮出；折叠时向上收拢淡出；
   - 组头右侧箭头旋转采用同款 240ms House Curve 与微按压反馈（`active:scale-[0.985]`）；
6. **组件浅比较缓存（`React.memo(ArchivedCard)`）**：
   - 卡片组件接入 `memo`，局部状态更新时未变动卡片 100% 零耗时跳过重渲染。

### 3.5 移动端批量清理抽屉（`ArchiveCleanupSheet`）与高危专区重构

1. **工具栏入口**：第二排右侧增加 $34\text{px}$ 标准圆钮 `( 📅 )`（`CalendarX2 size={16}`），预览或清理中呈现金色高光激活态；
2. **贴底通栏抽屉（`ArchiveCleanupSheet.tsx`）**：
   - 快捷分段胶囊：`[ 7天前 ]` `[ 30天前 ]` `[ 90天前 ]` `[ 180天前 ]` 与 `[ 自定义 ]` 天数展开输入；
   - 实时计算并展示截止时间与匹配会话数；
   - 双操作按钮：`[ 👁 预览这 N 个会话 ]` 与 `[ 🗑 立即清理这 N 个会话 ]`；
3. **预览模式（Preview Mode）**：
   - 列表仅展示匹配会话，列表顶部吸附微光黄色横幅（`border-warn/30 bg-warn/10 rounded-2xl`），带截止日期、快捷删除与退出预览按钮；
4. **彻底重构清空全部归档（Danger Zone Card）**：
   - 废除底部孤零零的暗红小字；
   - 设计高品质危险管理专区卡片（`rounded-2xl p-3 bg-err/6 border-err/20`）：左侧展示标题、数量角标与不可逆说明，右侧配置规范线框胶囊按钮 `[ 清空全部 ]`，视觉严谨，防手滑误触；
5. **彻底根治删除确认弹窗“等 1 秒”假死 Bug**：
   - 点击确认删除立即调用 `setConfirmTarget(null)` 关闭弹窗（零延迟瞬时退出），后台静默执行网络 RPC 并在完成后 Toast，彻底消灭等待 1 秒网络回包才关弹窗的假死感；
   - `onClickCapture` 准确放行操作按钮点击（`target?.closest?.('button[aria-label]')`），消除手势滑动防抖对按钮点击的误杀。

### 3.6 消除归档会话详情页内的重复按钮

- `mobile/src/pages/SessionPage.tsx` 顶栏中移除 `effectiveArchivedView` 时的 `<ArchiveRestore>` 与 `<Trash2>` 图标；
- 顶栏仅保留 `[ 导出 ]` 与 `[ 刷新 ]`，大标题获得充裕舒展空间；
- 还原与删除操作全量收敛至底部只读大操作区，消除 100% 的上下视觉与功能重复。

---

## 4. 涉及文件清单

| 文件路径 | 变更性质 | 变更内容概要 |
|---|---|---|
| `src/shared/types.ts` | 核心类型 | `SessionMeta` 增加 `archivedAt?: number` 时间戳字段 |
| `src/shared/remote.ts` | 共享契约 | `SessionSummary` 与 `SafeSessionMeta` 增加 `archivedAt?: number` |
| `mobile/src/rpc/protocol.ts` | 移动协议 | `SessionSummary` 增加 `archivedAt?: number` |
| `src/main/engine/SessionManager.ts` | 主进程会话 | `setArchived` 打标 `archivedAt` 时间戳并广播通知 |
| `src/main/remote/settingsProjection.ts` | 远程投影 | `toSessionSummary` 与 `toSafeMeta` 透传 `archivedAt` |
| `src/main/remote/remoteService.ts` | 远程服务 | `toSummary` 透传 `archivedAt` |
| `src/renderer/src/store/chatStore.ts` | 桌面状态 | `archiveSession` 同步设置前端 `archivedAt` |
| `src/renderer/src/components/ArchivedView.tsx` | 桌面归档 | 排序新增 `archived-desc` 与 `archived-asc` 并设为默认 |
| `src/renderer/src/components/ArchivedView.test.tsx` | 桌面测试 | 增加按归档时间排序契约测试 |
| `src/renderer/src/i18n/domains/shell.ts` | 桌面语言 | 增加 `archivedSortRecent` 与 `archivedSortOldest` 词条 |
| `mobile/src/i18n/types.ts` | 移动语言类型 | 增加归档时间排序、清理抽屉与全清相关词条声明 |
| `mobile/src/i18n/zh.ts` | 移动中文语言 | 增加对应中文翻译 |
| `mobile/src/i18n/en.ts` | 移动英文语言 | 增加对应英文翻译 |
| `mobile/src/styles/index.css` | 移动端样式 | `.collapsible` 缓动曲线升级为 House Curve；增加 `.folder-collapsible-inner` 视差图层；深滑光晕微调为 3.5px |
| `mobile/src/components/ArchiveCleanupSheet.tsx` | 新增组件 | 移动端按天清理抽屉、预设天数胶囊、实时匹配、预览、高危管理卡片 |
| `mobile/src/components/ArchiveCleanupSheet.test.tsx` | 新增测试 | 清理抽屉天数切换、匹配计算、预览与批量删除专项测试 |
| `mobile/src/pages/ArchivePage.tsx` | 移动归档页 | 分段视图切换器、双向滑动手势、抗截断、渐进流式分页、折叠卸载、瞬时批量折叠、预览横幅、无延迟删除 |
| `mobile/src/pages/ArchivePage.test.tsx` | 移动测试 | 增加双向手势、分段切换器、清理抽屉唤起契约测试 |
| `mobile/src/pages/SessionPage.tsx` | 移动会话页 | 移除顶栏冗余的还原与删除图标，收敛至底栏黄金操作区 |

---

## 5. 验证结果

- **全端静态类型检查**：`npm run typecheck`（Node + Web 双配置）199 个文件零错误通过；
- **移动端 PWA 打包**：`npm run build:mobile` 顺利编译生成产物；
- **移动端自动化单测**：全量 60 个测试套件（239 项测试）**100% PASS**（包含 `ArchiveCleanupSheet.test.tsx`、`ArchivePage.test.tsx`、`SessionPage.archived.test.tsx`）；
- **桌面端自动化单测**：全量 46 个测试套件（280 项测试）**100% PASS**（包含 `ArchivedView.test.tsx`）；
- **桌面端应用构建**：`npm run build` electron-vite 双端产物顺利打包成功。

---

> **后续演进**：已归档会话多选管理与按项目一键全选体系，详见 [4.214 移动端与桌面端已归档会话批量多选与按项目一键全选管理体系](04-214-archived-sessions-batch-selection-and-project-select-all.md)；批量删除与清理流程全局互斥闸、实时对账防误杀与随时中止体系，详见 [4.241 双端归档会话批量删除全局互斥闸与实时进度及随时中止体系](04-241-archived-sessions-batch-delete-mutex-progress-and-abort.md)。

### 3.7 桌面归档搜索结果按会话折叠（仅标题命中退化为静态角标，契约 227，2026-09-27）

- **判定与形态**：`ArchivedRow` 在搜索态下按 `foldable = searchMode !== 'titles' && result.contentHits.length > 0` 分流 —— 可折叠时「N 处匹配」升级为独立折叠开关（`ChevronDown` / `ChevronRight` + `<button aria-expanded>` + `aria-label`「会话标题：折叠/展开此会话的匹配」，外层 `Tip`，展开/折叠两种状态命中数都可见）；仅标题命中时退化为静态角标（无 chevron、无按钮、无折叠态），该行命中列表恒按展开渲染，杜绝「只有一条命中却要先展开再点」的空折叠。
- **不干扰既有行为**：折叠开关是独立按钮并 `e.stopPropagation()`，会话行的「打开会话 / 还原 / 删除 / 批量选择」与「标题匹配」行直达一律不变；`locked` / `busy`（删除在途）只锁还原与删除，折叠开关保持可点（它只改本地可见性、不触数据面）。
- **生命周期**：折叠态按行内 `useState` 持有、默认展开，`searchQuery.trim()` 变化时重置为展开（尾随空格不算换词），不引入跨行共享状态。
- **涉及文件**：`src/renderer/src/components/ArchivedView.tsx`、`src/renderer/src/components/ArchivedView.test.tsx`（新增折叠切换、静态角标退化、标题匹配行直达与换词重置用例）。
- **验证**：`npx vitest run src/renderer/src/components/ArchivedView.test.tsx` → 8 例全绿；变异自检：把 `foldable` 改为「一律折叠」时静态角标用例如期报红。
- **后续演进（2026-11-03）**：归档搜索命中进入对话后返回原检索现场（关键词 / 结果 / 筛选 / 折叠 / 滚动），以及「重开不重复请求、范围变化只对账一次、失败保留结果」的返场体系，详见 [4.35.9 搜索结果返场](04-35-session-search.md) 与 [00-changelog.md](../00-changelog.md) 同日条目。

### 3.8 移动端归档工具栏图标高亮重构与搜索有内容指示（对齐首页筛选规范，契约 1/2，2026-11-05）

1. **去硬线与去阴影（对齐首页筛选 `HomeFilter` 高亮公理）**：
   - 彻底清除 `ArchivePage.tsx` 工具栏按钮（排序 `ArrowUpDown`、批量多选 `CheckSquare`、按天清理 `CalendarX2`、搜索 `Search`）在激活态下的厚重彩色边框 `1px solid color-mix(in srgb, var(--accent) 35%, transparent)` 与发光阴影 `boxShadow: 0 2px 6px color-mix(in srgb, var(--accent) 15%, transparent)`；
   - 激活态统一采用纯净 `var(--accent-soft)` 柔和背景色、`var(--accent)` 前景色与 `border: 1px solid transparent`，彻底根治泥黄色描边发光光晕与生硬嵌套感（契约 1 去硬线与契约 2 去嵌套框）。

2. **微圆点状态反馈双端同构**：
   - 当非默认排序（`!isDefaultSort`）、按天清理处于预览模式（`preview`）或搜索输入有有效内容（`searchHasContent`）时，右上角浮现微圆点指示器（`h-1.5 w-1.5 rounded-full ring-2 ring-[var(--bg)] bg-[var(--accent)]`），与首页筛选指示点完全同构。

3. **搜索状态与输入内容双向感知**：
   - `SearchSheet` 增加 `onQueryChange?: (query: string) => void` 通道，在输入文字、点按清空（`X`）钮、关闭抽屉重置与返场初始化时向宿主页面同步搜索词；
   - 归档页搜索按钮在 `searchOpen` 展开时呈现 `var(--accent-soft)` 高亮，输入非空检索词后进一步点亮右上角微圆点；关闭抽屉或清空后平滑复位。

4. **涉及文件**：
   - `mobile/src/pages/ArchivePage.tsx`、`mobile/src/components/SearchSheet.tsx`、`mobile/src/pages/ArchivePage.test.tsx`。

5. **验证结果**：
   - 定向单测 `mobile/src/pages/ArchivePage.test.tsx` 覆盖默认态、展开态、有词指示点、清空收敛与排序高亮，用例全绿通过。

### 3.9 移动端归档列表从对话返回后恢复滚动位置与分页现场（契约 220，2026-11-05）

- **背景与用户诉求**：用户提出「从归档对话列表，不搜索，点击进入对话再回去，能否保持归档对话列表的滚动位置」。
- **根因与判据**：**功能设计遗漏（补齐）**。移动端 `App.tsx` 用 `key={route.page}` 切换路由，点归档卡进入 `#session/:id?archive=1` 时整页卸载 `ArchivePage`；滚动位置、排序与分页展开量都在组件局部 state，从对话返回 `#archive` 重新挂载后只能从顶部、50 条重新开始。桌面归档弹窗已有 soft keep-alive，不受影响。属「归档列表只按『列表 → 详情』单向规划、未按『返回原列表现场』规划」。
- **落地细节**：
  1. **运行期记忆（`mobile/src/pages/ArchivePage.tsx`）** —— 模块级保存 `scrollTop`、`sortKey`、平铺 `flatLimit` 与各分组 `groupKey → limit` 的展开量；只活在本次 App 运行期，刷新/冷启动不复活。新增 `resetArchiveListMemoryForTest()` 供单测隔离。
  2. **共享两段式回贴（新增 `mobile/src/hooks/useScrollRestore.ts`，契约 220）** —— `onScroll` 实时记账；挂载时 layout effect 与 DOM 同拍写回目标（避免先闪一帧顶部）；`MutationObserver` + `ResizeObserver` 等内容/异步分页长高后持续重贴；`lastWritten` 值对账区分程序化回贴与用户真滚，用户一动即撤销待定；不手写 `Math.min(target, maxScroll)`，钳制交给浏览器。
  3. **归档页接线** —— 滚动容器挂 `ref` 并接 `handleListScroll`；`sortKey` / `flatLimit` 从运行期记忆初始化；排序/分组变化时才把分页重置回 50（挂载时不重置，否则会把还原的展开量打回 50）；`GroupSessionList` 增加 `groupKey`，按组记忆「显示剩余」展开量。
  4. **设置页同源收敛（`mobile/src/pages/SettingsPage.tsx`）** —— 原内联的两段式滚动回贴改接同一 `useScrollRestore`；深链 `focusEngine` 用 nonce 强制回顶，分类切换按分桶记忆恢复，删除重复实现。
- **涉及文件**：`mobile/src/pages/ArchivePage.tsx`、`mobile/src/pages/ArchivePage.test.tsx`、`mobile/src/hooks/useScrollRestore.ts`、`mobile/src/hooks/useScrollRestore.test.tsx`、`mobile/src/pages/SettingsPage.tsx`。
- **验证结果**：定向 8 套件 / **87 例全绿**（`ArchivePage`、`ArchivePage.searchSwipe`、`SettingsPage.*` 5 套件、`useScrollRestore`）；新增用例钉住「进入对话卸载 → 返回重新挂载后 scrollTop 恢复」「平铺分页 50 → 60 随卸载一起恢复」「程序化 scroll 不记账 / 用户滚动撤销待定 / 内容长高重贴 / deps 变化重贴」；`npm run typecheck:mobile` 通过，本改动文件 oxlint 0 违规；按契约 417 **未跑全量**。全量 `npm run lint` / `arch-budget-guard` 当前被其他会话在途文件拦红（`QoderAdapter.ts`、`settings.ts` 等），与本次无关。
- **待用户实测**：手机端归档页向下滚一段（平铺可滚过 50 条、分组可展开「显示剩余」）→ 进入对话 → 返回，应回到离开前的位置且分页不回退；真机滚动惯性/系统返回需实机确认。

### 3.10 双端归档分组与排序基准统一 · 位置组平级混排 · 分组/平铺双视图 · 渐进分页不缩水全选 · 行末时间随排序基准（契约 608，2026-11-18）

- **背景与用户诉求**：用户截图反馈桌面「已归档会话」在「最近归档」排序下，明明有近期归档的项目会话，最近的 Project 组却排在一批 22 天前的 Workspace 组后面；顺带看到组内 `8d` 排在 `7d` 之前、排序下拉右侧出现两个箭头。
- **根因与判据**：**功能设计遗漏（双端口径撕裂，收口补齐）**。桌面 `ArchivedView` 早期自建 `groupArchived`，把组渲染切成 Workspace → Project → Chats **三段硬拼**，且 Workspace 组直接按 `settings.workspaces` 的**静态配置顺序**遍历、完全无视 `sortMode`；而手机端 `ArchivePage` 早已复用 `@shared/sessionTree` 的 `groupSessionsByPosition`（按已排序列表自然生成组序）。同一份「已归档列表」在两端分组口径不一致，属「排序只对齐了组内会话、没对齐组间容器」的设计遗漏。行末时间倒挂同理：排序按 `archivedAt ?? updatedAt`，行尾却恒显示 `updatedAt`。
- **落地细节**：
  1. **分组收口复用共享件（`src/renderer/src/components/ArchivedView.tsx`、`src/shared/sessionTree.ts`）** —— 删除手写的 `groupArchived`，`buildArchivedGroups` 直接调 `groupSessionsByPosition`（`projectKeyOf: sessionProjectKey`），组序完全由组内排首位的会话决定；选标题正/倒序时组间同步按组名（`numeric` + `base` 比较）。新增 `matchesPositionGroup` 让「清空本组」实时快照、批量勾选与分组渲染共用同一成员谓词（含孤儿 `workspaceId` 降级 cwd、worktree 归源仓库），杜绝渲染与批量操作成员漂移。
  2. **分组 / 平铺双视图** —— 工具栏左侧新增 Folder / List 分段按钮（i18n `viewFolders` / `viewFlat`，`aria-pressed` 语义），默认「分组」；「平铺」取消组聚拢，按所选排序全局一维顺排，并在行首挂归属微徽标（workspace 名 / 项目基名 / 聊天标签，遵守契约 47 绝不暴露 chat 临时 scratch 目录）；「全部折叠 / 全部展开」只在分组模式且组数 > 1 时出现。
  3. **渐进分页不缩水全选** —— 平铺首批 50 条（`FLAT_PAGE_SIZE`），滚动距底 < 300px 自动续接、底部并挂「展开剩余 N 条」按钮；分组内每 50 条（`GROUP_PAGE_SIZE`）后可「展开剩余 N 条」按 100 递增。分页只影响渲染片，组头三态勾选恒按**整组全量** ids 计算，「清空本组」仍按整组实时快照对账，杜绝「翻页后全选只选到可见片」。
  4. **行末相对时间随排序基准联动（共享 `archivedDisplayTimestamp`）** —— 归档基准 → `archivedAt ?? updatedAt`、创建基准 → `createdAt ?? updatedAt`、其余（更新时间 / 标题）→ `updatedAt`；桌面按 `archiveTimestampBasis(sortMode)` 派生、手机端按 `sortKey` 派生后逐卡透传 `timestampBasis`。
  5. **去重箭头** —— 排序下拉移除外层遗留的第二个 `ChevronDown`，只保留 `Select` 自带箭头。
- **涉及文件**：`src/renderer/src/components/ArchivedView.tsx`、`src/renderer/src/components/ArchivedView.test.tsx`、`src/shared/sessionTree.ts`、`src/shared/sessionTree.test.ts`、`mobile/src/pages/ArchivePage.tsx`、`mobile/src/pages/ArchivePage.test.tsx`。
- **验证结果**：定向 `npx vitest run src/shared/sessionTree.test.ts mobile/src/pages/projectGroups.test.ts src/renderer/src/components/ArchivedView.test.tsx mobile/src/pages/ArchivePage.test.tsx test/i18nParity.test.ts` → **5 文件 / 51 例全绿**；新增锚点钉住「workspace / project / chat 平级按排序混排而非静态置顶 workspace」「行末相对时间随活动排序基准切换」「大分组分页后组全选仍覆盖整组」「`matchesPositionGroup` 与 `groupSessionsByPosition` 成员口径逐组同源」「`archivedDisplayTimestamp` 缺字段回退 `updatedAt`」；`npm run typecheck` 四段 + 静态门禁（`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `agents-md` / `check-deps`）通过；按契约 417 **未跑全量**。
- **待用户实测**：桌面打开侧栏「已归档」（默认分组 + 最近归档）→ 最新归档的项目组应排在最顶，Workspace 组之间也按归档新旧排；切「平铺」应去掉组头、按全局排序顺排且每行有时间左侧归属名，超过 50 条可滚动续接；切「标题 A → Z」应组头与会话同步按名排序；组内时间应与归档先后一致。手机端归档页切排序后卡片右侧时间同步跟随。
