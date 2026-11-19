/**
 * SkillProposalCard — Claude Code `ProposeSkills` 技能提案审核卡（桌面端）。
 *
 * 引擎一次产出 1–3 条提案（`content.skillProposals.items`），每条是**完整 SKILL.md**
 * 原文 + name/kind/description/evidence。本卡是用户唯一的审核入口：
 *   · 列表：名称 / 新建或改进 / improvement 的覆盖目标 / 用途 / 证据计数；
 *   · 详情：Preview（按 markdown 渲染正文）与 Source（SKILL.md 原文，全文不截断）；
 *   · 保存：走主进程权威链路 `skillProposalSave`（`messageId + index` 回读消息库，
 *     渲染层传的 name/skillMd 一律不被信任）；improvement 覆盖既有技能，故要求
 *     **两击确认**（第一次点击只进入待确认态，4s 内再点才真正保存）。
 *
 * 数据态约束：
 *   · 只有 tool_result 终态为 completed 才允许保存；pending/in_progress/failed/canceled
 *     一律禁用（failed = 引擎返回 is_error，此时内容不可信）；
 *   · 无结构化 `skillProposals`（历史消息 / 上游未解析）时退化为一行说明，不伪造内容；
 *   · 投影目标默认 `claude`，可在详情内多选；保存成功以主进程广播的 settings 为准。
 *
 * 不做的（v1 明确边界）：卡片内编辑 SKILL.md、improvement diff、自动保存、账号/云端保存。
 */

import { useEffect, useMemo } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronRight, Info, Lightbulb, RefreshCw, Save, X } from 'lucide-react';

import { SKILL_TARGET_IDS } from '@shared/extensionRegistry';
import type {
  SkillProposalSaveRequest,
  SkillProposalSaveResult,
  SkillProposalStatusRequest,
  SkillProposalStatusResult,
} from '@shared/ipc';
import { rebuildSkillMd, splitSkillFrontmatter } from '@shared/skillProposal';
import { ENGINE_LABELS } from '@shared/types';
import type { SkillTargetId, UnifiedMessage } from '@shared/types';
import {
  useSkillProposalController,
  type SkillProposalLabels,
} from '@shared-ui/hooks/useSkillProposalController';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { BrandSpinner } from './brand';
import DialogFrame, { COLUMN_DIALOG_WIDTH } from './DialogFrame';
import { MdRender } from './MdRender';
import { Tip } from './Tip';

type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/* ------------------------------------------------------------------ IPC 面
 * 保存通道由 preload 暴露的 `window.cyberslots.skillProposalSave` 提供；
 * 请求只带定位（sessionId / messageId / index / targets），提案正文由主进程
 * 回读消息库取得。逐 target 失败明细在失败结果的 `targets` 里如实回报。 */

type SkillProposalSaveFn = (req: SkillProposalSaveRequest) => Promise<SkillProposalSaveResult | undefined>;

function resolveSaveFn(): SkillProposalSaveFn | undefined {
  // preload 已提供该通道；仍按函数探测，避免旧构建 / 测试替身里缺方法时整卡崩掉。
  const api = typeof window !== 'undefined' ? window.cyberslots : undefined;
  const fn = api?.skillProposalSave;
  return typeof fn === 'function' ? fn.bind(api) : undefined;
}

type SkillProposalStatusFn = (
  req: SkillProposalStatusRequest,
) => Promise<SkillProposalStatusResult | undefined>;

function resolveStatusFn(): SkillProposalStatusFn | undefined {
  const api = typeof window !== 'undefined' ? window.cyberslots : undefined;
  const fn = api?.skillProposalStatus;
  return typeof fn === 'function' ? fn.bind(api) : undefined;
}

/** 状态查询兜底超时：网络盘/大项目扫描挂起时 fail-closed，不让按钮无限禁用。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('status query timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function targetLabel(t: ReturnType<typeof useT>, target: SkillTargetId): string {
  return target === 'generic' ? t('skillTargetGeneric') : (ENGINE_LABELS[target as keyof typeof ENGINE_LABELS] ?? target);
}

export function SkillProposalCard({ msg, sessionId }: { msg: ToolMsg; sessionId: string }): JSX.Element {
  const t = useT();
  const items = msg.content?.skillProposals?.items ?? [];
  const saveFn = useMemo(resolveSaveFn, []);
  const statusFn = useMemo(resolveStatusFn, []);
  const fetchStatus = useMemo(
    () => (statusFn ? (req: SkillProposalStatusRequest) => withTimeout(statusFn(req), 15_000) : undefined),
    [statusFn],
  );
  /** 赛马角色会话（无人值守泳道）：桌面 RaceLane 复用 MessageList 渲染本卡，
   *  必须与手机端 / RPC 同策只读（主进程 IPC 另有权威 raceId 守卫）。 */
  const raceLane = useChatStore((s) => !!s.sessions.find((m) => m.id === sessionId)?.raceId);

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

  const {
    open,
    setOpen,
    detail,
    setDetail,
    lastDetail,
    tab,
    setTab,
    targets,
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
    toggleTarget,
    onSaveClick,
    saveLabel,
    statusHint,
    headerChip,
  } = useSkillProposalController({
    items,
    sessionId,
    messageId: msg.id,
    msgStatus: msg.status,
    fallbackSettled: msg.content?.bgFallbackSettled,
    readOnly: raceLane,
    hasSession: true,
    labels,
    fetchStatus,
    saveProposal: saveFn,
    onSaveSuccess: (message) => showToast({ message, kind: 'success' }),
    onSaveError: (message) => showToast({ message, kind: 'error' }),
  });

  // 桌面窗口回到前台时重查（500ms 去抖，避免焦点/点击连续触发）。
  useEffect(() => {
    let cancel: (() => void) | undefined;
    const onFocus = (): void => {
      cancel?.();
      cancel = scheduleFocusRecheck();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      cancel?.();
    };
  }, [scheduleFocusRecheck]);

  const shownIndex = detail ?? lastDetail.current;
  const detailProposal = shownIndex !== null ? items[shownIndex] : undefined;
  // 无 frontmatter 时 split 的 body 就是全文；`|| skillMd` 回退会把「只有 frontmatter」
  // 的 SKILL.md 原文（name:/description:）当 Markdown 正文渲染，吞掉空正文提示。
  const detailBody = detailProposal ? splitSkillFrontmatter(detailProposal.skillMd).body.trim() : '';
  const detailSource = detailProposal ? rebuildSkillMd(detailProposal.name, detailProposal.description, detailProposal.skillMd) : '';
  const detailHint = shownIndex !== null ? statusHint(shownIndex) : null;

  return (
    <div
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active
          ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : failed || canceled
            ? 'border-line bg-bg-panel/50'
            : 'border-line bg-bg-panel/50'
      }`}
    >
      <div className="flex items-center gap-2.5 px-3.5 py-2.5">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
          <span
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
              active ? 'bg-accent/10 text-accent' : failed ? 'bg-err/10 text-err' : 'bg-bg-hover text-ink-faint'
            }`}
          >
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
          {msg.content?.bgFallbackSettled && <span className="shrink-0 text-[10.5px] text-ink-faint">{t('subagentMemberUnknown')}</span>}
          {failed && <span className="shrink-0 text-[10.5px] text-err">{t('skillProposalFailed')}</span>}
          {canceled && <span className="shrink-0 text-[10.5px] text-ink-faint">{t('skillProposalCanceled')}</span>}
        </button>
        {!raceLane && msg.status === 'completed' && items.length > 0 && (
          <button
            type="button"
            onClick={recheck}
            disabled={rechecking || busy !== null}
            aria-label={t('skillProposalRecheck')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-bg-hover disabled:opacity-40"
          >
            <RefreshCw size={12} className={rechecking ? 'animate-spin' : ''} />
          </button>
        )}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-bg-hover"
          aria-label={open ? t('reviewCollapse') : t('reviewExpand')}
        >
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      </div>

      {open && (
        <div className="space-y-2 border-t border-line/60 bg-bg-panel/40 px-3.5 py-2.5">
          {items.length === 0 ? (
            <div className="whitespace-pre-wrap break-words py-1 text-[11.5px] leading-[17px] text-ink-faint">
              {active ? t('skillProposalLoading') : failed || canceled ? msg.content?.text || t('skillProposalFailed') : t('skillProposalEmpty')}
            </div>
          ) : (
            items.map((proposal, index) => {
              const disabled = !canSaveItem(index);
              const state = statusOf(index);
              const hint = statusHint(index);
              const toneClass =
                hint?.tone === 'err' ? 'text-err' : hint?.tone === 'warn' ? 'text-warn' : 'text-ink-faint';
              return (
                <div key={`${proposal.name}:${index}`} className="rounded-lg bg-bg-hover/40 px-2.5 py-2">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] leading-[18px] text-ink">{proposal.name}</span>
                    <span className="shrink-0 self-center rounded-full border border-line px-1.5 py-0.5 text-[9.5px] leading-[11px] text-ink-faint">
                      {proposal.kind === 'improvement' ? t('skillProposalImprove') : t('skillProposalNew')}
                    </span>
                    {proposal.kind === 'improvement' && proposal.target && (
                      <span className="min-w-0 max-w-[180px] shrink truncate font-mono text-[10px] leading-[14px] text-ink-faint">
                        → {proposal.target}
                      </span>
                    )}
                    {!!proposal.evidence?.length && (
                      <Tip
                        side="top"
                        interactive
                        content={
                          <div className="space-y-1 font-mono text-[10.5px] leading-4">
                            <div className="font-sans text-[10px] font-semibold text-ink">{t('skillProposalEvidenceTitle')}</div>
                            {proposal.evidence.map((path) => (
                              <div key={path} className="max-w-[360px] break-all">
                                {path}
                              </div>
                            ))}
                          </div>
                        }
                      >
                        <span className="flex shrink-0 items-center gap-1 self-center text-[10px] leading-[14px] text-ink-faint">
                          <Info size={11} className="self-center" />
                          {t('skillProposalEvidence', { n: proposal.evidence.length })}
                        </span>
                      </Tip>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setDetail(index);
                        setTab('preview');
                        setError(null);
                      }}
                      className="shrink-0 self-center rounded-md px-1.5 py-0.5 text-[11px] leading-[16px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('skillProposalPreview')}
                    </button>
                    {!raceLane && (
                      <button
                        type="button"
                        onClick={() => onSaveClick(index)}
                        disabled={disabled}
                        className={`flex shrink-0 items-center gap-1 self-center rounded-md px-1.5 py-0.5 text-[11px] leading-[16px] transition disabled:cursor-not-allowed disabled:opacity-40 ${
                          armed === index
                            ? 'bg-warn/10 text-warn hover:bg-warn/20'
                            : state?.state === 'saved'
                              ? 'text-ok'
                              : state?.state === 'drifted' || state?.state === 'conflict'
                                ? 'text-warn'
                                : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                        }`}
                      >
                        {busy === index ? (
                          <BrandSpinner size={11} className="self-center" />
                        ) : state?.state === 'saved' ? (
                          <Check size={11} className="self-center" />
                        ) : state?.state === 'drifted' || state?.state === 'conflict' ? (
                          <AlertTriangle size={11} className="self-center" />
                        ) : (
                          <Save size={11} className="self-center" />
                        )}
                        {saveLabel(proposal, index)}
                      </button>
                    )}
                  </div>
                  <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-[17px] text-ink-soft">{proposal.description}</div>
                  {hint && <div className={`mt-0.5 whitespace-pre-wrap break-words text-[10.5px] leading-4 ${toneClass}`}>{hint.text}</div>}
                </div>
              );
            })
          )}
          {failed && msg.content?.text && items.length > 0 && (
            <div className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md bg-err/5 px-2 py-1.5 font-mono text-[10.5px] leading-4 text-err">
              {msg.content.text}
            </div>
          )}
          {error && <div className="whitespace-pre-wrap break-words text-[11px] leading-4 text-err">{error}</div>}
          {items.length > 0 && raceLane && <div className="text-[10.5px] leading-4 text-ink-faint">{t('skillProposalReadOnly')}</div>}
          {items.length > 0 && !raceLane && !saveFn && (
            <div className="text-[10.5px] leading-4 text-ink-faint">{t('skillProposalSaveUnavailable')}</div>
          )}
          {items.length > 0 && !raceLane && saveFn && msg.status !== 'completed' && !active && (
            <div className="text-[10.5px] leading-4 text-ink-faint">{t('skillProposalSaveDisabled')}</div>
          )}
        </div>
      )}

      <DialogFrame
        open={detail !== null}
        onClose={() => setDetail(null)}
        closeOnBackdrop
        ariaLabel={t('skillProposalTitle')}
        className={`${COLUMN_DIALOG_WIDTH} rounded-2xl border border-line bg-bg p-5 shadow-2xl`}
      >
        {detailProposal && shownIndex !== null && (
          <>
            <div className="mb-3 flex items-start gap-2">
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
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
              >
                <X size={14} />
              </button>
            </div>

            <div className="mb-2 flex items-center gap-1.5">
              {(['preview', 'source'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setTab(k)}
                  aria-pressed={tab === k}
                  className={`rounded-full px-3 py-1 text-[11.5px] leading-[16px] transition ${
                    tab === k ? 'bg-bg-active text-ink' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
                  }`}
                >
                  {k === 'preview' ? t('skillProposalPreview') : t('skillProposalSource')}
                </button>
              ))}
              <span className="min-w-0 flex-1" />
              <span className="truncate text-[10px] leading-4 text-ink-faint">{t('skillProposalFrontmatterHint')}</span>
            </div>

            <div className="max-h-[52vh] overflow-auto rounded-xl bg-bg-panel/40 px-3 py-2.5 scroll-quiet">
              {tab === 'preview' ? (
                detailBody ? (
                  <MdRender text={detailBody} className="md-body max-w-none text-[13px]" />
                ) : (
                  <div className="text-[11.5px] text-ink-faint">{t('skillProposalEmptyBody')}</div>
                )
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-[17px] text-ink-soft">{detailSource}</pre>
              )}
            </div>

            {!!detailProposal.evidence?.length && (
              <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-[10px] font-semibold text-ink-faint">{t('skillProposalEvidenceTitle')}</span>
                {detailProposal.evidence.map((path) => (
                  <span key={path} className="break-all font-mono text-[10.5px] leading-4 text-ink-faint">
                    {path}
                  </span>
                ))}
              </div>
            )}

            {/* 页脚分两层：目标 chips 独占一行，动作按钮始终收在右下角。
                单行 flex-wrap 会让 chips 把「关闭/保存」挤到下一行左缘（保存成功后的
                「已保存」尤其像一条错位提示），所以动作行单独 justify-end。 */}
            <div className="mt-4 border-t border-line/60 pt-3">
              {raceLane ? (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <span className="min-w-0 flex-1 text-[10.5px] leading-4 text-ink-faint">{t('skillProposalReadOnly')}</span>
                  <button
                    type="button"
                    onClick={() => setDetail(null)}
                    className="shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
                  >
                    {t('skillProposalClose')}
                  </button>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="shrink-0 text-[10.5px] text-ink-faint">{t('skillProposalTargets')}</span>
                    {SKILL_TARGET_IDS.map((target) => {
                      const on = targets.includes(target);
                      const disabled = busy !== null;
                      return (
                        <button
                          key={target}
                          type="button"
                          aria-pressed={on}
                          disabled={disabled}
                          onClick={() => toggleTarget(target)}
                          className={`rounded-full border px-2 py-0.5 text-[10.5px] leading-4 transition disabled:cursor-not-allowed disabled:opacity-40 ${
                            on
                              ? 'border-accent/40 bg-accent/10 text-accent'
                              : 'border-line text-ink-faint hover:bg-bg-hover hover:text-ink'
                          }`}
                        >
                          {targetLabel(t, target)}
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-2 flex items-center justify-end gap-2" data-skill-detail-actions>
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
                    <button
                      type="button"
                      onClick={() => setDetail(null)}
                      className="shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
                    >
                      {t('skillProposalClose')}
                    </button>
                    <button
                      type="button"
                      onClick={() => onSaveClick(shownIndex)}
                      disabled={!canSaveItem(shownIndex) || busy !== null}
                      className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 ${
                        armed === shownIndex ? 'bg-warn' : 'bg-accent'
                      }`}
                    >
                      {busy === shownIndex ? (
                        <BrandSpinner size={12} className="self-center" />
                      ) : statusOf(shownIndex)?.state === 'saved' ? (
                        <Check size={12} className="self-center" />
                      ) : statusOf(shownIndex)?.state === 'drifted' || statusOf(shownIndex)?.state === 'conflict' ? (
                        <AlertTriangle size={12} className="self-center" />
                      ) : (
                        <Save size={12} className="self-center" />
                      )}
                      {saveLabel(detailProposal, shownIndex)}
                    </button>
                  </div>
                </>
              )}
            </div>
            {error && <div className="mt-2 whitespace-pre-wrap break-words text-[11px] leading-4 text-err">{error}</div>}
          </>
        )}
      </DialogFrame>
    </div>
  );
}
