/**
 * MessageItem — renders each UnifiedMessage kind in the conversation
 * stream, codex-desktop style: right-aligned gray user bubbles, clean
 * left-aligned AI markdown, compact tool rows, collapsible thinking,
 * and a per-answer stats footer (上行/缓存/下行/tts/用时/费用).
 */

import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { orbitStarPath } from '@shared/starGlyphs';
import { BODY_TOP_FADE_MASK } from '@shared/fadeMasks';
import { sanitizeGoalSystemMessage } from '@shared/goal';
import { subagentRoleBadge } from '@shared/subagentPresets';
import { isVirtualPath } from '@shared/virtualPath';
import { TASK_EXEC_BADGE_KEYS, taskExecBadge } from '@shared/taskExecBadge';
import { agentMessageDetail, isUserStoppedTurn, toolLabel } from '@shared/turnFold';
import { assertNever, toolPresentationOf } from '@shared/toolPresentation';
import { isReceiptRowRedundant, isSummaryRedundantByTranscript } from '@shared/subagentTranscript';
import { isCompactionNotice } from '@shared/compaction';
import { parseEngineSwitchDivider } from '@shared/engineSwitch';
import { errorCardView } from '@shared/errorDetail';
import { CompactionCard } from './CompactionCard';
import { ReviewCard } from './ReviewCard';
import { SkillProposalCard } from './SkillProposalCard';
 import {
  ArrowUpRight,
   Bot,
   Brain,
   Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleAlert,
  CircleCheck,
   Atom,
   Braces,
   Infinity as InfinityIcon,
   Code,
  FileCode2,
  FileSearch,
  FileText,
  Palette,
  Play,
  Settings2,
  Image as ImageFileIcon,
  ClipboardCheck,
  Copy,
  Database,
  Globe,
  Hourglass,
  Info,
  Download,
  Lightbulb,
  Maximize2,
  MessageCircleQuestion,
  Minimize2,
  RotateCcw,
  Radar,
  Target,
  TerminalSquare,
  X,
} from 'lucide-react';

import { ENGINE_LABELS } from '@shared/types';
import type { PlanEntry, ToolCallContent, TurnUsageCost, UnifiedMessage, WebDebugCard, WorkflowPhaseView } from '@shared/types';
import type { UndoPreview } from '@shared/ipc';
import { normalizeTurnUsage, type TurnMetrics } from '@shared/usageSummary';
import { useChatStore } from '../store/chatStore';
import { openExecTranscript } from '../store/execTranscriptStore';
import { translate } from '../i18n';
import { bgNoticeRender, bgNoticeSeparator } from '@shared/bgNotice';
import { MOTION_PANE, resolveMotionMs } from '../lib/motionTokens';
import { ATTACHMENT_IMAGE_RE, escapeAttr, splitChipMarkers } from '../chipMarkers';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { escapeHtml } from '@shared/text';
import { isAnnotationSelection, isCodeSelection, isTerminalSelection, selectionLineCount } from '../selections';
import { resolveUserBubbleLayout } from '@shared/userBubbleLayout';
import type { ChatSelection } from '@shared/types';
import {
  WORKFLOW_OUTCOME_KEYS,
  workflowSummaryRender,
  type WorkflowOutcomeSegment,
  type WorkflowSummaryRender,
} from '@shared/workflowOutcome';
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
import { useRaceStore } from '../store/raceStore';
import { downloadMarkdown, extractPlanTitle } from '../planDoc';
import { useT, type MsgKey } from '../i18n';
import UndoConfirmDialog from './UndoConfirmDialog';
import SelectionViewerModal from './SelectionViewerModal';
import ColumnOverlay from './ColumnOverlay';
import { LIGHTBOX_FAILED, Lightbox } from './attachments';
import { BrandSpinner } from './brand';
import MdLink, { looksLikeFilePath, parseLocalFileHref } from './MdLink';
import { FileLinkTip } from './FileLinkTip';
import { activateLocalFileLink, requestFilePreviewWithFeedback } from '../linkActions';
import MdPre, { MdInPreContext } from './MdCodeBlock';
import { MdRender } from './MdRender';
import { resolveEffectiveEffort } from '../effort';
import { modelDisplayLabel } from './race/modelCatalogs';
import { Tip } from './Tip';
import { SubagentSection, SubagentStats, SubagentTranscript } from './SubagentTranscript';
import { SubagentLivenessChip } from './SubagentLivenessChip';
import { effortLabel, fmtCostNative, fmtDurationShort, fmtElapsed as fmtDuration, fmtInt, fmtSeconds, fmtTokens } from '@shared/format';
import { brandSpecFor, BrandLogoGlyph } from './fileBrandLogos';
import { buildRows, foldRows, type Row } from '@shared/diffRows';
import { changeStatCh, DiffStat } from './changeStats';
import { changesCache } from './workspace/WorkspacePanel';

/** 系统提示行文案：结构化公告（bgDone）按当前语言重渲染，其余走引擎侧净化。
 *  非 hook 的 translate：本函数在 MessageItem 的渲染体内调用（与 i18n.ts 里
 *  「event-time system announcements」同一口径）。 */
function systemNoticeText(msg: Extract<UnifiedMessage, { kind: 'system' }>): string {
  if (msg.notice?.type !== 'bgDone') return sanitizeGoalSystemMessage(msg.text);
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  const r = bgNoticeRender(msg.notice, bgNoticeSeparator(lang));
  return translate(r.key as MsgKey, r.params);
}

function MessageItem({
  msg,
  sessionId,
  conclusionText,
  turnCost,
  turnMetrics,
}: {
  msg: UnifiedMessage;
  sessionId: string;
  conclusionText?: string;
  /** 该 turn_end 统计行的估算费用（未匹配费率/不可计算时缺省）。 */
  turnCost?: TurnUsageCost;
  /** 该 turn_end 的单回合过程指标（@shared/usageSummary.summarizeTurnMetrics 产出）。 */
  turnMetrics?: TurnMetrics;
}): JSX.Element | null {
  switch (msg.kind) {
    case 'user':
       // 赛马结果汇报：渲染为轻量里程碑分割线，而非普通用户气泡或厚重大卡片。
      if (msg.raceResult) return <RaceResultDivider msg={msg} />;
       return <UserBubble msg={msg} sessionId={sessionId} />;

    case 'text': {
      if (msg.planDoc) return <PlanDocCard msg={msg} sessionId={sessionId} />;
      // 严格判定（isCompactionNotice）：只有**整条消息本身就是**压缩提示才收成卡片；
      // 正文里提到「压缩上下文」四个字（说明文档、示意图）必须走正文 markdown 渲染。
      if (isCompactionNotice(msg.text)) return <CompactionCard text={msg.text} />;
      // 正文 markdown 一律走唯一渲染壳 MdRender：归一走 @shared/mdFence 真源
      // （模型漏写开栏 / 开栏粘正文导致「正文被误渲染成代码块」的根治），
      // 折叠闸门与 `pre` 覆写由壳固定。调用方**不要**再自行 repairStrayFence。
      return (
        <MdRender
          text={msg.text}
          streaming={msg.streaming === true}
          className="md-body max-w-none"
          sessionId={sessionId}
          messageId={msg.id}
          code={(props) => <MdCode {...props} sessionId={sessionId} />}
          a={(props) => <MdLink {...props} sessionId={sessionId} />}
        />
      );
    }

    case 'thinking':
      return <ThinkingBlock text={msg.text} streaming={msg.streaming} createdAt={msg.createdAt} durationMs={msg.durationMs} />;

    case 'tool_call':
      return <ToolCallItem msg={msg} sessionId={sessionId} />;

    case 'plan':
      // 内联 To-dos 卡片（同一条消息随 plan.update 就地刷新状态）；
      // Composer 上方的 PlanWidget 仍作为常驻进度条。
      return <TodoCard entries={msg.entries} />;

    case 'permission':
      return <DecisionRecord msg={msg} />;

    case 'ask_user':
      return <QuestionRecord msg={msg} />;

    case 'error':
      return <ErrorCard msg={msg} sessionId={sessionId} />;

    case 'turn_end':
      return <TurnStats msg={msg} sessionId={sessionId} conclusionText={conclusionText ?? ''} turnCost={turnCost} turnMetrics={turnMetrics} />;

    case 'system': {
      // 引擎切换分割线：居中横线样式 —— 视觉连续的“原地换引擎”标记。
      if (msg.text.startsWith('⇄')) {
        const switchView = parseEngineSwitchDivider(msg);
        return (
          <div className="flex items-center gap-3 py-1 text-[11px] text-ink-faint">
            <span className="h-px flex-1 bg-line" />
            <div className="inline-flex items-center gap-1.5 shrink-0 max-w-full">
              <span>{switchView.title}</span>
              {switchView.detail && (
                <Tip
                  content={
                    <div className="max-w-sm whitespace-pre-line text-xs leading-relaxed text-ink p-1">
                      {switchView.detail}
                    </div>
                  }
                >
                  <span
                    role="button"
                    tabIndex={0}
                    className="inline-flex h-4 w-4 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink cursor-pointer"
                    aria-label="交接详情"
                  >
                    <Info size={12} />
                  </span>
                </Tip>
              )}
            </div>
            <span className="h-px flex-1 bg-line" />
          </div>
        );
      }
      // 安静的左对齐小字提示行（goal 完成公告等），不加高亮框不居中。
      // 结构化公告（notice.type='bgDone'）：按**当前语言**重渲染 —— 落盘 text 是
      // 合成那一刻的定型文案，语言切换后它会过期（手机端更是独立 locale，见
      // @shared/bgNotice）。无 notice 的老记录回退 text。
      return <div className="whitespace-pre-wrap text-[11.5px] leading-5 text-ink-faint">{systemNoticeText(msg)}</div>;
    }

    default:
      return null;
  }
}

/** React.memo + 引用比较：流式更新时只有尾部消息对象引用变化，其余
 *  MessageItem 直接跳过重渲染（热路径 P1，配合 foldMessage 尾替换）。 */
const MessageItemMemo = memo(
  MessageItem,
  (prev, next) =>
    prev.msg === next.msg &&
    prev.sessionId === next.sessionId &&
    prev.conclusionText === next.conclusionText &&
    prev.turnCost === next.turnCost &&
    prev.turnMetrics === next.turnMetrics,
);
export default MessageItemMemo;

// ------------------------------------------------------------- error retry

function useRetryCountdown(nextAt?: number): number {
  const [left, setLeft] = useState(() => (nextAt ? Math.max(0, Math.ceil((nextAt - Date.now()) / 1000)) : 0));
  useEffect(() => {
    if (!nextAt) return;
    const tick = (): void => setLeft(Math.max(0, Math.ceil((nextAt - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [nextAt]);
  return left;
}

function ErrorCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'error' }>; sessionId: string }): JSX.Element {
  const t = useT();
  const sendPromptTo = useChatStore((s) => s.sendPromptTo);
  const cancelTurnRetry = useChatStore((s) => s.cancelTurnRetry);
  const retry = msg.retry;
  const countdown = useRetryCountdown(retry?.nextAt);
  const attempt = retry?.attempt;
  const maxAttempts = retry?.maxAttempts ?? attempt ?? 0;
  const waiting = retry && !retry.exhausted && !retry.recovered && !retry.cancelled && retry.nextAt !== undefined && attempt !== undefined;
  const running = retry && !retry.exhausted && !retry.recovered && !retry.cancelled && retry.nextAt === undefined && attempt !== undefined;
  // 分层诊断信息（来源徽标 / 错误码 / HTTP 状态 / 脱敏原文）。旧消息与无诊断信息的
  // 错误没有 detail —— 此时卡面**完全维持旧观感**（只有 message + 重试行）。
  //
  // 展示判定走 `@shared/errorDetail.errorCardView`（契约 24 单一真源）：手机端
  // `ErrorBubble` 消费同一函数，两端对同一份 detail 必然得出相同结论。
  const view = errorCardView(msg.detail);
  const [rawOpen, setRawOpen] = useState(false);
  const { isCopied, copy } = useCopyFeedback();
  return (
    <div className="flex items-start gap-2 rounded-xl border border-err/30 bg-err/5 px-4 py-2.5 text-ui text-err">
      <CircleAlert size={15} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        {/* 长 JSON/URL 无空格串强制任意点断行，否则撑破卡片边框 */}
        <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{msg.message}</span>
        {view.hasMeta && (
          <div
            data-testid="error-meta"
            className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-faint"
          >
            {view.sourceKey && (
              <span className="rounded border border-line px-1.5 py-px leading-4">{t(view.sourceKey)}</span>
            )}
            {view.code && <span className="font-mono [overflow-wrap:anywhere]">{view.code}</span>}
            {view.status !== undefined && <span className="font-mono">HTTP {view.status}</span>}
          </div>
        )}
        {/* 原文入口：**有内容才给**（无 raw 时不渲染，杜绝「点了展开一片空白」）。 */}
        {view.rawText && (
          <>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-faint">
              <button
                type="button"
                onClick={() => setRawOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded border border-line px-1.5 py-px leading-4 transition hover:bg-bg-hover hover:text-ink"
              >
                <ChevronRight
                  size={11}
                  className={'transition-transform ' + (rawOpen ? 'rotate-90' : '')}
                />
                {rawOpen ? t('errRawHide') : t('errRawShow')}
              </button>
              {view.rawTruncated && <span>{t('errRawTruncated', { n: String(view.rawChars) })}</span>}
            </div>
            <Collapsible open={rawOpen}>
              <div className="mt-1.5">
                <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg bg-bg px-3 py-2 font-mono text-[12px] leading-5 text-ink-soft">
                  {view.rawText}
                </pre>
                <div className="mt-1 flex justify-end">
                  <Tip content={isCopied() ? t('copied') : t('errRawCopy')}>
                    <button
                      type="button"
                      onClick={() => void copy(view.rawText!)}
                      className="inline-flex items-center gap-1 rounded border border-line px-1.5 py-px text-[11px] leading-4 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      {isCopied() ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                    </button>
                  </Tip>
                </div>
              </div>
            </Collapsible>
          </>
        )}
        {retry?.exhausted ? (
          <div className="mt-2 flex items-center gap-3 text-[11px] text-ink-soft">
            <span>
              {t('errorRetryExhausted', { n: String(maxAttempts) })}
            </span>
            <button
              onClick={() => void sendPromptTo(sessionId, '继续').catch(() => undefined)}
              className="inline-flex items-center gap-1 rounded-full border border-err/30 px-2.5 py-1 text-err transition hover:bg-err/10"
            >
              <RotateCcw size={12} />
              {t('errorRetryCurrent')}
            </button>
          </div>
        ) : waiting ? (
          <div className="mt-2 flex items-center gap-3 text-[11px] text-ink-soft">
            <span>{t('errorRetryAttempt', { attempt: String(attempt), max: String(maxAttempts), seconds: String(countdown) })}</span>
            <button
              onClick={() => void cancelTurnRetry(sessionId)}
              className="rounded-full border border-line px-2.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('errorRetryCancel')}
            </button>
          </div>
        ) : running ? (
          <div className="mt-2 flex items-center gap-3 text-[11px] text-ink-soft">
            <span>{t('errorRetryRunning', { attempt: String(attempt), max: String(maxAttempts) })}</span>
            <button
              onClick={() => void cancelTurnRetry(sessionId)}
              className="rounded-md border border-line px-2 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('errorRetryCancel')}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ------------------------------------------------------------- sub-blocks

/** react-markdown v9 的 code 渲染分流：围栏块保持默认；
 *  行内代码若像文件路径 → 可点击文件 chip（codex 同款）。
 *  v9 没有 inline 参数，className 也不可靠（裸 ``` 围栏没有 language-
 *  前缀，单看 className 会把块级误判成行内、把整块路径换成 chip 后又被
 *  MdPre 吞掉），块级判定改由 MdPre 下发的 MdInPreContext 权威提供。 */
export function MdCode({
  className,
  children,
  sessionId,
}: {
  className?: string;
  children?: ReactNode;
  sessionId: string;
}): JSX.Element {
  const inPre = useContext(MdInPreContext);
  const raw = typeof children === 'string' ? children : null;
  if (!inPre && raw && looksLikeFilePath(raw))
    return <FileChip path={raw.trim()} sessionId={sessionId} className={className} />;
  return <code className={className}>{children}</code>;
}

/** 最终回复里的可点击文件 chip：与 MdLink 共用 linkActions 的修饰键分流，
 *  普通点击预览 / Alt 内置浏览器 / Ctrl 系统浏览器，结果保持一致。 */
function FileChip({
  path,
  sessionId,
  className,
}: {
  path: string;
  sessionId: string;
  className?: string;
}): JSX.Element {
  const t = useT();
  const base = path.split(/[\\/]/).pop() ?? path;
  const target = parseLocalFileHref(path);
  // 与聊天链接共用同一份三键说明（浏览器入口按类型裁剪，见 FileLinkTip）。
  const tip = target ? <FileLinkTip target={target} /> : `${path} — ${t('openFileInPanel')}`;
  return (
    <Tip content={tip}>
    <button
      type="button"
      onClick={(e) => {
        if (!target) {
          void requestFilePreviewWithFeedback(sessionId, path);
          return;
        }
        e.preventDefault();
        activateLocalFileLink(sessionId, target, {
          altKey: e.altKey,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          shiftKey: e.shiftKey,
        });
      }}
      className={
        'file-chip inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-bg-panel px-1.5 py-px align-baseline font-mono text-[0.9em] text-ink-soft transition hover:bg-bg-hover hover:text-ink ' +
        (className ?? '')
      }
    >
      {/* -translate-y-px 光学校正：items-center 几何居中后，mono 正文质量集中
          在 x 字高带（f/k/b/l 上升部拉高视心）、FileText 图标墨迹偏底部
          （三条横线+底边），实测观感下沉约 0.8px；上移 1px 后质量中心重合。 */}
      <span className="inline-flex shrink-0 -translate-y-px self-center">
        <FileTypeIcon name={base} size={12} />
      </span>
      {/* 文字不做纵向校正：align-baseline 下容器基线退化为图标（首 flex 项，
          无基线）的 border box 底边，15px/1.7 正文环境实测此锚定本身即居中
          （墨迹质心偏差 ≈+0.1px）；历史上加过 translate-y-px 下移 1px 是
          13px 测试页的失真结论，真实环境反而偏低 +1.1px——勿恢复。 */}
      <span className="truncate">{path}</span>
    </button>
    </Tip>
  );
}

// ------------------------------------------------------ user attachments

/** 与主进程 attachments.ts 的图片白名单一致：只有 provider 可内联的格式
 *  才走缩略图，其余（含 bmp 等）一律显示为文件 chip。 */
// ATTACHMENT_IMAGE_RE 已抽到 chipMarkers.ts（气泡渲染与复制打包共用同一白名单）。

/** data URL 按路径缓存：同一附件在历史/回滚预览间复用，避免重复读盘。 */
const attachmentDataUrlCache = new Map<string, string>();

/** 用户消息图片附件缩略图：点击灯箱放大；文件缺失时退化为文件 chip。 */
function AttachmentThumb({ path, onOpen, onLoaded, onFailed }: { path: string; onOpen: () => void; onLoaded: (path: string, src: string) => void; onFailed: (path: string) => void }): JSX.Element {
  const t = useT();
  const name = path.split(/[\\/]/).pop() ?? path;
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    const cached = attachmentDataUrlCache.get(path);
    if (cached) {
      setSrc(cached);
      onLoaded(path, cached);
      return;
    }
    void window.cyberslots
      .attachmentDataUrl(path)
      .then((data) => {
        if (!alive) return;
        if (data) {
          attachmentDataUrlCache.set(path, data);
          setSrc(data);
          onLoaded(path, data);
        } else {
          setFailed(true);
          onFailed(path);
        }
      })
      .catch(() => {
        if (!alive) return;
        setFailed(true);
        onFailed(path);
      });
    return () => {
      alive = false;
    };
  }, [path]);
  if (failed) return <AttachmentFileChip path={path} />;
  return (
    <Tip content={name}>
    <button
      type="button"
      onClick={() => { if (src) onOpen(); }}
      disabled={!src}
      className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-line bg-bg-panel transition hover:border-accent/50 disabled:cursor-default"
    >
      {src ? (
        <img src={src} alt={name} draggable={false} className="h-full w-full object-cover" />
      ) : (
        <BrandSpinner size={14} color="var(--accent)" />
      )}
    </button>
    </Tip>
  );
}

/** 非图片附件 chip：点击在文件管理器中定位，不丢原始路径上下文。 */
function AttachmentFileChip({ path }: { path: string }): JSX.Element {
  const t = useT();
  const name = path.split(/[\\/]/).pop() ?? path;
  return (
    <Tip content={`${path} — ${t('openInExplorer')}`}>
    <button
      type="button"
      onClick={() => void window.cyberslots.openIn('explorer', path)}
      className="inline-flex max-w-52 items-center gap-1.5 rounded-xl border border-line bg-bg-panel px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
    >
      <span className="inline-flex shrink-0 translate-y-px self-center"><FileTypeIcon name={name} size={12} /></span>
      <span className="truncate">{name}</span>
    </button>
    </Tip>
  );
}

/** 用户消息附件区：仅图片缩略图（点击灯箱预览）。文件引用已由
 *  UserBubble 内的 renderUserTextWithChips 行内渲染，不再独立显示。 */
function UserAttachments({ attachments, bottomMarginClass = '' }: { attachments: string[]; bottomMarginClass?: string }): JSX.Element | null {
  // 受控画廊索引（null = 关闭）+ 已就绪 data URL 表（缩略图异步读盘回填，未就绪槽位在灯箱内显占位）。
  const [zoom, setZoom] = useState<number | null>(null);
  const [srcs, setSrcs] = useState<Record<string, string>>({});
  // 冗余防护（同 ImageThumb）：桌面控制占用期禁用点击放大，防 agent 误触灯箱。
  const controlActive = useChatStore((s) => !!s.computer.ownerSessionId);
  const rememberSrc = useCallback((path: string, src: string): void => {
    setSrcs((prev) => (prev[path] === src ? prev : { ...prev, [path]: src }));
  }, []);
  // 读盘失败的附件（缩略图已退化为文件 chip）在灯箱里显「不可用」，并让箭头切换自动跳过。
  const [failedPaths, setFailedPaths] = useState<string[]>([]);
  const rememberFailed = useCallback((path: string): void => {
    setFailedPaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
  }, []);
  const images = attachments.filter((p) => ATTACHMENT_IMAGE_RE.test(p));
  if (!images.length) return null;
  return (
    <div className={`flex flex-wrap items-center gap-1.5${bottomMarginClass ? ` ${bottomMarginClass}` : ''}`}>
      {images.map((path, i) => (
        <AttachmentThumb
          key={path}
          path={path}
          onLoaded={rememberSrc}
          onFailed={rememberFailed}
          onOpen={() => { if (!controlActive) setZoom(i); }}
        />
      ))}
      <Lightbox
        srcs={images.map((p) => (failedPaths.includes(p) ? LIGHTBOX_FAILED : srcs[p] ?? null))}
        index={zoom}
        onIndexChange={setZoom}
        onClose={() => setZoom(null)}
      />
    </div>
  );
}

/** 把用户气泡正文里的 `name(path)` 标记解析为行内 chip（文件附件 → FileChip，
 *  选区引用 → 输入框同款 oc-sel-chip 胶囊）。标记切分逻辑在 chipMarkers.ts
 *  （splitChipMarkers），与「复制提问」打包共用一份规则，避免漂移。 */
function renderUserTextWithChips(
  text: string,
  attachments: string[] | undefined,
  selections: ChatSelection[] | undefined,
  sessionId: string,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
  onOpenSelection?: (sel: ChatSelection) => void,
): React.ReactNode {
  const parts = splitChipMarkers(text, attachments, selections, t);
  if (!parts) return text;

  return (
    <>
      {parts.map((seg, i) => {
        switch (seg.type) {
          case 'text':
            return <span key={`tx-${i}`}>{seg.text}</span>;
          case 'file':
            return <FileChip key={`fc-${seg.path}-${i}`} path={seg.path} sessionId={sessionId} />;
          case 'sel': {
            const matched = selections?.find((s) => s.id === seg.id) ??
              selections?.find((s) => {
                if (isTerminalSelection(s)) return s.fileName === seg.name && s.cwd === seg.path;
                if (isCodeSelection(s)) return s.fileName === seg.name && s.path === seg.path;
                return false;
              });
            const selObj: ChatSelection = matched ?? {
              id: seg.id,
              termId: '',
              cwd: seg.path,
              fileName: seg.name,
              text: '',
            };
            const isTerm = isTerminalSelection(selObj);
            const lineCount = selectionLineCount(selObj);
            const rangeText = isTerm ? t('selLineCount', { n: lineCount }) : seg.rangeLabel;
            const tipContent = (
              <div className="space-y-0.5">
                <div className="font-semibold text-ink">
                  {isTerm ? `${t('termSel')} · ${seg.name}` : seg.name}
                  <span className="ml-1.5 font-mono text-accent">{rangeText}</span>
                </div>
                <div className="max-w-xs truncate font-mono text-[11px] text-ink-faint">{seg.path}</div>
                <div className="pt-0.5 text-[11px] font-medium text-accent">{t('selClickToView')}</div>
              </div>
            );

            return (
              <Tip key={`sc-${seg.id}-${i}`} content={tipContent}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSelection?.(selObj);
                  }}
                  className="oc-file-chip oc-sel-chip cursor-pointer text-left transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98]"
                >
                  <span>{seg.name}</span>
                  <span className="oc-sel-range">{seg.rangeLabel}</span>
                </button>
              </Tip>
            );
          }
          case 'ann': {
            // 与 sel 段同款：点击打开批注详情（指令全文 / 元素截图 / 定位信息）。
            const matched = selections?.find((s) => s.id === seg.id);
            const annObj: ChatSelection = matched ?? {
              id: seg.id,
              kind: 'annotation',
              instruction: seg.name,
              url: seg.path,
            };
            const annTip = (
              <div className="space-y-0.5">
                <div className="font-semibold text-ink">{seg.name}</div>
                <div className="max-w-xs truncate font-mono text-[11px] text-ink-faint">{seg.path}</div>
                <div className="pt-0.5 text-[11px] font-medium text-accent">{t('selClickToView')}</div>
              </div>
            );
            return (
              <Tip key={`ac-${seg.id}-${i}`} content={annTip}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSelection?.(annObj);
                  }}
                  className="oc-file-chip oc-ann-chip cursor-pointer text-left transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98]"
                >
                  🔖 {seg.name}
                </button>
              </Tip>
            );
          }
        }
      })}
    </>
  );
}

/** 「复制提问」打包：正文 + 图片附件 + 魔法贴胶囊 → 应用内可还原的 HTML。
 *  导出供单测验证 HTML 契约（粘贴侧 ChipInput.onPaste 的对偶消费方）。
 *  结构约定：
 *  - 容器 <div data-cyberslots-copy>：图片 <img data-copy-img src=dataURL>
 *    排在文本前（与气泡「图片在上」的视觉顺序一致）；
 *  - 胶囊用与输入框复制同款 data-chip 白名单数据集（粘贴走既有还原通道）；
 *  - data-sels 携带选区快照 JSON：跨会话粘贴时回注册目标会话 store，
 *    还原出的选区胶囊可点可发送（快照本体随 HTML 走，不依赖源会话存活）。 */
export async function buildQuestionCopyHtml(
  text: string,
  attachments: string[] | undefined,
  selections: ChatSelection[] | undefined,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
): Promise<string> {
  const images = (attachments ?? []).filter((p) => ATTACHMENT_IMAGE_RE.test(p));
  const imgTags: string[] = [];
  for (const p of images) {
    // 取位图失败（附件在 attach 后被删、IPC 抖动）不该让整条复制流产：
    // 丢这一张内嵌图即可，胶囊 / 选区快照 / 正文的 HTML 表示照常产出。
    const dataUrl = await window.cyberslots.attachmentDataUrl(p).catch(() => null);
    if (dataUrl) imgTags.push(`<img data-copy-img="1" src="${dataUrl}" alt="">`);
  }
  const parts = splitChipMarkers(text, attachments, selections, t);
  let body: string;
  if (parts) {
    body = '';
    for (const seg of parts) {
      if (seg.type === 'text') {
        body += escapeHtml(seg.text);
      } else if (seg.type === 'file') {
        body += `<span data-chip="1" data-name="${escapeAttr(seg.name)}" data-path="${escapeAttr(seg.path)}">${escapeHtml(seg.name)}</span>`;
      } else if (seg.type === 'sel') {
        body += `<span data-chip="1" data-name="${escapeAttr(seg.name + seg.rangeLabel)}" data-path="${escapeAttr(seg.path)}" data-selid="${escapeAttr(seg.id)}"><span>${escapeHtml(seg.name)}</span><span class="oc-sel-range">${escapeHtml(seg.rangeLabel)}</span></span>`;
      } else {
        body += `<span data-chip="1" data-name="${escapeAttr(seg.name)}" data-path="${escapeAttr(seg.path)}" data-annid="${escapeAttr(seg.id)}">🔖 ${escapeHtml(seg.name)}</span>`;
      }
    }
  } else {
    body = escapeHtml(text);
  }
  const selsAttr = selections?.length ? ` data-sels="${escapeAttr(JSON.stringify(selections))}"` : '';
  return `<div data-cyberslots-copy="1"${selsAttr}>${imgTags.join('')}${body}</div>`;
}

/** 内置浏览器调试数据「魔法贴」：对话区只展示摘要卡，完整 raw 报告折叠在卡内。
 *  发给 agent 的上下文仍是 msg.text 全文，这里不影响引擎语义。 */
function WebDebugMagicCard({ msg }: { msg: Extract<UnifiedMessage, { kind: 'user' }> }): JSX.Element {
  const t = useT();
  const card: WebDebugCard = msg.webDebugCard!;
  const icon = card.kind === 'console'
    ? <TerminalSquare size={14} />
    : card.kind === 'network'
      ? <Globe size={14} />
      : card.kind === 'mixed'
        ? <Braces size={14} />
        : <Database size={14} />;
  const kindLabel = card.kind === 'console'
    ? t('dbgConsole')
    : card.kind === 'network'
      ? t('dbgNetwork')
      : card.kind === 'mixed'
        ? t('dbgMixed')
        : t('dbgStorage');
  return (
    <div className="rounded-2xl border border-line bg-bg-panel px-3 py-2.5 text-left shadow-sm">
      <div className="flex items-center gap-2 text-[12.5px] font-semibold text-ink">
        <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-line bg-bg-input text-ink-soft">{icon}</span>
        <span>{t('dbgMagicTitle', { kind: kindLabel, n: card.n })}</span>
      </div>
      <Tip content={card.url} side="bottom"><div className="mt-1.5 truncate font-mono text-[11px] text-ink-faint">{card.url}</div></Tip>
      {card.prompt && <div className="mt-1.5 text-[12px] leading-5 text-ink-soft">{card.prompt}</div>}
      {card.summary && card.summary.length > 0 && (
        <div className="mt-1.5 space-y-0.5 border-t border-line pt-1.5">
          {card.summary.map((line, i) => (
            <Tip key={i} content={line} side="bottom"><div className="truncate font-mono text-[11px] text-ink-soft">{line}</div></Tip>
          ))}
        </div>
      )}
      <details className="mt-1.5">
        <summary className="cursor-pointer select-none text-[11px] text-ink-faint transition hover:text-ink">
          {t('dbgRaw')}
        </summary>
        <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-bg p-2 font-mono text-[10.5px] leading-4 text-ink-soft">
          {msg.text}
        </pre>
      </details>
    </div>
  );
}

/** 浏览器批注魔法贴：从「发送到对话」进入输入框的批注引用，在对话区显示为摘要卡。
 *  整卡可点 → 打开 SelectionViewerModal 查看指令全文、元素截图与定位信息。 */
function AnnotationSelectionCard({ sel, hasBottomMargin = false, onOpen }: { sel: Extract<ChatSelection, { kind: 'annotation' }>; hasBottomMargin?: boolean; onOpen?: (sel: ChatSelection) => void }): JSX.Element {
  const t = useT();
  return (
    <div
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen ? () => onOpen(sel) : undefined}
      onKeyDown={onOpen ? (e) => { if (e.key === 'Enter') onOpen(sel); } : undefined}
      className={`${hasBottomMargin ? 'mb-2 ' : ''}flex items-start gap-2 rounded-2xl border border-line bg-bg-panel px-3 py-2.5 text-left shadow-sm${onOpen ? ' cursor-pointer transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.99]' : ''}`}
    >
      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-line bg-bg-input text-[13px] leading-none">🔖</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1 text-[12.5px] font-semibold leading-5 text-ink">
          <span className="shrink-0">{t('dbgAnnotation')}</span>
        </div>
        <div className="mt-0.5 text-[12px] leading-5 text-ink-soft">{sel.instruction}</div>
        {sel.selector && <Tip content={sel.selector} side="bottom"><div className="mt-0.5 truncate font-mono text-[11px] leading-4 text-ink-faint">{sel.selector}</div></Tip>}
        <Tip content={sel.url} side="bottom"><div className="mt-0.5 truncate font-mono text-[11px] leading-4 text-ink-faint">{sel.url}</div></Tip>
      </div>
    </div>
  );
}

/** 「回退到此处」入口的可点性判据 —— **单一真源**（AGENTS.md「可点元素的
 *  可点性与点击目标同源」）：判定与 `openUndo` 的守卫必须消费同一次求值结果，
 *  严禁在两处各写一遍（分叉会产生「看着能点却点不动 / 点了必然失败」）。
 *
 *  `turnId < 0` 拒用的依据：主进程权威消息库落库的用户消息**必然**会被
 *  `turn.started` 回填真实回合号（`@shared/messageFold` 的 turn.started 分支）；
 *  而渲染层本地构造的乐观气泡（`chatStore.sendPromptTo` / `setGoalTo` /
 *  `sendRaceResult`）恒为 `turnId: -1`。故「`turnId === -1` 且该会话当前无在途
 *  投递」= 这条消息**从未落库**（投递期中止/启动失败），库中找不到它，
 *  回退必然报「未找到该提问」—— 入口必须直接不可点，而不是让用户点了才失败。
 *
 *  `dispatching` 必须计入 busy：主进程来源的投递在途（cron/赛马/远程/回退重放）
 *  期间视图同样可能持有尚未落库的气泡（`chatStore` 的 busy 判据在 PlanCard 等
 *  处已含它，此处补齐，消除仓内判据分叉）。 */
export function canUndoMessage(opts: {
  readOnly?: boolean;
  archived: boolean;
  busy: boolean;
  undoing: boolean;
  sentAsGoal?: boolean;
  isRaceRole: boolean;
  turnId: number;
}): { enabled: boolean; reason?: 'readOnly' | 'archived' | 'busy' | 'undoing' | 'goal' | 'raceRole' | 'notPersisted' } {
  if (opts.readOnly) return { enabled: false, reason: 'readOnly' };
  if (opts.archived) return { enabled: false, reason: 'archived' };
  if (opts.undoing) return { enabled: false, reason: 'undoing' };
  if (opts.busy) return { enabled: false, reason: 'busy' };
  if (opts.sentAsGoal) return { enabled: false, reason: 'goal' };
  if (opts.isRaceRole) return { enabled: false, reason: 'raceRole' };
  // 未落库的本地气泡：库中必无此 id，回退必失败（见上方注释）。
  if (opts.turnId < 0) return { enabled: false, reason: 'notPersisted' };
  return { enabled: true };
}

/** 用户提问气泡 + hover 回退入口（Claude Code 的 Undo changes up to
 *  this point 同款）：确认弹窗列出将被一并撤销的文件变更；确认后
 *  还原文件、截断消息，并把提问回填输入框。另附 hover 复制提问按钮。 */
export function UserBubble({ msg, sessionId, readOnly }: { msg: Extract<UnifiedMessage, { kind: 'user' }>; sessionId: string; readOnly?: boolean }): JSX.Element {
  const t = useT();
  const status = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  const archived = useChatStore((s) => !!s.sessions.find((m) => m.id === sessionId)?.archived);
  const sending = useChatStore((s) => !!s.sending[sessionId]);
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  const undoing = useChatStore((s) => !!s.undoing[sessionId]);
  const [undoOpen, setUndoOpen] = useState(false);
  useEffect(() => {
    // 归档后立即收起已打开的回退确认框（双保险；入口本身已隐藏）。
    if (archived) setUndoOpen(false);
  }, [archived]);
  // 复制反馈统一走 useCopyFeedback（成功才变对勾、定时器随卸载清理）。
  const { isCopied, copyRich } = useCopyFeedback();
  // 超长提问折叠（codex 同款）：默认限高约 10 行，确实溢出才显展开/收起。
  // 三态：unknown = 尚未实测（按「会溢出」限高渲染，且不显展开钮）。初值必须就是
  // 限高态：若先按全文撑开、等 effect 再收口，这条长提问被前插进 DOM 的那一帧会先
  // 排成全文高度（动辄上千 px），下一帧才回缩 —— 离底时这一缩会把 scrollTop 顶过
  // 新的 maxScroll，被钳到会话末尾（手机端实拍复现，见探针 probes/_mobile-scroll）。
  const [viewingSel, setViewingSel] = useState<ChatSelection | null>(null);
  const [textExpanded, setTextExpanded] = useState(false);
  const [textFit, setTextFit] = useState<'unknown' | 'overflow' | 'fit'>('unknown');
  const textRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    // 实测仍在 layout 期完成（paint 前）：长文首帧即终态；短文切到 fit 只是解除一个
    // 本来就未生效的 maxHeight，零高度变化。
    if (el) setTextFit(el.scrollHeight > USER_TEXT_CLAMP_PX + 2 ? 'overflow' : 'fit');
  }, [msg.text]);
  const overflowing = textFit === 'overflow';
  const clamped = textFit !== 'fit';
  // 限高总高恒定：已实测溢出时正文让出按钮那一行（正文 229 + 按钮 26 = 未实测时的 255），
  // 状态切换只改气泡内部排版、不改列表高度 —— 提交之后不产生高度变化（前插整段历史时
  // 逐条累积会成为可见位移，手机端探针复现过同一现场）。
  const clampPx = overflowing ? USER_TEXT_CLAMP_PX - USER_TEXT_CLAMP_BTN_PX : USER_TEXT_CLAMP_PX;
  // undefined = 预览加载中；null = 无快照；{files: []} = 无文件变更。
  const [preview, setPreview] = useState<UndoPreview | null | undefined>(undefined);
  // 赛马角色会话：提问由编排器发出，回退会截断角色历史/还原文件，
  // 直接打断赛马状态机 —— 不提供「回退到此处」（泳道与主视图打开都隐藏）。
  const isRaceRole = useRaceStore((s) =>
    Object.values(s.races).some((g) => Object.values(g.sessions).includes(sessionId)),
  );
  // 忙碌判据含主进程来源的投递在途（dispatching）：见 canUndoMessage 注释。
  const busy = status === 'running' || status === 'awaiting' || sending || dispatching;
  // steer 注入前主进程已拍快照（changeTracker markPrompt），可完整回退；
  // Goal 提交没有快照与回合边界，仍不提供回退。已归档会话为只读，不提供回退。
  // 判据单一真源 = canUndoMessage（可点性与点击目标同源，见其注释）。
  const undoGate = canUndoMessage({
    readOnly,
    archived,
    busy,
    undoing,
    sentAsGoal: msg.sentAsGoal,
    isRaceRole,
    turnId: msg.turnId,
  });
  const canUndo = undoGate.enabled;

  const openUndo = (): void => {
    // 与 canUndo 同源：直接消费同一次求值结果，绝不重写判据（防分叉）。
    if (!undoGate.enabled) return;
    setPreview(undefined);
    setUndoOpen(true);
    void window.cyberslots.sessionUndoPreview(sessionId, msg.id).then(setPreview).catch(() => setPreview(null));
  };

  const copyQuestion = (): void => {
    const images = (msg.attachments ?? []).filter((p) => ATTACHMENT_IMAGE_RE.test(p));
    if (!msg.text && !images.length) return;
    void (async () => {
      // 剪贴板一次写入多表示：text/plain = 序列化正文（外部应用兼容）；
      // text/html = 应用内可还原容器（图片内嵌 + 胶囊 + 选区快照）；
      // 单图时再附原生位图表示，外部应用（微信/Word 等）可直接粘出图片。
      // 富路径失败由 copyRich 内部退回纯文本。
      const html = await buildQuestionCopyHtml(msg.text, msg.attachments, msg.selections, t);
      // 取位图失败（附件在 attach 后被删、IPC 抖动）不该拖垮整条复制：
      // 兜住它，让 text/plain + text/html 照常写进去。
      const imageDataUrl =
        images.length === 1
          ? ((await window.cyberslots.attachmentDataUrl(images[0]!).catch(() => null)) ?? undefined)
          : undefined;
      await copyRich({ text: msg.text, html, imageDataUrl: imageDataUrl || undefined });
    })().catch(() => {
      // 最后一道网：前置步骤（如上一步的 buildQuestionCopyHtml）抛了也不能静默 ——
      // 退回纯文本复制并照常给反馈（旧实现的 .catch 覆盖到这里）。
      void copyRich({ text: msg.text });
    });
  };
  // readOnly（子代理任务书合成气泡 `st-prompt`）：不走 copyQuestion —— 合成消息无附件，
  // 也不必构建富文本 / 选区 HTML，纯文本写入即可（仍共用同一个 useCopyFeedback 反馈）。
  const onCopyClick = readOnly ? (): void => void copyRich({ text: msg.text }) : copyQuestion;
  // 提问气泡排版与边距策略：走 @shared/userBubbleLayout 单一真源纯函数，
  // 包含实体块统一采用 p-2.5 四向等宽环带，纯文本采用 px-3 py-2.5，彻底消除原 px-4 导致的 16px 偏心失衡。
  const annSelections = (msg.selections ?? []).filter(isAnnotationSelection);
  const layout = resolveUserBubbleLayout({
    text: msg.text,
    attachments: msg.attachments,
    webDebugCard: msg.webDebugCard,
    hasAnnotationCards: annSelections.length > 0,
  });
  const hasFollowingContent = !!msg.webDebugCard || (!msg.webDebugCard && !!msg.text.trim());
  const bubblePaddingClass = layout.bubblePaddingClass;

  return (
    <div className="group/user flex flex-col items-end">
      <div className="max-w-[80%]">
        {/* bg-hover 而非 bg-active：气泡文字与底色对比高一档；探针证实二者同为
            LCD 渲染路径，用户实拍「气泡提问不清晰」是对比度问题而非文字栅格化模糊。 */}
        <div className={`whitespace-pre-wrap rounded-sheet bg-bg-hover ${bubblePaddingClass} text-body [overflow-wrap:anywhere]`}>
          {/* 图片附件 — 与输入框保持一致：图片在文本上方 */}
          {msg.attachments && msg.attachments.length > 0 && (
            <UserAttachments attachments={msg.attachments} bottomMarginClass={layout.imageMarginBottomClass} />
          )}
          {/* 浏览器批注魔法贴：从批注卡「发送到对话」进入输入框的引用 */}
          {annSelections.map((sel, idx) => (
            <AnnotationSelectionCard
              key={sel.id}
              sel={sel as Extract<ChatSelection, { kind: 'annotation' }>}
              hasBottomMargin={idx < annSelections.length - 1 || hasFollowingContent}
              onOpen={setViewingSel}
            />
          ))}
          {/* 调试数据魔法贴：摘要卡 + 折叠原文；普通提问仍走原正文渲染 */}
          {msg.webDebugCard && <WebDebugMagicCard msg={msg} />}
          {/* 正文：未展开时限高 + 底部渐隐遮罩（风格对齐 PlanDocCard 预览） */}
          {!msg.webDebugCard && (
            <>
          <div className="relative">
            <div
              ref={textRef}
              className="overflow-hidden"
              style={textExpanded || !clamped ? undefined : { maxHeight: clampPx }}
            >
              {renderUserTextWithChips(msg.text, msg.attachments, msg.selections, sessionId, t, setViewingSel)}
            </div>
            {overflowing && !textExpanded && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-bg-hover to-transparent" />
            )}
          </div>
          {overflowing && (
            <button
              onClick={() => setTextExpanded((v) => !v)}
              className="mt-1 flex h-[22px] items-center gap-1 rounded-md text-[11.5px] text-ink-faint transition hover:text-ink"
            >
              {textExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              {textExpanded ? t('collapse') : t('expand')}
            </button>
          )}
            </>
          )}
        </div>
        {msg.sentAsGoal && (
          <div className="mt-1 flex items-center justify-end gap-1 pr-1 text-[11px] text-ink-faint">
            <Target size={10} />
            {t('sentAsGoal')}
          </div>
        )}
      </div>
      {/* 操作行常驻占位在气泡下方（hover 才显现，避免悬浮时布局跳动）：
          纯图标 + title 悬浮提示 — 复制提问 / 回退到此处。 */}
      <div className="mt-0.5 flex items-center gap-0.5 opacity-0 transition group-hover/user:opacity-100">
        <Tip content={isCopied() ? t('copied') : t('copyQuestion')}>
        <button
          onClick={onCopyClick}
          className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {isCopied() ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
        </button>
        </Tip>
        {canUndo && (
          <Tip content={t('undoToHere')}>
          <button
            onClick={openUndo}
            className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <RotateCcw size={12} />
          </button>
          </Tip>
        )}
      </div>
      {undoOpen && !readOnly && (
        <UndoConfirmDialog
          preview={preview}
          onConfirm={() => useChatStore.getState().undoToMessage(sessionId, msg.id)}
          onClose={() => setUndoOpen(false)}
        />
      )}
      <SelectionViewerModal
        open={!!viewingSel}
        onClose={() => setViewingSel(null)}
        selections={viewingSel ? [viewingSel] : null}
      />
    </div>
  );
}

/** 用户气泡折叠阈值：text-body 15px × 1.7 行高 × 约 10 行。 */
const USER_TEXT_CLAMP_PX = 255;
/** 展开/收起钮行占位（mt-1 4px + 按钮 h-[22px]）：限高态把它算进总高，
 *  使「未实测 → 实测溢出」的状态切换对消息列表高度零影响。
 *  前提：root 字号 16px（Tailwind 默认，本仓库未覆写）→ `mt-1` = 4px。 */
const USER_TEXT_CLAMP_BTN_PX = 26;

/** 回合结束统计行（取代分隔线）：↑上行（缓存比例） · ↓下行 · tts · 用时 · 费用。
 *  复制按钮是纯图标，在统计行行首常驻显示。
 *  字符数估算（approx，kimi ACP 降级）不展示 token 数，只留用时。 */
function TurnStats({
  msg,
  sessionId,
  conclusionText,
  turnCost,
  turnMetrics,
}: {
  msg: Extract<UnifiedMessage, { kind: 'turn_end' }>;
  sessionId: string;
  conclusionText: string;
  /** 该统计行的估算费用（主进程按当前费率表计算；未匹配时缺省）。 */
  turnCost?: TurnUsageCost;
  /** 单回合过程指标（API 调用 / LLM 时间 / 工具调用与耗时；缺省 = 不渲染新 4 行）。 */
  turnMetrics?: TurnMetrics;
}): JSX.Element | null {
  const t = useT();
  const engine = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine);
  const sessionModelId = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.modelId);
  const sessionModels = useChatStore((s) => s.ui[sessionId]?.models);
  const sessionEffort = useChatStore((s) => s.efforts[sessionId]);
  const codexCatalog = useChatStore((s) => s.codexCatalog);
  const codexDefaultEffort = useChatStore((s) => s.codexDefaultEffort);
  const opencodeCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const ompThinking = useChatStore((s) => s.ui[sessionId]?.thinking);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  // 两个独立反馈态（正文 / 结论）用 key 区分，不再各声明一个 useState。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const [infoOpen, setInfoOpen] = useState(false);
  const u = msg.usage;
  // omp/antigravity 透传 API 原始语义：inputTokens 不含缓存命中，
  // cachedInputTokens 单列。回合统计行也必须走 usageSummary 的归一
  // 口径（cached > rawInput 时 input = rawInput + cached），否则会出现
  // 缓存率 >100%（例：cached 88320 / rawInput 8669 = 1018.8%）。
  const normalized = u ? normalizeTurnUsage(u) : undefined;
  const parts: string[] = [];
  // kimi 仅 ACP 降级会话隐藏 token 数（字符估算带 approx 标）；KAP 通道
  // 有 turn.step.completed 真实 usage，照常展示。
  const showTokens = engine !== 'kimi' || !u?.approx;

  if (showTokens && normalized && normalized.input > 0) {
    const cachePct =
      normalized.cached > 0
        ? ` (${((normalized.cached / normalized.input) * 100).toFixed(1)}%)`
        : '';
    parts.push(`↑ ${fmtTokens(normalized.input)}${cachePct}`);
  } else if (showTokens && u?.contextUsed != null && u.contextUsed > 0) {
    parts.push(`↑ ${fmtTokens(u.contextUsed)}`);
  }
  // 估算值（approx，kimi ACP 不推真实 usage）不展示 token 数——只留用时。
  if (showTokens && !u?.approx) {
    if (u?.outputTokens != null && u.outputTokens > 0) parts.push(`↓ ${fmtTokens(u.outputTokens)}`);
    // t/s 只按 LLM 实际输出流耗时算（首 token → 末 token，多段求和；
    // 不含首 token 等待 / 网络与接口调用 / 工具执行与审批等待）。
    // 旧消息没有 outputDurationMs 时退回 apiDurationMs / 回合墙钟。
    const rateMs = msg.outputDurationMs ?? msg.apiDurationMs ?? msg.durationMs;
    if (u?.outputTokens && rateMs && rateMs > 500) {
      parts.push(`${(u.outputTokens / (rateMs / 1000)).toFixed(1)} t/s`);
    }
  }
  if (msg.durationMs) parts.push(fmtDuration(msg.durationMs));
  if (turnCost && turnCost.cost > 0) parts.push(fmtCostNative(turnCost.cost, turnCost.currency));
  if (isUserStoppedTurn(msg.stopReason)) parts.unshift(t('msgStopped'));
  // 行内统计为空但仍有单回合指标时照常渲染：ⓘ 信息卡是这些指标的唯一入口，
  // 早退会让「无 token / 无用时 / 无费用」的回合（如 kimi ACP 近似行）看不到 tip。
  if (parts.length === 0 && !turnMetrics) return null;
  // 统计行 tooltip：↑ 段两种口径易误读（累计上行+缓存命中率 vs 上下文占用），
  // 悬浮说明消除歧义（2026-08-13 用户实测把缓存率当成上下文占用百分比）。
  const statsTitle = !showTokens
    ? undefined
    : normalized != null && normalized.input > 0
      ? t('turnStatsHintTokens')
      : u?.contextUsed != null && u.contextUsed > 0
        ? t('turnStatsHintCtx')
        : undefined;

  // 回合快照优先（turn_end 创建时盖章），旧消息回退会话当前引擎/模型/思考深度。
  const infoEngine = msg.engine ?? engine;
  const infoModelId = msg.modelId ?? sessionModelId ?? '';
  const infoModel = modelDisplayLabel(infoEngine, infoModelId, {
    codexCatalog,
    ompCatalog,
    dshCatalog,
    kimiCatalog: sessionModels?.catalog,
    kimiModels,
    claudeLabels,
    lang,
  });
  // 思考深度回退：按会话当前状态重算生效档（与 EffortPicker/sendPromptTo 同一解析）。
  const currentEffort = resolveEffectiveEffort({
    engine: infoEngine,
    override: sessionEffort,
    activeModel: sessionModels?.current || sessionModels?.available[0] || infoModelId || '',
    kimiModels,
    kimiCatalog: sessionModels?.catalog,
    codexCatalog,
    codexDefaultEffort,
    opencodeCatalog,
    ompCatalog,
    dshCatalog,
    ompThinking,
  });
  // explicit=false（opencode 未显选且目录无默认档）→ 不展示具体档，与发送侧一致。
  const infoEffort = msg.effort ?? (currentEffort?.explicit ? currentEffort.value : undefined);

  const copyAnswer = (): void => {
    const msgs = useChatStore.getState().ui[sessionId]?.messages ?? [];
    const text = msgs
      .filter((m) => m.kind === 'text' && m.turnId === msg.turnId)
      .map((m) => (m as Extract<UnifiedMessage, { kind: 'text' }>).text)
      .join('\n\n');
    if (!text) return;
    void copyText(text, 'answer');
  };

  const copyConclusion = (): void => {
    if (!conclusionText) return;
    void copyText(conclusionText, 'conclusion');
  };

  return (
    <div
      className="group/stats -my-1 flex items-center gap-1.5 font-mono text-[11px] leading-none tabular-nums text-ink-faint"
    >
      {/* 只复制最终结论 — 行首常驻图标（有结论时显示），与统计文字同一中线 */}
      {conclusionText && (
        <Tip content={isCopied('conclusion') ? t('copied') : t('copyConclusion')}>
        <button
          onClick={copyConclusion}
          className="flex items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
        >
          {isCopied('conclusion') ? <Check size={10} className="text-ok" /> : <ClipboardCheck size={10} />}
        </button>
        </Tip>
      )}
      {/* 复制本回合完整回答 — 行首常驻图标，与统计文字同一中线 */}
      <Tip content={isCopied('answer') ? t('copied') : t('copyAnswer')}>
      <button
        onClick={copyAnswer}
        className="flex items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
      >
        {isCopied('answer') ? <Check size={10} className="text-ok" /> : <Copy size={10} />}
      </button>
      </Tip>
      {/* 回答信息 — 复制图标右侧，鼠标悬浮弹出小卡：完成时间 / 引擎 / 模型 / 思考深度 */}
      <span
        className="relative flex items-center"
        onMouseEnter={() => setInfoOpen(true)}
        onMouseLeave={() => setInfoOpen(false)}
      >
        <button
          type="button"
          aria-label={t('answerInfo')}
          onFocus={() => setInfoOpen(true)}
          onBlur={() => setInfoOpen(false)}
          className="flex items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
        >
          <Info size={10} />
        </button>
        {infoOpen && (
          <div className="pointer-events-none absolute bottom-5 left-0 z-20 whitespace-nowrap rounded-xl border border-line bg-bg-input px-3 py-2 font-sans text-[12px] leading-5 shadow-lg">
            <div className="grid grid-cols-[auto_1fr] gap-x-3">
              <span className="text-ink-faint">{t('completedAt')}</span>
              <span className="tabular-nums text-ink-soft">{new Date(msg.createdAt).toLocaleString()}</span>
              {infoEngine && (
                <>
                  <span className="text-ink-faint">{t('engine')}</span>
                  <span className="text-ink-soft">{ENGINE_LABELS[infoEngine]}</span>
                </>
              )}
              {infoModel && (
                <>
                  <span className="text-ink-faint">{t('model')}</span>
                  <span className="text-ink-soft">{infoModel}</span>
                </>
              )}
              {infoEffort && (
                <>
                  <span className="text-ink-faint">{t('effort')}</span>
                  <span className="text-ink-soft">{effortLabel(infoEffort)}</span>
                </>
              )}
              {turnMetrics && (
                <>
                  <span className="text-ink-faint">{t('turnInfoApiCalls')}</span>
                  <span className="tabular-nums text-ink-soft">
                    {(turnMetrics.estimatedCalls ? '≈ ' : '') + fmtInt(turnMetrics.calls)}
                  </span>
                  <span className="text-ink-faint">{t('turnInfoLlmTime')}</span>
                  <span className="tabular-nums text-ink-soft">
                    {turnMetrics.llmMs != null ? fmtDurationShort(turnMetrics.llmMs) : '—'}
                  </span>
                  <span className="text-ink-faint">{t('turnInfoToolCalls')}</span>
                  <span className="tabular-nums text-ink-soft">{fmtInt(turnMetrics.toolCalls)}</span>
                  <span className="text-ink-faint">{t('turnInfoToolTime')}</span>
                  <span className="tabular-nums text-ink-soft">
                    {turnMetrics.toolMs != null ? fmtDurationShort(turnMetrics.toolMs) : '—'}
                  </span>
                </>
              )}
            </div>
          </div>
        )}
      </span>
      <Tip content={statsTitle} side="bottom" nowrap disabled={!statsTitle}>
      <span className="flex items-center gap-1.5">
        {parts.map((p, i) => (
          <span key={i} className="flex items-center gap-1.5">
            {i > 0 && <span className="text-ink-faint/40">·</span>}
            {p}
          </span>
        ))}
      </span>
      </Tip>
    </div>
  );
}

/** Plan 模式产出的计划文档 — codex 桌面版同款交互：卡片内直接渲染 md
 *  预览（限高+底部渐隐），点击卡片在右侧打开完整预览；预览中卡片收起
 *  成单行小条，点收缩图标关闭预览恢复卡片。 */
function PlanDocCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'text' }>; sessionId: string }): JSX.Element {
  const t = useT();
  const setPlanPreview = useChatStore((s) => s.setPlanPreview);
  const previewing = useChatStore((s) => s.planPreview[sessionId] === msg.id);
  const setPlanMode = useChatStore((s) => s.setPlanMode);
  // 会话在途（含在途发送与主进程投递期）时禁用「按此计划实施」，防止重复点击反复投喂同一 prompt。
  // 例外：opencode plan_exit 挂起导致的 awaiting —— 本按钮正是该状态唯一的解铃途径
  // （plan_exit 不出普通审批卡，靠它答 Yes 才能进 build），若因 awaiting 禁用会永久
  // 死锁（按钮永远悬浮「执行中」）。判据：awaiting 且没有任何未答 permission/ask_user
  // 卡时放行；running / 在途投递 / 仍有别的待答卡时保持禁用。
  const busy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    if (st === 'awaiting') {
      return (s.ui[sessionId]?.messages ?? []).some(
        (m) => (m.kind === 'permission' || m.kind === 'ask_user') && !m.answeredOptionId,
      );
    }
    return st === 'running' || !!s.sending[sessionId] || !!s.dispatching[sessionId];
  });
  // 赛马角色会话：实施走赛马自己的「定稿→Builder」链路，隐藏旁路
  // 「按此计划实施」按钮；赛马视图无右侧预览面板，点卡改开弹窗预览。
  const isRaceRole = useRaceStore((s) =>
    Object.values(s.races).some((g) => Object.values(g.sessions).includes(sessionId)),
  );
  const [modalOpen, setModalOpen] = useState(false);
  const { isCopied, copy: copyText } = useCopyFeedback();

  const title = extractPlanTitle(msg.text) ?? t('planCardTitle');
  // 计划正文的游离围栏归一已收敛进唯一渲染壳 MdRender（见下方两个站点），
  // 调用方不再自行 repair —— 判据唯一真源是 @shared/mdFence。

  const copy = (): void => {
    // 复制**必须是模型原话**：归一只作用于渲染输入，绝不进复制通道。
    void copyText(msg.text);
  };

  const implement = (): void => {
    // 一次性按钮：先落标记（按钮随即隐藏并随消息持久化），再触发实施。
    useChatStore.getState().markPlanImplemented(sessionId, msg.id);
    if (msg.planExitRequestId) {
      // opencode plan_exit 原生通道：answer Yes → opencode 内部切 build agent + 注入实施 prompt。
      void useChatStore.getState().answerPermissionTo(sessionId, msg.planExitRequestId, 'Yes');
    } else {
      // 旧路径（codex 等正文流提升的 planDoc）：手动退 plan + 发实施指令。
      void setPlanMode(false);
      setTimeout(() => void useChatStore.getState().sendPromptTo(sessionId, t('planImplementPrompt')), 300);
    }
  };

  // 「按此计划实施」按钮本体：完整卡片态放进卡片内部底部；预览收起态（单行小条）放进小条内。
  // 描边胶囊低调样式（对齐 PermissionSheet 次级按钮），不用明黄 accent 实心；planImplemented 后永久隐藏。
  const implementButton = !msg.streaming && !isRaceRole && !msg.planImplemented && (
    <Tip content={t('running')} disabled={!busy}>
    <button
      onClick={implement}
      disabled={busy}
      className="inline-flex items-center gap-1.5 rounded-full border border-line px-3.5 py-1 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
    >
      <Play size={12} />
      {t('planImplement')}
    </button>
    </Tip>
  );

  // 预览中 → 收起成单行小条（图二），右侧收缩图标关闭预览。
  // 赛马角色会话无右侧预览面板，不走收条态 —— 始终限高展开，预览用弹窗。
  if (previewing && !msg.streaming && !isRaceRole) {
    return (
      <div>
        <div className="flex items-center gap-2.5 rounded-2xl border border-line bg-bg-panel px-3.5 py-2 shadow-sm">
          <Lightbulb size={14} className="shrink-0 text-ink-faint" />
          <span className="min-w-0 flex-1 truncate text-ui text-ink-soft">Plan</span>
          {implementButton}
          <Tip content={t('planCollapse')}>
          <button
            onClick={() => {
              // 收起预览同时让右侧 dock 跟随收起：本次预览的 panel 是自动
              // 弹出的，若它正停在「计划预览」tab 就让整个 dock 一起合拢，
              // 避免收起卡片后右侧仍残留一个空转的预览面板。
              const rp = useChatStore.getState().rightPanels[sessionId];
              setPlanPreview(sessionId, undefined);
              if (rp?.activeTab === 'plan') useChatStore.getState().setRightPanel(sessionId, { open: false });
            }}
            className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <Minimize2 size={13} />
          </button>
          </Tip>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div
        onClick={() => !msg.streaming && (isRaceRole ? setModalOpen(true) : setPlanPreview(sessionId, msg.id))}
        className={`overflow-hidden rounded-[22px] border border-line/70 bg-bg-panel shadow-sm transition ${msg.streaming ? '' : 'cursor-pointer hover:shadow-md'
          }`}
      >
        {/* 头部：💡 Plan + 右上角操作图标 */}
        <div className="flex items-center gap-2 px-4 pt-3">
          {msg.streaming ? (
            <BrandSpinner size={14} className="shrink-0 text-accent" />
          ) : (
            <Lightbulb size={14} className="shrink-0 text-ink-faint" />
          )}
          <span className="min-w-0 flex-1 truncate text-ui text-ink-faint">
            {msg.streaming ? t('planCardStreaming') : 'Plan'}
          </span>
          {!msg.streaming && (
            <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
              <Tip content={t('planDownload')}>
              <button
                onClick={() => downloadMarkdown(title, msg.text)}
                className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Download size={13} />
              </button>
              </Tip>
              <Tip content={isCopied() ? t('copied') : t('planCopy')}>
              <button
                onClick={copy}
                className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                {isCopied() ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
              </button>
              </Tip>
              <Tip content={t('planOpen')}>
              <button
                onClick={() => (isRaceRole ? setModalOpen(true) : setPlanPreview(sessionId, msg.id))}
                className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Maximize2 size={13} />
              </button>
              </Tip>
            </div>
          )}
        </div>
        {/* md 内容预览 — 限高截断 + 底部渐隐 */}
        <div className="relative max-h-64 overflow-hidden px-4 pb-3 pt-1">
          <MdRender
            text={msg.text}
            streaming={msg.streaming === true}
            className="md-body max-w-none"
            sessionId={sessionId}
            messageId={msg.id}
            a={(props) => <MdLink {...props} sessionId={sessionId} />}
          />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-bg-panel to-transparent" />
        </div>
        {/* 卡片内底部：按此计划实施（点击不触发卡片展开预览） */}
        {implementButton && (
          <div className="border-t border-line px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-end">{implementButton}</div>
          </div>
        )}
      </div>

      {/* 赛马角色会话的弹窗预览（无右侧面板可用）：完整 md + 下载 */}
      {modalOpen && (
        <ColumnOverlay z="z-50" className="flex items-center justify-center bg-transparent overlay-fade-in" onClick={() => setModalOpen(false)}>
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex h-[82vh] w-[780px] max-w-full flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl modal-scale-in"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="flex min-w-0 items-center gap-2 text-sm font-semibold">
                <Lightbulb size={15} className="shrink-0 text-ink-faint" />
                <span className="truncate">{title}</span>
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Tip content={t('planDownload')}>
                <button
                  onClick={() => downloadMarkdown(title, msg.text)}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <Download size={14} />
                </button>
                </Tip>
                <button
                  onClick={() => setModalOpen(false)}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <MdRender
                text={msg.text}
                streaming={msg.streaming === true}
                className="md-body max-w-none pr-1 text-[13px]"
                sessionId={sessionId}
                messageId={msg.id}
                a={(props) => <MdLink {...props} sessionId={sessionId} />}
              />
            </div>
          </div>
        </ColumnOverlay>
      )}
    </div>
  );
}

/* 时长/秒值显示统一走 @shared/format 唯一实现（见文件顶部 import 别名）：
 *  - 本文件历史 fmtDuration 语义（<60s 走 `12.3s`，否则 `3m 12s`）＝ shared 的 fmtElapsed，
 *    故按该名引入并保留本地别名，用户可见文案逐字节不变（shared 的 fmtDuration 是
 *    `500ms`/`12.3s` 另一款面板表款，不是本处替换项）；
 *  - fmtK → fmtTokens（带 M 档单实现，≥1e5 精度 / ≥1e6 单位变化属计划内统一）。
 *  无兼容出口：MessageList 等消费方直接 import @shared/format。 */

/** 可折叠容器 — 高度用 grid-rows 0fr↔1fr 过渡（无需测量内容高度），
 *  避免完成态自动收起时整块内容一帧内消失导致页面跳变；配合滚动区
 *  的 ResizeObserver 贴底，收起表现为平滑合拢。时长读 --motion-pane，
 *  动效包换肤时 CSS 与 JS 卸载计时器同拍。 */
export function Collapsible({ open, children }: { open: boolean; children: ReactNode }): JSX.Element | null {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const ms = resolveMotionMs(MOTION_PANE, 200);
    const id = setTimeout(() => setMounted(false), ms + 40);
    return () => clearTimeout(id);
  }, [open]);
  if (!open && !mounted) return null;
  return (
    <div
      className="grid transition-[grid-template-rows] ease-out"
      style={{ gridTemplateRows: open && mounted ? '1fr' : '0fr', transitionDuration: 'var(--motion-pane)' }}
    >
      <div className="min-h-0 overflow-hidden">{mounted ? children : null}</div>
    </div>
  );
}

/** 单行左侧对齐图标插槽（14px 定宽定高 + 居中对齐，让 13px 图标、12px/14px spinner 与 3px 竖刻度在同一垂线上中心对齐）。 */
export function RowIconSlot({
  children,
  className = '',
  style,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}): JSX.Element {
  return (
    <span className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center ${className}`} style={style}>
      {children}
    </span>
  );
}

/** 思考块 — 无边框。流式中：图标 + `activity-text` 双层流光 "Thinking"，正文默认展开限高
 *  5 行自动滚底（无滚动条，向上卷入顶部时文字渐隐柔化、无块状阴影）；结束后自动折叠成 "Thought for Ns"，点击展开全文。
 *  也作为 Explore 组内的 Thought 明细行复用（MessageList）。 */
export function ThinkingBlock({
  text,
  streaming,
  createdAt,
  durationMs,
  expanded,
  onExpandedChange,
}: {
  text: string;
  streaming: boolean;
  createdAt: number;
  durationMs?: number;
  /** 受控展开态（ToolSummary 用）：由父级跨 active 边界持有，避免子树卸载丢用户选择。 */
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
}): JSX.Element {
  const controlled = expanded !== undefined;
  // 用户点击覆盖默认态；流式结束时复位 null → 自动折叠。
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  useEffect(() => {
    if (!streaming && !controlled) setUserOpen(null);
  }, [streaming, controlled]);
  const open = controlled ? expanded : userOpen ?? streaming;

  // 流式中新增内容自动滚到底部（no-scrollbar 隐藏滚动条，仍可正常滚动）。
  // 顶部阴影模糊遮罩仅在内容超出可视高度且发生向上滚动（顶部确有被卷入的行）时启用，
  // 避免首行未溢出时被提前淡化。
  const bodyRef = useRef<HTMLDivElement>(null);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);

  useEffect(() => {
    const el = bodyRef.current;
    if (open && el) {
      if (streaming) {
        el.scrollTop = el.scrollHeight;
      }
      setHasScrolledTop(el.scrollTop > 2);
    }
  }, [text, streaming, open]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const scrolled = e.currentTarget.scrollTop > 2;
    if (scrolled !== hasScrolledTop) {
      setHasScrolledTop(scrolled);
    }
  };

  // 流式中每秒走表；结束后用 store 定格的 durationMs（历史消息可能没有）。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!streaming) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [streaming]);
  const elapsed = streaming ? nowTick - createdAt : durationMs;

  return (
    <div>
      <button onClick={() => (controlled ? onExpandedChange?.(!open) : setUserOpen(!open))} className="group flex items-baseline gap-2 text-ui">
        <RowIconSlot>
          <Brain size={13} className={`shrink-0 ${streaming ? 'text-accent' : 'text-ink-soft group-hover:text-ink'}`} />
        </RowIconSlot>
        {streaming ? (
          <span className="activity-text font-medium" data-text="Thinking">Thinking</span>
        ) : (
          <span className="text-ink-soft transition group-hover:text-ink">
            Thought{elapsed != null && elapsed > 0 ? ` for ${fmtDuration(elapsed)}` : ''}
          </span>
        )}
        {!streaming &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
          ))}
      </button>
      <Collapsible open={open && !!text}>
        {/* 外层容器维持边框与左缩进，与上方 RowIconSlot 绝对中心对齐；渐隐遮罩只作用于正文，
            不作用于此层（左边线保持实色连续）。顶部只做文字渐隐柔化，不加块状阴影层。 */}
        <div className="ml-[6px] mt-1.5 border-l-2 border-line pl-3.5">
          {/* 滚动视窗：思考过程最大展开 5 行（5 * 24px = 120px，不足 5 行高度自适应紧凑无空白），自动贴底滚动，无滚动条。
              向上卷入顶部时以柔和文字渐隐遮罩柔化，避免半截字硬切（低浓度 + 宽羽化带，不产生生硬暗带）。 */}
          <div
            ref={bodyRef}
            onScroll={handleScroll}
            className={`no-scrollbar h-auto whitespace-pre-wrap text-[13px] leading-6 text-ink-soft [overflow-wrap:anywhere] ${
              streaming ? 'max-h-[120px] overflow-y-auto' : 'max-h-72 overflow-y-auto'
            }`}
            style={{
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

/**
 * 授权交换的进行态提示。用户明确：授权结果不需展示 —— 已作答
 * 不留痕（已在 buildStream 过滤，这里再兵底一道）。仅在等待中给一行
 * 知情提示（品牌 spinner + activity-text 双层流光——正文实色保 LCD 抗锯齿，
 * ::after 高光层走 background-clip:text 遮罩），真正的作答入口在底部 PermissionSheet。
 */
function DecisionRecord({ msg }: { msg: Extract<UnifiedMessage, { kind: 'permission' }> }): JSX.Element | null {
  if (msg.answeredOptionId !== undefined) return null;
  return (
    <div className="flex items-baseline gap-2 text-ui" style={{ minHeight: 20 }}>
      <RowIconSlot className="translate-y-[1.5px]">
        <BrandSpinner size={12} className="shrink-0 text-warn" />
      </RowIconSlot>
      <span className="activity-text shrink-0 text-[12px] font-medium" data-text="Waiting for approval">Waiting for approval</span>
      <span className="min-w-0 truncate font-mono text-[11.5px] text-ink-faint">{msg.title}</span>
    </div>
  );
}

/**
 * ask_user 的流内记录卡（对照 ChatGPT "Questions Answers"）：保留加粗
 * 问题上下文，下方一行回答 — 选项作答显✓+选项名，自定义回答以
 * Other: 原文留档，跳过/取消显灰色小字；作答入口仍在底部 Sheet。
 */
function QuestionRecord({ msg }: { msg: Extract<UnifiedMessage, { kind: 'ask_user' }> }): JSX.Element {
  const t = useT();
  const answered = msg.answeredOptionId !== undefined;
  const chosen = msg.options.find((o) => o.optionId === msg.answeredOptionId);
  // 多选作答：按选项顺序 join 展示名（缺名的兜底回 id）。
  const chosenMulti =
    msg.answeredOptionIds && msg.answeredOptionIds.length > 0
      ? msg.answeredOptionIds.map((id) => msg.options.find((o) => o.optionId === id)?.name ?? id).join('、')
      : undefined;
  const skipped = !msg.answeredNote && (chosen ? chosen.kind.startsWith('reject') : msg.answeredOptionId === '__cancelled__');
  return (
    <div className="overflow-hidden rounded-lg border border-line">
      <div className="flex items-center gap-2 border-b border-line bg-bg-panel px-3 py-2 text-ui">
        <MessageCircleQuestion size={13} className="shrink-0 text-ink-faint" />
        <span className="font-medium text-ink-soft">{t('modelQuestion')}</span>
        <span className="ml-auto shrink-0">
          {!answered ? (
            <BrandSpinner size={13} className="text-warn" />
          ) : skipped ? (
            <X size={13} className="text-ink-faint" />
          ) : (
            <Check size={13} className="text-ok" />
          )}
        </span>
      </div>
      <div className="space-y-1.5 px-3 py-2.5">
        <div className="text-ui font-semibold leading-snug break-words [overflow-wrap:anywhere]">{msg.question}</div>
        {!answered ? (
          <div className="activity-text text-ui" data-text={t('awaitingAnswer')}>{t('awaitingAnswer')}</div>
        ) : msg.answeredNote ? (
          <div className="text-ui leading-snug text-ink-soft [overflow-wrap:anywhere]">
            <span className="text-ink-faint">Other: </span>
            {msg.answeredNote}
          </div>
        ) : skipped ? (
          <div className="text-ui text-ink-faint">{t('answerSkipped')}</div>
        ) : (
          <div className="flex items-start gap-1.5 text-ui leading-snug text-ink-soft">
            <Check size={13} className="mt-[2.5px] shrink-0 text-ok" />
            <span className="min-w-0">{chosenMulti ?? chosen?.name}</span>
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ tool calls

/** 内联 To-dos 卡片：折叠箭头 + 待办标题 + 进度计数 Header；条目行状态
 *  图标随 plan.update 就地刷新（待办圆圈 / 进行中旋转 / 完成划掉）。 */
function TodoCard({ entries }: { entries: PlanEntry[] }): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(true);
  if (entries.length === 0) return null;
  const done = entries.filter((e) => e.status === 'completed').length;
  const total = entries.length;
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-bg-panel text-ui transition">
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-bg-hover"
      >
        <ChevronRight size={12} className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className="shrink-0 font-medium text-ink">{t('todoLabel')}</span>
        <span className="flex-1" />
        <span className="shrink-0 tabular-nums text-ink-faint">
          {done}/{total}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-1.5 border-t border-line px-3 py-2.5">
          {entries.map((e, i) => (
            <div key={i} className="flex items-baseline gap-2 text-ui">
              <RowIconSlot>
                {e.status === 'completed' ? (
                  <CircleCheck size={13} className="shrink-0 text-ink-faint" />
                ) : e.status === 'in_progress' ? (
                  <BrandSpinner size={13} className="shrink-0 text-accent" />
                ) : (
                  <Circle size={13} className="shrink-0 text-ink-faint" />
                )}
              </RowIconSlot>
              <span className={e.status === 'completed' ? 'text-ink-soft' : e.status === 'in_progress' ? 'font-medium text-ink' : 'text-ink'}>{e.content}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 工具调用分派：呈现分类的唯一真源在 @shared/toolPresentation（双端共用）。
 *  本地不再写 workflow / task / 花名册 等第二套判定 — 新增一类产物卡只改真源
 *  与本 switch（见契约 202）。 */
export function ToolCallItem({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const presentation = toolPresentationOf(msg);
  switch (presentation) {
    case 'monitor':
      return <MonitorCard msg={msg} />;
    case 'workflow':
      return <WorkflowCard msg={msg} sessionId={sessionId} />;
    case 'review':
      return <ReviewCard msg={msg} sessionId={sessionId} />;
    case 'skillProposal':
      return <SkillProposalCard msg={msg} sessionId={sessionId} />;
    case 'compact':
      return <CompactionCard title={msg.title} status={msg.status} />;
    case 'task':
      return <TaskCard msg={msg} sessionId={sessionId} />;
    case 'edit':
      return <EditCard msg={msg} sessionId={sessionId} />;
    case 'shell':
      return <ShellCard msg={msg} />;
    case 'line':
      // line / agent 类（ListAgents、SendMessage、MCP…）：一次性查询只成行。
      return <ToolLine msg={msg} />;
  }
  // 穷尽性守卫：新增 presentation 而这里漏接线 → typecheck 报错（不静默降级）。
  return assertNever(presentation);
}

/** 工具动词/对象标签的唯一实现在 `@shared/turnFold` 的 `toolLabel`；本端直接调用，
 *  不再做端内二次实现（旧注释说「此处再导出」但并无导出，已按实现改正）。 */

/** 无框工具明细行（20px 紧凑态）：左侧 3px 状态刻度 + 动词 + 对象 +
 *  命中数；进行中用 BrandSpinner + `activity-text` 双层流光动词（单独渲染时无组级
 *  spinner，这里自带），点击展开输出。既是摘要展开区的明细，也是 mcp/其它工具的兑底行。
 *
 *  `repeat`：同一签名快照被折成一行时的次数（由 `collapseSnapshotRuns` 派生），
 *  仅在 >1 时于行尾渲染 `×N`；默认不传 → 与既有单条工具行逐字同形。 */
export function ToolLine({ msg, repeat }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; repeat?: number }): JSX.Element {
  const [open, setOpen] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const failed = msg.status === 'failed';
  const { verb, object } = toolLabel(msg);
  const hasObject = !!object && object !== verb;
  // 代理间消息类（SendMessage / ListAgents）：结果是一行 JSON，展开区给人话化的
  // 「做了什么 + 对谁做」（同源见 @shared/turnFold 的 agentMessageView）；其余工具
  // 照常展示引擎原文。解析不出时 agentMessageDetail 返回 undefined → 回退原文。
  const detail = agentMessageDetail(msg) ?? msg.content?.text;
  const matches = msg.content?.matches;
  return (
    <div className="text-ui">
      <button
        onClick={() => detail && setOpen(!open)}
        className={`group flex w-full items-baseline gap-2 text-left ${detail ? '' : 'cursor-default'}`}
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          {active ? (
            <BrandSpinner size={12} className="shrink-0 text-accent" />
          ) : (
            <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
          )}
        </RowIconSlot>
        <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${active ? 'activity-text font-medium' : failed ? 'text-err' : 'text-ink-soft'}`} data-text={verb}>
          {verb}
        </span>
        {hasObject && (
          <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px] text-ink-faint">{object}</span>
        )}
        {matches != null && !active && (
          <span className="shrink-0 text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">{matches}</span>
        )}
        {/* 进行中已耗时（同 ShellCard 口径：只在进行中、≥2s）。 */}
        {active && msg.content?.elapsedMs != null && msg.content.elapsedMs >= 2000 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
            {fmtDurationShort(msg.content.elapsedMs)}
          </span>
        )}
        {failed && <span className="shrink-0 text-[10.5px] leading-[20px] text-err">failed</span>}
        {msg.status === 'canceled' && <span className="shrink-0 text-[10.5px] leading-[20px] text-ink-faint">canceled</span>}
        {repeat != null && repeat > 1 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint" data-tool-repeat>
            ×{repeat}
          </span>
        )}
        {detail &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
          ))}
      </button>
      <Collapsible open={open && !!detail}>
        <pre className="ml-[6px] mt-1 max-h-56 overflow-auto whitespace-pre-wrap border-l-2 border-line pl-3.5 font-mono text-[11.5px] leading-5 text-ink-faint">
          {detail}
        </pre>
      </Collapsible>
      <ToolImages images={msg.content?.images} />
    </div>
  );
}

/**
 * 同签名快照压缩行（`collapseSnapshotRuns` 的渲染出口，桌面唯一实现）。
 *
 * 行 = 代表条目的 `toolLabel`（ListAgents → `Listed N agents · M peers`）+ `×N` + chevron；
 * 展开后**逐条**渲染 `ToolLine`（每条自带展开态与原文回退）—— 折叠没有丢条目，
 * 只是把「完全相同的终态快照」在过程块里收成一行。`repeat === 1` 的调用方直接渲染
 * 普通 `ToolLine`，不引入额外层级。
 */
export function SnapshotRun({ entries, repeat }: { entries: Extract<UnifiedMessage, { kind: 'tool_call' }>[]; repeat: number }): JSX.Element {
  const [open, setOpen] = useState(false);
  const lead = entries[0]!;
  const { verb, object } = toolLabel(lead);
  const hasObject = !!object && object !== verb;
  const failed = entries.some((e) => e.status === 'failed');
  return (
    <div className="text-ui" data-snapshot-run>
      <button
        onClick={() => setOpen(!open)}
        className="group flex w-full items-baseline gap-2 text-left"
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
        </RowIconSlot>
        <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] text-ink-soft`} data-text={verb}>
          {verb}
        </span>
        {hasObject && (
          <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px] text-ink-faint">{object}</span>
        )}
        <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint" data-snapshot-repeat>
          ×{repeat}
        </span>
        {open ? (
          <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      <Collapsible open={open}>
        <div className="ml-[6px] mt-1 flex flex-col gap-0.5 border-l-2 border-line pl-3.5">
          {entries.map((m, i) => (
            <div key={m.id} className="flex items-baseline gap-1.5">
              <span className="w-4 shrink-0 text-right font-mono text-[10px] leading-[20px] tabular-nums text-ink-faint/70">
                {i + 1}
              </span>
              <div className="min-w-0 flex-1">
                <ToolLine msg={m} />
              </div>
            </div>
          ))}
        </div>
      </Collapsible>
    </div>
  );
}

/** Claude Code `Monitor` 工具卡：命令 / WebSocket 长驻观察。
 *  折叠态一行（描述 + 状态 + 耗时 + 事件数 + 最后事件），展开看目标与有界事件尾部；
 *  不把每行 stdout 灌进主对话（那是 ShellCard 的职责，长驻观察会淹没正文）。 */
function MonitorCard({ msg }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }> }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { copy, isCopied } = useCopyFeedback();
  const m = msg.content?.monitor;
  if (!m) return <ToolLine msg={msg} />;
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const failed = msg.status === 'failed';
  const canceled = msg.status === 'canceled';
  // 终态用适配器定格的 elapsedMs（旧卡片无该字段才回退 durationMs）；运行中才按
  // 本机 startedAt 外推 —— 否则任务结束后耗时仍随墙钟增长。
  const elapsed =
    msg.content?.elapsedMs ??
    (active && m.startedAt ? Date.now() - m.startedAt : undefined) ??
    msg.durationMs;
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
    <div className="text-ui">
      <button
        onClick={() => setOpen((v) => !v)}
        className="group flex w-full items-center gap-2 text-left"
        style={{ minHeight: 20 }}
        aria-expanded={open}
        aria-label={open ? t('bgRailCollapse') : t('bgRailExpand')}
      >
        <RowIconSlot>
          {active ? (
            <BrandSpinner size={12} className="shrink-0 text-accent" />
          ) : (
            <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
          )}
        </RowIconSlot>
        <Radar size={12} className="shrink-0 text-accent" strokeWidth={2} />
        <span className="min-w-0 truncate text-[12px] leading-[20px] font-medium text-ink-soft">
          {msg.title || m.target}
        </span>
        <span className="shrink-0 text-[10.5px] leading-[20px] text-ink-faint">{statusLabel}</span>
        {elapsed != null && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
            {fmtDurationShort(elapsed)}
          </span>
        )}
        {m.eventCount != null && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
            {t('bgMonitorEvents', { n: m.eventCount })}
          </span>
        )}
        {m.lastEvent && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-[20px] text-ink-faint/80">
            {m.lastEvent}
          </span>
        )}
        {open ? (
          <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      <Collapsible open={open}>
        <div className="ml-[6px] mt-1 border-l-2 border-line pl-3.5">
          <div className="group flex items-center gap-2 font-mono text-[11.5px] leading-5 text-ink-faint">
            <span className="shrink-0">{m.kind === 'ws' ? 'WS' : '$'}</span>
            <span className="min-w-0 flex-1 truncate">{m.target}</span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                void copy(m.target, 'monitor');
              }}
              className="shrink-0 rounded p-0.5 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover:opacity-100"
              aria-label={t('bgMonitorCopyTarget')}
            >
              {isCopied('monitor') ? <Check size={11} className="text-success" /> : <Copy size={11} />}
            </button>
          </div>
          {m.events?.length ? (
            <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink-faint">
              {m.events.join('\n')}
            </pre>
          ) : (
            <div className="mt-1 text-[11px] leading-4 text-ink-faint">{t('bgMonitorNoEvents')}</div>
          )}
          {(m.exitCode != null || m.timedOut) && (
            <div className="mt-1 flex gap-2 text-[11px] leading-4 text-ink-faint">
              {m.exitCode != null && <span>{t('bgMonitorExitCode', { code: m.exitCode })}</span>}
              {m.timedOut && <span className="text-warning">{t('bgMonitorTimedOut')}</span>}
            </div>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/** 四角星芒路径：中心点 + 四个尖角（凹菱形）。 */
// 轨道小星 path 已下沉 @shared/starGlyphs（与桌面/手机 PlanetOrbit 同一份）。

/** 子代理（task）进度卡 — 运行中左侧金色星环公转绕转，展开看尾部输出/过程流；
 *  完成后显示 yield 摘要，去 Delegating/Done/免审批。 */
function TaskCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const c = msg.content;
  const tail = c?.progress?.tail;
  const events = c?.progress?.events ?? [];
  const transcript = c?.progress?.transcript ?? [];
  const summary = c?.text;
  // 任务书与卡内文本的关系（同手机端口径）：有任务书 → 已由过程的「任务」段承载，
  // 卡内同文本不再当结果摘要重复一遍；没有任务书（旧卡）→ 运行中的 text 就是任务书
  // 本身，用带标签的「任务」段承载并排在最前。
  const briefInBubble = !!c?.taskPrompt;
  const briefOnly = !!summary && !c?.receipt && (briefInBubble ? summary === c.taskPrompt : active);
  // 回执文案是否已被任务书取代（**双端同源判据**，见 @shared/subagentTranscript）：
  // 卡上已有派发任务书时回执行是纯冗余（「已受理」已由 background 标 + 在途进度行承载），
  // dsh 那类未改写回执的引擎更会把裸 childId 摆上卡面 —— 故该行**不再呈现**。
  // **只作用于呈现**：`receipt` 标记与 codec/historySeed 的「回执 ≠ 结果」守卫一律不动。
  // 展开区照旧可达（任务书气泡仍由 `transcript.length > 0 || !!c?.taskPrompt` 支路承载）。
  // 判据只看「任务书正文在不在」（`taskPromptMissing` 不参与，否则与手机端投影口径分歧）。
  const receiptRowHidden = isReceiptRowRedundant(c?.receipt, c?.taskPrompt);
  // 摘要已被上方转录正文覆盖 → 卡尾不再重复渲染（双端同源判据，见 @shared/subagentTranscript）。
  // `!receipt`：派发回执卡不回退本判据 —— 回执文案是引擎/应用侧生成的派发 ack，
  // 不是结论，被抑制会让用户看不到「已派发」。
  const summaryRedundant = !c?.receipt && isSummaryRedundantByTranscript(summary, transcript);
  const sub = c?.subagent;
  // 后台任务等待卡：引擎「等后台任务」调用靠 `content.bgWait` 标记套用本卡外观
  // （见 @shared/toolPresentation 的 task 判定 —— 裸 progress.line 不算 task，
  // 否则命令卡的流式进度行会把它误升级成任务卡），但它不是子代理 —— 卡头换沙漏
  // 且不显子代理星环。
  const wait = c?.bgWait === true;
  // 执行态微标（唯一判据在 @shared/taskExecBadge，与手机端共用同一份源码）：运行中才有标；
  // 结束一律清标、不留痕（用户裁定 2026-09-22）；detached = 引擎无逐任务终态事件。
  const execBadge = taskExecBadge({ background: c?.background, tracking: c?.bgTracking, wait }, active ? 'running' : 'settled');
  const modelBadge = sub?.modelsUsed?.length ? sub.modelsUsed.join('→') : sub?.model;
  // 推断模型（引擎未回报实际值，如 codex 未指定模型的 fork）：以 ≈ 前缀 + 提示
  // 与权威值区分渲染 —— 绝不与引擎自报值同形（防「看着像实测」的静默误导）。
  // 推断值有两种依据：inherited（按引擎语义跟随主模型）/ configured（按本应用为该角色配的模型）。
  const inferredSource = !sub?.modelsUsed?.length && modelBadge ? sub?.modelSource : undefined;
  const modelInferred = inferredSource === 'inherited' || inferredSource === 'configured';
  // 「我配的 → 实际跑的」对账：配置值被引擎/网关改写时同屏两个取值
  //（中性呈现，不滥用报警色与感叹号误导用户；诊断明细落兼容性审计，悬浮提供解释）。
  const modelDrift = !!modelBadge && !sub?.modelsUsed?.length && sub?.drift === true && !!sub?.configured;
  // 卡标题已带类别名（派发描述常以类别开头）时不再重复渲染类别徽标。
  const roleBadge = subagentRoleBadge(sub?.agentType, msg.title);
  const stats = sub?.stats;
  // 引擎没给用量（codex 走汇总池、omp 无子代理用量通道…）：终态卡展开区如实说明，不留空白
  // 让人误以为界面丢了数据；派发回执卡不挂（它的用量本就不会有，回执标已正名）。
  const statsMissing = !!sub && !c?.receipt && !active && !stats;
  const hasDetail = !!(tail?.length || events.length || summary || stats || transcript.length || c?.taskPrompt || c?.taskPromptMissing
    || c?.bgTracking === 'detached' || c?.bgFallbackSettled || statsMissing);
  const progressLine = c?.progress?.line;
  const activity = c?.progress?.activity;
  // 底部流光（card-sweep）：仅在卡片分行（下方有在途执行行 progressLine，或已展开详情）时
  // 充当卡头与下方内容的分割流动金线；单行紧凑态无下方行时不挂，避免底边框重叠重影。
  const hasBottomContent = !!progressLine || !!activity || (open && hasDetail);
  const showSweep = active && hasBottomContent;
  return (
    <div className={`overflow-hidden rounded-lg border transition ${active ? 'border-accent/35' : 'border-line'}`}>
      <button
        onClick={() => hasDetail && setOpen(!open)}
        className={`flex w-full items-center gap-2 px-3 py-2 text-left ${showSweep ? 'card-sweep' : ''} ${hasDetail ? 'hover:bg-bg-hover' : 'cursor-default'}`}
      >
        {/* 左侧图标：子代理卡为 Bot + 执行态微型金色星环公转绕转；
            等待卡为沙漏（等待中翻转、终态静止，都不套子代理星环）。 */}
        <span
          className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
            active
              ? 'ring-1 ring-accent/35 bg-accent/10'
              : msg.status === 'failed'
                ? 'bg-err/10 text-err'
                : 'bg-bg-hover text-ink-faint'
          }`}
          aria-hidden
        >
          {wait ? (
            <Hourglass size={12} className={active ? 'hourglass-flip text-accent' : msg.status === 'failed' ? 'text-err' : 'text-ink-faint'} />
          ) : (
            <Bot size={12} className={active ? 'text-accent' : msg.status === 'failed' ? 'text-err' : 'text-ink-faint'} />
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
        <span className="min-w-0 flex-1 truncate text-ui text-ink">{msg.title || t('subagentTask')}</span>
        {/* 类别徽标：子代理类型（Explore/Reviewer/…），无 agentType 的旧卡零变化。 */}
        {roleBadge && <span className="shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-soft">{roleBadge.icon} {roleBadge.label}</span>}
        {modelBadge &&
          (modelDrift ? (
            <Tip content={t('subagentModelDriftTip', { configured: sub?.configured ?? '', actual: modelBadge })}>
              <span className="shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-soft">
                {sub?.configured} → {modelBadge}
              </span>
            </Tip>
          ) : modelInferred ? (
            <Tip content={t(inferredSource === 'configured' ? 'subagentModelConfiguredTip' : 'subagentModelInheritedTip')}>
              <span className="shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-faint">≈ {modelBadge}</span>
            </Tip>
          ) : (
            <span className="shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-soft">{modelBadge}</span>
          ))}
        {/* 执行态微标：运行中金色「后台」；无终态通道的卡灰色「已派发 · 不再跟踪」。
            词面刻意不写「运行中」—— 本标只在运行期出现，运行态已由卡头星轨公转 +
            底缘 card-sweep 承载，文案重复一遍是冗余（用户 2026-09-24）。
            结束后两者都不渲染（清标不留痕），执行态与终态绝不共用同一词面只换颜色。 */}
        {execBadge !== 'none' && (
          <Tip content={t(TASK_EXEC_BADGE_KEYS[execBadge].tip)}>
            <span
              data-badge="subagent-bg"
              data-badge-kind={execBadge}
              className={`shrink-0 rounded px-1 font-mono text-[10px] transition ${
                execBadge === 'bg-running'
                  ? 'bg-accent/10 text-accent ring-1 ring-inset ring-accent/25'
                  : 'bg-bg-hover text-ink-soft'
              }`}
            >
              {t(TASK_EXEC_BADGE_KEYS[execBadge].label)}
            </span>
          </Tip>
        )}
        {/* 子代理模型调用重试微标（claude tool_progress.subagent_retry）：中性色 ——
            重试是瞬时状态，不是失败（不借用错误色，契约 81）。仅运行期显示。 */}
        {active && c?.retry && (
          <span
            data-badge="subagent-retry"
            className="shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-soft"
          >
            retry {c.retry.attempt}/{c.retry.maxRetries}
            {c.retry.delayMs != null ? ` · ${Math.max(1, Math.round(c.retry.delayMs / 1000))}s` : ''}
          </span>
        )}
        {msg.status === 'failed' ? (
          <span className="shrink-0 text-[11.5px] font-medium text-err">Failed</span>
        ) : msg.status === 'canceled' ? (
          <span className="shrink-0 text-[11.5px] text-ink-faint">Canceled</span>
        ) : null}
        {hasDetail &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint" />
          ))}
        {/* ⤢ 放大：与「展开」解耦（展开是就地内嵌，放大进全屏只读模态）。 */}
        {(transcript.length > 0 || !!c?.taskPrompt) && (
          <Tip content={t('subagentExpand')}>
            <span
              role="button"
              tabIndex={0}
              aria-label={t('subagentExpand')}
              onClick={(e) => {
                e.stopPropagation();
                // 大窗本体由消息流层的 ExecTranscriptModalHost 渲染（跨卡片折叠存活）——
                // 本卡被折进 `Worked for` 后大窗照旧开着，修「完成后弹窗被自动关掉」。
                openExecTranscript({ sessionId, msgId: msg.id, kind: 'task', label: msg.title || t('subagentTask') });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  openExecTranscript({ sessionId, msgId: msg.id, kind: 'task', label: msg.title || t('subagentTask') });
                }
              }}
              className="shrink-0 self-center rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <Maximize2 size={12} />
            </span>
          </Tip>
        )}
      </button>
      {active && (progressLine || activity) && (
        /* 进行态此行的上缘紧贴卡头的 `card-sweep`（1px 金线）——再挂 `border-t` 就是
           「扫描线 + 分隔线」同位双线（用户 2026-09-26 截图裁决：多余、去掉）。行本身
           靠 `bg-bg-panel` 底衬与卡头区分，不靠那条线。 */
        <div className="flex items-center bg-bg-panel px-3 py-1.5 font-mono text-[11.5px] text-ink-faint">
          <span className="mr-2 text-accent/60"></span>
          <span className="min-w-0 flex-1 truncate">{progressLine}</span>
          {activity && <span className="ml-3"><SubagentLivenessChip activity={activity} /></span>}
        </div>
      )}
      <Collapsible open={open && hasDetail}>
        {/* 无终态通道的卡：终态后微标已清，只有这句常驻说明留下「本应用并不知道它何时结束」的事实。 */}
        {c?.bgTracking === 'detached' && (
          <p className="px-3 py-2 text-[11px] leading-5 text-ink-faint">{t('subagentDetachedNote')}</p>
        )}
        {/* 兜底收尾（引擎自始至终没给终态，本应用按回合结束收敛）：如实说明，
            「已完成」不能被读成引擎确认（真终态到达时该标已由折叠层擦除）。 */}
        {c?.bgFallbackSettled && (
          <p className="px-3 py-2 text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>
        )}
        {statsMissing && (
          <p className="px-3 py-2 text-[11px] leading-5 text-ink-faint">{t('subagentStatsUnavailable')}</p>
        )}
        {/* 引擎未下发任务书：中性占位（不给内容、不猜）—— 避免展开后一片空白被误读成界面丢内容。 */}
        {c?.taskPromptMissing && !c?.taskPrompt && (
          <p className="px-3 py-2 text-[11px] leading-5 text-ink-faint">{t('subagentTaskPromptMissing')}</p>
        )}
        {/* 「任务」段（仅没有派发任务书承载的旧卡需要）：排在最前 —— 它是这张卡的输入，
            不是结果。有任务书时由过程流首段呈现，不出此段。
            本分支没有过程流容器代挂分隔线：上缘紧贴卡头（进行态是 `card-sweep` 金线，
            同位叠线即双线）故只给上距、不挂 `border-t`，靠 `pt-2` 与卡头分段。 */}
        {briefOnly && !briefInBubble && summary && (
          <div className="px-3 py-2">
            <SubagentSection bare label={t('subagentBrief')} text={summary} sessionId={sessionId} />
          </div>
        )}
        {/* 子代理自己的对话流：与主对话同一条渲染管线（思考/工具组/工具卡/正文）。
            有转录时以它为主视图 —— 旧的 events 摘要行随之让位（同一份数据的高保真版）。
            与下方旧卡分支**互斥**（那里是 `transcript.length === 0`）：只有 stats 而无
            转录的卡走下方旧面板，此处不含 `stats`，否则同一份用量会渲染两遍。 */}
        {(transcript.length > 0 || !!c?.taskPrompt) ? (
          <>
            <SubagentTranscript entries={transcript} closed={!active} taskPrompt={c?.taskPrompt} taskPromptTruncated={c?.taskPromptTruncated} stats={stats} sessionId={sessionId} />
            {/* 收卡摘要（子代理的结论，不属于过程流）：与旧版一致，仅展开时可见 ——
                折叠态保持「只有标题行 + 进度行」的原样。任务书同文本的卡已在流首
                渲染为「任务」段（briefOnly），此处不再重复。 */}
            {summary && !briefOnly && !summaryRedundant && !receiptRowHidden && (
              /* 摘要段：走与「任务」段**同一个** SubagentSection（markdown + 左缘强调条 +
                超阈值默认收起），不再就地手写第二份 —— 结果正文同样没有尺寸上限（数据层
                已整体去截断，一条可到 MB 级），就地平铺会全量解析挂载。 */
              <SubagentSection
                label={c?.receipt ? t('subagentReceipt') : active ? t('subagentBrief') : t('subagentResult')}
                text={summary}
                sessionId={sessionId}
              />
            )}
          </>
        ) : (
          <div className="max-h-96 overflow-auto border-t border-line bg-bg-panel px-3 py-2">
            {/* 性能指标（旧卡）：与有转录分支同款呈现、同款「用量」标签，排在面板首位
                （AGENTS.md 契约 29）。与上方分支互斥（本支恒 `transcript.length === 0`），
                故不会与 `SubagentTranscript` 内的那份重复渲染。 */}
            {stats && (
              <div className="mb-2 border-b border-line pb-2">
                <SubagentStats stats={stats} />
              </div>
            )}
            {events.length > 0 && (
              <div className="mb-2 border-b border-line pb-2">
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">{t('subagentProcess')}</div>
                <div className="space-y-0.5">
                  {events.map((e, i) => (
                    <div key={i} className={`flex gap-2 font-mono text-[11px] leading-5 ${e.kind === 'tool_call' || e.kind === 'tool_result' ? 'pl-3 text-ink-soft' : 'text-ink-faint'}`}>
                      <span className="shrink-0 opacity-50">{e.kind === 'text' ? '·' : e.kind === 'think' ? '…' : e.kind === 'tool_call' ? '↳' : '↩'}</span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{e.title}{e.detail ? ' — ' + e.detail : ''}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {tail?.length ? (
              <pre className="whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink-faint">{tail.join('\n')}</pre>
            ) : null}
            {summary && !briefOnly && !summaryRedundant && !receiptRowHidden && (
              /* 摘要段：与「有转录」分支**同一件**（`SubagentSection` 的 `bare` 档 —— 本分支
                 外面已有面板容器，跳过它的 chrome 以免双层 padding/border）。此前这里是就地
                 手写的第二份 markdown 块：结果正文没有尺寸上限（数据层已整体去截断），平铺即
                 全量解析挂载（对抗复核点名的漏网）。`bare` 档同样带「超阈值默认收起」。
                 本分支 `transcript.length === 0` → `summaryRedundant` 恒 false；`receiptRowHidden`
                 同样恒 false（本支无 taskPrompt）—— 两处门控在此都是安全冗余。 */
              <SubagentSection
                bare
                label={c?.receipt ? t('subagentReceipt') : active ? t('subagentBrief') : t('subagentResult')}
                text={summary}
                sessionId={sessionId}
              />
            )}
          </div>
        )}
      </Collapsible>
      <ToolImages images={c?.images} />
    </div>
  );
}

/**
 * 工作流卡的 tone → className 表（样式留在端内，状态语义全部来自 `@shared/workflowStatus`）。
 * 卡片刻意只把 failed 染红：canceled 沿用既有的中性灰（与 Rail 的琥珀口径不同，属卡片既有视觉），
 * 所以这里按 tone 出类而不是再写 `msg.status === 'failed' ? …` —— 状态三元回抄就是双端分叉的起点。
 */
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

/** Claude Code Workflow / 动态工作流聚合卡：
 *  一次 Workflow 工具调用下的大量子代理按 phase 分组展示，不再拆成几十张 TaskCard。 */
export function WorkflowCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const t = useT();
  // 展开态放**组件之外**（`@shared/workflowCardState`，双端同一份）：卡片是回合折叠的子树，
  // 子代理一终态 `foldFinishedTurns` 就把整条 tool_call 折进 `Worked for` 并**卸载**本卡 ——
  // 组件内 `useState` 会随卸载清零，用户展开后一折一展偏好就没了。键按会话 + 消息 id 隔离，
  // 流式新增 phase/agent 不挪动既有选择。
  const cardKey = workflowCardKey(sessionId, msg.id);
  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkflowCardState(cardKey, listener),
    [cardKey],
  );
  const getSnapshot = useCallback((): WorkflowCardExpansion => getWorkflowCardState(cardKey), [cardKey]);
  const cardState = useSyncExternalStore(subscribe, getSnapshot);
  // 复制反馈与原因块的 `id` 都必须顶层无条件执行（契约 389）：本组件没有 early return，
  // 但仍放在既有 hooks 同区，避免将来加早退分支时踩到调度链表错位。
  // `useId` 而不是 `wf-failure-${msg.id}`：主消息流与大窗会同时挂载同一张卡，固定 id 会撞。
  const { isCopied, copy } = useCopyFeedback();
  const wfFailureId = useId();
  // 卡级折叠只收起 step 列表，阶段摘要行恒可见（阶段标题与计数永远在屏上）。
  // 阶段开合与可见性一律经共享谓词读取（`isWorkflowPhaseVisible` / `toggleWorkflowPhase`），
  // 端内不再自己拼 `open && !phaseCollapsed[...]` —— 双端各拼一份正是「要点两下」那类分叉的温床。
  const open = cardState.open;
  const agentOpen = cardState.agentOpen;
  // 说明揭示态：**瞬态 UI 用本地态**（与展开偏好相反 —— 那是跨卸载要保留的用户选择，故进
  // 共享 store；说明是「看一眼就关」的揭示条，契约 306「瞬态 UI 反馈禁持久化」同精神）。
  const [descOpen, setDescOpen] = useState(false);
  // 说明揭示条的「贴底同帧补偿」：展开动作发生在滚动容器内容中段，提交后内容
  // 高度增加会把下方 job_output 顶出视口；父级 ResizeObserver 虽会贴底，但它的
  // 回调晚于本次提交（部分 WebView 更会晚到下一帧），用户先看到 job_output 下坠、
  // 再看到整页上移。这里在点击瞬间记下「当时是否贴底」，并由 useLayoutEffect 在
  // DOM 提交后、绘制前同步补到新底部 —— 中间态不绘制（契约 201 同精神）。
  const descScrollPinRef = useRef<HTMLElement | null>(null);
  const rememberDescScrollPin = (trigger: HTMLElement): void => {
    let scroller = trigger.closest<HTMLElement>('[data-chat-scroll], [data-session-scroll]');
    if (!scroller) {
      // 大窗/抽屉里的工作流卡不在主消息滚动区：继续向上找真正的 overflow 容器。
      for (let p = trigger.parentElement; p; p = p.parentElement) {
        const overflowY = getComputedStyle(p).overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll') {
          scroller = p;
          break;
        }
      }
    }
    // 与两端贴底跟随同一 80px 口径：只有用户本来就在底部时才需要补偿；离底阅读时
    // 强行贴底会抢走视线。
    descScrollPinRef.current =
      scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 80
        ? scroller
        : null;
  };
  useLayoutEffect(() => {
    const scroller = descScrollPinRef.current;
    descScrollPinRef.current = null;
    if (!scroller?.isConnected) return;
    scroller.scrollTop = scroller.scrollHeight;
  }, [descOpen]);
  const wf = msg.content?.workflow;
  const active = isWorkflowStatusActive(msg.status);
  const phases = wf?.phases ?? [];
  // 成员数与「实际会渲染的阶段数」只有共享件一份归一：端内各写 `?? 求和` + `Math.max`
  // 时，任一端改一处就会让空态、卡头计数与失败原因块对「这张卡有没有成员」给出不同结论
  // —— Claude 预建 `{ title, agents: [] }` 的空阶段正是这种分叉的入口。
  const { agentsTotal, memberCount, phaseCount } = workflowMemberTally({
    agentsTotal: wf?.agentsTotal,
    phases,
  });
  const statusTone = workflowStatusTone(msg.status);
  const agentsDone = wf?.agentsDone ?? phases.reduce(
    (n, p) => n + p.agents.filter((a) => a.state === 'done' || a.state === 'failed' || a.state === 'cancelled').length,
    0,
  );
  const usage = wf?.usage;
  // 工作流说明（脚本 meta.description / 调用入参 description）：**按需揭示的正文，绝不常驻
  // 卡面**（用户 2026-10-09 裁定「不适合显示」，点按 ⓘ 就地展开）。空白串按缺席处理 ——
  // 不渲染触发器、不空占位。判空与显示**共用同一份 trim 结果**：只判空不 trim，则
  // `"  hello\n"` 这类合法非空白串会把首尾空白/空行带进 `whitespace-pre-wrap` 揭示条。
  const descText = wf?.description?.trim() || undefined;
  /** 揭示条 id（`aria-controls` 指向它）。按消息 id 派生 —— 同会话内消息 id 唯一。 */
  const wfDescId = `wf-desc-${msg.id}`;
  // 卡头/阶段行计数口径（契约 206 单一真源）：**运行态出进度、终态出结局分解** —— 判据与
  // 文案选择全在 `@shared/workflowOutcome`，本卡只把计划拼成字符串。修复前的计数恒为
  // `{已落地}/{总数}`，而「已落地」把 failed/cancelled 一并计入分子 ⇒ run 结束时失败成员
  // 照样进分子，卡头 `41/41` 与右侧「已完成」并排读出来就是「41 个全成功」（用户
  // 2026-10-07 报障）。端内再写一遍 `active ? a : b` 就是双端口径分叉的起点，严禁。
  const summary = workflowSummaryRender({ active, agentsDone, agentsTotal, phases });
  // 失败视图模型（清洗 / 内部兜底串 / 回落 / 摘要去重 / 卡头意图）只有共享件一份实现；
  // 端内只消费返回值 —— 原因块、空态、卡头与箭头全部由它驱动，避免第二份判据。
  const failure = workflowFailureView({
    status: msg.status,
    error: wf?.error,
    summary: wf?.summary,
    memberCount,
  });
  const reasonText = failure.text || t(WORKFLOW_FAILURE_MISSING_KEY);
  const headerExpanded = isWorkflowHeaderExpanded(cardState, failure.headerIntent);

  /** 结局分解 → 文案（`成功 39 · 失败 2`）。段序与键名由共享件定，此处只做拼接。 */
  const outcomeText = (segments: readonly WorkflowOutcomeSegment[]): string =>
    segments.map((s) => t(WORKFLOW_OUTCOME_KEYS[s.outcome], { n: s.count })).join(' · ');

  /** 计数计划 → 文案（卡头与阶段行同一渲染口径，避免两处各写一份分流）。 */
  const countText = (render: WorkflowSummaryRender): string => {
    if (render.kind === 'progress') return `${render.done}/${render.total}`;
    if (render.kind === 'outcome') return outcomeText(render.segments);
    return t('workflowAgents', { n: render.total });
  };

  /** 卡头胶囊：进度态补「N 个子代理」；只有实际渲染了阶段行时才补「N 个阶段」。
   *  0 成员时阶段行整批不渲染，再报「N 个阶段」会让卡头与内容区互相打脸。 */
  const phaseText = phaseCount > 0 ? ` · ${t('workflowPhases', { n: phaseCount })}` : '';
  const headerCount = summary.kind === 'progress'
    ? `${countText(summary)} · ${t('workflowAgents', { n: summary.total })}${phaseText}`
    : `${countText(summary)}${phaseText}`;

  /** 阶段行计数（同一口径）：运行态 `2/3`、终态该阶段结局分解。终态恒为 `N/N` 的旧式
   *  在阶段层面同样把失败算成完成 —— 卡头已如实分解，阶段行不得留旧口径。 */
  const phaseCountText = (phase: WorkflowPhaseView): string => countText(workflowSummaryRender({
    active,
    agentsDone: phase.agents.filter((a) => a.state === 'done' || a.state === 'failed' || a.state === 'cancelled').length,
    agentsTotal: phase.agents.length,
    phases: [phase],
  }));
  // 1s 走针（契约 273 同口径，与赛马 rail 的每秒走针一致）：**仅运行态挂定时器**、终态不跑，
  // 卸载清理。Hook 无条件顶层执行（hooks-guard 硬性守卫），绝不放进条件分支。
  // 走针把「帧驱动跳变」改为「每秒递增」——引擎只在 workflow_agent 帧到达时刷新时间戳，
  // 帧间本会冻结（用户报障「时间怎么是跳变的」）。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  // run 墙钟起点取 **msg.createdAt**（卡片创建时落库、messageFold 跨 tool.upsert 保留、
  // 重挂载后仍在）—— 不用组件内 ref：ref 每次挂载重起表，切会话/冷启动打开在跑的历史
  // 会话时会重新计时（评审逮出的缺陷）。createdAt 单调且与 run 起点同源。
  const runBaseMs = msg.createdAt;
  // 运行态本地走针读数缓存（引擎累计值与本机墙钟取大）。终态**沿用最后一次运行读数**而非
  // 回落裸引擎值 —— 引擎累计值只在帧到达时刷新、可能落后墙钟，回落会让终态瞬间向后小跳
  // （如 5.2s → 4.8s，评审逮出）。冷启动直接打开已完成的卡时该 ref 恒 0，自然回落引擎值。
  const liveMsRef = useRef(0);
  if (active) liveMsRef.current = Math.max(usage?.durationMs ?? 0, nowTick - runBaseMs);
  // 子代理执行过程（读盘转录）：点 ⤢ **只置一个单槽目标**，大窗本体由消息流层的
  // `ExecTranscriptModalHost` 渲染 —— 原先大窗挂在本卡内部，而本卡是回合折叠的子树：
  // 子代理一终态，`foldFinishedTurns` 把整张卡折进 `Worked for`，卡片连同大窗一起被
  // 卸载（用户报障「查看时还在执行，完成后自动把弹窗关了」）。目标提成 store 后，
  // 折叠只影响卡片自己，大窗照旧开着、照旧轮询（契约 150 复用同一模态，不另造）。
  const openExec = (agentId: string, label: string): void =>
    openExecTranscript({ sessionId, msgId: msg.id, kind: 'workflow', agentId, label });
  // 底缘扫描线门禁（契约 300，与 TaskCard 的 showSweep 同范式）：仅 **运行态且卡头下方确有
  // 分行内容**时才挂 card-sweep；终态（完成/失败/取消）一律不挂 —— 否则终态卡挂着持续游走的
  // 金线，会被误读成「仍在运行」。门禁与「下方是否真有分行内容」同源：阶段行只在
  // `memberCount > 0` 时渲染（`phaseCount` 即实际渲染的阶段数），0 成员时既有实现只留空态句、
  // 不产阶段行，故不得再用 `phases.length` 把扫描线挂住。旧注释说「阶段行随 hasPhases 恒渲染」
  // 对 Claude 预建的空阶段已失真。
  const hasPhases = phaseCount > 0;
  const hasUsageStats = !!usage && (usage.totalTokens > 0 || usage.toolUses > 0 || usage.durationMs > 0 || liveMsRef.current > 0);
  // 统计行**只承载读数**（说明触发器已上提到卡头，见卡头条注释）：有读数才渲染该行，零读数
  // 时整行不渲染 —— 用户 2026-10-12 实拍报障「第二行信息为何是空的，只有后面一个信息图标」：
  // DSH 的 run 用量只在 run-end 补读（`workflowViewAddUsage` 全零不产 `usage`），运行中的卡
  // 「有说明、零读数」是**常态**，把 ⓘ 挂在统计行上就会让这行只剩右端一个图标、左侧全空。
  // 扫描线门禁（契约 300）与「下方是否真有分行内容」同源：卡头恒在（ⓘ 也在卡头），
  // 故有读数时才算分行内容。
  const hasMetaRow = hasUsageStats;
  const hasBottomContent = open || hasPhases || hasMetaRow;
  const showSweep = active && hasBottomContent;
  // 运行态不出文字（星轨即信号，见卡头注释），故本式只在终态被求值。
  // 状态词走共享访问器：旧三元把 proposed 落进「已完成」，那是双端各写一份的直接后果。
  const statusText = t(workflowStatusLabelKey(msg.status));

  return (
    <div
      data-workflow-card="1"
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active
          ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : 'border-line bg-bg-panel/40'
      }`}
    >
      {/* 卡头行 = 折叠开关（左，占满剩余宽度）+ 说明触发器（右，**兄弟节点**）+ 展开箭头。
          ⓘ 放这里而不是统计行里：统计行是「有读数才有」的行，把触发器挂在它上面会让
          「有说明、零读数」（DSH 的 run 用量只在 run-end 补读，运行中的卡恒为此态）多出
          一条只有 ⓘ 的空行 —— 用户 2026-10-12 实拍报障「第二行信息为何是空的，只有后面
          一个信息图标」。进来当作**动作位**紧邻展开箭头，与卡头动作语义同侧。
          `ml-auto` 由本行的折叠开关承担（它 `flex-1` 吸收剩余宽度），箭头留在按钮内。 */}
      <div className={`flex w-full items-center gap-1 px-3.5 ${showSweep ? 'card-sweep' : ''}`}>
        <button
          type="button"
          data-workflow-header="1"
          onClick={() => toggleWorkflowCardHeader(cardKey, failure.headerIntent)}
          // 0 成员失败且连兜底串都没有时，卡头没有任何可兑现的内容：禁用而不是制造
          // 「点了没变化」的死操作；`aria-expanded` 也无意义，故不挂。
          disabled={failure.headerIntent === 'none'}
          aria-expanded={failure.headerIntent === 'none' ? undefined : headerExpanded}
          className="flex min-w-0 flex-1 items-center gap-2.5 py-2.5 text-left hover:bg-bg-hover/60 transition-colors disabled:cursor-default disabled:hover:bg-transparent"
        >
          {/* 左侧 24px 复合圆片 + 金色引力星轨与公转星芒（与 TaskCard 100% 同构，契约 29） */}
          <span
            className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-all duration-300 ${CARD_ICON_SLOT_CLASS[statusTone]}`}
            aria-hidden
          >
            <InfinityIcon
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
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-ink leading-tight">
              {msg.title || t('workflowTask')}
            </span>
            <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 text-[10.5px] font-mono text-ink-faint tabular-nums">
              {headerCount}
            </span>
          </div>
  
          {/* 终态状态文字。运行态不挂文字：卡头 24px 圆片已有金色引力星轨 + 三颗公转星芒（契约 29），
              卡框金描边与底缘扫描线（契约 300）同为其在跑信号。终态无星轨，文字是唯一出口。 */}
          {!active && (
            <span className={`shrink-0 text-[11.5px] ${CARD_STATUS_CLASS[statusTone]}`}>{statusText}</span>
          )}
        </button>

        {/* 说明触发器（ⓘ）：置于折叠箭头左侧，作为卡头辅助入口（用户裁决：info 按钮不得位于折叠箭头右侧）。 */}
        {descText && (
          <Tip content={t('workflowDescLabel')}>
            <button
              type="button"
              aria-label={t('workflowDescLabel')}
              aria-expanded={descOpen}
              aria-controls={wfDescId}
              onClick={(e) => {
                rememberDescScrollPin(e.currentTarget);
                setDescOpen((v) => !v);
              }}
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors hover:bg-bg-hover hover:text-ink ${descOpen ? 'text-accent' : 'text-ink-faint/70'}`}
            >
              <Info size={12} />
            </button>
          </Tip>
        )}

        {/* 展开/折叠箭头（行尾终极操作，置于最右端）：点击展开/收起卡片。
            主卡头已暴露完整可访问性（aria-expanded 与键盘焦点），此处作为右缘对齐手柄，标 aria-hidden 避免无障碍重复报读。
            方向必须跟「生效展开态」而不是卡级 `open`：0 成员失败卡的卡头翻的是失败原因，
            绑 `open` 会让箭头朝下而 `aria-expanded=false`（契约 385）。无意图时不渲染箭头。 */}
        {failure.headerIntent !== 'none' && (
          <button
            type="button"
            data-workflow-header-arrow="1"
            data-expanded={headerExpanded}
            onClick={() => toggleWorkflowCardHeader(cardKey, failure.headerIntent)}
            aria-hidden="true"
            tabIndex={-1}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
          >
            {headerExpanded ? (
              <ChevronDown size={13} className="shrink-0" />
            ) : (
              <ChevronRight size={13} className="shrink-0" />
            )}
          </button>
        )}
      </div>

      {/* 失败原因块：位于卡头与 meta/阶段列表之间，**在内容滚动容器之外**，也不随卡级
          `open` 消失 —— 它回答的是「这张卡为什么失败」，属于卡头级信息而不是列表明细。
          中性底衬、无红框、无扫描线（契约 81/300）：失败信号由卡头红 ∞ 与标题色承担。 */}
      {failure.show && (
        <div data-workflow-failure="1" className="border-t border-line/60 bg-bg-canvas/20 px-3.5 py-2">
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
                  onClick={() => toggleWorkflowCardHeader(cardKey, 'reason')}
                  className="rounded px-1.5 py-0.5 text-[10.5px] text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
                >
                  {cardState.reasonOpen ? t('collapse') : t('expand')}
                </button>
              )}
              {failure.text && (
                <Tip content={isCopied('reason') ? t('copied') : t('workflowCopyReason')}>
                  <button
                    type="button"
                    aria-label={t('workflowCopyReason')}
                    onClick={() => void copy(failure.text, 'reason')}
                    className="flex h-6 w-6 items-center justify-center rounded text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
                  >
                    {isCopied('reason') ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                  </button>
                </Tip>
              )}
            </div>
          </div>
          <div
            id={wfFailureId}
            data-workflow-failure-body="1"
            className={`whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-ink-soft ${
              cardState.reasonOpen ? 'max-h-[240px] overflow-y-auto scroll-quiet' : 'line-clamp-2'
            }`}
          >
            {reasonText}
          </div>
        </div>
      )}

      {/* 卡级折叠**只收起 step 列表** —— 用量行、阶段摘要行（阶段标题 + 计数）与底部结论
          摘要**恒在**。用户 2026-10-09 实测的卡就是这个形态（折叠态下箭头朝右、三行阶段
          摘要照样在屏上）。这同时是「一次点击一个意图」的前提：阶段行在折叠态下可点，
          否则「点阶段要点两下」根本无从发生。 */}
      {/* 聚合用量行（**纯读数行**）：结构化指标分段呈现，有读数才渲染、零读数整行不渲染。
          说明触发器不在这里（已在卡头，见卡头条注释）—— 它若挂本行，零读数时本行就只剩
          一个右端图标、读成一条空条（用户 2026-10-12 报障）。 */}
      {hasMetaRow && (
        <div
          data-meta-row
          className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line/60 bg-bg-canvas/30 px-3.5 py-1.5 font-mono text-[11px] text-ink-faint"
        >
          {usage && usage.totalTokens > 0 && (
            <span className="flex items-center gap-1.5">
              <span className="text-[10px] font-sans uppercase tracking-wider text-ink-faint/70">{t('workflowStatTokens')}</span>
              <span className="text-ink-soft tabular-nums font-medium">{fmtTokens(usage.totalTokens)}</span>
            </span>
          )}
          {usage && usage.toolUses > 0 && (
            <span className="flex items-center gap-1.5">
              <span className="text-[10px] font-sans uppercase tracking-wider text-ink-faint/70">{t('workflowStatCalls')}</span>
              <span className="text-ink-soft tabular-nums font-medium">{fmtInt(usage.toolUses)}</span>
            </span>
          )}
          {usage && (usage.durationMs > 0 || liveMsRef.current > 0) && (
            <span className="flex items-center gap-1.5">
              <span className="text-[10px] font-sans uppercase tracking-wider text-ink-faint/70">{t('workflowStatTime')}</span>
              <span className="text-ink-soft tabular-nums font-medium">
                {fmtDuration(
                  active ? liveMsRef.current : Math.max(usage.durationMs, liveMsRef.current),
                )}
              </span>
            </span>
          )}
        </div>
      )}

      {/* 说明揭示条：随 ⓘ 开合，紧贴统计行下方、内容区之外 —— 内容区有 `max-h-[440px]`
          滚动限高，说明放进去会被滚动裁掉。 */}
      {descText && descOpen && (
        <div
          id={wfDescId}
          className="border-t border-line/60 bg-bg-canvas/20 px-3.5 py-2 text-[11.5px] leading-relaxed text-ink-soft whitespace-pre-wrap"
        >
          {descText}
        </div>
      )}

      {/* 卡级折叠**只收起 step 列表** —— 用量行、阶段摘要行（阶段标题 + 计数）与底部结论
          摘要**恒在**。用户 2026-10-09 实测的卡就是这个形态（折叠态下箭头朝右、三行阶段
          摘要照样在屏上）。这同时是「一次点击一个意图」的前提：阶段行在折叠态下可点，
          否则「点阶段要点两下」根本无从发生。
          内容区滚动条走 `.scroll-quiet`。挂载 `scrollbarGutter: 'stable'` 常驻预留滚动条槽位，
          杜绝展开子代理列表生成垂直滚动条时可用宽度突变导致右侧指标横向左移抖动。 */}
      <div
        className="max-h-[440px] overflow-y-auto border-t border-line/60 bg-bg-panel/40 pl-3.5 pr-2.5 py-2.5 space-y-3 scroll-quiet [scrollbar-gutter:stable]"
        style={{ scrollbarGutter: 'stable' }}
      >
        {/* 空态按生命周期分流（`workflowEmptyStateKey`）：终态零成员不再显示「等待子代理…」；
            判据看成员总数而不是阶段数 —— Claude 预建的 `agents: []` 空阶段曾让阶段行门禁为真，
            导致 0 成员卡既不显示空态句、又渲染一个「Phase 1」空阶段头。 */}
        {memberCount === 0 && (
          <div className="py-2 text-[11.5px] text-ink-faint">{t(workflowEmptyStateKey(msg.status))}</div>
        )}
        {phaseCount > 0 && phases.map((phase, phaseIdx) => {
          const totalAgents = phase.agents.length;
          const runningAgents = phase.agents.filter((a) => a.state === 'running').length;
          const queuedAgents = phase.agents.filter((a) => a.state === 'queued').length;
          const doneAgents = phase.agents.filter((a) => a.state === 'done').length;
          const failedAgents = phase.agents.filter((a) => a.state === 'failed').length;
          const cancelledAgents = phase.agents.filter((a) => a.state === 'cancelled').length;

          const isPhaseRunning = active && runningAgents > 0;
          const isPhaseQueued = active && !isPhaseRunning && queuedAgents > 0;
          const isPhaseFailed = failedAgents > 0 && !isPhaseRunning;
          const isPhaseDone = totalAgents > 0 && (doneAgents + cancelledAgents === totalAgents) && failedAgents === 0;
          const isPhaseEmpty = totalAgents === 0;

          // 箭头与 aria 反映**此刻是否真的看得见**（卡级折叠 ∧ 阶段折叠，契约 385）
          const phaseVisible = isWorkflowPhaseVisible(cardKey, phase.title);
          return (
            <div key={phase.title} className={phaseIdx > 0 ? "pt-2 space-y-1.5" : "space-y-1.5"}>
              {/* 阶段标题行（克制极简 Section Header）：左缘与子代理列齐平，去整行背景色与边框，在途信号收敛于右侧胶囊 */}
              <button
                type="button"
                onClick={() => toggleWorkflowPhase(cardKey, phase.title)}
                aria-expanded={phaseVisible}
                className="group/phase flex w-full items-center gap-2 py-1.5 text-left transition-opacity hover:opacity-90 select-none"
              >
                {/* 左侧 14px 状态插槽：与子代理状态图标同列同轴，在途出 BrandSpinner，终态出 CircleCheck */}
                <RowIconSlot className="text-ink-faint">
                  {isPhaseRunning ? (
                    <BrandSpinner size={11} className="text-accent" />
                  ) : isPhaseDone ? (
                    <CircleCheck size={11} className="text-ok/80" />
                  ) : isPhaseFailed ? (
                    <CircleAlert size={11} className="text-err" />
                  ) : (
                    <Circle size={9} className="text-ink-faint/60" />
                  )}
                </RowIconSlot>
                <span
                  className={`min-w-0 flex-1 truncate text-[12px] font-semibold ${
                    isPhaseRunning
                      ? 'text-ink'
                      : isPhaseFailed
                        ? 'text-err'
                        : isPhaseEmpty
                          ? 'text-ink-faint/70'
                          : 'text-ink-soft group-hover/phase:text-ink'
                  }`}
                >
                  {phase.title}
                </span>
                {/* 右侧：计数胶囊 + 折叠箭头（Accordion 标准布局） */}
                <div className="shrink-0 flex items-center gap-2 text-ink-faint">
                  <span
                    className={`text-[10.5px] font-mono tabular-nums rounded-md px-1.5 py-0.5 ${
                      isPhaseRunning
                        ? 'bg-accent/15 text-accent font-semibold'
                        : isPhaseFailed
                          ? 'bg-err/10 text-err font-medium'
                          : isPhaseDone
                            ? 'bg-bg-active/80 text-ink-soft'
                            : 'bg-bg-active/60 text-ink-faint'
                    }`}
                  >
                    {phaseCountText(phase)}
                  </span>
                  <ChevronRight
                    size={11}
                    className={`transition-transform duration-150 ${phaseVisible ? 'rotate-90' : ''}`}
                  />
                </div>
              </button>

              {/* 子代理列表：嵌套导轨与刚性列对齐 */}
              <Collapsible open={phaseVisible}>
                <div className="ml-[6px] border-l-2 border-line/60 pl-3.5 space-y-1 pt-1 pb-1">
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
                      <div className="relative flex items-center rounded-lg transition-colors hover:bg-bg-hover/60">
                      <button
                        type="button"
                        onClick={() => {
                          if (!expandable) return;
                          setWorkflowAgentOpen(cardKey, agent.id, !agentOpen[agent.id]);
                        }}
                        aria-expanded={expandable ? !!agentOpen[agent.id] : undefined}
                        className={`flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 pr-0 text-left text-[11.5px] ${expandable ? 'cursor-pointer' : 'cursor-default'}`}
                      >
                        {/* 状态图标（14px 定宽插槽） */}
                        <RowIconSlot className="text-ink-faint">
                          {agent.state === 'running' ? (
                            <BrandSpinner size={11} className="text-accent" />
                          ) : agent.state === 'done' ? (
                            <CircleCheck size={11} className="text-ink-faint" />
                          ) : agent.state === 'failed' ? (
                            <CircleAlert size={11} className="text-err" />
                          ) : (
                            <Circle size={9} className="text-ink-faint" />
                          )}
                        </RowIconSlot>

                        {/* 任务名称与实时状态（优先保证标题可读，实时命令享有充裕展开空间） */}
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span className="shrink-0 max-w-[200px] truncate text-ink font-medium">
                            {agent.label}
                          </span>
                          {/* 运行中「当前工具」实时信号：给予充裕的展开空间与轻量中性底衬，与名称清晰分区 */}
                          {agent.state === 'running' && agent.lastToolSummary && (
                            <span
                              className="hidden min-w-0 max-w-[260px] truncate font-mono text-[9.5px] text-ink-faint/90 bg-bg-active/60 rounded px-1.5 py-0.5 md:inline"
                            >
                              {agent.lastToolSummary}
                            </span>
                          )}
                          {agent.agentType && (
                            <span className="shrink-0 rounded bg-bg-active/80 px-1 py-px text-[9.5px] text-ink-faint font-mono">{agent.agentType}</span>
                          )}
                          {(agent.isolation === 'worktree' || agent.isolation === 'remote') && (
                            <span className="shrink-0 text-[9.5px] text-ink-faint font-mono">{agent.isolation}</span>
                          )}
                          {/* 「未真正执行、直接复用已保存结果」微标 */}
                          {agent.cached && (
                            <Tip content={t('workflowCachedTip')}>
                              <span className="shrink-0 text-[9.5px] text-accent font-sans">{t('workflowCached')}</span>
                            </Tip>
                          )}
                          {agent.error && (
                            <span className="shrink-0 max-w-[140px] truncate text-[10px] text-err font-medium">{agent.error}</span>
                          )}
                        </div>

                        {/* 指标列：模型名 + 用量 Tokens + 耗时，间距收敛为 gap-2，为左侧标题与状态腾出空间 */}
                        <div className="flex items-center gap-2 shrink-0 font-mono text-ink-faint">
                          {/* 模型列：收紧至 96px，超长自动截断，空位破折号 */}
                          <div className="w-[96px] shrink-0 truncate text-left text-[10px]">
                            {agent.model || <span className="opacity-20">—</span>}
                          </div>

                          {/* Tokens 列：收紧至 46px，等宽右对齐 */}
                          <div className="w-[46px] shrink-0 text-right text-[10.5px] tabular-nums">
                            {agent.tokens != null && agent.tokens > 0 ? (
                              fmtTokens(agent.tokens)
                            ) : (
                              <span className="opacity-20">—</span>
                            )}
                          </div>

                          {/* 耗时列：收紧至 44px，等宽右对齐 */}
                          <div className="w-[44px] shrink-0 text-right text-[10.5px] tabular-nums">
                            {durText || <span className="opacity-20">—</span>}
                          </div>
                        </div>

                        {/* 快捷查看过程按钮的预留槽位（20px），保证非 hover 时也有自然呼吸留白 */}
                        <div className="w-5 shrink-0" />

                        {/* 展开折叠箭头：放置在行按钮最右侧末尾（pr-0），与 Step 标题行的 ChevronRight 绝对垂直对齐 */}
                        {expandable ? (
                          <ChevronRight
                            size={11}
                            className={`shrink-0 text-ink-faint transition-transform duration-150 ${agentOpen[agent.id] ? 'rotate-90' : ''}`}
                          />
                        ) : (
                          <span className="w-[11px] shrink-0" />
                        )}
                      </button>

                      {/* 快捷「查看执行过程」：绝对定位在展开箭头左侧（right-[17px]），hover 该行时平滑显现 */}
                      <Tip content={t('workflowViewProcess')} side="top">
                        <button
                          type="button"
                          aria-label={t('workflowViewProcess')}
                          onClick={(e) => {
                            e.stopPropagation();
                            openExec(agent.id, agent.label);
                          }}
                          className="pointer-events-none absolute right-[17px] top-1/2 -translate-y-1/2 flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-accent focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
                        >
                          <FileSearch size={11} />
                        </button>
                      </Tip>
                    </div>

                      {/* 结构化展开卡片（契约 43 同心圆角 rounded-xl 搭配内层 rounded-lg，告别生硬大黑字 pre） */}
                      {agentOpen[agent.id] && (agent.promptPreview || agent.resultPreview) && (
                        <div className="ml-5 my-2 space-y-2 rounded-2xl border border-line/50 bg-bg-canvas/50 p-2">
                          {agent.promptPreview && (
                            <div>
                              <div className="mb-1 flex items-center gap-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">
                                <span className="h-1.5 w-1.5 rounded-full bg-accent/70" />
                                {t('workflowShowPrompt')}
                              </div>
                              <div className="rounded-lg border border-line/30 bg-bg-panel/80 p-2.5 text-[11.5px] font-sans leading-relaxed text-ink-soft whitespace-pre-wrap max-h-40 overflow-y-auto scroll-quiet">
                                {agent.promptPreview}
                              </div>
                            </div>
                          )}
                          {agent.resultPreview && (
                            <div>
                              <div className="mb-1 flex items-center gap-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">
                                <span className="h-1.5 w-1.5 rounded-full bg-ok/70" />
                                {t('workflowShowResult')}
                              </div>
                              <div className="rounded-lg border border-line/30 bg-bg-panel/80 p-2.5 text-[11.5px] font-sans leading-relaxed text-ink-soft whitespace-pre-wrap max-h-40 overflow-y-auto scroll-quiet">
                                {agent.resultPreview}
                              </div>
                            </div>
                          )}
                          <div className="flex items-center justify-between pt-1">
                            <span className="font-mono text-[9.5px] text-ink-faint/60 truncate max-w-[140px]">
                              {agent.id}
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openExec(agent.id, agent.label);
                              }}
                              className="flex items-center gap-1.5 rounded-lg border border-line bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98]"
                            >
                              <FileSearch size={12} className="text-accent" />
                              {t('workflowViewProcess')}
                              <span className="text-[10px] opacity-60">⤢</span>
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
            正文只读 `failure.summaryText`：失败时引擎常把 summary 写成与 error 同值，直接渲染
            `wf.summary` 会让原因在屏上出现两遍，纯空白 summary 还会留下一个只有标题的空块。 */}
        {open && failure.summaryText && (
          <div data-workflow-summary="1" className="mt-2 rounded-2xl border border-line/50 bg-bg-canvas/40 p-2">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">
              {t('subagentResult')}
            </div>
            <div className="max-h-60 overflow-y-auto scroll-quiet whitespace-pre-wrap font-sans text-[12px] leading-relaxed text-ink-soft">
              {failure.summaryText}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}


/** 工具输出图片（generate_image / inspect_image）：卡内缩略图，
 *  点击灯箱预览（与输入框图片附件同一 Lightbox）。 */
function ToolImages({ images }: { images?: string[] }): JSX.Element | null {
  const [zoom, setZoom] = useState<number | null>(null);
  // 冗余防护（同 ImageThumb）：桌面控制占用期禁用点击放大，防 agent 误触灯箱。
  const controlActive = useChatStore((s) => !!s.computer.ownerSessionId);
  if (!images?.length) return null;
  return (
    <div className="flex flex-wrap gap-2 border-t border-line px-3 py-2">
      {images.map((src, i) => (
        <img
          key={i}
          src={src}
          onClick={() => { if (!controlActive) setZoom(i); }}
          className="h-20 w-20 cursor-zoom-in rounded-md border border-line object-cover"
        />
      ))}
      <Lightbox srcs={images} index={zoom} onIndexChange={setZoom} onClose={() => setZoom(null)} />
    </div>
  );
}
// ------------------------------------------------------- file type icons

/** 扩展名 → 文件类型图标（lucide + 品牌色），编辑卡片文件名前缀。 */
const FILE_ICONS: Array<{ re: RegExp; Icon: typeof FileCode2; color?: string }> = [
  { re: /\.(tsx|jsx)$/, Icon: Atom, color: '#61dafb' },
  { re: /\.(ts|mts|cts)$/, Icon: FileCode2, color: '#3178c6' },
  { re: /\.(js|mjs|cjs)$/, Icon: FileCode2, color: '#e8d44d' },
  { re: /\.(json|jsonc)$/, Icon: Braces, color: '#cbcb41' },
  { re: /\.(md|markdown)$/, Icon: FileText },
  { re: /\.(css|scss|less|styl)$/, Icon: Palette, color: '#9575cd' },
  { re: /\.vue$/, Icon: Code, color: '#42b883' },
  { re: /\.svelte$/, Icon: Code, color: '#ff3e00' },
  { re: /\.(html?|xml)$/, Icon: Code, color: '#e44d26' },
  { re: /\.py$/, Icon: FileCode2, color: '#4b8bbe' },
  { re: /\.rs$/, Icon: FileCode2, color: '#dea584' },
  { re: /\.go$/, Icon: FileCode2, color: '#00add8' },
  { re: /\.(java|kts?)$/, Icon: FileCode2, color: '#f89820' },
  { re: /\.(c|h|cc|cpp|hpp)$/, Icon: FileCode2, color: '#649ad2' },
  { re: /\.(sh|bash|ps1|bat|cmd)$/, Icon: TerminalSquare },
  { re: /\.(ya?ml|toml|ini|env|conf|cfg)$/, Icon: Settings2 },
  { re: /\.(svg|png|jpe?g|gif|webp|ico)$/, Icon: ImageFileIcon, color: '#6bc46d' },
];

export function FileTypeIcon({ name, size = 13 }: { name: string; size?: number }): JSX.Element {
  // 常见框架/语言文件优先官方品牌 logo（.vue/.tsx/.py…，见 fileBrandLogos.tsx），
  // 未命中回退 lucide 线稿 + 品牌色。
  const brand = brandSpecFor(name);
  if (brand) return <BrandLogoGlyph spec={brand.spec} size={size} className="shrink-0 self-center" />;
  const hit = FILE_ICONS.find((f) => f.re.test(name.toLowerCase()));
  const Icon = hit?.Icon ?? FileCode2;
  return (
    <Icon
      size={size}
      className={hit?.color ? 'shrink-0 self-center' : 'shrink-0 self-center text-ink-faint'}
      style={hit?.color ? { color: hit.color } : undefined}
    />
  );
}

/** 文件编辑卡片 — 矩形框：编辑中卡面扫光 + 右侧 "Generating…"；
 *  完成后展示 +N −N 行数变更与 A/M/D 徽章，点击展开卡内 diff / patch。
 * 
 *  【排版与交互契约】：
 *  1. 无独立展开折叠按钮（用户明确裁决）：卡面不渲染折叠箭头/按钮 —— 这类卡默认即支持展开折叠，
 *     整卡（卡头行）就是开关：有明细时点击卡面任意位置展开/折叠卡内 diff。
 *  2. 纯净整卡交互与对称内边距：按用户明确裁决，移除右侧在变更面板中打开的独立冗余按钮与 32px 动作槽位；
 *     整卡采用 px-3 对称内边距，有明细时展开卡内 diff，无明细但可定位时点击直接跳变更面板。
 *  3. 数字网格对齐：数字展示必须使用 DiffStat 网格并共享 sessionStatCh（保底 4ch 4ch），
 *     彻底防止单数时出现 13.2px 幽灵空格及三位数时将加号列向左挤推错位！
 */
function EditCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const proposed = msg.status === 'proposed';
  const c = msg.content;
  const fullPath = msg.locations?.[0] ?? msg.title;
  const file = fullPath.split(/[\\/]/).pop() ?? fullPath;
  const hasDetail = !active && !!(c?.patch || c?.diff || c?.text);
  const counts = useMemo(() => (active ? null : changeCounts(c)), [active, c]);
  const isWork = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.chatMode === 'work');
  // 变更面板打开目标：只信 locations / diff.path（title 可能是动作短语）；
  // 内部 scheme（agent:// 等）不是磁盘文件，同主进程台账口径排除。
  const panelPath = msg.locations?.[0] ?? c?.diff?.path;
  const canOpenPanel =
    !active && !proposed && msg.status === 'completed' && isWork && !!panelPath && !isVirtualPath(panelPath);
  const [letter, letterTone] =
    c?.changeKind === 'add' ? ['A', 'text-ok'] : c?.changeKind === 'delete' ? ['D', 'text-err'] : ['M', 'text-warn'];
  const clickable = canOpenPanel || hasDetail;
  // 完成态但引擎既没给行数也没给 changeKind（omp/kimi/claude 的纯文本回执）：
  // 卡面只余文件名，Tip 里诚实注明缺明细，避免「光秃秃」被误读为展示 bug。
  const noChangeInfo =
    msg.status === 'completed' && c?.changeKind == null && !(counts && (counts.adds > 0 || counts.dels > 0));
  // 当前会话统计列宽：与 ChangesBar 及 WorkspacePanel 保持完全相同的列宽口径
  const statCh = useMemo(() => {
    const entries = changesCache.get(sessionId);
    if (entries && entries.length > 0) {
      const tracked = entries.filter((e) => e.tracked !== false);
      const totalAdds = tracked.reduce((n, e) => n + e.adds, 0);
      const totalDels = tracked.reduce((n, e) => n + e.dels, 0);
      return changeStatCh([...tracked, { adds: totalAdds, dels: totalDels }, counts ?? { adds: 0, dels: 0 }], 4);
    }
    return changeStatCh(counts ? [counts] : [], 4);
  }, [sessionId, counts]);
  return (
    <div
      className={`overflow-hidden rounded-lg border transition ${
        active
          ? 'border-accent/25 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : proposed
            ? 'border-warn/40'
            : 'border-line'
      }`}
    >
      <Tip
        content={
          !hasDetail && canOpenPanel
            ? `${panelPath} — ${t('openFileInPanel')}`
            : noChangeInfo
              ? `${fullPath} — ${t('editNoChangeDetail')}`
              : fullPath
        }
        side="bottom"
      >
        <button
          onClick={() => {
            if (hasDetail) setOpen(!open);
            else if (canOpenPanel) useChatStore.getState().requestChangePreview(sessionId, panelPath!);
          }}
          className={`flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-[12px] leading-[16px] ${clickable ? 'hover:bg-bg-hover' : 'cursor-default'}`}
        >
          <FileTypeIcon name={file} />
          <span className="min-w-0 truncate font-mono text-ink">{file}</span>
          {c?.changeKind && (
            <span className={`shrink-0 font-mono text-[11px] font-medium ${letterTone}`}>
              {letter}
            </span>
          )}
          <span className="flex-1" />
          {active ? (
            <span className="flex shrink-0 items-center gap-1.5 self-center">
              <BrandSpinner size={12} className="text-accent" />
              <span className="shrink-0 text-[12px] font-medium activity-text" data-text="Generating…">Generating…</span>
            </span>
          ) : proposed ? (
            <span className="shrink-0 self-center rounded-md bg-warn/10 px-1.5 py-0.5 text-[12px] font-medium leading-none text-warn">{t('previewPending')}</span>
          ) : msg.status === 'failed' ? (
            <span className="shrink-0 text-[12px] font-medium text-err">Failed</span>
          ) : msg.status === 'canceled' ? (
            <span className="shrink-0 text-[12px] text-ink-faint">Canceled</span>
          ) : counts && (counts.adds > 0 || counts.dels > 0) ? (
            <DiffStat adds={counts.adds} dels={counts.dels} ch={statCh} hideZero={true} />
          ) : null}
        </button>
      </Tip>
      <Collapsible open={open && hasDetail}>
        <div className="max-h-72 overflow-auto border-t border-line bg-bg-panel px-3 py-2">
          {c?.patch ? (
            <PatchView patch={c.patch} />
          ) : c?.diff ? (
            <DiffView oldText={c.diff.oldText} newText={c.diff.newText} path={c.diff.path} />
          ) : (
            <pre className="inline-block min-w-full whitespace-pre font-mono text-[12px] leading-5 text-ink-soft">{c?.text}</pre>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/** 编辑卡行数统计：引擎给了 additions/deletions 直接用；否则从 unified
 *  patch 数 +/- 行，或从 diff 片段（oldText/newText）LCS 行级推算。 */
function changeCounts(c: ToolCallContent | undefined): { adds: number; dels: number } | null {
  if (!c) return null;
  if (c.additions != null || c.deletions != null) return { adds: c.additions ?? 0, dels: c.deletions ?? 0 };
  if (c.patch) {
    let adds = 0;
    let dels = 0;
    for (const l of c.patch.split('\n')) {
      if (l.startsWith('+++') || l.startsWith('---')) continue;
      if (l.startsWith('+')) adds++;
      else if (l.startsWith('-')) dels++;
    }
    return { adds, dels };
  }
  if (c.diff && (c.diff.oldText != null || c.diff.newText != null)) {
    return countLineDiff(c.diff.oldText ?? '', c.diff.newText ?? '');
  }
  return null;
}

/** 片段行级增删数：滚动行 LCS（O(n·m) 时间、O(m) 空间）；超大片段返回 null 不乱报数。 */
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

/** shell 命令条 — 单行框：命令文本 + 右侧 Running…/Ran/Exit N/Failed，
 *  点击展开输出（运行中实时追底）。也作为 Shell 组内明细行复用。 */
/** 命令卡头部的微标签（Shadcn 风格的极简 chip，尺寸不抢状态标签）。 */
function ShellChip({ children }: { children: ReactNode }): JSX.Element {
  return (
    <span className="shrink-0 rounded border border-line px-1 py-px text-[10px] leading-none text-ink-faint">{children}</span>
  );
}

export function ShellCard({ msg }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }> }): JSX.Element {
  const t = useT();
  const { isCopied, copy } = useCopyFeedback();
  const [open, setOpen] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const out = msg.content?.text;
  const exit = msg.content?.exitCode;
  // 原始命令行（标题是清洗后的展示标签）：展开区先给命令原文、再给输出 —— 剥掉包装
  // 只影响卡面标签，不影响「到底怎么执行的」可查性。
  const cmd = msg.content?.command;
  const expandable = !!(cmd || out);
  const outRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = outRef.current;
    if (open && active && el) el.scrollTop = el.scrollHeight;
  }, [out, open, active]);

  // 进行中已耗时（引擎自报，claude tool_progress）：只在进行中、且 ≥2s 才显示 ——
  // 1s 内的工具闪一下数字比没有更吵；终态不显示（帧值可能早于真实结束，假精度）。
  const elapsed = active ? msg.content?.elapsedMs : undefined;
  const label = active ? (
    <span className="flex shrink-0 items-baseline gap-1">
      <span className="activity-text text-[11.5px] font-medium leading-none" data-text="Running…">Running…</span>
      {elapsed != null && elapsed >= 2000 && (
        <span className="font-mono text-[10.5px] leading-none tabular-nums text-ink-faint">{fmtDurationShort(elapsed)}</span>
      )}
    </span>
  ) : msg.status === 'failed' ? (
    <span className="shrink-0 text-[11.5px] font-medium leading-none text-err">Failed</span>
  ) : msg.status === 'canceled' ? (
    <span className="shrink-0 text-[11.5px] leading-none text-ink-faint">Canceled</span>
  ) : exit != null && exit !== 0 ? (
    <span className="shrink-0 font-mono text-[11.5px] leading-none text-err">Exit {exit}</span>
  ) : (
    <span className="shrink-0 text-[11.5px] leading-none text-ink-faint">Ran</span>
  );

  return (
    <div className={`overflow-hidden rounded-lg border transition ${active ? 'border-accent/35' : 'border-line'}`}>
      <button
        onClick={() => expandable && setOpen(!open)}
        className={`flex w-full items-baseline gap-2 px-3 py-1.5 text-left ${active ? 'card-sweep' : ''} ${
          expandable ? 'hover:bg-bg-hover' : 'cursor-default'
        }`}
      >
        <TerminalSquare size={13} className="shrink-0 self-center text-ink-faint" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] leading-[1.2] text-ink-soft">{msg.title}</span>
        {/* 后台/派发回执微标签（与本卡 Ran/Exit N 同族的内联英文口径，不跟随界面语言）：
            in background = 命令在引擎侧后台跑、真终态由引擎后续事件驱动；
            dispatched   = 卡上这段文本是派发受理回执而非执行结果。 */}
        {msg.content?.background && <ShellChip>in background</ShellChip>}
        {msg.content?.receipt && <ShellChip>dispatched</ShellChip>}
        {label}
        {expandable &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint" />
          ))}
      </button>
      <Collapsible open={open && expandable}>
        {cmd && (
          <div className="border-t border-line bg-bg-panel px-3 py-2.5">
            {/* 微标签沿用本卡既有内联英文口径（Ran / Exit N 同族）。 */}
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-ink-faint">Command</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void copy(cmd, 'cmd');
                }}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                aria-label={t('copyCode')}
              >
                {isCopied('cmd') ? (
                  <>
                    <Check size={11} className="text-ok" />
                    <span className="font-medium text-ok">{t('copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy size={11} />
                    <span>{t('copyCode')}</span>
                  </>
                )}
              </button>
            </div>
            <div className="rounded border border-line/50 bg-bg px-2.5 py-2">
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink [overflow-wrap:anywhere]">
                {cmd}
              </pre>
            </div>
          </div>
        )}
        {out && (
          <div className="border-t border-line bg-bg-panel px-3 py-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-ink-faint">Output</span>
                {exit != null && exit !== 0 ? (
                  <span className="rounded bg-err/10 px-1 py-0.5 font-mono text-[9.5px] font-medium leading-none text-err">
                    Exit {exit}
                  </span>
                ) : msg.status === 'failed' ? (
                  <span className="rounded bg-err/10 px-1 py-0.5 text-[9.5px] font-medium leading-none text-err">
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
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                aria-label={t('copyCode')}
              >
                {isCopied('out') ? (
                  <>
                    <Check size={11} className="text-ok" />
                    <span className="font-medium text-ok">{t('copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy size={11} />
                    <span>{t('copyCode')}</span>
                  </>
                )}
              </button>
            </div>
            <pre
              ref={outRef}
              className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink-soft [overflow-wrap:anywhere]"
            >
              {out}
            </pre>
          </div>
        )}
      </Collapsible>
    </div>
  );
}

/** unified diff 逐行着色渲染（+绿 / -红 / @@ 浅色）。 */
function PatchView({ patch }: { patch: string }): JSX.Element {
  const lines = patch.split('\n').filter((l) => !l.startsWith('---') && !l.startsWith('+++') && !l.startsWith('Index:') && !l.startsWith('='));
  return (
    <div className="inline-block min-w-full font-mono text-[12px] leading-5">
      {lines.map((l, i) => {
        const cls = l.startsWith('+')
          ? 'bg-ok/10 text-ok'
          : l.startsWith('-')
            ? 'bg-err/10 text-err'
            : l.startsWith('@@')
              ? 'text-ink-faint'
              : 'text-ink-soft';
        return (
          <div key={i} className={`min-w-full whitespace-pre rounded-sm px-1 pr-3 ${cls}`}>
            {l || ' '}
          </div>
        );
      })}
    </div>
  );
}

/** 编辑卡内 diff：oldText/newText 行级 LCS + hunk 折叠（复用 workspace/diffRows）。
 *  引擎上报口径不一——片段对（claude old_string/new_string）或整文件前后文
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
    rows.map((r, i) => (
      <div
        key={i}
        className={`flex min-w-full whitespace-pre rounded-sm px-1 pr-3 ${r.t === 'add' ? 'bg-ok/10 text-ok' : r.t === 'del' ? 'bg-err/10 text-err' : 'text-ink-soft'}`}
      >
        <span className={`w-3 shrink-0 select-none ${r.t === 'ctx' ? 'text-transparent' : ''}`}>
          {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
        </span>
        <span className="min-w-0">{r.text || ' '}</span>
      </div>
    ));
  return (
    <div>
      {path && <div className="mb-1.5 select-all break-all font-mono text-[11px] text-ink-faint">{path}</div>}
      <div className="inline-block min-w-full font-mono text-[12px] leading-5">
        {segments.map((seg, si) =>
          seg.t === 'hunk' ? (
            <div key={si}>{renderRows(seg.rows)}</div>
          ) : (
            <div key={si}>
              <button
                onClick={() => toggleGap(si)}
                className="flex w-full items-center gap-1 rounded bg-bg-hover/50 px-1 py-0.5 text-left font-sans text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
              >
                <ChevronRight size={11} className={`shrink-0 transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`} />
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

/** 赛马结果里程碑分割线 — 赛马完成后回流到宿主对话的时间线节点。
 *  居中轻量提示行，替代展开数百行方案的大卡片（方案与产物审阅统一由输入框上方 Rail 承载，防消息流被顶走）。 */
function RaceResultDivider({ msg }: { msg: Extract<UnifiedMessage, { kind: 'user' }> }): JSX.Element {
  const t = useT();
  const r = msg.raceResult!;
  const openRace = useRaceStore((s) => s.openRace);
  const auditBadge = r.auditPassed ? (
    <span className="rounded-md bg-ok/10 px-1.5 py-0.5 text-[10.5px] font-medium text-ok">{t('raceResultAuditPassed')}</span>
  ) : (
    <span className="rounded-md bg-warn/10 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">{t('raceResultAuditFailed')}</span>
  );
  const overridden = !!r.overridden || (r.delivered && !r.auditPassed);
  const deliveryBadge = overridden ? (
    <span className="rounded-md bg-warn/10 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">{t('raceResultDeliveredOverride')}</span>
  ) : r.delivered ? (
    <span className="rounded-md bg-ok/10 px-1.5 py-0.5 text-[10.5px] font-medium text-ok">{t('raceResultDelivered')}</span>
  ) : (
    <span className="rounded-md bg-err/10 px-1.5 py-0.5 text-[10.5px] font-medium text-err">{t('raceResultNotDelivered')}</span>
  );

  return (
    <div className="my-2 flex items-center gap-3 text-[11.5px] text-ink-faint select-none">
      <span className="h-px flex-1 bg-line" />
      <div className="inline-flex max-w-full flex-wrap items-center justify-center gap-1.5 shrink-0">
        <span className="text-[13px] leading-none select-none">🏇</span>
        <span className="font-medium text-ink">{t('raceResultTitle')}</span>
        <span className="rounded-md border border-line px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">
          v{r.version}
        </span>
        {auditBadge}
        {deliveryBadge}
        {r.repairRound > 0 && (
          <span className="rounded-md bg-bg-input px-1.5 py-0.5 text-[10px] text-ink-faint">
            {t('raceResultRepairRound', { n: r.repairRound })}
          </span>
        )}
        <button
          type="button"
          onClick={() => openRace(r.raceId)}
          className="ml-1 inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-accent"
        >
          <span>{t('raceResultViewFull')}</span>
          <ArrowUpRight size={11} />
        </button>
      </div>
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}
