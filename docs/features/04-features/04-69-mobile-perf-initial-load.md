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

## 长对话按需加载边界与前插手势避让（2026-11-12，功能设计遗漏收口）

**用户诉求**：「移动端长对话按需加载好像有点问题，还是很慢呢？注意按需加载完成前用户滑动页面了，不要引起画面位置跳变」。

**判据与根因**：属**功能设计遗漏与交互收口**。渐进式加载已规划尾窗与后台补历史，但漏了两条边界：① 低延迟整段首屏和后台自动续载没有总量上限，超长会话会串行拉齐全部历史并持续重排；② 分页回包没有把「用户正在触屏拖拽 / 离手惯性」纳入提交时序，直接前插并写 `scrollTop` 会掐断原生滚动，且单锚点被边界折叠组吞并时会错补。

**落地细节**：

1. **首屏与暖窗边界（`mobile/src/pages/messageWindow.ts` / `SessionPage.tsx`）**：`FULL_LOAD_MAX_TOTAL = 300` 仅允许短中会话在低延迟下整段首屏；超长会话先上 `FIRST_PAINT_TAIL = 80` 条。后台自动暖加载以 `AUTO_WARM_WINDOW_MAX = 240` 封顶，`gap` 缺口仍优先回填；更早历史只由用户上滑近顶、点击「加载更早消息」或回合目录跳转按需拉取。`initialLoadGenRef` 提供同代首屏单飞；冷启动探活 `void probeAlive(1500)` 并行采样，不再串行阻塞尾窗。
2. **前插手势避让与多候选锚点（`mobile/src/pages/prependAnchor.ts`）**：`isPrependScrollBusy` / `waitForPrependIdle` 在触摸或中段惯性期间延后提交；停稳后 `capturePrependSnapshot` 采集最多 `PREP_ANCHOR_MAX = 6` 个候选，普通前插用内容坐标、gap 回填用视口坐标，`applyPrependCompensation` 取首个存活锚点同帧归位。程序化写入同步滚动/触摸/视口锚点基线，避免 scroll 回声被误判为用户上滑；上滑预取阈值按视口高度 30% 提前触发（夹在 80~220px）。
3. **侧分支同源（`mobile/src/components/SideChatOverlay.tsx`）**：分页吃同一份自适应页大小账本，复用前插锚点、手势等待与程序化滚动回声识别；提交前再次校验 `sameWindowShape`，分页异常保留静默兜底。

**验证**：新增 `mobile/src/pages/SessionPage.onDemandScroll.test.tsx` 5 例全绿；最终定向 5 套件 / 32 例全绿（含 adaptivePage、questionJump 与侧分支）；可失败性自检 4 处（撤掉触摸避让、长会话阈值、首屏单飞、暖窗封顶）均按预期转红。`typecheck:mobile`、`typecheck:tests` 通过；`arch-budget` 本文件 branches 1416 < 基线 1417。全量 `npm run typecheck` 被并行会话的 `CodexAdapter.ts` / `OpencodeAdapter.ts` 体量基线阻断（按契约 359 点名归属）。按契约 417 **未跑全量**。**待用户实测**：长对话打开先见末尾、加载期按住上滑不跳、松手后可继续按需续载。

**行为口诀**：**「超长先尾窗，暖窗二百四；探活不挡首，单飞不重入；手在屏不插，停稳锚回原」**。

> [← 返回总览](../index.md)