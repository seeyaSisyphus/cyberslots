/**
 * DSH 公开驱动场景测试 — 真 DshAdapter + FakeDshHost + 真实 normalizer/fold/ChangeTracker。
 *
 * 覆盖：
 *   1. recorded assistant-stream wire 的普通回放（正文、单一终态、无违例、变更结算）；
 *   2. 公开 prompt → 公开 cancel → 引擎取消终态收尾；
 *   3. dispose 后 host 迟到帧不产生事件；直接迟到 EngineEvent 命中 after-seal 且不污染消息。
 *
 * dshRpc 只做模块级传输替身；normalizeFollowItem / foldMessages / ChangeTracker /
 * toRemoteMessages 全部保留真实实现。electron 指向临时 userData。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ASK_BACK_OPTION_ID, type EngineEvent } from '@shared/types';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.userData } }));

vi.mock('../../src/main/engine/dsh/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/protocol')>();
  const dshRpcMock = vi.fn<typeof actual.dshRpc>();
  const mod = { ...actual, dshRpc: dshRpcMock };
  // 幂等控制面 RPC（session/create 等）走 protocol 内的超时重试封装；
  // 测试只桩传输层，封装必须同样落到桩上，否则会真发 fetch。
  mod.dshRpcWithTimeoutRetry = async (opts) => {
    const firstConn = opts.conn();
    if (!firstConn) return undefined;
    const firstCall = await dshRpcMock(firstConn, opts.endpoint, opts.args, opts.timeoutMs);
    if (firstCall.ok || !actual.isDshRpcTimeout(firstCall) || opts.isAborted?.()) return firstCall;
    opts.onTimeoutRetry?.(actual.dshRpcFailureDetail(firstCall));
    const retryConn = opts.conn();
    if (!retryConn) return firstCall;
    return dshRpcMock(retryConn, opts.endpoint, opts.args, opts.timeoutMs);
  };
  return mod;
});

vi.mock('../../src/main/engine/dsh/resolveDsh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/resolveDsh')>();
  return { ...actual, warmDshProbe: () => undefined };
});

import {
  dshRpc,
  type DshNormalizedEvent,
  type DshRpcCall,
} from '../../src/main/engine/dsh/protocol';
import { readWireFrames } from '../snapshot/replay';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';

const SESSION_ID = 'dsh-pipeline-session';
const SNAPSHOT = { engine: 'dsh', scenario: 'assistant-stream-text' };
const roots: string[] = [];
const drivers: DshTestDriver[] = [];
const rpcCalls: Array<{ endpoint: string; args: Record<string, unknown> }> = [];

let cwd = '';

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-dsh-pipeline-'));
  roots.push(root);
  state.userData = join(root, 'userData');
  cwd = join(root, 'work');
  mkdirSync(state.userData, { recursive: true });
  // logger 的 dirReady 是模块级单例；跨测试换 userData 后它不会再 mkdir。
  mkdirSync(join(state.userData, 'logs'), { recursive: true });
  mkdirSync(cwd, { recursive: true });

  rpcCalls.length = 0;
  vi.mocked(dshRpc).mockReset();
  vi.mocked(dshRpc).mockImplementation(async (_conn, endpoint, args): Promise<DshRpcCall> => {
    rpcCalls.push({ endpoint, args });
    switch (endpoint) {
      case 'session/create':
        return { ok: true, value: { sessionId: SESSION_ID } };
      case 'session/modelCatalog':
        return { ok: true, value: { groups: [] } };
      case 'agentPresets/list':
        return { ok: true, value: { presets: [] } };
      case 'commands/execute':
        return { ok: true, value: { result: { kind: 'success', text: 'ok' } } };
      case 'commands/list':
      case 'pluginManager/listBundles':
        return { ok: true, value: [] };
      default:
        return { ok: true, value: undefined };
    }
  });
});

afterEach(async () => {
  for (const driver of drivers.splice(0)) {
    try {
      await driver.dispose();
    } catch {
      // 清理失败不改变断言结论
    }
    driver.host.stop();
    try {
      await driver.settleChanges();
    } catch {
      // 同上
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.mocked(dshRpc).mockReset();
});

function makeDriver(): DshTestDriver {
  const driver = new DshTestDriver({ sessionId: SESSION_ID, cwd });
  drivers.push(driver);
  return driver;
}

async function waitForTurnStarted(driver: DshTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(driver.events.some((event) => event.type === 'turn.started')).toBe(true);
  }, { timeout: 15_000 });
}

function turnEndedEvents(driver: DshTestDriver): Array<Extract<EngineEvent, { type: 'turn.ended' }>> {
  return driver.events.filter((event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended');
}

describe('dsh public pipeline', () => {
  it('recorded assistant-stream：真实正文、单一终态、无违例、变更可结算', async () => {
    const driver = makeDriver();
    await driver.start();

    const prompt = driver.prompt('请检查目录');
    await waitForTurnStarted(driver);

    const frames = readWireFrames(SNAPSHOT).flatMap((frame) => {
      if (typeof frame !== 'object' || frame === null || Array.isArray(frame) || !('channel' in frame)) {
        return [frame];
      }
      const env = frame as { channel?: unknown; direction?: unknown; payload?: unknown };
      if (env.channel !== 'ws' || env.direction !== 'in') return [];
      const payload = env.payload as { type?: unknown; value?: unknown } | undefined;
      return payload && typeof payload === 'object' && 'value' in payload ? [payload.value] : [];
    });
    const normalized = driver.replaySnapshot(frames);
    await prompt;
    await expect(driver.settleChanges()).resolves.toBeUndefined();

    // 录制原 turn=3；驱动按当前 prompt 序号派生为 1（只改 turn 字段）。
    const turnStart = normalized.find(
      (event): event is Extract<DshNormalizedEvent, { kind: 'turnStart' }> => event.kind === 'turnStart',
    );
    expect(turnStart?.turn).toBe(1);
    expect(normalized.some((event) => event.kind === 'assistantSettled')).toBe(true);

    expect(turnEndedEvents(driver)).toHaveLength(1);
    expect(turnEndedEvents(driver)[0]?.stopReason).toBe('end_turn');

    const remoteText = driver.remoteMessages
      .map((message) => (message.kind === 'text' ? message.text : ''))
      .join('');
    expect(remoteText.length).toBeGreaterThan(0);
    expect(normalized.some((event) => event.kind === 'textDelta')).toBe(true);

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(driver.errors).toEqual([]);
    await expect(driver.changes()).resolves.toEqual([]);
  });

  it('cancel：prompt settlement 且 stopReason 为取消语义', async () => {
    const driver = makeDriver();
    await driver.start();

    const prompt = driver.prompt('取消这次回合');
    await waitForTurnStarted(driver);
    await driver.cancel();
    driver.pushTurnEnd('aborted');
    await prompt;

    expect(turnEndedEvents(driver)).toHaveLength(1);
    expect(turnEndedEvents(driver)[0]?.stopReason).toBe('cancelled');
    expect(rpcCalls.some((call) => call.endpoint === 'session/cancel')).toBe(true);

    await expect(driver.settleChanges()).resolves.toBeUndefined();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('编辑终态必须保留 diff/locations，ChangeTracker 归因不依赖折叠补救', async () => {
    const driver = makeDriver();
    const path = join(cwd, 'src', 'edited.ts');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'before\n', 'utf8');
    await driver.start();

    const prompt = driver.prompt('edit src/edited.ts');
    await waitForTurnStarted(driver);
    await driver.settleChanges();
    writeFileSync(path, 'after\n', 'utf8');
    const callId = 'edit-public-1';
    driver.pushWire({
      type: 'event',
      event: {
        type: 'tool/call',
        seq: 101,
        time: 101,
        data: {
          turn: 1,
          step: 1,
          callId,
          name: 'edit',
          arguments: JSON.stringify({ file_path: path, old_string: 'before', new_string: 'after' }),
        },
      },
    });
    driver.pushWire({
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 102,
        time: 102,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'edit-result-1',
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: 'updated' }],
          },
        },
      },
    });
    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();

    const cards = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        event.type === 'tool.upsert' && event.toolCallId === callId,
    );
    expect(cards.at(-1)?.locations).toEqual([path]);
    expect(cards.at(-1)?.content?.diff).toEqual({ path, oldText: 'before', newText: 'after' });
    expect(await driver.changes()).toEqual([
      expect.objectContaining({ path, status: 'modified', confidence: 'confirmed' }),
    ]);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('user-questions：公开作答回带选项，双端卡片不显示已跳过', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('ask me');
    await waitForTurnStarted(driver);
    driver.pushEventWire({
      type: 'waterfall',
      event: 'user-questions/request',
      eventId: 'question-public-1',
      agentId: SESSION_ID,
      request: {
        questions: [{ id: 'q1', header: '范围', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }],
      },
    });

    const request = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
        event.type === 'permission.request' && event.isQuestion,
    ).at(-1)!;
    driver.answerPermission(request.requestId, 'A');
    expect(driver.events.filter((event) => event.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: request.requestId,
      optionId: 'A',
    });
    expect(
      driver.remoteMessages.some((message) => message.kind === 'ask_user' && message.answeredOptionId === 'A'),
    ).toBe(true);

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('审批请求：公开作答 once → resolved 回带同一选项，回合可正常收尾', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('write outside the workspace');
    await waitForTurnStarted(driver);

    driver.pushEventWire({
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'approval-public-1',
      agentId: SESSION_ID,
      request: { toolName: 'bash', callId: 'call-approval-1', reason: '需要写盘' },
    });

    const request = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
        event.type === 'permission.request' && !event.isQuestion,
    ).at(-1)!;
    expect(request).toMatchObject({ requestId: 'approval-public-1', isQuestion: false });
    expect(request.title).toContain('bash');
    expect(request.options.map((option) => option.optionId)).toEqual(['once', 'reject']);

    driver.answerPermission(request.requestId, 'once');
    expect(driver.events.filter((event) => event.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: request.requestId,
      optionId: 'once',
    });

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('审批拒绝：reject → respondEvent rejected、resolved/双端卡片保持 reject', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('reject the command');
    await waitForTurnStarted(driver);

    driver.pushEventWire({
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'approval-reject-1',
      agentId: SESSION_ID,
      request: { toolName: 'bash', callId: 'call-reject-1', reason: '需要写盘' },
    });

    const request = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
        event.type === 'permission.request' && !event.isQuestion,
    ).at(-1)!;
    expect(request.options.map((option) => option.optionId)).toEqual(['once', 'reject']);

    driver.answerPermission(request.requestId, 'reject');

    expect(driver.events.filter((event) => event.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: request.requestId,
      optionId: 'reject',
    });
    // 引擎侧必须收到显式 rejected，而不是缺省/静默。
    expect(driver.host.responds.at(-1)).toEqual({
      eventId: 'approval-reject-1',
      outcome: { kind: 'result', value: 'rejected' },
    });

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();

    const card = driver.messages.find(
      (message) => message.kind === 'permission' && message.requestId === request.requestId,
    );
    expect(card).toMatchObject({ kind: 'permission', answeredOptionId: 'reject' });
    expect(card?.kind === 'permission' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');
    const remoteCard = driver.remoteMessages.find(
      (message) => message.kind === 'permission' && message.requestId === request.requestId,
    );
    expect(remoteCard).toMatchObject({ kind: 'permission', answeredOptionId: 'reject' });

    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);
  });

  it('审批取消：缺省作答 → 引擎收 rejected，本地卡片按「未回答（已取消）」收口', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('cancel the command');
    await waitForTurnStarted(driver);

    driver.pushEventWire({
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'approval-cancel-1',
      agentId: SESSION_ID,
      request: { toolName: 'bash', callId: 'call-cancel-1' },
    });
    const request = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
        event.type === 'permission.request' && !event.isQuestion,
    ).at(-1)!;

    driver.answerPermission(request.requestId);
    const resolved = driver.events.filter((event) => event.type === 'permission.resolved').at(-1);
    expect(resolved).toMatchObject({ requestId: request.requestId });
    expect(resolved?.type === 'permission.resolved' ? resolved.optionId : 'unset').toBeUndefined();
    expect(driver.host.responds.at(-1)).toEqual({
      eventId: 'approval-cancel-1',
      outcome: { kind: 'result', value: 'rejected' },
    });

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();

    const card = driver.messages.find(
      (message) => message.kind === 'permission' && message.requestId === request.requestId,
    );
    // 取消不是「选择 reject」：没有作答载荷的卡由 fold 统一收成取消哨兵。
    expect(card).toMatchObject({ kind: 'permission', answeredOptionId: '__cancelled__' });

    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().unsettledPermissions).toEqual([]);
  });

  it('提问多问：__back__ 回到上一题、自由文本按 custom 回带，卡片不误判取消', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('ask two questions');
    await waitForTurnStarted(driver);

    const questions = () =>
      driver.events.filter(
        (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
          event.type === 'permission.request' && event.isQuestion,
      );

    driver.pushEventWire({
      type: 'waterfall',
      event: 'user-questions/request',
      eventId: 'question-flow-1',
      agentId: SESSION_ID,
      request: {
        questions: [
          { id: 'q1', header: '范围', question: '第一题', options: [{ label: 'A' }, { label: 'B' }] },
          { id: 'q2', header: '方式', question: '第二题', options: [{ label: 'C' }, { label: 'D' }] },
        ],
      },
    });

    await vi.waitFor(() => expect(questions()).toHaveLength(1), { timeout: 15_000 });
    const first = questions().at(-1)!;
    expect(first.title).toContain('(1/2)');
    driver.answerPermission(first.requestId, 'A');

    await vi.waitFor(() => expect(questions()).toHaveLength(2), { timeout: 15_000 });
    const second = questions().at(-1)!;
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.title).toContain('(2/2)');

    // 回上一题是纯本地导航：不发引擎应答，且同一 requestId 重出前一题。
    driver.answerPermission(second.requestId, ASK_BACK_OPTION_ID);
    await vi.waitFor(() => expect(questions()).toHaveLength(3), { timeout: 15_000 });
    const back = questions().at(-1)!;
    expect(back.requestId).toBe(first.requestId);
    expect(driver.host.responds).toHaveLength(0);

    driver.answerPermission(back.requestId, 'B');
    await vi.waitFor(() => expect(questions()).toHaveLength(4), { timeout: 15_000 });
    const secondAgain = questions().at(-1)!;
    expect(secondAgain.requestId).toBe(second.requestId);

    driver.answerPermission(secondAgain.requestId, undefined, '自由文本');
    await vi.waitFor(() => expect(driver.host.responds).toHaveLength(1), { timeout: 15_000 });
    expect(driver.host.responds[0]).toEqual({
      eventId: 'question-flow-1',
      outcome: {
        kind: 'result',
        value: {
          answers: [
            { id: 'q1', selected: ['B'] },
            { id: 'q2', selected: [], custom: '自由文本' },
          ],
        },
      },
    });

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();

    const firstCard = driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === first.requestId,
    );
    expect(firstCard).toMatchObject({ kind: 'ask_user', answeredOptionId: 'B' });
    const secondCard = driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === second.requestId,
    );
    expect(secondCard).toMatchObject({
      kind: 'ask_user',
      answeredOptionId: '__note__',
      answeredNote: '自由文本',
    });
    expect(
      driver.messages.some(
        (message) =>
          (message.kind === 'ask_user' || message.kind === 'permission') &&
          message.answeredOptionId === '__cancelled__',
      ),
    ).toBe(false);

    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
    expect(driver.finalize().unsettledPermissions).toEqual([]);
  });

  it('提问多选：数组作答原样回带 selected[]，卡片保留 answeredOptionIds', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('ask a multi-select question');
    await waitForTurnStarted(driver);

    driver.pushEventWire({
      type: 'waterfall',
      event: 'user-questions/request',
      eventId: 'question-multi-1',
      agentId: SESSION_ID,
      request: {
        questions: [
          {
            id: 'q1',
            header: '范围',
            question: '可多选',
            multiSelect: true,
            options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
          },
        ],
      },
    });
    const request = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
        event.type === 'permission.request' && event.isQuestion,
    ).at(-1)!;
    expect(request.multiSelect).toBe(true);

    driver.answerPermission(request.requestId, ['A', 'C']);
    expect(driver.host.responds.at(-1)).toEqual({
      eventId: 'question-multi-1',
      outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: ['A', 'C'] }] } },
    });
    expect(driver.events.filter((event) => event.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: request.requestId,
      optionId: ['A', 'C'],
    });

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();

    const card = driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === request.requestId,
    );
    expect(card).toMatchObject({
      kind: 'ask_user',
      answeredOptionIds: ['A', 'C'],
      answeredOptionId: 'A',
    });
    expect(card?.kind === 'ask_user' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');

    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().unsettledPermissions).toEqual([]);
  });

  it('失败的 edit：failed 终态保留 diff/locations，ChangeTracker 不记成功变更', async () => {
    const driver = makeDriver();
    const path = join(cwd, 'src', 'failed-edit.ts');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'before\n', 'utf8');
    await driver.start();

    const prompt = driver.prompt('edit a file that cannot be written');
    await waitForTurnStarted(driver);
    await driver.settleChanges();

    const callId = 'edit-failed-1';
    driver.pushWire({
      type: 'event',
      event: {
        type: 'tool/call',
        seq: 301,
        time: 301,
        data: {
          turn: 1,
          step: 1,
          callId,
          name: 'edit',
          arguments: JSON.stringify({ file_path: path, old_string: 'before', new_string: 'after' }),
        },
      },
    });
    await vi.waitFor(
      () => {
        expect(
          driver.events.some((event) => event.type === 'tool.upsert' && event.toolCallId === callId),
        ).toBe(true);
      },
      { timeout: 15_000 },
    );
    // 即使盘上内容已被改动（工具部分写入后失败），失败终态也必须回收乐观归属。
    writeFileSync(path, 'after\n', 'utf8');
    driver.pushWire({
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 302,
        time: 302,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'edit-failed-result-1',
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            isError: true,
            content: [{ type: 'text', text: 'EACCES: permission denied' }],
          },
        },
      },
    });
    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();

    const cards = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        event.type === 'tool.upsert' && event.toolCallId === callId,
    );
    expect(cards.at(-1)?.status).toBe('failed');
    expect(cards.at(-1)?.content?.text).toBe('EACCES: permission denied');
    expect(cards.at(-1)?.content?.diff).toEqual({ path, oldText: 'before', newText: 'after' });
    expect(cards.at(-1)?.locations).toEqual([path]);

    // 失败工具不得把「盘上确实变了」记成一次成功的本会话归因。
    expect(await driver.changes()).toEqual([]);
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);
  });

  // dsh 的真实重试面是 llm/retry 公告（无 started/recovered 链）——覆盖它，且不得伪造链事件。
  it('llm/retry：同链只公告一条 system.notice，不物化 turn.retry.*', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('upstream retry');
    await waitForTurnStarted(driver);

    driver.pushWire({
      type: 'event',
      event: {
        type: 'llm/retry',
        seq: 401,
        time: 401,
        data: {
          turn: 1,
          step: 1,
          retryId: 'retry-chain-1',
          retry: 1,
          maxRetries: 3,
          delayMs: 500,
          failure: { message: 'stream idle timeout', code: 'timeout' },
        },
      },
    });
    await vi.waitFor(
      () => {
        expect(driver.events.some((event) => event.type === 'system.notice')).toBe(true);
      },
      { timeout: 15_000 },
    );
    const notices = () =>
      driver.events.filter(
        (event): event is Extract<EngineEvent, { type: 'system.notice' }> =>
          event.type === 'system.notice',
      );
    expect(notices()).toHaveLength(1);
    expect(notices()[0]?.text).toContain('stream idle timeout');

    // 同一条链的后续尝试不重复公告。
    driver.pushWire({
      type: 'event',
      event: {
        type: 'llm/retry',
        seq: 402,
        time: 402,
        data: {
          turn: 1,
          step: 1,
          retryId: 'retry-chain-1',
          retry: 2,
          maxRetries: 3,
          delayMs: 500,
          failure: { message: 'stream idle timeout', code: 'timeout' },
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notices()).toHaveLength(1);
    expect(driver.events.filter((event) => event.type.startsWith('turn.retry.'))).toEqual([]);

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('工具失败终态：status=failed 且错误正文落在卡上，不产生变更', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('run a failing command');
    await waitForTurnStarted(driver);

    const callId = 'bash-failed-1';
    driver.pushWire({
      type: 'event',
      event: {
        type: 'tool/call',
        seq: 201,
        time: 201,
        data: {
          turn: 1,
          step: 1,
          callId,
          name: 'bash',
          arguments: JSON.stringify({ command: 'false' }),
        },
      },
    });
    driver.pushWire({
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 202,
        time: 202,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'bash-result-1',
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            isError: true,
            content: [{ type: 'text', text: 'exit 1' }],
          },
        },
      },
    });
    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();

    const cards = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        event.type === 'tool.upsert' && event.toolCallId === callId,
    );
    expect(cards.at(-1)?.status).toBe('failed');
    expect(cards.at(-1)?.content?.text).toBe('exit 1');
    expect(await driver.changes()).toEqual([]);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('dispose 必须以 cancelled 结清在途回合，且 host 迟到帧不污染消息', async () => {
    const driver = makeDriver();
    await driver.start();

    const prompt = driver.prompt('dispose 测试');
    await waitForTurnStarted(driver);
    await driver.dispose();
    await prompt;

    const beforeEvents = driver.events.length;
    const beforeMessages = driver.messages;
    const lateText = '迟到正文';
    const normalizedLate = driver.pushLateWire({
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId: 'late-attempt',
        revision: 1,
        index: 0,
        time: 9,
        chunk: { type: 'text-delta', text: lateText },
      },
    });
    expect(normalizedLate).toMatchObject({ kind: 'textDelta', text: lateText });
    expect(driver.events).toHaveLength(beforeEvents);
    expect(driver.messages).toEqual(beforeMessages);
    expect(driver.remoteMessages.some((message) => message.kind === 'text' && message.text.includes(lateText))).toBe(false);

    expect(turnEndedEvents(driver)).toHaveLength(1);
    expect(turnEndedEvents(driver)[0]?.stopReason).toBe('cancelled');
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });
});
