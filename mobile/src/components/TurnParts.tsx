/**
 * TurnParts — 回合过程/统计的移动端渲染（桌面 MessageList / MessageItem 像素级移植）：
 *  - ActivityWindow：BrandSpinner + activity-text 流光动词 + 步数·用时 + 扫描线 +
 *    尾部 3 行渐隐视窗（底部行严格 = 最新条目，思考行手风琴展开）；
 *  - ToolSummary：完成态单行摘要（`@shared/toolPresentation.formatActivitySummary` 的
 *    类别计数：Ran N commands · N files · N searches · N agent queries …），
 *    点开完整明细（Thought 行 / 快照 ×N / 工具行）；
 *  - ThinkingBlock：流式中正文默认展开限高自动滚底，结束自动折叠成 Thought for Ns；
 *  - WorkedForRow：已结束回合总折叠行 + 通宽分隔线；
 *  - TurnStats：复制结论/回答 + 信息卡 + ↑↓·t/s·用时统计。
 */

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { agentMessageDetail, collapseSnapshotRuns, isUserStoppedTurn, toolLabel, type CollapsedRow, type GroupEntryOf, type RenderItemOf, type ToolGroupItemOf } from '@shared/turnFold';
import {
  activityCategoryOf,
  activityLeadKind,
  assertNever,
  formatActivitySummary,
  summarizeActivity,
  toolPresentationOf,
} from '@shared/toolPresentation';
import { orbitStarPath } from '@shared/starGlyphs';
import type { RemoteMessage, RemoteTurnUsageCost, RemoteWorkflowAgentTranscript, RemoteWorkflowPhaseView } from '../rpc/protocol';

// 共享真源泛型落地为手机端消息类型（组件壳沿用的本地别名）。
export type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;
type ToolGroupItem = ToolGroupItemOf<RemoteMessage>;
type GroupEntry = GroupEntryOf<RemoteMessage>;
type RenderItem = RenderItemOf<RemoteMessage>;
import { fmtCostNative, fmtDurationShort, fmtElapsed, fmtInt, fmtTokens } from '@shared/format';
import { toolGroupSummary } from '@shared/turnFold';
import { findingLine, REVIEW_OUTCOME_LABEL_KEY } from '@shared/reviewFindings';
import { copyText } from '../services/clipboard';
import { ChevronDown, ChevronRight, Circle, CircleAlert, CircleCheck, Copy, Infinity, Radar } from 'lucide-react';
import { BODY_TOP_FADE_MASK, WINDOW_TOP_FADE_MASK } from '@shared/fadeMasks';
import { normalizeInputTokens, type TurnMetrics } from '@shared/usageSummary';
import { subagentRoleBadge } from '@shared/subagentPresets';
import { TASK_EXEC_BADGE_KEYS, taskExecBadge } from '@shared/taskExecBadge';
import {
  WORKFLOW_OUTCOME_KEYS,
  workflowSummaryRender,
  type WorkflowOutcomeSegment,
  type WorkflowSummaryRender,
} from '@shared/workflowOutcome';
import { isEngineBookkeepingText, isFenceOnlyText } from '@shared/mdFence';
import {
  getWorkflowCardState,
  isWorkflowHeaderExpanded,
  isWorkflowPhaseVisible,
  setWorkflowAgentOpen,
  subscribeWorkflowCardState,
  toggleWorkflowCardHeader,
  toggleWorkflowPhase,
  workflowCardKey,
  type WorkflowCardExpansion,
} from '@shared/workflowCardState';
import {
  isWorkflowStatusActive,
  workflowEmptyStateKey,
  workflowStatusLabelKey,
  workflowStatusTone,
  type WorkflowStatusTone,
} from '@shared/workflowStatus';
import { WORKFLOW_FAILURE_MISSING_KEY, workflowFailureView } from '@shared/workflowFailure';
import { workflowMemberTally } from '@shared/workflowMembers';
import { isLongSubagentBody, isReceiptRowRedundant, isSummaryRedundantByTranscript, TRANSCRIPT_STALL_LIMIT, transcriptPollDelayMs } from '@shared/subagentTranscript';
import { BrandSpinner } from './BrandSpinner';
import { FileTypeIcon } from './fileBrandLogos';
import { DiffStat } from './changeStats';
import { buildRows, foldRows, type Row } from '@shared/diffRows';
import { useT } from '../i18n';
import { SubagentLivenessChip } from './SubagentLivenessChip';
import { haptics } from '../services/haptics';
import { TaskLegacyMembers } from './TaskLegacyMembers';
import { legacyBadgeVisibility, taskCardTitle, taskSheetProps, taskTranscriptNotice } from './taskCardLegacy';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { Md } from './MdBody';
import { SubagentResultSummary, SubagentTranscript, SubagentTranscriptSheet } from './SubagentTranscript';
import { ShowEarlierButton, useTailWindow } from './TailWindow';
import { CompactionCard } from './CompactionCard';
import { client, useRemoteStore } from '../store/remoteStore';
import { useSessionId, useWorkflowTranscriptFetcher } from './sessionScope';
// 工具卡大正文按需取回（与 SkillProposalCard 共用；实现见 useToolBody.ts）。
import { hasBody, useMessageBody } from './useToolBody';
import { SkillProposalCard } from './SkillProposalCard';

// ------------------------------------------------------------------ 图标

/** 单色线性图标（currentColor 描边，替代 lucide 的最小内联集）。 */
export function Ic({ name, size = 13, className }: { name: 'clock' | 'hourglass' | 'search' | 'telescope' | 'terminal' | 'terminalSquare' | 'messageCircleQuestion' | 'brain' | 'chevD' | 'chevR' | 'chevL' | 'copy' | 'clipCheck' | 'check' | 'x' | 'info' | 'send' | 'stop' | 'grip' | 'folder' | 'folderOpen' | 'layers' | 'list' | 'sort' | 'filter' | 'bot' | 'maximize'; size?: number; className?: string }): JSX.Element {
  const paths: Record<string, JSX.Element> = {
    chevL: <path d="m15 18-6-6 6-6" />,
    // lucide Maximize2 同路径（子代理过程流放大入口）
    maximize: (
      <>
        <path d="M15 3h6v6" />
        <path d="M9 21H3v-6" />
        <path d="M21 3l-7 7" />
        <path d="M3 21l7-7" />
      </>
    ),
    bot: (
      <>
        <path d="M12 8V4H8" />
        <rect width="16" height="12" x="4" y="8" rx="2" />
        <path d="M2 14h2" />
        <path d="M20 14h2" />
        <path d="M15 13v2" />
        <path d="M9 13v2" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    // lucide Hourglass 同路径（后台任务等待卡：这张卡是「等」不是子代理）
    hourglass: (
      <>
        <path d="M5 22h14" />
        <path d="M5 2h14" />
        <path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" />
        <path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
      </>
    ),
    search: (
      <>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </>
    ),
    // lucide Telescope 同路径（探索/搜索工具组图标）
    telescope: (
      <>
        <path d="m10.065 12.493-6.18 1.318a.934.934 0 0 1-1.108-.702l-.537-2.15a1.07 1.07 0 0 1 .691-1.265l13.504-4.44" />
        <path d="m13.56 11.747 4.332-.924" />
        <path d="m16 21-3.105-6.21" />
        <path d="M16.485 5.94a2 2 0 0 1 1.455-2.425l1.09-.272a1 1 0 0 1 1.212.727l1.515 6.06a1 1 0 0 1-.727 1.213l-1.09.272a2 2 0 0 1-2.425-1.455z" />
        <path d="m6.158 8.633 1.114 4.456" />
        <path d="m8 21 3.105-6.21" />
        <circle cx="12" cy="13" r="2" />
      </>
    ),
    // lucide TerminalSquare (SquareTerminal) 同路径
    terminalSquare: (
      <>
        <path d="m7 11 2-2-2-2" />
        <path d="M11 13h4" />
        <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
      </>
    ),
    // lucide MessageCircleQuestion 同路径
    messageCircleQuestion: (
      <>
        <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
        <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
        <path d="M12 17h.01" />
      </>
    ),
    terminal: <path d="m4 17 6-5-6-5M12 19h8" />,
    // lucide Brain 同路径
    brain: (
      <>
        <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
        <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
        <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
        <path d="M17.599 6.5a3 3 0 0 0 .399-1.375" />
        <path d="M6.003 5.125A3 3 0 0 0 6.401 6.5" />
        <path d="M3.477 10.896a4 4 0 0 1 .585-.396" />
        <path d="M19.938 10.5a4 4 0 0 1 .585.396" />
        <path d="M6 18a4 4 0 0 1-1.967-.516" />
        <path d="M19.967 17.484A4 4 0 0 1 18 18" />
      </>
    ),
    chevD: <path d="m6 9 6 6 6-6" />,
    chevR: <path d="m9 6 6 6-6 6" />,
    // lucide Folder 同路径
    folder: (
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    ),
    // lucide FolderOpen 同路径（展开态项目文件夹）
    folderOpen: (
      <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
    ),
    // lucide List / ArrowUpDown 同路径
    list: <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />,
    sort: <path d="m3 16 4 4 4-4M7 20V4M21 8l-4-4-4 4M17 4v16" />,
    // lucide Filter 同路径（漏斗）
    filter: <path d="M22 3H2l8 9.46V19l4 2v-8.54Z" />,
    // lucide Layers 同路径（命名多目录工作区：与新建抽屉 Workspace 卡同款图形，
    // 与项目组的 folder 一眼可分）
    layers: (
      <>
        <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
        <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
        <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
      </>
    ),

    // lucide Copy / ClipboardCheck / Check / Info / ArrowUp / Square 同路径
    //（手机字体缺字形，禁用 Unicode 字符当图标）
    copy: (
      <>
        <rect width="14" height="14" x="8" y="8" rx="2" />
        <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
      </>
    ),
    clipCheck: (
      <>
        <rect width="8" height="4" x="8" y="2" rx="1" />
        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
        <path d="m9 14 2 2 4-4" />
      </>
    ),
    check: <path d="M20 6 9 17l-5-5" />,
    x: <path d="M18 6 6 18M6 6l12 12" />,
    info: (
      <>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 16v-4M12 8h.01" />
      </>
    ),
    send: <path d="M12 19V5M5 12l7-7 7 7" />,
    stop: <rect x="3" y="3" width="18" height="18" rx="2" fill="currentColor" stroke="none" />,
    grip: (
      <>
        {[3, 8.5, 14].map((cy) =>
          [9, 15].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.6" fill="currentColor" stroke="none" />),
        )}
      </>
    ),
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className ?? ''}`.trim()} data-ic={name}>
      {paths[name]}
    </svg>
  );
}

/** 单行左侧对齐图标插槽（14px 定宽定高 + 居中对齐，让 13px 图标、12px/13px spinner 与 3px 竖刻度在同一垂线上对齐）。 */
export function RowIconSlot({
  children,
  className = '',
  style,
}: {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}): JSX.Element {
  return (
    <span className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center ${className}`} style={style}>
      {children}
    </span>
  );
}

// ------------------------------------------------------------- 折叠容器

/** 桌面 Collapsible 同款：grid-rows 0fr↔1fr 过渡，关闭动画后卸载。 */
function Collapsible({ open, children }: { open: boolean; children: React.ReactNode }): JSX.Element | null {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const id = setTimeout(() => setMounted(false), 240);
    return () => clearTimeout(id);
  }, [open]);
  if (!open && !mounted) return null;
  return (
    <div className={`collapsible ${open && mounted ? 'open' : ''}`}>
      <div>{mounted ? children : null}</div>
    </div>
  );
}

// ---------------------------------------------------------- 长正文折叠

/**
 * 长正文折叠状态 —— **手机端唯一实现**（过程流正文 / 任务书 / 结果摘要共用）。
 * 「算不算超大」由 `@shared/subagentTranscript` 的 `isLongSubagentBody` 判定，阈值与
 * 桌面端**同一常量**（双端同阈值、同交互）。
 *
 * 「一旦展开过就不再自动回落」：正文随流式 delta 长大，跨过阈值那一帧若按「超阈值即
 * 收起」重算，正在读的正文会从眼前被折叠掉。故「已平铺在屏上」是一个**钉住态**
 * （`pinned`）：钉住时保持展开，只有用户显式点「折叠」才解除；首帧即超阈值（打开一张
 * 历史卡）的默认收起。
 */
function useLongBodyFold(text: string): { long: boolean; expanded: boolean; toggle: () => void } {
  // `pinned` 的**初值**就是「挂载那一刻是不是短正文」：正文只增不减、实例又按消息 id
  // 复用，故这一个初值就是「曾平铺在屏上」的全部事实 —— 短起手的实例跨过阈值时不会被
  // 收起，长起手的默认收起。**必须是 state 而不是 ref**：用户点「折叠」要真的收起，
  // 收起 = 把这个钉住态翻回 false，只改 ref 不触发重渲染，点了没反应（桌面端同款实现的
  // 第一版正是 ref，自检当场抓出来）。
  const [pinned, setPinned] = useState<boolean>(() => !isLongSubagentBody(text));
  const [open, setOpen] = useState(false);
  const long = isLongSubagentBody(text);
  // 兜底：同一实例被复用到更短的正文（长起手 → 变短）时同样保持展开。
  if (!long && !pinned) setPinned(true);
  const expanded = open || pinned;
  const toggle = (): void => {
    if (expanded) {
      setPinned(false);
      setOpen(false);
    } else {
      setOpen(true);
    }
  };
  return { long, expanded, toggle };
}

/** 长正文 markdown：超阈值默认收起（一行「展开长正文（N 字）」），点开才把 markdown
 *  挂进 DOM —— 展开是逐字全文，**不是截断**；阈值以内的正文与既有渲染逐字一致。
 *  过程流正文 / 任务书 / 结果摘要三处共用本组件（勿各自再写一份折叠）。 */
export function LongBodyMd({ text, streaming, onImage, onOpenFileRef }: {
  text: string;
  streaming?: boolean;
  onImage?: (src: string) => void;
  onOpenFileRef?: (path: string) => void;
}): JSX.Element {
  const t = useT();
  const { long, expanded, toggle } = useLongBodyFold(text);
  const body = <Md text={text} streaming={streaming} onImage={onImage} onOpenFileRef={onOpenFileRef} />;
  if (!long) return body;
  return (
    <div>
      <button
        type="button"
        onClick={() => {
          haptics.impact('light');
          toggle();
        }}
        className="flex items-center gap-2 py-0.5 text-left text-[13px]"
        style={{ color: 'var(--ink-faint)' }}
      >
        <RowIconSlot>
          <Ic name={expanded ? 'chevD' : 'chevR'} size={12} />
        </RowIconSlot>
        <span>{expanded ? t('subagentLongBodyCollapse') : t('subagentLongBody', { n: text.length })}</span>
      </button>
      <Collapsible open={expanded}>
        <div className="mt-1.5">{body}</div>
      </Collapsible>
    </div>
  );
}

// ------------------------------------------------------------ 思考块

/** 思考块 — 手机端默认折叠（含流式中）：思考流不经实时通道（thinking.delta 只
 *  触发节流 invalidate 由 refetch 分段拉取），自动展开只能看到「一大段→停顿→
 *  又一大段」的跳动，且思考链长、流式阅读价值低 —— 折叠态 = 状态行（Thinking
 *  流光 + 秒表），用户点击才展开查看（opt-in，展开后流式自动贴底）；结束自动
 *  折叠成 "Thought for Ns"。与组内 ThinkRow 的点击展开行为全端一致。
 *  用户点击覆盖默认态，流式结束复位 null 触发自动折叠。 */
export function ThinkingBlock({
  msg,
  expanded,
  onExpandedChange,
}: {
  msg: Extract<RemoteMessage, { kind: 'thinking' }>;
  /** 受控展开态（ToolSummary 用）：由父级跨 active 边界持有，避免子树卸载丢用户选择。 */
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
}): JSX.Element {
  const { text, streaming, createdAt, durationMs } = msg;
  const controlled = expanded !== undefined;
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  useEffect(() => {
    if (!streaming && !controlled) setUserOpen(null);
  }, [streaming, controlled]);
  // 默认一律折叠（含流式中）；用户点击展开/收起。
  const open = controlled ? expanded : userOpen ?? false;

  const bodyRef = useRef<HTMLDivElement>(null);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);
  useEffect(() => {
    const el = bodyRef.current;
    if (el) {
      if (streaming && open) el.scrollTop = el.scrollHeight;
      setHasScrolledTop(el.scrollTop > 2);
    }
  }, [text, streaming, open]);
  const handleScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const scrolled = e.currentTarget.scrollTop > 2;
    if (scrolled !== hasScrolledTop) setHasScrolledTop(scrolled);
  };

  // 流式中每秒走表；结束后用定格的 durationMs
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!streaming) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [streaming]);
  const elapsed = streaming ? nowTick - createdAt : durationMs;

  return (
    <div>
      <button
        onClick={() => {
          haptics.impact('light');
          if (controlled) onExpandedChange?.(!open);
          else setUserOpen(!open);
        }}
        className="flex items-center gap-2 py-0.5 text-left text-[13px]"
      >
        <RowIconSlot style={{ color: streaming ? 'var(--accent)' : 'var(--ink-soft)' }}>
          <Ic name="brain" size={13} />
        </RowIconSlot>
        {streaming ? (
          <span className="activity-text font-medium" data-text="Thinking">
            Thinking
          </span>
        ) : (
          <span style={{ color: 'var(--ink-soft)' }}>Thought{elapsed != null && elapsed > 0 ? ` for ${fmtDurationShort(elapsed)}` : ''}</span>
        )}
        {!!text && (
          <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
            <Ic name={open ? 'chevD' : 'chevR'} size={12} />
          </span>
        )}
      </button>
      <Collapsible open={open && !!text}>
        {/* 外层容器维持边框与左缩进；渐隐遮罩只作用于正文（不作用于此层，左边线保持实色连续） */}
        <div className="ml-[6px] mt-1.5 border-l-2 pl-3.5" style={{ borderColor: 'var(--line)' }}>
          {/* 滚动视窗：思考过程最大展开 5 行（5 * 24px = 120px，不足 5 行高度自适应紧凑无空白），自动贴底滚动，无滚动条。
              向上卷入顶部时以柔和文字渐隐遮罩柔化，避免半截字硬切（低浓度 + 宽羽化带，不产生生硬暗带）。 */}
          <div
            ref={bodyRef}
            onScroll={handleScroll}
            className={`no-scrollbar h-auto whitespace-pre-wrap text-[13px] leading-6 ${
              streaming ? 'max-h-[120px] overflow-y-auto' : 'max-h-72 overflow-y-auto'
            }`}
            style={{
              color: 'var(--ink-soft)',
              overflowWrap: 'anywhere',
              WebkitMaskImage: hasScrolledTop ? BODY_TOP_FADE_MASK : undefined,
              maskImage: hasScrolledTop ? BODY_TOP_FADE_MASK : undefined,
            }}
          >
            {text.trimEnd()}
          </div>
        </div>
      </Collapsible>
    </div>
  );
}

// ------------------------------------------------------------- 工具行

/** 活动窗/明细内的工具紧凑行（20px）：3px 刻度（self-center 对齐）
 *  + 动词（进行中 activity-text 流光）+ mono 对象 + failed/canceled 尾注。
 *
 *  **纯知情、不可展**（含 ListAgents）：活动窗是 3 行定高视窗，内联展开会把高度打穿；
 *  花名册的展开入口在组终态后的摘要展开（`ToolSummary` → `ToolLine`），或该 line 工具
 *  单独成行时（`CollapsedRow`）。 */
export function ToolRow({ msg, inWindow, repeat }: { msg: ToolCallMsg; inWindow?: boolean; repeat?: number }): JSX.Element {
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const failed = msg.status === 'failed';
  const { verb, object } = toolLabel(msg);
  const hasObject = !!object && object !== verb;
  return (
    <div className={`flex items-baseline gap-2 text-left ${inWindow ? '' : 'py-0.5'}`} style={{ minHeight: 20 }}>
      <RowIconSlot>
        <span
          className={`h-[12px] w-[3px] rounded-full ${active ? 'tool-tick-run' : ''}`}
          style={{ background: failed ? 'var(--err)' : active ? 'var(--accent)' : 'var(--ink-faint)', opacity: active || failed ? 1 : 0.5 }}
        />
      </RowIconSlot>
      <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${active ? 'activity-text font-medium' : ''}`} data-text={verb} style={{ color: failed ? 'var(--err)' : active ? undefined : 'var(--ink-soft)' }}>
        {verb}
      </span>
      {hasObject && (
        <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
          {object}
        </span>
      )}
      {msg.matches != null && !active && (
        <span className="ml-auto shrink-0 text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'color-mix(in srgb, var(--ink-faint) 80%, transparent)' }}>
          {msg.matches}
        </span>
      )}
      {/* 进行中已耗时（引擎自报；活动窗是最需要它的地方 —— 长工具在这里只有一个动词）。 */}
      {active && msg.elapsedMs != null && msg.elapsedMs >= 2000 && (
        <span className="ml-auto shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'color-mix(in srgb, var(--ink-faint) 80%, transparent)' }}>
          {fmtDurationShort(msg.elapsedMs)}
        </span>
      )}
      {failed && (
        <span className="ml-auto shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--err)' }}>
          failed
        </span>
      )}
      {msg.status === 'canceled' && (
        <span className="ml-auto shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
          canceled
        </span>
      )}
      {/* 同签名快照折叠计数（活动窗紧凑行；完整展开在原位 ToolSummary）。 */}
      {repeat != null && repeat > 1 && (
        <span className="ml-auto shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
          ×{repeat}
        </span>
      )}
    </div>
  );
}

// ------------------------------------------------- 独立工具明细（展开瀑布流）

// 工作流卡的三张 tone → className 表：状态语义（谁该红、谁该转圈）由
// `@shared/workflowStatus` 唯一决定，端内只负责把它翻译成手机端的样式 token。
// 此前这里直接写 `msg.status === 'failed' ? ...`，与桌面各自一份，改一处必漏一处；
// 现在卡片内不允许再出现任何 status 字面量分流（契约 202/206）。
const CARD_ICON_SLOT_CLASS: Record<WorkflowStatusTone, string> = {
  running: 'ring-1 ring-accent/35 bg-accent/10',
  attention: 'bg-bg-hover text-ink-faint',
  done: 'bg-bg-hover text-ink-faint',
  failed: 'bg-err/10 text-err',
  neutral: 'bg-bg-hover text-ink-faint',
};

const CARD_ICON_CLASS: Record<WorkflowStatusTone, string> = {
  running: 'text-accent',
  attention: 'text-ink-faint',
  done: 'text-ink-faint',
  failed: 'text-err',
  neutral: 'text-ink-faint',
};

const CARD_STATUS_CLASS: Record<WorkflowStatusTone, string> = {
  running: '',
  attention: 'text-ink-faint',
  done: 'text-ink-faint',
  failed: 'text-err font-medium',
  neutral: 'text-ink-faint',
};

/** 查找消息滚动容器：优先 `[data-session-scroll]`（手机主消息流稳定标记），
 *  大窗 / 抽屉等非主消息流场景回退向上找 `overflow-y: auto|scroll` 的祖先。 */
function findScrollContainer(target: HTMLElement): HTMLElement | null {
  const marked = target.closest<HTMLElement>('[data-session-scroll]');
  if (marked) return marked;
  let el = target.parentElement;
  while (el) {
    const overflowY = getComputedStyle(el).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return el;
    el = el.parentElement;
  }
  return null;
}

/** 动态工作流聚合卡（桌面 WorkflowCard 手机口径）：一次 Workflow 工具调用下的大量子代理
 *  按 phase 分组展示，不拆成几十张 TaskCard。数据经主进程 toRemoteWorkflowView 投影
 *  （契约 76：投影不得剥离，否则手机端把工作流降级成一行普通工具明细）。 */
export function WorkflowCard({
  msg,
  sessionId: propSessionId,
  collapsible = true,
}: {
  msg: ToolCallMsg;
  sessionId?: string;
  collapsible?: boolean;
}): JSX.Element {
  const t = useT();
  const ctxSessionId = useSessionId();
  const sessionId = propSessionId || ctxSessionId;
  // 展开态放**组件之外**（`@shared/workflowCardState`，与桌面同一份）：卡片是回合折叠的
  // 子树，子代理一终态 `foldFinishedTurns` 就把整条 tool_call 折进 `Worked for` 并卸载本卡 ——
  // 组件内 `useState` 会随卸载清零，展开偏好一折一展就没了。键按会话 + 消息 id 隔离。
  const cardKey = workflowCardKey(sessionId, msg.id);
  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkflowCardState(cardKey, listener),
    [cardKey],
  );
  const getSnapshot = useCallback((): WorkflowCardExpansion => getWorkflowCardState(cardKey), [cardKey]);
  const cardState = useSyncExternalStore(subscribe, getSnapshot);
  // 复制反馈与原因块 id 无条件顶层执行（契约 389）：失败原因块只在 failed 时渲染，
  // 但它下面没有 early return，Hook 顺序在每次渲染里恒定。
  const { isCopied, copy } = useCopyFeedback();
  // 同一张卡可能同时挂在主消息流与抽屉里（`useId` 保证两份 DOM id 不撞）。
  const wfFailureId = useId();
  // 卡级折叠只收起 step 列表，阶段摘要行恒可见（阶段标题与计数永远在屏上）。
  // 阶段开合与可见性一律经共享谓词读取（`isWorkflowPhaseVisible` / `toggleWorkflowPhase`），
  // 端内不再自己拼 `open && !phaseCollapsed[...]` —— 双端各拼一份正是「要点两下」那类分叉的温床。
  const open = collapsible ? cardState.open : true;
  const agentOpen = cardState.agentOpen;
  // 说明揭示态：**瞬态 UI 用本地态**（与展开偏好相反 —— 那是跨卸载要保留的用户选择，故进
  // 共享 store；说明是「看一眼就关」的浮层，契约 306「瞬态 UI 反馈禁持久化」同精神）。
  const [descOpen, setDescOpen] = useState(false);
  // 卡内就地展开 / 收起的「贴底全程钉距底量」：说明条 / 阶段行 / 失败原因都在卡头与
  // 下方正文之间增删内容，且 `Collapsible` 的 `grid-template-rows` 过渡要 220ms ——
  // 只同帧补首帧高度不够，动画剩余帧靠 ResizeObserver 逐拍补底，任一拍被合并就会
  // 闪「先下坠再上移」。点击瞬间记下**距底量**，同帧先钉一次，再在过渡窗口内逐帧
  // 钉回同一距底量，动画结束即撤钩。
  // 口径必须是距底量而不是高度差：收起时浏览器已把 scrollTop 钳到新 maxScroll，
  // 再减一次差值会多滚一屏（表现为「先往下顶一下再复位」）；距底量写法在增长时
  // 等于补到新底部、在收缩时等于「原地不动」，且不做绝对底部写（贴底误判也不会
  // 把离底阅读拽到底）。
  const scrollPinRef = useRef<{ container: HTMLElement; bottomGap: number } | null>(null);
  const rememberScrollPin = (target: HTMLElement): void => {
    const container = findScrollContainer(target);
    if (!container) {
      scrollPinRef.current = null;
      return;
    }
    const bottomGap = container.scrollHeight - container.scrollTop - container.clientHeight;
    scrollPinRef.current = bottomGap <= 80 ? { container, bottomGap } : null;
  };
  const wf = msg.workflow;
  // 在途判据与状态语义一律走共享访问器：端内再写一份三元就是 failed 在两端变成
  // 「转圈」与「已完成」两种结论的根因（契约 202/206）。
  const active = isWorkflowStatusActive(msg.status);
  const statusTone = workflowStatusTone(msg.status);
  const phases = wf?.phases ?? [];
  // 成员数与「实际会渲染的阶段数」只有共享件一份归一：端内各写 `?? 求和` + `Math.max`
  // 时，任一端改一处就会让空态、卡头计数与失败原因块对「这张卡有没有成员」给出不同结论
  // —— Claude 预建 `{ title, agents: [] }` 的空阶段正是这种分叉的入口。
  const { agentsTotal, memberCount, phaseCount } = workflowMemberTally({
    agentsTotal: wf?.agentsTotal,
    phases,
  });
  const agentsDone =
    wf?.agentsDone ??
    phases.reduce(
      (n, p) => n + p.agents.filter((a) => a.state === 'done' || a.state === 'failed' || a.state === 'cancelled').length,
      0,
    );
  const usage = wf?.usage;
  // 工作流说明（脚本 meta.description / 调用入参 description）：**按需揭示的正文，绝不常驻
  // 卡面**（用户 2026-10-09 裁定「不适合显示」，点按 ⓘ 就地展开；触屏无 hover，见契约 346）。
  // 空白串按缺席处理 —— 不渲染触发器、不空占位。判空与显示**共用同一份 trim 结果**：只判空
  // 不 trim，则 `"  hello\n"` 这类合法非空白串会把首尾空白/空行带进 `whitespace-pre-wrap` 揭示条。
  const descText = wf?.description?.trim() || undefined;
  /** 揭示条 id（`aria-controls` 指向它）。按消息 id 派生 —— 同会话内消息 id 唯一。 */
  const wfDescId = `wf-desc-${msg.id}`;
  // 卡头/阶段行计数口径（契约 206 单一真源，与桌面 100% 同源）：**运行态出进度、终态出结局
  // 分解** —— 判据与文案选择全在 `@shared/workflowOutcome`。修复前的计数恒为
  // `{已落地}/{总数}`，而「已落地」把 failed/cancelled 一并计入分子 ⇒ run 结束时失败成员照样
  // 进分子，卡头 `41/41` 与「已完成」并排读出来就是「41 个全成功」（用户 2026-10-07 报障）。
  const summary = workflowSummaryRender({ active, agentsDone, agentsTotal, phases });
  // 失败视图：清洗 `<tool_use_error>`、识别引擎内部兜底串、error 回落 summary、
  // 同文摘要去重与卡头点击意图全部在共享件里判一次；端内不得再读 `wf.error/summary`。
  const failure = workflowFailureView({
    status: msg.status,
    error: wf?.error,
    summary: wf?.summary,
    memberCount,
  });
  const reasonText = failure.text || t(WORKFLOW_FAILURE_MISSING_KEY);
  // 箭头 / aria-expanded 必须反映**此刻真正生效的展开态**：失败原因与 step 列表是两个
  // 不同的可见性来源，各写一份就会出现「箭头朝下但内容是收起的」。
  const headerExpanded = isWorkflowHeaderExpanded(cardState, failure.headerIntent);
  // 卡内就地展开 / 收起的贴底钉距底量（配合 `scrollPinRef`）：
  // ① 同帧先钉一次（`Collapsible` 挂载即满内容高度，此时 scrollHeight 已含全文）；
  // ② 再在过渡窗口内逐帧钉回同一距底量 —— `grid-template-rows` 动画的每一帧
  //    scrollHeight 都在涨，单靠 ResizeObserver 逐拍补底任一拍被合并就会闪。
  // 写入是纯正向的（把 scrollTop 抬向新距底量，绝不往下拽）；收缩期浏览器先钳
  // scrollTop，本式写回同值 ⇒ 幂等不动，与收缩钳位正交、不会叠加。窗口结束即撤钩，
  // 流式增长照常交回 ResizeObserver。离底阅读不采样 ⇒ 零写入。
  useLayoutEffect(() => {
    const pin = scrollPinRef.current;
    scrollPinRef.current = null; // 一次性消费：流式更新与用户滚动不得复用
    if (!pin || !pin.container.isConnected) return;
    const container = pin.container;
    const pinIt = (): void => {
      if (!container.isConnected) return;
      container.scrollTop = container.scrollHeight - container.clientHeight - pin.bottomGap;
    };
    pinIt(); // 同帧钉一次
    let raf = 0;
    let elapsed = 0;
    let last = performance.now();
    const step = (now: number): void => {
      pinIt();
      elapsed += now - last;
      last = now;
      // 260ms ≈ Collapsible 过渡（220ms）+ 一拍余量；流式也在增长时此期间用户手指
      // 仍在屏上由 touchActive 兜住（pinIt 不往下拽，只会把贴底保持住）。
      if (elapsed < 260) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    // 窗口内用户一旦上手（触摸/滚轮）立即撤钩：钉底只服务「没人动时」，
    // 顶回正在进行的用户滚动 260ms 比双跳更糟。
    const detach = (): void => {
      cancelAnimationFrame(raf);
      raf = 0;
    };
    container.addEventListener('touchstart', detach, { once: true, passive: true });
    container.addEventListener('wheel', detach, { once: true, passive: true });
    return () => {
      cancelAnimationFrame(raf);
      container.removeEventListener('touchstart', detach);
      container.removeEventListener('wheel', detach);
    };
  }, [descOpen, cardState]);

  /** 结局分解 → 文案（`成功 39 · 失败 2`）。段序与键名由共享件定，此处只做拼接。 */
  const outcomeText = (segments: readonly WorkflowOutcomeSegment[]): string =>
    segments.map((s) => t(WORKFLOW_OUTCOME_KEYS[s.outcome], { n: s.count })).join(' · ');

  /** 计数计划 → 文案（卡头与阶段行同一渲染口径，避免两处各写一份分流）。 */
  const countText = (render: WorkflowSummaryRender): string => {
    if (render.kind === 'progress') return `${render.done}/${render.total}`;
    if (render.kind === 'outcome') return outcomeText(render.segments);
    return t('workflowAgents', { n: render.total });
  };

  /** 卡头胶囊（窄屏只留计数与「N 个子代理」：阶段数在手机端挤不下，旧式亦然）。 */
  const headerCount = summary.kind === 'progress'
    ? `${countText(summary)} · ${t('workflowAgents', { n: summary.total })}`
    : countText(summary);

  /** 阶段行计数（同一口径）：运行态 `2/3`、终态该阶段结局分解。 */
  const phaseCountText = (phase: RemoteWorkflowPhaseView): string => countText(workflowSummaryRender({
    active,
    agentsDone: phase.agents.filter((a) => a.state === 'done' || a.state === 'failed' || a.state === 'cancelled').length,
    agentsTotal: phase.agents.length,
    phases: [phase],
  }));
  // 运行态不出文字（星轨即信号，见卡头注释），故本式只在终态被求值。
  // 状态词由共享件给键：proposed 是「排队中」而不是旧三元的「已完成」。
  const statusText = t(workflowStatusLabelKey(msg.status));
  // 1s 走针（契约 273 / 双端同构）：仅运行态挂定时器、终态不跑，卸载清理；Hook 无条件顶层。
  // 与桌面 WorkflowCard 同口径 —— 引擎只在 workflow_agent 帧到达时刷新时间戳，帧间会冻结
  // （用户报障「时间怎么是跳变的」）。run 起点取 msg.createdAt（落库字段，重挂载后仍在）。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  const runBaseMs = msg.createdAt;
  // 运行态本地走针读数缓存（引擎累计值与本机墙钟取大）。终态沿用最后一次运行读数而非回落
  // 裸引擎值 —— 引擎累计值只在帧到达时刷新、可能落后墙钟，回落会让终态瞬间向后小跳
  // （评审逮出）。冷启动直开已完成卡时该 ref 恒 0，自然回落引擎值。（与桌面同口径）
  const liveMsRef = useRef(0);
  if (active) liveMsRef.current = Math.max(usage?.durationMs ?? 0, nowTick - runBaseMs);
  // 子代理执行过程：按 (msg.id, agentId) 经 RPC 按需拉取，复用 SubagentTranscriptSheet（契约 150）。
  // 运行中 3s 轮询（转录文件流式追加），成员或 run 任一终态即停表；**拉取异常（unavailable）
  // 不再续排** —— 永久性失败（如守卫拒绝）会让轮询每 3s 必败空转，关掉抽屉重开即可重试。
  // 泳道（赛马角色会话）经 `useWorkflowTranscriptFetcher` 覆盖走 race.workflowTranscript。
  const [execAgent, setExecAgent] = useState<{ id: string; label: string } | null>(null);
  // execData 打上归属标记（forId）：切换查看对象时旧 agent 的转录**绝不在新标题下闪现**
  // （拉取在途期间 execView 为 null，而非上一位的内容）。
  const [execData, setExecData] = useState<{ forId: string; data: RemoteWorkflowAgentTranscript } | null>(null);
  const laneWfFetch = useWorkflowTranscriptFetcher();
  // 当前被查看 agent 的最新状态（渲染期同步进 ref，供轮询停表判据；避免把 phases 放进 effect deps）。
  const execAgentState = execAgent
    ? phases.flatMap((p) => p.agents).find((a) => a.id === execAgent.id)?.state
    : undefined;
  const execStateRef = useRef<string | undefined>(undefined);
  execStateRef.current = execAgentState;
  // 卡级（run）状态同法入 ref：成员状态卡在 running（agent-end 丢失）时，run 终态
  // （run-end 兜底收口）也能收停轮询，杜绝无上界拉取（与桌面 ExecTranscriptModalHost 同口径）。
  const runActiveRef = useRef(false);
  runActiveRef.current = active;
  useEffect(() => {
    if (!execAgent) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 零推进退避（阶梯在 @shared/subagentTranscript，双端同构）：指纹 = 尾条 seq。卡与
    // 成员状态都卡在运行态（后台 run 期间 server 崩溃，无 turn.ended / run-end 收口）
    // 时终态判据永不满足，恒 unavailable 的零推进轮询在阶梯放慢后停表，杜绝无上界；
    // 重开抽屉即重试（与拉取异常不续排同款出口）。
    let lastSeq: number | undefined;
    let stall = 0;
    const pull = async (): Promise<void> => {
      let failed = false;
      let advanced = false;
      try {
        const r = laneWfFetch
          ? await laneWfFetch(msg.id, execAgent.id)
          : await client.call<RemoteWorkflowAgentTranscript>(
            'session.workflowTranscript',
            { sessionId: sessionId, messageId: msg.id, agentId: execAgent.id },
            30_000,
          );
        if (!cancelled) {
          setExecData({ forId: execAgent.id, data: r });
          const tail = r.entries.at(-1)?.seq;
          // 推进只认「尾 seq 前进」：unavailable/missing 的空 entries（tail=undefined）
          // 不算推进；内容从有到无（引擎侧异常）同样不算。
          advanced = tail !== undefined && tail !== lastSeq;
          lastSeq = tail;
        }
      } catch {
        failed = true;
        if (!cancelled) setExecData({ forId: execAgent.id, data: { entries: [], unavailable: true } });
      } finally {
        if (!cancelled && !failed) {
          const st = execStateRef.current;
          if (runActiveRef.current && (st === 'running' || st === 'queued')) {
            stall = advanced ? 0 : stall + 1;
            if (stall < TRANSCRIPT_STALL_LIMIT) {
              timer = setTimeout(() => void pull(), transcriptPollDelayMs(stall));
            }
          }
        }
      }
    };
    void pull();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [execAgent, msg.id, sessionId, laneWfFetch]);
  const execView = execData && execAgent && execData.forId === execAgent.id ? execData.data : null;
  // 底缘扫描线门禁（契约 300，与 TaskCard 的 showSweep 同范式）：仅**运行态且卡头下方确有
  // 分行内容**时才挂；终态一律不挂，防误导「仍在运行」。阶段行只在 `memberCount > 0` 时渲染
  // （`phaseCount` 即实际渲染的阶段数），0 成员时预建空阶段不产下行，故不得再用
  // `phases.length` 把扫描线挂住；旧注释说「阶段行随 hasPhases 恒渲染」已失真。
  const hasPhases = phaseCount > 0;
  const hasUsageStats = !!usage && (usage.totalTokens > 0 || usage.toolUses > 0 || usage.durationMs > 0 || liveMsRef.current > 0);
  // 统计行**只承载读数**（说明触发器已上提到卡头，见卡头条注释）：有读数才渲染该行，
  // 零读数整行不渲染 —— 用户 2026-10-12 实拍报障「第二行信息为何是空的，只有后面一个
  // 信息图标」：DSH 的 run 用量只在 run-end 补读，运行中的卡「有说明、零读数」是常态，
  // ⓘ 挂在统计行上就会让这行只剩右端一个图标。扫描线门禁（契约 300）同源。
  const hasMetaRow = hasUsageStats;
  const hasBottomContent = open || hasPhases || hasMetaRow;
  const showSweep = active && hasBottomContent;

  return (
    <div
      data-workflow-card="1"
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active
          ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : 'border-line bg-bg-panel/60'
      }`}
    >
      {/* 卡头行 = 折叠开关（左，占满剩余宽度）+ 说明触发器（右，**兄弟节点**）+ 展开箭头。
          ⓘ 放这里而不是统计行里：统计行是「有读数才有」的行，把触发器挂在它上面，会让
          「有说明、零读数」（DSH 的 run 用量只在 run-end 补读，运行中的卡恒为此态）多出
          一条只有 ⓘ 的空行 —— 用户 2026-10-12 实拍报障「第二行信息为何是空的，只有后面
          一个信息图标」。触屏热区 28px（`h-7 w-7`，契约 296/346）不变，只换挂载位。 */}
      <div className={`flex w-full items-center gap-0.5 px-2.5 ${showSweep ? 'card-sweep' : ''}`}>
        <button
          type="button"
          data-workflow-header="1"
          disabled={!collapsible || failure.headerIntent === 'none'}
          onClick={(e) => {
            // 禁用的卡头不再发触觉：没有可兑现的意图却震动一下，等于告诉用户「有反应」。
            if (!collapsible || failure.headerIntent === 'none') return;

            rememberScrollPin(e.currentTarget);

            haptics.impact('light');
            toggleWorkflowCardHeader(cardKey, failure.headerIntent);
          }}
          aria-expanded={!collapsible || failure.headerIntent === 'none' ? undefined : headerExpanded}
          className="flex min-w-0 flex-1 items-center gap-2.5 px-1 py-2.5 text-left disabled:cursor-default"
        >
          {/* 左侧 24px 复合圆片 + 金色引力星轨与公转星芒（与 TaskCard 100% 同构，契约 29） */}
          <span
            className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-all duration-300 ${CARD_ICON_SLOT_CLASS[statusTone]}`}
            aria-hidden
          >
            <Infinity
              size={13}
              strokeWidth={2.2}
              className={CARD_ICON_CLASS[statusTone]}
            />
            {active && (
              <div className="pointer-events-none absolute -inset-1 flex items-center justify-center">
                <svg width="32" height="32" viewBox="0 0 32 32" fill="none" className="overflow-visible">
                  {/* 金色引力星轨 */}
                  <circle
                    cx="16"
                    cy="16"
                    r="14"
                    stroke="var(--accent)"
                    strokeWidth="0.75"
                    strokeDasharray="1.5 2.5"
                    opacity="0.35"
                  />
                  {/* 顺时针公转星芒群 */}
                  <g className="engine-orbit-ring" style={{ transformOrigin: '16px 16px' }}>
                    {/* 主星芒 (12点) */}
                    <path
                      className="brand-sparkle"
                      style={{ animationDelay: '0s' }}
                      d={orbitStarPath(16, 2, 2.6)}
                      fill="var(--brand-star)"
                    />
                    {/* 次星芒 (4点) */}
                    <path
                      className="brand-sparkle"
                      style={{ animationDelay: '-0.8s' }}
                      d={orbitStarPath(28.12, 23, 2.0)}
                      fill="var(--brand-star)"
                    />
                    {/* 伴星芒 (8点) */}
                    <path
                      className="brand-sparkle"
                      style={{ animationDelay: '-0.4s' }}
                      d={orbitStarPath(3.88, 23, 1.6)}
                      fill="var(--brand-star)"
                    />
                  </g>
                </svg>
              </div>
            )}
          </span>
  
          {/* 标题与统计胶囊 */}
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold text-ink leading-tight">
              {msg.title || t('workflowTask')}
            </span>
            <span className="shrink-0 rounded-full bg-bg-active/70 px-1.5 py-0.5 text-[9.5px] font-mono text-ink-faint tabular-nums">
              {headerCount}
            </span>
          </div>

          {/* 终态状态文字。运行态不挂文字：左侧 24px 圆片已有金色引力星轨 + 公转星芒（契约 29），
              卡框金描边与底缘扫描线（契约 300）同为其在跑信号。终态无星轨，文字是唯一出口。 */}
          {!active && (
            <span data-workflow-status-badge="current" className={`shrink-0 text-[11.5px] ${CARD_STATUS_CLASS[statusTone]}`}>{statusText}</span>
          )}
        </button>

        {/* 说明触发器（ⓘ）：置于折叠箭头左侧，作为卡头辅助入口（用户裁决：info 按钮不得位于折叠箭头右侧）。
            触屏无 hover（契约 346），走点按就地展开。热区 28px（h-7 w-7，契约 296/346）。 */}
        {descText && (
          <button
            type="button"
            aria-label={t('workflowDescLabel')}
            aria-expanded={descOpen}
            aria-controls={wfDescId}
            onClick={(e) => {
              rememberScrollPin(e.currentTarget);

              haptics.impact('light');
              setDescOpen((v) => !v);
            }}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-xl transition-colors active:opacity-70 ${descOpen ? 'text-accent' : 'text-ink-faint/70'}`}
          >
            <Ic name="info" size={12} />
          </button>
        )}

        {/* 展开/折叠箭头（行尾终极操作，置于最右端）：与卡头共用同一意图迁移。
            箭头方向取「此刻真正生效的展开态」；没有可兑现意图（`headerIntent === 'none'`）
            时不渲染箭头 —— 画一个点了不动的手柄比没有手柄更糟。 */}
        {collapsible && failure.headerIntent !== 'none' && (
          <button
            type="button"
            data-workflow-header-arrow="1"
            data-expanded={headerExpanded}
            onClick={(e) => {
              rememberScrollPin(e.currentTarget);

              haptics.impact('light');
              toggleWorkflowCardHeader(cardKey, failure.headerIntent);
            }}
            aria-hidden="true"
            tabIndex={-1}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl text-ink-faint transition-colors active:opacity-70"
          >
            <Ic name={headerExpanded ? 'chevD' : 'chevR'} size={12} className="shrink-0" />
          </button>
        )}
      </div>

      {/* 失败原因块：位于卡头与 meta 行之间，**在 `max-h-[380px]` 内容滚动容器之外** ——
          失败原因不该随内容区一起滚走。中性底衬、无红框（契约 81）。
          0 成员与有成员共用同一块：前者是「为什么一个都没起来」的唯一答案。 */}
      {failure.show && (
        <div data-workflow-failure="1" className="border-t border-line/60 bg-bg-canvas/20 px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-err">
              <CircleAlert size={10} aria-hidden />
              {t('workflowFailureReason')}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {failure.text && (
                <button
                  type="button"
                  aria-expanded={cardState.reasonOpen}
                  aria-controls={wfFailureId}
                  onClick={(e) => {
                    rememberScrollPin(e.currentTarget);

                    haptics.impact('light');
                    toggleWorkflowCardHeader(cardKey, 'reason');
                  }}
                  className="flex h-7 items-center rounded-lg px-2 text-[11px] text-ink-faint transition-colors active:bg-bg-hover"
                >
                  {cardState.reasonOpen ? t('collapse') : t('expand')}
                </button>
              )}
              {failure.text && (
                <button
                  type="button"
                  aria-label={t('workflowCopyReason')}
                  // 触觉只由 useCopyFeedback 发声（成功/失败各一次 notification）：
                  // 同一动作再叠 impact 是双震动、没有信息增量（契约 176 已由 Hook 兑现）。
                  onClick={() => void copy(failure.text, 'reason')}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-faint transition-colors active:bg-bg-hover"
                >
                  <Ic
                    name={isCopied('reason') ? 'check' : 'copy'}
                    size={12}
                    className={isCopied('reason') ? 'text-ok' : undefined}
                  />
                </button>
              )}
            </div>
          </div>
          <div
            id={wfFailureId}
            data-workflow-failure-body="1"
            className={`whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-ink-soft ${
              cardState.reasonOpen ? 'max-h-[200px] overflow-y-auto scroll-quiet' : 'line-clamp-2'
            }`}
          >
            {reasonText}
          </div>
        </div>
      )}

      {/* 聚合用量行（**纯读数行**）：有读数才渲染、零读数整行不渲染。说明触发器不在这里
          （已在卡头，见卡头条注释）—— 它若挂本行，零读数时本行就只剩一个右端图标、
          读成一条空条（用户 2026-10-12 报障）。 */}
      {hasMetaRow && (
        <div
          data-meta-row
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line/60 bg-bg-canvas/30 px-3 py-1.5 font-mono text-[10px] text-ink-faint"
        >
          {usage && usage.totalTokens > 0 && (
            <span className="flex items-center gap-1">
              <span className="text-[9px] uppercase font-sans text-ink-faint/70 tracking-wider">{t('workflowStatTokens')}</span>
              <span className="text-ink-soft tabular-nums">{fmtTokens(usage.totalTokens)}</span>
            </span>
          )}
          {usage && usage.toolUses > 0 && (
            <span className="flex items-center gap-1">
              <span className="text-[9px] uppercase font-sans text-ink-faint/70 tracking-wider">{t('workflowStatCalls')}</span>
              <span className="text-ink-soft tabular-nums">{fmtInt(usage.toolUses)}</span>
            </span>
          )}
          {usage && (usage.durationMs > 0 || liveMsRef.current > 0) && (
            <span className="flex items-center gap-1">
              <span className="text-[9px] uppercase font-sans text-ink-faint/70 tracking-wider">{t('workflowStatTime')}</span>
              <span className="text-ink-soft tabular-nums">
                {fmtDurationShort(
                  active ? liveMsRef.current : Math.max(usage.durationMs, liveMsRef.current),
                )}
              </span>
            </span>
          )}
        </div>
      )}

      {/* 说明揭示条：随 ⓘ 开合，紧贴统计行下方、内容区之外 —— 内容区有 `max-h-[380px]`
          滚动限高，说明放进去会被滚动裁掉。 */}
      {descText && descOpen && (
        <div
          id={wfDescId}
          className="border-t border-line/60 bg-bg-canvas/20 px-3 py-2 text-[11.5px] leading-relaxed text-ink-soft whitespace-pre-wrap"
        >
          {descText}
        </div>
      )}

      {/* 卡级折叠**只收起 step 列表** —— 用量行、阶段摘要行（阶段标题 + 计数）与底部结论
          摘要**恒在**。用户 2026-10-09 实测的卡就是这个形态（折叠态下箭头朝右、三行阶段
          摘要照样在屏上）。这同时是「一次点击一个意图」的前提：阶段行在折叠态下可点，
          否则「点阶段要点两下」根本无从发生。
          内容区滚动条走 `.scroll-quiet`（默认全透明、交互才淡显）。
          挂载 `.scrollbar-stable` 与 `scrollbarGutter: 'stable'` 常驻预留滚动条槽位（契约 96），
          杜绝展开子代理列表生成垂直滚动条时可用宽度突变导致右侧 0/4 等指标横向左移抖动。 */}
      <div
        className={`${
          collapsible
            ? 'max-h-[380px] overflow-y-auto scroll-quiet scrollbar-stable [scrollbar-gutter:stable]'
            : ''
        } border-t border-line/60 bg-bg-panel/40 pl-3 pr-2 py-2 space-y-2`}
        style={collapsible ? { scrollbarGutter: 'stable' } : undefined}
      >
        {memberCount === 0 && <div className="py-1 text-[11.5px] text-ink-faint">{t(workflowEmptyStateKey(msg.status))}</div>}
        {/* 0 成员时连预建的空阶段头也不渲染：`Phase 1 0/0` 对用户是纯噪声，空态句已说明。 */}
        {phaseCount > 0 && phases.map((phase, phaseIdx) => {
          // 阶段多状态细分判据：
          // - isPhaseRunning：活跃卡中存在 running 子代理，折叠态与展开态均由金边/微背景/BrandSpinner 强显
          // - isPhaseFailed：存在失败子代理且无重跑中成员（终态或阻断态）
          // - isPhaseDone：全部子代理完成且无失败（契约 374：图形信号由 CircleCheck 承担）
          // - isPhaseEmpty：预置步骤但尚未注入任何子代理（如 0/0 阶段）
          const totalAgents = phase.agents.length;
          const runningAgents = phase.agents.filter((a) => a.state === 'running').length;
          const doneAgents = phase.agents.filter((a) => a.state === 'done').length;
          const failedAgents = phase.agents.filter((a) => a.state === 'failed').length;
          const cancelledAgents = phase.agents.filter((a) => a.state === 'cancelled').length;

          const isPhaseRunning = active && runningAgents > 0;
          const isPhaseFailed = failedAgents > 0 && !isPhaseRunning;
          const isPhaseDone = totalAgents > 0 && (doneAgents + cancelledAgents === totalAgents) && failedAgents === 0;
          const isPhaseEmpty = totalAgents === 0;

          // 箭头与 aria 反映**此刻是否真的看得见**（卡级折叠 ∧ 阶段折叠，契约 385）
          const phaseVisible = isWorkflowPhaseVisible(cardKey, phase.title);
          return (
            <div key={phase.title} className={phaseIdx > 0 ? "pt-2 space-y-1" : "space-y-1"}>
              {/* 阶段标题行（克制极简 Section Header）：
                  左缘零缩进（与子代理图标槽严格同列垂线对齐，杜绝 Step 反向缩进问题）；
                  去整行背景色与边框（契约 2 去嵌套框）；去冗余的「步骤 N」文本 Tag；
                  在途信号完全收敛于右侧胶囊（BrandSpinner 动效 + 计数），折叠态一目了然且版面通透克制。 */}
              <button
                type="button"
                onClick={(e) => {
                  rememberScrollPin(e.currentTarget);
                  haptics.impact('light');
                  toggleWorkflowPhase(cardKey, phase.title);
                }}
                aria-expanded={phaseVisible}
                className="group/phase flex w-full items-center gap-2 py-1.5 text-left transition-opacity active:opacity-70 select-none"
              >
                <span
                  className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center transition-colors ${
                    isPhaseRunning ? 'text-accent' : isPhaseFailed ? 'text-err' : 'text-ink-faint'
                  }`}
                >
                  <Ic name={phaseVisible ? 'chevD' : 'chevR'} size={11} />
                </span>
                <span
                  className={`min-w-0 flex-1 truncate text-[12px] font-semibold ${
                    isPhaseRunning
                      ? 'text-ink'
                      : isPhaseFailed
                        ? 'text-err'
                        : isPhaseEmpty
                          ? 'text-ink-faint/70'
                          : 'text-ink-soft'
                  }`}
                >
                  {phase.title}
                </span>
                <span
                  className={`shrink-0 flex items-center gap-1.5 text-[10px] font-mono tabular-nums rounded px-2 py-0.5 transition-colors ${
                    isPhaseRunning
                      ? 'bg-accent/15 border border-accent/25 text-accent font-semibold'
                      : isPhaseFailed
                        ? 'bg-err/10 border border-err/20 text-err font-medium'
                        : isPhaseDone
                          ? 'bg-bg-active/70 text-ink-soft'
                          : 'bg-bg-active/40 text-ink-faint/60'
                  }`}
                >
                  {isPhaseRunning && (
                    <BrandSpinner size={10} className="text-accent shrink-0" />
                  )}
                  {isPhaseDone && (
                    <CircleCheck size={10} className="text-ok/80 shrink-0" />
                  )}
                  {isPhaseFailed && (
                    <CircleAlert size={10} className="text-err shrink-0" />
                  )}
                  <span>{phaseCountText(phase)}</span>
                </span>
              </button>

              {/* 子代理列表：1px 轻量半透明微导轨（同轴于上方 14px 箭头插槽中心 x=7px，仅 8px 紧凑内缩，方案 B）*/}
              <Collapsible open={phaseVisible}>
                <div className="ml-[6px] border-l border-line/40 pl-2 space-y-1 pt-0.5 pb-1">
                {phase.agents.map((agent) => {
                  const durText =
                    agent.state === 'running' && agent.startedAt != null && agent.lastProgressAt != null
                      ? fmtDurationShort(
                          Math.max(
                            0,
                            (active ? nowTick : agent.lastProgressAt) - agent.startedAt,
                          ),
                        )
                      : agent.durationMs != null
                        ? fmtDurationShort(agent.durationMs)
                        : '';

                  const expandable = !!(agent.promptPreview || agent.resultPreview);

                  return (
                    <div key={agent.id} className="group">
                      {/* 放大按钮**只占首行**（绝对定位于首行右端，见下方注释）：行容器因此必须是
                          定位上下文。此前 ⤢ 是 `alignSelf: stretch` 的弹性子项，纵向贯穿两行 ——
                          次行的「执行过程预览 / 模型名 / tokens / 耗时」被它恒定吃掉 27px
                          （用户 2026-10-08 截图裁决「放大按钮提到标题那行水平对齐，不占用第二行
                          空间」）。 */}
                      <div className="relative flex items-stretch rounded-lg">
                        <button
                          type="button"
                          onClick={(e) => {
                            if (!expandable) return;
                            rememberScrollPin(e.currentTarget);
                            haptics.impact('light');
                            setWorkflowAgentOpen(cardKey, agent.id, !agentOpen[agent.id]);
                          }}
                          aria-expanded={expandable ? !!agentOpen[agent.id] : undefined}
                          className={`min-w-0 flex-1 text-left py-1.5 pr-2 ${expandable ? 'cursor-pointer' : 'cursor-default'}`}
                        >
                          {/* 首行：状态图标 (14px 图标槽) + 完整任务标题（弹性独占，零压缩零截断）。
                              行尾**不挂**展开箭头（用户 2026-10-07 裁决，与子代理任务卡 TaskCard 的
                              「动作去重」同款，契约 236）：整行点击即展开/收起，箭头既冗余又吃掉
                              标题空间；开合态由展开卡片的出现本身表达，`aria-expanded` 照旧对外暴露。
                              左内边距由 px-2 收敛为 0：图标槽与阶段行箭头同列起排（见上方容器注释）。
                              `min-h-5`（20px 最小高）把首行钉成定高带：⤢ 的命中盒 `top-0
                              h-[30px]`（0..30px）+ `pt-0.5` ⇒ 内容盒 2..30，图标中心 16px 与
                              标题行同心，下缘 30px 正好与次行顶缘（6 + 20 + mt-1 4 = 30）齐平 ——
                              既不越入次行，也不必把行撑高。**刻意用 `min-h-5` 而非 `h-5`**：
                              字号/文本缩放把行盒顶高时行跟着长高（不向 mt-1 的 4px 间隙外溢）。
                              `pr-5`（20px）+ 按钮 `pr-2`（8px）= 28px，正好等于 ⤢ 命中盒宽：
                              标题内容右缘与热区左缘严格齐平（残差 0px），标题绝不钻到图标底下；
                              次行不加任何右让位，故贯穿到按钮内容右缘。 */}
                          <div className="flex min-h-5 items-center gap-2 min-w-0 pr-5">
                            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center text-ink-faint">
                              {agent.state === 'running' ? (
                                <BrandSpinner size={11} />
                              ) : agent.state === 'done' ? (
                                <CircleCheck size={11} className="text-ink-faint" />
                              ) : agent.state === 'failed' ? (
                                <CircleAlert size={11} className="text-err" />
                              ) : (
                                <Circle size={9} className="text-ink-faint" />
                              )}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
                              {agent.label}
                            </span>
                            {agent.error && (
                              <span className="shrink-0 max-w-[90px] truncate text-[9.5px] text-err font-medium">{agent.error}</span>
                            )}
                          </div>

                          {/* 次行：对齐于文字首列（pl-[22px]，契约 11 / 236）。
                              左右两段分流（与桌面同构）：左侧承载身份与在途工具（弹性截断），
                              右侧承载 Tokens 用量与耗时时长（恒定右对齐，消除在途与终态左右跳变）。 */}
                          <div className="mt-1 flex items-center justify-between gap-1.5 pl-[22px] font-mono text-[9.5px] text-ink-faint">
                            {/* 左侧：子代理类别（先于模型名，光学对齐）+ 模型名 + 复用微标（移动端不展示残片在途命令，空间归还模型，由 ⤢ 抽屉承载） */}
                            <div className="min-w-0 flex-1 flex items-center gap-1.5 overflow-hidden">
                              {agent.agentType && (
                                <span className="shrink-0 rounded bg-bg-active/80 px-1 py-px text-[9px] text-ink-soft font-mono -ml-1">
                                  {agent.agentType}
                                </span>
                              )}
                              {agent.model && (
                                <span className="min-w-0 flex-1 truncate text-ink-soft font-mono">
                                  {agent.model}
                                </span>
                              )}
                              {agent.cached && (
                                <span className="shrink-0 text-accent font-sans">{t('workflowCached')}</span>
                              )}
                            </div>

                            {/* 右侧：Tokens 用量 + 耗时时长（恒定右对齐至放大按钮下方，与右上操作区垂直同轴） */}
                            {(agent.tokens != null && agent.tokens > 0 || durText) && (
                              <div className="shrink-0 flex items-center gap-1.5 tabular-nums">
                                {agent.tokens != null && agent.tokens > 0 && (
                                  <span>{fmtTokens(agent.tokens)}</span>
                                )}
                                {durText && (
                                  <span className="text-right min-w-[32px]">{durText}</span>
                                )}
                              </div>
                            )}
                          </div>
                        </button>

                        {/* 过程流抽屉直达入口：幽灵放大图标（与 TaskCard 卡头同构，契约 236）。
                            **绝对定位于首行右端**（不再是纵向贯穿的弹性子项）—— 与首行标题水平
                            对齐：首行 `min-h-5` 20px、起点 py-1.5 6px ⇒ 行心 16px。
                            **命中盒在「下缘不得越过次行顶缘（30px）」这条硬约束内取满**：
                            `top-0 h-[30px]`（0..30px）+ `pt-0.5` ⇒ 内容盒 2..30（28px），图标
                            中心 2 + 14 = 16px（残差 0.0px），命中盒拿到 **28×30** 而非只 28×28
                            —— 触控面积是「上提」的固有代价，能在约束内补回的必须补满。
                            与行按钮平级非嵌套；点击打开全屏贴底大抽屉。 */}
                        <button
                          type="button"
                          aria-label={t('workflowViewProcess')}
                          onClick={(e) => {
                            e.stopPropagation();
                            haptics.impact('light');
                            setExecAgent({ id: agent.id, label: agent.label });
                          }}
                          className="absolute right-0 top-0 flex h-[30px] w-7 items-center justify-center pt-0.5 text-ink-faint active:text-accent active:scale-95"
                        >
                          <Ic name="maximize" size={11} />
                        </button>
                      </div>

                      {/* 结构化展开卡片（契约 43 几何同心圆角） */}
                      {agentOpen[agent.id] && (agent.promptPreview || agent.resultPreview) && (
                        <div className="ml-5 my-2 space-y-2 rounded-2xl border border-line/50 bg-bg-canvas/50 p-2">
                          {agent.promptPreview && (
                            <div>
                              <div className="mb-1 flex items-center gap-1.5 text-[9px] font-semibold uppercase tracking-wider text-ink-faint">
                                <span className="h-1.5 w-1.5 rounded-full bg-accent/70" />
                                {t('workflowShowPrompt')}
                              </div>
                              <div className="rounded-lg border border-line/20 bg-bg-panel/80 p-2 text-[11px] font-sans leading-relaxed text-ink-soft whitespace-pre-wrap max-h-36 overflow-y-auto scroll-quiet">
                                {agent.promptPreview}
                              </div>
                            </div>
                          )}
                          {agent.resultPreview && (
                            <div>
                              <div className="mb-1 flex items-center gap-1.5 text-[9px] font-semibold uppercase tracking-wider text-ink-faint">
                                <span className="h-1.5 w-1.5 rounded-full bg-ok/70" />
                                {t('workflowShowResult')}
                              </div>
                              <div className="rounded-lg border border-line/20 bg-bg-panel/80 p-2 text-[11px] font-sans leading-relaxed text-ink-soft whitespace-pre-wrap max-h-36 overflow-y-auto scroll-quiet">
                                {agent.resultPreview}
                              </div>
                            </div>
                          )}
                          <div className="flex items-center justify-between pt-0.5">
                            <span className="font-mono text-[9px] text-ink-faint/60 truncate max-w-[120px]">
                              {agent.id}
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                haptics.impact('light');
                                setExecAgent({ id: agent.id, label: agent.label });
                              }}
                              className="flex items-center gap-1 rounded-lg border border-line bg-bg-panel px-2 py-0.5 text-[10px] font-medium text-ink active:scale-95"
                            >
                              <Ic name="maximize" size={10} />
                              {t('workflowViewProcess')}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
                  </div>
                </Collapsible>
              </div>
            );
          })}

        {/* 底部工作流全局结论/摘要卡片：与用户实测通过的形态一致 —— 它仍随卡级折叠收起
            （长正文属明细；恒可见的是阶段标题与计数，不是结论全文）。
            正文只读共享清洗后的 `summaryText`：同文摘要与引擎内部兜底串已在共享层清空，
            这里不再直接读 `wf.summary`（否则失败原因会在同屏出现两遍）。 */}
        {open && failure.summaryText && (
          <div data-workflow-summary="1" className="mt-2 rounded-2xl border border-line/50 bg-bg-canvas/40 p-2">
            <div className="mb-1 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">
              {t('subagentResult')}
            </div>
            <div className="max-h-60 overflow-y-auto scroll-quiet whitespace-pre-wrap font-sans text-[11.5px] leading-relaxed text-ink-soft">
              {failure.summaryText}
            </div>
          </div>
        )}
      </div>

      {/* 子代理执行过程（复用 SubagentTranscriptSheet，契约 150）：读盘按需、运行中 3s 轮询。
          降级说明（缺失/不可得/超限）传进抽屉内如实呈现（契约 225），勿只留空态。
          closed 按「被查看 agent 自己的状态 ∧ run 未终态」判定 —— 整场还在跑而该 agent 已
          结束时，一份已完结的转录不该被当「未封闭」处理；反向 agent 卡在 running 而 run
          已终态时同样收折（与桌面大窗同口径）。 */}
      <SubagentTranscriptSheet
        open={execAgent != null}
        title={execAgent?.label ?? ''}
        onClose={() => setExecAgent(null)}
        entries={execView?.entries ?? []}
        closed={!active || (execAgentState !== undefined && execAgentState !== 'running' && execAgentState !== 'queued')}
        taskPrompt={execView?.taskPrompt}
        notice={
          execView?.missing
            ? t('workflowProcessMissing')
            : execView?.unavailable
              ? t('workflowProcessUnavailable')
              : execView?.tooLarge
                ? t('workflowProcessTooLarge')
                : undefined
        }
      />
    </div>
  );
}

/** 代码评审结论卡（桌面 ReviewCard 同构）：卡头条数/level/验证计数，逐条
 *  `file:line` + verdict/outcome + 摘要，点行展开失败场景。移动端无 hover，
 *  复制按钮常驻（契约 346）；文件路径点击复制坐标（移动端没有编辑器面板）。 */
function ReviewCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const failed = msg.status === 'failed';
  const items = msg.findings?.items ?? [];
  const level = msg.findings?.level;
  const confirmed = items.filter((f) => f.verdict === 'CONFIRMED').length;
  const plausible = items.length - confirmed;
  const visible = showAll ? items : items.slice(0, 3);
  const hidden = items.length - visible.length;
  const markdown = useMemo(() => {
    const head = `## ${t('reviewTitle')} — ${t('reviewFindings', { n: items.length })}${level ? ` (${level})` : ''}`;
    const rows = items.map((f, i) => {
      const meta = [f.verdict, f.outcome, f.category].filter(Boolean).join(' · ');
      return `${i + 1}. ${meta ? `**${meta}** ` : ''}\`${findingLine(f)}\` — ${f.summary}\n   ${f.failureScenario.replace(/\n/g, '\n   ')}`;
    });
    return [head, ...rows].join('\n\n');
  }, [items, level, t]);
  const copyAll = (): void => {
    haptics.impact('light');
    void copyText(markdown).then((ok) => {
      if (ok) setCopied(true);
    });
  };
  const onHead = (): void => {
    haptics.impact('light');
    setOpen(!open);
  };
  const toggleFinding = (i: number): void => {
    haptics.impact('light');
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };
  return (
    <div
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]' : failed ? 'border-err/30 bg-bg-panel/60' : 'border-line bg-bg-panel/60'
      }`}
    >
      <div className="flex items-center gap-2.5 px-3 py-2.5">
        <button type="button" onClick={onHead} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${active ? 'bg-accent/10 text-accent' : failed ? 'bg-err/10 text-err' : 'bg-bg-hover text-ink-faint'}`}>
            {active ? <BrandSpinner size={12} /> : <Ic name="clipCheck" size={12} />}
          </span>
          <span className="truncate text-[13px] font-semibold leading-tight text-ink">{t('reviewTitle')}</span>
          <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-faint">
            {t('reviewFindings', { n: items.length })}
          </span>
          {level && <span className="shrink-0 rounded-full border border-line px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">{level}</span>}
        </button>
        {items.length > 0 && (
          <button
            type="button"
            onClick={copyAll}
            aria-label={t('reviewCopyAll')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint active:bg-bg-hover"
          >
            <Ic name={copied ? 'clipCheck' : 'copy'} size={13} className={copied ? 'text-ok' : undefined} />
          </button>
        )}
        <button type="button" onClick={onHead} aria-label={open ? t('collapse') : t('expand')} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint active:bg-bg-hover">
          <Ic name={open ? 'chevD' : 'chevR'} size={13} />
        </button>
      </div>
      <Collapsible open={open}>
        <div className="max-h-[380px] space-y-2 overflow-auto border-t border-line/60 bg-bg-panel/40 px-3 py-2.5 scroll-quiet">
          {items.length === 0 ? (
            <div className="whitespace-pre-wrap break-words py-1 text-[11.5px] leading-[17px] text-ink-faint">
              {active ? t('reviewLoading') : msg.detail || t('reviewNoFindings')}
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 text-[10.5px] tabular-nums text-ink-faint">
                {confirmed > 0 && <span style={{ color: 'var(--ok)' }}>{t('reviewConfirmedCount', { n: confirmed })}</span>}
                {plausible > 0 && <span>{t('reviewPlausibleCount', { n: plausible })}</span>}
              </div>
              {visible.map((f, i) => {
                const isOpen = expanded.has(i);
                return (
                  <button
                    key={`${f.file}:${f.line ?? 0}:${i}`}
                    type="button"
                    onClick={() => toggleFinding(i)}
                    className="w-full rounded-lg border border-line/60 bg-bg-panel/50 px-2.5 py-2 text-left active:bg-bg-hover"
                  >
                    <div className="flex flex-wrap items-baseline gap-1.5">
                      <span className="font-mono text-[11px] leading-[16px] text-accent">{findingLine(f)}</span>
                      {f.verdict && (
                        <span
                          className="rounded border px-1 py-0.5 font-mono text-[9px] leading-[11px]"
                          style={
                            f.verdict === 'CONFIRMED'
                              ? { color: 'var(--ok)', borderColor: 'color-mix(in srgb, var(--ok) 30%, transparent)', background: 'color-mix(in srgb, var(--ok) 10%, transparent)' }
                              : { color: 'var(--ink-faint)', borderColor: 'var(--line)', background: 'var(--bg-active)' }
                          }
                        >
                          {f.verdict}
                        </span>
                      )}
                      {f.outcome && (
                        <span className="font-mono text-[9px] leading-[11px]" style={{ color: f.outcome === 'fixed' ? 'var(--ok)' : 'var(--ink-faint)' }}>
                          {t(REVIEW_OUTCOME_LABEL_KEY[f.outcome])}
                        </span>
                      )}
                      {f.category && (
                        <span className="font-mono text-[9px] leading-[11px]" style={{ color: 'var(--ink-faint)' }}>
                          {f.category}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-[12px] leading-[17px] text-ink">{f.shortSummary ?? f.summary}</div>
                    {isOpen && (
                      <div className="mt-1.5 whitespace-pre-wrap break-words text-[11.5px] leading-[17px]" style={{ color: 'var(--ink-soft)' }}>
                        {f.failureScenario}
                      </div>
                    )}
                  </button>
                );
              })}
              {hidden > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    setShowAll(true);
                  }}
                  className="w-full rounded-md py-1 text-[11px] text-ink-faint active:bg-bg-hover"
                >
                  {t('reviewMore', { n: hidden })}
                </button>
              )}
            </>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/** Claude Code `Monitor` 工具卡（手机端）：命令/WS 长驻观察。折叠态一行摘要，
 *  展开看目标与有界事件尾部；不把每行 stdout 灌进主对话。 */
function MonitorCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const m = msg.monitor;
  if (!m) return <ToolLine msg={msg} />;
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const failed = msg.status === 'failed';
  const canceled = msg.status === 'canceled';
  // 耗时只认主进程算好的 elapsedMs（运行中由投影按主进程时钟外推，终态由适配器
  // 定格）。**绝不用本机时钟减远端 startedAt**（契约 347：主机/手机钟差会显示负值
  // 或虚高；startedAt 也不再下发）。
  const elapsed = msg.elapsedMs ?? msg.durationMs;
  const statusLabel = active
    ? t('bgMonitorWatching')
    : m.timedOut
      ? t('bgMonitorTimedOut')
      : canceled
        ? t('bgMonitorCanceled')
        : failed
          ? t('bgMonitorFailed')
          : t('bgMonitorDone');
  return (
    <div className="py-1">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 text-left"
        style={{ minHeight: 24 }}
        aria-expanded={open}
        aria-label={open ? t('bgRailCollapse') : t('bgRailExpand')}
      >
        {active ? (
          <BrandSpinner size={12} color="var(--accent)" />
        ) : (
          <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
        )}
        <Radar size={13} className="shrink-0 text-accent" strokeWidth={2} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{msg.title || m.target}</span>
        <span className="shrink-0 text-[10.5px] text-ink-faint">{statusLabel}</span>
        {elapsed != null && (
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
            {fmtDurationShort(elapsed)}
          </span>
        )}
        {m.eventCount != null && (
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
            {t('bgMonitorEvents', { n: m.eventCount })}
          </span>
        )}
        {open ? (
          <ChevronDown size={13} className="shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight size={13} className="shrink-0 text-ink-faint" />
        )}
      </button>
      {m.lastEvent && !open && (
        <div className="mt-0.5 truncate pl-[27px] font-mono text-[11px] text-ink-faint">{m.lastEvent}</div>
      )}
      {open && (
        <div className="mt-1 rounded-lg bg-bg-input/60 p-2">
          <div className="flex items-center gap-2 font-mono text-[11.5px] text-ink-faint">
            <span className="shrink-0">{m.kind === 'ws' ? 'WS' : '$'}</span>
            <span className="min-w-0 flex-1 break-all">{m.target}</span>
            <button
              onClick={() => {
                haptics.impact('light');
                void copyText(m.target);
              }}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-accent active:bg-bg-hover"
              aria-label={t('bgMonitorCopyTarget')}
            >
              <Copy size={12} />
            </button>
          </div>
          {m.events?.length ? (
            <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-5 text-ink-soft">
              {m.events.join('\n')}
            </pre>
          ) : (
            <div className="mt-1.5 text-[11px] text-ink-faint">{t('bgMonitorNoEvents')}</div>
          )}
          {(m.exitCode != null || m.timedOut) && (
            <div className="mt-1 flex gap-2 text-[11px] text-ink-faint">
              {m.exitCode != null && <span>{t('bgMonitorExitCode', { code: m.exitCode })}</span>}
              {m.timedOut && <span className="text-warn">{t('bgMonitorTimedOut')}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 独立工具分派（桌面 ToolCallItem 手机口径）：分派类别一律走
 *  `@shared/toolPresentation.toolPresentationOf`（双端唯一真源），端内不再写
 *  isWorkflowTool / isTaskTool / isTeamRosterTool 这类本地判定。
 *  ListAgents 不再是独立卡：它归类为 `line`，落 ToolLine（活动组内同理）。 */
export function ToolStandalone({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const presentation = toolPresentationOf(msg);
  switch (presentation) {
    case 'skillProposal':
      return <SkillProposalCard msg={msg} />;
    case 'monitor':
      return <MonitorCard msg={msg} />;
    case 'workflow':
      return <WorkflowCard msg={msg} />;
    case 'review':
      return <ReviewCard msg={msg} />;
    case 'compact':
      return <CompactionCard title={msg.title} status={msg.status} />;
    case 'task':
      return <TaskCard msg={msg} />;
    case 'edit':
      return <EditCard msg={msg} />;
    case 'shell':
      return <ShellCard msg={msg} />;
    case 'line':
      return <ToolLine msg={msg} />;
  }
  // 穷尽性守卫：新增 presentation 而这里漏接线 → typecheck 报错（不静默降级）。
  return assertNever(presentation);
}

/** 四角星芒路径：中心点 + 四个尖角（凹菱形）。 */
// 轨道小星 path 已下沉 @shared/starGlyphs（与桌面/手机 PlanetOrbit 同一份）。

/**
 * 子代理三维性能指标（tok / 耗时 / 工具数）—— **双端唯一实现**（桌面 SubagentSection
 * 同款口径的镜像件；桌面在 `src/renderer/src/components/SubagentTranscript.tsx`）。
 *
 * 视觉契约（2026-09-27 分隔线收敛 + 模块身份）：
 *  - **只出内容，不出 chrome**（无边框、无底色、无 padding）—— 面板外框由调用方给，
 *    这样它才能与紧随其后的转录**共用同一条入口线**：stats 在场时由 stats 承担
 *    「卡头 → 过程」那条线，转录容器就不再画线（否则两面板各画一条 = 两根连排横线，
 *    这是「线太多」的主因）。
 *  - **模块身份靠标签而非分隔线**：`用量` 小标与转录的 `执行过程` 同款（uppercase
 *    tracking 弱色），线少了但「这是另一块」照样一眼可辨 —— 卡内既有设计语言本就
 *    如此（任务 / 结果摘要 / 执行过程都靠标签立身份）。
 *  - 数值行**不再挂 `border-b`** —— 它下面没有需要分隔的东西，纯冗余（旧实现有）。
 *  - 图标（⚡/⏱️/🔧）是手机端口径；桌面同位置只给纯文本，双端语义一致、字面各随其端。
 */
export function SubagentStats({
  stats,
}: {
  stats: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
}): JSX.Element {
  const t = useT();
  return (
    <>
      <div className="mb-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">{t('subagentUsage')}</div>
      <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-ink-faint">
        {stats.totalTokens != null && <span>⚡ {fmtTokens(stats.totalTokens)} tok</span>}
        {stats.totalDurationMs != null && <span>⏱️ {fmtDurationShort(stats.totalDurationMs)}</span>}
        {stats.totalToolUseCount != null && <span>🔧 {stats.totalToolUseCount} tools</span>}
      </div>
    </>
  );
}

/** 子代理任务卡（TaskCard 移动端高科技感重塑）：
 *  左侧星环公转 Loading + 纯净宽标题 + 模型 Badge + 在途进度行 + 过程流（Process Events）+
 *  性能指标（Stats）+ 结果摘要（Summary）。执行中去 Delegating/免审批，完成态收敛无 Done。 */
function TaskCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const sessionId = useSessionId();
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const failed = msg.status === 'failed';
  const taskView = msg.task;
  const sub = taskView?.subagent;
  // 运行中子代理的单独停止：能力由数据在场判定（卡上有引擎侧 ids），不按引擎名
  // 硬编码；前台/后台都显示（OMP 的 cancel_subagent 支持任意运行中成员，且不打断
  // 主回合）。批量卡聚合多个 id → 一次全停。
  const subagentIds = sub?.ids ?? [];
  const canCancel = active && subagentIds.length > 0;
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  useEffect(() => {
    if (!active) setCancelRequested(false);
  }, [active]);
  useEffect(() => {
    if (!cancelRequested) return;
    const timer = setTimeout(() => {
      setCancelRequested(false);
      useRemoteStore.getState().showToast(t('subagentCancelPending'));
    }, 12_000);
    return () => clearTimeout(timer);
  }, [cancelRequested, t]);
  const handleCancel = async (): Promise<void> => {
    if (cancelBusy || subagentIds.length === 0) return;
    setCancelBusy(true);
    try {
      // 超时跟 `rpc/client.ts` 的覆盖表同值：主进程对每个 id 最多等引擎 60s，
      // 客户端先超时会把「其实已停」误报成失败（65s = 主进程 60s + 余量）。
      const r = (await client.call(
        'session.cancelSubagents',
        { sessionId, subagentIds },
        65_000,
      )) as { cancelled?: number; noop?: number; failed?: number } | undefined;
      const cancelled = r?.cancelled ?? 0;
      const noop = r?.noop ?? 0;
      const failed = r?.failed ?? 0;
      if (cancelled > 0) {
        setCancelRequested(true);
        // 部分失败不能静默：用户需要知道有 id 没停成（否则以为全停了）。
        useRemoteStore
          .getState()
          .showToast(failed > 0 ? t('subagentCancelPartial', { n: failed }) : t('subagentCancelSent'));
      } else if (noop > 0) {
        useRemoteStore.getState().showToast(t('subagentCancelAlreadyDone'));
      } else {
        useRemoteStore.getState().showToast(t('subagentCancelFailed'));
      }
    } catch {
      useRemoteStore.getState().showToast(t('subagentCancelFailed'));
    } finally {
      setCancelBusy(false);
    }
  };
  // 后台任务等待卡：引擎「等后台任务」调用因带 progress 行而套用本卡外观，
  // 但它不是子代理 —— 卡头换沙漏且不显子代理星环（见 content.bgWait 契约）。
  const wait = taskView?.wait === true;
  // 执行态微标（唯一判据在 @shared/taskExecBadge，与桌面共用同一份源码）：运行中才有标；
  // 结束一律清标、不留痕（用户裁定 2026-09-22）；detached = 引擎无逐任务终态事件。
  // 词面刻意不写「运行中」—— 本标只在运行期出现，运行态已由卡头星轨公转 + 底缘
  // card-sweep 承载（badge 可见 ⟹ active && !wait ⟹ 动效必然在跑），文案重复是冗余。
  const execBadge = taskExecBadge({ background: taskView?.background, tracking: taskView?.bgTracking, wait }, active ? 'running' : 'settled');
  // 子代理模型调用重试微标（claude tool_progress.subagent_retry）：中性色，仅运行期显示
  // —— 重试是瞬时状态，不是失败（不借用错误色，契约 81）。
  const retryBadge = active ? msg.retry : undefined;
  const modelBadge = sub?.modelsUsed?.length ? sub.modelsUsed.join('→') : sub?.model;
  // 推断模型（引擎未回报实际值，如 codex 未指定模型的 fork）：以 ≈ 前缀 + 弱化色与权威值
  // 区分渲染，title 挂解释（手机端无 Tooltip 基件，原生 title 属移动端独立口径）——
  // 绝不与引擎自报值同形（防「看着像实测」的静默误导，与桌面 TaskCard 同口径）。
  // 推断值两种依据：inherited（跟随主模型）/ configured（按本应用为该角色配的模型）。
  const inferredSource = !sub?.modelsUsed?.length && modelBadge ? sub?.modelSource : undefined;
  const modelInferred = inferredSource === 'inherited' || inferredSource === 'configured';

  // 「我配的 → 实际跑的」对账（与桌面同口径，紧凑单行，中性呈现）：配置被改写时同屏两个取值。
  const modelDrift = !!modelBadge && !sub?.modelsUsed?.length && sub?.drift === true && !!sub?.configured;
  // 卡标题已带类别名（派发描述常以类别开头）时不再重复渲染类别徽标。
  const roleBadge = subagentRoleBadge(sub?.agentType, msg.title);
  const stats = sub?.stats;
  // 引擎没给用量：终态卡展开区如实说明（与桌面同键同文案）；派发回执卡不挂。
  const statsMissing = !!sub && !taskView?.receipt && !active && !stats;
  // 结果段标签：preview 来源（wait 快照只给 `<preview>`）如实标「结果预览」，
  // 避免把截断预览当全文；全文在成员转录里。
  const resultLabel = taskView?.receipt
    ? t('subagentReceipt')
    : active
      ? t('subagentBrief')
      : sub?.resultSource === 'preview'
        ? t('subagentResultPreview')
        : t('subagentResult');
  const progressLine = taskView?.progress?.line;
  const activity = taskView?.progress?.activity;
  // 子代理过程流三数组终态超阈值时未随帧（*Deferred）→ 展开时经 session.messageBody 取回。
  // summary 取 msg.detail：task 卡的 detail 是卡面结果摘要，主进程**恒内联**（不 defer）——
  // 否则下面 briefOnly 的 `summary === taskView.taskPrompt` 等值比较会被击穿。
  const { body, loading: bodyLoading, ensure: ensureBody } = useMessageBody(msg);
  const events = taskView?.progress?.events ?? body?.progress?.events ?? [];
  const transcript = taskView?.progress?.transcript ?? body?.progress?.transcript ?? [];
  const tail = taskView?.progress?.tail ?? body?.progress?.tail;
  const summary = msg.detail;
  // 完整历史：抽屉打开时按需拉取（直接读文件为主、引擎 RPC 一次性兜底）。
  // 运行中按同一零推进退避轮询；泳道（赛马角色会话）经 useWorkflowTranscriptFetcher
  // 覆盖走 race.workflowTranscript，与 WorkflowCard 同款。
  const laneWfFetch = useWorkflowTranscriptFetcher();
  // 旧版批量卡（一张卡聚合多个成员）：transcriptIds 长度 >1 是唯一 legacy 判据；
  // 新拆卡每卡只有一个成员。legacy 卡不再冒认单个成员 —— 卡头显示成员名、卡身列
  // 成员名单、抽屉按选中成员寻址（每成员自己的任务书/转录）。
  const legacyMembers = sub?.transcriptIds ?? [];
  const legacyBatch = legacyMembers.length > 1;
  const [selectedMemberId, setSelectedMemberId] = useState<string | undefined>(undefined);
  const taskTranscriptId = legacyBatch ? (selectedMemberId ?? legacyMembers[0]) : sub?.transcriptIds?.[0];
  const badges = legacyBadgeVisibility({ legacyBatch, role: roleBadge, model: modelBadge, retry: retryBadge, execBadge });
  const [taskExec, setTaskExec] = useState<{ forId: string; data: RemoteWorkflowAgentTranscript } | null>(null);
  useEffect(() => {
    if (!sheet || !taskTranscriptId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastAdvance: number | undefined;
    let stall = 0;
    const pull = async (): Promise<void> => {
      let failed = false;
      let advanced = false;
      try {
        const r = laneWfFetch
          ? await laneWfFetch(msg.id, taskTranscriptId)
          : await client.call<RemoteWorkflowAgentTranscript>(
              'session.workflowTranscript',
              { sessionId, messageId: msg.id, agentId: taskTranscriptId },
              30_000,
            );
        if (!cancelled) {
          setTaskExec({ forId: taskTranscriptId, data: r });
          const fingerprint = r.nextByte ?? r.entries.at(-1)?.seq;
          advanced = fingerprint !== undefined && fingerprint !== lastAdvance;
          lastAdvance = fingerprint;
        }
      } catch {
        failed = true;
        if (!cancelled) {
          setTaskExec({ forId: taskTranscriptId, data: { entries: [], unavailable: true } });
        }
      } finally {
        if (!cancelled && !failed && active) {
          stall = advanced ? 0 : stall + 1;
          if (stall < TRANSCRIPT_STALL_LIMIT) {
            timer = setTimeout(() => void pull(), transcriptPollDelayMs(stall));
          }
        }
      }
    };
    void pull();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [sheet, taskTranscriptId, msg.id, sessionId, laneWfFetch, active]);
  const taskExecView = taskExec && taskExec.forId === taskTranscriptId ? taskExec.data : null;
  // 完整历史非空才覆盖 live；拉取失败时不能把仍在更新的 live 窗口换成空白。
  const fullTaskEntries = taskExecView?.entries?.length ? taskExecView.entries : undefined;
  const taskNotice = taskTranscriptNotice({
    hasTarget: taskTranscriptId !== undefined,
    view: taskExecView,
    hasFullEntries: fullTaskEntries !== undefined,
    hasLiveEntries: transcript.length > 0,
    legacyBatch,
    t,
  });
  // 任务书与卡内文本的关系（决定「任务」栏要不要、放哪）：
  //  ① 有派发任务书 → 它已以提问气泡呈现在流首，卡内同文本再渲染一遍纯属重复（KAP 的
  //     agent_call 就是这样：content.text = display.prompt）→ 不再要「任务」栏；
  //  ② 没有任务书（旧卡未捕获）→ 运行中的 text 就是任务书本身 → 用带标签的「任务」栏
  //     承载，且必须排在最前（此前它被当状态摘要排在过程流之后，读起来像任务卡跑到了后面）。
  const briefInBubble = !!taskView?.taskPrompt;
  const briefOnly = !!summary && !taskView?.receipt && (briefInBubble ? summary === taskView.taskPrompt : active);
  // 回执文案是否已被任务书取代（**双端同源判据**，见 @shared/subagentTranscript）：卡上已有
  // 派发任务书时回执行是纯冗余（「已受理」已由「后台」微标 + 在途进度行 + 卡头星环承载），
  // dsh 那类未改写回执的引擎更会把裸 childId 摆上卡面 —— 故该行不再呈现。**只作用于呈现**：
  // `receipt` 标记与 codec/historySeed 的「回执 ≠ 结果」守卫一律不动，任务书气泡照旧置顶。
  // 判据只看「任务书正文在不在」—— 刻意不读 `taskPromptMissing`：投影层在有正文时本就
  // 抹掉该键，读它会让双端对同一张卡给出相反判定（对抗审核 2026-10-07 逮到的端差）。
  const receiptRowHidden = isReceiptRowRedundant(taskView?.receipt, taskView?.taskPrompt);
  // 摘要已被上方转录正文覆盖 → 卡尾不再重复渲染（双端同源判据，见 @shared/subagentTranscript）。
  // `!receipt`：派发回执卡不回退本判据 —— 回执文案是派发 ack，不是结论。
  // 用已合并 `body` 的 `transcript`：卡内与抽屉同源，不会「抽屉抑制、卡内没抑制」。
  const summaryRedundant = !taskView?.receipt && isSummaryRedundantByTranscript(summary, transcript);
  const hasDetail = legacyBatch || !!(events.length || tail?.length || summary || stats || transcript.length || taskView?.taskPrompt
    || taskView?.taskPromptMissing || taskView?.bgTracking === 'detached' || taskView?.bgFallbackSettled || statsMissing
    // 过程流未随帧时同样要可展开（点按取回后才有内容）。
    || taskView?.eventsDeferred || taskView?.tailDeferred || taskView?.transcriptDeferred);
  // fetch-then-open：**未随帧的字段**还没到手时才先取回、再打开（避免展开区二次长高）。
  // 注意不能只看「卡里有没有内容」—— task 卡的 summary（detail）恒内联，若把它算作
  // 「已就位」，一张只 defer 了 transcript 的卡会直接展开成空的（正文永远不取回）。
  const deferredMissing =
    (!!taskView?.eventsDeferred && events.length === 0) ||
    (!!taskView?.tailDeferred && !tail?.length) ||
    (!!taskView?.transcriptDeferred && transcript.length === 0);
  const openWithBody = (): void => {
    if (open || !deferredMissing) {
      setOpen(!open);
      return;
    }
    void ensureBody().then((ok) => {
      if (ok) setOpen(true);
    });
  };
  const openSheet = (): void => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    // 放大抽屉要展示过程流：未随帧时先取回，到位再开（抽屉内容一次性就位，无二次布局）。
    if (deferredMissing) {
      void ensureBody().then((ok) => {
        if (ok) setSheet(true);
      });
      return;
    }
    setSheet(true);
  };
  // 底部流光（card-sweep）：仅在卡片分行（下方有在途执行行 progressLine，或已展开详情）时
  // 充当卡头与下方内容的分割流动金线；单行紧凑态无下方行时不挂，避免底边框重叠重影。
  const hasBottomContent = !!progressLine || !!activity || (open && hasDetail);
  const showSweep = active && hasBottomContent;
  // 拆卡（有 runEpoch）但尚无真实 transcript id（receipt 卡或 ack 只给占位 id）：
  // ⤢ 不得打开空抽屉；旧卡（无 runEpoch）即使只有任务书也保留放大入口（原有行为）。
  const hasZoom = !(sub?.runEpoch !== undefined && (sub?.transcriptIds?.length ?? 0) === 0)
    && (transcript.length > 0 || !!taskView?.taskPrompt || taskView?.transcriptDeferred
      || taskView?.eventsDeferred || taskView?.tailDeferred);

  return (
    <div
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active
          ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : 'border-line bg-bg-panel/60'
      }`}
    >
      {/* 头部行：整行按钮（点击展开/收起卡片）+ 右端放大按钮（点击直接进入全屏大抽屉）。
          card-sweep 底缘流动金线仅在分行时挂在满宽父容器上，保证光效完整流动至最右侧（含放大按钮下方）。
          `relative`：放大按钮**绝对定位于首行**（见下方注释），本容器是它的定位上下文。 */}
      <div className={`relative flex items-stretch ${showSweep ? 'card-sweep' : ''}`}>
      <button
        type="button"
        onClick={() => hasDetail && openWithBody()}
        className={`flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left ${
          hasDetail ? '' : 'cursor-default'
        }`}
      >
        {/* 左侧图标：子代理卡为 Bot + 执行态微型金色星环公转绕转；
            等待卡为沙漏（等待中翻转、终态静止，都不套子代理星环）。 */}
        <span
          className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-all duration-300 ${
            active
              ? 'ring-1 ring-accent/35 bg-accent/10'
              : failed
                ? 'bg-err/10 text-err'
                : 'bg-bg-hover text-ink-faint'
          }`}
          aria-hidden
        >
          {/* 取回中把既有 24px 图标圈的内容换成 spinner（几何零变化）——
              卡头点按也会触发取数，中继链路下没有它就表现为「点了没反应→突然展开」。 */}
          {bodyLoading ? (
            <BrandSpinner size={12} color="var(--accent)" />
          ) : (
            <Ic name={wait ? 'hourglass' : 'bot'} size={12} className={wait && active ? 'hourglass-flip' : undefined} />
          )}
          {active && !wait && (
            <div className="pointer-events-none absolute -inset-1 flex items-center justify-center">
              <svg width="32" height="32" viewBox="0 0 32 32" fill="none" className="overflow-visible">
                {/* 金色引力星轨 */}
                <circle
                  cx="16"
                  cy="16"
                  r="14"
                  stroke="var(--accent)"
                  strokeWidth="0.75"
                  strokeDasharray="1.5 2.5"
                  opacity="0.35"
                />
                {/* 顺时针公转星芒群 */}
                <g className="engine-orbit-ring" style={{ transformOrigin: '16px 16px' }}>
                  {/* 主星芒 (12点) */}
                  <path
                    className="brand-sparkle"
                    style={{ animationDelay: '0s' }}
                    d={orbitStarPath(16, 2, 2.6)}
                    fill="var(--brand-star)"
                  />
                  {/* 次星芒 (4点) */}
                  <path
                    className="brand-sparkle"
                    style={{ animationDelay: '-0.8s' }}
                    d={orbitStarPath(28.12, 23, 2.0)}
                    fill="var(--brand-star)"
                  />
                  {/* 伴星芒 (8点) */}
                  <path
                    className="brand-sparkle"
                    style={{ animationDelay: '-0.4s' }}
                    d={orbitStarPath(3.88, 23, 1.6)}
                    fill="var(--brand-star)"
                  />
                </g>
              </svg>
            </div>
          )}
        </span>
        {/* 标题（第一行独占空间）+ 自适应元数据（有角色/模型时出第二行，无则纯净单行）。
            `self-start` 是几何刚需、不是排版偏好：卡头按钮是 `items-center`，**无徽标行**时
            本块（20px）比左侧 24px 图标圈矮，会被居中到 10px 起 ⇒ 标题行中心 20px，而 ⤢ 的
            定位基准是卡头顶缘（`top-1` ⇒ 中心 18px），残差 −2px 破契约 381 的「同轴 ≤1px」。
            改为 `self-start` 后本块恒从内容盒顶（py-2 = 8px）起排 ⇒ 标题行中心恒为 18px，
            与 ⤢ 严格同轴；**有徽标行时本块本就最高（42.25px > 24px）**，居中与顶对齐等价 ⇒
            常见形态零变化（对抗审核 2026-10-09 逮出，探针已补无徽标行 fixture 钉住）。 */}
        <div className="min-w-0 flex-1 self-start">
          {/* `min-h-5`（20px 最小高）把标题行钉成定高带（与 Workflow 子代理行同款）：⤢ 的命中盒
              `top-0 h-8`（0..32px）+ `pt-1` ⇒ 内容盒 4..32，图标中心 18px 与标题行同心；
              下缘 32px 正好落在徽标行顶缘（8 + 20 + mt-1 4 = 32），故不占徽标行任何空间。
              **刻意用 `min-h-5` 而非 `h-5`**：字号或文本缩放把行盒顶高时行跟着长高（不再向
              `mt-1` 的 4px 间隙外溢），⤢ 中心只随增量上移半个 ⇒ 残差仍 ≤1px。`pr-4`（16px）+
              按钮 `px-3`（12px）= 28px，正好等于 ⤢ 命中盒宽：标题内容右缘与热区左缘严格齐平
              （残差 0px），标题绝不钻到图标底下。徽标行**不加**右让位，故贯穿到按钮内容右缘
              —— 这正是 ⤢ 上提换来的空间。 */}
          <div className={`flex min-h-5 items-center gap-1.5 ${hasZoom ? 'pr-4' : ''}`}>
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
              {taskCardTitle({ members: legacyMembers, title: msg.title, fallbackTitle: t('subagentTask') })}
            </span>
            {failed ? (
              <span className="shrink-0 text-[11px] font-medium text-err">Failed</span>
            ) : msg.status === 'canceled' ? (
              <span className="shrink-0 text-[11px] text-ink-faint">Canceled</span>
            ) : null}
          </div>
          {badges.metadataRow && (
            /* 元数据行**恒为单行**（用户裁定 2026-09-24）：后台任务绝大多数没有类别徽标
               （实测全库 codex 217 / omp 150 / kimi 34 张后台卡的 agentType 全空），
               这条窄行只剩「模型 + 执行态微标」—— 一旦允许折行，微标就会被挤到第三行
               单独占一行（手机截图实证），白吃一行高度。改为模型名截断、微标与类别徽标
               恒完整可见（shrink-0）：状态指示绝不截断，长模型名才是可牺牲的那个。 */
            <div className="mt-1 flex items-center gap-1.5 font-mono text-[9.5px] text-ink-soft">
              {badges.role && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-bg-hover px-1.5 py-0.5">
                  {badges.role.icon} {badges.role.label}
                </span>
              )}
              {badges.model && (
                <span
                  className={'inline-flex min-w-0 shrink items-center rounded bg-bg-hover px-1.5 py-0.5'
                    + (modelInferred ? ' text-ink-faint' : '')}
                  title={modelDrift
                    ? t('subagentModelDriftTip', { configured: sub?.configured ?? '', actual: badges.model })
                    : modelInferred
                      ? t(inferredSource === 'configured' ? 'subagentModelConfiguredTip' : 'subagentModelInheritedTip')
                      : undefined}
                >
                  <span className="min-w-0 truncate">
                    {modelDrift ? `${sub?.configured} → ${badges.model}` : modelInferred ? `≈ ${badges.model}` : badges.model}
                  </span>
                </span>
              )}
              {badges.retry && (
                <span
                  data-badge="subagent-retry"
                  className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-bg-hover px-1.5 pt-px pb-[3px] font-sans text-ink-soft"
                >
                  retry {badges.retry.attempt}/{badges.retry.maxRetries}
                </span>
              )}
              {execBadge !== 'none' && (
                <span
                  data-badge="subagent-bg"
                  data-badge-kind={execBadge}
                  className={`inline-flex shrink-0 items-center whitespace-nowrap rounded px-1.5 pt-px pb-[3px] font-sans transition-colors ${
                    execBadge === 'bg-running'
                      ? 'bg-accent/10 text-accent ring-1 ring-inset ring-accent/25'
                      : 'bg-bg-hover text-ink-soft'
                  }`}
                  title={t(TASK_EXEC_BADGE_KEYS[execBadge].tip)}
                >
                  {t(TASK_EXEC_BADGE_KEYS[execBadge].label)}
                </span>
              )}
            </div>
          )}
        </div>
      </button>
      {/* 子代理过程流放大入口：右端唯一动作按钮，与展开解耦，点击打开全屏贴底大抽屉。
          **绝对定位于标题行**（不再纵向贯穿两行）：此前它是 `alignSelf: stretch` 的弹性子项，
          徽标行被它恒定吃掉约 33px（用户 2026-10-08 截图裁决「放大按钮提到标题那行水平对齐，
          不占用第二行空间。这样第二行的时间等可以往右放，给左侧的执行过程预览和模型名留出
          空间」）。与标题行水平对齐：卡头 py-2 8px + 标题行 `min-h-5` 20px ⇒ 行心 18px。
          **热区在「下缘不得越过徽标行顶缘（32px）」这条硬约束内取满**：命中盒 `top-0 h-8`
          （0..32px）再用 `pt-1` 把内容盒压回 4..32（28px）⇒ 图标中心 4 + 14 = 18px（与标题行
          残差 0.0px），命中盒却拿到 **28×32** 而不是只 28×28 —— 触控面积是「上提」的固有代价，
          能在约束内补回的必须补满。
          **必须是原生 `<button>`**（不是 `span[role=button]`）：原生按钮自带 Enter/Space 激活
          与 Space 的 `preventDefault`，根除「按空格既开抽屉又滚动消息列表」；手机端它与卡头
          按钮是**平级兄弟**，本就不必像桌面那样为躲嵌套而降级成 span（桌面形态见契约 381 注）。 */}
      {hasZoom && (
        <button
          type="button"
          aria-label={t('subagentExpand')}
          onClick={(e) => {
            e.stopPropagation();
            openSheet();
          }}
          className="absolute right-0 top-0 flex h-8 w-7 items-center justify-center pt-1 text-ink-faint active:text-ink"
        >
          {/* 取回中只替换既有 13px 图标的内容：不新增行/容器，几何零变化。 */}
          {bodyLoading ? <BrandSpinner size={13} color="var(--accent)" /> : <Ic name="maximize" size={13} />}
        </button>
      )}
      </div>
      {/* 在途实时指令行。上缘紧贴卡头 `card-sweep`（1px 金线）——再挂 `border-t` 就是
          「扫描线 + 分隔线」同位双线（与桌面同款缺陷，用户 2026-09-26 截图裁决）。
          行本身靠 `bg-bg-canvas/30` 底衬与卡头区分，不靠那条线。 */}
      {active && (progressLine || activity) && (
        <div className="flex items-center gap-2 bg-bg-canvas/30 px-3 py-1.5 font-mono text-[11px]">
          <span className="shrink-0 text-[10px] text-accent">✦</span>
          <span className="min-w-0 flex-1 truncate text-ink-soft">{progressLine}</span>
          {activity && <SubagentLivenessChip activity={activity} />}
        </div>
      )}

      {/* 展开的详情面板 */}
      <Collapsible open={open && hasDetail}>
        {legacyBatch ? (
          <>
            {/* 卡级诚实性说明保留（不是 last-writer 单成员字段）。 */}
            {taskView?.bgTracking === 'detached' && (
              <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentDetachedNote')}</p>
            )}
            {taskView?.bgFallbackSettled && (
              <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>
            )}
            <TaskLegacyMembers
              members={legacyMembers}
              active={active}
              onOpen={(memberId) => {
                setSelectedMemberId(memberId);
                setSheet(true);
              }}
            />
          </>
        ) : (
          <>
        {/* 「任务」栏（仅没有派发任务书气泡的旧卡需要）：排在最前 —— 它是这张卡的输入，
            不是结果。有气泡时不出此栏（同一份文本重复渲染）。 */}
        {briefOnly && !briefInBubble && (
          /* 任务书段：任务书自身**没有尺寸上限**（数据层 2026-09-23 已整体去截断，一条可到
             MB 级），就地平铺 = 全量 markdown 解析 + 挂载；超阈值默认收起（与桌面
             SubagentSection 同阈值同交互），展开仍是全文。 */
          <div className="border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5">
            <div className="mb-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">{t('subagentBrief')}</div>
            {/* 左缘口径与结果摘要段/手风琴/思考行同轴：`ml-[6px] border-l-2 pl-3.5`
                （旧实现裸 `border-l-2 pl-2.5` 无 `ml`，比同卡过程流缩进差 4px；
                2026-09-27 随结果摘要段一并统一）。 */}
            <div className="max-h-60 overflow-auto ml-[6px] border-l-2 border-accent/40 pl-3.5">
              <LongBodyMd text={summary!} />
            </div>
          </div>
        )}
        {/* 子代理自己的对话流：与主对话同一条渲染管线。有转录时以它为主视图 ——
            只有真实 transcript 存在才让旧 events 摘要行让位（任务书不算）。 */}
        {/* 无终态通道的卡：终态后微标已清，只有这句常驻说明留下"本应用并不知道它何时结束"的事实（与桌面同键）。 */}
        {taskView?.bgTracking === 'detached' && (
          <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentDetachedNote')}</p>
        )}
        {/* 兜底收尾（引擎自始至终没给终态）：与桌面同键同文案。 */}
        {taskView?.bgFallbackSettled && (
          <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>
        )}
        {statsMissing && (
          <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentStatsUnavailable')}</p>
        )}
        {/* 引擎未下发任务书：中性占位（与桌面同键同文案）。 */}
        {taskView?.taskPromptMissing && !taskView?.taskPrompt && (
          <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentTaskPromptMissing')}</p>
        )}
        {/* 过程区（stats + 转录）：**本区唯一入口线在此**，底色也在此 —— stats 与转录
            共用这一份 `bg-bg-canvas/30` 才读成一片（2026-09-27 分隔线收敛：旧实现
            stats 顶边 / 转录容器顶边各一条，加结果摘要顶边就是三根连排横线）。
            与下方旧卡分支**互斥**（那里是 `transcript.length === 0`）：只有 stats 而无
            转录的卡走下方旧面板，此处不含 `stats`，否则同一份用量会渲染两遍。
            无结果摘要段时补齐 pb-2.5 底部留白，消除转录视口直贴卡片底边缘（有摘要时
            由 SubagentResultSummary 自身的 py-2.5 承担，不重复叠加）。 */}
        {transcript.length > 0 || taskView?.taskPrompt ? (
          <div
            className={`border-t border-line/60 bg-bg-canvas/30 ${
              transcript.length > 0 && summary && !briefOnly && !summaryRedundant && !receiptRowHidden ? '' : 'pb-2.5'
            }`}
          >
            {stats && (
              <div className="px-3 pt-2.5">
                <SubagentStats stats={stats} />
              </div>
            )}
            <SubagentTranscript entries={transcript} closed={!active} taskId={msg.id} taskPrompt={taskView?.taskPrompt} taskPromptTruncated={taskView?.taskPromptTruncated} />
            {/* 无转录时摘要由下方旧进度区展示，避免重复；任务书同文本的卡（isBriefOnly）
                由流首的任务书气泡呈现，不再在末尾重复一遍。 */}
            {transcript.length > 0 && summary && !briefOnly && !summaryRedundant && !receiptRowHidden && (
              <SubagentResultSummary
                text={summary}
                label={resultLabel}
              />
            )}
          </div>
        ) : null}
        {/* 旧面板的**入口条件必须与块内实际会渲染的东西一致** —— 否则「条件为真、里面全被
            门控挡掉」就会留下一个空的 `border-t` + 底色条（用户看到一条无缘无故的横线与留白）。
            本次教训（2026-10-07）：回执行被 `receiptRowHidden` 隐藏后，`!!summary` 这一项
            仍然为真，于是本块照常渲染、里面却一行都没有。`briefOnly`（既有形态）同款，
            一并按「摘要真的会渲染」收紧。 */}
        {transcript.length === 0
          && (events.length > 0 || !!tail?.length || !!stats || (!!summary && !briefOnly && !receiptRowHidden)) && (
          <div className="space-y-2.5 border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5 text-[11.5px]">
            {/* 性能指标（旧卡）：与有转录分支同款呈现，排在面板首位（AGENTS.md 契约 29）。
                条件里含 `stats` —— 只有 stats、没有 events/tail/summary 的卡也要出本面板。 */}
            {stats && <SubagentStats stats={stats} />}
            {/* 过程事件流 */}
            {events.length > 0 && (
              <div className="border-b border-line/60 pb-2">
                <div className="mb-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">
                  {t('subagentProcess')}
                </div>
                <div className="space-y-1">
                  {events.map((e, i) => (
                    <div
                      key={i}
                      className={`flex gap-1.5 font-mono text-[11px] leading-4 ${
                        e.kind === 'tool_call' || e.kind === 'tool_result'
                          ? 'pl-2 text-ink-soft'
                          : 'text-ink-faint'
                      }`}
                    >
                      <span className="shrink-0 text-accent/70">
                        {e.kind === 'text' ? '·' : e.kind === 'think' ? '…' : e.kind === 'tool_call' ? '↳' : '↩'}
                      </span>
                      <span className="min-w-0 flex-1 break-words">
                        {e.title}
                        {e.detail ? ` — ${e.detail}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 尾部日志 */}
            {tail && tail.length > 0 && (
              <pre className="max-h-48 overflow-auto rounded-lg bg-bg-active/80 p-2 font-mono text-[10.5px] leading-4 text-ink-faint">
                {tail.join('\n')}
              </pre>
            )}

            {/* 结果摘要：与「有转录」分支同款（markdown + 左缘强调条）—— 该分支多为旧数据
                （无转录 = 过程流功能之前落盘的卡），样式与语义保持一致不留两套。
                是「任务」栏内容的卡（briefOnly）已在最前渲染，此处不再重复。 */}
            {summary && !briefOnly && !receiptRowHidden && (
              <SubagentResultSummary
                text={summary}
                label={resultLabel}
              />
            )}
          </div>
        )}
          </>
        )}
      </Collapsible>
      <SubagentTranscriptSheet
        open={sheet}
        {...taskSheetProps({
          members: legacyMembers,
          selected: selectedMemberId,
          title: msg.title,
          fallbackTitle: t('subagentTask'),
          cardTaskPrompt: taskView?.taskPrompt,
          cardTaskPromptTruncated: taskView?.taskPromptTruncated,
          summary,
          receipt: taskView?.receipt,
          fullEntries: fullTaskEntries,
          liveEntries: transcript,
          memberTaskPrompt: taskExecView?.taskPrompt,
        })}
        taskId={msg.id}
        closed={!active}
        canCancel={canCancel}
        cancelBusy={cancelBusy || cancelRequested}
        onCancel={() => void handleCancel()}
        onClose={() => setSheet(false)}
        notice={taskNotice}
      />
    </div>
  );
}

/** 无框工具明细行（桌面 ToolLine 像素移植，摘要展开区/独立工具共用）：
 *  进行中 BrandSpinner / 完成态 3px 刻度 + 动词 + mono 对象 + 命中数 +
 *  failed/canceled 尾注；有输出正文时点击展开 `<pre>` 明细手风琴。
 *  `repeat` = 同签名快照折叠计数（默认不渲染）；`children` = 自定义展开体
 *  （`SnapshotRun` 用它把被折叠的每条快照逐条渲染成 ToolLine）。 */
export function ToolLine({ msg, repeat, children }: { msg: ToolCallMsg; repeat?: number; children?: ReactNode }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  // 正文取回失败（detailDeferred 且 ensure() 返回 false）：行尾占位，点按重试。
  const [bodyError, setBodyError] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const failed = msg.status === 'failed';
  const hasCustomBody = children != null;
  // 大正文未随帧时（detailDeferred）先按「有正文」渲染 chevron，点按取回后再展开。
  const { body, loading, ensure } = useMessageBody(msg);
  // 代理间消息类（SendMessage / ListAgents）：结果是一行 JSON，展开区给人话化的
  // 「做了什么 + 对谁做」（同源见 @shared/turnFold；手机端结果正文在 `detail` 里）；
  // 解析不出时返回 undefined → 回退原文。
  // 代理间消息类的正文可能未随帧（detailDeferred）：**先取回再解析**，否则
  // agentMessageDetail 只看 msg.detail（defer 后恒 undefined）会落到原始 JSON 回退，
  // 展开区从「做了什么 + 对谁做」退化成人话化前的 JSON 原文。
  // 标签也必须用「已取回的正文」重算 —— 否则 deferred 时 ListAgents 的计数永远出不来。
  // 末位 `?? raw` 保留既有「解析不出时原文照常进展开区（不吞原文）」语义。
  const rawDetail = msg.detail ?? body?.detail;
  // 正文已到位（内联，或别的卡取回了同一 messageBody）时清掉失败占位，避免过期报错常驻。
  useEffect(() => {
    if (rawDetail) setBodyError(false);
  }, [rawDetail]);
  const { verb, object } = toolLabel({ ...msg, detail: rawDetail });
  const hasObject = !!object && object !== verb;
  const effDetail = agentMessageDetail({ ...msg, detail: rawDetail }) ?? rawDetail;
  const canExpand = hasCustomBody || hasBody(effDetail, msg.detailDeferred);
  const matches = msg.matches;
  return (
    <div className="text-[13px]">
      <button
        onClick={() => {
          if (!canExpand) return;
          haptics.impact('light');
          if (hasCustomBody) {
            setOpen(!open);
            return;
          }
          // 已内联（或已取回）→ 直接开合；未取回 → 先取数、到位再开（避免展开区二次长高）。
          if (open || effDetail) {
            setOpen(!open);
            return;
          }
          setBodyError(false);
          void ensure().then((ok) => {
            if (ok) setOpen(true);
            else setBodyError(true);
          });
        }}
        className={`flex w-full items-baseline gap-2 text-left ${canExpand ? '' : 'cursor-default'}`}
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          {active ? (
            <BrandSpinner size={12} color="var(--accent)" />
          ) : (
            <span
              className="h-[12px] w-[3px] rounded-full"
              style={{ background: failed ? 'var(--err)' : 'var(--ink-faint)', opacity: failed ? 1 : 0.5 }}
            />
          )}
        </RowIconSlot>
        <span
          className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${active ? 'activity-text font-medium' : ''}`}
          data-text={verb}
          style={{ color: failed ? 'var(--err)' : active ? undefined : 'var(--ink-soft)' }}
        >
          {verb}
        </span>
        {hasObject && (
          <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
            {object}
          </span>
        )}
        {matches != null && !active && (
          <span className="shrink-0 text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'color-mix(in srgb, var(--ink-faint) 80%, transparent)' }}>
            {matches}
          </span>
        )}
        {/* 进行中已耗时（引擎自报；与桌面同口径：只在进行中、≥2s）。 */}
        {active && msg.elapsedMs != null && msg.elapsedMs >= 2000 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'color-mix(in srgb, var(--ink-faint) 80%, transparent)' }}>
            {fmtDurationShort(msg.elapsedMs)}
          </span>
        )}
        {failed && (
          <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--err)' }}>
            failed
          </span>
        )}
        {msg.status === 'canceled' && (
          <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
            canceled
          </span>
        )}
        {/* 同签名快照折叠计数：行尾等宽数字，默认不渲染（ToolLine 也被普通工具行直接使用）。 */}
        {repeat != null && repeat > 1 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
            ×{repeat}
          </span>
        )}
        {/* 正文按需取回失败：行尾占位（不静默 no-op），再次点按行即重试。 */}
        {bodyError && !loading && (
          <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--err)' }}>
            {t('toolBodyUnavailable')}
          </span>
        )}
        {canExpand && (
          <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
            {/* loading 只替换既有 12px chevron 槽位的内容：DOM 结构与几何零变化。 */}
            {loading ? <BrandSpinner size={12} color="var(--accent)" /> : <Ic name={open ? 'chevD' : 'chevR'} size={12} />}
          </span>
        )}
      </button>
      <Collapsible open={open && (hasCustomBody || !!effDetail)}>
        {hasCustomBody ? (
          children
        ) : (
          <pre
            className="ml-[6px] mt-1 max-h-56 overflow-auto whitespace-pre-wrap border-l-2 pl-3.5 font-mono text-[11.5px] leading-5"
            style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)', overflowWrap: 'anywhere' }}
          >
            {effDetail}
          </pre>
        )}
      </Collapsible>
    </div>
  );
}

/** shell 命令卡（桌面 ShellCard 像素移植）：边框圆角卡 = 终端图标 + mono 命令 +
 *  状态标签（Running… 流光 / Failed / Canceled / Exit N / Ran）+ chevron；
 *  有输出点击展开 `<pre>`（进行中自动贴底）。进行中卡缘 accent 35% +
 *  card-sweep 底缘扫描线。 */
function ShellCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const { isCopied, copy } = useCopyFeedback();
  const [open, setOpen] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  // 大正文未随帧时（detailDeferred / commandDeferred）先按「有内容」渲染 chevron，
  // 点按取回全文后再展开（fetch-then-open，避免展开区二次长高）。
  const { body, loading, ensure } = useMessageBody(msg);
  const out = msg.detail ?? body?.detail;
  const exit = msg.exitCode;
  // 原始命令行（标题是清洗后的展示标签）：展开区先给命令原文、再给输出。
  const cmd = msg.command ?? body?.command;
  const expandable = hasBody(cmd, msg.commandDeferred) || hasBody(out, msg.detailDeferred);
  // 未随帧的字段是否仍未到手（取回成功后缓存命中，判据自然转假）。
  const deferredMissing = (!!msg.commandDeferred && cmd === undefined) || (!!msg.detailDeferred && out === undefined);
  const outRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = outRef.current;
    if (open && active && el) el.scrollTop = el.scrollHeight;
  }, [out, open, active]);
  const onToggle = (): void => {
    if (!expandable) return;
    // 只看**未随帧的字段**是否还没到手，不看「卡里有没有内容」——
    // shell 卡的主导形态恰恰是「command 短（内联）+ 输出超阈值（deferred）」：
    // 若以 `cmd || out` 短路，这类卡会直接展开、只显示 Command 段，输出永远取不回。
    if (open || !deferredMissing) {
      setOpen(!open);
      return;
    }
    void ensure().then((ok) => {
      if (ok) setOpen(true);
    });
  };
  return (
    <div
      className="overflow-hidden rounded-xl border transition"
      style={{ borderColor: active ? 'color-mix(in srgb, var(--accent) 35%, transparent)' : 'var(--line)' }}
    >
      <button
        onClick={onToggle}
        className={`flex w-full items-baseline gap-2 px-3 py-1.5 text-left ${active ? 'card-sweep' : ''} ${expandable ? '' : 'cursor-default'}`}
      >
        <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
          <Ic name="terminalSquare" size={13} />
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] leading-[1.2]" style={{ color: 'var(--ink-soft)' }}>
          {msg.title}
        </span>
        {/* 后台/派发回执微标签（与桌面 ShellCard 同构、同内联英文口径）：
            in background = 命令在引擎侧后台跑、真终态由引擎后续事件驱动；
            dispatched    = 卡上这段文本是派发受理回执而非执行结果。 */}
        {msg.background && (
          <span className="shrink-0 rounded px-1 py-px text-[10px] leading-none" style={{ border: '1px solid var(--line)', color: 'var(--ink-faint)' }}>
            in background
          </span>
        )}
        {msg.receipt && (
          <span className="shrink-0 rounded px-1 py-px text-[10px] leading-none" style={{ border: '1px solid var(--line)', color: 'var(--ink-faint)' }}>
            dispatched
          </span>
        )}
        {active ? (
          <span className="flex shrink-0 items-baseline gap-1">
            <span className="activity-text text-[11.5px] font-medium leading-none" data-text="Running…">
              Running…
            </span>
            {msg.elapsedMs != null && msg.elapsedMs >= 2000 && (
              <span className="font-mono text-[10.5px] leading-none tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                {fmtDurationShort(msg.elapsedMs)}
              </span>
            )}
          </span>
        ) : msg.status === 'failed' ? (
          <span className="shrink-0 text-[11.5px] font-medium leading-none" style={{ color: 'var(--err)' }}>
            Failed
          </span>
        ) : msg.status === 'canceled' ? (
          <span className="shrink-0 text-[11.5px] leading-none" style={{ color: 'var(--ink-faint)' }}>
            Canceled
          </span>
        ) : exit != null && exit !== 0 ? (
          <span className="shrink-0 font-mono text-[11.5px] leading-none" style={{ color: 'var(--err)' }}>
            Exit {exit}
          </span>
        ) : (
          <span className="shrink-0 text-[11.5px] leading-none" style={{ color: 'var(--ink-faint)' }}>
            Ran
          </span>
        )}
        {expandable && (
          <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
            {/* loading 只替换既有 12px chevron 槽位的内容：几何零变化。 */}
            {loading ? <BrandSpinner size={12} color="var(--accent)" /> : <Ic name={open ? 'chevD' : 'chevR'} size={12} />}
          </span>
        )}
      </button>
      <Collapsible open={open && expandable}>
        {cmd && (
          <div className="border-t px-3 py-2.5" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
            {/* 微标签沿用本卡既有内联英文口径（Ran / Exit N 同族）。 */}
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
                Command
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void copy(cmd, 'cmd');
                }}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition active:scale-95"
                style={{ color: isCopied('cmd') ? 'var(--ok)' : 'var(--ink-faint)' }}
                aria-label={t('copyCode')}
              >
                <Ic name={isCopied('cmd') ? 'check' : 'copy'} size={11} />
                <span style={{ color: isCopied('cmd') ? 'var(--ok)' : undefined }}>
                  {isCopied('cmd') ? t('copiedShort') : t('copyCode')}
                </span>
              </button>
            </div>
            <div
              className="rounded border px-2.5 py-2"
              style={{ borderColor: 'color-mix(in srgb, var(--line) 50%, transparent)', background: 'var(--bg)' }}
            >
              <pre
                className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5"
                style={{ color: 'var(--ink)', overflowWrap: 'anywhere' }}
              >
                {cmd}
              </pre>
            </div>
          </div>
        )}
        {out && (
          <div className="border-t px-3 py-2.5" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
            <div className="mb-1.5 flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
                  Output
                </span>
                {exit != null && exit !== 0 ? (
                  <span
                    className="rounded px-1 py-0.5 font-mono text-[9.5px] font-medium leading-none"
                    style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)', color: 'var(--err)' }}
                  >
                    Exit {exit}
                  </span>
                ) : msg.status === 'failed' ? (
                  <span
                    className="rounded px-1 py-0.5 text-[9.5px] font-medium leading-none"
                    style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)', color: 'var(--err)' }}
                  >
                    Failed
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void copy(out, 'out');
                }}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition active:scale-95"
                style={{ color: isCopied('out') ? 'var(--ok)' : 'var(--ink-faint)' }}
                aria-label={t('copyCode')}
              >
                <Ic name={isCopied('out') ? 'check' : 'copy'} size={11} />
                <span style={{ color: isCopied('out') ? 'var(--ok)' : undefined }}>
                  {isCopied('out') ? t('copiedShort') : t('copyCode')}
                </span>
              </button>
            </div>
            <pre
              ref={outRef}
              className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5"
              style={{ color: 'var(--ink-soft)', overflowWrap: 'anywhere' }}
            >
              {out}
            </pre>
          </div>
        )}
      </Collapsible>
    </div>
  );
}
/** 文件编辑卡片（桌面 EditCard 移动端同构移植）：
 *  - 矩形框圆角边框：编辑中卡面扫光 + 右侧 "Generating…" 流光动词；
 *  - 完成后右侧 +N -N 行数变更（引擎直给或主进程从 diff 补算）+ A/M/D 徽章；
 *  - 【对齐守卫 — 严禁非主动要求修改】：行数变更必须采用 inline-grid 双列网格
 *    （gridTemplateColumns: '4ch 4ch' + gap-x-2），严禁倒退为平铺的 min-w-[3ch] 伪对齐，
 *    防止单数字时出现 13.2px 幽灵空格及三位数挤推错位；
 *  - 失败显 Failed，点击折叠展开卡内 patch / diff / detail 内容。
 *  - 无独立展开折叠按钮（用户明确裁决）：卡面不渲染折叠箭头 —— 这类卡默认即支持展开折叠，
 *    整行卡头就是开关（点击卡面任意位置展开/折叠）。 */
function EditCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const [open, setOpen] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const proposed = msg.status === 'proposed';
  const rawTarget = (msg.locations?.[0] ?? msg.diff?.path ?? msg.title.replace(/^(?:edit|write|patch|modify)\s+/i, '')).trim();
  const file = rawTarget.split(/[\\/]/).pop()?.trim() || rawTarget;
  const hasDetail = !active && !!(msg.patch || msg.diff || msg.detail || msg.detailDeferred);
  // 大正文未随帧时（detailDeferred）点按先取回全文，再展开。
  const { body, loading, ensure } = useMessageBody(msg);
  const effDetail = msg.detail ?? body?.detail;
  const counts = useMemo(() => (active ? null : changeCounts(msg)), [active, msg]);
  const [letter, letterTone] =
    msg.changeKind === 'add' ? ['A', 'text-ok'] : msg.changeKind === 'delete' ? ['D', 'text-err'] : ['M', 'text-warn'];

  return (
    <div
      className={`overflow-hidden rounded-xl border transition ${
        active
          ? 'border-accent/25 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : proposed
            ? 'border-warn/40'
            : 'border-line'
      }`}
    >
      <button
        onClick={() => {
          if (!hasDetail) return;
          haptics.impact('light');
          // 有 patch/diff 或正文已内联/已取回 → 直接开合；否则先取数再展开。
          if (open || msg.patch || msg.diff || effDetail) {
            setOpen(!open);
            return;
          }
          void ensure().then((ok) => {
            if (ok) setOpen(true);
          });
        }}
        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] leading-[16px] ${
          hasDetail ? '' : 'cursor-default'
        }`}
      >
        <FileTypeIcon name={file} size={13} />
        <span className="min-w-0 truncate font-mono text-ink">{file}</span>
        {msg.changeKind && (
          <span className={`shrink-0 font-mono text-[10px] font-medium ${letterTone}`}>
            {letter}
          </span>
        )}
        <span className="flex-1" />
        {active ? (
          <span className="flex shrink-0 items-center gap-1.5 self-center">
            <BrandSpinner size={12} color="var(--accent)" />
            <span className="activity-text text-[12px] font-medium" data-text="Generating…">
              Generating…
            </span>
          </span>
        ) : proposed ? (
          <span className="shrink-0 self-center rounded-md bg-warn/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-warn">
            Preview
          </span>
        ) : msg.status === 'failed' ? (
          <span className="shrink-0 text-[12px] font-medium text-err">Failed</span>
        ) : msg.status === 'canceled' ? (
          <span className="shrink-0 text-[12px] text-ink-faint">Canceled</span>
        ) : counts && (counts.adds > 0 || counts.dels > 0) ? (
          <DiffStat adds={counts.adds} dels={counts.dels} hideZero={true} />
        ) : loading ? (
          // 取回中的反馈只替换既有尾部槽位内容（原本此处为空）：不新增行/容器。
          <span className="shrink-0 self-center">
            <BrandSpinner size={12} color="var(--accent)" />
          </span>
        ) : null}
      </button>
      <Collapsible open={open && hasDetail}>
        <div className="max-h-72 overflow-auto border-t border-line bg-bg-panel px-3 py-2 text-[12px]">
          {msg.patch ? (
            <PatchView patch={msg.patch} />
          ) : msg.diff ? (
            <DiffView oldText={msg.diff.oldText} newText={msg.diff.newText} path={msg.diff.path} />
          ) : (
            <pre className="inline-block min-w-full whitespace-pre font-mono text-[11.5px] leading-5 text-ink-soft">{effDetail}</pre>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/** unified diff 逐行着色渲染（+绿 / -红 / @@ 浅色）。 */
function PatchView({ patch }: { patch: string }): JSX.Element {
  const lines = patch
    .split('\n')
    .filter((l) => !l.startsWith('---') && !l.startsWith('+++') && !l.startsWith('Index:') && !l.startsWith('='));
  return (
    <div className="inline-block min-w-full font-mono text-[11.5px] leading-5">
      {lines.map((l, i) => {
        const isAdd = l.startsWith('+');
        const isDel = l.startsWith('-');
        const isHunk = l.startsWith('@@');
        const color = isAdd ? 'text-ok' : isDel ? 'text-err' : isHunk ? 'text-accent' : 'text-ink-soft';
        const bg = isAdd ? 'bg-ok/10' : isDel ? 'bg-err/10' : undefined;
        return (
          <div key={i} className={`min-w-full whitespace-pre rounded-sm px-1 pr-3 ${color} ${bg ?? ''}`}>
            {l || '\u00A0'}
          </div>
        );
      })}
    </div>
  );
}

/** 编辑卡内 diff：oldText/newText 行级 LCS + hunk 折叠（复用 workspace/diffRows，
 *  与桌面 MessageItem DiffView 同构）。引擎上报口径不一——片段对或整文件前后文
 *  （omp ACP diff 带全文 before/after）——统一折叠未改动区，只平铺改动 hunk，
 *  避免整文件红绿双块平铺。片段对的行号是片段相对值，故不渲染行号。 */
function DiffView({ path, oldText, newText }: { path: string; oldText?: string; newText?: string }): JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const segments = useMemo(() => foldRows(buildRows(oldText ?? null, newText ?? null)), [oldText, newText]);
  const toggleGap = (idx: number): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  const renderRows = (rows: Row[]): JSX.Element[] =>
    rows.map((r, i) => {
      const tint = r.t === 'add' ? 'text-ok bg-ok/10' : r.t === 'del' ? 'text-err bg-err/10' : 'text-ink-soft';
      return (
        <div key={i} className={`flex min-w-full whitespace-pre rounded-sm px-1 pr-3 ${tint}`}>
          <span className={`w-3 shrink-0 select-none ${r.t === 'ctx' ? 'text-transparent' : ''}`}>
            {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
          </span>
          <span className="min-w-0">{r.text || ' '}</span>
        </div>
      );
    });
  return (
    <div>
      {path && <div className="mb-1.5 select-all break-all font-mono text-[10.5px] leading-normal text-ink-faint">{path}</div>}
      <div className="inline-block min-w-full font-mono text-[11.5px] leading-5">
        {segments.map((seg, si) =>
          seg.t === 'hunk' ? (
            <div key={si}>{renderRows(seg.rows)}</div>
          ) : (
            <div key={si}>
              <button
                onClick={() => toggleGap(si)}
                className="flex w-full items-center gap-1 rounded bg-bg-hover/50 px-1 py-0.5 text-left font-sans text-[11px] text-ink-faint transition active:bg-bg-hover"
              >
                <span className={`inline-block shrink-0 transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`}>
                  <Ic name="chevR" size={11} />
                </span>
                {t('diffUnmodifiedLines', { n: seg.rows.length })}
              </button>
              {expanded.has(si) && renderRows(seg.rows)}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/** 编辑卡行数统计：引擎给的 additions/deletions 优先；缺省时从 patch 或 diff 推算。 */
function changeCounts(msg: ToolCallMsg): { adds: number; dels: number } | null {
  if (msg.additions != null || msg.deletions != null) {
    return { adds: msg.additions ?? 0, dels: msg.deletions ?? 0 };
  }
  if (msg.patch) {
    let adds = 0;
    let dels = 0;
    for (const l of msg.patch.split('\n')) {
      if (l.startsWith('+++') || l.startsWith('---')) continue;
      if (l.startsWith('+')) adds++;
      else if (l.startsWith('-')) dels++;
    }
    return { adds, dels };
  }
  if (msg.diff && (msg.diff.oldText != null || msg.diff.newText != null)) {
    return countLineDiff(msg.diff.oldText ?? '', msg.diff.newText ?? '');
  }
  return null;
}

function countLineDiff(oldText: string, newText: string): { adds: number; dels: number } | null {
  const a = oldText ? oldText.split('\n') : [];
  const b = newText ? newText.split('\n') : [];
  if (a.length > 2000 || b.length > 2000) return null;
  let prev = new Array<number>(b.length + 1).fill(0);
  let curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    [prev, curr] = [curr, prev.fill(0)];
  }
  const lcs = prev[b.length]!;
  return { adds: b.length - lcs, dels: a.length - lcs };
}

// ------------------------------------------------- 审批 / 提问（流内记录）

/** 待审批流内行（桌面 DecisionRecord 同构升级）：品牌 spinner（warn 琥珀）+
 *  流光 "Waiting for approval" + 标题 + 胶囊操作入口，点击弹出审批卡。已作答的
 *  permission 由 buildStream 跳过不留痕（同桌面）。 */
export function PermissionWaitRow({ title, onOpen }: { title: string; onOpen: () => void }): JSX.Element {
  const t = useT();
  return (
    <div className="my-1.5">
      <button
        onClick={onOpen}
        className="flex w-full items-center justify-between gap-3 rounded-xl border p-3 text-left shadow-2xs transition active:scale-[0.99]"
        style={{
          borderColor: 'color-mix(in srgb, var(--warn) 40%, var(--line))',
          background: 'color-mix(in srgb, var(--warn) 5%, var(--bg-panel))',
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="flex shrink-0 self-center">
            <BrandSpinner size={14} color="var(--warn)" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="activity-text shrink-0 text-[12px] font-semibold tracking-wide" data-text="Waiting for approval">
                Waiting for approval
              </span>
            </div>
            {title && (
              <div className="mt-0.5 truncate text-[11.5px] text-ink-soft" title={title}>
                {title}
              </div>
            )}
          </div>
        </div>
        <div
          className="flex shrink-0 items-center gap-1 rounded-full border px-3 py-1 text-[11.5px] font-medium shadow-2xs transition"
          style={{
            borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--line))',
            background: 'var(--bg)',
            color: 'var(--accent)',
          }}
        >
          <span>{t('reviewApproval')}</span>
          <Ic name="chevR" size={12} />
        </div>
      </button>
    </div>
  );
}

/** 提问记录卡（桌面 QuestionRecord 同构）：头部（图标 + 模型提问 + 状态）+
 *  加粗问题 + 回答行（✓ 选项名 / Other: 原文 / 跳过灰字）。待答点击弹应答卡。 */
export function QuestionRecordCard({ msg, onOpen }: { msg: Extract<RemoteMessage, { kind: 'ask_user' }>; onOpen: () => void }): JSX.Element {
  const answered = msg.answeredOptionId !== undefined;
  const chosen = msg.options.find((o) => o.optionId === msg.answeredOptionId);
  // 多选作答：按选项顺序 join 展示名（缺名的兜底回 id）。
  const chosenMulti =
    msg.answeredOptionIds && msg.answeredOptionIds.length > 0
      ? msg.answeredOptionIds.map((id) => msg.options.find((o) => o.optionId === id)?.name ?? id).join('、')
      : undefined;
  const skipped = !msg.answeredNote && (chosen ? chosen.kind.startsWith('reject') : msg.answeredOptionId === '__cancelled__');
  return (
    <div className="overflow-hidden rounded-xl border" style={{ borderColor: 'var(--line)' }}>
      <button
        onClick={() => !answered && onOpen()}
        className={`flex w-full items-center gap-2 border-b px-3 py-2 text-left ${answered ? 'cursor-default' : ''}`}
        style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
      >
        <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
          <Ic name="messageCircleQuestion" size={13} />
        </span>
        <span className="text-[13px] font-medium" style={{ color: 'var(--ink-soft)' }}>
          模型提问
        </span>
        <span className="ml-auto flex shrink-0 items-center">
          {!answered ? (
            <BrandSpinner size={13} color="var(--warn)" />
          ) : skipped ? (
            <span className="flex" style={{ color: 'var(--ink-faint)' }}>
              <Ic name="x" size={13} />
            </span>
          ) : (
            <span className="flex" style={{ color: 'var(--ok)' }}>
              <Ic name="check" size={13} />
            </span>
          )}
        </span>
      </button>
      <div className="space-y-1.5 px-3 py-2.5">
        <div className="text-[13px] font-semibold leading-snug break-words [overflow-wrap:anywhere]">{msg.question}</div>
        {!answered ? (
          <span className="activity-text block w-full text-left text-[13px]" data-text="等待回答">
            等待回答
          </span>
        ) : msg.answeredNote ? (
          <div className="text-[13px] leading-snug" style={{ color: 'var(--ink-soft)', overflowWrap: 'anywhere' }}>
            <span style={{ color: 'var(--ink-faint)' }}>Other: </span>
            {msg.answeredNote}
          </div>
        ) : skipped ? (
          <div className="text-[13px]" style={{ color: 'var(--ink-faint)' }}>
            已跳过
          </div>
        ) : (
          <div className="flex items-start gap-1.5 text-[13px] leading-snug" style={{ color: 'var(--ink-soft)' }}>
            <span className="mt-[2.5px] flex shrink-0" style={{ color: 'var(--ok)' }}>
              <Ic name="check" size={13} />
            </span>
            <span className="min-w-0">{chosenMulti ?? chosen?.name}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** 活动窗内的思考紧凑行（20px）：可点击展开推理正文手风琴。 */
function ThinkRow({ msg, expanded, onToggle }: { msg: Extract<RemoteMessage, { kind: 'thinking' }>; expanded: boolean; onToggle: () => void }): JSX.Element {
  const running = msg.streaming;
  const hasText = !!msg.text;
  const verb = running ? 'Thinking' : `Thought${msg.durationMs ? ` for ${fmtDurationShort(msg.durationMs)}` : ''}`;
  return (
    <>
      <button
        onClick={() => {
          if (!hasText) return;
          haptics.impact('light');
          onToggle();
        }}
        className={`flex w-full items-baseline gap-2 text-left ${hasText ? '' : 'cursor-default'}`}
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          <span
            className={`h-[12px] w-[3px] rounded-full ${running ? 'tool-tick-run' : ''}`}
            style={{ background: running ? 'var(--accent)' : 'var(--ink-faint)', opacity: running ? 1 : 0.5 }}
          />
        </RowIconSlot>
        <span className={`shrink-0 text-[12px] leading-[20px] ${running ? 'activity-text font-medium' : ''}`} data-text={verb} style={{ color: running ? undefined : 'var(--ink-soft)' }}>
          {verb}
        </span>
        {hasText && (
          <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
            <Ic name={expanded ? 'chevD' : 'chevR'} size={12} />
          </span>
        )}
      </button>
      {expanded && !!msg.text && <ThinkReveal text={msg.text} streaming={running} />}
    </>
  );
}

/** 展开的思考正文（组内手风琴）：流式自动贴底。最大展开 5 行，不足 5 行高度自适应紧凑
 *  无空白；无滚动条，向上卷入顶部时以柔和文字渐隐遮罩柔化（不加块状阴影）。 */
function ThinkReveal({ text, streaming }: { text: string; streaming: boolean }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      if (streaming) el.scrollTop = el.scrollHeight;
      setHasScrolledTop(el.scrollTop > 2);
    }
  }, [text, streaming]);
  const handleScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const scrolled = e.currentTarget.scrollTop > 2;
    if (scrolled !== hasScrolledTop) setHasScrolledTop(scrolled);
  };
  return (
    <div className="ml-[6px] mt-1.5 border-l-2 pl-3.5" style={{ borderColor: 'var(--line)' }}>
      <div
        ref={ref}
        onScroll={handleScroll}
        className={`no-scrollbar h-auto whitespace-pre-wrap text-[12.5px] leading-6 ${
          streaming ? 'max-h-[120px] overflow-y-auto' : 'max-h-72 overflow-y-auto'
        }`}
        style={{
          color: 'var(--ink-faint)',
          overflowWrap: 'anywhere',
          WebkitMaskImage: hasScrolledTop ? BODY_TOP_FADE_MASK : undefined,
          maskImage: hasScrolledTop ? BODY_TOP_FADE_MASK : undefined,
        }}
      >
        {text.trimEnd()}
      </div>
    </div>
  );
}

// ------------------------------------------------------------- 工具活动组

/** 同签名终态快照的折叠行（ListAgents ×N）：行 = 代表条目的 toolLabel + ×N + chevron；
 *  展开后**逐条**渲染 ToolLine（每条各自持有展开态、各自按需取回正文）。
 *  `repeat === 1` 时直接渲染普通 ToolLine，不引入额外层级。 */
function SnapshotRun({ row }: { row: CollapsedRow<GroupEntry> }): JSX.Element {
  const tools = row.entries.filter((e): e is ToolCallMsg => e.kind === 'tool_call');
  const head = tools[0]!;
  // 调用点只在 repeat > 1 时渲染本组件（repeat === 1 由调用方直接出 ToolLine），
  // 故这里不再保留 `repeat === 1` 的死分支（桌面同件亦无）。
  return (
    <ToolLine msg={head} repeat={row.repeat}>
      <div className="ml-[6px] mt-1 flex flex-col gap-1.5 border-l-2 pl-3.5" style={{ borderColor: 'var(--line)' }}>
        {tools.map((m, i) => (
          <div key={m.id} className="flex items-start gap-2">
            <span className="w-4 shrink-0 pt-[3px] text-right font-mono text-[10px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
              {i + 1}.
            </span>
            <div className="min-w-0 flex-1">
              <ToolLine msg={m} />
            </div>
          </div>
        ))}
      </div>
    </ToolLine>
  );
}

export function ActivityGroup({ group }: { group: ToolGroupItem }): JSX.Element {
  const tools = group.entries.filter((e): e is ToolCallMsg => e.kind === 'tool_call');
  const active = group.entries.some((e) =>
    e.kind === 'tool_call' ? e.status === 'in_progress' || e.status === 'pending' : e.streaming,
  );

  // 活动窗 ↔ 完成摘要按 active 条件渲染会卸载/重挂载子树：用户手动展开的
  // 思考正文会在迟到的 thinking 流式开始→结束的往返切换中丢失。把两个视图
  // 的展开状态提升到 ActivityGroup 级，active 边界切换不再吞掉用户选择。
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [thinkOverrides, setThinkOverrides] = useState<Record<string, boolean>>({});
  const setThinkOverride = (id: string, open: boolean): void => {
    setThinkOverrides((prev) => (prev[id] === open ? prev : { ...prev, [id]: open }));
  };

  // 组从活动态收拢为摘要的那一刻，若用户正展开着某条已结束的思考，
  // 保持摘要打开，让正在阅读的正文连续可见。useLayoutEffect 与本次渲染
  // 同帧修正，避免先闪一帧折叠摘要再展开。
  const prevActive = useRef(active);
  useLayoutEffect(() => {
    if (prevActive.current && !active && Object.values(thinkOverrides).some(Boolean)) {
      setSummaryOpen(true);
    }
    prevActive.current = active;
  }, [active, thinkOverrides]);

  // 引擎对这批工具调用的一行摘要（claude tool_use_summary）：折叠/进行中都显示，
  // 取组内最后一个非空 groupSummary（按 id 归组，不受到达顺序影响）。
  const groupSummary = toolGroupSummary(group.entries);

  // **先折叠、后开窗**：签名解析（含 parseAgentRoster）只随 entries 引用变化算一次；
  // 活动窗每秒走针的重渲染直接消费 rows，不重算签名（契约 315）。
  const rows = useMemo(() => collapseSnapshotRuns(group.entries), [group.entries]);
  const counts = summarizeActivity(group.entries);
  const lead = activityLeadKind(counts);

  if (active) {
    return (
      <ActivityWindow
        group={group}
        rows={rows}
        lead={lead}
        groupSummary={groupSummary}
        thinkOverrides={thinkOverrides}
        onThinkOverride={setThinkOverride}
      />
    );
  }

  // 已完成分支优先级（「单行组」的关键是工具侧只剩一行，thinking 行不算）：
  const toolRows = rows.filter((row) => row.entries[0]?.kind === 'tool_call');
  const onlyToolRow = toolRows.length === 1 ? toolRows[0] : undefined;

  // ① 纯快照单行组：工具侧恰好一行且 repeat > 1（可同时含 thinking 行）→ 不渲染组摘要，
  //    组行直接是 `Listed … ×N`，不再套一层 `N agent queries`。
  if (onlyToolRow && onlyToolRow.repeat > 1) {
    return (
      <div className="text-[13px]">
        {rows.map((row) => {
          const first = row.entries[0]!;
          if (first.kind === 'thinking') {
            return (
              <div key={first.id}>
                <ThinkRow
                  msg={first}
                  expanded={thinkOverrides[first.id] === true}
                  onToggle={() => setThinkOverride(first.id, thinkOverrides[first.id] !== true)}
                />
              </div>
            );
          }
          return <SnapshotRun key={first.id} row={row} />;
        })}
      </div>
    );
  }

  // ② 单条 line 工具（agent / other）：紧邻思考之后也不被「1 agent query」摘要吞掉。
  if (tools.length === 1) {
    const only = tools[0]!;
    const category = activityCategoryOf(only);
    if (toolPresentationOf(only) === 'line' && (category === 'agent' || category === 'other')) {
      return (
        <div className="text-[13px]">
          {group.entries.map((e) =>
            e.kind === 'thinking' ? (
              <ThinkingBlock
                key={e.id}
                msg={e}
                expanded={thinkOverrides[e.id] === true}
                onExpandedChange={(next) => setThinkOverride(e.id, next)}
              />
            ) : (
              <ToolLine key={e.id} msg={e} />
            ),
          )}
        </div>
      );
    }
  }

  // ③ 其余 → 类别计数摘要（Ran / Explored / agent-only 无动词），展开按折叠行渲染。
  return (
    <ToolSummary
      lead={lead}
      summary={formatActivitySummary(counts)}
      groupSummary={groupSummary}
      failed={counts.failed}
      rows={rows}
      open={summaryOpen}
      onOpenChange={setSummaryOpen}
      thinkOverrides={thinkOverrides}
      onThinkOverride={setThinkOverride}
    />
  );
}

/** 进行中活动窗：状态行 + 扫描线 + 渐隐历史视窗（1~3 行渐进、3 行封顶、
 *  底部对齐；折叠态只 render 最后 N 行 → 底部行严格 = 最新条目）。
 *  行来自 `collapseSnapshotRuns` 的结果，窗口边界绝不把同一个 run 切成两行。 */
function ActivityWindow({
  group,
  rows,
  lead,
  groupSummary,
  thinkOverrides,
  onThinkOverride,
}: {
  group: ToolGroupItem;
  rows: Array<CollapsedRow<GroupEntry>>;
  lead: 'shell' | 'explore';
  groupSummary?: string;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  const start = group.entries[0]?.createdAt ?? Date.now();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  // 手机端默认全部折叠；用户点击才展开。选择由 ActivityGroup 持有，
  // 避免 active 边界切换卸载本组件时丢失。
  const isThinkOpen = (id: string): boolean => thinkOverrides[id] === true;
  const toggleThink = (id: string): void => onThinkOverride(id, !isThinkOpen(id));
  // 步数按**工具条目**计（不是折叠行数）：`Listed ×N` 仍代表 N 次调用。
  const steps = rows.reduce((n, row) => n + row.entries.filter((e) => e.kind === 'tool_call').length, 0);
  const tail = rows.slice(-8);
  const tailIds = new Set(tail.flatMap((row) => row.entries).map((e) => e.id));
  const openInTail = tail.some((row) => row.entries.some((e) => e.kind === 'thinking' && isThinkOpen(e.id)));
  const windowRows = Math.min(tail.length, 3);
  const visibleTail = openInTail ? tail : tail.slice(-windowRows);
  const revealed = rows
    .flatMap((row) => row.entries)
    .filter(
      (e): e is Extract<GroupEntry, { kind: 'thinking' }> => e.kind === 'thinking' && isThinkOpen(e.id) && !tailIds.has(e.id),
    );

  return (
    <div className="text-[13px]">
      <div className="flex items-center gap-2" style={{ height: 22 }}>
        <RowIconSlot>
          <BrandSpinner size={13} color="var(--accent)" />
        </RowIconSlot>
        <span className="activity-text text-[12.5px] font-medium leading-[22px]" data-text={lead === 'shell' ? 'Running' : 'Exploring'}>
          {lead === 'shell' ? 'Running' : 'Exploring'}
        </span>
        <span className="ml-auto shrink-0 font-mono text-[11px] leading-none tabular-nums" style={{ color: 'var(--ink-faint)' }}>
          {steps > 0 ? `${steps} ${steps === 1 ? 'step' : 'steps'} · ` : ''}
          {fmtElapsed(now - start)}
        </span>
      </div>
      {/* 引擎摘要（第二行，与标题左缘同轴）：一行、可截断；不参与点击。 */}
      {groupSummary && (
        <div className="truncate pl-[22px] text-[11.5px] leading-[16px]" style={{ color: 'color-mix(in srgb, var(--ink-soft) 90%, transparent)' }} data-tool-group-summary>
          {groupSummary}
        </div>
      )}
      <div className="tool-scan my-[3px]" />
      <div
        className="overflow-hidden transition-[height] duration-150 ease-out"
        style={{
          height: openInTail ? undefined : visibleTail.length * 20,
          WebkitMaskImage: !openInTail && tail.length > windowRows ? WINDOW_TOP_FADE_MASK : undefined,
          maskImage: !openInTail && tail.length > windowRows ? WINDOW_TOP_FADE_MASK : undefined,
        }}
      >
        <div className={`flex flex-col ${openInTail ? '' : 'min-h-full justify-end'}`}>
          {visibleTail.map((row) => {
            const first = row.entries[0]!;
            return first.kind === 'thinking' ? (
              <div key={first.id}>
                <ThinkRow msg={first} expanded={isThinkOpen(first.id)} onToggle={() => toggleThink(first.id)} />
              </div>
            ) : (
              <ToolRow key={first.id} msg={first} inWindow repeat={row.repeat} />
            );
          })}
        </div>
      </div>
      {/* 兜底：被展开的思考行滚出尾部视窗时，正文渲染到视窗下方 */}
      {revealed.map((r) => (
        <ThinkReveal key={r.id} text={r.text} streaming={r.streaming} />
      ))}
    </div>
  );
}

/** 完成态摘要行 + 完整明细瀑布流（桌面 ToolSummary 像素移植）：
 *  Thought 行用 ThinkingBlock、shell 用 ShellCard（输出查看）、其余用
 *  ToolLine（可展开输出）；同签名快照行用 SnapshotRun（×N 可逐条展开）。
 *  注意：摘要文本与折叠箭头紧挨排布，禁止给 summary span 加 flex-1 或 button 加 w-full，避免折叠箭头被推至屏幕右边缘。 */
function ToolSummary({
  lead,
  summary,
  groupSummary,
  failed,
  rows,
  open,
  onOpenChange,
  thinkOverrides,
  onThinkOverride,
}: {
  lead: 'shell' | 'explore';
  summary: string;
  groupSummary?: string;
  failed: number;
  rows: Array<CollapsedRow<GroupEntry>>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  // 组内条目同样可能上百上千（去截断后一组连续 read/search 会全并进一组）——
  // 展开组摘要时按**折叠行**窗口化（同一个 run 不可被窗口切成两行）。
  const { start, showEarlier } = useTailWindow(rows.length);
  return (
    <div className="text-[13px]">
      <button
        onClick={() => {
          haptics.impact('light');
          onOpenChange(!open);
        }}
        className="flex items-center gap-2 py-0.5 text-left"
        style={{ color: 'var(--ink-faint)' }}
      >
        <RowIconSlot>
          <Ic name={lead === 'shell' ? 'terminalSquare' : 'telescope'} size={13} />
        </RowIconSlot>
        <span className="truncate">{summary}</span>
        {failed > 0 && (
          <span className="shrink-0" style={{ color: 'var(--err)' }}>
            {failed} failed
          </span>
        )}
        <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
          <Ic name={open ? 'chevD' : 'chevR'} size={12} />
        </span>
      </button>
      {/* 引擎摘要（第二行，与摘要文字左缘同轴）：模型原文，不翻译；不可点。 */}
      {groupSummary && (
        <div className="truncate pl-[22px] text-[11.5px] leading-[16px]" style={{ color: 'var(--ink-faint)' }} data-tool-group-summary>
          {groupSummary}
        </div>
      )}
      <Collapsible open={open}>
        <div className="ml-[6px] mt-1.5 flex flex-col gap-1.5 border-l-2 pl-3.5" style={{ borderColor: 'var(--line)' }}>
          <ShowEarlierButton start={start} onClick={showEarlier} testId="subagent-show-earlier-tools" />
          {rows.slice(start).map((row) => {
            const first = row.entries[0]!;
            if (first.kind === 'thinking') {
              return (
                <ThinkingBlock
                  key={first.id}
                  msg={first}
                  expanded={thinkOverrides[first.id] === true}
                  onExpandedChange={(next) => onThinkOverride(first.id, next)}
                />
              );
            }
            if (row.repeat > 1) return <SnapshotRun key={first.id} row={row} />;
            return toolPresentationOf(first) === 'shell' ? (
              <ShellCard key={first.id} msg={first} />
            ) : (
              <ToolLine key={first.id} msg={first} />
            );
          })}
        </div>
      </Collapsible>
    </div>
  );
}

// ---------------------------------------------------------- Worked for

/** 递归渲染项稳定 key（与 StreamItems 的同名口径一致；此处不反向 import 以避免环）。 */
function workedChildKey(it: RenderItem): string {
  if (it.type === 'worked') return `worked:${it.key}`;
  if (it.type === 'tools') return it.id;
  return it.msg.id;
}

/** 已结束回合的过程总折叠行：Worked for Xm Xs + 通宽分隔线（把过程折叠区
 *  与回合结论正文分开），点开还原分组明细 —— 同桌面 WorkedFor。
 *
 *  `items` 是递归渲染项：终态任务链外层 Worked for 展开后，里面仍是各阶段
 *  自己的 Worked for；`renderItem` 必须能渲染 `RenderItem`（不能只收 StreamItem）。 */
export function WorkedForRow({ durationMs, items, renderItem }: { durationMs?: number; items: RenderItem[]; renderItem: (it: RenderItem) => JSX.Element }): JSX.Element {
  const [open, setOpen] = useState(false);
  // 内层窗口：已结束子代理的整段过程被折成**一条** Worked for，顶层窗口只切渲染项
  // （1 项不触发窗口）—— 不在这儿再包一层，展开那一下就是一次性挂载上千条过程行
  // （桌面 WorkedRow 内层已包，手机端此前漏了这一步）。开合态提在函数顶，窗口起点
  // 提到组件顶（Collapsible 收起时会卸载子树，放里面会让已放出的历史被重置）。
  const { start, showEarlier } = useTailWindow(items.length);
  return (
    <div>
      <button
        onClick={() => {
          haptics.impact('light');
          setOpen(!open);
        }}
        className="flex items-center gap-2 py-0.5 text-left text-[13px]"
        style={{ color: 'var(--ink-faint)' }}
      >
        <RowIconSlot>
          <Ic name="clock" size={13} />
        </RowIconSlot>
        <span>Worked{durationMs != null && durationMs > 0 ? ` for ${fmtDurationShort(durationMs)}` : ''}</span>
        <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
          <Ic name={open ? 'chevD' : 'chevR'} size={12} />
        </span>
      </button>
      <div className="mt-2 border-t" style={{ borderColor: 'var(--line)' }} />
      <Collapsible open={open}>
        <div className="mt-2 flex flex-col gap-3">
          <ShowEarlierButton start={start} onClick={showEarlier} testId="subagent-show-earlier-worked" />
          {items.slice(start).map((it) => (
            <Fragment key={workedChildKey(it)}>{renderItem(it)}</Fragment>
          ))}
        </div>
      </Collapsible>
    </div>
  );
}

// ------------------------------------------------------------ TurnStats

/** 回合结束统计行（同桌面 TurnStats 口径）：复制结论/回答 + 信息卡 + ↑↓·t/s·用时。
 *  移动端自适应：若单行放得下则整行展示；若放不下换行，则将 token 统计独立换至第二行。 */
export function TurnStats({
  msg,
  turnTexts,
  sessionEngine,
  sessionModelId,
  metrics,
  turnCost,
  onToast,
}: {
  msg: Extract<RemoteMessage, { kind: 'turn_end' }>;
  turnTexts: string[];
  sessionEngine?: string;
  sessionModelId?: string;
  /** 本回合过程指标（@shared/usageSummary.summarizeTurnMetrics 产出；缺省 = 不渲染新指标行）。 */
  metrics?: TurnMetrics;
  /** 本回合预估费用（主进程 session.turnUsageCosts 算价；缺省 = 不渲染费用行）。 */
  turnCost?: RemoteTurnUsageCost;
  onToast: (s: string) => void;
}): JSX.Element | null {
  const t = useT();
  // 复制反馈统一走 useCopyFeedback；两个反馈态（正文 / 结论）用 key 区分。
  const { isCopied, copy: copyToClipboard } = useCopyFeedback();
  const [infoOpen, setInfoOpen] = useState(false);
  const [wrapTokens, setWrapTokens] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const metaRef = useRef<HTMLDivElement>(null);
  const tokensRef = useRef<HTMLDivElement>(null);
  const u = msg.usage;

  // 上行 token 归一（`cached > rawInput` → 相加）走 shared 唯一真源 ——
  // 此处曾手抄一遍 `if (cached > input) input += cached`，与桌面 normalizeTurnUsage
  // 分头演化；移动端不能 import 主进程模块，故真源在 @shared/usageSummary。
  const cached = u?.cachedInputTokens ?? 0;
  const input = normalizeInputTokens(u?.inputTokens, cached);

  const metaParts: string[] = [];
  if (isUserStoppedTurn(msg.stopReason)) metaParts.push('已停止');
  if (msg.durationMs) metaParts.push(fmtDurationShort(msg.durationMs));

  const tokenParts: string[] = [];
  const showTokens = !u?.approx;
  if (showTokens && input > 0) {
    const cachePct = cached > 0 ? ` (${((cached / input) * 100).toFixed(1)}%)` : '';
    tokenParts.push(`↑ ${fmtTokens(input)}${cachePct}`);
  } else if (showTokens && (u?.contextUsed ?? 0) > 0) {
    tokenParts.push(`↑ ${fmtTokens(u!.contextUsed!)}`);
  }
  if (showTokens && u?.outputTokens != null && u.outputTokens > 0) {
    tokenParts.push(`↓ ${fmtTokens(u.outputTokens)}`);
    // 同桌面：t/s 只按 LLM 实际输出流耗时；旧消息退回 apiDurationMs / 墙钟。
    const rateMs = msg.outputDurationMs ?? msg.apiDurationMs ?? msg.durationMs;
    if (rateMs != null && rateMs > 500) tokenParts.push(`${(u.outputTokens / (rateMs / 1000)).toFixed(1)} t/s`);
  }

  useLayoutEffect(() => {
    if (tokenParts.length === 0) {
      setWrapTokens(false);
      return;
    }
    const check = () => {
      const c = containerRef.current;
      const m = metaRef.current;
      const t = tokensRef.current;
      if (!c || !m || !t) return;
      const available = c.clientWidth;
      if (available <= 0) return;
      let tokensWidth = 0;
      for (let i = 0; i < t.children.length; i++) {
        tokensWidth += (t.children[i] as HTMLElement).offsetWidth || 0;
      }
      if (t.children.length > 1) {
        tokensWidth += (t.children.length - 1) * 2;
      }
      const gapBetween = metaParts.length > 0 ? 10 : 4;
      const needed = m.offsetWidth + tokensWidth + gapBetween;
      const shouldWrap = needed > available;
      setWrapTokens((prev) => (prev !== shouldWrap ? shouldWrap : prev));
    };

    check();

    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      const ro = new ResizeObserver(check);
      ro.observe(containerRef.current);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, [tokenParts.join('|'), metaParts.join('|')]);

  // 行内统计为空但仍有单回合指标/费用时照常渲染：ⓘ 信息卡是这些指标的唯一入口，
  // 早退会让「无 token / 无用时」的回合看不到 tip。
  if (metaParts.length === 0 && tokenParts.length === 0 && !metrics && !(turnCost && turnCost.cost > 0)) return null;

  const copy = (text: string, tag: 'answer' | 'conclusion'): void => {
    void copyToClipboard(text, tag).then((ok) => {
      if (!ok) onToast(t('copyFailed'));
    });
  };
  const conclusionText = turnTexts[turnTexts.length - 1] ?? '';

  return (
    <div ref={containerRef} className="-my-1 font-mono text-[11px] leading-none tabular-nums" style={{ color: 'var(--ink-faint)' }}>
      {/* 移动端自适应：若单行放得下则整行展示；若放不下换行，则将 token 统计独立换至第二行 */}
      <div className={`flex ${wrapTokens ? 'flex-col items-start gap-y-1' : 'flex-wrap items-center gap-x-[2px] gap-y-0.5'}`}>
        <div ref={metaRef} className="flex items-center gap-x-[2px] shrink-0">
          {!!conclusionText && (
            <button onClick={() => copy(conclusionText, 'conclusion')} className="shrink-0 rounded p-1" style={{ color: isCopied('conclusion') ? 'var(--ok)' : undefined }} aria-label={t('copyConclusion')}>
              <Ic name={isCopied('conclusion') ? 'check' : 'clipCheck'} size={11} />
            </button>
          )}
          {turnTexts.length > 0 && (
            <button onClick={() => copy(turnTexts.join('\n\n'), 'answer')} className="shrink-0 rounded p-1" style={{ color: isCopied('answer') ? 'var(--ok)' : undefined }} aria-label={t('copyAnswer')}>
              <Ic name={isCopied('answer') ? 'check' : 'copy'} size={11} />
            </button>
          )}
          <button
            onClick={() => {
              haptics.impact('light');
              setInfoOpen((v) => !v);
            }}
            className="shrink-0 rounded p-1"
            aria-label={t('answerInfo')}
          >
            <Ic name="info" size={11} />
          </button>
          {metaParts.map((part, i) => (
            <span key={i} className="flex items-center whitespace-nowrap">
              <span>{part}</span>
              {i < metaParts.length - 1 && <span className="mx-px shrink-0 opacity-60">·</span>}
            </span>
          ))}
        </div>

        {!wrapTokens && metaParts.length > 0 && tokenParts.length > 0 && (
          <span className="mx-px shrink-0 opacity-60">·</span>
        )}

        {tokenParts.length > 0 && (
          <div
            ref={tokensRef}
            className={`flex flex-wrap items-center gap-x-[2px] gap-y-0.5 ${wrapTokens ? 'pl-1 leading-4' : 'shrink-0'}`}
          >
            {tokenParts.map((part, i) => (
              <span key={i} className="flex items-center whitespace-nowrap">
                <span>{part}</span>
                {i < tokenParts.length - 1 && <span className="mx-px shrink-0 opacity-60">·</span>}
              </span>
            ))}
          </div>
        )}
      </div>
      {infoOpen && (
        <div className="mt-1 w-full rounded-xl px-3 py-2 font-sans text-[11.5px] leading-5" style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}>
          <div className="grid grid-cols-[auto_1fr] gap-x-3">
            <span style={{ color: 'var(--ink-faint)' }}>{t('completedAt')}</span>
            <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>{new Date(msg.createdAt).toLocaleString()}</span>
            {(msg.engine ?? sessionEngine) && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('engine')}</span>
                <span style={{ color: 'var(--ink-soft)' }}>{msg.engine ?? sessionEngine}</span>
              </>
            )}
            {(msg.modelId ?? sessionModelId) && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('model')}</span>
                <span className="break-all" style={{ color: 'var(--ink-soft)' }}>
                  {msg.modelId ?? sessionModelId}
                </span>
              </>
            )}
            {msg.effort && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('thinking')}</span>
                <span style={{ color: 'var(--ink-soft)' }}>{msg.effort}</span>
              </>
            )}
            {metrics && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoApiCalls')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>
                  {(metrics.estimatedCalls ? '≈ ' : '') + fmtInt(metrics.calls)}
                </span>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoLlmTime')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>
                  {metrics.llmMs != null ? fmtDurationShort(metrics.llmMs) : '—'}
                </span>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoToolCalls')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>{fmtInt(metrics.toolCalls)}</span>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoToolTime')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>
                  {metrics.toolMs != null ? fmtDurationShort(metrics.toolMs) : '—'}
                </span>
              </>
            )}
            {turnCost && turnCost.cost > 0 && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoCost')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>
                  {fmtCostNative(turnCost.cost, turnCost.currency)}
                </span>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** 本回合全部正文段（复制回答数据源）：同 turnId 的 text 消息按序拼接。 */
export function useTurnTexts(messages: RemoteMessage[]): Map<number, string[]> {
  return useMemo(() => {
    const map = new Map<number, string[]>();
    for (const m of messages) {
      if (m.kind !== 'text') continue;
      if (isFenceOnlyText(m.text)) continue;
      if (isEngineBookkeepingText(m.text)) continue;
      const list = map.get(m.turnId) ?? [];
      list.push(m.text);
      map.set(m.turnId, list);
    }
    return map;
  }, [messages]);
}
