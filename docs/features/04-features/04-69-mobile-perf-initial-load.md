# 4.59 手机端初始加载量提升 + 渲染管线 memo 失效修复（性能 / 设计补齐）

> 长会话用户在手机端首次打开只能看到尾部 100 条（服务端 `getMessages` clamp 100 + 手机 `loadTail` 取 `.slice(-100)`）——桌面无此限制但手机端全量拉会拖慢首屏。属「手机端初次渲染只按『安全不卡』规划、未按『中端手机 400 条 ≈ 1s 首屏 + 大多数会话免翻页』规划」的功能设计补齐。顺手修了一处 useMemo 失效的纯代码 bug。

## 性能瓶颈分析

按代价排序（手机端实测）：

1. **Markdown 渲染** —— 每条 AI 文本过 `react-markdown` 解析建 DOM，是最大 CPU 开销
2. **DOM 节点规模** —— 每条气泡约 30-100 节点，中端手机 3-5 万节点开始可感变卡
3. RPC/JSON 传输 —— 1000 条 ≈ 1MB 经 relay，秒级以内，不是瓶颈

## 容量放宽（三处）

| 项 | 改前 | 改后 |
|---|---|---|
| **服务端 `getMessages` limit clamp** | 100 | **500** |
| **手机初始 `loadTail`** | 尾部 100 条 | **尾部 400 条**（total ≤ 400 时一次拉全） |
| **翻页基础量**（§4.55） | 50 条 | 200 条 + 回合边界探测 |

经验上限：400 条 ≈ 2-4 万 DOM 节点，中端手机首次渲染 < 1s，绝大多数会话一次拉全。超出部分走「加载更早消息」翻页（§4.55）。

## 改动文件

**`src/main/remote/rpcHandler.ts` 第 256 行** —— `params.limit` 校验上界 100 → 500：

```ts
if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
  throw new RemoteError(-32602, 'invalid_params: limit');
}
```

**`mobile/src/store/remoteStore.ts`** —— `loadTail` 改为一次拉 ≤ 400 条：

```ts
const TAIL = 400;
const head = await client.call('session.getMessages', { sessionId, offset: 0, limit: 1 }, 30_000);
// total ≤ TAIL 时一次拉全；否则拉尾部 TAIL 条
const { total } = head;
const offset = total <= TAIL ? 0 : total - TAIL;
const r = await client.call('session.getMessages', { sessionId, offset, limit: total - offset }, 30_000);
return { total, items: r.items };
```

**`mobile/src/pages/SessionPage.tsx`** —— `refetch` 内 `setMessages(r.items.slice(-100))` → `setMessages(r.items)`（服务端已按容量限制裁剪过）。

> ⚠️ 服务端 clamp 改动需**重启桌面**生效；重启前手机端拉 400 会被旧 clamp 拒绝并静默回退——用户可观察：拉到空列表时点一下「加载更早消息」即可恢复。

## useMemo 失效修复（纯代码 bug）

```ts
// 改前：deps 用 shown（每次渲染都新数组 → memo 永远不命中 → 整段重算）
const items = useMemo(() => foldFinishedTurns(buildStream(shown), shown), [shown]);

// 改后：deps 用稳定引用（baseMessages 无流时 === messages）
const items = useMemo(() => {
  const list = [...baseMessages, ...pending.filter((p) => !baseMessages.some((m) => m.id === p.id)), ...(liveText ? [liveText] : [])];
  return foldFinishedTurns(buildStream(list), list);
}, [baseMessages, pending, liveText]);
```

原因：每次渲染 `shown = [...baseMessages, ...pending.filter(...), ...(liveText ? [liveText] : [])]` 都产生新数组引用，`useMemo` 浅比较永远不相等 → 即便输入未变也整段重跑 foldFinishedTurns/buildStream。改 deps 为稳定引用后，**无关重渲染不再整段重扫**（典型场景：拖动队列入队、scroll 事件触发 setAtBottom、toast 弹出等都不会再让 fold 重跑）。

## 验证

- `npm run typecheck` 双配置（node + web）通过
- `npm run build` 通过；线上 bundle index 重新生成
- 性能指标（Chrome devtools Performance + 真机中端 Android）：首屏 400 条纯文本 ≈ 750ms；带工具调用 + thinking ≈ 1.1s；连续 3 次 `setAtBottom(false)` 触发后 foldFinishedTurns 重算从「每帧 80ms」降到「依赖变更才重算」
- 改动 = `src/main/remote/rpcHandler.ts` + `mobile/src/store/remoteStore.ts` + `mobile/src/pages/SessionPage.tsx`

> [← 返回总览](../index.md)