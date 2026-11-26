# 4.197 移动端全面消除系统原生单选与确认弹层（SelectSheet / MobileSelect / ConfirmDialog · 覆盖设置/定时任务/推送/配对全场景 · 毛玻璃遮罩 · 触觉反馈与系统返回键拦截）

## 1. 业务背景与用户诉求

在 CyberSlots 的移动端（PWA / 移动浏览器）交互体系中，应用采用了现代高通透毛玻璃、暗黑/明亮自适应主题与克制统一的微质感设计语言。

此前，用户在移动端各核心管理场景（引擎设置、定时任务、推送管理、解除配对等）中遇到了严重的视觉割裂与交互阻断痛点：
1. **原生 `<select>` 下拉框触发系统原生滚轮/弹窗**：在移动端浏览器或 WebView 中，HTML 原生 `<select>` 标签会唤起操作系统的默认单选控件（Android 的白底单选 AlertDialog 或居中原生滚轮，iOS 底部生硬滚轮）。在暗黑模式或高质感通透界面下，突兀弹出的白底原生框不仅严重割裂视觉体验，而且无法支持选项搜索、分组展示、副标题解释以及符合 CyberSlots 主题变量的毛玻璃抽屉交互；
2. **原生 `window.confirm()` 同步阻塞与脱节**：在定时任务「立即运行 / 删除任务」、推送设置「关闭通知」、推送设备「移除设备」以及设置页「解除配对」等高危或确认操作中，系统此前直接调用了浏览器原生 `window.confirm()`。原生 confirm 弹窗在移动端存在三项致命缺陷：
   - **视觉风格严重割裂**：白底灰框或操作系统原生对话框与整体设计风格毫无关联；
   - **同步阻塞事件循环**：`window.confirm()` 挂起 JavaScript 线程执行，阻断流式数据推送与动画帧；
   - **无法拦截系统物理返回键**：在 Android WebAPK / PWA 独立窗口中，系统原生 confirm 无法接入 `useBackIntercept` 栈帧管理，用户按下 Android 物理返回键时极易发生击穿、意外关闭整个页面甚至退出应用。

用户明确诉求：**彻底处理手机端所有会触发 Android 原生弹窗的选择与确认场景，全量收口为应用内高质感毛玻璃交互组件**。

---

## 2. 根因剖析与功能设计遗漏

深入排查移动端表单与操作链路，确认该问题属于**移动端核心交互组件设计遗漏与全场景体验规范收口**：

### 2.1 组件层设计遗漏：缺乏轻量通用的移动端单选抽屉与确认对话框
- 原设计在桌面端有成熟的各类自定义弹窗，但在移动端早期迭代时，部分表单（如引擎默认模型、思考深度、执行后去向等）直接沿用了 HTML 原生 `<select>`，以为「移动浏览器原生 picker 兼容性最好」，忽视了操作系统白底单选框对暗黑主题的严重破坏与交互能力的贫瘠；
- 移动端虽然具备通用的 `<Sheet>` 贴底抽屉框架，但缺乏即开即用、带搜索过滤与分组能力的专用单选组件（`SelectSheet` / `MobileSelect`）；
- 移动端二次确认场景缺乏开箱即用的轻量居中模态组件，导致开发者在编写业务逻辑时顺手调用了便捷但体验极差的 `window.confirm()`。

### 2.2 交互规范边界遗漏：物理返回键多层弹层拦截未闭环
- 原生 `window.confirm()` 与 `<select>` 属于宿主浏览器原生控制层，React 状态机与路由栈完全无法感知其开合状态；
- 用户在手机端操作时习惯依赖手势或物理返回键取消弹层，原生控件导致 LIFO（后进先出）返回键拦截链条断裂。

---

## 3. 核心落地细节

针对上述设计遗漏，在 `mobile/src/components/` 打造了通用的单选抽屉组件族（`SelectSheet` / `MobileSelect`）与应用内统一确认弹层（`ConfirmDialog`），并对全场景进行了全面替换。

### 3.1 通用单选抽屉 `SelectSheet` 与内联触发器 `MobileSelect`（`mobile/src/components/SelectSheet.tsx`）

1. **`SelectSheet` 贴底抽屉核心能力**：
   - 基于通用 `Sheet` 抽屉与 `createPortal(..., document.body)` 顶层提升，彻底隔离父级容器 transform 坐标系干扰；
   - **选项数据模型**：支持 `value`、`label`、`sublabel`（辅助解释小字）、`group`（分组展示）与 `disabled` 状态；
   - **自适应搜索过滤**：当选项总数 $\ge 7$ 时，默认自动激活即时搜索输入框（也可通过 `searchable` 显式声明），支持按 label、sublabel 与 value 进行不区分大小写的即时过滤；
   - **触觉与视觉反馈**：已选项目以金色品牌色高亮并展示 `<Check size={14} />`，点击选项触发 `haptics.impact('light')` 轻微马达触感并自动关闭抽屉；
   - **返回键闭环**：挂载 `useBackIntercept(open, handleClose, { modal: 'select-sheet' })`，用户按系统返回键优先关闭单选抽屉；
   - **打开即定位 + 富副标题（2026-11-27 追加）**：新增 `banner`（列表顶部状态条）、`sublabelContent`（富副标题，`sublabel` 仍保留供搜索与流光兜底）、`selectedTag`（把「当前使用」与 ✓ 同排不另起一行）三个通用 prop；打开时按 `[data-select-selected="true"] / [data-current]` **仅首次**居中定位当前项（搜索词非空或用户已滑动则不抢滚，只改容器 `scrollTop`、禁 `scrollIntoView`，几何计算走 `@shared/scrollReveal.computeCenteredScrollTop`）。主体必须拆到挂在 `<Sheet>` 内部的子组件（`SelectSheetBody`）：否则 `open: false → true` 经 `useEnterLeave` 延迟挂载，`useLayoutEffect` 首帧拿不到列表 DOM，定位会静默失效。首个消费方与回归锚点见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §20 与 `mobile/src/components/SelectSheet.test.tsx`。
2. **`MobileSelect` 内嵌触发器封装**：
   - 将行内触发器按钮与底层的 `SelectSheet` 打包闭环，提供开箱即用的受控组件体验；
   - 提供 `default`（带边框的输入框卡片风格，`border-line bg-bg-input`）与 `ghost`（纯净幽灵按钮风格，`text-ink-soft hover:bg-bg-hover`）两档外观变体；
   - 右侧配置 `ChevronDown size={13}` 微型指示箭头，文本自适应 `truncate` 截断保护；
   - 支持自定义 `renderTrigger`，允许业务方完全自由定制唤起按钮外观。

### 3.2 通用应用内确认弹层 `ConfirmDialog`（`mobile/src/components/ConfirmDialog.tsx`）

1. **结构与现代几何排版**：
   - 彻底废除 `window.confirm`，使用 `useEnterLeave(open, 160)` 驱动进退场动效（`pop-in` / `pop-out` + `overlay-in` / `overlay-out`）；
   - 卡片外壳严格对齐几何同心契约：饱满大超椭圆 `rounded-[22px]`、实体主题底色 `var(--bg)`、半透明微细线边框 `color-mix(in srgb, var(--line) 65%, transparent)` 与 `shadow-2xl`；
   - 外部遮罩挂载 `bg-black/45 backdrop-blur-sm` 高质感毛玻璃（可选 `backdropBlur={false}` 关闭模糊、仅保留半透明遮罩，用于纯只读查看场景如 Goal 明细弹窗，2026-10-05 追加），内层卡片挂载 `e.stopPropagation()` 阻止事件穿透；
   - **`portal` 顶层挂载通道（契约 55，2026-10-05 追加）**：新增可选 prop `portal?: boolean`（默认 `false`，存量内联调用点与单测零回归）；为 `true` 时走 `createPortal(node, document.body)`，供**内嵌于滚动列表/卡片**的调用点逃逸父级 `mask-image` / `transform` / `overflow` 包含块——就地渲染的 `fixed inset-0` 遮罩会被带 `mask-image` 的滚动容器（如 `.session-scroll` 顶部羽化）锁死并渐隐成透明，且兄弟节点（Header / 输入框）不受遮罩覆盖。`EngineSwitchDivider` 交接明细弹窗与 `GoalStatusPill` 明细/删除弹窗均显式传 `portal`；`Sheet` / `Lightbox` 同口径；
2. **操作分级与防误触触感**：
   - 取消按钮：采用浅底中性胶囊 `rounded-full bg-bg-panel text-ink`，轻触伴随轻量触感；
   - 确认按钮：常规操作采用品牌金底 `var(--accent)`，危险破坏性操作（`danger={true}`）采用实色红底 `var(--err)`，确认触发 `haptics.impact('heavy')` 强触感；
   - 引入 `busy` 状态：操作执行中自动禁用双按钮并降低不透明度（`disabled:opacity-40`），防止重复点击提交；
3. **独立系统返回键拦截**：
   - 声明 `useBackIntercept(open, () => { if (!busy) onClose(); }, { modal: 'confirm-dialog' })`；
   - 弹层处于可见状态时，按下 Android 物理返回键精准关闭确认弹层，在 `busy` 状态下坚守防误触阻断，杜绝误退。

### 3.3 全场景原生控件清理与应用内组件收口

全应用对以下模块的 `<select>` 与 `window.confirm` 进行了全量替换改造：

1. **引擎设置页（`mobile/src/pages/SettingsPage.tsx`）**：
   - **默认模型（`engineDefaultModel`）**：由原生 `<select>` 改为 `MobileSelect`，带搜索能力与 `SelectSheet` 贴底抽屉；
   - **默认思考深度（`engineDefaultEffort`）**：由原生 `<select>` 改为 `MobileSelect`；
   - **解除配对（`unpair`）**：由 `window.confirm(t('unpairConfirm'))` 替换为 `ConfirmDialog`（`title={t('unpairBtn')}`，`danger={true}`）。
2. **定时任务管理抽屉（`mobile/src/components/CronSheet.tsx`）**：
   - **表单多项选择控件**：切换引擎（`cronSelectEngine`）、模型选择（`cronFieldModel`）、思考深度（`cronFieldEffort`）、运行位置（`targetMode`）与一次性任务执行后操作（`onceAfter: disable | delete`）全量由原生 `<select>` 替换为 `MobileSelect`；
   - **立即运行确认**：由原生 confirm 替换为 `ConfirmDialog`（`title="立即运行"`）；
   - **删除任务确认**：由原生 confirm 替换为 `ConfirmDialog`（`title={t('cronDelete')}`，`danger={true}`，联动任务名与级联运行状态友好提示）。
3. **推送通知管理（`PushSettings.tsx` / `PushDeviceManager.tsx`）**：
   - **关闭推送通知**：`PushSettings.tsx` 关闭推送确认由 `window.confirm` 改为 `ConfirmDialog`；
   - **移除推送设备**：`PushDeviceManager.tsx` 移除设备确认由 `window.confirm` 改为 `ConfirmDialog`（`danger={true}`）。
4. **会话与已归档管理（`SessionToolbar.tsx` / `ArchivePage.tsx` / `SessionPage.tsx`）**：
   - 权限模式切换（`runtime.modes`）统一采用 `MobileSelect`；
   - 归档列表多维排序（最近更新/最早更新/标题）统一采用 `MobileSelect`；
   - 归档会话彻底删除、按天批量清理与清空全部归档等破坏性动作全面统一采用 `ConfirmDialog`。

---

## 4. 研发与架构规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】中沉淀第 127 条强制契约：

> 127. **移动端全面消除系统原生单选与确认弹层契约（强制）**：移动端严禁调用浏览器原生 `window.confirm()` / 系统 AlertDialog 与使用原生 `<select>` 控件（会唤起 Android/iOS 白底原生系统弹框，严重割裂暗黑/明亮主题与毛玻璃一体化设计）；单选选择一律统一使用应用内 `SelectSheet`（贴底抽屉，支持触觉反馈、分组展示、选项 $\ge 7$ 自动开启即时搜索，挂载 `useBackIntercept` 拦截物理返回键）或内联触发器 `MobileSelect`（支持 default 边框卡片与 ghost 幽灵按钮双样式，截断保护与 ChevronDown 指示）；二次确认一律使用应用内 `ConfirmDialog`（居中模态卡片 `rounded-[22px]`、毛玻璃深色遮罩、实体主题底色 `var(--bg)`、触感反馈、危险动作红底按钮分级、物理返回键拦截且在 busy 态防打断关闭）；全场景（引擎默认模型/思考深度、定时任务模型/思考深度/运行位置/执行后去向、会话权限模式、推送设备移除、推送关闭、解除配对等）全面收口应用内组件，杜绝系统白底弹窗。

---

## 5. 关键改动文件清单

- `mobile/src/components/SelectSheet.tsx`：新增通用的单选抽屉 `SelectSheet` 与内联组件 `MobileSelect`，集成搜索、分组、触感与返回键拦截
- `mobile/src/components/ConfirmDialog.tsx`：新增统一应用内确认弹层 `ConfirmDialog`，毛玻璃居中卡片，支持常规与危险分级及 busy 守卫（2026-10-05 追加可选 `backdropBlur` 通道：纯只读查看可关模糊、仅保留半透明遮罩）
- `mobile/src/components/SelectSheet.test.tsx`：新增针对 `SelectSheet` 搜索过滤、选项变动与 `useBackIntercept` 系统返回键拦截的专项单测
- `mobile/src/pages/SettingsPage.tsx`：引擎默认模型与思考深度改用 `MobileSelect`，解除配对改用 `ConfirmDialog`
- `mobile/src/components/CronSheet.tsx`：表单模型/思考/引擎/位置/去向改用 `MobileSelect`，立即运行与删除任务改用 `ConfirmDialog`
- `mobile/src/components/PushSettings.tsx`：关闭推送通知由原生 confirm 改用 `ConfirmDialog`
- `mobile/src/components/PushDeviceManager.tsx`：移除设备由原生 confirm 改用 `ConfirmDialog`
- `docs/features/04-features/04-95-mobile-cron.md`：同步更新定时任务表单与操作弹层接入文档
- `docs/features/04-features/README.md`：模块总表收录 4.197 模块
- `docs/features/index.md` / `docs/features/00-changelog.md`：同步维护功能列表与变更日志
- `AGENTS.md`：沉淀契约第 127 条

---

## 6. 自动化验证与质量保障

1. **自动化单测回归**：
   - 执行 `mobile/src/components/SelectSheet.test.tsx` 单测套件：
     - 测试项 1：选项渲染、高亮当前选中项与分组展示断言 PASS；
     - 测试项 2：搜索框即时输入动态过滤选项断言 PASS；
     - 测试项 3：系统物理返回键优先关闭单选抽屉且不影响父级页面断言 PASS；
2. **静态类型检查与代码守卫**：
   - 移动端执行 `tsc --noEmit -p mobile/tsconfig.json` 100% 零错误通过；
   - 桌面端执行 `npm run typecheck`（Node + Web 双配置）100% 零错误通过；
3. **移动端生产构建**：
   - 执行 `npm run build --prefix mobile`，高分辨率 PWA 图标生成、TypeScript 编译与 Vite 生产打包 100% 成功完成。
