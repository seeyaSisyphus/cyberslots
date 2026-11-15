/**
 * 跨端单调外推时钟（契约 347）：
 * 桌面端在推送/轮询响应中下发权威的 `(elapsedMs, clockId)` 样本；
 * 移动端以本地收到该样本时刻的 `now` 为锚点向前平滑走针，绝不直接对远端时间戳做 `Date.now() - remoteTimestamp` 裸减。
 *
 * 三条不变量：
 *  1. 同一 `clockId` 下只前进不后退：网络乱序迟到的更小样本会被整帧忽略。
 *  2. `clockId` 变化（新一轮 / 切换阶段 / 重建）立即按新样本重新立锚。
 *  3. 停表状态（`ticking === false`）不叠加本地增量，并按已有展示高水位冻结防回跳。
 */
export interface MonotonicClockState {
  clockId: string;
  elapsedMs: number;
  anchoredAt: number;
  ticking: boolean;
  maxDisplayedMs: number;
}

export interface MonotonicClockSample {
  clockId: string;
  elapsedMs: number | undefined;
  ticking: boolean;
  now: number;
}

export function stepMonotonicClock(
  prev: MonotonicClockState | null,
  sample: MonotonicClockSample,
): MonotonicClockState | null {
  const { clockId, elapsedMs, ticking, now } = sample;
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs)) {
    return null;
  }
  const clamped = Math.max(0, elapsedMs);

  // 新时钟或换身份：直接以当前样本立锚。
  if (!prev || prev.clockId !== clockId) {
    return {
      clockId,
      elapsedMs: clamped,
      anchoredAt: now,
      ticking,
      maxDisplayedMs: clamped,
    };
  }

  const currentDisplay = readMonotonicClock(prev, now);

  // 同一身份内乱序迟到的更小权威样本：整帧忽略，但若已停表需冻结在当前展示值。
  if (clamped < prev.elapsedMs) {
    if (prev.ticking && !ticking) {
      return {
        clockId,
        elapsedMs: prev.elapsedMs,
        anchoredAt: now,
        ticking: false,
        maxDisplayedMs: Math.max(prev.maxDisplayedMs, currentDisplay),
      };
    }
    return prev;
  }

  // React 重渲染传入完全相同的样本与运行状态：保留原锚点，不重置本地走针基准。
  if (clamped === prev.elapsedMs && prev.ticking === ticking) {
    return prev;
  }

  const nextMax = Math.max(prev.maxDisplayedMs, currentDisplay, clamped);
  return {
    clockId,
    elapsedMs: clamped,
    anchoredAt: now,
    ticking,
    maxDisplayedMs: nextMax,
  };
}

export function readMonotonicClock(state: MonotonicClockState | null, now: number): number {
  if (!state) return 0;
  if (!state.ticking) return state.maxDisplayedMs;
  const live = state.elapsedMs + Math.max(0, now - state.anchoredAt);
  return Math.max(state.maxDisplayedMs, live);
}
