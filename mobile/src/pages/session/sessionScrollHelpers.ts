import type { CSSProperties } from 'react';
import type { MobileMsgKey } from '../../i18n';
import type { RemoteEngineSwitchPlan } from '../../rpc/protocol';
import { isJumpLockActiveForSession } from '../../services/jumpLockSignal';

export const REFETCH_DELAYS = [150, 1000, 3500];
/** 停止确认超时（与桌面 chatStore.cancelSession 的 15s 兜底同值）：超过则判定
 *  引擎未确认停止，恢复按钮并显性告警，不再假装「已停止」。 */
export const STOP_CONFIRM_TIMEOUT_MS = 15_000;
/** 输入框文件魔法贴软上限（对齐桌面 RPC MAX_FILE_ATTACHMENTS）。 */
export const MAX_FILE_CHIPS = 20;
// 画面观测行条驻留：acting 是秒级瞬逝信号，结束后再驻留 30s（期间转「操作了 ×」
// 定格态仍可点开观测层），防「一闪而过来不及点」；驻留期再动作则续期。
export const LIVE_PILL_LINGER_MS = 30_000;

/** 渐进式消息加载：首屏只取尾部一小窗，确认「最后一轮问答」完整后立即渲染；
 *  更早历史由后台静默分页前插；用户滚到顶时同一条加载管线给出可见反馈。
 *  **口径：首屏小窗刻意不参与「按体量自适应」**（loadTailWindow 的 adaptive 默认关），
 *  首屏是用户唯一在等的窗口，求快；实测本机 341 个真实会话最坏「尾部 80 条窗口」
 *  ≈ 3.09MiB 估算（< 4MiB 目标，零个会话超目标），这个量级不必再拆页。 */
export const FIRST_PAINT_TAIL = 80;
/** 尾窗里找不到 user 消息（最后一轮被截断）时，向前补页直到把提问补出来
 *  （或已经补到最早一条）。已结束/静止回合的首屏必须落在完整回合上，宁可
 *  loading 多等一会，也不能先把半截正文上屏、随后工具调用前插造成内容突变。 */
export const FIRST_PAINT_BACKFILL_CHUNK = 120;
/** 进行中回合的首屏向前补页上限：流式落盘会让 total 不断变化，不能无限等；
 *  已结束/静止回合不设上限，必须补到本回合 user 才允许结束 loading（契约 4）。 */
export const FIRST_PAINT_BACKFILL_MAX = 3;
/** 尾部刷新窗口：turnEnded / invalidate / 发送对账都只刷这个窗口，不冲掉已前插历史。 */
export const REFRESH_TAIL = 140;

/** 锁屏/后台回前台后的对账同步：最多尝试 16 次（约 11.2s，覆盖蜂窝切网 + 换腿耗时）。 */
export const FOREGROUND_SYNC_MAX_ATTEMPTS = 16;
export const FOREGROUND_SYNC_RETRY_MS = 700;
/** 自动回前台同步胶囊静默宽限：短回前台（<450ms）内完成对账时不闪「同步中」胶囊。 */
export const SYNC_PILL_DELAY_MS = 450;
/** 超时兜底队列项的历史对账窗口：session.send 超时随附件体积缩放（15s 起，
 *  上限 120s），桌面若已接单，user 消息 createdAt 最多早于兜底项约一个超时
 *  时长；留 20s 下限与 120s 上限吸收事件调度与双端钟差。 */
export const TIMEOUT_FALLBACK_MATCH_BEFORE_MS = 20_000;
/** 低延迟（局域网/同城 VPS）时进入会话一次性整段加载，避免渐进前插造成视口偏移。 */
export const FULL_LOAD_RTT_THRESHOLD_MS = 200;
/** 单次 getMessages 最多 500 条（服务端 clamp）；整段加载按此分页，全部到齐才上屏。 */
export const FULL_LOAD_PAGE = 500;
export const TIMEOUT_FALLBACK_MATCH_AFTER_MS = 120_000;
/** 历史前插分页大小（自适应上限：本会话实测体量超目标时按比例缩小，地板按**单条体量**
 *  推导、可低到 1 条；账本为空（冷启动首访）时首拉按 COLD_START_PAGE_LIMIT 保守起步 ——
 *  一条不少，只是多几次往返）。 */
export const OLDER_CHUNK = 500;
/** 只有贴到这个像素内才隐藏「回到底部」按钮；80px 阈值只用于自动跟随判定。 */
export const BOTTOM_EDGE_PX = 12;
/** 首屏渲染后再开始后台续载，留出滚动位置恢复/键盘避让的稳定时间。 */
export const AUTO_LOAD_START_DELAY_MS = 900;

// ── 定位事务（jump lock）常量：点击吸顶提问胶囊 / searchHighlight 自动定位共用 ──
/** 顶部留白（与 QuestionPin 旧口径的 12px 一致）。 */
export const JUMP_TOP_PAD = 12;
/** 落位容差（验收口径 12±8px）。 */
export const JUMP_TOLERANCE_PX = 8;
/** 连续在容差内多少帧判定「落定」。 */
export const JUMP_STABLE_FRAMES = 3;
/** 飞行硬上限：到点强制一次瞬时校正（系统级打断平滑动画的确定性收口）。 */
export const JUMP_FLIGHT_MS = 900;
/** 落定后的抗漂移 hold：期间内容变化只瞬时对齐、不再起新动画。 */
export const JUMP_HOLD_MS = 1500;
/** 重定向上限：内容连续变化时重新起动画的预算，防抖动循环。 */
export const JUMP_MAX_RETARGETS = 6;
/** 内容坐标漂移多少像素才算「目标被内容高度变化挪动」→ 重新定向。 */
export const JUMP_DRIFT_MIN_PX = 4;
/** 短距（<该值）直接瞬移而不起平滑动画。 */
export const JUMP_INSTANT_PX = 48;
/** 动画停住多少帧（≈100ms）仍偏离容差 → 判定动画被腰斩并重新定向。 */
export const JUMP_STALL_FRAMES = 6;
/** 目标节点持续缺失多久后补一次 loadOlder 续命（与 searchHighlight 重试同量级）。 */
export const JUMP_MISSING_LOAD_OLDER_MS = 300;
/** search-flash 闪烁时长（观感与旧实现一致）。 */
export const JUMP_HIGHLIGHT_MS = 2000;

// ── 列表兜底重试常量：连接建立晚于挂载（认证 / 退避）时补拉会话列表 ──
/** 首次补拉延迟。 */
export const LIST_RETRY_BASE_MS = 2500;
/** 退避上限（指数增长到顶即停在此值）。 */
export const LIST_RETRY_MAX_MS = 20_000;
/** 总尝试次数预算；用尽后交给用户手势 / 下次回前台。 */
export const LIST_RETRY_MAX_TRIES = 8;

/** 定位事务状态：begin 后由看门狗推进 flight → settle → hold → release。 */
export type JumpAlign = 'start' | 'center';
export type JumpPhase = 'idle' | 'flight' | 'settle' | 'hold';
export interface JumpLock {
  active: boolean;
  messageId: string;
  align: JumpAlign;
  /** 当前动画瞄准的目标内容坐标（itemTopInContent 口径，**禁用 offsetTop**）。 */
  aimTop: number | null;
  /** 目标节点高度（center 对齐用）。 */
  aimHeight: number;
  startedAt: number;
  phase: JumpPhase;
  retargets: number;
  stableFrames: number;
  stallFrames: number;
  lastTop: number;
  /** 目标节点首次缺失的时刻（约 300ms 仍缺失 → 一次有界 loadOlder 续命）。 */
  missingSince: number;
  askedOlder: boolean;
  /** handleJumpToTurn 正在串行补齐更早分页期间，挂起 2400ms 缺失超时与额外 askedOlder。 */
  pagingOlder: boolean;
  /** 当前挂着高亮的节点（同一节点不重挂；换目标/释放前先摘干净，见 flashJumpNode）。 */
  flashNode: HTMLElement | null;
}

export function createInitialJumpLock(): JumpLock {
  return {
    active: false,
    messageId: '',
    align: 'start',
    aimTop: null,
    aimHeight: 0,
    startedAt: 0,
    phase: 'idle',
    retargets: 0,
    stableFrames: 0,
    stallFrames: 0,
    lastTop: Number.NaN,
    missingSince: 0,
    askedOlder: false,
    pagingOlder: false,
    flashNode: null,
  };
}

export function trackOlderTask(ref: { current: Promise<void> | null }, task: Promise<void>): Promise<void> {
  const tracked = !ref.current;
  if (tracked) ref.current = task;
  return task.finally(() => {
    if (tracked && ref.current === task) ref.current = null;
  });
}

/** 事务释放原因：决定收尾时是否落盘落点、是否保留离底态。 */
export type JumpReason =
  /** 事务自然结束（已落位）：保持离底 + 把最终落点写进 scrollCache。 */
  | 'done'
  /** 用户真实手势（pointerdown/touchmove/wheel）：滚动权交还用户，不碰贴底标志。 */
  | 'user-intent'
  /** 用户点「回到底部」：交给 scrollToBottom 的贴底语义，不写离底落点。 */
  | 'scroll-bottom'
  /** 切会话：位置缓存属于旧会话，只归零不落盘。 */
  | 'session-switch'
  /** 组件卸载 / 切后台：收尾不触发渲染副作用。 */
  | 'unmount'
  | 'hidden'
  /** 新一次定位打断旧事务。 */
  | 'restart';

export const AUTO_LOAD_NEXT_DELAY_MS = 260;
export const AUTO_LOAD_ERROR_DELAY_MS = 900;

/** 首屏韧性补拉的节拍：2.5s 快档打满 N 次后转慢档继续补（**不停手**），
 *  入口见「消息韧性」effect。 */
export const FIRST_PAINT_RETRY_FAST_MS = 2_500;
export const FIRST_PAINT_RETRY_FAST_TRIES = 12;
export const FIRST_PAINT_RETRY_SLOW_MS = 15_000;

/** 本机队列自动重派：5s tick 扫描队首；失败按 5s→10s→…→120s 指数退避，
 *  慢链路下不再卡死也不再死循环刷屏。 */
export const LOCAL_QUEUE_TICK_MS = 5_000;
export const LOCAL_QUEUE_RETRY_MAX_MS = 120_000;

/** 触屏设备（粗指针）：虚拟键盘没有 Shift，若拦截 Enter 发送则换行永无入口——
 *  触屏上 Enter 不拦截（浏览器原生插入换行），发送只走右侧发送钮。 */
export const TOUCH =
  typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

/** 千分位分组（仅用于切引擎预检决策框里的 token/窗口数字）：钉死 en-US 格式，
 *  避免设备 locale 不同导致同一数值在两端显示不一致。 */
export function groupDigits(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** 桥接气泡（派发中乐观占位）的 id 前缀：`steer-<队列项id>`（引导消费桥接）与
 *  `disp-<队列项id>`（派发消费桥接）。 */
const BRIDGE_BUBBLE_PREFIXES = ['steer-', 'disp-'] as const;
export function isBridgeBubbleId(id: string): boolean {
  return BRIDGE_BUBBLE_PREFIXES.some((p) => id.startsWith(p));
}

/** 「正文全留」档的取舍文案（预检 keepProseFit 的**唯一**消费点，与桌面同键同口径）。 */
export function keepProseFitDetail(
  t: (key: MobileMsgKey, params?: Record<string, string | number>) => string,
  plan: RemoteEngineSwitchPlan | null,
): string {
  const fit = plan?.keepProseFit;
  if (!plan || !fit) return '';
  const turns = Math.max(0, plan.turns - fit.droppedTurns);
  const pct = plan.window ? `${Math.round((fit.seedChars / plan.window) * 100)}%` : '—';
  return [
    fit.droppedToolOutputs > 0
      ? t('engineSwitchOverKeepProseDesc', { turns, dropped: fit.droppedToolOutputs })
      : t('engineSwitchOverKeepProseDescAll', { turns }),
    fit.keptSubagentOutputs > 0 ? t('engineSwitchOverKeepProseSub', { sub: fit.keptSubagentOutputs }) : '',
    fit.droppedTurns > 0 ? t('engineSwitchOverKeepProseOverflow', { dropped: fit.droppedTurns }) : '',
    fit.truncated ? t('engineSwitchOverKeepProseTruncated') : '',
    t('engineSwitchOverKeepProseTokens', { chars: groupDigits(fit.seedChars), pct }),
    // 窗口未知：这一档的预算回落到 40k 声明地板 —— 必须说清它不是目标窗口容量。
    plan.window == null
      ? t('engineSwitchOverKeepProseDeclaredBudget', { budget: groupDigits(fit.budgetChars) })
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** 持久化水合竞态兜底：数组字段若被旧版本 localStorage 覆盖为对象/缺失，
 *  选择器必须返回稳定引用，否则 useSyncExternalStore 会无限重渲染。 */
export const EMPTY_ARR: never[] = [];

// ── 切会话滚动位置记忆（同桌面 ChatView）─────────────────────
const SCROLL_CACHE_MAX = 50;
export interface ScrollSnapshot {
  ratio: number;
  wasAtBottom: boolean;
}
export const scrollCache = new Map<string, ScrollSnapshot>();
export function saveScrollPos(id: string, el: HTMLElement, atBottom: boolean): void {
  // 定位事务进行中（视口处于「飞往落点」的中间态）不落盘离底位置：此时 ratio 是半程值，
  // 切会话往返还回半程 —— 由事务统一闸掉，释放时再补一次最终落点（见 cancelJump）。
  if (isJumpLockActiveForSession(id) && !atBottom) return;
  const maxScroll = el.scrollHeight - el.clientHeight;
  const ratio = maxScroll > 0 ? el.scrollTop / maxScroll : 1;
  scrollCache.delete(id); // 重新插入以刷新 insertion order（LRU）
  scrollCache.set(id, { ratio, wasAtBottom: atBottom });
  if (scrollCache.size > SCROLL_CACHE_MAX) {
    const oldest = scrollCache.keys().next().value!;
    scrollCache.delete(oldest);
  }
}

/** 触发钮锚点：返回抵掉按钮自身按压回弹（active:scale-*）中间态的静止布局几何。 */
export function anchorPoint(el: HTMLElement | null): { top: number; left: number; bottom: number; right: number } | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const dx = (el.offsetWidth - r.width) / 2;
  const dy = (el.offsetHeight - r.height) / 2;
  const fix = (v: number): number => (Number.isFinite(v) ? v : 0);
  return {
    top: r.top - fix(dy),
    left: r.left - fix(dx),
    bottom: r.bottom + fix(dy),
    right: r.right + fix(dx),
  };
}

/** 测量式锚定浮层几何（契约 101 / 175 单一真源）：贴锚点**上方**弹出、左缘与锚点对齐向右展开。 */
export function popupAboveAnchor(
  el: HTMLElement | null,
  opts: { gap: number; leftOffset: number; maxWidth: number },
): CSSProperties | null {
  const a = anchorPoint(el);
  if (!a || !Number.isFinite(a.top) || !Number.isFinite(a.left)) return null;
  const width = Math.min(opts.maxWidth, window.innerWidth - 16);
  return {
    position: 'fixed',
    bottom: window.innerHeight - a.top + opts.gap,
    left: Math.max(8, Math.min(a.left - opts.leftOffset, window.innerWidth - width - 8)),
    width,
    zIndex: 40,
  };
}
