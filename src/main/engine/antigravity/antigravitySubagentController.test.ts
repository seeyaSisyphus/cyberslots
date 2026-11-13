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
}

/** 轻量宿主：账本语义与真实 BackgroundLedger 一致（按 key 幂等、tombstone 拒绝重申）。 */
function createHost() {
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
    upsertTool(update, isUpdate, extraContent, forcedStatus) {
      cards.push({ update, isUpdate, extra: extraContent, forcedStatus });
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
    pollMs: 10,
    bindTimeoutMs: 30,
  };
  controller = new AntigravitySubagentController(() => host);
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

  it('swarm 保持 detached：不进待绑定、不注册、不开定时器', () => {
    vi.useFakeTimers();
    const h = createHost();
    h.controller.dispatch(
      {
        toolCallId: 'swarm-1',
        name: 'swarm',
        status: 'completed',
        rawOutput: [{ conversationId: childId(3) }],
      },
      { action: 'add', brief: 'Investigate one fact', name: 'worker-1' },
      'in_progress',
      'swarm',
    );
    expect(h.controller.hasBindingPending).toBe(false);
    expect(h.registerCalls).toEqual([]);

    h.controller.scheduleBinding();
    vi.advanceTimersByTime(1_000);
    expect(h.cards).toEqual([]);
    expect(h.collectCalls()).toBe(0);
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
