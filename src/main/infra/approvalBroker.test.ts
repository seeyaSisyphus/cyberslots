/**
 * ApprovalBroker 单测（browser / computer 两服务共用的审批挂起通道叶子模块）。
 *
 * 覆盖：
 *  · 超时收尾：resolve(false) + permission.resolved（optionId undefined）解锁卡片；
 *  · 应答：allow/allow_session/allow_session_all 判定、allow_session 与 grantOnAllow 的
 *    「本会话允许」写记忆、allow_session_all 的域级键（allKey）写记忆；
 *  · 未知 requestId 返回 false（路由回退引擎通道）、应答后定时器不再二次收尾；
 *  · 会话回收只拒该会话、rejectAll 全拒、pendingCount 生命周期；
 *  · 回收路径必须清定时器：推进时钟后不得再冒第二条 permission.resolved；
 *  · 同 requestId 重复 request 的覆盖语义（含已记录的孤儿定时器 finding）；
 *  · 非 permission.request 信封 fail-closed（不发送、直接拒绝）。
 *
 * 不依赖 electron：事件出口是数组收集器，logger 走 mock，时钟走假定时器。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope } from '@shared/types';

import { ALLOW_SESSION_ALL_OPTION_ID, ApprovalBroker, type ApprovalBrokerCfg } from './approvalBroker';
import { GrantMemory } from './approvalGate';

function envelope(
  sessionId: string,
  requestId: string,
  options: Array<{ optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' }> = [
    { optionId: 'allow', name: '允许', kind: 'allow_once' },
    { optionId: 'allow_session', name: '本会话允许', kind: 'allow_always' },
    { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
    { optionId: ALLOW_SESSION_ALL_OPTION_ID, name: '本会话允许全部', kind: 'allow_always' },
  ],
): EngineEventEnvelope {
  return {
    sessionId,
    ts: 0,
    event: {
      type: 'permission.request',
      turnId: 0,
      requestId,
      isQuestion: false,
      title: '写动作',
      options,
      origin: 'browser',
    },
  };
}

/** 已发出的 permission.resolved 事件（按发送顺序，只留断言需要的字段）。 */
function resolved(sent: EngineEventEnvelope[]): Array<{ requestId: string; optionId?: string | string[] }> {
  const out: Array<{ requestId: string; optionId?: string | string[] }> = [];
  for (const env of sent) {
    const ev = env.event;
    if (ev.type === 'permission.resolved') out.push({ requestId: ev.requestId, optionId: ev.optionId });
  }
  return out;
}

function harness(overrides: Partial<ApprovalBrokerCfg> = {}): {
  broker: ApprovalBroker;
  sent: EngineEventEnvelope[];
  grants: GrantMemory;
} {
  const sent: EngineEventEnvelope[] = [];
  const grants = new GrantMemory();
  const broker = new ApprovalBroker({
    timeoutMs: 1_000,
    scope: 'browser',
    send: (env) => sent.push(env),
    grants,
    ...overrides,
  });
  return { broker, sent, grants };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('request / answer', () => {
  it('发送 permission.request 并挂起；allow 应答 resolve(true) 且发 permission.resolved(optionId=allow)', async () => {
    const { broker, sent } = harness();
    const p = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    expect(sent.map((e) => e.event.type)).toEqual(['permission.request']);
    expect(broker.pendingCount).toBe(1);

    expect(broker.answer('browser:1', 'allow')).toBe(true);
    await expect(p).resolves.toBe(true);
    expect(resolved(sent)).toEqual([{ requestId: 'browser:1', optionId: 'allow' }]);
    expect(broker.pendingCount).toBe(0);
  });

  it('reject/取消判拒绝；未知 requestId 返回 false（路由回退引擎通道）', async () => {
    const { broker, sent } = harness();
    expect(broker.answer('browser:nope', 'allow')).toBe(false);

    const p1 = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    expect(broker.answer('browser:1', 'reject')).toBe(true);
    await expect(p1).resolves.toBe(false);

    const p2 = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:2') });
    expect(broker.answer('browser:2', undefined)).toBe(true);
    await expect(p2).resolves.toBe(false);
    expect(resolved(sent).map((r) => r.optionId)).toEqual(['reject', undefined]);
  });

  it('应答后定时器清掉：再推进时间不会二次收尾/重复 resolved', async () => {
    const { broker, sent } = harness({ timeoutMs: 1_000 });
    const p = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    broker.answer('browser:1', 'allow');
    await p;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resolved(sent)).toHaveLength(1);
    expect(broker.pendingCount).toBe(0);
  });

  it('超时：resolve(false) + permission.resolved(optionId undefined)，pending 清空', async () => {
    const { broker, sent } = harness({ timeoutMs: 1_000 });
    const p = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    await vi.advanceTimersByTimeAsync(999);
    expect(broker.pendingCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe(false);
    expect(resolved(sent)).toEqual([{ requestId: 'browser:1', optionId: undefined }]);
    expect(broker.pendingCount).toBe(0);
    expect(broker.answer('browser:1', 'allow')).toBe(false);
  });

  it('非 permission.request 信封：fail-closed 不发送、直接 resolve(false)', async () => {
    const { broker, sent } = harness();
    const bad: EngineEventEnvelope = {
      sessionId: 's1',
      ts: 0,
      event: { type: 'permission.resolved', requestId: 'x' },
    };
    await expect(broker.request({ sessionId: 's1', envelope: bad })).resolves.toBe(false);
    expect(sent).toEqual([]);
    expect(broker.pendingCount).toBe(0);
  });
});

describe('「本会话允许」记忆写入', () => {
  it('allow_session + memKey → 写记忆；allow 单次不写', async () => {
    const { broker, grants } = harness();
    const p1 = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'browser:1'),
      memKey: 's1|click',
    });
    broker.answer('browser:1', 'allow_session');
    await p1;
    expect(grants.has('s1|click')).toBe(true);

    const p2 = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'browser:2'),
      memKey: 's1|type',
    });
    broker.answer('browser:2', 'allow');
    await p2;
    expect(grants.has('s1|type')).toBe(false);
  });

  it('grantOnAllow（devtoolsReadPolicy=session）：allow 也写记忆；无 memKey 不写', async () => {
    const { broker, grants } = harness();
    const p1 = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'browser:1'),
      memKey: 's1|get_console|a.example',
      grantOnAllow: true,
    });
    broker.answer('browser:1', 'allow');
    await p1;
    expect(grants.has('s1|get_console|a.example')).toBe(true);

    const p2 = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'browser:2'),
      grantOnAllow: true,
    });
    broker.answer('browser:2', 'allow');
    await p2;
    expect(grants.size).toBe(1);
  });
});

describe('「本会话允许全部」域级记忆写入（allow_session_all）', () => {
  it('allow_session_all + allKey → 判通过并写域级键（不写按工具键）', async () => {
    const { broker, grants, sent } = harness();
    const p = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'computer:1'),
      memKey: 's1|tool:click',
      allKey: 's1|computer:write',
    });
    expect(broker.answer('computer:1', ALLOW_SESSION_ALL_OPTION_ID)).toBe(true);
    await expect(p).resolves.toBe(true);
    expect(grants.has('s1|computer:write')).toBe(true);
    expect(grants.has('s1|tool:click')).toBe(false);
    expect(resolved(sent)).toEqual([{ requestId: 'computer:1', optionId: 'allow_session_all' }]);
  });

  it('allow_session 不写域级键；allow_session_all 未提供 allKey 时 fail-closed 拒绝（不写记忆）', async () => {
    const { broker, grants } = harness();
    const p1 = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'computer:1'),
      memKey: 's1|tool:click',
      allKey: 's1|computer:write',
    });
    broker.answer('computer:1', 'allow_session');
    await p1;
    expect(grants.has('s1|computer:write')).toBe(false);

    const p2 = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'computer:2'),
      memKey: 's1|tool:type',
    });
    expect(broker.answer('computer:2', ALLOW_SESSION_ALL_OPTION_ID)).toBe(true);
    await expect(p2).resolves.toBe(false);
    expect(grants.size).toBe(1); // 只有上面的 s1|tool:click
    expect(grants.has('s1|tool:type')).toBe(false);
  });
});

describe('回收 / 关停收尾', () => {
  it('rejectSession 只拒该会话：其它会话的挂起仍可正常应答', async () => {
    const { broker, sent } = harness();
    const p1 = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    const p2 = broker.request({ sessionId: 's2', envelope: envelope('s2', 'browser:2') });
    expect(broker.pendingCount).toBe(2);

    expect(broker.rejectSession('s1')).toBe(1);
    await expect(p1).resolves.toBe(false);
    expect(broker.pendingCount).toBe(1);

    expect(broker.answer('browser:2', 'allow')).toBe(true);
    await expect(p2).resolves.toBe(true);
    expect(resolved(sent)).toEqual([
      { requestId: 'browser:1', optionId: undefined },
      { requestId: 'browser:2', optionId: 'allow' },
    ]);

    // 回收路径必须 clearTimeout：删掉 rejectSession 里的 `clearTimeout(p.timer)`
    // → 被拒那条的定时器到点仍会收尾一次，下面断言变成 3 条当场红。
    await vi.advanceTimersByTimeAsync(2_000);
    expect(resolved(sent)).toHaveLength(2);
    expect(broker.pendingCount).toBe(0);
  });

  it('rejectSession 无匹配挂起时返回 0；rejectAll 全拒并清空', async () => {
    const { broker, sent } = harness();
    expect(broker.rejectSession('s9')).toBe(0);

    const p1 = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    const p2 = broker.request({ sessionId: 's2', envelope: envelope('s2', 'browser:2') });
    expect(broker.pendingCount).toBe(2);

    broker.rejectAll();
    await expect(p1).resolves.toBe(false);
    await expect(p2).resolves.toBe(false);
    expect(broker.pendingCount).toBe(0);
    expect(resolved(sent).map((r) => r.requestId)).toEqual(['browser:1', 'browser:2']);
    expect(broker.answer('browser:1', 'allow')).toBe(false);

    // 幂等：空集再拒一次不抛错、不重复发 resolved
    broker.rejectAll();
    expect(resolved(sent)).toHaveLength(2);

    // rejectAll 同样必须 clearTimeout：删掉 `clearTimeout(p.timer)` → 两条被拒
    // 审批的定时器到点各再发一条 resolved，下面断言变成 4 条红。
    await vi.advanceTimersByTimeAsync(2_000);
    expect(resolved(sent)).toHaveLength(2);
  });
});

describe('同 requestId 重复 request（守卫 + 已记录 finding）', () => {
  it('pendingCount 不增加（后到覆盖前一条）；应答时刻只发一条 resolved', async () => {
    const { broker, sent } = harness({ timeoutMs: 1_000 });
    const first = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    const second = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });

    // 当前实现是 Map.set 覆盖语义：同键不累加（若改成追加列表 → 这里变 2，红）。
    expect(broker.pendingCount).toBe(1);
    // 覆盖发生在 send 之后：两张 permission.request 都发出去了（渲染层可见重复
    // 卡，属 finding，见下一条用例）。删掉 `this.cfg.send(o.envelope)` → 两张卡
    // 变零张，这里红。
    expect(sent.filter((e) => e.event.type === 'permission.request')).toHaveLength(2);

    // 应答只收后到那条：pending 清空、只发一条 resolved。
    expect(broker.answer('browser:1', 'allow')).toBe(true);
    await expect(second).resolves.toBe(true);
    expect(resolved(sent)).toEqual([{ requestId: 'browser:1', optionId: 'allow' }]);
    expect(broker.pendingCount).toBe(0);

    // FINDING（产品缺陷，本次不修）：first 的 promise 与其 timer 成为孤儿 ——
    // answer() 只清掉后到那条的 timer。显式 void 掉，避免悬空 promise 被 lint 抓。
    void first;
  });

  it('FINDING（已知缺陷）：应答后孤儿定时器仍会发第二条 resolved 并 resolve 旧 promise', async () => {
    // 这是产品行为记录（按当前实现断言，非期望语义）：request() 覆盖 pending 时
    // 没有 clearTimeout 旧 timer，也没有拒绝旧 promise。修复后本用例会红 —— 届时
    // 改成「advance 后仍只有 1 条 resolved，且重复请求立即 resolve(false)」。
    const { broker, sent } = harness({ timeoutMs: 1_000 });
    const first = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    const second = broker.request({ sessionId: 's1', envelope: envelope('s1', 'browser:1') });
    expect(broker.pendingCount).toBe(1);

    broker.answer('browser:1', 'allow');
    await expect(second).resolves.toBe(true);
    expect(resolved(sent)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(resolved(sent)).toEqual([
      { requestId: 'browser:1', optionId: 'allow' },
      // 第二条 resolved 来自旧 timer：同一 requestId 二次收尾（缺陷实证）。
      { requestId: 'browser:1', optionId: undefined },
    ]);
    await expect(first).resolves.toBe(false);
  });
});

describe('onPendingChange 与 pendingSnapshot（异常隔离）', () => {
  it('onPendingChange 抛错绝不阻断 timeout / answer 结算与记忆写入，且 pendingSnapshot 返回只读快照', async () => {
    const onPendingChange = vi.fn(() => {
      throw new Error('pushState exploded');
    });
    const { broker, grants } = harness({ timeoutMs: 500, onPendingChange });

    const p1 = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'browser:p1'),
      summary: '点击保存',
      memKey: 's1|tool:click',
    });
    expect(broker.pendingSnapshot()).toEqual([
      {
        requestId: 'browser:p1',
        sessionId: 's1',
        summary: '点击保存',
        requestedAt: expect.any(Number),
      },
    ]);

    expect(broker.answer('browser:p1', 'allow_session')).toBe(true);
    await expect(p1).resolves.toBe(true);
    expect(grants.has('s1|tool:click')).toBe(true);
    expect(broker.pendingSnapshot()).toEqual([]);

    const p2 = broker.request({
      sessionId: 's2',
      envelope: envelope('s2', 'browser:p2'),
      summary: '读取缓冲',
    });
    await vi.advanceTimersByTimeAsync(600);
    await expect(p2).resolves.toBe(false);
    expect(broker.pendingSnapshot()).toEqual([]);
    expect(onPendingChange).toHaveBeenCalledTimes(4);
  });

  it('rejectContext 同步撤销指定 secretContextId 的挂起审批并广播 permission.resolved，不影响其他上下文', async () => {
    const { broker, sent } = harness();
    const pTainted = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'browser:sec-1'),
      summary: 'secret ctx click',
      secretContextId: 'builtin:iso-agent-n:s1:auth',
    });
    const pOther = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'browser:plain-1'),
      summary: 'plain ctx click',
    });

    expect(broker.pendingSnapshot().map((s) => s.secretContextId)).toEqual([
      'builtin:iso-agent-n:s1:auth',
      undefined,
    ]);
    expect(broker.rejectContext('builtin:iso-agent-n:s1:auth')).toBe(1);
    await expect(pTainted).resolves.toBe(false);
    expect(
      sent.some(
        (e) => e.event.type === 'permission.resolved' && e.event.requestId === 'browser:sec-1',
      ),
    ).toBe(true);
    expect(broker.pendingCount).toBe(1);

    expect(broker.answer('browser:plain-1', 'allow')).toBe(true);
    await expect(pOther).resolves.toBe(true);
  });

  it('rejects unoffered optionId, rejects allow_session_all without allKey, and pins allKey past FIFO 500 evictions', async () => {
    const { broker, grants } = harness();
    // 1) unoffered optionId denied (request only offers ['allow'])
    const pSpoof = broker.request({
      sessionId: 's1',
      envelope: envelope('s1', 'browser:spoof', [{ optionId: 'allow', name: '允许', kind: 'allow_once' }]),
      memKey: 's1|tool:click',
      allKey: 's1|browser:write',
    });
    expect(broker.answer('browser:spoof', ALLOW_SESSION_ALL_OPTION_ID)).toBe(true);
    await expect(pSpoof).resolves.toBe(false);
    expect(grants.has('s1|browser:write')).toBe(false);

    // 2) allow_session_all offered in envelope, yet NO allKey -> denied
    const envWithAll: EngineEventEnvelope = {
      sessionId: 's1',
      ts: 0,
      event: {
        type: 'permission.request',
        turnId: 0,
        requestId: 'browser:no-key',
        isQuestion: false,
        title: '写动作',
        options: [
          { optionId: 'allow', name: '允许', kind: 'allow_once' },
          { optionId: ALLOW_SESSION_ALL_OPTION_ID, name: '本会话允许全部', kind: 'allow_always' },
        ],
        origin: 'browser',
      },
    };
    const pNoKey = broker.request({ sessionId: 's1', envelope: envWithAll });
    broker.answer('browser:no-key', ALLOW_SESSION_ALL_OPTION_ID);
    await expect(pNoKey).resolves.toBe(false);
    expect(grants.has('s1|browser:write')).toBe(false);

    // 3) allow_session_all offered AND allKey present -> pinned grant survives 500+ FIFO evictions and clears on deleteSession
    const envOk: EngineEventEnvelope = {
      ...envWithAll,
      event: { ...(envWithAll.event as Extract<EngineEventEnvelope['event'], { type: 'permission.request' }>), requestId: 'browser:all-ok' },
    };
    const pOk = broker.request({ sessionId: 's1', envelope: envOk, allKey: 's1|browser:write' });
    broker.answer('browser:all-ok', ALLOW_SESSION_ALL_OPTION_ID);
    await expect(pOk).resolves.toBe(true);
    expect(grants.has('s1|browser:write')).toBe(true);
    for (let i = 0; i < 600; i++) grants.add(`s1|filler:${i}`);
    expect(grants.has('s1|browser:write')).toBe(true);
    grants.deleteSession('s1');
    expect(grants.has('s1|browser:write')).toBe(false);
  });
});
