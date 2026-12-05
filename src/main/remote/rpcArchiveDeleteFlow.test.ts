/**
 * archive.deleteFlow* RPC 控制面锚点（契约 188 跨端收口）。
 *
 * 手机端只经这三条方法发起 / 中止 / 拉取归档批量删除；守卫与错误码必须稳定：
 *  - 已有在途流程 → 4009 busy（全局互斥闸，不允许第二个执行器并行）；
 *  - 非法 kind / sessionIds → -32602；
 *  - stop 无在途流程 → `{ stopped: false }`（幂等）；
 *  - status 始终回权威投影（退出重进后恢复进度横幅与停止钮的数据源）。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  writeMobileLogs: vi.fn(),
}));

import type { ArchiveDeleteFlowSnapshot } from '@shared/archiveDeleteFlow';
import { AppCodedError } from '../app/appResult';
import type { ApplicationServices } from '../composition/application';
import { RemoteError } from './deviceRegistry';
import { createArchiveDeleteFlowRoutes } from './rpcArchiveDeleteFlow';
import type { RpcCtx } from './rpcShared';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function runningFlow(patch: Partial<ArchiveDeleteFlowSnapshot> = {}): ArchiveDeleteFlowSnapshot {
  return {
    flowId: 'flow-1',
    kind: 'manual',
    phase: 'running',
    current: 1,
    total: 3,
    deleted: 0,
    failed: 0,
    skipped: 0,
    stopRequested: false,
    aborted: false,
    startedAt: 1_000,
    origin: 'remote',
    ...patch,
  };
}

function harness(opts: { busy?: boolean } = {}) {
  const start = vi.fn(() => {
    if (opts.busy) throw new Error('should not be called');
    return runningFlow();
  });
  const stop = vi.fn(() => !opts.busy);
  const status = vi.fn(() => ({ flow: opts.busy ? runningFlow() : null, lastOutcome: null }));
  const apps = { archiveDeleteFlow: { start, stop, status } } as unknown as ApplicationServices;
  const routes = createArchiveDeleteFlowRoutes(() => ({ apps }));
  return { routes, start, stop, status };
}

describe('archive.deleteFlow* RPC', () => {
  it('start 透传 kind / sessionIds 并回受理快照', () => {
    const h = harness();
    const res = h.routes['archive.deleteFlowStart']!({ kind: 'cleanup', sessionIds: ['a', 'b'] }, ctx);
    expect(h.start).toHaveBeenCalledWith({ kind: 'cleanup', sessionIds: ['a', 'b'], origin: 'remote' });
    expect(res).toMatchObject({ flowId: 'flow-1', phase: 'running', total: 3 });
  });

  it('start 非法参数 → -32602（kind / sessionIds 形状）', () => {
    const h = harness();
    expect(() => h.routes['archive.deleteFlowStart']!({ kind: 'nope' }, ctx)).toThrowError(RemoteError);
    expect(() => h.routes['archive.deleteFlowStart']!({ kind: 'manual', sessionIds: 'a' }, ctx)).toThrowError(RemoteError);
    expect(() => h.routes['archive.deleteFlowStart']!({ kind: 'manual', sessionIds: [1] }, ctx)).toThrowError(RemoteError);
    expect(h.start).not.toHaveBeenCalled();
  });

  it('宿主单飞 busy → 4009（第二个发起被全局互斥闸拒绝）', () => {
    const apps = {
      archiveDeleteFlow: {
        start: () => {
          throw new AppCodedError('busy', 'archive_delete_flow_busy');
        },
        stop: () => true,
        status: () => ({ flow: null, lastOutcome: null }),
      },
    } as unknown as ApplicationServices;
    const routes = createArchiveDeleteFlowRoutes(() => ({ apps }));
    try {
      routes['archive.deleteFlowStart']!({ kind: 'manual', sessionIds: ['a'] }, ctx);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteError);
      expect((err as RemoteError).code).toBe(4009);
    }
  });

  it('stop 幂等：无在途流程回 stopped=false', () => {
    const h = harness();
    expect(h.routes['archive.deleteFlowStop']!({}, ctx)).toEqual({ stopped: true });
    const idle = harness({ busy: true });
    expect(idle.routes['archive.deleteFlowStop']!({}, ctx)).toEqual({ stopped: false });
  });

  it('status 回宿主权威投影（在途流程原样下发）', () => {
    const h = harness({ busy: true });
    const res = h.routes['archive.deleteFlowStatus']!({}, ctx) as { flow: ArchiveDeleteFlowSnapshot | null };
    expect(res.flow).toMatchObject({ flowId: 'flow-1', phase: 'running' });
  });
});
