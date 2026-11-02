import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { EngineId } from '@shared/types';
import { engineLabel } from '@shared/types';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import type { EngineInfo } from '../rpc/protocol';
import { dshPresetDisplay, dshPresetLabel } from '@shared/dshPresets';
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
  /** 隐藏 DSH 模式下方的一句话说明（会话内切引擎等点选模式即触发切换的紧凑动作面板使用）。 */
  hidePresetDescription?: boolean;
  className?: string;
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
  hidePresetDescription = false,
  className = '',
}: EnginePickerProps): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const visibleEngines = useMemo(
    () => (unavailableMode === 'disable' ? engines : engines.filter((e) => e.available)),
    [engines, unavailableMode],
  );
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
    const el = btnRefs.current[engineId];
    if (!el) {
      setPill(null);
      return;
    }
    setPill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [engineId, options]);

  // 锁存最后一次非空的 presets，避免在折叠离场动画期间内容突变成空白（契约 265）。
  const lastPresetsRef = useRef(dshPresets);
  if (dshPresets && dshPresets.length > 0) {
    lastPresetsRef.current = dshPresets;
  }
  const showDshPreset = engineSupportsAgentPreset(engineId) && !!dshPresets && dshPresets.length > 0;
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
        {pill && (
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
          const active = o.id === engineId;
          const itemDisabled = disabled || o.disabled;
          return (
            <button
              key={o.id}
              type="button"
              disabled={itemDisabled}
              title={o.disabled ? `${o.label}${t('raceNotInstalled')}` : undefined}
              ref={(el) => {
                btnRefs.current[o.id] = el;
              }}
              onClick={() => {
                if (itemDisabled) return;
                haptics.selection();
                onSelect(o.id);
              }}
              className={`relative z-10 flex min-w-0 max-w-full items-center justify-self-start gap-1.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium transition ${
                itemDisabled
                  ? 'cursor-not-allowed text-ink-faint opacity-40'
                  : `active:scale-[0.98] ${active ? 'text-ink' : 'text-ink-soft'}`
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

      {/* DSH 模式附翼（下半区）：仅在选中 dsh 且有可用预设时平滑展开 */}
      <CollapsibleGroup open={showDshPreset}>
        <div
          className="flex flex-wrap items-center gap-2.5 px-3 py-2"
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
              {(() => {
                // 显示只认父级传入的**已解析**生效值：默认项（roster isDefault /
                // settings.engineDefaults / 用户手选）由父级经
                // resolveEffectiveDshPreset 统一算出 —— 这里再自行兜底会与提交载荷
                // 各算一套，出现「界面显示 A、保存 B」。
                const activePresetId = agentPreset ?? '';
                const sel = hidePresetDescription ? undefined : presetsToRender.find((p) => p.id === activePresetId);
                const desc = sel ? dshPresetDisplay(sel, locale).description : undefined;
                return (
                  <>
                    <Segmented
                      size="sm"
                      value={activePresetId}
                      options={presetsToRender.map((p) => ({ id: p.id, label: dshPresetLabel(p, locale) }))}
                      onChange={onSelectPreset}
                      disabled={disabled}
                      className="shrink-0"
                    />
                    {/* 选中模式的一句话描述：手机端没有 hover，新建对话/自动任务等配置面默认外显；
                        会话内切引擎属于直接触发动作面板，传 hidePresetDescription 保持紧凑直达。 */}
                    {desc && <span className="px-0.5 text-[11px] leading-4 text-ink-faint">{desc}</span>}
                  </>
                );
              })()}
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
 * 点 DSH 平滑展开模式胶囊（不显冗余说明），点模式即切。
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
      hidePresetDescription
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
