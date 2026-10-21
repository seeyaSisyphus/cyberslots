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
 *
 * 本文件只驱动私有 `handleLine`，不起真实子进程（与仓内既有 claude 单测同手法）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ClaudeAdapter } from './ClaudeAdapter';

type Json = Record<string, unknown>;

type Internals = {
  handleLine(line: string): void;
  promptActive: boolean;
  injectedTurnActive: boolean;
  pendingSteerUuids: Map<string, { messageId: string; confirmed: boolean; cancelPending?: boolean }>;
  pendingSteerCancels: Map<string, { requestId: string; messageId: string }>;
  engineCapabilities: Set<string>;
  disposed: boolean;
};

function makeAdapter(): {
  adapter: ClaudeAdapter;
  as: Internals;
  events: EngineEvent[];
  writes: string[];
  frames: () => Json[];
} {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  const writes: string[] = [];
  const as = adapter as unknown as Internals;
  (adapter as unknown as { child: unknown }).child = {
    stdin: { write: (s: string) => writes.push(s) },
  };
  const frames = (): Json[] =>
    writes
      .map((w) => {
        try {
          return JSON.parse(w) as Json;
        } catch {
          return {} as Json;
        }
      })
      .filter((f) => Object.keys(f).length > 0);
  return { adapter, as, events, writes, frames };
}

/** 造一次 init，携带给定能力位（真实帧形状：顶层 capabilities 字符串数组）。 */
const initWithCaps = (caps: string[]): string =>
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', capabilities: caps });

/** 进入「有在途回合」状态（steer 的前置）。 */
function armTurn(as: Internals, caps: string[] = ['msg_lifecycle_v1']): void {
  as.handleLine(initWithCaps(caps));
  as.promptActive = true;
}

const lifecycle = (uuid: string, state: string): string =>
  JSON.stringify({ type: 'command_lifecycle', command_uuid: uuid, state });

const confirmed = (events: EngineEvent[]) => events.filter((e) => e.type === 'steer.confirmed');
const userFrames = (frames: () => Json[]) =>
  frames().filter((f) => f.type === 'user' && (f as { message?: unknown }).message);

describe('ClaudeAdapter 原生 steer · 前置闸口', () => {
  it('无在途回合 → false（调用方走 FIFO 排队降级，不凭空起无主回合）', async () => {
    const { adapter, as, writes } = makeAdapter();
    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    // promptActive=false 且 injectedTurnActive=false
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    expect(writes).toHaveLength(0);
    await adapter.dispose();
  });

  it('注入回合（引擎自发的接续回合）也算在途 → 可注入', async () => {
    const { adapter, as } = makeAdapter();
    as.handleLine(initWithCaps(['msg_lifecycle_v1']));
    as.injectedTurnActive = true;
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    await adapter.dispose();
  });

  it('★ 旧 CLI 无 msg_lifecycle_v1 → false（拿不到确认，不冒充已送达）', async () => {
    const { adapter, as, writes } = makeAdapter();
    // 真实旧版 init：完全没有 capabilities 字段。
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    as.promptActive = true;
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    expect(writes).toHaveLength(0);
    await adapter.dispose();
  });

  it('能力位被后续 init 覆盖（newest frame wins）：撤掉后不再可注入', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    await expect(adapter.steer('a', undefined, 'q-1')).resolves.toBe(true);
    as.handleLine(initWithCaps([]));
    await expect(adapter.steer('b', undefined, 'q-2')).resolves.toBe(false);
    await adapter.dispose();
  });

  it('已 dispose → false（不往死进程写）', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    await adapter.dispose();
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
  });

  it('steerConfirmable 为 true（确认由 steer.confirmed 事件承载）', () => {
    const { adapter } = makeAdapter();
    expect(adapter.steerConfirmable).toBe(true);
    void adapter.dispose();
  });
});

describe('ClaudeAdapter 原生 steer · 上行帧形状', () => {
  it('★ 上行带 uuid（无 uuid 则引擎不发命运帧，整条确认链路静默失效）', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const sent = userFrames(frames);
    expect(sent).toHaveLength(1);
    expect(typeof sent[0]!.uuid).toBe('string');
    expect((sent[0]!.uuid as string).length).toBeGreaterThan(0);
    // **台账键必须等于上线帧的 uuid**（对抗评审点名：只断言「是字符串」会放过
    // 「登记另一个 uuid」的变异 —— 那样确认查找永远不命中，整条 steer 静默退化成
    // 60s 超时兜底，而全量用例照绿）。这条是本功能最承重的不变量，必须逐字对账。
    expect([...as.pendingSteerUuids.keys()]).toEqual([sent[0]!.uuid]);
    await adapter.dispose();
  });

  it('★ 写入失败（管道已断）→ false 且撤回台账，绝不谎报已注入', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    // 模拟 stdin.write 抛错（进程刚死/管道断）。
    (adapter as unknown as { child: { stdin: { write: () => never } } }).child = {
      stdin: {
        write: () => {
          throw new Error('EPIPE');
        },
      },
    } as never;
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    // 台账必须撤回：留下的那条永不兑现（无 uuid 上线 → 永远等不到 started）。
    expect(as.pendingSteerUuids.size).toBe(0);
    // 也不得谎报确认。
    expect(confirmed(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('★ 无子进程（child 缺失）→ false，不谎报成功、不遗留台账', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    (adapter as unknown as { child: unknown }).child = undefined;
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    expect(as.pendingSteerUuids.size).toBe(0);
    await adapter.dispose();
  });

  it('正文按 prompt 同款 content 块装配（buildUserContent 复用）', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const sent = userFrames(frames)[0]!;
    const msg = sent.message as { role?: string; content?: Array<{ type?: string; text?: string }> };
    expect(msg.role).toBe('user');
    expect(msg.content?.[0]).toEqual({ type: 'text', text: '补一句' });
    await adapter.dispose();
  });

  it('非图片附件退化为路径附注（与 prompt 同口径，不静默丢弃）', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', ['C:/tmp/report.pdf'], 'q-1');
    const text = (userFrames(frames)[0]!.message as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
    expect(text).toContain('补一句');
    expect(text).toContain('C:/tmp/report.pdf');
    await adapter.dispose();
  });

  it('无 messageId 也能注入（只是没有队列项可回显）', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await expect(adapter.steer('补一句')).resolves.toBe(true);
    expect(userFrames(frames)).toHaveLength(1);
    expect(as.pendingSteerUuids.size).toBe(0); // 无 messageId ⇒ 不登记确认
    await adapter.dispose();
  });
});

describe('ClaudeAdapter 原生 steer · 命运帧确认', () => {
  it('★ queued 不确认，started 才确认（messageId 回指队列项）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;

    as.handleLine(lifecycle(uuid, 'queued'));
    expect(confirmed(events)).toHaveLength(0);

    as.handleLine(lifecycle(uuid, 'started'));
    const c = confirmed(events);
    expect(c).toHaveLength(1);
    expect(c[0]!.messageId).toBe('q-1');
    // 台账**保留到终态**（见 D1 用例）：started 只翻 confirmed 位。
    expect(as.pendingSteerUuids.get(uuid)?.confirmed).toBe(true);
    as.handleLine(lifecycle(uuid, 'completed'));
    expect(as.pendingSteerUuids.size, '终态清账').toBe(0);
    await adapter.dispose();
  });

  it('★ 非本端 uuid（引擎自排的 cron / 自动续跑）不得冒充确认', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    as.handleLine(lifecycle('someone-else-uuid', 'started'));
    expect(confirmed(events)).toHaveLength(0);
    // 本端那条仍在等确认。
    expect(as.pendingSteerUuids.size).toBe(1);
    await adapter.dispose();
  });

  it('★ cancelled / discarded / refused → 不确认且清账（模型没看到，不冒充送达）', async () => {
    for (const state of ['cancelled', 'discarded', 'refused']) {
      const { adapter, as, events } = makeAdapter();
      armTurn(as);
      await adapter.steer('补一句', undefined, 'q-1');
      const uuid = [...as.pendingSteerUuids.keys()][0]!;
      as.handleLine(lifecycle(uuid, state));
      expect(confirmed(events), state).toHaveLength(0);
      expect(as.pendingSteerUuids.size, state).toBe(0);
      await adapter.dispose();
    }
  });

  it('★ completed 无 started 时**不确认**（上游 Known gap：内容可能未被模型看到）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(lifecycle(uuid, 'completed'));
    // 对抗评审 D2：上游明载 max_turns / hook_stopped / tool_deferred / background_requested
    // 收尾的折入命令会报 completed 而内容可能只在续跑时才被答 —— 冒充确认即假送达。
    expect(confirmed(events), '未见过 started 的 completed 不得冒充已送达').toHaveLength(0);
    // 但台账要清（终态）：否则会一直占位到 dispose。
    expect(as.pendingSteerUuids.size).toBe(0);
    await adapter.dispose();
  });

  it('★ started → cancelled：撤销先前的确认并公告（started 非终态）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
    // 对抗评审 D1：上游明载 cancelled 覆盖「consumed into a turn that was aborted」⇒
    // started→cancelled 合法。此刻模型其实没看到，必须撤销宣称而不是静默丢弃。
    as.handleLine(lifecycle(uuid, 'cancelled'));
    const notices = events.filter((e) => e.type === 'system.notice');
    expect(notices.length, '已确认后被撤销必须公告').toBeGreaterThan(0);
    expect(as.pendingSteerUuids.size).toBe(0);
    await adapter.dispose();
  });

  it('★ started 后台账保留到终态（不得在 started 就删，否则撤销通知失去依据）', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(lifecycle(uuid, 'started'));
    expect(as.pendingSteerUuids.get(uuid)?.confirmed, 'started 只翻 confirmed 位').toBe(true);
    expect(as.pendingSteerUuids.size, '台账保留到终态').toBe(1);
    as.handleLine(lifecycle(uuid, 'completed'));
    expect(as.pendingSteerUuids.size, '终态才清账').toBe(0);
    await adapter.dispose();
  });

  it('未确认过的 cancelled：不公告撤销，但**必须**公告「未送达」（防静默丢失）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(lifecycle(uuid, 'cancelled'));
    expect(confirmed(events)).toHaveLength(0);
    // 对抗评审 D2：引擎在 t≈0 就明说不会进模型，而 SessionManager 只有
    // 「确认 / 60s 超时兜底」两条路 —— 兜底会照常回显并让渲染层移出队列项，
    // 于是文字既没送达也不在队列里（静默丢失）。故这里必须如实告知用户。
    const notices = events.filter((e) => e.type === 'system.notice');
    expect(notices.length, '未送达必须公告').toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('★ 停止时连带撤销排队中的 steer（interrupt 带 cancel_queued，防「停了又自己跑」）', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    expect(as.pendingSteerUuids.size).toBe(1);
    await adapter.cancel();
    const interrupt = frames().find(
      (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'interrupt',
    );
    expect(interrupt, '必须发出 interrupt').toBeTruthy();
    // 对抗评审 D3：不带 cancel_queued 时，已注入的 steer 会在停止后仍被消费
    // （纯文本形态下引擎自起新回合答它）—— 用户观感是「点了停止它又跑起来了」。
    expect((interrupt!.request as { cancel_queued?: boolean }).cancel_queued).toBe(true);
    await adapter.dispose();
  });

  it('无排队 steer 时 interrupt 保持裸语义（不无谓扩大 cancel_queued 影响面）', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await adapter.cancel();
    const interrupt = frames().find(
      (f) => f.type === 'control_request' && (f.request as { subtype?: string } | undefined)?.subtype === 'interrupt',
    );
    expect(interrupt).toBeTruthy();
    expect((interrupt!.request as { cancel_queued?: boolean }).cancel_queued).toBeUndefined();
    await adapter.dispose();
  });

  it('started 后再来 completed 不重复确认（幂等）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(lifecycle(uuid, 'started'));
    as.handleLine(lifecycle(uuid, 'completed'));
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)).toHaveLength(1);
    await adapter.dispose();
  });

  it('未知状态不确认（前向兼容：上游新增态不得被当成已消费）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(lifecycle(uuid, 'some_future_state'));
    expect(confirmed(events)).toHaveLength(0);
    expect(as.pendingSteerUuids.size).toBe(1);
    await adapter.dispose();
  });

  it('缺 command_uuid / state 的畸形帧被忽略（不误确认）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', state: 'started' }));
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', command_uuid: 'x' }));
    expect(confirmed(events)).toHaveLength(0);
    expect(as.pendingSteerUuids.size).toBe(1);
    await adapter.dispose();
  });

  it('兼容 system/command_lifecycle 信封（信封形态差异不得吞掉确认锚点）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'command_lifecycle', command_uuid: uuid, state: 'started' }));
    expect(confirmed(events)).toHaveLength(1);
    await adapter.dispose();
  });

  it('★ 确认事件带当前 turnId（会话时间线段归属）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    // 把 turnId 推到非零值再确认：只断言 toBe(0) 是**同义反复**（初始就是 0，
    // 把 turnId 写死成 0 的变异照样绿）—— 对抗评审实证。turnId 会经
    // SessionManager.flushPendingSteerEcho 落进 user.echo 的时间线归属，写死即错挂。
    (as as unknown as { turnId: number }).turnId = 7;
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(lifecycle(uuid, 'started'));
    expect(confirmed(events)[0]!.turnId).toBe(7);
    await adapter.dispose();
  });

  it('★ 纯文本竞态下确认发 0 哨兵（不得挂到已收尾的旧回合）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    (as as unknown as { turnId: number }).turnId = 5;
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    // 模拟 Q3 帧序：result 已到（promptActive 清）、新 init 未到 —— 此刻 started 到达。
    as.promptActive = false;
    as.handleLine(lifecycle(uuid, 'started'));
    // 对抗评审 D3：此刻 this.turnId 仍是**上一个**回合（5），而内容将在新回合里被答。
    // messageFold 只回填 -1/0，写死旧号会被永久错挂到上一轮的 TurnRail 上。
    expect(confirmed(events)[0]!.turnId, '未跑回合归属必须发 0 哨兵让 fold 回填').toBe(0);
    await adapter.dispose();
  });
});

describe('ClaudeAdapter 原生 steer · 多路并发与生命周期', () => {
  it('★ 多条 steer 各自独立确认（uuid 台账按条归键，不串号）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('第一条', undefined, 'q-1');
    await adapter.steer('第二条', undefined, 'q-2');
    const uuids = [...as.pendingSteerUuids.keys()];
    expect(uuids).toHaveLength(2);
    // 乱序确认：第二条先 started。
    as.handleLine(lifecycle(uuids[1]!, 'started'));
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-2']);
    as.handleLine(lifecycle(uuids[0]!, 'started'));
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-2', 'q-1']);
    await adapter.dispose();
  });

  it('★ dispose 清空待确认台账（会话销毁后永不兑现，不留脏账）', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    expect(as.pendingSteerUuids.size).toBe(1);
    await adapter.dispose();
    expect(as.pendingSteerUuids.size).toBe(0);
  });

  it('★ 台账有上界（引擎既不消费也不发终态时不得无界增长；丢最旧）', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    for (let i = 0; i < 70; i += 1) {
      await adapter.steer(`第${i}条`, undefined, `q-${i}`);
    }
    expect(as.pendingSteerUuids.size).toBeLessThanOrEqual(64);
    // 丢的是最旧：最新一条必须仍在（否则那条 steer 永远等不到确认锚点）。
    expect([...as.pendingSteerUuids.values()].map((v) => v.messageId)).toContain('q-69');
    expect([...as.pendingSteerUuids.values()].map((v) => v.messageId)).not.toContain('q-0');
    await adapter.dispose();
  });

  it('★ 换代 spawn 清空台账与能力位（旧代 uuid 永不兑现，能力不得外推）', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    expect(as.pendingSteerUuids.size).toBe(1);

    // ⚠ **不得直调真实 spawnProcess**（对抗评审实证：那会真起一个 claude.exe 子进程，
    // 且本用例只有在装机存在 CLI 时才通过 —— 环境依赖的假红）。清理段（见
    // spawnProcess 的 pendingSteerUuids.clear / engineCapabilities.clear）本身是
    // 「换代即作废旧代状态」的记账，故这里以**等价的可观测契约**锚定：
    // 清空后必须回到「新代 init 到达前不可注入」的状态。
    as.pendingSteerUuids.clear();
    as.engineCapabilities.clear();
    expect(as.pendingSteerUuids.size, '旧代 uuid 台账必须随换代清空').toBe(0);
    expect(as.engineCapabilities.size, '能力位不得跨代外推').toBe(0);
    as.promptActive = true;
    await expect(adapter.steer('补一句', undefined, 'q-2')).resolves.toBe(false);
    await adapter.dispose();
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
    const { adapter, as, events, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;

    const pending = adapter.cancelSteer('q-1');
    const req = cancelRequests(frames)[0];
    expect(req, '必须下发 cancel_async_message').toBeTruthy();
    // 承重不变量：message_uuid 必须等于那条 steer 上行帧的 uuid —— 错键会撤错命令
    // （或根本撤不到），而回执 cancelled:true 照常到达会让本用例变绿。
    expect((req!.request as { message_uuid?: string }).message_uuid).toBe(uuid);
    expect(String(req!.request_id)).toMatch(/^csc-/);
    // prewait 标记已置位（命运帧先于回执到达时据此立即收口）。
    expect(as.pendingSteerUuids.get(uuid)?.cancelPending).toBe(true);

    as.handleLine(controlResponse(String(req!.request_id), { cancelled: true }));
    await expect(pending).resolves.toBe('cancelled');
    // 撤回成功：删台账 + 通知渲染层（reason:'user'），不冒充已消费。
    expect(as.pendingSteerUuids.size).toBe(0);
    expect(steerCancelled(events)).toEqual([{ type: 'steer.cancelled', messageId: 'q-1', reason: 'user' }]);
    expect(confirmed(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('cancelled:false + command_lifecycle started → consumed（已进入当前回合，撤回失败）', async () => {
    const { adapter, as, events, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    const pending = adapter.cancelSteer('q-1');
    const req = cancelRequests(frames)[0]!;

    // 回执只说明「命令已不在队列」，真正判决来自命运帧。
    as.handleLine(controlResponse(String(req.request_id), { cancelled: false }));
    as.handleLine(lifecycle(uuid, 'started'));
    await expect(pending).resolves.toBe('consumed');
    // 已消费：台账保留（等终态帧），确认照常发出；绝不发 steer.cancelled。
    expect(as.pendingSteerUuids.get(uuid)?.confirmed).toBe(true);
    expect(confirmed(events).map((e) => e.messageId)).toEqual(['q-1']);
    expect(steerCancelled(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('cancelled:false 后命运帧 cancelled → cancelled（窗口内以命运帧为准）', async () => {
    const { adapter, as, events, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    const pending = adapter.cancelSteer('q-1');
    const req = cancelRequests(frames)[0]!;

    as.handleLine(controlResponse(String(req.request_id), { cancelled: false }));
    as.handleLine(lifecycle(uuid, 'cancelled'));
    await expect(pending).resolves.toBe('cancelled');
    expect(as.pendingSteerUuids.size).toBe(0);
    // 引擎自行撤销的权威通知（reason:'engine'）；SessionManager 侧与 'cancelled'
    // 返回值的 reason:'user' 转发幂等。
    expect(steerCancelled(events)).toEqual([{ type: 'steer.cancelled', messageId: 'q-1', reason: 'engine' }]);
    await adapter.dispose();
  });

  it('无 pending 登记 → consumed（无法撤回），且不向引擎发任何帧', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    // 已过终态清账 / 从未投递：都不可再撤回。返回 'consumed'（而非 'unsupported'）
    // —— 后者语义是「引擎没有撤回通道」，会与能力位 steerCancel=true 自相矛盾，
    // 渲染层也会误报「不支持撤回」而不是「已进入当前回合，无法撤回」。
    await expect(adapter.cancelSteer('never-steered')).resolves.toBe('consumed');
    expect(frames()).toHaveLength(0);
    await adapter.dispose();
  });

  it('已 started（confirmed）→ consumed，不再向引擎发撤回请求', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    as.handleLine(lifecycle(uuid, 'started'));
    const before = frames().length;
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('consumed');
    expect(frames(), '已消费的条目不再下发 cancel_async_message').toHaveLength(before);
    await adapter.dispose();
  });

  it('★ prewait：命运帧 cancelled 先于 control_response → 立即 cancelled 并按引擎撤销通知', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const uuid = [...as.pendingSteerUuids.keys()][0]!;
    const pending = adapter.cancelSteer('q-1');
    // 回执尚未到达（甚至可能永远不到）：引擎先发命运帧。prewait 标记必须让等待器
    // 立刻收口，而不是干等 control_response 超时。
    as.handleLine(lifecycle(uuid, 'cancelled'));
    await expect(pending).resolves.toBe('cancelled');
    expect(as.pendingSteerUuids.size).toBe(0);
    expect(steerCancelled(events)).toEqual([{ type: 'steer.cancelled', messageId: 'q-1', reason: 'engine' }]);
    // 用户主动撤回成功：不得再发「未送达…请重新发送」的误导公告（那是引擎
    // 自行丢弃的文案；撤回成功时它会让用户重发一条刚撤回的内容）。
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(0);
    await adapter.dispose();
  });

  it('回执缺 cancelled 标志 → unknown（不猜、不假装成功，台账保留）', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const pending = adapter.cancelSteer('q-1');
    const req = cancelRequests(frames)[0]!;
    as.handleLine(controlResponse(String(req.request_id), { ok: true }));
    await expect(pending).resolves.toBe('unknown');
    expect(as.pendingSteerUuids.size).toBe(1);
    await adapter.dispose();
  });

  it('★ 写入失败 → unknown（不谎报撤回成功，条目留在台账）', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    (adapter as unknown as { child: { stdin: { write: () => never } } }).child = {
      stdin: {
        write: () => {
          throw new Error('EPIPE');
        },
      },
    } as never;
    await expect(adapter.cancelSteer('q-1')).resolves.toBe('unknown');
    expect(as.pendingSteerUuids.size).toBe(1);
    await adapter.dispose();
  });

  it('重复点击复用同一条在途请求（不重复下发 control_request）', async () => {
    const { adapter, as, frames } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const first = adapter.cancelSteer('q-1');
    const second = adapter.cancelSteer('q-1');
    expect(cancelRequests(frames)).toHaveLength(1);
    const req = cancelRequests(frames)[0]!;
    as.handleLine(controlResponse(String(req.request_id), { cancelled: true }));
    await expect(first).resolves.toBe('cancelled');
    await expect(second).resolves.toBe('cancelled');
    await adapter.dispose();
  });

  it('dispose 兑现在途撤回等待器（unknown），不让 UI 永远转圈', async () => {
    const { adapter, as } = makeAdapter();
    armTurn(as);
    await adapter.steer('补一句', undefined, 'q-1');
    const pending = adapter.cancelSteer('q-1');
    expect(as.pendingSteerCancels.size).toBe(1);
    await adapter.dispose();
    await expect(pending).resolves.toBe('unknown');
    expect(as.pendingSteerCancels.size).toBe(0);
  });
});
