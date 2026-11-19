/**
 * SkillProposalCard — 移动端技能提案审核卡（桌面 SkillProposalCard 同构）。
 *
 * 引擎一次产出 1–3 条提案（`msg.skillProposals.items`），每条是完整 SKILL.md 原文 +
 * name/kind/description/evidence。本卡是手机端唯一审核入口：
 *   · 列表：名称 / 新建或改进 / improvement 的覆盖目标 / 用途 / 证据（info 图标 + 计数）；
 *   · 详情：贴底大抽屉（85vh、footer 吸底、safe-area），Preview 走 Markdown、
 *     Source 走 SKILL.md 原文（全文不截断，契约 225）；
 *   · 保存：走主进程权威 RPC `skill.proposalSave`（只传 messageId + index，提案正文由
 *     主进程回读消息库）；improvement 覆盖既有技能，故要求**两击确认**。
 *
 * 只读边界：赛马角色会话（无人值守泳道）通过 `MessageBodyFetcherContext` 识别
 * （泳道没有 session.messageBody），**隐藏保存按钮**；终态不是 completed 时同样禁用。
 * SKILL.md 超阈值时投影层只带 `skillMdDeferred`，展开详情时经 messageBody 取回全文。
 *
 * 不做的（v1 明确边界）：卡片内编辑、improvement diff、自动保存、账号/云端保存。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronRight, Info, Lightbulb, RefreshCw, Save, X } from 'lucide-react';

import type {
  RemoteSkillProposalItem,
  RemoteSkillProposalSaveResult,
  RemoteSkillProposalStatusResult,
  SkillTargetId,
} from '../rpc/protocol';
import { rebuildSkillMd, splitSkillFrontmatter } from '@shared/skillProposal';
import type { SkillProposalSaveRequest, SkillProposalStatusRequest } from '@shared/ipc';
import {
  useSkillProposalController,
  type SkillProposalLabels,
} from '@shared-ui/hooks/useSkillProposalController';
import { useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { haptics } from '../services/haptics';
import { client, useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { Md } from './MdBody';
import { useMessageBodyFetcher, useSessionId } from './sessionScope';
import { Sheet } from './Sheet';
import { useMessageBody, type ToolCallMsg } from './useToolBody';

/** 默认投影目标（与桌面默认一致；手机端 v1 不提供多目标勾选）。 */
const DEFAULT_TARGETS: SkillTargetId[] = ['claude'];

export function SkillProposalCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const sessionId = useSessionId();
  // 赛马/无人值守泳道：MessageBodyFetcherContext 只在泳道内提供（race.messageBody）。
  // 该泳道不提供保存通道，卡片按只读呈现（隐藏保存按钮，不调用 RPC）。
  const laneFetch = useMessageBodyFetcher();
  const readOnly = !!laneFetch;
  const { body, loading: bodyLoading, ensure } = useMessageBody(msg);

  const [evidenceOpen, setEvidenceOpen] = useState<Set<number>>(() => new Set());
  const [bodyFailed, setBodyFailed] = useState(false);
  /** 已为哪个提案发起过正文取回（防 effect 在 lane fetch 未落库时反复触发）。 */
  const bodyRequestedFor = useRef<number | null>(null);

  const projected = msg.skillProposals?.items;
  /** 把 messageBody 取回的 `skillMd` 合回列表（投影层只 defer 正文，元数据恒内联）。 */
  const items = useMemo<RemoteSkillProposalItem[]>(() => {
    return (projected ?? []).map((p, index) => {
      if (!p.skillMd && p.skillMdDeferred) {
        const full = body?.skillProposals?.items?.[index];
        if (full?.skillMd) return { ...p, skillMd: full.skillMd };
      }
      return p;
    });
  }, [projected, body]);

  const labels: SkillProposalLabels = useMemo(
    () => ({
      scopeManaged: t('skillProposalScopeManaged'),
      scopeProject: t('skillProposalScopeProject'),
      scopeGlobal: t('skillProposalScopeGlobal'),
      saveFailed: (msgText) => t('skillProposalSaveFailed', { msg: msgText }),
      conflictName: t('skillProposalConflictName'),
      managerOff: t('skillProposalManagerOff'),
      staleTarget: t('skillProposalStaleTarget'),
      notWritable: t('skillProposalNotWritable'),
      readOnly: t('skillProposalReadOnly'),
      notCompleted: t('skillProposalNotCompleted'),
      checking: t('skillProposalChecking'),
      statusUnavailable: t('skillProposalStatusUnavailable'),
      stateUnknown: t('skillProposalStateUnknown'),
      stateUnknownChip: t('skillProposalStateUnknownChip'),
      saved: t('skillProposalSaved'),
      savedTo: (path) => t('skillProposalSavedTo', { path }),
      driftWarning: t('skillProposalDriftWarning'),
      managedProjection: t('skillProposalManagedProjection'),
      notFound: t('skillProposalNotFound'),
      targetMissing: t('skillProposalTargetMissing'),
      invalidProposal: t('skillProposalInvalidProposal'),
      failed: t('skillProposalFailed'),
      saving: t('skillProposalSaving'),
      save: t('skillProposalSave'),
      confirmOverwrite: (name) => t('skillProposalConfirmOverwrite', { name }),
      saveAgain: (name) => t('skillProposalSaveAgain', { name }),
      overwrite: (name) => t('skillProposalOverwrite', { name }),
      stateConflict: t('skillProposalStateConflict'),
      stateReady: t('skillProposalStateReady'),
      stateChecking: t('skillProposalStateChecking'),
      stateUnsupported: t('skillProposalStateUnsupported'),
    }),
    [t],
  );

  const fetchStatus = useCallback(
    (req: SkillProposalStatusRequest) =>
      client.call<RemoteSkillProposalStatusResult>('skill.proposalStatus', req, 30_000),
    [],
  );
  const saveProposal = useCallback(
    (req: SkillProposalSaveRequest) =>
      client.call<RemoteSkillProposalSaveResult>('skill.proposalSave', req, 120_000),
    [],
  );

  const {
    open,
    setOpen,
    detail,
    setDetail,
    lastDetail,
    tab,
    setTab,
    busy,
    armed,
    rechecking,
    error,
    setError,
    active,
    failed,
    canceled,
    recheck,
    scheduleFocusRecheck,
    statusOf,
    canSaveItem,
    onSaveClick,
    saveLabel,
    statusHint,
    headerChip,
  } = useSkillProposalController({
    items,
    sessionId: sessionId ?? '',
    messageId: msg.id,
    msgStatus: msg.status,
    fallbackSettled: msg.bgFallbackSettled,
    readOnly,
    hasSession: !!sessionId,
    defaultTargets: DEFAULT_TARGETS,
    labels,
    fetchStatus,
    saveProposal,
    onArm: () => haptics.impact('light'),
    onSaveConfirm: () => haptics.impact('medium'),
    onSaveSuccess: (message) => {
      haptics.notification('success');
      useRemoteStore.getState().showToast(message);
    },
    onSaveError: (message) => {
      useRemoteStore.getState().showToast(message);
    },
  });

  // 回前台/窗口聚焦重查（500ms 去抖，避免 focus 与 visibilitychange 双触发）。
  useEffect(() => {
    let cancel: (() => void) | undefined;
    const bump = (): void => {
      cancel?.();
      cancel = scheduleFocusRecheck();
    };
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') bump();
    };
    window.addEventListener('focus', bump);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', bump);
      document.removeEventListener('visibilitychange', onVisible);
      cancel?.();
    };
  }, [scheduleFocusRecheck]);

  const loadBody = async (): Promise<void> => {
    const ok = await ensure();
    setBodyFailed(!ok);
  };

  const openDetail = (index: number): void => {
    haptics.impact('light');
    setDetail(index);
    setTab('preview');
    setError(null);
    setBodyFailed(false);
  };

  // 详情打开期间按「正文仍未到手」重估取回：tool_use 阶段 skillMd 可能随帧内联，
  // 收卡后同一条提案会切换成 skillMdDeferred（超阈值）。若只在 openDetail 时取一次，
  // 这种在途切换会永久停在「正在取回 SKILL.md…」（没有请求在飞、也没有重试入口）。
  useEffect(() => {
    if (detail === null) return;
    const p = items[detail];
    if (!p || p.skillMd || !p.skillMdDeferred) return;
    if (bodyLoading || bodyFailed) return;
    if (bodyRequestedFor.current === detail) return;
    bodyRequestedFor.current = detail;
    void loadBody();
    // loadBody 依赖 ensure/body；只在「打开 + 正文缺失 + 非在途」时触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, items, bodyLoading, bodyFailed]);

  // 契约 42：详情贴底抽屉必须消费系统返回键；遮罩点击不得误关（dismissable=false）。
  useBackIntercept(detail !== null, () => setDetail(null), { modal: 'skill-proposal-detail' });

  const toggleEvidence = (index: number): void => {
    haptics.impact('light');
    setEvidenceOpen((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const shownIndex = detail ?? lastDetail.current;
  const detailProposal = shownIndex !== null ? items[shownIndex] : undefined;
  const detailSkillMd = detailProposal?.skillMd ?? '';
  // `|| skillMd` 回退会把「只有 frontmatter」的原文当正文渲染；split 在无 frontmatter
  // 时本来就返回全文，空正文应走空态提示。
  const detailBody = detailSkillMd ? splitSkillFrontmatter(detailSkillMd).body.trim() : '';
  const detailSource = detailProposal && detailSkillMd
    ? rebuildSkillMd(detailProposal.name, detailProposal.description, detailSkillMd)
    : '';
  const detailHint = shownIndex !== null ? statusHint(shownIndex) : null;
  /** 失败正文同样可能被投影层 defer（终态超阈值只带 detailDeferred）。 */
  const failureDetail = msg.detail ?? body?.detail;
  const failureDeferred = !!msg.detailDeferred && !failureDetail;

  return (
    <div
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active ? 'border-accent/30 bg-bg-panel' : 'border-line bg-bg-panel/60'
      }`}
    >
      <div className="flex items-center gap-2.5 px-3 py-2.5">
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setOpen((v) => !v);
          }}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${active ? 'bg-accent/10 text-accent' : failed ? 'bg-err/10 text-err' : 'bg-bg-hover text-ink-faint'}`}>
            {active ? <BrandSpinner size={12} /> : <Lightbulb size={12} />}
          </span>
          <span className="truncate text-[13px] font-semibold leading-tight text-ink">{t('skillProposalTitle')}</span>
          {items.length > 0 && (
            <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-faint">
              {t('skillProposalCount', { n: items.length })}
            </span>
          )}
          {headerChip && (
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] leading-[14px] ${
                headerChip.tone === 'ok'
                  ? 'bg-ok/10 text-ok'
                  : headerChip.tone === 'warn'
                    ? 'bg-warn/10 text-warn'
                    : 'bg-bg-active/70 text-ink-faint'
              }`}
            >
              {headerChip.text}
            </span>
          )}
          {msg.bgFallbackSettled && <span className="shrink-0 text-[10.5px] text-ink-faint">{t('subagentMemberUnknown')}</span>}
          {failed && <span className="shrink-0 text-[10.5px] text-err">{t('skillProposalFailed')}</span>}
          {canceled && <span className="shrink-0 text-[10.5px] text-ink-faint">{t('skillProposalCanceled')}</span>}
        </button>
        {!readOnly && msg.status === 'completed' && items.length > 0 && (
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              recheck();
            }}
            disabled={rechecking || busy !== null}
            aria-label={t('skillProposalRecheck')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint active:bg-bg-hover disabled:opacity-40"
          >
            <RefreshCw size={14} className={rechecking ? 'animate-spin' : ''} />
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setOpen((v) => !v);
          }}
          aria-label={open ? t('collapse') : t('expand')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint active:bg-bg-hover"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
      </div>

      {open && (
        <div className="space-y-2 border-t border-line/60 bg-bg-panel/40 px-3 py-2.5">
          {items.length === 0 ? (
            <div className="whitespace-pre-wrap break-words py-1 text-[11.5px] leading-[17px] text-ink-faint">
              {active ? t('skillProposalLoading') : failed || canceled ? msg.detail || t('skillProposalFailed') : t('skillProposalEmpty')}
            </div>
          ) : (
            items.map((proposal, index) => {
              const disabled = !canSaveItem(index);
              const state = statusOf(index);
              const hint = statusHint(index);
              const toneClass =
                hint?.tone === 'err' ? 'text-err' : hint?.tone === 'warn' ? 'text-warn' : 'text-ink-faint';
              const evOpen = evidenceOpen.has(index);
              return (
                <div key={`${proposal.name}:${index}`} className="rounded-lg bg-bg-panel/50 px-2.5 py-2">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] leading-[18px] text-ink">{proposal.name}</span>
                    <span className="shrink-0 rounded-full border border-line px-1.5 py-0.5 text-[9.5px] leading-[11px] text-ink-faint">
                      {proposal.kind === 'improvement' ? t('skillProposalImprove') : t('skillProposalNew')}
                    </span>
                    {proposal.kind === 'improvement' && proposal.target && (
                      <span className="min-w-0 max-w-[45%] shrink truncate font-mono text-[10px] leading-[14px] text-ink-faint">→ {proposal.target}</span>
                    )}
                    {!!proposal.evidence?.length && (
                      <button
                        type="button"
                        onClick={() => toggleEvidence(index)}
                        aria-expanded={evOpen}
                        className="flex shrink-0 items-center gap-1 self-center rounded-md px-1.5 py-1 text-[10px] leading-[14px] text-ink-faint active:bg-bg-hover"
                      >
                        <Info size={11} />
                        {t('skillProposalEvidence', { n: proposal.evidence.length })}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => openDetail(index)}
                      className="shrink-0 self-center rounded-md px-2 py-1.5 text-[11.5px] leading-[16px] text-ink-soft active:bg-bg-hover"
                    >
                      {t('skillProposalPreview')}
                    </button>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => onSaveClick(index)}
                        disabled={disabled}
                        className={`flex shrink-0 items-center gap-1 self-center rounded-md px-2 py-1.5 text-[11.5px] leading-[16px] transition disabled:cursor-not-allowed disabled:opacity-40 ${
                          armed === index
                            ? 'bg-warn/10 text-warn active:bg-warn/20'
                            : state?.state === 'saved'
                              ? 'text-ok'
                              : state?.state === 'drifted' || state?.state === 'conflict'
                                ? 'text-warn'
                                : 'text-ink-soft active:bg-bg-hover'
                        }`}
                      >
                        {busy === index ? (
                          <BrandSpinner size={11} />
                        ) : state?.state === 'saved' ? (
                          <Check size={11} />
                        ) : state?.state === 'drifted' || state?.state === 'conflict' ? (
                          <AlertTriangle size={11} />
                        ) : (
                          <Save size={11} />
                        )}
                        {saveLabel(proposal, index)}
                      </button>
                    )}
                  </div>
                  <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-[17px] text-ink-soft">{proposal.description}</div>
                  {hint && <div className={`mt-0.5 whitespace-pre-wrap break-words text-[10.5px] leading-4 ${toneClass}`}>{hint.text}</div>}
                  {evOpen && !!proposal.evidence?.length && (
                    <div className="mt-1.5 space-y-1 rounded-md bg-bg-input/50 px-2 py-1.5">
                      <div className="text-[10px] font-semibold text-ink-faint">{t('skillProposalEvidenceTitle')}</div>
                      {proposal.evidence.map((path) => (
                        <div key={path} className="break-all font-mono text-[10.5px] leading-4 text-ink-faint">
                          {path}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
          {failed && items.length > 0 && (failureDetail || failureDeferred) && (
            <div className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md bg-err/5 px-2 py-1.5 font-mono text-[10.5px] leading-4 text-err">
              {failureDetail ?? (
                <button type="button" onClick={() => void loadBody()} className="rounded-md px-1.5 py-0.5 active:bg-bg-hover">
                  {bodyLoading ? t('skillProposalBodyLoading') : t('skillProposalRetry')}
                </button>
              )}
            </div>
          )}
          {error && <div className="whitespace-pre-wrap break-words text-[11px] leading-4 text-err">{error}</div>}
          {readOnly && items.length > 0 && <div className="text-[10.5px] leading-4 text-ink-faint">{t('skillProposalReadOnly')}</div>}
          {!readOnly && items.length > 0 && msg.status !== 'completed' && !active && (
            <div className="text-[10.5px] leading-4 text-ink-faint">{t('skillProposalSaveDisabled')}</div>
          )}
        </div>
      )}

      <Sheet
        open={detail !== null}
        onClose={() => setDetail(null)}
        dismissable={false}
        dock
        portal
        cardClassName="h-[85vh] max-h-[88vh] flex flex-col p-0"
      >
        {detailProposal && shownIndex !== null && (
          <>
            <div className="shrink-0 border-b border-line/60 px-4 pb-2.5 pt-3">
              <div className="flex items-start gap-2">
                <Lightbulb size={16} className="mt-0.5 shrink-0 text-accent" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="break-all font-mono text-[13px] font-semibold text-ink">{detailProposal.name}</span>
                    <span className="rounded-full border border-line px-1.5 py-0.5 text-[9.5px] leading-[11px] text-ink-faint">
                      {detailProposal.kind === 'improvement'
                        ? t('skillProposalImproveTarget', { name: detailProposal.target ?? detailProposal.name })
                        : t('skillProposalNew')}
                    </span>
                  </div>
                  <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-[17px] text-ink-soft">{detailProposal.description}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setDetail(null)}
                  aria-label={t('skillProposalClose')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 px-4 py-2">
              {(['preview', 'source'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => {
                    haptics.selection();
                    setTab(k);
                  }}
                  aria-pressed={tab === k}
                  className={`rounded-full px-3 py-1 text-[11.5px] leading-[16px] transition ${
                    tab === k ? 'bg-bg-active text-ink' : 'text-ink-faint active:bg-bg-hover'
                  }`}
                >
                  {k === 'preview' ? t('skillProposalPreview') : t('skillProposalSource')}
                </button>
              ))}
              <span className="min-w-0 flex-1" />
              <span className="truncate text-[10px] leading-4 text-ink-faint">{t('skillProposalFrontmatterHint')}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-3 scroll-quiet">
              {!detailSkillMd ? (
                <div className="flex flex-col items-center gap-2 py-8 text-[11.5px] text-ink-faint">
                  {bodyLoading ? (
                    <>
                      <BrandSpinner size={14} />
                      {t('skillProposalBodyLoading')}
                    </>
                  ) : bodyFailed ? (
                    <>
                      {t('skillProposalBodyFailed')}
                      <button
                        type="button"
                        onClick={() => {
                          setBodyFailed(false);
                          void loadBody();
                        }}
                        className="flex items-center gap-1 rounded-md bg-bg-hover px-2.5 py-1 text-ink-soft active:bg-bg-active"
                      >
                        <RefreshCw size={11} />
                        {t('skillProposalRetry')}
                      </button>
                    </>
                  ) : (
                    t('skillProposalBodyLoading')
                  )}
                </div>
              ) : tab === 'preview' ? (
                detailBody ? (
                  <Md text={detailBody} />
                ) : (
                  <div className="text-[11.5px] text-ink-faint">{t('skillProposalEmptyBody')}</div>
                )
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-[17px] text-ink-soft">{detailSource}</pre>
              )}
            </div>

            {!!detailProposal.evidence?.length && (
              <div className="shrink-0 border-t border-line/60 px-4 py-2">
                <div className="mb-1 text-[10px] font-semibold text-ink-faint">{t('skillProposalEvidenceTitle')}</div>
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  {detailProposal.evidence.map((path) => (
                    <span key={path} className="break-all font-mono text-[10.5px] leading-4 text-ink-faint">
                      {path}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div className="shrink-0 border-t border-line/60 px-4 py-3">
              {error && <div className="mb-2 whitespace-pre-wrap break-words text-[11px] leading-4 text-err">{error}</div>}
              <div className="flex items-center gap-2">
                {readOnly ? (
                  <span className="min-w-0 flex-1 text-[10.5px] leading-4 text-ink-faint">{t('skillProposalReadOnly')}</span>
                ) : (
                  <span
                    className={`min-w-0 flex-1 text-[10.5px] leading-4 ${
                      detailHint?.tone === 'err'
                        ? 'text-err'
                        : detailHint?.tone === 'warn'
                          ? 'text-warn'
                          : 'text-ink-faint'
                    }`}
                  >
                    {detailHint?.text ?? ''}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setDetail(null)}
                  className="rounded-lg px-3 py-2 text-[12px] text-ink-soft active:bg-bg-hover"
                >
                  {t('skillProposalClose')}
                </button>
                {!readOnly && (
                  <button
                    type="button"
                    onClick={() => onSaveClick(shownIndex)}
                    disabled={!canSaveItem(shownIndex) || busy !== null}
                    className={`flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-[12px] font-medium text-white transition active:opacity-80 disabled:cursor-not-allowed disabled:opacity-40 ${
                      armed === shownIndex ? 'bg-warn' : 'bg-accent'
                    }`}
                  >
                    {busy === shownIndex ? (
                      <BrandSpinner size={12} />
                    ) : statusOf(shownIndex)?.state === 'saved' ? (
                      <Check size={12} />
                    ) : statusOf(shownIndex)?.state === 'drifted' || statusOf(shownIndex)?.state === 'conflict' ? (
                      <AlertTriangle size={12} />
                    ) : (
                      <Save size={12} />
                    )}
                    {saveLabel(detailProposal, shownIndex)}
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </Sheet>
    </div>
  );
}
