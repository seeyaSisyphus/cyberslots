/** 桌面端宿主会话删除前的在跑/未交付待处理赛马汇总与提示文案派生。 */

import { summarizeHostRacesForSessionList } from '@shared/raceSelect';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { MsgKey } from '../i18n';

export interface DesktopHostRaceDeleteSummary {
  activeCount: number;
  interruptedCount: number;
  warningText: string | null;
  confirmLabel: string | undefined;
}

/** 根据待删宿主会话 ID（单个或批量）汇总进行中与未完结赛马警告文案及确认按钮文案。 */
export function summarizeDesktopSessionDeleteWarning(
  races: Record<string, RaceViewModel> | undefined,
  sessionIds: string | readonly string[] | null | undefined,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
): DesktopHostRaceDeleteSummary {
  const list = races ? Object.values(races) : [];
  const { activeCount, interruptedCount } = summarizeHostRacesForSessionList(list, sessionIds);
  if (activeCount > 0 && interruptedCount > 0) {
    return {
      activeCount,
      interruptedCount,
      warningText: t('raceHostDeleteWarnBoth', { active: activeCount, interrupted: interruptedCount }),
      confirmLabel: t('raceDeleteAbortConfirm'),
    };
  }
  if (activeCount > 0) {
    return {
      activeCount,
      interruptedCount: 0,
      warningText: t('raceHostDeleteWarnActive', { active: activeCount }),
      confirmLabel: t('raceDeleteAbortConfirm'),
    };
  }
  if (interruptedCount > 0) {
    return {
      activeCount: 0,
      interruptedCount,
      warningText: t('raceHostDeleteWarnInterrupted', { interrupted: interruptedCount }),
      confirmLabel: undefined,
    };
  }
  return { activeCount: 0, interruptedCount: 0, warningText: null, confirmLabel: undefined };
}
