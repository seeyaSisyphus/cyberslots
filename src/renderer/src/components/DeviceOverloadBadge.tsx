import { useEffect, useState } from 'react';
import { Cpu, HardDrive } from 'lucide-react';

import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';
import { Tip } from './Tip';
import { useT } from '../i18n';

export function DeviceOverloadBadge(): JSX.Element | null {
  const t = useT();
  const [metrics, setMetrics] = useState<DevicePerformanceMetrics | null>(null);

  useEffect(() => {
    // 挂载时拉取快照。IPC 异常也落地为静默（下一拍推送会纠正）——
    // 未捕获拒绝会被全局钩子记成 ui.error。
    void window.cyberslots
      ?.deviceGetMetrics?.()
      .then((m) => {
        // 时序竞态：订阅同步建立在下一行，若某拍推送先于 invoke 回包到达，
        // 无条件覆盖会用更旧的快照盖掉更新的推送（metrics 自带同一主进程
        // 时钟的 timestamp，可直接比新旧）。
        if (m) setMetrics((prev) => (prev && prev.timestamp >= m.timestamp ? prev : m));
      })
      .catch(() => undefined);

    // 订阅主进程推送
    const unsubscribe = window.cyberslots?.onDeviceMetrics?.((m) => {
      setMetrics(m);
    });

    return () => {
      unsubscribe?.();
    };
  }, []);

  // 平时保持隐蔽，仅当达到高负载告警态（任一项超 90% 持续 15 秒）时滑出展示
  if (!metrics || !metrics.isOverloaded) {
    return null;
  }

  const cpuVal = Math.round(metrics.cpuPercent);
  const memVal = Math.round(metrics.memoryPercent);
  const usedGb = (metrics.usedMemoryBytes / (1024 * 1024 * 1024)).toFixed(1);
  const totalGb = (metrics.totalMemoryBytes / (1024 * 1024 * 1024)).toFixed(1);

  const tipContent = (
    <div className="flex flex-col gap-1.5 py-0.5 text-left text-[11px] leading-tight">
      <div className="flex items-center gap-1 font-semibold text-warn">
        <span>⚡</span>
        <span>{t('deviceOverloadTitle', { s: metrics.overloadDurationSec })}</span>
      </div>
      <div className="h-px w-full bg-line/60 my-0.5" />
      <div className="flex justify-between gap-4 text-ink-soft">
        <span>{t('deviceOverloadCpu')}</span>
        <span className="font-mono font-medium text-ink tabular-nums">
          {metrics.cpuPercent}%
          {metrics.cpuCores > 0 ? ` ${t('deviceOverloadCores', { n: metrics.cpuCores })}` : ''}
        </span>
      </div>
      <div className="flex justify-between gap-4 text-ink-soft">
        <span>{t('deviceOverloadMemory')}</span>
        <span className="font-mono font-medium text-ink tabular-nums">
          {metrics.memoryPercent}% ({usedGb}G / {totalGb}G)
        </span>
      </div>
      <div className="h-px w-full bg-line/60 my-0.5" />
      <div className="text-[10px] text-ink-faint leading-normal">
        {t('deviceOverloadTip')}
      </div>
    </div>
  );

  return (
    <Tip content={tipContent} side="bottom">
      <div
        data-testid="device-overload-badge"
        className="no-drag pop-in flex h-7 items-center gap-1.5 rounded-full border border-warn/30 bg-warn/15 px-2.5 text-[11px] font-medium text-warn shadow-sm transition-colors hover:bg-warn/25 cursor-default select-none"
      >
        <span className="flex items-center gap-1">
          <Cpu size={12} className="shrink-0 text-warn" />
          <span className="font-mono tabular-nums">{cpuVal}%</span>
        </span>
        <span className="opacity-40">·</span>
        <span className="flex items-center gap-1">
          <HardDrive size={12} className="shrink-0 text-warn" />
          <span className="font-mono tabular-nums">{memVal}%</span>
        </span>
      </div>
    </Tip>
  );
}
