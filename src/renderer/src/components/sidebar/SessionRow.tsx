/**
 * SessionRow — 侧栏会话行（含分支嵌套、树形导轨、行尾单槽位状态、右键上下文菜单
 * 与 F2 原位重命名）。从 `Sidebar.tsx` 拆出的叶子模块（契约 448 / 452）。
 *
 * 几何红线（契约 157 / 291）原封不动：
 *   · 行首图标一律走 `SidebarLeadSlot` / `LEAD_SLOT_CLS` 单一真源（15px 定宽 +
 *     18px 定高），图标中心恒在 23.5px、文字首字恒在 39px；
 *   · 分支导轨 `RAIL_BASE_X=15 / RAIL_STEP=24 / RAIL_LEAD_W=9` 常量与绘制顺序不动；
 *   · 行尾维持 `w-6` 定宽**单槽位**原位置换（状态/时间 ↔ 归档按钮），不做行尾多元素共存。
 */

import {
  Fragment,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { Archive, Check, ChevronRight, CircleAlert, CircleHelp, GitBranch, Lock, MessagesSquare, Pencil, Pin, PinOff, Unlock } from 'lucide-react';

import { timeAgo } from '@shared/format';
import { isHostRaceBadgeDismissed, type RaceViewModel } from '@shared/raceViewModel';
import {
  NO_HOST_RACE as NO_HOST_RACE_SUMMARY,
  isSessionUnreadVisible,
  resolveSessionActivity,
  type HostRaceSummary,
  type SessionActivitySnapshot,
} from '@shared/sessionActivity';
import type { SessionMeta } from '@shared/types';

import { useChatStore } from '../../store/chatStore';
import { runSingleSessionArchive } from '../../store/chatStoreManageActions';
import { useSidebarLayoutStore } from '../../store/sidebarLayoutStore';
import { useEscClose } from '../../hooks/useEscClose';
import { useRaceStore } from '../../store/raceStore';
import { useRaceRailDismissed } from '../../store/raceRailDismiss';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { startSessionNodeDrag } from '../../utils/sessionDrag';
import {
  useHostRaceSummary,
  useSessionActivity,
  useSessionActivityWithSidechat,
} from '../../hooks/useSessionActivity';
import { useT } from '../../i18n';
import { EngineIcon } from '../EngineIcon';
import { RaceHorse } from '../RaceHorse';
import PlanetOrbit from '../PlanetOrbit';
import { Tip } from '../Tip';
import PopoverSurface from '../PopoverSurface';
import { BrandSpinner } from '../brand';
import {
  EMPTY_RACES,
  RAIL_BASE_X,
  RAIL_LEAD_W,
  RAIL_LINE_COLOR,
  RAIL_STEP,
  arrange,
  computeTreeRailLines,
  formatSidebarSessionTitle,
  hostRaceState,
  indexRacesByHost,
  type ArrangedRow,
  type HostRaceState,
  type RailLine,
} from './sidebarModel';

export { arrange, computeTreeRailLines };
export type { ArrangedRow, RailLine };

/** 侧栏首列图标定宽插槽基类 —— 侧栏所有行首图标几何契约的单一真源：
 *  · w-[15px] 定宽：图标中心相对卡片恒为 px-2(8) + 7.5 = 15.5px，与导轨干线线体中心
 *    （RAIL_BASE_X=15 + 0.5px 线宽之半）严格同轴（残差 0.0px，几何契约见 arrange.test）；
 *    组头/底栏（外层 px-2 + 内层 px-2）与卡片（nav px-2 + 卡片 px-2）同为 16px 左基线
 *    → 全列图标中心 23.5px / 文字首字 39px 双轴绝对贯通。
 *  · h-[18px] 定高 + self-center：items-baseline 卡内垂直居中不漂移，且永不撑高行
 *    （text-ui 13/20 行高恒主导）。
 *  · relative：为 orbit 星芒公转（PlanetOrbit absolute inset-0）提供定位锚。
 *  折叠箭头是交互按钮（hover 双态 / stopPropagation / Tip），不合入组件 ——
 *  用本常量合并类名保持同一几何。 */
export const LEAD_SLOT_CLS = 'relative flex h-[18px] w-[15px] shrink-0 self-center items-center justify-center';

/** 侧栏首列图标插槽：children 放图标（自带 text-* 色调与尺寸）；
 *  orbit=true 挂载星芒公转（组头折叠在跑语义）；
 *  hoverFade=true 悬浮原位淡入（依赖会话卡片 group 类，仅卡内可用）。 */
export function SidebarLeadSlot({
  children,
  orbit = false,
  hoverFade = false,
  className = '',
}: {
  children?: React.ReactNode;
  orbit?: boolean;
  hoverFade?: boolean;
  className?: string;
}): JSX.Element {
  return (
    <span
      className={`${LEAD_SLOT_CLS} ${hoverFade ? 'opacity-0 transition-opacity duration-150 group-hover:opacity-100' : ''} ${className}`}
    >
      {children}
      {orbit && <PlanetOrbit targetSize={15} orbitRadius={11} starSizes={[2.2, 1.7, 1.4]} />}
    </span>
  );
}

/** 桌面端侧栏分支导轨组件：纯 CSS 极淡微墨色引线，柔和展现父子兄弟层级脉络 */
export function SessionBranchRail({ lines }: { lines: RailLine[] }): JSX.Element | null {
  if (!lines || lines.length === 0) return null;

  return (
    <div
      className="pointer-events-none absolute inset-y-0 left-0 select-none overflow-visible"
      aria-hidden="true"
    >
      {lines.map((line) => {
        const x = RAIL_BASE_X + (line.level - 1) * RAIL_STEP;

        if (line.kind === 'pass') {
          // 祖先贯穿直垂线：自行顶至行底无缝纵穿
          return (
            <span
              key={`pass-${line.level}`}
              className="absolute inset-y-0 w-px"
              style={{
                left: x,
                background: RAIL_LINE_COLOR,
              }}
            />
          );
        }

        // 分支接入引线（带 9px 饱满流线大圆角与平直引线平齐对接缩进卡片左边缘）
        return (
          <Fragment key={`branch-${line.level}`}>
            {/* 上半段垂直线：自上一行/父行垂下至拐角上端 (y = 8px) */}
            <span
              className="absolute top-0 w-px"
              style={{
                left: x,
                height: 8,
                background: RAIL_LINE_COLOR,
              }}
            />
            {/* 拐弯圆角弧线与横向引线：自 y=7px 至 y=16px（行中心，精准平齐对接缩进卡片左边缘，9px 饱满流线弧角） */}
            <span
              className="absolute rounded-bl-[9px]"
              style={{
                left: x,
                top: 7,
                width: RAIL_LEAD_W,
                height: 9,
                borderLeft: `1px solid ${RAIL_LINE_COLOR}`,
                borderBottom: `1px solid ${RAIL_LINE_COLOR}`,
              }}
            />
            {/* 下半段垂直线：若后续仍有同级兄弟，自 y=15px 垂直延伸至行底以接力下一行 */}
            {line.continueDown && (
              <span
                className="absolute bottom-0 w-px"
                style={{
                  left: x,
                  top: 15,
                  background: RAIL_LINE_COLOR,
                }}
              />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * 父分支展开且下方紧邻子行时，从折叠箭头中心向下引出 1px 微导轨，无缝衔接下一行干线。
 * **必须画在卡片层内**（卡片子节点），避免被卡片自身 active/hover 背景按树序盖掉。
 */
export function SessionBranchConnector(): JSX.Element {
  return (
    <span
      data-rail-connector=""
      className="pointer-events-none absolute w-px"
      style={{
        left: RAIL_BASE_X,
        top: 22,
        bottom: 0,
        background: RAIL_LINE_COLOR,
      }}
      aria-hidden="true"
    />
  );
}

/** 树行 15px 折叠小箭头（契约 291：与导轨干线 X=15.5px 同轴对齐）。 */
export function SessionBranchChevron({
  collapsed,
  ariaLabel,
  tip,
  onToggle,
}: {
  collapsed: boolean;
  ariaLabel?: string;
  tip?: string;
  onToggle: (e: ReactMouseEvent<HTMLButtonElement>) => void;
}): JSX.Element {
  const btn = (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onToggle(e);
      }}
      aria-label={ariaLabel}
      className={`${LEAD_SLOT_CLS} rounded transition ${
        collapsed
          ? 'text-accent hover:bg-accent-soft/40'
          : 'text-ink-faint hover:bg-bg-active hover:text-ink'
      }`}
    >
      <ChevronRight size={11} className={`transition-transform ${collapsed ? '' : 'rotate-90'}`} />
    </button>
  );
  return tip ? <Tip content={tip}>{btn}</Tip> : btn;
}

/**
 * 桌面端会话树通用行架（外层透明轨槽 + 缩进交互卡片 + 连接线，契约 157）：
 * 侧栏 `SessionRow`、会话选择器与自动任务已绑定目标树共用同一几何与层叠契约。
 */
export function SessionTreeRowShell({
  sessionId,
  depth,
  railLines,
  hasChildren = false,
  childrenCollapsed = false,
  hasChildRowBelow = false,
  cardRef,
  cardClassName,
  onClick,
  onContextMenu,
  draggable,
  onMouseDownCapture,
  onDragStart,
  children,
}: {
  sessionId?: string;
  depth: number;
  railLines?: RailLine[];
  hasChildren?: boolean;
  childrenCollapsed?: boolean;
  hasChildRowBelow?: boolean;
  cardRef?: RefObject<HTMLDivElement>;
  cardClassName: string;
  onClick?: () => void;
  onContextMenu?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  draggable?: boolean;
  onMouseDownCapture?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onDragStart?: (e: ReactDragEvent<HTMLDivElement>) => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <div
      data-session-id={sessionId}
      className="relative flex w-full min-w-0"
    >
      {railLines && railLines.length > 0 && <SessionBranchRail lines={railLines} />}
      <div
        ref={cardRef}
        draggable={draggable}
        onMouseDownCapture={onMouseDownCapture}
        onDragStart={onDragStart}
        onClick={onClick}
        onContextMenu={onContextMenu}
        style={{ marginLeft: depth > 0 ? `${depth * RAIL_STEP}px` : undefined }}
        className={cardClassName}
      >
        {hasChildren && !childrenCollapsed && hasChildRowBelow && <SessionBranchConnector />}
        {children}
      </div>
    </div>
  );
}

/** 赛马状态索引（宿主会话 id → 名下赛马组）：侧栏顶层一次预聚合，行/组头 O(1) 查表。
 *  没有 provider（单测直挂 SessionRow / 组件被独立复用）时回落逐行订阅 store。 */
export const SidebarRaceIndexContext = createContext<ReadonlyMap<string, RaceViewModel[]> | null>(null);

/** 赛马索引：优先用顶层 provider 预聚合的 Map；没有 provider 时回落一次本地聚合
 *  （单测直挂子组件 / 组件被独立复用）。有 provider 时选择器恒返回同一空表引用，
 *  不再订阅 races 的整表变化。 */
export function useSidebarRaceIndex(): ReadonlyMap<string, RaceViewModel[]> {
  const index = useContext(SidebarRaceIndexContext);
  const races = useRaceStore((s) => (index ? EMPTY_RACES : s.races));
  return useMemo(() => index ?? indexRacesByHost(races), [index, races]);
}

/** 宿主会话名下的赛马状态（有索引时查表，无索引时按宿主过滤一次）。 */
export function useHostRaces(hostId: string): HostRaceState {
  const index = useSidebarRaceIndex();
  return useMemo(() => hostRaceState(index.get(hostId)), [index, hostId]);
}

/** 渲染 arrange() 的扁平行，并支持折叠嵌套子分支。父行左侧出现小箭头，
 *  点击收起/展开其全部后代；折叠态仅存内存，不持久化。 */
export function ArrangedRows({ rows, activeSessionId, onSelect, depthOffset = 0, reveal = null }: {
  rows: ArrangedRow[];
  activeSessionId: string | null | undefined;
  onSelect: (id: string) => void;
  depthOffset?: number;
  /** 侧栏定位请求：目标行被嵌套折叠遮住时展开其祖先链。 */
  reveal?: { sessionId: string; nonce: number } | null;
}): JSX.Element {
  // 嵌套分支折叠集合上收到 sidebarLayoutStore：渲染与 Alt 导航序列读同一份真值，
  // 折叠父行后其后代不再被快捷键命中（原先封在组件本地 state，导航看不见）。
  const collapsed = useSidebarLayoutStore((s) => s.collapsedBranches);
  const toggleBranchCollapsed = useSidebarLayoutStore((s) => s.toggleBranchCollapsed);
  const expandBranches = useSidebarLayoutStore((s) => s.expandBranches);
  const revealHandled = useRef(0);
  // 定位请求：目标在本组件行序列里才展开其祖先（只移除祖先 id，不动用户其他
  // 折叠）。目标未渲染（分组分页切片外 / 被筛选）时不记 nonce，rows 变化后再试。
  useEffect(() => {
    if (!reveal || reveal.nonce === revealHandled.current) return;
    const idx = rows.findIndex((r) => r.meta.id === reveal.sessionId);
    if (idx < 0) return;
    revealHandled.current = reveal.nonce;
    const stack: { id: string; depth: number }[] = [];
    let ancestors: string[] = [];
    for (let i = 0; i <= idx; i++) {
      const r = rows[i]!;
      while (stack.length && stack[stack.length - 1]!.depth >= r.depth) stack.pop();
      if (i === idx) {
        ancestors = stack.map((s) => s.id);
        break;
      }
      stack.push({ id: r.meta.id, depth: r.depth });
    }
    if (!ancestors.length) return;
    expandBranches(ancestors);
  }, [reveal, rows, expandBranches]);
  const toggleChildren = (id: string): void => toggleBranchCollapsed(id);
  // 深度栈判定隐藏：任一祖先被收起则本行不渲染（隐藏行仍入栈，后代保持隐藏）。
  const stack: { depth: number; collapsed: boolean }[] = [];
  const items: { row: ArrangedRow; rowIndex: number; hasChildren: boolean; childrenCollapsed: boolean }[] = [];
  rows.forEach((row, i) => {
    while (stack.length && stack[stack.length - 1]!.depth >= row.depth) stack.pop();
    const hidden = stack.some((e) => e.collapsed);
    const childrenCollapsed = collapsed.has(row.meta.id);
    const hasChildren = i + 1 < rows.length && rows[i + 1]!.depth > row.depth;
    if (!hidden) items.push({ row, rowIndex: i, hasChildren, childrenCollapsed });
    stack.push({ depth: row.depth, collapsed: childrenCollapsed });
  });
  const railLinesList = computeTreeRailLines(items, depthOffset);
  /** 折叠父行的「当前会话在下面」判定：后代里是否有激活会话（承接底色，防视觉失踪）。 */
  const hasActiveDescendant = (rowIndex: number): boolean => {
    if (!activeSessionId) return false;
    const depth = rows[rowIndex]!.depth;
    for (let j = rowIndex + 1; j < rows.length; j++) {
      if (rows[j]!.depth <= depth) break;
      if (rows[j]!.meta.id === activeSessionId) return true;
    }
    return false;
  };
  return (
    <>
      {items.map(({ row, rowIndex, hasChildren, childrenCollapsed }, i) => {
        const hasChildRowBelow =
          i + 1 < items.length &&
          items[i + 1]!.row.depth + depthOffset > row.depth + depthOffset;
        return (
          <SessionRow
            key={row.meta.id}
            meta={row.meta}
            depth={row.depth + depthOffset}
            // 分支判定用 arrange 的实时嵌套深度而非 meta.parentId：父归档或被筛选
            // 器隐藏后挂到最近可见祖先下（仍 depth>0、当分支看待）；整链不可见才兜底
            // root。字段不变、层级在变。
            isBranch={row.depth > 0}
            active={row.meta.id === activeSessionId}
            onClick={() => onSelect(row.meta.id)}
            hasChildren={hasChildren}
            childrenCollapsed={childrenCollapsed}
            hasActiveDescendant={childrenCollapsed && hasActiveDescendant(rowIndex)}
            onToggleChildren={() => toggleChildren(row.meta.id)}
            railLines={railLinesList[i]}
            hasChildRowBelow={hasChildRowBelow}
          />
        );
      })}
    </>
  );
}

/** 导出供单测（同 RowIndicator）：层叠/缩进契约（卡片缩进、导轨外置、连接线在卡片层内）
 *  只能在真实 DOM 结构上钉住 —— 纯函数几何测试覆盖不到绘制顺序。 */
export function SessionRow({
  meta,
  depth,
  isBranch,
  active,
  onClick,
  hasChildren,
  childrenCollapsed,
  hasActiveDescendant = false,
  onToggleChildren,
  railLines,
  hasChildRowBelow,
}: {
  meta: SessionMeta;
  depth: number;
  /** 是否作为分支行渲染（arrange 实时嵌套深度 > 0）。 */
  isBranch: boolean;
  active: boolean;
  onClick: () => void;
  hasChildren?: boolean;
  childrenCollapsed?: boolean;
  /** 子分支被折叠且其后代含当前激活会话 → 父行挂承接底色（防当前会话视觉失踪）。 */
  hasActiveDescendant?: boolean;
  onToggleChildren?: () => void;
  railLines?: RailLine[];
  hasChildRowBelow?: boolean;
}): JSX.Element {
  const t = useT();
  const archiveSession = useChatStore((s) => s.archiveSession);
  // 统一裁决：行状态/归档闸口只认共享快照；赛马徽标只用低频 host summary，
  // 最近一场 prompt 由 selector 返回字符串（latestId 换场即刷新，不订阅整张 RaceViewModel）。
  const { activity, hostSidechat } = useSessionActivityWithSidechat(meta.id);
  const hostRace = useHostRaceSummary(meta.id);
  const dismissedRaceSig = useRaceRailDismissed(meta.id);
  const raceBadgeDismissed = useRaceStore((s) =>
    hostRace.hasRace && dismissedRaceSig
      ? isHostRaceBadgeDismissed(s.races, meta.id, dismissedRaceSig, hostRace.latestId)
      : false,
  );
  const hasRace = hostRace.hasRace && !raceBadgeDismissed;
  const raceActive = hostRace.latestActive;
  const latestRaceId = hostRace.latestId;
  const latestRacePrompt = useRaceStore((s) =>
    hasRace && latestRaceId ? (s.races[latestRaceId]?.prompt ?? '') : '',
  );
  const showSidechatBadge = hostSidechat.hasAttentionOrUnread;
  const sidechatBadgeTone = hostSidechat.hasAwaiting
    ? 'text-warn'
    : hostSidechat.hasError
      ? 'text-err'
      : 'text-accent';
  const sidechatBadgeDot = hostSidechat.hasAwaiting
    ? 'bg-warn animate-pulse'
    : hostSidechat.hasError
      ? 'bg-err'
      : hostSidechat.hasUnread
        ? 'bg-accent'
        : null;
  const sidechatBadgeTip = hostSidechat.hasAwaiting
    ? t('sidechatBadgeAwaitingTip')
    : hostSidechat.hasError
      ? t('sidechatBadgeErrorTip')
      : hostSidechat.hasRunning && hostSidechat.hasUnread
        ? t('sidechatBadgeRunningAndUnreadTip')
        : hostSidechat.hasUnread
          ? t('sidechatBadgeUnreadTip')
          : t('sidechatBadgeRunningTip');
  const blocked = activity.archiveBlocked;
  const archiveTitle = meta.locked
    ? t('archiveBlockedLocked')
    : activity.raceActive
      ? t('archiveBlockedRace')
      : activity.sidechatActive
        ? t('archiveBlockedSidechat')
        : meta.status === 'awaiting'
          ? t('archiveBlockedAwaiting')
          : meta.status === 'starting' || (activity.inFlight && meta.status !== 'running')
            ? t('archiveBlockedStarting')
            : meta.status === 'running'
              ? t('archiveBlockedRunning')
              : undefined;
  // 隔离 worktree 待合流状态（分支徽标高亮数据源）：冲突中（merging）琥珀、
  // 有待合流提交或未提交改动（ahead/dirty）金色、干净/无数据中性灰。表更新时
  // 只有本会话条目引用变化才触发本行重渲染（zustand selector 引用比较）。
  const wtPending = useChatStore((s) => (meta.worktree ? s.worktreePending[meta.id] : undefined));
  const wtConflict = !!wtPending?.merging;
  const wtHasWork = !wtConflict && !!wtPending && (wtPending.ahead > 0 || !!wtPending.dirty);
  // 待合流色调（分支徽标底衬/取色数据源）：冲突中（merging）琥珀、
  // 有待合流提交或未提交改动（ahead/dirty）金色、干净或其他一律无色调。
  const wtTone: 'conflict' | 'pending' | null = wtConflict ? 'conflict' : wtHasWork ? 'pending' : null;
  const wtTip = (() => {
    const base = t('worktreeBranchTip', { branch: meta.worktree?.branch ?? '' });
    if (!wtPending) return base;
    const bits: string[] = [];
    if (wtPending.ahead > 0) bits.push(t('worktreeTipAhead', { n: wtPending.ahead }));
    if (wtPending.dirty) bits.push(t('worktreeTipDirty'));
    const suffix = wtConflict ? t('worktreeTipConflict') : bits.join(t('worktreeTipJoin'));
    return suffix ? `${base}${suffix}` : base;
  })();
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  // —— 右键上下文菜单（**目标行矩形锚定** PopoverSurface）——
  // 契约「文件树与上下文浮层菜单防遮挡与锚定规范」：菜单任何时候都不得遮挡目标行，
  // 向下展开锚在行底边下方、向上翻转锚在行顶边上方，两向均留 4px 间隙。
  const [ctxOpen, setCtxOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  useEscClose(ctxOpen, () => setCtxOpen(false));
  // 归档在菜单内的一次性确认态（与行内二段确认同语义，不共用计时器）。
  const [ctxConfirmArchive, setCtxConfirmArchive] = useState(false);
  // —— F2 / 菜单「重命名」的原位内联编辑 ——
  const [renaming, setRenaming] = useState(false);
  const sessionLinkEnabled = useSessionLinkStore((s) => s.settings.enabled);
  const rowDragAllowedRef = useRef(true);
  const [draft, setDraft] = useState(meta.title);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameCancelled = useRef(false);
  // 只对命中的行产生一次引用变化（其余行选择器恒 null，不重渲染）。
  const renameRequest = useSidebarLayoutStore((s) =>
    s.sidebarRenameRequest?.sessionId === meta.id ? s.sidebarRenameRequest : null,
  );

  useEffect(() => {
    if (!renameRequest) return;
    renameCancelled.current = false;
    setDraft(meta.title);
    setRenaming(true);
  }, [renameRequest, meta.title]);

  useEffect(() => {
    if (!renaming) return;
    const id = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [renaming]);

  // 侧栏不提供删除 — 只能归档；彻底删除去「已归档」页操作。
  const onArchive = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (blocked) return;
    if (!confirming) {
      // 二段确认：第一次点击进入确认态（3 秒内再点才真正归档）。
      setConfirming(true);
      timer.current = setTimeout(() => setConfirming(false), 3000);
      return;
    }
    clearTimeout(timer.current);
    setConfirming(false);
    runSingleSessionArchive(archiveSession, meta.id, true);
  };

  const startRename = (): void => {
    setCtxOpen(false);
    renameCancelled.current = false;
    setDraft(meta.title);
    setRenaming(true);
  };

  const commitRename = (): void => {
    const next = draft.trim();
    setRenaming(false);
    if (!next || next === meta.title) return;
    void useChatStore.getState().renameSession(meta.id, next);
  };

  const cancelRename = (): void => {
    renameCancelled.current = true;
    setDraft(meta.title);
    setRenaming(false);
  };

  const onRenameBlur = (): void => {
    if (renameCancelled.current) {
      renameCancelled.current = false;
      return;
    }
    commitRename();
  };

  // 行级动作（右键菜单四项）：一律走 store 的单例 action，不在行内另存副本。
  const onMenuPin = (): void => {
    setCtxOpen(false);
    void useChatStore.getState().pinSession(meta.id, !meta.pinned);
  };
  const onMenuLock = (): void => {
    setCtxOpen(false);
    void useChatStore.getState().lockSession(meta.id, !meta.locked);
  };
  const onMenuArchive = (): void => {
    if (blocked) return;
    if (!ctxConfirmArchive) {
      setCtxConfirmArchive(true);
      return;
    }
    setCtxOpen(false);
    setCtxConfirmArchive(false);
    runSingleSessionArchive(archiveSession, meta.id, true);
  };

  const menuItemCls =
    'flex w-full items-center gap-2 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-left text-ui transition';

  return (
    <>
      <SessionTreeRowShell
      sessionId={meta.id}
      depth={depth}
      railLines={railLines}
      hasChildren={hasChildren}
      childrenCollapsed={childrenCollapsed}
      hasChildRowBelow={hasChildRowBelow}
      cardRef={cardRef}
      draggable={!renaming && sessionLinkEnabled}
      onMouseDownCapture={(e) => {
        const el = e.target as HTMLElement | null;
        rowDragAllowedRef.current = !el?.closest('button, input, textarea, [data-no-row-drag]');
      }}
      onDragStart={(e) => {
        if (renaming || !sessionLinkEnabled || !rowDragAllowedRef.current) {
          e.preventDefault();
          return;
        }
        const el = e.target as HTMLElement | null;
        if (el?.closest('button, input, textarea, [data-no-row-drag]')) {
          e.preventDefault();
          return;
        }
        startSessionNodeDrag(e, meta, formatSidebarSessionTitle(meta.title) || meta.title, 'sidebar');
      }}
      onClick={onClick}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setCtxConfirmArchive(false);
        setCtxOpen(true);
      }}
      cardClassName={`group relative flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 rounded-md py-1.5 pl-2 pr-1 text-ui text-ink transition-colors ${
        active
          ? 'bg-bg-active font-medium shadow-sm'
          : ctxOpen
            ? 'bg-bg-hover'
            : hasActiveDescendant
              ? 'bg-bg-active/55 hover:bg-bg-hover'
              : 'hover:bg-bg-hover'
      }`}
    >
      {/* 嵌套子分支折叠箭头：收起/展开全部后代行（fork 父子嵌套）。
          有子分支的行展示折叠按钮；无子分支的根会话保留 15px 占位槽使标题与有分支的根行对齐；
          而无子分支的分支会话（isBranch=true）直接省略该空白占位槽，使 EngineIcon 紧贴
          卡片前部（左侧仅留 8px 内边距），实现导轨引线与引擎图标紧密咬合，彻底消除 31px 虚空。 */}
      {hasChildren ? (
        <SessionBranchChevron
          collapsed={Boolean(childrenCollapsed)}
          tip={childrenCollapsed ? t('branchExpand') : t('branchCollapse')}
          onToggle={() => onToggleChildren?.()}
        />
      ) : isBranch ? null : (
        <SidebarLeadSlot hoverFade>
          <EngineIcon engine={meta.engine} size={12} className="shrink-0 text-ink-soft" />
        </SidebarLeadSlot>
      )}
        {/* 发生过分叉的会话家族（子分支或有分支的父会话）：默认常态常驻展示引擎图标，
            一眼看清整棵分支树（父与子）多引擎接力脉络；普通无分支会话平时纯净无图标，
            鼠标悬浮时在左侧 15px 占位槽原位平滑淡入（文字 0 抖动）。 */}
        {(isBranch || hasChildren) && (
          <EngineIcon engine={meta.engine} size={12} className="shrink-0 self-center text-ink-soft" />
        )}
        {renaming ? (
          /* 原位重命名：单行紧凑输入框，自动聚焦全选；Enter/blur 落盘、Esc 还原。
             不切换会话即可就地修正 `?` 与「新会话」。 */
          <input
            ref={renameInputRef}
            value={draft}
            aria-label={t('renameChat')}
            onChange={(e) => setDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                commitRename();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cancelRename();
              }
            }}
            onBlur={onRenameBlur}
            className="min-w-0 flex-1 rounded-[6px] border border-line bg-bg-input px-1 text-ui leading-[20px] text-ink outline-none focus:border-accent"
          />
        ) : (
          <Tip
            content={<span className="break-words text-[11.5px] leading-relaxed text-ink">{meta.title}</span>}
            delay={500}
            onlyOverflow
            side="top"
            align="start"
          >
            {/* 展示层降噪：剥掉芯片序列化残留的括号绝对路径（原始标题仍在上方 Tip 与重命名框）。 */}
            <span className="min-w-0 flex-1 leading-[20px] truncate">{formatSidebarSessionTitle(meta.title)}</span>
          </Tip>
        )}
        {/* 赛马标识：名下发起过赛马时显示，活跃态金色高亮、已完赛浅灰，Tip 显示任务名 */}
        {hasRace && (
          <Tip content={t('raceSessionBadgeTip', { prompt: latestRacePrompt })}>
            <span className="flex shrink-0 self-center items-center justify-center">
              <RaceHorse
                size={13}
                strokeWidth={1.7}
                className={`shrink-0 ${raceActive ? 'text-accent' : 'text-ink-faint'}`}
              />
            </span>
          </Tip>
        )}
        {/* Sidechat 分支按需徽标（仅运行中 / 待确认 / 报错 / 未读时出现）：点击直达优先级最高分支 */}
        {showSidechatBadge && (
          <Tip content={sidechatBadgeTip}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                useChatStore.getState().openSidechatBranch(meta.id, hostSidechat.priorityTargetId ?? undefined);
              }}
              aria-label={sidechatBadgeTip}
              className="relative flex h-[17px] w-[17px] shrink-0 self-center items-center justify-center rounded-md p-0.5 transition hover:bg-bg-active"
            >
              <MessagesSquare size={12.5} className={`shrink-0 ${sidechatBadgeTone}`} />
              {sidechatBadgeDot && (
                <span aria-hidden="true" className={`absolute right-0 top-0 h-1.5 w-1.5 rounded-full ${sidechatBadgeDot}`} />
              )}
            </button>
          </Tip>
        )}
        {/* 隔离 worktree 会话徽标：归进源项目组（分组键 = repoRoot）。有待合流代码时
            不止换色 —— 冲突中（merging）琥珀、待合流提交/未提交改动（ahead/dirty）
            金色，均在 17px 槽位加圆形无界底衬（.wt-branch-badge，无边框），让 13px 小图标
            在密集列表里一眼可辨；干净态不加底衬保持中性灰。色调由 CSS 类统一给
            （含浅色肤 --warn 兜底），故有色调时图标不再自带 text-* 色。Tip 详述状态，
            点击直达合流面板。 */}
        {meta.worktree && (
          <Tip content={wtTip}>
            <button
              onClick={(e) => {
                e.stopPropagation();
                useChatStore.getState().openWorktreeMerge(meta.id);
              }}
              aria-label={wtTip}
              className={`flex h-[17px] w-[17px] shrink-0 self-center items-center justify-center transition ${
                wtTone
                  ? `wt-branch-badge ${wtTone === 'conflict' ? 'wt-branch-badge--conflict' : 'wt-branch-badge--pending'}`
                  : 'rounded-md p-0.5 hover:bg-bg-active'
              }`}
            >
              <GitBranch size={13} className={`shrink-0 ${wtTone ? '' : 'text-ink-faint'}`} />
            </button>
          </Tip>
        )}
        {meta.locked && <Lock size={11} className="shrink-0 self-center text-ink-faint" />}
        {/* 右侧状态位（codex 风）：运行中灰色菜单 / 待回答黄色问号 /
            报错红色叹号 / 名下赛马待处理或进行中（会话自身空闲时）/
            未读（已完成未查看）金色实心点；否则显相对时间。定宽 w-6 靠右对齐，
            使左侧分支徽标（GitBranch）不随时间长短（1m vs 13m）忽左忽右、垂直贯通对齐。 */}
        <span className={`flex w-6 shrink-0 self-center items-center justify-end ${confirming ? 'hidden' : 'group-hover:hidden'}`}>
          <RowIndicatorPresenter meta={meta} activity={activity} />
        </span>
        {meta.pinned && (
          <Tip content={t('unpinChat')}>
            <button
              onClick={(e) => {
                e.stopPropagation();
                void useChatStore.getState().pinSession(meta.id, false);
              }}
              className="hidden h-[17px] w-[17px] self-center items-center justify-center rounded-md p-0.5 text-ink-faint transition group-hover:flex hover:bg-bg-active hover:text-ink"
            >
              <PinOff size={13} />
            </button>
          </Tip>
        )}
        <span className={`${confirming ? 'flex' : 'hidden group-hover:flex'} w-6 shrink-0 self-center items-center justify-end`}>
          <Tip content={blocked ? (archiveTitle ?? t('archiveBlockedBusy')) : confirming ? t('confirmArchive') : t('archive')}>
            <button
              onClick={onArchive}
              disabled={blocked}
              onMouseLeave={() => {
                clearTimeout(timer.current);
                setConfirming(false);
              }}
              className={`flex h-[17px] w-[17px] items-center justify-center rounded-md p-0.5 transition ${blocked
                  ? 'cursor-not-allowed text-ink-faint opacity-40'
                  : confirming
                    ? 'bg-warn/15 text-warn'
                    : 'text-ink-faint hover:text-ink'
                }`}
            >
              {confirming ? <Check size={13} /> : <Archive size={13} />}
            </button>
          </Tip>
        </span>
      </SessionTreeRowShell>

      {/* 右键上下文菜单：不增加行内常驻拥挤元素，高频动作（置顶/重命名/锁定/归档）
          走指针锚定的 PopoverSurface（airspace 统一收口，契约 445）。 */}
      <PopoverSurface
        open={ctxOpen}
        anchorRef={cardRef}
        align="bottom-start"
        gap={4}
        fitViewport
        flipMinBelow={430}
        z="z-50"
        backdropZ="z-10"
        animated={false}
        onDismiss={() => setCtxOpen(false)}
        source="sidebar.sessionMenu"
        className="w-44 max-h-[min(70vh,430px)] overflow-y-auto overscroll-contain scroll-quiet rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        <button onClick={onMenuPin} className={`${menuItemCls} text-ink hover:bg-bg-hover`}>
          {meta.pinned ? <PinOff size={13} /> : <Pin size={13} />}
          {meta.pinned ? t('unpinChat') : t('pinChat')}
        </button>
        <button
          onClick={startRename}
          className={`${menuItemCls} text-ink hover:bg-bg-hover`}
        >
          <Pencil size={13} />
          <span className="min-w-0 flex-1 truncate">{t('renameChat')}</span>
          <span className="shrink-0 text-[10.5px] text-ink-faint">F2</span>
        </button>
        <button onClick={onMenuLock} className={`${menuItemCls} text-ink hover:bg-bg-hover`}>
          {meta.locked ? <Unlock size={13} /> : <Lock size={13} />}
          {meta.locked ? t('unlockChat') : t('lockChat')}
        </button>
        <button
          onClick={onMenuArchive}
          disabled={blocked}
          className={`${menuItemCls} ${blocked
            ? 'cursor-not-allowed text-ink-faint/50'
            : ctxConfirmArchive
              ? 'bg-warn/15 text-warn'
              : 'text-err hover:bg-bg-hover'
            }`}
        >
          {ctxConfirmArchive ? <Check size={13} /> : <Archive size={13} />}
          <span className="min-w-0 flex-1 truncate">
            {blocked ? (archiveTitle ?? t('archiveBlockedBusy')) : ctxConfirmArchive ? t('confirmArchive') : t('archiveChat')}
          </span>
        </button>
      </PopoverSurface>
    </>
  );
}

/** 旧 props 直调兼容（Sidebar.grouping 等历史单测不写 store）：把 hint 映射成共享 summary，
 *  再交给 `resolveSessionActivity` —— 不手写优先级。生产行一律传 `activity`。 */
function legacyRaceHintSummary(hint: 'awaiting' | 'running' | null): HostRaceSummary {
  if (hint === 'awaiting') {
    return {
      hasRace: true,
      hasAwaiting: true,
      hasRunning: false,
      hasInterrupted: false,
      active: true,
      phase: 'awaiting',
      latestId: null,
      latestActive: false,
    };
  }
  if (hint === 'running') {
    return {
      hasRace: true,
      hasAwaiting: false,
      hasRunning: true,
      hasInterrupted: false,
      active: true,
      phase: 'running',
      latestId: null,
      latestActive: false,
    };
  }
  return NO_HOST_RACE_SUMMARY;
}

/** 行尾状态纯展示（单层映射 `displayPhase + source`）：不订阅会话/赛马活跃态 store，
 *  由生产行直接传入同一份 activity，避免重复 useSessionActivity。 */
export function RowIndicatorPresenter({
  meta,
  activity,
}: {
  meta: SessionMeta;
  activity: SessionActivitySnapshot;
}): JSX.Element {
  const t = useT();
  // 定宽 17px 居中插槽：与右侧悬浮归档按钮（13px 图标 + p-0.5 = 17px）中线绝对重合（x=8.5px），
  // 确保未读金点/被打断琥珀点与上下行的 loading 三星/报错叹号/归档按钮中线绝对贯通对齐。
  const slot = (node: JSX.Element): JSX.Element => (
    <span className="flex h-[17px] w-[17px] shrink-0 items-center justify-center">{node}</span>
  );
  const time = (): JSX.Element => (
    <span className="text-right text-[10px] tabular-nums text-ink-faint whitespace-nowrap font-normal">
      {timeAgo(meta.updatedAt, useChatStore.getState().settings?.language ?? 'zh')}
    </span>
  );
  const spinner = (): JSX.Element => (
    <BrandSpinner size={15} className="text-[var(--brand-star)]" />
  );
  const question = (): JSX.Element => <CircleHelp size={14} className="animate-pulse text-warn" />;

  switch (activity.displayPhase) {
    case 'running':
      if (activity.source === 'race') return <Tip content={t('raceRunningTitle')}>{slot(spinner())}</Tip>;
      if (activity.source === 'sidechat') return <Tip content={t('sidechatRunningTitle')}>{slot(spinner())}</Tip>;
      if (activity.source === 'background') return <Tip content={t('statusBgRunning')}>{slot(spinner())}</Tip>;
      return slot(spinner());
    case 'awaiting':
      if (activity.source === 'race') return <Tip content={t('raceAwaitingTitle')}>{slot(question())}</Tip>;
      if (activity.source === 'sidechat') return <Tip content={t('sidechatAwaitingTitle')}>{slot(question())}</Tip>;
      return slot(question());
    case 'error':
      if (activity.source === 'sidechat') {
        return <Tip content={t('sidechatErrorTitle')}>{slot(<CircleAlert size={13} className="text-err" />)}</Tip>;
      }
      return slot(<CircleAlert size={13} className="text-err" />);
    case 'interrupted':
      // 被打断：琥珀点（比「已完成未看」的蓝点语义更准）
      return (
        <Tip content={t('interrupted')}>
          {slot(<span className="h-2 w-2 rounded-full bg-warn" />)}
        </Tip>
      );
    case 'starting':
      // 引擎预热本身不算对话在途（后台/赛马会把相位抬到 running），仅显示相对时间。
      return time();
    default:
      if (isSessionUnreadVisible(meta, activity)) {
        const tipKey = !meta.unread && activity.sidechatUnread ? 'sidechatUnreadTitle' : 'unreadDoneTitle';
        return (
          <Tip content={t(tipKey)}>
            {slot(<span className="h-2 w-2 rounded-full bg-accent" />)}
          </Tip>
        );
      }
      return time();
  }
}

/** 旧公开 `RowIndicator`（Hook 连接器，兼容历史直调用例）：无条件调用 Hook；
 *  生产行已直接渲染 `RowIndicatorPresenter` 并复用同一份 activity，避免重复订阅。 */
export function RowIndicator({ meta, raceHint, dispatching, activity: activityProp }: {
  meta: SessionMeta;
  raceHint?: 'awaiting' | 'running' | null;
  dispatching?: boolean;
  activity?: SessionActivitySnapshot;
}): JSX.Element {
  const hooked = useSessionActivity(meta.id);
  const legacyInput = activityProp === undefined && (raceHint !== undefined || dispatching !== undefined);
  const activity =
    activityProp ??
    (legacyInput
      ? resolveSessionActivity({
          status: meta.status,
          dispatching: Boolean(dispatching),
          interrupted: Boolean(meta.interrupted),
          locked: meta.locked,
          hostRace: legacyRaceHintSummary(raceHint ?? null),
        })
      : hooked);
  return <RowIndicatorPresenter meta={meta} activity={activity} />;
}
