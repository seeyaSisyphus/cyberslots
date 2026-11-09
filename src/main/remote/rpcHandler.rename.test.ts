import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import type { SessionMeta } from '@shared/types';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

describe('session.rename 权威回执', () => {
  it('返回带标题版本戳的完整会话投影', async () => {
    const live: SessionMeta = {
      id: 's1',
      engine: 'antigravity',
      title: '旧标题',
      cwd: '/repo',
      chatMode: 'work',
      modelId: 'gemini',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    };
    const sessions = {
      list: () => [live],
      rename: vi.fn((id: string, title: string) => {
        if (id !== live.id) throw new Error('unknown session');
        live.title = title;
        live.titleUpdatedAt = 20;
      }),
    };
    const rpc = new RpcHandler({ sessions } as never);

    await expect(rpc.handle('session.rename', { sessionId: 's1', title: '新标题' }, ctx)).resolves.toMatchObject({
      id: 's1',
      title: '新标题',
      titleUpdatedAt: 20,
      status: 'idle',
      modelId: 'gemini',
    });
    expect(sessions.rename).toHaveBeenCalledWith('s1', '新标题');
  });
});
