import { X, Cpu, HardDrive } from 'lucide-react';
import { DEFAULT_DEVICE_MONITOR_CONFIG, type DevicePerformanceMetrics } from '@shared/deviceMetrics';
import { Sheet } from './Sheet';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';

interface DeviceOverloadSheetProps {
  open: boolean;
  onClose: () => void;
  metrics: DevicePerformanceMetrics | null;
}

export function DeviceOverloadSheet({
  open,
  onClose,
  metrics,
}: DeviceOverloadSheetProps): JSX.Element | null {
  const t = useT();
  useBackIntercept(open, onClose);

  if (!metrics) return null;

  const cpuPercent = Math.min(100, Math.max(0, metrics.cpuPercent));
  const memPercent = Math.min(100, Math.max(0, metrics.memoryPercent));
  const usedGb = (metrics.usedMemoryBytes / (1024 * 1024 * 1024)).toFixed(1);
  const totalGb = (metrics.totalMemoryBytes / (1024 * 1024 * 1024)).toFixed(1);
  // 条形警示色与状态机同源：阈值取自共享配置（DeviceMonitor 可注入非默认 config，
  // 写死 90 会在换阈值后把健康读数染成告警色、或反之）。
  const threshold = DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent;

  return (
    <Sheet open={open} onClose={onClose} dock portal dismissable>
      <div data-testid="device-overload-sheet" className="flex flex-col p-4">
        {/* Header */}
        <div className="flex items-center justify-between pb-3">
          <div className="flex items-center gap-1.5 font-semibold text-warn text-[14px]">
            <span>⚡</span>
            <span>{t('deviceOverloadTitle', { s: metrics.overloadDurationSec })}</span>
          </div>
          <button
            onClick={onClose}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={15} />
          </button>
        </div>

        {/* 性能仪表指标组 */}
        <div className="space-y-3 rounded-2xl bg-bg-panel/75 p-3.5">
          {/* CPU 槽位 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[12px]">
              <span className="flex items-center gap-1.5 text-ink-soft">
                <Cpu size={14} className="text-warn shrink-0" />
                <span>{t('deviceOverloadCpu')}</span>
                {metrics.cpuCores > 0 && (
                  <span className="text-[10.5px] text-ink-faint">
                    {t('deviceOverloadCores', { n: metrics.cpuCores })}
                  </span>
                )}
              </span>
              <span className="font-mono font-medium text-warn tabular-nums">{cpuPercent}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-line/40">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${cpuPercent}%`,
                  background: cpuPercent >= threshold ? 'var(--warn)' : 'var(--accent)',
                }}
              />
            </div>
            {metrics.cpuModel && (
              <div className="text-[10px] text-ink-faint truncate">{metrics.cpuModel}</div>
            )}
          </div>

          <div className="h-px w-full bg-line/40" />

          {/* 内存槽位 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[12px]">
              <span className="flex items-center gap-1.5 text-ink-soft">
                <HardDrive size={14} className="text-warn shrink-0" />
                <span>{t('deviceOverloadMemory')}</span>
              </span>
              <span className="font-mono font-medium text-warn tabular-nums">{memPercent}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-line/40">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${memPercent}%`,
                  background: memPercent >= threshold ? 'var(--warn)' : 'var(--accent)',
                }}
              />
            </div>
            <div className="flex justify-between text-[10.5px] text-ink-faint font-mono tabular-nums">
              <span>{t('deviceOverloadUsedMem', { v: usedGb })}</span>
              <span>{t('deviceOverloadTotalMem', { v: totalGb })}</span>
            </div>
          </div>
        </div>

        {/* 说明注脚 */}
        <div className="pt-3 text-[11px] text-ink-faint leading-relaxed">
          {t('deviceOverloadTip')}
        </div>
      </div>
    </Sheet>
  );
}
