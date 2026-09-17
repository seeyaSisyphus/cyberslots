/**
 * OpencodeEventHub 路由契约 + 子代理转录**真实链路**端到端采集。
 *
 * 背景（2026-09-16 审核修复）：opencode 子代理转录此前恒空，根因在分发层——
 *   · `dispatch` 严格按 `properties.sessionID` 分发（opencode 1.18.27 的 zod
 *     schema 实证：`message.updated` = {sessionID, info}、`message.part.updated`
 *     = {sessionID, part, time}）；
 *   · 子会话事件**只**进子会话 listener，父 listener 一条都收不到；
 *   · 适配层原先只在 `onSse` 记角色，于是子会话 part 因角色未知被全部丢弃。
 *
 * 适配层单测用 hub 桩驱动 listener，恰好绕开了「谁被分发到」这一层；本文件用
 * **真实 hub + 真实 SSE 帧**把「分发 → 子会话订阅 → 角色登记 → part 还原 →
 * 父卡转录」整条链钉死，并把子会话 idle 的订阅释放锁在 hub 台账层面。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { OpencodeAdapter } from './OpencodeAdapter';
import { OpencodeEventHub } from './OpencodeEventHub';
import type { OpencodeServerHost } from './OpencodeServerHost';

type Json = Record<string, unknown>;
type SseFrame = { type: string; properties: Json };

/** hub 私面（测试直读台账，证明真实退订而非桩计数）。 */
type HubInternals = { channels: Map<string, { listeners: Map<string, Set<unknown>>; abort?: AbortController }> };

const CWD = 'D:/proj/oc-hub-test';
const DIR = CWD.replace(/\\/g, '/');

const hostStub = (): OpencodeServerHost =>
  ({
    url: 'http://127.0.0.1:4096',
    running: true,
    gen: 1,
    headers: () => ({}) as Record<string, string>,
    onExit: () => () => {},
  }) as unknown as OpencodeServerHost;

/** SSE 响应：首帧一次性灌入，随后保持连接（abort 时关流，避免 hub 重连抖动）。 */
function sseResponse(frames: SseFrame[], signal?: AbortSignal | null): Response {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (body) controller.enqueue(new TextEncoder().encode(body));
      const close = (): void => {
        try {
          controller.close();
        } catch {
          /* 已关 */
        }
      };
      if (signal?.aborted) close();
      else signal?.addEventListener('abort', close);
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** 首次 fetch 返回帧流，后续（重连）保持空挂——不发重复帧。 */
function stubFetch(frames: SseFrame[]): void {
  let calls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      return sseResponse(calls === 1 ? frames : [], init?.signal ?? null);
    }),
  );
}

const waitFor = async (pred: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor 超时：期望事件未到达');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** 父会话 assistant 消息 + task 工具 part（metadata.sessionId = 子会话）。 */
const parentTaskFrames = (childId: string): SseFrame[] => [
  {
    type: 'message.updated',
    properties: { sessionID: 'parent-1', info: { id: 'pm-1', sessionID: 'parent-1', role: 'assistant' } },
  },
  {
    type: 'message.part.updated',
    properties: {
      sessionID: 'parent-1',
      part: {
        id: 'tp-1',
        messageID: 'pm-1',
        sessionID: 'parent-1',
        type: 'tool',
        tool: 'task',
        callID: 'call-1',
        state: { status: 'running', input: { description: '审计代码' }, metadata: { sessionId: childId } },
      },
    },
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpencodeEventHub 分发契约（真实 hub + 真实 SSE 帧）', () => {
  it('会话事件严格按 properties.sessionID 分发：父 listener 收不到子会话事件', async () => {
    stubFetch([
      { type: 'message.updated', properties: { sessionID: 'parent-1', info: { id: 'pm-1', role: 'assistant' } } },
      { type: 'message.updated', properties: { sessionID: 'child-1', info: { id: 'cm-1', role: 'assistant' } } },
      { type: 'message.part.updated', properties: { sessionID: 'child-1', part: { id: 'cp-1' } } },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const parentSeen: string[] = [];
    const childSeen: string[] = [];
    const unsubParent = hub.subscribe(DIR, 'parent-1', (e) => parentSeen.push(e.type));
    const unsubChild = hub.subscribe(DIR, 'child-1', (e) => childSeen.push(e.type));

    await waitFor(() => childSeen.length >= 2);

    expect(parentSeen).toEqual(['message.updated']);
    expect(childSeen).toEqual(['message.updated', 'message.part.updated']);
    unsubParent();
    unsubChild();
  });
});

describe('OpenCode 子代理转录：真实 hub 端到端采集（P1 回归）', () => {
  it('父 task part → 订阅子会话 → 子 assistant part 还原成父卡转录条目', async () => {
    const events: EngineEvent[] = [];
    stubFetch([
      ...parentTaskFrames('child-1'),
      {
        type: 'message.updated',
        properties: { sessionID: 'child-1', info: { id: 'cm-1', sessionID: 'child-1', role: 'assistant' } },
      },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child-1',
          part: { id: 'cp-1', messageID: 'cm-1', sessionID: 'child-1', type: 'text', text: '审计完成：无阻塞问题' },
        },
      },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const adapter = new OpencodeAdapter({ cwd: CWD }, hostStub(), hub, (e) => events.push(e));
    const internals = adapter as unknown as { sessionID: string; turnDone?: () => void; subscribe: () => void; dispose: () => Promise<void> };
    internals.sessionID = 'parent-1';
    internals.turnDone = (): void => {}; // 回合在途（onPart 的守卫要求）
    internals.subscribe();

    const transcriptOf = (): Json[] | undefined => {
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i] as unknown as { type: string; toolCallId?: string; content?: { progress?: { transcript?: Json[] } } };
        if (e.type === 'tool.upsert' && e.toolCallId === 'call-1' && e.content?.progress?.transcript?.length) {
          return e.content.progress.transcript;
        }
      }
      return undefined;
    };
    await waitFor(() => !!transcriptOf());

    const transcript = transcriptOf()!;
    expect(transcript).toHaveLength(1);
    expect(transcript[0]!.kind).toBe('text');
    expect(transcript[0]!.text).toBe('审计完成：无阻塞问题');
    // 父卡先开（同一 callID），转录挂同一锚点。
    expect(
      events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'call-1' && e.title === '审计代码'),
    ).toBe(true);
    await internals.dispose();
  });

  it('子会话 session.idle 在 hub 台账层面真实释放订阅（长会话不再累积监听）', async () => {
    const events: EngineEvent[] = [];
    stubFetch([
      ...parentTaskFrames('child-2'),
      {
        type: 'message.updated',
        properties: { sessionID: 'child-2', info: { id: 'cm-2', sessionID: 'child-2', role: 'assistant' } },
      },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'child-2',
          part: { id: 'cp-2', messageID: 'cm-2', sessionID: 'child-2', type: 'text', text: '先到的正文' },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'child-2' } },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const adapter = new OpencodeAdapter({ cwd: CWD }, hostStub(), hub, (e) => events.push(e));
    const internals = adapter as unknown as { sessionID: string; turnDone?: () => void; subscribe: () => void; dispose: () => Promise<void> };
    internals.sessionID = 'parent-1';
    internals.turnDone = (): void => {};
    internals.subscribe();

    const childListeners = (): Set<unknown> | undefined =>
      (hub as unknown as HubInternals).channels.get(DIR)?.listeners.get('child-2');

    // 帧是整批灌入的，「订阅 → 收转录 → idle 释放」在同一个微任务批次里跑完，
    // 中间态不可稳定观测；以「子会话正文已还原」为整批处理完成的证据，再断言台账。
    const transcriptOf = (): Json[] | undefined => {
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i] as unknown as { type: string; toolCallId?: string; content?: { progress?: { transcript?: Json[] } } };
        if (e.type === 'tool.upsert' && e.toolCallId === 'call-1' && e.content?.progress?.transcript?.length) {
          return e.content.progress.transcript;
        }
      }
      return undefined;
    };
    await waitFor(() => !!transcriptOf());
    await waitFor(() => childListeners() === undefined);

    // 尾段正文在释放前已冲刷（idle 不是逐步信号，releaseChild 先 flush 再退订）。
    expect(transcriptOf()!.at(-1)!.text).toBe('先到的正文');
    expect(childListeners()).toBeUndefined();
    // 父会话订阅不受影响（子会话收摊不碰父 listener）。
    expect((hub as unknown as HubInternals).channels.get(DIR)?.listeners.get('parent-1')?.size).toBe(1);
    await internals.dispose();
  });
});
