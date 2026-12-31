/**
 * remoteRpc — 手机端**只读分页 helper** 宿主（自适应页大小 + 历史前插/尾部拉取）。
 *
 * 定稿边界（契约 202/204/75）：
 *  - 这里**不是**通用 RPC 门面。各调用点的失败语义是异质的（C24 队列 ack、C75
 *    null 保真、-32601 双次回退、4004 自愈、15s/120s/180s 超时表），统一包装必然
 *    吞错，故只下沉这一族「只读、无 store 写入、无副作用」的分页函数。
 *  - `client` 一律由首参注入，函数体内每次动态 `client.call`：**禁止**模块级
 *    import client 单例、禁止 bind/缓存、禁止新建第二个 RpcClient ——
 *    `vi.mock('../rpc/client')` 的拦截面与 `adaptivePage.test` 都依赖调用时取实例。
 *  - `pageLimitBySession` 随函数整体搬移，全仓唯一定义；remoteStore 只做薄包装
 *    re-export，公开签名与导出名逐字不变。
 */

import type { RemoteMessage, RemoteRaceRole, RemoteStreamSnapshot, SessionRuntimeView } from '../rpc/protocol';
import { estimateRemotePayloadBytes } from '@shared/remoteMessageRefresh';
import { RpcError, type RpcClient } from '../rpc/client';

// ------------------------------------------------------------- 自适应页大小
//
// 口径：「性能」与「内容」分开处理 —— 单页体量受控，但一条消息都不少（分页照旧
// 一直翻到底，只是体量大的会话每页更小、往返还多几次）。实测最坏会话的 500 条页
// 帧体量 15.74 MiB（未压缩，中继上限 32 MiB），手机 JSON.parse 这个量级的峰值
// 内存在中低端安卓有 OOM 风险，故按已解析 items 的轻量估算把下一页 limit 收敛到
// 目标体量附近。绝不截断内容，也不因体量丢页。
//
// 两条路径都要护住（本机 341 个真实会话实测，估算口径见 estimateItemsBytes）：
//  - **热路径**（有账本）：按上一页实测体量收敛，页大小可低到 1 条（旧实现的硬地板
//    50 会让「单条 1M 字符」的会话每页仍达 ~100MB 估算）；
//  - **冷启动首拉**（账本为空）：账本是进程级 LRU，每次冷启动首访都是空账本，
//    照 desired 满页拉就是每次启动吃一次重页（实测最坏尾部 500 条窗口 ≈ 25.4MiB）。
//    首拉一律用 COLD_START_PAGE_LIMIT 的保守页起步，再由它的实测体量接管。

/** 单页目标体量（估算字节，口径见 estimateItemsBytes 头注）。超过即按比例缩小下一页。 */
export const PAGE_BYTES_TARGET = 4 * 1024 * 1024;
/** 页大小**绝对**下限：分页循环每页必须前进 ≥1 条（0 条会原地打转）。
 *  这是唯一硬地板；体量驱动收缩时的地板由**单条体量**推导（见 nextPageLimit），可到 1。 */
export const PAGE_LIMIT_ABS_MIN = 1;
/** 冷启动（本会话还没有账本）时的**保守首拉**页大小。
 *  首拉没有体量证据，若照 desired（刷新窗 140 / 整段 500）满页拉，就会在最坏会话上
 *  吃一次重页 —— 本机 341 个真实会话实测最坏「尾部 500 条窗口」≈ 25.4MiB 估算、
 *  「尾部 140 条」≈ 4.72MiB，且都发生在冷启动这条路径上。50 条是实测能守住目标体量的
 *  最大候选页尺寸：最坏「尾部 50 条窗口」≈ 2.37MiB（0.59× 目标），无一会话超目标。
 *  之后由这一页的实测体量接管（nextPageLimit 的翻倍长回），不是永久降级。 */
export const COLD_START_PAGE_LIMIT = 50;
/** 页大小上限（与服务端 clamp 同值）。 */
export const PAGE_LIMIT_MAX = 500;
/** 未超目标时的放大倍率，以及放大前要求的安全余量：按倍率放大后仍须低于目标的
 *  这个比例才敢放 —— 否则会在目标上下反复横跳（放大→超→缩→放大）。 */
const PAGE_GROWTH_FACTOR = 2;
const PAGE_GROWTH_HEADROOM = 0.8;

/**
 * 轻量体量估算：只遍历**已解析**对象、累加字符串长度 ×2，不做 stringify ——
 * 那要为 MB 级对象再复制一份字符串，正是要避免的峰值。字符串 length 是 O(1) 读取，
 * 故成本只与对象图节点数相关（实测 500 条整页 ≈ 9 万节点，毫秒级）。
 *
 * 口径（务必分清）：这里量的是**解析后 JS 字符串的内存占用**，不是线网字节数：
 *  - 纯 ASCII 字符串在 V8 里按 latin1 存（1 字节/码元），这里按 2 字节/码元计，
 *    故对 ASCII 约 **2× 保守**；
 *  - CJK 等 BMP 字符 2 字节/码元，恰好等于内存占用；但同样内容走线网 UTF-8 是
 *    3 字节/码元 → 相对线网（未压缩）约 **1.5× 低估**；
 *  - 对象头、键名（kind/id/turnId…）、转义符都不计 → 相对线网 JSON 再低一截。
 *  本波头注里对标的「15.74MiB 中继帧」是**线网上未压缩的 JSON 字节**（含键名与转义），
 *  与本估算不是同一口径：实测本机 341 个会话，估算总量 / 落盘 JSON 体积 ≈ 1.6~1.9×
 *  （估算整体略大于落盘体积）。它只用来做**页大小的相对收敛**，不能当线网字节数读。
 *
 * 超预算（节点数/深度）时返回 **Infinity**：低估会让账本学出更大的页，是危险方向；
 * 估不动就按「该页无限重」处理 —— 下一页收到最小页大小，宁可多几次往返，也不冒低估。
 */
export function estimateItemsBytes(items: readonly unknown[]): number {
  return estimateRemotePayloadBytes(items);
}

/**
 * 由上一页的 limit 与实测体量推算下一页 limit：
 *  - 超目标 → 按 target/bytes 比例缩小（不设阻尼，尽快脱离危险区）。该比例值恒等于
 *    「按单条体量推导的地板」＝ floor(target ÷ 单条平均体量)，所以页大小**可以小到 1**：
 *    旧实现把结果硬夹在 ≥ 50，遇到「一条 1M 字符（≈2MB 估算）」的正文时算出 2 却被
 *    夹成 50 → 一页仍 ≈100MB 估算，按体量收敛直接被击穿。宁可往返多几次，不丢内容。
 *    实测体量为 Infinity（估算超预算）时同样收敛到最小页。
 *  - 未超 → 仅当「倍率放大后仍在安全余量内」才翻倍长回去，否则维持（避免横跳）；
 *  - 一律 ≤ PAGE_LIMIT_MAX 且 ≥ PAGE_LIMIT_ABS_MIN（永不为 0）。
 *  残留风险（已知、实测有界）：页大小只按**上一页**密度外推，若下一页落进明显更密的
 *  区域仍会超（本机 341 个真实会话最坏 ≈4.1× 目标）。要压到严格一倍以内需要按 offset
 *  分桶记密度，超出本波范围。
 */
export function nextPageLimit(prevLimit: number, prevBytes: number): number {
  // 输入只做有效值清理（≥1、≤上限）：账本里学到的 2 条页必须原样保留，
  // 若在这里套名义地板，页大小会被顶回 50，等于自适应失效。
  const prev = clampPageLimit(prevLimit, PAGE_LIMIT_ABS_MIN);
  if (!(prevBytes > 0)) return prev;
  if (prevBytes > PAGE_BYTES_TARGET) {
    return clampPageLimit(Math.floor(prev * (PAGE_BYTES_TARGET / prevBytes)), perItemFloor(prev, prevBytes));
  }
  const scaled =
    prevBytes * PAGE_GROWTH_FACTOR <= PAGE_BYTES_TARGET * PAGE_GROWTH_HEADROOM
      ? prev * PAGE_GROWTH_FACTOR
      : prev;
  return clampPageLimit(scaled, PAGE_LIMIT_ABS_MIN);
}

/** 体量驱动收缩时的地板：目标体量 ÷ 本页实测**单条平均**体量 = 一页最多放几条才不超
 *  目标（允许低到 PAGE_LIMIT_ABS_MIN）。它与上面的比例值同源，显式写出来是为了让
 *  「地板按单条体量推导」这条口径在代码里可读，并在数值退化（0 / NaN / Infinity）时兜底。 */
function perItemFloor(prevLimit: number, prevBytes: number): number {
  const perItem = prevBytes / Math.max(PAGE_LIMIT_ABS_MIN, prevLimit);
  if (!Number.isFinite(perItem) || perItem <= 0) return PAGE_LIMIT_ABS_MIN;
  return Math.max(PAGE_LIMIT_ABS_MIN, Math.min(PAGE_LIMIT_MAX, Math.floor(PAGE_BYTES_TARGET / perItem)));
}

function clampPageLimit(n: number, floor: number = PAGE_LIMIT_ABS_MIN): number {
  if (!Number.isFinite(n)) return PAGE_LIMIT_MAX;
  const min = Math.max(PAGE_LIMIT_ABS_MIN, Math.min(PAGE_LIMIT_MAX, floor));
  return Math.max(min, Math.min(PAGE_LIMIT_MAX, Math.floor(n)));
}

/** 会话级页大小账本（LRU 上限 50，与滚动位置缓存同量级；只存 number）。 */
const PAGE_LIMIT_CACHE_MAX = 50;
const pageLimitBySession = new Map<string, number>();

/** 清空页大小账本（单测隔离用：同一 sessionId 跨用例会继承上一例学到的页大小，
 *  让「几页拉齐」这类前提随用例顺序漂移）。 */
export function resetAdaptivePageLimitForTest(): void {
  pageLimitBySession.clear();
}

/** 取本会话当前的自适应页大小：desired 是本次调用的语义上限（刷新窗 / 前插块 /
 *  整段加载各自不同），学习值只在其之下收敛。
 *  **账本为空（冷启动首访）时以 COLD_START_PAGE_LIMIT 为上限**：首拉没有体量证据，
 *  满页拉就是在最坏会话上吃一次重页（本机实测最坏尾部 500 条窗口 ≈ 25.4MiB），
 *  先拉保守的一页、由这一页的实测体量决定后续页大小。 */
export function adaptivePageLimit(sessionId: string, desired: number): number {
  const want = Math.max(PAGE_LIMIT_ABS_MIN, Math.floor(desired));
  const learned = pageLimitBySession.get(sessionId);
  const cap = learned == null ? COLD_START_PAGE_LIMIT : learned;
  return Math.max(PAGE_LIMIT_ABS_MIN, Math.min(PAGE_LIMIT_MAX, want, cap));
}

/** 记录一页实测体量并更新本会话的页大小账本；返回估算体量（供测试与体量报告）。
 *  这一句同时是**冷启动的出口**：首拉（保守页）跑完后账本就有了值，
 *  后续页大小由实测体量接管（nextPageLimit 的翻倍长回）。 */
export function learnPageBytes(sessionId: string, limitUsed: number, items: readonly unknown[]): number {
  const bytes = estimateItemsBytes(items);
  const next = nextPageLimit(limitUsed, bytes);
  pageLimitBySession.delete(sessionId); // 重插以刷新 LRU
  pageLimitBySession.set(sessionId, next);
  if (pageLimitBySession.size > PAGE_LIMIT_CACHE_MAX) {
    pageLimitBySession.delete(pageLimitBySession.keys().next().value!);
  }
  return bytes;
}

/**
 * 整段加载 / 历史前插共用的分页循环：从 missingStart 起按**自适应页大小**向前
 * 拉齐 [0, missingStart)，返回 oldest → newest 的完整前缀。
 *  - 页大小上限 pageCap（整段加载 = FULL_LOAD_PAGE）：体量大则每页更小，冷启动首拉
 *    则按 COLD_START_PAGE_LIMIT 保守起步 —— 往返次数变多，但一条不少，且
 *    「全部到齐才上屏」的语义不变（只是多几次往返）；
 *  - 任一页 total 与会话当前 total 不符（流式落盘 / undo）或返回空页 → 放弃本次快照
 *    返回 null，交给调用方按既有语义收口（尾部刷新的缺口回填会补上）；
 *  - shouldAbort 在每页前后各查一次（会话切换 / 卸载时立刻停手）。
 */
/** 服务端 `session.getMessages` 的 limit 上限：**超出是 invalid_params 报错，不是 clamp**
 *  （见 rpcHandler 的 sessionGetMessages），所以「多取一条做锚点」必须自己守住 500。 */
const GET_MESSAGES_LIMIT_MAX = 500;

/** 带锚点校验的单页上限：锚点那条必须与页数据在**同一次**请求里取回（位置固定在
 *  `start + count`，分两次取会让锚点位置对不上），所以有锚点时单页给锚点留一条余量。
 *  凡是要走锚点校验的取数点，都必须用这个上限压自己的页长。 */
export const OLDER_PAGE_MAX_WITH_ANCHOR = GET_MESSAGES_LIMIT_MAX - 1;

/** 取「紧邻已知窗口上方的一页」，并用**锚点**校验它没有被前插顶偏。
 *
 *  为什么必须校验：`getMessages` 的 offset 从数组头算，只有**尾部追加**才不移位。
 *  而 `messageFold` 在活跃回合里会把迟到正文 `splice` 到未应答提问卡之前、把计划卡
 *  重挂到尾部 —— 那些路径让更早的下标整体右移，**同时 total 变大**，所以「只看 total
 *  单调（甚至只看变小）」会静默接受一批错位数据。旧口径 `total !== snap.total` 恰好
 *  能挡住它们，不能因为要治重试风暴就把这层保护一起丢掉。
 *
 *  锚点法**不增加往返**：本页多取一条，那一条必须恰好是紧随本页之后的已知消息。
 *
 *  @param client 由调用方注入的 RpcClient（每次动态调用，禁止模块级捕获）
 *  @param start 本页起始全局下标
 *  @param count 本页条数
 *  @param anchorId 紧随本页之后那条消息的 id（= 全局面下标 `start + count`）；传
 *         undefined 表示调用方没有已知锚点（整段加载的首拉），此时退回严格口径
 *         「服务端 total 必须等于 expectTotal」——更保守但安全。
 *  @param expectTotal 严格口径下要求的服务端 total。
 */
export interface OlderPageFetchResult {
  items: RemoteMessage[];
  total: number;
  /** 服务端通过 beforeId 定位到的真实起始全局下标（用于自愈流式重排/压缩后的下标漂移）。 */
  start?: number;
  /** 锚点消息已在服务端不存在（如被上下文压缩或回退裁剪），需重拉尾窗对账。 */
  anchorMissing?: true;
}

type RawMessagesSlice = {
  total: number;
  start?: number;
  anchorMissing?: boolean;
  items: RemoteMessage[];
};

async function fetchOlderPageWith(
  fetchPage: (offset: number, limit: number, beforeId?: string) => Promise<RawMessagesSlice>,
  start: number,
  count: number,
  anchorId: string | undefined,
  expectTotal: number,
): Promise<OlderPageFetchResult | null> {
  if (count < 1) return null;
  // 锚点位置固定在 start + count，所以有锚点时 count 必须 ≤ OLDER_PAGE_MAX_WITH_ANCHOR。
  // 调用方漏压就**显式拒绝**（返回 null，宁可见的失败）——**不要**静默退回严格口径：
  // 那条口径在活跃回合里 total 每条消息都变，会退化成「恒失败 + 900ms 空转」，
  // 正是本次修复要消灭的形态，而且不报错、只在长会话里表现为「加载更早消息」永不成功。
  if (anchorId !== undefined) {
    if (count > OLDER_PAGE_MAX_WITH_ANCHOR) return null;
    const r = await fetchPage(start, count + 1, anchorId); // 多取的最后一条就是锚点
    const total = typeof r?.total === 'number' ? r.total : expectTotal;
    if (r?.anchorMissing) {
      return { items: [], total, anchorMissing: true };
    }
    const items = Array.isArray(r?.items) ? r.items : [];
    if (typeof r?.start === 'number') {
      if (items.length < 1 || items[items.length - 1]!.id !== anchorId) return null;
      return { items: items.slice(0, -1), total, start: r.start };
    }
    if (items.length < count + 1 || items[count]!.id !== anchorId) return null;
    return { items: items.slice(0, count), total };
  }
  // 无锚点（整段加载首拉）：严格口径 —— 只有 total 未变才认这批（含 undo 截断）。
  const page = Math.min(count, GET_MESSAGES_LIMIT_MAX);
  const r = await fetchPage(start, page);
  const items = Array.isArray(r?.items) ? r.items : [];
  if (items.length < page || r?.total !== expectTotal) return null;
  return { items, total: r.total };
}

export async function fetchOlderPage(
  client: RpcClient,
  sessionId: string,
  start: number,
  count: number,
  anchorId: string | undefined,
  expectTotal: number,
): Promise<OlderPageFetchResult | null> {
  return fetchOlderPageWith(
    (offset, limit, beforeId) =>
      client.call<RawMessagesSlice>(
        'session.getMessages',
        { sessionId, offset, limit, ...(beforeId !== undefined ? { beforeId } : {}) },
        30_000,
      ),
    start,
    count,
    anchorId,
    expectTotal,
  );
}

/** 赛马单角色泳道向上翻页（复用同一锚点校验口径）。 */
export async function fetchOlderRacePage(
  client: RpcClient,
  raceId: string,
  role: RemoteRaceRole,
  start: number,
  count: number,
  anchorId: string | undefined,
  expectTotal: number,
): Promise<{ items: RemoteMessage[]; total: number } | null> {
  return fetchOlderPageWith(
    (offset, limit) => client.call<{ total: number; items: RemoteMessage[] }>('race.messages', { raceId, role, offset, limit }, 30_000),
    start,
    count,
    anchorId,
    expectTotal,
  );
}

export interface TailRefreshOptions {
  refreshIds?: readonly string[];
  refreshSettledOnly?: boolean;
}

export interface LoadTailWindowOptions extends TailRefreshOptions {
  adaptive?: boolean;
  /** 溢出拆批续拉轮次只取 `refreshed`，跳过 `learnPageBytes` 避免 1 条尾窗污染自适应页账本。 */
  skipLearn?: boolean;
}

export interface TailWindowResult {
  total: number;
  items: RemoteMessage[];
  sessionId?: string;
  cwd?: string;
  refreshed?: RemoteMessage[];
  remainingRefreshIds?: string[];
  stream?: RemoteStreamSnapshot;
  thinking?: RemoteStreamSnapshot;
}

function attachRefreshParams(
  params: Record<string, unknown>,
  opts?: TailRefreshOptions,
): Record<string, unknown> {
  if (!opts?.refreshIds?.length) return params;
  return {
    ...params,
    refreshIds: opts.refreshIds,
    ...(opts.refreshSettledOnly ? { refreshSettledOnly: true } : {}),
  };
}

function normalizeTailWindowResult(res: Partial<TailWindowResult> | undefined): TailWindowResult {
  const items = Array.isArray(res?.items) ? res.items : [];
  const total = typeof res?.total === 'number' ? res.total : items.length;
  return {
    total,
    items,
    ...(typeof res?.sessionId === 'string' && res.sessionId ? { sessionId: res.sessionId } : {}),
    ...(typeof res?.cwd === 'string' && res.cwd ? { cwd: res.cwd } : {}),
    ...(Array.isArray(res?.refreshed) ? { refreshed: res.refreshed } : {}),
    ...(Array.isArray(res?.remainingRefreshIds) && res.remainingRefreshIds.length > 0
      ? { remainingRefreshIds: res.remainingRefreshIds }
      : {}),
    ...(res?.stream ? { stream: res.stream } : {}),
    ...(res?.thinking ? { thinking: res.thinking } : {}),
  };
}

/** 赛马单角色泳道尾部窗口拉取：保持 tail: true + limit（默认 120），并支持可选窗外 `refreshIds` 定向刷新。 */
export async function loadRaceTailWindow(
  client: RpcClient,
  raceId: string,
  role: RemoteRaceRole,
  limit: number = 120,
  opts?: TailRefreshOptions,
): Promise<TailWindowResult> {
  const used = Math.max(1, Math.min(GET_MESSAGES_LIMIT_MAX, Math.floor(limit)));
  const res = await client.call<TailWindowResult>(
    'race.messages',
    attachRefreshParams({ raceId, role, limit: used, tail: true }, opts),
    30_000,
  );
  return normalizeTailWindowResult(res);
}

/**
 * 窗外定向刷新溢出拆批续拉器（会话与赛马泳道共用）：
 * 当服务端因 2 MiB 帧预算返回 `remainingRefreshIds` 时串行续拉剩余批次，
 * 强守前向推进不变量（每轮剩余长度必须严格递减）与最大轮次上限，遇中断或瞬时错静默收手。
 */
export async function drainRemainingRefreshIds(params: {
  initialRemaining: readonly string[];
  fetchBatch: (
    ids: readonly string[],
  ) => Promise<Pick<TailWindowResult, 'refreshed' | 'remainingRefreshIds'> | null | undefined>;
  onBatch: (refreshed: RemoteMessage[], handledIds: readonly string[]) => Promise<void> | void;
  shouldAbort: () => boolean;
  maxRounds?: number;
}): Promise<boolean> {
  const maxRounds = params.maxRounds ?? 6;
  let pending = [...params.initialRemaining];
  for (let round = 0; round < maxRounds && pending.length > 0; round += 1) {
    if (params.shouldAbort()) return false;
    let res: Pick<TailWindowResult, 'refreshed' | 'remainingRefreshIds'> | null | undefined;
    try {
      res = await params.fetchBatch(pending);
    } catch {
      return false;
    }
    if (params.shouldAbort() || !res) return false;
    const nextPending = Array.isArray(res.remainingRefreshIds) ? res.remainingRefreshIds : [];
    const nextSet = new Set(nextPending);
    const handledIds =
      res.refreshed !== undefined ? pending.filter((id) => !nextSet.has(id)) : [];
    if (res.refreshed?.length || handledIds.length > 0) {
      await params.onBatch(res.refreshed ?? [], handledIds);
    }
    if (params.shouldAbort()) return false;
    if (nextPending.length === 0) return true;
    if (nextPending.length >= pending.length) return false;
    pending = nextPending;
  }
  return pending.length === 0;
}

export async function fetchOlderRange(
  client: RpcClient,
  sessionId: string,
  missingStart: number,
  expectedTotal: number,
  pageCap: number,
  shouldAbort?: () => boolean,
  anchorId?: string,
): Promise<{ items: RemoteMessage[]; requests: number; total?: number; start?: number } | null> {
  const prefix: RemoteMessage[] = [];
  let cursor = Math.max(0, Math.floor(missingStart));
  // 锚点沿页链传递：本页首条 = 上一页（更晚那段）的锚点。
  let anchor = anchorId;
  let requests = 0;
  let latestTotal: number | undefined;
  let resolvedStart: number | undefined;
  while (cursor > 0) {
    if (shouldAbort?.()) return null;
    // 单页上限按「有锚点」压（见 OLDER_PAGE_MAX_WITH_ANCHOR）：锚点要占同一请求里的
    // 一个位置，且它在请求里的下标必须恰好等于 count，所以页长不能自己撑到 500。
    const cap = Math.min(adaptivePageLimit(sessionId, pageCap), OLDER_PAGE_MAX_WITH_ANCHOR);
    const offset = Math.max(0, cursor - cap);
    const count = cursor - offset;
    const page = await fetchOlderPage(client, sessionId, offset, count, anchor, expectedTotal);
    if (shouldAbort?.()) return null;
    requests += 1;
    if (!page || page.anchorMissing) return null; // 短页 / 锚点失配 / 锚点已被压缩移除
    if (typeof page.total === 'number') latestTotal = page.total;
    if (page.items.length === 0) {
      if (page.start === 0) {
        resolvedStart = 0;
        break;
      }
      return null;
    }
    // 按**实际返回条数**记账（不是请求数）：空页不记账（无从谈密度）。
    learnPageBytes(sessionId, page.items.length, page.items);
    prefix.splice(0, 0, ...page.items);
    anchor = page.items[0]!.id;
    cursor = typeof page.start === 'number' ? page.start : cursor - page.items.length;
    if (typeof page.start === 'number') resolvedStart = page.start;
  }
  return {
    items: prefix,
    requests,
    ...(latestTotal !== undefined ? { total: latestTotal } : {}),
    ...(resolvedStart !== undefined ? { start: resolvedStart } : {}),
  };
}

// ------------------------------------------------------------- 页面级 RPC 辅助

/** 尾部消息拉取：一次拉尾部 ≤400 条（服务端 clamp 500；total 更小则全量，
 *  绝大多数会话初次即拉全，无需翻页）。 */
export async function loadTail(
  client: RpcClient,
  sessionId: string,
): Promise<{ total: number; items: RemoteMessage[] }> {
  const TAIL = 400;
  const head = await client.call<{ total: number; items: RemoteMessage[] }>('session.getMessages', { sessionId, offset: 0, limit: 1 }, 30_000);
  const total = head.total;
  if (total <= 0) return { total: 0, items: [] };
  const tailCount = Math.min(TAIL, total);
  const tail = await client.call<{ total: number; items: RemoteMessage[] }>(
    'session.getMessages',
    { sessionId, offset: total - tailCount, limit: tailCount },
    30_000,
  );
  return { total, items: tail.items };
}

/** 尾部窗口拉取（渐进式首屏 / 刷新尾部共用）：新桌面用 session.getMessagesTail
 *  一次往返返回 total + 尾部；旧桌面（-32601）回退到两次 getMessages 拼装。
 *  limit 会被服务端 clamp 到 1..500。
 *  `adaptive` 开启时：本会话若已学到「一页多少条才不超目标体量」，本次 limit 会在
 *  其之下收敛，并按本页实测体量更新账本；**账本为空（冷启动首访）时首拉用保守页
 *  COLD_START_PAGE_LIMIT 起步**，不吃满页重页。首屏的 80 条（本来就小、求快）
 *  刻意不开（默认关），只在刷新窗 / 整段加载这类大页路径上开 —— 实测最坏尾部 80 条
 *  窗口 ≈3.09MiB（< 4MiB 目标），它是这里唯一不设防的路径，取舍见 SessionPage。 */
export async function loadTailWindow(
  client: RpcClient,
  sessionId: string,
  limit: number,
  opts: LoadTailWindowOptions = {},
): Promise<TailWindowResult> {
  const adaptive = opts.adaptive === true;
  const used = adaptive ? adaptivePageLimit(sessionId, limit) : Math.max(1, Math.min(500, Math.floor(limit)));
  try {
    const res = await client.call<TailWindowResult>(
      'session.getMessagesTail',
      attachRefreshParams({ sessionId, limit: used }, opts),
      30_000,
    );
    const normalized = normalizeTailWindowResult(res);
    // learnPageBytes 只度量尾窗 items（绝不计入 res.refreshed），skipLearn 时完全跳过。
    if (adaptive && !opts.skipLearn) {
      learnPageBytes(sessionId, normalized.items.length > 0 ? normalized.items.length : used, normalized.items);
    }
    return normalized;
  } catch (err) {
    if (!(err instanceof RpcError) || err.code !== -32601) throw err;
    const head = await client.call<{ total: number; items: RemoteMessage[] }>('session.getMessages', { sessionId, offset: 0, limit: 1 }, 30_000);
    const total = head?.total ?? 0;
    if (total <= 0) return { total: 0, items: [] };
    const count = Math.min(used, total);
    const tail = await client.call<{ total: number; items: RemoteMessage[] }>(
      'session.getMessages',
      { sessionId, offset: total - count, limit: count },
      30_000,
    );
    const tailItems = Array.isArray(tail?.items) ? tail.items : [];
    const tailTotal = typeof tail?.total === 'number' ? tail.total : tailItems.length;
    if (tailTotal <= 0) return { total: 0, items: [] };
    if (adaptive && !opts.skipLearn) {
      learnPageBytes(sessionId, tailItems.length > 0 ? tailItems.length : count, tailItems);
    }
    if (tailTotal === total) return { total, items: tailItems };
    // 两次 getMessages 之间会话又落了新消息：按 tail.total 重取一次真正尾部。
    const count2 = Math.min(used, tail.total);
    const tail2 = await client.call<{ total: number; items: RemoteMessage[] }>(
      'session.getMessages',
      { sessionId, offset: tail.total - count2, limit: count2 },
      30_000,
    );
    const tail2Items = Array.isArray(tail2?.items) ? tail2.items : [];
    const tail2Total = typeof tail2?.total === 'number' ? tail2.total : tail2Items.length;
    return { total: tail2Total, items: tail2Items };
  }
}

export async function loadRuntime(client: RpcClient, sessionId: string): Promise<SessionRuntimeView> {
  return client.call<SessionRuntimeView>('session.getRuntime', { sessionId }, 60_000);
}
