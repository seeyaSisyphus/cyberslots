/**
 * EnginePickerSheet — 移动端贴底微抽屉式引擎选择器。
 *
 * 复用新建对话同款的 `EnginePicker` 三列定宽品牌图标网格 + 滑动高亮胶囊，
 * 专为赛马角色等「同屏多实例、按需弹出选引擎」场景设计：
 * - 无冗余搜索框（固定品牌网格一屏全览、单指直达）；
 * - 默认剔除冻结引擎（契约 488），未安装引擎原位置灰禁点（unavailableMode="disable"）；
 * - 自包含挂载系统返回键独立栈帧（契约 59），点选可用引擎即触发回调并自动收起。
 */
import { useMemo } from 'react';
import { X } from 'lucide-react';

import { isFrozenEngine } from '@shared/engineCapabilities';
import type { EngineId as SharedEngineId } from '@shared/types';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import type { EngineInfo } from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { EnginePicker } from './EnginePicker';
import { Sheet } from './Sheet';

export interface EnginePickerSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  engines: readonly EngineInfo[];
  value: string;
  onChange: (engineId: string) => void;
  /** 是否过滤冻结引擎（默认 true，契约 488）。 */
  excludeFrozen?: boolean;
  portal?: boolean;
}

export function EnginePickerSheet({
  open,
  onClose,
  title,
  engines,
  value,
  onChange,
  excludeFrozen = true,
  portal = true,
}: EnginePickerSheetProps): JSX.Element | null {
  const t = useT();
  useBackIntercept(open, onClose, { modal: 'engine-picker-sheet' });

  const candidateEngines = useMemo(
    () =>
      excludeFrozen
        ? engines.filter((e) => !isFrozenEngine(e.id as SharedEngineId))
        : [...engines],
    [engines, excludeFrozen],
  );

  return (
    <Sheet
      open={open}
      onClose={onClose}
      dock
      portal={portal}
      cardClassName="bg-bg text-ink"
    >
      <div className="flex items-center justify-between px-4 pb-2.5 pt-3.5">
        <h3 className="text-[15px] font-semibold tracking-tight text-ink">{title || t('engine')}</h3>
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            onClose();
          }}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label={t('close')}
        >
          <X size={16} />
        </button>
      </div>

      <div className="px-4 pb-8 pt-0.5">
        {candidateEngines.length === 0 ? (
          <div className="py-6 text-center text-[12.5px] text-ink-faint">{t('noOptions')}</div>
        ) : (
          <EnginePicker
            engines={candidateEngines}
            engineId={value}
            unavailableMode="disable"
            onSelect={(id) => {
              onChange(id);
              onClose();
            }}
          />
        )}
      </div>
    </Sheet>
  );
}
