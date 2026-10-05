import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Cpu, HardDrive, X } from 'lucide-react';

import { DEFAULT_DEVICE_MONITOR_CONFIG, type DevicePerformanceMetrics } from '@shared/deviceMetrics';
import { fmtDurationShort } from '@shared/format';
import { useT } from '../i18n';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';

export function DeviceOverloadBadge(): JSX.Element | null {
  const t = useT();
  const [metrics, setMetrics] = useState<DevicePerformanceMetrics | null>(null);
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);

  useEscClose(open, () => setOpen(false));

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

  // 告警解除时复位弹窗状态，避免下一次超载时静默残留展开
  useEffect(() => {
    if (!metrics?.isOverloaded) {
      setOpen(false);
    }
  }, [metrics?.isOverloaded]);

  // 平时保持隐蔽，仅当达到高负载告警态时滑出展示
  if (!metrics || !metrics.isOverloaded) {
    return null;
  }

  const threshold = metrics.thresholdPercent ?? DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent;
  const cpuPercent = Math.min(100, Math.max(0, Math.round(metrics.cpuPercent)));
  const memPercent = Math.min(100, Math.max(0, Math.round(metrics.memoryPercent)));
  const isCpuOver = cpuPercent >= threshold;
  const isMemOver = memPercent >= threshold;

  const usedGb = (metrics.usedMemoryBytes / (1024 * 1024 * 1024)).toFixed(1);
  const totalGb = (metrics.totalMemoryBytes / (1024 * 1024 * 1024)).toFixed(1);

  const dropStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    return {
      position: 'fixed',
      top: r.bottom + 6,
      right: Math.max(8, window.innerWidth - r.right),
    };
  };

  // 时长唯一真源在主进程状态机（告警期恒 ≥ 判定阈值；断层丢失起算点会自愈补齐）。
  // 渲染层**严禁**对 0 或异常值做「保底猜测」——猜测会让真实读数与失真读数在界面上
  // 不可区分：曾把主进程恒 0 的失真值兜底成恒定「持续 15s」，用户读成「计时卡死」。
  const tipTitle = t('deviceOverloadTitle', { d: fmtDurationShort(metrics.overloadDurationSec * 1000) });

  return (
    <div className="relative">
      {/* 与手机端指示器同构：⚡ + CPU%/内存%（纯文字，无底色块）。
          刻意不挂 hover tooltip —— 交互心智是「点开详情面板」，hover 再弹一层
          是多余噪音；数值本身就在按钮上常驻可见。 */}
      <button
        ref={btnRef}
        data-testid="device-overload-badge"
        aria-label={tipTitle}
        onClick={() => setOpen((v) => !v)}
        className={`no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 font-mono text-[11px] font-medium tabular-nums transition-colors hover:bg-bg-hover active:scale-95 ${
          open ? 'bg-bg-hover' : ''
        }`}
      >
        <span className="text-[12px] leading-none text-warn">⚡</span>
        <span className="leading-none text-ink-soft">
          {cpuPercent}%/{memPercent}%
        </span>
      </button>

      {menuOpen &&
        createPortal(
          <>
            <div
              className={`fixed inset-0 z-40 ${leaving ? 'overlay-out pointer-events-none' : 'overlay-in'}`}
              onClick={() => setOpen(false)}
            />
            <div
              data-testid="device-overload-panel"
              style={dropStyle()}
              className={`no-drag z-50 flex w-72 flex-col overflow-hidden rounded-2xl border border-line bg-bg-panel p-3.5 shadow-xl text-left ${
                leaving ? 'pop-out pointer-events-none' : 'pop-in'
              }`}
            >
              {/* Header */}
              <div className="flex items-center justify-between pb-2.5">
                <div className="flex items-center gap-1.5 text-[12px]">
                  <span className="text-warn text-[13px] shrink-0">⚡</span>
                  <span className="font-semibold text-ink">{tipTitle}</span>
                </div>
                <button
                  onClick={() => setOpen(false)}
                  aria-label={t('close')}
                  className="flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                >
                  <X size={13} />
                </button>
              </div>

              {/* 性能指标区 */}
              <div className="space-y-3 rounded-xl bg-bg/60 p-2.5 border border-line/40">
                {/* CPU 槽位 */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11.5px]">
                    <span className="flex items-center gap-1.5">
                      <Cpu size={13} className={isCpuOver ? 'text-warn shrink-0' : 'text-ink-faint shrink-0'} />
                      <span className={isCpuOver ? 'text-ink font-medium' : 'text-ink-soft'}>{t('deviceOverloadCpu')}</span>
                    </span>
                    <span className={`font-mono tabular-nums ${isCpuOver ? 'text-warn font-semibold' : 'text-ink font-medium'}`}>
                      {cpuPercent}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-line/40">
                    <div
                      className="h-full rounded-full transition-all duration-300"
                      style={{
                        width: `${cpuPercent}%`,
                        background: isCpuOver ? 'var(--warn)' : 'color-mix(in srgb, var(--ink) 25%, transparent)',
                      }}
                    />
                  </div>
                  {metrics.cpuModel && (
                    <div className="text-[9.5px] text-ink-faint truncate">{metrics.cpuModel}</div>
                  )}
                </div>

                <div className="h-px w-full bg-line/40" />

                {/* 内存槽位 */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11.5px]">
                    <span className="flex items-center gap-1.5">
                      <HardDrive size={13} className={isMemOver ? 'text-warn shrink-0' : 'text-ink-faint shrink-0'} />
                      <span className={isMemOver ? 'text-ink font-medium' : 'text-ink-soft'}>{t('deviceOverloadMemory')}</span>
                    </span>
                    <span className={`font-mono tabular-nums ${isMemOver ? 'text-warn font-semibold' : 'text-ink font-medium'}`}>
                      {memPercent}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-line/40">
                    <div
                      className="h-full rounded-full transition-all duration-300"
                      style={{
                        width: `${memPercent}%`,
                        background: isMemOver ? 'var(--warn)' : 'color-mix(in srgb, var(--ink) 25%, transparent)',
                      }}
                    />
                  </div>
                  <div className="flex justify-between text-[10px] text-ink-faint font-mono tabular-nums">
                    <span>{usedGb} GB</span>
                    <span>{totalGb} GB</span>
                  </div>
                </div>
              </div>

              {/* 说明注脚 */}
              <div className="mt-2 text-[10.5px] text-ink-faint leading-normal">
                {t('deviceOverloadTip')}
              </div>
            </div>
          </>,
          document.body
        )}
    </div>
  );
}
