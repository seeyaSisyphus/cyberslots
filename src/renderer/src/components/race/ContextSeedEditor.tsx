/**
 * ContextSeedEditor — 「携带本对话上下文」编辑区（桌面端）。
 *
 * 宿主对话里的用户提问以条目列出：逐条勾选 / 就地编辑，发令时序列化成
 * 赛马摘录（`RaceGroup.contextSeed`）。默认只收用户原话（防锚定）；存在助手
 * 产出时用户可切到「完整对话脉络」，按轮次额外携带助手最终分析与工具文件定位
 * （见 `@shared/raceSeed` 文件头的设计要点）。
 *
 * 分发面由 `@shared/raceSeed` 的 SEED_RECEIVER_ROLES / SEED_EXCLUDED_ROLES
 * 提供，说明图标 tip 直接渲染该表 —— 后端改分发时 UI 自动跟随，不靠人工同步文案。
 *
 * 组件是纯展示 + 交互：状态（条目、勾选态）由 RaceSetup 持有。
 */
import { useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, CircleHelp } from 'lucide-react';

import type { RaceRole } from '@shared/race';
import { estimateStagedSeedBudget, projectSeedTurnRowView } from '@shared/raceRequirementContext';
import {
  SEED_EXCLUDED_ROLES,
  hasSeedAssistantContext,
  serializeContextSeed,
  type RaceSeedItem,
  type RaceSeedItemKind,
  type RaceSeedMode,
  type SeedLang,
} from '@shared/raceSeed';
import { raceRoleKey, useT, type MsgKey } from '../../i18n';
import { Toggle } from '../SettingRow';
import { Tip } from '../Tip';

/** 非正式要求的原因标签（normal 不展示，保持列表干净）。 */
const KIND_KEY: Record<Exclude<RaceSeedItemKind, 'normal'>, MsgKey> = {
  ack: 'raceSeedKindAck',
  op: 'raceSeedKindOp',
  vague: 'raceSeedKindVague',
  dup: 'raceSeedKindDup',
};

/**
 * 说明图标的收件人清单（数据源是共享契约表，不是手写文案）——
 * 后端改分发时 UI 自动跟随；导出以便单测直接断言。
 */
export function seedRecipientLabels(
  recipients: RaceRole[],
  t: (key: MsgKey) => string,
): { to: string; not: string } {
  const isStaged = recipients.includes('builder');
  const excluded = isStaged ? [] : SEED_EXCLUDED_ROLES.filter((r) => !recipients.includes(r));
  return {
    to: recipients.map((r) => t(raceRoleKey(r))).join(' · '),
    not: excluded.map((r) => t(raceRoleKey(r))).join(' · '),
  };
}

interface Props {
  items: RaceSeedItem[];
  /** 携带开关（关闭 = 发令时不带摘录）。 */
  enabled: boolean;
  /** 本场实际收件人（选手 C / AI 初审按配置出现）。 */
  recipients: RaceRole[];
  lang: SeedLang;
  /** 摘录模式：仅我的要求（默认，防锚定）/ 完整对话脉络（含助手分析与文件定位）。 */
  mode?: RaceSeedMode;
  onToggleEnabled: (enabled: boolean) => void;
  /** 切换摘录模式；存在助手分析时才渲染分段。 */
  onModeChange?: (mode: RaceSeedMode) => void;
  onToggle: (id: string) => void;
  onEdit: (id: string, text: string) => void;
  onToggleAll: (checked: boolean) => void;
  /** 单独开关某一轮的助手分析（仅 conversation 模式序列化时生效）。 */
  onToggleAssistant?: (id: string) => void;
  /** 已勾选轮次中被系统默认隔离的实施汇报轮数（收起态也明示防静默丢轮）。 */
  defaultIsolatedCount?: number;
  /** 一键带上全部被系统默认隔离的实施汇报轮次。 */
  onIncludeAllAssistant?: () => void;
  /** 超预算时就地触发「提炼需求」（可选）。 */
  onStartDistill?: () => void;
  /** 提炼任务是否运行中。 */
  distillBusy?: boolean;
  /** 嵌入式底座态（挂在发令台左栏底部时去外框圆角，仅留顶部分隔线）。 */
  embedded?: boolean;
}

export default function ContextSeedEditor({
  items,
  enabled,
  recipients,
  lang,
  mode = 'user-only',
  onToggleEnabled,
  onModeChange,
  onToggle,
  onEdit,
  onToggleAll,
  onToggleAssistant,
  defaultIsolatedCount = 0,
  onIncludeAllAssistant,
  onStartDistill,
  distillBusy = false,
  embedded = false,
}: Props): JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [previewOpenId, setPreviewOpenId] = useState<string | null>(null);
  const checkedCount = items.filter((it) => it.checked).length;
  const isStaged = recipients.includes('builder');
  const stagedBudget = useMemo(
    () => (isStaged ? estimateStagedSeedBudget(items, lang, mode) : null),
    [isStaged, items, lang, mode],
  );
  const chars = stagedBudget ? stagedBudget.rawChars : serializeContextSeed(items, lang, mode).length;
  const budgetOver = Boolean(enabled && isStaged && checkedCount > 0 && stagedBudget?.exceedsChannelB);
  const budgetDetail = stagedBudget
    ? [
        stagedBudget.omittedCount > 0 ? t('raceSeedBudgetDetailOmitted', { n: String(stagedBudget.omittedCount) }) : '',
        stagedBudget.clippedCount > 0 ? t('raceSeedBudgetDetailClipped', { n: String(stagedBudget.clippedCount) }) : '',
      ].filter(Boolean).join(' · ')
    : '';
  // 只有宿主轮次真的带回了助手产出时才展示双模式分段；否则保持旧的单模式块头。
  const hasAssistantContext = hasSeedAssistantContext(items);

  const labels = seedRecipientLabels(recipients, t);
  const tip = (
    <div className="flex w-[320px] flex-col gap-1.5 text-[11.5px]">
      <div className="font-medium text-ink">{t('raceSeedTipTitle')}</div>
      <div className="text-ink-soft">
        <span className="text-ok">✓</span> {labels.to}
      </div>
      {labels.not && (
        <div className="text-ink-soft">
          <span className="text-ink-faint">✕</span> {labels.not}
        </div>
      )}
      <div className="leading-relaxed text-ink-faint">
        {t(isStaged ? 'raceSeedTipWhyStaged' : 'raceSeedTipWhy')}
      </div>
    </div>
  );

  return (
    <div
      className={
        embedded
          ? 'border-t border-line/50 bg-bg-panel/20'
          : 'mt-2 rounded-xl border border-line bg-bg-panel/50'
      }
    >
      <div className={`flex items-center gap-2 ${embedded ? 'px-5 pt-3 pb-2' : 'px-2.5 py-2'}`}>
        <div className="flex min-w-0 items-center gap-2 text-[12px] font-medium text-ink">
          <Toggle
            checked={enabled}
            ariaLabel={t('raceWithContext')}
            onChange={onToggleEnabled}
          />
          <button
            type="button"
            onClick={() => onToggleEnabled(!enabled)}
            className="cursor-pointer select-none truncate text-left transition-colors hover:text-ink"
          >
            {t('raceWithContext')}
          </button>
        </div>
        <Tip content={tip} maxWidth={320}>
          <span className="flex shrink-0 items-center text-ink-faint transition hover:text-ink">
            <CircleHelp size={13} />
          </span>
        </Tip>
        <Tip content={t('raceSeedExpand')}>
          <button
            type="button"
            aria-label={t('raceSeedExpand')}
            onClick={() => setExpanded((v) => !v)}
            className="ml-auto flex shrink-0 items-center justify-center rounded-lg p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <ChevronDown size={14} className={`transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </button>
        </Tip>
      </div>

      <div className={`flex flex-wrap items-center justify-between gap-2 ${embedded ? 'px-5 pb-3' : 'px-2.5 pb-2'}`}>
        <span className={`text-[11px] tabular-nums ${budgetOver ? 'text-warn' : 'text-ink-faint'}`}>
          {t('raceSeedCount', { n: String(checkedCount), total: String(items.length) })}
          {enabled && checkedCount > 0
            ? ` · ${
                budgetOver && stagedBudget
                  ? t('raceSeedCharsBudget', {
                      n: chars.toLocaleString(),
                      max: stagedBudget.channelBMax.toLocaleString(),
                    })
                  : t('raceSeedChars', { n: String(chars) })
              }`
            : ''}
        </span>
        {hasAssistantContext && (
          <Tip content={t('raceContextModeHint')} maxWidth={320}>
            <div
              data-surface-role="segmented"
              className="seg-track inline-flex items-center gap-0.5 rounded-[9px] border border-line/60 p-0.5"
            >
              {(
                [
                  ['user-only', 'raceContextModeUserOnly'],
                  ['conversation', 'raceContextModeConversation'],
                ] as const
              ).map(([id, key]) => {
                const active = mode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    data-active={active}
                    aria-pressed={active}
                    disabled={!enabled || !onModeChange}
                    onClick={() => onModeChange?.(id)}
                    className={`whitespace-nowrap rounded-[6.5px] px-2 py-0.5 text-[11px] transition disabled:cursor-not-allowed disabled:opacity-50 ${
                      active ? 'seg-pill font-semibold text-ink' : 'text-ink-soft enabled:hover:text-ink'
                    }`}
                  >
                    {t(key)}
                  </button>
                );
              })}
            </div>
          </Tip>
        )}
      </div>

      {enabled && hasAssistantContext && mode === 'conversation' && defaultIsolatedCount > 0 && (
        <div
          data-seed-default-isolated
          className={`flex flex-wrap items-center gap-2 text-[11px] text-ink-soft ${embedded ? 'px-5 pb-2.5' : 'px-2.5 pb-2'}`}
        >
          <span>{t('raceSeedDefaultIsolatedNotice', { n: String(defaultIsolatedCount) })}</span>
          {onIncludeAllAssistant && (
            <button
              type="button"
              onClick={onIncludeAllAssistant}
              className="rounded px-1.5 py-0.5 font-medium text-accent transition hover:bg-accent-soft"
            >
              {t('raceSeedIncludeAllAssistant')}
            </button>
          )}
        </div>
      )}

      {budgetOver && stagedBudget && (
        <div
          data-testid="race-seed-budget-notice"
          className={`flex items-start gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[11px] leading-relaxed text-ink-soft ${
            embedded ? 'mx-5 mb-2.5' : 'mx-2.5 mb-2'
          }`}
        >
          <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div>
              {stagedBudget.exceedsChannelA
                ? t('raceSeedBudgetOverA', {
                    bMax: stagedBudget.channelBMax.toLocaleString(),
                    aMax: stagedBudget.channelAMax.toLocaleString(),
                    detail: budgetDetail,
                  })
                : t('raceSeedBudgetOverB', { detail: budgetDetail })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onStartDistill && (
                <button
                  type="button"
                  disabled={distillBusy}
                  onClick={onStartDistill}
                  className="rounded px-1.5 py-0.5 font-medium text-accent transition hover:bg-accent-soft disabled:opacity-45"
                >
                  {distillBusy ? t('raceDistillRunning') : t('raceDistillTrigger')}
                </button>
              )}
              {!expanded && (
                <button
                  type="button"
                  onClick={() => setExpanded(true)}
                  className="rounded px-1.5 py-0.5 font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('raceSeedBudgetExpandFilter')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {expanded && (
        <div className={`border-t border-line/50 py-2 ${embedded ? 'px-5' : 'px-2.5'}`}>
          <div className="mb-1 flex items-center gap-3 text-[11px] text-ink-faint">
            <button onClick={() => onToggleAll(true)} className="transition hover:text-ink">
              {t('raceSeedSelectAll')}
            </button>
            <button onClick={() => onToggleAll(false)} className="transition hover:text-ink">
              {t('raceSeedSelectNone')}
            </button>
            <span className="ml-auto">{t('raceSeedEditHint')}</span>
          </div>
          <div className={`max-h-56 overflow-y-auto ${enabled ? '' : 'opacity-50'}`}>
            {items.map((it) => {
              const budgetStatus = isStaged && enabled && it.checked ? stagedBudget?.statusById[it.id] : undefined;
              const isOmitted = budgetStatus === 'omitted';
              const isClipped = budgetStatus === 'clipped';
              return (
              <div
                key={it.id}
                data-seed-budget-status={budgetStatus}
                className={`flex items-start gap-2 rounded-lg px-1.5 py-1 transition hover:bg-bg-hover ${isOmitted ? 'opacity-65' : ''}`}
              >
                <input
                  type="checkbox"
                  aria-label={it.text.slice(0, 60) || t('raceWithContext')}
                  className="mt-1 h-3.5 w-3.5 shrink-0 appearance-none rounded-[4.5px] border border-line/80 bg-bg-input transition checked:border-accent checked:bg-accent checked:bg-[url('data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%20fill%3D%22none%22%20stroke%3D%22white%22%20stroke-width%3D%222.4%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M3.5%208.2l3%203%206-6.2%22%2F%3E%3C%2Fsvg%3E')] checked:bg-center checked:bg-no-repeat focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
                  checked={it.checked}
                  disabled={!enabled}
                  onChange={() => onToggle(it.id)}
                />
                <div className="min-w-0 flex-1">
                  {editingId === it.id ? (
                    <textarea
                      autoFocus
                      value={it.text}
                      rows={3}
                      onChange={(e) => onEdit(it.id, e.target.value)}
                      onBlur={() => setEditingId(null)}
                      className="w-full resize-y rounded-lg border border-line bg-bg-input px-2 py-1 text-[12px] leading-snug text-ink outline-none transition focus:border-accent"
                    />
                  ) : (
                    <button
                      onClick={() => setEditingId(it.id)}
                      className="block w-full text-left text-[12px] leading-normal text-ink"
                    >
                      <span className="line-clamp-2 pb-0.5 leading-normal">{it.text}</span>
                    </button>
                  )}
                  {editingId !== it.id && (it.kind !== 'normal' || isOmitted || isClipped) && (
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                      {it.kind !== 'normal' && (
                        <span className="inline-block rounded bg-bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-faint">
                          {t(KIND_KEY[it.kind])}
                        </span>
                      )}
                      {isOmitted && (
                        <span
                          data-seed-omitted-badge=""
                          className="inline-block rounded bg-bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-faint"
                        >
                          {t('raceSeedBudgetTurnOmitted')}
                        </span>
                      )}
                      {isClipped && (
                        <span
                          data-seed-clipped-badge=""
                          className="inline-block rounded bg-warn/10 px-1.5 py-0.5 text-[10.5px] text-warn"
                        >
                          {t('raceSeedBudgetTurnClipped')}
                        </span>
                      )}
                    </div>
                  )}
                  {it.assistantText && (() => {
                    const rowView = projectSeedTurnRowView(it, lang);
                    const previewOpen = previewOpenId === it.id;
                    const previewPanelId = `seed-preview-${it.id}`;
                    return (
                      <div className="mt-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Tip content={t('raceSeedAssistantHint')} maxWidth={320}>
                            <button
                              type="button"
                              aria-pressed={it.includeAssistant !== false}
                              aria-label={rowView.ariaLabel}
                              data-isolation-source={rowView.assistantState}
                              disabled={!enabled || !onToggleAssistant}
                              onClick={() => onToggleAssistant?.(it.id)}
                              className={`inline-flex max-w-full shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] transition disabled:opacity-40 ${
                                it.includeAssistant === false
                                  ? 'bg-bg-hover text-ink-faint hover:text-ink'
                                  : 'bg-accent-soft text-accent hover:opacity-80'
                              }`}
                            >
                              {it.includeAssistant === false
                                ? t('raceSeedAssistantOff')
                                : it.fileCount
                                  ? t('raceSeedAssistantOnFiles', {
                                      n: String(it.assistantText.length),
                                      files: String(it.fileCount),
                                    })
                                  : t('raceSeedAssistantOn', { n: String(it.assistantText.length) })}
                            </button>
                          </Tip>
                          {rowView.previewSummary && (
                            <button
                              type="button"
                              aria-expanded={previewOpen}
                              aria-controls={previewPanelId}
                              aria-label={rowView.ariaLabel}
                              onClick={() => setPreviewOpenId((cur) => (cur === it.id ? null : it.id))}
                              className="min-w-0 truncate rounded px-1.5 py-0.5 text-[10.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                            >
                              {previewOpen ? t('raceSeedPreviewClose') : rowView.previewSummary}
                            </button>
                          )}
                        </div>
                        {previewOpen && rowView.previewBody && (
                          <pre
                            id={previewPanelId}
                            className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-bg-panel/80 px-2.5 py-1.5 text-[11px] leading-normal text-ink-soft"
                          >
                            {rowView.previewBody}
                          </pre>
                        )}
                      </div>
                    );
                  })()}
                </div>
              </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
