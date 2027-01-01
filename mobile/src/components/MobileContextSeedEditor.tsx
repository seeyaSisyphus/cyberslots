/**
 * MobileContextSeedEditor — 「携带本对话上下文」编辑区（手机端）。
 *
 * 与桌面 `ContextSeedEditor` 同源：分类、序列化、分发契约与状态转换全部在
 * `@shared/raceSeed`（契约 202 单真源收口），双端只各自实现壳（契约 455：
 * 两端样式/交互不同，不做 shared-ui 下沉）。
 *
 * - 宿主对话里的用户提问逐条列出：勾选 / 就地编辑（只改摘录，绝不回写对话）。
 * - 存在助手产出时，块头下方出现「仅我的要求 / 完整对话脉络」分段；切到完整
 *   脉络后，每轮下方出现可点按胶囊，可单独关掉该轮的助手分析。
 * - 手机只持有宿主对话的已加载窗口，`historyIncomplete` 的覆盖范围提示必须
 *   常驻可见（本机生成的是权威载荷，服务端不兜底）。
 *
 * 纯展示 + 交互：条目与模式由 RaceFireSheet 持有，本组件只渲染与上抛事件。
 */
import { useEffect, useMemo, useState } from 'react';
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
import { useT, type MobileMsgKey } from '../i18n';
import { MOBILE_Z_CLASS } from '../layers/zIndex';
import { Segmented } from './Segmented';
import { Toggle } from './SettingRow';

/** 非正式要求的原因标签（normal 不展示）。 */
const SEED_KIND_KEY: Record<Exclude<RaceSeedItemKind, 'normal'>, MobileMsgKey> = {
  ack: 'raceSeedKindAck',
  op: 'raceSeedKindOp',
  vague: 'raceSeedKindVague',
  dup: 'raceSeedKindDup',
};

interface Props {
  items: RaceSeedItem[];
  /** 携带开关（关闭 = 发令时不带摘录）。 */
  enabled: boolean;
  /** 面板是否打开：每次重新打开都重置展开/编辑/说明浮层（离场动画期组件不卸载）。 */
  open?: boolean;
  /** 摘录模式：仅我的要求（默认，防锚定）/ 完整对话脉络（含助手分析与文件定位）。 */
  mode?: RaceSeedMode;
  /** 本场实际收件人（选手 C / AI 初审按配置出现）。 */
  recipients: RaceRole[];
  lang: SeedLang;
  /** 宿主对话还有更早消息或中间缺口未加载 —— 摘录只覆盖已加载部分，需常驻提示。 */
  historyIncomplete?: boolean;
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
}

export default function MobileContextSeedEditor({
  items,
  enabled,
  open = false,
  mode = 'user-only',
  recipients,
  lang,
  historyIncomplete,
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
}: Props): JSX.Element | null {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tipOpen, setTipOpen] = useState(false);
  const [previewOpenId, setPreviewOpenId] = useState<string | null>(null);

  // 每次重新打开都收起展开区 / 退出编辑 / 关闭说明浮层：摘录块迁出为叶子后
  // 这些 UI 状态归叶子所有，若不重置，关闭后 240ms 离场窗口内重开仍会保持
  // 上一场的展开与编辑态（HEAD 内联实现由父级 open effect 显式重置）。
  useEffect(() => {
    if (!open) return;
    setExpanded(false);
    setEditingId(null);
    setTipOpen(false);
    setPreviewOpenId(null);
  }, [open]);

  const isStaged = recipients.includes('builder');
  const stagedBudget = useMemo(
    () => (isStaged ? estimateStagedSeedBudget(items, lang, mode) : null),
    [isStaged, items, lang, mode],
  );

  // 宿主对话此前没有用户提问 → 整块不展示（与改动前一致）。
  if (items.length === 0) return null;

  const checkedCount = items.filter((it) => it.checked).length;
  const chars = stagedBudget ? stagedBudget.rawChars : serializeContextSeed(items, lang, mode).length;
  const budgetOver = Boolean(enabled && isStaged && checkedCount > 0 && stagedBudget?.exceedsChannelB);
  const budgetDetail = stagedBudget
    ? [
        stagedBudget.omittedCount > 0 ? t('raceSeedBudgetDetailOmitted', { n: stagedBudget.omittedCount }) : '',
        stagedBudget.clippedCount > 0 ? t('raceSeedBudgetDetailClipped', { n: stagedBudget.clippedCount }) : '',
      ].filter(Boolean).join(' · ')
    : '';
  // 只有宿主轮次真的带回了助手产出时才展示双模式分段；否则保持单模式块头。
  const hasAssistantContext = hasSeedAssistantContext(items);
  /** 说明图标的收件人清单取自共享契约表（后端改分发时 UI 自动跟随）。 */
  const roleLabel = (role: string): string => t(`raceRole${role[0]!.toUpperCase()}${role.slice(1)}` as MobileMsgKey);
  const excluded = isStaged ? [] : SEED_EXCLUDED_ROLES.filter((role) => !recipients.includes(role));
  const receiverLabels = {
    to: recipients.map(roleLabel).join(' · '),
    not: excluded.map((role) => roleLabel(role)).join(' · '),
  };

  return (
    <div className="mt-3 rounded-2xl bg-bg-panel/75">
      <div className="flex items-center gap-2.5 px-3 py-2.5">
        <Toggle
          checked={enabled}
          ariaLabel={t('raceWithContext')}
          onChange={onToggleEnabled}
        />
        <button
          type="button"
          onClick={() => onToggleEnabled(!enabled)}
          className="min-w-0 truncate text-left text-[12.5px] font-medium text-ink"
        >
          {t('raceWithContext')}
        </button>
        {/* 说明图标：纯 CSS 上下文锚定 + 显式锚定角（契约 175），零运行时测量 */}
        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => setTipOpen((v) => !v)}
            aria-label={t('raceSeedTipTitle')}
            className="flex items-center transition active:scale-90"
            style={{ color: 'var(--ink-faint)' }}
          >
            <CircleHelp size={13} />
          </button>
          {tipOpen && (
            <div
              className={`absolute bottom-full left-0 ${MOBILE_Z_CLASS.sheet} mb-1 space-y-1.5 rounded-xl p-2.5 text-[11px] shadow-lg`}
              style={{
                width: 'min(280px, calc(100vw - 59px))',
                transformOrigin: 'bottom left',
                background: 'var(--bg-panel)',
                border: '1px solid var(--line)',
              }}
            >
              <div className="font-medium" style={{ color: 'var(--ink)' }}>{t('raceSeedTipTitle')}</div>
              <div style={{ color: 'var(--ink-soft)' }}>✓ {receiverLabels.to}</div>
              {receiverLabels.not && (
                <div style={{ color: 'var(--ink-soft)' }}>✕ {receiverLabels.not}</div>
              )}
              <div className="leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                {t(isStaged ? 'raceSeedTipWhyStaged' : 'raceSeedTipWhy')}
              </div>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-label={t('raceSeedExpand')}
          className="ml-auto flex shrink-0 items-center transition active:scale-90"
          style={{ color: 'var(--ink-faint)' }}
        >
          <ChevronDown
            size={14}
            style={{ transform: expanded ? 'rotate(180deg)' : undefined, transition: 'transform 200ms' }}
          />
        </button>
      </div>

      {/* 计数 + 双模式分段 */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pl-[58px]">
        <span className="text-[10.5px] tabular-nums" style={{ color: budgetOver ? 'var(--warn)' : 'var(--ink-faint)' }}>
          {t('raceSeedCount', { n: checkedCount, total: items.length })}
          {enabled && checkedCount > 0
            ? ` · ${
                budgetOver && stagedBudget
                  ? t('raceSeedCharsBudget', {
                      n: chars.toLocaleString(),
                      max: stagedBudget.channelBMax.toLocaleString(),
                    })
                  : t('raceSeedChars', { n: chars })
              }`
            : ''}
        </span>
        {hasAssistantContext && (
          <div
            className={enabled ? '' : 'pointer-events-none opacity-50'}
            aria-disabled={!enabled}
          >
            <Segmented
              size="sm"
              value={mode}
              options={[
                { id: 'user-only', label: t('raceContextModeUserOnly') },
                { id: 'conversation', label: t('raceContextModeConversation') },
              ]}
              onChange={(id) => {
                if (!enabled) return;
                onModeChange?.(id as RaceSeedMode);
              }}
            />
          </div>
        )}
      </div>
      {hasAssistantContext && (
        <div className="px-3 pb-2 pl-[58px] text-[10.5px] leading-snug" style={{ color: 'var(--ink-faint)' }}>
          {t('raceContextModeHint')}
        </div>
      )}
      {enabled && hasAssistantContext && mode === 'conversation' && defaultIsolatedCount > 0 && (
        <div
          data-seed-default-isolated
          className="flex flex-wrap items-center gap-2 px-3 pb-2 pl-[58px] text-[10.5px]"
          style={{ color: 'var(--ink-soft)' }}
        >
          <span>{t('raceSeedDefaultIsolatedNotice', { n: defaultIsolatedCount })}</span>
          {onIncludeAllAssistant && (
            <button
              type="button"
              onClick={onIncludeAllAssistant}
              className="inline-flex min-h-[44px] items-center rounded px-1.5 font-medium transition active:opacity-75"
              style={{ color: 'var(--accent)' }}
            >
              {t('raceSeedIncludeAllAssistant')}
            </button>
          )}
        </div>
      )}

      {budgetOver && stagedBudget && (
        <div
          data-testid="mobile-race-seed-budget-notice"
          className="mx-3 mb-2 flex items-start gap-2 rounded-xl px-3 py-2 text-[11px] leading-relaxed"
          style={{
            background: 'color-mix(in srgb, var(--warn) 10%, var(--bg-panel))',
            color: 'var(--ink-soft)',
          }}
        >
          <AlertTriangle size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--warn)' }} />
          <div className="min-w-0 flex-1 space-y-1">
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
                  className="inline-flex min-h-[32px] items-center rounded px-1.5 font-medium transition active:opacity-75 disabled:opacity-45"
                  style={{ color: 'var(--accent)' }}
                >
                  {distillBusy ? t('raceDistillRunning') : t('raceDistillTrigger')}
                </button>
              )}
              {!expanded && (
                <button
                  type="button"
                  onClick={() => setExpanded(true)}
                  className="inline-flex min-h-[32px] items-center rounded px-1.5 font-medium transition active:opacity-75"
                  style={{ color: 'var(--ink-soft)' }}
                >
                  {t('raceSeedBudgetExpandFilter')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 覆盖范围提示：手机只持有已加载窗口，未加载的早期提问不在列表里，
          而本机生成的是权威载荷（服务端不兜底）—— 必须常驻可见，不能只在展开区。 */}
      {historyIncomplete && (
        <div className="px-3 pb-1.5 text-[10.5px]" style={{ color: 'var(--warn)' }}>
          · {t('raceSeedHistoryPartial')}
        </div>
      )}

      {expanded && (
        <div className="px-3 py-2" style={{ borderTop: '1px solid var(--line)' }}>
          <div className="mb-1 flex items-center gap-3 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
            <button type="button" onClick={() => onToggleAll(true)}>{t('raceSeedSelectAll')}</button>
            <button type="button" onClick={() => onToggleAll(false)}>{t('raceSeedSelectNone')}</button>
            <span className="ml-auto truncate">{t('raceSeedEditHint')}</span>
          </div>
          {hasAssistantContext && mode === 'conversation' && (
            <div className="mb-1 text-[10.5px] leading-snug" style={{ color: 'var(--ink-faint)' }}>
              {t('raceSeedAssistantHint')}
            </div>
          )}
          <div className={`max-h-56 overflow-y-auto ${enabled ? '' : 'opacity-50'}`}>
            {items.map((it) => {
              const budgetStatus = isStaged && enabled && it.checked ? stagedBudget?.statusById[it.id] : undefined;
              const isOmitted = budgetStatus === 'omitted';
              const isClipped = budgetStatus === 'clipped';
              return (
              <div
                key={it.id}
                data-seed-budget-status={budgetStatus}
                className={`flex items-start gap-2 py-1 ${isOmitted ? 'opacity-65' : ''}`}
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
                      className="w-full resize-none rounded-lg px-2 py-1 text-[12px] leading-snug outline-none"
                      style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => setEditingId(it.id)}
                      className="block w-full text-left text-[12px] leading-normal"
                      style={{ color: 'var(--ink)' }}
                    >
                      <span className="line-clamp-2 pb-0.5 leading-normal">{it.text}</span>
                    </button>
                  )}
                  {editingId !== it.id && (it.kind !== 'normal' || isOmitted || isClipped) && (
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                      {it.kind !== 'normal' && (
                        <span
                          className="inline-block rounded px-1.5 py-0.5 text-[10.5px]"
                          style={{ background: 'var(--bg-hover)', color: 'var(--ink-faint)' }}
                        >
                          {t(SEED_KIND_KEY[it.kind as Exclude<RaceSeedItemKind, 'normal'>])}
                        </span>
                      )}
                      {isOmitted && (
                        <span
                          data-seed-omitted-badge=""
                          className="inline-block rounded px-1.5 py-0.5 text-[10.5px]"
                          style={{ background: 'var(--bg-hover)', color: 'var(--ink-faint)' }}
                        >
                          {t('raceSeedBudgetTurnOmitted')}
                        </span>
                      )}
                      {isClipped && (
                        <span
                          data-seed-clipped-badge=""
                          className="inline-block rounded px-1.5 py-0.5 text-[10.5px]"
                          style={{
                            background: 'color-mix(in srgb, var(--warn) 10%, var(--bg-panel))',
                            color: 'var(--warn)',
                          }}
                        >
                          {t('raceSeedBudgetTurnClipped')}
                        </span>
                      )}
                    </div>
                  )}
                  {/* 单轮助手分析开关 + 可点灰字预览（同级兄弟按钮，零嵌套与 Box-in-Box） */}
                  {it.assistantText && (() => {
                    const rowView = projectSeedTurnRowView(it, lang);
                    const previewOpen = previewOpenId === it.id;
                    const previewPanelId = `mobile-seed-preview-${it.id}`;
                    return (
                      <div className="mt-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            aria-pressed={it.includeAssistant !== false}
                            aria-label={rowView.ariaLabel}
                            disabled={!enabled || !onToggleAssistant}
                            onClick={() => onToggleAssistant?.(it.id)}
                            className="inline-flex min-h-[44px] max-w-full shrink-0 items-center truncate whitespace-nowrap rounded-full px-2.5 py-0.5 text-[10.5px] transition active:scale-95 disabled:opacity-40"
                            style={
                              it.includeAssistant === false
                                ? { background: 'var(--bg-hover)', color: 'var(--ink-faint)' }
                                : { background: 'var(--accent-soft)', color: 'var(--accent)' }
                            }
                          >
                            {it.includeAssistant === false
                              ? t('raceSeedAssistantOff')
                              : it.fileCount
                                ? t('raceSeedAssistantOnFiles', { n: it.assistantText.length, files: it.fileCount })
                                : t('raceSeedAssistantOn', { n: it.assistantText.length })}
                          </button>
                          {rowView.previewSummary && (
                            <button
                              type="button"
                              aria-expanded={previewOpen}
                              aria-controls={previewPanelId}
                              aria-label={rowView.ariaLabel}
                              onClick={() => setPreviewOpenId((cur) => (cur === it.id ? null : it.id))}
                              className="inline-flex min-h-[44px] min-w-0 items-center truncate rounded-md px-1.5 text-[10.5px] transition active:bg-bg-hover"
                              style={{ color: 'var(--ink-faint)' }}
                            >
                              {previewOpen ? t('raceSeedPreviewClose') : rowView.previewSummary}
                            </button>
                          )}
                        </div>
                        {previewOpen && rowView.previewBody && (
                          <pre
                            id={previewPanelId}
                            className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-lg px-2.5 py-1.5 text-[11px] leading-normal"
                            style={{ background: 'var(--bg-hover)', color: 'var(--ink-soft)' }}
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
