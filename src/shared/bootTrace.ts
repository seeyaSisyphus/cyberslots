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
export const SHORT_LIVED_MS = 600;

/** 后台回收判定的容差：hiddenAt 之后允许还有 ε 内的写盘（同帧的收尾 mark）。 */
const HIDDEN_EPSILON_MS = 50;

/**
 * 分类上一条启动记录。纯函数，无副作用、无 DOM 依赖 —— 单测穷举矩阵见
 * `bootTrace.test.ts`。
 *
 * 判定顺序（先短路、后细分；顺序本身是语义的一部分，勿重排）：
 *  1. 无上一条 → first
 *  2. 正常卸载过 → clean
 *  3. 曾可用（到达 auth_ok）→ clean：用户划掉/后台回收都归此，不该报异常
 *  4. 从未发起过连接（无 ws_open）→ clean：挡住**配对页**假阳性
 *     （未配对用户永远到不了 auth_ok，否则每次打开都被误报）
 *  5. 存活够长 → unknown（无法判定，不猜）
 *  6. 后台回收（hiddenAt 之后才停）→ backgrounded（正常行为，不报）
 *  7. 存活极短：按 navType 细分 crash / crash-suspect / reload-crash
 */
export function classifyPrevBoot(prev: BootRecord | null, ctx: BootClassifyCtx): BootVerdict {
  if (!prev || typeof prev !== 'object') return { outcome: 'first', confidence: 'high' };

  // 记录写坏（缺关键字段）：不猜。
  if (typeof prev.lastMarkAt !== 'number' || !Number.isFinite(prev.lastMarkAt) || prev.lastMarkAt < 0) {
    return { outcome: 'unknown', confidence: 'low' };
  }

  // 2. 正常卸载。
  if (prev.ended === 'clean') return { outcome: 'clean', confidence: 'high' };

  // 3. 曾可用（到达 auth_ok）：划掉 / 后台回收 / 后续导航都归此。
  if (prev.reachedAuthOk === true) return { outcome: 'clean', confidence: 'high' };

  // 4. 从未**打算**连接（配对页从未配对）：到不了 auth_ok 是正常态，不是闪退。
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

  // 5. 存活够长：没有 hidden 标记但活过了启动窗口 —— 无法判定，不猜。
  if (prev.lastMarkAt >= SHORT_LIVED_MS) return { outcome: 'unknown', confidence: 'low' };

  // 7. 存活极短 = 启动窗口内被销毁。按导航事实细分。
  //    reload → 同窗口重载（不是「新页面」，但同样是一次异常终止）。
  if (ctx.navType === 'reload') return { outcome: 'reload-crash', confidence: 'mid' };
  //    sessionStorage 残留上一条 bootId → WebAPK 可能复用了 browsing context，
  //    无法区分「同窗口重建」与「新窗口」，降为中置信（宁可疑也不误判为确凿）。
  if (ctx.sessionBootId) return { outcome: 'crash-suspect', confidence: 'mid' };
  return { outcome: 'crash', confidence: 'high' };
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
    ...(rec.reachedAuthOk ? { reachedAuthOk: true as const } : {}),
    ...(rec.ended ? { ended: 'clean' as const } : {}),
    ...(typeof rec.hiddenAt === 'number' ? { hiddenAt: rec.hiddenAt } : {}),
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
    // 错误摘要（已是有界环形缓冲）：只带 name/message 前若干字符。
    errors: (prev.errors ?? []).slice(0, 3).map((e) => ({
      scope: e.scope,
      name: e.name,
      message: e.message.slice(0, 200),
    })),
  };
}
