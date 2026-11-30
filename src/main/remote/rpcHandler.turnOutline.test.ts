import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { UnifiedMessage } from '@shared/types';
import { RpcHandler } from './rpcHandler';

function makeHandler(messagesBySession: Record<string, UnifiedMessage[]>): RpcHandler {
  const deps = {
    sessions: {
      list: () => [
        { id: 's-open', archived: false },
        { id: 's-arch', archived: true },
        { id: 's-side', sidechat: true, parentId: 's-open', forkSeedCount: 2 },
        { id: 's-fork', parentId: 's-open', forkSeedCount: 2 },
        { id: 's-chained', parentId: 's-fork', chained: true, forkSeedCount: 2 },
        { id: 's-race', raceId: 'race-1' },
      ],
      getMessages: (id: string) => messagesBySession[id] ?? [],
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  return new RpcHandler(deps);
}

const SAMPLE_MSGS: UnifiedMessage[] = [
  { kind: 'user', id: 'u-1', turnId: 1, text: '第一轮问题', createdAt: 10 } as UnifiedMessage,
  { kind: 'text', id: 't-1', turnId: 1, text: '# 结论一\n这里是第一轮回答正文。', streaming: false, createdAt: 11 } as UnifiedMessage,
  { kind: 'user', id: 'u-2', turnId: 2, text: '第二轮追问', createdAt: 20 } as UnifiedMessage,
  { kind: 'text', id: 't-2', turnId: 2, text: '第二轮纯文本回复', streaming: false, createdAt: 21 } as UnifiedMessage,
];

describe('RpcHandler · session.getTurnOutline', () => {
  it('返回全量历史回合摘要与全局消息下标（正常会话与已归档会话均放行）', async () => {
    const handler = makeHandler({ 's-open': SAMPLE_MSGS, 's-arch': SAMPLE_MSGS });

    const openRes = await handler.handle('session.getTurnOutline', { sessionId: 's-open' }, { deviceId: 'd1', authed: true } as never);
    expect(openRes).toEqual({
      totalMessages: 4,
      items: [
        {
          id: 'u-1',
          turnIndex: 0,
          msgIndex: 0,
          question: '第一轮问题',
          heading: '结论一',
          snippet: '这里是第一轮回答正文。',
        },
        {
          id: 'u-2',
          turnIndex: 1,
          msgIndex: 2,
          question: '第二轮追问',
          snippet: '第二轮纯文本回复',
        },
      ],
    });

    const archRes = await handler.handle('session.getTurnOutline', { sessionId: 's-arch' }, { deviceId: 'd1', authed: true } as never);
    expect(archRes).toEqual(openRes);
  });

  it('sidechat 分支自动跳过 forkSeedCount 种子历史，且保留真实全局 msgIndex', async () => {
    const handler = makeHandler({ 's-side': SAMPLE_MSGS });
    const res = await handler.handle('session.getTurnOutline', { sessionId: 's-side' }, { deviceId: 'd1', authed: true } as never);
    expect(res).toEqual({
      totalMessages: 4,
      items: [
        {
          id: 'u-2',
          turnIndex: 0,
          msgIndex: 2,
          question: '第二轮追问',
          snippet: '第二轮纯文本回复',
        },
      ],
    });
  });

  it('普通 fork 与切引擎派生会话（非 sidechat）保留 forkSeedCount 之前的全部回合目录', async () => {
    const handler = makeHandler({ 's-open': SAMPLE_MSGS, 's-fork': SAMPLE_MSGS, 's-chained': SAMPLE_MSGS });
    const openRes = await handler.handle('session.getTurnOutline', { sessionId: 's-open' }, { deviceId: 'd1', authed: true } as never);
    const forkRes = await handler.handle('session.getTurnOutline', { sessionId: 's-fork' }, { deviceId: 'd1', authed: true } as never);
    const chainedRes = await handler.handle('session.getTurnOutline', { sessionId: 's-chained' }, { deviceId: 'd1', authed: true } as never);
    expect(forkRes).toEqual(openRes);
    expect(chainedRes).toEqual(openRes);
  });

  it('赛马角色会话与未知会话统一按 4004 拒绝（信任边界与 session.getMessages 一致）', async () => {
    const handler = makeHandler({ 's-race': SAMPLE_MSGS });
    await expect(
      handler.handle('session.getTurnOutline', { sessionId: 's-race' }, { deviceId: 'd1', authed: true } as never),
    ).rejects.toMatchObject({ code: 4004 });
    await expect(
      handler.handle('session.getTurnOutline', { sessionId: 's-missing' }, { deviceId: 'd1', authed: true } as never),
    ).rejects.toMatchObject({ code: 4004 });
  });
});
