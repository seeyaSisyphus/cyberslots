import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { EngineId } from '@shared/types';
import { engineLabel, isKnownEngineId } from '@shared/types';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import type { EngineInfo } from '../rpc/protocol';
import { dshPresetLabel } from '@shared/dshPresets';
import { useI18nStore, useT } from '../i18n';
import { haptics } from '../services/haptics';
import { EngineIcon } from './EngineIcon';
import { Segmented } from './Segmented';

function CollapsibleGroup({ open, children }: { open: boolean; children: ReactNode }): JSX.Element | null {
  const [mounted, setMounted] = useState(open);
  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timer = setTimeout(() => setMounted(false), 240);
    return () => clearTimeout(timer);
  }, [open]);
  return (
    <div className={`collapsible ${open && mounted ? 'open' : ''}`}>
      <div>{mounted ? children : null}</div>
    </div>
  );
}

export interface EnginePickerProps {
  engines: EngineInfo[];
  engineId: string;
  onSelect: (id: string) => void;
  agentPreset?: string;
  dshPresets?: Array<{ id: string; label?: string; description?: string; isDefault?: true }>;
  onSelectPreset?: (presetId: string) => void;
  /** 不可用引擎（!available）的呈现策略：
   *  - 'hide'（默认，新建对话/自动任务）：直接过滤隐藏；
   *  - 'disable'（赛马角色选择）：保留原位列轴对齐、置灰禁点，明确提示未安装。 */
  unavailableMode?: 'hide' | 'disable';
  /** 整体禁用（如会话切引擎预检 / fork 在途单飞锁期间）。 */
  disabled?: boolean;
  className?: string;
  selectedIds?: readonly string[];
  maxSelected?: number;
}

/** 是否存在至少一个在册且可用的引擎（与默认 hide 口径同源，防空列表画出空白容器）。 */
export function hasAvailableKnownEngines(engines: readonly EngineInfo[]): boolean {
  return engines.some((e) => isKnownEngineId(e.id) && e.available);
}

/**
 * 引擎分段选择器（含 DSH 模式一体化附翼）：
 * 复合卡片（rounded-2xl bg-bg-panel）+ 上半区引擎网格滑动高亮胶囊 + 下半区 DSH 模式微细线附翼（契约 265）。
 * 双端同构与公共组件复用：新建对话（HomePage）与自动任务（CronSheet）共用同一实现。
 */
export function EnginePicker({
  engines,
  engineId,
  onSelect,
  agentPreset,
  dshPresets,
  onSelectPreset,
  unavailableMode = 'hide',
  disabled = false,
  className = '',
  selectedIds,
  maxSelected,
}: EnginePickerProps): JSX.Element {
  const t = useT();
  const multi = selectedIds !== undefined;
  const locale = useI18nStore((s) => s.locale);
  const visibleEngines = useMemo(() => {
    // 旧桌面宿主仍会投影已退役引擎 id（engine.listAvailable）：字形/展示名已同批删除，
    // 留在网格里就是「原始 id + 空白图标」。展示层按在册集合收敛（桌面 useEngineOrder 同口径）。
    const known = engines.filter((e) => isKnownEngineId(e.id));
    if (unavailableMode === 'disable') return known;
    return known.filter((e) => e.available || (multi && selectedIds?.includes(e.id)));
  }, [engines, multi, selectedIds, unavailableMode]);
  const options = useMemo(
    () =>
      visibleEngines.map((e) => ({
        id: e.id,
        label: engineLabel(e.id as EngineId, { short: true }),
        icon: <EngineIcon engine={e.id} size={14} />,
        disabled: !e.available,
      })),
    [visibleEngines],
  );

  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = multi ? null : btnRefs.current[engineId];
    if (!el) {
      setPill(null);
      return;
    }
    const sync = (): void => {
      setPill((prev) => {
        const next = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
        return prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
          ? prev
          : next;
      });
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [engineId, multi, options]);

  // 锁存最后一次非空的 presets，避免在折叠离场动画期间内容突变成空白（契约 265）。
  const lastPresetsRef = useRef(dshPresets);
  if (dshPresets && dshPresets.length > 0) {
    lastPresetsRef.current = dshPresets;
  }
  const showDshPreset = !multi && engineSupportsAgentPreset(engineId) && !!dshPresets && dshPresets.length > 0;
  const presetsToRender = showDshPreset ? dshPresets : lastPresetsRef.current;

  return (
    <div
      className={`relative flex w-full flex-col overflow-hidden rounded-2xl select-none ${className}`}
      style={{
        background: 'var(--bg-panel)',
        border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
      }}
    >
      {/* 引擎网格（上半区）：固定列宽的三列网格（窄屏两列）而不是 flex-wrap ——
          每格 = 定宽图标插槽 + 引擎名，图标轴与文字起点只由「所在列」决定，
          因此调整 engineOrder（重排引擎）后各列仍然严格对齐；
          若用 flex-wrap，列轴会随上一个按钮的文字宽度漂移，换序即错位。 */}
      <div className="relative grid grid-cols-2 items-center gap-0.5 p-1 min-[360px]:grid-cols-3">
        {!multi && pill && (
          <div
            className="pointer-events-none absolute rounded-xl bg-bg transition-all duration-240 ease-[cubic-bezier(0.32,0.72,0,1)]"
            style={{
              left: pill.left,
              top: pill.top,
              width: pill.width,
              height: pill.height,
              boxShadow: '0 1px 4px rgba(0,0,0,.18)',
            }}
          />
        )}
        {options.map((o) => {
          const selected = multi && selectedIds?.includes(o.id);
          const atLimit = multi && !selected && (selectedIds?.length ?? 0) >= (maxSelected ?? Number.POSITIVE_INFINITY);
          const active = multi ? selected : o.id === engineId;
          const itemDisabled = disabled || (multi ? !selected && (o.disabled || atLimit) : o.disabled);
          return (
            <button
              key={o.id}
              type="button"
              disabled={itemDisabled}
              aria-pressed={multi ? active : undefined}
              title={o.disabled && !selected ? `${o.label}${t('raceNotInstalled')}` : undefined}
              ref={(el) => {
                btnRefs.current[o.id] = el;
              }}
              onClick={() => {
                if (itemDisabled) return;
                haptics.selection();
                onSelect(o.id);
              }}
              className={`relative z-10 flex w-full min-w-0 items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-[12px] font-medium transition ${
                itemDisabled
                  ? 'cursor-not-allowed text-ink-faint opacity-40'
                  : `active:scale-[0.98] ${active ? 'text-ink' : 'text-ink-soft'} ${multi && active ? 'bg-bg shadow-[0_1px_4px_rgba(0,0,0,.18)]' : ''}`
              }`}
            >
              {/* 定宽图标插槽：字形墨迹已在 EngineIcon 内做光学归一（墨迹最大边铺满视窗）
                  并把墨心搬到中心，这里再居中一次，保证各品牌字形的中心落在同一条竖轴上。 */}
              {o.icon && (
                <span className="flex h-4 w-4 shrink-0 items-center justify-center">{o.icon}</span>
              )}
              <span className="min-w-0 truncate">{o.label}</span>
            </button>
          );
        })}
      </div>

      {/* DSH 模式附翼（下半区）：仅在选中 dsh 且有可用预设时平滑展开。
          全场景组件复用：无论新建对话还是切换引擎，均保留金色小鲸鱼图标与「模式」标签，
          模式名自解释故不再渲染小字说明；Segmented 保持舒适舒展排齐。 */}
      <CollapsibleGroup open={showDshPreset}>
        <div
          className="flex items-center gap-2 px-3 py-2"
          style={{
            borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)',
          }}
        >
          <div className="flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium" style={{ color: 'var(--ink-soft)' }}>
            <EngineIcon engine="dsh" size={12} className="shrink-0 text-accent" />
            <span>{t('agentPreset')}</span>
          </div>
          {presetsToRender && presetsToRender.length > 0 && onSelectPreset && (
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Segmented
                size="sm"
                value={agentPreset ?? ''}
                options={presetsToRender.map((p) => ({ id: p.id, label: dshPresetLabel(p, locale) }))}
                onChange={onSelectPreset}
                disabled={disabled}
                className="shrink-0"
              />
            </div>
          )}
        </div>
      </CollapsibleGroup>
    </div>
  );
}

export interface EngineSwitchPickerProps {
  open: boolean;
  engines: EngineInfo[];
  currentEngine: string;
  currentPreset?: string;
  dshPresets?: Array<{ id: string; label?: string; description?: string; isDefault?: true }>;
  disabled?: boolean;
  onSwitch: (engineId: string, agentPreset?: string) => void | Promise<void>;
}

/**
 * 会话内「切换引擎」专用的动作型包装：
 * 复用 EnginePicker 三列品牌网格与 DSH 模式附翼；点非 DSH 引擎一步直切，
 * 点 DSH 平滑展开模式胶囊（紧凑满宽单行、无说明小字），点模式即切。
 */
export function EngineSwitchPicker({
  open,
  engines,
  currentEngine,
  currentPreset,
  dshPresets,
  disabled = false,
  onSwitch,
}: EngineSwitchPickerProps): JSX.Element {
  const [selectedEngine, setSelectedEngine] = useState(currentEngine);
  const prevOpenRef = useRef(open);

  useLayoutEffect(() => {
    if (open && !prevOpenRef.current) {
      setSelectedEngine(currentEngine);
    }
    prevOpenRef.current = open;
  }, [open, currentEngine]);

  const activeEngine = selectedEngine || currentEngine;

  return (
    <EnginePicker
      engines={engines}
      engineId={activeEngine}
      disabled={disabled}
      agentPreset={engineSupportsAgentPreset(currentEngine) ? currentPreset : undefined}
      dshPresets={dshPresets}
      onSelect={(id) => {
        if (engineSupportsAgentPreset(id) && dshPresets && dshPresets.length > 0) {
          setSelectedEngine(id);
          return;
        }
        void onSwitch(id);
      }}
      onSelectPreset={(presetId) => {
        void onSwitch(activeEngine, presetId);
      }}
    />
  );
}
