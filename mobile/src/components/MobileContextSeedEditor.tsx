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
import { useEffect, useState } from 'react';
import { ChevronDown, CircleHelp } from 'lucide-react';

import type { RaceRole } from '@shared/race';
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
import { Segmented } from './Segmented';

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
}: Props): JSX.Element | null {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tipOpen, setTipOpen] = useState(false);

  // 每次重新打开都收起展开区 / 退出编辑 / 关闭说明浮层：摘录块迁出为叶子后
  // 这些 UI 状态归叶子所有，若不重置，关闭后 240ms 离场窗口内重开仍会保持
  // 上一场的展开与编辑态（HEAD 内联实现由父级 open effect 显式重置）。
  useEffect(() => {
    if (!open) return;
    setExpanded(false);
    setEditingId(null);
    setTipOpen(false);
  }, [open]);

  // 宿主对话此前没有用户提问 → 整块不展示（与改动前一致）。
  if (items.length === 0) return null;

  const checkedCount = items.filter((it) => it.checked).length;
  const chars = serializeContextSeed(items, lang, mode).length;
  // 只有宿主轮次真的带回了助手产出时才展示双模式分段；否则保持单模式块头。
  const hasAssistantContext = hasSeedAssistantContext(items);
  /** 说明图标的收件人清单取自共享契约表（后端改分发时 UI 自动跟随）。 */
  const roleLabel = (role: string): string => t(`raceRole${role[0]!.toUpperCase()}${role.slice(1)}` as MobileMsgKey);
  const receiverLabels = {
    to: recipients.map(roleLabel).join(' · '),
    not: SEED_EXCLUDED_ROLES.map((role) => roleLabel(role)).join(' · '),
  };

  return (
    <div className="mt-3 rounded-xl" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
      <div className="flex items-center gap-2 px-3 py-2">
        <label className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
          <input type="checkbox" checked={enabled} onChange={(e) => onToggleEnabled(e.target.checked)} />
          {t('raceWithContext')}
        </label>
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
              className="absolute bottom-full left-0 z-40 mb-1 space-y-1.5 rounded-xl p-2.5 text-[11px] shadow-lg"
              style={{
                width: 'min(280px, calc(100vw - 59px))',
                transformOrigin: 'bottom left',
                background: 'var(--bg-panel)',
                border: '1px solid var(--line)',
              }}
            >
              <div className="font-medium" style={{ color: 'var(--ink)' }}>{t('raceSeedTipTitle')}</div>
              <div style={{ color: 'var(--ink-soft)' }}>✓ {receiverLabels.to}</div>
              <div style={{ color: 'var(--ink-soft)' }}>✕ {receiverLabels.not}</div>
              <div className="leading-relaxed" style={{ color: 'var(--ink-faint)' }}>{t('raceSeedTipWhy')}</div>
            </div>
          )}
        </div>
        <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          {t('raceSeedCount', { n: checkedCount, total: items.length })}
          {enabled && checkedCount > 0 ? ` · ${t('raceSeedChars', { n: chars })}` : ''}
        </span>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-label={t('raceSeedExpand')}
          className="ml-auto flex items-center transition active:scale-90"
          style={{ color: 'var(--ink-faint)' }}
        >
          <ChevronDown
            size={14}
            style={{ transform: expanded ? 'rotate(180deg)' : undefined, transition: 'transform 200ms' }}
          />
        </button>
      </div>

      {/* 双模式分段：块头下方（保持「块头唯一展开钮」结构），只在宿主轮次
          真的带回了助手产出时出现；手机无 hover，说明以常驻小字承载。 */}
      {hasAssistantContext && (
        <div
          className={`px-3 pb-2 ${enabled ? '' : 'pointer-events-none opacity-50'}`}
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
          <div className="mt-1 text-[10.5px] leading-snug" style={{ color: 'var(--ink-faint)' }}>
            {t('raceContextModeHint')}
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
            {items.map((it) => (
              <div key={it.id} className="flex items-start gap-2 py-1">
                <input
                  type="checkbox"
                  className="mt-1.5 shrink-0"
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
                  {it.kind !== 'normal' && editingId !== it.id && (
                    <span
                      className="mt-0.5 inline-block rounded px-1.5 py-0.5 text-[10.5px]"
                      style={{ background: 'var(--bg-hover)', color: 'var(--ink-faint)' }}
                    >
                      {t(SEED_KIND_KEY[it.kind as Exclude<RaceSeedItemKind, 'normal'>])}
                    </span>
                  )}
                  {/* 单轮助手分析开关：仅 conversation 模式序列化时生效，关掉后
                      该轮只带我的要求（用户要求永不因助手块丢失）。 */}
                  {it.assistantText && (
                    <button
                      type="button"
                      disabled={!enabled || !onToggleAssistant}
                      onClick={() => onToggleAssistant?.(it.id)}
                      className="mt-1 inline-flex max-w-full items-center truncate rounded-full px-2 py-0.5 text-[10.5px] transition active:scale-95 disabled:opacity-40"
                      style={
                        it.includeAssistant === false
                          ? { border: '1px solid var(--line)', background: 'var(--bg-hover)', color: 'var(--ink-faint)' }
                          : {
                              border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
                              background: 'var(--accent-soft)',
                              color: 'var(--accent)',
                            }
                      }
                    >
                      {it.includeAssistant === false
                        ? t('raceSeedAssistantOff')
                        : it.fileCount
                          ? t('raceSeedAssistantOnFiles', { n: it.assistantText.length, files: it.fileCount })
                          : t('raceSeedAssistantOn', { n: it.assistantText.length })}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
