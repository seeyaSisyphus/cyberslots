# 4.182 移动端长对话首屏加载与流式上滑两级打断与回滚复挂状态机

> 对应模块：`mobile/src/pages/SessionPage.tsx`、`mobile/src/components/SideChatOverlay.tsx`、`probes/_mobile-scroll/`  
> 索引导航：[返回功能总表](../index.md) · [查看更新记录](../00-changelog.md)

---

## 一、问题背景与用户痛点

用户在手机端（PWA / 手机浏览器）进入较长历史对话或切对话时，反馈了一个高频出现的触控交互缺陷：

> 「打开长对话的时候，页面还在加载，我手指立刻就往上滑想看上面的消息。但等消息刚刷出来或者手一松，整个页面立马就被狠狠拽回最底部，之前滑的全白费了！」

此前在 4.145 中，系统曾针对「滚动容器尚未挂载」的场景增加了手势起点记录。但在真实生产环境与更复杂的长对话流式输出场景中，用户在**进入会话并立即上滑**时依然偶现被拉回底部的现象。这种视口强行被拽回底部的割裂感，严重破坏了移动端日常浏览对话历史的心智模型与操作预期。

---

## 二、真实复现与根因排查

为了排查出偶现被拉回底部的根本原因，搭建了端到端触屏仿真复现环境（`probes/_mobile-scroll/`）：
- **模拟服务**：基于轻量 WebSocket 搭建 mock relay，准备 300 条长消息历史，注入 900ms 首屏延迟，并在首屏加载后以 300ms 间隔持续推流；
- **触屏仿真**：调用真实 Edge 浏览器并开启移动端触屏仿真（Device Metrics Emulation），挂载探针全量捕获页面渲染、手势事件、`scrollTop` 轨迹与组件内部状态机信号。

通过探针对手势全生命周期进行毫秒级追踪，最终准确定位了两处隐蔽的**功能设计遗漏与状态机时序断层**：

### 1. 首屏渲染 DOM 树替换导致手势事件丢失与优先钉底

当用户在整页加载期（BrandHero）落下手指时，页面由于条件渲染早退尚未挂载消息列表容器。当网络回包后，React 将整棵加载态 DOM 树替换为消息列表树。
- **事件吞没**：触摸起点所在的 DOM 元素被 React 整体卸载，移动端浏览器原生触发了 `touchcancel` 事件，导致后续的手势滑动（`touchmove`）在 React 元素级事件监听链上完全丢失；
- **钉底抢跑**：首屏消息列表渲染时，`useLayoutEffect` 在用户手势意图尚未被底层充分感知与建立前抢先执行了钉底逻辑（`scrollTop = scrollHeight`）。

### 2. 抬手后惯性/前插微调读数触发伪贴底与打断标记被抹

此前打断设计主要绑定在手势进行态（`upwardGesture`）。致命一击发生在其后：
- 用户抬起手指后，手指滑动的惯性残帧或渐进前插补偿在 `onScroll` 中触发检测；
- 由于用户在拖动期间的位移部分被实时的钉底逻辑抵消，视口在抬手瞬间仍处于靠近底部的区间（`isNearBottom(el)` 为 true）；
- `onScroll` 误将这一残留读数判定为「用户已回滚到底部」，立即将贴底跟随状态（`stickToBottomRef`）重新置为 true，并将打断标记重置清空；
- 紧随其后的流式推流（ResizeObserver 每拍内容高度增长）随之将视口永久锁定在底部，将用户彻底拽回。

---

## 三、核心架构与状态机设计

为彻底根除上述失败链，在 `mobile/src/pages/SessionPage.tsx` 与 `mobile/src/components/SideChatOverlay.tsx` 中实施了同构的两级打断信号解耦与回滚复挂硬门禁重构：

```
                    ┌────────────────────────┐
                    │ 用户上滑手势 (dy > 8)  │
                    └───────────┬────────────┘
                                │
                                ▼
             ┌──────────────────────────────────────┐
             │ 两级打断信号置位                     │
             │ - upwardGestureRef = true  (手势态)  │
             │ - userInterruptRef = true  (粘性态)  │
             │ - downwardIntentRef = false          │
             │ - stickToBottomRef = false           │
             └──────────────────┬───────────────────┘
                                │
            ┌───────────────────┴───────────────────┐
            │                                       │
            ▼                                       ▼
  【首屏上屏 / 恢复阶段】                     【滚动回调 onScroll 阶段】
  - useLayoutEffect 查 userInterrupt          - 虽读到 near=true (距底 < 80px)
  - 500ms 延迟校准查 userInterrupt            - 但 upwardGesture || !downwardIntent
  - 发现用户已打断 → 放弃钉底                  - 判定为伪贴底 → 拒绝复挂 stickToBottom
  - 视口锚定在窗口顶部，露回到底部按钮          - 保持离底状态与回到底部按钮可见
            │                                       │
            └───────────────────┬───────────────────┘
                                │
                                ▼
             ┌──────────────────────────────────────┐
             │ 恢复贴底跟随的法定路径（四选一）：   │
             │ 1. 明确向下回滚手势 (downwardIntent) │
             │ 2. 按住滑到底部边缘且向底累计位移 >=4│
             │ 3. 120ms 底部静止确认窗口 (补判慢拖) │
             │ 4. 用户主动点击「回到底部」悬浮胶囊  │
             └──────────────────┬───────────────────┘
                                │
                                ▼
                     stickToBottomRef = true
                     userInterruptRef = false
                     恢复自动贴底跟随
```

### 1. 打断信号两级解耦（`upwardGesture` vs `userInterrupt`）

将此前单一的打断标志解耦为独立且分工明确的两级状态机：
- **`upwardGestureRef`（当前手势进行态）**：仅在当前手指正在向上拖动的生命周期内为 true。`onScroll` 据此无条件拒绝任何 `near=true` 引起的贴底复挂——防止手势进行中的贴底瞬态读数被误认成回滚到底部；
- **`userInterruptRef`（粘性打断态）**：跨越单次手势生命周期。即使手势结束、或因组件 DOM 替换触发 `touchcancel`，该标记依然保持为 true。首屏渲染决策与延迟校准逻辑据此识别「用户在加载期已有上滑意图」，坚决不执行钉底。

### 2. window 捕获阶段触控监听

将触摸事件（`touchstart`、`touchmove`、`touchend`、`touchcancel`）全面提升挂载在 `window` 的捕获阶段（`{ capture: true, passive: true }`）：
- 不受子组件重新挂载或 DOM 替换的影响，在节点被销毁替换前先行采集到真实的触控向量；
- 在 `finishTouch` 中结合手势起点终点坐标差与 `scrollTop` 净变化进行双重方向兜底补判，即使 `touchmove` 被浏览器内部惯性滚动吞掉，也能精准识别滑动方向。

### 3. 向下回滚手势复挂门禁（`downwardIntent`）

在 `onScroll` 判定贴底复挂时施加严格的门禁校验：
```ts
if (near && (upwardGestureRef.current || (userInterruptRef.current && !downwardIntentRef.current))) {
  if (atEdge && movedTowardBottom) {
    userInterruptRef.current = false;
    downwardIntentRef.current = false;
    upwardGestureRef.current = false;
  } else {
    stickToBottomRef.current = false;
    setAtBottom(false);
    saveScrollPos(sessionId, el, false);
    if (el.scrollTop < 80) void loadOlder();
    // 慢拖贴底可能既不产生 touchmove 方向信号，scroll 步进也太小。
    // 给一个 120ms 静止确认窗口：如果确实停在底部边缘且没有重新上滑，就补判回底。
    if (!upwardGestureRef.current) {
      nearSettleTopRef.current = el.scrollTop;
      if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
      nearSettleTimerRef.current = setTimeout(() => {
        nearSettleTimerRef.current = null;
        const el2 = listRef.current;
        if (!el2 || upwardGestureRef.current) return;
        if (isAtBottomEdge(el2) && (nearSettleTopRef.current == null || el2.scrollTop >= nearSettleTopRef.current - 2)) {
          markAtBottom(el2);
        }
        nearSettleTopRef.current = null;
      }, 120);
    }
    return;
  }
}
```
打断发生后，**惯性残帧和前插补偿的贴底读数一律不予信任**。只有当发生以下四种明确的用户行为之一时，才允许重新挂上贴底跟随：
1. 检测到明确的反向向下回滚手势（手指上滑 / 滚轮下滚将 `downwardIntentRef` 置为 true）；
2. 用户按住屏幕滑回到底部边缘，且向底累计位移超过阈值（`movedTowardBottom`）；
3. 慢拖回底后的 120ms 静止确认窗口判定（`isAtBottomEdge` 且未再次上滑）；
4. 用户主动点击界面上的「回到底部」悬浮胶囊按钮。

### 4. 首屏渲染与 500ms 恢复校准全面避让

在首屏数据落地后的布局副作用与恢复定时器中：
```ts
// 加载窗口内已在向上翻：尊重打断意图——首屏不钉底、不挂守卫，视口留在窗口顶部锚定
if (userInterruptRef.current) {
  stickToBottomRef.current = false;
  setAtBottom(false);
  return;
}
```
500ms 二次校准定时器同样查验 `!userInterruptRef.current`，确保在进入窗口内已表达上滑意图的用户，在内容完全落地渲染后绝不被程序化逻辑拉回底部。

### 5. SessionPage 与 SideChatOverlay 同构闭环

在独立会话分支浮层 `SideChatOverlay.tsx` 中，全面同步应用相同的两级打断信号、向下意图跟踪与复挂门禁，保障移动端全场景滚动体验的一致性。

---

## 四、研发与设计规范沉淀

本功能的设计遗漏收口沉淀为根目录 `AGENTS.md` 移动端设计规范第 118 条：

> **118. 移动端长对话首屏加载与流式上滑两级打断与回滚复挂契约（强制）**：移动端会话（`SessionPage` 与 `SideChatOverlay` 同构）触控打断跟随必须解耦为两级信号：`upwardGesture`（手势进行中）与 `userInterrupt`（粘性打断，手势结束仍生效），触摸监听挂载在 window 捕获阶段防止容器未就绪或 DOM 节点替换吞掉事件；首屏消息提交决策、500ms 二次校准与 ResizeObserver 追高均必须查验粘性打断，加载期已上滑的用户首屏绝对不得强制钉底；`onScroll` 的 `near=true` 严禁单凭读数重挂贴底跟随（防止惯性残帧或前插布局调整假贴底），打断后必须满足「用户明确的向下回滚手势（`downwardIntent`）或点击回到底部按钮」方可恢复贴底跟随。

---

## 五、自动化测试与端到端验证

基于 `probes/_mobile-scroll/` 触屏仿真探针，针对 5 类真实交互场景进行全量端到端自动化回归验证：

1. **`entry` 场景（加载期立即上滑）**：
   - 触控在整页 Loading 期发起并持续滑动；
   - 探针采样：手势最大离底 330px，内容渲染并静止 3 秒后距底距离恒定保持在 330px；
   - 判定：✅ 保持用户视口位置，未发生拉回。
2. **`mid` 场景（手势横跨 Loading 与首屏渲染切换）**：
   - 触控在整页 Loading 期发起，滑动手势横跨内容树 DOM 替换时刻；
   - 探针采样：手势最大离底 489px，3 秒后距底距离恒定保持在 489px；
   - 判定：✅ 保持用户视口位置，未发生拉回。
3. **`fast` 场景（内容就绪后快速甩动上滑）**：
   - 探针采样：手势最大离底 1020px，3 秒后距底距离恒定保持在 1020px；
   - 判定：✅ 保持用户视口位置，未发生拉回。
4. **`slow` 场景（内容就绪后慢速拖动上滑）**：
   - 探针采样：手势最大离底 1480px，3 秒后距底距离恒定保持在 1480px；
   - 判定：✅ 保持用户视口位置，未发生拉回。
5. **`still` 场景（无手势对照组）**：
   - 用户未进行任何触控操作；
   - 探针采样：内容落地与后续流式推流全程保持贴底跟随，距底距离为 0px，回到底部按钮保持隐藏；
   - 判定：✅ 贴底跟随正常生效。

### 编译与静态检查

- 移动端 TypeScript 静态类型检查：`npx tsc --noEmit -p tsconfig.json` 100% 零错误通过；
- 移动端 PWA 编译打包：`npm run build`（经由 `scripts/gen-icons.mjs` 图标编译、tsc 与 vite rollup）成功产出静态资源；
- 临时调试探针桩代码已全量拆除收口，代码库保持纯净。
