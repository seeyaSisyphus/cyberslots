import { useEffect, useRef, useState } from 'react';
import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { engineUsesDshCatalog } from '@shared/engineModelCatalog';
import { engineEffortControl, engineUsesOmpCatalog, type EffortControlVariant } from '@shared/engines';
import { resolveEffectiveEffort } from '../../effort';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useT } from '../../i18n';
import { antigravityModelsForSession } from '../../store/antigravityCatalogLoader';
import { useChatStore } from '../../store/chatStore';
import { changeSessionEffort } from '../../store/sessionSettingController';
import { BrandSpinner } from '../brand';
import PopoverSurface from '../PopoverSurface';
import { EffortSlider } from './ComposerBars';
import { EFFORT_LABEL_KEYS } from './composerHelpers';

const EFFORT_CONTROL_SPEC: Record<
  EffortControlVariant,
  {
    refreshOnOpen: boolean;
    waitForOmpCatalog: boolean;
    followDefaultLabel: boolean;
    buttonClass: string;
    popupClass: string;
  }
> = {
  'compact-refresh': {
    refreshOnOpen: true,
    waitForOmpCatalog: false,
    followDefaultLabel: false,
    buttonClass: 'flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover',
    popupClass: 'w-64 rounded-2xl border border-line bg-bg-input p-4 shadow-lg',
  },
  'pill-spinner-gated': {
    refreshOnOpen: false,
    waitForOmpCatalog: true,
    followDefaultLabel: false,
    buttonClass: 'flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover',
    popupClass: 'w-64 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl',
  },
  'pill-direct': {
    refreshOnOpen: false,
    waitForOmpCatalog: false,
    followDefaultLabel: false,
    buttonClass: 'flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover',
    popupClass: 'w-64 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl',
  },
  'pill-follow-default': {
    refreshOnOpen: true,
    waitForOmpCatalog: false,
    followDefaultLabel: true,
    buttonClass: 'flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover',
    popupClass: 'w-64 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl',
  },
};

/**
 * 思考深度独立选择器（兼容保留导出；生产主/侧栏输入区已集成进 `ModelPicker` 的 `EffortSlider`）。
 * 全部写入仍走单出口 `sessionSettingController`。
 * @deprecated Compatibility export retained for re-exports/legacy tests; production mounts `ModelPicker`.
 */
export function EffortPicker({
  sessionId,
  align = 'right',
}: {
  sessionId: string;
  align?: 'left' | 'right';
}): JSX.Element | null {
  const t = useT();
  const override = useChatStore((s) => s.efforts[sessionId]);
  const cfgDefault = useChatStore((s) => s.codexDefaultEffort);
  const maybeRefreshEngineConfigs = useChatStore((s) => s.maybeRefreshEngineConfigs);
  const models = useChatStore((s) => s.ui[sessionId]?.models);
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const catalog = useChatStore((s) => s.codexCatalog);
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const ompThinking = useChatStore((s) => s.ui[sessionId]?.thinking);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const agyAccountSlot = meta?.antigravityAccountSlot;
  const antigravityModels = useChatStore((s) => antigravityModelsForSession(s, agyAccountSlot));
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const loadAntigravityCatalog = useChatStore((s) => s.loadAntigravityCatalog);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const { menuOpen, leaving: effortLeaving } = useMenuAnimation(open);
  useEscClose(open, () => setOpen(false));

  useEffect(() => {
    if (!open) setPreviewIdx(null);
  }, [open]);

  const usesOmpCatalog = engineUsesOmpCatalog(meta?.engine);
  useEffect(() => {
    if (usesOmpCatalog) void loadOmpCatalog();
  }, [usesOmpCatalog, loadOmpCatalog]);

  const effortControl = engineEffortControl(meta?.engine);
  const needsDshCatalogForEffort = engineUsesDshCatalog(meta?.engine);
  useEffect(() => {
    if (needsDshCatalogForEffort) void loadDshCatalog();
  }, [needsDshCatalogForEffort, loadDshCatalog]);

  const usesAgyCatalog = antigravityAccountPoolSupported(meta?.engine);
  useEffect(() => {
    if (usesAgyCatalog) void loadAntigravityCatalog(false, agyAccountSlot ?? 'active');
  }, [usesAgyCatalog, agyAccountSlot, loadAntigravityCatalog]);

  const activeModel = models?.current || models?.available[0] || meta?.modelId;
  const resolved = resolveEffectiveEffort({
    engine: meta?.engine,
    override,
    activeModel: activeModel ?? '',
    kimiModels,
    kimiCatalog: models?.catalog,
    codexCatalog: catalog,
    codexDefaultEffort: cfgDefault,
    opencodeCatalog: ocCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels,
    ompThinking,
  });

  const labelForEffort = (e: string): string => (EFFORT_LABEL_KEYS[e] ? t(EFFORT_LABEL_KEYS[e]!) : e);
  const spec = EFFORT_CONTROL_SPEC[effortControl];
  const rtForActiveModel =
    !!ompThinking?.available.length &&
    (!ompThinking.model || !activeModel || ompThinking.model === activeModel);
  if (spec.waitForOmpCatalog && !ompCatalog && !rtForActiveModel) {
    return (
      <span className="flex items-center px-2 py-1 text-ink-faint">
        <BrandSpinner size={12} color="var(--accent)" />
      </span>
    );
  }
  if (!resolved) return null;

  const { value: effort, options: efforts, index: idx, explicit } = resolved;
  const showFollowDefault = spec.followDefaultLabel && !explicit;
  const displayLabel = showFollowDefault ? t('effortFollowDefault') : labelForEffort(effort);
  const previewLabel =
    previewIdx !== null && efforts[previewIdx] ? labelForEffort(efforts[previewIdx]!) : displayLabel;

  const select = (i: number): void => {
    const value = efforts[Math.max(0, Math.min(efforts.length - 1, i))]!;
    void changeSessionEffort(sessionId, value, {
      currentEffective: effort,
      followDefault: showFollowDefault,
    });
  };

  return (
    <div className="relative">
      <button
        ref={btnRef}
        onClick={() => {
          if (spec.refreshOnOpen && !open) void maybeRefreshEngineConfigs();
          setOpen(!open);
        }}
        className={spec.buttonClass}
      >
        <span>{displayLabel}</span>
      </button>
      <PopoverSurface
        open={menuOpen}
        anchorRef={btnRef}
        align={align === 'left' ? 'top-start' : 'top-end'}
        gap={4}
        z="z-40"
        backdropZ="z-30"
        leaving={effortLeaving}
        onDismiss={() => setOpen(false)}
        source="effort-picker"
        className={spec.popupClass}
      >
        <div className="mb-3 flex items-center">
          <span className="text-ui font-medium text-ink">{previewLabel}</span>
        </div>
        <EffortSlider
          index={idx}
          count={efforts.length}
          followDefault={showFollowDefault}
          valueText={previewLabel}
          onSelect={select}
          onPreviewChange={setPreviewIdx}
          value={effort}
        />
        {efforts.length > 1 && (
          <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
            {efforts.map((e) => (
              <span key={e}>{labelForEffort(e)}</span>
            ))}
          </div>
        )}
      </PopoverSurface>
    </div>
  );
}
