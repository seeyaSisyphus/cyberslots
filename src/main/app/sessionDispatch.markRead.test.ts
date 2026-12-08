import { describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import { MAX_MARK_READ_BATCH, SessionDispatchAppService, type SessionDispatchDeps } from './sessionDispatch';

function makeBaseSessions(overrides: Partial<SessionDispatchDeps['sessions']> = {}): SessionDispatchDeps['sessions'] {
  return {
    list: () => [],
    prompt: vi.fn(),
    steer: vi.fn(),
    cancelSteer: vi.fn(),
    cancel: vi.fn(),
    cancelSubagents: vi.fn(),
    setGoal: vi.fn(),
    controlGoal: vi.fn(),
    fork: vi.fn(),
    warmUp: vi.fn(),
    rename: vi.fn(),
    ...overrides,
  };
}

function makeService(
  sessionsOverrides: Partial<SessionDispatchDeps['sessions']>,
  notifications?: SessionDispatchDeps['notifications'],
): SessionDispatchAppService {
  return new SessionDispatchAppService({
    sessions: makeBaseSessions(sessionsOverrides),
    settings: { get: () => ({ language: 'zh' } as unknown as AppSettings) },
    notifications,
  });
}

describe('SessionDispatchAppService.markRead / markReadBatch', () => {
  it('单参 markRead 保持 1 参数透传与 markReadForSession 语义', () => {
    const markRead = vi.fn();
    const markReadForSession = vi.fn();
    const markReadForSessionKinds = vi.fn();
    const svc = makeService({ markRead }, { markReadForSession, markReadForSessionKinds });

    svc.markRead('s1');

    expect(markRead).toHaveBeenCalledWith('s1');
    expect(markReadForSession).toHaveBeenCalledWith('s1');
    expect(markReadForSessionKinds).not.toHaveBeenCalled();
  });

  it('markRead({ keepInterrupted: true }) 透传选项且仅清完成态通知，保留 pending question/error', () => {
    const markRead = vi.fn();
    const markReadForSession = vi.fn();
    const markReadForSessionKinds = vi.fn();
    const svc = makeService({ markRead }, { markReadForSession, markReadForSessionKinds });

    svc.markRead('s1', { keepInterrupted: true });

    expect(markRead).toHaveBeenCalledWith('s1', { keepInterrupted: true });
    expect(markReadForSessionKinds).toHaveBeenCalledTimes(1);
    expect(markReadForSessionKinds).toHaveBeenCalledWith(['s1'], ['taskComplete', 'goal', 'cron']);
    expect(markReadForSession).not.toHaveBeenCalled();
  });

  it('markRead({ keepInterrupted: true }) 在缺少 markReadForSessionKinds 时退回 markReadForKind，绝不误调 markReadForSession', () => {
    const markRead = vi.fn();
    const markReadForSession = vi.fn();
    const markReadForKind = vi.fn();
    const svcWithKind = makeService({ markRead }, { markReadForSession, markReadForKind });

    svcWithKind.markRead('s1', { keepInterrupted: true });
    expect(markReadForKind.mock.calls).toEqual([
      ['s1', 'taskComplete'],
      ['s1', 'goal'],
      ['s1', 'cron'],
    ]);
    expect(markReadForSession).not.toHaveBeenCalled();

    const markReadForSessionOnly = vi.fn();
    const svcMinimal = makeService({ markRead }, { markReadForSession: markReadForSessionOnly });
    svcMinimal.markRead('s1', { keepInterrupted: true });
    expect(markReadForSessionOnly).not.toHaveBeenCalled();
  });

  it('markReadBatch 无 opts 时与单参 markRead 同口径清全量通知；keepInterrupted 仅清完成态通知', () => {
    const markRead = vi.fn();
    const markReadBatch = vi.fn();
    const markReadForSession = vi.fn();
    const markReadForSessionKinds = vi.fn();
    const svc = makeService(
      { markRead, markReadBatch },
      { markReadForSession, markReadForSessionKinds },
    );

    svc.markReadBatch(['s1', '', 's2', 's1']);

    expect(markReadBatch).toHaveBeenCalledTimes(1);
    expect(markReadBatch).toHaveBeenCalledWith(['s1', 's2']);
    expect(markRead).not.toHaveBeenCalled();
    expect(markReadForSession.mock.calls).toEqual([['s1'], ['s2']]);
    expect(markReadForSessionKinds).not.toHaveBeenCalled();

    markReadForSession.mockClear();
    markReadBatch.mockClear();

    svc.markReadBatch(['s1', '', 's2', 's1'], { keepInterrupted: true });
    expect(markReadBatch).toHaveBeenCalledWith(['s1', 's2'], { keepInterrupted: true });
    expect(markReadForSessionKinds).toHaveBeenCalledTimes(1);
    expect(markReadForSessionKinds).toHaveBeenCalledWith(['s1', 's2'], ['taskComplete', 'goal', 'cron']);
    expect(markReadForSession).not.toHaveBeenCalled();
  });

  it('markReadBatch 超过 MAX_MARK_READ_BATCH 时截断批处理长度并返回实际处理的 ids 以防 IPC/批处理过载', () => {
    const markReadBatch = vi.fn();
    const markReadForSessionKinds = vi.fn();
    const svc = makeService({ markReadBatch }, { markReadForSession: vi.fn(), markReadForSessionKinds });
    const huge = Array.from({ length: MAX_MARK_READ_BATCH + 25 }, (_, i) => `s-${i}`);

    const applied = svc.markReadBatch(huge, { keepInterrupted: true });

    expect(markReadBatch).toHaveBeenCalledTimes(1);
    const forwarded = markReadBatch.mock.calls[0]![0] as string[];
    expect(forwarded).toHaveLength(MAX_MARK_READ_BATCH);
    expect(forwarded[0]).toBe('s-0');
    expect(forwarded[MAX_MARK_READ_BATCH - 1]).toBe(`s-${MAX_MARK_READ_BATCH - 1}`);
    expect(applied).toEqual(forwarded);
  });

  it('markReadBatch 透传 keepInterrupted 且空列表直接 no-op', () => {
    const markReadBatch = vi.fn();
    const markReadForSessionKinds = vi.fn();
    const svc = makeService(
      { markReadBatch },
      { markReadForSession: vi.fn(), markReadForSessionKinds },
    );

    svc.markReadBatch([]);
    svc.markReadBatch(['', '']);
    expect(markReadBatch).not.toHaveBeenCalled();
    expect(markReadForSessionKinds).not.toHaveBeenCalled();

    svc.markReadBatch(['s1', 's2'], { keepInterrupted: true });
    expect(markReadBatch).toHaveBeenCalledWith(['s1', 's2'], { keepInterrupted: true });
    expect(markReadForSessionKinds).toHaveBeenCalledWith(['s1', 's2'], ['taskComplete', 'goal', 'cron']);
  });

  it('markReadBatch 在 mock 缺少 sessions.markReadBatch 与 markReadForSessionKinds 时逐条安全回落', () => {
    const markRead = vi.fn();
    const markReadForSession = vi.fn();
    const svc = makeService({ markRead }, { markReadForSession });

    svc.markReadBatch(['s1', 's2', 's1']);

    expect(markRead.mock.calls).toEqual([['s1'], ['s2']]);
    expect(markReadForSession.mock.calls).toEqual([['s1'], ['s2']]);

    const markRead2 = vi.fn();
    const markReadForSession2 = vi.fn();
    const svcKeep = makeService({ markRead: markRead2 }, { markReadForSession: markReadForSession2 });
    svcKeep.markReadBatch(['s1'], { keepInterrupted: true });
    expect(markRead2).toHaveBeenCalledWith('s1', { keepInterrupted: true });
    expect(markReadForSession2).not.toHaveBeenCalled();
  });
});
