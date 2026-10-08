/**
 * bootTrace — 手机端 PWA 启动面包屑的**分类判据唯一真源**（双端共享，契约 24）。
 *
 * 背景：手机端 PWA 存在「打开立刻闪退、要点很多次才进来」的问题。真机日志显示
 * 冷启动连接中约 12% 在建连/认证窗口内被销毁且从未完成认证 —— 而这类销毁发生在
 * auth 之前，**任何实时上报都来不及发出**，只能靠「本地同步面包屑 + 下次启动回传」。
 *
 * 为什么判据下沉到 shared：分类矩阵是平台无关纯逻辑（契约 24），且它是整个取证
 * 设计的心脏 —— 放这里才能被单测穷举覆盖，双端也不会各抄一份导致口径漂移。
 * storage 访问本身留在手机端（shared 不碰 DOM 全局，见 scripts/check-reuse.mjs R2）。
 *
 * **判据设计（关键，勿简化）**：
 * - 主证据是 `lastMarkAt`（上次记录里最后写盘存活的毫秒偏移），**不是 sessionStorage**。
 *   Android WebAPK 是单实例 Activity，Activity 重建时 Chromium 会保留同一 browsing
 *   context 的 sessionStorage，用「sessionStorage 为空 = 窗口被销毁」会**静默漏报**
 *   真闪退（最危险的失败模式）。而 `lastMarkAt` 只依赖「同步写盘成功」，稳得多。
 * - `navType`（navigation timing）是第二证据：`reload` 说明是同窗口重载，不是新开窗口。
 * - sessionStorage / window.name 只作辅证，权重最低。
 * - 输出**五档 + 置信度**，不强行二值 —— 诊断场景宁可标 `unknown` 也不误判。
 */

/** 一次启动的里程碑名（按时间序）。字符串常量表，避免各端手写拼错。 */
export const BOOT_MARKS = {
  boot: 'boot',
  script: 'script',
  render: 'render',
  mount: 'mount',
  hydrated: 'hydrated',
  /** 打算连接（有凭据、即将建连）。**必须早于 ws_open** —— 它是区分
   *  「从未打算连（配对页，正常）」与「打算连但没连上（真闪退）」的唯一依据。 */
  connectIntent: 'connect_intent',
  wsOpen: 'ws_open',
  authOk: 'auth_ok',
  ready: 'ready',
  hidden: 'hidden',
} as const;

/** 导航链上限（**双端共享常量**，勿两端各写一份）。
 *
 *  `index.html` 的内联探针按此裁剪链长，`mobile/src/log/bootTrace.ts` 的消费端
 *  按此判断「链是否饱和」。两处若各写各的数字，链一满就会静默漏报中间那些
 *  「根本没跑到 startBoot」的崩溃 —— 而「打开就闪退」恰恰最容易连续触发到饱和。 */
export const NAVS_MAX = 8;

export type BootMarkName = (typeof BOOT_MARKS)[keyof typeof BOOT_MARKS];

/** 一次启动的取证记录（手机端写入 localStorage，下次启动读回分类）。 */
export interface BootRecord {
  /** 本次启动的唯一 id（幂等键：上报去重用）。 */
  bootId: string;
  /** Date.now() 起点。 */
  startedAt: number;
  /** performance.now() 起点（≈ navigationStart）。 */
  t0: number;
  /** 构建时间戳（__BUILD_AT__），用于判断「闪退是否只在某个版本」。 */
  buildAt?: string;
  /** 启动时的 hash 路由。 */
  hash?: string;
  /** navigation timing type：navigate / reload / back_forward。 */
  navType?: string;
  /** >0 说明从 prerender/bfcache 恢复。 */
  activationStart?: number;
  /** 是否独立窗口（WebAPK standalone / iOS standalone）。 */
  mode?: 'standalone' | 'browser';
  /** 设备内存档位（`navigator.deviceMemory`，GB；0 = 不可得）。 */
  deviceMemory?: number;
  /** 存活心跳的**最后一个采样点**（`performance.now()` 偏移）。
   *  与 `lastMarkAt` 的区别：后者只在里程碑处更新，本字段由独立定时器每 N ms 更新一次 ——
   *  它能回答「进程在死前还活着多久、当时内存多少」，是判定「被系统杀」的关键证据。 */
  heartbeatAt?: number;
  /** 心跳采样到的**JS 堆峰值**（MB，`performance.memory.usedJSHeapSize`）。
   *  若死亡时刻堆接近设备上限，即可坐实「内存压力被回收」。 */
  heapPeakMb?: number;
  /** 心跳次数（采样点数）：与 `heartbeatAt` 一起判断「是平稳死亡还是突然断」。 */
  heartbeats?: number;
  /** 心跳**为何停止**：`unload` = 走过正常卸载（pagehide 非 persisted）；
   *  `bfcache` = 进 bfcache 被冻结（页面会被原样恢复，不算结束）；
   *  **缺失** = 从未走过 pagehide ⇒ 进程被直接终止（判定「被杀」的关键反证）。 */
  hbStopped?: 'unload' | 'bfcache';
  /** 里程碑名 → performance.now() 偏移。 */
  marks: Record<string, number>;
  /** 最后到达的里程碑名（信息量比布尔大，且能回答「死在哪个阶段」）。 */
  lastMark: string;
  /** 最后写盘存活的毫秒偏移 —— **分类的主证据**。 */
  lastMarkAt: number;
  /** 进入后台的时刻（区分「后台被回收」与「前台被杀」）。 */
  hiddenAt?: number;
  /** 是否到达过 auth_ok（曾可用）。 */
  reachedAuthOk?: boolean;
  /** 有界错误环形缓冲（最近 N 条）。 */
  errors?: BootErrorEntry[];
  /** 正常卸载（pagehide 跑到过）。缺失 = 异常终止。 */
  ended?: 'clean';
  endedAt?: number;
  /** 该记录来自导航链饱和时的合成（说明最近连续多次导航都没跑到 startBoot）。 */
  chainSaturated?: true;
  /** 已成功上报（去重：仅在收到 {ok:true} 后写入）。 */
  reported?: true;
}

/** 面包屑里记的一条错误（有界：message/stack 截断）。 */
export interface BootErrorEntry {
  at: number;
  scope: string;
  name?: string;
  message: string;
  stack?: string;
}

/** 分类结论。 */
export type BootOutcome =
  | 'first' // 首次启动，无上一条记录
  | 'clean' // 正常结束（含曾可用后划掉/后台回收）
  | 'crash' // 高置信闪退：新页面 + 存活极短
  | 'crash-suspect' // 中置信：WebAPK 可能复用了 browsing context
  | 'reload-crash' // 同窗口重载后崩（不是新页面）
  | 'backgrounded' // 切后台后被系统回收（正常行为，不报）
  | 'unknown'; // 无法判定（宁可标 unknown 也不误判）

export interface BootVerdict {
  outcome: BootOutcome;
  confidence: 'high' | 'mid' | 'low';
}

/** 分类输入：上一条记录 + 本次启动的导航事实。 */
export interface BootClassifyCtx {
  /** 本次启动时 sessionStorage 里残留的上一条 bootId（无 = 空）。 */
  sessionBootId: string | null;
  /** 本次导航类型（navigation timing）。 */
  navType: string;
  /** 本次启动与上次最后存活的墙钟间隙（ms）；上一条缺失时为 null。 */
  gapMs: number | null;
}

/** 「存活极短」阈值：正常连接 connect→auth 延迟实测 p50 61ms / p90 334ms，
 *  取 600ms 作为「没活过启动窗口」的判据（真机数据见 docs/logging.md）。 */
/** 已废弃：历史上用毫秒阈值判「存活极短」，现改为里程碑驱动（见 classifyPrevBoot）。
 *  保留仅为本文件注释可引用，不导出（避免死导出）。 */
const SHORT_LIVED_MS_DEPRECATED = 600;
void SHORT_LIVED_MS_DEPRECATED;

/** 后台回收判定的容差：hiddenAt 之后允许还有 ε 内的写盘（同帧的收尾 mark）。 */
const HIDDEN_EPSILON_MS = 50;

/**
 * 分类上一条启动记录。纯函数，无副作用、无 DOM 依赖 —— 单测穷举矩阵见
 * `bootTrace.test.ts`。
 *
 * 判定顺序（先短路、后细分；顺序本身是语义的一部分，勿重排）：
 *  1. 记录损坏（lastMarkAt 非有限数）→ unknown
 *  2. bfcache/prerender 恢复（activationStart > 0）→ unknown：不是一次新启动
 *  3. 正常卸载过（ended === 'clean'）→ clean：唯一确定性证据
 *  4. 曾可用（reachedAuthOk）但无卸载痕迹 → 进过后台=backgrounded；
 *     从未进后台=crash-suspect（「用几秒就没了」的真机形态）
 *  5. 死在页面 JS 之前（合成记录，lastMark==='boot0' 且 marks 空）→ 异常
 *  6. 从未**打算**连接（无 connectIntent）→ clean：挡住配对页假阳性
 *  7. 后台回收（lastMarkAt 落在 hiddenAt 附近）→ backgrounded
 *  8. 停在启动关键路径上（未到 ready）→ 异常，按 navType 细分
 *     crash / crash-suspect / reload-crash
 *  9. 到达 ready 后异常终止 → unknown（无法判定，不猜）
 */
export function classifyPrevBoot(prev: BootRecord | null, ctx: BootClassifyCtx): BootVerdict {
  if (!prev || typeof prev !== 'object') return { outcome: 'first', confidence: 'high' };

  // 记录写坏（缺关键字段）：不猜。
  if (typeof prev.lastMarkAt !== 'number' || !Number.isFinite(prev.lastMarkAt) || prev.lastMarkAt < 0) {
    return { outcome: 'unknown', confidence: 'low' };
  }

  // 1. bfcache/prerender 恢复不是一次「新启动」：`activationStart > 0` 说明本页面
  //    是从缓存恢复的，其「上一次运行」并未结束 —— 不该判异常（审核 M4）。
  //    **必须排在所有异常判据之前**：恢复记录往往带 reachedAuthOk，若让规则 3
  //    先跑会把它误判成 crash-suspect。
  if (typeof prev.activationStart === 'number' && prev.activationStart > 0) {
    return { outcome: 'unknown', confidence: 'low' };
  }

  // 2. 到过 ready（⇒ 必然到过 auth_ok）的页面是怎么结束的。
  //
  //    **`ended === 'clean'` 不能单独作为「正常」的证据**（2026-10-07 真机修正）。
  //    `endBoot()` 的前置只有「到达过 ready」，而真机认证成功只要 ~200ms —— 于是一个
  //    「打开、连上、3 秒后被拆掉」的页面同样带着 `ended='clean'`，被旧判据无条件当
  //    「用户自己关的」吞掉。实测：15:50 后 24 次连接里 9 次存活 <10s，而
  //    `mobile boot verdict` **一条都没有** —— 整类症状对取证完全不可见。
  //    （写这两个条件是冗余的：`ended='clean'` 蕴含 `ready`，而 `ready` 记在
  //    `auth_ok` 之后 ⇒ 蕴含 `reachedAuthOk`；并列写出来是为了标明两条写入路径。）
  //
  //    区分依据仍是 `hiddenAt`：pagehide 之前**先进入过后台**说明用户主动离开
  //    （切应用 / 锁屏 / 打开最近任务都会先触发 visibilitychange→hidden），之后被系统
  //    回收属正常；**从未进后台就 pagehide** = 页面在前台被拆掉（Activity 被结束 /
  //    渲染进程被回收前的通告）—— 用户视角正是「打开后自己关了」。
  //
  //    已知取舍：用户在**前台**直接按返回键结束 Activity（不经过 hidden）也会落进
  //    crash-suspect。verdict 带 `heartbeatAt` / `hbStopped`，可据此人工区分
  //    「刚起来就没」与「用了很久才没」。
  if (prev.reachedAuthOk === true || prev.ended === 'clean') {
    if (typeof prev.hiddenAt === 'number' && Number.isFinite(prev.hiddenAt)) {
      return { outcome: 'backgrounded', confidence: 'high' };
    }
    return { outcome: 'crash-suspect', confidence: 'mid' };
  }

  // 4. **死在页面 JS 执行之前**（模块加载/解析阶段）—— 由 boot0 内联探针合成的
  //    记录，marks 为空且 lastMark === 'boot0'。这是「打开就闪退」最极端也最隐蔽的
  //    形态：连 startBoot() 都没跑到，故必须靠 boot0 单独留痕（见 mobile 采集层）。
  //    必须在下面的「从未打算连接」判据**之前**判定 —— 后者会把 marks 为空一律
  //    当配对页判 clean，把这种崩溃又吞掉。
  if (prev.lastMark === 'boot0' && (!prev.marks || Object.keys(prev.marks).length === 0)) {
    if (ctx.navType === 'reload') return { outcome: 'reload-crash', confidence: 'mid' };
    if (ctx.sessionBootId) return { outcome: 'crash-suspect', confidence: 'mid' };
    return { outcome: 'crash', confidence: 'high' };
  }

  // 5. 从未**打算**连接（配对页从未配对）：到不了 auth_ok 是正常态，不是闪退。
  //    判据用 connect_intent 而非 ws_open —— 这是本设计最容易写错的一处：
  //    若用「无 ws_open 即 clean」，会把**死在 ws_open 之前**（最常见的闪退形态：
  //    页面起来了、准备连、但连接根本没建起来）一起吞掉，静默漏报。
  //    实测（2026-09-28）：3 条 SW 导航记录之后从未出现任何 client connected，
  //    正是这种形态，当时被误判成 clean、verdict 一条都上报不出来。
  if (!prev.marks || prev.marks[BOOT_MARKS.connectIntent] === undefined) {
    return { outcome: 'clean', confidence: 'mid' };
  }

  // 6. 后台被系统回收：`hiddenAt` 就是最后一次写盘（隐藏是最后一个动作），
  //    属正常行为不报。判据必须用「lastMarkAt 是否**落在 hiddenAt 附近**」，
  //    不能用 `<=` —— 那会把「隐藏前就死了」（lastMarkAt 远早于 hiddenAt）
  //    也吞成 backgrounded，把真闪退漏报成正常。
  if (
    typeof prev.hiddenAt === 'number' &&
    Number.isFinite(prev.hiddenAt) &&
    prev.lastMarkAt >= prev.hiddenAt - HIDDEN_EPSILON_MS &&
    prev.lastMarkAt <= prev.hiddenAt + HIDDEN_EPSILON_MS
  ) {
    return { outcome: 'backgrounded', confidence: 'high' };
  }

  // 5. 存活性判据 = **是否停在启动关键路径上**，不用毫秒阈值。
  //
  //    为什么改掉原来的 SHORT_LIVED_MS 阈值（2026-09-30 真机实测修正）：
  //    该阈值当初按「socket 存活时长」标定（正常 connect→auth p50 仅 61ms），
  //    但 `lastMarkAt` 是**从页面起点算**的 —— 它包含 1.35MB 入口 bundle 的解析
  //    与执行。真机实测「导航→建连」就要 2.2–7.5s，即**正常启动也会超过 600ms**；
  //    于是闪退记录的 lastMarkAt（数百 ms 到 2s）落进「存活够长」档被判 unknown，
  //    verdict 一条都上报不出来（实测当天 10 条 SW 导航取证、0 条 verdict）。
  //    刻度基准错了，放大阈值只是把边界挪个位置，仍会随 bundle 体积漂移。
  //
  //    正确判据：只要**停在启动关键路径上的任一里程碑**（还没走到 ready），
  //    就是「没活到可用」；再排除后台回收（上面的 hiddenAt 分支）即为异常。
  if (prev.marks && prev.marks[BOOT_MARKS.ready] !== undefined) {
    return { outcome: 'unknown', confidence: 'low' };
  }

  // 6. 停在关键路径上 = 启动窗口内被销毁。按导航事实细分。
  //    reload → 同窗口重载（不是「新页面」，但同样是一次异常终止）。
  if (ctx.navType === 'reload') return { outcome: 'reload-crash', confidence: 'mid' };
  //    sessionStorage 残留上一条 bootId → WebAPK 可能复用了 browsing context，
  //    无法区分「同窗口重建」与「新窗口」，降为中置信（宁可疑也不误判为确凿）。
  if (ctx.sessionBootId) return { outcome: 'crash-suspect', confidence: 'mid' };
  return { outcome: 'crash', confidence: 'high' };
}

/** 由存活/内存证据推导**死因假说**（诊断辅助，不参与崩溃分类）。
 *
 *  背景：真机已收窄到「HTML 到了、入口三件套全 200、boot0 探针跑了、
 *  但 startBoot() 从未执行，且零 JS 异常」。要区分两种机制：
 *   · `killed`：进程被系统直接终止（内存压力回收 / OOM kill）—— 无异常、无卸载
 *   · `unloaded`：页面走过正常卸载路径（用户划掉 / 导航离开）后未建连
 *   · `stalled`：页面还活着但迟迟没执行到 startBoot（解析卡住 / 主线程阻塞）
 *  判据只用已落盘的事实，宁可给 `unknown` 也不猜。
 */
export type BootDeathHypothesis = 'killed' | 'unloaded' | 'stalled' | 'unknown';

export function inferDeathHypothesis(rec: {
  heartbeatAt?: number;
  heartbeats?: number;
  heapPeakMb?: number;
  deviceMemory?: number;
  lastMarkAt?: number;
  lastMark?: string;
  hbStopped?: 'unload' | 'bfcache';
}): BootDeathHypothesis {
  const hbAt = typeof rec.heartbeatAt === 'number' ? rec.heartbeatAt : null;
  const n = typeof rec.heartbeats === 'number' ? rec.heartbeats : null;
  // 无心跳数据：探针没跑到或版本过旧 —— 不猜。
  if (hbAt === null || n === null || n <= 0) return 'unknown';

  // **最强判据**：心跳停了但**从未走过 pagehide** ⇒ 进程被直接终止。
  // 这是「被杀」的直接证据（比内存推断硬），优先于下面的启发式。
  if (rec.hbStopped === undefined) return 'killed';
  // 走过正常卸载（用户划掉 / 导航离开）却仍未建连：不是被杀，是卸载后没回来。
  if (rec.hbStopped === 'unload') return 'unloaded';
  // 进 bfcache 被冻结：页面会被恢复，不算结束 —— 无结论。
  if (rec.hbStopped === 'bfcache') return 'unknown';

  // 以下为无卸载标记时的内存/时长启发式（保留作为辅助）。
  const heap = typeof rec.heapPeakMb === 'number' ? rec.heapPeakMb : 0;
  const dev = typeof rec.deviceMemory === 'number' && rec.deviceMemory > 0 ? rec.deviceMemory * 1024 : 0;
  if (n < 3) {
    if (dev > 0 && heap >= dev * 0.6) return 'killed';
    return 'unknown';   // 极短心跳但内存不高：可能是别的原因，不猜
  }
  // 心跳持续较久（>= 3 拍）但从未推进里程碑：主线程被长时间占用（解析/执行卡住）。
  const markAt = typeof rec.lastMarkAt === 'number' ? rec.lastMarkAt : 0;
  if (hbAt > markAt + 1000) return 'stalled';
  return 'unknown';
}

/** 需要上报（值得占流量）的结论：只报真异常，`clean`/`first`/`backgrounded` 不报。
 *  流量自保是硬约束 —— 观测链路绝不能变成新的流量源（契约 224）。 */
export function shouldReportVerdict(outcome: BootOutcome): boolean {
  return outcome === 'crash' || outcome === 'crash-suspect' || outcome === 'reload-crash';
}

/** 记录瘦身：localStorage 写失败（配额满 / 隐私模式）时的降级形态 ——
 *  只保**分类必需的字段**（lastMarkAt 是主证据，绝不能丢）。 */
export function slimBootRecord(rec: BootRecord): BootRecord {
  return {
    bootId: rec.bootId,
    startedAt: rec.startedAt,
    t0: rec.t0,
    // 降级也要保住「是否打算连接」这个判据（否则真闪退会被降级成 clean 静默漏报）。
    marks: rec.marks?.[BOOT_MARKS.connectIntent] !== undefined
      ? { [BOOT_MARKS.connectIntent]: rec.marks[BOOT_MARKS.connectIntent]! }
      : {},
    lastMark: rec.lastMark,
    lastMarkAt: rec.lastMarkAt,
    // activationStart 是**分类输入**（>0 ⇒ bfcache/prerender 恢复 ⇒ unknown），
    // 丢掉它会让降级记录与原件不同判（审核 S2）。navType 不在瘦身白名单里 ——
    // 分类读的是 `ctx.navType`，`prev.navType` 只进上报载荷，配额紧张时可以不保。
    ...(typeof rec.activationStart === 'number' ? { activationStart: rec.activationStart } : {}),
    ...(rec.reachedAuthOk ? { reachedAuthOk: true as const } : {}),
    ...(rec.ended ? { ended: 'clean' as const } : {}),
    ...(typeof rec.hiddenAt === 'number' ? { hiddenAt: rec.hiddenAt } : {}),
    // 存活/内存证据也必须跟着降级走：它们是 verdict 里**唯一**能回答「谁拆掉了页面」的
    // 字段（见 mobile/src/log/bootTrace.ts 的心跳镜像）。丢掉后记录还在、结论却读不出来，
    // 与「降级不得改变语义」相悖。五者合计约 60 字符，相对 RECORD_MAX_CHARS 微不足道。
    ...(typeof rec.heartbeatAt === 'number' ? { heartbeatAt: rec.heartbeatAt } : {}),
    ...(typeof rec.heartbeats === 'number' ? { heartbeats: rec.heartbeats } : {}),
    ...(typeof rec.heapPeakMb === 'number' ? { heapPeakMb: rec.heapPeakMb } : {}),
    ...(typeof rec.deviceMemory === 'number' ? { deviceMemory: rec.deviceMemory } : {}),
    ...(rec.hbStopped ? { hbStopped: rec.hbStopped } : {}),
  };
}

/** 序列化为上报载荷（有界：只带摘要，不带正文；与桌面日志的 data 摘要口径一致）。 */
export function formatBootVerdict(prev: BootRecord, verdict: BootVerdict): Record<string, unknown> {
  return {
    bootId: prev.bootId,
    outcome: verdict.outcome,
    confidence: verdict.confidence,
    // 里程碑序列：直接回答「死在哪个阶段」（比布尔量信息量大、体积更小）。
    lastMark: prev.lastMark,
    lastMarkAt: prev.lastMarkAt,
    navType: prev.navType,
    mode: prev.mode,
    buildAt: prev.buildAt,
    hash: prev.hash,
    startedAt: prev.startedAt,
    endedAt: prev.endedAt,
    reachedAuthOk: prev.reachedAuthOk === true,
    // ── 存活/内存证据（判定「被系统杀」vs「正常卸载」）──────────────────
    // heartbeatAt：独立定时器最后采到的存活偏移。与 lastMarkAt 不同 —— 后者只在
    // 里程碑更新，前者每 250ms 刷新，故能给出「死前还活了多久」的精确读数。
    // heapPeakMb：JS 堆峰值。若逼近设备上限即可坐实内存压力回收。
    // heartbeats：采样点数（与 heartbeatAt/250 对照可判「平稳死亡」还是「突然断」）。
    deviceMemory: prev.deviceMemory ?? null,
    heartbeatAt: prev.heartbeatAt ?? null,
    heartbeats: prev.heartbeats ?? null,
    heapPeakMb: prev.heapPeakMb ?? null,
    // hbStopped：心跳为何停止。缺失 = 从未走过 pagehide ⇒ 进程被直接终止。
    hbStopped: prev.hbStopped ?? null,
    // 错误摘要（已是有界环形缓冲）：只带 name/message 前若干字符。
    errors: (prev.errors ?? []).slice(0, 3).map((e) => ({
      scope: e.scope,
      name: e.name,
      message: e.message.slice(0, 200),
    })),
  };
}
