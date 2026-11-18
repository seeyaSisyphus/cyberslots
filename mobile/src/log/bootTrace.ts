/**
 * bootTrace — 手机端启动面包屑采集层（崩溃取证核心）。
 *
 * 为什么需要它：手机端 PWA 存在「打开立刻闪退」问题，且**闪退发生在认证完成之前**，
 * 任何实时 RPC 上报都来不及发出。唯一可行的取证路径是「本地同步面包屑 + 下次启动
 * 回传」：每次启动同步写一条进行中记录，各里程碑持续更新；下次启动读回上一条，
 * 交给 `@shared/bootTrace` 的 `classifyPrevBoot` 分类。
 *
 * 设计约束（都是踩过的坑，勿简化）：
 *  · **零业务 import**：本模块必须在模块图最前执行（`main.tsx` 的首个 import），
 *    不能依赖 store / theme / rpc，否则自身就被 import 提升推到后面去了。
 *  · **每次 mark() 同步写 localStorage**：renderer 被强杀时不会给任何回调机会，
 *    只有「已经写进盘里的 lastMarkAt」才是可信的存活证据。
 *  · **写盘失败降级而非放弃**：配额满 / 隐私模式下写瘦身版（保 lastMarkAt），
 *    且**绝不因写失败降级到网络上报** —— 那会把日志系统变成流量放大器。
 *  · **分类逻辑不在本文件**：判据是平台无关纯逻辑，唯一真源在 `@shared/bootTrace`
 *    （契约 24），本文件只负责 DOM 侧的采集与持久化。
 */

import {
  BOOT_MARKS,
  classifyPrevBoot,
  formatBootVerdict,
  shouldReportVerdict,
  slimBootRecord,
  type BootErrorEntry,
  type BootOutcome,
  type BootRecord,
  type BootVerdict,
} from '@shared/bootTrace';

/** 本次启动的进行中记录（每次 mark 覆写）。 */
const CUR_KEY = 'cs_mobile_boot_cur';
/** 上一条记录（startBoot 时由 CUR_KEY 轮转而来，供分类）。 */
const PREV_KEY = 'cs_mobile_boot_prev';
/** 待上报的异常记录环形缓冲。 */
const HIST_KEY = 'cs_mobile_boot_hist';
/** 本次启动 id（写 sessionStorage：同窗口重建时仍在，跨窗口则空）。 */
const SESSION_ID_KEY = 'cs_mobile_boot_id';
/** index.html 内联探针写下的「本次导航」快照（每次导航覆盖）。 */
const BOOT0_KEY = 'cs_mobile_boot0';
/** 导航链（内联探针**追加**，startBoot 消费后只留最后一条）。
 *  为什么必须追加而非覆盖：只有链里保留了「上次导航」，才能发现**中间某次启动
 *  根本没跑到 startBoot**（死在 bundle 解析/执行阶段）—— 那是最隐蔽的闪退形态。 */
const NAVS_KEY = 'cs_mobile_navs';
/** 导航链上限（防无限增长；正常一次导航一条，这里给足余量）。 */
const NAVS_MAX = 8;

/** 内联探针（`index.html`）持续刷新的**存活心跳快照**键（每次导航覆盖）。 */
const HB_SNAPSHOT_KEY = BOOT0_KEY;
/** 心跳镜像周期。内联探针每 250ms 刷一次，这里**不必同频** —— 我们要的是「死前活到
 *  第几毫秒」，1 秒滞后无关紧要；而每一拍都要把整条记录（1–2KB）同步写进
 *  localStorage，手机上 4Hz 的额外写是有成本的。 */
const HB_MIRROR_MS = 1000;

const HIST_MAX = 8;
const MARKS_MAX = 24;
const ERRORS_MAX = 5;
const ERR_MSG_MAX = 200;
/** stack 只留前若干帧：完整调用链走 mlog 实时通道，这里要的是「闪退时来不及
 *  回传」的兜底 —— 首几帧足够定位入口，留满会把记录撑爆（实测单条完整 stack
 *  可达数千字符，5 条就能挤掉整条记录）。 */
const ERR_STACK_MAX = 300;
/** 单条记录上限。与桌面日志的 `DATA_MAX_CHARS=4096` 同口径 ——
 *  必须容得下「BASE(~300) + 24 个里程碑(~430) + 5 条错误明细(~2500)」，
 *  否则 errors 会被降级链丢掉，而那正是闪退现场最值钱的东西。 */
const RECORD_MAX_CHARS = 4096;
/** 单次上报最多带几条历史记录（长期离线攒了几十条时不一次全发）。 */
const REPORT_BATCH_MAX = 3;

let cur: BootRecord | null = null;
/** 心跳镜像计时器与「本次导航」的快照标识（`boot0.at`，用于识别快照是否已被下次导航覆盖）。 */
let hbTimer: ReturnType<typeof setInterval> | undefined;
let hbEntryAt: number | null = null;
let hbVisListener: (() => void) | undefined;

function removeHeartbeatVisListener(): void {
  if (!hbVisListener || typeof document === 'undefined') return;
  document.removeEventListener('visibilitychange', hbVisListener);
  hbVisListener = undefined;
}

function attachHeartbeatVisListener(): void {
  if (typeof document === 'undefined') return;
  removeHeartbeatVisListener();
  hbVisListener = () => {
    if (document.visibilityState === 'hidden') {
      mirrorHeartbeat();
      stopHeartbeatMirror();
    } else if (cur && !cur.hbStopped && hbEntryAt !== null && hbTimer === undefined) {
      mirrorHeartbeat();
      hbTimer = setInterval(mirrorHeartbeat, HB_MIRROR_MS);
    }
  };
  document.addEventListener('visibilitychange', hbVisListener);
}

/** 把内联探针的存活心跳镜像进**真实记录**。
 *
 *  为什么需要（2026-10-08 真机）：心跳五件套（`heartbeatAt` / `heartbeats` /
 *  `heapPeakMb` / `deviceMemory` / `hbStopped`）此前只写进 `cs_mobile_boot0` 与导航链，
 *  而采集层**只在合成记录**（`boot0-…`，即「死在 bundle 之前」那一类）里消费它们。
 *  于是一个「跑到了 startBoot 之后才死」的页面，其 verdict 里这几个字段**恒为 null**、
 *  `hypothesis` 恒为 `unknown` —— 恰好把「谁拆掉了页面」最需要的证据丢了
 *  （今天两条 crash-suspect 全是这个形态）。
 *
 *  幂等、失败静默：取证系统故障绝不外抛。 */
function mirrorHeartbeat(): void {
  if (!cur || hbEntryAt === null) return;
  try {
    const snap = readJson<Record<string, unknown>>(HB_SNAPSHOT_KEY);
    // 快照已被**下一次导航**覆盖（at 变了）→ 本页已被取代，停表，别把别人的心跳记到自己头上。
    if (!snap || snap.at !== hbEntryAt) {
      stopHeartbeatMirror();
      return;
    }
    const next: BootRecord = { ...cur };
    if (typeof snap.heartbeatAt === 'number') next.heartbeatAt = snap.heartbeatAt;
    if (typeof snap.heartbeats === 'number') next.heartbeats = snap.heartbeats;
    if (typeof snap.heapPeakMb === 'number') next.heapPeakMb = snap.heapPeakMb;
    if (typeof snap.deviceMemory === 'number' && snap.deviceMemory > 0) next.deviceMemory = snap.deviceMemory;
    if (snap.hbStopped === 'unload' || snap.hbStopped === 'bfcache') next.hbStopped = snap.hbStopped;
    cur = next;
    writeRecord(CUR_KEY, cur);
  } catch {
    /* 静默 */
  }
}

function stopHeartbeatMirror(): void {
  if (hbTimer !== undefined) {
    clearInterval(hbTimer);
    hbTimer = undefined;
  }
}

function startHeartbeatMirror(entryAt: number | null): void {
  stopHeartbeatMirror();
  hbEntryAt = entryAt;
  if (hbEntryAt === null) return;
  mirrorHeartbeat();
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
    hbTimer = setInterval(mirrorHeartbeat, HB_MIRROR_MS);
  }
}

// ------------------------------------------------------------------ 读写

function readJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 写任意 JSON（导航链用；失败静默 —— 取证系统绝不外抛）。 */
function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

/** 写记录；超长或配额满时**渐进降级**，始终保住 lastMarkAt（分类主证据）。
 *
 *  为什么渐进而不是一步降到底：错误明细（errors）与里程碑序列（marks）恰恰是
 *  闪退现场最值钱的东西，一步跳到瘦身版会把它们连同其它字段一起丢光。
 *  降级顺序：完整 → 丢 errors → 丢 marks（保留 lastMark/lastMarkAt）→ 瘦身版。 */
function writeRecord(key: string, rec: BootRecord): void {
  const attempt = (r: BootRecord): boolean => {
    try {
      const json = JSON.stringify(r);
      if (json.length > RECORD_MAX_CHARS) return false;
      window.localStorage.setItem(key, json);
      return true;
    } catch {
      return false;
    }
  };
  if (attempt(rec)) return;
  if (rec.errors && rec.errors.length > 0 && attempt({ ...rec, errors: [] })) return;
  // **先试瘦身版再试清空 marks**（审核 M1）：顺序反了会出真 bug ——
  // `{...rec, marks:{}}` 把 marks 清空后，分类判据 (靠 marks[connect_intent])
  // 会把「打算连但没连上」的真闪退判成 clean 而**静默漏报**。
  // `slimBootRecord` 恰好保住了 connectIntent/hiddenAt/ended 三个判据字段，
  // 故它必须排在清空 marks 之前。
  if (attempt(slimBootRecord(rec))) return;
  attempt({ ...rec, marks: {} });
}

function round(n: number): number {
  return Math.round(n);
}

function randId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    /* 老浏览器无 randomUUID */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function safeSessionId(): string | null {
  try {
    return window.sessionStorage.getItem(SESSION_ID_KEY);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ 采集

/**
 * 启动时调用（`main.tsx` 首个 import 的模块顶层，必须早于 React 与任何连接）。
 *
 * 副作用：轮转上一条记录 → 分类 → 若为真异常则压入待上报缓冲 → 建立本次记录。
 */
export function startBoot(): void {
  try {
    const boot0 = readJson<Record<string, unknown>>(BOOT0_KEY);
    const sessionBootId = safeSessionId();
    const prev = readJson<BootRecord>(CUR_KEY);

    // 关键校验（2026-09-30 真机修正）：**中间那次启动可能根本没跑到这里**。
    //
    // 内联脚本在**每次导航**都往 NAVS_KEY 追加一条（而非覆盖），startBoot 跑到时
    // 列表的最后一条就是本次导航（说明本次页面 JS 执行到了）；它**之前**的每一条
    // 都代表一次「页面 JS 从未执行到本模块」的启动 —— 死在 bundle 解析/执行阶段，
    // 连 startBoot 都没跑，是「打开就闪退」最极端也最隐蔽的形态。
    // 这类启动不会留下 CUR_KEY，若不单独取证就是**零留痕**。
    //
    // 饱和处理（审核 B1）：链长上限 NAVS_MAX 与内联探针共享。链**已满**时，
    // 早于链尾的条目都可能已被 `slice(-NAVS_MAX)` 裁掉过 —— 但仍要把当前链里
    // 除链尾外的**全部**条目逐个取证（不能只看一条），否则连击时中间那些崩溃
    // 会被静默跳过。链满意味着「最近 NAVS_MAX 次导航里至少 NAVS_MAX-1 次没跑到
    // startBoot」，本身就是强异常信号，额外记一条饱和证据供排查。
    const navs = readJson<Record<string, unknown>[]>(NAVS_KEY);
    if (Array.isArray(navs) && navs.length > 1) {
      const saturated = navs.length >= NAVS_MAX;
      for (const n of navs.slice(0, -1)) {
        const at = typeof n.at === 'number' && Number.isFinite(n.at) ? n.at : 0;
        if (at <= 0) continue;
        const synthetic: BootRecord = {
          bootId: `boot0-${at.toString(36)}`,
          startedAt: at,
          t0: 0,
          // buildAt 由内联探针异步从站点根 version.json 回填（见 index.html）——
          // 它是判断「闪退是否只发生在某个版本」的唯一依据，必须随记录带上。
          buildAt: typeof n.buildAt === 'string' ? n.buildAt : '',
          navType: typeof n.navType === 'string' ? n.navType : 'unknown',
          activationStart: typeof n.activationStart === 'number' ? n.activationStart : -1,
          mode: n.mode === 'standalone' ? 'standalone' : 'browser',
          // 心跳与内存证据（见 index.html 的存活心跳）：回答「进程死前还活多久、
          // 当时 JS 堆多大、是否走过正常卸载」—— 这是区分「被系统杀」与
          // 「正常卸载后没建连」的关键。
          ...(typeof n.deviceMemory === 'number' && n.deviceMemory > 0 ? { deviceMemory: n.deviceMemory } : {}),
          ...(typeof n.heartbeatAt === 'number' ? { heartbeatAt: n.heartbeatAt } : {}),
          ...(typeof n.heartbeats === 'number' ? { heartbeats: n.heartbeats } : {}),
          ...(typeof n.heapPeakMb === 'number' ? { heapPeakMb: n.heapPeakMb } : {}),
          ...(n.hbStopped === 'unload' || n.hbStopped === 'bfcache' ? { hbStopped: n.hbStopped } : {}),
          marks: {},
          lastMark: 'boot0',
          lastMarkAt: 0,
          ...(saturated ? { chainSaturated: true as const } : {}),
        };
        // bfcache/prerender 恢复不是一次「新启动」：`activationStart > 0` 的条目
        // 不该合成为崩溃（否则恢复失败会被误记成冷启动闪退，污染统计）。
        if (synthetic.activationStart !== null && (synthetic.activationStart ?? 0) > 0) continue;
        const v = classifyPrevBoot(synthetic, {
          sessionBootId: typeof n.sessionBootId === 'string' ? n.sessionBootId : null,
          navType: synthetic.navType ?? 'unknown',
          gapMs: null,
        });
        if (shouldReportVerdict(v.outcome)) pushHistory(synthetic, v);
      }
    }
    // 处理完**整链清空**（不是只保留链尾）。
    //
    // 2026-10-07 真机修正 —— 原实现写回 `[navs[navs.length - 1]]`，而链尾恰恰是
    // **本次**页面：它正在执行本函数，必然成功。于是下次启动时，这条「成功页面」
    // 会被当作「没跑到 startBoot」合成崩溃 —— **每次成功导航都产出一条假崩溃**。
    //
    // 本链的语义是「尚未被 startBoot 认领的导航」，认领即清空：startBoot 跑到，
    // 就说明本次导航成功；链里剩下的（若有）才是真正没跑到这里的失败品。
    //
    // 真机实证（10-06）：21 条 verdict 里 19 条的心跳显示页面活了 2 分钟到 3.2 小时、
    // 且存活期内成功建连过（建连即证明 bundle 跑过、startBoot 跑过）—— 全是这类
    // 幻觉；同一 bootId 还会被后续每次启动重新发现，重复上报 4 次。
    writeJson(NAVS_KEY, []);

    // 轮转：上一条成为「上次记录」，供下次启动分类（本次分类完即用掉）。
    if (prev) writeRecord(PREV_KEY, prev);

    // 分类上一条（需要上一条的 navType 与本次的导航事实分开看：这里分类的是
    // 「上一次运行为何结束」，导航事实来自 boot0 探针记录的**本次**导航类型）。
    const verdict: BootVerdict | null = prev
      ? classifyPrevBoot(prev, {
          sessionBootId,
          navType: typeof boot0?.navType === 'string' ? boot0.navType : 'unknown',
          gapMs: null,
        })
      : null;
    if (prev && verdict && shouldReportVerdict(verdict.outcome)) {
      pushHistory(prev, verdict);
    }

    const now = round(performance.now());
    cur = {
      bootId: randId(),
      startedAt: Date.now(),
      t0: now,
      buildAt: typeof __BUILD_AT__ === 'string' ? __BUILD_AT__ : '',
      hash: location.hash.slice(0, 120),
      navType: typeof boot0?.navType === 'string' ? boot0.navType : 'unknown',
      activationStart: typeof boot0?.activationStart === 'number' ? boot0.activationStart : -1,
      mode: boot0?.mode === 'standalone' ? 'standalone' : 'browser',
      marks: {},
      lastMark: 'start',
      lastMarkAt: now,
      errors: [],
    };
    mark(BOOT_MARKS.boot);
    try {
      window.sessionStorage.setItem(SESSION_ID_KEY, cur.bootId);
    } catch {
      /* sessionStorage 不可用：只影响 crash-suspect 的判别精度，不影响主链路 */
    }

    // 起步即开心跳镜像，并在卸载前做最后一次抄写。
    // 顺序保证：内联探针（index.html）的 pagehide 处理器**注册在前**（HTML 解析期就挂上），
    // 所以它先写下 `hbStopped`，我们后跑才能把它与最后一批心跳一起抄进真实记录。
    startHeartbeatMirror(typeof boot0?.at === 'number' && Number.isFinite(boot0.at) ? boot0.at : null);
    attachHeartbeatVisListener();
    window.addEventListener('pagehide', () => {
      mirrorHeartbeat();
      stopHeartbeatMirror();
      removeHeartbeatVisListener();
    });
    // bfcache 还原：页面并没有结束（内联探针标的 'bfcache' 不是终态）→ 清掉标记并复表，
    // 否则记录会带着 'bfcache' 被分类成 unknown，把之后真正的死亡漏掉。
    window.addEventListener('pageshow', (e) => {
      if (!e.persisted) return;
      if (cur?.hbStopped === 'bfcache') {
        const next: BootRecord = { ...cur };
        delete next.hbStopped;
        cur = next;
        writeRecord(CUR_KEY, cur);
      }
      startHeartbeatMirror(hbEntryAt);
      attachHeartbeatVisListener();
    });
  } catch {
    /* 取证系统故障绝不外抛 */
  }
}

/** 记一个里程碑（每次同步写盘 —— 这是 renderer 被强杀后唯一可信的存活证据）。
 *
 *  偏移一律记**相对启动**（`performance.now() - t0`），不记绝对值：
 *  `performance.now()` 的绝对基准随环境而变（真实浏览器从导航起算、jsdom 从进程
 *  起算），记相对值才能让「活了多久」这个判据在任何环境都成立。 */
export function mark(name: string): void {
  if (!cur) return;
  try {
    const at = Math.max(0, round(performance.now() - cur.t0));
    // 名字截断：调用方若误传长字符串（如拼接了 URL），未截断会把整条记录撑爆、
    // 触发降级链丢掉错误明细。里程碑名是常量表里的短标识，40 字符足够。
    const key = name.slice(0, 40);
    // marks 有界：满了就不再新增键，但 lastMark/lastMarkAt 仍更新（关键字段优先）。
    if (Object.keys(cur.marks).length < MARKS_MAX) cur.marks[key] = at;
    cur.lastMark = key;
    cur.lastMarkAt = at;
    if (name === BOOT_MARKS.hidden) cur.hiddenAt = at;
    if (name === BOOT_MARKS.authOk) cur.reachedAuthOk = true;
    writeRecord(CUR_KEY, cur);
  } catch {
    /* ignore */
  }
}

/** 记一条错误（有界环形缓冲；超限丢最旧的）。 */
export function recordError(scope: string, err: unknown): void {
  if (!cur) return;
  try {
    const e: BootErrorEntry = {
      at: Math.max(0, round(performance.now() - cur.t0)),
      scope: scope.slice(0, 40),
      message: '',
    };
    if (err instanceof Error) {
      e.name = err.name;
      e.message = err.message.slice(0, ERR_MSG_MAX);
      if (err.stack) e.stack = err.stack.slice(0, ERR_STACK_MAX);
    } else {
      e.message = String(err).slice(0, ERR_MSG_MAX);
    }
    const list = cur.errors ?? [];
    list.push(e);
    if (list.length > ERRORS_MAX) list.splice(0, list.length - ERRORS_MAX);
    cur.errors = list;
    writeRecord(CUR_KEY, cur);
  } catch {
    /* ignore */
  }
}

/** 本次启动是否已到达 ready（页面确实可用过）。
 *  供 pagehide 判定「能不能算正常结束」：未到 ready 就 pagehide 说明页面还没能
 *  用就被收走，不能标 clean（否则真闪退被误判成正常结束）。 */
export function reachedReady(): boolean {
  return cur?.marks?.[BOOT_MARKS.ready] !== undefined;
}

/** 正常卸载（pagehide）时调用：标 clean，下次启动即判为正常结束。 */
export function endBoot(): void {
  if (!cur) return;
  try {
    cur.ended = 'clean';
    cur.endedAt = Math.max(0, round(performance.now() - cur.t0));
    writeRecord(CUR_KEY, cur);
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------------ 上报

function pushHistory(prev: BootRecord, verdict: BootVerdict): void {
  try {
    const hist = readJson<{ rec: BootRecord; verdict: BootVerdict }[]>(HIST_KEY) ?? [];
    // bootId 去重：同一条崩溃记录在「首次发现」与「后续启动重读」时会走到这里
    // 多次（CUR_KEY 在崩溃后仍留着那条未到 ready 的记录，每次启动都会重新分类它）。
    // 不去重的话同一次闪退会被反复推入缓冲、反复上报。
    if (hist.some((h) => h.rec.bootId === prev.bootId)) return;
    hist.push({ rec: prev, verdict });
    if (hist.length > HIST_MAX) hist.splice(0, hist.length - HIST_MAX);
    // 写失败降级（审核 M6）：不能只 catch 掉就完事 —— 配额满时后面每条标记都写不进，
    // 取证链会**静默停摆**且无任何信号。逐级裁剪到写得进为止（保最新的优先）。
    const write = (arr: typeof hist): boolean => {
      try {
        window.localStorage.setItem(HIST_KEY, JSON.stringify(arr));
        return true;
      } catch {
        return false;
      }
    };
    for (let keep = hist.length; keep > 0; keep -= 1) {
      if (write(hist.slice(-keep))) return;
    }
  } catch {
    /* ignore */
  }
}

/**
 * 取出待上报的异常启动记录（最多 REPORT_BATCH_MAX 条），供调用方经
 * `device.logs` 发出。
 *
 * 去重契约：调用方**必须在收到 `{ok:true}` 后**调 `ackBootVerdicts(bootIds)`
 * 才真正清除；失败（含旧桌面 -32601）不清除，留到下次启动再试 ——
 * 这样「发了但没到」不会被永久丢弃，也不会反复重试造成流量。
 */
export function takeBootVerdicts(): { bootId: string; payload: Record<string, unknown> }[] {
  try {
    const hist = readJson<{ rec: BootRecord; verdict: BootVerdict }[]>(HIST_KEY) ?? [];
    return hist
      .filter((h) => !h.rec.reported)
      .slice(0, REPORT_BATCH_MAX)
      .map((h) => ({ bootId: h.rec.bootId, payload: formatBootVerdict(h.rec, h.verdict) }));
  } catch {
    return [];
  }
}

/** 确认已成功上报：从缓冲里移除这些 bootId。 */
export function ackBootVerdicts(bootIds: string[]): void {
  if (bootIds.length === 0) return;
  try {
    const set = new Set(bootIds);
    const hist = readJson<{ rec: BootRecord; verdict: BootVerdict }[]>(HIST_KEY) ?? [];
    const next = hist.filter((h) => !set.has(h.rec.bootId));
    if (next.length === 0) window.localStorage.removeItem(HIST_KEY);
    else window.localStorage.setItem(HIST_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

/** 本次启动的分类结论（供诊断展示/日志；真异常已进待上报缓冲）。 */
export function lastVerdict(): { outcome: BootOutcome; confidence: string } | null {
  try {
    const prev = readJson<BootRecord>(PREV_KEY);
    if (!prev) return null;
    const v = classifyPrevBoot(prev, {
      sessionBootId: safeSessionId(),
      navType: prev.navType ?? 'unknown',
      gapMs: null,
    });
    return { outcome: v.outcome, confidence: v.confidence };
  } catch {
    return null;
  }
}

// ------------------------------------------------------- SW 导航取证（跨上下文）

/** 与 `mobile/public/sw.js` 保持一致的独立库（只存导航记录，与页面缓存分离）。 */
const NAV_DB = 'cyberslots-diag';
const NAV_STORE = 'nav';
/** 单次回传最多带几条导航记录。SW 现在每类各写一条（导航记录 + 成败记录），
 *  故上限取 SW 侧 DIAG_MAX 的两倍，避免某一类被另一类挤掉。 */
const NAV_TRAIL_MAX = 48;

/**
 * 读取 Service Worker 记下的导航取证。
 *
 * 为什么值得跨上下文取：SW 的 fetch handler 在**页面 JS 执行之前**就能观测到导航，
 * 且其生命周期独立于页面 —— 它记录的「导航发生时还有几个同源 window client 存活」
 * 是桌面日志与页面侧埋点**都拿不到**的信息，直接对应「新页面是否顶掉了旧页面」。
 *
 * 全程静默：IDB 不可用 / SW 还是旧版（没建这个库）→ 返回空数组，不影响任何主链路。
 */
export function readNavTrail(max = NAV_TRAIL_MAX): Promise<Record<string, unknown>[]> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve([]);
        return;
      }
      const req = indexedDB.open(NAV_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        // SW 与页面共用同一 schema：谁先跑谁建，版本号必须一致（否则 versionchange 冲突）。
        if (!db.objectStoreNames.contains(NAV_STORE)) db.createObjectStore(NAV_STORE, { autoIncrement: true });
      };
      req.onerror = () => resolve([]);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(NAV_STORE, 'readonly');
          const all = tx.objectStore(NAV_STORE).getAll();
          all.onsuccess = () => {
            const rows = Array.isArray(all.result) ? (all.result as Record<string, unknown>[]) : [];
            resolve(rows.slice(-max));
          };
          all.onerror = () => resolve([]);
          tx.oncomplete = () => {
            try {
              db.close();
            } catch {
              /* ignore */
            }
          };
        } catch {
          resolve([]);
          try {
            db.close();
          } catch {
            /* ignore */
          }
        }
      };
    } catch {
      resolve([]);
    }
  });
}

/** 回传成功后清空导航取证（避免同一条记录反复上报）。失败静默。 */
export function clearNavTrail(): Promise<void> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve();
        return;
      }
      const req = indexedDB.open(NAV_DB, 1);
      req.onerror = () => resolve();
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(NAV_STORE, 'readwrite');
          tx.objectStore(NAV_STORE).clear();
          tx.oncomplete = () => {
            try {
              db.close();
            } catch {
              /* ignore */
            }
            resolve();
          };
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      };
    } catch {
      resolve();
    }
  });
}

/** 仅单测使用：清空模块级状态。 */
export function __resetBootTraceForTest(): void {
  cur = null;
  stopHeartbeatMirror();
  removeHeartbeatVisListener();
  hbEntryAt = null;
}
