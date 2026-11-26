/** 宿主会话删除前的在跑/未交付待处理赛马汇总与提示文案派生。 */

import { summarizeHostRacesForSessionList } from '@shared/raceSelect';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { MobileMsgKey } from '../i18n/types';

export const EMPTY_RACE_VIEW_MODELS: Record<string, RaceViewModel<string>> = {};

export interface MobileHostRaceDeleteSummary {
  activeCount: number;
  interruptedCount: number;
  warningText: string | null;
  confirmLabel: string | undefined;
}

export function summarizeMobileSessionDeleteWarning(
  raceViewModels: Record<string, RaceViewModel<string>> | undefined,
  sessionIds: string | readonly string[] | null | undefined,
  t: (key: MobileMsgKey, params?: Record<string, string | number>) => string,
): MobileHostRaceDeleteSummary {
  const races = raceViewModels ? Object.values(raceViewModels) : [];
  const { activeCount, interruptedCount } = summarizeHostRacesForSessionList(races, sessionIds);
  if (activeCount > 0 && interruptedCount > 0) {
    return {
      activeCount,
      interruptedCount,
      warningText: t('sessionDeleteRaceMixedWarn', { active: activeCount, interrupted: interruptedCount }),
      confirmLabel: t('sessionDeleteAbortConfirm'),
    };
  }
  if (activeCount > 0) {
    return {
      activeCount,
      interruptedCount: 0,
      warningText: t('sessionDeleteRaceActiveWarn', { n: activeCount }),
      confirmLabel: t('sessionDeleteAbortConfirm'),
    };
  }
  if (interruptedCount > 0) {
    return {
      activeCount: 0,
      interruptedCount,
      warningText: t('sessionDeleteRaceInterruptedWarn', { n: interruptedCount }),
      confirmLabel: undefined,
    };
  }
  return { activeCount: 0, interruptedCount: 0, warningText: null, confirmLabel: undefined };
}
