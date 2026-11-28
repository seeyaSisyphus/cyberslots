import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { acpToolStatus } from '../acp/acpWire';
import type { CanonicalFrame } from '../ir';
import { isRecord } from './antigravityProtocol';
import {
  AntigravitySubagentController,
  type AntigravitySubagentControllerHost,
} from './antigravitySubagentController';
import {
  tagSubagentFailureTimestamp,
  tagSubagentMessageTimestamp,
  type AntigravitySubagentDispatchEvidence,
} from './antigravitySubagentLifecycle';
import { buildAntigravityToolPatch } from './antigravityToolPatch';

const childId = (index: number) => `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const brief = (index: number) => ({
  Prompt: `audit-${index}`,
  Role: `Auditor ${index}`,
  TypeName: 'research',
});

interface CardFrame {
  update: Record<string, unknown>;
  isUpdate: boolean;
  extra: Parameters<AntigravitySubagentControllerHost['upsertTool']>[2];
  forcedStatus: Parameters<AntigravitySubagentControllerHost['upsertTool']>[3];
  turnId: Parameters<AntigravitySubagentControllerHost['upsertTool']>[4];
}

const controllers: AntigravitySubagentController[] = [];

/** 轻量宿主：账本语义与真实 BackgroundLedger 一致（按 key 幂等、tombstone 拒绝重申）。 */
function createHost(opts?: { sessionId?: string; env?: NodeJS.ProcessEnv }) {
  const alive = new Set<string>();
  const retired = new Set<string>();
  const registerCalls: Array<{ key: string | undefined; title: string | undefined }> = [];
  const revokeCalls: string[] = [];
  const settleCalls: Array<Parameters<AntigravitySubagentControllerHost['background']['settle']>[0]> = [];
  const cards: CardFrame[] = [];
  const forwarded: Array<{ callId: string; isResult: boolean }> = [];
  const evidence: AntigravitySubagentDispatchEvidence[] = [];
  let watchable = false;
  let collectCalls = 0;
  let watchStarts = 0;
  let currentTurnId = 1;

  const background: AntigravitySubagentControllerHost['background'] = {
    register(key, opts) {
      registerCalls.push({ key, title: opts?.title });
      if (key !== undefined) {
        if (alive.has(key) || retired.has(key)) return false;
        alive.add(key);
      }
      return true;
    },
    revoke(key) {
      revokeCalls.push(key);
      if (!alive.delete(key)) return false;
      retired.add(key);
      return true;
    },
    settle(opts) {
      settleCalls.push(opts);
      if (opts.key === undefined) return opts.onUnderflow === 'compensate';
      if (!alive.delete(opts.key)) return false;
      retired.add(opts.key);
      return true;
    },
  };
  const transcript: AntigravitySubagentControllerHost['transcript'] = {
    turnEndSubagentDispatches: () => evidence,
    collectTurnEndRunningTaskIds: () => {
      collectCalls += 1;
      return [];
    },
    startWatching: () => {
      watchStarts += 1;
    },
  };
  let controller: AntigravitySubagentController;
  const host: AntigravitySubagentControllerHost = {
    background,
    transcript,
    // 模拟父代理 `upsertTool → trackSubagentDispatch` 的回流：绑定帧里的 rawOutput
    // 会再次进入 dispatch；完成结果帧按 receipt=false 透传 isResult。
    upsertTool(update, isUpdate, extraContent, forcedStatus, turnId) {
      cards.push({ update, isUpdate, extra: extraContent, forcedStatus, turnId });
      const rawInput = isRecord(update.rawInput) ? update.rawInput : undefined;
      const title = typeof update.title === 'string' ? update.title : '';
      const isResult = extraContent?.receipt === false;
      forwarded.push({ callId: String(update.toolCallId ?? ''), isResult });
      controller.dispatch(
        update,
        rawInput,
        forcedStatus ?? acpToolStatus(update.status),
        title,
        isResult,
      );
    },
    canWatch: () => watchable,
    isDisposed: () => false,
    ...(opts?.sessionId ? { sessionId: () => opts.sessionId! } : {}),
    ...(opts?.env ? { env: () => opts.env } : {}),
    getTurnId: () => currentTurnId,
    pollMs: 10,
    bindTimeoutMs: 30,
  };
  controller = new AntigravitySubagentController(() => host);
  controllers.push(controller);
  return {
    controller,
    host,
    cards,
    evidence,
    forwarded,
    registerCalls,
    revokeCalls,
    settleCalls,
    setWatchable: (value: boolean) => {
      watchable = value;
    },
    setTurnId: (value: number) => {
      currentTurnId = value;
    },
    aliveKeys: () => [...alive],
    collectCalls: () => collectCalls,
    watchStarts: () => watchStarts,
    rollbackBackground: () => {
      alive.clear();
      retired.clear();
    },
  };
}

afterEach(() => {
  for (const c of controllers.splice(0)) c.dispose();
  vi.useRealTimers();
});

describe('AntigravitySubagentController', () => {
  it('ACP 空 completed 回执进入待绑定并登记 call 占位', () => {
    const h = createHost();
    h.controller.dispatch(
      { toolCallId: 'task-1', status: 'completed' },
      brief(1),
      'in_progress',
      'Auditor 1',
    );
    expect(h.controller.hasBindingPending).toBe(true);
    expect(h.controller.isBindingPending('task-1')).toBe(true);
    expect(h.registerCalls).toEqual([{ key: 'call:task-1', title: 'Auditor 1' }]);
    expect(h.aliveKeys()).toEqual(['call:task-1']);
    expect(h.cards).toEqual([]);
  });

  it('原生证据补齐后撤销占位、注册真实 child 并保持运行态', () => {
    const h = createHost();
    const child = childId(1);
    h.controller.dispatch(
      { toolCallId: 'task-1', status: 'completed' },
      brief(1),
      'in_progress',
      'Auditor 1',
    );
    h.evidence.push({ resultStepIndex: 21, rawInput: brief(1), childIds: [child] });
    h.setWatchable(true);

    h.controller.bindFromTranscript();

    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]).toMatchObject({
      isUpdate: true,
      update: {
        toolCallId: 'task-1',
        title: 'Auditor 1',
        status: 'in_progress',
        rawOutput: [{ conversationId: child }],
      },
    });
    expect(h.registerCalls).toEqual([
      { key: 'call:task-1', title: 'Auditor 1' },
      { key: child, title: 'Auditor 1' },
    ]);
    expect(h.revokeCalls).toEqual(['call:task-1']);
    expect(h.aliveKeys()).toEqual([child]);
    expect(h.controller.hasBindingPending).toBe(false);
    expect(h.controller.isBindingPending('task-1')).toBe(false);
    expect(h.watchStarts()).toBe(1);
  });

  it('空回执占位按 call id 去重，绑定后只留一个真实 alive', () => {
    const h = createHost();
    const child = childId(12);
    for (let round = 0; round < 2; round += 1) {
      h.controller.dispatch(
        { toolCallId: 'task-12', status: 'completed' },
        brief(12),
        'in_progress',
        'Auditor 12',
      );
    }
    expect(h.registerCalls.map((call) => call.key)).toEqual(['call:task-12', 'call:task-12']);
    expect(h.aliveKeys()).toEqual(['call:task-12']);

    h.evidence.push({ resultStepIndex: 121, rawInput: brief(12), childIds: [child] });
    h.controller.bindFromTranscript();

    expect(h.revokeCalls).toEqual(['call:task-12']);
    expect(h.aliveKeys()).toEqual([child]);
  });

  it('原生 Worker 失败只结算目标成员，不连坐 sibling，最后成员以原始错误收卡且通知幂等', () => {
    const h = createHost();
    const first = childId(1);
    const second = childId(2);
    h.controller.dispatch(
      { toolCallId: 'task-1', status: 'in_progress', rawOutput: [{ conversationId: first }, { conversationId: second }] },
      brief(1),
      'in_progress',
      'Auditor 1',
    );
    const failure = {
      childId: first,
      workerName: 'platform-fixer',
      detail: 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
    };

    expect(h.controller.failWorker(failure)).toEqual({ accepted: true, owned: true });
    expect(h.aliveKeys()).toEqual([second]);
    expect(h.settleCalls.at(-1)).toMatchObject({ key: first, expectContinuation: false });
    expect(h.cards).toHaveLength(0);

    expect(h.controller.failWorker({ ...failure, childId: second })).toEqual({ accepted: true, owned: true });
    expect(h.aliveKeys()).toEqual([]);
    expect(h.cards.at(-1)).toMatchObject({
      forcedStatus: 'failed',
      update: { toolCallId: 'task-1', status: 'failed' },
      extra: { background: false, receipt: false, text: failure.detail },
    });
    const settleCount = h.settleCalls.length;
    expect(h.controller.failWorker({ ...failure, childId: second })).toEqual({ accepted: false, owned: false });
    expect(h.settleCalls).toHaveLength(settleCount);
  });

  it('完成通知只收对应卡，清掉 background/receipt 并覆盖正文', () => {
    const h = createHost();
    const first = childId(1);
    const second = childId(2);
    h.controller.dispatch(
      { toolCallId: 'task-1', status: 'in_progress', rawOutput: [{ conversationId: first }] },
      brief(1),
      'in_progress',
      'Auditor 1',
    );
    h.controller.dispatch(
      { toolCallId: 'task-2', status: 'in_progress', rawOutput: [{ conversationId: second }] },
      brief(2),
      'in_progress',
      'Auditor 2',
    );

    expect(h.controller.complete({ childId: first, text: 'result-1' })).toBe(true);

    expect(h.settleCalls).toEqual([
      { key: first, onUnderflow: 'compensate', expectContinuation: true },
    ]);
    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]).toMatchObject({
      isUpdate: true,
      update: {
        toolCallId: 'task-1',
        title: 'Auditor 1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'result-1' } }],
      },
      extra: {
        background: false,
        receipt: false,
        bgTracking: 'live',
        text: 'result-1',
        subagent: { agentType: 'Auditor 1', transcriptIds: [first] },
      },
    });
    expect(h.cards.some((card) => card.update.toolCallId === 'task-2')).toBe(false);
    expect(h.aliveKeys()).toEqual([second]);

    // 重复通知：lifecycle 幂等返回 undefined，不写卡也不重复减账。
    expect(h.controller.complete({ childId: first, text: 'duplicate' })).toBe(false);
    expect(h.cards).toHaveLength(1);
    expect(h.settleCalls).toHaveLength(1);
    expect(h.controller.isCompletionHandled(first)).toBe(true);
  });

  it('同一调用的多个子会话按派发顺序聚合，未到齐前保持运行态', () => {
    const h = createHost();
    const first = childId(1);
    const second = childId(2);
    h.controller.dispatch(
      {
        toolCallId: 'task-1',
        status: 'in_progress',
        rawOutput: [{ conversationId: first }, { conversationId: second }],
      },
      brief(1),
      'in_progress',
      'Auditor 1',
    );

    expect(h.controller.complete({ childId: second, text: 'second' })).toBe(true);
    expect(h.cards.at(-1)).toMatchObject({
      update: { toolCallId: 'task-1', status: 'in_progress' },
      extra: { background: true, receipt: false, text: 'second' },
    });

    expect(h.controller.complete({ childId: first, text: 'first' })).toBe(true);
    expect(h.cards.at(-1)).toMatchObject({
      update: { toolCallId: 'task-1', status: 'completed' },
      extra: {
        background: false,
        receipt: false,
        text: 'first\n\nsecond',
        subagent: { agentType: 'Auditor 1', transcriptIds: [first, second] },
      },
    });
    expect(h.aliveKeys()).toEqual([]);
  });

  it('完成正文里的 conversationId 不回流成幽灵 child', () => {
    const h = createHost();
    const first = childId(1);
    const ghost = childId(9);
    h.controller.dispatch(
      { toolCallId: 'task-1', status: 'in_progress', rawOutput: [{ conversationId: first }] },
      brief(1),
      'in_progress',
      'Auditor 1',
    );

    expect(h.controller.complete({
      childId: first,
      text: `result-1 conversationId=${ghost}`,
    })).toBe(true);

    expect(h.registerCalls).toEqual([{ key: first, title: 'Auditor 1' }]);
    expect(h.controller.hasBindingPending).toBe(false);
    expect(h.cards).toHaveLength(1);
    expect(h.forwarded).toContainEqual({ callId: 'task-1', isResult: true });
  });

  it('失败帧没有 ids 也撤销该调用自己的 child', () => {
    const h = createHost();
    const child = childId(2);
    h.controller.dispatch(
      { toolCallId: 'task-2', status: 'in_progress', rawOutput: [{ conversationId: child }] },
      brief(2),
      'in_progress',
      'Auditor 2',
    );
    expect(h.aliveKeys()).toEqual([child]);

    h.controller.dispatch(
      { toolCallId: 'task-2', status: 'failed' },
      brief(2),
      'failed',
      'Auditor 2',
    );

    expect(h.revokeCalls).toEqual([child]);
    expect(h.aliveKeys()).toEqual([]);
  });

  it('失败帧撤销空回执占位，不误报完成', () => {
    const h = createHost();
    h.controller.dispatch(
      { toolCallId: 'task-13', status: 'completed' },
      brief(13),
      'in_progress',
      'Auditor 13',
    );
    expect(h.aliveKeys()).toEqual(['call:task-13']);

    h.controller.dispatch(
      { toolCallId: 'task-13', status: 'failed' },
      brief(13),
      'failed',
      'Auditor 13',
    );

    expect(h.revokeCalls).toEqual(['call:task-13']);
    expect(h.settleCalls).toEqual([]);
    expect(h.aliveKeys()).toEqual([]);
    expect(h.controller.hasBindingPending).toBe(false);
  });

  it('普通命令失败不按子代理失败处理', () => {
    const h = createHost();
    h.controller.dispatch(
      {
        toolCallId: 'shell-1',
        status: 'failed',
        rawOutput: [{ conversationId: childId(7) }],
      },
      { CommandLine: 'echo invoke_subagent' },
      'failed',
      'Run invoke_subagent cleanup',
    );
    expect(h.revokeCalls).toEqual([]);
    expect(h.controller.hasBindingPending).toBe(false);
  });

  it('swarm 守护成员（monitor）保持 detached：不占后台账，但可从回合末转录补绑历史会话 id', () => {
    vi.useFakeTimers();
    const h = createHost();
    h.controller.dispatch(
      {
        toolCallId: 'swarm-mon',
        name: 'swarm',
        status: 'completed',
      },
      { action: 'add', brief: 'Watch stalls', name: 'monitor' },
      'completed',
      'monitor',
    );
    expect(h.controller.hasBindingPending).toBe(false);
    expect(h.registerCalls).toEqual([]);

    const monChild = childId(3);
    h.evidence.push({
      resultStepIndex: 12,
      rawInput: { toolName: 'swarm', action: 'add', brief: 'Watch stalls', name: 'monitor' },
      childIds: [monChild],
    });
    h.controller.bindFromTranscript();
    expect(h.registerCalls).toEqual([]);
    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]).toMatchObject({
      update: { toolCallId: 'swarm-mon', status: 'completed' },
      extra: {
        receipt: true,
        bgTracking: 'detached',
        subagent: { transcriptIds: [monChild] },
      },
    });
  });

  it('swarm 业务成员登记后台账本，仅在板上消息带 [done] 时以真实结项正文收卡（中间汇报保持在跑）', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cs-agy-swarm-ctrl-'));
    try {
      const sessionId = '13f5a28c-8011-4d08-9854-27ecaa0cd39a';
      const workerChild = childId(8);
      const swarmDir = join(tmp, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'swarm');
      mkdirSync(swarmDir, { recursive: true });
      writeFileSync(
        join(swarmDir, 'members.json'),
        JSON.stringify({
          title: 'Swarm 测试',
          members: {
            coordinator: { conversation_id: sessionId, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 1, killed: false },
            'backend-rpc': { conversation_id: workerChild, role: 'worker', wake_mode: 'working', last_read_seq: 1, killed: false },
          },
        }),
      );
      writeFileSync(
        join(swarmDir, 'board.jsonl'),
        [
          JSON.stringify({ seq: 1, agent: 'coordinator', kind: 'brief', text: '@backend-rpc Implement RPC' }),
          JSON.stringify({ seq: 2, agent: 'backend-rpc', text: '@coordinator schema check in progress' }),
        ].join('\n'),
      );

      const h = createHost({ sessionId, env: { HOME: tmp } });
      h.controller.dispatch(
        {
          toolCallId: 'swarm-worker-1',
          name: 'swarm',
          status: 'completed',
          rawOutput: { conversation_id: workerChild },
        },
        { action: 'add', brief: 'Implement RPC', name: 'backend-rpc' },
        'in_progress',
        'backend-rpc',
      );
      expect(h.aliveKeys()).toEqual([workerChild]);

      // #2 是中间进度汇报（无 [done]）：不收卡、不减后台活性账
      expect(h.controller.complete({ childId: workerChild, text: '[swarm] new board message #2' })).toBe(true);
      expect(h.aliveKeys()).toEqual([workerChild]);
      expect(h.cards).toEqual([]);

      // #3 发布 [done] 结项汇报：以真实板正文收卡并释放后台活性账
      writeFileSync(
        join(swarmDir, 'board.jsonl'),
        [
          JSON.stringify({ seq: 1, agent: 'coordinator', kind: 'brief', text: '@backend-rpc Implement RPC' }),
          JSON.stringify({ seq: 2, agent: 'backend-rpc', text: '@coordinator schema check in progress' }),
          JSON.stringify({ seq: 3, agent: 'backend-rpc', text: '@coordinator [done] RPC 全部实现并单测通过' }),
        ].join('\n'),
      );
      expect(h.controller.complete({ childId: workerChild, text: '[swarm] new board message #3' })).toBe(true);
      expect(h.aliveKeys()).toEqual([]);
      expect(h.cards).toHaveLength(1);
      expect(h.cards[0]).toMatchObject({
        update: { toolCallId: 'swarm-worker-1', status: 'completed' },
        extra: {
          background: false,
          receipt: false,
          text: '@coordinator [done] RPC 全部实现并单测通过',
          subagent: { agentType: 'swarm-worker', transcriptIds: [workerChild] },
        },
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('未知 child 的完成通知先缓冲，绑定后补结算', () => {
    const h = createHost();
    const child = childId(4);
    h.controller.dispatch(
      { toolCallId: 'task-4', status: 'completed' },
      brief(4),
      'in_progress',
      'Auditor 4',
    );

    expect(h.controller.complete({ childId: child, text: 'late-result' })).toBe(true);
    expect(h.controller.isCompletionHandled(child)).toBe(true);
    expect(h.cards).toEqual([]);
    expect(h.settleCalls).toEqual([]);

    h.evidence.push({ resultStepIndex: 41, rawInput: brief(4), childIds: [child] });
    h.controller.bindFromTranscript();

    expect(h.cards).toHaveLength(2);
    expect(h.cards[0]).toMatchObject({ update: { toolCallId: 'task-4', status: 'in_progress' } });
    expect(h.cards[1]).toMatchObject({
      update: {
        toolCallId: 'task-4',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'late-result' } }],
      },
      extra: {
        background: false,
        receipt: false,
        text: 'late-result',
        subagent: { transcriptIds: [child] },
      },
    });
    expect(h.settleCalls).toEqual([
      { key: child, onUnderflow: 'compensate', expectContinuation: true },
    ]);
    expect(h.revokeCalls).toEqual(['call:task-4']);
    expect(h.aliveKeys()).toEqual([]);
  });

  it('账本回滚后真实完成结果仍写卡，不被 settle 失败吞掉', () => {
    const h = createHost();
    const child = childId(5);
    h.controller.dispatch(
      { toolCallId: 'task-5', status: 'in_progress', rawOutput: [{ conversationId: child }] },
      brief(5),
      'in_progress',
      'Auditor 5',
    );
    h.rollbackBackground();

    expect(h.controller.complete({ childId: child, text: 'real-result' })).toBe(true);

    expect(h.settleCalls).toHaveLength(1);
    expect(h.cards.at(-1)).toMatchObject({
      update: { toolCallId: 'task-5', status: 'completed' },
      extra: { background: false, receipt: false, text: 'real-result' },
    });
  });

  it('同任务书的绑定证据不会分给已认领 child 的待绑定卡', () => {
    const h = createHost();
    const child = childId(6);
    h.controller.dispatch(
      { toolCallId: 'task-6a', status: 'in_progress', rawOutput: [{ conversationId: child }] },
      brief(6),
      'in_progress',
      'Auditor 6',
    );
    h.controller.dispatch(
      { toolCallId: 'task-6b', status: 'completed' },
      brief(6),
      'in_progress',
      'Auditor 6',
    );
    h.evidence.push({ resultStepIndex: 61, rawInput: brief(6), childIds: [child] });

    h.controller.bindFromTranscript();

    expect(h.cards).toEqual([]);
    expect(h.registerCalls).toEqual([
      { key: child, title: 'Auditor 6' },
      { key: 'call:task-6b', title: 'Auditor 6' },
    ]);
    expect(h.aliveKeys()).toEqual([child, 'call:task-6b']);
    expect(h.controller.hasBindingPending).toBe(true);
  });

  it('interrupt 取消已绑定/未绑定卡并允许后续复用', () => {
    const h = createHost();
    const first = childId(7);
    const second = childId(8);
    h.controller.dispatch(
      { toolCallId: 'task-7', status: 'in_progress', rawOutput: [{ conversationId: first }] },
      brief(7),
      'in_progress',
      'Auditor 7',
    );
    h.controller.dispatch(
      { toolCallId: 'task-8', status: 'completed' },
      brief(8),
      'in_progress',
      'Auditor 8',
    );

    h.controller.interrupt();

    expect(h.cards).toHaveLength(2);
    expect(h.cards.find((card) => card.update.toolCallId === 'task-7')).toMatchObject({
      update: { toolCallId: 'task-7', status: 'canceled', rawInput: brief(7) },
      extra: { background: false, subagent: { transcriptIds: [first] } },
      forcedStatus: 'canceled',
    });
    expect(h.cards.find((card) => card.update.toolCallId === 'task-8')).toMatchObject({
      update: { toolCallId: 'task-8', status: 'canceled' },
      extra: { background: false },
      forcedStatus: 'canceled',
    });
    expect(h.settleCalls).toEqual([{
      key: 'call:task-8',
      title: 'Auditor 8',
      onUnderflow: 'ignore',
      expectContinuation: false,
    }]);
    expect(h.revokeCalls).toEqual([first]);
    expect(h.aliveKeys()).toEqual([]);
    expect(h.controller.hasBindingPending).toBe(false);

    h.controller.dispatch(
      { toolCallId: 'task-7', status: 'in_progress', rawOutput: [{ conversationId: second }] },
      brief(9),
      'in_progress',
      'Auditor 9',
    );
    expect(h.controller.complete({ childId: second, text: 'after' })).toBe(true);
    expect(h.cards.at(-1)).toMatchObject({
      update: { toolCallId: 'task-7', status: 'completed' },
      extra: { text: 'after' },
    });
  });

  it('failAll 将已绑定/未绑定卡按失败收卡，释放账本并拦截迟到完成与重复派发', () => {
    const h = createHost();
    const first = childId(13);
    const late = childId(14);
    h.controller.dispatch(
      { toolCallId: 'task-quota-bound', status: 'in_progress', rawOutput: [{ conversationId: first }] },
      brief(13),
      'in_progress',
      'Auditor 13',
    );
    h.controller.dispatch(
      { toolCallId: 'task-quota-unbound', status: 'completed' },
      brief(14),
      'in_progress',
      'Auditor 14',
    );

    h.controller.failAll('RESOURCE_EXHAUSTED (code 429): Individual quota reached');

    expect(h.cards.find((card) => card.update.toolCallId === 'task-quota-bound')).toMatchObject({
      update: { toolCallId: 'task-quota-bound', status: 'failed', rawInput: brief(13) },
      extra: {
        background: false,
        receipt: false,
        text: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached',
        subagent: { transcriptIds: [first] },
      },
      forcedStatus: 'failed',
    });
    expect(h.cards.find((card) => card.update.toolCallId === 'task-quota-unbound')).toMatchObject({
      update: { toolCallId: 'task-quota-unbound', status: 'failed' },
      extra: { background: false, receipt: false, text: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached' },
      forcedStatus: 'failed',
    });
    expect(h.settleCalls).toEqual([{
      key: 'call:task-quota-unbound',
      title: 'Auditor 14',
      onUnderflow: 'ignore',
      expectContinuation: false,
    }]);
    expect(h.revokeCalls).toEqual([first]);
    expect(h.aliveKeys()).toEqual([]);
    expect(h.controller.hasPendingWork).toBe(false);

    expect(h.controller.complete({ childId: first, text: 'late-success' })).toBe(false);
    h.controller.dispatch(
      { toolCallId: 'task-quota-bound', status: 'in_progress', rawOutput: [{ conversationId: late }] },
      brief(15),
      'in_progress',
      'Auditor 15',
    );
    expect(h.controller.hasPendingWork).toBe(false);
    expect(h.aliveKeys()).toEqual([]);
    expect(h.cards.some((card) => card.update.status === 'completed' && card.extra?.text === 'late-success')).toBe(false);
  });

  it('缓冲过期但 child 已绑定仍补结算', () => {
    vi.useFakeTimers();
    const h = createHost();
    const child = childId(9);
    h.controller.dispatch(
      { toolCallId: 'task-10', status: 'completed' },
      brief(10),
      'in_progress',
      'Auditor 10',
    );
    expect(h.controller.complete({ childId: child, text: 'late-result' })).toBe(true);

    vi.advanceTimersByTime(31);
    h.evidence.push({ resultStepIndex: 101, rawInput: brief(10), childIds: [child] });
    h.controller.bindFromTranscript();

    expect(h.cards).toHaveLength(2);
    expect(h.cards[1]).toMatchObject({
      update: { toolCallId: 'task-10', status: 'completed' },
      extra: { text: 'late-result', background: false, receipt: false },
    });
    expect(h.settleCalls).toEqual([
      { key: child, onUnderflow: 'compensate', expectContinuation: true },
    ]);
    expect(h.revokeCalls).toEqual(['call:task-10']);
    expect(h.aliveKeys()).toEqual([]);
  });

  it('绑定尚未完成时不过期清除，后续证据到齐仍结算', () => {
    vi.useFakeTimers();
    const h = createHost();
    const child = childId(12);
    h.controller.dispatch(
      { toolCallId: 'task-12', status: 'completed' },
      brief(12),
      'in_progress',
      'Auditor 12',
    );
    expect(h.controller.complete({ childId: child, text: 'owned-after-expiry' })).toBe(true);

    vi.advanceTimersByTime(31);
    h.controller.bindFromTranscript();
    h.evidence.push({ resultStepIndex: 121, rawInput: brief(12), childIds: [child] });
    h.controller.bindFromTranscript();

    expect(h.cards.at(-1)).toMatchObject({
      update: { toolCallId: 'task-12', status: 'completed' },
      extra: { text: 'owned-after-expiry', background: false, receipt: false },
    });
    expect(h.aliveKeys()).toEqual([]);
  });

  it('未归属 child 的过期通知不按任务书猜归属', () => {
    vi.useFakeTimers();
    const h = createHost();
    const stale = childId(10);
    const bound = childId(11);
    h.controller.dispatch(
      { toolCallId: 'task-11', status: 'completed' },
      brief(11),
      'in_progress',
      'Auditor 11',
    );
    expect(h.controller.complete({ childId: stale, text: 'stale' })).toBe(true);

    vi.advanceTimersByTime(31);
    h.evidence.push({ resultStepIndex: 111, rawInput: brief(11), childIds: [bound] });
    h.controller.bindFromTranscript();

    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]).toMatchObject({ update: { toolCallId: 'task-11', status: 'in_progress' } });
    expect(h.settleCalls).toEqual([]);
    expect(h.aliveKeys()).toEqual([bound]);
  });

  it('原生证据有界等待超时后用 terminated 快照收口占位', () => {
    vi.useFakeTimers();
    const h = createHost();
    h.controller.dispatch(
      { toolCallId: 'task-1', status: 'completed' },
      brief(1),
      'in_progress',
      'Auditor 1',
    );
    h.controller.scheduleBinding();
    expect(h.controller.hasBindingPending).toBe(true);

    vi.advanceTimersByTime(30);

    expect(h.collectCalls()).toBeGreaterThan(0);
    expect(h.controller.hasBindingPending).toBe(false);
    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]).toMatchObject({
      isUpdate: true,
      update: { toolCallId: 'task-1', status: 'completed', rawInput: brief(1) },
      extra: { background: false, receipt: true, bgTracking: 'detached' },
    });
    expect(h.settleCalls).toEqual([{
      key: 'call:task-1',
      title: 'Auditor 1',
      onUnderflow: 'ignore',
      expectContinuation: false,
    }]);
    expect(h.revokeCalls).toEqual([]);
    expect(h.aliveKeys()).toEqual([]);

    const settledCards = h.cards.length;
    vi.advanceTimersByTime(1_000);
    expect(h.cards).toHaveLength(settledCards);
    expect(h.aliveKeys()).toEqual([]);
  });

  it('dispose 只清状态不写卡、不动账本', () => {
    vi.useFakeTimers();
    const h = createHost();
    h.controller.dispatch(
      { toolCallId: 'task-1', status: 'completed' },
      brief(1),
      'in_progress',
      'Auditor 1',
    );
    h.controller.scheduleBinding();

    h.controller.dispose();

    expect(h.controller.hasBindingPending).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(h.cards).toEqual([]);
    expect(h.collectCalls()).toBe(0);
    expect(h.settleCalls).toEqual([]);
    expect(h.revokeCalls).toEqual([]);
    // 父侧 background.rollback() 负责收账，控制器不越权。
    expect(h.aliveKeys()).toEqual(['call:task-1']);
  });
});

describe('AntigravitySubagentController · 子代理 transcript 尾随', () => {
  it('dispatch 绑定后持续尾随子代理日志，complete 前同步补读末条并落盘 progress/sessionFile', async () => {
    const { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const tempHome = mkdtempSync(join(tmpdir(), 'agy-ctrl-tx-'));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    vi.useFakeTimers();

    try {
      const child = '11111111-1111-4111-8111-111111111111';
      const logsDir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', child, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const txFile = join(logsDir, 'transcript_full.jsonl');
      writeFileSync(
        txFile,
        [
          JSON.stringify({
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: 'system init',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            model: 'gemini-4-hydrogen-xhigh',
            thinking: 'Checking workspace files',
            tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -la' } }],
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const h = createHost();
      h.controller.dispatch(
        { toolCallId: 'task-tx-1', status: 'in_progress', rawOutput: [{ conversationId: child }] },
        brief(1),
        'in_progress',
        'Auditor 1',
      );

      // dispatch 同步首读 + SubagentStream 节流刷新后即推送实时 progress、sessionFile 与权威模型
      vi.advanceTimersByTime(150);
      const liveCards = h.cards.filter(
        (c) => c.update.toolCallId === 'task-tx-1' && c.extra?.progress?.transcript,
      );
      expect(liveCards.at(-1)).toMatchObject({
        isUpdate: true,
        update: { toolCallId: 'task-tx-1', status: 'in_progress' },
        extra: {
          subagent: {
            transcriptIds: [child],
            sessionFile: txFile,
            model: 'gemini-4-hydrogen-xhigh',
            modelSource: 'engine',
          },
          progress: { line: '⚙ ls -la' },
        },
      });
      const mergedLive = new Map<number, { seq: number; kind: string }>();
      for (const c of liveCards) {
        for (const e of c.extra?.progress?.transcript ?? []) mergedLive.set(e.seq, e);
      }
      expect([...mergedLive.values()].map((e) => e.kind)).toEqual(['think', 'tool_call']);

      // 结算前夕追加末条工具结果与正文（含切换模型），不推进定时器直接触发 complete
      appendFileSync(
        txFile,
        [
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            content: 'fileA.ts',
          }),
          JSON.stringify({
            step_index: 3,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            model: 'gemini-3.8-flash-high',
            content: 'Tail last step',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      expect(h.controller.complete({ childId: child, text: 'done' })).toBe(true);
      const settled = h.cards.at(-1);
      expect(settled).toMatchObject({
        update: { toolCallId: 'task-tx-1', status: 'completed' },
        extra: {
          background: false,
          receipt: false,
          text: 'done',
          subagent: {
            transcriptIds: [child],
            sessionFile: txFile,
            model: 'gemini-3.8-flash-high',
            modelSource: 'engine',
            modelsUsed: ['gemini-4-hydrogen-xhigh', 'gemini-3.8-flash-high'],
          },
        },
      });
      expect(settled?.extra?.progress?.transcript?.map((e: { kind: string }) => e.kind)).toEqual([
        'think',
        'tool_call',
        'text',
      ]);
      expect(settled?.extra?.progress?.transcript?.[1]).toMatchObject({
        kind: 'tool_call',
        ok: true,
        output: 'fileA.ts',
      });

      // 完成后定时器停表，再追加内容也不刷卡
      const countAfterSettle = h.cards.length;
      appendFileSync(
        txFile,
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'should not stream',
        }) + '\n',
        'utf8',
      );
      vi.advanceTimersByTime(500);
      expect(h.cards).toHaveLength(countAfterSettle);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('dispatch 失败撤销与 interrupt/dispose 清理子代理尾随定时器并保留已捕获 progress', async () => {
    const { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const tempHome = mkdtempSync(join(tmpdir(), 'agy-ctrl-int-'));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    vi.useFakeTimers();

    try {
      const failChild = '22222222-2222-4222-8222-222222222222';
      const intChild = '33333333-3333-4333-8333-333333333333';
      const makeLog = (id: string, text: string) => {
        const dir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, 'transcript_full.jsonl');
        writeFileSync(
          file,
          JSON.stringify({
            step_index: 0,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: text,
          }) + '\n',
          'utf8',
        );
        return file;
      };
      makeLog(failChild, 'fail-child-step');
      const intFile = makeLog(intChild, 'int-step-1');

      const h = createHost();
      h.controller.dispatch(
        { toolCallId: 'task-fail', status: 'in_progress', rawOutput: [{ conversationId: failChild }] },
        brief(1),
        'in_progress',
        'Auditor Fail',
      );
      h.controller.dispatch(
        { toolCallId: 'task-fail', status: 'failed' },
        brief(1),
        'failed',
        'Auditor Fail',
      );
      const countAfterFail = h.cards.length;
      vi.advanceTimersByTime(300);
      expect(h.cards).toHaveLength(countAfterFail);

      h.controller.dispatch(
        { toolCallId: 'task-int', status: 'in_progress', rawOutput: [{ conversationId: intChild }] },
        brief(2),
        'in_progress',
        'Auditor Int',
      );
      appendFileSync(
        intFile,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'before interrupt',
        }) + '\n',
        'utf8',
      );

      h.controller.interrupt();
      const canceled = h.cards.find((c) => c.update.toolCallId === 'task-int' && c.forcedStatus === 'canceled');
      expect(canceled).toMatchObject({
        update: { toolCallId: 'task-int', status: 'canceled' },
        extra: {
          background: false,
          subagent: { transcriptIds: [intChild], sessionFile: intFile },
        },
      });
      expect(canceled?.extra?.progress?.transcript?.map((e: { text?: string }) => e.text)).toEqual([
        'int-step-1\n\nbefore interrupt',
      ]);

      // interrupt 后再追加并推进时间不应再发射卡
      const countAfterInt = h.cards.length;
      appendFileSync(
        intFile,
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'after interrupt',
        }) + '\n',
        'utf8',
      );
      vi.advanceTimersByTime(500);
      expect(h.cards).toHaveLength(countAfterInt);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('T1 开卡的子代理在 T2 收到转录进度与完成结算时，仍锁定出生 turnId=1 写卡', async () => {
    const { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const tempHome = mkdtempSync(join(tmpdir(), 'agy-ctrl-birth-'));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    vi.useFakeTimers();

    try {
      const childA = '21111111-1111-4111-8111-111111111111';
      const childB = '22222222-2222-4222-8222-222222222222';
      const txDirA = join(tempHome, '.gemini', 'antigravity-cli', 'brain', childA, '.system_generated', 'logs');
      mkdirSync(txDirA, { recursive: true });
      const txFileA = join(txDirA, 'transcript.jsonl');
      writeFileSync(
        txFileA,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thought: 't1-progress',
        }) + '\n',
        'utf8',
      );

      const h = createHost();
      h.setTurnId(1);
      h.setWatchable(true);
      h.controller.dispatch(
        { toolCallId: 'task-a', status: 'in_progress', rawOutput: [{ conversationId: childA }] },
        brief(1),
        'in_progress',
        'Auditor A',
      );
      h.controller.dispatch(
        { toolCallId: 'task-b', status: 'in_progress', rawOutput: [{ conversationId: childB }] },
        brief(2),
        'in_progress',
        'Auditor B',
      );

      // 父会话推进到第 2 回合后，子代理转录增量、complete、interrupt 均不得漂移到 turnId=2。
      h.setTurnId(2);
      appendFileSync(
        txFileA,
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 't2-progress',
        }) + '\n',
        'utf8',
      );
      vi.advanceTimersByTime(10);
      expect(h.controller.complete({ childId: childA, text: 'done-a' })).toBe(true);
      h.controller.interrupt();

      const cardsA = h.cards.filter((c) => c.update.toolCallId === 'task-a');
      const cardsB = h.cards.filter((c) => c.update.toolCallId === 'task-b');
      expect(cardsA.length).toBeGreaterThanOrEqual(2);
      expect(cardsB.length).toBeGreaterThanOrEqual(1);
      for (const card of [...cardsA, ...cardsB]) {
        expect(card.turnId).toBe(1);
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('failWorker 区分本会话归属 child 与未归属 UUID，并按别名识别跨通道在跑子代理', () => {
    const h = createHost();
    const owned = childId(51);
    const unknown = childId(52);
    h.controller.dispatch(
      { toolCallId: 'task-alias', status: 'in_progress', rawOutput: [{ conversationId: owned }] },
      { ...brief(51), Model: 'sonnet' },
      'in_progress',
      'Sonnet Auditor',
    );

    // 全部在跑子代理都在 thirdParty 通道（别名 sonnet），父通道 gemini → 仅跨通道工作
    expect(h.controller.hasOnlyDifferentChannelWork('gemini-2.5-pro')).toBe(true);
    // 父通道同样是 thirdParty → 非仅跨通道工作
    expect(h.controller.hasOnlyDifferentChannelWork('claude-sonnet-4-6')).toBe(false);
    // 父模型未知 → 保守返回 false
    expect(h.controller.hasOnlyDifferentChannelWork(undefined)).toBe(false);

    // 未归属 UUID 的失败通知不得标记为 owned，防止被误当作本会话硬额度触发切号
    const foreignRes = h.controller.failWorker({
      childId: unknown,
      workerName: 'foreign-auditor',
      detail: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached',
    });
    expect(foreignRes).toEqual({ accepted: true, owned: false });
    expect(h.aliveKeys()).toEqual([owned]);

    // 归属 child 的失败通知返回 owned=true 并带回归一化前的 childModel
    const ownedRes = h.controller.failWorker({
      childId: owned,
      workerName: 'sonnet-auditor',
      detail: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached',
    });
    expect(ownedRes).toEqual({ accepted: true, owned: true, childModel: 'sonnet' });
    expect(h.aliveKeys()).toEqual([]);
  });

  it('活跃回合（isTurnActive=true）空回执经 peekSubagentDispatches 实时绑定并延迟 timeout 到回合结束', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const tempHome = mkdtempSync(join(tmpdir(), 'agy-ctrl-active-peek-'));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    vi.useFakeTimers();

    try {
      const child = '41111111-1111-4111-8111-111111111111';
      const logsDir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', child, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const txFile = join(logsDir, 'transcript_full.jsonl');
      writeFileSync(
        txFile,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'inspecting active turn subagent',
        }) + '\n',
        'utf8',
      );

      let turnActive = true;
      let collectCalls = 0;
      const peekEvidence: AntigravitySubagentDispatchEvidence[] = [];
      const cards: Array<{ update: Record<string, unknown>; extra: CardFrame['extra'] }> = [];
      const alive = new Set<string>();
      let controller!: AntigravitySubagentController;
      const host: AntigravitySubagentControllerHost = {
        background: {
          register(key) {
            if (key) alive.add(key);
            return true;
          },
          revoke(key) {
            return alive.delete(key);
          },
          settle(opts) {
            return opts.key ? alive.delete(opts.key) : true;
          },
        },
        transcript: {
          turnEndSubagentDispatches: () => [],
          peekSubagentDispatches: () => peekEvidence,
          collectTurnEndRunningTaskIds: () => {
            collectCalls += 1;
            return [];
          },
          startWatching: () => {},
        },
        upsertTool(update, _isUpdate, extraContent) {
          cards.push({ update, extra: extraContent });
          const rawInput = typeof update.rawInput === 'object' && update.rawInput !== null
            ? (update.rawInput as Record<string, unknown>)
            : undefined;
          const title = typeof update.title === 'string' ? update.title : '';
          controller.dispatch(
            update,
            rawInput,
            acpToolStatus(update.status),
            title,
            extraContent?.receipt === false,
          );
        },
        canWatch: () => false,
        isDisposed: () => false,
        isTurnActive: () => turnActive,
        acpArgs: () => ['acp', '--gemini-dir', join(tempHome, '.gemini'), '--app-data-dir', 'antigravity-cli'],
        env: () => ({ HOME: tempHome, USERPROFILE: tempHome }),
        getTurnId: () => 1,
        pollMs: 10,
        bindTimeoutMs: 30,
      };
      controller = new AntigravitySubagentController(() => host);
      controllers.push(controller);

      controller.dispatch({ toolCallId: 'task-active-1', status: 'completed' }, brief(1), 'in_progress', 'Auditor 1');
      expect(controller.hasBindingPending).toBe(true);

      // 回合仍在跑：推进超过 bindTimeoutMs (30ms) 的 100ms 也不得提前 detached 或扫 turnEnd 游标
      vi.advanceTimersByTime(100);
      expect(controller.hasBindingPending).toBe(true);
      expect(collectCalls).toBe(0);
      expect([...alive]).toEqual(['call:task-active-1']);

      // 活跃回合内 transcript_full.jsonl 落盘 conversationId → 下个 pollMs 立即绑定并流式推 progress
      peekEvidence.push({ resultStepIndex: 77, rawInput: brief(1), childIds: [child] });
      vi.advanceTimersByTime(15);
      expect(controller.hasBindingPending).toBe(false);
      expect([...alive]).toEqual([child]);

      // `thinking` 单步受 SubagentStream 300ms 尾沿节流窗口控制
      vi.advanceTimersByTime(350);
      const progressCard = cards.filter((c) => c.update.toolCallId === 'task-active-1' && c.extra?.progress?.transcript).at(-1);
      expect(progressCard).toMatchObject({
        update: { toolCallId: 'task-active-1', status: 'in_progress' },
        extra: {
          subagent: { transcriptIds: [child], sessionFile: txFile },
          progress: { transcript: [{ kind: 'think', text: 'inspecting active turn subagent' }] },
        },
      });

      // 未等到证据的第二个空回执：回合内不超时，回合结束才开始倒数 bindTimeoutMs 并在到点后 detached
      controller.dispatch({ toolCallId: 'task-active-2', status: 'completed' }, brief(2), 'in_progress', 'Auditor 2');
      vi.advanceTimersByTime(60);
      expect(controller.isBindingPending('task-active-2')).toBe(true);

      turnActive = false;
      controller.onTurnFinished(false);
      vi.advanceTimersByTime(35);
      expect(controller.isBindingPending('task-active-2')).toBe(false);
      expect(collectCalls).toBeGreaterThan(0);
      expect(cards.filter((c) => c.update.toolCallId === 'task-active-2').at(-1)).toMatchObject({
        update: { toolCallId: 'task-active-2', status: 'completed' },
        extra: { background: false, receipt: true, bgTracking: 'detached' },
      });
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('同任务书多波次派发（含 monitor 守护成员）即使 peek 仍包含历史证据也绝不劫持已结算旧子会话', () => {
    vi.useFakeTimers();
    const peekEvidence: AntigravitySubagentDispatchEvidence[] = [];
    const alive = new Set<string>();
    const cards: CardFrame[] = [];
    let controller!: AntigravitySubagentController;
    const host: AntigravitySubagentControllerHost = {
      background: {
        register(key) {
          if (key) alive.add(key);
          return true;
        },
        revoke(key) {
          return alive.delete(key);
        },
        settle(opts) {
          return opts.key ? alive.delete(opts.key) : true;
        },
      },
      transcript: {
        turnEndSubagentDispatches: () => peekEvidence,
        peekSubagentDispatches: () => peekEvidence,
        collectTurnEndRunningTaskIds: () => [],
        startWatching: () => {},
      },
      upsertTool(update, isUpdate, extraContent, forcedStatus, turnId) {
        cards.push({ update, isUpdate, extra: extraContent, forcedStatus, turnId });
        const rawInput = isRecord(update.rawInput) ? update.rawInput : undefined;
        const title = typeof update.title === 'string' ? update.title : '';
        controller.dispatch(update, rawInput, forcedStatus ?? acpToolStatus(update.status), title, extraContent?.receipt === false);
      },
      canWatch: () => false,
      isDisposed: () => false,
      isTurnActive: () => true,
      getTurnId: () => 1,
      pollMs: 10,
      bindTimeoutMs: 30,
    };
    controller = new AntigravitySubagentController(() => host);
    controllers.push(controller);

    const w1 = childId(51);
    const w2 = childId(52);
    const m1 = childId(53);
    const m2 = childId(54);

    // Wave 1 绑定并完成结算
    peekEvidence.push({ resultStepIndex: 10, rawInput: brief(1), childIds: [w1] });
    controller.dispatch({ toolCallId: 'wave-1', status: 'completed' }, brief(1), 'in_progress', 'Auditor 1');
    expect(controller.hasChild(w1)).toBe(true);
    expect(controller.complete({ childId: w1, text: 'wave-1 done' }, { expectContinuation: false })).toBe(true);
    expect(controller.hasChild(w1)).toBe(false);

    // Wave 2 同任务书派发时，peek 仍累积保留 step 10 (w1)：绝不能把 wave-2 绑到已死 w1
    controller.dispatch({ toolCallId: 'wave-2', status: 'completed' }, brief(1), 'in_progress', 'Auditor 1');
    expect(controller.isBindingPending('wave-2')).toBe(true);
    expect([...alive]).toEqual(['call:wave-2']);

    // Wave 2 真证据 step 20 (w2) 到来后正常绑定
    peekEvidence.push({ resultStepIndex: 20, rawInput: brief(1), childIds: [w2] });
    vi.advanceTimersByTime(15);
    expect(controller.isBindingPending('wave-2')).toBe(false);
    expect(controller.hasChild(w2)).toBe(true);
    expect([...alive]).toEqual([w2]);

    // 守护成员 monitor 同样防止重绑已消费的旧 mon1
    const monInput = { toolName: 'swarm', action: 'add', agent_type: 'monitor', name: 'monitor-1', brief: 'watch' };
    peekEvidence.push({ resultStepIndex: 30, rawInput: monInput, childIds: [m1] });
    controller.dispatch({ toolCallId: 'mon-1', name: 'swarm', status: 'completed' }, monInput, 'completed', 'monitor-1');
    controller.dispatch({ toolCallId: 'mon-2', name: 'swarm', status: 'completed' }, monInput, 'completed', 'monitor-1');
    expect(controller.hasUnboundTranscriptBinding).toBe(true);

    peekEvidence.push({ resultStepIndex: 35, rawInput: monInput, childIds: [m2] });
    vi.advanceTimersByTime(15);
    expect(controller.hasUnboundTranscriptBinding).toBe(false);
    expect(cards.filter((c) => c.update.toolCallId === 'mon-2').at(-1)).toMatchObject({
      extra: { subagent: { transcriptIds: [m2] } },
    });
  });

  it('空闲重绑不读取 EOF peek；活跃回合清除过期 deadline；实测缺失时不把配置型号伪造成 engine', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const tempHome = mkdtempSync(join(tmpdir(), 'agy-ctrl-audit-'));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    vi.useFakeTimers();

    try {
      const c1 = childId(61);
      const logsDir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', c1, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, 'transcript_full.jsonl'),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'no model field' }) + '\n',
        'utf8',
      );

      let turnActive = false;
      const peekEvidence: AntigravitySubagentDispatchEvidence[] = [
        { resultStepIndex: 88, rawInput: brief(1), childIds: [c1] },
      ];
      const h = createHost({
        env: { HOME: tempHome, USERPROFILE: tempHome },
      });
      h.host.isTurnActive = () => turnActive;
      h.host.acpArgs = () => ['acp', '--gemini-dir', join(tempHome, '.gemini'), '--app-data-dir', 'antigravity-cli'];
      h.host.transcript.peekSubagentDispatches = () => peekEvidence;

      // P1-1 / P2-2: turnActive=false 时 tryBindDuringTurn 与 scheduleBinding 只认 turnEndEvidence，不读 peekEvidence
      h.controller.dispatch({ toolCallId: 'idle-call', status: 'completed' }, brief(1), 'in_progress', 'Idle');
      expect(h.controller.isBindingPending('idle-call')).toBe(true);
      h.controller.onTurnFinished(false);

      // P1-4: 临近 Turn 1 timeout (20ms/30ms) 时切入活跃 Turn 2：清除旧 deadline，延后至 Turn 2 结束再完整计时
      vi.advanceTimersByTime(20);
      expect(h.controller.isBindingPending('idle-call')).toBe(true);
      peekEvidence.length = 0;
      turnActive = true;
      h.controller.dispatch({ toolCallId: 't2-call', status: 'completed' }, brief(2), 'in_progress', 'T2');
      vi.advanceTimersByTime(100);
      expect(h.controller.isBindingPending('idle-call')).toBe(true);
      expect(h.controller.isBindingPending('t2-call')).toBe(true);

      turnActive = false;
      h.controller.onTurnFinished(false);
      vi.advanceTimersByTime(20);
      expect(h.controller.isBindingPending('idle-call')).toBe(true);
      vi.advanceTimersByTime(15);
      expect(h.controller.isBindingPending('idle-call')).toBe(false);
      expect(h.controller.isBindingPending('t2-call')).toBe(false);

      // P1-3: rawInput 带 configured Model 但转录无实测 model 时，cardKernel 不伪造 modelSource: 'engine'
      h.controller.dispatch(
        {
          toolCallId: 'cfg-model-call',
          status: 'completed',
          rawOutput: [{ conversationId: c1 }],
        },
        { ...brief(9), Model: 'gemini-4-neon' },
        'in_progress',
        'Configured',
      );
      vi.advanceTimersByTime(350);
      expect(h.controller.observedSubagentMeta('cfg-model-call')?.modelSource).not.toBe('engine');
      expect(h.cards.filter((c) => c.update.toolCallId === 'cfg-model-call').at(-1)?.extra?.subagent).toMatchObject({
        model: 'gemini-4-neon',
        modelSource: 'configured',
      });
      h.controller.complete({ childId: c1, text: 'done' }, { expectContinuation: false });
      expect(h.controller.observedSubagentMeta('cfg-model-call')?.modelSource).not.toBe('engine');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('reconcileTurnEnd=false 纯绑定保留本轮 Swarm 派发标记，避免外层终结对账时误判全员挂起并早退', () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'agy-ctrl-reconcile-flag-'));
    try {
      const sessId = '61000000-0000-4000-8000-000000000000';
      const workerId = childId(71);
      const swarmDir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', sessId, '.system_generated', 'swarm');
      mkdirSync(swarmDir, { recursive: true });
      writeFileSync(join(swarmDir, 'swarm.json'), JSON.stringify({ version: 1, backend: 'local', swarm_id: sessId }));
      writeFileSync(
        join(swarmDir, 'members.json'),
        JSON.stringify({
          title: 'Swarm',
          members: {
            coordinator: { conversation_id: sessId, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 1 },
            'worker-a': { conversation_id: workerId, role: 'worker', wake_mode: 'working', state: 'waiting', last_read_seq: 1 },
          },
        }),
      );
      writeFileSync(
        join(swarmDir, 'board.jsonl'),
        JSON.stringify({ seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-a run' }) + '\n',
      );

      const h = createHost({ sessionId: sessId, env: { HOME: tempHome, USERPROFILE: tempHome } });
      h.host.acpArgs = () => ['acp', '--gemini-dir', join(tempHome, '.gemini'), '--app-data-dir', 'antigravity-cli'];

      const workerInput = { action: 'add', name: 'worker-a', brief: 'run' };
      h.controller.dispatch(
        {
          toolCallId: 'sw-add-1',
          name: 'swarm',
          status: 'completed',
          rawInput: workerInput,
          rawOutput: { conversationId: workerId },
        },
        workerInput,
        'completed',
        'worker-a',
      );
      expect(h.controller.hasChild(workerId)).toBe(true);

      // 内层 window-steps 只跑 reconcileTurnEnd=false，不得提前 resetTurnFlags() 清掉 swarmDispatchedTurn
      h.controller.bindFromTranscript({ reconcileTurnEnd: false });
      expect(h.controller.hasChild(workerId)).toBe(true);
      expect(h.aliveKeys()).toEqual([workerId]);

      // 外层唯一一次回合末绑定仍能看到 swarmDispatchedTurn=true，不把尚在 waiting 的新 worker 当全员挂起收掉
      h.controller.bindFromTranscript();
      expect(h.controller.hasChild(workerId)).toBe(true);
      expect(h.aliveKeys()).toEqual([workerId]);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('短回合无新派发时 via onTurnStarted/scheduleBinding 仍清零陈旧 deadline；缺省 peekSubagentDispatches 仍挂定时器重试；isFailureHandled 按失败指纹去重', () => {
    vi.useFakeTimers();
    let turnActive = false;
    const alive = new Set<string>();
    const cards: CardFrame[] = [];
    let controller!: AntigravitySubagentController;
    const host: AntigravitySubagentControllerHost = {
      background: {
        register: (key) => {
          if (key) alive.add(key);
          return true;
        },
        revoke: (key) => alive.delete(key),
        settle: (opts) => (opts.key ? alive.delete(opts.key) : true),
      },
      transcript: {
        turnEndSubagentDispatches: () => [],
        // 故意省略 peekSubagentDispatches 验证 P2-1
        collectTurnEndRunningTaskIds: () => [],
        startWatching: () => {},
      },
      upsertTool: (update, isUpdate, extraContent, forcedStatus, turnId) => {
        cards.push({ update, isUpdate, extra: extraContent, forcedStatus, turnId });
      },
      canWatch: () => false,
      isDisposed: () => false,
      isTurnActive: () => turnActive,
      pollMs: 10,
      bindTimeoutMs: 30,
    };
    controller = new AntigravitySubagentController(() => host);
    controllers.push(controller);

    // P2-1: 活跃回合内缺 peekSubagentDispatches 时，tryBindDuringTurn 不跳过 scheduleBinding
    turnActive = true;
    controller.dispatch({ toolCallId: 'no-peek-call', status: 'completed' }, brief(1), 'in_progress', 'NoPeek');
    expect(controller.isBindingPending('no-peek-call')).toBe(true);
    vi.advanceTimersByTime(60);
    expect(controller.isBindingPending('no-peek-call')).toBe(true);

    // Turn 1 结束设定 30ms deadline 并挂起 timer；在 20ms 时进入无任何 dispatch 的短 Turn 2
    turnActive = false;
    controller.onTurnFinished(false);
    vi.advanceTimersByTime(20);
    expect(controller.isBindingPending('no-peek-call')).toBe(true);

    turnActive = true;
    controller.onTurnStarted();
    controller.scheduleBinding();
    vi.advanceTimersByTime(40);
    expect(controller.isBindingPending('no-peek-call')).toBe(true);

    // Turn 2 未新派发直接结束：获得完整的 30ms 倒计时后才 detach
    turnActive = false;
    controller.onTurnFinished(false);
    vi.advanceTimersByTime(20);
    expect(controller.isBindingPending('no-peek-call')).toBe(true);
    vi.advanceTimersByTime(15);
    expect(controller.isBindingPending('no-peek-call')).toBe(false);

    // P0-1: failWorker 与 isFailureHandled 对称去重
    const failA = { childId: childId(88), workerName: 'coder', detail: 'worker crashed' };
    const failB = { childId: childId(88), workerName: 'coder', detail: 'other error' };
    expect(controller.isFailureHandled(failA)).toBe(false);
    controller.failWorker(failA);
    expect(controller.isFailureHandled(failA)).toBe(true);
    expect(controller.isFailureHandled(failB)).toBe(false);
  });

  it('普通 invoke_subagent 走空回执占位→迟到绑定→完成全链路只维护唯一 subagent:<callId> 台账项（零重复/零伪 canceled）', () => {
    const c1 = childId(91);
    const intents: CanonicalFrame[] = [];
    const h = createHost();
    h.host.emitIntent = (frame) => intents.push(frame);

    // 1) 空 completed 回执 → 以 subagent:call-plain 写入台账
    h.controller.dispatch({ toolCallId: 'call-plain', status: 'completed' }, brief(1), 'in_progress', 'Final Auditor');
    expect(intents.filter((f) => f.kind === 'background.task.upsert')).toHaveLength(1);
    expect(intents.filter((f) => f.kind === 'background.task.settled')).toHaveLength(0);

    // 2) 转录迟到绑定真实 childId → 复用同一 subagent:call-plain，绝不发 canceled 伪终态
    h.evidence.push({ resultStepIndex: 11, rawInput: brief(1), childIds: [c1] });
    h.controller.bindFromTranscript();
    expect(intents.filter((f) => f.kind === 'background.task.settled')).toHaveLength(0);
    const upserts = intents.filter((f) => f.kind === 'background.task.upsert');
    expect(upserts.every((f) => f.task.id === 'subagent:call-plain' && f.task.link?.toolCallId === 'call-plain')).toBe(true);

    // 3) 子代理完成 → 唯一一次 settled(completed)
    expect(h.controller.complete({ childId: c1, text: 'approved' })).toBe(true);
    const settles = intents.filter((f) => f.kind === 'background.task.settled');
    expect(settles).toHaveLength(1);
    expect(settles[0]).toMatchObject({ taskId: 'subagent:call-plain', status: 'completed' });
  });

  it('跨回合 send_message 复醒普通子代理：重开原卡、保留模型与历史、增量尾随 Wave 2（不重放 Wave 1）并按波次账本键结算', () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'agy-ctrl-reactivate-'));
    vi.useFakeTimers();
    try {
      const c1 = childId(92);
      const childLogsDir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', c1, '.system_generated', 'logs');
      mkdirSync(childLogsDir, { recursive: true });
      const childTxFile = join(childLogsDir, 'transcript_full.jsonl');
      writeFileSync(
        childTxFile,
        [
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'WAVE1_STEP' },
        ].map((s) => JSON.stringify(s)).join('\n') + '\n',
        'utf8',
      );

      const intents: CanonicalFrame[] = [];
      const h = createHost({ env: { HOME: tempHome, USERPROFILE: tempHome } });
      h.host.emitIntent = (frame) => intents.push(frame);
      h.host.acpArgs = () => ['acp', '--gemini-dir', join(tempHome, '.gemini'), '--app-data-dir', 'antigravity-cli'];
      h.setWatchable(true);

      // Turn 1: 派发并结清 Wave 1
      h.setTurnId(1);
      h.controller.dispatch(
        { toolCallId: 'call-r1', status: 'completed', rawOutput: [{ conversationId: c1 }] },
        brief(1),
        'in_progress',
        'Final Auditor',
      );
      expect(h.aliveKeys()).toEqual([c1]);
      const wave1Msg = tagSubagentMessageTimestamp(
        { childId: c1, text: 'ROUND_4_REJECT' },
        `[Message] timestamp=2026-11-27T01:40:00Z sender=${c1} content=ROUND_4_REJECT`,
      )!;
      expect(h.controller.complete(wave1Msg, { expectContinuation: false })).toBe(true);
      expect(h.aliveKeys()).toEqual([]);
      expect(h.controller.isCompletionHandled(c1)).toBe(true);
      expect(h.controller.isCompletionHandled(c1, wave1Msg)).toBe(true);
      // 同一通知二次投递幂等拒绝
      expect(h.controller.complete(wave1Msg, { expectContinuation: false })).toBe(false);

      // Turn 2: 进行中/失败/软错误/未知收件人 send_message 均不得复醒
      h.setTurnId(2);
      h.controller.onTurnStarted();
      h.controller.dispatch(
        { toolCallId: 'send-prog', kind: 'other', title: 'Run send_message', status: 'in_progress' },
        { Recipient: c1, Message: 'recheck' },
        'in_progress',
        'Run send_message',
      );
      h.controller.dispatch(
        { toolCallId: 'send-fail', kind: 'other', title: 'Run send_message', status: 'failed' },
        { Recipient: c1, Message: 'recheck' },
        'failed',
        'Run send_message',
      );
      h.controller.dispatch(
        {
          toolCallId: 'send-soft-err',
          kind: 'other',
          title: 'Run send_message',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Error: Recipient not found' } }],
        },
        { Recipient: c1, Message: 'recheck' },
        'completed',
        'Run send_message',
      );
      h.controller.dispatch(
        { toolCallId: 'send-unknown', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: childId(99), Message: 'who' },
        'completed',
        'Run send_message',
      );
      expect(h.aliveKeys()).toEqual([]);
      expect(h.controller.hasChild(c1)).toBe(false);

      // Turn 2: 成功的 send_message 复醒 Wave 2
      const cardsBeforeReopen = h.cards.length;
      h.controller.dispatch(
        {
          toolCallId: 'send-ok',
          kind: 'other',
          title: 'Run send_message',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: `Message sent to "${c1}".` } }],
        },
        { Recipient: c1, Message: 'please re-audit round 5' },
        'completed',
        'Run send_message',
      );

      expect(h.controller.hasChild(c1)).toBe(true);
      expect(h.controller.isCompletionHandled(c1)).toBe(false);
      expect(h.aliveKeys()).toEqual([`${c1}#wave:2`]);
      expect(h.watchStarts()).toBeGreaterThanOrEqual(1);
      // 仅发出一条重开卡帧（Wave 1 转录未被重放）
      const reopenCards = h.cards.slice(cardsBeforeReopen).filter((c) => c.update.toolCallId === 'call-r1');
      expect(reopenCards).toHaveLength(1);
      expect(reopenCards[0]).toMatchObject({
        turnId: 1,
        forcedStatus: 'in_progress',
        update: { status: 'in_progress' },
        extra: {
          background: true,
          receipt: false,
          bgTracking: 'live',
          subagent: { model: 'gemini-4-hydrogen', modelSource: 'engine', transcriptIds: [c1] },
        },
      });
      expect(reopenCards[0]?.extra?.progress).toBeUndefined();
      expect(intents.some((f) => f.kind === 'background.task.upsert' && f.task.id === 'subagent:call-r1#wave:2' && f.task.link?.toolCallId === 'call-r1')).toBe(true);

      // 相同 send_message toolCallId 重复到达不再重复复醒
      h.controller.dispatch(
        { toolCallId: 'send-ok', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: c1, Message: 'please re-audit round 5' },
        'completed',
        'Run send_message',
      );
      expect(h.aliveKeys()).toEqual([`${c1}#wave:2`]);

      // Wave 2 子会话追加新步骤：仅增量推送 Wave 2 条目，不重放 Wave 1
      const beforeWave2Poll = h.cards.length;
      appendFileSync(
        childTxFile,
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-hydrogen',
          thinking: 'WAVE2_THINK',
          content: 'WAVE2_STEP',
        }) + '\n',
        'utf8',
      );
      vi.advanceTimersByTime(25);
      const wave2ProgressCards = h.cards.slice(beforeWave2Poll).filter((c) => c.update.toolCallId === 'call-r1');
      expect(wave2ProgressCards.length).toBeGreaterThanOrEqual(1);
      const progressTexts = wave2ProgressCards.flatMap((c) => (c.extra?.progress?.transcript ?? []).map((t) => t.text ?? ''));
      expect(progressTexts.some((t) => t.includes('WAVE2_STEP'))).toBe(true);
      expect(progressTexts.some((t) => t.includes('WAVE1_STEP'))).toBe(false);

      // Wave 2 完成：ACP/转录同波次幂等去重 + 结算 wave 2 账本键与台账
      const wave2Msg = tagSubagentMessageTimestamp(
        { childId: c1, text: 'ROUND_5_APPROVE' },
        `[Message] timestamp=2026-11-27T01:45:00Z sender=${c1} content=ROUND_5_APPROVE`,
      )!;
      expect(h.controller.complete(wave2Msg, { expectContinuation: true })).toBe(true);
      expect(h.controller.complete(wave2Msg, { expectContinuation: true })).toBe(false);
      expect(h.aliveKeys()).toEqual([]);
      expect(h.settleCalls.at(-1)?.key).toBe(`${c1}#wave:2`);
      expect(intents.some((f) => f.kind === 'background.task.settled' && f.taskId === 'subagent:call-r1#wave:2' && f.status === 'completed')).toBe(true);
      const finalCard = h.cards.filter((c) => c.update.toolCallId === 'call-r1').at(-1);
      expect(finalCard).toMatchObject({
        turnId: 1,
        update: { status: 'completed' },
        extra: { background: false, receipt: false, text: 'ROUND_5_APPROVE' },
      });
      const finalTranscript = (finalCard?.extra?.progress?.transcript ?? []).map((t) => t.text ?? '').join('\n');
      expect(finalTranscript).toContain('WAVE1_STEP');
      expect(finalTranscript).toContain('WAVE2_STEP');
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('复醒波次遭遇 failWorker / interrupt / failAll 时均按波次键净撤销并结清原卡与台账（无泄漏）', () => {
    const intents: CanonicalFrame[] = [];
    const h = createHost();
    h.host.emitIntent = (frame) => intents.push(frame);

    const cFail = childId(93);
    const cInt = childId(94);
    const cAll = childId(95);

    for (const [idx, cid, callId] of [
      [1, cFail, 'call-w2-fail'],
      [2, cInt, 'call-w2-int'],
      [3, cAll, 'call-w2-all'],
    ] as const) {
      h.controller.dispatch({ toolCallId: callId, status: 'completed', rawOutput: [{ conversationId: cid }] }, brief(idx), 'in_progress', `A${idx}`);
      expect(h.controller.complete({ childId: cid, text: 'w1-ok' }, { expectContinuation: false })).toBe(true);
      h.controller.dispatch(
        { toolCallId: `send-${callId}`, kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: cid, Message: 'wave2' },
        'completed',
        'Run send_message',
      );
    }
    expect(h.aliveKeys().sort()).toEqual([`${cAll}#wave:2`, `${cFail}#wave:2`, `${cInt}#wave:2`].sort());

    // 1) failWorker 结清 cFail#wave:2 与 subagent:call-w2-fail#wave:2
    const fw = h.controller.failWorker({ childId: cFail, workerName: 'A1', detail: 'worker crashed in wave 2' });
    expect(fw).toMatchObject({ accepted: true, owned: true });
    expect(h.aliveKeys()).not.toContain(`${cFail}#wave:2`);
    expect(intents.some((f) => f.kind === 'background.task.settled' && f.taskId === 'subagent:call-w2-fail#wave:2' && f.status === 'failed')).toBe(true);
    expect(h.cards.filter((c) => c.update.toolCallId === 'call-w2-fail').at(-1)).toMatchObject({
      update: { status: 'failed' },
      extra: { background: false, text: 'worker crashed in wave 2' },
    });

    // 2) interrupt 撤销剩余 wave 2 账本键并按 canceled 收卡
    h.controller.interrupt();
    expect(h.aliveKeys()).toEqual([]);
    expect(intents.some((f) => f.kind === 'background.task.settled' && f.taskId === 'subagent:call-w2-int#wave:2' && f.status === 'canceled')).toBe(true);
    expect(h.cards.filter((c) => c.update.toolCallId === 'call-w2-int').at(-1)?.update.status).toBe('canceled');

    // 3) interrupt 后再复醒 Wave 3 并触发 failAll → 彻底结清且之后 send_message 不得复活
    h.controller.dispatch(
      { toolCallId: 'send-w3-all', kind: 'other', title: 'Run send_message', status: 'completed' },
      { Recipient: cAll, Message: 'wave3' },
      'completed',
      'Run send_message',
    );
    expect(h.aliveKeys()).toEqual([`${cAll}#wave:3`]);
    h.controller.failAll('quota exhausted');
    expect(h.aliveKeys()).toEqual([]);
    expect(intents.some((f) => f.kind === 'background.task.settled' && f.taskId === 'subagent:call-w2-all#wave:3' && f.status === 'failed')).toBe(true);
    h.controller.dispatch(
      { toolCallId: 'send-w4-after-failall', kind: 'other', title: 'Run send_message', status: 'completed' },
      { Recipient: cAll, Message: 'should not resurrect' },
      'completed',
      'Run send_message',
    );
    expect(h.aliveKeys()).toEqual([]);
    expect(h.controller.hasChild(cAll)).toBe(false);
  });

  it('跨回合保持 reopenedCalls 不被 onTurnStarted 清空，且 hydrateFromMessages 支持重启后 Wave 2 原卡续跑（含 Wave 1 报告保留）', () => {
    vi.useFakeTimers();
    const tmp = mkdtempSync(join(tmpdir(), 'agy-hydrate-'));
    try {
      const parentId = '99990000-0000-4000-8000-000000000001';
      const cid = childId(88);
      const logsDir = join(tmp, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const file = join(logsDir, 'transcript_full.jsonl');
      writeFileSync(
        file,
        [
          {
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=Wave 1 brief\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: 'Wave 1 full report' } }],
          },
          {
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            content: `Message sent to "${parentId}".`,
          },
          {
            step_index: 3,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=Wave 2 followup\n</SYSTEM_MESSAGE>`,
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
        'utf8',
      );

      // 模拟重启后新建 controller 并从持久化 Wave 1 消息恢复
      const h = createHost({ sessionId: parentId, env: { HOME: tmp } });
      h.controller.hydrateFromMessages([
        {
          kind: 'tool_call',
          id: 'msg-sub-88',
          turnId: 1,
          toolCallId: 'call-hydrated-88',
          toolName: 'invoke_subagent',
          toolKind: 'task',
          title: 'Researcher',
          status: 'completed',
          createdAt: 1,
          content: {
            text: 'Wave 1 full report',
            taskPrompt: 'Wave 1 brief',
            subagent: { transcriptIds: [cid], model: 'gemini-4-neon', modelSource: 'engine' },
            progress: {
              transcript: [
                { seq: 1, kind: 'tool_call', toolCallId: 'tx_step_2', toolName: 'send_message', text: parentId, ok: true, ts: 1 },
                { seq: 2, kind: 'text', text: 'Wave 1 full report', ts: 2 },
              ],
            },
          },
        },
      ]);

      h.setTurnId(2);
      h.controller.dispatch(
        { toolCallId: 'send-after-hydrate', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: cid, Message: 'Wave 2 followup' },
        'completed',
        'Run send_message',
      );
      expect(h.controller.isReopenedCall('call-hydrated-88')).toBe(true);
      const reopenFrame = h.cards.find((c) => c.update.toolCallId === 'call-hydrated-88' && c.extra?.subagent?.wave === 2);
      expect(reopenFrame).toBeDefined();
      expect(reopenFrame?.extra?.text).toBeUndefined();
      expect(h.controller.cardKernel.getCard('call-hydrated-88')?.wave).toBe(2);

      // 开启第 3 回合：Wave 2 仍在运行，reopenedCalls 不得被清除
      h.setTurnId(3);
      h.controller.onTurnStarted();
      expect(h.controller.isReopenedCall('call-hydrated-88')).toBe(true);

      // 尾随推进：只发 Wave 2 新增的 user 条目（不重复 Wave 1 已落地 seq <= 2）
      vi.advanceTimersByTime(50);
      const wave2Frames = h.cards.filter(
        (c) =>
          c.update.toolCallId === 'call-hydrated-88' &&
          c.extra?.progress?.transcript?.some((e) => e.kind === 'user' && e.text === 'Wave 2 followup'),
      );
      expect(wave2Frames.length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('dispatch → complete 从子会话 transcript_full.jsonl 聚合三维 stats 写入终态卡 subagent.stats 与 observedSubagentMeta', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-stats-'));
    try {
      const cid = childId(95);
      const logsDir = join(tmp, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, 'transcript_full.jsonl'),
        [
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-11-27T10:00:00.000Z',
            model: 'gemini-4-neon',
            input_tokens: 300,
            cache_read_tokens: 100,
            output_tokens: 50,
            tool_calls: [{ name: 'read_file', args: { Path: '/repo/x.ts' } }],
          },
          {
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-11-27T10:00:08.000Z',
            model: 'gemini-4-neon',
            input_tokens: 100,
            output_tokens: 25,
            tool_calls: [],
            content: 'done',
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
        'utf8',
      );

      const h = createHost({ env: { HOME: tmp, USERPROFILE: tmp } });
      h.host.acpArgs = () => ['acp', '--gemini-dir', join(tmp, '.gemini'), '--app-data-dir', 'antigravity-cli'];
      h.setTurnId(1);
      h.controller.dispatch(
        { toolCallId: 'call-stats-95', status: 'completed', rawOutput: [{ conversationId: cid }] },
        brief(95),
        'in_progress',
        'Stats Auditor',
      );
      expect(h.controller.complete({ childId: cid, text: 'audit ok' })).toBe(true);
      const settled = h.cards.filter((c) => c.update.toolCallId === 'call-stats-95' && c.update.status === 'completed').at(-1);
      expect(settled?.extra?.subagent?.stats).toEqual({
        totalTokens: 575,
        totalDurationMs: 8_000,
        totalToolUseCount: 1,
      });
      expect(h.controller.observedSubagentMeta('call-stats-95')?.stats).toEqual({
        totalTokens: 575,
        totalDurationMs: 8_000,
        totalToolUseCount: 1,
      });

      // 重启水合恢复后再次复醒 Wave 2 且遇 interrupt 时仍保住 Wave 1 回退 stats
      const hydrated = createHost({ sessionId: '99990000-0000-4000-8000-000000000095' });
      hydrated.controller.hydrateFromMessages([
        {
          kind: 'tool_call',
          id: 'msg-sub-h95',
          turnId: 1,
          toolCallId: 'call-hydrated-95',
          toolName: 'invoke_subagent',
          toolKind: 'task',
          title: 'Stats Hydrated',
          status: 'completed',
          createdAt: 1,
          content: {
            text: 'Wave 1 done',
            subagent: {
              transcriptIds: [cid],
              model: 'gemini-4-neon',
              modelSource: 'engine',
              stats: { totalTokens: 575, totalDurationMs: 8_000, totalToolUseCount: 1 },
            },
          },
        },
      ]);
      expect(hydrated.controller.observedSubagentMeta('call-hydrated-95')?.stats).toEqual({
        totalTokens: 575,
        totalDurationMs: 8_000,
        totalToolUseCount: 1,
      });
      hydrated.setTurnId(2);
      hydrated.controller.dispatch(
        { toolCallId: 'send-w2-95', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: cid, Message: 'Wave 2 followup' },
        'completed',
        'Run send_message',
      );
      hydrated.controller.interrupt();
      const canceledW2 = hydrated.cards.filter((c) => c.update.toolCallId === 'call-hydrated-95').at(-1);
      expect(canceledW2?.extra?.subagent?.stats).toEqual({
        totalTokens: 575,
        totalDurationMs: 8_000,
        totalToolUseCount: 1,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('多成员批量中间态（!result.done 与 recordCallChildren）延续 callMeta.stats，interrupt 时不丢失', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-batch-stats-'));
    try {
      const c0 = childId(96);
      const c1 = childId(97);
      const c2 = childId(98);
      // 隔离到空 tmp HOME 且故意不写本地转录：迫使 !result.done 与 recordCallChildren 都必须靠 callMeta.stats 接力，否则 interrupt 必丢 stats
      const h = createHost({
        sessionId: '99990000-0000-4000-8000-000000000096',
        env: { HOME: tmp, USERPROFILE: tmp },
      });
      h.controller.hydrateFromMessages([
        {
          kind: 'tool_call',
          id: 'msg-batch-mid-96',
          turnId: 1,
          toolCallId: 'call-batch-mid-96',
          toolName: 'invoke_subagent',
          toolKind: 'task',
          title: 'Batch Mid Stats',
          status: 'completed',
          createdAt: 1,
          content: {
            text: 'Wave 1 done',
            subagent: {
              transcriptIds: [c0, c1],
              model: 'gemini-4-neon',
              modelSource: 'engine',
              stats: { totalTokens: 575, totalDurationMs: 8_000, totalToolUseCount: 1 },
            },
          },
        },
      ]);
      h.setTurnId(2);
      h.controller.dispatch(
        { toolCallId: 'send-batch-96-a', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: c0, Message: 'Wave 2 A' },
        'completed',
        'Run send_message',
      );
      h.controller.dispatch(
        { toolCallId: 'send-batch-96-b', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: c1, Message: 'Wave 2 B' },
        'completed',
        'Run send_message',
      );
      // 仅 c0 完成、c1 仍在跑 → result.done === false，必须经 ?? prevMeta?.stats 延续 callMeta.stats
      expect(h.controller.complete({ childId: c0, text: 'c0 partial ok' })).toBe(true);
      const midCard = h.cards.filter((c) => c.update.toolCallId === 'call-batch-mid-96').at(-1);
      expect(midCard?.update.status).toBe('in_progress');
      expect(midCard?.extra?.subagent?.stats).toEqual({
        totalTokens: 575,
        totalDurationMs: 8_000,
        totalToolUseCount: 1,
      });
      // 同卡再新增成员 c2 → 进入 kind:'task' 的 recordCallChildren，不得抹掉已存 callMeta.stats
      h.controller.dispatch(
        {
          toolCallId: 'call-batch-mid-96',
          kind: 'task',
          status: 'completed',
          rawOutput: [{ conversationId: c2 }],
        },
        brief(96),
        'in_progress',
        'Batch Mid Stats',
      );
      h.controller.interrupt();
      const canceled = h.cards.filter((c) => c.update.toolCallId === 'call-batch-mid-96').at(-1);
      expect(canceled?.extra?.subagent?.stats).toEqual({
        totalTokens: 575,
        totalDurationMs: 8_000,
        totalToolUseCount: 1,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Wave 2 无 created_at 结算保留 Wave 1 原时间戳、多成员并发续跑只占单张 Wave Rail、且 failAll 联动结算 cardKernel', () => {
    vi.useFakeTimers();
    const tmp = mkdtempSync(join(tmpdir(), 'agy-ctrl-audit-fixes-'));
    try {
      const c0 = childId(196);
      const c1 = childId(197);
      const w1TimeIso = '2026-11-27T08:00:00.000Z';
      const w1Ts = Date.parse(w1TimeIso);
      const w2NowIso = '2026-11-28T15:00:00.000Z';
      const w2Ts = Date.parse(w2NowIso);
      const makeLog = (id: string, step: Record<string, unknown>) => {
        const dir = join(tmp, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, 'transcript_full.jsonl');
        writeFileSync(file, JSON.stringify(step) + '\n', 'utf8');
        return file;
      };
      vi.setSystemTime(new Date(w1TimeIso));
      const f0 = makeLog(c0, {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon',
        content: 'c0-w1-step',
      });
      const f1 = makeLog(c1, {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon',
        content: 'c1-w1-step',
      });

      const h = createHost({ env: { HOME: tmp, USERPROFILE: tmp } });
      const intents: CanonicalFrame[] = [];
      h.host.emitIntent = (frame) => intents.push(frame);
      h.host.acpArgs = () => ['acp', '--gemini-dir', join(tmp, '.gemini'), '--app-data-dir', 'antigravity-cli'];
      h.setTurnId(1);
      h.controller.dispatch(
        { toolCallId: 'call-mm-196', status: 'completed', rawOutput: [{ conversationId: c0 }, { conversationId: c1 }] },
        brief(196),
        'in_progress',
        'Multi Audit',
      );
      expect(h.controller.complete({ childId: c0, text: 'c0 w1 done' })).toBe(true);
      expect(h.controller.complete({ childId: c1, text: 'c1 w1 done' })).toBe(true);

      // Wave 2 在显著更晚的墙钟时间触发：Wave 1/2 均刻意不写 created_at，先唤醒 c0、未完时并发唤醒 c1
      vi.setSystemTime(new Date(w2NowIso));
      h.setTurnId(2);
      h.controller.dispatch(
        { toolCallId: 'send-c0-w2', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: c0, Message: 'c0 wave2' },
        'completed',
        'Run send_message',
      );
      h.controller.dispatch(
        { toolCallId: 'send-c1-w2', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: c1, Message: 'c1 wave2' },
        'completed',
        'Run send_message',
      );

      // 未知 Recipient 不应污染 acpWakeupsInTurn；且并发续跑只开出一张 call 级 #wave:2 detail（不泄漏 #wave:3）
      h.controller.dispatch(
        { toolCallId: 'send-unknown-199', kind: 'other', title: 'Run send_message', status: 'completed' },
        { Recipient: childId(199), Message: 'nobody' },
        'completed',
        'Run send_message',
      );
      const taskUpserts = intents
        .filter((f): f is Extract<CanonicalFrame, { kind: 'background.task.upsert' }> => f.kind === 'background.task.upsert')
        .map((f) => f.task.id);
      expect(taskUpserts).toEqual(['subagent:call-mm-196', 'subagent:call-mm-196#wave:2']);

      appendFileSync(
        f0,
        [
          {
            step_index: 2,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content:
              '<SYSTEM_MESSAGE>\n[Message] sender=99990000-0000-4000-8000-000000000001 content=c0 wave2 prompt\n</SYSTEM_MESSAGE>',
          },
          { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon', content: 'c0-w2-step' },
        ]
          .map((s) => JSON.stringify(s))
          .join('\n') + '\n',
        'utf8',
      );
      appendFileSync(
        f1,
        [
          {
            step_index: 2,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content:
              '<SYSTEM_MESSAGE>\n[Message] sender=99990000-0000-4000-8000-000000000001 content=c1 wave2 prompt\n</SYSTEM_MESSAGE>',
          },
          { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon', content: 'c1-w2-step' },
        ]
          .map((s) => JSON.stringify(s))
          .join('\n') + '\n',
        'utf8',
      );
      vi.advanceTimersByTime(30);

      expect(h.controller.complete({ childId: c0, text: 'c0 w2 done' })).toBe(true);
      expect(
        intents.some((f) => f.kind === 'background.task.settled' && f.taskId === 'subagent:call-mm-196#wave:2'),
      ).toBe(false);
      expect(h.controller.complete({ childId: c1, text: 'c1 w2 done' })).toBe(true);
      expect(
        intents.some(
          (f) => f.kind === 'background.task.settled' && f.taskId === 'subagent:call-mm-196#wave:2' && f.status === 'completed',
        ),
      ).toBe(true);

      const finalCard = h.cards.filter((c) => c.update.toolCallId === 'call-mm-196' && c.update.status === 'completed').at(-1);
      const tx = finalCard?.extra?.progress?.transcript ?? [];
      expect(tx.find((e) => e.text === 'c0-w1-step')?.ts).toBe(w1Ts);
      expect(tx.find((e) => e.text === 'c1-w1-step')?.ts).toBe(w1Ts);
      expect(tx.find((e) => e.text === 'c0-w2-step')?.ts).toBeGreaterThanOrEqual(w2Ts);
      expect(tx.find((e) => e.text === 'c1-w2-step')?.ts).toBeGreaterThanOrEqual(w2Ts);

      // failAll 收口时，cardKernel 同步落为 failed 且无残留 activeCardIds
      h.controller.dispatch(
        { toolCallId: 'call-failall-198', status: 'completed', rawOutput: [{ conversationId: childId(198) }] },
        brief(198),
        'in_progress',
        'FailAll Auditor',
      );
      h.controller.failAll('quota exceeded');
      expect(h.controller.cardKernel.activeCardIds()).toEqual([]);
      expect(h.controller.cardKernel.getCard('call-failall-198')?.status).toBe('failed');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('水合缺 taskPrompt/agentType 仍保住 configured modelSource、toolPatch 升级 other+subagent 为 task 且 completeSettledWindowWakeup 清理旧去重键', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-hydrated-cfg-'));
    try {
      const cid = childId(195);
      const patched = buildAntigravityToolPatch({
        id: 'call-patch-other',
        update: { kind: 'other', status: 'completed' },
        isUpdate: true,
        rawInput: {},
        extraContent: {
          subagent: { transcriptIds: [cid], wave: 2, model: 'custom-w1-model', modelSource: 'configured' },
        },
      });
      expect(patched.kind).toBe('task');
      expect(patched.content?.subagent?.wave).toBe(2);
      expect(patched.content?.subagent?.modelSource).toBe('configured');

      const dir = join(tmp, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'transcript_full.jsonl');
      writeFileSync(
        file,
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'w1 no model field' }) + '\n',
        'utf8',
      );

      const h = createHost({ sessionId: '99990000-0000-4000-8000-000000000195', env: { HOME: tmp, USERPROFILE: tmp } });
      h.host.acpArgs = () => ['acp', '--gemini-dir', join(tmp, '.gemini'), '--app-data-dir', 'antigravity-cli'];
      h.controller.hydrateFromMessages([
        {
          kind: 'tool_call',
          id: 'msg-cfg-195',
          turnId: 1,
          toolCallId: 'call-cfg-195',
          toolName: 'invoke_subagent',
          toolKind: 'task',
          title: 'Configured Hydrated',
          status: 'completed',
          createdAt: 1,
          content: {
            text: 'same conclusion',
            progress: {
              transcript: [{ seq: 1, kind: 'text', text: 'w1 no model field', ts: 100 }],
            },
            subagent: {
              transcriptIds: [cid],
              model: 'custom-w1-model',
              modelSource: 'configured',
            },
          },
        },
      ]);

      expect(h.controller.observedSubagentMeta('call-cfg-195')?.modelSource).toBe('configured');
      expect(h.controller.cardKernel.getClosedMeta('call-cfg-195')?.modelSource).toBe('configured');

      // 前序先记入一次无时间戳完成键；后续同窗口 Wave 2 wakeupStepIndex=5 到来且结论文本相同，也必须结算为 Wave 2 且不篡改 configured
      h.controller.markCompletionHandled({ childId: cid, text: 'same conclusion' });
      appendFileSync(
        file,
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'w2 no model field' }) + '\n',
        'utf8',
      );
      expect(h.controller.completeSettledWindowWakeup({ childId: cid, text: 'same conclusion' }, undefined, 5)).toBe(true);
      expect(h.controller.observedSubagentMeta('call-cfg-195')?.modelSource).toBe('configured');
      expect(h.controller.observedSubagentMeta('call-cfg-195')?.wave).toBe(2);
      // 同一 wakeupStepIndex 重复投递保持幂等拦截
      expect(h.controller.completeSettledWindowWakeup({ childId: cid, text: 'same conclusion' }, undefined, 5)).toBe(false);

      // 带时间戳的重复完成即使携带更高 wakeupStepIndex 被拒收，也不得删掉已记入的 handledChildren / 无时间戳去重键
      const stampedDup = { childId: cid, text: 'same conclusion' };
      tagSubagentMessageTimestamp(stampedDup, '[Message] timestamp=2026-11-28T01:00:00Z content=same conclusion');
      h.controller.markCompletionHandled(stampedDup);
      h.controller.markCompletionHandled({ childId: cid, text: 'earlier timestampless' });
      expect(h.controller.completeSettledWindowWakeup(stampedDup, undefined, 9)).toBe(false);
      expect(h.controller.isCompletionHandled(cid)).toBe(true);
      expect(h.controller.isCompletionHandled(cid, { childId: cid, text: 'earlier timestampless' })).toBe(true);

      // failSettledWindowWakeup 也支持按 wakeupStepIndex 推进与幂等拒收
      expect(
        h.controller.failSettledWindowWakeup({ childId: cid, workerName: 'subagent', detail: 'err w3' }, 11),
      ).toMatchObject({ accepted: true, owned: true });
      expect(
        h.controller.failSettledWindowWakeup({ childId: cid, workerName: 'subagent', detail: 'err w3' }, 11),
      ).toMatchObject({ accepted: false });

      // 分批增量增员时 cardKernel.opened 携带 cumulative transcriptIds；多成员仅局部续跑单一成员时保留 Wave 1 聚合 stats
      const m0 = childId(191);
      const m1 = childId(192);
      const writeStep = (id: string, stepIndex: number, tokens: number, text: string) => {
        const dir = join(tmp, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'transcript_full.jsonl'),
          [
            { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'PENDING', created_at: '2026-11-27T08:00:00Z', model: 'gemini-4-neon', input_tokens: tokens, output_tokens: 10 },
            { step_index: stepIndex, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T08:00:02Z', model: 'gemini-4-neon', input_tokens: 0, output_tokens: 0, content: text },
          ].map((s) => JSON.stringify(s)).join('\n') + '\n',
          'utf8',
        );
      };
      writeStep(m0, 2, 100, 'm0-w1');
      writeStep(m1, 2, 200, 'm1-w1');

      h.controller.dispatch({ toolCallId: 'call-inc-191', status: 'completed', rawOutput: [{ conversationId: m0 }] }, brief(191), 'in_progress', 'Inc');
      h.controller.dispatch({ toolCallId: 'call-inc-191', status: 'completed', rawOutput: [{ conversationId: m0 }, { conversationId: m1 }] }, brief(191), 'in_progress', 'Inc');
      expect(h.controller.cardKernel.getCard('call-inc-191')?.transcriptIds).toEqual([m0, m1]);

      expect(h.controller.complete({ childId: m0, text: 'm0 ok' })).toBe(true);
      expect(h.controller.complete({ childId: m1, text: 'm1 ok' })).toBe(true);
      const w1Stats = h.controller.observedSubagentMeta('call-inc-191')?.stats;
      expect(w1Stats?.totalTokens).toBe(320);

      // 局部只唤醒 m0：不得用单成员 110 tokens 覆写 Wave 1 320 tokens 聚合统计
      h.controller.dispatch({ toolCallId: 'send-m0-partial', kind: 'other', title: 'Run send_message', status: 'completed' }, { Recipient: m0, Message: 'only m0' }, 'completed', 'Run send_message');
      // 局部续跑中途遭遇 interrupt() (settleAll) 时，也必须保留 Wave 1 320 tokens 聚合统计
      h.controller.interrupt();
      expect(h.controller.observedSubagentMeta('call-inc-191')?.stats?.totalTokens).toBe(320);

      // 再度局部唤醒 m0 并完成：同样保留 320 tokens 聚合统计
      h.controller.dispatch({ toolCallId: 'send-m0-partial-2', kind: 'other', title: 'Run send_message', status: 'completed' }, { Recipient: m0, Message: 'only m0 again' }, 'completed', 'Run send_message');
      expect(h.controller.complete({ childId: m0, text: 'm0 w2 ok' })).toBe(true);
      expect(h.controller.observedSubagentMeta('call-inc-191')?.stats?.totalTokens).toBe(320);

      // 局部活跃批次中，未激活兄弟 m1 仍可被转录补唤醒、完成或失败，不会被 isClaimed 误拦截
      h.controller.dispatch({ toolCallId: 'send-m0-partial-3', kind: 'other', title: 'Run send_message', status: 'completed' }, { Recipient: m0, Message: 'only m0 active' }, 'completed', 'Run send_message');
      expect(h.controller.hasChild(m0)).toBe(true);
      expect(h.controller.hasChild(m1)).toBe(false);
      // m1 通过转录窗口补唤醒并在同卡内结清，不会提前把 m0 卡结清
      expect(h.controller.reactivateFromTranscriptWindow(m1, 1)).toBe(true);
      expect(h.controller.hasChild(m1)).toBe(true);
      expect(h.controller.complete({ childId: m1, text: 'm1 concurrent ok' })).toBe(true);
      expect(h.cards.at(-1)?.update.status).toBe('in_progress');
      expect(h.controller.complete({ childId: m0, text: 'm0 concurrent ok' })).toBe(true);
      expect(h.cards.at(-1)?.update.status).toBe('completed');

      // 同回合 ACP send_message → ACP complete(无时间戳) / failWorker(带时间戳) 结清后，
      // 窗口扫描携带同波次 wakeupStepIndex+wakeupCount 重放时，绝不得虚增 Wave
      h.setTurnId(5);
      h.controller.onTurnStarted();
      const waveBeforeReplay = h.controller.observedSubagentMeta('call-inc-191')?.wave ?? 1;
      h.controller.dispatch({ toolCallId: 'send-m0-turn5', kind: 'other', title: 'Run send_message', status: 'completed' }, { Recipient: m0, Message: 'turn5 wake' }, 'completed', 'Run send_message');
      expect(h.controller.complete({ childId: m0, text: 'turn5 unstamped ok' })).toBe(true);
      const waveAfterAcpComplete = h.controller.observedSubagentMeta('call-inc-191')?.wave;
      expect(waveAfterAcpComplete).toBe(waveBeforeReplay + 1);
      // 回合末窗口重扫：wakeupStepIndex=30、wakeupCount=1（已由本回合 ACP 复醒认领），必须拒收
      expect(h.controller.completeSettledWindowWakeup({ childId: m0, text: 'turn5 unstamped ok' }, undefined, 30, 1)).toBe(false);
      expect(h.controller.observedSubagentMeta('call-inc-191')?.wave).toBe(waveAfterAcpComplete);

      // 带时间戳的 failWorker 结清后，即使携带更大 wakeupStepIndex+未传 wakeupCount 的 failSettledWindowWakeup 也必须被时间戳拦截
      const stampedFail = tagSubagentFailureTimestamp(
        { childId: m0, workerName: 'subagent', detail: 'quota boom' },
        '[Message] timestamp=2026-11-28T02:00:00Z content=quota boom',
      )!;
      h.controller.dispatch({ toolCallId: 'send-m0-turn5-fail', kind: 'other', title: 'Run send_message', status: 'completed' }, { Recipient: m0, Message: 'turn5 fail wake' }, 'completed', 'Run send_message');
      expect(h.controller.failWorker(stampedFail)).toMatchObject({ accepted: true, owned: true });
      const waveAfterFail = h.controller.observedSubagentMeta('call-inc-191')?.wave;
      expect(h.controller.failSettledWindowWakeup(stampedFail, 40)).toMatchObject({ accepted: false });
      expect(h.controller.observedSubagentMeta('call-inc-191')?.wave).toBe(waveAfterFail);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
