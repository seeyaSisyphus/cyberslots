# 4.54 手机端队列拖拽排序（触屏手柄 + 桌面 moveQueued 同语义）

> 手机端等待发送队列（outbox）此前只能删不能调序——桌面 Composer 早已用 dnd-kit 支持行间拖拽排序（§4.5 桌面发送队列与 steer），手机端同样要按桌面同语义落地。属「队列操作只按桌面规划、未按手机触屏等价交互规划」的功能设计补齐（按用户提请「按同类实现）。

## 触发件：⠿ 拖拽手柄

每条未委托（`!synced`）的排队消息左侧新增 28×28 手柄按钮（`<button onTouchStart onClick 屏蔽>`）。手柄用 `Ic name="grip"` SVG（六点竖列），不是字体字形——避免字体回退后视觉错位。`touchAction: 'none'` 阻止系统手势（滚动/回弹）抢占。

> 📱 **已委托桌面的条目（`synced === true`）不给手柄**——顺序归桌面所有，本地排了也无效（桌面 outbox 是 SSOT、桌面回合结束自动派发）。手柄旁的「桌面派发」灰色小字标识委托态。

## 拖拽状态机

```ts
const dragRef = useRef<{ index: number; startY: number } | null>(null);
const [dragIndex, setDragIndex] = useState<number | null>(null);
const [dragDy, setDragDy] = useState(0);
const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
```

- `onGripTouchStart` —— 记录 `{index, startY}`、置 `dragIndex`、`dragDy = 0`
- `onQueueTouchMove`（容器级）—— 实时算 `dragDy = 当前 Y - startY`；按当前触点 `clientY` 与每行 `getBoundingClientRect()` 求目标 index，命中即调 `moveQueued(sessionId, from, to)`、重置锚点 `{ index: target, startY: t.clientY }` 与 `dragIndex`、`dragDy = 0`（**防位移累计漂移**）
- `onQueueTouchEnd` —— 清 `dragRef`、`dragIndex`、`dragDy`

触摸事件挂在外层容器 `onTouchMove` / `onTouchEnd` / `onTouchCancel`，不挂在手柄本身——手指从手柄起滑出后仍能持续追踪（HTML5 触屏语义）。

## 视觉反馈

拖动行 `style={{ transform: \`translateY(${dragDy}px)\`, opacity: 0.6 }}`：半透明 + 跟随手指位移。无第三方动画库——纯 inline transform；React 重渲染开销可忽略（仅拖动行 + 行容器受影响）。

## 与桌面 moveQueued 语义同源

```ts
moveQueued: (sessionId, from, to) => set((s) => {
  const list = s.queues[sessionId];
  if (!list || from === to || from < 0 || from >= list.length || to < 0 || to >= list.length) return s;
  const next = list.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return { queues: { ...s.queues, [sessionId]: next } };
});
```

持久化跟随队列落盘（store 已有的 `queues[sessionId]` 序列化路径），刷新/重开不丢。已委托桌面的条目（`synced`）保留在手柄旁显「桌面派发」灰色小字，并写明本端排序不影响桌面实际派发顺序。

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/store/remoteStore.ts`（新增 `moveQueued` action）+ `mobile/src/components/TurnParts.tsx`（`Ic` 字典扩 `grip`）+ `mobile/src/pages/SessionPage.tsx`（手柄按钮 + 状态机 + 容器触摸事件 + 行渲染位移）
- 不动：桌面队列面板（沿用 dnd-kit）

> 🔄 **后续演进（详见 [04-85 跨端排队队列双向权威快照推送与实时对账](04-85-mobile-queue-snapshot-sync.md)）**：后续补齐了双向快照通道后，已委托桌面的排队项在手机端调序经 `session.moveQueued` 转发桌面，桌面队列作为 SSOT 维护最新顺序并通过 `session.queued` 实时广播，两端队列顺序保持严格一致。

> [← 返回总览](../index.md)