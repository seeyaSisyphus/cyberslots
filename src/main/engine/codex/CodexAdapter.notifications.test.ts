/**
 * CodexAdapter 协议面回归单测（2026-10-27 codex 0.165 对齐）：
 *
 *  P0-1 降噪：协议里已知、本端无消费点的通知/条目不得再进 unknown-event 审计
 *       （实测一次会话 580 条，真漂移被淹没）；**真正未知的仍必须入账**。
 *  P0-2 引擎告警上屏：`configWarning` / `warning` / `deprecationNotice` → `system.notice`
 *       （此前全部被吞，用户永远看不到「config.toml 两个键被忽略」）；同文案每会话一次；
 *       本程序自己 `-c features…` 打开的开发中功能回执过滤；`error` 的 `willRetry:true`
 *       是「引擎会重试、不打断回合」，绝不能当终态 error 发。
 *  P0-3 `serverRequest/resolved`：审批/提问被别的路径结算时收掉卡片并回包，防悬挂。
 *  P1-1 `thread/settings/updated` 是设置权威帧（模型被引擎改判要跟）；`setModel` 走
 *       `thread/settings/update` 即时落线程（goal 续跑不走 turn/start）。
 *  P1-2 `thread/resume` 默认 `excludeTurns:true`（弃用全量历史）；legacy 线程补一趟
 *       全量 resume 以保住 tokenUsage 补发帧（上下文环）。
 *  P1-3 `codexErrorInfo: modelNotFound` 透传为语言无关 code 且声明不可重试。
 *
 * 不经真实子进程：直调私有 onNotification / onServerRequest / openResume 驱动。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const audit = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('../compatAudit', () => ({
  compatAudit: { record: audit.record, snapshot: () => ({ engines: {}, logFile: '' }) },
}));

import { PassThrough } from 'node:stream';

import type { EngineEvent } from '@shared/types';
import { createFakeCodexSession, type FakeCodexSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { NdjsonRpc } from './rpc';

beforeEach(() => audit.record.mockClear());

type Json = Record<string, unknown>;
type RpcCall = [string, Json];

async function makeAdapter(opts: {
  resumeThreadId?: string;
  onRpcRequest?: (method: string, params: Json | undefined) => unknown;
} = {}): Promise<{ session: FakeCodexSession; events: EngineEvent[]; calls: RpcCall[] }> {
  const calls: RpcCall[] = [];
  const session = createFakeCodexSession({
    threadId: 'thread-parent',
    modelId: 'gpt-5',
    resumeThreadId: opts.resumeThreadId,
    onRpcRequest: (method, params) => {
      calls.push([method, params ?? {}]);
      return opts.onRpcRequest?.(method, params);
    },
  });
  await session.start();
  return { session, events: session.events, calls };
}

const notices = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'system.notice' }> => e.type === 'system.notice');

describe('P0-1 通知/条目降噪', () => {
  it('已知无消费点的通知与 item 不再进 unknown-event 审计', async () => {
    const { session } = await makeAdapter();
    for (const method of [
      'thread/status/changed',
      'account/rateLimits/updated',
      'remoteControl/status/changed',
      'item/reasoning/summaryPartAdded',
      'item/commandExecution/terminalInteraction',
      'skills/changed',
      'thread/readState/changed',
      'thread/closed',
      'thread/queue/changed',
      'mcpServer/startupStatus/updated',
      'thread/started',
    ]) {
      await session.pushNotification(method, { threadId: 'thread-parent' });
    }
    for (const item of [
      { type: 'imageView', id: 'i1', path: '/tmp/a.png' },
      { type: 'hookPrompt', id: 'i2', fragments: [] },
      { type: 'sleep', id: 'i3' },
      { type: 'functionCallOutput', id: 'i4', name: 'f', output: 'x' },
      { type: 'dynamicToolCall', id: 'i5', tool: 't' },
      { type: 'enteredReviewMode', id: 'i6', review: '' },
      { type: 'exitedReviewMode', id: 'i7', review: '' },
    ]) {
      await session.pushNotification('item/completed', { threadId: 'thread-parent', turnId: 't1', item });
    }
    expect(audit.record).not.toHaveBeenCalled();
    await session.dispose();
  });

  it('真正未知的通知仍然入账（降噪不得吞掉漂移信号）', async () => {
    const { session } = await makeAdapter();
    await session.pushNotification('thread/brandNewThing', { threadId: 'thread-parent' });
    expect(audit.record).toHaveBeenCalledWith(
      'codex',
      'unknown-event',
      'notification:thread/brandNewThing',
      expect.anything(),
    );
    await session.dispose();
  });
});

describe('P0-2 引擎告警上屏', () => {
  it('configWarning → system.notice（含 path），同文案每会话只报一次', async () => {
    const { session, events } = await makeAdapter();
    const params = {
      summary: 'Codex is ignoring 2 unrecognized configuration settings.',
      details: '`sandbox` is ignored.',
      path: '/home/u/.codex/config.toml',
    };
    await session.pushNotification('configWarning', params);
    await session.pushNotification('configWarning', params);

    const out = notices(events);
    expect(out).toHaveLength(1);
    expect(out[0]!.turnId).toBe(-1);
    expect(out[0]!.text).toContain('unrecognized configuration settings');
    expect(out[0]!.text).toContain('/home/u/.codex/config.toml');
    expect(audit.record).not.toHaveBeenCalled();
    await session.dispose();
  });

  it('warning / deprecationNotice 同样上屏（不同 method 各自去重）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('warning', { message: "Codex's Linux sandbox uses bubblewrap." });
    await session.pushNotification('deprecationNotice', { summary: 'Full-history hydration is deprecated.' });
    expect(notices(events)).toHaveLength(2);
    await session.dispose();
  });

  it('子代理线程上的告警照样上屏（引擎级提示不因 threadId 分流被吞）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('warning', { threadId: 'sub-1', message: 'sandbox helper missing' });
    expect(notices(events).some((n) => n.text.includes('sandbox helper missing'))).toBe(true);
    await session.dispose();
  });

  it('本程序自己打开的开发中功能回执不上屏', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('warning', {
      message: 'Under-development features enabled: default_mode_request_user_input.',
    });
    expect(notices(events)).toHaveLength(0);
    await session.dispose();
  });

  it('error 通知 willRetry=true = 引擎自行重试，不发终态 error 改公告', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('error', {
      threadId: 'thread-parent',
      turnId: 't1',
      willRetry: true,
      error: { message: 'stream disconnected before completion, retrying (1/5)' },
    });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(notices(events).some((n) => n.text.includes('retrying'))).toBe(true);
    await session.dispose();
  });

  it('willRetry=false 仍走终态 error（不误吞真错误）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('error', {
      threadId: 'thread-parent',
      turnId: 't1',
      willRetry: false,
      error: { message: 'boom' },
    });
    expect(events.some((e) => e.type === 'error')).toBe(true);
    await session.dispose();
  });
});

describe('P0-3 serverRequest/resolved 收卡', () => {
  it('审批被别处结算 → 卡片收掉、Promise 以 cancel 回包', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(
      7,
      'item/commandExecution/requestApproval',
      { threadId: 'thread-parent', itemId: 'call_1', command: 'rm -rf build' },
    );
    expect(events.some((e) => e.type === 'permission.request')).toBe(true);

    await session.pushNotification('serverRequest/resolved', { threadId: 'thread-parent', requestId: 7 });
    const resp = await session.waitForResponse(7);
    expect(resp.result).toEqual({ decision: 'cancel' });
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(true);
    await session.dispose();
  });

  it('提问流被别处结算 → 整单收掉、空 answers 回包（不卡引擎）', async () => {
    const { session } = await makeAdapter();
    await session.pushServerRequest(
      'rpc-9',
      'item/tool/requestUserInput',
      {
        threadId: 'thread-parent',
        questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }],
      },
    );
    await session.pushNotification('serverRequest/resolved', { threadId: 'thread-parent', requestId: 'rpc-9' });
    const resp = await session.waitForResponse('rpc-9');
    expect(resp.result).toEqual({ answers: {} });
    await session.dispose();
  });

  it('子代理线程的审批被结算同样收卡（连接级通知必须先于子代理分流）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(
      21,
      'item/commandExecution/requestApproval',
      { threadId: 'sub-1', itemId: 'call_sub', command: 'ls' },
    );
    await session.pushNotification('serverRequest/resolved', { threadId: 'sub-1', requestId: 21 });
    const resp = await session.waitForResponse(21);
    expect(resp.result).toEqual({ decision: 'cancel' });
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(true);
    await session.dispose();
  });

  it('未登记过的 requestId 不误伤任何卡', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(
      11,
      'item/commandExecution/requestApproval',
      { threadId: 'thread-parent', itemId: 'call_2', command: 'ls' },
    );
    await session.pushNotification('serverRequest/resolved', { threadId: 'thread-parent', requestId: 999 });
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(0);

    const req = events.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request')!;
    session.adapter.answerPermission(req.requestId, 'accept');
    const resp = await session.waitForResponse(11);
    expect(resp.result).toEqual({ decision: 'accept' });
    await session.dispose();
  });
});

describe('P1-1 设置权威帧与模型即时生效', () => {
  it('thread/settings/updated 的 model 覆盖本地并广播（引擎权威值优先）', async () => {
    const { session, events } = await makeAdapter();
    events.length = 0;
    await session.pushNotification('thread/settings/updated', {
      threadId: 'thread-parent',
      threadSettings: { model: 'gpt-6.1-terra', effort: 'high' },
    });
    const update = events.find(
      (e): e is Extract<EngineEvent, { type: 'models.update' }> => e.type === 'models.update',
    );
    expect(update?.current).toBe('gpt-6.1-terra');
    expect(audit.record).not.toHaveBeenCalled();
    await session.dispose();
  });

  it('settings 帧 model 与本地一致时不重复广播（防抖动）', async () => {
    const { session, events } = await makeAdapter();
    events.length = 0;
    await session.pushNotification('thread/settings/updated', {
      threadId: 'thread-parent',
      threadSettings: { model: 'gpt-5' },
    });
    expect(events.filter((e) => e.type === 'models.update')).toHaveLength(0);
    await session.dispose();
  });

  it('setModel 走 thread/settings/update 即时落线程（goal 续跑不吃旧模型）', async () => {
    const { session, calls } = await makeAdapter();
    calls.length = 0;
    await session.adapter.setModel('gpt-6.1-terra');
    const upd = calls.filter(([m]) => m === 'thread/settings/update');
    expect(upd).toHaveLength(1);
    expect(upd[0]![1].threadId).toBe('thread-parent');
    expect(upd[0]![1].model).toBe('gpt-6.1-terra');
    await session.dispose();
  });

  it('setModel 落线程失败不抛错（下一回合 turn/start 仍带 model）', async () => {
    const { session } = await makeAdapter({
      onRpcRequest: (m) => {
        if (m === 'thread/settings/update') throw new Error('-32601 method not found');
        return undefined;
      },
    });
    await expect(session.adapter.setModel('gpt-6.1-terra')).resolves.toBeUndefined();
    await session.dispose();
  });
});

describe('P1-2 resume 走 excludeTurns', () => {
  it('分页线程（0.164+ 新建默认）：单趟廉价 resume', async () => {
    const { session, calls } = await makeAdapter({
      resumeThreadId: 'thread-1',
      onRpcRequest: (m) => (m === 'thread/resume' ? { thread: { id: 'thread-1', historyMode: 'paginated' } } : undefined),
    });
    const resumes = calls.filter(([m]) => m === 'thread/resume');
    expect(resumes).toHaveLength(1);
    expect(resumes[0]![1].excludeTurns).toBe(true);
    await session.dispose();
  });

  it('legacy 线程：补一趟全量 resume，保住 tokenUsage 补发帧（上下文环）', async () => {
    const { session, calls } = await makeAdapter({
      resumeThreadId: 'thread-1',
      onRpcRequest: (m) => (m === 'thread/resume' ? { thread: { id: 'thread-1', historyMode: 'legacy' } } : undefined),
    });
    const resumes = calls.filter(([m]) => m === 'thread/resume');
    expect(resumes).toHaveLength(2);
    expect(resumes[0]![1].excludeTurns).toBe(true);
    expect(resumes[1]![1].excludeTurns).toBeUndefined();
    await session.dispose();
  });

  it('补趟失败不降级会话（thread 已恢复，上下文环退回落库种子）', async () => {
    let n = 0;
    const { session, events } = await makeAdapter({
      resumeThreadId: 'thread-1',
      onRpcRequest: (m) => {
        if (m !== 'thread/resume') return undefined;
        n += 1;
        if (n === 1) return { thread: { id: 'thread-1', historyMode: 'legacy' } };
        throw new Error('resume exploded');
      },
    });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    await session.dispose();
  });
});

describe('P1-3 ModelNotFound 结构化透传', () => {
  it('error 通知带 codexErrorInfo=modelNotFound → code 透传 + 显式不可重试', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('error', {
      threadId: 'thread-parent',
      turnId: 't1',
      willRetry: false,
      error: { message: 'Model "gpt-9" not found', codexErrorInfo: 'modelNotFound' },
    });
    const err = events.find(
      (e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error',
    );
    expect(err?.code).toBe('modelNotFound');
    expect(err?.transient).toBe(false);
    await session.dispose();
  });

  it('turn/completed failed 同样透传 code（回合终态路径）', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: { id: 't1', status: 'failed', error: { message: 'Model "gpt-9" not found', codexErrorInfo: 'modelNotFound' } },
    });
    await done;
    const err = events.find(
      (e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error',
    );
    expect(err?.code).toBe('modelNotFound');
    expect(err?.transient).toBe(false);
    await session.dispose();
  });
});

describe('P0-3 RPC 层：server request id 必须透传到上层', () => {
  it('NdjsonRpc 分派 server request 时带上 JSON-RPC id，并按该 id 原样回包', async () => {
    // 锚点：适配器构造 NdjsonRpc 的回调必须把第三个参数转发给 onServerRequest ——
    // 只测适配器私有方法会漏掉这层接线（2026-10-27 实测：回调少写一个参数，
    // 登记表永远为空，serverRequest/resolved 收卡静默失效）。
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let seen: { method: string; id?: number | string } | undefined;
    const rpc = new NdjsonRpc(
      stdin,
      stdout,
      () => undefined,
      async (method, _params, requestId) => {
        seen = { method, id: requestId };
        return { decision: 'accept' };
      },
    );
    const out: string[] = [];
    stdin.setEncoding('utf8');
    stdin.on('data', (d: string) => out.push(d));

    stdout.write(
      JSON.stringify({
        id: 42,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thread-parent', command: 'ls' },
      }) + '\n',
    );
    for (let i = 0; i < 50 && !out.length; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(seen?.method).toBe('item/commandExecution/requestApproval');
    expect(seen?.id).toBe(42);
    expect(out.join('')).toContain('"id":42');
    expect(out.join('')).toContain('"decision":"accept"');
    rpc.close('test');
  });
});
