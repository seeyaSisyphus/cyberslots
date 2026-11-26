/**
 * HostSessionDeleteConfirm — 封装 ConfirmDialog，删除会话前汇总该宿主下
 * 仍在进行中或未交付待处理的赛马，追加 1 行 text-warn 警告并在 activeCount > 0 时
 * 将确认键改为「中止并删除」。
 */

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { ConfirmDialog, type ConfirmDialogProps } from './ConfirmDialog';
import {
  EMPTY_RACE_VIEW_MODELS,
  summarizeMobileSessionDeleteWarning,
  type MobileHostRaceDeleteSummary,
} from './hostRaceDeleteWarn';

const NO_DELETE_RACE_WARN: MobileHostRaceDeleteSummary = {
  activeCount: 0,
  interruptedCount: 0,
  warningText: null,
  confirmLabel: undefined,
};

export interface HostSessionDeleteConfirmProps extends Omit<ConfirmDialogProps, 'children'> {
  sessionIds: string | readonly string[] | null | undefined;
}

export function HostSessionDeleteConfirm({
  sessionIds,
  confirmLabel,
  ...dialogProps
}: HostSessionDeleteConfirmProps): JSX.Element {
  const t = useT();
  const raceViewModels = useRemoteStore((s) => s.raceViewModels ?? EMPTY_RACE_VIEW_MODELS);
  const warn = dialogProps.open
    ? summarizeMobileSessionDeleteWarning(raceViewModels, sessionIds, t)
    : NO_DELETE_RACE_WARN;

  return (
    <ConfirmDialog {...dialogProps} confirmLabel={warn.confirmLabel ?? confirmLabel}>
      {warn.warningText && (
        <div className="mt-2 text-[12px] leading-snug text-warn">{warn.warningText}</div>
      )}
    </ConfirmDialog>
  );
}
