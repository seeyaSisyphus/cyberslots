import { useEffect, useState } from 'react';
import { useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { DeviceOverloadSheet } from './DeviceOverloadSheet';

export function DeviceOverloadIndicator({ compact }: { compact?: boolean }): JSX.Element | null {
  const [sheetOpen, setSheetOpen] = useState(false);
  const metrics = useRemoteStore((s) => s.deviceMetrics);
  const isOverloaded = !!metrics?.isOverloaded;

  // 超载解除时复位抽屉开关：组件在未超载时只跳过渲染、并不卸载（hook 状态跨超载
  // 周期存活），不复位会让「用户曾打开过抽屉」的意图被下一轮告警继承 —— 下一轮
  // 超载到来时抽屉在用户零操作下自行弹出。
  useEffect(() => {
    if (!isOverloaded) setSheetOpen(false);
  }, [isOverloaded]);

  if (!metrics || !isOverloaded) {
    return null;
  }

  const cpuVal = Math.round(metrics.cpuPercent);
  const memVal = Math.round(metrics.memoryPercent);

  const handleClick = (): void => {
    haptics.impact('light');
    setSheetOpen(true);
  };

  return (
    <>
      <button
        data-testid="device-overload-indicator"
        onClick={handleClick}
        className={`flex items-center gap-1 font-mono font-medium tabular-nums transition-all active:scale-95 ${
          compact
            ? 'text-[9.5px] leading-none'
            : 'text-[10px] leading-none'
        }`}
      >
        <span className="text-warn">⚡</span>
        <span className="text-ink-soft">{cpuVal}%/{memVal}%</span>
      </button>
      <DeviceOverloadSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        metrics={metrics}
      />
    </>
  );
}
