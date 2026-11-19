import { describe, expect, it } from 'vitest';
import { deriveMonitorCardViewModel } from './monitorCardViewModel';

describe('deriveMonitorCardViewModel', () => {
  it('状态优先序：active > timedOut > canceled > failed > done', () => {
    expect(deriveMonitorCardViewModel({ status: 'in_progress', timedOut: true }).statusKey).toBe('bgMonitorWatching');
    expect(deriveMonitorCardViewModel({ status: 'pending' }).active).toBe(true);
    expect(deriveMonitorCardViewModel({ status: 'failed', timedOut: true }).statusKey).toBe('bgMonitorTimedOut');
    expect(deriveMonitorCardViewModel({ status: 'canceled' }).statusKey).toBe('bgMonitorCanceled');
    expect(deriveMonitorCardViewModel({ status: 'failed' }).statusKey).toBe('bgMonitorFailed');
    expect(deriveMonitorCardViewModel({ status: 'completed' }).statusKey).toBe('bgMonitorDone');
  });

  it('耗时优先级：elapsedMs > active 时本地 startedAt 外推 > durationMs', () => {
    expect(
      deriveMonitorCardViewModel({
        status: 'in_progress',
        elapsedMs: 4200,
        localStartedAt: 1000,
        durationMs: 999,
        now: 9000,
      }).elapsed,
    ).toBe(4200);

    expect(
      deriveMonitorCardViewModel({
        status: 'in_progress',
        localStartedAt: 1000,
        durationMs: 999,
        now: 5500,
      }).elapsed,
    ).toBe(4500);

    // 终态不再用 localStartedAt 外推（防止结束后耗时继续随墙钟涨）
    expect(
      deriveMonitorCardViewModel({
        status: 'completed',
        localStartedAt: 1000,
        durationMs: 999,
        now: 5500,
      }).elapsed,
    ).toBe(999);

    // 移动端不传 localStartedAt，active 且无 elapsedMs 时落回 durationMs（契约 347）
    expect(
      deriveMonitorCardViewModel({
        status: 'in_progress',
        durationMs: 1200,
      }).elapsed,
    ).toBe(1200);
  });

  it('重启兜底 Monitor 显示状态未知并停止外推，真实 Monitor 不受影响', () => {
    const recovered = deriveMonitorCardViewModel({
      status: 'in_progress',
      fallbackSettled: true,
      localStartedAt: 1000,
      durationMs: 1200,
      now: 9000,
    });
    expect(recovered.active).toBe(false);
    expect(recovered.statusKey).toBe('subagentMemberUnknown');
    expect(recovered.elapsed).toBe(1200);

    expect(deriveMonitorCardViewModel({ status: 'in_progress' })).toMatchObject({
      active: true,
      statusKey: 'bgMonitorWatching',
    });
  });
});
