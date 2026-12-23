import { describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
    on: () => undefined,
  },
}));

vi.mock('../util/ipcHandle', () => ({
  handleIpc: (channel: string, fn: (...args: unknown[]) => unknown) => {
    handlers.set(channel, fn);
  },
}));

vi.mock('../platform/loginShellPath', () => ({
  waitForDarwinLoginShellEnv: async () => undefined,
}));

import { IPC } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { registerSessionIpc } from './session.ipc';
import type { IpcRegisterContext } from './types';

function makeMetaWithSeed(id: string): SessionMeta {
  return {
    id,
    title: id,
    engine: 'claude',
    modelId: 'm',
    cwd: '/tmp/repo',
    status: 'idle',
    permissionMode: 'default',
    createdAt: 1,
    updatedAt: 1,
    contextSeed: 'HUGE_CONTEXT_SEED_DATA'.repeat(100),
  } as SessionMeta;
}

describe('session.ipc contextSeed stripping', () => {
  it('session:list / session:fork / session:fork-engine 均剥离 contextSeed', async () => {
    handlers.clear();
    const seeded = makeMetaWithSeed('s1');
    const forked = makeMetaWithSeed('s2');
    const promoted = makeMetaWithSeed('s2-promoted');
    const switched = makeMetaWithSeed('s3');
    const promoteSidechat = vi.fn(async () => promoted);
    const ctx = {
      sessions: {
        list: () => [seeded],
        listForBroadcast: () => [{ ...seeded, contextSeed: undefined }],
      },
      settings: { get: () => ({}) },
      apps: {
        sessionDispatch: {
          forkSession: async () => forked,
          promoteSidechat,
          forkToEngine: async () => switched,
        },
        sessionLifecycle: {},
        subagentRole: {},
      },
      xagent: {},
    } as unknown as IpcRegisterContext;

    registerSessionIpc(ctx);

    const listRes = (await handlers.get(IPC.sessionList)!({})) as SessionMeta[];
    expect(listRes[0]?.contextSeed).toBeUndefined();

    const forkRes = (await handlers.get(IPC.sessionFork)!({}, 's1')) as SessionMeta;
    expect(forkRes.contextSeed).toBeUndefined();

    const promoteRes = (await handlers.get(IPC.sessionPromoteSidechat)!({}, 's1', 'op-1')) as SessionMeta;
    expect(promoteRes.contextSeed).toBeUndefined();
    expect(promoteSidechat).toHaveBeenCalledWith('s1', 'op-1');
    await expect(handlers.get(IPC.sessionPromoteSidechat)!({}, '', 'op-1')).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(handlers.get(IPC.sessionPromoteSidechat)!({}, '  s1  ', 'op-1')).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(handlers.get(IPC.sessionPromoteSidechat)!({}, 's1', '   ')).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(handlers.get(IPC.sessionPromoteSidechat)!({}, 's1', '  ' + 'x'.repeat(64) + '  ')).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(handlers.get(IPC.sessionPromoteSidechat)!({}, 's1', 'x'.repeat(65))).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(handlers.get(IPC.sessionPromoteSidechat)!({}, 's1', 123)).rejects.toMatchObject({ code: 'invalid-params' });

    const forkEngineRes = (await handlers.get(IPC.sessionForkEngine)!({}, 's1', 'codex')) as SessionMeta;
    expect(forkEngineRes.contextSeed).toBeUndefined();

    ctx.sessions.create = async () => makeMetaWithSeed('s4');
    handlers.clear();
    registerSessionIpc(ctx);
    const createRes = (await handlers.get(IPC.sessionCreate)!({}, { engine: 'claude', cwd: '/tmp/repo' })) as SessionMeta;
    expect(createRes.contextSeed).toBeUndefined();
  });
});
