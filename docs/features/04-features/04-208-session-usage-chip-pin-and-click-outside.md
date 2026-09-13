# 4.208 会话用量悬浮小窗锁定常驻与外部点击关闭（pinnedRef 锁定状态机 · 展开态点击升级为常驻 · 避免误移出即关 · pointerdown 捕获判定）

## 1. 业务背景与用户诉求

在会话视图（ChatView）顶部的操作状态栏中，**会话用量小胶囊（SessionUsageChip）** 实时展示着当前对话的累计 Token 消耗、估算费用（支持 USD / CNY 自动汇率折算）以及首 Token 延迟与流速。为了兼顾界面的极简纯净与数据可达性，该小部件支持两种便捷的交互呈现形态：
1. **鼠标悬停弹出**：鼠标移入 Chip 并在其上停留 180ms 后，自动向下方展开结构化的用量悬浮详情大窗（展示各模型明细、输入/输出/缓存占比与翻滚滚动动效）；
2. **回合结束自动弹出**：回合完成时，小窗自动弹出并持续展示 4.5 秒（`AUTO_POP_MS`），将本轮增量与累计数据向用户动态翻滚呈现。

然而，用户在实际查看复杂报表时反馈了一项关键体验挫败：
- **移出即关阻断深度阅读**：当小窗展开后，用户想要仔细审视多模型用量对比、划选复制 Token 数据或核对价格时，鼠标指针稍不留神滑出小窗边缘（例如移向其他文字），定时器便在 160ms 内无情自动收起弹窗，导致用户的阅读与操作被粗暴打断；此前点击胶囊仅做布尔值的单纯反转，无法明确表达「把这个小窗固定在屏幕上」的用户意志。

---

## 2. 根因剖析与功能设计遗漏

经排查 `src/renderer/src/components/SessionUsageChip.tsx`，确认该缺陷属于**轻量级数据浮动卡片交互状态机设计遗漏与外部点击关闭策略不完备**：

### 2.1 缺乏「锁定常驻（Pinned）」的交互状态机
原组件内部仅维护了一个单一的 `open: boolean` 状态。在 `onLeave` 事件中，只要鼠标移出 Chip 容器，代码便机械地无条件调度 `scheduleClose(160)`。即便用户此时点击了胶囊试图交互，原代码的 `setOpen((prev) => !prev)` 会直接将其关掉，导致用户根本没有路径可以将已展开的浮层安全地「钉」在视口中。

### 2.2 遮罩层与底层交互冲突
常规模态弹层通常依赖全屏半透明遮罩（`fixed inset-0`）来捕获外部点击。但对于顶栏用量小窗这类辅助性质的轻量卡片，若增加全屏透明遮罩，会导致底层消息列表滚动、文字选区、输入框打字等日常操作全被遮挡拦截，带来极大的侵入感。

---

## 3. 核心落地细节

针对上述缺陷，在 `SessionUsageChip.tsx` 中引入了基于 `pinnedRef` 的锁定状态机与非侵入式外部点击判定：

### 3.1 引入 `pinnedRef` 锁定状态机
在组件内使用 `useRef(false)` 持有锁定标记（避免触发无谓重渲染）：
```tsx
const pinnedRef = useRef(false);

// 鼠标移出时，受控查验锁定状态
const onLeave = (): void => {
  hovering.current = false;
  window.clearTimeout(openTimer.current);
  // 处于锁定常驻态时，严禁调度自动关闭定时器
  if (!pinnedRef.current) {
    scheduleClose(160);
  }
};
```

### 3.2 展开态点击升级机制（Click-to-Pin）
重构点击胶囊的 `onToggle` 状态转移逻辑：
```tsx
const onToggle = (): void => {
  window.clearTimeout(openTimer.current);
  window.clearTimeout(closeTimer.current);
  setOpen((prev) => {
    if (!prev) {
      // 闭合态点击：直接展开并锁定
      pinnedRef.current = true;
      return true;
    }
    if (!pinnedRef.current) {
      // 关键：当前虽展开但未锁定（如 hover 临时弹出或回合结束自动弹出）
      // 点击升级为「锁定常驻」，绝不关闭！
      pinnedRef.current = true;
      return true;
    }
    // 已处于锁定态：再次点击才执行正常收起
    pinnedRef.current = false;
    hovering.current = false;
    return false;
  });
};
```
用户在看到自动弹出或悬停弹出的用量窗时，只需顺手点击一下胶囊，浮层立刻升级为锁定常驻，鼠标无论如何移出都不会自动关闭。

### 3.3 捕获阶段 Pointerdown 非侵入式外部点击关闭
采用无遮罩的全局指针捕获监听：
```tsx
useEffect(() => {
  if (!open) return;
  const onPointerDown = (e: PointerEvent): void => {
    const target = e.target;
    if (!(target instanceof Node)) return;
    // 命中测试：点击落在面板内部或 Chip 内部时放行
    if (panelRef.current?.contains(target) || chipRef.current?.contains(target)) return;
    // 点击在外部区域：原子释放锁定并收起浮层
    pinnedRef.current = false;
    hovering.current = false;
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    setOpen(false);
  };
  // 捕获阶段注册，不阻断底层点击与选区交互
  document.addEventListener('pointerdown', onPointerDown, true);
  return () => document.removeEventListener('pointerdown', onPointerDown, true);
}, [open]);
```
彻底抛弃全屏遮罩，不仅能保证点击外部自然关闭，而且点击其他按钮或选区时可以即时生效，绝不吞噬用户的首次交互。

### 3.4 Esc 键与生命周期安全重置
接入 `useEscClose`，在按 Esc 键、切换会话、组件卸载或浮层收起时，统一原子执行 `pinnedRef.current = false`，防止锁定状态跨会话残留。

---

## 4. 关键改动文件清单

- `src/renderer/src/components/SessionUsageChip.tsx`：引入 `pinnedRef` 锁定状态机，实现展开态点击升级，完善 `pointerdown` 外部捕获与 Esc 安全复位；
- `src/renderer/src/components/SessionUsageChip.test.ts`：提取纯逻辑状态转移函数，编写完备的单测用例（4/4 PASS）。

---

## 5. 验证结果

1. **状态机单元测试验证**：
   - 运行 `npx vitest run src/renderer/src/components/SessionUsageChip.test.ts`，4 项用例全部通过：
     - 未打开时点击正确翻转为打开且进入锁定态；
     - hover 临时打开态下点击，准确升级为锁定态且保持 `open: true`；
     - 锁定态下再次点击正确收起并释放锁定；
     - 外部点击时无论是否锁定均原子重置并收起。
2. **交互实测验证**：
   - 鼠标悬停弹出浮层，点击胶囊，鼠标随后在整个屏幕各处自由滑动，用量大窗保持稳定常驻；
   - 在弹窗内划选复制多行模型数据，交互丝滑无打扰；
   - 点击聊天列表正文或按 Esc 键，用量卡片平滑淡出关闭。
