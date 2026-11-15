/**
 * xagentRpc 单元测试：
 * - `countPendingXAgentAskReturns` / `xagentRuntimeFields` 按 `defaultReturnMode === 'ask'` 与未回传终态过滤；
 * - `sanitizeXAgentPublicPatch` 白名单校验与边界钳位；
 * - `dispatchXAgentRpc` 分发 `xagent.tasks` / `xagent.dispatchReturn` / `xagent.cancel` / `xagent.composerPresence`
 *   及 `-32602` / `-32601` 拒绝分支。
 */
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_XAGENT_SETTINGS, type XAgentTaskPublicView } from '@shared/xagent';
import type { AppSettings, SessionMeta } from '@shared/types';
import {
  countPendingXAgentAskReturns,
  dispatchXAgentRpc,
  sanitizeXAgentPublicPatch,
  xagentRuntimeFields,
  type XAgentRemotePort,
} from './xagentRpc';

function makeSettings(over: Partial<AppSettings> = {}): AppSettings {
  return {
    xagent: { ...DEFAULT_XAGENT_SETTINGS },
    ...over,
  } as AppSettings;
}

function makeTask(id: string, status: XAgentTaskPublicView['status'], over: Partial<XAgentTaskPublicView> = {}): XAgentTaskPublicView {
  return {
    taskId: id,
    parentSessionId: 'p1',
    engine: 'claude',
    access: 'shared',
    status,
    startedAt: 1000,
    updatedAt: 2000,
    elapsedMs: 1000,
    ...over,
  };
}

function makePort(tasks: XAgentTaskPublicView[] = []): XAgentRemotePort {
  return {
    listTasksForParent: vi.fn(() => tasks),
    dispatchPendingReturn: vi.fn(async () => ({ dispatched: true, count: tasks.length })),
    cancelTaskFromUi: vi.fn(async () => true),
    setComposerPresence: vi.fn(),
    onParentUserTurn: vi.fn(),
  };
}

describe('xagentRpc', () => {
  it('countPendingXAgentAskReturns / xagentRuntimeFields 仅在 ask 模式计入未回传的非 parent_closed 终态任务', () => {
    const tasks = [
      makeTask('t1', 'completed'),
      makeTask('t2', 'failed', { returnedToParent: true }),
      makeTask('t3', 'cancelled', { closeReason: 'parent_closed' }),
      makeTask('t4', 'timed_out'),
      makeTask('t5', 'running'),
    ];
    const port = makePort(tasks);

    expect(countPendingXAgentAskReturns(port, makeSettings({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'always' } }), 'p1')).toBe(0);
    expect(xagentRuntimeFields(port, makeSettings(), 'p1')).toEqual({});

    const askSettings = makeSettings({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'ask' } });
    expect(countPendingXAgentAskReturns(port, askSettings, 'p1')).toBe(2);
    expect(xagentRuntimeFields(port, askSettings, 'p1')).toEqual({ xagentAskReturnCount: 2 });
  });

  it('sanitizeXAgentPublicPatch 忽略空/非对象补丁并钳位数值字段', () => {
    const current = makeSettings();
    expect(sanitizeXAgentPublicPatch(null, current)).toBeUndefined();
    expect(sanitizeXAgentPublicPatch({}, current)).toBeUndefined();
    expect(sanitizeXAgentPublicPatch(['x'], current)).toBeUndefined();

    expect(
      sanitizeXAgentPublicPatch(
        { enabled: false, defaultReturnMode: 'ask', taskTimeoutMin: 9999, waitTimeoutSec: 1 },
        current,
      ),
    ).toEqual({
      enabled: false,
      defaultReturnMode: 'ask',
      taskTimeoutMin: 1440,
      waitTimeoutSec: 5,
    });
  });

  it('dispatchXAgentRpc 正确路由 4 个 RPC 方法并校验入参', async () => {
    const tasks = [makeTask('t1', 'completed')];
    const port = makePort(tasks);
    const meta = { id: 'p1' } as SessionMeta;
    const ctx = { xagent: port, requireSession: vi.fn(() => meta) };

    expect(await dispatchXAgentRpc('xagent.tasks', { sessionId: 'p1' }, ctx)).toEqual({ tasks });
    expect(await dispatchXAgentRpc('xagent.dispatchReturn', { sessionId: 'p1' }, ctx)).toEqual({
      dispatched: true,
      count: 1,
    });

    expect(await dispatchXAgentRpc('xagent.cancel', { sessionId: 'p1', taskId: 'xagent:t1' }, ctx)).toEqual({
      cancelled: true,
    });
    expect(port.cancelTaskFromUi).toHaveBeenCalledWith('t1', 'p1');

    expect(await dispatchXAgentRpc('xagent.composerPresence', { sessionId: 'p1', active: true }, ctx)).toEqual({
      ok: true,
    });
    expect(port.setComposerPresence).toHaveBeenCalledWith('p1', true);

    await expect(dispatchXAgentRpc('xagent.cancel', { sessionId: 'p1', taskId: '   ' }, ctx)).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      dispatchXAgentRpc('xagent.composerPresence', { sessionId: 'p1', active: 'yes' }, ctx),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(dispatchXAgentRpc('xagent.unknown', { sessionId: 'p1' }, ctx)).rejects.toMatchObject({
      code: -32601,
    });

    // 无 xagent 服务时的降级响应
    expect(
      await dispatchXAgentRpc('xagent.dispatchReturn', { sessionId: 'p1' }, { xagent: undefined, requireSession: () => meta }),
    ).toEqual({ dispatched: false, count: 0, reason: 'unavailable' });
  });
});
