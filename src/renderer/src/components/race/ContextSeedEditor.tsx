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
import { useState } from 'react';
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
import { raceRoleKey, useT, type MsgKey } from '../../i18n';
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
  return {
    to: recipients.map((r) => t(raceRoleKey(r))).join(' · '),
    not: SEED_EXCLUDED_ROLES.map((r) => t(raceRoleKey(r))).join(' · '),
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
}: Props): JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const checkedCount = items.filter((it) => it.checked).length;
  const chars = serializeContextSeed(items, lang, mode).length;
  // 只有宿主轮次真的带回了助手产出时才展示双模式分段；否则保持旧的单模式块头。
  const hasAssistantContext = hasSeedAssistantContext(items);

  const labels = seedRecipientLabels(recipients, t);
  const tip = (
    <div className="flex w-[320px] flex-col gap-1.5 text-[11.5px]">
      <div className="font-medium text-ink">{t('raceSeedTipTitle')}</div>
      <div className="text-ink-soft">
        <span className="text-ok">✓</span> {labels.to}
      </div>
      <div className="text-ink-soft">
        <span className="text-ink-faint">✕</span> {labels.not}
      </div>
      <div className="leading-relaxed text-ink-faint">{t('raceSeedTipWhy')}</div>
    </div>
  );

  return (
    <div className="mt-2 rounded-xl border border-line bg-bg-panel/50">
      <div className="flex items-center gap-2 px-2.5 py-2">
        <label className="flex cursor-pointer select-none items-center gap-2 text-[12px] text-ink-soft">
          <input type="checkbox" checked={enabled} onChange={(e) => onToggleEnabled(e.target.checked)} />
          {t('raceWithContext')}
        </label>
        <Tip content={tip} maxWidth={320}>
          <span className="flex items-center text-ink-faint transition hover:text-ink">
            <CircleHelp size={13} />
          </span>
        </Tip>
        <span className="text-[11px] text-ink-faint">
          {t('raceSeedCount', { n: String(checkedCount), total: String(items.length) })}
          {enabled && checkedCount > 0 ? ` · ${t('raceSeedChars', { n: String(chars) })}` : ''}
        </span>
        <Tip content={t('raceSeedExpand')}>
          <button
            type="button"
            aria-label={t('raceSeedExpand')}
            onClick={() => setExpanded((v) => !v)}
            className="ml-auto flex items-center justify-center rounded-lg p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <ChevronDown size={14} className={`transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </button>
        </Tip>
      </div>

      {/* 双模式分段：必须在块头下方（块头第一行保持「唯一展开钮」的既有结构），
          且只在宿主轮次真的带回了助手产出时出现。 */}
      {hasAssistantContext && (
        <div className="px-2.5 pb-2">
          <Tip content={t('raceContextModeHint')} maxWidth={320}>
            <div className="flex items-center gap-1 rounded-lg border border-line bg-bg-panel p-0.5">
              <button
                type="button"
                aria-pressed={mode === 'user-only'}
                disabled={!enabled || !onModeChange}
                onClick={() => onModeChange?.('user-only')}
                className={`flex-1 rounded-md px-2 py-1 text-[11px] transition disabled:opacity-40 ${
                  mode === 'user-only' ? 'bg-bg font-medium text-ink shadow-sm' : 'text-ink-faint hover:text-ink'
                }`}
              >
                {t('raceContextModeUserOnly')}
              </button>
              <button
                type="button"
                aria-pressed={mode === 'conversation'}
                disabled={!enabled || !onModeChange}
                onClick={() => onModeChange?.('conversation')}
                className={`flex-1 rounded-md px-2 py-1 text-[11px] transition disabled:opacity-40 ${
                  mode === 'conversation' ? 'bg-bg font-medium text-ink shadow-sm' : 'text-ink-faint hover:text-ink'
                }`}
              >
                {t('raceContextModeConversation')}
              </button>
            </div>
          </Tip>
        </div>
      )}

      {expanded && (
        <div className="border-t border-line px-2.5 py-2">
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
            {items.map((it) => (
              <div key={it.id} className="flex items-start gap-2 rounded-lg px-1.5 py-1 transition hover:bg-bg-hover">
                <input
                  type="checkbox"
                  className="mt-1.5"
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
                  {it.kind !== 'normal' && editingId !== it.id && (
                    <span className="mt-0.5 inline-block rounded bg-bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-faint">
                      {t(KIND_KEY[it.kind])}
                    </span>
                  )}
                  {it.assistantText && (
                    <Tip content={t('raceSeedAssistantHint')} maxWidth={320}>
                      <button
                        type="button"
                        disabled={!enabled || !onToggleAssistant}
                        onClick={() => onToggleAssistant?.(it.id)}
                        className={`mt-1 inline-flex max-w-full items-center rounded-full border px-2 py-0.5 text-[10.5px] transition disabled:opacity-40 ${
                          it.includeAssistant === false
                            ? 'border-line bg-bg-panel text-ink-faint hover:text-ink'
                            : 'border-accent/40 bg-accent-soft text-accent hover:opacity-80'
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
