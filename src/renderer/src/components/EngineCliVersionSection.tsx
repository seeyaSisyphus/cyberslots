/**
 * EngineCliVersionSection — 设置页「引擎」总览页的「引擎版本」区块。
 *
 * 存在理由：本程序早就有版本探测与**以版本为闸的能力门**（opencode v1 拒启、
 * dsh 协议下限、claude `/goal` 与 `--forward-subagent-text`），但闸门拒绝时只抛
 * 一句「请升级：npm i -g …」把用户赶去终端。本区块把这条死胡同接上：逐引擎展示
 * 「当前 → 最新」，可升级的给一键升级。
 *
 * 三条呈现纪律：
 *  ① **只对 `outdated` / `delegated` 给升级按钮**。`ahead`（抢先通道）显示
 *     「领先 latest」而 **绝不提示更新** —— 否则点完升级会拿到「版本未变」，
 *     提示永远消不掉。`delegated` = 原生/PATH 安装且更新器没有 check-only 能力，
 *     或 check 失败/超时/不可解析：不谎报「有新版」，但给用户显式委托更新器的入口。
 *  ② **锚定路径必须可见**：升级只动「本程序实际在用的那一份」，用户有权看清是哪一份
 *     （多 npm 全局根是 Windows 常态，`npmGlobal.ts` 模块注释整段在讲这件事）。
 *  ③ **不可升级要如实说明原因**（非 npm 全局根 / 未声明自带更新器），而不是把
 *     按钮藏起来让人以为功能不存在。
 *  ④ **进度/取消/续传**：升级期间展示阶段、字节、速度、ETA；可取消（校验/安装阶段
 *     除外）；失败且分片已保留时给「继续下载」，而不是只能从 0 重试。
 *  ⑤ **检查在途不下结论**（2026-11-09 追加）：`engineCliVersionsGet` 是一次全量
 *     快照请求，返回前渲染层只有上一轮读数。此时被检查的行统一呈现「检查中」，
 *     旧 `unmanaged`（「无法自动升级」）的徽标、原因小字、目标版本、可更新计数
 *     一律收起，升级/重试入口同时锁住 —— 否则用户会在点「检查更新」的瞬间看到
 *     一批「无法自动升级」，误以为引擎坏了。
 *  ⑥ **检查态按作用域收敛**（2026-11-10 追加）：检查态只覆盖「这一轮真的要重查的行」。
 *     用户点标题栏「检查更新」= 全表重查（所有行「检查中」）；升级终态 / 取消排队 /
 *     失败卡「重新检查」后的重拉只服务于那一行，**只让那一行**进入检查态，其余行
 *     保留读数 —— 否则升一个引擎会让整张表同时变成「检查中」，用户会以为别的引擎
 *     也被动了（真实报障）。快照仍是全量请求，但旧一代请求的作用域随即被新请求顶掉
 *     （显示只跟最新一代），不存在残留。
 *
 * 进度显示（2026-10-23 追加）：
 *  升级是分钟级动作，之前只有一句「升级中…」，用户既不知道在下什么、也不知道
 *  还剩多久。现在主进程按「能观测到的字节」推进度（直连下载逐块精确；厂商更新器
 *  轮询它写盘的临时文件），本区块只负责呈现 —— **没有字节就绝不编造百分比**。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Globe, GripVertical, RefreshCw, RotateCcw } from 'lucide-react';

import type {
  EngineCliUpdatePhase,
  EngineCliUpdateProgress,
  EngineCliUpdateResult,
  EngineCliVersionInfo,
  EngineCliVersionsSnapshot,
  EngineId,
  PartialEngineMap,
} from '@shared/types';
import { engineManifest } from '@shared/engines';
import { registryHost } from '@shared/engineDefaults';
import { fmtBytes } from '@shared/format';
import { isVersionAboveTestedBaseline, latestTestedVersion } from '@shared/engineCertification';
import { engineHintKey, useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { DEFAULT_ENGINE_ORDER, ENGINE_LABELS, EngineIcon, useEngineOrder } from './EngineIcon';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import { IconButton } from './IconButton';
import { EngineCliRegistryDialog } from './EngineCliRegistryDialog';
import { EngineCliUpdateDialog, type EngineCliDialogMode } from './EngineCliUpdateDialog';
/** 状态 → 徽标样式与文案 key。SSOT：不要在 JSX 里再散写判据。 */
const STATE_BADGE: Record<
  EngineCliVersionInfo['state'],
  {
    cls: string;
    key:
      | 'cliStateOutdated'
      | 'cliStateCurrent'
      | 'cliStateAhead'
      | 'cliStateDelegated'
      | 'cliStateUnknown'
      | 'cliStateUnmanaged'
      | 'cliStateNotInstalled'
      | 'cliStateCheckFailed';
  }
> = {
  outdated: { cls: 'bg-warn/10 text-warn', key: 'cliStateOutdated' },
  current: { cls: 'bg-ok/10 text-ok', key: 'cliStateCurrent' },
  // 现实中 ahead 多由陈旧镜像产生：用警示色而非绿色，避免把「源滞后」伪装成正常。
  ahead: { cls: 'bg-warn/10 text-warn', key: 'cliStateAhead' },
  // 原生/PATH 安装且更新器没有 check-only 能力：不知道是否有新版，但可以委托。
  delegated: { cls: 'bg-accent/10 text-accent', key: 'cliStateDelegated' },
  unknown: { cls: 'bg-bg-hover text-ink-faint', key: 'cliStateUnknown' },
  unmanaged: { cls: 'bg-bg-hover text-ink-faint', key: 'cliStateUnmanaged' },
  'not-installed': { cls: 'bg-bg-hover text-ink-faint', key: 'cliStateNotInstalled' },
  'check-failed': { cls: 'bg-warn/10 text-warn', key: 'cliStateCheckFailed' },
};

const CHANNEL_KEY: Record<NonNullable<EngineCliVersionInfo['channel']>, 'cliChannelNpm' | 'cliChannelNpmBun' | 'cliChannelNpmExternal' | 'cliChannelPath' | 'cliChannelNative' | 'cliChannelUnknown'> = {
  npm: 'cliChannelNpm',
  'npm-bun': 'cliChannelNpmBun',
  'npm-external': 'cliChannelNpmExternal',
  path: 'cliChannelPath',
  native: 'cliChannelNative',
  unknown: 'cliChannelUnknown',
};

const PHASE_KEY: Record<
  EngineCliUpdatePhase,
  'cliPhasePreparing' | 'cliPhaseStopping' | 'cliPhaseDownloading' | 'cliPhaseVerifying' | 'cliPhaseInstalling' | 'cliPhaseDone'
> = {
  preparing: 'cliPhasePreparing',
  stopping: 'cliPhaseStopping',
  downloading: 'cliPhaseDownloading',
  verifying: 'cliPhaseVerifying',
  installing: 'cliPhaseInstalling',
  done: 'cliPhaseDone',
};

/** 透明 1px 拖影 — 隐藏系统默认的半透明行快照（拖拽重排的视觉反馈走 FLIP 实体位移）。 */
const DRAG_BLANK_IMG = typeof Image !== 'undefined' ? new Image() : null;
if (DRAG_BLANK_IMG) {
  DRAG_BLANK_IMG.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
}

export interface DragRowSlot {
  top: number;
  height: number;
}

/**
 * 垂直拖拽排序目标下标解析（无振荡单调迟滞）。
 *
 * 为什么不能用行级 `onDragEnter` 见行就换：
 *  1. 交换后两行正在做 240ms FLIP `translateY` 位移，相邻行及其子节点会从静止光标下
 *     滑过并反复触发 `dragenter`，立即把两行换回来，形成高频来回互换；
 *  2. 行高不等时（如带 `reason` / 进度条 / 失败卡的行，甚至首行无 `border-t` 的 1px 差），
 *     较矮行与较高行换位后静止光标仍留在较高行内，再次命中即无限乒乓。
 *
 * 解法：只认未变换布局坐标系下各行中线 `mid_i = top_i + height_i / 2`：
 *  - 向上（`i < from`）：取首个满足 `clientY < mid_i` 的下标；
 *  - 向下（`i > from`）：取末尾满足 `clientY > mid_i` 的下标；
 *  - 数学保证：对任意正行高组合，换位后反向越界阈值至少拉开一个被拖行高度 `h_drag`，
 *    光标停在任意边缘或中线处都不会反向弹回。
 */
export function resolveVerticalDragTarget(
  slots: readonly DragRowSlot[],
  from: number,
  clientY: number,
): number {
  if (from < 0 || from >= slots.length || !Number.isFinite(clientY)) return from;
  for (let i = 0; i < from; i++) {
    const slot = slots[i]!;
    if (slot.height > 0 && clientY < slot.top + slot.height / 2) return i;
  }
  for (let i = slots.length - 1; i > from; i--) {
    const slot = slots[i]!;
    if (slot.height > 0 && clientY > slot.top + slot.height / 2) return i;
  }
  return from;
}

function parseTranslateY(transform: string | null | undefined): number {
  if (!transform || transform === 'none') return 0;
  const trimmed = transform.trim();
  const m3d = /^matrix3d\(([^)]+)\)$/.exec(trimmed);
  if (m3d) {
    const ty = Number.parseFloat(m3d[1]!.split(',')[13] ?? '0');
    return Number.isFinite(ty) ? ty : 0;
  }
  const m2d = /^matrix\(([^)]+)\)$/.exec(trimmed);
  if (m2d) {
    const ty = Number.parseFloat(m2d[1]!.split(',')[5] ?? '0');
    return Number.isFinite(ty) ? ty : 0;
  }
  const tyMatch = /translateY\(\s*([^)\s]+)px\s*\)/.exec(trimmed);
  if (tyMatch) {
    const ty = Number.parseFloat(tyMatch[1] ?? '0');
    return Number.isFinite(ty) ? ty : 0;
  }
  return 0;
}

/** 空集合常量：`rechecking` 清空时复用同一引用，避免每次 load 起始都换引用触发重渲染。 */
const NO_ENGINES: ReadonlySet<EngineId> = new Set();

/** 引擎版本行网格列定义：手柄(20px) / 图标+名称+特色(1fr) / 版本号(124px) / 渠道徽标(64px) / 状态与操作(156px)。
 *  右侧各列严格固定定宽，弹性自适应完全收敛在列 2，确保全引擎在任意屏幕宽度下像素级绝对对齐。 */
const ROW_GRID_CLS =
  'grid grid-cols-[20px_minmax(0,1fr)_124px_64px_156px] items-center gap-3 px-4 py-2.5';
/** 弹窗里要展示的计划（含操作方向：升级或回退）。 */
interface PendingUpdate {
  mode: EngineCliDialogMode;
  info: EngineCliVersionInfo;
  /** 操作前版本，用于弹窗展示 from。 */
  from?: string;
  /** 从失败卡的「继续下载」进入（弹窗确认键文案跟着变）。 */
  resume?: boolean;
  /** 回退失败重试时保留用户先前选中的目标版本。 */
  initialRollbackVersion?: string;
}

/** 就地失败详情：`resumable` = 分片已保留，按钮文案改成「继续下载」。 */
interface FailureInfo {
  message: string;
  action?: 'upgrade' | 'rollback';
  targetVersion?: string;
  resumable?: boolean;
  partialBytes?: number;
  totalBytes?: number;
  /** 用户主动取消（中性提示，不挂红色失败态）。 */
  cancelled?: boolean;
  /** 失败类别：`version-unchanged` 不给「重试下载」（会白下 214MB）。 */
  code?: EngineCliUpdateResult['code'];
}

/** 行下轻量回执（更新器无新版 / 刚升到高于实测基线版本后的就地反悔条）。 */
interface NoteInfo {
  kind: 'unchanged' | 'above-baseline';
  version: string;
  tested?: string;
}

export interface EngineCliVersionSectionProps {
  title?: string;
  hint?: string;
  order?: EngineId[];
  onOrderCommit?: (nextOrder: EngineId[]) => void;
  onOpenEngine?: (id: EngineId) => void;
  statusOf?: (id: EngineId) => { installed?: boolean; version?: string };
}

export function EngineCliVersionSection({
  title,
  hint,
  order: propOrder,
  onOrderCommit,
  onOpenEngine,
  statusOf,
}: EngineCliVersionSectionProps = {}): JSX.Element {
  const t = useT();
  const engineOrder = useEngineOrder();
  const availability = useChatStore((s) => s.engineAvailability);
  const compatByEngine = useChatStore((s) => s.compatAudit?.engines);
  const savedRegistry = useChatStore((s) => s.settings?.engineUpdateRegistry ?? '');
  const saveSettings = useChatStore((s) => s.saveSettings);
  const [registryDialogOpen, setRegistryDialogOpen] = useState(false);

  const [snap, setSnap] = useState<EngineCliVersionsSnapshot | null>(null);
  const snapRef = useRef<EngineCliVersionsSnapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const [pending, setPending] = useState<PendingUpdate | null>(null);
  // 就地失败详情：挂在对应行下（不自动消失，用户看够了自行重试）。
  const [failures, setFailures] = useState<PartialEngineMap<FailureInfo>>({});
  // 行下轻量回执（「更新器报告已是最新」或「刚升级至高于实测基线版本」的就地微条）。
  const [notes, setNotes] = useState<PartialEngineMap<NoteInfo>>({});
  // 排队动作方向：用于区分排队提示文案（「自动升级」vs「自动回退」）。
  const [queuedAction, setQueuedAction] = useState<PartialEngineMap<'upgrade' | 'rollback'>>({});
  // 实时进度：主进程节流推送 + 快照恢复（设置页关即卸载，重挂载时事件已丢失）。
  const [progress, setProgress] = useState<PartialEngineMap<EngineCliUpdateProgress>>({});
  /** 进度的 ref 镜像：clearProgress 需要读被清那一代的 `startedAt`，不能用闭包里的旧值。 */
  const progressRef = useRef<PartialEngineMap<EngineCliUpdateProgress>>({});
  progressRef.current = progress;
  // 升级终态后正在重拉快照的引擎：期间禁用升级/重试入口（防用旧读数再跑一次安装）。
  const [settling, setSettling] = useState<Set<EngineId>>(() => new Set());
  // 「检查更新」在途（**全表作用域**）：首屏尚无快照时以及标题栏按钮置位期间，所有行统一显示「检查中」。
  // 为什么是布尔而不是逐引擎集合：engineCliVersionsGet 一次 invoke 返回全量快照，
  // 渲染层根本不知道哪个引擎先查完；按「有 current 才算稳定」逐引擎清标记还会把
  // not-installed / unknown / 无版本号的 delegated 永久吞成「检查中」。
  const [checkingAll, setCheckingAll] = useState(true);
  // 单行重拉作用域：升级终态 / 取消排队 / 失败卡「重新检查」后的重拉只重查那一行，
  // 别的行保留读数（否则升一个引擎会让整张表都变成「检查中」）。
  const [rechecking, setRechecking] = useState<ReadonlySet<EngineId>>(NO_ENGINES);
  const mounted = useRef(true);

  // 拖拽排序状态机与 FLIP 位移记录
  const [dragId, setDragId] = useState<EngineId | null>(null);
  const [dragArmedId, setDragArmedId] = useState<EngineId | null>(null);
  const [draft, setDraft] = useState<EngineId[] | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const dragIdRef = useRef<EngineId | null>(null);
  const dragArmedIdRef = useRef<EngineId | null>(null);
  const draftRef = useRef<EngineId[] | null>(null);
  const dragStartDraftRef = useRef<EngineId[] | null>(null);
  const dropCommitted = useRef(false);
  const rowRefs = useRef(new Map<EngineId, HTMLDivElement>());
  const flipTops = useRef(new Map<EngineId, number>());
  const flipCleanupRef = useRef<(() => void) | null>(null);

  // 基础展示序列：
  // 1. 若外部显式传入 order，优先遵守；
  // 2. 若外部未传且单测通过 installApi 传入了自定义快照版本（长度小于全量 8 引擎），按快照顺序渲染以保单测精准；
  // 3. 正常应用环境缺省以 engineOrder 全量展示。
  const baseOrder = useMemo(() => {
    if (propOrder) return propOrder;
    if (snap?.versions && snap.versions.length < DEFAULT_ENGINE_ORDER.length) {
      return snap.versions.map((v) => v.engine);
    }
    return engineOrder;
  }, [propOrder, snap?.versions, engineOrder]);

  const order = draft ?? baseOrder;

  const snapshotRows = (): void => {
    flipTops.current.clear();
    for (const [id, el] of rowRefs.current) {
      if (el) flipTops.current.set(id, el.getBoundingClientRect().top);
    }
  };

  useLayoutEffect(() => {
    if (flipTops.current.size === 0) return;
    flipCleanupRef.current?.();
    flipCleanupRef.current = null;

    const entries: Array<{ el: HTMLDivElement; prevTop: number }> = [];
    for (const [id, el] of rowRefs.current) {
      if (!el) continue;
      const prevTop = flipTops.current.get(id);
      if (prevTop === undefined) continue;
      entries.push({ el, prevTop });
    }
    flipTops.current.clear();
    if (entries.length === 0) return;

    // 先清空旧过渡与位移再量新布局位置：连拖跨多行时若不先清空，getBoundingClientRect()
    // 会夹带上一轮未跑完的 translateY，算出错误 dy 导致行瞬移回弹。
    for (const { el } of entries) {
      el.style.transition = 'none';
      el.style.transform = '';
    }

    const moved: Array<{ el: HTMLDivElement; dy: number }> = [];
    for (const { el, prevTop } of entries) {
      const dy = prevTop - el.getBoundingClientRect().top;
      if (Math.abs(dy) >= 0.5) {
        moved.push({ el, dy });
      } else {
        el.style.transition = '';
      }
    }
    if (moved.length === 0) return;

    for (const { el, dy } of moved) {
      el.style.transform = `translateY(${dy}px)`;
    }
    // 强制提交首帧倒置位置，避免浏览器把倒置设值与清空合并进同一帧跳过过渡。
    void listRef.current?.offsetHeight;

    const cleanups: Array<() => void> = [];
    const rafId = requestAnimationFrame(() => {
      for (const { el } of moved) {
        el.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';
        el.style.transform = '';
        const onEnd = (ev: TransitionEvent): void => {
          if (ev.target !== el || ev.propertyName !== 'transform') return;
          el.style.transition = '';
          el.removeEventListener('transitionend', onEnd);
          el.removeEventListener('transitioncancel', onEnd);
        };
        el.addEventListener('transitionend', onEnd);
        el.addEventListener('transitioncancel', onEnd);
        cleanups.push(() => {
          el.removeEventListener('transitionend', onEnd);
          el.removeEventListener('transitioncancel', onEnd);
        });
      }
    });
    flipCleanupRef.current = () => {
      cancelAnimationFrame(rafId);
      for (const fn of cleanups) fn();
    };
  });

  /**
   * 计算各行在当前逻辑序 `cur` 下的未变换布局槽位。
   * 优先从容器 `listRef` 顶边累加每行高度（不受子行 FLIP `translateY` 污染，且在
   * React 尚未提交重排的同帧连发 `dragover` 中也能立刻得到新序槽位）；容器未测量时
   * 退回剥除 `translateY` 后的行顶边顺排。
   */
  const measureLayoutSlots = (cur: readonly EngineId[]): DragRowSlot[] => {
    const listEl = listRef.current;
    const listRect = listEl?.getBoundingClientRect();
    if (listEl && listRect && listRect.height > 0) {
      let cursorTop = listRect.top + (listEl.clientTop || 0);
      return cur.map((id) => {
        const el = rowRefs.current.get(id);
        const height = el ? el.getBoundingClientRect().height : 0;
        const slot: DragRowSlot = { top: cursorTop, height };
        cursorTop += height;
        return slot;
      });
    }
    const raw = cur.map((id) => {
      const el = rowRefs.current.get(id);
      if (!el) return { top: 0, height: 0 };
      const rect = el.getBoundingClientRect();
      const ty = parseTranslateY(el.style.transform || getComputedStyle(el).transform);
      return { top: rect.top - ty, height: rect.height };
    });
    const validTops = raw.filter((r) => r.height > 0).map((r) => r.top);
    if (validTops.length === 0) return raw;
    let cursorTop = Math.min(...validTops);
    return raw.map((r) => {
      const slot: DragRowSlot = { top: cursorTop, height: r.height };
      cursorTop += r.height;
      return slot;
    });
  };

  const previewMoveAt = (clientY: number): void => {
    const activeId = dragIdRef.current;
    if (!activeId) return;
    const cur = draftRef.current ?? baseOrder;
    const from = cur.indexOf(activeId);
    if (from < 0) return;
    const to = resolveVerticalDragTarget(measureLayoutSlots(cur), from, clientY);
    if (to === from) return;
    const next = [...cur];
    next.splice(from, 1);
    next.splice(to, 0, activeId);
    draftRef.current = next;
    snapshotRows();
    setDraft(next);
  };

  const commitDrag = (): void => {
    const finalDraft = draftRef.current;
    if (finalDraft && finalDraft.join('|') !== baseOrder.join('|')) {
      onOrderCommit?.(finalDraft);
    }
    dropCommitted.current = true;
  };

  const endDrag = (): void => {
    dragIdRef.current = null;
    dragArmedIdRef.current = null;
    setDragId(null);
    setDragArmedId(null);
    if (!dropCommitted.current) {
      const startDraft = dragStartDraftRef.current;
      const curKey = draftRef.current?.join('|') ?? null;
      const startKey = startDraft?.join('|') ?? null;
      if (curKey !== startKey) {
        draftRef.current = startDraft;
        snapshotRows();
        setDraft(startDraft);
      }
    }
    dragStartDraftRef.current = null;
    dropCommitted.current = false;
  };

  useEffect(() => {
    if (!dragArmedId || dragId) return;
    const disarm = (): void => {
      if (dragIdRef.current) return;
      dragArmedIdRef.current = null;
      setDragArmedId(null);
    };
    window.addEventListener('pointerup', disarm);
    window.addEventListener('pointercancel', disarm);
    return () => {
      window.removeEventListener('pointerup', disarm);
      window.removeEventListener('pointercancel', disarm);
    };
  }, [dragArmedId, dragId]);

  useEffect(() => {
    if (draft && !dragId && draft.join('|') === baseOrder.join('|')) {
      draftRef.current = null;
      setDraft(null);
    }
  }, [draft, dragId, baseOrder]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      flipCleanupRef.current?.();
      flipCleanupRef.current = null;
    };
  }, []);

  // 已清理代次：主进程收尾后不再发，但已入队的 send 可能晚于 invoke 回复到达；
  // 用 updatedAt 与清理时刻比较，丢掉上一代的迟到事件，避免行卡在「升级中」。
  const clearedAt = useRef<PartialEngineMap<number>>({});

  // 本组件实例发起的升级：终态事件不重复收尾（runUpdate 的 finally 会做）。
  const runningHere = useRef<Set<EngineId>>(new Set());
  /** 本实例最近一次收尾时刻：事件若晚于 invoke 回复到达，靠它去重。 */
  const settledAt = useRef<PartialEngineMap<number>>({});

  /** 同步更新本地快照与全局 store，确保同页 CompatAuditCard 实时感知在途/排队态。 */
  const commitSnap = useCallback(
    (updater: (cur: EngineCliVersionsSnapshot | null) => EngineCliVersionsSnapshot | null): void => {
      const next = updater(snapRef.current);
      snapRef.current = next;
      setSnap(next);
      if (next) useChatStore.setState({ cliVersions: next });
    },
    [],
  );

  /** 失败卡（升级/回退）：行下常驻，用户自行关闭或重试。
   *  快照的 `terminals` 也走这里，保证关闭再打开设置页后失败原因仍在。 */
  const rememberFailure = useCallback((res: EngineCliUpdateResult): void => {
    // queued = 引擎忙，已入队等回合收尾；not-outdated = 重算后发现已最新。
    // 两者都既非失败也非成功，不挂任何卡。
    if (res.ok || res.queued || res.code === 'not-outdated') return;
    // 取消是用户主动动作：给中性提示（分片已保留时按钮是「继续下载」），不标红。
    if (res.code === 'cancelled') {
      setFailures((f) => ({
        ...f,
        [res.engine]: {
          message: res.message ?? '',
          action: res.action,
          targetVersion: res.to,
          cancelled: true,
          resumable: res.resumable,
          partialBytes: res.partialBytes,
          totalBytes: res.totalBytes,
          code: res.code,
        },
      }));
      return;
    }
    if (!res.message) return;
    setFailures((f) => ({
      ...f,
      [res.engine]: {
        message: res.message!,
        action: res.action,
        targetVersion: res.to,
        resumable: res.resumable,
        partialBytes: res.partialBytes,
        totalBytes: res.totalBytes,
        code: res.code,
      },
    }));
  }, []);

  /** 已展示的终态时刻：快照里的 terminals 只补回「设置页关闭期间错过」的那一条，
   *  本实例已经收尾过的（applyTerminal / rememberFailure）不重复呈现。 */
  const terminalShownAt = useRef<PartialEngineMap<number>>({});

  /** 从快照恢复本地在途进度与错过的终态。
   *  时序判据用主进程时间戳（`startedAt` / `updatedAt` / `endedAt`），不依赖本地时钟。 */
  const adoptSnap = useCallback((next: EngineCliVersionsSnapshot): void => {
    setProgress((cur) => {
      let changed = false;
      const merged: PartialEngineMap<EngineCliUpdateProgress> = { ...cur };
      const active = new Set<EngineId>([...(next.updating ?? []), ...(next.queued ?? [])]);
      for (const key of Object.keys(merged) as EngineId[]) {
        // 已不在主进程账本里的进度一律丢弃：升级已结束，不该继续显示进行态。
        if (!active.has(key)) {
          delete merged[key];
          changed = true;
        }
      }
      for (const [engine, p] of Object.entries(next.progress ?? {}) as Array<[EngineId, EngineCliUpdateProgress | undefined]>) {
        if (!p) continue;
        const prev = merged[engine];
        // 新代次：startedAt 变了即整份采用；同代次只认更新的读数（清标记靠上面的 active 判据）。
        if (prev && prev.startedAt === p.startedAt && prev.updatedAt > p.updatedAt) continue;
        if (prev && prev.startedAt === p.startedAt && prev.updatedAt === p.updatedAt && prev.phase === p.phase) continue;
        merged[engine] = p;
        changed = true;
      }
      return changed ? merged : cur;
    });
    for (const [engine, terminal] of Object.entries(next.terminals ?? {}) as Array<[EngineId, EngineCliUpdateResult | undefined]>) {
      if (!terminal) continue;
      const at = terminal.endedAt ?? 0;
      if (at <= (terminalShownAt.current[engine] ?? 0)) continue;
      if (at <= (settledAt.current[engine] ?? 0)) continue;
      // 仍在跑/仍在排队的引擎不该还挂着上一次的失败卡（主进程在新操作时已清，这里是双保险）。
      if (next.updating.includes(engine) || next.queued.includes(engine)) continue;
      terminalShownAt.current[engine] = at;
      rememberFailure(terminal);
    }
  }, [rememberFailure]);

  // 请求代次：并发 load（例如取消排队后立刻重拉）时，旧响应不得覆盖新快照。
  const loadGen = useRef(0);
  const load = useCallback(
    /**
     * @param force 绕过主进程缓存重新探测（显式检查）。
     * @param only  检查态只作用到这一行（升级/排队收尾后的重拉）；缺省 = 全表作用域
     *              （标题栏「检查更新」）。快照本身始终是全量请求，作用域只决定
     *              **哪些行在返回前收起上一轮结论**。
     */
    async (force: boolean, only?: EngineId): Promise<void> => {
      // 卸载后不再发强制探测：omp 的 check 会和正在替换的 exe 抢句柄。
      if (!mounted.current) return;
      const gen = ++loadGen.current;
      const noSnapYet = snapRef.current === null;
      setBusy(true);
      // 检查态跟**最新一代**请求走：被顶掉的旧请求响应会被丢弃，它的作用域也不该继续
      // 占着界面。首屏尚无快照时（`order` 已渲染出行，但无 snapshot 兜底会判成
      // `unmanaged`）以及点标题栏「检查更新」（`force && !only`）均进入全表检查态，
      // 避免检查过程中整表显示「无法自动升级」。
      setCheckingAll(noSnapYet || (force && !only));
      setRechecking(!noSnapYet && force && only ? new Set([only]) : NO_ENGINES);
      try {
        const next = await window.cyberslots.engineCliVersionsGet(force);
        if (!mounted.current || gen !== loadGen.current) return;
        commitSnap(() => next);
        adoptSnap(next);
      } catch {
        /* 失败保留旧快照（离线/主进程忙时不该把已有信息清空） */
      } finally {
        // 成功 / 失败 / 被更新请求顶掉都走同一收尾：检查态只在「本轮请求在途」成立。
        // 被顶掉的一代不清理，交给新请求收尾（它完成时同样会清），不会永久卡住。
        if (mounted.current && gen === loadGen.current) {
          setBusy(false);
          setCheckingAll(false);
          setRechecking(NO_ENGINES);
        }
      }
    },
    [adoptSnap, commitSnap],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const handleSaveRegistry = useCallback(
    async (clean: string): Promise<void> => {
      await saveSettings({ engineUpdateRegistry: clean });
      void load(true);
    },
    [saveSettings, load],
  );

  // 升级进度订阅：只覆盖「正在升级」的那一行，不触发整表重拉。
  useEffect(() => {
    const off = window.cyberslots.onEngineCliUpdateProgress?.((p) => {
      if (!mounted.current) return;
      // 已收尾代次的迟到事件：startedAt 早于本实例收尾时刻即丢弃（主进程不会为新代次
      // 复用 startedAt，因此不会误杀新进度）。
      if (p.startedAt <= (clearedAt.current[p.engine] ?? 0)) return;
      // 同代次内只认更新的读数；代次切换（startedAt 变化）无条件接受。
      setProgress((cur) => {
        const prev = cur[p.engine];
        if (prev && prev.startedAt === p.startedAt && prev.updatedAt >= p.updatedAt && prev.phase === p.phase) return cur;
        return { ...cur, [p.engine]: p };
      });
      // 同步到本地快照，保证下一次 load 合并时同源（全局 store 由 commitSnap 维护）。
      commitSnap((cur) =>
        cur ? { ...cur, progress: { ...(cur.progress ?? {}), [p.engine]: p } } : cur,
      );
    });
    return () => off?.();
  }, [commitSnap]);

  const clearProgress = useCallback((engine: EngineId): void => {
    // 记录的是**被清掉那一代的主进程 startedAt**：比它新的代次一律放行。
    // 没有进度可清时绝不留门槛 —— 否则会拿本地 Date.now() 当界，把紧接着发起的新代次
    // （主进程 startedAt 早于它）整代吞掉。
    const startedAt = progressRef.current[engine]?.startedAt;
    if (startedAt !== undefined) clearedAt.current[engine] = startedAt;
    else delete clearedAt.current[engine];
    setProgress((cur) => {
      if (!(engine in cur)) return cur;
      const next = { ...cur };
      delete next[engine];
      return next;
    });
  }, []);

  const resolveInfo = useCallback(
    (engineId: EngineId): EngineCliVersionInfo => {
      const existing = snap?.versions?.find((v) => v.engine === engineId);
      const st = statusOf?.(engineId);
      const isInstalled = st?.installed ?? (availability ? availability[engineId] : undefined);
      if (existing) {
        let next = existing;
        if (!next.current && st?.version) next = { ...next, current: st.version };
        // 主进程仍报 unmanaged（旧宿主 / 竞态）但安装态已明确为 false：以安装态为准。
        // 否则同一页里版本行说「无法自动升级」、引擎卡说「未检测到」，同一事实两套说法。
        if (next.state === 'unmanaged' && !next.current && isInstalled === false) {
          next = { ...next, state: 'not-installed', channel: 'unknown', reason: undefined };
        }
        return next;
      }
      return {
        engine: engineId,
        state: isInstalled === false ? 'not-installed' : 'unmanaged',
        // 没装就不该再标「原生安装 / PATH」等渠道：那会被读成「装了但升不了」。
        channel: isInstalled === false ? 'unknown' : (engineManifest(engineId)?.defaultCliChannel ?? 'npm'),
        current: st?.version,
      };
    },
    [snap?.versions, statusOf, availability],
  );

  const displayList = useMemo(() => {
    if (!snap && !propOrder) return [];
    return order.map(resolveInfo);
  }, [snap, propOrder, order, resolveInfo]);

  const updating = useMemo(() => new Set(snap?.updating ?? []), [snap?.updating]);
  const rollingBack = useMemo(() => new Set(snap?.rollingBack ?? []), [snap?.rollingBack]);
  const queued = useMemo(() => new Set(snap?.queued ?? []), [snap?.queued]);
  const queuedRollingBack = useMemo(() => new Set(snap?.queuedRollingBack ?? []), [snap?.queuedRollingBack]);
  const updatable = useMemo(() => displayList.filter((v) => v.state === 'outdated'), [displayList]);
  const isAnyUpdating = updating.size > 0 || Object.keys(progress).length > 0;
  const [tickNow, setTickNow] = useState(() => Date.now());
  const progressObservedRef = useRef<PartialEngineMap<{ key: string; since: number }>>({});
  useEffect(() => {
    const obs = progressObservedRef.current;
    const now = Date.now();
    for (const eng of Object.keys(obs) as EngineId[]) {
      const p = progress[eng];
      if (!p || p.phase === 'done') delete obs[eng];
    }
    for (const [eng, p] of Object.entries(progress) as Array<[EngineId, EngineCliUpdateProgress | undefined]>) {
      if (!p || p.phase === 'done') continue;
      const key = `${p.startedAt}|${p.updatedAt}|${p.receivedBytes ?? ''}`;
      if (obs[eng]?.key !== key) {
        obs[eng] = { key, since: now };
        setTickNow(now);
      }
    }
  }, [progress]);
  useEffect(() => {
    if (!isAnyUpdating) return;
    const id = setInterval(() => setTickNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [isAnyUpdating]);
  const savedHost = registryHost(savedRegistry);
  const detectedRegistry = useMemo(
    () => (savedRegistry ? undefined : snap?.versions.find((v) => v.registry)?.registry),
    [savedRegistry, snap?.versions],
  );
  const detectedHost = registryHost(detectedRegistry);

  /** 升级完成后的统一收尾：重拉本区块 + 让引擎快照（可用性/配置卡片）跟手。
   *  `engine` 给出时检查态只作用到该行：升一个引擎不该让别的行也变成「检查中」。 */
  const afterUpdate = useCallback(
    async (engine?: EngineId): Promise<void> => {
      if (!mounted.current) return;
      await Promise.allSettled([
        load(true, engine),
        useChatStore.getState().refreshEngineConfigs(true),
      ]);
    },
    [load],
  );

  const clearSettling = useCallback((engine: EngineId): void => {
    setSettling((cur) => {
      if (!cur.has(engine)) return cur;
      const next = new Set(cur);
      next.delete(engine);
      return next;
    });
  }, []);

  /** 终态统一收尾：摘「升级中/回退中/排队中」、成功时把读数推到校验到的新版本、
   *  锁住入口直到强制重拉完成。本实例发起的操作与重挂载实例的事件共用。 */
  const applyTerminal = useCallback(
    (res: EngineCliUpdateResult): void => {
      if (res.queued) {
        setQueuedAction((q) => ({ ...q, [res.engine]: res.action ?? 'upgrade' }));
      } else {
        setQueuedAction((q) => ({ ...q, [res.engine]: undefined }));
      }
      commitSnap((cur) => {
        if (!cur) return cur;
        const versions =
          res.ok && res.to
            ? cur.versions.map((v) => {
                if (v.engine !== res.engine) return v;
                if (res.action === 'rollback') {
                  return { ...v, current: res.to };
                }
                // 有已知目标版本的渠道才敢把 state 推到 current；delegated（无 check
                // 目标）只更新 current，避免把「可委托更新」伪造成「已是最新」。
                return v.latest !== undefined
                  ? { ...v, current: res.to, latest: res.to, state: 'current' as const }
                  : { ...v, current: res.to };
              })
            : cur.versions;
        const nextQueuedRollingBack = res.queued
          ? res.action === 'rollback'
            ? [...new Set([...(cur.queuedRollingBack ?? []), res.engine])]
            : (cur.queuedRollingBack ?? []).filter((e) => e !== res.engine)
          : (cur.queuedRollingBack ?? []).filter((e) => e !== res.engine);
        // 本实例已消费这次终态：快照里同步清掉进度与终态记录，后续 load 不再重复呈现。
        const nextProgress = { ...(cur.progress ?? {}) };
        delete nextProgress[res.engine];
        const nextTerminals = { ...(cur.terminals ?? {}) };
        if (res.queued) delete nextTerminals[res.engine];
        else nextTerminals[res.engine] = res;
        if (!res.queued) terminalShownAt.current[res.engine] = res.endedAt ?? Date.now();
        return {
          ...cur,
          versions,
          updating: cur.updating.filter((e) => e !== res.engine),
          rollingBack: (cur.rollingBack ?? []).filter((e) => e !== res.engine),
          progress: nextProgress,
          terminals: nextTerminals,
          queued: res.queued
            ? [...new Set([...cur.queued, res.engine])]
            : cur.queued.filter((e) => e !== res.engine),
          queuedRollingBack: nextQueuedRollingBack,
        };
      });
      // 重拉在途期间禁止再点升级/回退/重试：否则会用旧读数再跑一次安装。
      setSettling((cur) => new Set(cur).add(res.engine));
      const unchanged = res.action !== 'rollback' && res.ok && !!res.from && !!res.to && res.from === res.to;
      const upgradedAboveBaseline =
        res.action !== 'rollback' &&
        res.ok &&
        !!res.to &&
        !!res.from &&
        res.from !== res.to &&
        isVersionAboveTestedBaseline(res.engine, res.to);
      const tested = upgradedAboveBaseline ? latestTestedVersion(res.engine) : undefined;
      setNotes((n) => ({
        ...n,
        [res.engine]: unchanged
          ? { kind: 'unchanged', version: res.to ?? '' }
          : upgradedAboveBaseline && tested
            ? { kind: 'above-baseline', version: res.to ?? '', tested }
            : undefined,
      }));
      rememberFailure(res);
      clearProgress(res.engine);
    },
    [clearProgress, commitSnap, rememberFailure],
  );

  /** 重拉在途的入口锁：afterUpdate 最长要跑 omp check / registry（十几秒），
   *  给一个超时兜底，避免 IPC 悬挂时整行永远没有入口。 */
  const settleAfterReload = useCallback(
    (engine: EngineId): Promise<void> =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          clearSettling(engine);
          resolve();
        }, 20_000);
        void afterUpdate(engine).finally(() => {
          clearTimeout(timer);
          clearSettling(engine);
          resolve();
        });
      }),
    [afterUpdate, clearSettling],
  );

  const runUpdate = useCallback(
    async (engine: EngineId): Promise<void> => {
      setPending(null);
      runningHere.current.add(engine);
      // 就地标记进行中并同步到全局 store（同页 CompatAuditCard 同步置忙）。
      commitSnap((cur) => (cur ? { ...cur, updating: [...new Set([...cur.updating, engine])] } : cur));
      setFailures((f) => ({ ...f, [engine]: undefined }));
      setNotes((n) => ({ ...n, [engine]: undefined }));
      let res: EngineCliUpdateResult | undefined;
      try {
        res = await window.cyberslots.engineCliUpdate(engine);
      } catch (err) {
        setFailures((f) => ({
          ...f,
          [engine]: { message: err instanceof Error ? err.message : String(err), action: 'upgrade' },
        }));
      }
      if (res) {
        applyTerminal(res);
        // 排队回执不是终态：绝不记入 settledAt，避免数秒内完成的排队操作被 5s 去重窗误吞。
        if (!res.queued) settledAt.current[engine] = Date.now();
        await settleAfterReload(engine);
        runningHere.current.delete(engine);
      } else {
        runningHere.current.delete(engine);
        commitSnap((cur) => (cur ? { ...cur, updating: cur.updating.filter((e) => e !== engine) } : cur));
        clearProgress(engine);
        void afterUpdate(engine);
      }
    },
    [applyTerminal, afterUpdate, clearProgress, commitSnap, settleAfterReload],
  );

  const runRollback = useCallback(
    async (engine: EngineId, targetVersion: string): Promise<void> => {
      setPending(null);
      runningHere.current.add(engine);
      commitSnap((cur) =>
        cur
          ? {
              ...cur,
              updating: [...new Set([...cur.updating, engine])],
              rollingBack: [...new Set([...(cur.rollingBack ?? []), engine])],
            }
          : cur,
      );
      setFailures((f) => ({ ...f, [engine]: undefined }));
      setNotes((n) => ({ ...n, [engine]: undefined }));
      let res: EngineCliUpdateResult | undefined;
      try {
        res = await window.cyberslots.engineCliRollback(engine, targetVersion);
      } catch (err) {
        setFailures((f) => ({
          ...f,
          [engine]: {
            message: err instanceof Error ? err.message : String(err),
            action: 'rollback',
            targetVersion,
          },
        }));
      }
      if (res) {
        applyTerminal(res);
        if (!res.queued) settledAt.current[engine] = Date.now();
        await settleAfterReload(engine);
        runningHere.current.delete(engine);
      } else {
        runningHere.current.delete(engine);
        commitSnap((cur) =>
          cur
            ? {
                ...cur,
                updating: cur.updating.filter((e) => e !== engine),
                rollingBack: (cur.rollingBack ?? []).filter((e) => e !== engine),
              }
            : cur,
        );
        clearProgress(engine);
        void afterUpdate(engine);
      }
    },
    [applyTerminal, afterUpdate, clearProgress, commitSnap, settleAfterReload],
  );

  /** 取消排队：主进程只删队列、不发终态事件 → 必须自己重拉快照，否则行停在「排队中」。 */
  const cancelQueued = useCallback(
    async (engine: EngineId, action: 'upgrade' | 'rollback'): Promise<void> => {
      try {
        const cancelled = await window.cyberslots.engineCliUpdateCancel(engine);
        if (cancelled) {
          setQueuedAction((q) => ({ ...q, [engine]: undefined }));
          await afterUpdate(engine);
        }
      } catch (err) {
        setFailures((f) => ({
          ...f,
          [engine]: { message: err instanceof Error ? err.message : String(err), action },
        }));
      }
    },
    [afterUpdate],
  );

  /** 取消正在跑的升级/回退：runUpdate/runRollback 的 promise 收尾会重拉，这里不重复 reload。 */
  const cancelRunning = useCallback(async (engine: EngineId, action: 'upgrade' | 'rollback'): Promise<void> => {
    try {
      await window.cyberslots.engineCliUpdateCancel(engine);
    } catch (err) {
      setFailures((f) => ({
        ...f,
        [engine]: { message: err instanceof Error ? err.message : String(err), action },
      }));
    }
  }, []);

  // 升级/回退状态推送（直接执行 + 排队收口 + 计划期变忙入队）：设置页仍挂载时接收。
  useEffect(() => {
    const off = window.cyberslots.onEngineCliUpdateDone?.((res) => {
      // 本实例发起的操作由 runUpdate/runRollback 收尾（它拿得到 IPC 返回值），且 runningHere
      // 会保留到重拉结束；这里再收一次会并发两路 afterUpdate。
      if (runningHere.current.has(res.engine)) return;
      // 排队回执不走 5s 终态去重，避免排队后快速收口的终态事件被吞。
      if (!res.queued && Date.now() - (settledAt.current[res.engine] ?? 0) < 5_000) return;
      applyTerminal(res);
      if (!res.queued) settledAt.current[res.engine] = Date.now();
      void settleAfterReload(res.engine);
    });
    return () => off?.();
  }, [applyTerminal, settleAfterReload]);

  return (
    <section data-settings-section>
      <div data-settings-section-title className="mb-2 flex items-center gap-2 text-[12px] font-semibold text-ink-soft">
        <span>{title ?? t('cliSectionTitle')}</span>
        <span className="min-w-0 flex-1" />
        <Tip
          content={
            savedRegistry
              ? t('cliRegistryBtnTipCustom', { url: savedRegistry })
              : detectedHost
                ? t('cliRegistryBtnTipDefaultWithHost', { host: detectedHost })
                : t('cliRegistryBtnTipDefault')
          }
          side="top"
          disabled={isAnyUpdating}
        >
          <button
            type="button"
            data-settings-hint={t('cliUpdateRegistryHint')}
            onClick={() => setRegistryDialogOpen(true)}
            disabled={isAnyUpdating}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-normal transition disabled:cursor-not-allowed disabled:opacity-40 ${
              savedHost
                ? 'border-accent/40 bg-accent/10 text-accent hover:bg-accent/15'
                : 'border-line text-ink-soft hover:bg-bg-hover'
            }`}
          >
            <Globe size={11} className="shrink-0" />
            <span className="max-w-[180px] truncate">
              {savedHost ? t('cliRegistryBtnCustom', { host: savedHost }) : t('cliRegistryBtn')}
            </span>
          </button>
        </Tip>
        <button
          type="button"
          onClick={() => void load(true)}
          // 升级期间禁止手动刷新：engineCliVersionsGet(true) 会再 spawn 一次 omp
          // `--version` / `update --check`，Windows 上会和替换 exe 的 rename 抢句柄。
          disabled={busy || isAnyUpdating}
          className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-0.5 text-[10.5px] font-normal text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
        >
          {busy ? <BrandSpinner size={11} color="var(--accent)" /> : <RefreshCw size={11} />}
          {t('cliCheckUpdates')}
        </button>
      </div>
      {hint && <p className="mb-2.5 text-[11.5px] leading-relaxed text-ink-faint">{hint}</p>}

      <div
        ref={listRef}
        aria-busy={checkingAll || rechecking.size > 0}
        className="overflow-hidden rounded-xl border border-line bg-bg-panel"
        onDragEnter={(e) => {
          if (dragIdRef.current) e.preventDefault();
        }}
        onDragOver={(e) => {
          if (!dragIdRef.current) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          previewMoveAt(e.clientY);
        }}
        onDrop={(e) => {
          if (!dragIdRef.current) return;
          e.preventDefault();
          commitDrag();
        }}
      >
        {displayList.length === 0 ? (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-ui text-ink-faint">
            {busy ? <BrandSpinner size={13} color="var(--accent)" /> : null}
            {t('cliLoading')}
          </div>
        ) : (
          displayList.map((info, i) => {
            const badge = STATE_BADGE[info.state];
            const live = progress[info.engine];
            // 排队升级被 flush 起来时，快照里的 updating 还没刷新（要等终态才重拉）：
            // 以实时进度为准把该行切到「升级中」，否则用户会一直看到「排队中」。
            const isUpdating = updating.has(info.engine) || (live !== undefined && live.phase !== 'done');
            const isRollingBack =
              rollingBack.has(info.engine) || (live !== undefined && live.action === 'rollback' && live.phase !== 'done');
            const isQueued = queued.has(info.engine) && !isUpdating;
            // 终态事件已到、快照重拉在途：入口先锁住，别让旧读数再触发一次安装。
            const isSettling = settling.has(info.engine);
            // 本轮检查是否覆盖这一行：标题栏「检查更新」= 全表；升级/排队收尾后的重拉
            // 只覆盖被操作的那一行（别的行保留读数，不被整表「检查中」淹没）。
            const isChecking = checkingAll || rechecking.has(info.engine);
            const failure = failures[info.engine];
            // 行下轻量回执（无新版或刚升级至高于实测基线版本）：与 failure 互斥。
            const note = notes[info.engine];
            const pct =
              live && live.receivedBytes != null && live.totalBytes
                ? Math.min(100, Math.max(0, Math.floor((live.receivedBytes / live.totalBytes) * 100)))
                : undefined;
            const liveObs = progressObservedRef.current[info.engine];
            const liveKey = live ? `${live.startedAt}|${live.updatedAt}|${live.receivedBytes ?? ''}` : '';
            const idleSec =
              live && liveObs && liveObs.key === liveKey ? Math.max(0, Math.floor((tickNow - liveObs.since) / 1000)) : 0;
            const progressStalled = Boolean(
              live && live.phase !== 'done' && (live.via === 'npm' || live.via === 'direct') && idleSec >= 15,
            );
            // 检查在途时锁住写入口：此刻的 state 还是上一轮读数，据此发起升级
            // 会用旧结论做破坏性动作（停引擎 + 替换 CLI）。
            const canUpdate =
              (info.state === 'outdated' || info.state === 'delegated') &&
              !isUpdating &&
              !isQueued &&
              !isSettling &&
              !isChecking;
            const dragging = dragId === info.engine;
            const off = info.state === 'not-installed';
            const hasCompatIssue = (compatByEngine?.[info.engine]?.length ?? 0) > 0;
            const primaryRollback = info.rollbackTargets?.[0];
            // 一键回退入口：仅在主进程确认存在可执行回退目标时出现；常态 hover 显形，兼容异常常驻显形（中性克制，避免误判出错）。
            const canRollback =
              Boolean(primaryRollback) &&
              !isUpdating &&
              !isQueued &&
              !isSettling &&
              !isChecking &&
              !off;
            const showSwitchRegistry =
              (info.state === 'ahead' || info.state === 'check-failed') &&
              (info.channel === 'npm' ||
                info.channel === 'npm-bun' ||
                info.channel === 'npm-external' ||
                Boolean(info.package));

            return (
              <div
                key={info.engine}
                data-engine-row={info.engine}
                ref={(el) => {
                  if (el) rowRefs.current.set(info.engine, el);
                  else rowRefs.current.delete(info.engine);
                }}
                draggable={dragArmedId === info.engine || dragId === info.engine}
                onDragStart={(e) => {
                  if (dragArmedIdRef.current !== info.engine && dragArmedId !== info.engine) {
                    e.preventDefault();
                    return;
                  }
                  dragIdRef.current = info.engine;
                  dragStartDraftRef.current = draftRef.current;
                  dropCommitted.current = false;
                  setDragId(info.engine);
                  if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData?.('text/plain', info.engine);
                    if (DRAG_BLANK_IMG) e.dataTransfer.setDragImage?.(DRAG_BLANK_IMG, 0, 0);
                  }
                }}
                onDragEnd={endDrag}
                onClick={() => {
                  if (!dragId && onOpenEngine) {
                    onOpenEngine(info.engine);
                  }
                }}
                className={`group/row transition ${i > 0 ? 'border-t border-line' : ''} ${
                  onOpenEngine ? 'cursor-pointer hover:bg-bg-hover/60' : ''
                } ${dragging ? 'relative z-10 opacity-70 bg-bg-hover shadow-lg' : ''} ${off ? 'opacity-60' : ''}`}
              >
                <div className={ROW_GRID_CLS}>
                  {/* 列 1：排序手柄（绝对居中，接入 Tip 组件） */}
                  <div className="flex w-[20px] shrink-0 items-center justify-center self-center">
                    <Tip content={t('engineOrderDrag')} side="top" disabled={dragId !== null}>
                      <div
                        data-drag-handle
                        className="group/drag flex h-6 w-5 items-center justify-center select-none text-ink-faint/50 hover:text-ink cursor-grab active:cursor-grabbing rounded hover:bg-bg-hover/60 transition"
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          e.stopPropagation();
                          dragArmedIdRef.current = info.engine;
                          setDragArmedId(info.engine);
                        }}
                        onPointerUp={() => {
                          if (dragIdRef.current) return;
                          dragArmedIdRef.current = null;
                          setDragArmedId(null);
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <GripVertical size={13} className="shrink-0 group-hover/drag:text-accent transition" />
                      </div>
                    </Tip>
                  </div>
                  {/* 列 2：引擎图标与名称 + 本端专有特色能力 */}
                  <div className="flex min-w-0 items-center gap-2.5">
                    <EngineIcon engine={info.engine} size={18} className="shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 leading-tight">
                        <span className="shrink-0 text-ui font-semibold text-ink">{ENGINE_LABELS[info.engine]}</span>
                        {hasCompatIssue && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />}
                      </div>
                      <div className="truncate text-[11px] leading-5 text-ink-faint" title={t(engineHintKey(info.engine))}>
                        {t(engineHintKey(info.engine))}
                      </div>
                    </div>
                  </div>

                  {/* 列 3：版本号（定宽 124px，左对齐） */}
                  <div className="flex w-[124px] shrink-0 min-w-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                    <span className="truncate text-ink-faint">{info.current ?? '—'}</span>
                    {/* 目标版本是「本轮查到的结论」：检查在途时不得把上一轮的 latest
                        当成这一轮的结果展示（否则「检查中」旁边仍写着旧目标）。 */}
                    {!isChecking && info.latest && info.state === 'outdated' && (
                      <>
                        <span className="shrink-0 text-ink-faint">→</span>
                        <span className="shrink-0 font-semibold text-accent">{info.latest}</span>
                      </>
                    )}
                    {!isChecking && info.latest && info.state !== 'outdated' && info.current !== info.latest && (
                      <span className="shrink-0 text-ink-faint/70">/ {info.latest}</span>
                    )}
                  </div>

                  {/* 列 4：渠道徽标（定宽 64px，居中对齐；锚定路径收进 Tip 与 title 属性） */}
                  <div className="flex w-[64px] shrink-0 items-center justify-center">
                    {info.channel && info.channel !== 'unknown' ? (
                      <Tip content={info.anchorEntry ?? t(CHANNEL_KEY[info.channel] ?? 'cliChannelUnknown')} disabled={!info.anchorEntry}>
                        <span
                          title={info.anchorEntry}
                          className={`inline-flex max-w-full items-center truncate rounded bg-bg-hover px-1.5 py-0.5 text-[9.5px] text-ink-faint cursor-help transition ${
                            isChecking ? 'opacity-50' : ''
                          }`}
                        >
                          {t(CHANNEL_KEY[info.channel] ?? 'cliChannelUnknown')}
                        </span>
                      </Tip>
                    ) : (
                      <span className="block w-full" aria-hidden="true" />
                    )}
                  </div>

                  {/* 列 5：状态徽标与操作区（定宽 156px，右对齐；契约 623 溢出兜底 + 单宽控件） */}
                  <div className="flex w-[156px] min-w-0 shrink-0 items-center justify-end gap-1.5 overflow-hidden">
                    {isUpdating ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-soft">
                        <BrandSpinner size={12} color="var(--accent)" />
                        {isRollingBack ? t('cliRollingBack') : t('cliUpdating')}
                      </span>
                    ) : isQueued ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-soft">
                        <BrandSpinner size={12} color="var(--accent)" />
                        {t('cliQueued')}
                      </span>
                    ) : isSettling ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-soft">
                        <BrandSpinner size={12} color="var(--accent)" />
                        {t('cliPhaseVerifying')}
                      </span>
                    ) : isChecking ? (
                      // 检查在途：上一轮的 unmanaged / outdated 都还是旧结论，一律不呈现。
                      // 升级中 / 排队中 / 校验中优先级更高（它们是在途动作，不是待查结论）。
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-soft">
                        <BrandSpinner size={12} color="var(--accent)" />
                        {t('cliChecking')}
                      </span>
                    ) : (
                      <>
                        {canRollback && primaryRollback && (
                          <Tip content={t('cliRollbackTip', { version: primaryRollback.version })} side="top">
                            <button
                              type="button"
                              aria-label={t('cliRollbackTip', { version: primaryRollback.version })}
                              data-rollback-btn={info.engine}
                              onClick={(e) => {
                                e.stopPropagation();
                                setPending({ mode: 'rollback', info, from: info.current });
                              }}
                              className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md transition ${
                                hasCompatIssue
                                  ? 'border border-line/80 bg-bg/75 text-ink-soft opacity-100 hover:border-ink-faint/40 hover:bg-bg-hover hover:text-ink'
                                  : 'text-ink-faint opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:bg-bg-active/60 hover:text-ink'
                              }`}
                            >
                              <RotateCcw size={11} />
                            </button>
                          </Tip>
                        )}
                        {canUpdate ? (
                          <Tip content={t('cliStateDelegated')} disabled={info.state !== 'delegated'} side="top">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPending({ mode: 'upgrade', info, from: info.current });
                              }}
                              className="min-w-0 truncate whitespace-nowrap rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] font-medium text-accent transition hover:bg-accent/20"
                            >
                              {info.state === 'delegated' ? t('cliCheckAndUpdate') : t('cliUpdate')}
                            </button>
                          </Tip>
                        ) : badge ? (
                          <Tip content={t(badge.key)} onlyOverflow side="top">
                            <span className={`inline-block min-w-0 max-w-full truncate rounded-md px-1.5 py-0.5 text-[10px] ${badge.cls}`}>
                              {t(badge.key)}
                            </span>
                          </Tip>
                        ) : (
                          <span className="text-[10.5px] text-ink-faint/70">
                            {info.state === 'unmanaged' ? t('cliManual') : ''}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* 升级进度：字节/速度/ETA 只在主进程观测得到时出现。
                    没有 total 时不画百分比（不确定态走固定宽度脉冲条）。 */}
                {isUpdating && live && (
                  <div className="px-4 pb-2.5 pl-[48px]" onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center gap-2">
                      <div
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct}
                        aria-valuetext={pct !== undefined ? `${pct}%` : t(PHASE_KEY[live.phase])}
                        className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-bg-hover"
                      >
                        <div
                          className={`h-full rounded-full bg-accent ${
                            pct !== undefined ? 'transition-[width] duration-200' : 'w-1/3 animate-pulse'
                          }`}
                          style={pct !== undefined ? { width: `${pct}%` } : undefined}
                        />
                      </div>
                      <span className="w-[34px] shrink-0 text-right font-mono text-[10px] tabular-nums text-ink-faint">
                        {pct !== undefined ? `${pct}%` : ''}
                      </span>
                    </div>
                    {/* 窄窗口必须允许换行：meta 项 + 取消按钮总宽可超过内容列，
                        取消入口不能被 overflow-hidden 裁掉。 */}
                    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] leading-4 text-ink-faint">
                      <span className="shrink-0">{t(PHASE_KEY[live.phase])}</span>
                      {live.via === 'direct' && (
                        <span className="shrink-0 rounded bg-accent/10 px-1 text-[9.5px] text-accent">
                          {t('cliDirectDownload')}
                        </span>
                      )}
                      {live.via === 'npm' && (
                        <span className="shrink-0 rounded bg-accent/10 px-1 text-[9.5px] text-accent">
                          {t('cliNpmInstall')}
                        </span>
                      )}
                      {/* npm 通道的字节数是 npm debug 日志量（非 TTY 下 npm 唯一可观测活动），
                          不是下载量：只展示「仍在动」与活动速率，绝不折算百分比。 */}
                      {live.via === 'npm' && live.receivedBytes != null && (
                        <span className="shrink-0 font-mono tabular-nums">
                          {t('cliNpmActivity', { size: fmtBytes(live.receivedBytes) })}
                        </span>
                      )}
                      {live.via !== 'npm' && live.receivedBytes != null && live.totalBytes != null && (
                        <span className="shrink-0 font-mono tabular-nums">
                          {fmtBytes(live.receivedBytes)} / {fmtBytes(live.totalBytes)}
                        </span>
                      )}
                      {live.bytesPerSec != null && live.bytesPerSec > 0 && !progressStalled && (
                        <span className="shrink-0 font-mono tabular-nums">{fmtBytes(live.bytesPerSec)}/s</span>
                      )}
                      {live.etaMs != null && live.etaMs > 0 && !progressStalled && (
                        <span className="shrink-0">{fmtEta(t, live.etaMs)}</span>
                      )}
                      {progressStalled && (
                        <span className="shrink-0 text-warn">{t('cliNpmStalledWait', { sec: idleSec })}</span>
                      )}
                      {live.resumedFrom != null && live.resumedFrom > 0 && (
                        <span className="shrink-0">{t('cliProgressResumed', { size: fmtBytes(live.resumedFrom) })}</span>
                      )}
                      {/* 校验/安装阶段取消会落在「旧文件已移走、新文件未就位」的窗口里，
                          直接不给入口（主进程也会拒绝）。 */}
                      {live.phase !== 'verifying' && live.phase !== 'installing' && (
                        <button
                          type="button"
                          onClick={() => void cancelRunning(info.engine, isRollingBack ? 'rollback' : 'upgrade')}
                          className="ml-auto shrink-0 rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover"
                        >
                          {isRollingBack ? t('cliCancelRollback') : t('cliCancelUpdate')}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* 排队说明 + 取消：引擎忙时入队，回合收尾后自动执行。
                    必须给取消入口 —— 用户点完可能改主意，或不想在某个时刻被停引擎。 */}
                {isQueued && (
                  <div className="flex items-center gap-2 px-4 pb-2.5 pl-[48px] text-[10.5px] leading-4 text-ink-faint" onClick={(e) => e.stopPropagation()}>
                    <span className="min-w-0 flex-1">
                      {queuedRollingBack.has(info.engine) || queuedAction[info.engine] === 'rollback'
                        ? t('cliQueuedRollbackHint')
                        : t('cliQueuedHint')}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        void cancelQueued(
                          info.engine,
                          queuedRollingBack.has(info.engine) || queuedAction[info.engine] === 'rollback'
                            ? 'rollback'
                            : 'upgrade',
                        )
                      }
                      className="shrink-0 rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover"
                    >
                      {t('cliQueueCancel')}
                    </button>
                  </div>
                )}

                {/* 不可升级原因（原生安装 / 非 npm 全局根）——如实说明而非藏按钮。
                    检查在途时藏起来：上一轮的原因与「检查中」自相矛盾（用户报障场景）。 */}
                {info.reason && !isUpdating && !isChecking && (
                  <div className="px-4 pb-2 pl-[48px] text-[10.5px] leading-4 text-ink-faint">
                    <span>{info.reason}</span>
                    {showSwitchRegistry && (
                      <button
                        type="button"
                        disabled={isAnyUpdating}
                        onClick={(e) => {
                          e.stopPropagation();
                          setRegistryDialogOpen(true);
                        }}
                        className="ml-1.5 inline font-medium text-accent transition hover:underline disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {t('cliSwitchRegistryLink')}
                      </button>
                    )}
                  </div>
                )}

                {/* 就地失败详情：不自动消失，配重试（分片已保留时是「继续下载」）。 */}
                {failure && !isUpdating && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className={
                      failure.cancelled
                        ? 'mx-4 mb-2.5 rounded-lg border border-line bg-bg-hover/40 px-2.5 py-2'
                        : 'mx-4 mb-2.5 rounded-lg border border-err/30 bg-err/5 px-2.5 py-2'
                    }
                  >
                    <div className="mb-1 flex items-center gap-2">
                      <span
                        className={
                          failure.cancelled
                            ? 'text-[11px] font-medium text-ink-soft'
                            : 'text-[11px] font-medium text-err'
                        }
                      >
                        {failure.cancelled
                          ? t('cliUpdateCancelled')
                          : failure.action === 'rollback'
                            ? t('cliRollbackFailed')
                            : t('cliUpdateFailed')}
                      </span>
                      <span className="min-w-0 flex-1" />
                      {failure.code === 'version-unchanged' ? (
                        // 新文件已就位、只是被别处遮蔽：再下一次 214MB 也没用。
                        <button
                          type="button"
                          onClick={() => {
                            setFailures((f) => ({ ...f, [info.engine]: undefined }));
                            void afterUpdate(info.engine);
                          }}
                          disabled={isSettling || isChecking}
                          className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                        >
                          {t('cliRecheck')}
                        </button>
                      ) : failure.action === 'rollback' ? (
                        primaryRollback && (
                          <button
                            type="button"
                            onClick={() =>
                              setPending({
                                mode: 'rollback',
                                info,
                                from: info.current,
                                initialRollbackVersion: failure.targetVersion,
                              })
                            }
                            disabled={isSettling || isChecking}
                            className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                          >
                            {t('cliRetry')}
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            setPending({ mode: 'upgrade', info, from: info.current, resume: failure.resumable })
                          }
                          disabled={isSettling || isChecking}
                          className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                        >
                          {failure.resumable ? t('cliResumeAction') : t('cliRetry')}
                        </button>
                      )}
                      <IconButton
                        bare
                        label={t('cliDismiss')}
                        onClick={() => setFailures((f) => ({ ...f, [info.engine]: undefined }))}
                        className="rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                      >
                        <span className="text-[13px] leading-none">×</span>
                      </IconButton>
                    </div>
                    {failure.resumable && failure.partialBytes != null && failure.totalBytes != null && (
                      <div className="mb-1 font-mono text-[10px] tabular-nums text-ink-faint">
                        {t('cliResumeHint', {
                          done: fmtBytes(failure.partialBytes),
                          total: fmtBytes(failure.totalBytes),
                          pct: Math.min(
                            100,
                            Math.max(0, Math.floor((failure.partialBytes / failure.totalBytes) * 100)),
                          ),
                        })}
                      </div>
                    )}
                    <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] leading-4 text-ink-soft">
                      {failure.message}
                    </pre>
                  </div>
                )}

                {/* 行下轻量回执：更新器无新版，或刚升级至高于实测基线版本后的就地微条。
                    above-baseline 需等 isSettling 结束后按真实 rollbackTargets 决定措辞，绝不空口承诺「可随时回退」。 */}
                {note && !isUpdating && !(note.kind === 'above-baseline' && isSettling) && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="mx-4 mb-2.5 flex items-center gap-2 rounded-lg border border-line bg-bg-hover/40 px-2.5 py-2"
                  >
                    <span className="min-w-0 flex-1 text-[10.5px] leading-4 text-ink-soft">
                      {note.kind === 'unchanged'
                        ? t('cliUpdaterNoNewVersion', { version: note.version })
                        : canRollback && primaryRollback
                          ? t('cliUpgradedAboveBaseline', { version: note.version, tested: note.tested ?? '' })
                          : t('cliUpgradedAboveBaselineNoRollback', {
                              version: note.version,
                              tested: note.tested ?? '',
                            })}
                    </span>
                    {note.kind === 'above-baseline' && canRollback && primaryRollback && (
                      <button
                        type="button"
                        onClick={() => setPending({ mode: 'rollback', info, from: info.current })}
                        className="shrink-0 whitespace-nowrap rounded-md border border-line px-1.5 py-0.5 text-[10px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                      >
                        {t('cliRollbackBtn', { version: primaryRollback.version })}
                      </button>
                    )}
                    <IconButton
                      bare
                      label={t('cliDismiss')}
                      onClick={() => setNotes((n) => ({ ...n, [info.engine]: undefined }))}
                      className="rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <span className="text-[13px] leading-none">×</span>
                    </IconButton>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <p className="mt-2 text-[11px] leading-5 text-ink-faint">
        {t('cliSectionHint')}
        {/* 可更新计数也是上一轮结论：检查在途先收起，等新快照落定再一次性给出。 */}
        {!checkingAll && updatable.length > 0 && (
          <span className="text-warn"> {t('cliUpdatableCount', { n: updatable.length })}</span>
        )}
      </p>

      <EngineCliRegistryDialog
        open={registryDialogOpen}
        savedRegistry={savedRegistry}
        detectedRegistry={detectedRegistry}
        disabled={isAnyUpdating}
        onSave={handleSaveRegistry}
        onClose={() => setRegistryDialogOpen(false)}
      />

      <EngineCliUpdateDialog
        open={pending !== null}
        mode={pending?.mode ?? 'upgrade'}
        info={pending?.info}
        from={pending?.from}
        confirmLabel={pending?.resume ? t('cliResumeAction') : undefined}
        initialRollbackVersion={pending?.initialRollbackVersion}
        onCancel={() => setPending(null)}
        onConfirm={(engine) => void runUpdate(engine)}
        onConfirmRollback={(engine, targetVersion) => void runRollback(engine, targetVersion)}
      />
    </section>
  );
}

/** ETA 文案：分钟级给「m 分 s 秒」，一分钟内只给秒。 */
function fmtEta(t: ReturnType<typeof useT>, ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m <= 0) return t('cliProgressEtaSec', { s });
  return s > 0 ? t('cliProgressEtaMinSec', { m, s }) : t('cliProgressEtaMin', { m });
}
