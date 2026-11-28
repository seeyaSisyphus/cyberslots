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
  stripXAgentTaskPayloadsForRemote,
  xagentDigestFields,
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

    // 接入 countPendingAskReturns 时，always 降级态（触顶/重试耗尽）亦可通过 runtime 计数恢复横幅；off 模式始终归零
    const degradedPort = { ...port, countPendingAskReturns: vi.fn(() => 2) };
    const alwaysSettings = makeSettings({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'always' } });
    expect(countPendingXAgentAskReturns(degradedPort, alwaysSettings, 'p1')).toBe(2);
    expect(xagentRuntimeFields(degradedPort, alwaysSettings, 'p1')).toEqual({ xagentAskReturnCount: 2 });
    const offSettings = makeSettings({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'off' } });
    expect(countPendingXAgentAskReturns(degradedPort, offSettings, 'p1')).toBe(0);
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

  it('xagentDigestFields 区分宿主代理(host)与引擎后台(engineBgActive)并正确聚合 bgActive', () => {
    const emptyPort = makePort([]);
    const onlyHostLedger = xagentDigestFields(
      emptyPort,
      'p1',
      [{ status: 'running', owner: 'host' }],
      { alive: 0, pending: 0 },
    );
    expect(onlyHostLedger.engineBgActive).toBeFalsy();
    expect(onlyHostLedger.xagentActive).toBe(false);
    expect(onlyHostLedger.bgActive).toBeFalsy();

    const engineLedger = xagentDigestFields(emptyPort, 'p1', [{ status: 'running', owner: 'engine' }], {
      alive: 0,
      pending: 0,
    });
    expect(engineLedger.engineBgActive).toBe(true);
    expect(engineLedger.xagentActive).toBe(false);
    expect(engineLedger.bgActive).toBe(true);

    const aliveBg = xagentDigestFields(emptyPort, 'p1', [], { alive: 1, pending: 0 });
    expect(aliveBg.engineBgActive).toBe(true);
    expect(aliveBg.bgActive).toBe(true);

    const runningXAgent = xagentDigestFields(makePort([makeTask('t-run', 'running')]), 'p1', [], {
      alive: 0,
      pending: 0,
    });
    expect(runningXAgent.engineBgActive).toBeFalsy();
    expect(runningXAgent.xagentActive).toBe(true);
    expect(runningXAgent.bgActive).toBe(true);
  });

  it('dispatchXAgentRpc 仅在读快照(xagent.tasks)打非权威 sync 戳，写命令(dispatchReturn)不打戳', async () => {
    const port = makePort([makeTask('t1', 'completed')]);
    const meta = { id: 'p1' } as SessionMeta;
    const stampSync = vi.fn();
    const ctx = { xagent: port, requireSession: vi.fn(() => meta) };
    const rpcCtx = { connId: 'c1', deviceId: 'd1', stampSync };

    await dispatchXAgentRpc('xagent.tasks', { sessionId: 'p1' }, ctx, rpcCtx);
    expect(stampSync).toHaveBeenCalledTimes(1);
    expect(stampSync).toHaveBeenCalledWith('xagent', 'p1', false);

    stampSync.mockClear();
    await dispatchXAgentRpc('xagent.dispatchReturn', { sessionId: 'p1' }, ctx, rpcCtx);
    expect(stampSync).not.toHaveBeenCalled();
  });

  it('stripXAgentTaskPayloadsForRemote 与 xagent.tasks RPC 剥离 resultSummary 与 error，防 128KiB 投影爆帧', async () => {
    const hugeSummary = 'SUM-HEAD-' + 's'.repeat(220_000) + '-SUM-TAIL';
    const hugeError = 'ERR-LINE-1\n' + 'e'.repeat(5_000) + '\nERR-TAIL';
    const richTask = makeTask('t-big', 'completed', {
      resultSummary: hugeSummary,
      error: hugeError,
      returnedToParent: true,
      closeReason: 'normal',
      usage: { inputTokens: 12, outputTokens: 34 },
    });
    const activeWithProgress = makeTask('t-run-lp', 'running', {
      liveProgress: {
        phase: 'writing',
        toolCallCount: 4,
        outputChars: 2048,
        thinkingChars: 500,
        lastActivityAt: 1800,
        idleMs: 200,
      },
    });
    const stripped = stripXAgentTaskPayloadsForRemote([richTask, activeWithProgress]);
    expect(stripped).toHaveLength(2);
    expect(stripped[0]!.resultSummary).toBeUndefined();
    expect(stripped[0]!.error).toBeUndefined();
    expect('resultSummary' in stripped[0]!).toBe(false);
    expect('error' in stripped[0]!).toBe(false);
    expect(stripped[0]).toMatchObject({
      taskId: 't-big',
      status: 'completed',
      returnedToParent: true,
      closeReason: 'normal',
      usage: { inputTokens: 12, outputTokens: 34 },
    });
    expect(stripped[1]!.liveProgress).toEqual(activeWithProgress.liveProgress);

    const ctx = {
      xagent: makePort([richTask]),
      requireSession: vi.fn(() => ({ id: 'p1' }) as SessionMeta),
    };
    const rpcRes = (await dispatchXAgentRpc('xagent.tasks', { sessionId: 'p1' }, ctx)) as {
      tasks: XAgentTaskPublicView[];
    };
    expect(rpcRes.tasks).toHaveLength(1);
    expect(rpcRes.tasks[0]!.resultSummary).toBeUndefined();
    expect(rpcRes.tasks[0]!.error).toBeUndefined();
    expect(JSON.stringify(rpcRes)).not.toContain('SUM-HEAD');
    expect(JSON.stringify(rpcRes)).not.toContain('ERR-LINE-1');
  });

  it('P1-3：xagent.tasks 在 port 实现 countPendingAskReturns 时附带权威 askPendingCount（含消隐归零）', async () => {
    const task = makeTask('t-dismissed', 'completed');
    const dismissedPort: XAgentRemotePort = {
      ...makePort([task]),
      countPendingAskReturns: vi.fn(() => 0),
    };
    const pendingPort: XAgentRemotePort = {
      ...makePort([task]),
      countPendingAskReturns: vi.fn(() => 1),
    };
    const meta = { id: 'p1' } as SessionMeta;

    expect(
      await dispatchXAgentRpc('xagent.tasks', { sessionId: 'p1' }, { xagent: dismissedPort, requireSession: () => meta }),
    ).toEqual({ tasks: [task], askPendingCount: 0 });
    expect(
      await dispatchXAgentRpc('xagent.tasks', { sessionId: 'p1' }, { xagent: pendingPort, requireSession: () => meta }),
    ).toEqual({ tasks: [task], askPendingCount: 1 });
  });
});
