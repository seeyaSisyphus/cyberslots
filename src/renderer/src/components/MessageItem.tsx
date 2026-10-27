/**
 * MessageItem — renders each UnifiedMessage kind in the conversation
 * stream, codex-desktop style: right-aligned gray user bubbles, clean
 * left-aligned AI markdown, compact tool rows, collapsible thinking,
 * and a per-answer stats footer (上行/缓存/下行/tts/用时/费用).
 */

import { memo, useEffect, useMemo, useState } from 'react';
import { sanitizeGoalSystemMessage } from '@shared/goal';
import { subagentRoleBadge } from '@shared/subagentPresets';
import { isVirtualPath } from '@shared/virtualPath';
import { TASK_EXEC_BADGE_KEYS, taskExecBadge } from '@shared/taskExecBadge';
import { isUserStoppedTurn } from '@shared/turnFold';
import { assertNever, toolPresentationOf } from '@shared/toolPresentation';
import { shouldRenderSubagentResult } from '@shared/subagentTranscript';
import { isCompactionNotice } from '@shared/compaction';
import { parseEngineSwitchDivider } from '@shared/engineSwitch';
import { errorCardView } from '@shared/errorDetail';
import { AgentOrbitRing } from './AgentOrbitRing';
import { CompactionCard } from './CompactionCard';
import { ReviewCard } from './ReviewCard';
import { SkillProposalCard } from './SkillProposalCard';
import { RowIconSlot } from './RowIconSlot';
import { Collapsible } from './stream/leaves/Collapsible';
import { MdCode } from './stream/leaves/MdCode';
import { ShellCard } from './stream/leaves/ShellCard';
import { SnapshotRun } from './stream/leaves/SnapshotRun';
import { ThinkingBlock } from './stream/leaves/ThinkingBlock';
import { ToolImages } from './stream/leaves/ToolImages';
import { ToolLine } from './stream/leaves/ToolLine';
import { UserBubble, buildQuestionCopyHtml, canUndoMessage } from './stream/leaves/UserBubble';
 import {
  ArrowUpRight,
   Bot,
   Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  Play,
  ClipboardCheck,
  Copy,
  Hourglass,
  Info,
  Download,
  Lightbulb,
  Maximize2,
  MessageCircleQuestion,
  Minimize2,
  RotateCcw,
  Radar,
  X,
} from 'lucide-react';

import { ENGINE_LABELS } from '@shared/types';
import type { PlanEntry, ToolCallContent, TurnUsageCost, UnifiedMessage } from '@shared/types';
import { normalizeTurnUsage, type TurnMetrics } from '@shared/usageSummary';
import { useChatStore } from '../store/chatStore';
import { openExecTranscript } from '../store/execTranscriptStore';
import { translate } from '../i18n';
import { bgNoticeRender, bgNoticeSeparator } from '@shared/bgNotice';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useRaceStore } from '../store/raceStore';
import { downloadMarkdown, extractPlanTitle } from '../planDoc';
import { useT, type MsgKey } from '../i18n';
import ColumnOverlay from './ColumnOverlay';
import { BrandSpinner } from './brand';
import MdLink from './MdLink';
import { MdRender } from './MdRender';
import { resolveEffectiveEffort } from '../effort';
import { modelDisplayLabel } from './race/modelCatalogs';
import { Tip } from './Tip';
import { WorkflowCard } from './WorkflowCard';
import { SubagentSection, SubagentStats, SubagentTranscript } from './SubagentTranscript';
import { TaskLegacyMembers } from './TaskLegacyMembers';
import { SubagentLivenessChip } from './SubagentLivenessChip';
import { effortLabel, fmtCostNative, fmtDurationShort, fmtElapsed as fmtDuration, fmtInt, fmtTokens } from '@shared/format';
import { FileTypeIcon } from './FileTypeIcon';
import { buildRows, foldRows, type Row } from '@shared/diffRows';
import { changeStatCh, DiffStat } from './changeStats';
import { changesCache } from './workspace/WorkspacePanel';

/** 图标映射已整体外移到叶子模块（契约 448/452，`UserDocumentChips` 共用同一真源）；
 *  这里保留 re-export 维持既有公开面（`race/RaceSetup` 仍从本模块取）。 */
export { FileTypeIcon };

/** 桌面流叶子已搬到 `./stream/leaves/*`（设计 R15：破 `MessageItem ↔ SubagentTranscript`
 *  的 ESM 环）。本模块保留同名 re-export 维持既有公开面 —— `MessageList`、`WorkflowRail`
 *  与既有单测仍从这里取；本地调用点直接用上面的同一批导入。单实现，无第二份定义
 *  （契约 202「禁止半迁移」）。 */
export { Collapsible, ShellCard, SnapshotRun, ThinkingBlock, ToolLine };

/** `MdCode` / `UserBubble` 及其复制、回退纯函数已搬到 `./stream/leaves/*`（R18：
 *  彻底破 `MessageItem ↔ SubagentTranscript` 环）。同名 re-export 维持既有公开面：
 *  `SubagentTranscript` 已直接走叶子；`MessageItem.copyHtml/copyQuestion/canUndo`
 *  单测仍从本模块取。 */
export { MdCode, UserBubble, buildQuestionCopyHtml, canUndoMessage };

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
  const [takeoverArmed, setTakeoverArmed] = useState(false);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const { isCopied, copy } = useCopyFeedback();
  const canTakeover = msg.detail?.code === 'session-occupied';
  const canReload = msg.detail?.code === 'session-stale';
  const doTakeover = async (): Promise<void> => {
    try {
      await window.cyberslots.sessionTakeover(sessionId);
      setTakeoverArmed(false);
      setTakeoverError(null);
    } catch (err) {
      setTakeoverError(err instanceof Error ? err.message : String(err));
    }
  };
  const doReload = async (): Promise<void> => {
    try {
      await window.cyberslots.sessionReload(sessionId);
      setReloadError(null);
    } catch (err) {
      setReloadError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div className="flex items-start gap-2 rounded-xl border border-err/30 bg-err/5 px-4 py-2.5 text-ui text-err">
      <CircleAlert size={15} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        {/* 长 JSON/URL 无空格串强制任意点断行，否则撑破卡片边框 */}
        <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          {view.messageKey
            ? t(view.messageKey as Parameters<typeof t>[0], view.messageParams)
            : msg.message}
        </span>
        {view.hasMeta && (
          <div
            data-testid="error-meta"
            className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-faint"
          >
            {view.badgeKey && (
              <span className="rounded border border-line px-1.5 py-px leading-4">{t(view.badgeKey)}</span>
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
        {canReload && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            <button
              type="button"
              onClick={() => void doReload()}
              className="rounded-full border border-line px-2.5 py-1 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('kimiReload')}
            </button>
            {reloadError && <span className="text-err">{reloadError}</span>}
          </div>
        )}
        {canTakeover && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            {takeoverArmed ? (
              <>
                <span className="text-ink-soft">{t('kimiTakeoverWarning')}</span>
                <button
                  type="button"
                  onClick={() => void doTakeover()}
                  className="rounded-full border border-err/30 px-2.5 py-1 text-err transition hover:bg-err/10"
                >
                  {t('kimiTakeoverConfirm')}
                </button>
                <button
                  type="button"
                  onClick={() => setTakeoverArmed(false)}
                  className="rounded-full border border-line px-2.5 py-1 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('cancel')}
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setTakeoverArmed(true)}
                className="rounded-full border border-err/30 px-2.5 py-1 text-err transition hover:bg-err/10"
              >
                {t('kimiTakeover')}
              </button>
            )}
            {takeoverError && <span className="text-err">{takeoverError}</span>}
          </div>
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
        <ColumnOverlay z="z-50" onEscape={() => setModalOpen(false)} className="flex items-center justify-center bg-transparent overlay-fade-in" onClick={() => setModalOpen(false)}>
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

export { RowIconSlot };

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
  // 结果摘要段是否渲染：唯一判据在 `@shared/subagentTranscript` 的
  // `shouldRenderSubagentResult`（卡内 / 大窗 / 宿主三处同源）。卡内额外保留
  // `briefOnly`：没有任务书的旧卡，运行中的 `text` 就是任务书本身，不当作结果摘要。
  const showResult = shouldRenderSubagentResult({
    summary,
    taskPrompt: c?.taskPrompt,
    entries: transcript,
    receipt: c?.receipt,
  });
  const sub = c?.subagent;
  // 旧版批量卡（一张卡聚合多个成员）：transcriptIds 长度 >1 是唯一 legacy 判据；
  // 新拆卡每卡只有一个成员。legacy 卡显示成员名单 + 按成员抽屉，不再冒认单个成员。
  const legacyMembers = sub?.transcriptIds ?? [];
  const legacyBatch = legacyMembers.length > 1;
  // 结果段标签：preview 来源（wait 快照只给 `<preview>`）如实标「结果预览」。
  const resultLabel = c?.receipt
    ? t('subagentReceipt')
    : active
      ? t('subagentBrief')
      : sub?.resultSource === 'preview'
        ? t('subagentResultPreview')
        : t('subagentResult');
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
  const hasDetail = legacyBatch || !!(tail?.length || events.length || summary || stats || transcript.length || c?.taskPrompt || c?.taskPromptMissing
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
          {active && !wait && <AgentOrbitRing />}
        </span>
        <span className="min-w-0 flex-1 truncate text-ui text-ink">{legacyBatch ? legacyMembers.join(' · ') : msg.title || t('subagentTask')}</span>
        {/* 类别徽标：子代理类型（Explore/Reviewer/…），无 agentType 的旧卡零变化。 */}
        {!legacyBatch && roleBadge && <span className="shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-soft">{roleBadge.icon} {roleBadge.label}</span>}
        {!legacyBatch && modelBadge &&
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
        {!legacyBatch && active && c?.retry && (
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
        {!(sub?.runEpoch !== undefined && (sub?.transcriptIds?.length ?? 0) === 0) &&
          (transcript.length > 0 || !!c?.taskPrompt) && (
          <Tip content={t('subagentExpand')}>
            <span
              role="button"
              tabIndex={0}
              aria-label={t('subagentExpand')}
              onClick={(e) => {
                e.stopPropagation();
                // 大窗本体由消息流层的 ExecTranscriptModalHost 渲染（跨卡片折叠存活）——
                // 本卡被折进 `Worked for` 后大窗照旧开着，修「完成后弹窗被自动关掉」。
                openExecTranscript({ sessionId, msgId: msg.id, kind: 'task', ...(sub?.transcriptIds?.[0] !== undefined ? { agentId: sub.transcriptIds[0] } : {}), label: legacyBatch ? (legacyMembers[0] ?? t('subagentTask')) : (msg.title || t('subagentTask')) });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  openExecTranscript({ sessionId, msgId: msg.id, kind: 'task', ...(sub?.transcriptIds?.[0] !== undefined ? { agentId: sub.transcriptIds[0] } : {}), label: legacyBatch ? (legacyMembers[0] ?? t('subagentTask')) : (msg.title || t('subagentTask')) });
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
        {legacyBatch ? (
          <>
            {/* 卡级诚实性说明保留（不是 last-writer 单成员字段）。 */}
            {c?.bgTracking === 'detached' && (
              <p className="px-3 py-2 text-[11px] leading-5 text-ink-faint">{t('subagentDetachedNote')}</p>
            )}
            {c?.bgFallbackSettled && (
              <p className="px-3 py-2 text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>
            )}
            <TaskLegacyMembers sessionId={sessionId} msgId={msg.id} members={legacyMembers} active={active} />
          </>
        ) : (
          <>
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
            {showResult && summary && !briefOnly && (
              /* 摘要段：走与「任务」段**同一个** SubagentSection（markdown + 左缘强调条 +
                超阈值默认收起），不再就地手写第二份 —— 结果正文同样没有尺寸上限（数据层
                已整体去截断，一条可到 MB 级），就地平铺会全量解析挂载。 */
              <SubagentSection
                label={resultLabel}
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
            {showResult && summary && !briefOnly && (
              /* 摘要段：与「有转录」分支**同一件**（`SubagentSection` 的 `bare` 档 —— 本分支
                 外面已有面板容器，跳过它的 chrome 以免双层 padding/border）。此前这里是就地
                 手写的第二份 markdown 块：结果正文没有尺寸上限（数据层已整体去截断），平铺即
                 全量解析挂载（对抗复核点名的漏网）。`bare` 档同样带「超阈值默认收起」。
                 本分支 `transcript.length === 0` → `shouldRenderSubagentResult` 的转录覆盖判据恒 false，
                 `briefOnly` 是本支唯一额外门控。 */
              <SubagentSection
                bare
                label={resultLabel}
                text={summary}
                sessionId={sessionId}
              />
            )}
          </div>
        )}
          </>
        )}
      </Collapsible>
      <ToolImages images={c?.images} />
    </div>
  );
}

/** 动态工作流聚合卡已整体搬到 `./WorkflowCard`（设计 R16 / B9*）。本模块保留同名
 *  re-export 维持既有公开面：`WorkflowRail`、`MessageList` 与既有单测仍从这里取
 *  （契约 202「禁止半迁移」—— 单实现，无第二份定义）。本文件的调用点用上面的同名 import。 */
export { WorkflowCard };

// ------------------------------------------------------- file type icons
// 图标映射（FILE_ICONS + FileTypeIcon）已整体外移到 `./FileTypeIcon`（契约 448/452）；
// 本模块只 re-export 公开面，见文件头 import 区。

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
