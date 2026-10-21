/** SessionPage — 会话详情（规格 §5.4）。
 *  - 打开即 warmUp + markRead；busy 时发送委托桌面队列（同桌面 outbox），桌面回合结束自动出队；
 *  - 发送 nonce 一次一换；session.send 即时返回（桌面后台投递、状态走事件推送）；
 *  - turnEnded 三段式 refetch：300ms / 1200ms / 4000ms；
 *  - 空会话显示引导文案而非加载态（tailLoaded 区分），首次拉取失败每 2.5s 韧性补拉；
 *  - 回前台 visibilitychange 对账补拉（后台错过的 turnEnded/invalidate 事件自愈）；
 *  - ＋ 菜单支持从系统相册选图片作附件发送。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArchiveRestore, ArrowUp, ArrowUpRight, CalendarClock, ChevronRight, ClipboardList, FileDown, Flame, GitBranch, GitFork, GitMerge, GripVertical, Hand, Image as ImageIcon, Lock, LockOpen, Maximize2, Mic, MonitorSmartphone, Paperclip, Pencil, Pin, PinOff, RefreshCw, ShieldCheck, Square, Target, Trash2, X } from 'lucide-react';

import { useForeground } from '../hooks/useForeground';
import type { ForkChatResult, RemoteEngineSettingsCatalog, RemoteEngineSwitchHandover, RemoteEngineSwitchPlan, RemoteMessage, RemoteQueuedItem, RemoteSelectionRef, RemoteSessionChangeEntry, RemoteTowerInboxView, RemoteTowerSnapshot, RemoteUndoPreview, RemoteUndoResult, RemoteUserAttachment, SafeSessionMeta, SessionForkResult, SessionLocateResult, SessionRuntimeView, SidechatOpenResult, WorktreeMergePrecheckRpcResult } from '../rpc/protocol';
import { PROBE_ALIVE_TIMEOUT_MS, RpcError } from '../rpc/client';
import { OLDER_PAGE_MAX_WITH_ANCHOR, adaptivePageLimit, client, fetchOlderPage, fetchOlderRange, learnPageBytes, loadRuntime, loadTailWindow, refreshAllOnNavigate, scheduleAutoRefreshAll, useRemoteStore, type DraftFileRef, type LocalImage, type QueuedMessage } from '../store/remoteStore';
import { composeWithFileChips, extractFileChips, FILE_CHIP_IMAGE_RE } from '@shared/fileChips';
import { isPlanReviewSurface } from '@shared/planAnnotation';
import { ENGINE_LABELS, planModeSupported, type EngineId } from '@shared/types';
import { engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import FileIcon from '../components/workspace/fileIcons';
import { Lightbox } from '../components/Lightbox';
import { StatusBadge } from '../components/StatusBadge';
import { ConnIndicator } from '../components/ConnIndicator';
import { DeviceOverloadIndicator } from '../components/DeviceOverloadIndicator';
import { BrandSpinner } from '../components/BrandSpinner';
import { BrandHero } from '../components/BrandHero';
import { Sheet } from '../components/Sheet';
import { KeyboardInsetSpacer } from '../components/KeyboardInsetSpacer';
import { MobileSelect } from '../components/SelectSheet';
import { ContextRing, ModeSwitch, ModelEffortPicker, TowerSwitch } from '../components/SessionToolbar';
import { Ic, useTurnTexts } from '../components/TurnParts';
import { BackToBottom } from '../components/BackToBottom';
import { QuestionPin } from '../components/QuestionPin';
import { RenderItemNode, buildRenderItems, type StreamRenderContext } from '../components/StreamItems';
import { SessionIdContext } from '../components/sessionScope';
import { ApprovalCard } from '../components/ApprovalCard';
import { ConfirmDialog } from '../components/ConfirmDialog';
import CronSheet from '../components/CronSheet';
import WorktreeMergeSheet from '../components/WorktreeMergeSheet';
import { hasInFlightTurn, hasVisibleActivity, shouldShowWorkingTail } from '@shared/turnFold';
import { fmtTurnElapsed } from '@shared/format';
import { summarizeTurnMetrics } from '@shared/usageSummary';
import { mergeStreamEcho } from '../components/turnFold';
import { EngineIcon } from '../components/EngineIcon';
import { WorkspaceSheet } from '../components/WorkspaceSheet';
import { WorkspaceFilesSheet } from '../components/workspace/WorkspaceFilesSheet';
import { haptics } from '../services/haptics';
import { isJumpLockActive, setJumpLockActive } from '../services/jumpLockSignal';
import { addImageFiles, cacheUserImages, getCachedUserImages, sendTimeoutMs, triggerImagePicker } from '../services/images';
import { imageDraftIssue, imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import { SlashSheet } from '../components/SlashSheet';
import { UndoSheet } from '../components/UndoSheet';
import { SelectionViewSheet, type SelectionViewTarget } from '../components/SelectionViewSheet';
import { SessionUsageSheet } from '../components/SessionUsageSheet';
import { ExportSheet } from '../components/ExportSheet';
import { VoiceInputOverlay } from '../components/VoiceInputOverlay';
import { LiveScreenPill } from '../components/LiveScreenPill';
import { LiveScreenOverlay } from '../components/LiveScreenOverlay';
import MobileRaceStatusPill from '../components/RaceStatusPill';
import { activeMobileRace } from '../components/RaceStatusPill';
import WorkflowRailPill from '../components/WorkflowRailPill';
import BackgroundRailPill, {
  BACKGROUND_RAIL_TERMINAL_GRACE_MS,
  backgroundRailItemSignature,
  buildBackgroundRailItems,
  createBackgroundRailClock,
  visibleBackgroundRailItems,
  type BackgroundRailClock,
} from '../components/BackgroundRailPill';
import { isTerminalBackgroundTaskStatus, type BackgroundTaskStatus } from '@shared/backgroundTask';
import GoalStatusPill from '../components/GoalStatusPill';
import { ChangesStatusPill } from '../components/ChangesStatusPill';
import { ShadowGitPill } from '../components/ShadowGitPill';
import PlanWidget from '../components/PlanWidget';
import CronRail, { useCronRailView } from '../components/CronRail';
import { resolveVisiblePlan } from '@shared/planVisibility';
import { resolveVisibleChanges } from '@shared/changesVisibility';
import { shadowRefusalSignature } from '@shared/shadowGitNotice';
import { useContextOverflowView, ContextOverflowPill } from '../components/ContextOverflowPill';
import { TowerPill, useTowerPillView } from '../components/TowerPill';
import { RaceHorse } from '../components/RaceHorse';
import RaceFireSheet from '../components/RaceFireSheet';
import { lazy, Suspense } from 'react';
// 远程终端为低频功能：xterm（~300KB）拆成独立 chunk，首次打开终端时才加载。
const TerminalOverlay = lazy(() => import('../components/TerminalOverlay'));
import SideChatOverlay from '../components/SideChatOverlay';
import { resolveLiveOptions, VoiceClientHolder } from '../services/stt/voiceClient';
import { spliceVoiceText, sentenceDedupeKey, type TextSelection } from '../services/stt/sttInsert';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useAnchoredPopup } from '../hooks/useAnchoredPopup';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useDripText } from '../hooks/useDripText';
import { useTurnCosts } from '../hooks/useTurnCosts';
import { useLinger } from '../hooks/useLinger';
import { translate, useT, useI18nStore, type MobileMsgKey } from '../i18n';
import { dshPresetLabel } from '@shared/dshPresets';
import { copyText } from '../services/clipboard';
import { emptyWindow, hasOlderMessages, mergeGapWindow, mergeOlderWindow, mergeTailWindow, olderPageAnchorId, renderItemHeadId, renderItemKey, renderItemMessageIds, type MessageWindow } from './messageWindow';
import type { EngineInfo } from '../rpc/protocol';
const REFETCH_DELAYS = [300, 1200, 4000];
/** 停止确认超时（与桌面 chatStore.cancelSession 的 15s 兜底同值）：超过则判定
 *  引擎未确认停止，恢复按钮并显性告警，不再假装「已停止」。 */
const STOP_CONFIRM_TIMEOUT_MS = 15_000;
/** 输入框文件魔法贴软上限（对齐桌面 RPC MAX_FILE_ATTACHMENTS）。 */
const MAX_FILE_CHIPS = 20;
// 画面观测行条驻留：acting 是秒级瞬逝信号，结束后再驻留 30s（期间转「操作了 ×」
// 定格态仍可点开观测层），防「一闪而过来不及点」；驻留期再动作则续期。
const LIVE_PILL_LINGER_MS = 30_000;

/** 光标落点（主输入框/长文放大框通用坐标 = 文本字符下标）。 */
type CaretHint = { start: number; end: number };

/** 渐进式消息加载：首屏只取尾部一小窗，确认「最后一轮问答」完整后立即渲染；
 *  更早历史由后台静默分页前插；用户滚到顶时同一条加载管线给出可见反馈。
 *  **口径：首屏小窗刻意不参与「按体量自适应」**（loadTailWindow 的 adaptive 默认关），
 *  首屏是用户唯一在等的窗口，求快；实测本机 341 个真实会话最坏「尾部 80 条窗口」
 *  ≈ 3.09MiB 估算（< 4MiB 目标，零个会话超目标），这个量级不必再拆页。 */
const FIRST_PAINT_TAIL = 80;
/** 尾窗里找不到 user 消息（最后一轮被截断）时，向前补页直到把提问补出来
 *  （或已经补到最早一条）。已结束/静止回合的首屏必须落在完整回合上，宁可
 *  loading 多等一会，也不能先把半截正文上屏、随后工具调用前插造成内容突变。
 *  **同样不参与自适应**（与首屏 80 条同口径：首屏窗口求快，每页都多一次 RTT 的代价
 *  直接落在 loading 上）。取舍与实测风险：这些补页窗口紧贴尾部，实测最坏「尾部附近
 *  120 条窗口」≈ 11.7MiB 估算、连补 3 页（FIRST_PAINT_BACKFILL_MAX）≈ 23.6MiB，
 *  只出现在极密的尾部会话上；真要收口就在此处改用 adaptivePageLimit（一行），
 *  代价是补页次数变多、首屏更慢。 */
const FIRST_PAINT_BACKFILL_CHUNK = 120;
/** 进行中回合的首屏向前补页上限：流式落盘会让 total 不断变化，不能无限等；
 *  已结束/静止回合不设上限，必须补到本回合 user 才允许结束 loading。 */
const FIRST_PAINT_BACKFILL_MAX = 3;
/** 尾部刷新窗口：turnEnded / invalidate / 发送对账都只刷这个窗口，不冲掉已前插历史。 */
const REFRESH_TAIL = 140;

/** 锁屏/后台回前台后的对账同步：最多尝试 8 次（约 6s 连接等待 + 拉取重试）。 */

const FOREGROUND_SYNC_MAX_ATTEMPTS = 8;

const FOREGROUND_SYNC_RETRY_MS = 700;
/** 超时兜底队列项的历史对账窗口：session.send 超时随附件体积缩放（15s 起，
 *  上限 120s），桌面若已接单，user 消息 createdAt 最多早于兜底项约一个超时
 *  时长；留 20s 下限与 120s 上限吸收事件调度与双端钟差。 */
const TIMEOUT_FALLBACK_MATCH_BEFORE_MS = 20_000;
/** 低延迟（局域网/同城 VPS）时进入会话一次性整段加载，避免渐进前插造成视口偏移。 */
const FULL_LOAD_RTT_THRESHOLD_MS = 200;
/** 单次 getMessages 最多 500 条（服务端 clamp）；整段加载按此分页，全部到齐才上屏。 */
const FULL_LOAD_PAGE = 500;
const TIMEOUT_FALLBACK_MATCH_AFTER_MS = 120_000;
/** 历史前插分页大小（自适应上限：本会话实测体量超目标时按比例缩小，地板按**单条体量**
 *  推导、可低到 1 条；账本为空（冷启动首访）时首拉按 COLD_START_PAGE_LIMIT 保守起步 ——
 *  一条不少，只是多几次往返）。 */
const OLDER_CHUNK = 500;
/** 只有贴到这个像素内才隐藏「回到底部」按钮；80px 阈值只用于自动跟随判定。 */
const BOTTOM_EDGE_PX = 12;
/** 首屏渲染后再开始后台续载，留出滚动位置恢复/键盘避让的稳定时间。 */
const AUTO_LOAD_START_DELAY_MS = 900;
/** 离底视口锚定：备选锚点数量（折叠/合并会把首选锚点项并进 `worked-*` 组）。 */
const VIEW_ANCHOR_MAX = 4;
/** 距上次 scroll 事件多久内算「视口在运动中」（惯性/手势/滚轮未停）。 */
const VIEW_ANCHOR_QUIET_MS = 160;
/** 运动中只修这个像素以上的位移（小位移里可能混着 compositor 尚未上报的用户位移）。 */
const VIEW_ANCHOR_MOVING_MIN_PX = 24;

// ── 定位事务（jump lock）常量：点击吸顶提问胶囊 / searchHighlight 自动定位共用 ──
/** 顶部留白（与 QuestionPin 旧口径的 12px 一致）。 */
const JUMP_TOP_PAD = 12;
/** 落位容差（验收口径 12±8px）。 */
const JUMP_TOLERANCE_PX = 8;
/** 连续在容差内多少帧判定「落定」。 */
const JUMP_STABLE_FRAMES = 3;
/** 飞行硬上限：到点强制一次瞬时校正（系统级打断平滑动画的确定性收口）。 */
const JUMP_FLIGHT_MS = 900;
/** 落定后的抗漂移 hold：期间内容变化只瞬时对齐、不再起新动画。 */
const JUMP_HOLD_MS = 1500;
/** 重定向上限：内容连续变化时重新起动画的预算，防抖动循环。 */
const JUMP_MAX_RETARGETS = 6;
/** 内容坐标漂移多少像素才算「目标被内容高度变化挪动」→ 重新定向。 */
const JUMP_DRIFT_MIN_PX = 4;
/** 短距（<该值）直接瞬移而不起平滑动画。 */
const JUMP_INSTANT_PX = 48;
/** 动画停住多少帧（≈100ms）仍偏离容差 → 判定动画被腰斩并重新定向。 */
const JUMP_STALL_FRAMES = 6;
/** 目标节点持续缺失多久后补一次 loadOlder 续命（与 searchHighlight 重试同量级）。 */
const JUMP_MISSING_LOAD_OLDER_MS = 300;
/** search-flash 闪烁时长（观感与旧实现一致）。 */
const JUMP_HIGHLIGHT_MS = 2000;

// ── 列表兜底重试常量：连接建立晚于挂载（认证 / 退避）时补拉会话列表 ──
/** 首次补拉延迟。 */
const LIST_RETRY_BASE_MS = 2500;
/** 退避上限（指数增长到顶即停在此值）。 */
const LIST_RETRY_MAX_MS = 20_000;
/** 总尝试次数预算；用尽后交给用户手势 / 下次回前台。 */
const LIST_RETRY_MAX_TRIES = 8;

/** 定位事务状态：begin 后由看门狗推进 flight → settle → hold → release。 */
type JumpAlign = 'start' | 'center';
type JumpPhase = 'idle' | 'flight' | 'settle' | 'hold';
interface JumpLock {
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
  /** 当前挂着高亮的节点（同一节点不重挂；换目标/释放前先摘干净，见 flashJumpNode）。 */
  flashNode: HTMLElement | null;
}

/** 事务释放原因：决定收尾时是否落盘落点、是否保留离底态。 */
type JumpReason =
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
const AUTO_LOAD_NEXT_DELAY_MS = 260;
const AUTO_LOAD_ERROR_DELAY_MS = 900;

/** 首屏韧性补拉的节拍：2.5s 快档打满 N 次后转慢档继续补（**不停手**），
 *  入口见「消息韧性」effect。 */
const FIRST_PAINT_RETRY_FAST_MS = 2_500;
const FIRST_PAINT_RETRY_FAST_TRIES = 12;
const FIRST_PAINT_RETRY_SLOW_MS = 15_000;

/** 本机队列自动重派：5s tick 扫描队首；失败按 5s→10s→…→120s 指数退避，
 *  慢链路下不再卡死也不再死循环刷屏。 */
const LOCAL_QUEUE_TICK_MS = 5_000;
const LOCAL_QUEUE_RETRY_MAX_MS = 120_000;

/** 触屏设备（粗指针）：虚拟键盘没有 Shift，若拦截 Enter 发送则换行永无入口——
 *  触屏上 Enter 不拦截（浏览器原生插入换行），发送只走右侧发送钮。 */
const TOUCH =
  typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

/** 引擎显示名 —— 单一真源是 `@shared/types` 的 `ENGINE_LABELS`。
 *  本文件原持一份「精简拷贝」，与真源在 5 个引擎上不一致（Kimi/Kimi Code、
 *  OpenCode/opencode、OMP/Oh My Pi、Claude/Claude Code、DSH/DeepSeek Harness）。
 *  移动端 EngineId 是 string 别名，故断言放宽；未知引擎由调用处 `?? engine` 兜底。 */
const ENGINE_DISPLAY = ENGINE_LABELS as Record<string, string>;

/** 千分位分组（仅用于切引擎预检决策框里的 token/窗口数字）：钉死 en-US 格式，
 *  避免设备 locale 不同导致同一数值在两端显示不一致。 */
function groupDigits(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** 桥接气泡（派发中乐观占位）的 id 前缀：`steer-<队列项id>`（引导消费桥接）与
 *  `disp-<队列项id>`（派发消费桥接）。它们是**本地派生 id**，与主进程权威 id
 *  （队列项 id 本身 / 派发时新建的 uuid）结构上不可能相等 —— 回退这类气泡必然
 *  报「未找到该提问」（2026-10-01 幽灵提问事故的移动端同族形态）。
 *  判据与生成点（`bridgeId`）同源，新增前缀必须同步这里。 */
const BRIDGE_BUBBLE_PREFIXES = ['steer-', 'disp-'] as const;
function isBridgeBubbleId(id: string): boolean {
  return BRIDGE_BUBBLE_PREFIXES.some((p) => id.startsWith(p));
}

/** 「正文全留」档的取舍文案（预检 keepProseFit 的**唯一**消费点，与桌面同键同口径）。
 *  返回 '' = 该档不可用（窗口未知没有预算分母，主进程不给 keepProseFit）或预检缺席。
 *  句子按**真实取舍**拼：一条不裁 / 裁了几条 / 正文自身超窗 / 尾部截断 / 子代理保底
 *  —— 不含图片转写时，框里说保留多少条、主进程切完就是多少条（同一个
 *  serializeHistoryFitted）；含图会话（historyImagesBridged）另有转写描述占用同一预算，
 *  故上面的条数是**上界**，此时多拼一句披露（切后分割线报真值）。 */
function keepProseFitDetail(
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
    // 含图会话：上面的保留条数只是上界（预检不跑转写，fork 会跑并占用同一预算）。
    fit.historyImagesBridged ? t('engineSwitchOverKeepProseUpperBound') : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** 持久化水合竞态兜底：数组字段若被旧版本 localStorage 覆盖为对象/缺失，
 *  选择器必须返回稳定引用，否则 useSyncExternalStore 会无限重渲染。 */
const EMPTY_ARR: never[] = [];

// ── 切会话滚动位置记忆（同桌面 ChatView）─────────────────────
// 模块级 LRU Map：记住每个会话离开时的滚动位置，切回时恢复。
// 只保留最近 50 个会话的位置，防止内存无限增长。
const SCROLL_CACHE_MAX = 50;
interface ScrollSnapshot {
  ratio: number;
  wasAtBottom: boolean;
}
const scrollCache = new Map<string, ScrollSnapshot>();
function saveScrollPos(id: string, el: HTMLElement, atBottom: boolean): void {
  // 定位事务进行中（视口处于「飞往落点」的中间态）不落盘离底位置：此时 ratio 是半程值，
  // 切会话往返还回半程 —— 由事务统一闸掉，释放时再补一次最终落点（见 cancelJump）。
  // 标志与读取方（消息流子组件）共用 services/jumpLockSignal，见该模块注释。
  if (isJumpLockActive() && !atBottom) return;
  const maxScroll = el.scrollHeight - el.clientHeight;
  const ratio = maxScroll > 0 ? el.scrollTop / maxScroll : 1;
  scrollCache.delete(id); // 重新插入以刷新 insertion order（LRU）
  scrollCache.set(id, { ratio, wasAtBottom: atBottom });
  if (scrollCache.size > SCROLL_CACHE_MAX) {
    const oldest = scrollCache.keys().next().value!;
    scrollCache.delete(oldest);
  }
}

/** 触发钮锚点：返回抵掉按钮自身按压回弹（active:scale-*）中间态的静止布局几何。
 *  getBoundingClientRect() 含元素自身 transform，按压过渡（150ms）期间每次采样都不同；
 *  弹层开启期间会话页会持续重渲染（流式输出 / 键盘避让），逐次采样会让弹层先偏 1~2px
 *  再回落——用户看到的「弹层稍微左右移动一下」。offsetWidth/Height 取布局盒（不含
 *  transform），据此把中心缩放偏差折回静止态，几何在整个开启期间恒定。 */
function anchorPoint(el: HTMLElement | null): { top: number; left: number; bottom: number; right: number } | null {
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

/** 测量式锚定浮层几何（契约 101 / 175 单一真源）：贴锚点**上方**弹出、左缘与锚点对齐
 *  向右展开，`bottom` 用 `window.innerHeight - a.top` 折算 —— 布局视口随软键盘收缩时
 *  （Android `interactive-widget=resizes-content`）innerHeight 与锚点一起变小，浮层天然
 *  仍贴在按钮上方。
 *
 *  锚点不可用时返回 `null`（调用方自行决定兜底位或保持原位），**绝不返回空对象冒充成功**。
 *  这里比 `anchorPoint` 的 `!el` 判据更严一档：元素存在但尚未布局（`display:none` /
 *  切会话瞬间）时 `getBoundingClientRect()` 给的是 NaN 矩形，`anchorPoint` 的 `fix()`
 *  只把偏差折成 0、不会让 NaN 变有限 —— 直接算下去会写出 `bottom: NaNpx` 这种无效声明
 *  （内核静默丢弃 → 卡片掉回遮罩左上角，正是契约 101 点名的「跑顶」）。 */
function popupAboveAnchor(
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

/** 顶栏「执行中」胶囊的时长位（替代该阶段的「执行中」文字）。
 *
 *  锚点 = 主进程投影的**已流逝毫秒**（收帧那一刻对表），显示值按本地时钟外推 ——
 *  双端时钟不保证对齐（契约 44：严禁裸减对方时钟），本地只负责「从对表点起每秒
 *  加一秒」。锚点缺失（旧桌面 / 引擎未回状态 / 无活跃回合）回落原「执行中」文字：
 *  宁可显示语义、绝不显示可能失真的数字。
 *
 *  **同回合只前进不后退**（2026-10-06 真机报障「连上后时间跳变」）：跨端链路乱序
 *  可达，断线窗口排队的旧帧会在重连后补投 —— 旧锚点落到已跑很久的画面上就是
 *  时间倒流。故以 `turnClockId` 为回合身份：id 相同则**只接受更大的锚点**（迟到
 *  旧帧整帧丢弃，连重锚都不做，防外推基准被拽回过去）；id 变化 = 换回合，允许
 *  回表到小值。
 *
 *  `stale`（未连接 = 推送已断、数字只靠本地外推）降为 ink-faint：时长仍可信但
 *  **未与主进程对账**，视觉上明示「这是本端估算」。
 *
 *  组件只在「执行」分支挂载（派发中/排队中/启动中各有自己的文字），故锚点天然
 *  随每次进入执行态重置，不需要跨回合失效逻辑。 */
function TurnElapsedLabel({
  elapsedMs,
  turnId,
  stale,
  fallback,
}: {
  elapsedMs: number | undefined;
  turnId: string | undefined;
  stale: boolean;
  fallback: string;
}): JSX.Element {
  const [, tick] = useState(0);
  // 渲染期重锚（React 官方「派生 state」模式）：新帧到达即重新对表。
  const anchorRef = useRef<{ id: string | undefined; src: number | undefined; at: number }>({
    id: turnId,
    src: elapsedMs,
    at: Date.now(),
  });
  const a = anchorRef.current;
  if (turnId !== a.id) {
    // 换回合（或从「无锚点」进入有锚点）：重新起表，允许回表。
    anchorRef.current = { id: turnId, src: elapsedMs, at: Date.now() };
  } else if (elapsedMs !== undefined && (a.src === undefined || elapsedMs > a.src)) {
    // 同回合：只在锚点前进时对表；迟到的更小锚点整帧忽略（不倒流、不重锚）。
    anchorRef.current = { id: turnId, src: elapsedMs, at: Date.now() };
  }
  const anchor = anchorRef.current;
  useEffect(() => {
    if (anchor.src === undefined) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [anchor.src, anchor.id]);
  if (anchor.src === undefined) return <>{fallback}</>;
  return (
    <span className={`font-mono tabular-nums${stale ? ' opacity-60' : ''}`}>
      {fmtTurnElapsed(anchor.src + (Date.now() - anchor.at))}
    </span>
  );
}

export default function SessionPage({ sessionId, archivedView = false }: { sessionId: string; archivedView?: boolean }): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const isZh = locale === 'zh';
  const sessions = useRemoteStore((s) => (Array.isArray(s.sessions) ? s.sessions : (EMPTY_ARR as never)));
  const races = useRemoteStore((s) => (Array.isArray(s.races) ? s.races : (EMPTY_ARR as never)));
  const archivedSessions = useRemoteStore((s) => (Array.isArray(s.archivedSessions) ? s.archivedSessions : (EMPTY_ARR as never)));
  const archivedLoaded = useRemoteStore((s) => s.archivedLoaded ?? false);
  const refreshArchivedSessions = useRemoteStore((s) => s.refreshArchivedSessions);
  const restoreArchivedSession = useRemoteStore((s) => s.restoreArchivedSession);
  const deleteArchivedSession = useRemoteStore((s) => s.deleteArchivedSession);
  const crons = useRemoteStore((s) => (Array.isArray(s.crons) ? s.crons : (EMPTY_ARR as never)));
  const runtimeBySession = useRemoteStore((s) => s.runtimeBySession);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const streamBySession = useRemoteStore((s) => s.streamBySession);
  const messagesInvalidated = useRemoteStore((s) => s.messagesInvalidated[sessionId] ?? 0);
  const showToast = useRemoteStore((s) => s.showToast);
  const settings = useRemoteStore((s) => s.settings);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const renameSession = useRemoteStore((s) => s.renameSession);
  const pinSession = useRemoteStore((s) => s.pinSession);
  const lockSession = useRemoteStore((s) => s.lockSession);
  const archiveSession = useRemoteStore((s) => s.archiveSession);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  // ── 权威归档状态校验 ──
  // 1. 若会话已存在于活跃 sessions 列表中，证明会话未归档或已还原，绝不能被 URL 历史栈残留的 ?archive=1 误导；
  // 2. 若会话存在于 archivedSessions 列表中，确认为归档只读会话；
  // 3. 否则 fallback 至 URL 参数 archivedView。
  const isLiveActive = sessions.some((s) => s.id === sessionId);
  const isArchived = archivedSessions.some((s) => s.id === sessionId);
  const effectiveArchivedView = isLiveActive ? false : isArchived ? true : archivedView;

  useEffect(() => {
    // 自动纠偏：若路由带有 ?archive=1 但会话真实状态为活跃（如刚被还原），
    // 立即以 replaceState 抹除 ?archive=1，防止后退键再次回溯到已失效的只读历史帧。
    if (archivedView && isLiveActive) {
      history.replaceState(null, '', `#session/${sessionId}`);
    }
  }, [archivedView, isLiveActive, sessionId]);

  /** 归档只读页使用 archivedLoaded 作为可渲染门槛（普通页仍看 sessionsLoaded）。 */
  const listLoaded = effectiveArchivedView ? archivedLoaded : sessionsLoaded;
  const connState = useRemoteStore((s) => s.connState);
  const deviceToken = useRemoteStore((s) => s.deviceToken);
  const setRuntime = useRemoteStore((s) => s.setRuntime);
  const queue = useRemoteStore((s) => s.queues[sessionId]);
  const consumedQueuedList = useRemoteStore((s) => s.consumedQueued[sessionId]);
  const activeRace = useMemo(() => activeMobileRace(races, sessionId), [races, sessionId]);
  const hasRace = activeRace != null;
  // 画面观测：能力投影（settings.screencast）决定入口显隐；acting 投影经 useLinger
  // 驻留驱动 Pill（瞬逝 acting 直挂会一闪而过来不及点）。
  const liveActivity = useRemoteStore((s) => s.toolActivity[sessionId]);
  const liveCap = settings?.screencast;
  const liveCapable = !!liveCap && (liveCap.browserEnabled || liveCap.computerEnabled);
  const liveActingNow = !!(liveActivity?.browser?.acting || liveActivity?.computer?.acting);
  const livePillLinger = useLinger(liveActingNow, LIVE_PILL_LINGER_MS);
  const showLivePill = liveCapable && livePillLinger;
  const sessionRaces = useMemo(
    () => (races ?? []).filter((r) => r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId)).sort((a, b) => b.updatedAt - a.updatedAt),
    [races, sessionId],
  );
  const unfinishedRace = useMemo(
    () => sessionRaces.find((r) => r.stage !== 'done' && r.stage !== 'config'),
    [sessionRaces],
  );
  const lastFinishedRace = useMemo(
    () => sessionRaces.find((r) => r.stage === 'done'),
    [sessionRaces],
  );
  const enqueueTo = useRemoteStore((s) => s.enqueueTo);
  const removeQueued = useRemoteStore((s) => s.removeQueued);
  const moveQueued = useRemoteStore((s) => s.moveQueued);
  const setQueuedSteering = useRemoteStore((s) => s.setQueuedSteering);
  const applyQueuedSnapshot = useRemoteStore((s) => s.applyQueuedSnapshot);
  const dismissConsumedQueued = useRemoteStore((s) => s.dismissConsumedQueued);
  const draft = useRemoteStore((s) => s.drafts[sessionId] ?? '');
  const setDraft = useRemoteStore((s) => s.setDraft);
  const draftImages = useRemoteStore((s) => s.draftImages[sessionId]);
  const setDraftImages = useRemoteStore((s) => s.setDraftImages);
  // 文件引用魔法贴草稿（按会话；发送时正文拼装标记 + fileAttachments 通道）。
  const draftFiles = useRemoteStore((s) => s.draftFiles[sessionId]);
  const setDraftFiles = useRemoteStore((s) => s.setDraftFiles);
  // 文字草稿持久化；图片草稿按会话留在 store —— 切换对话再切回不丢。
  const input = draft;
  const setInput = (v: string): void => setDraft(sessionId, v);
  /** 工作区文件预览「添加到对话」：文件引用/选区引用片段追加进草稿（空行分隔）。
   *  经 getState() 读最新草稿，规避长驻回调闭包里的过期值。 */
  const appendDraftSnippet = useCallback(
    (snippet: string): void => {
      const cur = useRemoteStore.getState().drafts[sessionId] ?? '';
      setDraft(sessionId, cur ? `${cur}\n\n${snippet}` : snippet);
      showToast(isZh ? '已添加到输入框' : 'Added to draft');
    },
    [sessionId, setDraft, showToast, isZh],
  );
  /** 文件预览「添加到对话」魔法贴通道：文件引用落成输入框胶囊（同路径允许多次
   *  引用，与桌面 ChipInput 同契约）；软上限对齐 RPC MAX_FILE_ATTACHMENTS。 */
  const addDraftFileRef = useCallback(
    (ref: DraftFileRef): void => {
      const cur = useRemoteStore.getState().draftFiles[sessionId] ?? [];
      if (cur.length >= MAX_FILE_CHIPS) {
        showToast(t('fileRefLimit'));
        return;
      }
      setDraftFiles(sessionId, [...cur, ref]);
      showToast(t('addedToDraft'));
    },
    [sessionId, setDraftFiles, showToast, t],
  );
  // STT 多个 final 连续到达时，用 ref 拿到最新草稿，避免互相覆盖。
  const sttInputRef = useRef(input);
  sttInputRef.current = input;
  /** 当前渲染的会话 id（长驻回调里判断归属会话是否就是当前会话，规避闭包过期）。 */
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // ── 斜线命令菜单（桌面 Composer.slashOpen 同触发条件）──
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  const slashQuery = /^\/[^\s]*$/.test(input) ? input.slice(1) : null;
  const slashOpen = slashQuery !== null && slashDismissed !== input;
  const images = draftImages ?? [];
  const fileChips = useMemo(() => draftFiles ?? [], [draftFiles]);
  const setImages = useCallback(
    (update: Parameters<typeof setDraftImages>[1]): void => {
      setDraftImages(sessionId, update);
    },
    [sessionId, setDraftImages],
  );
  /** 移除一张图片草稿（撤销 blob 预览 URL + 出列）。主输入卡与长文抽屉共用同一份
   *  行为，防两处各自实现漂移（双端同构）。 */
  const removeDraftImage = useCallback(
    (previewUrl: string): void => {
      haptics.impact('light');
      if (previewUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
      }
      setImages((list) => list.filter((x) => x.previewUrl !== previewUrl));
    },
    [setImages],
  );
  // F5 直达：连接就绪但列表未拉到（挂载时连接尚未建立）→ 立即补拉，防卡同步。
  useEffect(() => {
    if (connState !== 'ready') return;
    if (effectiveArchivedView) {
      // 归档会话可能刚被桌面还原/删除：每次进入都刷新一次归档投影。
      void refreshArchivedSessions();
      return;
    }
    // 与 `client.onRefresh` 同源：`connState → ready` 紧跟在认证成功之后，两处会各打一轮
    // refreshAll（一次 flap ≈ 12 个请求）→ 走同一个合并节流收口（见 remoteStore 的
    // scheduleAutoRefreshAll）。首次调用（lastAt 陈旧）仍是立即执行，不损首屏。
    if (!sessionsLoaded) scheduleAutoRefreshAll('conn-ready');
  }, [connState, sessionsLoaded, effectiveArchivedView, archivedLoaded, refreshAll, refreshArchivedSessions]);
  // 进入会话时对账该会话相关的赛马状态（未完成/中断/角色身份）
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  useEffect(() => {
    if (connState === 'ready' && sessionId) {
      void refreshRaces(sessionId);
    }
  }, [connState, sessionId, refreshRaces]);
  // 同步兜底重试：连接建立晚于挂载时（认证/退避）补拉，直到列表落地。
  // **退避而非固定 2.5s**：失败若来自限流（桌面令牌桶见底）或链路抖动，匀速重试会
  // 与限流互相点火 —— 每轮 refreshAll 又打出 6+ 个请求，把刚回填的令牌立刻抽干，
  // 于是「永远重试、永远失败」（2026-10-07 真机实测：单窗 145 次被限流、连接被拖到
  // rttMax 3095ms 后以 1006 断开）。成功即由 sessionsLoaded/archivedLoaded 变化
  // 卸载本 effect，无需手动停表。
  useEffect(() => {
    const loaded = effectiveArchivedView ? archivedLoaded : sessionsLoaded;
    if (loaded || !deviceToken) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 卸载/作废闸（沿同文件 `session.changesList`、`session.getQueued` 两处 effect 的既有约定）：
    // cleanup 只能清掉**当前已触发**的那个计时器 id；若依赖恰在 `tick` 的 await 中变化，
    // cleanup 清的是空操作，而 tick 恢复后排出的是**新 id**，无人再清 → 双环并存。
    let disposed = false;
    const tick = async (): Promise<void> => {
      tries += 1;
      try {
        await (effectiveArchivedView ? refreshArchivedSessions() : refreshAll('list-retry'));
      } catch {
        /* 静默：失败按退避续试 */
      }
      if (disposed || tries >= LIST_RETRY_MAX_TRIES) return;
      const delay = Math.min(LIST_RETRY_MAX_MS, LIST_RETRY_BASE_MS * 2 ** (tries - 1));
      timer = setTimeout(() => void tick(), delay);
    };
    timer = setTimeout(() => void tick(), LIST_RETRY_BASE_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [sessionsLoaded, effectiveArchivedView, archivedLoaded, deviceToken, refreshAll, refreshArchivedSessions]);
  /** 已加载消息窗口（可能从历史中间开始；start 为 items[0] 的全局下标）。 */
  const [msgWindow, setMsgWindow] = useState<MessageWindow>(() => emptyWindow(sessionId));
  const windowRef = useRef<MessageWindow>(msgWindow);
  windowRef.current = msgWindow;
  const messages = msgWindow.items;
  /** 新前插消息 id：只给这一批挂 history-row-in，避免整列表重播动画。 */
  const [prependFreshIds, setPrependFreshIds] = useState<Set<string>>(() => new Set());
  /** 首次消息拉取是否成功完成：区分「加载中」与「空会话」——新会话零消息，
   *  只看 items.length === 0 会把空会话永远画成加载态。 */
  const [tailLoaded, setTailLoaded] = useState(false);
  /** 回前台对账同步状态：syncing=正在拉最新；error=超时/失败可点击重试。 */
  const [syncState, setSyncState] = useState<'idle' | 'syncing' | 'error'>('idle');
  const lastSyncStateRef = useRef<'syncing' | 'error'>('syncing');
  if (syncState !== 'idle') lastSyncStateRef.current = syncState;
  const shownSyncState = syncState !== 'idle' ? syncState : lastSyncStateRef.current;
  const searchHighlight = useRemoteStore((s) => s.searchHighlight);
  /** 乐观回显：发送成功即上屏（id = 服务端 messageId），refetch 拉到同 id 后移除。
   *  previews 记录本机待发图片的本地预览（历史投影只回传 imageCount）。 */
  const [pending, setPending] = useState<RemoteMessage[]>([]);
  // 阶梯对账等回调里需要读最新 pending（state 闭包会过期）。
  const pendingRef = useRef<RemoteMessage[]>([]);
  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  const [previews, setPreviews] = useState<Record<string, string[]>>({});
  /** 历史用户消息图片 data URL（session.getUserImages 拉取，按 messageId 缓存）。 */
  const [userImages, setUserImages] = useState<Record<string, string[]>>(() => getCachedUserImages(sessionId) ?? {});
  /** 输入框缩略图点击后的全屏预览索引（多图共用灯箱可左右滑动切换；index=null 即关闭）。 */
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  /** busy 路径 session.enqueue 的 RPC 在途锁：防快速连点产生重复排队项。 */
  const [enqueuing, setEnqueuing] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  // dsh 模式清单（切引擎菜单把 dsh 展开为模式子项时用；懒拉，见下方 effect）。
  const [dshPresets, setDshPresets] = useState<Array<{ id: string; label?: string; description?: string; isDefault?: true }>>([]);
  const [showEnginePicker, setShowEnginePicker] = useState(false);
  const [showWs, setShowWs] = useState(false);
  const [wsMeta, setWsMeta] = useState<SafeSessionMeta | null>(null);
  const [showFiles, setShowFiles] = useState(false);
  const [filesInitialTab, setFilesInitialTab] = useState<'files' | 'changes'>('files');
  const [forking, setForking] = useState(false);
  const [forkingEngine, setForkingEngine] = useState<string | null>(null);
  /** 切引擎**预检**在途目标（engineId）—— 与 forkingEngine 同域的单飞锁。
   *  预检虽是无副作用的纯测量，但它是决策的输入：放第二次点击进来会出现「A 弹决策框
   *  + B 直接 fork」的并发，或决策框载荷被后一次覆盖（fork 的目标与看到的数字不符）。
   *  ref 是**同步真源**（同一 tick 内的重复点击也挡得住，state 要等重渲染才可见）；
   *  state 只驱动 UI（引擎面板禁用/进行中指示）。两者同置同清，不各自演化。 */
  const engineSwitchPlanningRef = useRef<string | null>(null);
  const [engineSwitchPlanning, setEngineSwitchPlanning] = useState<string | null>(null);
  const setEngineSwitchPlanningBoth = (engineId: string | null): void => {
    engineSwitchPlanningRef.current = engineId;
    setEngineSwitchPlanning(engineId);
  };
  /** 切引擎预检判 over（全量装不下目标窗口）时的决策框：不静默裁剪，交用户在
   *  「取消 / 仅带最近 N 轮」里显式选。
   *  载荷与开关**分开**存：ConfirmDialog 离场期（open=false 后仍挂载约 160ms）
   *  要用同一份载荷渲染，边关边把数字清成占位符会看见文案跳变。 */
  const [engineSwitchOver, setEngineSwitchOver] = useState<{ engineId: string; plan: RemoteEngineSwitchPlan; agentPreset?: string } | null>(null);
  const [engineSwitchOverOpen, setEngineSwitchOverOpen] = useState(false);
  const [showMore, setShowMore] = useState(false);
  // 归档只读页：还原/删除管理动作（删除走 ConfirmDialog 二次确认）。
  const [archivedBusy, setArchivedBusy] = useState(false);
  const [confirmArchivedDelete, setConfirmArchivedDelete] = useState(false);
  const [showExpandedInput, setShowExpandedInput] = useState(false);
  const [raceFireOpen, setRaceFireOpen] = useState(false);
  const [showPlanTip, setShowPlanTip] = useState(false);
  const [showGoalTip, setShowGoalTip] = useState(false);
  const [showExport, setShowExport] = useState(false);
  // 标题操作菜单（⋯）+ 重命名编辑弹层
  const [showTitleMenu, setShowTitleMenu] = useState(false);
  const [showRename, setShowRename] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [manualSyncing, setManualSyncing] = useState(false);
  const handleManualRefresh = async (): Promise<void> => {
    if (manualSyncing || foregroundSyncBusyRef.current) return;
    haptics.impact('light');
    setManualSyncing(true);
    if (connState !== 'ready') {
      client.forceReconnect();
      const ready = await client.waitReady(15_000);
      if (!ready) {
        setManualSyncing(false);
        haptics.notification('error');
        showToast(t('failed'));
        return;
      }
    }
    const minSpin = new Promise<void>((resolve) => setTimeout(resolve, 600));
    try {
      const ok = await syncForeground();
      await Promise.allSettled([
        refreshSessions().catch(() => undefined),
        loadRuntime(sessionId).then((rt) => {
          if (rt) setRuntime(sessionId, rt);
        }).catch(() => undefined),
        refreshQueuedSnapshot().catch(() => undefined),
        client.pingOnce().catch(() => undefined),
      ]);
      await minSpin;
      if (ok) {
        haptics.notification('success');
      } else {
        haptics.notification('error');
        showToast(t('failed'));
      }
    } catch {
      haptics.notification('error');
      showToast(t('failed'));
    } finally {
      setManualSyncing(false);
    }
  };
  const [showUsageSheet, setShowUsageSheet] = useState(false);
  // 远程终端全屏覆盖层（桌面 dock 终端的远程对等物）
  const [showTerm, setShowTerm] = useState(false);
  // 实时画面观测层（browser/computer 远程推流 + 触控接管）
  const [showLive, setShowLive] = useState(false);
  // 分支对话全屏覆盖层（乐观更新）：visible 控制挂载（点击即 true，层内
  // loading），sidechat 为 sidechat.open 返回的分支投影（幂等：同父已有活分支
  // 直接复用）；opening = RPC 在途。失败保持挂载，层内错误卡 + 重试。
  const [sidechat, setSidechat] = useState<SidechatOpenResult | null>(null);
  const [sidechatOpening, setSidechatOpening] = useState(false);
  const [sidechatVisible, setSidechatVisible] = useState(false);
  // ref 同步翻转：异步回调（RPC 迟到返回）据此判「用户已关层」丢弃结果，且
  // 不受渲染时机影响。
  const sidechatVisibleRef = useRef(false);
  const sidechatOpeningRef = useRef(false);
  // 定时任务弹层：查看/配置对话绑定任务
  const [showCron, setShowCron] = useState(false);
  const [cronInitialCreate, setCronInitialCreate] = useState(false);
  const sessionCrons = useMemo(() => crons.filter((c) => c.sessionId === sessionId), [crons, sessionId]);
  // ── STT 语音识别状态机 ──
  const [sttActive, setSttActive] = useState(false);
  const [sttReady, setSttReady] = useState(false);
  const [sttFinalText, setSttFinalText] = useState('');
  const [sttInterim, setSttInterim] = useState('');
  const [sttVolume, setSttVolume] = useState(0);
  const sttClientRef = useRef<VoiceClientHolder | null>(null);
  const sttEpochRef = useRef(0);
  const sttActiveRef = useRef(false);
  /** 语音书写归属会话：识别文本只属于发起录音的那个会话——切会话后（组件实例复用，
   *  App.tsx 以 key={route.page} 渲染 session→session 不重挂）结算仍必须写回该会话草稿，
   *  绝不串写到切换后的新会话，导致当前输入框空等（用户现象「识别文字没了/没回写」）。 */
  const sttOwnerSessionRef = useRef(sessionId);
  /** 收尾冲刷在途：stop() 已发出、等待服务端回冲最后稳态结果（onStopped/兜底超时结算）。 */
  const sttFinishingRef = useRef(false);
  const sttFlushTimerRef = useRef<number | null>(null);
  /** 新分句开始时被提升结算的 interim 文本（服务端漏发 final 的兜底），用于迟到 final 去重。 */
  const sttLastPromotedRef = useRef('');
  const sttFinalTextRef = useRef('');
  const sttInterimRef = useRef('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const expandedInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sttSelectionRef = useRef<TextSelection | null>(null);
  /** 主输入框/长文框最近一次「用户落点」：只由 select/click/keyup/编辑事件写入，
   *  程序化 focus 不写（否则自动聚焦的 0 会被当成用户意图）。 */
  const inputCaretRef = useRef<CaretHint | null>(null);
  /** 打开长文放大框瞬间的光标快照（null = 原输入框无可用落点 → 落到末尾）。 */
  const expandCaretRef = useRef<CaretHint | null>(null);

  /** 实时记录用户在输入框（主输入框或长文放大框）中的光标/选区位置 */
  const recordSelection = useCallback((targetEl?: HTMLTextAreaElement | null) => {
    const el = targetEl ?? (showExpandedInput ? expandedInputRef.current : inputRef.current);
    if (el) {
      sttSelectionRef.current = {
        start: el.selectionStart,
        end: el.selectionEnd,
      };
    }
  }, [showExpandedInput]);

  /** 记用户落点（长文放大框打开时继承它） */
  const rememberInputCaret = useCallback((el: HTMLTextAreaElement) => {
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : 0;
    inputCaretRef.current = { start, end: typeof el.selectionEnd === 'number' ? el.selectionEnd : start };
  }, []);

  /** 用户驱动的光标/选区事件统一出口：同时喂 STT 落点与长文框继承落点 */
  const trackCaret = useCallback((el: HTMLTextAreaElement) => {
    recordSelection(el);
    rememberInputCaret(el);
  }, [recordSelection, rememberInputCaret]);

  /** 打开长文放大框：光标跟随原输入框（聚焦时取实时选区，否则用最近用户落点）；
   *  两者都没有（从未聚焦/从未落点）→ 交给弹层落到末尾，绝不回到开头。 */
  const openExpandedInput = useCallback((): void => {
    const el = inputRef.current;
    const live: CaretHint | null =
      el && document.activeElement === el && typeof el.selectionStart === 'number'
        ? { start: el.selectionStart, end: typeof el.selectionEnd === 'number' ? el.selectionEnd : el.selectionStart }
        : null;
    expandCaretRef.current = live ?? inputCaretRef.current;
    setShowExpandedInput(true);
  }, []);

  /** 长文放大框 textarea 的挂载钩子（身份稳定：避免父级重渲染换 ref 身份时把用户光标抢回初始落点）。 */
  const setExpandedTextareaEl = useCallback((node: HTMLTextAreaElement | null): void => {
    expandedInputRef.current = node;
    if (node) applyExpandCaret(node, expandCaretRef.current);
  }, []);

  // 转写预览实时文本：已确认的句子与正在说的词流式拼接，展示在浮层中，不回显到输入框
  const sttLiveText = useMemo(() => {
    const parts = [sttFinalText.trim(), sttInterim.trim()].filter(Boolean);
    return parts.join(' ');
  }, [sttFinalText, sttInterim]);

  /** 结算语音输入：收集已识别分句与 interim 文本（含收尾冲刷窗口内迟到的稳态结果），
   *  插入至光标所在位置并恢复光标。幂等——文本已清空后重复调用退化为原样返回。 */
  const completeVoiceFinish = useCallback((explicitBase?: string): string => {
    sttEpochRef.current += 1;
    sttActiveRef.current = false;
    sttFinishingRef.current = false;
    if (sttFlushTimerRef.current !== null) {
      clearTimeout(sttFlushTimerRef.current);
      sttFlushTimerRef.current = null;
    }
    // 同步结算路径（发送/重开/切会话/卸载）客户端可能仍在录音：必须停止采集释放麦克风。
    // 冲刷在途时为无害重入（stop 幂等，迟到的 onStopped 已被上方 epoch 封死）。
    sttClientRef.current?.stop();
    const voiceParts = [sttFinalTextRef.current.trim(), sttInterimRef.current.trim()].filter(Boolean);
    const voiceText = voiceParts.join(' ');
    // 结算目标恒为语音归属会话：长驻回调（onStopped/兜底定时器/切会话清理）可能晚于会话
    // 切换触发，必须写回发起录音的会话草稿；base 取 store 最新草稿而非闭包/ref 快照。
    const ownerSessionId = sttOwnerSessionRef.current;
    const base = explicitBase !== undefined
      ? explicitBase
      : (useRemoteStore.getState().drafts[ownerSessionId] ?? '');
    let next = base;

    if (voiceText) {
      const spliceRes = spliceVoiceText(base, sttSelectionRef.current, voiceText);
      next = spliceRes.text;
      // 归属会话即当前会话时才同步当前输入框 ref 与光标（跨会话时不污染当前会话落点）
      const ownerIsCurrent = ownerSessionId === sessionIdRef.current;
      if (ownerIsCurrent) sttInputRef.current = next;
      setDraft(ownerSessionId, next);
      const nextCursor = spliceRes.cursor;
      sttSelectionRef.current = { start: nextCursor, end: nextCursor };

      const targetEl = ownerIsCurrent
        ? (showExpandedInput ? expandedInputRef.current : inputRef.current)
        : null;
      if (targetEl) {
        requestAnimationFrame(() => {
          try {
            targetEl.setSelectionRange(nextCursor, nextCursor);
          } catch {
            // ignore
          }
        });
      }
    }

    setSttActive(false);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    sttFinalTextRef.current = '';
    sttInterimRef.current = '';
    sttLastPromotedRef.current = '';

    return next;
  }, [showExpandedInput, setDraft]);

  const completeVoiceFinishRef = useRef(completeVoiceFinish);
  completeVoiceFinishRef.current = completeVoiceFinish;

  /** 结束语音输入：通知客户端 stop() 并进入最长 ~600ms 的收尾冲刷窗口——期间浮层保持展示，
   *  服务端回冲的最后稳态结果仍计入 refs；窗口结束（onStopped/兜底定时器）或再次点按时由
   *  completeVoiceFinish 一次性结算落框。杜绝旧实现「先封 epoch 再 stop」把句尾冲刷结果
   *  整段丢弃，以及快速重开录音被旧 stop 定时器静默杀死的问题。 */
  const finishVoiceInput = useCallback((explicitBase?: string): string => {
    if (sttFinishingRef.current || !sttActiveRef.current) {
      // 冲刷中再点（或防御性调用）= 立即结算
      return completeVoiceFinish(explicitBase);
    }
    sttActiveRef.current = false;
    sttFinishingRef.current = true;
    sttClientRef.current?.stop();
    // onStopped 可能已同步结算（防御）；仍在冲刷中才挂兜底定时器
    if (sttFinishingRef.current) {
      // 兜底：死会话/异常下 onStopped 不会到达，窗口结束后必须强制结算
      sttFlushTimerRef.current = window.setTimeout(() => {
        sttFlushTimerRef.current = null;
        completeVoiceFinishRef.current();
      }, 800);
    }
    return explicitBase !== undefined ? explicitBase : sttInputRef.current;
  }, [completeVoiceFinish]);

  const stopVoiceInput = useCallback((): void => {
    finishVoiceInput();
  }, [finishVoiceInput]);

  const startVoiceInput = useCallback(async (): Promise<void> => {
    if (sttActiveRef.current) return;
    if (sttFinishingRef.current) {
      // 上一轮收尾冲刷未完成：先同步结算（上轮文本立即落框）再开新录音，杜绝快速重开丢字
      completeVoiceFinish();
    } else if (sttFinalTextRef.current.trim() || sttInterimRef.current.trim()) {
      // 兜底：异常路径下仍有未结算文本时先落框，绝不让新一轮录音静默抹掉已识别文字
      completeVoiceFinish();
    }
    sttActiveRef.current = true;
    // 语音书写归属锁定为发起会话：中途切会话也不改归属
    sttOwnerSessionRef.current = sessionId;
    // 开始录音前主动快照一次当前输入框光标位置
    const targetEl = showExpandedInput ? expandedInputRef.current : inputRef.current;
    if (targetEl) {
      sttSelectionRef.current = {
        start: targetEl.selectionStart,
        end: targetEl.selectionEnd,
      };
    }
    // 读 store 最新 settings，而非闭包捕获值：settings 经 RPC 异步 hydrate，
    // 冷启动直进会话页时闭包里的值可能仍是 null（会静默走错 provider）；
    // 且用户在设置页切换 provider 后本回调不会重建。同 completeVoiceFinish 的既有口径。
    const liveStt = useRemoteStore.getState().settings?.stt;
    if (!sttClientRef.current) sttClientRef.current = new VoiceClientHolder();
    const clientInstance = sttClientRef.current.acquire(liveStt?.provider);
    const epoch = ++sttEpochRef.current;
    setSttActive(true);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    sttFinalTextRef.current = '';
    sttInterimRef.current = '';
    sttLastPromotedRef.current = '';
    haptics.impact('light');

    try {
      await clientInstance.start(
        sessionId,
        {
          onReady: () => {
            if (epoch !== sttEpochRef.current) return;
            setSttReady(true);
            haptics.selection();
          },
          onInterim: (text: string, sliceType?: number) => {
            if (epoch !== sttEpochRef.current) return;
            // 新分句开始但上一分句的 final 未到达（服务端/网络漏发 slice_type=2）：
            // 先把未结算 interim 提升为 final，防止整句被新分句替换后蒸发
            if (sliceType === 0 && sttInterimRef.current.trim()) {
              const promoted = sttInterimRef.current.trim();
              sttLastPromotedRef.current = promoted;
              const prevFinal = sttFinalTextRef.current.trim();
              const nextFinal = prevFinal ? `${prevFinal} ${promoted}` : promoted;
              sttFinalTextRef.current = nextFinal;
              setSttFinalText(nextFinal);
            }
            // 服务端空文本中间帧（slice_type=1）绝不擦除已识别文本：保留最后一次非空 interim，
            // 直到 final 到达或结算落框，杜绝「识别文字凭空消失」
            if (sliceType !== 0 && !text.trim() && sttInterimRef.current.trim()) return;
            sttInterimRef.current = text;
            setSttInterim(text);
          },
          onFinal: (text: string) => {
            if (epoch !== sttEpochRef.current) return;
            const trimmed = text.trim();
            if (!trimmed) return;
            // 与刚提升结算的分句同句（服务端迟到的 final）：去重防双份
            const promoted = sttLastPromotedRef.current;
            sttLastPromotedRef.current = '';
            if (promoted && sentenceDedupeKey(trimmed) === sentenceDedupeKey(promoted)) {
              // 迟到 final 归属上一分句，当前分句的 interim 必须原样保留
              return;
            }
            // 语音输入期间不回显到输入框，仅累积并展示在语音浮层中
            const prev = sttFinalTextRef.current.trim();
            const next = prev ? `${prev} ${trimmed}` : trimmed;
            sttFinalTextRef.current = next;
            setSttFinalText(next);
            sttInterimRef.current = '';
            setSttInterim('');
            haptics.notification('success');
          },
          onVolume: (vol: number) => {
            if (epoch !== sttEpochRef.current) return;
            setSttVolume(vol);
          },
          onError: (err: Error) => {
            if (epoch !== sttEpochRef.current) return;
            showToast(err.message || '语音识别出错');
            haptics.notification('error');
            completeVoiceFinish();
          },
          onStopped: () => {
            if (epoch !== sttEpochRef.current) return;
            // 收尾冲刷窗口结束（final=1/连接关闭/600ms 到点）：结算全部识别结果落框
            completeVoiceFinish();
          },
        },
        // 仅 Vertex provider 消费（腾讯云忽略该参数，其配置由桌面签发 URL 时读取）
        resolveLiveOptions(liveStt),
      );
    } catch (err) {
      if (epoch !== sttEpochRef.current) return;
      showToast((err as Error).message || '无法启动语音识别，请检查麦克风权限');
      haptics.notification('error');
      sttActiveRef.current = false;
      setSttActive(false);
      setSttReady(false);
      setSttFinalText('');
      setSttInterim('');
      setSttVolume(0);
      sttFinalTextRef.current = '';
      sttInterimRef.current = '';
      sttLastPromotedRef.current = '';
    }
  }, [sessionId, showToast, completeVoiceFinish]);

  const toggleVoiceInput = useCallback((): void => {
    if (sttFinishingRef.current) {
      // 收尾冲刷中再点 = 立即结算落框
      completeVoiceFinish();
    } else if (sttActiveRef.current) {
      stopVoiceInput();
    } else {
      void startVoiceInput();
    }
  }, [completeVoiceFinish, startVoiceInput, stopVoiceInput]);

  useEffect(() => {
    sttActiveRef.current = false;
    sttFinishingRef.current = false;
    if (sttFlushTimerRef.current !== null) {
      clearTimeout(sttFlushTimerRef.current);
      sttFlushTimerRef.current = null;
    }
    setSttActive(false);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    sttFinalTextRef.current = '';
    sttInterimRef.current = '';
    sttLastPromotedRef.current = '';
    sttSelectionRef.current = null;
    return () => {
      // 切会话/卸载前先把在途识别（含收尾冲刷窗口）同步结算进旧会话草稿，杜绝整段丢弃
      completeVoiceFinishRef.current();
      sttEpochRef.current += 1;
      sttClientRef.current?.abort();
    };
  }, [sessionId]);
  // 标题 ⋯ 菜单 / 引擎选择 / Plan Tip / Goal Tip 的触发钮锚点（弹层按实测坐标定位，不盖按钮）
  // 注：＋ 菜单已改 CSS 锚定（relative 容器 + absolute 卡片），不再需要实测锚点 ref
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const engineBtnRef = useRef<HTMLButtonElement>(null);
  const planBtnRef = useRef<HTMLButtonElement>(null);
  const goalBtnRef = useRef<HTMLButtonElement>(null);
  // 锚定菜单进/离场动画状态机：关闭先播 pop-out，播完才卸载（防硬切）
  const moreMenu = useEnterLeave(showMore, 160);
  const planTipMenu = useEnterLeave(showPlanTip, 160);
  const goalTipMenu = useEnterLeave(showGoalTip, 160);
  const titleMenu = useEnterLeave(showTitleMenu, 160);
  const termOverlay = useEnterLeave(showTerm, 220);
  const liveOverlay = useEnterLeave(showLive, 220);
  const engineMenu = useEnterLeave(showEnginePicker, 160);
  // ── 系统返回键拦截：对话内任何弹层打开时，back 只关弹层不退出对话 ──
  useBackIntercept(showMore, () => setShowMore(false), { modal: 'more-menu' });
  useBackIntercept(showExpandedInput, () => setShowExpandedInput(false), { modal: 'expanded-input' });
  useBackIntercept(showPlanTip, () => setShowPlanTip(false), { modal: 'plan-tip' });
  useBackIntercept(showGoalTip, () => setShowGoalTip(false), { modal: 'goal-tip' });
  useBackIntercept(showTitleMenu, () => setShowTitleMenu(false), { modal: 'title-menu' });
  useBackIntercept(showTerm, () => setShowTerm(false), { modal: 'terminal' });
  useBackIntercept(showLive, () => setShowLive(false), { modal: 'live-screen' });
  useBackIntercept(showEnginePicker, () => setShowEnginePicker(false), { modal: 'engine-picker' });
  // 引擎菜单打开时懒拉 dsh 模式清单（用于把 dsh 展开为模式子项）；dsh 会话头部的
  // 模式徽标也消费它（先显示 preset id、清单到达后升级为友好名）。只在需要时拉一次：
  // 目录 RPC 冷启动可达数十秒，**全程后台、绝不阻塞渲染**，也不该在进会话时就付这个成本
  // ——只在「当前就是带 preset 的 dsh 会话」这一条上多开一个触发面。
  const headerDshPresetId = (() => {
    const cur = sessions.find((s) => s.id === sessionId);
    return cur?.engine === 'dsh' ? (cur.agentPreset ?? '') : '';
  })();
  useEffect(() => {
    if (dshPresets.length > 0) return;
    if (!showEnginePicker && !headerDshPresetId) return;
    void client
      .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', { force: false }, 60_000)
      .then((cat) => {
        const list = cat?.dsh?.presets ?? [];
        if (Array.isArray(list) && list.length) setDshPresets(list);
      })
      .catch(() => undefined);
  }, [showEnginePicker, dshPresets.length, headerDshPresetId]);
  useBackIntercept(showRename, () => setShowRename(false), { modal: 'rename' });
  useBackIntercept(showFiles, () => setShowFiles(false), { modal: 'workspace-files' });
  useBackIntercept(showWs, () => setShowWs(false), { modal: 'workspace' });
  useBackIntercept(slashOpen, () => setSlashDismissed(input), { modal: 'slash' });
  useBackIntercept(showUsageSheet, () => setShowUsageSheet(false), { modal: 'session-usage' });
  useBackIntercept(showExport, () => setShowExport(false), { modal: 'export' });
  useBackIntercept(sttActive, stopVoiceInput, { modal: 'voice-input' });
  // ── 审批/提问弹窗卡 ──
  // approvals 双源（approval.list 快照 + approval.new/resolved 推送）过滤本
  // 会话，按时间取队首；新 requestId 首次出现自动弹出（引擎阻塞等待中，同
  // 桌面 PermissionSheet 常驻语义）。用户关掉后不重复弹，流内记录行可再开。
  const approvals = useRemoteStore((s) => (Array.isArray(s.approvals) ? s.approvals : (EMPTY_ARR as never)));
  const sessionApprovals = useMemo(
    () => approvals.filter((a) => a.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt),
    [approvals, sessionId],
  );
  // 展示中的审批卡：优先取显式锚定的（流内记录行点击精确对应，多卡挂起时
  // 不串卡）；未锚定或已解决时回退队首 —— 应答成功后自动续显下一张排队卡。
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const currentApproval =
    sessionApprovals.find((a) => a.requestId === approvalId) ?? sessionApprovals[0];
  const [showApproval, setShowApproval] = useState(false);
  useBackIntercept(showApproval && !!currentApproval, () => setShowApproval(false), { modal: 'approval' });
  const seenApprovalIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const head = sessionApprovals[0];
    if (!head || seenApprovalIdsRef.current.has(head.requestId)) return;
    seenApprovalIdsRef.current.add(head.requestId);
    setApprovalId(head.requestId);
    setShowApproval(true);
  }, [sessionApprovals]);
  /** 流内记录行点击 → 打开对应审批/应答卡：requestId 精确匹配（旧缓存消息缺
   *  requestId 时退回队首）；无挂起卡则不响应（已答记录保持只读）。 */
  const openApprovalFor = useCallback(
    (requestId?: string) => {
      const hit = requestId ? sessionApprovals.find((a) => a.requestId === requestId) : sessionApprovals[0];
      if (!hit) return;
      setApprovalId(hit.requestId);
      setShowApproval(true);
    },
    [sessionApprovals],
  );
  /** 取消该提问（卡片右上角 ✕）：**必须显式传 `optionId: null`**（不是省略字段）——
   *  服务端靠 `'optionId' in params` 区分「显式取消」与「字段缺失」，省略会被判
   *  `invalid_params: optionId required`。语义与桌面 IPC 传 `undefined` 等价：
   *  适配器走 `!optionId` 分支整批取消（claude 记「用户取消」而非「用户跳过」）。 */
  const respondApproval = useCallback(
    (optionId: string | string[] | null, note?: string): Promise<unknown> => {
      const req = sessionApprovals.find((a) => a.requestId === approvalId) ?? sessionApprovals[0];
      if (!req) return Promise.resolve();
      return client.call('approval.respond', {
        sessionId: req.sessionId,
        requestId: req.requestId,
        optionId,
        note,
      });
    },
    [sessionApprovals, approvalId],
  );
  /** 计划卡片「按此计划实施」：先落标（按钮置灰防重），有挂起审批则打开审批，否则退出 plan 模式并发送实施指令。 */
  const handleImplementPlan = useCallback((msgId?: string) => {
    if (msgId) {
      // 乐观更新本地窗口状态为已实施
      void enqueueWindowUpdate((cur) => {
        if (cur.sessionId !== sessionId) return null;
        return {
          ...cur,
          items: cur.items.map((m) => (m.kind === 'text' && m.id === msgId ? { ...m, planImplemented: true } : m)),
        };
      });
      // 异步持久化到服务端
      void client.call('session.markPlanImplemented', { sessionId, messageId: msgId }, 10_000).catch(() => undefined);
    }
    if (sessionApprovals.length > 0) {
      openApprovalFor(sessionApprovals[0].requestId);
      return;
    }
    void client
      .call('session.setPlanMode', { sessionId, active: false }, 60_000)
      .then(() => {
        showToast(translate('planModeToastOff'));
        return client.call('session.send', { sessionId, text: isZh ? '按此计划实施' : 'Please implement this plan' }, 60_000);
      })
      .catch(() => showToast(translate('failed')));
    // 用模块级 translate 而非 useT() 的 t（理由同 handleCopyQuestion：t 身份每渲染
    // 都变，会把下游 streamCtx 打穿）。**isZh 必须留在 deps** —— 它决定发送文案语种。
  }, [sessionId, sessionApprovals, openApprovalFor, isZh, showToast]);
  /** 队列明细展开态：默认全量展开（不截断），header 点击整体折叠/展开。 */
  const [queueExpanded, setQueueExpanded] = useState(true);
  /** 正在请求引导的队列项（行内 spinner/禁用操作，桌面 QueuePanel 同口径）。 */
  const [steeringId, setSteeringId] = useState<string | null>(null);
  /** steer 桥接排除表：steer 撞空闲降级直发（4005）时 doSend 已自建乐观气泡，
   *  队列移除观察者不得再为该 id 补桥接气泡（防双泡）。id 一次性使用，无需清理。 */
  const steerBridgeSkipRef = useRef<Set<string>>(new Set());
  // ── 队列框进/离场状态机（同桌面 QueuePanel 动效口径）──
  // 清空后先播 rail-out 再卸载；离场期 queued 已空，渲染最后一份快照续显。
  // 新消息入队时头部条闪 accent（key 计数重挂重播 queue-bump）。
  const queued = queue ?? [];
  const [leavingIds, setLeavingIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  /** 被出列派发消费的队列项集合：用于驱动与普通删除区分开的专属出列动画（queue-row-dispatch）。 */
  const dispatchedIdsRef = useRef<Set<string>>(new Set());
  const prevQueueRef = useRef<QueuedMessage[]>(queued);
  const queueSessionRef = useRef(sessionId);
  // ── 单条消息移除/出列动画：在 render 阶段就保留刚从 queued 消失的项，
  //    避免 useLayoutEffect 触发二次渲染前导致该项闪现 1 帧空白。
  const curQueueIds = useMemo(() => new Set(queued.map((q) => q.id)), [queued]);
  const hasTransientRemoved = queueSessionRef.current === sessionId && prevQueueRef.current.some((q) => !curQueueIds.has(q.id));
  const queueVis = useEnterLeave(queued.length > 0 || leavingIds.size > 0 || hasTransientRemoved, 240);
  const syncVis = useEnterLeave(syncState !== 'idle', 200);
  const lastQueueRef = useRef(queued);
  if (queued.length > 0) lastQueueRef.current = queued;
  const shownQueue = queued.length > 0 ? queued : lastQueueRef.current;
  // ── 单条消息移除动画：队列数据先删，DOM 用快照多留 220ms 播 queue-row-out / queue-row-dispatch，
  const leavingRowsRef = useRef<Map<string, { item: QueuedMessage; index: number }>>(new Map());
  const leaveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(
    () => () => {
      for (const timer of leaveTimersRef.current.values()) clearTimeout(timer);
      leaveTimersRef.current.clear();
    },
    [],
  );
  useLayoutEffect(() => {
    if (queueSessionRef.current !== sessionId) {
      queueSessionRef.current = sessionId;
      prevQueueRef.current = queued;
      lastQueueRef.current = queued;
      prevQueueLenRef.current = queued.length;
      leavingRowsRef.current.clear();
      for (const timer of leaveTimersRef.current.values()) clearTimeout(timer);
      leaveTimersRef.current.clear();
      setLeavingIds(new Set());
      return;
    }
    const prev = prevQueueRef.current;
    const curIds = new Set(queued.map((q) => q.id));
    const removed = prev.filter((q) => !curIds.has(q.id));
    if (removed.length > 0) {
      // steer 桥接：带 steering 标记的队列项从快照消失 = 桌面 user.echo 已确认
      // 消费（引擎落账 → 队列行移除），而消息流里的用户气泡要等下轮 invalidate +
      // refetch 才到——空窗期先补 pending 气泡，杜绝「队列行消失后只剩 Working…、
      // 气泡后到」的顺序倒置。气泡由 refetch 既有的文本+时间窗对账撤下；
      // 回显已抢先落进历史窗口时不再补（防双泡），4005 降级直发走排除表同理。
      for (const q of removed) {
        if (!q.steering || steerBridgeSkipRef.current.has(q.id)) continue;
        if (windowRef.current.items.some((m) => m.kind === 'user' && m.text === q.text && m.createdAt >= q.createdAt - 60_000)) continue;
        const bridgeId = `steer-${q.id}`;
        setPending((p) =>
          p.some((x) => x.id === bridgeId || (x.kind === 'user' && x.text === q.text))
            ? p
            : [...p, { kind: 'user', id: bridgeId, turnId: -1, text: q.text, createdAt: q.createdAt || Date.now(), imageCount: q.imageCount, fileAttachments: q.fileAttachments }],
        );
      }
      const removedIds = removed.map((q) => q.id);
      removed.forEach((q) => leavingRowsRef.current.set(q.id, { item: q, index: prev.indexOf(q) }));
      setLeavingIds((prevIds) => {
        const next = new Set(prevIds);
        for (const id of removedIds) next.add(id);
        return next;
      });
      for (const id of removedIds) {
        const existing = leaveTimersRef.current.get(id);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
          leaveTimersRef.current.delete(id);
          leavingRowsRef.current.delete(id);
          dispatchedIdsRef.current.delete(id);
          setLeavingIds((prevIds) => {
            const next = new Set(prevIds);
            next.delete(id);
            return next;
          });
        }, 220);
        leaveTimersRef.current.set(id, timer);
      }
    }
    const restoredIds = [...leaveTimersRef.current.keys()].filter((id) => curIds.has(id));
    if (restoredIds.length > 0) {
      for (const id of restoredIds) {
        const timer = leaveTimersRef.current.get(id);
        if (timer) clearTimeout(timer);
        leaveTimersRef.current.delete(id);
        leavingRowsRef.current.delete(id);
      }
      setLeavingIds((prevIds) => {
        const next = new Set(prevIds);
        for (const id of restoredIds) next.delete(id);
        return next;
      });
    }
    prevQueueRef.current = queued;
  }, [queued, sessionId]);
  // ── 桌面派发消费桥接（session.queueConsumed）──
  // 回合结束桌面自动派发队列项时，队列行随快照消失、回显要等 invalidate+refetch
  // 才落账——空窗期只剩 Working…（顺序倒置观感）。这里把被消费的队列项先补成
  // 消息流 pending 气泡（disp-<id>，goal 项带 sentAsGoal），refetch 既有的
  // 文本+时间窗对账会在回显落账后自动撤下。与 steer 桥接（移除观察者走
  // steering 标记）互补；手动删除/编辑不发此事件，不会误补幽灵气泡。
  // 进页/切会话前积压的通知一律丢弃不桥接：回显多半已落账，历史窗 60s 匹配
  // 上限盖不住陈旧回显，桥接会留下永不消散的幽灵气泡。
  const consumedInitRef = useRef<string | null>(null);
  useEffect(() => {
    if (consumedInitRef.current !== sessionId) {
      consumedInitRef.current = sessionId;
      if (consumedQueuedList?.length) dismissConsumedQueued(sessionId, consumedQueuedList.map((x) => x.id));
      return;
    }
    if (!consumedQueuedList?.length) return;
    const dismissIds: string[] = [];
    for (const item of consumedQueuedList) {
      dismissIds.push(item.id);
      dispatchedIdsRef.current.add(item.id);
      // 回显已抢先落账（历史窗口已有同文本用户消息）或气泡已在场：只清理不补泡。
      const bridgeId = `disp-${item.id}`;
      setPending((p) =>
        p.some((x) => x.id === bridgeId || (x.kind === 'user' && x.text === item.text))
          ? p
          : [...p, { kind: 'user', id: bridgeId, turnId: -1, text: item.text, createdAt: Date.now(), imageCount: item.imageCount, fileAttachments: item.fileAttachments, sentAsGoal: item.goal || undefined }],
      );
    }
    dismissConsumedQueued(sessionId, dismissIds);
  }, [consumedQueuedList, sessionId, dismissConsumedQueued]);
  const displayQueue = useMemo(() => {
    const hasLeaving = leavingIds.size > 0;
    const hasTransient = queueSessionRef.current === sessionId && prevQueueRef.current.some((q) => !curQueueIds.has(q.id));
    if (!hasLeaving && !hasTransient) return shownQueue;
    const rows = [...shownQueue];
    const present = new Set(rows.map((q) => q.id));
    const extrasMap = new Map<string, { item: QueuedMessage; index: number }>();
    // 1. 已经由 useLayoutEffect 登记定时器的离场项
    for (const [id, info] of leavingRowsRef.current.entries()) {
      if (!present.has(id)) extrasMap.set(id, info);
    }
    // 2. 刚在这一帧从 queued 消失、但 useLayoutEffect 尚未登记的瞬态项
    if (queueSessionRef.current === sessionId) {
      for (const item of prevQueueRef.current) {
        if (!present.has(item.id) && !curQueueIds.has(item.id) && !extrasMap.has(item.id)) {
          extrasMap.set(item.id, { item, index: prevQueueRef.current.indexOf(item) });
        }
      }
    }
    if (extrasMap.size === 0) return shownQueue;
    const extras = [...extrasMap.values()].sort((a, b) => a.index - b.index);
    for (const extra of extras) {
      const insertAt = Math.min(extra.index, rows.length);
      rows.splice(insertAt, 0, extra.item);
      present.add(extra.item.id);
    }
    return rows;
  }, [shownQueue, queued, leavingIds, curQueueIds, sessionId]);
  const [queueBump, setQueueBump] = useState(0);
  const prevQueueLenRef = useRef(queued.length);
  useEffect(() => {
    if (queued.length > prevQueueLenRef.current) {
      setQueueBump((n) => n + 1);
      if (prevQueueLenRef.current === 0) setQueueExpanded(true);
    }
    prevQueueLenRef.current = queued.length;
  }, [queued.length]);
  /** 正在对账/补发的本机队首 id：超时兜底项补发前是异步对账，需防 busy 多次翻转时重复派发同一项。 */
  const localDispatchInFlightRef = useRef<string | null>(null);
  /** 本机队首自动重派退避表：itemId → { attempts, nextAt }（LOCAL_QUEUE_TICK_MS 驱动）。 */
  const localRetryRef = useRef(new Map<string, { attempts: number; nextAt: number }>());
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // ── 输入框高度随行数自适应（最大 3.5 行）与超出 3 行放大按钮显示 ──
  const [scrollOverThree, setScrollOverThree] = useState(false);
  const adjustInputHeight = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const prevScrollTop = el.scrollTop;
    el.style.height = 'auto';
    // 行高 20px，上下 padding 共 12px (pt-1.5 pb-1.5)
    // 初始保底 2 行: 52px; 3 行: 72px; 最大 3.5 行: 82px; 4 行: 92px
    const nextHeight = Math.min(82, Math.max(52, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
    if (prevScrollTop > 0) {
      el.scrollTop = prevScrollTop;
    }
    // 3 行完整内容高度为 72px，超出 3 行（折行撑高 > 72px）标记为 true
    setScrollOverThree(el.scrollHeight > 72);
  }, []);

  useLayoutEffect(() => {
    adjustInputHeight();
  }, [input, adjustInputHeight]);

  useEffect(() => {
    window.addEventListener('resize', adjustInputHeight);
    return () => window.removeEventListener('resize', adjustInputHeight);
  }, [adjustInputHeight]);

  // 超出三行即大于等于四行时显示放大按钮（回车换行或折行撑高）
  const isOverThreeLines = input.split('\n').length >= 4 || scrollOverThree;
  // ── 渐进式加载控制 ──
  /** 会话代次：切会话后所有在途 RPC/提交全部作废。 */
  const sessionGenRef = useRef(0);
  /** session.getUserImages 在途 messageId 集合，避免同一批历史图重复拉取。 */
  /** 当前渲染所属会话 id：异步图片回包后用于防止切会话串写。 */
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;
  const userImageFetchingRef = useRef<Set<string>>(new Set());
  /** 已请求过但桌面没有/读不到图片的 messageId，避免每次渲染都重复拉取。 */
  const userImageMissedRef = useRef<Set<string>>(new Set());
  /** 首屏窗口是否已成功上过屏：与 React 状态镜像，供串行提交/竞态判断使用。 */
  const tailLoadedRef = useRef(false);
  /** 窗口提交串行链：old/latest 合并按提交顺序落地，避免并发 setState 互相覆盖。 */
  const windowMergeChainRef = useRef<Promise<void>>(Promise.resolve());
  const loadingOlderRef = useRef(false);
  const autoLoadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 定位事务飞行期间被闸掉的**后台自动续载**意图：事务释放时按 pending 恢复分页链
   *  （一次 queueAutoLoad(0)，事件驱动、无轮询）。用户手动加载与事务自救页不写这个标志
   *  —— 它们不受闸门约束。 */
  const pendingOlderLoadRef = useRef(false);
  const foregroundSyncRunRef = useRef(0);
  const foregroundSyncBusyRef = useRef(false);
  const foregroundAutoRetryAtRef = useRef(0);
  /** 前插滚动锚点：取「旧窗口第一条渲染项」的 key 与内容坐标，前插后把它
   *  拉回原位 —— 与视口/键盘高度变化无关，只补偿内容增长。 */
  const prependAnchorKeyRef = useRef<string | null>(null);
  const prependAnchorTopRef = useRef<number | null>(null);
  const prependFallbackHeightRef = useRef<number | null>(null);
  /** true = 锚点存的是视口坐标（gap 回填）；false = 内容坐标（普通前插）。 */
  const prependAnchorViewportRef = useRef(false);
  const gapAnchorKeyRef = useRef<string | null>(null);
  /** 本次窗口提交是否应钉底：在 mutate 真正提交前按「跟随意图 + 真实贴底」采样，
   *  layoutEffect 消费一次后清空。touch/scroll 事件在真机上可能被 touchcancel
   *  或原生滚动吞掉，不能只信 stickToBottomRef 一个标志。 */
  const windowCommitPinRef = useRef(false);
  /** 手指是否正按在消息滚动区上：触摸期间禁止自动写 scrollTop 钉底，
   *  否则程序化滚动会打断真机惯性滚动，并把后续 scroll 读数伪装成「贴底」。 */
  const touchActiveRef = useRef(false);
  const touchStartTopRef = useRef<number | null>(null);
  const touchEpochRef = useRef(0);
  const touchStartNearBottomRef = useRef(false);
  // Plan 模式提示浮层定位：锚定 Plan 图标上方、左缘与图标对齐（向右展开）。
  // 锚点缺失（未挂载/未布局）返回空对象 → useAnchoredPopup 保持上一次位置（契约 101 防跑顶）。
  const planPopupStyle = (): CSSProperties =>
    popupAboveAnchor(planBtnRef.current, { gap: 6, leftOffset: 4, maxWidth: 270 }) ?? {};
  // Goal 模式提示浮层定位：同 Plan，锚定 Goal 图标上方
  const goalPopupStyle = (): CSSProperties =>
    popupAboveAnchor(goalBtnRef.current, { gap: 6, leftOffset: 4, maxWidth: 270 }) ?? {};
  // 引擎选择定位：锚定引擎图标上方、左缘与图标左缘对齐（图标在最左，弹卡向右展开）；
  // 锚点缺失时给静态兜底位（引擎钮常驻，正常路径不会走到）。
  const enginePopupStyle = (): CSSProperties =>
    popupAboveAnchor(engineBtnRef.current, { gap: 4, leftOffset: 6, maxWidth: 300 }) ?? {
      position: 'fixed',
      bottom: 60,
      left: 8,
      width: Math.min(300, window.innerWidth - 16),
      zIndex: 40,
    };
  // 标题操作菜单定位：点击标题后在标题正下方弹出，左缘与标题左缘对齐。
  const titleMenuStyle = (): CSSProperties => {
    const a = anchorPoint(titleBtnRef.current);
    if (!a) return {};
    const width = 256;
    const left = Math.max(8, Math.min(a.left - 6, window.innerWidth - width - 8));
    return { position: 'fixed', top: a.bottom + 6, left, width, zIndex: 40 };
  };
  // ── 测量式浮层逐帧跟手（真机事故：软键盘收起时浮层留在屏幕中央）──
  // 键盘避让垫高由 KeyboardInsetSpacer 自己的 state 驱动，会话页**一次都不重渲染**：
  // 渲染期一次性采样的 bottom 会冻在「键盘弹起时」的位置，输入区却已随垫高下沉。
  // 这三个浮层改为打开期间逐帧重测（直接写 DOM，不触发整页重渲染）。
  // ＋ 菜单是纯 CSS 锚定（契约 175），随包含块天然同步，不受此影响。
  const planPopupRef = useAnchoredPopup(planTipMenu.mounted, planPopupStyle);
  const goalPopupRef = useAnchoredPopup(goalTipMenu.mounted, goalPopupStyle);
  const enginePopupRef = useAnchoredPopup(engineMenu.mounted, enginePopupStyle);
  // ── 贴底跟随 + 切会话恢复（同桌面 ChatView 三件套）──
  // stickToBottom：贴底才自动跟随；atBottom state 镜像仅驱动「回到底部」按钮显隐。
  const stickToBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);
  // switchGuard：切会话/恢复位置的程序化滚动期间，屏蔽 onScroll 对贴底态的误判
  //（重渲染分帧中 scrollHeight 变化，中间帧 near 可能假 false）。
  const switchGuardRef = useRef(false);
  const lastScrollTopRef = useRef<number | null>(null);
  const lastScrollHeightRef = useRef<number | null>(null);
  const nearSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nearSettleTopRef = useRef<number | null>(null);
  // 近底落定窗口调度时的内容高度：开火前若内容收缩过，说明这次「停在底缘」是
  // 高度回缩把 scrollTop 顶过 maxScroll、被浏览器钳到底造成的伪到底，不得复挂。
  const nearSettleHeightRef = useRef<number | null>(null);
  const downwardAccumRef = useRef(0);
  // 向上打断（手指下滑 / 滚轮上滚）：userInterrupt 为粘性信号（手势结束/
  // touchcancel 后仍有效），upwardGesture 为「本手势进行中」信号。
  const upwardGestureRef = useRef(false);
  const userInterruptRef = useRef(false);
  // 明确的「向下回滚」信号（手指上滑 / 滚轮下滚）：打断后只有它 + near=true
  // 才允许复挂贴底 —— 否则惯性残帧/前插补偿的读数会把跟随重新锁死。
  const downwardIntentRef = useRef(false);
  // 恢复一次性标记：等本会话首批消息渲染后再应用缓存位置（手机消息是异步拉的，
  // 不能像桌面那样挂载即恢复——那时列表还是空的）。
  const restoredRef = useRef(false);
  // ── 定位事务（jump lock）──
  // 一切程序化定位（吸顶提问胶囊 / searchHighlight）唯一入口：事务独占滚动容器写入权，
  // 期间 onListScroll / RO 贴底分支 / 前插补偿 / 各窗口提交钉底一律让位（只加前置早退，
  // 不改既有数学）。任何 scrollTop 写入都会腰斩在途平滑滚动 —— 这正是「只滑一半」根因。
  const jumpLockRef = useRef<JumpLock>({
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
    flashNode: null,
  });
  /** 事务看门狗句柄（rAF 与 setTimeout 二选一，无 rAF 环境退化为 16ms 定时器）。 */
  const jumpRafRef = useRef(0);
  const jumpLoopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** hold 结束定时器。 */
  const jumpHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** search-flash 摘除定时器：**按节点记账**。单句柄会在换目标时顶掉旧节点的摘除，
   *  使旧 class 永久残留（见 flashJumpNode）。 */
  const jumpFlashTimersRef = useRef(new Map<HTMLElement, ReturnType<typeof setTimeout>>());
  /** 释放句柄：供滚动/触摸/会话切换/卸载等既有监听统一收尾（定义见 beginJump 所在区块）。 */
  const cancelJumpRef = useRef<(reason: JumpReason) => void>(() => undefined);
  /** 定位事务飞行中的**展示态**（只下发给吸顶胶囊，不参与任何滚动判定）：
   *  beginJumpToMessage 置 true、cancelJump 置 false。胶囊据此在飞行期不重播入场动画、
   *  冻结上推位移 —— 它是「点击后胶囊自己在闪」的独立闪动源，与滚动主诉无关。 */
  const [jumping, setJumping] = useState(false);

  const session = sessions.find((s) => s.id === sessionId) ?? (effectiveArchivedView ? archivedSessions.find((s) => s.id === sessionId) : undefined);
  /** 当前会话引擎的图片张数额度（omp-rpc=5，其余=10；单一真源 @shared/mobileImagePolicy）。 */
  const imageLimit = imageLimitForEngine(session?.engine);
  // dsh 会话头部的模式徽标文案：模式是会话身份（引擎跑过首回合即锁死、无事后切换入口），
  // 手机端没有 hover 可用 → 模式名必须外显。名字走 `@shared/dshPresets`：内置四档在
  // roster 里没有 name，由本程序按 id 查字典（清单缺席也能显示「极简模式」）；用户自建
  // preset 用它自己的名字（需 roster 到达）；只有未知 id 才回落裸 id。
  // 非 dsh / preset 未回填一律不渲染（不拿设置默认值冒充）。
  const dshModeLabel =
    session?.engine === 'dsh' && session.agentPreset
      ? dshPresetLabel(dshPresets.find((p) => p.id === session.agentPreset) ?? { id: session.agentPreset }, locale)
      : '';
  const runtime = runtimeBySession[sessionId];
  const isPlan = !!(runtime?.modes?.planMode ?? session?.planMode);

  const handleArchivedRestore = async (): Promise<void> => {
    if (archivedBusy) return;
    setArchivedBusy(true);
    const ok = await restoreArchivedSession(sessionId);
    setArchivedBusy(false);
    if (ok) {
      history.replaceState(null, '', `#session/${sessionId}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  };

  const handleArchivedDelete = async (): Promise<void> => {
    if (archivedBusy) return;
    setArchivedBusy(true);
    const ok = await deleteArchivedSession(sessionId);
    setArchivedBusy(false);
    if (ok) {
      setConfirmArchivedDelete(false);
      history.replaceState(null, '', '#archive');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  };

  // ── 目标模式（同桌面 Composer 🎯）：模式开关而非即时发送 —— 开启后点发送才把
  // 输入作为 objective 提交引擎原生 Goal（session.goalSet RPC）。与 Plan 互斥。
  // 能力判定同桌面口径：会话能力快照优先，未启动过按 codex 兜底；不支持的
  // 引擎菜单行整体隐藏（支持则保留，与桌面 Composer 同一口径）。
  // 注：goal 面 native 集实为六家含 antigravity（engineCapabilities.ts），改判是
  // 未启动会话提前显示 goal 入口的行为变更，产品裁决前冻结现状（与桌面同口径）。
  const [goalMode, setGoalMode] = useState(false);
  const goalCapable = runtime?.capabilities?.goal ?? session?.engine === 'codex';
  // 中途替换能力（codex）：busy 时 goal 提交跳过 FIFO 直发 session.goalSet 替换
  // 原 goal 继续任务（桌面 Composer 同语义）；不支持的引擎 busy 提交仍排队。
  const goalLiveEdit = runtime?.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(session?.engine);
  // Plan 轴门控（与桌面 Composer 的 planSupported 同源同表）：dsh 按 preset
  // 分档 —— minimal 未挂载 plan-mode（恒不支持），standard/ptc/cordis 可支持。
  // 缺这道门时手机端会渲染一个永远无效的开关（点了走完 60s 往返只弹「不支持」toast）。
  const planCapable = session ? planModeSupported(session.engine as EngineId, session.agentPreset) : false;
  useEffect(() => setGoalMode(false), [sessionId]);
  useEffect(() => {
    if (!goalMode) setShowGoalTip(false);
  }, [goalMode]);

  // ── Goal 状态横条（桌面 GoalBar 同构）：引擎真实 goal 状态经 session.runtime
  //  投影（goal.update 事件喂值），与 Plan 互斥——plan 激活时隐藏（codex 同款）。
  const activeGoal = runtime?.goal ?? null;
  const showGoalPill = !!activeGoal && !isPlan;

  const togglePlanMode = useCallback(
    (active: boolean): void => {
      if (active) setGoalMode(false); // 进入 Plan → 退出目标模式（二者互斥）
      void client
        .call('session.setPlanMode', { sessionId, active }, 60_000)
        .then((r) => {
          const effective = r && typeof r === 'object' && 'planMode' in r ? Boolean(r.planMode) : active;
          showToast(effective ? t('planModeToastOn') : t('planModeToastOff'));
          return client.call('session.getRuntime', { sessionId }, 60_000);
        })
        .then((v) => {
          if (v && typeof v === 'object') setRuntime(sessionId, v as SessionRuntimeView);
        })
        .catch(() => showToast(t('planModeNotSupported')));
    },
    [sessionId, showToast, setRuntime, t],
  );
  useEffect(() => {
    if (!isPlan) setShowPlanTip(false);
  }, [isPlan, sessionId]);

  /** 目标模式开关：控件已按引擎能力隐藏，此处为兜；开启时静默退出 Plan
   *  （互斥），失败不阻塞模式切换（桌面侧 Plan 状态随后经 runtime 回声纠正）。 */
  const toggleGoalMode = (active: boolean): void => {
    if (!goalCapable) return;
    if (active && isPlan) {
      void client
        .call('session.setPlanMode', { sessionId, active: false }, 60_000)
        .then(() => client.call('session.getRuntime', { sessionId }, 60_000))
        .then((v) => {
          if (v && typeof v === 'object') setRuntime(sessionId, v as SessionRuntimeView);
        })
        .catch(() => undefined);
    }
    setGoalMode(active);
  };

  /** 塔模式开关（`session.setTower`）：由 ＋ 菜单的 `TowerSwitch` 在**二次确认后**调用。
   *
   * 开塔**不带 base** —— 主进程按「当前分支」解析（`assertTowerBaseSafe` 明确
   * 「不给 base = 引擎用当前分支，安全」），与官方 TUI `/tower on`、Web 🗼 同口径；
   * 分支选择器留在桌面。前置 git 校验与能力门禁都在主进程同一条通路里
   * （不在此硬编码引擎判断，契约 311）。写成功后补拉 runtime 让开关状态即时对账
   * （塔的权威状态仍来自 tower.update 事件回声，这里不乐观改本地状态）。 */
  const setTowerMode = (active: boolean): void => {
    void client
      .call('session.setTower', { sessionId, active }, 60_000)
      .then(() => client.call('session.getRuntime', { sessionId }, 60_000))
      .then((v) => {
        if (v && typeof v === 'object') setRuntime(sessionId, v as SessionRuntimeView);
      })
      .catch(() => showToast(translate('failed')));
  };

  /** 文件/变更抽屉的自动刷新签名：消息失效、回合状态变化都会触发重读。 */
  const workspaceRefreshKey = `${messagesInvalidated}|${session?.status ?? ''}`;
  // ── 会话文件变更（Changes）──
  const [changes, setChanges] = useState<RemoteSessionChangeEntry[]>([]);
  useEffect(() => {
    if (effectiveArchivedView) {
      setChanges([]);
      return;
    }
    let alive = true;
    client
      .call<RemoteSessionChangeEntry[]>('session.changesList', { sessionId }, 20_000)
      .then((entries) => {
        if (alive && Array.isArray(entries)) {
          setChanges(entries);
        }
      })
      .catch(() => {
        // 静默兜底
      });
    return () => {
      alive = false;
    };
  }, [sessionId, workspaceRefreshKey, effectiveArchivedView]);
  const changesDismissed = useRemoteStore((s) => s.changesDismissed[sessionId]);
  // 关闭后清单真更新（增删文件/行数变化）时签名变化 → 行条自动重新出现。
  const showChangesPill = resolveVisibleChanges(changes, changesDismissed) !== null && !effectiveArchivedView;
  // ── 影子 git 判拒（工作区级能力状态：本工作区改动无法回退）──
  // 与桌面 ShadowGitRail 同源同语义（runtime.shadowRefusal ← 桌面事件 + 冷启动
  // 回落主进程记忆）；判拒不落消息流，故这里只看 runtime 快照。
  const shadowRefusalDismissed = useRemoteStore((s) => s.shadowRefusalDismissed[sessionId]);
  const shadowRefusal =
    runtime?.shadowRefusal && shadowRefusalSignature(runtime.shadowRefusal) !== shadowRefusalDismissed
      ? runtime.shadowRefusal
      : null;
  const showShadowRefusalPill = !!shadowRefusal && !effectiveArchivedView;
  // ── 塔（Tower，kimi 多 Agent 编排）──
  // 可见性/签名唯一真源在 @shared/towerRail（双端共用，契约 24）。
  const towerActive = runtime?.tower === true;
  const towerSnapshot = runtime?.towerSnapshot;
  // 塔开关的能力门禁：走 `capabilities.tower` 投影（不猜引擎，契约 311）。
  // **开关不放在行条里** —— 行条只在塔已开启时渲染，开塔入口必须另有一处常驻可达面，
  // 即 ＋ 菜单里的 `TowerSwitch`（与桌面「开关在 Composer 工具条」同一分工）。
  const towerCapable = runtime?.capabilities?.tower === true;
  const towerView = useTowerPillView(sessionId, towerActive, towerSnapshot, runtime?.towerRunning ?? 0);
  const showTowerPill = !!towerView && !effectiveArchivedView;
  // ── 上下文超窗（派生状态：占用 > 当前模型窗口）──
  // 与桌面 ContextOverflowRail 同源同语义（runtime.usage ← 桌面 usage.update +
  // 冷启动种子）；切回大窗口/压缩完成即消失，绝不落对话流（旧实现写系统公告，
  // 换回大模型后历史仍残留误导）。
  const ctxOverflow = useContextOverflowView(sessionId, runtime?.usage);
  const showCtxOverflowPill = !!ctxOverflow && !effectiveArchivedView;
  // ── 会话待办清单（Plan/TodoList，桌面 PlanWidget 同构）──
  const planDismissed = useRemoteStore((s) => s.planDismissed[sessionId]);
  const sessionRunning = session?.status === 'running' || session?.status === 'awaiting';
  const visiblePlan = useMemo(
    () => resolveVisiblePlan(messages, sessionRunning, planDismissed),
    [messages, sessionRunning, planDismissed],
  );
  const showPlanPill = visiblePlan !== null && !effectiveArchivedView;
  // ── 渐进式消息加载 ───────────────────────────────────────────
  // 窗口提交串行化：old/latest 两类提交都走同一条 Promise 链，避免「前插历史」
  // 与「尾部刷新」并发时互相覆盖。fetch 可以并发（RPC 只读），提交按完成顺序落。
  const commitWindow = useCallback((next: MessageWindow): void => {
    if (windowRef.current === next) return;
    windowRef.current = next;
    setMsgWindow(next);
  }, []);

  const enqueueWindowUpdate = useCallback(
    (mutate: (cur: MessageWindow) => MessageWindow | null): Promise<boolean> => {
      const run = async (): Promise<boolean> => {
        const cur = windowRef.current;
        const next = mutate(cur);
        if (!next || next === cur) return false;
        commitWindow(next);
        return true;
      };
      const p = windowMergeChainRef.current.then(run, run);
      windowMergeChainRef.current = p.then(
        () => undefined,
        () => undefined,
      );
      return p;
    },
    [commitWindow],
  );

  /** 内容坐标（相对滚动内容顶部，不受视口/键盘高度变化影响）。 */
  const itemTopInContent = (item: HTMLElement): number | null => {
    const el = listRef.current;
    if (!el) return null;
    return item.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
  };

  /** 是否真实贴近底部（自动跟随只应在真实贴底时写 scrollTop）。 */
  const isNearBottom = (el: HTMLElement, threshold = 80): boolean =>
    el.scrollHeight - el.scrollTop - el.clientHeight < threshold;

    /** 是否真正贴到底部边缘：用于决定「回到底部」按钮显隐，比 80px 的跟随阈值严格。 */
    const isAtBottomEdge = (el: HTMLElement): boolean => isNearBottom(el, BOTTOM_EDGE_PX);

  /** 记录前插锚点：
   *  - 普通前插：取**视口内最上方可见渲染项**的内容坐标（用户正在看的那条；
   *    窗口首条的 worked/tools 组在前插补全其边界回合时会改座/换 key —— 它的位移
   *    小于视口内容的真实位移，锚它实测欠补数千 px、视口被甩向历史方向）；
   *  - gap 回填：取「缺口右侧第一条可见渲染项」的视口坐标（插入点在它上方）。 */
  const capturePrependAnchor = (preferredKey?: string | null, viewport = false): void => {
    prependAnchorKeyRef.current = null;
    prependAnchorTopRef.current = null;
    prependFallbackHeightRef.current = null;
    prependAnchorViewportRef.current = viewport;
    const el = listRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    prependFallbackHeightRef.current = el.scrollHeight;
    let node: HTMLElement | null = null;
    if (preferredKey) {
      const nodes = content.querySelectorAll<HTMLElement>('[data-item-key]');
      for (const n of Array.from(nodes)) {
        if (n.dataset.itemKey === preferredKey) {
          node = n;
          break;
        }
      }
    } else {
      const nodes = Array.from(content.querySelectorAll<HTMLElement>('[data-item-key]'));
      // 视口内首个可见项（底缘越过视口顶边；与 sampleViewAnchor 同一条判据线）。
      const line = el.getBoundingClientRect().top + 1;
      for (const n of nodes) {
        if (n.getBoundingClientRect().bottom > line) {
          node = n;
          break;
        }
      }
      // 窗口首条的折叠组/工具组会在边界回合被补全时改座（worked-* 同 key 上移）
      // 或换 key（tools-* 吸收新条目）——唯独它不能代表视口内容的位移，顺延一项。
      if (node && node === nodes[0] && /^(worked-|tools-)/.test(node.dataset.itemKey ?? '')) {
        node = nodes[1] ?? null;
      }
    }
    if (!node?.dataset.itemKey) return;
    const top = viewport ? node.getBoundingClientRect().top : itemTopInContent(node);
    if (top == null) return;
    prependAnchorKeyRef.current = node.dataset.itemKey;
    prependAnchorTopRef.current = top;
  };

  const [loadingOlder, setLoadingOlder] = useState(false);

  /** 「视口锚点」= 视口顶部附近若干渲染项 + 各自的视口坐标（最多 VIEW_ANCHOR_MAX 个）。
   *  滚动时 rAF 采样；内容高度的「迟滞变化」（具体见 holdViewAnchor）发生在提交之后，
   *  显式前插锚点补偿盖不到，这里用视口坐标把视口钉回原位兜底。 */
  const viewAnchorRef = useRef<{ key: string; top: number }[]>([]);
  const viewAnchorRafRef = useRef(0);
  /** 最近一次 scroll 事件时刻：视口「在运动中」时只修大位移，见 holdViewAnchor。 */
  const lastScrollAtRef = useRef(0);

  /** 采样视口锚点（rAF 节流；滚动/重排后随时可调）。
   *  渲染项在正常流里顺序堆叠、`bottom` 单调，二分即可定位「最上方仍露出视口顶边」的
   *  那一项（O(log n) 次 rect 读取，长对话全量加载后也不吃帧），顺带取其后若干项做
   *  备选锚点。 */
  const sampleViewAnchor = (): void => {
    if (viewAnchorRafRef.current) return;
    viewAnchorRafRef.current = requestAnimationFrame(() => {
      viewAnchorRafRef.current = 0;
      const el = listRef.current;
      const content = contentRef.current;
      if (!el || !content) return;
      const line = el.getBoundingClientRect().top + 1;
      const nodes = Array.from(content.querySelectorAll<HTMLElement>('[data-item-key]'));
      if (nodes.length === 0) {
        viewAnchorRef.current = [];
        return;
      }
      let lo = 0;
      let hi = nodes.length - 1;
      let hit = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (nodes[mid].getBoundingClientRect().bottom > line) {
          hit = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      // 单调性兜底：二分结果不成立（未来有绝对定位项等打破单调）就退回线性扫描，
      // 绝不能锚到一个根本不与视口相交的项 —— 那会把视口拽到它身上。
      if (hit < 0 || nodes[hit].getBoundingClientRect().bottom <= line) {
        hit = -1;
        for (let i = 0; i < nodes.length; i++) {
          if (nodes[i].getBoundingClientRect().bottom > line) {
            hit = i;
            break;
          }
        }
      }
      if (hit < 0) {
        viewAnchorRef.current = [];
        return;
      }
      const out: { key: string; top: number }[] = [];
      for (let i = hit; i < nodes.length && out.length < VIEW_ANCHOR_MAX; i++) {
        const node = nodes[i];
        const key = node.dataset.itemKey;
        if (key) out.push({ key, top: node.getBoundingClientRect().top });
      }
      viewAnchorRef.current = out;
    });
  };

  /** 内容高度变化后把视口钉回锚点项（离底兜底）。
   *
   *  为什么需要它：以下高度变化都发生在「提交之后」，显式前插补偿（capturePrependAnchor
   *  + messages layoutEffect）看不到 ——
   *    - 用户长提问气泡的限高收口（首帧按全文排版、下一帧回缩上千 px）；
   *    - 展开钮浮现、图片回包、折叠行/过程块的动画与异步渲染；
   *    - 尾部刷新把窗口向上撑大（refetch 只钉底、不记锚点）。
   *  离底时这些变化会把 scrollTop 顶过新的 maxScroll，被浏览器**钳到内容末尾** ——
   *  用户实拍「点吸顶提问胶囊回跳后数秒，视口自己滑到本轮回答末尾」即此。
   *
   *  三条口径：
   *   1. **视口坐标即幂等**：显式补偿已归位时 delta≈0，不叠加；绝不用 scrollHeight 差
   *      兜底 —— 那是位移量口径，会与显式补偿叠成双补偿。
   *   2. **锚点项消失退备选**：折叠/合并把首选项并进 `worked-*` 组时，用备选锚点仍是
   *      视口坐标测量；全部消失才放弃（此时视口本来就没被甩动的证据）。
   *   3. **运动中只修大位移**：compositor 滚动可能先于 scroll 事件到达主线程，此时小
   *      delta 里混着用户尚未上报的位移，写回去会抵消用户滚动并打断惯性（触摸/手势期
   *      由 RO 分支的守卫直接拦住不写）。 */
  const holdViewAnchor = (el: HTMLElement): void => {
    const anchors = viewAnchorRef.current;
    const content = contentRef.current;
    if (anchors.length === 0 || !content) return;
    const items = Array.from(content.querySelectorAll<HTMLElement>('[data-item-key]'));
    let delta: number | null = null;
    for (const a of anchors) {
      const node = items.find((n) => n.dataset.itemKey === a.key);
      if (!node) continue;
      delta = node.getBoundingClientRect().top - a.top;
      break;
    }
    if (delta == null || Math.abs(delta) < 1) return;
    const moving = performance.now() - lastScrollAtRef.current < VIEW_ANCHOR_QUIET_MS;
    if (moving && Math.abs(delta) < VIEW_ANCHOR_MOVING_MIN_PX) return;
    el.scrollTop += delta;
    // 与文件的其它程序化写入同口径：立刻回写基线，使紧随的 scroll 事件算得 step=0，
    // 不会被 onListScroll 当成「用户向历史方向滚动」而误置粘性打断。
    lastScrollTopRef.current = el.scrollTop;
  };

  /** 历史加载（滚到顶手动触发 / 后台自动续载共用）：优先回填窗口内部缺口，
   *  否则只补窗口紧上方的一页；窗口在 RPC 往返期间被尾部刷新改过则丢弃本批，
   *  由自动调度重取，避免错位。 */
  const sameWindowShape = (a: MessageWindow, b: MessageWindow): boolean =>
    a.start === b.start &&
    a.total === b.total &&
    (a.gap?.start ?? -1) === (b.gap?.start ?? -1) &&
    (a.gap?.end ?? -1) === (b.gap?.end ?? -1);

  const loadOlder = useCallback(async (opts: { auto?: boolean } = {}): Promise<void> => {
    const auto = opts.auto === true;
    const opGen = sessionGenRef.current;
    const snap = windowRef.current;
    if (loadingOlderRef.current || snap.sessionId !== sessionId || !hasOlderMessages(snap)) return;
    if (autoLoadTimerRef.current) {
      clearTimeout(autoLoadTimerRef.current);
      autoLoadTimerRef.current = null;
    }
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    prependAnchorKeyRef.current = null;
    prependAnchorTopRef.current = null;
    prependFallbackHeightRef.current = null;
    prependAnchorViewportRef.current = false;
    let failed = false;
    try {
      // 有内部缺口（一轮新增超过尾部刷新窗）先回填缺口；否则向窗口上方翻页。
      // 本页大小按本会话自适应：超大体量会话每页更小，翻到底的内容一条不少。
      // 页长上限按「有锚点」压：锚点那条要与页数据同请求取回，占一个位置（见
      // OLDER_PAGE_MAX_WITH_ANCHOR）。
      const chunk = Math.min(adaptivePageLimit(sessionId, OLDER_CHUNK), OLDER_PAGE_MAX_WITH_ANCHOR);
      const gap = snap.gap;
      const fetchStart = gap ? Math.max(gap.start, gap.end - chunk) : Math.max(0, snap.start - chunk);
      const limit = gap ? gap.end - fetchStart : snap.start - fetchStart;
      // 锚点 = 紧随本页之后那条已知消息（无缺口=窗口首条；有缺口=缺口之后那段的首条）：
      // 校验本批没被前插顶偏 —— 活跃回合里 messageFold 会把迟到正文 splice 到未应答
      // 提问卡之前，更早的下标整体右移而 total 同时变大，「只看 total」拦不住
      //（见 fetchOlderPage）。下标口径集中在 olderPageAnchorId 里，别在这里手算。
      const anchorId = olderPageAnchorId(snap);
      const page = await fetchOlderPage(sessionId, fetchStart, limit, anchorId, snap.total);
      if (opGen !== sessionGenRef.current) return;
      if (!page) {
        // 短页 / 锚点对不上（被前插顶偏）/ 无锚点时的 total 不符：丢弃本批，finally
        // 会按最新窗口重新调度。注意这**不是**「total 一变就失败」—— 纯尾部追加
        // （total 变大但锚点吻合）照常接受；旧判据把追加也算失败，而活跃回合里 total
        // 每条消息都变，于是每 900ms（AUTO_LOAD_ERROR_DELAY_MS）白重试一次（实测
        // getMessages 相邻间隔 47% 精确落在 900ms、且 100% 位于活跃回合窗口内）。
        failed = true;
        return;
      }
      // 按实际返回条数记账（缺口被服务端收窄时，请求数不等于本页真实密度）。
      learnPageBytes(sessionId, page.items.length, page.items);
      const before = windowRef.current;
      if (before.sessionId !== sessionId || !sameWindowShape(before, snap)) {
        // 尾部刷新（turnEnded / invalidate）在取数期间先落地：丢弃本批旧数据，
        // finally 会按最新窗口重新调度。
        return;
      }
      const applied = await enqueueWindowUpdate((cur) => {
        if (cur.sessionId !== sessionId || !sameWindowShape(cur, snap)) return null;
        // 定位事务已激活：后台暖加载本批**弃置**（返回 null → applied=false → finally 走
        // 既有 queueAutoLoad 重排，那时闸门会把意图记进 pendingOlderLoad）。飞行期前插会把
        // 内容整体下推、目标坐标漂移，与在途平滑动画方向相反 —— 正是拉扯/闪动的来源。
        // 只弃置 auto：事务自救页与用户手动加载（不传 auto）在此照常落地。
        // 分页游标由当前窗口最老消息推导（olderPageAnchorId），释放后重拉不丢历史。
        if (auto && jumpLockRef.current.active) {
          pendingOlderLoadRef.current = true;
          return null;
        }
        // 提交前最后一刻再取 DOM 锚点：被尾部刷新抢跑而丢弃的本批不会留下
        // 陈旧锚点，避免下一次无关 messages 变化时误补偿滚动位置。
        // 无论 stick 标志如何都记录锚点 —— 真机 touchmove 可能被原生滚动/
        // touchcancel 吞掉，若 stick 被误留在 true，前插也仍有锚点可补偿，
        // 不会把已离底视口拽回底部。
        capturePrependAnchor(gap ? gapAnchorKeyRef.current : null, !!gap);
        // 是否钉底必须同时满足：跟随意图 + 提交前真实贴底。只信
        // stickToBottomRef 一个标志，就是「用户已滑上去仍被拉回底部」的根因。
        // 定位事务期间强制不钉底：目标常在历史深处，钉底会把落点直接抹掉。
        const el = listRef.current;
        windowCommitPinRef.current =
          !jumpLockRef.current.active &&
          !!el &&
          stickToBottomRef.current &&
          !userInterruptRef.current &&
          !upwardGestureRef.current &&
          isNearBottom(el);
        return gap
          ? mergeGapWindow(cur, fetchStart, page.items, page.total)
          : mergeOlderWindow(cur, fetchStart, page.items, page.total);
      });
      if (applied) setPrependFreshIds(new Set(page.items.map((m) => m.id)));
    } catch {
      failed = true; // 静默：自动调度会退避重试；滚到顶也能手动再触发
    } finally {
      if (opGen === sessionGenRef.current) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
        const w = windowRef.current;
        if (w.sessionId === sessionId && hasOlderMessages(w) && document.visibilityState !== 'hidden') {
          queueAutoLoad(failed ? AUTO_LOAD_ERROR_DELAY_MS : AUTO_LOAD_NEXT_DELAY_MS);
        }
      }
    }
  }, [enqueueWindowUpdate, sessionId]);

  /** 高延迟首屏后的后台整段补全：剩余历史按 500 条分页全部拉齐后一次性前插，
   *  避免「一次一批」造成多次视口补偿/轻微抖动。窗口有 gap 或超大时退回普通分页。 */
  const loadAllOlder = useCallback(async (opts: { auto?: boolean } = {}): Promise<void> => {
    const auto = opts.auto === true;
    const opGen = sessionGenRef.current;
    const snap = windowRef.current;
    if (loadingOlderRef.current || snap.sessionId !== sessionId || !hasOlderMessages(snap)) return;
    if (snap.gap || snap.start > FULL_LOAD_PAGE * 6) {
      // 有内部缺口或历史超过 3000 条：退化为普通分页，避免一次攒太多。
      // （走 queueAutoLoad 的同一道闸门：锁内自然被记成 pending。）
      queueAutoLoad(0);
      return;
    }
    if (autoLoadTimerRef.current) {
      clearTimeout(autoLoadTimerRef.current);
      autoLoadTimerRef.current = null;
    }
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    prependAnchorKeyRef.current = null;
    prependAnchorTopRef.current = null;
    prependFallbackHeightRef.current = null;
    prependAnchorViewportRef.current = false;
    let failed = false;
    try {
      // 页大小自适应（超大体量会话每页更小）：往返更多，但整段仍「全部到齐才上屏」。
      const range = await fetchOlderRange(
        sessionId,
        snap.start,
        snap.total,
        FULL_LOAD_PAGE,
        () => opGen !== sessionGenRef.current,
        snap.items[0]?.id, // 锚点：前缀末条必须紧邻窗口首条（校验没被前插顶偏）
      );
      if (!range) {
        failed = true;
        return;
      }
      const before = windowRef.current;
      if (before.sessionId !== sessionId || !sameWindowShape(before, snap)) return;
      const applied = await enqueueWindowUpdate((cur) => {
        if (cur.sessionId !== sessionId || !sameWindowShape(cur, snap)) return null;
        // 同 loadOlder：定位事务激活时弃置**后台**整段补全（见该处注释）。
        if (auto && jumpLockRef.current.active) {
          pendingOlderLoadRef.current = true;
          return null;
        }
        capturePrependAnchor(null, false);
        const el = listRef.current;
        windowCommitPinRef.current =
          !jumpLockRef.current.active &&
          !!el &&
          stickToBottomRef.current &&
          !userInterruptRef.current &&
          !upwardGestureRef.current &&
          isNearBottom(el);
        return mergeOlderWindow(cur, 0, range.items, snap.total);
      });
      if (applied) setPrependFreshIds(new Set()); // 后台整段补全不做整列入场动画
    } catch {
      failed = true;
    } finally {
      if (opGen === sessionGenRef.current) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
        const w = windowRef.current;
        if (w.sessionId === sessionId && hasOlderMessages(w) && document.visibilityState !== 'hidden') {
          queueAutoLoad(failed ? AUTO_LOAD_ERROR_DELAY_MS : AUTO_LOAD_NEXT_DELAY_MS);
        }
      }
    }
  }, [enqueueWindowUpdate, sessionId]);

  // ── 定位事务（jump lock）──────────────────────────────────────────────
  // 为什么需要事务：① Chromium 下任何 scrollTop 赋值都会取消在途 smooth scroll ——
  // 定位飞行中 RO 贴底 / 前插补偿 / 图片回包任一写入都会让动画停在半途且无人复核；
  // ② 定位从贴底态起步时 onListScroll 的 120ms nearSettle 窗口仍测得近底 →
  // markAtBottom 复位贴底 → 下一次内容增长被 RO 拽回底部。事务用一个显式状态机
  // 独占滚动写入权：让位闸门全量前置、内容漂移由重定向吸收、900ms 硬上限强制瞬时
  // 收口、落定后 1.5s 抗漂移 hold，落定后释放并补写落点；任何真实用户意图立即释放。
  /** 目标节点查询：先 data-msg-id（提问/正文头），回退 data-message-ids（折叠项内消息）。 */
  const findJumpNode = (messageId: string): HTMLElement | null => {
    const el = listRef.current;
    if (!el) return null;
    return el.querySelector<HTMLElement>(
      `[data-msg-id="${messageId}"], [data-message-ids~="${messageId}"]`,
    );
  };

  /** 落点钳制：目标靠内容末尾时接受钳制值判成功，绝不进入校正循环。 */
  const clampJumpTop = (el: HTMLElement, contentTop: number): number =>
    Math.max(0, Math.min(contentTop, Math.max(0, el.scrollHeight - el.clientHeight)));

  /** 内容坐标 + 高度 → 钳位后的 scrollTop 落点（唯一落点算式；胶囊 start=12px 留白、
   *  搜索 center 通道共用）。抽出来是为了让「上次瞄准的落点」能由 aimTop/aimHeight
   *  在当前 clamp 下反推 —— 漂移门控（assertJumpPosition）不新增状态就靠它。 */
  const jumpTargetForTop = (el: HTMLElement, top: number, height: number, align: JumpAlign): number => {
    const base = align === 'center' ? top - (el.clientHeight - height) / 2 : top - JUMP_TOP_PAD;
    return clampJumpTop(el, base);
  };

  /** 目标内容坐标 → scrollTop：坐标统一走 itemTopInContent()（rect 口径，禁用 offsetTop）。 */
  const jumpTargetFor = (el: HTMLElement, node: HTMLElement, align: JumpAlign): number | null => {
    const top = itemTopInContent(node);
    if (top == null) return null;
    return jumpTargetForTop(el, top, node.offsetHeight, align);
  };

  /** 停止事务看门狗（rAF / 退化定时器 / hold 定时器）。 */
  const stopJumpLoop = (): void => {
    if (jumpRafRef.current) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = 0;
    }
    if (jumpLoopTimerRef.current) {
      clearTimeout(jumpLoopTimerRef.current);
      jumpLoopTimerRef.current = null;
    }
    if (jumpHoldTimerRef.current) {
      clearTimeout(jumpHoldTimerRef.current);
      jumpHoldTimerRef.current = null;
    }
  };

  /** 清扫全部闪烁高亮：卸载 / 切会话时兜底（节点即将被丢弃，定时器必须结账，
   *  否则 `vi.getTimerCount()` 泄漏且会在已卸载组件上写 DOM）。 */
  const clearAllJumpFlash = (): void => {
    for (const [node, timer] of jumpFlashTimersRef.current) {
      clearTimeout(timer);
      node.classList.remove('search-flash');
    }
    jumpFlashTimersRef.current.clear();
    jumpLockRef.current.flashNode = null;
  };

  /** 给目标节点挂 2s 闪烁高亮（与落定同源；节点缺失时等它上屏再挂）。
   *  同一节点不重挂（class 已在时 `add` 不重启动画，高亮只该闪一次）。
   *  定时器**按节点记账**、不共享单句柄：共享句柄会在换目标时把旧节点的摘除定时器顶掉，
   *  旧 class 就再无人清理（`.search-flash` 是 2s ease-out，动画播完后视觉不可见，但 class
   *  仍在 → 连点不同提问时上一颗永久残留、按 class 取目标的下游判据取到多颗）。旧节点的
   *  脉冲**不截断**：各闪各的 2s（与 QuestionPin 旧实现同观感），由它自己的定时器收尾。 */
  const flashJumpNode = (lock: JumpLock, node: HTMLElement): void => {
    if (lock.flashNode === node) return;
    lock.flashNode = node;
    node.classList.add('search-flash');
    const prev = jumpFlashTimersRef.current.get(node);
    if (prev) clearTimeout(prev); // 同一节点二次定位：换掉旧定时器，保证一节点一计时
    jumpFlashTimersRef.current.set(
      node,
      setTimeout(() => {
        jumpFlashTimersRef.current.delete(node);
        node.classList.remove('search-flash');
        if (jumpLockRef.current.flashNode === node) jumpLockRef.current.flashNode = null;
      }, JUMP_HIGHLIGHT_MS),
    );
  };

  /** 事务收尾：归零状态并交还滚动状态机（第 5 步）。 */
  const cancelJump = (reason: JumpReason): void => {
    const lock = jumpLockRef.current;
    if (!lock.active) return;
    stopJumpLoop();
    // 收尾要用的目标身份必须先缓存：下面的归零会清空 messageId，之后按它查节点必然落空
    //（选择器退化成 [data-msg-id=""]，永不匹配）——「释放前最后一次对位」就成了死代码。
    const targetId = lock.messageId;
    const align = lock.align;
    lock.active = false;
    setJumpLockActive(false);
    setJumping(false);
    lock.phase = 'idle';
    lock.messageId = '';
    lock.aimTop = null;
    lock.aimHeight = 0;
    lock.stableFrames = 0;
    lock.stallFrames = 0;
    lock.missingSince = 0;
    lock.askedOlder = false;
    // 高亮**不在这里摘**：旧节点的脉冲由它自己的定时器收尾（各闪各的 2s，与旧观感一致），
    // 只归零句柄即可 —— 节点级定时器已按节点记账，不存在「句柄丢了没人摘」的泄漏。
    // 真正要清扫的是卸载/切会话（节点即将丢弃，见 clearAllJumpFlash）。
    lock.flashNode = null;
    lock.lastTop = Number.NaN;
    // 方向判定的基准一律作废：锁内 onListScroll 全面早退，lastScrollTop 停在起步值上，
    // 交还后第一帧会把「起步 → 落点」的巨大差值误判成用户向上滚。
    lastScrollTopRef.current = null;
    lastScrollHeightRef.current = null;
    downwardAccumRef.current = 0;
    // 后台暖加载的释放恢复：飞行期被闸门挡下的自动续载意图在此一次性放行
    //（事件驱动，无轮询；此刻 lock.active 已归零，queueAutoLoad 会真正排 timer）。
    //  - done / user-intent / scroll-bottom：滚动权回到既有状态机，分页链应当继续；
    //  - restart：保持 pending 不变（新锁随即 active，等它释放后再恢复）；
    //  - hidden / session-switch / unmount：丢弃 pending —— 切后台由既有的
    //    foreground sync/refetch 链重新排队，切会话/卸载的旧意图本就该作废。
    if (reason !== 'restart') {
      if (reason === 'hidden' || reason === 'session-switch' || reason === 'unmount') {
        pendingOlderLoadRef.current = false;
      } else if (pendingOlderLoadRef.current) {
        pendingOlderLoadRef.current = false;
        const w = windowRef.current;
        if (w.sessionId === sessionId && hasOlderMessages(w) && document.visibilityState !== 'hidden') {
          queueAutoLoad(0);
        }
      }
    }
    if (
      reason === 'user-intent' ||
      reason === 'scroll-bottom' ||
      reason === 'session-switch' ||
      reason === 'unmount' ||
      reason === 'hidden' ||
      reason === 'restart'
    ) {
      // 滚动权交还既有状态机（手势 handler / scrollToBottom 各自负责贴底语义）；
      // 切会话按旧会话位置缓存处理，卸载/切后台不触发渲染副作用。
      // **'hidden' 必须在早退清单内**：否则会走下面的 done 收尾，把「切后台那一刻飞行
      // 半程的 ratio」写进 scrollCache（位置保真回归），并与 JumpReason 注释的
      //「切后台不触发渲染副作用」自相矛盾。落点落盘只 sanction 自然结束（'done'）。
      return;
    }
    const el = listRef.current;
    if (!el) return;
    // 交还前最后一次对位：续命（loadOlder）期间内容会持续前插，落点可能是按当时的
    // maxScroll 钳制出来的（目标靠窗口上沿时必然如此）；此刻目标已可解析就再瞬时对一次，
    // 保证「放权那一刻视口就在目标上」，而不是留给用户一个偏掉的落点。
    if (reason === 'done') {
      const node = findJumpNode(targetId);
      if (node) snapJumpTo(el, node, align);
    }
    // 保持离底（绝不回退贴底），并把最终落点写进 scrollCache —— 锁内 onListScroll 早退
    // 使周期落盘停摆，缺这一笔切会话往返就回不到落点。
    stickToBottomRef.current = false;
    setAtBottom(false);
    saveScrollPos(sessionId, el, false);
  };
  cancelJumpRef.current = cancelJump;

  /** 立即把视口瞬时对齐到目标（settle/hold 与超限收口共用；不起新动画）。 */
  const snapJumpTo = (el: HTMLElement, node: HTMLElement, align: JumpAlign): void => {
    const target = jumpTargetFor(el, node, align);
    if (target == null) return;
    if (Math.abs(el.scrollTop - target) > 0.5) {
      el.scrollTop = target;
      lastScrollTopRef.current = el.scrollTop;
    }
    sampleViewAnchor();
  };

  const jumpTick = (): void => {
    jumpRafRef.current = 0;
    jumpLoopTimerRef.current = null;
    const lock = jumpLockRef.current;
    if (!lock.active) return;
    const el = listRef.current;
    if (!el) {
      cancelJump('unmount');
      return;
    }
    const now = performance.now();
    const node = findJumpNode(lock.messageId);
    if (!node) {
      // 目标缺失（窗口被 refetch 换源 / 还没前插到）：下一帧重试；持续约 300ms 仍缺失
      // 才补一页历史续命（与既有 searchHighlight 重试模式一致），此后继续重试到 hold 结束。
      if (!lock.missingSince) lock.missingSince = now;
      else if (
        !lock.askedOlder &&
        now - lock.missingSince >= JUMP_MISSING_LOAD_OLDER_MS &&
        hasOlderMessages(windowRef.current) &&
        !loadingOlderRef.current
      ) {
        lock.askedOlder = true;
        // **事务自救页：不传 auto** —— 目标节点不在窗口里，这一页是定位能否落位的前提，
        // 不受「飞行期冻结后台暖加载」的闸门约束（也不会在提交期被弃置）。
        void loadOlder();
      }
      // 抑制窗口上限：目标始终不出现（窗口被换源 / 历史还没补到）时也必须交还滚动权，
      // 总抑制窗口 ≤ JUMP_FLIGHT_MS + JUMP_HOLD_MS，绝不把锁永久挂住压制跟流。
      if (now - lock.startedAt >= JUMP_FLIGHT_MS + JUMP_HOLD_MS) cancelJump('done');
      else scheduleJumpTick();
      return; // 任何失败路径绝不回退贴底
    }
    lock.missingSince = 0;
    flashJumpNode(lock, node);
    const prevAim = lock.aimTop;
    const base = itemTopInContent(node);
    if (base != null) {
      lock.aimTop = base;
      lock.aimHeight = node.offsetHeight;
    }
    const target = jumpTargetFor(el, node, lock.align);
    if (target == null) {
      scheduleJumpTick();
      return;
    }
    const drift = base != null && prevAim != null ? Math.abs(base - prevAim) : 0;
    const distance = Math.abs(el.scrollTop - target);
    const elapsed = now - lock.startedAt;
    if (lock.phase === 'flight' && elapsed >= JUMP_FLIGHT_MS) {
      // 飞行硬上限到点：一次瞬时校正强制收口（系统级打断平滑动画的确定性兜底）。
      el.scrollTop = target;
      lastScrollTopRef.current = el.scrollTop;
      sampleViewAnchor();
      lock.stableFrames += 1;
      if (lock.stableFrames >= JUMP_STABLE_FRAMES) {
        lock.phase = 'hold';
        lock.stableFrames = 0;
        lock.stallFrames = 0;
        jumpHoldTimerRef.current = setTimeout(() => cancelJumpRef.current('done'), JUMP_HOLD_MS);
      }
      lock.lastTop = el.scrollTop;
      scheduleJumpTick();
      return;
    }
    if (lock.phase === 'flight') {
      if (distance <= JUMP_TOLERANCE_PX) {
        lock.stableFrames += 1;
        if (lock.stableFrames >= JUMP_STABLE_FRAMES) {
          // 稳定 3 帧 = 落定：进入 1.5s 抗漂移 hold，到点释放并落盘。
          lock.phase = 'hold';
          lock.stableFrames = 0;
          lock.stallFrames = 0;
          jumpHoldTimerRef.current = setTimeout(() => cancelJumpRef.current('done'), JUMP_HOLD_MS);
        }
      } else {
        lock.stableFrames = 0;
        const stalled = el.scrollTop === lock.lastTop;
        lock.stallFrames = stalled ? lock.stallFrames + 1 : 0;
        // 重定向只在飞行前 2/3 预算内使用：预算将尽时继续重定向就是抖动循环。
        const retargetWindowOpen = elapsed < (JUMP_FLIGHT_MS * 2) / 3;
        if (drift >= JUMP_DRIFT_MIN_PX || lock.stallFrames >= JUMP_STALL_FRAMES) {
          if (!retargetWindowOpen || lock.retargets >= JUMP_MAX_RETARGETS || distance < JUMP_INSTANT_PX) {
            // 平滑动画被系统级打断（滚动手势/合成器）或重定向预算耗尽：一次瞬时校正收口。
            el.scrollTop = target;
            lastScrollTopRef.current = el.scrollTop;
            sampleViewAnchor();
          } else {
            // 内容把目标整体挪走（前插/图片回包/折叠）：结构性重定向吸收漂移。
            retargetJump();
          }
          lock.stallFrames = 0;
        }
      }
      lock.lastTop = el.scrollTop;
    } else if (distance > 0.5) {
      // settle/hold：只瞬时对齐，不再起新动画。
      el.scrollTop = target;
      lastScrollTopRef.current = el.scrollTop;
      if (drift >= JUMP_DRIFT_MIN_PX) sampleViewAnchor();
    }
    scheduleJumpTick();
  };

  /** 排下一帧看门狗：优先 rAF；无 rAF 环境退化为 16ms 定时器防挂死。 */
  const scheduleJumpTick = (): void => {
    if (!jumpLockRef.current.active) return;
    if (typeof requestAnimationFrame === 'function') {
      if (!jumpRafRef.current) jumpRafRef.current = requestAnimationFrame(jumpTick);
    } else if (!jumpLoopTimerRef.current) {
      jumpLoopTimerRef.current = setTimeout(jumpTick, 16);
    }
  };

  /** 内容把目标挪走 / 动画被腰斩：重新起一次平滑动画（重定向有上限）。 */
  const retargetJump = (): void => {
    const lock = jumpLockRef.current;
    const el = listRef.current;
    if (!lock.active || lock.phase !== 'flight' || !el) return;
    const node = findJumpNode(lock.messageId);
    if (!node) return;
    const target = jumpTargetFor(el, node, lock.align);
    if (target == null) return;
    const distance = Math.abs(el.scrollTop - target);
    if (distance <= JUMP_TOLERANCE_PX) {
      lock.stableFrames += 1;
      return;
    }
    const withinWindow = performance.now() - lock.startedAt < (JUMP_FLIGHT_MS * 2) / 3;
    if (!withinWindow || distance < JUMP_INSTANT_PX || lock.retargets >= JUMP_MAX_RETARGETS) {
      el.scrollTop = target;
      lastScrollTopRef.current = el.scrollTop;
      sampleViewAnchor();
      return;
    }
    lock.retargets += 1;
    lock.stableFrames = 0;
    lock.stallFrames = 0;
    el.scrollTo({ top: target, behavior: 'smooth' });
    lastScrollTopRef.current = el.scrollTop;
  };

  /** 内容高度变化时的对齐入口（RO / 前插补偿调用）：飞行中重定向、hold 中瞬时对齐。
   *
   *  **漂移门控**：先把落点算出来，与「上次瞄准的钳位落点」比。RO 由内容/视口高度变化
   *  驱动，而远端撑高（流式 drip 撑尾、refetch 尾并、与目标无关的卡片折叠）根本不挪动
   *  目标 —— 那种帧里落点一模一样，旧实现却照走 retargetJump：重启动画、白烧一次
   *  重定向预算。预算（JUMP_MAX_RETARGETS=6）被无关 RO 烧光后，真实漂移只能退化成瞬时
   *  吸附，与在途平滑动画方向相反 —— 拉扯的来源之一。差值 < JUMP_DRIFT_MIN_PX 即认定
   *  「瞄准点没变」：只刷新 aim 后返回，交给既有 jumpTick 看门狗继续推进动画。
   *
   *  上次瞄准的落点由 aimTop/aimHeight 与**当前** clamp 反推，不新增状态；aimTop 为 null
   *  （首次测量）时不做门控，照旧走既有路径。 */
  const assertJumpPosition = (): void => {
    const lock = jumpLockRef.current;
    if (!lock.active) return;
    const el = listRef.current;
    if (!el) return;
    const node = findJumpNode(lock.messageId);
    if (!node) {
      if (!lock.missingSince) lock.missingSince = performance.now();
      return;
    }
    lock.missingSince = 0;
    flashJumpNode(lock, node);
    const base = itemTopInContent(node);
    if (base == null) {
      if (lock.phase === 'flight') retargetJump();
      else snapJumpTo(el, node, lock.align);
      return;
    }
    const prevAim = lock.aimTop;
    const prevHeight = lock.aimHeight;
    lock.aimTop = base;
    lock.aimHeight = node.offsetHeight;
    const target = jumpTargetForTop(el, base, lock.aimHeight, lock.align);
    const aimed = prevAim == null ? null : jumpTargetForTop(el, prevAim, prevHeight, lock.align);
    if (aimed != null && Math.abs(target - aimed) < JUMP_DRIFT_MIN_PX) return; // 瞄准点未变：不重定向
    if (lock.phase === 'flight') retargetJump();
    else snapJumpTo(el, node, lock.align);
  };

  /** 建立定位事务：清近底落定链 + 标志四连 + 高亮 + 首帧滚动。 */
  const beginJumpToMessage = (messageId: string, opts: { align?: JumpAlign } = {}): boolean => {
    if (!messageId) return false;
    const el = listRef.current;
    if (!el) return false; // 列表未挂载：调用方按既有重试链等它就绪，此处不篡改滚动状态
    if (jumpLockRef.current.active) cancelJump('restart');
    // 近底落定链必须清：120ms 的 nearSettle 回调会在动画起步窗口内仍测得近底，把
    // stickToBottom/userInterrupt 复位成贴底态，下一次内容增长就由 RO 拽回底部。
    if (nearSettleTimerRef.current) {
      clearTimeout(nearSettleTimerRef.current);
      nearSettleTimerRef.current = null;
    }
    nearSettleTopRef.current = null;
    nearSettleHeightRef.current = null;
    windowCommitPinRef.current = false;
    // 标志四连：解除跟随 + 粘性打断 + 清方向意图 + 关切换守卫；restoredRef 同时天然
    // 短路首屏恢复 layoutEffect 与它的 500ms 二次校准（无需为此暴露定时器句柄）。
    stickToBottomRef.current = false;
    userInterruptRef.current = true;
    downwardIntentRef.current = false;
    switchGuardRef.current = false;
    restoredRef.current = true;
    setAtBottom(false);
    saveScrollPos(sessionId, el, false);
    const lock = jumpLockRef.current;
    lock.active = true;
    setJumpLockActive(true);
    setJumping(true);
    lock.messageId = messageId;
    lock.align = opts.align ?? 'start';
    lock.aimTop = null;
    lock.aimHeight = 0;
    lock.startedAt = performance.now();
    lock.phase = 'flight';
    lock.retargets = 0;
    lock.stableFrames = 0;
    lock.stallFrames = 0;
    lock.lastTop = el.scrollTop;
    lock.missingSince = 0;
    lock.askedOlder = false;
    // 高亮句柄与 class 都不在这里预清：begin 前若已 active，上面的 cancelJump('restart')
    // 已摘干净；旧节点的 2s 脉冲也由 flashJumpNode 的 no-op 分支保证不被重复触发。
    const node = findJumpNode(messageId);
    if (node) flashJumpNode(lock, node); // 落点 + 高亮原子完成（节点缺失则由看门狗补挂）
    const target = node ? jumpTargetFor(el, node, lock.align) : null;
    // **瞄准基线在起步就播种**（复用这里已经测到的坐标，不新增状态）：assertJumpPosition
    // 的漂移门控要靠 aimTop/aimHeight 反推「上次瞄准的落点」，若起步留 null，飞行期
    // 第一个 RO 就因无从比较而直接放行 —— 而那个 RO 往往正是内容撑高/尾并引起的无关帧，
    // 于是首帧就白烧一次重定向（预算耗尽后同样退化为瞬时吸附）。播种后门控从第一帧起生效。
    if (node) {
      const base = itemTopInContent(node);
      if (base != null) {
        lock.aimTop = base;
        lock.aimHeight = node.offsetHeight;
      }
    }
    if (target != null && Math.abs(el.scrollTop - target) < JUMP_INSTANT_PX) {
      el.scrollTop = target; // 距离过近：直接瞬移，不起无意义的平滑动画
      lastScrollTopRef.current = el.scrollTop;
    } else if (target != null) {
      el.scrollTo({ top: target, behavior: 'smooth' });
      lastScrollTopRef.current = el.scrollTop;
    }
    sampleViewAnchor();
    scheduleJumpTick();
    return true;
  };

  /** 定位事务的兜底收尾：卸载（切页面）与切后台都立即释放，避免锁残留压制跟流。 */
  useEffect(() => {
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') cancelJumpRef.current('hidden');
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      cancelJumpRef.current('unmount');
      clearAllJumpFlash(); // 节点即将丢弃：结账全部高亮定时器（不泄漏、不写已卸载 DOM）
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 后台自动续载调度（同一时刻只排一个 timer）。
   *
   *  **闸门**（定位事务飞行期冻结后台暖加载）：入口与 timer 回调各查一次锁 ——
   *  入口挡住「锁已起后再排程」，回调挡住「timer 先排、锁后起」的竞态。命中即把意图
   *  记进 pendingOlderLoadRef，由 cancelJump 在释放时一次 queueAutoLoad(0) 恢复（事件
   *  驱动，无轮询）。故意**不**在锁内排 timer：排了也得在回调里丢弃，还会占住单句柄
   *  让锁外的新排程被 `if (autoLoadTimerRef.current) return` 顶掉。 */
  const queueAutoLoad = (delay: number): void => {
    if (jumpLockRef.current.active) {
      pendingOlderLoadRef.current = true;
      return;
    }
    if (autoLoadTimerRef.current) return;
    autoLoadTimerRef.current = setTimeout(() => {
      autoLoadTimerRef.current = null;
      if (jumpLockRef.current.active) {
        pendingOlderLoadRef.current = true;
        return;
      }
      void loadOlder({ auto: true });
    }, delay);
  };

  /** 首屏：先拉尾部小窗；若尾窗里没有 user 消息，说明最后一轮问答被截断。
   *  已结束/静止回合持续向前补页直到把提问补出来或已到最早一条；进行中回合
   *  最多补 FIRST_PAINT_BACKFILL_MAX 页后先上屏，避免流式落盘期间空转饿死。 */
  const fullLoadRttThreshold = settings?.fullLoadRttMs ?? FULL_LOAD_RTT_THRESHOLD_MS;
  const startInitialLoad = useCallback(async (): Promise<void> => {
    const gen = sessionGenRef.current;
    try {
        // 低延迟策略：优先整段一次加载。进入会话前若还没有延迟样本，短超时补测一次。
        if (client.latencyMs == null && typeof client.probeAlive === 'function') {
          await client.probeAlive(1500);
        }
        const lowLatency = client.latencyMs != null && client.latencyMs <= fullLoadRttThreshold;

      let r = await loadTailWindow(sessionId, lowLatency ? FULL_LOAD_PAGE : FIRST_PAINT_TAIL, { adaptive: lowLatency });
      if (gen !== sessionGenRef.current) return;
      let items = Array.isArray(r?.items) ? r.items : [];
      let totalNow = typeof r?.total === 'number' ? r.total : items.length;

      if (lowLatency && items.length < totalNow) {
        // 总条数超过一页：继续向前取（页大小自适应 —— 超大体量会话每页更小、往返
        // 更多），所有分页到齐后才提交首屏，避免「先渲染尾部、再前插历史」造成的
        // 视口偏移。
        const range = await fetchOlderRange(
          sessionId,
          Math.max(0, totalNow - items.length),
          totalNow,
          FULL_LOAD_PAGE,
          () => gen !== sessionGenRef.current,
        );
        if (gen !== sessionGenRef.current) return;
        if (range) {
          items = [...range.items, ...items];
        } else {
          // 加载期间又有新消息落盘 / 空页：放弃整段快照，回退到渐进式尾部加载。
          r = await loadTailWindow(sessionId, FIRST_PAINT_TAIL);
          if (gen !== sessionGenRef.current) return;
          items = r.items;
          totalNow = r.total;
        }
      }

      // 高延迟渐进式首屏：尾窗里没有 user 消息（最后一轮被截断）时，
      // 持续向前补页，直到把本回合提问补出来或已经补到最早一条（已完成/
      // 正在输出都适用 —— 输出中的 stream 必须接在已落盘 user 之后才不会
      // 错位）。已结束/静止回合不设固定页数上限：半截回合一旦先上屏，稍后
      // 工具调用前插就会把正文屏“替换”掉；loading 多停一会好过首屏突变。
      // 进行中回合仍保留上限，避免流式落盘导致 total 不断变化时空转饿死。
      const firstPaintSettled =
        items.some((m) => m.kind === 'turn_end') || !hasVisibleActivity(items);
      let backfills = 0;
      while (
        items.length > 0 &&
        items.length < totalNow &&
        !items.some((m) => m.kind === 'user') &&
        (firstPaintSettled || backfills < FIRST_PAINT_BACKFILL_MAX)
      ) {
        const end = totalNow - items.length;
        // 补页同样**按体量自适应**（对抗复核点名：固定 120 条在极密会话上最坏 ≈11.7MiB
        // ≈3× 目标，是这条路径上的真洞）。与 `loadOlder` 同口径：页长可变、内容一条不少。
        const count = Math.min(adaptivePageLimit(sessionId, FIRST_PAINT_BACKFILL_CHUNK), end, OLDER_PAGE_MAX_WITH_ANCHOR);
        // 锚点 = 现有 items 的首条（它的全局面下标正是 end）：本页必须紧贴它上方。
        const page = await fetchOlderPage(sessionId, end - count, count, items[0]!.id, totalNow);
        if (gen !== sessionGenRef.current) return;
        if (!page) return; // 短页 / 锚点对不上（被前插顶偏）：放弃本批，韧性补拉会重来
        learnPageBytes(sessionId, page.items.length, page.items);
        items = [...page.items, ...items];
        // 刻意**不**把 totalNow 更新成 older.total：本循环的 end = totalNow - items.length
        // 假定 items 恰为 [totalNow - len, totalNow)，即「items 是 totalNow 的尾部」。
        // 总数变大时 items 仍结束在旧 totalNow，若跟着改 totalNow，end 会随增量上移，
        // 下一页就取到与 items 不相邻的窗口 → 静默的下标错位。保持快照口径，
        // 尾部新增的几条由紧随其后的尾部刷新收口。
        backfills += 1;
      }
      if (gen !== sessionGenRef.current) return;
      await enqueueWindowUpdate((cur) => {
        if (cur.sessionId !== sessionId) return null;
        // 尾部刷新已经先上屏了：不拿较早的首屏快照覆盖更新数据。
        if (tailLoadedRef.current || (cur.items.length > 0 && cur.total >= totalNow)) return null;
        // 首屏是唯一允许「从非贴底状态主动钉底」的窗口更新；用户在 loading
        // 窗口内已上滑时（userInterrupt/upwardGesture）不得钉底。若上次离开
        // 时缓存的是非贴底位置，同样不先钉底，交给紧随其后的恢复 layoutEffect
        // 在 paint 前直接落到缓存位置，避免低延迟整段加载也闪一帧「底部正文」。
        const cachedScroll = scrollCache.get(sessionId);
        const hasSavedScroll = !!cachedScroll && !cachedScroll.wasAtBottom;
        windowCommitPinRef.current =
          !jumpLockRef.current.active &&
          !hasSavedScroll && !userInterruptRef.current && !upwardGestureRef.current;
        return mergeTailWindow(cur, totalNow, items);
      });
      if (gen !== sessionGenRef.current) return;
      setTailLoaded(true);
      tailLoadedRef.current = true;
      if (hasOlderMessages(windowRef.current)) {
        // 900ms 后台整段补全（auto）：timer 回调派发前再查一次锁 —— timer 是在
        // 上屏那一刻排的，用户完全可能在 900ms 内就点了胶囊（本缺陷现场）。
        autoLoadTimerRef.current = setTimeout(() => {
          autoLoadTimerRef.current = null;
          if (jumpLockRef.current.active) {
            pendingOlderLoadRef.current = true;
            return;
          }
          void loadAllOlder({ auto: true });
        }, AUTO_LOAD_START_DELAY_MS);
      }
      } catch {
        /* 初始失败由下方 2.5s 韧性补拉接管 */
      }
    }, [enqueueWindowUpdate, sessionId, fullLoadRttThreshold]);
  /** 尾部刷新（turnEnded/invalidate/发送对账/回前台）：只刷最新窗口并合并，
   *  保留用户已经向上翻出来的旧前缀。expectId 命中时撤下对应乐观气泡。 */
  const refetch = useCallback(
    async (expectId?: string): Promise<boolean> => {
      const gen = sessionGenRef.current;
      try {
        const r = await loadTailWindow(sessionId, REFRESH_TAIL, { adaptive: true });
        if (gen !== sessionGenRef.current) return false;
        await enqueueWindowUpdate((cur) => {
          if (cur.sessionId !== sessionId) return null;
          // 尾部刷新只在「提交前真实贴底」时跟随钉底；用户已离底但 stick
          // 因事件丢失被误留在 true 时，不得把视口拉回底部。
          const el = listRef.current;
          windowCommitPinRef.current =
            !jumpLockRef.current.active &&
            !!el &&
            stickToBottomRef.current &&
            !userInterruptRef.current &&
            !upwardGestureRef.current &&
            isNearBottom(el);
          return mergeTailWindow(cur, r.total ?? 0, Array.isArray(r.items) ? r.items : []);
        });
        if (gen !== sessionGenRef.current) return false;
      setTailLoaded(true);
      tailLoadedRef.current = true;
      if (hasOlderMessages(windowRef.current) && document.visibilityState !== 'hidden') {
        queueAutoLoad(AUTO_LOAD_NEXT_DELAY_MS);
      }
      if (expectId && r.items.some((m) => m.id === expectId)) {
        setPending((p) => p.filter((x) => x.id !== expectId));
        return true;
      }
      // 兜底：按文本+时间窗对账，防止双气泡。
      setPending((p) =>
        p.filter((x) => {
          if (x.kind !== 'user') return true;
          return !r.items.some((m) => m.kind === 'user' && m.text === x.text && m.createdAt >= x.createdAt - 60_000);
        }),
      );
      // 已委托桌面的排队镜像：历史里出现即撤（桌面已派发，无需再镜像）。
      // 超时兜底项（retryNonce）：历史里出现同文本且时间窗吻合，说明当时
      // 桌面其实已接单，同样撤掉本机项，避免派发成功后等待队列残留重复行。
      const queuedItems = useRemoteStore.getState().queues[sessionId] ?? [];
      for (const item of queuedItems) {
        const userMatch = (m: RemoteMessage): boolean => m.kind === 'user' && m.text === item.text;
        if (item.synced) {
          if (r.items.some((m) => userMatch(m) && m.createdAt >= item.createdAt - 60_000)) {
            removeQueued(sessionId, item.id);
          }
        } else if (item.retryNonce) {
          if (
            r.items.some(
              (m) =>
                userMatch(m) &&
                m.createdAt >= item.createdAt - TIMEOUT_FALLBACK_MATCH_BEFORE_MS &&
                m.createdAt <= item.createdAt + TIMEOUT_FALLBACK_MATCH_AFTER_MS,
            )
          ) {
            removeQueued(sessionId, item.id);
          }
        }
      }
      return expectId == null;
    } catch {
      return false;
    }
  },
  [enqueueWindowUpdate, removeQueued, sessionId],
  );

  /** 锁屏/后台回前台对账：先等连接恢复，再重拉当前会话尾部窗口。
   *  成功后静默更新（贴底态继续贴底，离底态保持原位置）；超时/失败把顶部
   *  同步胶囊切换成可点击重试，不弹窗打断用户。 */
  const syncForeground = useCallback(async (): Promise<boolean> => {
    if (foregroundSyncBusyRef.current) return false;
    foregroundSyncBusyRef.current = true;
    const runId = ++foregroundSyncRunRef.current;
    const gen = sessionGenRef.current;
    setSyncState('syncing');
    let kickedInitial = false;
    try {
      for (let attempt = 0; attempt < FOREGROUND_SYNC_MAX_ATTEMPTS; attempt++) {
        if (runId !== foregroundSyncRunRef.current || gen !== sessionGenRef.current || document.visibilityState !== 'visible') return false;
        const st = useRemoteStore.getState();
        if (st.connState !== 'ready') {
          // 断线/重连退避中：踢掉退避等待立即建连（幂等）
          client.ensureForegroundConnection();
          await new Promise((r) => setTimeout(r, FOREGROUND_SYNC_RETRY_MS));
          continue;
        }
        // ready 也可能是僵尸 socket（锁屏挂起后常见）：先短探活再拉尾窗，
        // 避免请求在黑洞里耗满 20s；探死立即重建，下一轮等 ready 重试。
        const alive = await client.probeAlive(PROBE_ALIVE_TIMEOUT_MS);
        if (runId !== foregroundSyncRunRef.current || gen !== sessionGenRef.current || document.visibilityState !== 'visible') return false;
        if (!alive) {
          client.forceReconnect();
          await new Promise((r) => setTimeout(r, FOREGROUND_SYNC_RETRY_MS));
          continue;
        }
        if (!tailLoadedRef.current) {
          if (!kickedInitial) {
            kickedInitial = true;
            void startInitialLoad();
          }
          await new Promise((r) => setTimeout(r, FOREGROUND_SYNC_RETRY_MS));
          continue;
        }
        const ok = await refetch();
        if (ok) {
          setSyncState('idle');
          return true;
        }
        await new Promise((r) => setTimeout(r, FOREGROUND_SYNC_RETRY_MS));
      }
      if (runId === foregroundSyncRunRef.current && gen === sessionGenRef.current && document.visibilityState === 'visible') {
        foregroundAutoRetryAtRef.current = Date.now();
        setSyncState('error');
      }
      return false;
    } finally {
      if (runId === foregroundSyncRunRef.current) foregroundSyncBusyRef.current = false;
    }
  }, [refetch, sessionId, startInitialLoad]);

  /** 前插后的锚点零位移补偿（**锁内锁外唯一实现**）：优先把锚点项钉回原坐标
   *  （普通前插用内容坐标、gap 回填用视口坐标），锚点因折叠/合并消失时退回
   *  scrollHeight 差。返回 true = 已处理（无需再退回别的口径）。
   *
   *  锁内也要用它：不可避免的前插（事务自救页 / 用户手动页 —— auto 在途批已在
   *  提交期被闸门弃置）若不补偿，内容插入那一刻目标与视口被一起下推，事务只能靠
   *  重定向去追，追不上就退化成瞬时吸附 —— 正是「一股上滑、一股下拉」的拉扯。
   *  补偿与内容插入同处一个 layout pass，中间态不绘制。
   *
   *  **零位移时不写**：`el.scrollTop += 0` 在 Chromium 下同样是一次 scrollTop 赋值，
   *  会取消在途 smooth scroll（补偿没动视口，却把定位动画打死了）。亚像素差同理。 */
  const compensatePrepend = (
    el: HTMLElement,
    content: HTMLElement,
    anchorKey: string | null,
    anchorTop: number | null,
    viewportAnchor: boolean,
    fallbackHeight: number | null,
  ): boolean => {
    const apply = (delta: number): void => {
      if (Math.abs(delta) < 0.5) return;
      el.scrollTop += delta;
    };
    if (anchorKey && anchorTop != null) {
      const nodes = content.querySelectorAll<HTMLElement>('[data-item-key]');
      for (const node of Array.from(nodes)) {
        if (node.dataset.itemKey !== anchorKey) continue;
        if (viewportAnchor) {
          // gap 回填：锚点存的是视口坐标；键盘/输入框高度变化期间也保持同一条可见消息不动。
          apply(node.getBoundingClientRect().top - anchorTop);
        } else {
          const nextTop = itemTopInContent(node);
          if (nextTop != null) apply(nextTop - anchorTop);
        }
        return true;
      }
      // 普通前插的锚点因折叠/合并消失了：退回 scrollHeight 差补偿，绝不能
      // 让浏览器保持 scrollTop 数值不变（那会把视口往旧历史方向弹）。
      if (fallbackHeight != null) {
        // 普通前插或 gap 回填的锚点因折叠/合并消失：退回 scrollHeight 差，
        // 绝不让浏览器保持 scrollTop 数值不变而把视口甩走。
        apply(el.scrollHeight - fallbackHeight);
        return true;
      }
      return false;
    }
    if (fallbackHeight != null && !viewportAnchor) {
      apply(el.scrollHeight - fallbackHeight);
      return true;
    }
    return false;
  };

  // 前插后保持视口停在原消息上：优先按锚点元素的内容坐标补偿；锚点因折叠/合并
  // 消失时退回 scrollHeight 差补偿。内容坐标与视口高度无关，键盘弹出/收起期间
  // 前插不会把用户视线弹走。
  useLayoutEffect(() => {
    const anchorKey = prependAnchorKeyRef.current;
    const anchorTop = prependAnchorTopRef.current;
    const fallbackHeight = prependFallbackHeightRef.current;
    const viewportAnchor = prependAnchorViewportRef.current;
    const pinToBottom = windowCommitPinRef.current;
    prependAnchorKeyRef.current = null;
    prependAnchorTopRef.current = null;
    prependFallbackHeightRef.current = null;
    prependAnchorViewportRef.current = false;
    windowCommitPinRef.current = false;
    const el = listRef.current;
    const content = contentRef.current;
    if (jumpLockRef.current.active) {
      // 定位事务独占滚动写入权。但**前插本身**必须先做零位移补偿（同帧、同口径）：
      // 不补偿就等于让内容把落点整体下推，事务只能靠重定向追，预算是有限的（见
      // assertJumpPosition 的漂移门控），追不上就退化为瞬时吸附 —— 与在途平滑动画
      // 方向相反的那股力。补偿后仍由事务对齐落点；锁内**不**恢复 pinToBottom 贴底写底
      //（贴底会把落点直接抹掉）。
      if (el && content) compensatePrepend(el, content, anchorKey, anchorTop, viewportAnchor, fallbackHeight);
      assertJumpPosition();
      return;
    }
    if (!el || !content) return;
    // 只有「提交前采样确认要钉底」的更新才钉底；触摸进行中不写 scrollTop
    //（避免打断真机惯性滚动）。采样失败/被触摸打断时继续走锚点补偿。
    if (pinToBottom && !touchActiveRef.current && !userInterruptRef.current && !upwardGestureRef.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    compensatePrepend(el, content, anchorKey, anchorTop, viewportAnchor, fallbackHeight);
  }, [messages]);

  useEffect(() => {
    // 切会话：先作废旧代次/在途 timer 并复位窗口，再启动渐进式首屏。
    sessionGenRef.current += 1;
    if (autoLoadTimerRef.current) {
      clearTimeout(autoLoadTimerRef.current);
      autoLoadTimerRef.current = null;
    }
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    const nextWindow = emptyWindow(sessionId);
    windowRef.current = nextWindow;
    setMsgWindow(nextWindow);
    tailLoadedRef.current = false;
    setTailLoaded(false);
    setPrependFreshIds(new Set());
    prependAnchorKeyRef.current = null;
    prependAnchorTopRef.current = null;
    prependFallbackHeightRef.current = null;
    prependAnchorViewportRef.current = false;
    gapAnchorKeyRef.current = null;
    windowCommitPinRef.current = false;
    // 定位事务属于旧会话：位置缓存不跨会话，只归零不落盘（'session-switch'）。
    cancelJumpRef.current('session-switch');
    clearAllJumpFlash(); // 旧会话节点即将被替换：结账全部高亮定时器
    // 视口锚点属于旧会话：不清就是跨会话脏锚点（worked/tools 组 key 由 turnId 派生，
    // 任意两个多回合会话都会撞名），首次 RO 时可能用旧会话的视口坐标拽动新会话视口。
    viewAnchorRef.current = [];
    lastScrollAtRef.current = 0;
    if (viewAnchorRafRef.current) cancelAnimationFrame(viewAnchorRafRef.current);
    viewAnchorRafRef.current = 0;
    touchActiveRef.current = false;
      touchEpochRef.current += 1;
    touchStartTopRef.current = null;
      touchStartNearBottomRef.current = false;
      lastScrollTopRef.current = null;
      lastScrollHeightRef.current = null;
      if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
      nearSettleTimerRef.current = null;
      nearSettleTopRef.current = null;
      nearSettleHeightRef.current = null;
      downwardAccumRef.current = 0;
    foregroundSyncRunRef.current += 1;
    foregroundSyncBusyRef.current = false;
    setSyncState('idle');
    void startInitialLoad();
    if (!effectiveArchivedView) {
    // warmUp 唤醒引擎（新桌面还会顺带水合思考档位并回推 runtime）；
    // 再显式 getRuntime 兜底 —— 服务端会在缺 thinking 时补一次目录水合，
    // 避免手机端拿到空壳视图后思考深度选择器消失。
    void client.call('session.warmUp', { sessionId }, 60_000).catch(() => undefined);
    void loadRuntime(sessionId)
      .then((v) => setRuntime(sessionId, v))
      .catch(() => undefined);
    void client.call('session.markRead', { sessionId }).then(refreshSessions).catch(() => undefined);
    void client
      .call<EngineInfo[]>('engine.listAvailable', {})
      .then(setEngines)
      .catch(() => undefined);
    }
    // 切会话：清空上一会话的乐观气泡（防串台），复位贴底态等待恢复。
    setPending([]);
      setUserImages(getCachedUserImages(sessionId) ?? {});
    setSending(false);
    setEnqueuing(false);
    // 队列框快照/bump 基线同步到新会话的队列（防跨会话串显与挂载误闪 bump）。
    const nextQueue = useRemoteStore.getState().queues[sessionId] ?? [];
    lastQueueRef.current = nextQueue;
    prevQueueLenRef.current = nextQueue.length;
    setShowApproval(false);
    setApprovalId(null);
    // 分支覆盖层属于旧会话：切会话时一并关掉（分支本身保留在桌面侧）。
    sidechatVisibleRef.current = false;
    setSidechatVisible(false);
    setSidechat(null);
    setSidechatOpening(false);
    sidechatOpeningRef.current = false;
    restoredRef.current = false;
    stickToBottomRef.current = true;
    userInterruptRef.current = false;
    upwardGestureRef.current = false;
    downwardIntentRef.current = false;
    setAtBottom(true);
    setHasScrolledTop(false);
    // F5 直达详情页：列表是空的，先全量刷新（连接建立后 session.list 才有数据）。
    // 走新鲜度判据：正常从首页点进来时列表刚拉过，不必再全量打 7 个请求。
    refreshAllOnNavigate('session-mount');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, effectiveArchivedView]);

  // ── 队列冷启动对账：进页/重连/切会话时主动拉一次桌面权威快照。后台断线期间
  //    丢掉的 session.queued 推送不靠猜测，直接以 session.getQueued 覆盖 synced 段。 ──
  useEffect(() => {
    if (effectiveArchivedView || connState !== 'ready' || !sessionsLoaded) return;
    let alive = true;
    void client
      .call<{ sessionId: string; items: RemoteQueuedItem[] }>('session.getQueued', { sessionId }, 20_000)
      .then((r) => {
        if (alive && r && Array.isArray(r.items)) applyQueuedSnapshot(sessionId, r.items);
      })
      .catch(() => undefined);
    // runtime（模型/思考深度/权限模式）同样在断线窗口丢推送且无对账——已有值时
    // 2.5s 韧性补拉不触发，这里随重连强制刷新一次，避免标签长期停留在旧值。
    void loadRuntime(sessionId)
      .then((v) => {
        if (alive) setRuntime(sessionId, v);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [effectiveArchivedView, connState, sessionId, sessionsLoaded, applyQueuedSnapshot, loadRuntime, setRuntime]);

  // ── 通知源头上已读 ──
  // 打开会话 / 会话打开期间新到通知：补发 notification.markReadForSession，
  // 桌面铃铛与本机通知 tab 经 notification.updated 同时回显。
  const unreadNotifForSession = useRemoteStore((s) => (Array.isArray(s.notifications) ? s.notifications : (EMPTY_ARR as never)).some((n) => n.sessionId === sessionId && !n.read));
  useEffect(() => {
    if (connState !== 'ready' || !unreadNotifForSession) return;
    void client.call('notification.markReadForSession', { sessionId }, 8_000).catch(() => undefined);
  }, [connState, sessionId, unreadNotifForSession]);

  // ── 本机已读账 ──
  // 桌面 unread 只反映「回合结束时桌面窗口失焦」：手机正看着会话时回合落地，
  // 桌面照样置未读并推送 → 返回列表黄点残留。打开期间（含查看中 updatedAt
  // 跳变）持续记 locallyRead；卸载再记一次 + 补发 markRead 清桌面标志（兜住
  // 推送迟到）。卡片侧以 locallyRead[id] === updatedAt 判定压掉误标黄点。
  const sessionUpdatedAt = useRemoteStore((s) => s.sessions.find((x) => x.id === sessionId)?.updatedAt);
  useEffect(() => {
    if (sessionUpdatedAt) useRemoteStore.getState().markLocallyRead(sessionId, sessionUpdatedAt);
  }, [sessionId, sessionUpdatedAt]);
  useEffect(
    () => () => {
      const s = useRemoteStore.getState();
      const cur = s.sessions.find((x) => x.id === sessionId);
      if (cur) s.markLocallyRead(sessionId, cur.updatedAt);
      void client
        .call('session.markRead', { sessionId })
        .then(() => s.refreshSessions())
        .catch(() => undefined);
    },
    [sessionId],
  );

  /** 发送后的对账阶梯：落盘被桌面渲染层防抖/锁屏节流拖延时持续补拉，
   *  拉到 messageId 即停（乐观气泡已被真实消息顶替，无感切换）。 */
  const refetchLadder = useCallback(
    async (expectId: string): Promise<void> => {
      for (const delay of [600, 1500, 3000, 6000, 10_000]) {
        await new Promise((r) => setTimeout(r, delay));
        if (await refetch(expectId)) return;
      }
      // 阶梯耗尽仍未确认（桌面渲染层锁屏/崩溃等极端窗口）：不再静默放弃——
      // 气泡仍以 pending 形态驻留，给用户一个明确核对提示，防「以为没发出又发一条」。
      if (pendingRef.current.some((x) => x.id === expectId)) {
        showToast('发送状态未确认 · 请稍后下拉刷新核对');
      }
    },
    [refetch, showToast],
  );

  // 三段式：invalidate 计数变化 → 300/1200/4000ms 各试一次。
  useEffect(() => {
    if (messagesInvalidated === 0) return;
    let alive = true;
    const run = async (): Promise<void> => {
      for (let attempt = 0; attempt < REFETCH_DELAYS.length; attempt++) {
        await new Promise((r) => setTimeout(r, REFETCH_DELAYS[attempt]));
        if (!alive) return;
        const ok = await refetch(undefined);
        if (ok) return;
      }
      showToast(isZh ? '同步中，可下拉刷新' : 'Syncing, pull to refresh');
    };
    void run();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messagesInvalidated]);

  // ── 切会话恢复滚动位置（同桌面 ChatView）──
  // 手机消息是异步拉的：挂载时列表还是空的，等本会话首批消息进入 DOM 后在
  // paint 前就应用缓存位置（useLayoutEffect），避免低延迟整段加载时先画一帧
  // 「底部正文」再跳回上次的「工具调用区域」。之前贴底 → 贴底 + 短守卫兜渲染
  // 延迟；之前离底 → 按比例恢复，500ms 后二次校准（水合分帧导致 scrollHeight
  // 变化）。
  const hasMessages = messages.length > 0;
  const sessionReady = !!session;
  useLayoutEffect(() => {
    if (restoredRef.current || !hasMessages) return;
    const el = listRef.current;
    if (!el) return; // 列表还没挂载（F5 直达 / 会话列表未就绪）：等 listLoaded/session 变化后再恢复
    restoredRef.current = true;
    const cached = scrollCache.get(sessionId);
    if (cached && !cached.wasAtBottom) {
      stickToBottomRef.current = false;
      setAtBottom(false);
      switchGuardRef.current = true;
      el.scrollTop = cached.ratio * (el.scrollHeight - el.clientHeight);
      const ratio = cached.ratio;
      const timer = setTimeout(() => {
        switchGuardRef.current = false;
        const el2 = listRef.current;
        // 二次校准不得盖过进入窗口内的上滑打断（用户正在手势中/已表达向上意图）。
        if (el2 && !stickToBottomRef.current && !userInterruptRef.current) {
          el2.scrollTop = ratio * (el2.scrollHeight - el2.clientHeight);
        }
      }, 500);
      return () => clearTimeout(timer);
    }
    // 加载窗口内已在向上翻（手势可能压在 loading→首屏的 DOM 替换上被 touchcancel
    // 吞掉后续位移）：尊重打断意图——首屏不钉底、不挂守卫，视口留在窗口顶部锚定，
    // 「回到底部」钮给出明确回程。
    if (userInterruptRef.current) {
      stickToBottomRef.current = false;
      setAtBottom(false);
      return;
    }
    const highlight = useRemoteStore.getState().searchHighlight;
    if (highlight?.sessionId === sessionId && highlight?.messageId) {
      stickToBottomRef.current = false;
      userInterruptRef.current = true;
      switchGuardRef.current = false;
      setAtBottom(false);
      return;
    }
    // 无缓存 / 之前贴底 —— 贴底
    stickToBottomRef.current = true;
    setAtBottom(true);
    switchGuardRef.current = true;
    if (!touchActiveRef.current && !userInterruptRef.current) {
      el.scrollTop = el.scrollHeight;
      if (el.scrollTop > 2) setHasScrolledTop(true);
    }
    const timer = setTimeout(() => {
      switchGuardRef.current = false;
      if (listRef.current && stickToBottomRef.current && !touchActiveRef.current && !userInterruptRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMessages, sessionId, listLoaded, sessionReady]);

  // 搜索定位与高亮：点击搜索结果进入会话后，平滑居中滚动到目标消息并高亮闪烁。
  // 与吸顶胶囊共用同一条定位事务（align: center 保留旧 scrollIntoView({block:'center'})
  // 的观感），目标缺失的重试 + 一次有界 loadOlder 续命都交由事务看门狗 —— 同会话不再有
  // 第二套定位循环。此处只保留「等列表挂载」的等待窗口。
  useEffect(() => {
    if (!searchHighlight || searchHighlight.sessionId !== sessionId) return;
    const targetId = searchHighlight.messageId;
    if (!targetId) {
      useRemoteStore.getState().setSearchHighlight(null);
      return;
    }

    let attempts = 0;
    const maxAttempts = 15;
    let timer: number | undefined;

    const tryLocate = (): void => {
      if (!listRef.current) {
        if (attempts < maxAttempts) {
          attempts += 1;
          timer = window.setTimeout(tryLocate, 250);
        } else {
          useRemoteStore.getState().setSearchHighlight(null);
        }
        return;
      }
      beginJumpToMessage(targetId, { align: 'center' });
      useRemoteStore.getState().setSearchHighlight(null);
    };

    timer = window.setTimeout(tryLocate, 120);
    return () => {
      if (timer) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchHighlight, sessionId]);

  // 用户手指落屏/滚轮 = 后续滚动是真实用户意图：立即解除 switchGuard，让
  // onScroll 正常判定离底。否则进长对话立刻上划会被守卫吞掉（stickToBottom
  // 滞留 true），恢复定时器 + 渐进前插贴底会把视口反复拉回底部（画面闪动）。
  // 程序化恢复滚动（scrollTop 赋值）不会触发 pointer/wheel，解除是安全的。
  const onListUserIntent = (): void => {
    switchGuardRef.current = false;
    if (jumpLockRef.current.active) cancelJumpRef.current('user-intent');
  };

  // 流式输出期的「上滑打断跟随」必须在手势层立即解除贴底，不能等 onScroll 判离底：
  // drip（40ms）持续撑高内容时 ResizeObserver 每拍钉底（scrollTop=scrollHeight），
  // 主线程写 scrollTop 会直接中断触摸惯性滚动，并把随后到达的 scroll 事件读数拉回
  // 「贴底」（near=true）——stickToBottom 滞留 true，表现 = 上滑后 AI 再输出又被拽回
  // 底部。scrollTop 会被钉底篡改，判方向只能用手指/滚轮自身位移（不受钉底影响）。
  // 判定用相对手势起点的累计位移：慢速拖动单帧位移仅 1~3px，逐帧取阈值永远过不了。
  //
  // 打断信号分两级：
  //  - upwardGestureRef（本手势进行中）：onScroll 据此拒绝 near=true 复挂——手势期间
  //    的「贴底」读数可能是钉底刚落位而非用户回滚（探针实测快甩开头 oscillation 即此）。
  //  - userInterruptRef（粘性打断）：手势结束/被 touchcancel 后仍有效。进长对话时
  //    loading→首屏的内容树整体替换会移除触摸起点元素、触发 touchcancel，本手势后续
  //    touchmove 全部丢失（探针实测 React onTouchMove 一个都收不到）——所以触摸监听
  //    挂 window 捕获阶段（目标替换前已拿到足够位移），且首屏贴底恢复决策要查本标志：
  //    加载窗口内已在向上翻的用户，首屏不得钉底。
  // 向上翻（手指下滑 / 滚轮上滚）→ 立即解除贴底；回滚到底仍由 onScroll near=true 复挂。
  /** 记录一次「向上翻」打断：置两级标志；内容已可滚动时立即解除贴底。
   *  内容尚未上屏/不满一屏时只记意图，供首屏钉底决策。 */
  const applyUpwardInterrupt = (): void => {
    userInterruptRef.current = true;
    upwardGestureRef.current = true;
    downwardIntentRef.current = false;
    switchGuardRef.current = false;
    const el = listRef.current;
    if (!el || el.scrollHeight <= el.clientHeight + 1) return;
    if (stickToBottomRef.current) {
      stickToBottomRef.current = false;
      setAtBottom(false);
    }
  };

    /** 用户已真实滚回底部：清除粘性打断并恢复贴底态（手势层也可直接调用，
     *  避免慢速拖动时 scroll 事件步进太小、onScroll 的方向判断迟迟不成立）。 */
    const markAtBottom = (el: HTMLElement): void => {
      if (!isAtBottomEdge(el)) return;
      userInterruptRef.current = false;
      downwardIntentRef.current = false;
      upwardGestureRef.current = false;
      stickToBottomRef.current = true;
      setAtBottom(true);
      saveScrollPos(sessionId, el, true);
    };
  useEffect(() => {
    let start: { x: number; y: number } | null = null;
    let lastX: number | null = null;
    let lastY: number | null = null;
    let touchDyAccum = 0;
    const finishTouch = (e: TouchEvent): void => {
      const el = listRef.current;
      const wasActive = touchActiveRef.current;
      if (!wasActive) {
        start = null;
        return;
      }
      const startedAt = touchStartTopRef.current;
      const startedNearBottom = touchStartNearBottomRef.current;
      const epoch = ++touchEpochRef.current;
      touchStartTopRef.current = null;
      touchStartNearBottomRef.current = false;
      // 即使 touchmove 被原生滚动/touchcancel 吞掉，也依据手势起点/终点的
      // 坐标差与 scrollTop 净变化补判方向（后者只在触摸期间抑制了自动钉底
      // 时可信，因此上面的 RO/layoutEffect 都已禁止触摸中写 scrollTop）。
      if (start) {
        const t = e.changedTouches[0] ?? e.touches[0];
        if (t) {
          const dy = t.clientY - start.y;
          const dominant = Math.abs(dy) > Math.abs(t.clientX - start.x);
          if (dy > 8 && dominant) {
            applyUpwardInterrupt();
          } else if (dy < -8 && dominant) {
            downwardIntentRef.current = true;
            upwardGestureRef.current = false;
            if (el) markAtBottom(el);
          }
        }
      }
      if (el && startedAt != null) {
        const scrollDelta = el.scrollTop - startedAt;
        if (scrollDelta < -4) {
          applyUpwardInterrupt();
        } else if (scrollDelta > 4) {
          downwardIntentRef.current = true;
          upwardGestureRef.current = false;
          markAtBottom(el);
        }
      }
      start = null;
      upwardGestureRef.current = false; // 手势结束；粘性打断保留（惯性/后续钉底仍尊重）
      // iOS/Android 可能先派 touchend、后落 final scrollTop/momentum。这里先保持
      // touchActive=true 一小段时间，继续禁止 RO/layoutEffect 钉底；等原生滚动
      // 走一拍后再补判 scrollTop 净变化。无向上打断且起点本来贴底才补钉底。
      window.setTimeout(() => {
        if (activeSessionIdRef.current !== sessionId || touchEpochRef.current !== epoch) return;
        const el2 = listRef.current;
        touchActiveRef.current = false;
        if (!el2) return;
        if (startedAt != null) {
          const lateDelta = el2.scrollTop - startedAt;
          // 迟到的 scrollTop 下降不可判为「用户上滑」：点击 Thinking 折叠、
          // 内容高度动画收缩都会让 scrollTop 在 touchend 之后变小，若在这里
          // applyUpwardInterrupt 会把列表错误锁成离底态。真正的向上滚动由
          // touchmove/onScroll 负责；这里只处理明确的向下回底。
          if (lateDelta > 4) {
            downwardIntentRef.current = true;
            upwardGestureRef.current = false;
            markAtBottom(el2);
          }
        }
        if (stickToBottomRef.current && !userInterruptRef.current && startedNearBottom) {
          el2.scrollTop = el2.scrollHeight;
        }
      }, 80);
    };
    const onTouchStart = (e: TouchEvent): void => {
      const el = listRef.current;
      const t = e.touches[0];
      // 列表未挂载（!listLoaded / !session 整页加载态早退，listRef=null）：仍记手势
      // 起点——否则加载窗口内的上滑对打断机制完全不可见，首屏钉底 + 恢复定时器 +
      // RO 会在内容落地后把视口拉回底部（entry 探针实测：全程手势零记录、钉死底部）。
      // 没有可滚列表时不挂 touchActive（没什么可抑制），只攒位移供 onTouchMove 判方向；
      // applyUpwardInterrupt 本身处理 !el（只置标志位），首屏钉底决策会查这些标志。
      if (t && !el) {
        start = { x: t.clientX, y: t.clientY };
        lastX = t.clientX;
        lastY = t.clientY;
        touchDyAccum = 0;
        touchEpochRef.current += 1;
        touchActiveRef.current = false;
        touchStartTopRef.current = null;
        touchStartNearBottomRef.current = false;
        return;
      }
      if (!t || !el || !el.contains(e.target as Node)) {
        start = null;
        lastX = null;
        lastY = null;
        touchDyAccum = 0;
        touchEpochRef.current += 1;
        touchActiveRef.current = false;
        touchStartTopRef.current = null;
        touchStartNearBottomRef.current = false;
        return;
      }
      start = { x: t.clientX, y: t.clientY };
      lastX = t.clientX;
      lastY = t.clientY;
      touchDyAccum = 0;
      touchEpochRef.current += 1;
      touchActiveRef.current = true;
      touchStartTopRef.current = el.scrollTop;
      touchStartNearBottomRef.current = isNearBottom(el);
      upwardGestureRef.current = false;
      downwardIntentRef.current = false; // 新手势重新判定方向
      switchGuardRef.current = false;
    };
    const onTouchMove = (e: TouchEvent): void => {
      if (!start || lastX == null || lastY == null) return;
      // 真实拖动（起点在列表内）立即交还滚动权：胶囊点按不产生 touchmove，
      // 命中即用户意图，继续让位会把手指下方的内容持续拉回落点。
      if (jumpLockRef.current.active) cancelJumpRef.current('user-intent');
      const t = e.touches[0];
      if (!t) return;
      const frameDx = t.clientX - lastX;
      const frameDy = t.clientY - lastY;
      lastX = t.clientX;
      lastY = t.clientY;
      if (Math.abs(frameDy) <= Math.abs(frameDx)) return;
      if (frameDy > 0) {
        if (touchDyAccum < 0) touchDyAccum = 0;
        touchDyAccum += frameDy;
        if (touchDyAccum > 8) {
          applyUpwardInterrupt();
          touchDyAccum = 0;
        }
      } else if (frameDy < 0) {
        if (touchDyAccum > 0) touchDyAccum = 0;
        touchDyAccum += frameDy;
        if (touchDyAccum < -8) {
          downwardIntentRef.current = true;
          upwardGestureRef.current = false;
          const el = listRef.current;
          if (el) markAtBottom(el);
          touchDyAccum = 0;
        }
      }
    };
    const onTouchEnd = (e: TouchEvent): void => finishTouch(e);
    window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    window.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
    window.addEventListener('touchend', onTouchEnd, { capture: true });
    window.addEventListener('touchcancel', onTouchEnd, { capture: true });
    return () => {
      window.removeEventListener('touchstart', onTouchStart, { capture: true });
      window.removeEventListener('touchmove', onTouchMove, { capture: true });
      window.removeEventListener('touchend', onTouchEnd, { capture: true });
      window.removeEventListener('touchcancel', onTouchEnd, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const onListWheel = (e: React.WheelEvent<HTMLDivElement>): void => {
    if (jumpLockRef.current.active) cancelJumpRef.current('user-intent');
    if (e.deltaY < 0) applyUpwardInterrupt();
    else {
      downwardIntentRef.current = true;
      upwardGestureRef.current = false;
      switchGuardRef.current = false;
    }
  };

  // onScroll：实时更新贴底态并保存位置快照（同桌面：不在 effect 里存——
  // effect 执行时 DOM 已换内容，读到的是垃圾值）。switchGuard 期间只允许
  // near→true（贴底成功），不允许误判 false。接近顶部时向上翻页加载更早消息。
  const onListScroll = (): void => {
    const el = listRef.current;
    if (!el) return;
    lastScrollAtRef.current = performance.now();
    // 先算只读读数再采样：下面「收缩钳位」事件必须跳过视口锚点采样，否则
    // rAF 重采样会把锚点污染成底部锚点，holdViewAnchor 就再也拉不回跳转落点。
    const prevTop = lastScrollTopRef.current;
    const step = prevTop == null ? 0 : el.scrollTop - prevTop;
    const prevHeight = lastScrollHeightRef.current;
    const heightNow = el.scrollHeight;
    const contentShrunk = prevHeight != null && heightNow < prevHeight - 1;
    const near = isNearBottom(el);
    // 「收缩钳位」签名：内容变矮 → scrollTop 顶过新的 maxScroll → 浏览器把 scrollTop
    // 钳到内容末尾并派发本次 scroll。这不是用户滚动，**任何复挂贴底的判据都不得采信**：
    // 落点在内容尾部附近时（点胶囊跳最后一轮提问即此形态）必现。
    const clampedByShrink = contentShrunk && step < -1 && near;
    if (!clampedByShrink) sampleViewAnchor(); // 离底兜底锚点跟着视口走（rAF 节流）
    if (jumpLockRef.current.active) {
      // 定位事务独占滚动写入权：只保鲜基线（交还后方向判定不吃陈旧基准）并继续采样
      // 视口锚点（回交契约 201 时锚点新鲜无空窗），绝不碰
      // stickToBottom / userInterrupt / atBottom / nearSettle / saveScrollPos ——
      // 这里每碰一个都会把定位重新武装成贴底态，随后被 RO 拽回底部。
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      return;
    }
    const scrolled = el.scrollTop > 2;
    setHasScrolledTop((prev) => (prev !== scrolled ? scrolled : prev));
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = heightNow;
      if (!switchGuardRef.current && step < -2 && !contentShrunk && !near) {
        // scrollTop 真实向历史方向移动，且不是折叠动画等高度收缩造成的钳制：
        // 即使 touchstart 在应用挂载前/被吞掉，也按实际滚动方向解除贴底。
        userInterruptRef.current = true;
        upwardGestureRef.current = false;
        downwardIntentRef.current = false;
        if (stickToBottomRef.current) {
          stickToBottomRef.current = false;
          setAtBottom(false);
        }
      }
      if (step < -1) downwardAccumRef.current = 0;
      else if (step > 0) downwardAccumRef.current += step;
      // 慢速拖动时单次 scroll 事件步进可能只有 0~1px，按累计向底位移判定。
      const movedTowardBottom = downwardAccumRef.current >= 4;
      const atEdge = isAtBottomEdge(el);
    if (!near) {
      if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
      nearSettleTimerRef.current = null;
      nearSettleTopRef.current = null;
      nearSettleHeightRef.current = null;
    }
    if (!near && switchGuardRef.current) return;
    // near=true 两种不可信情形，禁止复挂贴底： 向上手势进行中（钉底落位伪装成
    // 回滚到底）； 用户打断跟随以来未明确向下回滚（惯性残帧/前插补偿把 scrollTop
    // 推近底部而非用户意愿）。两者都保持离底、按钮可见。
    if (near && (upwardGestureRef.current || (userInterruptRef.current && !downwardIntentRef.current))) {
      // 只要 scrollTop 真实累计回到底部边缘，即使 upwardGesture 还挂着（手指未松开、
      // touchmove 未及时翻转标志），也立即清除打断  这是「按住不放滑回底」的关键。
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
        // **闸门**：该窗口只服务「用户手指把视口送到近底」这一情形（慢拖贴底可能既不产生
        // touchmove 方向信号、scroll 步进也太小，才需要这 120ms 静止补判）。此处用户证据
        // 只有「手指在屏」一种 —— 本臂入口要求 `!downwardIntent`，故 downwardIntentRef 在此
        // 恒为 false，写进析取式只会误导（曾如此），故只留 touchActive。
        // 收缩钳位事件是浏览器把 scrollTop 钳到底的伪到底，一律不得挂这个定时器 ——
        // 挂上就等于把定位/打断态重新武装成贴底，下一次内容增长即被 RO 拽回底部（用户报障形态）。
        if (!upwardGestureRef.current && !clampedByShrink && touchActiveRef.current) {
          nearSettleTopRef.current = el.scrollTop;
          nearSettleHeightRef.current = el.scrollHeight;
          if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
          nearSettleTimerRef.current = setTimeout(() => {
            nearSettleTimerRef.current = null;
            const el2 = listRef.current;
            if (!el2 || upwardGestureRef.current) return;
            // 高度判据：调度与开火之间内容收缩过 ⇒ 这次「仍在底缘」是回缩把 scrollTop
            // 钳到底的结果，不是用户停在了底部。
            const heightHeld =
              nearSettleHeightRef.current == null || el2.scrollHeight >= nearSettleHeightRef.current - 1;
            if (heightHeld && isAtBottomEdge(el2) && (nearSettleTopRef.current == null || el2.scrollTop >= nearSettleTopRef.current - 2)) {
              markAtBottom(el2);
            }
            nearSettleTopRef.current = null;
            nearSettleHeightRef.current = null;
          }, 120);
        }
        return;
      }
    }
    if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
    nearSettleTimerRef.current = null;
    nearSettleTopRef.current = null;
    nearSettleHeightRef.current = null;
    // 收缩钳位事件：到底缘是浏览器钳制的产物，不是用户回底。**仅在非跟随态**（跳转/打断后）
    // 拒收，绝不收养为贴底跟随、也不清粘性打断（否则定位落点被钳到底后立即被重新武装，
    // 随后被 RO 拽走）。**跟随态必须放行**（落到下面的 `stickToBottomRef = near`）：入场
    // 默认贴底与流式跟随期间，一次「提交后迟滞收缩」同样会产生本签名，若在此无条件解除
    // 跟随，跟随会一直掉线（契约 201 明文要求贴底跟随态不进迟滞布局的兜底分支）。
    if (clampedByShrink && !stickToBottomRef.current) {
      // 顺带取消**已排队**的视口锚点采样：只跳过本次采样挡不住在途 rAF，它仍会在钳位态
      // 采样、把锚点污染成底部锚点，随后 holdViewAnchor 算出 delta≈0 而放弃把落点拉回。
      if (viewAnchorRafRef.current) {
        cancelAnimationFrame(viewAnchorRafRef.current);
        viewAnchorRafRef.current = 0;
      }
      stickToBottomRef.current = false;
      setAtBottom(false);
      saveScrollPos(sessionId, el, false);
      if (el.scrollTop < 80) void loadOlder();
      return;
    }
    stickToBottomRef.current = near;
    if (atEdge) {
      userInterruptRef.current = false; // 真实回到底部边缘 = 恢复跟随，清除粘性打断
      downwardIntentRef.current = false;
    }
    setAtBottom(atEdge);
    saveScrollPos(sessionId, el, atEdge);
    if (el.scrollTop < 80) void loadOlder();
  };

  /** 「回到底部」：先恢复贴底跟随再平滑滚动（途中新内容由 ResizeObserver 接管）。 */
  const scrollToBottom = (): void => {
    // 回到底部是显式回程：先释放定位事务（'scroll-bottom' 不写离底落点），再恢复跟随。
    if (jumpLockRef.current.active) cancelJumpRef.current('scroll-bottom');
    const el = listRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    userInterruptRef.current = false;
    upwardGestureRef.current = false;
    downwardIntentRef.current = false;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  /** 点击吸顶提问胶囊回跳：滚动权收归定位事务（唯一写入方），此处只上报 id。
   *  经 ref 取值：beginJumpToMessage 每次渲染重建，直接进依赖会让回调身份抖动。 */
  const jumpBeginRef = useRef<(id: string, opts?: { align?: JumpAlign }) => boolean>(() => false);
  jumpBeginRef.current = beginJumpToMessage;
  const handleJumpToQuestion = useCallback((msgId: string): void => {
    jumpBeginRef.current(msgId, { align: 'start' });
  }, []);

  // ResizeObserver 追高（同桌面）：贴底期间内容/视口任何高度变化（新消息、
  // 流式增长、图片加载、键盘顶起视口）都逐帧贴底，离底则完全不干预。
  // 注意依赖可渲染状态：sessionsLoaded/session 就绪前列表未挂载（refs 为
  // null），就绪后必须重挂观察器 —— 只依赖 sessionId 会错过这次重挂。
  const canRenderList = listLoaded && !!session;
  useEffect(() => {
    if (!canRenderList) return;
    const el = listRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
      const ro = new ResizeObserver(() => {
        if (jumpLockRef.current.active) {
          // 定位事务独占滚动写入权：贴底分支与视口锚定全部让位，改为把落点拉回目标
          //（内容高度变化正是「动画被腰斩 / 落点被挪走」的来源）。
          assertJumpPosition();
          return;
        }
        if (
          stickToBottomRef.current &&
          !userInterruptRef.current &&
          !upwardGestureRef.current &&
          !touchActiveRef.current
        ) {
          el.scrollTop = el.scrollHeight;
          // RO 主动贴底时同步回写按钮态：Thinking 等折叠动画逐帧收缩时，
          // onScroll 可能错过最后一帧，避免已贴底却残留「回到底部」按钮。
          setAtBottom(true);
        } else if (el.scrollHeight - el.clientHeight <= 0) {
          // 内容不满一屏：离底态失去意义，就地复位贴底（同桌面 ChatView）。
          // **不清 userInterrupt**：折叠动画/内容收缩期「不满屏」可能只是瞬态，抹掉粘性
          // 打断等于替用户/定位事务表态 —— 随后内容一增长就被贴底分支拽回底部（短会话
          // 与折叠收缩期高发）。视觉与按钮语义（setAtBottom(true)）保持不变；用户向下
          // 手势仍由 onListScroll / markAtBottom 恢复跟随。
          stickToBottomRef.current = true;
          setAtBottom(true);
        } else if (!stickToBottomRef.current && !touchActiveRef.current && !upwardGestureRef.current) {
          // 离底兜底：内容高度迟滞变化（提交之后才定稿的收口/回包/动画）不得甩动视口。
          holdViewAnchor(el);
        }
      });
      ro.observe(content);
      ro.observe(el);
      return () => ro.disconnect();
    }, [canRenderList, sessionId]);

  const forkToEngine = async (
    engineId: string,
    handover: RemoteEngineSwitchHandover,
    progressMsg?: string,
    agentPreset?: string,
  ): Promise<void> => {
    // 预检在途同样挡：预检还没结论就 fork 会绕过超窗闸门（正是 requestEngineSwitch
    // 要消除的行为）。requestEngineSwitch 交棒时已同步清掉标记，不会自锁。
    if (forkingEngine || engineSwitchPlanningRef.current) return;
    setForkingEngine(engineId);
    setShowEnginePicker(false);
    // toast 是**单槽**（remoteStore.showToast 直接 set({toast})）：降级路径的说明文案
    // 必须由这一条 toast 承载，另起一次 showToast 会被同 tick 的进度文案顶掉看不见。
    showToast(progressMsg ?? `正在分叉到 ${ENGINE_DISPLAY[engineId] ?? engineId}…`);
    try {
      const r = await client.call<SessionForkResult>(
        'session.forkToEngine',
        { sessionId, engineId, handover, ...(agentPreset ? { agentPreset } : {}) },
        120_000,
      );
      // 新桌面直接回传会话投影：原地换引擎（空白会话）时先更新本机会话头，
      // 再主动拉一次 runtime，避免继续显示旧引擎的模型/思考深度。
      if (r.session) useRemoteStore.getState().upsertSession(r.session);
      const inPlace = r.inPlace === true || r.newSessionId === sessionId;
      if (inPlace) {
        showToast(isZh ? '已切换引擎' : 'Engine switched');
        void loadRuntime(sessionId)
          .then((v) => setRuntime(sessionId, v))
          .catch(() => undefined);
        void refreshSessions();
      } else {
        // 输入框草稿（正文/图片）随切换引擎带到新会话：fork 分支复制一份到
        // 新会话 id，原会话草稿保留（切回原会话仍可继续编辑）；原地换引擎
        // 时 id 不变，无需复制。图片草稿为纯内存，复制引用即可。
        const snap = useRemoteStore.getState();
        const carriedText = snap.drafts[sessionId];
        const carriedImages = snap.draftImages[sessionId];
        if (carriedText !== undefined) snap.setDraft(r.newSessionId, carriedText);
        if (carriedImages !== undefined && carriedImages.length > 0) {
          snap.setDraftImages(r.newSessionId, carriedImages);
        }
        showToast(isZh ? '已创建新会话' : 'New session created');
        // 切换引擎生成新会话时以 replaceState 覆盖当前主会话历史，
        // 确保后续按手机系统返回键时直接回到首页，而不会回溯到上一个主对话。
        history.replaceState(null, '', `#session/${r.newSessionId}`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      }
    } catch (err) {
      // 失败原因必须透传：预检通过后 fork 期间历史可能又增长，主进程闸门会在
      // 此刻拒绝（over）——只显示「分叉失败」会把「请改选只带最近 N 轮」这条
      // 唯一可执行的指导吞掉（桌面同路径有完整公告）。
      const detail = err instanceof Error ? err.message.trim() : '';
      showToast(detail || (isZh ? '分叉失败' : 'Fork failed'));
    } finally {
      setForkingEngine(null);
    }
  };

  /** 切引擎编排（测量与决策分离，不替用户做有损选择）。
   *
   *  选中引擎 → 先收起选择器（契约 69：与旧版一致的既有行为）→ 纯测量预检
   *  `session.engineSwitchPlan`，再按 tier 分流：
   *   - ok / tight / unknown → 直接全量交接（tight 的「建议压缩」由主进程发系统公告，手机端不管）；
   *   - over → **不 fork**，弹决策框把实测数字摆给用户，由其在「取消 / 仅带最近 N 轮」里选；
   *   - 预检本身不可用（断网 / 旧桌面无此方法）→ 不挡路，toast 说明后按全量继续
   *     （主进程侧仍有硬闸门兜底，绝不会把超载种子静默塞进目标窗口）。
   *
   *  预检是纯测量（不建会话、不建 worktree、不写盘），但**整段仍占
   *  `engineSwitchPlanning` 单飞锁**：预检在途时放第二次点击进来会并发出两个决策
   *  （A 弹决策框 / B 直接 fork，或决策框载荷被覆盖）。三条出口都按语义释放：
   *   - over → **必须释放**（用户点取消后入口要立即恢复可用，锁留到决策框期就永久禁用）；
   *   - 继续 fork / 预检抛错 → 先同步清预检标记再**紧接**调用 forkToEngine（后者首行
   *     同步置 forkingEngine），两把锁首尾相接，不留「谁都没锁」的窗口期。 */
  const requestEngineSwitch = async (engineId: string, agentPreset?: string): Promise<void> => {
    if (forkingEngine || engineSwitchPlanningRef.current) return;
    setShowEnginePicker(false);
    setEngineSwitchPlanningBoth(engineId);
    let plan: RemoteEngineSwitchPlan | null = null;
    try {
      try {
        plan = await client.call<RemoteEngineSwitchPlan>('session.engineSwitchPlan', {
          sessionId,
          engineId,
          ...(agentPreset ? { agentPreset } : {}),
        });
      } catch {
        // 预检不可用（断网 / 旧桌面无此方法）：不挡路，说明后按全量继续（plan 留 null）。
        plan = null;
      }
      // 目标模型明确不在目录：换档位救不了，直接给可行动提示，不混进 over 决策框。
      if (plan && plan.targetModelIssue === 'not-in-catalog') {
        showToast(t('engineSwitchTargetModelMissing', { model: plan.targetModelId }));
        return;
      }
      // 有原生交接时全量档不经过文本种子，预检按实际通道给 ok；over 只在
      // 文本种子真的装不下且没有原生出路时出现。
      if (plan && plan.tier === 'over' && !plan.nativeCapable) {
        // 决策框期不持锁：它是等待人输入的静止态，不是在途动作 —— 用户可能取消或改选
        // 别的引擎，占锁会把入口永久锁死。真相干的互斥由真正 fork 时的 forkingEngine 承担。
        setEngineSwitchOver({ engineId, plan, agentPreset });
        setEngineSwitchOverOpen(true);
        return;
      }
    } finally {
      // 三条出口（over / 继续 fork / 预检抛错）都经这里放锁，含「toast 本身抛错」这类
      // 意外路径 —— 漏放一次入口就永久禁用，故不放逐分支手写释放。
      setEngineSwitchPlanningBoth(null);
    }
    // 交棒给 forkToEngine 的单飞锁：finally 刚同步清掉预检标记，紧接着调用（无 await
    // 间隔），后者首行同步置 forkingEngine —— 两把锁首尾相接，不留「谁都没锁」的窗口。
    await forkToEngine(engineId, { mode: 'full' }, plan ? undefined : t('engineSwitchPrecheckFailed'), agentPreset);
  };

  /** 创建普通永久分支：与 Sidechat 不同，新会话会进入手机首页会话列表。 */
  const forkChat = async (): Promise<void> => {
    if (forking) return;
    haptics.impact('light');
    setForking(true);
    showToast(isZh ? '正在创建分支…' : 'Forking chat…');
    try {
      const r = await client.call<ForkChatResult>('session.fork', { sessionId }, 120_000);
      if (r.session) useRemoteStore.getState().upsertSession(r.session);
      void refreshSessions();
      showToast(t('forkChatCreated'));
      // fork 创建新分支时以 replaceState 覆盖当前主会话历史，
      // 确保后续按手机系统返回键时直接回到首页，而不会回溯到上一个主对话。
      history.replaceState(null, '', `#session/${r.sessionId}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    } catch {
      showToast(t('forkChatFailed'));
    } finally {
      setForking(false);
    }
  };

  /** 打开分支对话（乐观更新）：点击即挂载覆盖层播进场动画，层内 BrandHero
   *  loading；sidechat.open 幂等（同父已有活分支直接复用并返回）。fork +
   *  warmUp 可能耗时较长，超时对齐 forkToEngine 的 120s。失败保持覆盖层挂载，
   *  层内错误卡 + 重试（复用 runSidechatOpen）；用户在打开中途关层 = 迟到的
   *  RPC 结果直接丢弃（分支仍在桌面侧，下次打开幂等复用）。 */
  const runSidechatOpen = async (): Promise<void> => {
    if (sidechatOpeningRef.current) return;
    sidechatOpeningRef.current = true;
    setSidechatOpening(true);
    try {
      const r = await client.call<SidechatOpenResult>('sidechat.open', { parentId: sessionId }, 120_000);
      if (sidechatVisibleRef.current) setSidechat(r);
    } catch {
      /* 失败保持挂载：层内错误态 + 重试，不 toast 弹回 */
    } finally {
      sidechatOpeningRef.current = false;
      setSidechatOpening(false);
    }
  };

  const openSidechat = (): void => {
    if (sidechatVisibleRef.current) return;
    haptics.impact('light');
    sidechatVisibleRef.current = true;
    setSidechatVisible(true);
    void runSidechatOpen();
  };

  /** 关层（离场动画播完后由覆盖层回调）：复位全部乐观状态。 */
  const closeSidechat = (): void => {
    sidechatVisibleRef.current = false;
    setSidechatVisible(false);
    setSidechat(null);
  };

  /** 重命名提交：store action 乐观更新 + RPC，失败 toast + 回滚（action 内处理）。 */
  const submitRename = async (): Promise<void> => {
    const next = renameDraft.trim();
    if (!next || renaming) return;
    setRenaming(true);
    try {
      await renameSession(sessionId, next);
      setShowRename(false);
      showToast(isZh ? '已重命名' : 'Renamed');
    } finally {
      setRenaming(false);
    }
  };

  /** 工作区调整：先拉最新 SafeSessionMeta（含 workspaceRoots 投影）再开弹层。 */
  const openWorkspaceSheet = async (): Promise<void> => {
    setShowTitleMenu(false);
    try {
      const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
      setWsMeta(m);
      setShowWs(true);
    } catch {
      showToast('读取会话信息失败');
    }
  };

  /** 文件与变更：先拉最新 SafeSessionMeta，再开只读浏览抽屉。 */
  const openFilesSheet = async (initialTab: 'files' | 'changes' = 'files'): Promise<void> => {
    setShowTitleMenu(false);
    setFilesInitialTab(initialTab);
    try {
      const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
      setWsMeta(m);
      setShowFiles(true);
    } catch {
      showToast('读取会话信息失败');
    }
  };

  /** 变更 Pill 直达：设置变更 Tab，拉取 meta 并打开抽屉。 */
  const openChangesSheet = async (): Promise<void> => {
    setFilesInitialTab('changes');
    if (wsMeta) {
      setShowFiles(true);
      return;
    }
    try {
      const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
      setWsMeta(m);
      setShowFiles(true);
    } catch {
      showToast('读取会话信息失败');
    }
  };

  /** 气泡文件魔法贴/FileChip 点击：打开工作区抽屉并直达该文件详情
   *  （nonce 驱动连点同文件也重定位；wsMeta 未拉取时先拉）。 */
  const [fileRefOpen, setFileRefOpen] = useState<{ path: string; nonce: number } | null>(null);
  const openFileRefPreview = useCallback(
    async (path: string): Promise<void> => {
      haptics.impact('light');
      setFileRefOpen({ path, nonce: Date.now() });
      if (wsMeta) {
        setShowFiles(true);
        return;
      }
      try {
        const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
        setWsMeta(m);
        setShowFiles(true);
      } catch {
        showToast('读取会话信息失败');
      }
    },
    [wsMeta, sessionId, showToast],
  );

  /** 选区/批注魔法贴点击：打开快照查看抽屉（快照正文经 session.selectionSnapshot 按需拉取）。 */
  const [selView, setSelView] = useState<SelectionViewTarget | null>(null);
  const openSelectionView = useCallback((messageId: string, ref: RemoteSelectionRef): void => {
    haptics.impact('light');
    setSelView({ messageId, ref });
  }, []);

  /** 拉取历史用户消息图片（懒加载 + 内存缓存）。
   *  桌面 getMessages 投影只给 imageCount，这里按 messageId 批量取 data URL，
   *  成功后写入 userImages 供 MessageBubble 显示缩略图/点击灯箱。 */
  const loadUserImages = useCallback(
    async (ids: string[]): Promise<void> => {
      const missing = ids
        .filter((id) => !userImages[id]?.length && !previews[id]?.length && !userImageFetchingRef.current.has(id) && !userImageMissedRef.current.has(id))
        ;
      if (missing.length === 0) return;
      for (const id of missing) userImageFetchingRef.current.add(id);
      try {
        const result = await client.call<Record<string, string[]>>('session.getUserImages', { sessionId, messageIds: missing }, 45_000);
        if (activeSessionIdRef.current !== sessionId) return;
        const next: Record<string, string[]> = {};
        for (const [id, urls] of Object.entries(result)) {
          if (urls?.length) next[id] = urls;
        }
        if (Object.keys(next).length > 0) {
          cacheUserImages(sessionId, next);
          setUserImages((prev) => ({ ...prev, ...next }));
        }
          for (const id of missing) {
            if (!next[id]) userImageMissedRef.current.add(id);
          }
      } catch {
        // 老桌面没有该 RPC / 网络失败：保留 📷 计数徽标，不阻塞消息展示。
      } finally {
        for (const id of missing) userImageFetchingRef.current.delete(id);
      }
    },
    [sessionId, previews, userImages],
  );

  // runtime 韧性：进页时 getRuntime 可能先于引擎目录就绪返回空壳视图，或推送
  // 在断线窗口丢失 —— ready 且无 runtime 时每 2.5s 补拉（拿到即停）。
  const hasRuntime = !!runtimeBySession[sessionId];
  useEffect(() => {
    if (effectiveArchivedView || connState !== 'ready' || !sessionsLoaded || hasRuntime) return;
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      // 隐藏期不发请求但仍照常计数/续排：用户看不到补拉结果，而回到前台由
      // syncForeground 收口；纯粹省掉不可见期的白跑（预算消耗照旧，不改变语义）。
      if (document.visibilityState === 'visible') {
        void loadRuntime(sessionId)
          .then((v) => setRuntime(sessionId, v))
          .catch(() => undefined);
      }
      if (tries >= 12) clearInterval(t);
    }, 2500);
    return () => clearInterval(t);
  }, [effectiveArchivedView, connState, sessionsLoaded, hasRuntime, sessionId, setRuntime]);

  // 消息韧性：首次拉取失败（断连窗口 / 超时 / 限速被静默吞）时补拉（拿到即停）——
  // 否则空列表会一直停在「正在加载」，直到切会话/刷新才有出口。
  // 快档 2.5s 打满 FIRST_PAINT_RETRY_FAST_TRIES 次后转慢档**继续补**，而不是彻底
  // 停手：正常重连会经 reconnecting/authenticating 回到 ready，connState 变化让本
  // effect 重挂、预算随之重置；但「僵尸 socket（浏览器不派发 onclose）+ 静止会话
  // （没有任何 invalidate/turnEnded 去驱动 refetch）」这条路上 connState 恒为 ready
  // 且无事件，旧实现（12 次即 clearInterval）会把页面永久钉在「加载中…」。
  // 慢档只在 tailLoaded=false 期间存在（成功即因依赖变化卸载），不是常驻轮询。
  useEffect(() => {
    if (connState !== 'ready' || !listLoaded || tailLoaded) return;
    let alive = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      if (!alive) return;
      tries += 1;
      // 隐藏期不补拉，但**照常续排**：回到前台后的下一拍即可继续，不会把页面钉在加载态。
      if (document.visibilityState === 'visible') void startInitialLoad();
      timer = setTimeout(tick, tries < FIRST_PAINT_RETRY_FAST_TRIES ? FIRST_PAINT_RETRY_FAST_MS : FIRST_PAINT_RETRY_SLOW_MS);
    };
    timer = setTimeout(tick, FIRST_PAINT_RETRY_FAST_MS);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [connState, listLoaded, tailLoaded, startInitialLoad]);

    // 回前台对账补拉：推送只达在线 conn，后台期间错过的 turnEnded/invalidate
    // 不会补发；stream 累积在隐藏期也被跳过（store 注释约定「回前台由 refetch
    // 收口」）—— 这里用带连接等待/重试的 syncForeground 兑现该约定，锁屏解锁
    // 后不会因为 WebSocket 还在重连而漏掉最新内容。
    // 回前台三通道对账（含飞行模式恢复的 online —— 此前缺这一通道）；
    // 切后台则就地取消在途对账。
    useForeground(syncForeground, {
      onHidden: () => {
        foregroundSyncRunRef.current += 1;
        foregroundSyncBusyRef.current = false;
        foregroundAutoRetryAtRef.current = 0;
        setSyncState('idle');
      },
    });

    // 连接是解锁后才慢慢恢复的：若上面那次对账已超时成 error，连接变 ready
    // 后自动再试一次（8s 节流，避免失败时无限热循环）。
    useEffect(() => {
      if (connState !== 'ready' || document.visibilityState !== 'visible' || syncState !== 'error') return;
      const now = Date.now();
      if (now - foregroundAutoRetryAtRef.current < 8000) return;
      foregroundAutoRetryAtRef.current = now;
      void syncForeground();
    }, [connState, syncState, syncForeground]);

    useEffect(
      () => () => {
        foregroundSyncRunRef.current += 1;
        foregroundSyncBusyRef.current = false;
      },
      [],
    );

  // busy = 真正的进行态；closed 是「只读终态」，不算 busy（否则会出现
  // 「执行中」胶囊和「会话已关闭」占位同时显示的矛盾 UI）。
  const busy =
    sending ||
    !!session &&
      (session.status === 'starting' || session.status === 'running' || session.status === 'awaiting' || !!dispatching[sessionId]);
  // 桌面同款双轨：turnBusy = 可中止的回合在跑；inFlight = 广义在途（
  // running/awaiting/dispatching/sending —— 排队/停止钮用它；
  // starting 启动期不算在途，直发后台自动投递）。
  const turnBusy = sending || !!session && (session.status === 'running' || session.status === 'awaiting' || !!dispatching[sessionId]);
  const isStarting = !!session && session.status === 'starting' && !dispatching[sessionId];
  const inFlight = turnBusy || (!!session && !!dispatching[sessionId]);
  // 回合已收尾但引擎侧后台任务仍在跑/待接续（与桌面 Composer 同门槛）：不拦输入，
  // 只把占位换成「后台任务运行中（可继续输入）」。数据源 = runtime 投影的 bg
  // （主进程 SessionManager 镜像，见 SessionRuntimeView.bg）。
  const bg = runtime?.bg;
  const bgRunning = !busy && !isStarting && !!bg && bg.alive + bg.pending > 0;
  // 旧消息兜底：会话已真正消停（无运行回合、无后台存活/待接续）时，允许折叠层
  // 把缺 backgroundKind/backgroundPending 的历史自发回合当作任务链终点。
  // 新消息带精确字段时该位不参与判定。
  const taskRunSettled = !!session && !busy && !(bg && bg.alive + bg.pending > 0);
  // 发送入口的排队边界（与桌面 session.send 预检同口径）：starting 必须直发 ——
  // 服务端会等引擎启动完成后投递 prompt；若折进队列，新建会话没有 turn.ended
  // 触发点，首条消息会滞留到引擎 idle 才派发，白白多等一整段启动时间。
  const queueBusy =
    !!session && (session.status === 'running' || session.status === 'awaiting' || !!dispatching[sessionId]);
  // 文案区分启动/执行（同桌面：ChatView 启动期不显「执行中」、总控台投递在途按
  // 「启动中」）：引擎握手或消息投递在途 = 启动中；真正跑回合 = 执行中。
  // ⚠ dispatching 的 active 窗口 = prompt() 进入 → 回合结束（finally 等
  // adapter.prompt resolve，长回合全程 true），并非只有投递窗口 —— 所以它
  // 只在状态尚未进入 running/awaiting 时（真·投递在途）才归「启动中」，
  // 否则整个回合期间胶囊都停在「启动中」不进「执行中」。
  const engineStarting =
    sending ||
    (!!session &&
      (session.status === 'starting' ||
        (!!dispatching[sessionId] && session.status !== 'running' && session.status !== 'awaiting')));

  // 顶栏胶囊的语义标签（屏幕阅读器/长按提示）：视觉位可能被时长数字占用，
  // 无障碍名恒为当前阶段词。
  const busyLabel = sending
    ? isZh
      ? '派发中'
      : 'Sending'
    : enqueuing
      ? isZh
        ? '排队中'
        : 'Queued'
      : engineStarting
        ? isZh
          ? '启动中'
          : 'Starting'
        : isZh
          ? '执行中'
          : 'Running';

  // ── worktree 合流（桌面 WorktreeMergeBar/Panel 的移动端同构）──
  // 输入框上方 rails 行条（有待合流提交/冲突解决中时浮现，点按开合流抽屉）+
  // 顶栏 worktree 徽标入口。precheck 只读探测：挂载 + 回合收尾（invalidate 计数
  // 变化）+ 抽屉动作回调三处触发；RPC 失败静默置 null（行条隐藏）。
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergePrecheck, setMergePrecheck] = useState<WorktreeMergePrecheckRpcResult | null>(null);
  // 在途请求归属的会话：切会话后迟到的响应直接丢弃（桌面 MergeBar 同款手法）。
  const mergeReqSession = useRef<string | null>(null);
  const isWorktreeSession = !!session?.worktreeBranch && !effectiveArchivedView;
  const refreshMergePrecheck = useCallback((sid: string): void => {
    mergeReqSession.current = sid;
    client
      .call('worktree.mergePrecheck', { sessionId: sid })
      .then((r) => {
        if (mergeReqSession.current !== sid) return;
        const res = r as WorktreeMergePrecheckRpcResult;
        setMergePrecheck(res);
        // 回写共享 pendingSummary 快照：顶栏徽标色调的唯一数据源（同桌面 Sidebar
        // worktreePending 口径），本次结果即刻生效、下次进入首帧即正确着色；
        // 首页卡片/「仅看待合流」筛选同步受益。precheck 为 null（非隔离会话）不写。
        const p = res.precheck;
        if (p) {
          const ahead = p.entries.reduce((n, e) => n + (e.alreadyMerged ? 0 : e.commitsAhead), 0);
          const merging = p.entries.some((e) => e.mergeInProgress);
          const dirty = p.entries.some((e) => !e.alreadyMerged && e.dirtyFiles.length > 0);
          const cur = useRemoteStore.getState().pendingMerge;
          useRemoteStore.setState({ pendingMerge: { ...(cur ?? {}), [sid]: { ahead, merging, dirty } } });
        }
      })
      .catch(() => {
        if (mergeReqSession.current === sid) setMergePrecheck(null);
      });
  }, []);
  useEffect(() => {
    setMergePrecheck(null);
    if (!isWorktreeSession) return;
    refreshMergePrecheck(sessionId);
  }, [sessionId, isWorktreeSession, refreshMergePrecheck]);
  // 回合收尾重拉：AI 提交/解冲突完成后行条呈现最新 git 状态。
  useEffect(() => {
    if (messagesInvalidated === 0 || !isWorktreeSession) return;
    refreshMergePrecheck(sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messagesInvalidated]);
  const mergeBar = useMemo(() => {
    const p = mergePrecheck?.precheck;
    if (!p || !isWorktreeSession) return null;
    const mergeInProgress = p.entries.some((e) => e.mergeInProgress);
    // 已并入基线（外部合并）的条目不算待合流
    const totalAhead = p.entries.reduce((n, e) => n + (e.alreadyMerged ? 0 : e.commitsAhead), 0);
    if (!mergeInProgress && totalAhead <= 0) return null;
    return { mergeInProgress, totalAhead };
  }, [mergePrecheck, isWorktreeSession]);
  // ── 输入框上方 Rails 卡片整体进离场状态机（桌面 TopRails 同款）──
  // worktree 的 rail 永远在最顶上，其次定时任务去向等等。
  const cronRail = useCronRailView(sessionId);
  // Workflow rail - 直接从消息窗口读取（通过 msgWindow.items）
  const workflowHasWorkflow = useMemo(() => {
    return msgWindow.items.some(
      (m: any) => m.kind === 'tool_call' && (m.toolKind === 'workflow' || m.toolName?.toLowerCase() === 'workflow')
    );
  }, [msgWindow.items]);
  // 后台任务 rail（原生台账优先，无台账时回落 Monitor / 后台 Bash / 异步子代理
  // 消息派生；Workflow 仍由上面专属 rail 承载）。可见性判据与 pill 同源：
  // 任务签名 === 已隐藏签名 → 不占位（含 rails 容器，防留下空壳边框）。
  const backgroundRailDismissed = useRemoteStore((s) => s.backgroundRailDismissed[sessionId]);
  const [bgRailClock, setBgRailClock] = useState(0);
  // 收帧锚点表（契约 347/44）：主进程投影的 elapsedMs / settledAgoMs 是投影时刻的
  // 年龄，本端以收帧本地时刻为锚点外推；绝不拿本地时钟减远端时间戳。
  const bgRailClockRef = useRef<BackgroundRailClock | null>(null);
  if (!bgRailClockRef.current) bgRailClockRef.current = createBackgroundRailClock();
  // 终态任务在 rail 上保留 5s：窗口内每秒重算可见性，窗口结束即让 rails 容器
  // 随空任务一起卸载。自终止定时器 —— 没有待退场任务就不再挂表。
  useEffect(() => {
    const tasks = runtime?.backgroundTasks ?? [];
    if (tasks.length === 0) return;
    const now = Date.now();
    const items = buildBackgroundRailItems(tasks, [], now, bgRailClockRef.current ?? undefined);
    const expiring = items.some(
      (item) =>
        isTerminalBackgroundTaskStatus(item.status as BackgroundTaskStatus) &&
        item.settledAt !== undefined &&
        now - item.settledAt <= BACKGROUND_RAIL_TERMINAL_GRACE_MS,
    );
    if (!expiring) return;
    const timer = setTimeout(() => setBgRailClock((n) => n + 1), 1000);
    return () => clearTimeout(timer);
  }, [runtime?.backgroundTasks, bgRailClock]);
  const backgroundHasTasks = useMemo(() => {
    const now = Date.now();
    const items = buildBackgroundRailItems(
      runtime?.backgroundTasks,
      msgWindow.items,
      now,
      bgRailClockRef.current ?? undefined,
    );
    const visible = visibleBackgroundRailItems(items, now);
    // 签名用全量任务（含已退场终态）：退场不是「任务变化」，不得让已隐藏行条复现。
    return visible.length > 0 && backgroundRailItemSignature(items) !== backgroundRailDismissed;
  }, [runtime?.backgroundTasks, msgWindow.items, backgroundRailDismissed, bgRailClock]);
  
  const railsActive =
    !!mergeBar ||
    !!cronRail ||
    queued.length > 0 ||
    leavingIds.size > 0 ||
    showPlanPill ||
    hasRace ||
    workflowHasWorkflow ||
    backgroundHasTasks ||
    showGoalPill ||
    showLivePill ||
    showChangesPill ||
    showTowerPill ||
    showShadowRefusalPill ||
    showCtxOverflowPill ||
    !!runtime?.retry;
  const railsVis = useEnterLeave(railsActive, 200);
  // rails 行条只承载待合流提交/冲突的强提醒，未提交改动仅以徽标金色轻提示。
  // 徽标色调唯一数据源 = remoteStore.pendingMerge 共享快照（同桌面 Sidebar
  // worktreePending 口径）：首页聚合拉取 + 本页 precheck 回写双通道保鲜，
  // 进入会话首帧即正确着色，无 precheck 往返灰窗；快照缺失（未曾拉取/旧桌面）= 中性灰。
  const wtPendingSeed = useRemoteStore((s) => (session?.worktreeBranch ? s.pendingMerge?.[sessionId] : undefined));
  const wtBadgeTone = useMemo<'conflict' | 'pending' | null>(() => {
    if (!isWorktreeSession || !wtPendingSeed) return null;
    if (wtPendingSeed.merging) return 'conflict';
    return wtPendingSeed.ahead > 0 || wtPendingSeed.dirty === true ? 'pending' : null;
  }, [isWorktreeSession, wtPendingSeed]);

  // ── 中止回答（同桌面 Composer 停止钮）──
  // stopping =「停止请求在途 / 等待引擎确认」：引擎确认（会话 busy 回落）或 15s
  // 兜底才复位。等待期间按钮保持转圈禁用，杜绝「点一下就被报喜」的假成功。
  const [stopping, setStopping] = useState(false);
  // 等待引擎确认停止（RPC 已受理、回合尚未收尾）——用 state 而非 ref，让下面的
  // 确认 effect 能在「进入等待」与「busy 回落」两个时机都被驱动。
  const [awaitingStop, setAwaitingStop] = useState(false);
  // 用户主动停止：下一个 busy→false 转变跳过一次本地队列派发（同桌面
  // 「点过停止的会话不自动续跑排队」语义），标记消费即清。
  const cancelSkipRef = useRef(false);
  // 停止确认超时兜底（与桌面 chatStore.cancelSession 同值）：引擎长时间不确认
  // 就恢复按钮并显性告警，绝不静默吞掉「其实没停住」。
  const stopWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearStopWatchdog = useCallback((): void => {
    if (stopWatchdogRef.current !== null) {
      clearTimeout(stopWatchdogRef.current);
      stopWatchdogRef.current = null;
    }
  }, []);
  // ⚠ 语义红线：主进程 session.cancel 是 **fire-and-forget** —— 它只把中断转发给
  // 引擎（adapter.cancel）就返回，**不等待回合收尾**。所以「RPC 成功」≠「已经停
  // 了」：旧实现拿到 RPC 回执立刻弹「已停止」，引擎没停时就是对用户撒谎
  //（2026-09-29 真机：kimi skill 回合卡死，用户连点 15 次，每次都报喜，界面却
  // 始终「执行中」）。这里与桌面 chatStore.cancelSession 同口径：等会话真正
  // busy→false 才算停住，确认前不报喜。
  const stopTurn = async (): Promise<void> => {
    if (stopping || !busy || sending) return;
    setStopping(true);
    cancelSkipRef.current = true;
    try {
      await client.call('session.cancel', { sessionId }, 30_000);
      // 请求已受理但回合未必停：转入「等待引擎确认」，此刻不报喜。
      setAwaitingStop(true);
      clearStopWatchdog();
      stopWatchdogRef.current = setTimeout(() => {
        stopWatchdogRef.current = null;
        setAwaitingStop(false);
        setStopping(false);
        showToast(translate('stopUnconfirmed'));
      }, STOP_CONFIRM_TIMEOUT_MS);
    } catch {
      // RPC 本身失败：引擎根本没收到中断 —— 立刻复位允许重试（同样不报喜）。
      clearStopWatchdog();
      setAwaitingStop(false);
      setStopping(false);
      cancelSkipRef.current = false;
      showToast(translate('failed'));
    }
  };
  // 引擎确认停止（会话 busy 回落）→ 收口在途停止请求：清定时器、复位按钮，
  // 此刻才提示「已停止」。数据源是会话状态本身（turn.ended / session.updated
  // 推动），不轮询、不自造信号。
  useEffect(() => {
    if (!awaitingStop || busy) return;
    clearStopWatchdog();
    setAwaitingStop(false);
    setStopping(false);
    showToast(translate('stopped'));
  }, [awaitingStop, busy, clearStopWatchdog, showToast]);
  // 卸载 / 切会话：清掉兜底定时器，防「已离开页面还弹 toast」与定时器泄漏。
  useEffect(() => () => clearStopWatchdog(), [sessionId, clearStopWatchdog]);
  // ── 移动端发送位按钮长按翻面中止（彩蛋，与桌面同构）──
  // 执行中且输入框有草稿时，按钮常态为「加入等待队列」时钟；
  // 长按 500ms（或桌面模拟器右键）就地 3D 翻面为「停止」；
  // 点击空白处、滑屏、再次长按或回合收尾自动翻回；点击翻面后的停止即中止当前回合，草稿原样保留。
  const hasDraft = !!(input.trim() || sttActive || images.length > 0 || fileChips.length > 0);
  const canFlipStop = inFlight && hasDraft && !!(turnBusy && session && (session.status === 'running' || session.status === 'awaiting'));
  const [stopFlipped, setStopFlipped] = useState(false);
  const [flipBack, setFlipBack] = useState(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressPosRef = useRef<{ x: number; y: number } | null>(null);
  const longPressedRef = useRef(false);
  const suppressClickRef = useRef(false);
  const btnTouchRef = useRef(false);
  const actionBtnRef = useRef<HTMLButtonElement | null>(null);
  // 翻面 = 同一 DOM 节点只换内容与样式（绝不卸载重挂）：
  // 触屏事件目标在 touchstart 时锁定，卸载换节点会让 touchend 丢失 →
  // suppressClickRef 残留 true 把用户下一次真实点按静默吞掉。
  const canFlipStopRef = useRef(canFlipStop);
  canFlipStopRef.current = canFlipStop;

  const clearLongPress = useCallback((): void => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressPosRef.current = null;
  }, []);

  useEffect(() => () => clearLongPress(), [clearLongPress]);

  useEffect(() => {
    if (!canFlipStop) {
      setStopFlipped(false);
      setFlipBack(false);
      // 回合恰在长按期间收尾：计时器必须作废 —— 否则它随后把
      // stopFlipped 置回 true，等下一轮 busy 时凭空冒出停止钮。
      clearLongPress();
    }
  }, [canFlipStop, clearLongPress]);

  useEffect(() => {
    setStopFlipped(false);
    setFlipBack(false);
  }, [sessionId]);

  useEffect(() => {
    if (!stopFlipped) return;
    const onDocPointerDown = (e: PointerEvent): void => {
      const btn = actionBtnRef.current;
      if (btn && btn.contains(e.target as Node)) return;
      if (!stopping) {
        setStopFlipped(false);
        setFlipBack(true);
      }
    };
    window.addEventListener('pointerdown', onDocPointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', onDocPointerDown, true);
    };
  }, [stopFlipped, stopping]);

  const onActionTouchStart = (e: React.TouchEvent<HTMLButtonElement>): void => {
    clearLongPress();
    longPressedRef.current = false;
    btnTouchRef.current = true;
    if (!canFlipStop || stopping) return;
    const t0 = e.touches[0];
    if (!t0) return;
    longPressPosRef.current = { x: t0.clientX, y: t0.clientY };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      // 触发时刻复核：500ms 内回合收尾/草稿清空则本翻面作废
      // （canFlipStop 的复位 effect 已 clear 计时器，此处兜底自证）。
      if (!canFlipStopRef.current) return;
      longPressedRef.current = true;
      suppressClickRef.current = true;
      haptics.impact('medium');
      // 长按两个面都能触发：停止面长按 = 翻回时钟（与桌面同语义）。
      setStopFlipped((v) => !v);
      setFlipBack(false);
    }, 500);
  };

  const onActionTouchMove = (e: React.TouchEvent<HTMLButtonElement>): void => {
    const t0 = e.touches[0];
    if (t0 && longPressPosRef.current && longPressTimerRef.current !== null) {
      if (Math.hypot(t0.clientX - longPressPosRef.current.x, t0.clientY - longPressPosRef.current.y) > 8) {
        clearLongPress();
      }
    }
  };

  const onActionTouchEnd = (): void => {
    btnTouchRef.current = false;
    clearLongPress();
    if (longPressedRef.current) {
      suppressClickRef.current = true;
      longPressedRef.current = false;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 80);
    }
  };

  const onActionContextMenu = (e: React.MouseEvent<HTMLButtonElement>): void => {
    if (!canFlipStop) return;
    e.preventDefault();
    // 部分 Android 内核长按会先派发 contextmenu：此刻翻面权归长按计时器，
    // 两条路径都 toggle 会「翻面后立即翻回」；只压制系统菜单，不翻面。
    if (btnTouchRef.current) return;
    haptics.impact('medium');
    // 鼠标右键（桌面模拟器）按面单向：时钟面 → 翻向停止；停止面 → 翻回时钟。
    // 长按路径用 toggle 覆盖两个方向，此处不再 toggle 以消除触摸双路径竞争。
    if (stopFlipped) {
      setStopFlipped(false);
    } else {
      setStopFlipped(true);
    }
    setFlipBack(false);
  };

  const onActionClick = (): void => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (stopFlipped) {
      if (!stopping) void stopTurn();
      return;
    }
    void send();
  };
  // ── 「复制提问」与「回退到此处」 ──
  const [undoTarget, setUndoTarget] = useState<{ msgId: string; text: string } | null>(null);
  const [undoPreview, setUndoPreview] = useState<RemoteUndoPreview | null | undefined>(undefined);
  const [undoing, setUndoing] = useState(false);

  const handleCopyQuestion = useCallback(
    (text: string) => {
      // copyText 永不抛（非安全上下文下 navigator.clipboard 是 undefined），
      // 用返回值决定提示：旧写法的 .catch 接不住属性访问的同步抛。
      // 用模块级 translate 而非 useT() 的 t：后者每次渲染返回新闭包，进 deps
      // 会让本回调身份每渲染都变，进而把下游 streamCtx 的 useMemo 打穿
      // （渲染项 memo 全线失效）。translate 在调用时读当前语言，语义等价。
      void copyText(text).then((ok) => showToast(translate(ok ? 'copied' : 'copyFailed')));
    },
    [showToast],
  );

  const handleRequestUndo = useCallback(
    (msgId: string, text: string) => {
      if (busy || undoing) {
        showToast(translate('undoBusyToast'));
        return;
      }
      // 桥接气泡（`steer-<队列项id>` / `disp-<队列项id>`）是**本地派生 id**，
      // 与主进程权威 id（队列项 id 本身 / 派发时新建的 uuid）结构上不可能相等
      // ⇒ 回退必报「未找到该提问」（2026-10-01 幽灵提问事故的移动端同族形态）。
      // 这类气泡只是「派发中」的乐观占位，本就不该提供回退入口 —— 直接拒绝，
      // 不给用户一个点了必然失败的按钮（同桌面 canUndoMessage 的 notPersisted 判据）。
      if (isBridgeBubbleId(msgId)) {
        showToast(translate('undoBridgeBubbleToast'));
        return;
      }
      setUndoTarget({ msgId, text });
      setUndoPreview(undefined);
      void client
        .call<RemoteUndoPreview | null>('session.undoPreview', { sessionId, messageId: msgId }, 15_000)
        .then((res) => setUndoPreview(res))
        .catch(() => setUndoPreview(null));
    },
    [busy, undoing, sessionId, showToast],
  );

  const handleConfirmUndo = useCallback(async (): Promise<void> => {
    if (!undoTarget || undoing) return;
    setUndoing(true);
    try {
      const res = await client.call<RemoteUndoResult>('session.undo', { sessionId, messageId: undoTarget.msgId }, 30_000);

      // 1. 本地窗口截断：截断当前窗口中该消息及之后的所有消息
      const targetId = undoTarget.msgId;
      const curWin = windowRef.current;
      const idx = curWin.items.findIndex((m) => m.id === targetId);
      if (idx >= 0) {
        const truncatedItems = curWin.items.slice(0, idx);
        const newWin: MessageWindow = {
          sessionId,
          start: curWin.start,
          total: Math.max(0, curWin.total - (curWin.items.length - idx)),
          items: truncatedItems,
        };
        commitWindow(newWin);
      }

      // 2. 输入框回填原提问正文与图片（data URL 拆回 mime+base64，同队列失败回填范式）；
      //    文件魔法贴按 attachments 非图片路径从正文摘除标记并重建胶囊（防双重显示）。
      const undoFilePaths = (res.attachments ?? []).filter((p) => !FILE_CHIP_IMAGE_RE.test(p));
      const restored = extractFileChips(res.text ?? '', undoFilePaths);
      if (res.text) {
        setInput(restored.text);
        setTimeout(() => {
          const textarea = inputRef.current;
          if (textarea) {
            textarea.focus();
            textarea.setSelectionRange(restored.text.length, restored.text.length);
          }
        }, 50);
      }
      if (restored.chips.length) setDraftFiles(sessionId, restored.chips);
      // goal 提问回退后仍以 goal 重发（goal 编辑语义，与桌面 Composer 同口径）；
      // 能力守卫防引擎不支持 goal 时用户困在无出口的目标模式。
      if (res.sentAsGoal && goalCapable) setGoalMode(true);
      if (res.images?.length) {
        setImages(res.images.map((url) => {
          const mime = url.slice(url.indexOf(':') + 1, url.indexOf(';'));
          return { mime, dataBase64: url.slice(url.indexOf(',') + 1), previewUrl: url };
        }));
      }

      showToast(t('undoSuccess'));
      setUndoTarget(null);
      setUndoPreview(undefined);

      // 3. 异步对账刷新尾部
      void loadTailWindow(sessionId, REFRESH_TAIL, { adaptive: true })
        .then((r) => {
          if (r && activeSessionIdRef.current === sessionId) {
            const merged = mergeTailWindow(windowRef.current, r.total, r.items);
            commitWindow(merged);
          }
        })
        .catch(() => undefined);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('undoFailed'));
      throw err;
    } finally {
      setUndoing(false);
    }
  }, [undoTarget, undoing, sessionId, showToast, t, goalCapable]);

  /** 实际投递：乐观上屏 → session.send（即时返回）→ 对账阶梯。
   *  返回 {ok, code, nonce}：code 供调用方决定转排队/恢复输入；nonce 供
   *  超时兜底队列复用，服务端按 deviceId|sessionId|nonce 去重。
   *  previews：本机待发图片的 object URL（乐观气泡内联预览；队列出队无本地预览）。
   *  fileAtts：文件魔法贴路径（正文已含标记；经 fileAttachments 登记为消息附件，
   *  供双端气泡切分渲染胶囊）。 */
  const doSend = async (
    text: string,
    imgs?: { mime: string; dataBase64: string }[],
    previews?: string[],
    optimistic = true,
    nonceOverride?: string,
    silentError = false,
    fileAtts?: string[],
  ): Promise<{ ok: boolean; code?: number; nonce?: string }> => {
    if (!session) return { ok: false };
    // 发送前统一判据（张数/编码完成/体积）：不可发送时绝不清空草稿、不创建乐观气泡。
    const draftIssue = imageDraftIssue(imgs ?? [], session.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (!silentError) {
        if (draftIssue === 'processing') showToast('图片处理中，请稍候');
        else if (draftIssue === 'count') showToast(isZh ? `最多 ${imageLimitForEngine(session.engine)} 张` : `Max ${imageLimitForEngine(session.engine)}`);
        else showToast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      }
      return { ok: false, code: -32602 };
    }
    // 每次新的发送都生成新 nonce；nonceOverride 仅用于「不确定是否送达」的
    // 超时重试复用原 nonce。旧实现按 text|图数 复用 nonce，会让连续发送的
    // 同文本消息命中服务端 120s 去重，第二条被静默吞掉。
    const nonce = nonceOverride ?? crypto.randomUUID();
    setSending(true);
    const attachments: RemoteUserAttachment[] | undefined = imgs?.length
      ? imgs.map((im, i) => ({ name: `photo-${i + 1}`, mime: im.mime, dataBase64: im.dataBase64 }))
      : undefined;
    const files: string[] | undefined = fileAtts?.length ? fileAtts : undefined;
    // 乐观回显：空闲直发点击即上屏。quiet 模式（busy -> not_busy 竞态降级直发）不先上屏，
    // 避免服务器复验 busy 时气泡在主对话闪一下又被撤回。
    const localId = `pending-${nonce}`;
    if (optimistic) {
      setPending((p) => [...p, { kind: 'user', id: localId, turnId: -1, text, createdAt: Date.now(), imageCount: imgs?.length || undefined, fileAttachments: files }]);
      if (previews?.length) setPreviews((pv) => ({ ...pv, [localId]: previews }));
    }
    let expectId: string = localId;
    try {
      const r = await client.call<{ accepted: true; messageId?: string }>('session.send', {
        sessionId,
        text,
        nonce,
        ...(attachments ? { attachments } : {}),
        ...(files ? { fileAttachments: files } : {}),
      }, sendTimeoutMs(attachments, 15_000, text));
      expectId = r.messageId ?? localId;
      if (optimistic) {
        setPending((p) => p.map((x) => (x.id === localId ? { ...x, id: expectId } : x)));
        setPreviews((pv) => {
          if (!(localId in pv)) return pv;
          const next = { ...pv, [expectId]: pv[localId] };
          delete next[localId];
          return next;
        });
      } else {
        setPending((p) => [
          ...p.filter((x) => x.id !== expectId),
          { kind: 'user', id: expectId, turnId: -1, text, createdAt: Date.now(), imageCount: imgs?.length || undefined, fileAttachments: files },
        ]);
        if (previews?.length) setPreviews((pv) => ({ ...pv, [expectId]: previews }));
      }
      void refetchLadder(expectId);
      return { ok: true, nonce };
    } catch (err) {
      setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下气泡
      setPreviews((pv) => {
        if (!(localId in pv)) return pv;
        const next = { ...pv };
        delete next[localId];
        return next;
      });
      const code = err instanceof RpcError ? err.code : undefined;
      if (!silentError) {
        // 队列自动补发走 silentError：失败反馈由 sendHead 按退避节流，防刷屏。
        if (code === 4003) showToast('会话已关闭');
        // file_attachment（文件引用魔法贴）必须先于图片附件判定：它的 message 是
        // `invalid_params: file_attachment`，同样含 'attachment' 子串，若被图片分支
        // 先接住，用户会看到「图片过大或格式不支持」这种与事实无关的误导文案
        //（真实原因通常是引用路径已不在工作区内/文件被删）。提示带上出错的那条引用
        //（主进程 data.path 优先；旧桌面回落本次发送的第一个引用），否则用户不知道
        // 该删哪个胶囊。
        else if (code === -32602 && err instanceof RpcError && err.message.includes('file_attachment')) {
          const bad = (err as { data?: { path?: unknown } }).data?.path;
          const shown = typeof bad === 'string' && bad ? bad : (files?.[0] ?? '');
          showToast(shown ? translate('fileOpenUnavailable', { path: shown }) : translate('fileOpenUnavailable', { path: '-' }));
        }
        else if (code === -32602 && err instanceof RpcError && err.message.includes('attachment')) showToast('图片过大或格式不支持');
        // 发送类文本已无产品级字数上限（2026-09-28）；撞到传输层护栏（8M 字符）
        // 属异常，必须如实报出原因而不是笼统的「发送失败」。
        else if (code === -32602 && err instanceof RpcError && err.message.includes('text too long')) showToast(isZh ? '内容过长，超出单条消息上限' : 'Message too long');
        else if (code === -32602 && err instanceof RpcError && err.message.includes('frame_too_large')) showToast(isZh ? '内容过大，请分两条发送' : 'Message too large — split it up');
        else if (code !== 4009) showToast('发送失败，请重试'); // 4009 由调用方转排队
      }
      return { ok: false, code, nonce };
    } finally {
      setSending(false);
    }
  };

  /** 本机排队入列（RPC 委托失败/直发撞忙的兜底；持久化，刷新不丢）。
   *  fallback 只用于「不确定是否送达」的超时兜底：retryNonce 供补发时复用，
   *  fallbackForClientId 供桌面快照确认原委托已入队时撤销本机兜底。
   *  goal：目标模式提交的条目，补发时走 session.goalSet 而非 session.send。
   *  返回 false = 队列满未入列（enqueueTo 已 toast），调用方必须保留用户文本。 */
  const enqueueLocal = (
    text: string,
    imgs?: { mime: string; dataBase64: string }[],
    fallback?: { retryNonce?: string; fallbackForClientId?: string },
    goal?: boolean,
    files?: DraftFileRef[],
  ): boolean => {
    const ok = enqueueTo(sessionId, {
      id: crypto.randomUUID(),
      text,
      createdAt: Date.now(),
      imageCount: imgs?.length || undefined,
      imageDatas: imgs?.length ? imgs.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })) : undefined,
      fileAttachments: files?.length ? files.map((f) => f.path) : undefined,
      retryNonce: fallback?.retryNonce,
      fallbackForClientId: fallback?.fallbackForClientId,
      goal: goal || undefined,
    });
    if (ok) setQueueExpanded(true);
    return ok;
  };

  /** Goal 直发（目标模式空闲提交）：乐观气泡 → session.goalSet（等目标创建落地，
   *  含引擎懒启动/视觉转写）→ 对账阶梯。目标内容经桌面 user.echo(sentAsGoal)
   *  落账，messageId 对账语义与 doSend 一致。失败撤气泡恢复输入；撞忙（4009）
   *  或断连/超时（-32000/非 RpcError）带 goal 标记入本机队列，空闲后按 goal 补发。 */
  const sendGoal = async (text: string): Promise<void> => {
    const imgs = images;
    const files = fileChips;
    // 与 send() 同判据：目标提交同样不得在超配额/未编码完成时清空草稿。
    const goalIssue = imageDraftIssue(imgs, session?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (goalIssue) {
      if (goalIssue === 'processing') showToast('图片处理中，请稍候');
      else if (goalIssue === 'count') showToast(isZh ? `最多 ${imageLimitForEngine(session?.engine)} 张` : `Max ${imageLimitForEngine(session?.engine)}`);
      else showToast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      return;
    }
    setImages([]);
    setDraftFiles(sessionId, []);
    setInput('');
    const nonce = crypto.randomUUID();
    const attachments: RemoteUserAttachment[] | undefined = imgs.length
      ? imgs.map((im, i) => ({ name: `photo-${i + 1}`, mime: im.mime, dataBase64: im.dataBase64 }))
      : undefined;
    const fileAtts: string[] | undefined = files.length ? files.map((f) => f.path) : undefined;
    const localId = `pending-${nonce}`;
    setSending(true);
    setPending((p) => [...p, { kind: 'user', id: localId, turnId: -1, text, createdAt: Date.now(), imageCount: imgs.length || undefined, fileAttachments: fileAtts, sentAsGoal: true }]);
    try {
      const r = await client.call<{ accepted: true; messageId?: string }>('session.goalSet', {
        sessionId,
        text,
        nonce,
        ...(attachments ? { attachments } : {}),
        ...(fileAtts ? { fileAttachments: fileAtts } : {}),
      }, sendTimeoutMs(attachments, 15_000, text));
      const expectId = r.messageId ?? localId;
      setPending((p) => p.map((x) => (x.id === localId ? { ...x, id: expectId } : x)));
      void refetchLadder(expectId);
    } catch (err) {
      setPending((p) => p.filter((x) => x.id !== localId)); // 失败撤下乐观气泡
      const code = err instanceof RpcError ? err.code : undefined;
      if (code === 4009) {
        // 竞态撞忙：本机队列带 goal 标记，回合结束空闲后按 goal 补发。
        if (enqueueLocal(text, imgs, undefined, true, files)) showToast('会话正忙 · 已加入队列');
        else {
          setInput(text);
          setImages(imgs);
          setDraftFiles(sessionId, files);
        }
      } else if (code === -32000 || code === undefined) {
        if (enqueueLocal(text, imgs, { retryNonce: nonce }, true, files)) showToast('连接不稳定 · 已加入队列');
        else {
          setInput(text);
          setImages(imgs);
          setDraftFiles(sessionId, files);
        }
      } else {
        setInput(text); // 失败恢复输入框与图片
        setImages(imgs);
        setDraftFiles(sessionId, files);
        // 文本是按目标写的（如 kimi 拒绝「先停止当前回合再改目标」）——恢复时
        // 一并还原目标模式，防用户按提示处理完直接点发送误作普通消息重发。
        if (goalCapable) setGoalMode(true);
        if (code === 4003) showToast('会话已关闭');
        else showToast(err instanceof RpcError && err.message ? err.message.slice(0, 100) : (isZh ? '目标创建失败，请重试' : 'Failed to set goal'));
      }
    } finally {
      setSending(false);
    }
  };

  /** 空闲直发路径：撞忙（4009 竞态）→ 本机排队；断连或超时（-32000/非 RpcError）
   *  → 带着原 nonce 入本机兜底队列，补发前先与历史对账，桌面已接单则不再重发。 */
  const sendDirect = async (text: string, opts?: { quiet?: boolean }): Promise<void> => {
    const imgs = images;
    const files = fileChips;
    setImages([]);
    setDraftFiles(sessionId, []);
    setInput('');
    const r = await doSend(text, imgs, imgs.map((im) => im.previewUrl), opts?.quiet, undefined, false, files.length ? files.map((f) => f.path) : undefined);
    if (!r.ok) {
      if (r.code === 4009) {
        // 队列满入列失败：恢复输入框与图片，不制造「已加入队列」假象。
        if (enqueueLocal(text, imgs, undefined, undefined, files)) showToast('会话正忙 · 已加入队列');
        else {
          setInput(text);
          setImages(imgs);
          setDraftFiles(sessionId, files);
        }
      } else if (r.code === -32000 || r.code === undefined) {
        if (enqueueLocal(text, imgs, { retryNonce: r.nonce }, undefined, files)) showToast('连接不稳定 · 已加入队列');
        else {
          setInput(text);
          setImages(imgs);
          setDraftFiles(sessionId, files);
        }
      } else {
        setInput(text); // 失败恢复输入框与图片
        setImages(imgs);
        setDraftFiles(sessionId, files);
      }
    }
  };
  /** 斜线候选选中：把输入替换为 `/name `（尾部空格使触发条件失效，菜单自然关闭）。 */
  const acceptSlash = (name: string): void => {
    setInput(`/${name} `);
    setSlashDismissed(null);
    inputRef.current?.focus();
  };

  /** 发送入口：空闲/starting 直接投递（starting 由桌面 prompt 等待引擎就绪）；
   *  running/awaiting/投递在途才委托桌面队列（session.enqueue RPC）——桌面队列
   *  是唯一权威（桌面可见/outbox 落盘/回合结束派发），手机端只镜像。
   *  4005 not_busy = 状态竞态已空闲，降级直发。
   *  目标模式（goalMode）：发送 = 把输入作为 objective 提交（session.goalSet），
   *  busy 时 goal 标记随队列项落桌面 FIFO（派发时走 setGoalTo），与桌面 Composer 同语义。 */
  const send = async (explicitText?: string): Promise<void> => {
    let text = (explicitText !== undefined ? explicitText : input).trim();
    if (sttActiveRef.current || sttFinishingRef.current) {
      // 录音中（含收尾冲刷窗口）点击发送：同步结算全部识别文本后投递
      text = completeVoiceFinish(explicitText !== undefined ? explicitText : input).trim();
    }
    if (!tailLoaded || !tailLoadedRef.current || (!text && images.length === 0 && fileChips.length === 0) || !session || sending || enqueuing) return;
    // 发送前统一判据（张数/编码完成/体积）：超限时保留草稿并阻止发送，绝不静默丢图。
    const draftIssue = imageDraftIssue(images, session.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX });
    if (draftIssue) {
      if (draftIssue === 'processing') showToast('图片处理中，请稍候');
      else if (draftIssue === 'count') showToast(isZh ? `最多 ${imageLimitForEngine(session.engine)} 张` : `Max ${imageLimitForEngine(session.engine)}`);
      else showToast(isZh ? '图片总体积过大，请移除部分图片或分两条发送' : 'Images are too large — remove some or split into two messages');
      return;
    }
    const asGoal = goalMode;
    // 目标必须有文本（goal API 无附件载体，图片/文件引用只是附注材料，不能单独成目标）。
    if (asGoal && !text) return;
    // 文件魔法贴仅随输入框直发拼装（explicitText 为计划实施等旁路发送，不吃胶囊）：
    // 标记以整行块前置到正文开头（先文件路径后诉求），路径走 fileAttachments 附件通道。
    if (explicitText === undefined && fileChips.length > 0) text = composeWithFileChips(text, fileChips);
    if (asGoal) setGoalMode(false); // 提交即退出模式（桌面 Composer 同语义）
    haptics.impact('light');
    // 未连接（桌面重启/网络切换的重连窗口）：直接进本机队列，连接恢复后派发。
    // 队列满未入列时保留输入框与图片，不丢用户文本。
    if (connState !== 'ready') {
      if (!enqueueLocal(text, images, undefined, asGoal, fileChips)) return;
      setInput('');
      setImages([]);
      setDraftFiles(sessionId, []);
      showToast('未连接 · 已加入本机队列');
      return;
    }
    // 中途替换能力引擎的 goal 提交不进队列：直发 sendGoal → session.goalSet 替换
    // 原 goal 继续任务（桌面 Composer 同语义）；其余消息与不支持的引擎维持 FIFO。
    if (queueBusy && !(asGoal && goalLiveEdit)) {
      const imgs = images;
      const files = fileChips;
      const atts: RemoteUserAttachment[] | undefined = imgs.length
        ? imgs.map((im, i) => ({ name: `photo-${i + 1}`, mime: im.mime, dataBase64: im.dataBase64 }))
        : undefined;
      const fileAtts: string[] | undefined = files.length ? files.map((f) => f.path) : undefined;
      // 手机端先生成镜像 id 并作为 clientId 传给桌面：两端同源 ID，随后到达的
      // session.queued 快照直接对账更新而不是整行换 id 重挂载。
      const clientId = crypto.randomUUID();
      // 乐观入列：点击即上屏，不等 RPC 往返；桌面确认后由同 id 快照对账接管。
      // 队列满未入列（false）时直接返回：输入框与图片保留，不发 RPC——
      // 否则输入框被清空而消息既不在本机镜像也无法展示（静默丢失）。
      const enqueued = enqueueTo(sessionId, {
        id: clientId,
        text,
        createdAt: Date.now(),
        imageCount: imgs.length || undefined,
        imageDatas: imgs.length ? imgs.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })) : undefined,
        fileAttachments: fileAtts,
        goal: asGoal || undefined,
        synced: true,
      });
      if (!enqueued) return;
      setQueueExpanded(true);
      setInput('');
      setImages([]);
      setDraftFiles(sessionId, []);
      setEnqueuing(true);
      try {
        await client.call('session.enqueue', { sessionId, text, clientId, ...(atts ? { attachments: atts } : {}), ...(fileAtts ? { fileAttachments: fileAtts } : {}), ...(asGoal ? { goal: true } : {}) }, sendTimeoutMs(atts, 20_000, text));
        showToast('已加入队列 · 桌面同步可见');
      } catch (err) {
        removeQueued(sessionId, clientId); // 委托失败：撤下乐观 synced 镜像
        const code = err instanceof RpcError ? err.code : undefined;
        if (code === 4005) {
          // 刚好空闲：直接投递（quiet 防再撞忙时闪泡）
          if (asGoal) void sendGoal(text);
          else void sendDirect(text, { quiet: true });
        } else if (code === 4003) {
          setInput(text);
          setImages(imgs);
          setDraftFiles(sessionId, files);
          showToast('会话已关闭');
        } else if (code === 4009) {
          setInput(text);
          setImages(imgs);
          setDraftFiles(sessionId, files);
          showToast('会话正在回退，请稍候再试');
        } else {
          // 老桌面无 session.enqueue（-32601）等确定性失败 → 本机队列兜底。
          // 超时/连接错误（-32000/非 RpcError）桌面可能已接单：兜底项关联
          // 原 clientId，后续桌面快照一旦包含它即撤掉本机项，避免重复行。
          const uncertain = code === -32000 || code === undefined;
          // 本机兜底也满：恢复输入框与图片，不丢用户文本。
          if (!enqueueLocal(text, imgs, uncertain ? { retryNonce: crypto.randomUUID(), fallbackForClientId: clientId } : undefined, asGoal, files)) {
            setInput(text);
            setImages(imgs);
            setDraftFiles(sessionId, files);
          } else {
            showToast('已加入本机队列 · 回合结束自动发送');
          }
        }
      } finally {
        setEnqueuing(false);
      }
      return;
    }
    if (asGoal) {
      void sendGoal(text);
      return;
    }
    void sendDirect(text);
  };

  // 本地派发只处理未委托的条目：synced 项归桌面所有（桌面回合结束自动派发）。
  // 带 retryNonce 的超时兜底项在发送前先与历史对账：如果消息已经落盘，说明
  // 当时桌面其实接单了，直接撤单即可，不再用同 nonce/新 nonce 补发。
  const stillQueued = (id: string): boolean =>
    useRemoteStore.getState().queues[sessionId]?.some((q) => q.id === id) ?? false;
  const clearLocalDispatchInFlight = (id: string): void => {
    if (localDispatchInFlightRef.current === id) localDispatchInFlightRef.current = null;
  };
  const dispatchLocalQueued = (head: QueuedMessage): void => {
    if (localDispatchInFlightRef.current === head.id) return;
    localDispatchInFlightRef.current = head.id;
    /** goal 队列项补发：走 session.goalSet（引擎原生 Goal），nonce 去重语义同 send。 */
    const resendGoal = async (): Promise<{ ok: boolean; code?: number }> => {
      // 排队期间可能切换引擎：补发前按**当前**引擎重新判定，超配额则确定性失败
      // （由调用方按 -32602 回填输入框，绝不静默送给 omp-rpc 后被裁旧图）。
      if (imageDraftIssue(head.imageDatas ?? [], session?.engine, { byteLimit: MOBILE_IMAGE_BASE64_MAX })) {
        return { ok: false, code: -32602 };
      }
      try {
        await client.call('session.goalSet', {
          sessionId,
          text: head.text,
          nonce: head.retryNonce ?? crypto.randomUUID(),
          ...(head.imageDatas?.length ? { attachments: head.imageDatas } : {}),
          ...(head.fileAttachments?.length ? { fileAttachments: head.fileAttachments } : {}),
        }, sendTimeoutMs(head.imageDatas, 15_000, head.text));
        return { ok: true };
      } catch (err) {
        return { ok: false, code: err instanceof RpcError ? err.code : undefined };
      }
    };
    const sendHead = (): void => {
      if (!stillQueued(head.id)) {
        clearLocalDispatchInFlight(head.id);
        return;
      }
      dispatchedIdsRef.current.add(head.id);
      removeQueued(sessionId, head.id);
      clearLocalDispatchInFlight(head.id);
      const attempt = head.goal
        ? resendGoal()
        : doSend(head.text, head.imageDatas, undefined, true, head.retryNonce, true, head.fileAttachments);
      void attempt.then((r) => {
        if (r.ok) return;
        // 自动重派由退避表驱动：失败提示只在首轮出现一次，之后静默重试防刷屏。
        const attempts = localRetryRef.current.get(head.id)?.attempts ?? 0;
        if (r.code === 4003 || r.code === -32602) {
          // 确定性失败（会话已关闭 / 附件非法）：重试永远不会成功，回填输入框止损。
          // 正文含魔法贴标记：回填时按路径摘除并重建输入框胶囊（防双重显示）。
          const restored = extractFileChips(head.text, head.fileAttachments ?? []);
          setInput(restored.text);
          if (restored.chips.length) setDraftFiles(sessionId, restored.chips);
          if (head.imageDatas?.length) {
            setImages(head.imageDatas.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64, previewUrl: `data:${im.mime};base64,${im.dataBase64}` })));
          }
          showToast(r.code === 4003 ? '会话已关闭，内容已回填输入框' : '图片超限无法补发，内容已回填输入框');
          return;
        }
        enqueueTo(sessionId, head); // 失败/仍忙：回插队首，等下一轮
        if (r.code !== 4009 && attempts <= 1) showToast('队首发送失败，稍后重试');
      });
    };
    if (!head.retryNonce) {
      sendHead();
      return;
    }
    // 先对账再补发：refetch 内部会按文本+时间窗撤掉已落盘的超时兜底项；
    // 最多试 3 轮，确认历史里没有才允许真正发出。
    void (async () => {
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 700));
          if (!stillQueued(head.id)) return;
          const ok = await refetch(undefined);
          if (!stillQueued(head.id)) return; // refetch 对账时已撤单
          if (ok) {
            sendHead();
            return;
          }
        }
        sendHead(); // 对账始终失败：仍按原 nonce 补发，交由服务端 nonce 去重兜底
      } finally {
        clearLocalDispatchInFlight(head.id);
      }
    })();
  };

  // 用户刚点过停止 → 跳过一次自动派发（同桌面语义），标记消费即清。
  const prevBusyRef = useRef(busy);
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (!wasBusy || busy || connState !== 'ready') return;
    if (cancelSkipRef.current) {
      cancelSkipRef.current = false;
      return;
    }
    const head = queue?.[0];
    if (!head || head.synced) return;
    dispatchLocalQueued(head);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, connState]);

  // 本机队列自动重派 tick：超时兜底项入队时会话多为 idle（busy 不翻转，上面的
  // 派发 effect 不会触发），靠 5s 扫描兜底；失败走指数退避。busy/sending 等
  // 易变状态经 ref 读取，避免 interval 闭包拿到过期值。
  const busyNowRef = useRef(false);
  busyNowRef.current = busy || enqueuing;
  /** interval 只随 sessionId 挂载一次，dispatchLocalQueued 必须经 ref 取最新
   *  闭包——否则拿到的是首渲染的过期 session/doSend，补发必然失败。 */
  const dispatchRef = useRef(dispatchLocalQueued);
  dispatchRef.current = dispatchLocalQueued;
  useEffect(() => {
    const timer = setInterval(() => {
      const st = useRemoteStore.getState();
      if (st.connState !== 'ready' || busyNowRef.current || cancelSkipRef.current) return;
      const head = st.queues[sessionId]?.[0];
      if (!head || head.synced || localDispatchInFlightRef.current) return;
      const now = Date.now();
      const rec = localRetryRef.current.get(head.id);
      if (rec && now < rec.nextAt) return;
      localRetryRef.current.set(head.id, {
        attempts: (rec?.attempts ?? 0) + 1,
        nextAt: now + Math.min(LOCAL_QUEUE_RETRY_MAX_MS, LOCAL_QUEUE_TICK_MS * 2 ** (rec?.attempts ?? 0)),
      });
      dispatchRef.current(head);
    }, LOCAL_QUEUE_TICK_MS);
    return () => {
      clearInterval(timer);
      localRetryRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  /** 桌面权威队列补拉：远端操作失败时重新对齐，不靠乐观残留硬撑。 */
  const refreshQueuedSnapshot = useCallback(async (): Promise<void> => {
    if (connState !== 'ready') return;
    try {
      const r = await client.call<{ sessionId: string; items: RemoteQueuedItem[] }>('session.getQueued', { sessionId }, 20_000);
      if (r && Array.isArray(r.items)) applyQueuedSnapshot(sessionId, r.items);
    } catch {
      /* 静默：下次连接/进页还会补拉 */
    }
  }, [applyQueuedSnapshot, connState, sessionId]);

  /** 删除队列项：synced 项先本地乐观移除再转发桌面（快照推送随后最终对账）。 */
  const deleteQueuedItem = async (q: QueuedMessage): Promise<void> => {
    haptics.impact('light');
    if (q.synced && connState !== 'ready') {
      showToast('未连接，无法同步删除');
      return;
    }
    removeQueued(sessionId, q.id);
    if (!q.synced) return;
    try {
      await client.call('session.removeQueued', { sessionId, id: q.id });
    } catch {
      showToast('删除未能同步到桌面');
      void refreshQueuedSnapshot();
    }
  };

  /** 编辑队列项：与桌面 QueuePanel 编辑同语义 —— 回填输入框并移出队列。
   *  手机自己上传的图片（imageDatas 仍在内存）可完整回填；桌面来源只回填正文。
   *  文件魔法贴按标记从正文摘除并重建胶囊（防正文/胶囊双重显示）。
   *  goal 队列项编辑后仍以 goal 提交（恢复目标模式开关，同桌面 Composer）。 */
  const editQueuedItem = (q: QueuedMessage): void => {
    haptics.impact('light');
    if (q.synced && connState !== 'ready') {
      showToast('未连接，无法同步编辑');
      return;
    }
    const restored = extractFileChips(q.text, q.fileAttachments ?? []);
    setInput(restored.text);
    setDraftFiles(sessionId, restored.chips);
    if (q.goal && goalCapable) setGoalMode(true);
    if (q.imageDatas?.length) {
      setImages(
        q.imageDatas.map((im) => ({
          mime: im.mime,
          dataBase64: im.dataBase64,
          previewUrl: `data:${im.mime};base64,${im.dataBase64}`,
        })),
      );
    } else {
      setImages([]);
      if (q.imageCount) showToast('图片附件保留在桌面队列中，仅回填了正文');
    }
    void deleteQueuedItem(q);
    inputRef.current?.focus();
  };

  /** Steer：synced 项转发桌面 QueuePanel 同款全语义；本机项走 session.steerQueued
   *  本机注入路径（接受即出队，不接受降级队首），空闲竞态直接发送。 */
  const steerQueuedItem = async (q: QueuedMessage): Promise<void> => {
    if (steeringId || q.steering || !session) return;
    haptics.impact('light');
    // 引擎明确不支持即时引导（能力快照 steer=false，如 claude/opencode/omp-rpc/kimi）
    // 且回合在跑：与桌面 steerQueued 降级语义对齐 —— 不进「引导中」在途态，直接
    // 插队队首并如实提示（synced 项转发桌面移动，快照随后对账）。能力未知（会话
    // 未启动过）或会话空闲（无回合可注入，走直发路径）时不短路。
    const steerCapable = runtime?.capabilities?.steer ?? true;
    if (!steerCapable && (turnBusy || session.status === 'starting')) {
      const list = useRemoteStore.getState().queues[sessionId] ?? [];
      const from = list.findIndex((x) => x.id === q.id);
      if (from <= 0) {
        showToast('当前引擎不支持即时引导；已在队首，本轮结束后自动发送');
        return;
      }
      moveQueued(sessionId, from, 0);
      if (q.synced && connState === 'ready') {
        try {
          // 桌面只拥有 synced 段：队首即远端 to=0（快照回包做最终对账）。
          await client.call('session.moveQueued', { sessionId, id: q.id, to: 0 }, 30_000);
        } catch {
          void refreshQueuedSnapshot();
        }
      }
      showToast(connState === 'ready' ? '已插队到队首，本轮结束后自动发送' : '未连接 · 已插队到队首');
      return;
    }
    setSteeringId(q.id);
    setQueuedSteering(sessionId, q.id, true);
    try {
      if (q.synced) {
        await client.call('session.steerQueued', { sessionId, id: q.id, text: q.text, synced: true }, 120_000);
        showToast('已请求引导');
        return;
      }
      if (connState !== 'ready') {
        const list = useRemoteStore.getState().queues[sessionId] ?? [];
        const from = list.findIndex((x) => x.id === q.id);
        if (from > 0) moveQueued(sessionId, from, 0);
        setQueuedSteering(sessionId, q.id, false);
        showToast('未连接 · 已插队到队首');
        return;
      }
      const attachments: RemoteUserAttachment[] | undefined = q.imageDatas?.length
        ? q.imageDatas.map((im, i) => ({ name: `photo-${i + 1}`, mime: im.mime, dataBase64: im.dataBase64 }))
        : undefined;
      const r = await client.call<{ ok: true; steered?: boolean }>(
        'session.steerQueued',
        { sessionId, id: q.id, text: q.text, ...(attachments ? { attachments } : {}), ...(q.fileAttachments?.length ? { fileAttachments: q.fileAttachments } : {}) },
        120_000,
      );
      if (r?.steered) {
        dispatchedIdsRef.current.add(q.id);
        removeQueued(sessionId, q.id);
        showToast('已注入当前任务');
      } else {
        // 引擎不收（无原生 steer / 当前回合不可注入）：清「引导中」标记，
        // 降级插队到队首（桌面 steerQueued 的 moved/head 提示同文案）。
        setQueuedSteering(sessionId, q.id, false);
        const list = useRemoteStore.getState().queues[sessionId] ?? [];
        const from = list.findIndex((x) => x.id === q.id);
        if (from > 0) {
          moveQueued(sessionId, from, 0);
          showToast('已插队到队首，本轮结束后自动发送');
        } else {
          showToast('当前引擎不支持即时引导；已在队首，本轮结束后自动发送');
        }
      }
    } catch (err) {
      setQueuedSteering(sessionId, q.id, false);
      if (err instanceof RpcError && err.code === 4005) {
        // 本机项 steer 时桌面刚好空闲：与桌面 steerQueued 同语义，直接发送。
        // doSend 自建乐观气泡 → 入桥接排除表，防移除观察者补出双泡。
        steerBridgeSkipRef.current.add(q.id);
        dispatchedIdsRef.current.add(q.id);
        removeQueued(sessionId, q.id);
        void doSend(q.text, q.imageDatas, undefined, true, q.retryNonce, undefined, q.fileAttachments).then((r) => {
          if (!r.ok) enqueueTo(sessionId, q);
        });
        showToast('会话空闲 · 已直接发送');
      } else if (err instanceof RpcError && err.code === 4009) {
        showToast('会话正在回退，请稍候再试');
      } else {
        showToast('引导失败，请重试');
        void refreshQueuedSnapshot();
      }
    } finally {
      setSteeringId(null);
    }
  };

  // 附件（相册选图）闸口/压缩逻辑抽在 services/images.ts，与 SideChatOverlay 共用。

  // ── 队列拖拽排序（触屏版拖拽手柄，桌面 moveQueued 同语义）──
  // 手柄 touchstart 记录锚点；move 中手指落在某行范围内即实时本地换位（锚点
  // 随之重置防位移累计失控）；松手时若移动的是 synced 项，按最终位置转发桌面，
  // 桌面快照随后广播回本机做最终对账。
  const dragRef = useRef<{ index: number; startY: number; id: string; from: number } | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragDy, setDragDy] = useState(0);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const onGripTouchStart = (e: React.TouchEvent, index: number): void => {
    const t = e.touches[0]!;
    const q = displayQueue[index];
    if (!q || leavingIds.has(q.id) || leavingIds.size > 0) return;
    haptics.selection();
    const fromList = q.synced
      ? (useRemoteStore.getState().queues[sessionId] ?? []).filter((x) => x.synced)
      : [];
    const from = q.synced ? Math.max(0, fromList.findIndex((x) => x.id === q.id)) : index;
    dragRef.current = { index, startY: t.clientY, id: q.id, from };
    setDragIndex(index);
    setDragDy(0);
  };
  const onQueueTouchMove = (e: React.TouchEvent): void => {
    const d = dragRef.current;
    if (!d) return;
    const t = e.touches[0]!;
    setDragDy(t.clientY - d.startY);
    let target = d.index;
    for (let i = 0; i < rowRefs.current.length; i++) {
      const rect = rowRefs.current[i]?.getBoundingClientRect();
      if (rect && t.clientY >= rect.top && t.clientY <= rect.bottom) {
        target = i;
        break;
      }
    }
    if (target !== d.index) {
      haptics.selection();
      moveQueued(sessionId, d.index, target);
      dragRef.current = { ...d, index: target, startY: t.clientY };
      setDragIndex(target);
      setDragDy(0);
    }
  };
  const onQueueTouchEnd = (): void => {
    const d = dragRef.current;
    dragRef.current = null;
    setDragIndex(null);
    setDragDy(0);
    if (!d || !session) return;
    const list = useRemoteStore.getState().queues[sessionId] ?? [];
    // 桌面只拥有 synced 段：换算成 synced 相对下标，本机未委托条目不参与远端重排。
    const syncedList = list.filter((q) => q.synced);
    const finalIndex = syncedList.findIndex((q) => q.id === d.id);
    const item = finalIndex >= 0 ? syncedList[finalIndex] : undefined;
    if (!item || !item.synced || connState !== 'ready' || finalIndex === d.from) return;
    void client
      .call('session.moveQueued', { sessionId, id: item.id, to: finalIndex })
      .catch(() => {
        showToast('排序未能同步到桌面');
        void refreshQueuedSnapshot();
      });
  };

  // ── 展示列表构建（必须在早退分支之前：useRef/useMemo/useTurnTexts 都是
  // hooks，放在条件返回之后会在「列表未加载→加载完成」翻转时钩数变化崩溃
  // ——新建会话黑屏即此因）──
  // 展示列表 = 已落盘消息 + 未对账的乐观气泡（同 id 出现后自动消失）。
  // 流式回显按已落盘段原位对齐：工具行与文字的交错顺序与桌面一致，不会被钉
  // 在列表最底；同回合历史部分文本被实时累积版并入（防重影）。stream 通道给
  // 的是整回合正文累积（段间 \n\n 分隔），mergeStreamEcho 按落盘段前缀对齐：
  // 已落盘段原位保留、剩余尾巴以 live 流式气泡追加（同段续写则原位并入）；
  // 前缀对不上（丢块/截断等分叉）时落盘原位为准，只把末段之后的新内容置底。
  const stream = streamBySession[sessionId];
  const streamStartRef = useRef<{ turnId: number; at: number }>({ turnId: -1, at: 0 });
  // drip 平滑：session.stream 以 ~300ms 攒批到达，直接渲染是「一段一顿」；
  // 经 useDripText 按 40ms 节拍匀速释放成打字机（纯客户端平滑，零流量成本）。
  // ended（回合收尾）：立即定格全量，live 气泡留到落盘 refetch 前缀覆盖后自然让位。
  const streamText = useDripText(stream?.text ?? '', !!stream && !stream.ended);
  // 流式回显入参**必须 useMemo 稳定身份**：字面量每渲染新建会让下游 echo / shown /
  // items 的 useMemo 全部失效重算 —— 而 drip 每 40ms 就重渲染一次，等于每拍把
  // 400+ 项重新折叠一遍（真机实测：FPS 1.9、输入回显 30s 超时）。
  // `streamStartRef` 的回合起点重置是**有意的渲染期派生态**（React 官方模式）：
  // StrictMode 双调用下由 turnId 守卫保证幂等。**勿改成 useEffect** —— 那会让
  // live 气泡的 createdAt 晚一个提交，ThinkingBlock 走表等端到端时序随之漂移。
  const streamForMerge = useMemo<{ turnId: number; text: string } | null>(() => {
    if (!stream || !streamText.trim()) return null;
    if (streamStartRef.current.turnId !== stream.turnId) {
      streamStartRef.current = { turnId: stream.turnId, at: Date.now() };
    }
    return { turnId: stream.turnId, text: streamText };
  }, [stream, streamText]);
  const echo = useMemo(
    () => mergeStreamEcho(messages, streamForMerge, streamStartRef.current.at),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, streamForMerge],
  );
  const baseMessages = echo.base;
  const liveText = echo.live;
  const shown = useMemo(
    () => [...baseMessages, ...pending.filter((p) => !baseMessages.some((m) => m.id === p.id)), ...(liveText ? [liveText] : [])],
    [baseMessages, pending, liveText],
  );

  // 发送乐观气泡、Working…/派发中指示、流式 live 气泡都只改 shown/状态而不改
  // messages 窗口。这些内容插入尾部时若仍处贴底跟随态，必须在 paint 前同步钉底，
  // 否则 onScroll 会在 RO 补偿前短暂判为离底，造成「发送后回到底部按钮闪一下」。
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (jumpLockRef.current.active) return; // 定位事务独占滚动写入权（写 scrollTop 会腰斩平滑滚动）
    if (stickToBottomRef.current && !touchActiveRef.current && !userInterruptRef.current && !upwardGestureRef.current) {
      el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, sending, enqueuing, turnBusy]);

  // 流尾 Working… 准入（契约 8）与「本回合是否仍在途」两项判据：同源 @shared/turnFold，
  // 一次 memo 出（长会话下每次渲染重扫纯属白烧）。准入除「无可见进行态」外还必须
  // 「流尾确实还有未收尾的回合」——否则会话状态投影迟到/丢帧时会在「已停止」统计行
  // 下再造一行虚假 Working…（2026-10-13 真机报障形态之一）。
  const tailState = useMemo(
    () => ({ open: hasInFlightTurn(shown), showWorking: shouldShowWorkingTail(shown) }),
    [shown],
  );

  // ── 尾行残影重绘保护（2026-10-13 真机实拍：中止回答后「已停止」统计行下方透出
  //    半截 Working… 字形）──
  // 现场判据：同帧表头「执行中」胶囊同时缺席 ⇒ busy=false ⇒ Working 行早已卸载，
  // 故这不是状态/DOM 双写问题，而是滚动容器底缘复用了陈旧栅格：被视口底边裁掉一半
  // 字形的尾行在「卸载 + 紧随的内容整体替换（turnEnded → refetch）」同帧里没有被重绘。
  // 治法：在「尾行卸载」与「本回合被 turn_end 收口」两个时刻各重建一次滚动容器渲染面
  // （opacity 0.999 一帧，视觉零变化；渲染面重建迫使整层内容重新栅格化，残影随之消失）。
  // 触发面被「行消失的时刻」自然限流：一个回合里只随静默窗口/回合收口的切换发生，
  // 不随流式增量帧触发（契约 315 的每拍成本红线不受影响）。
  const repaintScrollStrip = useCallback((): void => {
    const el = listRef.current;
    if (!el) return;
    el.style.opacity = '0.999';
    requestAnimationFrame(() => {
      if (listRef.current === el) el.style.opacity = '';
    });
  }, []);
  const prevTailOpenRef = useRef(tailState.open);
  const prevShowWorkingRef = useRef(tailState.showWorking);
  useLayoutEffect(() => {
    const tailClosed = prevTailOpenRef.current && !tailState.open;
    const workingGone = prevShowWorkingRef.current && !tailState.showWorking;
    prevTailOpenRef.current = tailState.open;
    prevShowWorkingRef.current = tailState.showWorking;
    if (tailClosed || workingGone) repaintScrollStrip();
  }, [tailState, repaintScrollStrip]);

  // 历史用户消息图片懒加载：只对「有 imageCount 且还没有本地预览/缓存」的消息请求。
  const missingUserImageIds = useMemo(() => {
    const ids: string[] = [];
    for (const m of shown) {
      if (m.kind === 'user' && m.imageCount && !previews[m.id]?.length && !userImages[m.id]?.length) ids.push(m.id);
    }
    return ids;
  }, [shown, previews, userImages]);
  useEffect(() => {
    if (connState !== 'ready' || missingUserImageIds.length === 0) return;
    void loadUserImages(missingUserImageIds);
  }, [connState, missingUserImageIds, loadUserImages]);

  // ── 回合渲染管线（同桌面）：相邻 thinking/tool_call 归活动组 →
  // 已结束回合的过程块折叠成「Worked for Xm Xs」行 → 结论/trailing text 常驻。
  // deps 用稳定引用（baseMessages 无流时 === messages，echo 不变）：无关重渲染不再整段重扫。
  const items = useMemo(
    () =>
      buildRenderItems(shown, {
        taskRunSettled,
        goalActive: activeGoal?.status === 'active',
        retryPending: !!runtime?.retry && runtime.retry.phase !== 'exhausted',
        // 分页 gap 下不要跨缺口拼任务链：既不把不连续回合误认为同一链，
        // 也保住 gap 回填锚点语义。
        allowTaskRunFold: !msgWindow.gap,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shown, taskRunSettled, activeGoal?.status, runtime?.retry, msgWindow.gap],
  );
  /** gap 回填锚点：缺口右侧（tail 段）第一条渲染项；折叠后也按消息 id 定位。 */
  const gapAnchorKey = useMemo(() => {
    const gap = msgWindow.gap;
    if (!gap) return null;
    const tailStart = Math.max(0, gap.start - msgWindow.start);
    const tailIds = new Set(msgWindow.items.slice(tailStart).map((m) => m.id));
    for (const it of items) {
      // 用 head id 判定“缺口右侧第一项”：外层 worked / 跨缺口 per-turn worked
      // 的 head 在 prefix 侧，不能因为 items 里含 tail id 就被误选为锚点。
      const headId = renderItemHeadId(it);
      if (headId && tailIds.has(headId)) return renderItemKey(it);
    }
    return null;
  }, [items, msgWindow]);
  gapAnchorKeyRef.current = gapAnchorKey;
  const turnTexts = useTurnTexts(messages);
  // 单回合过程指标（API 调用 / LLM 耗时 / 工具次数与耗时）：turn_end id 为键，
  // 只在 messages 引用变化时重扫；身份稳定才能进 streamCtx。
  const turnMetrics = useMemo(() => summarizeTurnMetrics(messages), [messages]);
  const turnCosts = useTurnCosts(sessionId, messages);

  // 新建会话瞬间：列表还没刷新到包含它 —— 4s 宽限期内显示「正在同步」，
  // 超时判定不存在并查具体原因（归档 ≠ 删除，与通知点击同口径；防误报闪屏）。
  const [missingGraceOver, setMissingGraceOver] = useState(false);
  const [missingNote, setMissingNote] = useState<string | null>(null);
  useEffect(() => {
    setMissingGraceOver(false);
    setMissingNote(null);
    if (session || !listLoaded) return;
    const t = setTimeout(() => {
      setMissingGraceOver(true);
      client
        .call<SessionLocateResult>('session.locate', { sessionId }, 10_000)
        .then((r) => {
          if (r.found && r.reason === 'archived') setMissingNote('该会话已归档，请在电脑端还原后查看');
          else if (r.found && r.reason) setMissingNote('该会话暂不支持在手机查看');
          // found 且无 reason（桌面可见但列表滞后）/ 查询失败：保持默认「会话已删除」
        })
        .catch(() => undefined);
    }, 4000);
    return () => clearTimeout(t);
  }, [session, listLoaded, sessionId]);

  // 文件引用预览仅 work 会话有意义（chat 会话底层是 scratch 临时目录，桌面
  // FileChip 对非 work 会话同样静默无动作）；文件魔法贴、正文 Markdown 本地链接、
  // 计划评审与赛马最终方案正文共用这一个闸口。
  // **必须定义在早退分支（!listLoaded / !session）之前**：streamCtx 的 useMemo 引用它，
  // 若仍留在下方，useMemo 会成为条件 hook（React #310），且闭包内的
  // used-before-declaration 连 TS 与 hooks-guard 都拦不住 —— 首渲染即 ReferenceError 白屏。
  const canOpenFileRef = session?.chatMode === 'work' && !effectiveArchivedView ? openFileRefPreview : undefined;

  // 渲染项上下文：**身份必须稳定**，否则 RenderItemNode 的 memo 全部失效 ——
  // 每次渲染新建字面量 = 400+ 项每 40ms 全量重渲染（真机实测 FPS 1.9 / 回显 30s 超时）。
  // 依赖全部经 useCallback/useMemo 收敛；其中 onBusyUndoClick 与 userPreviews 在此
  // 就地 useCallback，且回调体一律走模块级 translate —— useT() 的 t 每次渲染返回
  // 新闭包，进了 deps 就会把本 useMemo 打穿（这是本改动最隐蔽的失效点）。
  const onBusyUndoClick = useCallback(() => showToast(translate('undoBusyToast')), [showToast]);
  const userPreviews = useCallback((id: string) => previews[id] ?? userImages[id], [previews, userImages]);
  const canUndo = !effectiveArchivedView && !busy && !undoing;
  // 流项渲染口径统一收在 StreamItems（与赛马执行过程抽屉共用同一出口）：
  // 思考卡 / 活动窗 / 工具卡 / 审批提问行 / Markdown 气泡 / 回合统计行。
  const streamCtx = useMemo<StreamRenderContext>(
    () => ({
      sessionEngine: session?.engine,
      sessionModelId: session?.modelId,
      turnTexts,
      turnMetrics,
      turnCosts,
      onToast: showToast,
      onOpenApproval: openApprovalFor,
      onCopyUserPrompt: handleCopyQuestion,
      onRequestUndo: handleRequestUndo,
      canUndo,
      onBusyUndoClick,
      onImplementPlan: effectiveArchivedView ? undefined : handleImplementPlan,
      // 批注重审同款门控：归档只读视图不放行（无 composer、发送必败）。
      canReviewPlan: !effectiveArchivedView,
      onOpenFileRef: canOpenFileRef,
      onOpenSelection: openSelectionView,
      busy,
      userPreviews,
    }),
    [
      session?.engine, session?.modelId, turnTexts, turnMetrics, turnCosts, showToast, openApprovalFor,
      handleCopyQuestion, handleRequestUndo, canUndo, onBusyUndoClick,
      effectiveArchivedView, handleImplementPlan, canOpenFileRef, openSelectionView,
      busy, userPreviews,
    ],
  );

  // 列表尚未加载（F5 直达 / 重连中）：不能据此判定「已删除」。
  if (!listLoaded) {
    return (
      <div className="view-enter flex h-full flex-col items-center justify-center gap-3" style={{ color: 'var(--ink-faint)' }}>
        <div className="hero-in">
          <BrandHero size={56} />
        </div>
        <span className="hero-in text-[12px]" style={{ animationDelay: '120ms' }}>
          {connState === 'ready' ? '正在同步会话…' : '正在连接桌面…'}
        </span>
      </div>
    );
  }

  if (!session) {
    return (
      <div key={missingGraceOver ? 'gone' : 'sync'} className="view-enter flex h-full flex-col items-center justify-center gap-3" style={{ color: 'var(--ink-faint)' }}>
        {missingGraceOver ? (
          <>
            <span className="text-[13px]">{missingNote ?? t('sessionNotFound')}</span>
            <button onClick={() => (location.hash = '#home')} className="rounded-lg border border-line bg-bg px-3 py-1.5 text-[12px] text-ink-soft shadow-sm hover:bg-bg-hover">
              {t('backToHome')}
            </button>
          </>
        ) : (
          <>
            <div className="hero-in">
              <BrandHero size={56} />
            </div>
            <span className="hero-in text-[12px]" style={{ animationDelay: '120ms' }}>
              {t('loading')}
            </span>
          </>
        )}
      </div>
    );
  }

  // canOpenFileRef / streamCtx 已上移到早退分支之前（稳定身份 + 避免条件 hook）。

  return (
    <div className="flex h-full flex-col">
      {/* 头部（完全无缝一体化，高通透毛玻璃，零分割线零阴影） */}
      <div
        className="relative z-20 flex shrink-0 items-center gap-2 px-3.5 py-2.5"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <button
          onClick={() => {
            haptics.impact('light');
            location.hash = effectiveArchivedView ? '#archive' : '#home';
          }}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label="返回首页"
        >
          <Ic name="chevL" size={18} />
        </button>
        {/* 执行态不在左侧重复显示（右侧已有「启动中/执行中」胶囊）；
            awaiting/interrupted/error/idle 等纯状态仍保留在此。 */}
        {session.status !== 'starting' && session.status !== 'running' && (
          <StatusBadge status={session.status} interrupted={!!session.interrupted} />
        )}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            ref={titleBtnRef}
            onClick={() => {
              haptics.impact('light');
              setShowTitleMenu(true);
            }}
            aria-label="对话操作"
            className="min-w-0 truncate rounded-lg px-1 py-1 text-left text-[14px] font-medium transition-opacity active:opacity-60"
          >
            {session.title}
          </button>
          {session.pinned && <Pin size={12} className="shrink-0 self-center text-ink-faint" />}
          {session.locked && <Lock size={12} className="shrink-0 self-center text-ink-faint" />}
          {/* 隔离 worktree 徽标：点按打开合流抽屉（手机端已支持合流/清理）。
              分支名默认不外显（用户决策），进 aria-label；默认高亮待合流
              状态 —— 冲突琥珀 / 待合流提交或未提交改动金色 / 干净中性。 */}
          {session.worktreeBranch && (
            <button
              aria-label={`${t('worktreeIsolate')}: ${session.worktreeBranch}${
                wtBadgeTone === 'conflict'
                  ? ` · ${t('worktreeTipConflict')}`
                  : wtBadgeTone === 'pending'
                    ? ` · ${t('worktreeTipPending')}`
                    : ''
              }`}
              onClick={() => {
                haptics.impact('light');
                setMergeOpen(true);
              }}
              className="flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] transition active:scale-95"
              style={
                wtBadgeTone === 'conflict'
                  ? { background: 'color-mix(in srgb, var(--warn) 14%, transparent)', color: 'var(--warn)' }
                  : wtBadgeTone === 'pending'
                    ? { background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: 'var(--accent)' }
                    : { background: 'var(--bg-active)', color: 'var(--ink-soft)' }
              }
            >
              <GitBranch size={12} className="shrink-0 self-center" />
            </button>
          )}
          {/* dsh 模式徽标（只读）：模式是会话身份、事后改不了，手机端没有 hover 可用
              —— 模式名必须外显（桌面同款 chip 的文字形态）。非 dsh / preset 未回填不渲染。 */}
          {dshModeLabel && (
            <span
              aria-label={`${t('agentPreset')}: ${dshModeLabel}`}
              className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px]"
              style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
            >
              <EngineIcon engine="dsh" size={12} className="shrink-0 self-center" />
              <span className="max-w-[68px] truncate">{dshModeLabel}</span>
            </span>
          )}
          {sessionCrons.length > 0 && (
            <button
              onClick={() => {
                haptics.impact('light');
                setCronInitialCreate(false);
                setShowCron(true);
              }}
              aria-label="查看本对话定时任务"
              className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition active:scale-95"
              style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
            >
              <CalendarClock size={12} className="shrink-0 self-center" />
              <span className="font-mono text-[10.5px] leading-none">{sessionCrons.length}</span>
            </button>
          )}
        </div>
        {busy && (
          <span
            className="flex shrink-0 items-center gap-1.5 text-[11px]"
            style={{ color: 'var(--ink-soft)' }}
            aria-label={busyLabel}
            title={busyLabel}
          >
            <BrandSpinner size={12} color="var(--accent)" />{' '}
            {sending ? (
              isZh ? '派发中' : 'Sending'
            ) : enqueuing ? (
              isZh ? '排队中' : 'Queued'
            ) : engineStarting ? (
              isZh ? '启动中' : 'Starting'
            ) : (
              // 执行态：显示本轮时长（替代「执行中」文字；锚点缺失才回落文字）。
              <TurnElapsedLabel
                elapsedMs={runtime?.turnElapsedMs}
                turnId={runtime?.turnClockId}
                stale={connState !== 'ready'}
                fallback={isZh ? '执行中' : 'Running'}
              />
            )}
          </span>
        )}

        {effectiveArchivedView && (
          <button
            onClick={() => {
              haptics.impact('light');
              setShowExport(true);
            }}
            aria-label={t('exportChat')}
            title={t('exportChat')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <FileDown size={15} />
          </button>
        )}

        {/* 右上角刷新按钮：点击主动增量对账尾部消息与运行状态，并滑出同步胶囊 */}
        <button
          onClick={() => void handleManualRefresh()}
          disabled={manualSyncing}
          aria-label={t('refresh')}
          title={t('refresh')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
        >
          {manualSyncing || syncState === 'syncing' ? (
            <BrandSpinner size={13} color="var(--accent)" />
          ) : (
            <RefreshCw size={14} className="transition-transform duration-200" />
          )}
        </button>
      </div>

      {/* 消息区（relative 容器：承载「回到底部」悬浮钮；min-h-0：flex 子项收缩到
          剩余高度，内部滚动不撑破整页；overscroll-behavior: contain：滚到顶/底
          不再连锁触发浏览器下拉刷新） */}
      <div className="relative min-h-0 min-w-0 w-full flex-1">
          {syncVis.mounted && (
            <div className={`pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center px-4 ${syncVis.leaving ? 'sync-pill-out' : 'sync-pill-in'}`}>
              {shownSyncState === 'error' ? (
                <button
                  onClick={() => void syncForeground()}
                  className="pointer-events-auto flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] shadow-lg"
                  style={{
                    border: '1px solid var(--warn)',
                    background: 'var(--bg-panel)',
                    color: 'var(--ink)',
                  }}
                >
                  <span style={{ color: 'var(--warn)' }}>!</span>
                  {isZh ? '同步未完成 · 点此重试' : 'Sync incomplete · Tap to retry'}
                </button>
              ) : (
                <div
                  className="pointer-events-none flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] shadow-lg"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
                >
                  <BrandSpinner size={11} color="var(--accent)" />
                  {isZh ? (connState === 'ready' ? '正在同步最新内容…' : '正在重新连接…') : connState === 'ready' ? 'Syncing latest…' : 'Reconnecting…'}
                </div>
              )}
            </div>
          )}
        <div
          ref={listRef}
          data-session-scroll=""
          onScroll={onListScroll}
          onPointerDown={onListUserIntent}
          onWheel={onListWheel}
          className="session-scroll h-full overflow-y-auto overflow-x-hidden px-4 pt-2.5 pb-3"
          style={{
            WebkitMaskImage: hasScrolledTop
              ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
              : undefined,
            maskImage: hasScrolledTop
              ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
              : undefined,
          }}
        >
          <div ref={contentRef} className={`space-y-2 ${items.length === 0 ? 'flex min-h-full flex-col items-center justify-center' : ''}`}>
            {tailLoaded && hasOlderMessages(msgWindow) && (
              <div key={loadingOlder ? 'history-loading' : 'history-more'} className="history-loader-in flex justify-center py-1">
                {/* 点击 + 上滑双通道：首屏不满一屏时无滚动，点击是唯一入口。
                    后台自动续载未追上用户上滑时，这里给出明确的「加载历史中」反馈。 */}
                <button
                  onClick={() => void loadOlder()}
                  disabled={loadingOlder}
                  className="flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px]"
                  style={{
                    color: loadingOlder ? 'var(--ink-soft)' : 'var(--ink-faint)',
                    background: 'var(--bg-panel)',
                    border: '1px solid var(--line)',
                  }}
                >
                  {loadingOlder ? (
                    <>
                      <BrandSpinner size={11} color="var(--accent)" /> 正在加载历史消息…
                    </>
                  ) : (
                    <span>↑ 上滑或点击加载更早消息</span>
                  )}
                </button>
              </div>
            )}
            {items.length === 0 ? (
              tailLoaded ? (
                /* 空会话（首次拉取已完成）：品牌拉霸仪式 + 引导开聊（同桌面 chatFirstMessage
                    语义），不显示 spinner —— 否则新会话会永远停在「正在加载」。
                    hero-in 错峰入场：机器先落位，文案随后上浮。 */
                <div className="flex flex-col items-center justify-center gap-4 py-8">
                  <div className="hero-in">
                    <BrandHero size={64} />
                  </div>
                  <div className="hero-in flex flex-col items-center gap-1.5" style={{ animationDelay: '120ms' }}>
                    <span className="text-[14px] font-medium leading-[20px] text-ink-soft">
                      {session.status === 'starting' ? (isZh ? '引擎后台启动中' : 'Engine starting in background') : (isZh ? '发送第一条消息开始对话' : 'Send a message to start chat')}
                    </span>
                    <span className="text-[11.5px] leading-[16px] text-ink-faint">
                      {session.status === 'starting' ? (isZh ? '就绪后自动投递，可先输入内容' : 'Will deliver once ready') : (isZh ? '手机发送 · 桌面同步执行' : 'Sent from mobile · Executed on desktop')}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 py-8 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  <BrandSpinner size={32} color="var(--brand-star)" />
                  <span>{t('loading')}</span>
                </div>
              )
            ) : (
              <div key={`${sessionId}-${tailLoaded}`} className="view-enter space-y-2">
                {items.map((it) => {
                  const key = renderItemKey(it);
                  const headId = renderItemHeadId(it);
                  const fresh = headId != null && prependFreshIds.has(headId);
                  return (
                    <div
                      key={key}
                      data-item-key={key}
                      data-msg-id={headId ?? key}
                      data-message-ids={renderItemMessageIds(it).join(' ')}
                      className={`min-w-0 max-w-full ${fresh ? 'history-row-in' : ''}`}
                    >
                      {/* 工具卡按需拉大正文要用 sessionId（缓存键 + RPC 入参）：
                          在此注入一次，避免穿过 StreamItems → MessageBubble 多层透传。 */}
                      <SessionIdContext.Provider value={sessionId}>
                        <RenderItemNode it={it} ctx={streamCtx} />
                      </SessionIdContext.Provider>
                    </div>
                  );
                })}
              </div>
            )}
            {/* 发送/排队 RPC 在途先显示「派发中 / 排队中」——手机刚发出时桌面不一定
                收到，此时显示 Working 会把「卡住/超时失败」误读成桌面已在跑；
                Working… 只在桌面侧出现 dispatching / running / awaiting 后显示，
                且必须「流尾确有未收尾回合」（tailState.showWorking，契约 8）——
                只按会话状态投影门控会在推送迟到/丢帧时给出虚假进行态。 */}
            {tailLoaded && items.length > 0 && !hasVisibleActivity(shown) && (sending || enqueuing || tailState.showWorking) && (
              sending || enqueuing ? (
                <div className="flex items-center gap-1.5 text-[13px]">
                  <BrandSpinner size={14} color="var(--accent)" />
                  <span className="activity-text font-medium" data-text={enqueuing ? '排队中…' : '派发中…'}>
                    {enqueuing ? '排队中…' : '派发中…'}
                  </span>
                </div>
              ) : turnBusy ? (
                <div className="flex items-center gap-1.5 text-[13px]">
                  <BrandSpinner size={14} color="var(--accent)" />
                  <span className="activity-text font-medium" data-text="Working…">
                    Working…
                  </span>
                </div>
              ) : null
            )}
          </div>
        </div>
        <QuestionPin
          sessionId={sessionId}
          scrollRef={listRef}
          messages={shown}
          hidden={syncVis.mounted}
          jumping={jumping}
          onJump={handleJumpToQuestion}
        />
        <BackToBottom show={!atBottom} onClick={scrollToBottom} />
      </div>

      {/* 输入区 —— 与桌面 Composer 同构：一张圆角卡片，无边框输入框 + 底部控件行融为一体。
          无分隔线（与桌面一致，卡片阴影自然分区）。 */}
      {!effectiveArchivedView && (
      <div
        className="shrink-0 px-3.5 pt-1"
        style={{
          paddingBottom: 'max(6px, env(safe-area-inset-bottom, 0px))',
        }}
      >
        {/* 输入框上方的叠层行条卡（等待发送队列、合流状态、赛马状态、Goal 状态、画面观测）：桌面 TopRails 同款 ——
            贴输入卡上方、比输入卡略窄（mx-3），底边 -mb-px 咬合输入框顶边。 */}
        {railsVis.mounted && (
          <div
            className={`mx-[18px] -mb-px overflow-hidden rounded-t-xl ${railsVis.leaving ? 'rail-out' : 'rail-in'}`}
            style={{
              border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
              borderBottom: 'none',
              background: 'var(--bg-panel)',
              pointerEvents: railsVis.leaving ? 'none' : undefined,
            }}
          >
            {/* 合流行条（桌面 WorktreeMergeBar 同构）：有待合流提交/冲突解决中时浮现，
                永远在最顶上；下方还有行条时补分隔线（桌面 TopRails 同款）。
                图标槽与队列行统一定宽 20px 居中（h-5 w-5）+ gap-1.5，防中心轴错位。 */}
            {mergeBar && (
              <div style={{ borderBottom: (cronRail || queueVis.mounted || showPlanPill || hasRace || showGoalPill || showLivePill || showChangesPill || showShadowRefusalPill) ? '1px solid color-mix(in srgb, var(--line) 40%, transparent)' : undefined }}>
                <button
                  onClick={() => {
                    haptics.impact('light');
                    setMergeOpen(true);
                  }}
                  className="flex w-full items-center gap-1.5 px-3 py-1 text-left text-[11.5px]"
                  style={{ color: 'var(--ink-faint)' }}
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                    {turnBusy ? (
                      <BrandSpinner size={11} color="var(--accent)" />
                    ) : (
                      <GitMerge size={12} style={{ color: mergeBar.mergeInProgress ? 'var(--warn)' : 'var(--ink-faint)' }} />
                    )}
                  </span>
                  {/* 文案恒为合流状态：turnBusy 只换图标——任何编程回合都会 busy，
                      与合流动作无关，曾用「AI 正在处理…」顶替合流文案实测误导 */}
                  <span
                    className="min-w-0 flex-1 truncate font-medium"
                    style={{ color: mergeBar.mergeInProgress ? 'var(--warn)' : 'var(--ink)' }}
                  >
                    {mergeBar.mergeInProgress ? t('worktreeMergeBarConflict') : t('worktreeMergeBarPending', { n: mergeBar.totalAhead })}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-1.5 font-medium" style={{ color: 'var(--accent)' }}>
                    <span className="shrink-0">{t('worktreeMergeOpen')}</span>
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                      <ChevronRight size={12} className="shrink-0" />
                    </span>
                  </span>
                </button>
              </div>
            )}
            {/* 定时任务去向行条（桌面 CronRail 同构）：fork / 切引擎产物的一次性把关，
                整行点按呼起底部抽屉（三个去向动作由主进程原子处理）。 */}
            {cronRail && (
              <CronRail
                sessionId={sessionId}
                separator={queueVis.mounted || showPlanPill || hasRace || showGoalPill || showLivePill || showShadowRefusalPill || showChangesPill}
              />
            )}
            {queueVis.mounted && (
              <div
                className={queueVis.leaving ? 'rail-row-out' : ''}
                style={{
                  borderTop: (mergeBar || cronRail) ? '1px solid color-mix(in srgb, var(--line) 40%, transparent)' : undefined,
                  borderBottom: showPlanPill || hasRace || showGoalPill || showLivePill || showShadowRefusalPill || showChangesPill ? '1px solid color-mix(in srgb, var(--line) 40%, transparent)' : undefined,
                  pointerEvents: queueVis.leaving ? 'none' : undefined,
                }}
              >
                {/* header 整行可点：展开/收起队列明细（同桌面 QueuePanel）。
                    key=queueBump 新消息入队时整条闪 accent（桌面 queue-bump 同款）。 */}
            {/* 图标槽与列表项拖拽手柄统一定宽 20px 居中（h-5 w-5）+ gap-1.5，防中心轴横向错位 */}
            <div key={queueBump} className="queue-bump flex items-center px-3 py-1 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  setQueueExpanded((v) => !v);
                }}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                aria-expanded={queueExpanded}
              >
                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                  <ChevronRight size={12} className={`shrink-0 transition-transform ${queueExpanded ? 'rotate-90' : ''}`} />
                </span>
                <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
                  等待发送 {shownQueue.length}
                </span>
                {!queueExpanded && shownQueue[0] && (
                  <span className="min-w-0 max-w-[50%] truncate">{shownQueue[0].text}</span>
                )}
              </button>
            </div>
            <div className={`collapsible ${queueExpanded ? 'open' : ''}`}>
              <div>
                <div className="max-h-40 overflow-y-auto px-3 pb-0.5" onTouchMove={onQueueTouchMove} onTouchEnd={onQueueTouchEnd} onTouchCancel={onQueueTouchEnd}>
                  {displayQueue.map((q, i) => {
                    const isLeaving = leavingIds.has(q.id) || !curQueueIds.has(q.id);
                    const isDispatched = dispatchedIdsRef.current.has(q.id);
                    const animClass = isLeaving ? (isDispatched ? 'queue-row-dispatch' : 'queue-row-out') : 'queue-row-in';
                    const steering = q.steering || steeringId === q.id;
                    return (
                      <div
                        key={q.id}
                        ref={(el) => {
                          rowRefs.current[i] = el;
                        }}
                        className={`${animClass} flex items-center gap-1.5 py-0.5 text-[11.5px] overflow-hidden`}
                        style={{
                          pointerEvents: isLeaving ? 'none' : undefined,
                          transform: dragIndex === i ? `translateY(${dragDy}px)` : undefined,
                          opacity: isLeaving ? undefined : dragIndex === i ? 0.6 : 1,
                        }}
                      >
                        <button
                          onTouchStart={(e) => onGripTouchStart(e, i)}
                          className="flex h-5 w-5 shrink-0 cursor-grab items-center justify-center self-center rounded active:opacity-60"
                          style={{ color: 'var(--ink-faint)', touchAction: 'none' }}
                          aria-label="拖动排序"
                        >
                          <GripVertical size={13} />
                        </button>
                        <span className="min-w-0 flex-1 truncate leading-[20px]" style={{ color: 'var(--ink)' }}>
                          {q.text}
                        </span>
                        {!!q.goal && (
                          <span className="flex shrink-0 items-center self-center rounded px-1 py-0.5 text-[10px]" style={{ background: 'var(--bg-panel)', color: 'var(--accent)' }}>
                            <Target size={10} />
                          </span>
                        )}
                        {!!q.imageCount && (
                          <span className="flex shrink-0 items-center gap-1 self-center rounded px-1 py-0.5 text-[10px]" style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}>
                            <Paperclip size={10} className="translate-y-[0.5px]" />
                            {q.imageCount}
                          </span>
                        )}
                        {steering && (
                          <span className="flex shrink-0 items-center gap-1 self-center text-[11px]" style={{ color: 'var(--accent)' }}>
                            <BrandSpinner size={11} color="var(--accent)" />
                            引导中…
                          </span>
                        )}
                        <button
                          disabled={steeringId !== null || q.steering}
                          onClick={() => void steerQueuedItem(q)}
                          className="flex shrink-0 items-center justify-center self-center rounded-md p-1.5 active:opacity-60 disabled:opacity-40"
                          style={{ color: 'var(--ink-faint)' }}
                          aria-label="引导"
                        >
                          <ArrowUp size={12} className="rotate-45" />
                        </button>
                        {/* 引导中的行隐藏编辑/删除（与桌面 Composer 同口径）：引擎侧
                            仍持有该条 steer，本地删掉会「界面没了、引擎照样消费」
                            （幽灵回显）；撤回成功（steering 清掉）后恢复。 */}
                        {!steering && (
                          <>
                            <button
                              onClick={() => editQueuedItem(q)}
                              className="flex shrink-0 items-center justify-center self-center rounded-md p-1.5 active:opacity-60"
                              style={{ color: 'var(--ink-faint)' }}
                              aria-label="编辑"
                            >
                              <Pencil size={12} />
                            </button>
                            <button
                              onClick={() => void deleteQueuedItem(q)}
                              className="flex shrink-0 items-center justify-center self-center rounded-md p-1.5 active:opacity-60"
                              style={{ color: 'var(--ink-faint)' }}
                              aria-label="删除"
                            >
                              <Trash2 size={12} />
                            </button>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
              </div>
            )}
            {/* 待办行条（桌面 PlanWidget 同构）：存在待办清单时浮现，支持折叠展开与关闭 */}
            {showPlanPill && (
              <PlanWidget
                sessionId={sessionId}
                messages={messages}
                running={sessionRunning}
                separator={!!mergeBar || !!cronRail || queueVis.mounted}
              />
            )}
            {hasRace && <MobileRaceStatusPill sessionId={sessionId} onOpenFile={canOpenFileRef} />}
            {workflowHasWorkflow && (
              <WorkflowRailPill 
                sessionId={sessionId} 
                messages={msgWindow.items}
                separator={!!mergeBar || !!cronRail || queueVis.mounted || showPlanPill || hasRace}
                onLocate={(msgId) => {
                  // 走定位事务机（含让位闸门/闪烁高亮/贴底打断），与提问跳转同通道；
                  // 旧实现查的 data-message-id 属性在本端 DOM 上不存在，恒 no-op。
                  beginJumpToMessage(msgId, { align: 'center' });
                }}
              />
            )}
            {backgroundHasTasks && (
              <BackgroundRailPill
                sessionId={sessionId}
                messages={msgWindow.items}
                tasks={runtime?.backgroundTasks}
                separator={!!mergeBar || !!cronRail || queueVis.mounted || showPlanPill || hasRace || workflowHasWorkflow}
                separatorBottom={showGoalPill || showLivePill || showTowerPill || showShadowRefusalPill || showCtxOverflowPill || showChangesPill}
                onLocate={(msgId) => beginJumpToMessage(msgId, { align: 'center' })}
              />
            )}
            {/* Goal 状态横条贴输入卡最近（composer 级状态）；上方仅赛马条时补分隔线
                （队列段自带 borderBottom，不重复）。 */}
            {showGoalPill && (
              <GoalStatusPill
                sessionId={sessionId}
                separator={!mergeBar && !cronRail && !queueVis.mounted && !showPlanPill && (hasRace || workflowHasWorkflow || backgroundHasTasks)}
                onEdit={(objective) => {
                  // 编辑 = 回填目标到输入框并进入目标模式，改完点发送即更新 Goal
                  //（桌面 GoalBar onEdit 同语义）；能力守卫防困在无出口的目标模式。
                  setInput(objective);
                  if (goalCapable) setGoalMode(true);
                  setTimeout(() => {
                    const textarea = inputRef.current;
                    if (textarea) {
                      textarea.focus();
                      textarea.setSelectionRange(objective.length, objective.length);
                    }
                  }, 50);
                }}
              />
            )}
            {/* 画面观测行条：acting 浮现、结束后驻留 30s 定格态，整行点按开观测层。 */}
            {showLivePill && (
              <LiveScreenPill
                sessionId={sessionId}
                separator={!!mergeBar || !!cronRail || queueVis.mounted || showPlanPill || hasRace || workflowHasWorkflow || backgroundHasTasks || showGoalPill}
                onOpen={() => setShowLive(true)}
              />
            )}
            {/* 塔（Tower）行条（桌面 TowerRail 同构）：会话级后台编排态势，
                排在赛马之后、影子 git 判拒之前（与桌面同一相对位置）。 */}
            {showTowerPill && (
              <TowerPill
                sessionId={sessionId}
                tower={towerActive}
                snapshot={towerSnapshot}
                runningMembers={runtime?.towerRunning ?? 0}
                onReport={() => {
                  // 与桌面同一自然语言投递（塔没有 REST 面，官方 TUI/Web 也是
                  // 让 agent 自己去调 TowerStatus —— 不自己发明塔的 API）。
                  void client
                    .call(
                      'session.send',
                      {
                        sessionId,
                        text: 'Report the current tower status: call TowerStatus and give a compact summary.',
                      },
                      60_000,
                    )
                    .catch(() => showToast(translate('failed')));
                }}
                onTeardown={() => {
                  // 与桌面同一条自然语言投递（官方 /tower teardown 也是这么做的）：
                  // 引擎的 TowerTeardown 保护在跑成员的 worktree（force 也不可覆盖）、
                  // 保留分支与 .tower/comms/，故不是破坏性操作。
                  void client
                    .call(
                      'session.send',
                      {
                        sessionId,
                        text: 'Tear down the tower: call TowerTeardown and report what it did. It refuses to destroy dirty worktrees unless forced.',
                      },
                      60_000,
                    )
                    .catch(() => showToast(translate('failed')));
                }}
                onLoadInbox={() =>
                  // 只读投影：主进程读 `.tower/comms/inbox/*.md`，**不写盘、不标已读**
                  //（引擎的已读水位线只由 TowerInbox 工具推进）。
                  client.call<RemoteTowerInboxView>('session.towerInbox', { sessionId }, 30_000)
                }
                onRefresh={async () => {
                  // 只读：主进程重读 `.tower/comms/state.json` 并回传快照。
                  // **必须用返回值就地回写 runtime** —— 主进程只在实质变化时推事件
                  //（`readAt` 刻意不进比较），无变化时不会有推送到达；不回写就
                  // 「点了没反应」、年龄也不归零（正是本仓库反复收口的假读数坑）。
                  const snap = await client.call<RemoteTowerSnapshot>(
                    'session.towerSnapshot',
                    { sessionId },
                    30_000,
                  );
                  const cur = useRemoteStore.getState().runtimeBySession[sessionId];
                  if (cur) setRuntime(sessionId, { ...cur, towerSnapshot: snap });
                }}
                separator={!!mergeBar || !!cronRail || queueVis.mounted || showPlanPill || hasRace || workflowHasWorkflow || backgroundHasTasks || showGoalPill || showLivePill}
              />
            )}
            {/* 影子 git 判拒行条（桌面 ShadowGitRail 同构）：工作区级能力状态，排变更条之前
                （「能力缺失」先于「有改动」）；整行点按展开说明，左滑隐藏。 */}
            {showShadowRefusalPill && shadowRefusal && (
              <ShadowGitPill
                sessionId={sessionId}
                refusal={shadowRefusal}
                separator={!!mergeBar || !!cronRail || queueVis.mounted || showPlanPill || hasRace || workflowHasWorkflow || backgroundHasTasks || showGoalPill || showLivePill || showTowerPill}
              />
            )}
            {/* 上下文超窗行条（桌面 ContextOverflowRail 同构）：派生状态，整行点按
                立即压缩，左滑隐藏；换回大窗口 / 压缩完成即自动消失。 */}
            {showCtxOverflowPill && ctxOverflow && (
              <ContextOverflowPill
                sessionId={sessionId}
                used={ctxOverflow.used}
                size={ctxOverflow.size}
                separator={!!mergeBar || !!cronRail || queueVis.mounted || showPlanPill || hasRace || workflowHasWorkflow || backgroundHasTasks || showGoalPill || showLivePill || showTowerPill || showShadowRefusalPill}
              />
            )}
            {/* 变更行条：存在代码变更时浮现，整行点按直达变更抽屉；X 关闭后有新变更自动重现。 */}
            {showChangesPill && (
              <ChangesStatusPill
                sessionId={sessionId}
                entries={changes}
                separator={!!mergeBar || !!cronRail || queueVis.mounted || showPlanPill || hasRace || workflowHasWorkflow || backgroundHasTasks || showGoalPill || showLivePill || showTowerPill || showShadowRefusalPill || showCtxOverflowPill}
                onOpen={() => void openChangesSheet()}
              />
            )}
          </div>
        )}
        <Lightbox
          srcs={images.map((im) => im.previewUrl)}
          index={previewIndex}
          onIndexChange={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
        />
        {/* 斜线命令菜单 — 贴输入卡正上方（与桌面 SlashMenu 同款位置）*/}
        {slashOpen && (
          <SlashSheet
            sessionId={sessionId}
            query={slashQuery}
            starting={session.status === 'starting'}
            onPick={acceptSlash}
            onDismiss={() => setSlashDismissed(input)}
          />
        )}
        {/* 实时语音输入灵动微抽屉 — 贴输入卡正上方，随输入框高度自然升降，去断层与遮挡 */}
        <VoiceInputOverlay
          active={sttActive && !showExpandedInput}
          ready={sttReady}
          interimText={sttLiveText}
          volume={sttVolume}
          onComplete={stopVoiceInput}
        />
        <div
          className="relative rounded-modal shadow-sm transition"
          style={{
            border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
            background: 'var(--bg-input)',
          }}
        >
          {images.length > 0 && (
            <div className="view-enter flex gap-2 overflow-x-auto px-3.5 pt-2.5 pb-0.5 no-scrollbar">
              {images.map((im, i) => (
                <div key={im.previewUrl} className="relative shrink-0 pt-1 pr-1">
                  <img
                    src={im.previewUrl}
                    alt=""
                    onClick={() => setPreviewIndex(i)}
                    className="h-11 w-11 cursor-zoom-in rounded-lg object-cover active:opacity-70"
                    style={{ border: '1px solid color-mix(in srgb, var(--line) 70%, transparent)' }}
                  />
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeDraftImage(im.previewUrl);
                    }}
                    className="absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full bg-black/65 text-white shadow-sm backdrop-blur-md transition active:scale-90"
                    aria-label="移除图片"
                  >
                    <X size={9} strokeWidth={2.5} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {fileChips.length > 0 && (
            // 文件引用魔法贴胶囊行：与图片缩略图行同契约（输入卡片内部顶端、横向
            // 滚动 no-scrollbar、角标内联不负坐标），发送时正文开头拼装 name(path) 标记块。
            <div className="view-enter flex gap-1.5 overflow-x-auto px-3.5 pt-1.5 pb-0.5 no-scrollbar">
              {fileChips.map((c, i) => (
                <span
                  key={`${c.path}#${i}`}
                  className="flex shrink-0 items-center gap-1 rounded-lg bg-bg-panel py-1 pl-1.5 pr-1 text-[11.5px]"
                  style={{ color: 'var(--ink)' }}
                >
                  <FileIcon name={c.name} size={12} className="shrink-0" />
                  <span className="max-w-[140px] truncate">{c.name}</span>
                  <button
                    type="button"
                    onClick={() => {
                      haptics.impact('light');
                      setDraftFiles(sessionId, (list) => list.filter((_, j) => j !== i));
                    }}
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
                    aria-label={t('removeFileRef')}
                  >
                    <X size={10} strokeWidth={2.5} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea ref={inputRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              // 输入/粘贴后浏览器已把光标移到新位置，顺手刷新落点（比 keyup 更贴合粘贴场景）
              rememberInputCaret(e.currentTarget);
            }}
            onSelect={(e) => trackCaret(e.currentTarget)}
            onClick={(e) => trackCaret(e.currentTarget)}
            onKeyUp={(e) => trackCaret(e.currentTarget)}
            onFocus={(e) => recordSelection(e.currentTarget)}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items ?? []);
              const imageItems = items.filter((it) => it.type.startsWith('image/'));
              if (imageItems.length > 0) {
                e.preventDefault();
                const files = imageItems.map((it) => it.getAsFile()).filter((f): f is File => !!f);
                addImageFiles(files, images, setImages, showToast, { limit: imageLimit });
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !TOUCH) {
                e.preventDefault();
                if (!tailLoaded) return;
                void send();
              }
            }}
            enterKeyHint={TOUCH ? 'enter' : 'send'}
            rows={1}
            placeholder={goalMode ? t('inputPlaceholderGoal') : queueBusy ? (isZh ? '执行中…（发送即排队）' : 'Running… (send to queue)') : busy ? (isZh ? '引擎启动中…（发送后自动投递）' : 'Starting… (auto deliver)') : bgRunning ? t('inputBgRunning') : isPlan ? t('inputPlaceholderPlan') : t('inputPlaceholder')}
            className={`no-scrollbar max-h-[86px] min-h-[52px] w-full resize-none overflow-y-auto bg-transparent pl-[18px] pr-4 ${images.length > 0 || fileChips.length > 0 ? 'pt-1.5' : 'pt-3'} pb-1 text-[13px] leading-[20px] outline-none`}
            style={{ color: 'var(--ink)' }}
          />
          {/* 控件行：与桌面 Composer 同构 —— 左侧引擎/＋，弹性空位，模型/思考深度/上下文紧贴发送钮 */}
          <div className="flex items-center px-2 pb-2">
            <div className="flex shrink-0 items-center">
              <button
                ref={engineBtnRef}
                onClick={() => {
                  haptics.impact('light');
                  setShowEnginePicker(true);
                }}
                aria-label={`引擎：${ENGINE_DISPLAY[session.engine] ?? session.engine}`}
                className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition hover:text-ink active:bg-bg-hover active:text-ink active:scale-90"
              >
                <EngineIcon engine={session.engine} size={15.5} />
              </button>
              {/* 权限/Plan/附件收进 ＋ 菜单（手机宽度有限）；菜单内有激活的模式（Plan/Goal）时金色提示。
                  触发钮外包一层 relative 锚点容器：弹层改为 CSS 锚定（absolute 贴按钮上方），
                  不再每次渲染实测 getBoundingClientRect()——弹层开启期间会话页会持续重渲染，
                  实测定位会把按钮按压回弹（active:scale-90）的中间态几何采样进去，菜单先偏
                  几像素再回落（用户可见的「稍微左右移动一下」）。CSS 锚定零布局读取，
                  且随输入卡（含键盘避让抬升）整体同步移动。 */}
              <div className="relative -ml-1 shrink-0 self-center">
                <button
                  onClick={() => {
                    haptics.impact('light');
                    setShowMore(true);
                  }}
                  aria-label="会话选项"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[16px] leading-none transition active:bg-bg-hover active:scale-90"
                  style={{
                    color: isPlan || goalMode ? 'var(--accent)' : 'var(--ink-soft)',
                  }}
                >
                  ＋
                </button>
                {/* ＋ 菜单：附件 / 权限模式 / 计划模式（低频控制项，收纳省宽度）——
                    贴 ＋ 钮上方弹出（左缘与 ＋ 钮左缘对齐，向右展开），透明遮罩点击关闭，不盖住按钮；
                    离场播 pop-out，播完才卸载。宽度上限 = 100vw − 锚点左侧占位 51px − 右边距 8px
                    （14 输入区左内边距 + 1 卡片边框 + 8 控件行 px-2 + 32 引擎钮 + 4 ＋ 左侧负边距 = 51），
                    常态取 270px，窄屏自适应收窄防右侧出屏。 */}
                {moreMenu.mounted && (
                  <>
                    <div
                      className={`fixed inset-0 z-30 ${moreMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
                      style={moreMenu.leaving ? { pointerEvents: 'none' } : undefined}
                      onClick={() => setShowMore(false)}
                    />
                    <div
                      style={{
                        background: 'var(--bg)',
                        pointerEvents: moreMenu.leaving ? 'none' : undefined,
                        /* 锚定角在左下：pop-in 的 scale 从 ＋ 钮那一角生长。默认居中原点会让
                           270px 宽卡片左缘先右移约 5px 再弹回，观感同样是「菜单左右挪一下」。 */
                        transformOrigin: 'bottom left',
                      }}
                      className={`absolute bottom-full left-0 z-40 mb-1 w-[min(270px,calc(100vw-59px))] rounded-sheet p-2.5 shadow-2xl border border-white/10 ${moreMenu.leaving ? 'pop-out' : 'pop-in'}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {/* 标题：pl-[13px] 与下方选项图标左边缘（px-2.5 10px + h-5 内 14px 图标居中缩进 3px = 13px）垂直绝对对齐 */}
                      <div className="pl-[13px] pr-2.5 pt-1 pb-1.5 text-[13px] font-semibold text-ink">会话选项</div>

                      {/* 选项列表：统一单项尺寸与纵向网格节奏 */}
                      <div className="space-y-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            triggerImagePicker(fileInputRef.current, () => setShowMore(false));
                          }}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                        >
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                            <ImageIcon size={14} className="text-info" />
                          </span>
                          <span className="min-w-0 flex-1 text-ink">{isZh ? '相册图片' : 'Photos'}</span>
                          <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                            {isZh ? `最多 ${imageLimit} 张` : `Max ${imageLimit}`}
                          </span>
                        </button>

                        <button
                          onClick={() => {
                            haptics.impact('light');
                            setShowMore(false);
                            openExpandedInput();
                          }}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                        >
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                            <Maximize2 size={14} className="text-ink-soft" />
                          </span>
                          <span className="min-w-0 flex-1 text-ink">{t('expandInput')}</span>
                        </button>

                        {unfinishedRace ? (
                          <button
                            onClick={() => {
                              haptics.impact('light');
                              setShowMore(false);
                              location.hash = `race/${unfinishedRace.id}`;
                            }}
                            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                          >
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                              <RaceHorse size={15} strokeWidth={1.5} className="text-accent" />
                            </span>
                            <span className="min-w-0 flex-1 text-ink font-medium">{t('raceHomeStripEnter')}</span>
                            <ArrowUpRight size={13} className="text-ink-faint shrink-0" />
                          </button>
                        ) : (
                          <>
                            <button
                              onClick={() => {
                                haptics.impact('light');
                                setShowMore(false);
                                setRaceFireOpen(true);
                              }}
                              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                            >
                              <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                <RaceHorse size={15} strokeWidth={1.5} className="text-accent" />
                              </span>
                              <span className="min-w-0 flex-1 text-ink">{t('raceMenuFireNew')}</span>
                            </button>
                            {lastFinishedRace && (
                              <button
                                onClick={() => {
                                  haptics.impact('light');
                                  setShowMore(false);
                                  location.hash = `race/${lastFinishedRace.id}`;
                                }}
                                className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                              >
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                  <ArrowUpRight size={14} className="text-ink-soft" />
                                </span>
                                <span className="min-w-0 flex-1 text-ink-soft">{t('raceMenuReviewLast')}</span>
                              </button>
                            )}
                          </>
                        )}

                        {runtime?.modes && (
                          <>
                            {(() => {
                              const mode = runtime.modes.current ?? 'default';
                              const PermIcon = mode === 'yolo' ? Flame : mode === 'auto' ? ShieldCheck : Hand;
                              const permTint = mode === 'yolo' ? 'text-warn' : mode === 'auto' ? 'text-ok' : 'text-info';
                              return (
                                <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px]">
                                  <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                    <PermIcon size={14} className={permTint} />
                                  </span>
                                  <span className="min-w-0 flex-1 text-ink">{t('permission')}</span>
                                  <MobileSelect
                                    title={t('permission')}
                                    value={mode}
                                    options={(runtime.modes.available?.length ? runtime.modes.available : [mode]).map((m) => ({
                                      value: m,
                                      label: { default: t('permAsk'), auto: t('permAuto'), yolo: 'YOLO' }[m] ?? m,
                                    }))}
                                    onChange={(m) => {
                                      setShowMore(false);
                                      void client
                                        .call('session.setMode', { sessionId, mode: m }, 60_000)
                                        .then(() => client.call('session.getRuntime', { sessionId }, 60_000))
                                        .then((v) => setRuntime(sessionId, v as SessionRuntimeView))
                                        .catch(() => showToast(isZh ? '切换失败' : 'Failed to switch'));
                                    }}
                                    searchable={false}
                                    renderTrigger={(selected, handleOpen) => (
                                      <button
                                        type="button"
                                        onClick={handleOpen}
                                        className="rounded-full border border-line/60 bg-bg-panel px-2.5 py-0.5 text-[11.5px] font-medium text-ink-soft transition active:scale-95"
                                      >
                                        <span className="font-mono">{selected?.label ?? runtime.modes.current}</span>
                                      </button>
                                    )}
                                  />
                                </div>
                              );
                            })()}

                            {/* 计划模式：引擎无 Plan 轴时整行隐藏（与桌面 Composer
                                的 planSupported 同表门控；dsh 按 preset 分档，
                                minimal 不支持）。 */}
                            {planCapable && (
                            <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px]">
                              <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                <ClipboardList size={14} className={isPlan ? 'text-accent' : 'text-ink-soft'} />
                              </span>
                              <span className="min-w-0 flex-1 text-ink">{t('planMode')}</span>
                              <button
                                onClick={() => {
                                  haptics.impact('light');
                                  togglePlanMode(!isPlan);
                                  setShowMore(false);
                                }}
                                className="rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition active:scale-95"
                                style={{
                                  borderColor: isPlan ? 'transparent' : 'color-mix(in srgb, var(--line) 60%, transparent)',
                                  background: isPlan ? 'var(--accent)' : 'var(--bg-panel)',
                                  color: isPlan ? '#fff' : 'var(--ink-faint)',
                                }}
                              >
                                {isPlan ? (isZh ? '已开启' : 'ON') : (isZh ? '已关闭' : 'OFF')}
                              </button>
                            </div>
                            )}

                            {/* 目标模式：引擎不支持原生 Goal 时整行隐藏（支持则保留，同桌面 Composer）。 */}
                            {goalCapable && (
                              <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px]">
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                  <Target size={14} className={goalMode ? 'text-accent' : 'text-ink-soft'} />
                                </span>
                                <span className="min-w-0 flex-1 text-ink">{t('goalMode')}</span>
                                <button
                                  onClick={() => {
                                    haptics.impact('light');
                                    toggleGoalMode(!goalMode);
                                    if (goalCapable) setShowMore(false);
                                  }}
                                  className="rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition active:scale-95"
                                  style={{
                                    borderColor: goalMode ? 'transparent' : 'color-mix(in srgb, var(--line) 60%, transparent)',
                                    background: goalMode ? 'var(--accent)' : 'var(--bg-panel)',
                                    color: goalMode ? '#fff' : 'var(--ink-faint)',
                                  }}
                                >
                                  {goalMode ? (isZh ? '已开启' : 'ON') : (isZh ? '已关闭' : 'OFF')}
                                </button>
                              </div>

                            )}

                            {/* 塔模式：引擎无原生塔面时整行隐藏（走 `capabilities.tower`
                                投影，与桌面 Composer 的 TowerToggle 同表门控）。
                                **开关放这里而不是行条里** —— 行条只在塔**已开启**时渲染
                                （@shared/towerRail 的可见性判定），开塔入口必须另有一处
                                常驻可达面；二次确认与确认文案都在组件内。 */}
                            <TowerSwitch capable={towerCapable} active={towerActive} onSetTower={setTowerMode} />
                          </>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
              {/* 框里的内容超出三行（大于等于四行）时，加号右侧默认显示放大按钮 */}
              {isOverThreeLines && (
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    openExpandedInput();
                  }}
                  aria-label={t('expandInput')}
                  title={t('expandInput')}
                  className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition active:bg-bg-hover active:text-ink active:scale-90"
                >
                  <Maximize2 size={13.5} />
                </button>
              )}
              {/* 核心知情交互：Plan 激活时动态浮出金色图标按钮，提供即时状态感知与点击弹出 Tip 退出能力。
                  pointerdown 必须 preventDefault：真机按下这一钮会先把输入框失焦 → 软键盘当场收起，
                  正在写的计划被拦腰打断（同 ModelVisibilitySheet 清空钮的触屏口径）。 */}
              {isPlan && (
                <button
                  ref={planBtnRef}
                  type="button"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => {
                    haptics.impact('light');
                    setShowPlanTip((v) => !v);
                  }}
                  aria-label={t('planMode')}
                  className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
                  style={{
                    color: 'var(--accent)',
                  }}
                >
                  <ClipboardList size={14.5} />
                </button>
              )}
              {/* Goal 模式同款：激活时浮出金色 Target 图标，点击弹 Tip 浮层可退出（与 Plan 互斥不会同现）；
                  pointerdown 防失焦同 Plan（保键盘不收起）。 */}
              {goalMode && (
                <button
                  ref={goalBtnRef}
                  type="button"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => {
                    haptics.impact('light');
                    setShowGoalTip((v) => !v);
                  }}
                  aria-label={t('goalMode')}
                  className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
                  style={{
                    color: 'var(--accent)',
                  }}
                >
                  <Target size={14.5} />
                </button>
              )}
            </div>
            {/* 弹性空位：把模型/思考深度/上下文/语音/发送推到右侧 */}
            <div className="min-w-0 flex-1" />
            {/* 右侧控制组：思考深度、上下文、语音、发送按钮严格等距对齐 */}
            <div className="flex min-w-0 shrink items-center gap-1.5">
              {runtime && (
                <>
                  {/* busy 显式传 turnBusy（与同排 ContextRing 同源），执行中切模型给
                      「生效说明」而非中性「操作成功」（桌面 SettingEffectToast 同款）。 */}
                  <ModelEffortPicker sessionId={sessionId} runtime={runtime} engine={session.engine} onToast={showToast} busy={turnBusy} />
                  <ContextRing sessionId={sessionId} runtime={runtime} busy={turnBusy} />
                </>
              )}
            {/* 语音输入按钮：点按开始，再点结束；录音中按钮变红底白方块并带有声波雷达光晕 */}
            {settings?.stt?.enabled && (
              <button
                type="button"
                onClick={toggleVoiceInput}
                aria-label={sttActive ? t('voiceTapToStop') : t('sttTitle')}
                aria-pressed={sttActive}
                className={`relative flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90 ${
                  sttActive ? 'voice-recording-active text-white' : 'text-ink-soft'
                }`}
                style={{
                  background: sttActive ? 'var(--err)' : 'transparent',
                  boxShadow: sttActive ? '0 0 14px rgba(220, 38, 38, 0.35)' : 'none',
                }}
              >
                {sttActive ? <Square size={12} fill="currentColor" /> : <Mic size={15} />}
              </button>
            )}
            {/* 单按钮随状态变形（桌面 Composer 同款状态机 + 移动端优雅动效）：
                1. 在途+有输入 = 时钟（入队，accent 圆钮）；
                2. 在途+空输入+回合在跑 = 停止（bg-ink 深色圆钮 + 反色方块）；
                3. 在途+空输入+无回合可停 = 正在处理（accent 圆钮 + 白色 BrandSpinner）；
                4. 启动中+空输入 = 预热呼吸待命态（通透底 + 半透明金色发送箭头 + 柔和呼吸光圈，呼应「发送后自动投递」）；
                5. 普通空闲 = 发送（accent 圆钮 + ↑，空输入 30% 透明待命） */}
            {sending || enqueuing ? (
              <button
                disabled
                aria-label={enqueuing ? '排队中' : '发送中'}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150"
                style={{ background: 'var(--accent)', opacity: 0.9 }}
              >
                <BrandSpinner size={15} color="#fff" />
              </button>
            ) : inFlight ? (
              hasDraft ? (
                // 翻面彩蛋：同一 DOM 节点只换内容/样式/aria（卸载重挂会丢触屏
                // 手势目标，见 onActionTouchStart 上方注释）。停止面停止钮禁用；
                // 时钟面仅受 tailLoaded 门禁（禁用态不派发触屏事件，翻面手势
                // 首屏加载期自然不可用，属预期）。
                <button
                  ref={actionBtnRef}
                  onClick={onActionClick}
                  onTouchStart={onActionTouchStart}
                  onTouchMove={onActionTouchMove}
                  onTouchEnd={onActionTouchEnd}
                  onTouchCancel={onActionTouchEnd}
                  onContextMenu={onActionContextMenu}
                  onAnimationEnd={() => setFlipBack(false)}
                  disabled={stopFlipped ? stopping : !tailLoaded}
                  aria-label={stopFlipped ? (stopping ? t('stopping') : t('stopTurn')) : queueBusy ? t('queue') : t('send')}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90 disabled:opacity-30 disabled:pointer-events-none ${
                    stopFlipped ? 'composer-flip-in' : flipBack ? 'composer-flip-back' : ''
                  }`}
                  style={
                    stopFlipped
                      ? { background: 'var(--ink)', color: 'var(--bg)', opacity: stopping ? 0.8 : 1 }
                      : { background: 'var(--accent)', color: '#fff', opacity: !tailLoaded ? 0.3 : 1 }
                  }
                >
                  {stopFlipped ? (
                    stopping ? (
                      <BrandSpinner size={14} color="currentColor" />
                    ) : (
                      <Ic name="stop" size={13} />
                    )
                  ) : (
                    <Ic name={queueBusy ? 'clock' : 'send'} size={15} />
                  )}
                </button>
              ) : (turnBusy && session && (session.status === 'running' || session.status === 'awaiting')) ? (
                <button
                  onClick={() => void stopTurn()}
                  disabled={stopping}
                  aria-label="停止"
                  className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90"
                  style={{ background: 'var(--ink)', color: 'var(--bg)', opacity: stopping ? 0.8 : 1 }}
                >
                  {stopping ? <BrandSpinner size={14} color="currentColor" /> : <Ic name="stop" size={13} />}
                </button>
              ) : (
                <button disabled aria-label="正在处理" className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150" style={{ background: 'var(--accent)' }}>
                  <BrandSpinner size={14} color="#fff" />
                </button>
              )
            ) : isStarting && (!input.trim() && !sttActive && images.length === 0 && fileChips.length === 0) ? (
              <button
                disabled
                aria-label={isZh ? '引擎启动中…（可直接输入发送）' : 'Starting… (auto deliver)'}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150"
                style={{ background: 'var(--accent)' }}
              >
                <BrandSpinner size={14} color="#fff" />
              </button>
            ) : (
              <button
                onClick={() => void send()}
                disabled={!tailLoaded || (!input.trim() && !sttActive && images.length === 0 && fileChips.length === 0)}
                aria-label={goalMode ? t('goalMode') : '发送'}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150 active:scale-90 disabled:opacity-30 disabled:pointer-events-none"
                style={{
                  background: 'var(--accent)',
                  opacity: (!tailLoaded || (!input.trim() && !sttActive && images.length === 0 && fileChips.length === 0)) ? 0.3 : 1,
                }}
              >
                {/* 目标模式：发送钮变形为 Target（同桌面 Composer 发送钮语义）；
                    Target 是三层同心圆，保持描边不靠 fill。 */}
                {goalMode ? (
                  <Target size={15} />
                ) : (
                  <Ic name="send" size={15} />
                )}
              </button>
            )}
            </div>
          </div>
        </div>
        {/* 输入框下方细小延迟与连接状态指示 */}
        <div className="mt-1 flex items-center justify-center gap-1.5">
          <DeviceOverloadIndicator compact />
          <ConnIndicator compact />
        </div>
      </div>
      )}

      {effectiveArchivedView && (
        <div className="shrink-0 px-3.5 pb-2 pt-1">
          <div
            className="rounded-sheet px-3 py-2 text-[11.5px] leading-5"
            style={{ background: 'var(--bg-panel)', border: '1px solid var(--line)', color: 'var(--ink-faint)' }}
          >
            {t('archivedReadOnly')}
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <button
              onClick={() => void handleArchivedRestore()}
              disabled={archivedBusy}
              className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium text-white transition active:scale-[0.98] disabled:opacity-50"
              style={{ background: 'var(--accent)' }}
            >
              <ArchiveRestore size={14} />
              {t('archivedRestore')}
            </button>
            <button
              onClick={() => setConfirmArchivedDelete(true)}
              disabled={archivedBusy}
              className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-50"
              style={{ background: 'var(--bg-hover)', color: 'var(--err)' }}
            >
              <Trash2 size={14} />
              {t('archivedDelete')}
            </button>
          </div>
        </div>
      )}

      {/* 输入法避让垫高：iOS Safari 等不收缩布局视口的平台，按 visualViewport
          遮挡高度把输入区整体抬到键盘上方；Android resizes-content 下恒 0，零补偿。
          必须放在输入区之后（根 flex 列尾），由消息区 flex-1 min-h-0 让出高度。 */}
      <KeyboardInsetSpacer />
      {/* 隐藏的相册选择入口：type=file accept=image/* 在手机浏览器/PWA 上
          直接唤起系统相册/照片选择器 */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        style={{
          position: 'fixed',
          top: '-9999px',
          left: '-9999px',
          opacity: 0,
          width: '1px',
          height: '1px',
          pointerEvents: 'none',
        }}
        onChange={(e) => {
          addImageFiles(e.target.files, images, setImages, showToast, { limit: imageLimit });
          e.target.value = ''; // 允许连续选择同一张
        }}
      />

      {/* Plan 模式状态 Tip 浮层：纯净无硬线卡片，说明当前处于计划模式并提供退出按钮 */}
      {planTipMenu.mounted && (
        <div
          className={`fixed inset-0 z-30 ${planTipMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
          style={planTipMenu.leaving ? { pointerEvents: 'none' } : undefined}
          onClick={() => setShowPlanTip(false)}
        >
          <div
            ref={planPopupRef}
            style={{ background: 'var(--bg)', transformOrigin: 'bottom left', pointerEvents: planTipMenu.leaving ? 'none' : undefined }}
            className={`rounded-2xl px-3.5 py-2.5 shadow-2xl border border-white/10 ${planTipMenu.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <div
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                >
                  <ClipboardList size={13} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[12.5px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
                    {t('planModeTipTitle')}
                  </div>
                  <div className="truncate text-[11px] leading-tight mt-0.5" style={{ color: 'var(--ink-soft)' }}>
                    {t('planModeTipDesc')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  setShowPlanTip(false);
                  togglePlanMode(false);
                }}
                className="flex shrink-0 items-center rounded-full px-2.5 py-1 text-[11.5px] font-medium transition active:scale-95 shadow-xs"
                style={{
                  background: 'var(--bg-active)',
                  color: 'var(--ink)',
                }}
              >
                {t('exitPlanModeShort')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Goal 模式状态 Tip 浮层：与 Plan 同款纯净卡片，说明当前处于目标模式并提供退出按钮 */}
      {goalTipMenu.mounted && (
        <div
          className={`fixed inset-0 z-30 ${goalTipMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
          style={goalTipMenu.leaving ? { pointerEvents: 'none' } : undefined}
          onClick={() => setShowGoalTip(false)}
        >
          <div
            ref={goalPopupRef}
            style={{ background: 'var(--bg)', transformOrigin: 'bottom left', pointerEvents: goalTipMenu.leaving ? 'none' : undefined }}
            className={`rounded-2xl px-3.5 py-2.5 shadow-2xl border border-white/10 ${goalTipMenu.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <div
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                >
                  <Target size={13} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[12.5px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
                    {t('goalModeTipTitle')}
                  </div>
                  <div className="truncate text-[11px] leading-tight mt-0.5" style={{ color: 'var(--ink-soft)' }}>
                    {t('goalModeTipDesc')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  setShowGoalTip(false);
                  setGoalMode(false);
                }}
                className="flex shrink-0 items-center rounded-full px-2.5 py-1 text-[11.5px] font-medium transition active:scale-95 shadow-xs"
                style={{
                  background: 'var(--bg-active)',
                  color: 'var(--ink)',
                }}
              >
                {t('exitPlanModeShort')}
              </button>
            </div>
          </div>
        </div>
      )}

        {/* 标题操作菜单：点击标题后在标题下方弹出；完全无缝无硬线，列表行点击微缩放 */}
        {titleMenu.mounted && (
          <div
            className={`fixed inset-0 z-30 ${titleMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
            style={titleMenu.leaving ? { pointerEvents: 'none' } : undefined}
            onClick={() => setShowTitleMenu(false)}
          >
            <div
              style={{ ...titleMenuStyle(), background: 'var(--bg)', transformOrigin: 'top left', pointerEvents: titleMenu.leaving ? 'none' : undefined }}
              className={`w-64 rounded-sheet p-2.5 shadow-2xl border border-white/10 ${titleMenu.leaving ? 'pop-out' : 'pop-in'}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="space-y-0.5">
                {!effectiveArchivedView ? (
                  <>
                    {/* 组 1：基础配置与工作区 */}
                    <button
                      onClick={() => {
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        setRenameDraft(session?.title ?? '');
                        setShowRename(true);
                        setTimeout(() => renameInputRef.current?.select(), 60);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">✏️</span>
                      <span>{t('rename')}</span>
                    </button>
                    {session?.chatMode === 'work' && (
                      <button
                        onClick={() => {
                          haptics.impact('light');
                          void openWorkspaceSheet();
                        }}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                      >
                        <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">🗂</span>
                        <span>工作区与目录</span>
                      </button>
                    )}
                    {session?.chatMode === 'work' && (
                      <button
                        onClick={() => {
                          haptics.impact('light');
                          void openFilesSheet();
                        }}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                      >
                        <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">📄</span>
                        <span>文件与变更</span>
                      </button>
                    )}
                    {session?.chatMode === 'work' && (
                      <button
                        onClick={() => {
                          haptics.impact('light');
                          setShowTitleMenu(false);
                          setShowTerm(true);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                      >
                        <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">🖥</span>
                        <span>终端</span>
                      </button>
                    )}
                    {/* 画面观测入口（能力投影开启时；acting 驱动的行条之外的手动入口） */}
                    {liveCapable && (
                      <button
                        onClick={() => {
                          haptics.impact('light');
                          setShowTitleMenu(false);
                          setShowLive(true);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                      >
                        <span className="flex w-5 shrink-0 items-center justify-center">
                          <MonitorSmartphone size={14} />
                        </span>
                        <span>{t('liveMenuEntry')}</span>
                      </button>
                    )}

                    {/* 分隔线 */}
                    <div className="my-1 mx-1 border-t border-line/40" />

                    {/* 组 2：状态、分支与归档 */}
                    <button
                      onClick={() => {
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        void pinSession(sessionId, !session?.pinned);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">
                        {session?.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                      </span>
                      <span>{session?.pinned ? t('unpin') : t('pin')}</span>
                    </button>
                    <button
                      onClick={() => {
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        void lockSession(sessionId, !session?.locked);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">
                        {session?.locked ? <LockOpen size={14} /> : <Lock size={14} />}
                      </span>
                      <span>{session?.locked ? t('unlock') : t('lock')}</span>
                    </button>
                    <button
                      onClick={() => {
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        openSidechat();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">🌿</span>
                      <span>{t('sidechatTitle')}</span>
                    </button>
                    <button
                      onClick={() => {
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        void forkChat();
                      }}
                      disabled={forking}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">
                        {forking ? <BrandSpinner size={14} color="var(--accent)" /> : <GitFork size={14} />}
                      </span>
                      <span>{t('forkChat')}</span>
                    </button>
                    <button
                      onClick={() => {
                        if (session?.locked) {
                          showToast(t('archiveLockedToast'));
                          return;
                        }
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        void archiveSession(sessionId).then(() => {
                          window.location.hash = '#/';
                        });
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">🗃️</span>
                      <span>{t('archive')}</span>
                    </button>

                    {/* 分隔线 */}
                    <div className="my-1 mx-1 border-t border-line/40" />

                    {/* 组 3：定时任务 */}
                    <button
                      onClick={() => {
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        setCronInitialCreate(true);
                        setShowCron(true);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">➕</span>
                      <span>新建定时任务</span>
                    </button>
                    <button
                      onClick={() => {
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        setCronInitialCreate(false);
                        setShowCron(true);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">⏰</span>
                      <span>查看定时任务</span>
                    </button>

                    {/* 分隔线 */}
                    <div className="my-1 mx-1 border-t border-line/40" />
                  </>
                ) : (
                  <>
                    {/* 已归档会话可用只读菜单项 */}
                    <button
                      onClick={() => {
                        haptics.impact('light');
                        setShowTitleMenu(false);
                        setCronInitialCreate(false);
                        setShowCron(true);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">⏰</span>
                      <span>查看定时任务</span>
                    </button>
                    {/* 分隔线 */}
                    <div className="my-1 mx-1 border-t border-line/40" />
                  </>
                )}

                {/* 组 4：数据导出与用量 */}
                <button
                  onClick={() => {
                    haptics.impact('light');
                    setShowTitleMenu(false);
                    setShowExport(true);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                >
                  <span className="flex w-5 shrink-0 items-center justify-center text-[14px] text-accent">
                    <FileDown size={15} />
                  </span>
                  <span className="font-medium text-ink">{t('exportChat')}</span>
                </button>
                <button
                  onClick={() => {
                    haptics.impact('light');
                    setShowTitleMenu(false);
                    setShowUsageSheet(true);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                >
                  <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">📊</span>
                  <span>用量统计</span>
                </button>
              </div>
            </div>
          </div>
        )}

      {/* 重命名编辑弹层：编辑类弹窗不做点击外部关闭（防误触丢输入），只走取消/确定 */}
      <Sheet open={showRename} onClose={() => setShowRename(false)} dismissable={false}>
        <div className="text-[13px] font-medium">重命名对话</div>
        <input
          ref={renameInputRef}
          value={renameDraft}
          onChange={(e) => setRenameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !renaming && renameDraft.trim()) void submitRename();
          }}
          maxLength={80}
          autoFocus
          className="mt-3 w-full rounded-xl px-3.5 py-2.5 text-[13px] outline-none"
          style={{ border: '1px solid color-mix(in srgb, var(--line) 70%, transparent)', background: 'var(--bg-input)', color: 'var(--ink)' }}
        />
        <p className="mt-1.5 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
          最长 80 字；桌面端会话列表同步更新。
        </p>
        <div className="mt-3 flex justify-end gap-2">
          <button
            onClick={() => setShowRename(false)}
            className="rounded-full px-3.5 py-1.5 text-[12px]"
            style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
          >
            取消
          </button>
          <button
            onClick={() => void submitRename()}
            disabled={renaming || !renameDraft.trim()}
            className="flex h-[30px] items-center gap-1.5 rounded-full px-4 py-1.5 text-[12px]"
            style={{
              background: 'var(--accent)',
              color: '#fff',
              opacity: renaming || !renameDraft.trim() ? 0.4 : 1,
            }}
          >
            {renaming ? (
              <>
                <BrandSpinner size={12} color="#fff" /> 保存中…
              </>
            ) : (
              '确定'
            )}
          </button>
        </div>
      </Sheet>

      {/* 引擎选择弹层：锚定引擎图标上方弹出（左缘与图标左缘对齐，不盖住图标）；
          离场播 pop-out 后卸载（useEnterLeave 防硬切） */}
      <ExpandedInputSheet
        open={showExpandedInput}
        value={input}
        onChange={setInput}
        sending={sending}
        tailLoaded={tailLoaded}
        onClose={() => setShowExpandedInput(false)}
        onSend={() => {
          if (!tailLoaded) return;
          setShowExpandedInput(false);
          void send();
        }}
        hasImages={images.length > 0}
        hasFiles={fileChips.length > 0}
        images={images}
        onOpenImage={setPreviewIndex}
        onRemoveImage={removeDraftImage}
        onPasteImages={(files) => addImageFiles(files, images, setImages, showToast, { limit: imageLimit })}
        sttAvailable={Boolean(settings?.stt?.enabled)}
        sttActive={sttActive}
        sttReady={sttReady}
        sttVolume={sttVolume}
        sttLiveText={sttLiveText}
        onToggleVoice={toggleVoiceInput}
        onStopVoice={stopVoiceInput}
        textareaRef={setExpandedTextareaEl}
        onRecordSelection={trackCaret}
        onPickImages={() => triggerImagePicker(fileInputRef.current)}
      />
      {engineMenu.mounted && (
        <div
          className={`fixed inset-0 z-30 ${engineMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
          style={engineMenu.leaving ? { pointerEvents: 'none' } : undefined}
          onClick={() => setShowEnginePicker(false)}
        >
          <div
            ref={enginePopupRef}
            style={{ background: 'var(--bg)', transformOrigin: 'bottom left', pointerEvents: engineMenu.leaving ? 'none' : undefined }}
            className={`rounded-sheet p-4 shadow-2xl border border-white/10 ${engineMenu.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[13px] font-medium text-ink">{isZh ? '切换引擎（将 fork 新会话）' : 'Switch Engine (forks new session)'}</div>
            <p className="mt-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              {isZh ? '当前对话上下文完整保留在新分支中；原会话不受影响。' : 'Current context is carried over to the new branch; original session remains unchanged.'}
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2">
              {engines.filter((e) => e.available).map((e) => {
                const isCurrent = e.id === session.engine;
                // dsh 是唯一有「模式」的引擎：切过去时必须一并定下 agent preset
                // （引擎侧会话跑过首回合即锁死，事后改不了）。故它不渲染成单个按钮，
                // 而是展开为「标题 + 每个模式一个按钮」—— 与桌面 EngineBadge 的
                // dsh 模式子项同构。
                if (e.id === 'dsh' && dshPresets.length > 0) {
                  return (
                    <div key={e.id} className="col-span-2 mt-1">
                      <div className="mb-1.5 flex items-center gap-2 px-1 text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
                        <EngineIcon engine="dsh" size={12} />
                        {e.label}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        {dshPresets.map((p) => (
                          <button
                            key={p.id}
                            disabled={forkingEngine !== null || engineSwitchPlanning !== null}
                            onClick={() => void requestEngineSwitch('dsh', p.id)}
                            className="flex items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] text-ink transition active:scale-[0.98] active:bg-bg-hover"
                            style={{
                              border: isCurrent && p.isDefault
                                ? '1px solid color-mix(in srgb, var(--accent) 55%, transparent)'
                                : '1px solid color-mix(in srgb, var(--line) 60%, transparent)',
                              background: isCurrent && p.isDefault ? 'color-mix(in srgb, var(--accent) 8%, transparent)' : undefined,
                            }}
                          >
                            <span className="min-w-0 flex-1 truncate">{dshPresetLabel(p, locale)}</span>
                            {(forkingEngine === 'dsh' || engineSwitchPlanning === 'dsh') && <BrandSpinner size={12} color="var(--accent)" />}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                }
                return (
                  <button
                    key={e.id}
                    disabled={forkingEngine !== null || engineSwitchPlanning !== null}
                    onClick={() => void requestEngineSwitch(e.id)}
                    className="flex items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] text-ink transition active:scale-[0.98] active:bg-bg-hover"
                    style={{
                      border: isCurrent
                        ? '1px solid color-mix(in srgb, var(--accent) 55%, transparent)'
                        : '1px solid color-mix(in srgb, var(--line) 60%, transparent)',
                      background: isCurrent
                        ? 'color-mix(in srgb, var(--accent) 8%, transparent)'
                        : undefined,
                    }}
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                      <EngineIcon engine={e.id} size={14} />
                    </span>
                    <span className="min-w-0 flex-1 truncate">{e.label}</span>
                    {(forkingEngine === e.id || engineSwitchPlanning === e.id) && <BrandSpinner size={12} color="var(--accent)" />}
                  </button>
                );
              })}
            </div>
            {(forkingEngine || engineSwitchPlanning) && (
              <p className="mt-2 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                {isZh ? '正在复制上下文并启动新引擎，可能需要几十秒…' : 'Copying context and launching new engine, may take tens of seconds…'}
              </p>
            )}
          </div>
        </div>
      )}
      {/* 审批/提问应答卡：引擎阻塞等待中自动弹出（seen 去重防反复），关掉后可从
          流内 Waiting 行/提问记录卡重开。guard=有挂起卡才渲染 —— 应答成功经
          approval.resolved 推送移除后自动收起；多卡排队时逐张续显。
          key=requestId：换卡即重挂，清掉上一张的作答态。 */}
      <Sheet
        open={showApproval && !!currentApproval}
        onClose={() => setShowApproval(false)}
        dock={Boolean(currentApproval && isPlanReviewSurface(currentApproval))}
        cardClassName={currentApproval && isPlanReviewSurface(currentApproval) ? 'h-[85vh] max-h-[88vh] flex flex-col p-0' : ''}
      >
        {currentApproval && (
          <ApprovalCard
            key={currentApproval.requestId}
            card={currentApproval}
            dock={isPlanReviewSurface(currentApproval)}
            onOpenFile={canOpenFileRef}
            // ▼ 收起：只关弹层、**不答复引擎**（引擎保持等待，可从流内 Waiting 行重开）。
            onSnooze={() => setShowApproval(false)}
            // ✕ 取消：**真发应答**（提问卡专属，组件内按 `card.isQuestion` 自守）——
            // 与桌面提问卡 ✕「关闭（取消该提问）」同义，引擎收到「用户取消」。
            onClose={() => void respondApproval(null)}
            onDone={() => {
              /* 应答成功：等 resolved 推送移除本卡（自动收起或切下一张）。 */
            }}
          />
        )}
      </Sheet>
      {/* 工作区浏览与文件编辑：文件树/文件预览（可编辑）/变更清单/diff（不提供变更接受/回退） */}
      {wsMeta && (
        <WorkspaceFilesSheet
          open={showFiles}
          sessionId={sessionId}
          meta={wsMeta}
          initialTab={filesInitialTab}
          refreshKey={workspaceRefreshKey}
          onClose={() => setShowFiles(false)}
          onAddToDraft={appendDraftSnippet}
          onAddFileRef={addDraftFileRef}
          openFile={fileRefOpen}
        />
      )}
      {/* 选区/批注魔法贴快照查看抽屉（代码/终端行号快照 + 批注结构化块） */}
      <SelectionViewSheet open={selView !== null} onClose={() => setSelView(null)} sessionId={sessionId} target={selView} />
      {/* 会话工作区调整（增删目录/切换工作目录；桌面负责引擎热重启）—— open 驱动进离场动画 */}
      {wsMeta && (
        <WorkspaceSheet
          open={showWs}
          meta={wsMeta}
          onClose={() => setShowWs(false)}
          onChanged={(m) => {
            setWsMeta(m);
            void refreshSessions();
          }}
        />
      )}
      {/* 会话累计用量与费用详情抽屉 */}
      <SessionUsageSheet
        open={showUsageSheet}
        onClose={() => setShowUsageSheet(false)}
        sessionId={sessionId}
        messages={messages}
        // 归档会话不在 `sessions` 里（只存在于 `archivedSessions`）——
        // 判据来源必须用本页已按 archivedView 解析好的 `session`。
        sessionCreatedAt={session?.createdAt}
      />
      {/* 对话导出抽屉 */}
      <ExportSheet
        open={showExport}
        onClose={() => setShowExport(false)}
        sessionId={sessionId}
        sessionTitle={session?.title}
        sessionCwd={session?.cwd}
      />
      {/* 远程终端全屏覆盖层（work 会话；关层即 dispose 远程 PTY）；xterm chunk 首次打开时按需加载 */}
      {termOverlay.mounted && session && (
        <Suspense fallback={null}>
          <TerminalOverlay
            sessionId={session.id}
            cwd={session.cwd}
            leaving={termOverlay.leaving}
            onClose={() => setShowTerm(false)}
          />
        </Suspense>
      )}
      {/* 实时画面观测覆盖层（browser/computer 远程推流；关层即 unsubscribe 停桌面推流） */}
      {liveOverlay.mounted && (
        <LiveScreenOverlay
          sessionId={sessionId}
          messages={messages}
          leaving={liveOverlay.leaving}
          onClose={() => setShowLive(false)}
        />
      )}
      {/* 分支对话全屏覆盖层（进出场状态机内置，离场播完才回调 onClose 卸载）；
          乐观挂载：visible 即挂层，branch 未回前层内 loading / 失败错误卡 + 重试 */}
      {sidechatVisible && (
        <SideChatOverlay
          branch={sidechat}
          opening={sidechatOpening}
          onRetry={() => void runSidechatOpen()}
          onClose={closeSidechat}
          onToast={showToast}
        />
      )}
      {/* 回退到某提问确认抽屉 */}
      <UndoSheet
        open={!!undoTarget}
        promptText={undoTarget?.text}
        preview={undoPreview}
        onConfirm={handleConfirmUndo}
        onClose={() => {
          if (!undoing) {
            setUndoTarget(null);
            setUndoPreview(undefined);
          }
        }}
      />
      {/* 定时任务弹层：查看/配置本对话绑定任务 */}
        {/* 发起赛马弹层 */}
        <RaceFireSheet
          open={raceFireOpen}
          onClose={() => setRaceFireOpen(false)}
          sessionId={sessionId}
          messages={msgWindow.items}
          historyIncomplete={hasOlderMessages(msgWindow)}
        />

      <CronSheet
        open={showCron}
        onClose={() => setShowCron(false)}
        sessionId={sessionId}
        initialCreate={cronInitialCreate}
      />
      {/* worktree 合流抽屉：顶栏徽标 / rails 行条入口；finalize 成功后重拉消息看系统公告 */}
      <WorktreeMergeSheet
        open={mergeOpen}
        sessionId={sessionId}
        busy={turnBusy}
        onClose={() => setMergeOpen(false)}
        onChanged={() => refreshMergePrecheck(sessionId)}
        onFinalized={() => {
          useRemoteStore.getState().invalidateMessages(sessionId);
          refreshMergePrecheck(sessionId);
        }}
      />
      <ConfirmDialog
        open={confirmArchivedDelete}
        title={t('archivedDeleteConfirmTitle')}
        message={t('archivedDeleteConfirmMessage')}
        confirmLabel={t('archivedDelete')}
        danger
        busy={archivedBusy}
        onConfirm={() => void handleArchivedDelete()}
        onClose={() => {
          if (!archivedBusy) setConfirmArchivedDelete(false);
        }}
      />
      {/* 切引擎预检判超载（tier='over'）：全量种子装不下目标窗口，**不静默裁剪** ——
          摆出实测 tokens / 目标窗口 / 占比，由用户在「取消 / 正文全留」里显式选。
          「正文全留」是**唯一**的有损档 —— 2026-09-27 用户口径（各位置一律能无损则
          无损、不够则最大可能保留信息）下，「仅带最近 N 轮」已删除；窗口未知时
          （该档预算的分母就是窗口）连它也不给，只剩「取消」并说明真实出路。
          本框刻意**不给确认键**（不传 confirmLabel/onConfirm）：不存在「仍然全量切」
          这条路 —— 全量种子已超窗，切过去的第一条请求必被拒；摆一个注定失败的按钮
          只会让人以为还有无损出路。
          文案里**不写**「先压缩再试」：种子由 IR 历史全量重建，压缩不改交接量。 */}
      <ConfirmDialog
        open={engineSwitchOverOpen}
        title={t('engineSwitchOverTitle')}
        message={[
          t('engineSwitchOverBody', {
            chars: engineSwitchOver ? groupDigits(engineSwitchOver.plan.estTokens) : '',
            window: engineSwitchOver?.plan.window ? groupDigits(engineSwitchOver.plan.window) : '—',
            pct: engineSwitchOver?.plan.ratio != null ? `${Math.round(engineSwitchOver.plan.ratio * 100)}%` : '—',
          }),
          keepProseFitDetail(t, engineSwitchOver?.plan ?? null),
          // 窗口未知 ⇒ 「正文全留」档按契约不给（预算分母是窗口）。**必须说明原因**：
          // 此前它是静默消失的，用户看到的是「说好的那一档呢」（本轮报障之一）。
          engineSwitchOver?.plan.keepProseFit
            ? ''
            : engineSwitchOver?.plan.window == null
              ? t('engineSwitchOverKeepProseNoWindow')
              : '',
        ]
          .filter(Boolean)
          .join('\n\n')}
        {...(engineSwitchOver?.plan.keepProseFit
          ? {
              // kept=0 是会真实出现的（地板本身超预算）→ 换一句读得通的文案（与桌面同键）。
              secondaryLabel:
                engineSwitchOver.plan.keepProseFit.keptToolOutputs > 0
                  ? t('engineSwitchOverKeepProse', { kept: String(engineSwitchOver.plan.keepProseFit.keptToolOutputs) })
                  : t('engineSwitchOverKeepProseNone'),
              onSecondary: () => {
                const target = engineSwitchOver?.engineId;
                const preset = engineSwitchOver?.agentPreset;
                setEngineSwitchOverOpen(false);
                // 切点不传：由主进程按预检同一个函数算（传了就是第二份口径）。
                if (target) void forkToEngine(target, { mode: 'keep-prose' }, undefined, preset);
              },
            }
          : {})}
        onClose={() => setEngineSwitchOverOpen(false)}
      />
    </div>
  );
}

/** 长文放大框挂载时落点：有继承光标就跟随（clamp 到文本范围），没有则落到末尾——
 *  程序化聚焦会让浏览器把光标停在开头，绝不沿用这个默认值。 */
function applyExpandCaret(el: HTMLTextAreaElement, hint: CaretHint | null): void {
  const max = el.value.length;
  if (document.activeElement !== el) {
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* 老内核不支持 preventScroll 时忽略：聚焦仍由 autoFocus 兜底 */
    }
  }
  const start = hint ? Math.min(Math.max(hint.start, 0), max) : max;
  const end = hint ? Math.min(Math.max(hint.end, start), max) : max;
  try {
    el.setSelectionRange(start, end);
  } catch {
    /* 元素不可选中（极端内核）时静默忽略，禁止因此中断弹层挂载 */
  }
}

function ExpandedInputSheet({
  open,
  value,
  onChange,
  sending,
  onClose,
  tailLoaded = true,
  onSend,
  hasImages,
  hasFiles,
  images = [],
  onOpenImage,
  onRemoveImage,
  onPasteImages,
  sttAvailable,
  sttActive,
  sttReady,
  sttVolume,
  sttLiveText,
  onToggleVoice,
  onStopVoice,
  textareaRef,
  onRecordSelection,
  onPickImages,
}: {
  open: boolean;
  value: string;
  onChange: (value: string) => void;
  sending: boolean;
  onClose: () => void;
  tailLoaded?: boolean;
  onSend: () => void;
  hasImages: boolean;
  hasFiles?: boolean;
  /** 图片草稿（长文抽屉内就地呈现缩略图行；与主输入卡同一份 state）。 */
  images?: LocalImage[];
  /** 点缩略图 → 打开灯箱（索引即该行序号，多图可左右切换）。 */
  onOpenImage?: (index: number) => void;
  /** 移除单张草稿（撤销 blob URL 与出列由调用方统一处理）。 */
  onRemoveImage?: (previewUrl: string) => void;
  onPasteImages?: (files: File[]) => void;
  sttAvailable?: boolean;
  sttActive?: boolean;
  sttReady?: boolean;
  sttVolume?: number;
  sttLiveText?: string;
  onToggleVoice?: () => void;
  onStopVoice?: () => void;
  textareaRef?: React.Ref<HTMLTextAreaElement>;
  onRecordSelection?: (el: HTMLTextAreaElement) => void;
  onPickImages?: () => void;
}): JSX.Element {
  const t = useT();
  const canSend = Boolean(tailLoaded && (value.trim() || sttActive || hasImages || hasFiles));
  return (
    <Sheet open={open} onClose={onClose} dock fullHeight dismissable={false} cardClassName="h-[100dvh] flex flex-col">
      <div className="flex h-full min-h-0 flex-1 flex-col px-4 pb-4 pt-3.5">
        {/* 顶部标题栏 */}
        <div className="mb-2.5 flex shrink-0 items-center justify-between select-none">
          <span className="text-[15px] font-semibold text-[var(--ink)]">{t('longInputTitle')}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('collapse')}
            className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-faint)] transition active:scale-90 active:bg-[var(--bg-hover)] active:text-ink"
          >
            <X size={17} />
          </button>
        </div>
        {/* 实时语音输入灵动微抽屉（放大输入框内） */}
        {sttActive && (
          <div className="mb-2 shrink-0">
            <VoiceInputOverlay
              active={sttActive}
              ready={sttReady ?? false}
              interimText={sttLiveText ?? ''}
              volume={sttVolume ?? 0}
              onComplete={onStopVoice}
            />
          </div>
        )}

        {/* 编辑区卡片：图片草稿行钉在卡片内部顶端（契约 70：与主输入卡同构，缩略图
            44px + 横向滚动 + 角标内联不负坐标），textarea 铺满卡片剩余高度。 */}
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[22px] transition focus-within:ring-1 focus-within:ring-[var(--accent)]"
          style={{ background: 'var(--bg-panel)' }}
        >
          {images.length > 0 && (
            <div className="view-enter flex shrink-0 gap-2 overflow-x-auto px-3.5 pt-2.5 pb-0.5 no-scrollbar">
              {images.map((im, i) => (
                <div key={im.previewUrl} className="relative shrink-0 pt-1 pr-1">
                  <img
                    src={im.previewUrl}
                    alt=""
                    onClick={() => onOpenImage?.(i)}
                    className="h-11 w-11 cursor-zoom-in rounded-lg object-cover active:opacity-70"
                    style={{ border: '1px solid color-mix(in srgb, var(--line) 70%, transparent)' }}
                  />
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemoveImage?.(im.previewUrl);
                    }}
                    className="absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full bg-black/65 text-white shadow-sm backdrop-blur-md transition active:scale-90"
                    aria-label="移除图片"
                  >
                    <X size={9} strokeWidth={2.5} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 长文输入 textarea：撑满卡片剩余高度，支持自动聚焦与换行，无生硬边框 */}
          <textarea
            ref={textareaRef}
            autoFocus
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onSelect={(e) => onRecordSelection?.(e.currentTarget)}
            onClick={(e) => onRecordSelection?.(e.currentTarget)}
            onKeyUp={(e) => onRecordSelection?.(e.currentTarget)}
            className={`no-scrollbar min-h-0 w-full flex-1 resize-none bg-transparent px-3.5 pb-3.5 text-[15px] leading-relaxed outline-none ${images.length > 0 ? 'pt-1.5' : 'pt-3.5'}`}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items ?? []);
              const imageItems = items.filter((it) => it.type.startsWith('image/'));
              if (imageItems.length > 0) {
                e.preventDefault();
                const files = imageItems.map((it) => it.getAsFile()).filter((f): f is File => !!f);
                onPasteImages?.(files);
              }
            }}
            placeholder={t('inputPlaceholder')}
            enterKeyHint="enter"
            style={{ color: 'var(--ink)' }}
          />
        </div>

        {/* 底部操作区：收起 / 语音输入 / 发送 —— shrink-0：键盘避让压缩抽屉高度时该行必须留在可视区 */}
        <div className="mt-3 flex shrink-0 items-center justify-between gap-2.5">
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 items-center justify-center rounded-full px-4 text-[13px] font-medium text-[var(--ink)] transition active:scale-[0.98]"
            style={{ background: 'var(--bg-panel)' }}
          >
            {t('collapse')}
          </button>
          <div className="flex items-center gap-2">
            {onPickImages && (
              <button
                type="button"
                onClick={onPickImages}
                aria-label={t('addImage')}
                className="flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition-all duration-150 active:scale-90"
                style={{ background: 'var(--bg-panel)' }}
              >
                <ImageIcon size={15} />
              </button>
            )}
            {sttAvailable && onToggleVoice && (
              <button
                type="button"
                onClick={onToggleVoice}
                aria-label={sttActive ? t('voiceTapToStop') : t('sttTitle')}
                aria-pressed={sttActive}
                className={`relative flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90 ${
                  sttActive ? 'voice-recording-active text-white' : 'text-ink-soft'
                }`}
                style={{
                  background: sttActive ? 'var(--err)' : 'var(--bg-panel)',
                  boxShadow: sttActive ? '0 0 14px rgba(220, 38, 38, 0.35)' : 'none',
                }}
              >
                {sttActive ? <Square size={12} fill="currentColor" /> : <Mic size={15} />}
              </button>
            )}
            <button
              type="button"
              className="flex h-9 items-center justify-center gap-1.5 rounded-full px-5 text-[13px] font-medium text-white shadow-sm transition active:scale-[0.98] disabled:opacity-40"
              onClick={onSend}
              disabled={!canSend || sending}
              style={{
                background: 'var(--accent)',
                opacity: !canSend || sending ? 0.4 : 1,
              }}
            >
              {sending ? <BrandSpinner size={13} color="#fff" /> : null}
              {t('send')}
            </button>
          </div>
        </div>
      </div>
    </Sheet>
  );
}
