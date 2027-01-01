/**
 * RaceAdoptStrategySelect — 桌面端「预置采纳策略」单行分组下拉（复用 Select items 模式）。
 *
 * 视觉纪律：
 * - 替代 6–8 个笨重平铺方框 tag，收成一行无框轻触发器；
 * - 保留原汁原味的直白中文文案（「以 A 为准，结合其余」/「采纳 A」），按「融合采纳 / 直接采纳」分组；
 * - 失效态（如关闭选手 C 后残留 adoptC）直接以暖琥珀提示重新选择，绝不静默回退。
 */

import { useMemo } from 'react';

import type { ModelOption } from '@shared/modelCatalog';
import type { RaceAdoptStrategy, RacerRole } from '@shared/race';
import { strategyTargetRacer } from '@shared/race';
import type { EngineId } from '@shared/types';
import { adoptStrategyLabel, useT } from '../../i18n';
import { EngineIcon } from '../EngineIcon';
import { Select } from '../Select';

export interface RaceAdoptStrategySelectProps {
  value: RaceAdoptStrategy | undefined;
  strategies: readonly RaceAdoptStrategy[];
  onChange: (strategy: RaceAdoptStrategy) => void;
  racerEngines?: Partial<Record<RacerRole, { engine: EngineId }>>;
  ariaLabel?: string;
  disabled?: boolean;
}

export function RaceAdoptStrategySelect({
  value,
  strategies,
  onChange,
  racerEngines,
  ariaLabel,
  disabled = false,
}: RaceAdoptStrategySelectProps): JSX.Element {
  const t = useT();

  const items = useMemo<ModelOption[]>(() => {
    const mergeGroup = t('raceAdoptGroupMerge');
    const directGroup = t('raceAdoptGroupDirect');
    const mergeItems: ModelOption[] = [];
    const directItems: ModelOption[] = [];
    for (const st of strategies) {
      const isMerge = st.startsWith('prefer');
      const opt: ModelOption = {
        value: st,
        label: adoptStrategyLabel(t, st),
        group: isMerge ? 'merge' : 'direct',
        groupLabel: isMerge ? mergeGroup : directGroup,
      };
      if (isMerge) mergeItems.push(opt);
      else directItems.push(opt);
    }
    return [...mergeItems, ...directItems];
  }, [strategies, t]);

  const missing = value !== undefined && !strategies.includes(value);
  const triggerText = value && !missing ? adoptStrategyLabel(t, value) : missing ? t('raceDesignateNeedsReselect') : t('raceDesignateSelectPlaceholder');
  const iconFor = (strategy: RaceAdoptStrategy | undefined): JSX.Element | null => {
    const target = strategyTargetRacer(strategy);
    const engine = target && target !== 'source' ? racerEngines?.[target]?.engine : undefined;
    return engine ? <EngineIcon engine={engine} size={12} /> : null;
  };

  return (
    <Select
      value={value ?? ''}
      items={items}
      searchable={false}
      showGroupCounts={false}
      disabled={disabled}
      aria-label={ariaLabel ?? t('raceDesignateStrategyLabel')}
      onChange={(next) => {
        if (next) onChange(next as RaceAdoptStrategy);
      }}
      optionIcon={(strategy) => iconFor(strategy as RaceAdoptStrategy)}
      triggerContent={
        <span className={`inline-flex min-w-0 items-center gap-1.5 ${missing ? 'text-warn' : 'text-ink'}`}>
          {iconFor(value)}
          <span className="min-w-0 truncate">{triggerText}</span>
        </span>
      }
      className="max-w-[260px] rounded-lg px-2 py-1 text-[12px] font-normal outline-none transition-colors hover:bg-bg-hover focus-visible:ring-1 focus-visible:ring-accent/40"
    />
  );
}

export default RaceAdoptStrategySelect;
