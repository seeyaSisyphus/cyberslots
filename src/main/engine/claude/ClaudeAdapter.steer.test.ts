/**
 * ClaudeAdapter 原生 steer（回合内插话）单测。
 *
 * 对接依据（本机 2.1.287 实测，探针 `scripts/probe-claude-steer.mjs`，证据
 * `.dev/probe-claude-steer/*.jsonl`）：
 *   · 上行 user 消息带 `uuid` ⇒ CLI 发 `command_lifecycle` 命运帧；不带 uuid 则
 *     **一条都不发**（上游 schema 原文）⇒ uuid 是确认锚点的必要条件。
 *   · 工具执行中投递：`queued` → `started`（工具边界）→ `completed`（**本回合 result
 *     之前**）⇒ 单条 result = 真·同回合插话。
 *   · 纯文本回合投递：首回合 `result` 先到 → `started` → **新 init** = 引擎另起回合
 *     （本端按既有「注入回合」吸收，不丢内容）。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, ResolvedSubagentDef } from '@shared/types';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

const sessions: FakeClaudeSession[] = [];

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose();
});

function makeAdapter(opts: Parameters<typeof createFakeClaudeSession>[0] = {}) {
  const session = createFakeClaudeSession({ autoAckControl: false, ...opts });
  sessions.push(session);
  return {
    session,
    adapter: session.adapter,
    as: { handleLine: (raw: string) => session.adapter.ingestStreamLine(raw) },
    events: session.events,
    frames: () => session.requests(),
  };
}

/** 造一次 init，携带给定能力位（真实帧形状：顶层 capabilities 字符串数组）。 */
const initWithCaps = (caps: string[]): string =>
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', capabilities: caps });

/** 用公开 `prompt` 进入在途回合，并投递携带能力位的 init。 */
async function armTurn(
  session: FakeClaudeSession,
  caps: string[] = ['msg_lifecycle_v1'],
  text = 'base',
): Promise<{ promise: Promise<void> }> {
  const promise = session.adapter.prompt(text);
  await Promise.resolve();
  await Promise.resolve();
  session.adapter.ingestStreamLine(initWithCaps(caps));
  return { promise };
}

const lifecycle = (uuid: string, state: string): string =>
  JSON.stringify({ type: 'command_lifecycle', command_uuid: uuid, state });

const confirmed = (events: EngineEvent[]) => events.filter((e) => e.type === 'steer.confirmed');
const steerFrames = (frames: () => Json[]) =>
  frames().filter((f) => f.type === 'user' && typeof f.uuid === 'string' && (f as { message?: unknown }).message);

const explorer: ResolvedSubagentDef = {
  slug: 'explorer',
  description: '只读探索',
  prompt: 'prompt',
  model: 'haiku',
};

describe('ClaudeAdapter 原生 steer · 前置闸口', () => {
  it('无在途回合 → false（调用方走 FIFO 排队降级，不凭空起无主回合）', async () => {
    const { session, adapter, as, frames } = makeAdapter();
    await session.start();
    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    expect(frames()).toHaveLength(0);
  });

  it('注入回合（引擎自发的接续回合）也算在途 → 可注入', async () => {
    const { session, adapter, as } = makeAdapter();
    const t = await armTurn(session);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t.promise;

    // 回合已结束后的新 init 触发 beginInjectedTurn()
    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
  });

  it('★ 旧 CLI 无 msg_lifecycle_v1 → false（拿不到确认，不冒充已送达）', async () => {
    const { adapter, as, frames } = makeAdapter();
    const promise = adapter.prompt('base');
    await Promise.resolve();
    await Promise.resolve();
    // 真实旧版 init：完全没有 capabilities 字段。
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    expect(steerFrames(frames)).toHaveLength(0);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await promise;
  });

  it('能力位被后续 init 覆盖（newest frame wins）：撤掉后不再可注入', async () => {
    const { session, adapter, as } = makeAdapter();
    await armTurn(session);
    await expect(adapter.steer('a', undefined, 'q-1')).resolves.toBe(true);
    as.handleLine(initWithCaps([]));
    await expect(adapter.steer('b', undefined, 'q-2')).resolves.toBe(false);
  });

  it('已 dispose → false（不往死进程写）', async () => {
    const { session, adapter } = makeAdapter();
    await armTurn(session);
    await session.dispose();
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
  });

  it('steerConfirmable 为 true（确认由 steer.confirmed 事件承载）', () => {
    const { adapter } = makeAdapter();
    expect(adapter.steerConfirmable).toBe(true);
  });
});

describe('ClaudeAdapter 原生 steer · 上行帧形状', () => {
  it('★ 上行带 uuid（无 uuid 则引擎不发命运帧，整条确认链路静默失效）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const sent = steerFrames(frames);
    expect(sent).toHaveLength(1);
    expect(typeof sent[0]!.uuid).toBe('string');
    const uuid = String(sent[0]!.uuid);
    expect(uuid.length).toBeGreaterThan(0);
    // **台账键必须等于上行帧的 uuid**（对抗评审点名）：喂入同 uuid 命运帧必须兑现确认。
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
    expect(confirmed(events)[0]!.messageId).toBe('q-1');
  });

  it('★ 写入失败（管道已断）→ false 且撤回台账，绝不谎报已注入', async () => {
    const { session, adapter, events } = makeAdapter();
    await armTurn(session);
    // 模拟 stdin.write 抛错（进程刚死/管道断）。
    session.process()!.stdin.write = () => {
      throw new Error('EPIPE');
    };
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    // 台账必须撤回（q-1 不在台账里 → cancelSteer 直接回 'consumed'，不发撤回请求）。
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('consumed');
    expect(confirmed(events)).toHaveLength(0);
  });

  it('★ 无子进程（child 缺失）→ false，不谎报成功、不遗留台账', async () => {
    const { session, adapter } = makeAdapter();
    await armTurn(session);
    session.process()!.emitExit(0, null);
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('consumed');
  });

  it('正文按 prompt 同款 content 块装配（buildUserContent 复用）', async () => {
    const { session, adapter, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const sent = steerFrames(frames)[0]!;
    const msg = sent.message as { role?: string; content?: Array<{ type?: string; text?: string }> };
    expect(msg.role).toBe('user');
    expect(msg.content?.[0]).toEqual({ type: 'text', text: '补一句' });
  });

  it('非图片附件退化为路径附注（与 prompt 同口径，不静默丢弃）', async () => {
    const { session, adapter, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', ['C:/tmp/report.pdf'], 'q-1');
    const text = (steerFrames(frames)[0]!.message as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
    expect(text).toContain('补一句');
    expect(text).toContain('C:/tmp/report.pdf');
  });

  it('无 messageId 也能注入（只是没有队列项可回显）', async () => {
    const { session, adapter, frames } = makeAdapter();
    await armTurn(session);
    await expect(adapter.steer('补一句')).resolves.toBe(true);
    expect(steerFrames(frames)).toHaveLength(1);
    // 无 messageId ⇒ 不登记确认台账 ⇒ cancel 时 interrupt 不带 cancel_queued
    await adapter.cancel();
    const interrupt = frames().find(
      (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'interrupt',
    );
    expect((interrupt!.request as { cancel_queued?: boolean }).cancel_queued).toBeUndefined();
  });
});

describe('ClaudeAdapter 原生 steer · 命运帧确认', () => {
  it('★ queued 不确认，started 才确认（messageId 回指队列项）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);

    as.handleLine(lifecycle(uuid, 'queued'));
    expect(confirmed(events)).toHaveLength(0);

    as.handleLine(lifecycle(uuid, 'started'));
    const c = confirmed(events);
    expect(c).toHaveLength(1);
    expect(c[0]!.messageId).toBe('q-1');
    as.handleLine(lifecycle(uuid, 'completed'));
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('consumed');
  });

  it('★ 非本端 uuid（引擎自排的 cron / 自动续跑）不得冒充确认', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    as.handleLine(lifecycle('someone-else-uuid', 'started'));
    expect(confirmed(events)).toHaveLength(0);
    // 本端那条仍在等确认 ⇒ cancel 必须带 cancel_queued:true。
    await adapter.cancel();
    const interrupt = frames().find(
      (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'interrupt',
    );
    expect((interrupt!.request as { cancel_queued?: boolean }).cancel_queued).toBe(true);
  });

  it('★ cancelled / discarded / refused → 不确认且清账（模型没看到，不冒充送达）', async () => {
    for (const state of ['cancelled', 'discarded', 'refused']) {
      const { session, adapter, as, events, frames } = makeAdapter();
      await armTurn(session);
      await adapter.steer('补一句', undefined, 'q-1');
      const uuid = String(steerFrames(frames)[0]!.uuid);
      as.handleLine(lifecycle(uuid, state));
      expect(confirmed(events), state).toHaveLength(0);
      await adapter.cancel();
      const interrupt = frames().find(
        (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'interrupt',
      );
      expect((interrupt!.request as { cancel_queued?: boolean }).cancel_queued, state).toBeUndefined();
    }
  });

  it('★ completed 无 started 时**不确认**（上游 Known gap：内容可能未被模型看到）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'completed'));
    expect(confirmed(events), '未见过 started 的 completed 不得冒充已送达').toHaveLength(0);
    await adapter.cancel();
    const interrupt = frames().find(
      (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'interrupt',
    );
    expect((interrupt!.request as { cancel_queued?: boolean }).cancel_queued).toBeUndefined();
  });

  it('★ started → cancelled：撤销先前的确认并公告（started 非终态）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
    as.handleLine(lifecycle(uuid, 'cancelled'));
    const notices = events.filter((e) => e.type === 'system.notice');
    expect(notices.length, '已确认后被撤销必须公告').toBeGreaterThan(0);
  });

  it('★ started 后台账保留到终态（不得在 started 就删，否则撤销通知失去依据）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'started'));
    as.handleLine(lifecycle(uuid, 'completed'));
    // 终态已清账：此后迟到 cancelled 不再公告撤销（对照前一条：终态前 cancelled 才会公告）。
    as.handleLine(lifecycle(uuid, 'cancelled'));
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(0);
  });

  it('未确认过的 cancelled：不公告撤销，但**必须**公告「未送达」（防静默丢失）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'cancelled'));
    expect(confirmed(events)).toHaveLength(0);
    const notices = events.filter((e) => e.type === 'system.notice');
    expect(notices.length, '未送达必须公告').toBeGreaterThan(0);
  });

  it('★ 停止时连带撤销排队中的 steer（interrupt 带 cancel_queued，防「停了又自己跑」）', async () => {
    const { session, adapter, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    await adapter.cancel();
    const interrupt = frames().find(
      (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'interrupt',
    );
    expect(interrupt, '必须发出 interrupt').toBeTruthy();
    expect((interrupt!.request as { cancel_queued?: boolean }).cancel_queued).toBe(true);
  });

  it('无排队 steer 时 interrupt 保持裸语义（不无谓扩大 cancel_queued 影响面）', async () => {
    const { session, adapter, frames } = makeAdapter();
    await armTurn(session);
    await adapter.cancel();
    const interrupt = frames().find(
      (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'interrupt',
    );
    expect(interrupt).toBeTruthy();
    expect((interrupt!.request as { cancel_queued?: boolean }).cancel_queued).toBeUndefined();
  });

  it('started 后再来 completed 不重复确认（幂等）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'started'));
    as.handleLine(lifecycle(uuid, 'completed'));
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
  });

  it('未知状态不确认（前向兼容：上游新增态不得被当成已消费）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'some_future_state'));
    expect(confirmed(events)).toHaveLength(0);
    // 仍留在台账里：后续真 started 仍能命中确认
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
  });

  it('缺 command_uuid / state 的畸形帧被忽略（不误确认）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', state: 'started' }));
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', command_uuid: 'x' }));
    expect(confirmed(events)).toHaveLength(0);
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
  });

  it('兼容 system/command_lifecycle 信封（信封形态差异不得吞掉确认锚点）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'command_lifecycle', command_uuid: uuid, state: 'started' }));
    expect(confirmed(events)).toHaveLength(1);
  });

  it('★ 确认事件带当前 turnId（会话时间线段归属）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    // 跑完第 1 回合再开第 2 回合，让 turnId 自然推进到非零值（=2，非同义反复）。
    const t1 = await armTurn(session, ['msg_lifecycle_v1'], 'turn-1');
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    await armTurn(session, ['msg_lifecycle_v1'], 'turn-2');
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)[0]!.turnId).toBe(2);
  });

  it('★ 纯文本竞态下确认发 0 哨兵（不得挂到已收尾的旧回合）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    const t1 = await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    // 模拟 Q3 帧序：result 已到（promptActive 清）、新 init 未到 —— 此刻 started 到达。
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)[0]!.turnId, '未跑回合归属必须发 0 哨兵让 fold 回填').toBe(0);
  });
});

describe('ClaudeAdapter 原生 steer · 多路并发与生命周期', () => {
  it('★ 多条 steer 各自独立确认（uuid 台账按条归键，不串号）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('第一条', undefined, 'q-1');
    await adapter.steer('第二条', undefined, 'q-2');
    const uuids = steerFrames(frames).map((f) => String(f.uuid));
    expect(uuids).toHaveLength(2);
    // 乱序确认：第二条先 started。
    as.handleLine(lifecycle(uuids[1]!, 'started'));
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-2']);
    as.handleLine(lifecycle(uuids[0]!, 'started'));
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-2', 'q-1']);
  });

  it('★ dispose 清空待确认台账（会话销毁后永不兑现，不留脏账）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    await session.dispose();
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(0);
  });

  it('★ 台账有上界（引擎既不消费也不发终态时不得无界增长；丢最旧）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    for (let i = 0; i < 70; i += 1) {
      await adapter.steer(`第${i}条`, undefined, `q-${i}`);
    }
    const uuids = steerFrames(frames).map((f) => String(f.uuid));
    expect(uuids).toHaveLength(70);
    // 最旧的 q-0 已被淘汰 → started 不触发确认
    as.handleLine(lifecycle(uuids[0]!, 'started'));
    expect(confirmed(events)).toHaveLength(0);
    // 最新的 q-69 仍在台账内 → 正常触发确认
    as.handleLine(lifecycle(uuids[69]!, 'started'));
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-69']);
  });

  it('★ 换代 spawn 清空台账与能力位（旧代 uuid 永不兑现，能力不得外推）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter({ subagentRoles: [explorer] });
    const t1 = await armTurn(session);
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    const oldUuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    // 变更子代理模型，下一条 prompt 触发真实换代 spawn（先于新 init 到达前测能力位与旧 uuid）。
    adapter.setSubagentModels([{ ...explorer, model: 'opus' }]);
    const t2 = adapter.prompt('next');
    await Promise.resolve();
    await Promise.resolve();
    expect(session.spawnCalls).toHaveLength(2);
    // 能力位不得跨代外推：新代 init 到达前 steer 返回 false
    await expect(adapter.steer('补一句', undefined, 'q-2')).resolves.toBe(false);
    // 旧代 uuid 已清账：即使收到旧 uuid 的 started 也不兑现确认
    as.handleLine(lifecycle(oldUuid, 'started'));
    expect(confirmed(events)).toHaveLength(0);

    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t2;
  });
});

describe('cancelSteer：cancel_async_message 按 uuid 撤回', () => {
  /** 上行帧里的撤回请求（`control_request{subtype:'cancel_async_message'}`）。 */
  const cancelRequests = (frames: () => Json[]) =>
    frames().filter(
      (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'cancel_async_message',
    );
  /** 真实回执信封（与 interrupt 回执同构）：response.response.cancelled。 */
  const controlResponse = (requestId: string, payload: Json): string =>
    JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: payload } });
  const steerCancelled = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'steer.cancelled' }> => e.type === 'steer.cancelled');

  it('cancelSteer：cancel_async_message 按 uuid 撤回', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);

    const pending = adapter.cancelSteer('q-1');
    const req = cancelRequests(frames)[0];
    expect(req, '必须下发 cancel_async_message').toBeTruthy();
    // 承重不变量：message_uuid 必须等于那条 steer 上行帧的 uuid
    expect((req!.request as { message_uuid?: string }).message_uuid).toBe(uuid);
    expect(String(req!.request_id)).toMatch(/^csc-/);

    as.handleLine(controlResponse(String(req!.request_id), { cancelled: true }));
    await expect(pending).resolves.toBe('cancelled');
    // 撤回成功：删台账 + 通知渲染层（reason:'user'），不冒充已消费。
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('consumed');
    expect(steerCancelled(events)).toEqual([{ type: 'steer.cancelled', messageId: 'q-1', reason: 'user' }]);
    expect(confirmed(events)).toHaveLength(0);
  });

  it('cancelled:false + command_lifecycle started → consumed（已进入当前回合，撤回失败）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    const pending = adapter.cancelSteer('q-1');
    const req = cancelRequests(frames)[0]!;

    // 回执只说明「命令已不在队列」，真正判决来自命运帧。
    as.handleLine(controlResponse(String(req.request_id), { cancelled: false }));
    as.handleLine(lifecycle(uuid, 'started'));
    await expect(pending).resolves.toBe('consumed');
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-1']);
    expect(steerCancelled(events)).toHaveLength(0);
  });

  it('cancelled:false 后命运帧 cancelled → cancelled（窗口内以命运帧为准）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    const pending = adapter.cancelSteer('q-1');
    const req = cancelRequests(frames)[0]!;

    as.handleLine(controlResponse(String(req.request_id), { cancelled: false }));
    as.handleLine(lifecycle(uuid, 'cancelled'));
    await expect(pending).resolves.toBe('cancelled');
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('consumed');
    expect(steerCancelled(events)).toEqual([{ type: 'steer.cancelled', messageId: 'q-1', reason: 'user' }]);
  });

  it('无 pending 登记 → consumed（无法撤回），且不向引擎发任何帧', async () => {
    const { session, adapter, frames } = makeAdapter();
    await armTurn(session);
    const before = frames().length;
    await expect(adapter.cancelSteer('never-steered')).resolves.toBe('consumed');
    expect(frames()).toHaveLength(before);
  });

  it('已 started（confirmed）→ consumed，不再向引擎发撤回请求', async () => {
    const { session, adapter, as, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'started'));
    const before = frames().length;
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('consumed');
    expect(frames(), '已消费的条目不再下发 cancel_async_message').toHaveLength(before);
  });

  it('★ prewait：命运帧 cancelled 先于 control_response → 立即 cancelled 并按引擎撤销通知', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    const pending = adapter.cancelSteer('q-1');
    as.handleLine(lifecycle(uuid, 'cancelled'));
    await expect(pending).resolves.toBe('cancelled');
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('consumed');
    expect(steerCancelled(events)).toEqual([{ type: 'steer.cancelled', messageId: 'q-1', reason: 'user' }]);
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(0);
  });

  it('回执缺 cancelled 标志 → unknown（不猜、不假装成功，台账保留）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    const pending = adapter.cancelSteer('q-1');
    const req = cancelRequests(frames)[0]!;
    as.handleLine(controlResponse(String(req.request_id), { ok: true }));
    await expect(pending).resolves.toBe('unknown');
    // 台账仍保留：后续 started 仍可命中确认
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
  });

  it('★ 写入失败 → unknown（不谎报撤回成功，条目留在台账）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    session.process()!.stdin.write = () => {
      throw new Error('EPIPE');
    };
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('unknown');
    // 条目仍在台账：后续命运帧 started 仍能触发确认
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
  });

  it('重复点击复用同一条在途请求（不重复下发 control_request）', async () => {
    const { session, adapter, as, frames } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const first = adapter.cancelSteer('q-1');
    const second = adapter.cancelSteer('q-1');
    expect(cancelRequests(frames)).toHaveLength(1);
    const req = cancelRequests(frames)[0]!;
    as.handleLine(controlResponse(String(req.request_id), { cancelled: true }));
    await expect(first).resolves.toBe('cancelled');
    await expect(second).resolves.toBe('cancelled');
  });

  it('dispose 兑现在途撤回等待器（unknown），不让 UI 永远转圈', async () => {
    const { session, adapter } = makeAdapter();
    await armTurn(session);
    await adapter.steer('补一句', undefined, 'q-1');
    const pending = adapter.cancelSteer('q-1');
    await session.dispose();
    await expect(pending).resolves.toBe('unknown');
  });

  it('started -> completed -> result：completed 先清 K8 账本后 result 仍保留 steerContinuation（stopReason=end_turn）', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    const t1 = await armTurn(session);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    // 注入回合启动并收到 steer，随后先到 command_lifecycle(completed) 再到 result
    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    await expect(adapter.steer('跟进', undefined, 'q-injected')).resolves.toBe(true);
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(lifecycle(uuid, 'started'));
    as.handleLine(lifecycle(uuid, 'completed'));
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));

    const ended = [...events].reverse().find((e) => e.type === 'turn.ended');
    expect(ended?.type === 'turn.ended' ? ended.stopReason : undefined).toBe('end_turn');
  });

  it('契约504：回合中止取消排队 steer 后，同代迟到 started 仍放行一次 steer.confirmed', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    const t1 = await armTurn(session);
    await adapter.steer('迟到命中', undefined, 'q-504');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', terminal_reason: 'aborted_streaming', is_error: true, usage: {} }));
    await t1.promise;

    expect(steerCancelled(events)).toContainEqual({ type: 'steer.cancelled', messageId: 'q-504', reason: 'engine' });
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-504']);
  });

  it('跨回合 completed 先于新 init 到达（turnId:0 哨兵态清账）：新 init 仍判 origin=user 且 result 不误落 background', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    const t1 = await armTurn(session);
    await adapter.steer('跨回合先 completed', undefined, 'q-cross-completed');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    // 回合 1 已结束、回合 2 init 未到前先后收到 started(->turnId:0) 与 completed
    as.handleLine(lifecycle(uuid, 'started'));
    as.handleLine(lifecycle(uuid, 'completed'));
    expect(confirmed(events)[0]!.turnId).toBe(0);

    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    const started2 = events.find((e) => e.type === 'turn.started' && e.turnId === 2);
    expect(started2?.type === 'turn.started' ? started2.origin : undefined).toBe('user');

    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    const ended2 = [...events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 2);
    expect(ended2?.type === 'turn.ended' ? ended2.stopReason : undefined).toBe('end_turn');
  });

  it('新 init（携带匹配 user_message_uuids）先于 started 到达：回合 2 标 origin=user 且 started 后正常 end_turn', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    const t1 = await armTurn(session);
    await adapter.steer('init 先于 started', undefined, 'q-init-first');
    const uuid = String(steerFrames(frames)[0]!.uuid);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    as.handleLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
        capabilities: ['msg_lifecycle_v1'],
        user_message_uuids: [uuid],
      }),
    );
    const started2 = events.find((e) => e.type === 'turn.started' && e.turnId === 2);
    expect(started2?.type === 'turn.started' ? started2.origin : undefined).toBe('user');

    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)[0]).toMatchObject({ messageId: 'q-init-first', turnId: 2 });

    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    const ended2 = [...events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 2);
    expect(ended2?.type === 'turn.ended' ? ended2.stopReason : undefined).toBe('end_turn');
  });

  it('两条跨回合 steer 合批进同一 init 后清零计数，后续自发 continuation 不误标 origin=user', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    const t1 = await armTurn(session);
    await adapter.steer('跨回合 1', undefined, 'q-batch-1');
    await adapter.steer('跨回合 2', undefined, 'q-batch-2');
    const u1 = String(steerFrames(frames)[0]!.uuid);
    const u2 = String(steerFrames(frames)[1]!.uuid);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    // 两条均于新 init 前完成 started(0)->completed(0)
    as.handleLine(lifecycle(u1, 'started'));
    as.handleLine(lifecycle(u1, 'completed'));
    as.handleLine(lifecycle(u2, 'started'));
    as.handleLine(lifecycle(u2, 'completed'));

    // 合批消费在一个 init（含或不含 user_message_uuids）
    as.handleLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
        capabilities: ['msg_lifecycle_v1'],
        user_message_uuids: [u1, u2],
      }),
    );
    const started2 = events.find((e) => e.type === 'turn.started' && e.turnId === 2);
    expect(started2?.type === 'turn.started' ? started2.origin : undefined).toBe('user');
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    const ended2 = [...events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 2);
    expect(ended2?.type === 'turn.ended' ? ended2.stopReason : undefined).toBe('end_turn');

    // 后续自发 continuation init（无新 steer）：不得被残留计数误标 user/end_turn
    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    const started3 = events.find((e) => e.type === 'turn.started' && e.turnId === 3);
    expect(started3?.type === 'turn.started' ? started3.origin : undefined).toBe('continuation');
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    const ended3 = [...events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 3);
    expect(ended3?.type === 'turn.ended' ? ended3.stopReason : undefined).toBe('background');
  });

  it('两条跨回合 steer 在无 user_message_uuids 的单次 init 消费后同样清零；分批 init 按 uuid 精准扣减', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    const t1 = await armTurn(session);
    await adapter.steer('无 uuid 批 1', undefined, 'q-nouuid-1');
    await adapter.steer('无 uuid 批 2', undefined, 'q-nouuid-2');
    const u1 = String(steerFrames(frames)[0]!.uuid);
    const u2 = String(steerFrames(frames)[1]!.uuid);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    as.handleLine(lifecycle(u1, 'started'));
    as.handleLine(lifecycle(u1, 'completed'));
    as.handleLine(lifecycle(u2, 'started'));
    as.handleLine(lifecycle(u2, 'completed'));

    // 不带 user_message_uuids 的 init 整批消费，随后自发 init 回归 continuation
    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    expect(events.find((e) => e.type === 'turn.started' && e.turnId === 2)).toMatchObject({ origin: 'user' });
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));

    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    expect(events.find((e) => e.type === 'turn.started' && e.turnId === 3)).toMatchObject({ origin: 'continuation' });
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect([...events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 3)).toMatchObject({
      stopReason: 'background',
    });

    // 分批按 uuid 依次消费两条：第一条 init 只消费 u1，第二条 init 消费 u2，第三条自发 init 回归 continuation
    const aSplit = makeAdapter();
    const tSplit = await armTurn(aSplit.session);
    await aSplit.adapter.steer('分批 1', undefined, 'q-split-1');
    await aSplit.adapter.steer('分批 2', undefined, 'q-split-2');
    const su1 = String(steerFrames(aSplit.frames)[0]!.uuid);
    const su2 = String(steerFrames(aSplit.frames)[1]!.uuid);
    aSplit.as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await tSplit.promise;
    aSplit.as.handleLine(lifecycle(su1, 'started'));
    aSplit.as.handleLine(lifecycle(su1, 'completed'));
    aSplit.as.handleLine(lifecycle(su2, 'started'));
    aSplit.as.handleLine(lifecycle(su2, 'completed'));

    aSplit.as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', capabilities: ['msg_lifecycle_v1'], user_message_uuids: [su1] }));
    expect(aSplit.events.find((e) => e.type === 'turn.started' && e.turnId === 2)).toMatchObject({ origin: 'user' });
    aSplit.as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect([...aSplit.events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 2)).toMatchObject({ stopReason: 'end_turn' });

    aSplit.as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', capabilities: ['msg_lifecycle_v1'], user_message_uuids: [su2] }));
    expect(aSplit.events.find((e) => e.type === 'turn.started' && e.turnId === 3)).toMatchObject({ origin: 'user' });
    aSplit.as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect([...aSplit.events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 3)).toMatchObject({ stopReason: 'end_turn' });

    aSplit.as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    expect(aSplit.events.find((e) => e.type === 'turn.started' && e.turnId === 4)).toMatchObject({ origin: 'continuation' });
    aSplit.as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect([...aSplit.events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 4)).toMatchObject({ stopReason: 'background' });

    // 复用旧 Turn1 已确认 uuid 不误匹配
    const a2 = makeAdapter();
    const t2 = await armTurn(a2.session);
    await a2.adapter.steer('旧回合内已消费', undefined, 'q-old-t1');
    const uOld = String(steerFrames(a2.frames)[0]!.uuid);
    a2.as.handleLine(lifecycle(uOld, 'started')); // 无 completed 墓碑保留，turnId=1
    a2.as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t2.promise;

    a2.as.handleLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
        capabilities: ['msg_lifecycle_v1'],
        user_message_uuids: [uOld],
      }),
    );
    expect(a2.events.find((e) => e.type === 'turn.started' && e.turnId === 2)).toMatchObject({ origin: 'continuation' });
    a2.as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect([...a2.events].reverse().find((e) => e.type === 'turn.ended' && e.turnId === 2)).toMatchObject({
      stopReason: 'background',
    });
  });
});

describe('ClaudeAdapter 停止与降级回执收口（turnInterruptOrigin）', () => {
  const steerCancelled = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'steer.cancelled' }> => e.type === 'steer.cancelled');

  it('cancel() 后 CLI 返回降级 success result：未消费 steer 在 turn.ended 前撤回，已确认 steer 不被重撤，且下一回合清零标志', async () => {
    const { session, adapter, as, events, frames } = makeAdapter();
    const t1 = await armTurn(session);
    await adapter.steer('已消费的那条', undefined, 'q-done');
    await adapter.steer('未消费的那条', undefined, 'q-pending');
    const [uDone] = steerFrames(frames).map((f) => String(f.uuid));

    // q-done 已真正进入回合
    as.handleLine(lifecycle(uDone!, 'started'));
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-done']);

    // 用户主动停止，随后 CLI 返回降级的 success result（非 interrupted）
    await adapter.cancel();
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    const cancelled = steerCancelled(events);
    expect(cancelled).toEqual([{ type: 'steer.cancelled', messageId: 'q-pending', reason: 'engine' }]);
    const cancelIdx = events.findIndex((e) => e.type === 'steer.cancelled' && e.messageId === 'q-pending');
    const endedIdx = events.findIndex((e) => e.type === 'turn.ended');
    expect(cancelIdx).toBeGreaterThanOrEqual(0);
    expect(endedIdx).toBeGreaterThan(cancelIdx);

    // 下一正常回合：turnInterruptOrigin 已清零，不会误撤未消费的纯文本排期 steer
    events.length = 0;
    const t2 = await armTurn(session, ['msg_lifecycle_v1'], 'turn-2');
    await adapter.steer('正常回合的 steer', undefined, 'q-next');
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t2.promise;
    expect(steerCancelled(events)).toHaveLength(0);
  });
});
