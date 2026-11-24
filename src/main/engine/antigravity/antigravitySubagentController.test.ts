import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { acpToolStatus } from '../acp/acpWire';
import { isRecord } from './antigravityProtocol';
import {
  AntigravitySubagentController,
  type AntigravitySubagentControllerHost,
} from './antigravitySubagentController';
import type { AntigravitySubagentDispatchEvidence } from './antigravitySubagentLifecycle';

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
});
