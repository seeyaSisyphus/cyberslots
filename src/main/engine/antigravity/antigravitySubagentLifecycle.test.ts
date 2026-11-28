import { describe, expect, it } from 'vitest';

import {
  AntigravitySubagentLifecycle,
  extractAntigravitySendMessageRecipient,
  extractAntigravitySystemMessageTimestamp,
  routeTranscriptWindowSteps,
  subagentMessageDedupKey,
  tagSubagentMessageTimestamp,
} from './antigravitySubagentLifecycle';

const child = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const call = (index: number): { callId: string; title: string; rawInput: Record<string, unknown> } => ({
  callId: `call-${index}`,
  title: `Auditor ${index}`,
  rawInput: { Prompt: `audit-${index}`, Role: `Auditor ${index}`, TypeName: 'research' },
});

describe('AntigravitySubagentLifecycle', () => {
  it('五个并发成员各自结算，不误伤仍在运行的其它成员', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    for (let index = 0; index < 5; index += 1) lifecycle.track(call(index), [child(index)]);
    for (let index = 0; index < 5; index += 1) {
      expect(lifecycle.complete(child(index), `result-${index}`)).toMatchObject({
        callId: `call-${index}`,
        done: true,
        text: `result-${index}`,
      });
      expect(lifecycle.complete(child(index), 'duplicate')).toBeUndefined();
    }
  });

  it('同一调用的多个子会话到齐后才收卡，结果保持派发顺序', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track(call(1), [child(1), child(2)]);
    expect(lifecycle.complete(child(2), 'second')).toMatchObject({ done: false, text: 'second' });
    expect(lifecycle.complete(child(1), 'first')).toMatchObject({
      done: true,
      text: 'first\n\nsecond',
      transcriptIds: [child(1), child(2)],
    });
  });

  it('按原生工具位置对应的任务书精确绑定空回执，重复任务书不猜归属', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    const pending = call(1);
    lifecycle.track(pending, []);
    expect(lifecycle.bind({
      resultStepIndex: 3321,
      rawInput: { name: 'invoke_subagent', ...pending.rawInput },
      childIds: [child(1)],
    })).toMatchObject({ callId: 'call-1', childIds: [child(1)] });

    lifecycle.track({ ...call(2), callId: 'call-2a' }, []);
    lifecycle.track({ ...call(2), callId: 'call-2b' }, []);
    expect(lifecycle.bind({
      resultStepIndex: 3322,
      rawInput: call(2).rawInput,
      childIds: [child(2)],
    })).toBeUndefined();
  });

  it('证据不足时显式脱离跟踪，不留下永久等待绑定', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track(call(1), []);
    expect(lifecycle.bindingPendingCount).toBe(1);
    expect(lifecycle.isBindingPending('call-1')).toBe(true);
    expect(lifecycle.detachUnbound()).toEqual([call(1)]);
    expect(lifecycle.bindingPendingCount).toBe(0);
    expect(lifecycle.isBindingPending('call-1')).toBe(false);
    expect(lifecycle.track(call(1), [])).toEqual([]);
    expect(lifecycle.bindingPendingCount).toBe(0);
  });

  it('isBindingPending 只反映未绑定队列，child 一到即退出', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track(call(1), []);
    expect(lifecycle.isBindingPending('call-1')).toBe(true);
    expect(lifecycle.isBindingPending('call-2')).toBe(false);

    lifecycle.track(call(1), [child(1)]);
    expect(lifecycle.isBindingPending('call-1')).toBe(false);

    lifecycle.track(call(2), []);
    expect(lifecycle.isBindingPending('call-2')).toBe(true);
    lifecycle.interrupt();
    expect(lifecycle.isBindingPending('call-2')).toBe(false);
  });

  it('同任务书已绑定 A 的 child 不会被未绑定的 B 抢走', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track({ ...call(1), callId: 'call-a' }, [child(1)]);
    lifecycle.track({ ...call(1), callId: 'call-b' }, []);
    expect(lifecycle.hasChild(child(1))).toBe(true);

    expect(lifecycle.bind({
      resultStepIndex: 1,
      rawInput: call(1).rawInput,
      childIds: [child(1)],
    })).toBeUndefined();
    expect(lifecycle.bindingPendingCount).toBe(1);

    expect(lifecycle.bind({
      resultStepIndex: 2,
      rawInput: call(1).rawInput,
      childIds: [child(2)],
    })).toMatchObject({ callId: 'call-b', childIds: [child(2)] });
  });

  it('重复帧不把已持有/已结算成员重新挂回 remaining，也不抢其它 call 的 child', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track(call(1), [child(1), child(2)]);
    expect(lifecycle.track(call(1), [child(1)])).toEqual([]);
    expect(lifecycle.complete(child(1), 'first')).toMatchObject({
      done: false,
      transcriptIds: [child(1), child(2)],
    });
    expect(lifecycle.complete(child(1), 'duplicate')).toBeUndefined();
    expect(lifecycle.track(call(1), [child(1)])).toEqual([]);
    expect(lifecycle.complete(child(2), 'second')).toMatchObject({
      done: true,
      text: 'first\n\nsecond',
      transcriptIds: [child(1), child(2)],
    });

    lifecycle.track({ ...call(2), callId: 'call-a' }, [child(3)]);
    expect(lifecycle.track({ ...call(2), callId: 'call-b' }, [child(3)])).toEqual([]);
    expect(lifecycle.complete(child(3), 'owner-a')).toMatchObject({ callId: 'call-a' });
  });

  it('forget 返回该 call 已绑定的全部 child（失败帧无需携带 ids）', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track(call(1), [child(1), child(2)]);
    lifecycle.complete(child(1), 'done');
    expect(lifecycle.forget('call-1')).toEqual([child(1), child(2)]);
    expect(lifecycle.hasChild(child(1))).toBe(false);
    expect(lifecycle.hasChild(child(2))).toBe(false);
  });

  it('interrupt 交出 active/unbound 快照并复位归属，允许后续复用', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track({ ...call(1), callId: 'call-a' }, [child(1), child(2)]);
    lifecycle.complete(child(1), 'first');
    lifecycle.track({ ...call(2), callId: 'call-b' }, []);

    expect(lifecycle.interrupt()).toEqual({
      active: [{
        callId: 'call-a',
        title: 'Auditor 1',
        rawInput: call(1).rawInput,
        transcriptIds: [child(1), child(2)],
        tracked: [child(2)],
      }],
      unbound: [{
        callId: 'call-b',
        title: 'Auditor 2',
        rawInput: call(2).rawInput,
        transcriptIds: [],
        tracked: [],
      }],
    });
    expect(lifecycle.bindingPendingCount).toBe(0);
    expect(lifecycle.hasChild(child(2))).toBe(false);

    expect(lifecycle.track({ ...call(1), callId: 'call-a' }, [child(1)])).toEqual([child(1)]);
    expect(lifecycle.complete(child(1), 'again')).toMatchObject({
      callId: 'call-a',
      done: true,
      text: 'again',
    });
  });

  it('聚合过滤空段；全空结果仍完成但不伪造正文', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track(call(1), [child(1), child(2)]);
    expect(lifecycle.complete(child(1), '')).toMatchObject({ done: false, text: '' });
    expect(lifecycle.complete(child(2), 'second')).toMatchObject({ done: true, text: 'second' });

    lifecycle.track(call(2), [child(3), child(4)]);
    expect(lifecycle.complete(child(3), '')).toMatchObject({ done: false, text: '' });
    expect(lifecycle.complete(child(4), '')).toMatchObject({ done: true, text: '' });
  });

  it('已结算、detachChild 或 forget 的 childId 记入已认领集合，禁止被同任务书后续调用劫持', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track(call(1), [child(1)]);
    expect(lifecycle.complete(child(1), 'wave-1')).toMatchObject({ callId: 'call-1', done: true });
    expect(lifecycle.hasChild(child(1))).toBe(false);
    expect(lifecycle.wasChildClaimed(child(1))).toBe(true);

    // 同任务书第 2 波次：历史已结算 child(1) 不可再绑给 call-2，只有真实新 child(2) 可绑
    lifecycle.track({ ...call(1), callId: 'call-2' }, []);
    expect(lifecycle.bind({ resultStepIndex: 10, rawInput: call(1).rawInput, childIds: [child(1)] })).toBeUndefined();
    expect(lifecycle.bind({ resultStepIndex: 11, rawInput: call(1).rawInput, childIds: [child(2)] })).toMatchObject({
      callId: 'call-2',
      childIds: [child(2)],
    });
    expect(lifecycle.track({ ...call(1), callId: 'call-2' }, [child(2)])).toEqual([child(2)]);

    // forget 后 child(2) 同样保持 wasChildClaimed=true
    expect(lifecycle.forget('call-2')).toEqual([child(2)]);
    expect(lifecycle.hasChild(child(2))).toBe(false);
    expect(lifecycle.wasChildClaimed(child(2))).toBe(true);
    lifecycle.track({ ...call(1), callId: 'call-3' }, []);
    expect(lifecycle.bind({ resultStepIndex: 12, rawInput: call(1).rawInput, childIds: [child(2)] })).toBeUndefined();

    // detachChild 后同样禁止被同任务书再次认领
    lifecycle.track({ ...call(3), callId: 'call-d1' }, [child(3)]);
    lifecycle.detachChild(child(3));
    expect(lifecycle.wasChildClaimed(child(3))).toBe(true);
    lifecycle.track({ ...call(3), callId: 'call-d2' }, []);
    expect(lifecycle.bind({ resultStepIndex: 13, rawInput: call(3).rawInput, childIds: [child(3)] })).toBeUndefined();

    // interrupt() 后即使经同一会话取消/打断，历史已认领的 childId 仍不得被 bind() 劫持
    lifecycle.track({ ...call(4), callId: 'call-i1' }, [child(4)]);
    lifecycle.interrupt();
    lifecycle.track({ ...call(4), callId: 'call-i2' }, []);
    expect(lifecycle.wasChildClaimed(child(4))).toBe(true);
    expect(lifecycle.bind({ resultStepIndex: 14, rawInput: call(4).rawInput, childIds: [child(4)] })).toBeUndefined();
    expect(lifecycle.bind({ resultStepIndex: 15, rawInput: call(4).rawInput, childIds: [child(5)] })).toMatchObject({
      callId: 'call-i2',
      childIds: [child(5)],
    });

    lifecycle.clear();
    expect(lifecycle.wasChildClaimed(child(1))).toBe(false);
    expect(lifecycle.wasChildClaimed(child(4))).toBe(false);
  });

  it('reactivate 为已结算普通子代理递增波次与账本键，拒绝活跃/未知/Swarm/forget/failAll 成员', () => {
    const lifecycle = new AntigravitySubagentLifecycle();
    const c1 = child(10);
    const cSwarm = child(11);
    const cForgot = child(12);
    const cFailed = child(13);

    // Wave 1 → complete → Wave 2 → complete → Wave 3
    lifecycle.track({ ...call(1), callId: 'call-native' }, [c1]);
    expect(lifecycle.ledgerKeyOf(c1)).toBe(c1);
    expect(lifecycle.callWaveOf('call-native')).toBe(1);
    expect(lifecycle.reactivate(c1)).toBeUndefined(); // 仍在运行中，禁止重入

    expect(lifecycle.complete(c1, 'round-1')).toMatchObject({ callId: 'call-native', done: true });
    const wave2 = lifecycle.reactivate(c1);
    expect(wave2).toMatchObject({
      callId: 'call-native',
      childId: c1,
      wave: 2,
      ledgerKey: `${c1}#wave:2`,
    });
    expect(lifecycle.ledgerKeyOf(c1)).toBe(`${c1}#wave:2`);
    expect(lifecycle.callWaveOf('call-native')).toBe(2);
    expect(lifecycle.hasChild(c1)).toBe(true);

    expect(lifecycle.complete(c1, 'round-2')).toMatchObject({ callId: 'call-native', done: true, text: 'round-2' });
    const wave3 = lifecycle.reactivate(c1);
    expect(wave3).toMatchObject({ wave: 3, ledgerKey: `${c1}#wave:3` });
    expect(lifecycle.complete(c1, 'round-3')).toMatchObject({ done: true, text: 'round-3' });

    // 未知成员拒绝
    expect(lifecycle.reactivate(child(99))).toBeUndefined();

    // Swarm Worker 拒绝（Swarm 走自有 board/wave 协议）
    lifecycle.track(
      { callId: 'call-swarm', title: 'worker-a', rawInput: { action: 'add', name: 'worker-a', brief: 'work' } },
      [cSwarm],
    );
    lifecycle.complete(cSwarm, 'swarm-done');
    expect(lifecycle.reactivate(cSwarm)).toBeUndefined();

    // forget 后拒绝
    lifecycle.track({ ...call(2), callId: 'call-forgot' }, [cForgot]);
    lifecycle.forget('call-forgot');
    expect(lifecycle.reactivate(cForgot)).toBeUndefined();

    // failAll (rememberSettled: true) 后拒绝复活
    lifecycle.track({ ...call(3), callId: 'call-failed' }, [cFailed]);
    lifecycle.interrupt({ rememberSettled: true });
    expect(lifecycle.reactivate(cFailed)).toBeUndefined();
  });

  it('extractAntigravitySendMessageRecipient 精确识别已成功 send_message 并过滤未完成/失败/软错误/普通命令', () => {
    const target = child(21);
    // ACP completed send_message
    expect(
      extractAntigravitySendMessageRecipient({
        update: {
          status: 'completed',
          kind: 'other',
          title: 'Run send_message',
          content: [{ type: 'content', content: { type: 'text', text: `Created At: 2026-11-27T01:48:00Z\nMessage sent to "${target}".` } }],
        },
        rawInput: { Recipient: target, Message: 'please re-audit' },
        status: 'completed',
        title: 'Run send_message',
      }),
    ).toBe(target);

    // 仅 rawInput（无 content 输出）的已成功 send_message
    expect(
      extractAntigravitySendMessageRecipient({
        update: { status: 'completed' },
        rawInput: { Recipient: target, Message: 'ping' },
        status: 'completed',
        title: 'Send message',
      }),
    ).toBe(target);

    // 进行中 / 失败 / 取消一律忽略
    for (const status of ['in_progress', 'pending', 'failed', 'canceled'] as const) {
      expect(
        extractAntigravitySendMessageRecipient({
          update: { status, title: 'Run send_message' },
          rawInput: { Recipient: target, Message: 'ping' },
          status,
          title: 'Run send_message',
        }),
      ).toBeUndefined();
    }

    // 软错误文本输出（status=completed 但输出明确失败）拒绝
    expect(
      extractAntigravitySendMessageRecipient({
        update: {
          status: 'completed',
          title: 'Run send_message',
          content: [{ type: 'content', content: { type: 'text', text: `Error: Recipient "${target}" not found.` } }],
        },
        rawInput: { Recipient: target, Message: 'ping' },
        status: 'completed',
        title: 'Run send_message',
      }),
    ).toBeUndefined();

    // 命令执行工具或其他显式工具绝不误匹配
    expect(
      extractAntigravitySendMessageRecipient({
        update: { status: 'completed', kind: 'execute', title: 'Run send_message' },
        rawInput: { CommandLine: 'echo send_message', Recipient: target, Message: 'ping' },
        status: 'completed',
        title: 'Run send_message',
      }),
    ).toBeUndefined();
    expect(
      extractAntigravitySendMessageRecipient({
        update: { status: 'completed', kind: 'other', name: 'other_tool', title: 'Run other_tool' },
        rawInput: { Recipient: target, Message: 'ping' },
        status: 'completed',
        title: 'Run other_tool',
      }),
    ).toBeUndefined();
  });

  it('extractAntigravitySystemMessageTimestamp 仅提取协议头时间戳，不受正文 timestamp= 污染', () => {
    const raw =
      '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T01:48:06Z sender=abc priority=MESSAGE_PRIORITY_HIGH content=log says timestamp=1999-01-01T00:00:00Z ok\n</SYSTEM_MESSAGE>';
    expect(extractAntigravitySystemMessageTimestamp(raw)).toBe('2026-11-27T01:48:06Z');

    const bodyOnly =
      '<SYSTEM_MESSAGE>\n[Message] sender=abc content=timestamp=1999-01-01T00:00:00Z only in body\n</SYSTEM_MESSAGE>';
    expect(extractAntigravitySystemMessageTimestamp(bodyOnly)).toBeUndefined();

    expect(subagentMessageDedupKey('c1', 'ok', '2026-11-27T01:00:00Z')).not.toBe(
      subagentMessageDedupKey('c1', 'ok', '2026-11-27T02:00:00Z'),
    );
  });

  it('routeTranscriptWindowSteps 同窗多轮仅按末轮净结算并标前序已消费；尾随 send_message 触发复醒回调', () => {
    const c1 = child(31);
    const msg1 = tagSubagentMessageTimestamp(
      { childId: c1, text: 'round-4-reject' },
      `[Message] timestamp=2026-11-27T01:40:00Z sender=${c1} content=round-4-reject`,
    )!;
    const msg2 = tagSubagentMessageTimestamp(
      { childId: c1, text: 'round-5-reject' },
      `[Message] timestamp=2026-11-27T01:45:00Z sender=${c1} content=round-5-reject`,
    )!;
    const msg3 = tagSubagentMessageTimestamp(
      { childId: c1, text: 'round-6-approve' },
      `[Message] timestamp=2026-11-27T01:48:06Z sender=${c1} content=round-6-approve`,
    )!;

    const marked: string[] = [];
    const finals: Array<{ childId: string; text: string; hasLaterPlanner: boolean; hadWakeupBefore: boolean }> = [];
    const wakeups: Array<{ childId: string; count: number }> = [];

    routeTranscriptWindowSteps(
      [
        { kind: 'system', stepIndex: 13, subagentMessage: msg1 },
        { kind: 'planner', stepIndex: 123, toolCalls: [{ resultStepIndex: 124, name: 'send_message', args: { Recipient: c1, Message: 'r5' } }] },
        { kind: 'generic', stepIndex: 124, status: 'DONE', content: `Message sent to "${c1}".` },
        { kind: 'system', stepIndex: 127, subagentMessage: msg2 },
        { kind: 'planner', stepIndex: 143, toolCalls: [{ resultStepIndex: 144, name: 'send_message', args: { Recipient: c1, Message: 'r6' } }] },
        { kind: 'generic', stepIndex: 144, status: 'DONE', content: `Message sent to "${c1}".` },
        { kind: 'system', stepIndex: 146, subagentMessage: msg3 },
        { kind: 'planner', stepIndex: 147, content: 'all done', toolCalls: [] },
      ],
      {
        onBeforeSubagentSteps: () => {},
        onSwarmSubagentMessage: () => {},
        onMarkSubagentMessageHandled: (m) => marked.push(m.text),
        onMarkSubagentFailureHandled: () => {},
        onFinalSubagentMessage: (cid, m, hasLaterPlanner, hadWakeupBefore) =>
          finals.push({ childId: cid, text: m.text, hasLaterPlanner, hadWakeupBefore }),
        onFinalSubagentFailure: () => {},
        onTrailingSubagentWakeup: (cid, count) => wakeups.push({ childId: cid, count }),
        onWorkflowPlannerCall: () => {},
        onGenericStep: () => false,
        onBackgroundTaskStarted: () => {},
        onTaskCompletion: () => {},
      },
    );

    expect(marked).toEqual(['round-4-reject', 'round-5-reject']);
    expect(finals).toEqual([
      { childId: c1, text: 'round-6-approve', hasLaterPlanner: true, hadWakeupBefore: true },
    ]);
    expect(wakeups).toEqual([]);

    // 尾随 send_message 场景：前序 msg1 标已消费，触发 onTrailingSubagentWakeup
    marked.length = 0;
    finals.length = 0;
    routeTranscriptWindowSteps(
      [
        { kind: 'system', stepIndex: 13, subagentMessage: msg1 },
        { kind: 'planner', stepIndex: 20, toolCalls: [{ resultStepIndex: 21, name: 'send_message', args: { Recipient: c1, Message: 'wake' } }] },
        { kind: 'generic', stepIndex: 21, status: 'DONE', content: `Message sent to "${c1}".` },
      ],
      {
        onBeforeSubagentSteps: () => {},
        onSwarmSubagentMessage: () => {},
        onMarkSubagentMessageHandled: (m) => marked.push(m.text),
        onMarkSubagentFailureHandled: () => {},
        onFinalSubagentMessage: (cid, m, hasLaterPlanner, hadWakeupBefore) =>
          finals.push({ childId: cid, text: m.text, hasLaterPlanner, hadWakeupBefore }),
        onFinalSubagentFailure: () => {},
        onTrailingSubagentWakeup: (cid, count) => wakeups.push({ childId: cid, count }),
        onWorkflowPlannerCall: () => {},
        onGenericStep: () => false,
        onBackgroundTaskStarted: () => {},
        onTaskCompletion: () => {},
      },
    );
    expect(marked).toEqual(['round-4-reject']);
    expect(finals).toEqual([]);
    expect(wakeups).toEqual([{ childId: c1, count: 1 }]);

    // 同窗前置 send_message 后子代理失败：onFinalSubagentFailure 必须收到精确 lastWakeupStepIndex
    const finalFailures: Array<{ childId: string; detail: string; hadWakeupBefore: boolean; lastWakeupStepIndex?: number }> = [];
    routeTranscriptWindowSteps(
      [
        { kind: 'system', stepIndex: 13, subagentMessage: msg1 },
        { kind: 'planner', stepIndex: 20, toolCalls: [{ resultStepIndex: 21, name: 'send_message', args: { Recipient: c1, Message: 'wake' } }] },
        { kind: 'generic', stepIndex: 21, status: 'DONE', content: `Message sent to "${c1}".` },
        { kind: 'system', stepIndex: 25, subagentFailure: { childId: c1, workerName: 'subagent', detail: 'boom w2' } },
      ],
      {
        onBeforeSubagentSteps: () => {},
        onSwarmSubagentMessage: () => {},
        onMarkSubagentMessageHandled: () => {},
        onMarkSubagentFailureHandled: () => {},
        onFinalSubagentMessage: () => {},
        onFinalSubagentFailure: (cid, f, hadWakeupBefore, lastWakeupStepIndex) =>
          finalFailures.push({ childId: cid, detail: f.detail, hadWakeupBefore, lastWakeupStepIndex }),
        onTrailingSubagentWakeup: () => {},
        onWorkflowPlannerCall: () => {},
        onGenericStep: () => false,
        onBackgroundTaskStarted: () => {},
        onTaskCompletion: () => {},
      },
    );
    expect(finalFailures).toEqual([
      { childId: c1, detail: 'boom w2', hadWakeupBefore: true, lastWakeupStepIndex: 21 },
    ]);
  });
});
