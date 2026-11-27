import { describe, expect, it } from 'vitest';

import { AntigravitySubagentLifecycle } from './antigravitySubagentLifecycle';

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

    lifecycle.clear();
    expect(lifecycle.wasChildClaimed(child(1))).toBe(false);
  });
});
