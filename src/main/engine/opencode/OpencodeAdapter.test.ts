/**
 * OpencodeAdapter question.asked 提问流单测：SSE question.asked → 逐问出提问卡 →
 * 收齐 POST /question/{id}/reply（answers 按问对齐 string[][]）；跳过/auto/回声
 * 路径分别走 reject / 不出卡 / 清账收卡。
 * 不经真实 server：stub fetch 捕获出站请求，直调私有 onSse 驱动事件流。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OpencodeAdapter } from './OpencodeAdapter';
import type { OpencodeSseEvent } from './OpencodeEventHub';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：SSE 入口 + 回合通道。 */
type AdapterInternals = {
  onSse(evt: OpencodeSseEvent): void;
  runTurn(path: string, body: unknown): Promise<void>;
};

const hostStub = { url: 'http://127.0.0.1:9', headers: () => ({}) } as never;
const hubStub = {} as never;

function makeAdapter(opts?: { unattended?: boolean; permissionMode?: 'default' | 'auto' | 'yolo' }): {
  adapter: OpencodeAdapter;
  as: AdapterInternals;
  events: EngineEvent[];
  calls: Array<{ path: string; body: unknown }>;
} {
  const events: EngineEvent[] = [];
  const calls: Array<{ path: string; body: unknown }> = [];
  vi.stubGlobal('fetch', (url: string, init?: { body?: string }) => {
    calls.push({ path: String(url).replace('http://127.0.0.1:9', ''), body: init?.body ? JSON.parse(init.body) : undefined });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(true) });
  });
  const adapter = new OpencodeAdapter(
    { cwd: '.', unattended: opts?.unattended, permissionMode: opts?.permissionMode },
    hostStub,
    hubStub,
    (e) => events.push(e),
  );
  return { adapter, as: adapter as unknown as AdapterInternals, events, calls };
}

const ASK_PROPS = {
  id: 'q1',
  sessionID: 's1',
  tool: { messageID: 'm1', callID: 'c1' },
  questions: [
    {
      question: '是否需要命令面板？', header: '范围',
      options: [
        { label: '暂不做', description: '保持现状' },
        { label: '做', description: '加 Ctrl+K' },
      ],
    },
    {
      question: '取消回合用哪个键？', header: '快捷键',
      options: [
        { label: 'Esc', description: '中断生成' },
        { label: '不需要快捷键', description: '只点按钮' },
      ],
    },
  ],
};

const permRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

describe('OpencodeAdapter question.asked 提问流', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('逐问出卡：第一问带 (1/2) 前缀，选项 = label + 跳过，header/说明进 body', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(1);
    const card = reqs[0]!;
    expect(card.isQuestion).toBe(true);
    expect(card.title).toBe('(1/2) 是否需要命令面板？');
    expect(card.options.map((o) => o.optionId)).toEqual(['暂不做', '做', 'skip']);
    expect(card.body).toContain('范围');
    expect(card.body).toContain('• 暂不做 — 保持现状');
    expect(card.toolCallId).toBe('c1');
    await adapter.dispose();
  });

  it('选项作答推进下一问；note 原文作答收齐后 POST reply 按问对齐注入', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    adapter.answerPermission(permRequests(events)[0]!.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.title).toBe('(2/2) 取消回合用哪个键？');
    adapter.answerPermission(second.requestId, undefined, '这是什么');
    const reply = calls.find((c) => c.path === '/question/q1/reply');
    expect(reply?.body).toEqual({ answers: [['暂不做'], ['这是什么']] });
    await adapter.dispose();
  });

  it('跳过 = 整单驳回：POST reject，未出卡的子问题一并清账', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    adapter.answerPermission(permRequests(events)[0]!.requestId, 'skip');
    expect(permRequests(events)).toHaveLength(1);
    expect(calls.some((c) => c.path === '/question/q1/reject')).toBe(true);
    expect(calls.some((c) => c.path === '/question/q1/reply')).toBe(false);
    await adapter.dispose();
  });

  it('回上一题：Q2 回切 → Q1 同 requestId 重出，改答后 reply 是新值，全程不发 reject', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    const first = permRequests(events)[0]!;
    expect(first.canBack).toBe(false);
    adapter.answerPermission(first.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.canBack).toBe(true);
    adapter.answerPermission(second.requestId, '__back__');
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(3);
    expect(reqs[2]!.requestId).toBe(first.requestId);
    // 改答 Q1 → 推进 Q2（同一 requestId 再出）→ 收齐后 reply 是改后的值。
    adapter.answerPermission(reqs[2]!.requestId, '做');
    const q2Again = permRequests(events)[3]!;
    expect(q2Again.requestId).toBe(second.requestId);
    adapter.answerPermission(q2Again.requestId, 'Esc');
    const reply = calls.find((c) => c.path === '/question/q1/reply');
    expect(reply?.body).toEqual({ answers: [['做'], ['Esc']] });
    expect(calls.some((c) => c.path === '/question/q1/reject')).toBe(false);
    await adapter.dispose();
  });

  it('auto 档也出卡：提问不是权限门（对齐 claude 空答事故修复）', async () => {
    const { adapter, as, events, calls } = makeAdapter({ permissionMode: 'auto' });
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    expect(permRequests(events)).toHaveLength(1);
    expect(calls.some((c) => c.path.startsWith('/question/'))).toBe(false);
    await adapter.dispose();
  });

  it('无人值守：不出卡，立即 reject（防赛马死锁）', async () => {
    const { adapter, as, events, calls } = makeAdapter({ unattended: true });
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    expect(permRequests(events)).toHaveLength(0);
    expect(calls.some((c) => c.path === '/question/q1/reject')).toBe(true);
    await adapter.dispose();
  });

  it('question.rejected 回声：他端驳回后本端挂起卡清账收卡', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    const card = permRequests(events)[0]!;
    as.onSse({ type: 'question.rejected', properties: { sessionID: 's1', requestID: 'q1' } });
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === card.requestId)).toBe(true);
    // 本端不再对同单发任何应答
    expect(calls.some((c) => c.path.startsWith('/question/'))).toBe(false);
    await adapter.dispose();
  });

  it('多选题（multiple）：卡片带 multiSelect，数组作答按多值注入', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({
      type: 'question.asked',
      properties: {
        id: 'q2',
        sessionID: 's1',
        questions: [
          {
            question: '要哪些范围？', header: '范围', multiple: true,
            options: [
              { label: '前端', description: 'UI' },
              { label: '后端', description: 'API' },
            ],
          },
        ],
      },
    });
    const card = permRequests(events)[0]!;
    expect(card.multiSelect).toBe(true);
    adapter.answerPermission(card.requestId, ['前端', '后端']);
    const reply = calls.find((c) => c.path === '/question/q2/reply');
    expect(reply?.body).toEqual({ answers: [['前端', '后端']] });
    await adapter.dispose();
  });
});

describe('OpencodeAdapter POST message 通道失败：纯静默（SSE 拥有回合结束权）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** 让 message POST 通道按网络错误（ECONNRESET）方式 reject（真正原因藏在 cause）。 */
  function stubRejectingMessageFetch() {
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      const path = String(url).replace('http://127.0.0.1:9', '');
      if (path === '/session/s1/message' && init?.method === 'POST') {
        return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: new Error('connect ECONNRESET') }));
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(true) });
    });
  }

  const ended = (events: EngineEvent[], type: string) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended' && String(e.stopReason) === type).length;

  it('POST 通道 reject：不误报「发送失败」，SSE idle 正常收尾', async () => {
    const { adapter, as, events } = makeAdapter();
    stubRejectingMessageFetch(); // 须在 makeAdapter 之后：其内部 stubGlobal 会覆盖
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    as.onSse({ type: 'session.idle', properties: {} });
    await vi.advanceTimersByTimeAsync(0);
    await run;
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(ended(events, 'end_turn')).toBe(1);
    await adapter.dispose();
  });

  it('POST 通道 reject 且 SSE 停摆：也不提前报错收尾（交 turnWatchdog/host.onExit 兜底）', async () => {
    const { adapter, as, events } = makeAdapter();
    stubRejectingMessageFetch();
    void as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    // 远超旧「SSE 静默 10s」判定窗口：仍不 emit error、不 finishTurn
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'turn.ended')).toBe(false);
    await adapter.dispose();
  });
});
