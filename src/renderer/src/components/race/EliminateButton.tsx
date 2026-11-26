/**
 * EliminateButton — ✂ 剔除选手的二段确认按钮（归档二段确认同款交互）：
 * 第一次点击进入武装态（变红「确认剔除?」），再点执行；3 秒未确认自动复位。
 * 剔除不可逆（第一版无复活），由调用方保证仅在允许窗口内渲染。
 */

import { RACE_CONFIRM_ARMED_TIMEOUT_MS, type RaceConfirmMode } from '@shared/raceSpec';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { Scissors } from 'lucide-react';

import { useT } from '../../i18n';
import { IconButton } from '../IconButton';

export default function EliminateButton({
  label,
  isDesignatedTarget = false,
  confirmMode,
  resetKey,
  onConfirm,
}: {
  /** 目标选手名（用于 tooltip，如「选手 C」）。 */
  label: string;
  /** 是否为「指定选手」模式当前预置目标（二次确认提示剔除将切回手动选策略）。 */
  isDesignatedTarget?: boolean;
  confirmMode?: RaceConfirmMode;
  resetKey?: string | number;
  onConfirm: () => void;
}): JSX.Element {
  const t = useT();
  const { armed, trigger } = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode,
    resetKey,
    onConfirm,
  });

  const armedLabel = isDesignatedTarget ? t('raceEliminateDesignatedConfirm') : t('raceEliminateConfirm');
  const armedTitle = isDesignatedTarget ? t('raceEliminateDesignatedArmedTitle') : t('raceEliminateArmedTitle');

  return (
    <IconButton
      bare
      label={armed ? armedTitle : t('raceEliminateTitle', { label })}
      onClick={(e) => {
        e.stopPropagation();
        trigger();
      }}
      className={`flex self-center items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition ${armed
          ? 'border-err bg-err/10 font-medium text-err'
          : 'border-line text-ink-faint hover:border-err/50 hover:text-err'
        }`}
    >
      <Scissors size={10} /> {armed ? armedLabel : t('raceEliminate')}
    </IconButton>
  );
}
