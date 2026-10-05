# 4.311 移动端流式渲染性能收口（消息流 memo 化 + ctx 身份稳定化 + 长正文自适应降拍）

> 2026-09-27 落地（代码 2026-09-29 随移动端批次提交）· 用户实操手机端 PWA 反馈：「输入法打字后要隔几秒才显示回输入框」「子代理 loading 效果还能卡住」。
> 根因归因为**功能设计遗漏**：手机端会话流渲染链上**没有任何 memo**（全仓 `memo(` 仅 4 处且都在消息流之外），而 drip 打字机每 40ms 触发一次 SessionPage 整页重渲染 —— 每次重渲染把 400+ 渲染项全部重建、每条消息的 markdown 全部重新解析。属「流式平滑只按『观感』规划、未按『每拍渲染成本』规划」的设计遗漏。

## 1. 背景与根因

手机端正文流式走客户端滴漏缓冲（`useDripText`，40ms 节拍，见 [04-112](04-112-mobile-stream-drip-handover-and-queue-ack-loop.md)）。该 hook 的 `setShown` 是 `SessionPage`（6000+ 行巨型组件）的 state，于是**每 40ms 整页重渲染一次**。重渲染成本正比于**渲染项总数**：

- `items = useMemo(() => buildRenderItems(shown), [shown])` 依赖每拍换新引用的 `shown`；
- `.map` 把**全部**渲染项重新挂进 DOM（无 DOM 虚拟化）；
- `StreamItemNode` / `RenderItemNode` / `MessageBubble` / `Md` **一个都没 memo**；
- 每条 `Md` 每次渲染都重跑 `ReactMarkdown`（remark-gfm + remark-math + rehype-katex）——即 25 次/秒把整屏消息的 markdown 全量重解析。

**真机探针实测**（headless Edge，390×844，本地 mock relay 每 300ms 推流；探针见 `probes/_mobile-scroll/`）：

| 场景 | 实际 FPS | 帧间隔中位 | 打字回显延迟 |
|---|---|---|---|
| 合成 30 条 · 流式中 | 57.8 | 17ms | 39–52ms |
| 合成 300 条 · **无**流式 | 55.0 | 17ms | 153–197ms |
| 合成 300 条 · **流式中** | **5.5** | 167ms | **>8s（超时）** |
| 真实会话 3088 条/32MB · 流式中 | **1.9** | 534ms | 点击输入框 30s 超时 |

成本随渲染项数**线性**增长：31 项 → 57.8 FPS；301 项 → 5.5 FPS；417 项 → 1.9 FPS。流式期长任务（PerformanceObserver）305 个、每个 ~250ms。

**「子代理 loading 卡住」是同一根因**：`BrandSpinner` 是 SVG 内的 CSS transform 动画，**SVG 动画不上合成器**，主线程无帧可绘即定格；`ActivityGroup` 每秒一次的计时 `setInterval` 也一起被饿死。

## 2. 落地改动（四处，全部为加法改动）

### 2.1 `RenderItemNode` memo 化 + 身份比较器（`mobile/src/components/StreamItems.tsx`）

新增并导出两个纯函数比较器，`RenderItemNode` 改为 `memo(impl, (p, n) => renderItemEqual(p.it, n.it) && p.ctx === n.ctx)`：

- `streamItemEqual(a, b)`：type 不同即不等；`msg` 型比 `a.msg === b.msg`（**身份**）；`tools` 型比 `id` + `gkind` + `entries.length` + 逐项身份。
- `renderItemEqual(a, b)`：`worked` 折叠行额外比 `key` / `durationMs` / `items` 逐项；其余委托 `streamItemEqual`。

身份语义的真源是 `@shared/turnFold`：`buildStream` 直接复用原消息对象、工具组逐条 push 原条目，`foldFinishedTurns` 对未折叠项直接复用流项 —— 故「消息对象没换」⇔「这一项的内容没变」。渲染项**包装对象**（`{type:'msg'}` / `{type:'tools'}`）每次 build 都是新的，故只比 msg / entries 的身份，不比包装。

比较器一律**有疑就判不等**（宁可多渲染一次，也不留过期 UI）。

### 2.2 `Md` memo 化（`mobile/src/components/MdBody.tsx`）

`export const Md = memo(function Md(...))`，默认浅比较即够。这条是**「尾窗 refetch 不再全屏重解析」的承重墙**：refetch 会用服务端新投影**整体替换**尾窗消息对象（`mergeTailWindow` 零结构共享），所有按消息身份的比较器都会 miss、气泡重渲染一轮；但 `text` 是**原始字符串**，`Object.is` 按值相等 —— 正文没变时这里照常命中，ReactMarkdown 不重跑。

头注写明两条约束：新增 prop 若是每次渲染新建的引用（内联箭头 / 字面量对象）会让 memo **静默失效**，调用方必须传稳定引用；不要把 `text` 改成按引用比较的形状。

### 2.3 SessionPage 稳定化地基（`mobile/src/pages/SessionPage.tsx`）

memo 化必须以 **props 身份稳定**为前提，否则比较器恒 miss、改动等于没做。四处：

- **`streamForMerge` 改 `useMemo`**（依赖 `[stream, streamText]`）。原先它是每次渲染新建的对象字面量 → `echo` 的 `useMemo([messages, streamForMerge])` 每拍失效 → `baseMessages` / `shown` / `items` 全链重算。`streamStartRef` 的回合起点重置是**有意的渲染期派生态**（React 官方模式，StrictMode 双调用下由 turnId 守卫幂等），注释明确**勿改成 `useEffect`** —— 那会让 live 气泡的 `createdAt` 晚一个提交，`ThinkingBlock` 走表等端到端时序随之漂移。
- **`canOpenFileRef` 上移到早退分支之前**。原先它定义在 `!listLoaded` / `!session` 两条早退分支之后，而 `streamCtx` 引用它；若只把 `streamCtx` 上移而不动它，`useMemo` 会成为条件 hook（React #310），且闭包内的 used-before-declaration 连 TS 与 hooks-guard 都拦不住 —— 首渲染即 `ReferenceError` 白屏。
- **`streamCtx` 改 `useMemo`**，并就地 `useCallback` 收敛 `onBusyUndoClick` 与 `userPreviews`。
- **`t(...)` → 模块级 `translate(...)`**（三处 handler 与 `onBusyUndoClick`）。`useT()` 每次渲染返回**新闭包**（`mobile/src/i18n/index.ts`），进 deps 会让回调身份每渲染都变、把 `streamCtx` 的 `useMemo` 打穿 —— 这是本改动**最隐蔽的失效点**：门禁全绿，只有真机探针能发现。`translate` 在调用时读当前语言，语义等价。`handleImplementPlan` 的 `isZh` **必须留在 deps**（它决定发送文案语种）。

### 2.4 长正文自适应降拍（`mobile/src/hooks/useDripText.ts`）

新增纯函数 `tickForLength(len)`，四档：≤8k → 40ms / >8k → 80 / >20k → 120 / >40k → 160。**各档节拍必须是基拍 `TICK_MS` 的整数倍**（跳拍按整数拍数计）。

为什么需要：正文越长，**单条气泡的 markdown 解析越贵**，而 drip 每拍都要把整段正文重解析一次（`Md` 的 memo 对正在增长的这条天然无效）。**实测物理下限**（10 个渲染项以消除全量渲染底噪）：3.2k 字 → 58.8 FPS，33.9k → 38.6，50.7k → 23.7，59.8k → 14.7 —— 光一条长气泡就能把帧率拖到 24 以下。

实现要点：定时器**恒按 40ms 基拍触发、按整数拍跳拍**（`everyN = tick / TICK_MS`），**不重建定时器**（避免相位漂移；且不用时间差判定 —— `setInterval(40)` 在真机偶尔 39.9ms 触发，按时间差会把第一档也偶发跳过）；步长按**当前档位**折算 `Math.max(1, Math.ceil(remaining * tick / DRAIN_MS))`，使排空时间常数与档位无关（若仍按基拍折算，160ms 档的滞后会放大到 4 倍）。

常态不受影响：三个真实长会话（3117 / 2986 / 5900 条）的 `text` 正文最大 4,661 字符、**超 20k 的 0 条** —— 绝大多数回答恒在第一档，行为与本档位引入前逐拍一致。

## 3. 验证

**探针实测**（`probes/_mobile-scroll/`，未跟踪）：

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 合成 300 条 · 流式中 | 5.5 FPS / 中位 167ms / 回显 **>8s 超时** | **57.3 FPS / 17ms / 24–116ms** |
| 流式期长任务（12s 窗口） | 305 个，单个 ~250ms | **0 个** |
| 真实大会话 · 流式中 | 帧间隔中位 67ms（坏口径）/ 最长长任务 11578ms | **p50 32ms / p95 63ms / 最长长任务 71ms / 回显 57–83ms** |
| 渲染项计数（防作弊） | 301 | **301**（未靠少渲染内容达标） |

**单测**：
- 新建 `mobile/src/components/StreamItems.memo.test.tsx`（6 例）——① 同批消息重建 items + 同 ctx → 不重渲染；② 仅尾部流式消息换新对象 → 只有它重渲染；③ ctx 身份变 → 渲染项全部重渲染但 markdown 不重解析；④ worked 折叠行内层逐项身份比较生效；⑤ previews 变化 → 允许全渲染但 markdown 不重解析；⑥ 比较器纯函数有疑就判不等。用 `importOriginal` 包装真实 `MessageBubble` 计数，把「渲染项是否重渲染」与「markdown 是否重解析」两层契约分开锚定。
- 扩展 `mobile/src/hooks/useDripText.test.tsx`（+2 例）——长正文降拍仍有限拍内收齐、`tickForLength` 档位边界（8000/8001、20000/20001、40000/40001）。

**回归**：`SessionPage.questionJump.test.tsx`（04-258 视口锚定守卫）9/9 绿 —— 不改任何 DOM 结构（同 key / `data-item-key` / 包裹 div）、不改任何滚动写入点，故锚定与贴底跟随行为不回退；`hooks-guard` OK（640 文件，条件 hook 风险排除）。

## 4. 未做与边界

- **未做 DOM 虚拟化**：需给未挂载项补占位高度，否则 `scrollHeight` 失真使 ResizeObserver 贴底 / 钉底 / `sampleViewAnchor` 二分全线崩坏（等于重写 04-258 整套锚定）；桌面端在同等规模用 memo 已足够，是同一结论的旁证。
- **未做 `mergeTailWindow` 结构共享**：实测 refetch 每次整体替换尾窗会带来一次渲染项全 miss，成本随项数增长并在 ~400–500 项处越过 50ms 长任务门槛（50 项 → 0 个；637 项 → 13 个、中位 53ms）。因 `Md` memo 已挡下其中的 markdown 重解析、且该成本只影响长会话的边缘观感，**按「测量后按需做」挂账**，未实施。
- **`mergeStreamEcho` 段序语义未动**（双端契约）：live 气泡的「续写原位并入 / 新段追加列表尾」两种形态原样保留，memo 只依赖其「非尾段身份不变」这一既有保证。
- **桌面端 0 行改动**：桌面端本就有 `MessageList` / `MessageItem` 的 memo 且**没有 drip**（流式增量经 `chatStore` 合批按 IPC 节奏到达），不存在同一问题。

## 5. 研发规范沉淀

根目录 `AGENTS.md` 沉淀第 315 条契约「移动端流式渲染每拍成本与 memo 身份稳定契约（强制）」。
