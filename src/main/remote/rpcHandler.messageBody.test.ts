/**
 * session.messageBody 契约单测：手机端展开工具卡时按需拉取**全文正文**。
 *
 * 为什么这条 RPC 必须有测试：投影层对终态超阈值的 detail/command/子代理过程流
 * 只带 `*Deferred` 标记（不随帧下发大正文），本 RPC 是这些正文的**唯一取回通道**。
 * 若它截断或漏字段，「数据层不截断」（2026-09-23 用户原则）就在 defer 时代静默丢失
 * —— 表现是手机端展开卡读到半句，而桌面读全文（正是该原则要消除的分裂）。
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
}));

import type { ToolCallContent, UnifiedMessage } from '@shared/types';
import { RpcHandler } from './rpcHandler';

/** ≥64KB 哨兵正文：跨过投影层所有历史刀口（4KB/8KB/64KB），头尾俱在才好判截断。 */
const LONG = 'BODY-HEAD' + 'b'.repeat(70000) + 'BODY-TAIL';

function toolMsg(partial: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> & { content?: ToolCallContent }): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id: 'm-1',
    turnId: 1,
    toolCallId: 'tc-1',
    title: 'run tests',
    toolKind: 'execute',
    status: 'completed',
    createdAt: 123,
    ...partial,
  } as Extract<UnifiedMessage, { kind: 'tool_call' }>;
}

function callBody(messages: UnifiedMessage[], params: Record<string, unknown>): unknown {
  const deps = {
    sessions: {
      // `s-lane` 必须**真的在列表里且带 raceId**：否则「会话面被拒」的断言走的是
      // 「不在列表」分支，守卫里的 `m.raceId` 检查被删掉该用例仍会绿（钉不严）。
      list: () => [{ id: 's-1' }, { id: 's-lane', raceId: 'race-1' }],
      getMessages: () => messages,
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const handler = new RpcHandler(deps) as unknown as {
    sessionMessageBody(p: Record<string, unknown>): unknown;
  };
  return handler.sessionMessageBody(params);
}

/** 赛马泳道通道：角色会话带 raceId，会话面守卫会拒，故必须走 race.messageBody。 */
function callRaceBody(group: unknown, messages: UnifiedMessage[], params: Record<string, unknown>): unknown {
  const deps = {
    race: { get: (id: string) => (id === 'race-1' ? group : null) },
    sessions: {
      list: () => [{ id: 's-lane', raceId: 'race-1' }],
      metaOf: () => ({ id: 's-lane', raceId: 'race-1' }),
      getMessages: () => messages,
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const handler = new RpcHandler(deps) as unknown as {
    raceMessageBody(p: Record<string, unknown>): unknown;
  };
  return handler.raceMessageBody(params);
}

describe('session.messageBody · 按需正文全文', () => {
  it('取回超长 detail / command 的全文（头尾俱在、无省略号、长度相等）', () => {
    const body = callBody([toolMsg({ content: { text: LONG, command: LONG } })], { sessionId: 's-1', messageId: 'm-1' }) as {
      detail?: string;
      command?: string;
    };
    expect(body.detail).toBe(LONG);
    expect(body.command).toBe(LONG);
    expect(body.detail?.startsWith('BODY-HEAD')).toBe(true);
    expect(body.detail?.endsWith('BODY-TAIL')).toBe(true);
    expect(body.detail?.length).toBe(LONG.length);
    expect(body.detail).not.toContain('…');
  });

  it('取回子代理过程流全文（条数不被砍、单条不被截）', () => {
    const tx = Array.from({ length: 300 }, (_, i) => ({
      seq: i,
      kind: 'text' as const,
      text: i === 0 ? LONG : `tx-${i}`,
      ts: i,
    }));
    const body = callBody(
      [toolMsg({ toolKind: 'task', toolName: 'task', content: { progress: { line: 'L', transcript: tx } } })],
      { sessionId: 's-1', messageId: 'm-1' },
    ) as { progress?: { transcript?: unknown[] } };
    expect(body.progress?.transcript).toHaveLength(300);
  });

  it('侧车外置的终态大转录（仅有 transcriptRef）：messageBody 按需从宿主回读完整条目', () => {
    const tx = Array.from({ length: 50 }, (_, i) => ({
      seq: i + 1,
      kind: 'text' as const,
      text: `sidecar-${i}`,
      ts: i + 1,
    }));
    const offloadedCard = toolMsg({
      toolKind: 'task',
      toolName: 'task',
      content: {
        progress: {
          line: 'done',
          transcriptRef: '0123456789abcdef0123456789abcdef.json',
          transcriptCount: 50,
        },
      },
    });
    const deps = {
      sessions: {
        list: () => [{ id: 's-1', archived: false }],
        getMessages: () => [offloadedCard],
        readMessageTranscriptSync: (sid: string, mid: string) =>
          sid === 's-1' && mid === 'm-1' ? tx : undefined,
      },
      settings: { get: () => ({}) },
    } as unknown as ConstructorParameters<typeof RpcHandler>[0];
    const handler = new RpcHandler(deps) as unknown as {
      sessionMessageBody(p: Record<string, unknown>): unknown;
    };
    const body = handler.sessionMessageBody({ sessionId: 's-1', messageId: 'm-1' }) as {
      progress?: { transcript?: Array<{ text?: string }> };
    };
    expect(body.progress?.transcript).toHaveLength(50);
    expect(body.progress?.transcript?.[0]?.text).toBe('sidecar-0');
    expect(body.progress?.transcript?.[49]?.text).toBe('sidecar-49');

    // 侧车缺失（返回 undefined）时不抛错，体中省略 transcript
    const missingDeps = {
      sessions: {
        list: () => [{ id: 's-1', archived: false }],
        getMessages: () => [offloadedCard],
        readMessageTranscriptSync: () => undefined,
      },
      settings: { get: () => ({}) },
    } as unknown as ConstructorParameters<typeof RpcHandler>[0];
    const missingHandler = new RpcHandler(missingDeps) as unknown as {
      sessionMessageBody(p: Record<string, unknown>): unknown;
    };
    const missingBody = missingHandler.sessionMessageBody({ sessionId: 's-1', messageId: 'm-1' }) as {
      progress?: { transcript?: unknown };
    };
    expect(missingBody.progress?.transcript).toBeUndefined();

    // race.messageBody 泳道外置侧车同样经 readMessageTranscriptSync 完整回取
    const raceDeps = {
      race: { get: (id: string) => (id === 'race-1' ? { id: 'race-1', sessions: { racerA: 's-lane' } } : null) },
      sessions: {
        list: () => [{ id: 's-lane', archived: false, raceId: 'race-1' }],
        metaOf: () => ({ id: 's-lane', archived: false, raceId: 'race-1' }),
        getMessages: () => [offloadedCard],
        readMessageTranscriptSync: (sid: string, mid: string) =>
          sid === 's-lane' && mid === 'm-1' ? tx : undefined,
      },
      settings: { get: () => ({}) },
    } as unknown as ConstructorParameters<typeof RpcHandler>[0];
    const raceHandler = new RpcHandler(raceDeps) as unknown as {
      raceMessageBody(p: Record<string, unknown>): unknown;
    };
    const raceBody = raceHandler.raceMessageBody({
      raceId: 'race-1',
      role: 'racerA',
      messageId: 'm-1',
    }) as { progress?: { transcript?: Array<{ text?: string }> } };
    expect(raceBody.progress?.transcript).toHaveLength(50);
    expect(raceBody.progress?.transcript?.[0]?.text).toBe('sidecar-0');
  });

  it('消息不存在 → message_not_found（4000）', () => {
    expect(() => callBody([toolMsg({})], { sessionId: 's-1', messageId: 'nope' })).toThrow(/message_not_found/);
  });

  it('非 tool_call 的 id → message_not_found（不误答其他类型消息）', () => {
    const thinking: UnifiedMessage = { kind: 'thinking', id: 'm-1', turnId: 1, text: 'x', createdAt: 1 } as UnifiedMessage;
    expect(() => callBody([thinking], { sessionId: 's-1', messageId: 'm-1' })).toThrow(/message_not_found/);
  });

  it('会话不存在 → session not found（4004）', () => {
    expect(() => callBody([toolMsg({})], { sessionId: 'other', messageId: 'm-1' })).toThrow(/session not found/);
  });

  it('赛马角色会话：会话面被拒（4004），race 面可取回全文', () => {
    // 审核发现的阻断：角色会话带 raceId，`session.messageBody` 的守卫一律拒；
    // 而 race.messages 的投影同样带 *Deferred 标记 —— 泳道必须有自己的取回通道，
    // 否则泳道内大正文从「内联可见」退化为「不可达」。
    const laneMsg = toolMsg({ content: { text: LONG } });
    expect(() => callBody([laneMsg], { sessionId: 's-lane', messageId: 'm-1' })).toThrow(/session not found/);

    const body = callRaceBody({ id: 'race-1', sessions: { racerA: 's-lane' } }, [laneMsg], {
      raceId: 'race-1',
      role: 'racerA',
      messageId: 'm-1',
    }) as { detail?: string };
    expect(body.detail).toBe(LONG);
    expect(body.detail?.startsWith('BODY-HEAD')).toBe(true);
    expect(body.detail?.endsWith('BODY-TAIL')).toBe(true);
  });

  it('race 面：角色无会话 / 非法 role / race 不存在 → 拒绝', () => {
    expect(() =>
      callRaceBody({ id: 'race-1', sessions: {} }, [toolMsg({})], { raceId: 'race-1', role: 'racerA', messageId: 'm-1' }),
    ).toThrow(/session not found/);
    expect(() =>
      callRaceBody({ id: 'race-1', sessions: { racerA: 's-lane' } }, [toolMsg({})], { raceId: 'race-1', role: 'bogus', messageId: 'm-1' }),
    ).toThrow(/invalid_params: role/);
    expect(() =>
      callRaceBody(null, [toolMsg({})], { raceId: 'race-x', role: 'racerA', messageId: 'm-1' }),
    ).toThrow(/race_not_found/);
  });
});
