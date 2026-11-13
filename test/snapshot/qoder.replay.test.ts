/**
 * Qoder 适配器会话回放 —— 把 `qodercli --acp` 的**真实 JSON-RPC 帧**经 `QoderAdapter`
 * 跑一遍，与 `expected.json` 逐字段比对。
 *
 * 与 `QoderAdapter.test.ts` 的分工：那个文件逐条验证「某个已知形态映射正确」；
 * 本文件验证「**整段回合**的事件序列没变」—— ACP 把 `session/update` 的枚举改名、
 * 工具卡帧换层、`stopReason` 换词，都会在这里表现为 expected.json 的 diff。
 *
 * 帧的来源有两个刻意的口径（写清楚，避免后人误以为夹具是原始 wire）：
 *   · `rpc:in` 的**通知/反向请求**是原始 ACP 帧（`{jsonrpc,method,params}`）；
 *   · `rpc:in` 的**请求回执**是录制器在 `channel.request()` 边界上记的
 *     `{method, result}` —— 传输层内部 `take(id)` 就把回执 resolve 掉了，**不会**经
 *     `onMessage` 转发，所以夹具里没有原始回执 id。回放按 method 队列配对。
 *
 * 无网络、无子进程（假通道）；`CS_SNAPSHOT=replay` 为 CI 默认。
 * 刷新期望：`CS_SNAPSHOT=refresh CS_SNAPSHOT_ALLOW_WRITE=1 npx vitest run test/snapshot/qoder.replay.test.ts`
 * （**先确认新行为正确**，否则快照就从回归防护退化成「把当前行为记成正确」）。
 */

import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { QoderAdapter } from '../../src/main/engine/qoder/QoderAdapter';
import { FakeQoderChannel } from '../../src/main/engine/qoder/fixtures/fakeChannel';
import { QoderTransportError } from '../../src/main/engine/qoder/QoderTransport';
import { assertRecordAllowed, listScenarios, readExpected, readMeta, readWireFrames, snapshotMode, writeExpected, type ScenarioRef } from './replay';

const ENGINE = 'qoder';

type Json = Record<string, unknown>;

interface Recorded {
  direction: 'in' | 'out';
  payload: Json;
}

/** 夹具既有 recorder 信封（`{channel,direction,payload}`），也可能出现裸帧。 */
function toRecords(frames: unknown[]): Recorded[] {
  const out: Recorded[] = [];
  for (const raw of frames) {
    const rec = raw as { channel?: unknown; direction?: unknown; payload?: unknown };
    if (typeof rec?.direction === 'string' && rec.payload !== undefined) {
      if (rec.direction !== 'in' && rec.direction !== 'out') continue;
      out.push({ direction: rec.direction, payload: rec.payload as Json });
      continue;
    }
    // 裸帧（理论上的旧产物）：只当作入站通知。
    out.push({ direction: 'in', payload: raw as Json });
  }
  return out;
}

function promptTextOf(params: unknown): string {
  const blocks = (params as { prompt?: Array<{ text?: unknown }> } | undefined)?.prompt;
  const text = blocks?.find((block) => typeof block?.text === 'string')?.text;
  return typeof text === 'string' && text.length > 0 ? text : 'replay prompt';
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * 归一化器：按录制顺序驱动真实适配器，收集它产出的引擎事件。
 *
 * 节拍规则（缺一就会死等或提前收尾）：
 *   1. `start()` 期间的 `initialize / session/new / session/set_model` 由 responder 按
 *      method 队列回执（夹具里就是那三条）；
 *   2. 走到 `out session/prompt` 才真正发起回合，**它的回执由本函数延后到**
 *      「所有入站 update 推完」再放行 —— 否则回合在正文到达前就 end_turn；
 *   3. `out session/cancel` 触发 `abort()`；`in session/prompt` 的 cancelled 回执
 *      是取消场景的终点。
 */
async function replayEvents(
  frames: unknown[],
  opts: { resumeSessionId?: string; calls?: string[] } = {},
): Promise<unknown[]> {
  const records = toRecords(frames);
  /** 夹具里的请求回执（按 method 排队；同一方法可能多次调用）。 */
  const responses = new Map<string, Json[]>();
  for (const record of records) {
    if (record.direction !== 'in') continue;
    const payload = record.payload;
    if (typeof payload.method !== 'string') continue;
    if (!('result' in payload) && !('error' in payload)) continue;
    const queue = responses.get(payload.method) ?? [];
    queue.push(payload);
    responses.set(payload.method, queue);
  }

  const events: EngineEvent[] = [];
  let releasePrompt: ((value: unknown) => void) | undefined;
  const promptResult = new Promise<unknown>((resolve) => {
    releasePrompt = resolve;
  });
  let releaseLoad: ((value: unknown) => void) | undefined;
  let rejectLoad: ((reason: unknown) => void) | undefined;
  const hasLoadResponse =
    opts.resumeSessionId !== undefined &&
    records.some(
      (record) =>
        record.direction === 'in' &&
        record.payload.method === 'session/load' &&
        ('result' in record.payload || 'error' in record.payload),
    );
  const loadResult = new Promise<unknown>((resolve, reject) => {
    releaseLoad = resolve;
    rejectLoad = reject;
  });

  const responder = (method: string): unknown => {
    // 回合请求由本函数控制放行时机（见节拍规则 2）；resume 的 session/load 等历史重放帧推完再落。
    if (method === 'session/prompt') return promptResult;
    if (method === 'session/load' && hasLoadResponse) return loadResult;
    const queue = responses.get(method);
    const recorded = queue?.shift();
    if (recorded === undefined) return {};
    if (recorded.error !== undefined) {
      const error = recorded.error as { code?: number; message?: string };
      throw new QoderTransportError(error.message ?? 'replay error', error.code);
    }
    return recorded.result ?? {};
  };
  /**
   * 通道必须由 `createChannel(options)` 现造：适配器把自己的 `onMessage` 传进来，
   * 忽略它就等于「推帧推给了空气」（第一版就这么写的，5 个场景都只收到启动投影）。
   */
  let channel: FakeQoderChannel | undefined;

  const adapter = new QoderAdapter(
    {
      cwd: '/tmp/proj',
      permissionMode: 'default',
      turnTimeoutMin: 10,
      ...(opts.resumeSessionId === undefined ? {} : { resumeSessionId: opts.resumeSessionId }),
      createChannel: (transport) => {
        channel = new FakeQoderChannel({
          onMessage: transport.onMessage,
          onExit: transport.onExit,
          respond: responder,
        });
        return channel;
      },
      probeVersion: () => '1.1.86',
      resolveSpawn: (args) => ({ command: 'qodercli', args }),
      isByokModel: () => false,
      byokProviderIds: [],
    },
    (event) => events.push(event),
  );

  const startPromise = adapter.start();
  if (!hasLoadResponse) {
    await startPromise;
  } else {
    await settle();
  }
  // 启动投影（models/modes/configOptions）来自 session/new + config_option_update，
  // 属于「同一段录制」的一部分：保留它们，才能抓住「模型/模式面被改坏」的漂移。
  const pendingTurns: Array<Promise<unknown>> = [];
  for (const record of records) {
    const payload = record.payload;
    if (record.direction === 'out') {
      const method = typeof payload.method === 'string' ? payload.method : undefined;
      if (method === 'session/prompt') {
        pendingTurns.push(adapter.prompt(promptTextOf(payload.params)).catch(() => undefined));
        await settle();
      } else if (method === 'session/cancel') {
        void adapter.cancel().catch(() => undefined);
        await settle();
      }
      continue;
    }
    const method = typeof payload.method === 'string' ? payload.method : undefined;
    if (method === undefined) continue;
    if ('result' in payload || 'error' in payload) {
      // 请求回执：除 prompt / load 外都已被 responder 消费；load 放行后等 start() 落完，再跑后续帧。
      if (method === 'session/prompt') {
        releasePrompt?.(payload.result ?? {});
      } else if (method === 'session/load' && hasLoadResponse) {
        if (payload.error !== undefined) {
          const error = payload.error as { code?: number; message?: string };
          rejectLoad?.(new QoderTransportError(error.message ?? 'replay error', error.code));
        } else {
          releaseLoad?.(payload.result ?? {});
        }
        await startPromise;
      }
      await settle();
      continue;
    }
    // 不写 `as never`：按 `JsonRpcNotification` / `JsonRpcRequest` 的联合类型直接构造，
    // 让 engine-compatibility-guard 的旁路计数保持为 0（新增旁路必须走公开面）。
    const recordedId = payload.id;
    if (typeof recordedId === 'number' || typeof recordedId === 'string') {
      channel?.push({ jsonrpc: '2.0', id: recordedId, method, params: payload.params });
    } else {
      channel?.push({ jsonrpc: '2.0', method, params: payload.params });
    }
    await settle();
  }
  // 兜底：录制里没有 load / prompt 回执时不要让用例挂死。
  releaseLoad?.({});
  await startPromise;
  releasePrompt?.({ stopReason: 'end_turn' });
  await Promise.all(pendingTurns);
  // 诊断输出：回放的**出站方法序列**（续接场景要断言真的走了 session/load）。
  if (opts.calls !== undefined) opts.calls.push(...(channel?.calls ?? []).map((call) => call.method));
  await adapter.dispose();

  // 墙钟字段不稳定（durationMs 是 Date.now 差值）：回放只比较语义，键与类型仍保留。
  return events.map((event) => {
    const copy = { ...event } as Record<string, unknown>;
    if ('durationMs' in copy) copy.durationMs = 0;
    return copy;
  });
}

/** 第一段 `session/new` 回执里的会话 id（resume 第二段的续接目标）。 */
function sessionIdOfPhase1(frames: unknown[]): string | undefined {
  for (const record of toRecords(frames)) {
    if (record.direction !== 'in') continue;
    const payload = record.payload;
    if (payload.method !== 'session/new') continue;
    const result = payload.result as { sessionId?: unknown } | undefined;
    if (typeof result?.sessionId === 'string' && result.sessionId.length > 0) return result.sessionId;
  }
  return undefined;
}

const scenarios = listScenarios(ENGINE);

describe(`qoder 适配器会话回放（${scenarios.length} 个场景）`, () => {
  it('场景目录非空（防夹具被误删后测试静默通过）', () => {
    expect(scenarios.length).toBeGreaterThan(0);
  });

  for (const scenario of scenarios) {
    const ref: ScenarioRef = { engine: ENGINE, scenario };

    it(`${scenario}：回合事件序列与录制期望一致`, async () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);
      const meta = readMeta(ref);
      expect(meta.normalizer, `${scenario}/snapshot.json 的 normalizer 与测试不符`).toBe('qoder.acp');
      expect(meta.protocolGen, `${scenario}/snapshot.json 缺少 protocolGen`).toBe('qoder.acp.v1');
      expect(meta.source, `${scenario} 必须是真机录制`).toBe('recorded');
      expect(meta.engineVersionSource, `${scenario} 的版本必须是 probe 证据`).toBe('probe');

      const allFrames = readWireFrames(ref);
      const phases = (meta as { phases?: Array<{ frames: number }> }).phases ?? [];
      // resume 是两段录制：只回放**第二段**（新进程 + session/load），第一段用于建会话与取 id。
      const phaseStart = phases.slice(0, -1).reduce((sum, phase) => sum + phase.frames, 0);
      const resumeSessionId = scenario === 'resume' ? sessionIdOfPhase1(allFrames) : undefined;
      const calls: string[] = [];
      const actual = await replayEvents(
        phases.length > 1 ? allFrames.slice(phaseStart) : allFrames,
        {
          ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
          calls,
        },
      );
      if (mode === 'refresh') {
        writeExpected(ref, actual);
        return;
      }
      if (mode === 'eval') return;
      expect(actual, `${scenario} 的事件序列漂移（确认新行为正确后再 refresh）`).toEqual(
        readExpected(ref),
      );

      const events = actual as Array<{ type: string; toolKind?: string; stopReason?: string; reason?: string }>;
      // 通用锚点：必须有回合收尾（空回放不算通过）。
      const ended = events.filter((event) => event.type === 'turn.ended');
      expect(ended.length, `${scenario} 没有回合收尾`).toBeGreaterThan(0);
      if (scenario === 'cancel') {
        expect(
          ended.some((event) => event.stopReason === 'cancelled'),
          'cancel 的终态必须是 cancelled',
        ).toBe(true);
      } else {
        expect(
          events.some((event) => event.type === 'text.delta'),
          `${scenario} 没有正文增量`,
        ).toBe(true);
      }
      if (scenario === 'edit') {
        const edits = events.filter((event) => event.type === 'tool.upsert' && event.toolKind === 'edit');
        expect(edits.length, 'edit 没有落编辑工具卡（toolKind 退化？）').toBeGreaterThan(0);
        // 终态更新不能把开卡 kind 冲回 other（契约：终态只能 merge，不可丢 kind）。
        const allTools = events.filter((event) => event.type === 'tool.upsert') as Array<{
          toolCallId?: string;
          toolKind?: string;
        }>;
        const lastCard = allTools.at(-1);
        expect(lastCard?.toolKind, 'edit 终态卡的 toolKind 不得退化成 other').toBe('edit');
      }
      if (scenario === 'shell') {
        const shells = events.filter((event) => event.type === 'tool.upsert' && event.toolKind === 'execute');
        expect(shells.length, 'shell 没有落命令工具卡').toBeGreaterThan(0);
        const allTools = events.filter((event) => event.type === 'tool.upsert') as Array<{
          toolCallId?: string;
          toolKind?: string;
        }>;
        expect(allTools.at(-1)?.toolKind, 'shell 终态卡的 toolKind 不得退化成 other').toBe('execute');
      }
      if (scenario === 'approval') {
        // 审批是**回合外的双向往返**：必须有非提问的 permission.request，且必须被结算
        // （只发不收 = 卡片永远停在等待态，用户点 X 也关不掉）。
        const asks = events.filter(
          (event) => event.type === 'permission.request' && (event as { isQuestion?: boolean }).isQuestion === false,
        );
        expect(asks.length, 'approval 没有非提问的 permission.request').toBeGreaterThan(0);
        expect(
          events.some((event) => event.type === 'permission.resolved'),
          'approval 的 permission 没有结算（permission.resolved 缺失）',
        ).toBe(true);
      }
      if (scenario === 'resume') {
        // 续接必须真的走 `session/load`，且**不得**重新 `session/new`（那就是新建而非续接）。
        expect(calls, 'resume 第二段没有发 session/load（等于新建了会话）').toContain('session/load');
        expect(calls, 'resume 第二段不该再发 session/new').not.toContain('session/new');
        // 续接失败会降级成新建（`session.meta{resumeDowngraded:true}`）—— 出现即视为没续上。
        expect(
          events.some(
            (event) =>
              event.type === 'session.meta' &&
              (event as { patch?: { resumeDowngraded?: boolean } }).patch?.resumeDowngraded === true,
          ),
          'resume 走了降级新建路径',
        ).toBe(false);
      }
      if (scenario === 'subagent') {
        // ACP 的子代理派发就是一张 `toolKind:'task'` 的卡（pending → in_progress → completed）。
        // 工具名走 `title`（人类可读文本，可能带文件名），脱敏后不可读 —— 所以断言只认
        // toolKind 与状态推进，不认名字（认名字会逼着去放开 title 的脱敏）。
        const cards = events.filter(
          (event) => event.type === 'tool.upsert' && (event as { toolKind?: string }).toolKind === 'task',
        ) as Array<{ status?: string }>;
        expect(cards.length, 'subagent 没有落 task 工具卡').toBeGreaterThan(0);
        expect(
          cards.some((card) => card.status === 'completed'),
          'subagent 的 task 卡没有收成 completed（终态丢了？）',
        ).toBe(true);
      }
    });
  }
});
