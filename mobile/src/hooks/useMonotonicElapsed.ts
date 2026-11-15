import { useEffect, useState } from 'react';
import { readMonotonicClock, stepMonotonicClock, type MonotonicClockState } from '@shared/monotonicClock';

export interface MonotonicElapsedOptions {
  /** 主进程下发的权威已流逝时长（ms）。提供时走契约 347 单调锚点外推。 */
  elapsedMs?: number;
  /** 与 `elapsedMs` 配对的时钟身份键（回合 ID 或 `raceId:stage`）。 */
  clockId?: string;
  /** 当前是否处于走针运行态（停表时仅冻结展示，不累加本地时钟）。 */
  ticking: boolean;
  /** 兼容旧桌面端/测试夹具缺省 `elapsedMs` 时的已落账基线（ms）。 */
  fallbackBaseMs?: number;
  /** 兼容旧桌面端/测试夹具缺省 `elapsedMs` 时的阶段运行起点时间戳（ms）。 */
  fallbackSinceMs?: number;
}

/**
 * 移动端统一单调计时 Hook：
 * - 收到权威 `elapsedMs + clockId` 时仅以本地收到该样本时刻为锚点外推，防乱序倒退与跨端时钟差；
 * - 仅当 `ticking === true` 时启 1s 定时器，停表/闲置零开销；
 * - 兼容未下发 `stageElapsedMs` 的老桌面端/单测夹具，退回 `fallbackBaseMs + (now - fallbackSinceMs)`。
 */
export function useMonotonicElapsed(opts: MonotonicElapsedOptions): number {
  const { elapsedMs, clockId, ticking, fallbackBaseMs = 0, fallbackSinceMs } = opts;
  const [now, setNow] = useState(() => Date.now());
  const [clock, setClock] = useState<MonotonicClockState | null>(() =>
    elapsedMs !== undefined && clockId !== undefined
      ? stepMonotonicClock(null, { clockId, elapsedMs, ticking, now: Date.now() })
      : null,
  );

  useEffect(() => {
    if (elapsedMs === undefined || clockId === undefined) {
      setClock(null);
      return;
    }
    const sampleNow = Date.now();
    setNow(sampleNow);
    setClock((prev) =>
      stepMonotonicClock(prev, { clockId, elapsedMs, ticking, now: sampleNow }),
    );
  }, [clockId, elapsedMs, ticking]);

  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  if (elapsedMs !== undefined && clockId !== undefined) {
    if (clock && clock.clockId === clockId) {
      return readMonotonicClock(clock, now);
    }
    return Math.max(0, elapsedMs);
  }
  const liveDelta = ticking && fallbackSinceMs != null ? Math.max(0, now - fallbackSinceMs) : 0;
  return Math.max(0, fallbackBaseMs) + liveDelta;
}
