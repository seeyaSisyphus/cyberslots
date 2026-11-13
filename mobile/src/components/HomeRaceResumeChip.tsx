/**
 * HomeRaceResumeChip / HomeRaceBatchResumeChip — 首页赛马卡内联一键恢复按钮。
 *
 * 与桌面 MissionControl「继续未完成赛马 (N) / 继续」同构：
 * 对被重启打断且可直接恢复的赛马（`raceResumeDirectly(r)`），在首页赛马条
 * 上直接提供原地 `[▷ 继续]` 与多场头部的 `[▷ 全部恢复 (N)]`，无需先跳进详情页。
 *
 * 从 HomePage 拆出独立组件以控制 HomePage 控制流分支体量（arch-budget-guard）。
 */
import { useState } from 'react';
import { Play } from 'lucide-react';

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';

const CHIP_STYLE = {
  background: 'color-mix(in srgb, var(--warn) 16%, transparent)',
  color: 'var(--warn)',
  border: '1px solid color-mix(in srgb, var(--warn) 32%, transparent)',
} as const;

export function HomeRaceResumeChip({ raceId }: { raceId: string }): JSX.Element {
  const t = useT();
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const [resuming, setResuming] = useState(false);

  return (
    <button
      type="button"
      disabled={resuming}
      onClick={(e) => {
        e.stopPropagation();
        if (resuming) return;
        haptics.impact('light');
        setResuming(true);
        void resumeRace(raceId)
          .then(() => {
            haptics.notification('success');
            showToast(t('interruptedResumeStarted'));
          })
          .catch(() => {
            haptics.notification('error');
            showToast(t('interruptedResumeFailed'));
          })
          .finally(() => setResuming(false));
      }}
      className="flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium active:opacity-75 disabled:opacity-60"
      style={CHIP_STYLE}
    >
      {resuming ? <BrandSpinner size={10} color="var(--warn)" /> : <Play size={9} fill="currentColor" />}
      <span>{resuming ? t('interruptedResuming') : t('interruptedResume')}</span>
    </button>
  );
}

export function HomeRaceBatchResumeChip({ raceIds }: { raceIds: string[] }): JSX.Element | null {
  const t = useT();
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const [resuming, setResuming] = useState(false);

  if (raceIds.length === 0) return null;

  return (
    <button
      type="button"
      disabled={resuming}
      onClick={(e) => {
        e.stopPropagation();
        if (resuming) return;
        haptics.impact('light');
        setResuming(true);
        void Promise.allSettled(raceIds.map((id) => resumeRace(id)))
          .then((results) => {
            const okCount = results.filter((r) => r.status === 'fulfilled').length;
            const failCount = results.length - okCount;
            if (okCount > 0) {
              haptics.notification(failCount > 0 ? 'warning' : 'success');
              showToast(
                raceIds.length === 1 ? t('interruptedResumeStarted') : t('interruptedResumeBatchDone', { n: okCount }),
              );
            } else {
              haptics.notification('error');
              showToast(t('interruptedResumeFailed'));
            }
          })
          .finally(() => setResuming(false));
      }}
      className="flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium active:opacity-75 disabled:opacity-60"
      style={CHIP_STYLE}
    >
      {resuming ? <BrandSpinner size={10} color="var(--warn)" /> : <Play size={9} fill="currentColor" />}
      <span>
        {resuming
          ? t('interruptedResuming')
          : raceIds.length > 1
            ? t('raceHomeResumeAll', { n: raceIds.length })
            : t('interruptedResume')}
      </span>
    </button>
  );
}
