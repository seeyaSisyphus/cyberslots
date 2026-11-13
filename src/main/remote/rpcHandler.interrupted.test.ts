/**
 * session.markRead（keepInterrupted） / session.resumeInterrupted / session.setPinned / setLocked 回归单测。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => '/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  writeMobileLogs: vi.fn(),
}));

import { INTERRUPTED_RESUME_PROMPT } from '@shared/interruptedPrompt';
import type { AppSettings, SessionMeta } from '@shared/types';
import { RemoteError } from './deviceRegistry';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function makeMeta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: '重启恢复会话',
    cwd: '/tmp/project',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    interrupted: { at: 1234 },
    unread: true,
    ...partial,
  };
}

function makeHarness(opts: { language?: 'zh' | 'en'; meta?: SessionMeta; dispatching?: boolean } = {}) {
  const live = opts.meta ?? makeMeta();
  const markRead = vi.fn();
  const markReadForSession = vi.fn();
  const setPinned = vi.fn();
  const setLocked = vi.fn();
  const prompt = vi.fn(async () => ({ delivered: true }));
  const announceUser = vi.fn();

  const sessions = {
    list: vi.fn(() => [live]),
    require: vi.fn(() => live),
    isUndoing: vi.fn(() => false),
    isDispatching: vi.fn(() => opts.dispatching ?? false),
    markRead,
    setPinned,
    setLocked,
    announceUser,
    prompt,
    autoTitleRemote: vi.fn(),
  };

  const rpc = new RpcHandler({
    settings: {
      get: () => ({ language: opts.language ?? 'zh', engineOrder: ['codex'], remote: { enabled: false } }) as unknown as AppSettings,
    } as never,
    sessions: sessions as never,
    notifications: { markReadForSession } as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: {
      push: vi.fn(),
      invalidateRuntime: vi.fn(),
      pushRuntimeFor: vi.fn(),
      promptEffort: vi.fn(() => undefined),
    } as never,
    webPush: {} as never,
  } as never);

  return { rpc, markRead, markReadForSession, setPinned, setLocked, prompt };
}

describe('rpcHandler · 重启中断恢复与保留已读', () => {
  it('session.markRead 默认不传 opts（双清 unread 与 interrupted），传 keepInterrupted: true 时透传豁免', async () => {
    const h = makeHarness();

    await h.rpc.handle('session.markRead', { sessionId: 's1' }, ctx);
    expect(h.markRead).toHaveBeenNthCalledWith(1, 's1', undefined);
    expect(h.markReadForSession).toHaveBeenCalledWith('s1');

    await h.rpc.handle('session.markRead', { sessionId: 's1', keepInterrupted: true }, ctx);
    expect(h.markRead).toHaveBeenNthCalledWith(2, 's1', { keepInterrupted: true });
  });

  it.each(['zh', 'en'] as const)(
    'session.resumeInterrupted(%s) 按桌面设置语言取单一真源提示词并通过 sessionSend 投递',
    async (lang) => {
      const h = makeHarness({ language: lang });
      const res = (await h.rpc.handle('session.resumeInterrupted', { sessionId: 's1', nonce: `nonce-resume-${lang}` }, ctx)) as {
        accepted: true;
        messageId: string;
      };

      expect(res.accepted).toBe(true);
      expect(typeof res.messageId).toBe('string');
      expect(h.prompt).toHaveBeenCalledTimes(1);
      expect(h.prompt).toHaveBeenCalledWith(
        's1',
        INTERRUPTED_RESUME_PROMPT[lang],
        undefined,
        undefined,
        res.messageId,
        'user',
        { displayText: INTERRUPTED_RESUME_PROMPT[lang] },
      );
    },
  );

  it('session.resumeInterrupted 当会话已在运行/派发时返回 4009 busy', async () => {
    const h = makeHarness({ meta: makeMeta({ status: 'running' }) });
    await expect(
      h.rpc.handle('session.resumeInterrupted', { sessionId: 's1', nonce: 'nonce-busy' }, ctx),
    ).rejects.toMatchObject({ code: 4009 } satisfies Partial<RemoteError>);
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it('session.setPinned / session.setLocked 共用元数据开关并保持原调用与缺省 true 语义', async () => {
    const h = makeHarness();

    await h.rpc.handle('session.setPinned', { sessionId: 's1' }, ctx);
    await h.rpc.handle('session.setPinned', { sessionId: 's1', pinned: false }, ctx);
    await h.rpc.handle('session.setLocked', { sessionId: 's1' }, ctx);
    await h.rpc.handle('session.setLocked', { sessionId: 's1', locked: false }, ctx);

    expect(h.setPinned).toHaveBeenNthCalledWith(1, 's1', true);
    expect(h.setPinned).toHaveBeenNthCalledWith(2, 's1', false);
    expect(h.setLocked).toHaveBeenNthCalledWith(1, 's1', true);
    expect(h.setLocked).toHaveBeenNthCalledWith(2, 's1', false);
  });
});
