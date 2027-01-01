import { memo } from 'react';
import { RaceDistillReceiptView, type RaceDistillReceiptViewProps } from '@shared-ui/components/RaceDistillReceiptView';
import { useT } from '../i18n';

export type MobileRaceDistillReceiptProps = Omit<RaceDistillReceiptViewProps, 'labels' | 'compact'>;

export const RaceDistillReceipt = memo(function RaceDistillReceipt(props: MobileRaceDistillReceiptProps) {
  const t = useT();
  const labels = { trigger: t('raceDistillTrigger'), running: t('raceDistillRunning'), cancel: t('raceDistillCancel'), done: t('raceDistillDone'), redistill: t('raceDistillRedistill'), undo: t('raceDistillUndo'), retry: t('raceDistillRetry'), contaminated: t('raceDistillContaminated'), errorPrefix: t('raceDistillErrorPrefix'), errorText: (code: string) => code === 'distill_empty_output' ? t('raceDistillEmptyOutput') : code === 'distill_attempt_timeout' ? t('raceDistillTimeout') : /^[a-z][a-z0-9_]+$/.test(code) ? t('raceDistillGenericError') : code, offerHint: t('raceDistillOfferHint'), apply: t('raceDistillApply'), dismiss: t('raceDistillDismiss'), pendingConfirm: (n: number) => t('raceDistillPendingConfirm', { n }), confirmOverwriteHint: t('raceDistillConfirmOverwriteHint'), confirmOverwriteAction: t('raceDistillConfirmOverwriteAction'), inheritedImages: (n: number) => t('raceDistillInheritedImages', { n }), inheritedImagesLatest: (n: number) => t('raceDistillInheritedImagesLatest', { n }), inheritedImagesNone: t('raceDistillInheritedImagesNone'), inheritedImagesRestore: t('raceDistillInheritedImagesRestore'), inheritedImagesOverflow: (n: number, limit: number) => t('raceDistillInheritedImagesOverflow', { n, limit }), inheritedImagesOverflowRemaining: (n: number, remaining: number, limit: number) => t('raceDistillInheritedImagesOverflowRemaining', { n, remaining, limit }), inheritedImagesFull: (n: number, limit: number) => t('raceDistillInheritedImagesFull', { n, limit }), inheritedImagesKeepLatest: (n: number) => t('raceDistillInheritedImagesKeepLatest', { n }), inheritedImagesDrop: t('raceDistillInheritedImagesDrop') };
  return <RaceDistillReceiptView {...props} compact labels={labels} />;
});

export default RaceDistillReceipt;
