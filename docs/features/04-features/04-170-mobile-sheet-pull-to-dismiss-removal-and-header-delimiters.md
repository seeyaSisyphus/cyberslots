# 4.170 移动端弹层下拉手势移除与去横条 · Header下方去线 · 独立关闭按钮与回退拦截闭环

> 模块：`mobile/src/components/Sheet.tsx`、`ConfirmDialog.tsx`、`SearchSheet.tsx`、`SelectSheet.tsx`、`SessionUsageSheet.tsx`、`UsageSheet.tsx`、`CronSheet.tsx`、`ApprovalCard.tsx`、`SessionToolbar.tsx`、`pages/RacePage.tsx`、`pages/HomePage.tsx`、`pages/SessionPage.tsx`  
> 状态：已上线（2026-09-13）  
> 判定：功能设计遗漏与交互/视觉规范收口  

---

## 一、背景与设计意图

在手机端（PWA / Web）日常操作中，弹层交互与 Header 视觉存在多处缺陷与误触痛点：
1. **滑动误触与拖拽关闭缺陷**：此前基础抽屉组件（`Sheet.tsx`）在贴底模式（`dock`）下监听了触控手势（`onTouchStart` / `onTouchMove` / `onTouchEnd`）并在拖拽超过阈值（80px）时触发关闭。用户在抽屉内滑动长列表、滚动内容或操作滑块时，极易误触发下拉关闭，导致正在浏览的数据或正在编辑的状态丢失。
2. **多余视觉噪声（顶部横条）**：部分抽屉（`SearchSheet`、`SelectSheet`、`SessionUsageSheet`）顶部保留了指示可下拉的微型药丸横条（Grabber Handle / Pill，如 `h-1 w-9 rounded-full bg-ink/15`）。在已经禁止下拉关闭的交互心智下，该横条不仅产生误导暗示，而且破坏了标题栏的平整美感。
3. **关闭途径断层**：部分弹窗缺少显式的关闭按钮（例如 `HomePage` 的会话排序与筛选弹层 `sortOpen`、新建会话抽屉 `showCreate`、以及 `ApprovalCard` 提问与审批卡），此前依赖点击遮罩或向下滑动关闭；在移除手势关闭并收紧遮罩误触后，若弹窗没有关闭按钮，用户只能依赖系统返回键，破坏了基本的触控闭环。
4. **Header 下方硬线残留**：全应用倡导移动端无硬线与高通透毛玻璃规范，但历史页面与部分弹层 Header 仍残留生硬的 `border-b` 或 `borderBottom` 实线（如 `CronSheet` 标题栏、`UsageSheet` 顶栏、`RacePage` 页面顶栏及单角色直播弹层），造成视觉割裂。
5. **系统返回键（`useBackIntercept`）覆盖遗漏**：部分弹窗（如从更多菜单唤起的用量抽屉 `UsageSheet`、输入底栏的模型选择浮层 `ModelSheet`、上下文圆环卡 `ContextRing`、思考深度滑块 `EffortPicker`）此前未接入 `useBackIntercept` 栈式拦截，导致用户按下 Android 物理返回键或手势后退时直接退出整个页面，而非仅收起当前浮层。

用户明确要求：「移动端所有小弹窗，不要下拉关闭，只能点击关闭按钮或者系统回退键关闭。顶部不要下拉那个横条。header下面不要分隔线。前面排查」。

---

## 二、落地细节与改动收口

### 1. 彻底移除下拉拖拽手势与遮罩误触关闭
- **`mobile/src/components/Sheet.tsx`**：
  - 彻底移除 `onTouchStart`、`onTouchMove`、`onTouchEnd` 触控监听及其对应的 `dragY`、`setDragY`、`startYRef`、`currentYRef`、`draggingRef`、`armedRef` 状态与橡皮筋阻尼计算；
  - 移除卡片容器上的 `transform: dragY > 0` 动态位移与相关 transition 过渡；
  - 将 `dismissable` 默认值收拢为 `false`，杜绝边缘误触外部遮罩意外关闭弹层；
  - 保留 `if (!mounted) return null;` 守卫与 `useKeyboardInset` 键盘避让。
- **`mobile/src/components/ConfirmDialog.tsx`**：
  - 移除遮罩外层 `onClick={handleClose}`，二次确认弹窗只能通过点击「取消/确定」按钮或系统返回键关闭，防止手抖误触边缘导致对话框隐去。

### 2. 全量移除弹层顶部横条（Grabber Handle / Pill）
- **`SearchSheet.tsx`**：移除 `mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-ink/15` 拖拽把手；
- **`SelectSheet.tsx`**：移除 `h-1 w-10 rounded-full bg-ink-faint/30` 顶部拉手容器，标题行微调内边距为自然留白；
- **`SessionUsageSheet.tsx`**：移除 `mx-auto mb-2 h-1 w-9 rounded-full opacity-60`，标题行恢复平整；
- **`UndoSheet.tsx`**：清理把手相关残留注释。

### 3. Header 下方全量去硬线
- **`pages/RacePage.tsx`**：
  - 顶栏导航行：移除 `border-b` 及 `borderColor: var(--line)`；
  - 单角色直播内容 Sheet：移除标题栏 `border-b` 及 `borderColor: var(--line)`，改用纯净留白；
- **`components/CronSheet.tsx`**：
  - 标题栏移除 `border-b` 及 `borderColor: var(--line)`；
- **`components/UsageSheet.tsx`**：
  - 移除 Header `style={{ borderBottom: ... }}`，恢复无分隔线纯净排版。

### 4. 补齐关闭按钮与系统返回键（`useBackIntercept`）
- **显式关闭按钮补齐**：
  - **`HomePage.tsx` 排序/视图弹层（`sortOpen`）**：标题行右侧新增 `<button aria-label="关闭"><X size={15} /></button>`；
  - **`HomePage.tsx` 新建会话抽屉（`showCreate`）**：顶栏右侧新增 `<button aria-label="关闭"><X size={16} /></button>`；
  - **`ApprovalCard.tsx`（提问与安全审批卡）**：新增 `onClose?: () => void` 属性，标题右侧配置标准 `<X size={14} />` 关闭按钮，`SessionPage.tsx` 挂载处同步联动 `setShowApproval(false)`，支持从卡内直接点击关闭，后续仍可从流内 Waiting 行重开。
- **系统返回键拦截（`useBackIntercept`）覆盖补齐**：
  - **`UsageSheet.tsx`**：接入 `useBackIntercept(open, onClose, { modal: 'usage-sheet' })`，修复更多菜单唤出后按返回键直接后退路由的缺陷；
  - **`SessionToolbar.tsx`**：
    - `ModelSheet`（模型选择）：接入 `useBackIntercept(open, onClose, { modal: 'model-sheet' })`；
    - `ContextRing`（上下文占用卡）：接入 `useBackIntercept(open, () => setOpen(false), { modal: 'context-ring' })`；
    - `EffortPicker`（思考深度滑块）：接入 `useBackIntercept(open, () => setOpen(false), { modal: 'effort-picker' })`。

---

## 三、架构与研发规范沉淀

在根目录 `AGENTS.md` 移动端无硬线/一体化规范章节同步演进：
1. **抽屉手势与关闭边界契约升级（第 42 条）**：移动端所有贴底抽屉与小弹窗一律禁止下拉拖拽手势关闭，移除底层 touch 监听；默认禁用遮罩点击关闭，只能通过点击关闭按钮或系统回退键关闭；顶部严禁渲染多余的指示下拉横条（handlebar/grabber），顶栏保持平整纯净。
2. **Header 下方去硬线规范强化（第 1 条）**：全应用所有页面顶栏及弹窗 Header 底部禁止出现 `border-b` 或 `borderBottom` 分隔线，一律采用高通透毛玻璃与自然留白。

---

## 四、验证结果

1. **类型检查**：`npm run typecheck`（Node + Web 双配置 + 193 个 Hooks 守卫）全量通过，无任何类型错误。
2. **移动端 PWA 编译**：`npm run build:mobile` 打包正常，产物构建成功（5.92s）。
3. **单元测试回归**：`npx vitest run mobile` 45 个测试套件全量通过，194 项测试无一失败（194/194 passed）。

---

## 五、2026-10-15 补充：弹层壳层交互分层加固（卡片显式 `pointerEvents: 'auto'`）

- **背景**：用户报障「移动端有时候打开已经在后台的 PWA，ask_user_question 无法回答、无法选择选项；选项菜单可以弹开，但点击选项没反应」。
- **改动**：`Sheet.tsx` 卡片根节点显式 `pointerEvents: 'auto'`。遮罩离场态（`.sheet-overlay-out` 类 + Sheet 内联）会经 `pointer-events` 继承波及卡片内全部控件；显式 `auto` 后卡片可交互性归卡片自身所有，遮罩瞬态（含 pointer-events 卡死态兜底）不再中断内容交互，遮罩自身的点击穿透与离场防误触语义不变。
- **排查结论（未闭合）**：离场态指针事件**已证伪**为报障主因 —— 离场态卡片按 `animation … both` 填充最终 `opacity: 0`（float）/ `translateY(100%)`（dock），不存在「菜单可见却不可点」的形态。真因候选：回前台重连窗口内 `approval.respond` 静默失败 —— `client.call` 立即被 `-32000 not connected` 拒绝或僵尸 socket 挂起至默认 20s 超时；`ApprovalCard.respond` 的 `catch` 全吞失败、无 Toast / 无重试 / 无等待就绪，选项按钮 `disabled={busy}` 无禁用视觉态。同族先例 `STTClient` / `VertexLiveClient` 的 `waitRpcReady` 已接、`ApprovalCard` 未接 —— 待后续收口。
- **验证**：`npm run typecheck`（node / web / mobile + 守卫链）通过；`Sheet.keyboard.test.tsx` + `ApprovalCard.test.tsx` 17 例全绿。
