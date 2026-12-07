/**
 * TaskCard — 子代理（task）进度卡：运行中左侧金色星环公转绕转，展开看尾部输出/过程流，
 * 完成后显示 yield 摘要，去 Delegating/Done/免审批。
 *
 * 与 `WorkflowCard` 同置于组件壳层（不进 `stream/leaves/`）：卡内渲染 `SubagentTranscript`
 * 与触发 `openExecTranscript`，而 `test/streamKernel.imports.test.ts` 将 `SubagentTranscript`
 * 列为 `stream/leaves/` 的禁止壳依赖（避免与 TranscriptItem 成环）。
 */

import { useEffect, useRef, useState } from 'react';
import { Bot, ChevronDown, ChevronRight, CircleCheck, Hourglass, Maximize2 } from 'lucide-react';

import { deriveTaskCardViewModel, type TaskCardTerminalBadge } from '@shared/taskCardViewModel';
import { isToolCallActive } from '@shared/toolCallActivity';
import { TASK_EXEC_BADGE_KEYS } from '@shared/taskExecBadge';
import type { SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import { resolveTaskCardAvatarPresentation, resolveXAgentCardEngine } from '@shared/xagentCardEngine';
import { useT } from '../i18n';
import { MOTION_PANE, resolveMotionMs } from '../lib/motionTokens';
import { openExecTranscript } from '../store/execTranscriptStore';
import { AgentOrbitRing } from './AgentOrbitRing';
import { EngineIcon } from './EngineIcon';
import { SubagentLivenessChip } from './SubagentLivenessChip';
import { SubagentNameBadge } from './SubagentNameBadge';
import { SubagentSection, SubagentStats, SubagentTranscript } from './SubagentTranscript';
import { TaskLegacyMembers } from './TaskLegacyMembers';
import { Tip } from './Tip';
import { Collapsible } from './stream/leaves/Collapsible';
import { ToolImages } from './stream/leaves/ToolImages';

const TERMINAL_TEXT_CLASS: Record<Exclude<TaskCardTerminalBadge, 'none'>, string> = {
  done: 'inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium subagent-done-text',
  unknown: 'shrink-0 text-[11.5px] text-ink-faint',
  failed: 'shrink-0 text-[11.5px] font-medium text-err',
  canceled: 'shrink-0 text-[11.5px] text-ink-faint',
};

export function TaskCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const c = msg.content;
  const active = isToolCallActive(msg);
  const tail = c?.progress?.tail;
  const events = c?.progress?.events ?? [];
  const inlineTranscript = c?.progress?.transcript;
  const transcriptRef = c?.progress?.transcriptRef;
  const isLegacyBatch = (c?.subagent?.transcriptIds?.length ?? 0) > 1;
  const needsDeferredFetch = Boolean(!isLegacyBatch && transcriptRef && (!inlineTranscript || inlineTranscript.length === 0));
  const deferredIdentity = `${sessionId}|${msg.id}|e${c?.subagent?.runEpoch ?? 1}|w${c?.subagent?.wave ?? 1}|n${c?.progress?.transcriptCount ?? 0}`;
  const [deferredState, setDeferredState] = useState<{
    identity: string;
    ref: string;
    status: 'loading' | 'loaded' | 'error';
    entries: readonly SubagentTranscriptEntry[];
  } | null>(null);
  const loadedMetaRef = useRef<{ identity: string; ref: string; retryNonce: number } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  // 展开终态外置转录卡时按需经 IPC 取回全文（零截断）；收起完成动画后释放引用避免常驻堆膨胀。
  // 后台一次性瘦身把哨兵 '__inline__' 换成真实侧车 hash 时（同 identity），承接已加载结果，避免闪烁重拉。
  useEffect(() => {
    if (!needsDeferredFetch || !transcriptRef) {
      loadedMetaRef.current = null;
      setDeferredState(null);
      return;
    }
    if (!open) return;
    const prevMeta = loadedMetaRef.current;
    if (
      prevMeta &&
      prevMeta.retryNonce === retryNonce &&
      prevMeta.identity === deferredIdentity &&
      (prevMeta.ref === transcriptRef || prevMeta.ref === '__inline__')
    ) {
      return;
    }
    const fetchFn = window.cyberslots?.sessionMessageTranscript;
    if (!fetchFn) {
      loadedMetaRef.current = null;
      setDeferredState({ identity: deferredIdentity, ref: transcriptRef, status: 'error', entries: [] });
      return;
    }
    let cancelled = false;
    setDeferredState({ identity: deferredIdentity, ref: transcriptRef, status: 'loading', entries: [] });
    void fetchFn(sessionId, msg.id)
      .then((entries) => {
        if (cancelled) return;
        if (entries && entries.length > 0) {
          loadedMetaRef.current = { identity: deferredIdentity, ref: transcriptRef, retryNonce };
          setDeferredState({ identity: deferredIdentity, ref: transcriptRef, status: 'loaded', entries });
        } else {
          loadedMetaRef.current = null;
          setDeferredState({ identity: deferredIdentity, ref: transcriptRef, status: 'error', entries: [] });
        }
      })
      .catch(() => {
        if (cancelled) return;
        loadedMetaRef.current = null;
        setDeferredState({ identity: deferredIdentity, ref: transcriptRef, status: 'error', entries: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [open, needsDeferredFetch, deferredIdentity, transcriptRef, sessionId, msg.id, retryNonce]);

  useEffect(() => {
    if (open || !deferredState) return;
    const timer = setTimeout(() => {
      if (typeof window === 'undefined') return;
      loadedMetaRef.current = null;
      setDeferredState(null);
    }, resolveMotionMs(MOTION_PANE, 200) + 60);
    return () => clearTimeout(timer);
  }, [open, deferredState]);

  const deferredMatches = Boolean(
    deferredState &&
      transcriptRef &&
      deferredState.identity === deferredIdentity &&
      (deferredState.ref === transcriptRef || deferredState.ref === '__inline__'),
  );
  const loadedDeferred =
    deferredMatches && deferredState?.status === 'loaded' ? deferredState.entries : undefined;
  const deferredLoading =
    needsDeferredFetch && (!deferredMatches || deferredState?.status === 'loading');
  const deferredError =
    needsDeferredFetch && deferredMatches && deferredState?.status === 'error';
  const transcript = inlineTranscript?.length ? inlineTranscript : (loadedDeferred ?? []);
  const summary = c?.text;
  const wait = c?.bgWait === true;
  const sub = c?.subagent;
  const progressLine = c?.progress?.line;
  const activity = c?.progress?.activity;
  const {
    legacyMembers,
    legacyBatch,
    briefInBubble,
    briefOnly,
    showResult,
    resultLabelKey,
    terminalBadge,
    execBadge,
    modelBadge,
    inferredSource,
    modelInferred,
    modelDrift,
    roleBadge,
    statsMissing,
    settledStats,
    expandedStats,
    hasDetail,
    showSweep,
    hasZoom,
  } = deriveTaskCardViewModel({
    title: msg.title,
    status: msg.status,
    active,
    open,
    wait,
    receipt: c?.receipt,
    background: c?.background,
    bgTracking: c?.bgTracking,
    bgFallbackSettled: c?.bgFallbackSettled,
    taskPrompt: c?.taskPrompt,
    taskPromptMissing: c?.taskPromptMissing,
    summary,
    durationMs: msg.durationMs,
    progressLine,
    activity,
    eventsCount: events.length,
    tailLength: tail?.length ?? 0,
    transcript,
    transcriptDeferred: needsDeferredFetch && loadedDeferred === undefined,
    subagent: sub,
  });
  const resultLabel = t(resultLabelKey);
  const xagentEngine = resolveXAgentCardEngine(msg.toolName, sub?.agentType);
  const avatar = resolveTaskCardAvatarPresentation({
    active,
    terminalBadge,
    wait,
    xagentEngine,
  });
  return (
    <div className={`subagent-card-shell overflow-hidden rounded-lg border transition ${active ? 'border-accent/35' : 'border-line'}`}>
      <button
        onClick={() => hasDetail && setOpen(!open)}
        className={`flex w-full items-center gap-2 px-3 py-2 text-left ${showSweep ? 'card-sweep' : ''} ${hasDetail ? 'hover:bg-bg-hover' : 'cursor-default'}`}
      >
        {/* 左侧图标：子代理卡为 Bot + 执行态微型金色星环公转绕转（跨引擎子代理卡换成目标引擎字形 + A1 中性圆片分层）；
            等待卡为沙漏（等待中翻转、终态静止，都不套子代理星环）。 */}
        <span
          className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${avatar.slotClass}`}
          aria-hidden
        >
          {wait ? (
            <Hourglass size={12} className={active ? 'hourglass-flip text-accent' : undefined} />
          ) : xagentEngine ? (
            <EngineIcon engine={xagentEngine} size={12} className={avatar.iconClass} />
          ) : (
            <Bot size={12} className={active ? 'text-accent' : undefined} />
          )}
          {active && !wait && <AgentOrbitRing />}
        </span>
        <span className="min-w-0 flex-1 truncate text-ui text-ink">{legacyBatch ? legacyMembers.join(' · ') : msg.title || t('subagentTask')}</span>
        {/* 子代理名（dsh catalog v3）：条件与样式收在叶子件里（arch-budget 棘轮）。 */}
        <SubagentNameBadge name={sub?.name} legacy={legacyBatch} />
        {/* 类别徽标：子代理类型（Explore/Reviewer/…），已换上引擎图标的 xagent 卡不再复读引擎短名。 */}
        {!legacyBatch && !xagentEngine && roleBadge && <span className="shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-soft">{roleBadge.icon} {roleBadge.label}</span>}
        {!legacyBatch && modelBadge &&
          (modelDrift ? (
            <Tip content={t('subagentModelDriftTip', { configured: sub?.configured ?? '', actual: modelBadge })}>
              <span className="subagent-model-badge shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-soft">
                {sub?.configured} → {modelBadge}
              </span>
            </Tip>
          ) : modelInferred ? (
            <Tip content={t(inferredSource === 'configured' ? 'subagentModelConfiguredTip' : 'subagentModelInheritedTip')}>
              <span className="subagent-model-badge shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-faint">≈ {modelBadge}</span>
            </Tip>
          ) : (
            <Tip content={modelBadge} onlyOverflow>
              <span className="subagent-model-badge shrink-0 rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-soft">{modelBadge}</span>
            </Tip>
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
        {terminalBadge !== 'none' && (
          <span
            data-badge="subagent-terminal"
            data-badge-kind={terminalBadge}
            className={TERMINAL_TEXT_CLASS[terminalBadge]}
          >
            {terminalBadge === 'done' && <CircleCheck size={12} className="shrink-0" />}
            {terminalBadge === 'done'
              ? t('workflowDone')
              : terminalBadge === 'unknown'
                ? t('subagentMemberUnknown')
                : terminalBadge === 'failed'
                  ? 'Failed'
                  : 'Canceled'}
          </span>
        )}
        {hasDetail &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint" />
          ))}
        {/* ⤢ 放大：与「展开」解耦（展开是就地内嵌，放大进全屏只读模态）。 */}
        {hasZoom && (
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
      {!active && !open && settledStats && (
        <div
          data-subagent-footer="settled"
          className="border-t border-line/60 bg-bg-panel px-3 py-1.5"
        >
          <SubagentStats stats={settledStats} compact />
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
        {needsDeferredFetch && loadedDeferred === undefined ? (
          <>
            {c?.taskPrompt ? (
              <SubagentTranscript
                entries={[]}
                closed={!active}
                taskPrompt={c.taskPrompt}
                taskPromptTruncated={c.taskPromptTruncated}
                stats={expandedStats}
                sessionId={sessionId}
              />
            ) : null}
            <div className="border-t border-line bg-bg-panel px-3 py-2">
              {!c?.taskPrompt && expandedStats && (
                <div className="mb-2">
                  <SubagentStats stats={expandedStats} />
                </div>
              )}
              {deferredLoading ? (
                <p className="text-[11.5px] text-ink-faint">{t('loading')}</p>
              ) : deferredError ? (
                <div className="flex items-center gap-2 text-[11.5px] text-ink-faint">
                  <span>{t('workflowProcessUnavailable')}</span>
                  <button
                    type="button"
                    onClick={() => setRetryNonce((n) => n + 1)}
                    className="rounded px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                  >
                    {t('retry')}
                  </button>
                </div>
              ) : null}
            </div>
            {deferredError && showResult && summary && !briefOnly && (
              <SubagentSection label={resultLabel} text={summary} sessionId={sessionId} />
            )}
          </>
        ) : (transcript.length > 0 || !!c?.taskPrompt) ? (
          <>
            <SubagentTranscript entries={transcript} closed={!active} taskPrompt={c?.taskPrompt} taskPromptTruncated={c?.taskPromptTruncated} stats={expandedStats} sessionId={sessionId} />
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
            {expandedStats && (
              <div className="mb-2 border-b border-line pb-2">
                <SubagentStats stats={expandedStats} />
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
