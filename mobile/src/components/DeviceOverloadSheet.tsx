import { X, Cpu, HardDrive } from 'lucide-react';
import { DEFAULT_DEVICE_MONITOR_CONFIG, type DevicePerformanceMetrics } from '@shared/deviceMetrics';
import { fmtDurationShort } from '@shared/format';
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
  // 条形警示色与状态机同源：阈值随载荷下发（metrics.thresholdPercent），
  // 用户自定义阈值后条色自动跟随；旧桌面推送的旧载荷无该字段时回退默认。
  const threshold = metrics.thresholdPercent ?? DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent;

  return (
    <Sheet open={open} onClose={onClose} dock portal dismissable>
      <div data-testid="device-overload-sheet" className="flex flex-col p-4">
        {/* Header */}
        <div className="flex items-center justify-between pb-3">
          <div className="flex items-center gap-1.5 font-semibold text-[14px]">
            <span className="text-warn">⚡</span>
            {/* 时长原样透传：唯一真源在主进程状态机（告警期恒 ≥ 判定阈值，断层自愈/重开窗）。
                严禁在此做「0 值保底」猜测 —— 猜出的恒定值会把失真读数伪装成正常计时。 */}
            <span className="text-ink">{t('deviceOverloadTitle', { d: fmtDurationShort(metrics.overloadDurationSec * 1000) })}</span>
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
              <span className="flex items-center gap-1.5">
                <Cpu size={14} className={cpuPercent >= threshold ? 'text-warn shrink-0' : 'text-ink-faint shrink-0'} />
                <span className={cpuPercent >= threshold ? 'text-ink font-medium' : 'text-ink-soft'}>{t('deviceOverloadCpu')}</span>
              </span>
              <span className={`font-mono tabular-nums ${cpuPercent >= threshold ? 'text-warn font-semibold' : 'text-ink font-medium'}`}>{cpuPercent}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-line/40">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${cpuPercent}%`,
                  background: cpuPercent >= threshold ? 'var(--warn)' : 'color-mix(in srgb, var(--ink) 25%, transparent)',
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
              <span className="flex items-center gap-1.5">
                <HardDrive size={14} className={memPercent >= threshold ? 'text-warn shrink-0' : 'text-ink-faint shrink-0'} />
                <span className={memPercent >= threshold ? 'text-ink font-medium' : 'text-ink-soft'}>{t('deviceOverloadMemory')}</span>
              </span>
              <span className={`font-mono tabular-nums ${memPercent >= threshold ? 'text-warn font-semibold' : 'text-ink font-medium'}`}>{memPercent}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-line/40">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${memPercent}%`,
                  background: memPercent >= threshold ? 'var(--warn)' : 'color-mix(in srgb, var(--ink) 25%, transparent)',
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
