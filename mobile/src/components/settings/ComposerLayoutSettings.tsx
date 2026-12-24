/**
 * ComposerLayoutSettings — 移动端「通用 → 输入框功能区设置」：所见即所得 Option B 编辑态。
 *
 * 手机端规则（Option B）：
 * - 全部可配置动作默认留在「+ 菜单」内排序（支持拖拽手柄与 ↑/↓ 微调）；
 * - 「放大输入框」保留「自动 / 仅加号」开关（自动 = 多行或展开时才出现在输入栏）；
 * - 取消「从电脑复制」；
 * - 底部模拟手机输入卡镜像展示「语音麦克风随语音设置显隐」与「激活模式显示快捷图标」预览。
 */

import { useEffect, useRef, useState, type JSX, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import {
  ArrowUp,
  Bookmark,
  Bot,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  GripVertical,
  Hand,
  Image as ImageIcon,
  Link2,
  Maximize2,
  Mic,
  Paperclip,
  Plus,
  Target,
  Zap,
} from 'lucide-react';

import {
  MOBILE_ACTIVE_SHORTCUT_ACTIONS,
  MOBILE_PREVIEW_CARD_WIDTH,
  buildComposerModelProviderModePatch,
  buildComposerWysiwygDropPatch,
  formatComposerActionEngineNote,
  resolveComposerActionEngineSupport,
  resolveComposerBarLayout,
  resolveComposerMobileActiveShortcuts,
  resolveComposerModelProviderMode,
  resolveComposerPlacement,
  resolveComposerShowModelProvider,
  resolveComposerShowProviderHost,
  resolveComposerWysiwygZones,
  type ComposerActionId,
  type ComposerLayout,
  type ComposerLayoutPatch,
  type ComposerModelProviderMode,
} from '@shared/composerLayout';
import { PREVIEW_SHORTCUT_RIGHT_FADE_MASK } from '@shared/fadeMasks';

import { useT, type MobileMsgKey } from '../../i18n';
import type { PublicSettings, PublicSettingsPatch } from '../../rpc/protocol';
import { readMobileComposerLayout } from '../../pages/session/useSessionComposerLayout';
import { haptics } from '../../services/haptics';
import { ModelPillLabel } from '../ModelPillLabel';
import { RaceHorse } from '../RaceHorse';
import { Segmented } from '../Segmented';
import { MobileSelect } from '../SelectSheet';
import { SettingGroup, SettingRow, Toggle } from '../SettingRow';
import { TowerGlyph } from '../TowerPill';

const ACTION_LABEL_KEYS: Partial<Record<ComposerActionId, MobileMsgKey>> = {
  plan: 'planMode',
  prompts: 'composerSettingsActionPrompts',
  permission: 'permission',
  swarm: 'composerSettingsActionSwarm',
  tower: 'towerRailTitle',
  race: 'settingsRace',
  xagent: 'xagentTitle',
  sessionLink: 'composerSettingsActionSessionLink',
  goal: 'goalMode',
  files: 'composerSettingsActionFiles',
  photos: 'composerSettingsActionPhotos',
  expand: 'composerSettingsActionExpand',
};

const GHOST_BTN_CLS =
  'rounded-full bg-bg-input px-3 py-1.5 text-[12px] font-medium text-ink-soft transition active:scale-95 active:bg-bg-hover';

function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="mt-5 first:mt-1">
      <div className="mb-2 px-1 text-[12px] font-semibold text-ink-soft">{title}</div>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function ActionGlyph({
  action,
  size = 14,
  className = 'shrink-0 text-ink-soft',
}: {
  action: ComposerActionId;
  size?: number;
  className?: string;
}): JSX.Element {
  switch (action) {
    case 'plan':
      return <ClipboardList size={size} className={className} />;
    case 'prompts':
      return <Bookmark size={size} className={className} />;
    case 'permission':
      return <Hand size={size} className={className} />;
    case 'swarm':
      return <Zap size={size} className={className} />;
    case 'tower':
      return (
        <span className={`inline-flex shrink-0 items-center ${className}`}>
          <TowerGlyph size={size} />
        </span>
      );
    case 'race':
      return <RaceHorse size={size} className={className} />;
    case 'xagent':
      return <Bot size={size} className={className} />;
    case 'sessionLink':
      return <Link2 size={size} className={className} />;
    case 'goal':
      return <Target size={size} className={className} />;
    case 'files':
      return <Paperclip size={size} className={className} />;
    case 'photos':
      return <ImageIcon size={size} className={className} />;
    case 'expand':
      return <Maximize2 size={size} className={className} />;
  }
}

export function ComposerLayoutSettings({
  settings,
  commit,
}: {
  settings: PublicSettings;
  commit: (patch: PublicSettingsPatch) => void;
}): JSX.Element {
  const t = useT();
  const layout: ComposerLayout | undefined = readMobileComposerLayout(settings);
  const menuZoneRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<ComposerActionId | null>(null);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const hoverIndexRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  if (layout === undefined) {
    return (
      <Section title={t('composerFeatureSettingsTitle')}>
        <SettingGroup>
          <div className="px-4 py-3 text-[12px] leading-relaxed text-ink-faint">
            {t('composerSettingsLegacyReadOnly')}
          </div>
        </SettingGroup>
      </Section>
    );
  }

  const writeLayout = (patch: ComposerLayoutPatch): void => {
    commit({ composerLayout: patch });
  };

  const zones = resolveComposerWysiwygZones(layout, 'mobile');
  const mobileShortcuts = resolveComposerMobileActiveShortcuts(layout);
  const showModelProvider = resolveComposerShowModelProvider(layout, 'mobile');
  const modelProviderMode = resolveComposerModelProviderMode(layout, 'mobile');
  const showProviderHost = resolveComposerShowProviderHost(layout, 'mobile');
  const voiceEnabled = !!settings.stt?.enabled;
  const expandPlacement = resolveComposerPlacement(layout, 'mobile', 'expand') ?? 'auto';
  const sampleProvider = modelProviderMode === 'always' ? 'Anthropic' : 'Claude';
  const sampleProviderParts = {
    provider: sampleProvider,
    model: 'Sonnet',
    combined: `${sampleProvider}/Sonnet`,
    alreadyPrefixed: false,
  };
  const previewBar = resolveComposerBarLayout({
    platform: 'mobile',
    cardWidth: MOBILE_PREVIEW_CARD_WIDTH,
    layout,
    hasVoice: voiceEnabled,
    showCornerToggle: false,
    modelProviderLabel: showModelProvider ? sampleProviderParts.provider : '',
    modelLabel: sampleProviderParts.model,
    effortLabel: '',
    hasContextRing: true,
  });

  const moveInMenu = (action: ComposerActionId, toIndex: number): void => {
    const patch = buildComposerWysiwygDropPatch({
      layout,
      platform: 'mobile',
      action,
      targetZone: 'menu',
      targetIndex: toIndex,
    });
    if (patch) writeLayout(patch);
  };

  const startHandleDrag = (e: ReactPointerEvent<HTMLButtonElement>, action: ComposerActionId, startIndex: number): void => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    dragCleanupRef.current?.();

    const activePointerId = e.pointerId;
    const handleEl = e.currentTarget;
    try {
      handleEl.setPointerCapture?.(activePointerId);
    } catch {
      // ignore synthetic pointer events in tests
    }

    haptics.selection();
    setDragging(action);
    setHoverIndex(startIndex);
    hoverIndexRef.current = startIndex;

    const findRowIndexAtPoint = (x: number, y: number): number | null => {
      const el = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
      const row = el?.closest<HTMLElement>('[data-composer-zone-item]');
      const id = row?.getAttribute('data-composer-zone-item') as ComposerActionId | null;
      if (id) {
        const idx = zones.menu.indexOf(id);
        if (idx >= 0) return idx;
      }
      const list = menuZoneRef.current;
      if (!list) return null;
      const children = Array.from(list.querySelectorAll<HTMLElement>('[data-composer-zone-item]'));
      for (let i = 0; i < children.length; i++) {
        const rect = children[i]!.getBoundingClientRect();
        if (y <= rect.top + rect.height / 2) return i;
      }
      return children.length > 0 ? children.length - 1 : null;
    };

    const onMove = (ev: PointerEvent): void => {
      if (ev.pointerId !== activePointerId) return;
      const nextIdx = findRowIndexAtPoint(ev.clientX, ev.clientY);
      if (nextIdx !== null && nextIdx !== hoverIndexRef.current) {
        hoverIndexRef.current = nextIdx;
        setHoverIndex(nextIdx);
        haptics.selection();
      }
    };

    const finish = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      try {
        handleEl.releasePointerCapture?.(activePointerId);
      } catch {
        // ignore if pointer capture was not active
      }
      if (dragCleanupRef.current === cleanupOnly) dragCleanupRef.current = null;
    };

    const cleanupOnly = (): void => {
      finish();
      setDragging(null);
      setHoverIndex(null);
      hoverIndexRef.current = null;
    };

    const onUp = (ev: PointerEvent): void => {
      if (ev.pointerId !== activePointerId) return;
      finish();
      const targetIdx = hoverIndexRef.current;
      setDragging(null);
      setHoverIndex(null);
      hoverIndexRef.current = null;
      if (targetIdx !== null && targetIdx !== startIndex) {
        haptics.impact('light');
        moveInMenu(action, targetIdx);
      }
    };

    const onCancel = (ev: PointerEvent): void => {
      if (ev.pointerId !== activePointerId) return;
      cleanupOnly();
    };

    dragCleanupRef.current = cleanupOnly;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  return (
    <Section title={t('composerFeatureSettingsTitle')}>
      <div className="flex items-center justify-between gap-2 px-1">
        <p className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-ink-faint">
          {t('composerSettingsMobileOptionBNote')}
        </p>
        <button
          type="button"
          className={`shrink-0 ${GHOST_BTN_CLS}`}
          onClick={() => {
            haptics.impact('light');
            writeLayout({ mobile: null });
          }}
        >
          {t('composerSettingsResetDevice')}
        </button>
      </div>

      {/* 所见即所得舞台：展开的手机端 + 菜单 + 与开关同卡的模拟输入框 */}
      <div
        className="w-full space-y-2.5 pt-1"
        data-composer-preview="mobile"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 px-1 text-[11px] text-ink-faint">
          <span>{t('composerSettingsPreviewMobileLabel', { width: MOBILE_PREVIEW_CARD_WIDTH })}</span>
          <span>{voiceEnabled ? t('composerSettingsVoiceStatusOn') : t('composerSettingsVoiceStatusOff')}</span>
        </div>

        {/* 1) 常驻展开的 + 菜单（无 Box-in-Box 双重边框） */}
        <div
          ref={menuZoneRef}
          data-composer-zone="menu"
          className={`divide-y divide-[color-mix(in_srgb,var(--line)_38%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/85 shadow-sm ${
            dragging ? 'select-none' : ''
          }`}
        >
          <div className="flex items-center justify-between px-3.5 py-2 text-[11px] font-semibold text-ink-faint">
            <span>{t('composerSettingsPlusMenuZone')}</span>
            <span>{t('composerSettingsPreviewPlus', { n: zones.menu.length })}</span>
          </div>

          {zones.menu.map((action, index) => {
            const labelKey = ACTION_LABEL_KEYS[action];
            const label = labelKey ? t(labelKey) : action;
            const engineNote =
              action === 'expand'
                ? t('composerSettingsExpandModeTip')
                : formatComposerActionEngineNote(resolveComposerActionEngineSupport(action), {
                    only: (engines) => t('composerSettingsEngineOnly', { engines }),
                    unsupported: (engines) => t('composerSettingsEngineUnsupported', { engines }),
                    dshMode: t('composerSettingsEngineDshMode'),
                  });
            const isTarget = hoverIndex === index && dragging !== null && dragging !== action;

            return (
              <div
                key={action}
                data-composer-action-row={action}
                data-composer-zone-item={action}
                className={`flex items-center gap-2 px-3 py-2.5 transition-colors ${
                  isTarget ? 'bg-accent-soft/45' : ''
                } ${dragging === action ? 'opacity-55' : ''}`}
              >
                <button
                  type="button"
                  aria-label={`${t('composerSettingsDragReorder')} ${label}`}
                  onPointerDown={(e) => startHandleDrag(e, action, index)}
                  style={{ touchAction: 'none' }}
                  className="flex h-8 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint active:bg-bg-hover active:text-ink"
                >
                  <GripVertical size={13.5} />
                </button>
                <ActionGlyph action={action} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-ink">{label}</div>
                  {engineNote && (
                    <div className="line-clamp-2 text-[11px] leading-normal text-ink-faint">{engineNote}</div>
                  )}
                </div>

                {action === 'expand' && (
                  <Segmented
                    size="sm"
                    className="shrink-0"
                    value={expandPlacement === 'menu' ? 'menu' : 'auto'}
                    options={[
                      { id: 'auto', label: t('composerSettingsExpandAuto') },
                      { id: 'menu', label: t('composerSettingsExpandMenuOnly') },
                    ]}
                    onChange={(next) => {
                      if (next === 'auto' || next === 'menu') {
                        writeLayout({ mobile: { placements: { expand: next } } });
                      }
                    }}
                  />
                )}

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label={`${t('composerSettingsMoveUp')} ${label}`}
                    disabled={index === 0}
                    onClick={() => {
                      haptics.selection();
                      moveInMenu(action, index - 1);
                    }}
                    className="flex h-7 w-7 items-center justify-center rounded-full bg-bg-input text-ink-soft transition active:scale-95 disabled:opacity-35"
                  >
                    <ChevronUp size={13} />
                  </button>
                  <button
                    type="button"
                    aria-label={`${t('composerSettingsMoveDown')} ${label}`}
                    disabled={index === zones.menu.length - 1}
                    onClick={() => {
                      haptics.selection();
                      moveInMenu(action, index + 1);
                    }}
                    className="flex h-7 w-7 items-center justify-center rounded-full bg-bg-input text-ink-soft transition active:scale-95 disabled:opacity-35"
                  >
                    <ChevronDown size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* 2) 底部锚定模拟手机输入框 + 激活快捷图标开关（一体化同卡） */}
        <div
          data-composer-preview-composer="1"
          className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/85 shadow-sm"
        >
          <div className="px-4 py-3">
            <div className="pb-2 text-[12px] text-ink-faint/80">
              {t('composerSettingsPlaceholderSample')}
            </div>
            <div className="flex items-center gap-1.5 border-t border-[color-mix(in_srgb,var(--line)_35%,transparent)] pt-2">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-bg-input text-[10.5px] font-semibold text-ink-soft">
                K
              </span>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
                <Plus size={14} />
              </span>
              {mobileShortcuts && (
                /* 窄宽退避：快捷图标胶囊先吃满全部缺口（放大 shrink 因子 ≈ 严格优先级），放不下的图标在右缘羽化；
                   模型胶囊仅在胶囊被压到 0 之后才截断 —— 发送钮恒在卡内（契约 659「模型与发送死守」）。 */
                <span
                  data-composer-preview-shortcuts="on"
                  className="flex min-w-0 shrink-[100000] items-center overflow-hidden rounded-full bg-accent-soft/65 py-0.5 text-[10.5px] font-medium text-accent"
                >
                  <span
                    className="flex min-w-0 items-center gap-1 px-3"
                    style={{
                      maskImage: PREVIEW_SHORTCUT_RIGHT_FADE_MASK,
                      WebkitMaskImage: PREVIEW_SHORTCUT_RIGHT_FADE_MASK,
                    }}
                  >
                    {MOBILE_ACTIVE_SHORTCUT_ACTIONS.map((action) => (
                      <ActionGlyph key={action} action={action} size={11} className="shrink-0 text-accent" />
                    ))}
                  </span>
                </span>
              )}
              <div className="min-w-0 flex-1" />
              <span className="inline-flex min-w-0 items-center rounded-full bg-bg-input px-2 py-0.5 text-[10.5px] font-medium text-ink-soft">
                <ModelPillLabel
                  parts={sampleProviderParts}
                  showProvider={showModelProvider && !previewBar.hideModelProvider}
                />
              </span>
              {!previewBar.hideContextRing && (
                <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-ink-faint/40" />
              )}
              {voiceEnabled && (
                <span
                  data-composer-preview-voice="on"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-soft"
                >
                  <Mic size={13.5} />
                </span>
              )}
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-white">
                <ArrowUp size={13} />
              </span>
            </div>
            {showProviderHost && (
              <div
                data-composer-preview-host="1"
                className="mt-1 flex justify-end pr-9 font-mono text-[10px] text-ink-faint/80"
              >
                relay.example.com
              </div>
            )}
          </div>

          <SettingRow
            label={t('composerSettingsShowModelProvider')}
            subtitle={
              showModelProvider && previewBar.hideModelProvider
                ? t('composerSettingsPreviewProviderHidden')
                : t('composerSettingsShowModelProviderHint')
            }
          >
            <MobileSelect<ComposerModelProviderMode>
              title={t('composerSettingsShowModelProvider')}
              value={modelProviderMode}
              options={[
                { value: 'multi', label: t('composerSettingsShowModelProviderModeMulti') },
                { value: 'always', label: t('composerSettingsShowModelProviderModeAlways') },
                { value: 'never', label: t('composerSettingsShowModelProviderModeNever') },
              ]}
              onChange={(next) => writeLayout(buildComposerModelProviderModePatch('mobile', next))}
              className="max-w-[168px]"
            />
          </SettingRow>

          <SettingRow
            label={t('composerSettingsShowProviderHost')}
            subtitle={t('composerSettingsShowProviderHostHint')}
          >
            <Toggle
              checked={showProviderHost}
              onChange={(next) => writeLayout({ mobile: { showProviderHost: next } })}
              ariaLabel={t('composerSettingsShowProviderHost')}
            />
          </SettingRow>

          <SettingRow
            label={t('composerSettingsMobileShortcuts')}
            subtitle={t('composerSettingsMobileShortcutsHint')}
          >
            <Toggle
              checked={mobileShortcuts}
              onChange={(next) => writeLayout({ mobileActiveShortcuts: next })}
              ariaLabel={t('composerSettingsMobileShortcuts')}
            />
          </SettingRow>
        </div>
      </div>
    </Section>
  );
}
