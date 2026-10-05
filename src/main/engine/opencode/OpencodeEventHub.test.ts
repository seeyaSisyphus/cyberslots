/**
 * OpencodeEventHub 路由契约 + 子代理转录**真实链路**端到端采集（**v2 信封**）。
 *
 * 2026-09-30 v1→v2 替换后重述：v2 的信封从 `{type, properties}` 改为
 * `{id, created, type, data, …}`，**会话键迁到 `data.sessionID`**。原用例用
 * `properties.sessionID` 发帧，在 v2 下 hub 取不到会话键 → 全部事件被当作
 * 全局事件，端到端链一条都跑不通（正是「信封换了、分发全静默」的真实现象）。
 *
 * 本文件用**真实 hub + 真实 SSE 帧**把「信封解析 → 按会话分发 → 子会话订阅 →
 * 子代理转录还原 → 子会话终态释放订阅」整条链钉死，并把订阅释放锁在 hub 台账层面。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { OpencodeAdapter } from './OpencodeAdapter';
import { OpencodeEventHub, sessionIdOf, type OpencodeSseEvent } from './OpencodeEventHub';
import type { OpencodeServerHost } from './OpencodeServerHost';

type Json = Record<string, unknown>;
/** v2 帧：会话键在 `data.sessionID`。 */
type SseFrame = { type: string; data: Json };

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

/**
 * 父会话的 subagent 派发序列（v2 事件族）。
 * 子会话 id 由 `session.tool.progress` 的 `metadata.sessionID` 给出（v1 要翻工具入参）。
 */
const parentSubagentFrames = (childId: string): SseFrame[] => [
  { type: 'session.tool.input.started', data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', id: 'call-1', name: 'subagent' } },
  {
    type: 'session.tool.called',
    data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', id: 'call-1', input: { description: '审计代码' }, executed: false },
  },
  {
    type: 'session.tool.progress',
    data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', id: 'call-1', metadata: { sessionID: childId, status: 'running' } },
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpencodeEventHub v2 信封与分发契约', () => {
  it('★ 会话键取 data.sessionID；父 listener 收不到子会话事件', async () => {
    stubFetch([
      { type: 'session.text.delta', data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', ordinal: 0, delta: 'p' } },
      { type: 'session.text.delta', data: { sessionID: 'child-1', assistantMessageID: 'cm-1', ordinal: 0, delta: 'c' } },
      { type: 'session.tool.success', data: { sessionID: 'child-1', assistantMessageID: 'cm-1', id: 'call-c' } },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const parentSeen: string[] = [];
    const childSeen: string[] = [];
    const unsubParent = hub.subscribe(DIR, 'parent-1', (e) => parentSeen.push(e.type));
    const unsubChild = hub.subscribe(DIR, 'child-1', (e) => childSeen.push(e.type));

    await waitFor(() => childSeen.length >= 2);

    expect(parentSeen).toEqual(['session.text.delta']);
    expect(childSeen).toEqual(['session.text.delta', 'session.tool.success']);
    unsubParent();
    unsubChild();
  });

  it('★ `form.created` 的会话键嵌在 `data.form` 里 → 仍按会话分发（不再当全局事件丢弃）', async () => {
    // 真机实证（2026-10-01）：v2 的 `form.created` 帧 `data` 顶层**只有 form**
    //（`Object.keys(data) === ['form']`、`data.sessionID === undefined`），
    // sessionID 在 `data.form.sessionID`。旧 `sessionIdOf` 只读顶层 → 判为「全局事件」
    // → 只投目录订阅者 → 适配器 `case 'form.created'`（弹模型提问卡 / 无人值守自动取消）
    // **永不执行**：模型提问永不弹窗，回合一直挂到 30 分钟看门狗才收尾。
    stubFetch([{ type: 'form.created', data: { form: { id: 'frm-1', sessionID: 'parent-1', title: '选一个' } } }]);
    const hub = new OpencodeEventHub(hostStub());
    const dirSeen: string[] = [];
    const sessionSeen: string[] = [];
    const unsubDir = hub.subscribeDirectory(DIR, (e) => dirSeen.push(e.type));
    const unsubSess = hub.subscribe(DIR, 'parent-1', (e) => sessionSeen.push(e.type));

    await waitFor(() => sessionSeen.length >= 1);

    expect(sessionSeen).toEqual(['form.created']);
    // 目录级订阅者照旧能收到 —— 这是**补一条**路由，不是改道。
    expect(dirSeen).toContain('form.created');
    unsubDir();
    unsubSess();
  });

  it('★ `sessionIdOf` 口径：顶层优先、回落 `data.form`、都没有才算全局事件', () => {
    const frame = (data: Json): OpencodeSseEvent => ({ id: 'e', created: 1, type: 'x', data }) as OpencodeSseEvent;
    expect(sessionIdOf(frame({ sessionID: 'ses_top' }))).toBe('ses_top');
    expect(sessionIdOf(frame({ form: { sessionID: 'ses_form' } }))).toBe('ses_form');
    expect(sessionIdOf(frame({ sessionID: 'ses_top', form: { sessionID: 'ses_form' } }))).toBe('ses_top');
    expect(sessionIdOf(frame({}))).toBeUndefined();
    expect(sessionIdOf(frame({ form: {} }))).toBeUndefined();
  });

  it('★ 全局事件（无 data.sessionID）不丢：交给目录级订阅者', async () => {
    stubFetch([
      { type: 'server.connected', data: {} },
      { type: 'command.updated', data: {} },
      { type: 'session.text.delta', data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', ordinal: 0, delta: 'x' } },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const dirSeen: string[] = [];
    const sessionSeen: string[] = [];
    const unsubDir = hub.subscribeDirectory(DIR, (e) => dirSeen.push(e.type));
    const unsubSess = hub.subscribe(DIR, 'parent-1', (e) => sessionSeen.push(e.type));

    await waitFor(() => sessionSeen.length >= 1);
    await waitFor(() => dirSeen.length >= 3);

    // 目录级订阅者收**全部**事件（含会话事件）；会话级只收自己的。
    expect(dirSeen).toEqual(['server.connected', 'command.updated', 'session.text.delta']);
    expect(sessionSeen).toEqual(['session.text.delta']);
    unsubDir();
    unsubSess();
  });

  it('sessionIdOf 只认 data.sessionID（v1 的 properties 位置不再被读取）', () => {
    expect(sessionIdOf({ type: 'x', data: { sessionID: 'ses_1' } } as OpencodeSseEvent)).toBe('ses_1');
    expect(sessionIdOf({ type: 'x', data: {} } as OpencodeSseEvent)).toBeUndefined();
    expect(
      sessionIdOf({ type: 'x', properties: { sessionID: 'ses_old' }, data: {} } as unknown as OpencodeSseEvent),
    ).toBeUndefined();
  });

  it('心跳注释帧（无 data 行）不解析、不审计', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`),
        );
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));
    const hub = new OpencodeEventHub(hostStub());
    const seen: string[] = [];
    const unsub = hub.subscribeDirectory(DIR, (e) => seen.push(e.type));
    await waitFor(() => seen.length >= 1);
    expect(seen).toEqual(['server.connected']);
    unsub();
  });
});

describe('OpenCode 子代理转录：真实 hub 端到端采集（v2 回归）', () => {
  it('★ subagent progress → 订阅子会话 → 子会话增量还原成父卡转录条目', async () => {
    const events: EngineEvent[] = [];
    stubFetch([
      ...parentSubagentFrames('child-1'),
      // 子会话自己的增量事件（v2 是真 delta）
      { type: 'session.text.delta', data: { sessionID: 'child-1', assistantMessageID: 'cm-1', ordinal: 0, delta: '审计完成：无阻塞问题' } },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const adapter = new OpencodeAdapter({ cwd: CWD }, hostStub(), hub, (e) => events.push(e));
    const internals = adapter as unknown as {
      sessionID: string;
      turnDone?: () => void;
      subscribe: () => void;
      dispose: () => Promise<void>;
    };
    internals.sessionID = 'parent-1';
    internals.turnDone = (): void => {}; // 回合在途
    internals.subscribe();

    const transcriptOf = (): Json[] | undefined => {
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i] as unknown as {
          type: string;
          toolCallId?: string;
          content?: { progress?: { transcript?: Json[] } };
        };
        if (e.type === 'tool.upsert' && e.toolCallId === 'call-1' && e.content?.progress?.transcript?.length) {
          return e.content.progress.transcript;
        }
      }
      return undefined;
    };
    await waitFor(() => !!transcriptOf());

    const transcript = transcriptOf()!;
    expect(transcript[0]!.kind).toBe('text');
    expect(transcript[0]!.text).toBe('审计完成：无阻塞问题');
    // 父卡先开（同一 callID），转录挂同一锚点。
    expect(events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'call-1' && e.title === '审计代码')).toBe(true);
    await internals.dispose();
  });

  it('★ 子会话 execution.succeeded 在 hub 台账层面真实释放订阅（长会话不再累积监听）', async () => {
    const events: EngineEvent[] = [];
    stubFetch([
      ...parentSubagentFrames('child-2'),
      { type: 'session.text.delta', data: { sessionID: 'child-2', assistantMessageID: 'cm-2', ordinal: 0, delta: '先到的正文' } },
      // v2 的子会话终态（v1 用的是 session.idle —— 在 v2 是死事件）
      { type: 'session.execution.succeeded', data: { sessionID: 'child-2' } },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const adapter = new OpencodeAdapter({ cwd: CWD }, hostStub(), hub, (e) => events.push(e));
    const internals = adapter as unknown as {
      sessionID: string;
      turnDone?: () => void;
      subscribe: () => void;
      dispose: () => Promise<void>;
    };
    internals.sessionID = 'parent-1';
    internals.turnDone = (): void => {};
    internals.subscribe();

    const childListeners = (): Set<unknown> | undefined =>
      (hub as unknown as HubInternals).channels.get(DIR)?.listeners.get('child-2');

    const transcriptOf = (): Json[] | undefined => {
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i] as unknown as {
          type: string;
          toolCallId?: string;
          content?: { progress?: { transcript?: Json[] } };
        };
        if (e.type === 'tool.upsert' && e.toolCallId === 'call-1' && e.content?.progress?.transcript?.length) {
          return e.content.progress.transcript;
        }
      }
      return undefined;
    };
    await waitFor(() => !!transcriptOf());
    await waitFor(() => childListeners() === undefined);

    // 尾段正文在释放前已冲刷（false 终态不是逐步信号，releaseChild 先 flush 再退订）。
    expect(transcriptOf()!.at(-1)!.text).toBe('先到的正文');
    expect(childListeners()).toBeUndefined();
    // 父会话订阅不受影响（子会话收摊不碰父 listener）。
    expect((hub as unknown as HubInternals).channels.get(DIR)?.listeners.get('parent-1')?.size).toBe(1);
    await internals.dispose();
  });
});
