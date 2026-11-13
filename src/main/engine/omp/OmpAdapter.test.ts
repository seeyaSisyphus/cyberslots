/**
 * OmpAdapter 核心单测（prompt 收口 / 取消与审批档 / 计划模式 no-op / 逐消息用量 /
 * 子代理卡关键判据 / 宿主工具桥往返 / 审批 select 映射）。
 *
 * 框架：**不经真实子进程** —— 直调私有 `handleFrame` 驱动帧流，并把 `transport` 换成
 * 记录出站帧的假对象（与 `OmpAdapter.ui.test.ts` / `OmpAdapter.subagent.test.ts`
 * 同一手法）。帧样本取自 `./fixtures/rpcSamples`（探针原始帧的脱敏副本，代码不引用 `.dev`）。
 *
 * 钉住的契约：
 *   · `prompt` 的终局信号是 `prompt_result`（ack 不是终局）；被拒 prompt 的「双 response +
 *     prompt_result{error}」按 error 收口；空载荷（无正文无图片）前置拦截；
 *   · `cancel()` 先撤挂起输入再发协议中断；`setMode` 跨审批档才重启（按会话文件路径恢复）；
 *   · `setPlanMode` 诚实 no-op（不下发、不 respawn、planMode 恒 false）；
 *   · 逐消息 usage = **增量**（禁差分）——两帧相同用量必须累加；
 *   · 子代理卡 8 字段抽样 + `<task-result>` 匹配键 = id；task 工具卡工具名取自帧 `toolName`
 *     （**不是** `rawInput.name` 实例名 —— omp ACP 已知坑）；
 *   · 宿主工具桥回合制往返与未注册时的显式 isError；
 *   · 审批 select → `permission.request`（引擎选项族逐项映射，含 18.14 session 变体）
 *     与应答原样回填；
 *   · `message_end` 里 `narration:true` 的思考块 → `thinking.promote`（倒序、带 messageId）；
 *   · `prompt_result.error` 的 `retryable`/`code`/`httpStatus` 原样进错误事件。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

/** omp 模型目录桩（`fetchOmpCatalogCached` 可变）：恢复路径的模型兜底用例按需改写。 */
const catalogState = vi.hoisted(() => ({ models: [] as Array<Record<string, unknown>> }));
vi.mock('./identity', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./identity')>();
  return { ...orig, fetchOmpCatalogCached: async () => ({ models: catalogState.models }) };
});

import type { EngineEvent, PermissionMode } from '@shared/types';
import { parseCompaction } from '@shared/compaction';

import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import {
  assistantMessageEnd,
  asyncResultEnvelope,
  bashApprovalSelect,
  editApprovalSelect,
  promptRejectResponse,
  promptResultError,
  promptResultOk,
  subagentLifecycle,
  subagentProgress,
  writeApprovalSelect,
} from './fixtures/rpcSamples';
import { OmpAdapter, approvalBucket, buildOmpArgs } from './OmpAdapter';

type Json = Record<string, unknown>;

interface FakeTransport {
  sent: Json[];
  requests: Json[];
  disposed: number;
  readonly maxOutboundBytes: number;
  send(frame: Json): void;
  request(command: Json): Promise<Json>;
  newId(): string;
  dispose(reason?: Error): Promise<void>;
}

type AdapterInternals = {
  handleFrame(frame: Json): void;
  transport: FakeTransport | undefined;
  engineSessionId: string;
  activeTurn: { id: number; host: boolean; startedAt: number; backgroundPending: boolean } | undefined;
  overrideResumePath: string | undefined;
  approvalMode: {
    beforePrompt(): Promise<void> | undefined;
    noteSpawned(mode: PermissionMode): void;
  };
  spawnEngine: () => Promise<PermissionMode>;
  hostTools: unknown;
  modelEfforts: string[] | undefined;
  ensureResumeModel(): Promise<void>;
  spawnOptions(): { modelId?: string; resumeSessionId?: string; permissionMode: PermissionMode };
  bgLedger: { alive: number; pending: number; hasPending(): boolean };
  turnWatchdog: { resume(): void };
  applyThinkingLevel(effort: string): Promise<void>;
  refreshContextUsage(origin: undefined): Promise<number | undefined>;
  onTurnWatchdogKill(): void;
  sendHostToolResult(id: string, outcome: Json): void;
};

function makeAdapter(opts: Json = {}): {
  adapter: OmpAdapter;
  as: AdapterInternals;
  events: EngineEvent[];
  transport: FakeTransport;
} {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.', ...opts }, (e) => events.push(e));
  let seq = 0;
  const transport: FakeTransport = {
    sent: [],
    requests: [],
    disposed: 0,
    get maxOutboundBytes() {
      return 1024 * 1024;
    },
    send(frame) {
      this.sent.push(frame);
    },
    async request(command) {
      transport.requests.push(command);
      return { success: true, data: {} };
    },
    newId() {
      seq += 1;
      return `p${seq}`;
    },
    async dispose() {
      transport.disposed += 1;
    },
  };
  const as = adapter as unknown as AdapterInternals;
  as.transport = transport;
  as.approvalMode.noteSpawned(as.spawnOptions().permissionMode);
  return { adapter, as, events, transport };
}

/** 让已被调起的异步链路（request → pendingPrompt 建立）跑完。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type TurnEnded = Extract<EngineEvent, { type: 'turn.ended' }>;
type ModesUpdate = Extract<EngineEvent, { type: 'modes.update' }>;
type PermRequest = Extract<EngineEvent, { type: 'permission.request' }>;
type ToolUpsert = Extract<EngineEvent, { type: 'tool.upsert' }>;
type ThinkingUpdate = Extract<EngineEvent, { type: 'thinking.update' }>;

const turnEnds = (events: EngineEvent[]): TurnEnded[] =>
  events.filter((e): e is TurnEnded => e.type === 'turn.ended');
const modesUpdates = (events: EngineEvent[]): ModesUpdate[] =>
  events.filter((e): e is ModesUpdate => e.type === 'modes.update');
const permRequests = (events: EngineEvent[]): PermRequest[] =>
  events.filter((e): e is PermRequest => e.type === 'permission.request');
const toolCards = (events: EngineEvent[], toolCallId: string): ToolUpsert[] =>
  events.filter((e): e is ToolUpsert => e.type === 'tool.upsert' && e.toolCallId === toolCallId);
const uiResponses = (transport: FakeTransport): Json[] =>
  transport.sent.filter((f) => f.type === 'extension_ui_response');

// --------------------------------------------------------------- prompt 收口

describe('OmpAdapter prompt 收口', () => {
  it('ack 之后等 prompt_result 才收口（终局信号 = prompt_result，非 ack）', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    const p = adapter.prompt('hello');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);
    expect(events.some((e) => e.type === 'turn.started')).toBe(true);
    expect(turnEnds(events)).toHaveLength(0); // ack 已到，但回合未收

    as.handleFrame(promptResultOk(promptId));
    await p;
    expect(turnEnds(events)).toHaveLength(1);
    expect(turnEnds(events)[0]!.stopReason).toBe('end_turn');
    void adapter.dispose();
  });

  it('无审批重启工作时 prompt 在首个 await 前同步投递', async () => {
    const { adapter, as, transport } = makeAdapter();
    const p = adapter.prompt('sync');
    const request = transport.requests.find((r) => r.type === 'prompt');

    expect(request).toBeDefined();
    as.handleFrame(promptResultOk(String(request!.id)));
    await p;
    void adapter.dispose();
  });

  it('prompt_result 只认当前 prompt 的 id（迟到/无主收据被过滤，不误收回合）', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    const p = adapter.prompt('hi');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    as.handleFrame(promptResultOk('p-other'));
    expect(turnEnds(events)).toHaveLength(0);
    as.handleFrame(promptResultOk(promptId));
    await p;
    expect(turnEnds(events)).toHaveLength(1);
    void adapter.dispose();
  });

  it('空载荷前置拦截：无正文且无图片 → 拒发（不下发命令、不开回合）', async () => {
    const { adapter, events, transport } = makeAdapter();
    await expect(adapter.prompt('   ')).rejects.toThrow();
    expect(transport.requests.some((r) => r.type === 'prompt')).toBe(false);
    expect(events.some((e) => e.type === 'turn.started')).toBe(false);
    void adapter.dispose();
  });

  it('被拒 prompt：双 response（ack 即拒）+ prompt_result{error} → 按 error 收口并出 provider 错', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    // 首个 response（被 request 兑现的 ack）即被拒形态；第二个 response 是无主帧事件。
    transport.request = async (command) => {
      transport.requests.push(command);
      return command.type === 'prompt' ? promptRejectResponse(String(command.id)) : { success: true, data: {} };
    };
    const p = adapter.prompt('boom');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    // 无主 response（success:true 的第二帧）不得结束回合
    as.handleFrame({ id: promptId, type: 'response', command: 'prompt', success: true });
    expect(turnEnds(events)).toHaveLength(0);

    as.handleFrame(promptResultError(promptId));
    await p;
    expect(turnEnds(events)[0]!.stopReason).toBe('error');
    expect(events.some((e) => e.type === 'error' && e.source === 'provider')).toBe(true);
    void adapter.dispose();
  });
});

// --------------------------------------------------------------------- cancel

describe('OmpAdapter cancel 与审批档', () => {
  it('cancel() 先撤挂起审批（显式回 cancelled）再发协议中断', async () => {
    const { adapter, as, transport } = makeAdapter();
    as.handleFrame(bashApprovalSelect('req-1', 'echo a'));
    await adapter.cancel();
    expect(uiResponses(transport)[0]).toEqual({ type: 'extension_ui_response', id: 'req-1', cancelled: true });
    expect(transport.requests[0]).toMatchObject({ type: 'abort_and_restore_queue' });
    void adapter.dispose();
  });

  it('setPlanMode 诚实 no-op：不下发引擎动作、不 respawn、planMode 恒 false', async () => {
    const { adapter, events, transport } = makeAdapter({ permissionMode: 'yolo' });
    await adapter.setPlanMode(true);
    await adapter.setPlanMode(false);
    expect(transport.requests).toHaveLength(0);
    expect(transport.sent).toHaveLength(0);
    expect(transport.disposed).toBe(0);
    const modes = modesUpdates(events);
    expect(modes.length).toBeGreaterThanOrEqual(2);
    expect(modes.every((m) => m.planMode === false)).toBe(true);
    expect(modes.every((m) => m.current === 'yolo')).toBe(true);
    void adapter.dispose();
  });

  it('setMode 审批档映射单一真源：档位 → bucket → spawn flag', () => {
    expect(approvalBucket('default')).toBe('ask');
    expect(approvalBucket('auto')).toBe('write');
    expect(approvalBucket('yolo')).toBe('yolo');
    const args = (m: PermissionMode) => buildOmpArgs({ cwd: '.', permissionMode: m });
    expect(args('default')).toEqual(expect.arrayContaining(['--mode', 'rpc-ui', '--approval-mode', 'always-ask', '--no-extensions']));
    expect(args('auto')).toEqual(expect.arrayContaining(['--approval-mode', 'write']));
    expect(args('yolo')).toContain('--auto-approve');
    expect(args('yolo')).not.toContain('--approval-mode');
  });

  it('无会话时不 respawn，仅广播 modes.update', async () => {
    const { adapter, events, transport } = makeAdapter();
    await adapter.setMode('auto');
    expect(transport.disposed).toBe(0);
    expect(modesUpdates(events).at(-1)!.current).toBe('auto');
    void adapter.dispose();
  });

  it('跨审批档且有会话 → 换参数重启进程并按会话文件路径精确恢复', async () => {
    const { adapter, as, transport } = makeAdapter();
    as.engineSessionId = '/tmp/omp-fixture/session.jsonl';
    // 真实 spawnEngine 会挂接新传输；stub 必须同构（否则重启后的会话级握手无传输可用）。
    const spawn = vi.fn(async () => {
      as.transport = transport;
      as.approvalMode.noteSpawned(as.spawnOptions().permissionMode);
      return as.spawnOptions().permissionMode;
    });
    as.spawnEngine = spawn;
    await adapter.setMode('yolo');
    expect(transport.disposed).toBe(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(as.overrideResumePath).toBe('/tmp/omp-fixture/session.jsonl');
    const args = buildOmpArgs({ cwd: '.', ...as.spawnOptions() });
    expect(args).toContain('--auto-approve');
    expect(args).not.toContain('always-ask');
    void adapter.dispose();
  });

  it('在途回合切 yolo：不取消、等待期审批放行，回合收尾后才按新档重启', async () => {
    const { adapter, as, events, transport } = makeAdapter({ permissionMode: 'default' });
    as.engineSessionId = '/tmp/omp-fixture/session.jsonl';
    as.activeTurn = { id: 1, host: false, startedAt: Date.now(), backgroundPending: false };
    const spawn = vi.fn(async () => {
      as.transport = transport;
      as.approvalMode.noteSpawned(as.spawnOptions().permissionMode);
      return as.spawnOptions().permissionMode;
    });
    as.spawnEngine = spawn;

    as.handleFrame(bashApprovalSelect('req-before-switch', 'echo before'));
    await adapter.setMode('yolo');

    expect(spawn).not.toHaveBeenCalled();
    expect(transport.disposed).toBe(0);
    expect(transport.requests.some((r) => r.type === 'abort' || r.type === 'abort_and_restore_queue')).toBe(false);
    expect(turnEnds(events)).toHaveLength(0);
    expect(uiResponses(transport)).toContainEqual({ type: 'extension_ui_response', id: 'req-before-switch', value: 'Approve' });

    as.handleFrame(bashApprovalSelect('req-after-switch', 'echo after'));
    expect(uiResponses(transport)).toContainEqual({ type: 'extension_ui_response', id: 'req-after-switch', value: 'Approve' });
    expect(permRequests(events).some((r) => r.requestId === 'req-after-switch')).toBe(false);

    as.handleFrame({ type: 'session_settled' });
    await as.approvalMode.beforePrompt();

    expect(turnEnds(events)).toHaveLength(1);
    expect(turnEnds(events)[0]!.stopReason).toBe('background');
    expect(transport.disposed).toBe(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    const args = buildOmpArgs({ cwd: '.', ...as.spawnOptions() });
    expect(args).toContain('--auto-approve');
    expect(args).not.toContain('always-ask');
    void adapter.dispose();
  });

  it('回合收尾后的下一条 prompt 等审批档重启完成再投递', async () => {
    const { adapter, as, transport } = makeAdapter({ permissionMode: 'default' });
    as.engineSessionId = '/tmp/omp-fixture/session.jsonl';
    as.activeTurn = { id: 1, host: false, startedAt: Date.now(), backgroundPending: false };
    let releaseSpawn: (() => void) | undefined;
    const spawn = vi.fn(
      () =>
        new Promise<PermissionMode>((resolve) => {
          releaseSpawn = () => {
            as.transport = transport;
            as.approvalMode.noteSpawned(as.spawnOptions().permissionMode);
            resolve(as.spawnOptions().permissionMode);
          };
        }),
    );
    as.spawnEngine = spawn;

    await adapter.setMode('yolo');
    as.handleFrame({ type: 'session_settled' });
    await flush();
    const continued = adapter.prompt('continue');
    await flush();

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(transport.requests.some((r) => r.type === 'prompt')).toBe(false);
    releaseSpawn?.();
    await as.approvalMode.beforePrompt();
    await flush();
    const promptRequest = transport.requests.find((r) => r.type === 'prompt');
    expect(promptRequest).toBeDefined();
    as.handleFrame(promptResultOk(String(promptRequest!.id)));
    await continued;
    void adapter.dispose();
  });

  it('effort 准备期间切档会等 prompt 收尾后再重启，不向旧进程投递', async () => {
    const { adapter, as, transport } = makeAdapter({ permissionMode: 'default' });
    as.engineSessionId = '/tmp/omp-fixture/session.jsonl';
    let releaseThinking: (() => void) | undefined;
    transport.request = async (command) => {
      transport.requests.push(command);
      if (command.type === 'set_thinking_level') {
        await new Promise<void>((resolve) => {
          releaseThinking = resolve;
        });
      }
      return { success: true, data: {} };
    };
    const spawn = vi.fn(async () => {
      as.transport = transport;
      as.approvalMode.noteSpawned(as.spawnOptions().permissionMode);
      return as.spawnOptions().permissionMode;
    });
    as.spawnEngine = spawn;

    const running = adapter.prompt('effort race', undefined, 'max');
    await flush();
    await adapter.setMode('yolo');
    expect(spawn).not.toHaveBeenCalled();

    releaseThinking?.();
    await flush();
    const request = transport.requests.find((r) => r.type === 'prompt');
    expect(request).toBeDefined();
    as.handleFrame(promptResultOk(String(request!.id)));
    await running;
    await as.approvalMode.beforePrompt();

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(transport.disposed).toBe(1);
    void adapter.dispose();
  });
});

describe('OmpAdapter 上下文水位代际', () => {
  it('fallback 在途时换代，不把正常销毁记成 context-usage-unavailable', async () => {
    const { adapter, as, transport } = makeAdapter();
    let rejectState: ((err: Error) => void) | undefined;
    transport.request = async (command) => {
      transport.requests.push(command);
      if (command.type === 'get_session_stats') throw new Error('missing');
      if (command.type === 'get_state') {
        return new Promise<Json>((_, reject) => {
          rejectState = reject;
        });
      }
      return { success: true, data: {} };
    };
    const audit = vi.spyOn(compatAudit, 'record');
    audit.mockClear();

    const reading = as.refreshContextUsage(undefined);
    await flush();
    as.transport = undefined;
    rejectState?.(new Error('disposed'));

    await expect(reading).resolves.toBeUndefined();
    expect(audit).not.toHaveBeenCalled();
    audit.mockRestore();
    void adapter.dispose();
  });

  it('assistant message_end 后立即刷新，不等 prompt_result 收尾', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    transport.request = async (command) => {
      transport.requests.push(command);
      return command.type === 'get_session_stats'
        ? { success: true, data: { contextUsage: { tokens: 64_300, contextWindow: 1_000_000 } } }
        : { success: true, data: {} };
    };
    const running = adapter.prompt('live context');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    as.handleFrame(assistantMessageEnd({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }));
    await flush();

    expect(turnEnds(events)).toHaveLength(0);
    expect(events.filter((e) => e.type === 'usage.update').at(-1)).toMatchObject({ used: 64_300, size: 1_000_000 });
    as.handleFrame(promptResultOk(promptId));
    await running;
    void adapter.dispose();
  });

  it('回合内读取与收尾读取乱序返回时，旧水位不得覆盖新水位', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    const pending: Array<(frame: Json) => void> = [];
    transport.request = async (command) => {
      transport.requests.push(command);
      if (command.type === 'get_session_stats') {
        return new Promise<Json>((resolve) => pending.push(resolve));
      }
      return { success: true, data: {} };
    };
    const running = adapter.prompt('out of order');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    as.handleFrame(assistantMessageEnd({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }));
    expect(pending).toHaveLength(1);
    as.handleFrame(promptResultOk(promptId));
    expect(pending).toHaveLength(2);

    pending[1]!({ success: true, data: { contextUsage: { tokens: 80_000, contextWindow: 1_000_000 } } });
    await flush();
    pending[0]!({ success: true, data: { contextUsage: { tokens: 64_300, contextWindow: 1_000_000 } } });
    await flush();

    expect(events.filter((e) => e.type === 'usage.update').at(-1)).toMatchObject({ used: 80_000, size: 1_000_000 });
    await running;
    void adapter.dispose();
  });
});

// --------------------------------------------------------------------- 用量

describe('OmpAdapter 逐消息用量（增量口径）', () => {
  it('两帧相同 usage 必须累加（禁差分回归锚点）且按 provider/model 分账', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    const p = adapter.prompt('hi');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    // 真机形态：cacheRead(7296) > input(185) → 出口归一 input += cache。
    const perCall = { input: 185, output: 196, cacheRead: 7296, cacheWrite: 0 };
    as.handleFrame(assistantMessageEnd(perCall));
    as.handleFrame(assistantMessageEnd(perCall));
    as.handleFrame(promptResultOk(promptId));
    await p;

    const usage = turnEnds(events)[0]!.usage!;
    expect(usage.inputTokens).toBe((185 + 7296) * 2); // 差分实现会给 0（第二帧被抵消）
    expect(usage.cachedInputTokens).toBe(7296 * 2);
    expect(usage.outputTokens).toBe(196 * 2);
    expect(usage.apiCalls).toBe(2);
    expect(usage.byModel?.[0]).toMatchObject({ model: 'wb/deepseek-v4.1-flash', inputTokens: (185 + 7296) * 2 });
    void adapter.dispose();
  });
});

// ------------------------------------------------------------------- 子代理

describe('OmpAdapter 子代理卡关键判据', () => {
  it('lifecycle + progress → 卡：8 字段抽样 + <task-result> 键 = id', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(subagentLifecycle());
    as.handleFrame(subagentProgress());

    const cards = toolCards(events, 'call_1');
    const open = cards[0]!;
    expect(open.toolName).toBe('task');
    expect(open.toolKind).toBe('task');
    expect(open.status).toBe('in_progress');
    expect(cards.some((c) => c.content?.background === true)).toBe(true);

    const withPrompt = cards.find((c) => c.content?.taskPrompt !== undefined);
    expect(withPrompt?.content?.taskPrompt).toBe('Reply with SUB_OK');
    expect(withPrompt?.content?.taskPromptTruncated).toBe(false);

    const withStats = cards.find((c) => c.content?.subagent?.stats !== undefined);
    expect(withStats?.content?.subagent?.agentType).toBe('task');
    expect(withStats?.content?.subagent?.model).toBe('wb/deepseek-v4.1-flash:max');
    expect(withStats?.content?.subagent?.stats?.totalTokens).toBe(5384);

    // 结果落点：`<task-result>` 以 **id** 为匹配键（不是 agent 角色名）
    as.handleFrame(asyncResultEnvelope('SubOk', 'SUB_OK'));
    expect(toolCards(events, 'call_1').at(-1)!.content?.text).toBe('SUB_OK');
    void adapter.dispose();
  });

  it('task 工具卡工具名取自帧 toolName，不从 rawInput.name（实例名）反推', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_7',
      toolName: 'task',
      args: { tasks: [{ task: 'Reply with SUB_OK' }], rawInput: { name: 'instance-7' } },
    });
    const card = toolCards(events, 'call_7')[0]!;
    expect(card.toolName).toBe('task'); // 帧 toolName，而非 rawInput.name
    expect(card.content?.taskPrompt).toBe('Reply with SUB_OK'); // 任务书取自结构化 tasks[].task
    void adapter.dispose();
  });

  it('★ read 标题取 args.path（含行区间）：同文件全文 + 区间可区分', () => {
    // 旧实现标题取结果首行 `[path#hash]`（不含区间）→ 两次读取显示成同一行。
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_r1',
      toolName: 'read',
      args: { path: 'src/a.ts:1-100' },
      intent: 'Read src/a.ts',
    });
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_r2',
      toolName: 'read',
      args: { path: 'src/a.ts:101-200' },
      intent: 'Read src/a.ts',
    });
    // intent 在场也必须让位给 args.path（否则同文件不同区间又同名）。
    expect(toolCards(events, 'call_r1')[0]!.title).toBe('src/a.ts:1-100');
    expect(toolCards(events, 'call_r2')[0]!.title).toBe('src/a.ts:101-200');

    // 后续 update/end 的结果首行是 `[path#hash]`（无区间）：标题必须保持冻结，
    // 否则卡头会在真实序列里被覆盖回旧形态。
    const envelope = { content: [{ type: 'text', text: '[src/a.ts#ABCD]\n1:const a = 1;' }] };
    as.handleFrame({ type: 'tool_execution_update', toolCallId: 'call_r1', toolName: 'read', partialResult: envelope });
    as.handleFrame({ type: 'tool_execution_end', toolCallId: 'call_r1', toolName: 'read', result: envelope });
    const titles = toolCards(events, 'call_r1')
      .map((c) => c.title)
      .filter((t): t is string => t !== undefined);
    expect(titles.at(-1)).toBe('src/a.ts:1-100');
    void adapter.dispose();
  });

  it('★ 单发 task：标题取 intent 并冻结，轮转的 Running agent 进度行不得覆盖', () => {
    // 2026-10-17 用户实测：一个 task 调用派发子代理时，引擎的 partial 文本可能轮转
    // （"Running agent A..." → "Running agent B..."）。旧实现每帧把首行写进卡标题
    // → 卡头在两个名字之间快速闪动。标题真源 = start 帧的 intent。
    // **N>1 批量派发已改为一成员一张卡（父卡抑制）**，本用例守 N<=1 的父卡路径。
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_8',
      toolName: 'task',
      args: { tasks: [{ task: 'A' }] },
      intent: 'Dispatching adversarial reviews',
    });
    const partial = (text: string): Json => ({
      type: 'tool_execution_update',
      toolCallId: 'call_8',
      toolName: 'task',
      partialResult: { content: [{ type: 'text', text }] },
    });
    as.handleFrame(partial('Running agent RootCauseSweep...'));
    as.handleFrame(partial('Running agent PredicateAttack...'));
    const titles = toolCards(events, 'call_8').map((c) => c.title);
    expect(titles[0]).toBe('Dispatching adversarial reviews');
    expect(titles.slice(1)).toEqual([undefined, undefined]); // 不覆盖 → 卡头不闪
    void adapter.dispose();
  });

  it('★ 批量派发：卡上聚合运行中的子代理 ids；一个终态后只剩其余的', () => {
    // 取消按钮按 `content.subagent.ids` 寻址（一张卡可能聚合批量派发的多个子代理）。
    // 终态的不列入 —— 否则按钮会对着一个已结束的 id 发取消。
    const { adapter, as, events } = makeAdapter();
    const progress = (id: string): Json => ({
      type: 'subagent_progress',
      payload: {
        id,
        agent: 'reviewer',
        parentToolCallId: 'call_batch',
        detached: true,
        progress: { id, agent: 'reviewer', status: 'running', tokens: 1, durationMs: 1 },
      },
    });
    as.handleFrame(progress('A'));
    as.handleFrame(progress('B'));
    expect(toolCards(events, 'call_batch').at(-1)!.content?.subagent?.ids).toEqual(['A', 'B']);

    as.handleFrame({
      type: 'subagent_lifecycle',
      payload: { id: 'A', agent: 'reviewer', parentToolCallId: 'call_batch', detached: true, status: 'aborted' },
    });
    const afterOne = toolCards(events, 'call_batch').at(-1)!;
    expect(afterOne.content?.subagent?.ids).toEqual(['B']);
    // ★ 一个成员终态**不得收整张卡**：卡收终态会被 SettledTools.guard 锁死，
    //   存活成员的停止入口随之消失（2026-10-17 对抗审核 P1）。
    expect(afterOne.status).toBe('in_progress');
    expect(afterOne.content?.background).toBe(true);

    as.handleFrame({
      type: 'subagent_lifecycle',
      payload: { id: 'B', agent: 'reviewer', parentToolCallId: 'call_batch', detached: true, status: 'completed' },
    });
    const afterAll = toolCards(events, 'call_batch').at(-1)!;
    expect(afterAll.status).toBe('completed'); // 最后一个运行成员终态才收卡
    expect(afterAll.content?.background).toBe(false);
    void adapter.dispose();
  });

  it('★ cancelSubagent 走 cancel_subagent RPC：false = no-op 成功，拒绝则抛错；不打断主回合', async () => {
    const { adapter, transport, events } = makeAdapter();
    const sent: Json[] = [];
    let reply: Json = { success: true, data: { cancelled: true } };
    transport.request = async (cmd) => {
      sent.push(cmd);
      return reply;
    };
    await expect(adapter.cancelSubagent('A')).resolves.toBe(true);
    expect(sent.at(-1)).toEqual({ type: 'cancel_subagent', subagentId: 'A' });

    reply = { success: true, data: { cancelled: false } }; // 已结束/未知：引擎按 no-op 成功返回
    await expect(adapter.cancelSubagent('A')).resolves.toBe(false);

    reply = { success: false, error: 'cancel rejected' };
    await expect(adapter.cancelSubagent('A')).rejects.toThrow('cancel rejected');
    // 契约 440：单独停止某个成员**不得打断主回合** —— 适配器不得发 turn.ended / error，
    // 也不能把主回合的活性信号改掉（RPC 之外无事件）。
    expect(events.filter((e) => e.type === 'turn.ended' || e.type === 'error')).toEqual([]);
    void adapter.dispose();
  });
});

// --------------------------------------------------------------- 宿主工具桥

describe('OmpAdapter 宿主工具桥（回合制往返）', () => {
  it('host_tool_call → 桥 call → host_tool_result（帧级无 isError）', async () => {
    const { adapter, as, transport } = makeAdapter();
    as.hostTools = {
      definitions: [{ name: 'mcp__cs__ping', description: 'ping', parameters: {} }],
      has: (name: string) => name === 'mcp__cs__ping',
      call: async () => ({ content: [{ type: 'text', text: 'pong' }], details: { ok: true } }),
      close: async () => {},
    };
    as.handleFrame({ type: 'host_tool_call', id: 'hc-1', toolCallId: 'call_9', toolName: 'mcp__cs__ping', arguments: { q: 1 } });
    await flush();
    const result = transport.sent.find((f) => f.type === 'host_tool_result')!;
    expect(result).toMatchObject({
      type: 'host_tool_result',
      id: 'hc-1',
      result: { content: [{ type: 'text', text: 'pong' }], details: { ok: true } },
    });
    expect(result.isError).toBeUndefined();
    void adapter.dispose();
  });

  it('宿主工具未注册 → 显式回 isError 结果（不静默悬挂）', async () => {
    const { adapter, as, transport } = makeAdapter();
    as.handleFrame({ type: 'host_tool_call', id: 'hc-2', toolName: 'mcp__cs__nope', arguments: {} });
    await flush();
    const result = transport.sent.find((f) => f.type === 'host_tool_result')!;
    expect(result.id).toBe('hc-2');
    expect(result.isError).toBe(true);
    void adapter.dispose();
  });
});

// --------------------------------------------------------------------- 审批

describe('OmpAdapter 审批 select → permission.request（选项族）', () => {
  it('bash/edit/write 三类 title 各自出卡；旧两项帧仍 Approve/Deny（正文保真）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(bashApprovalSelect('a1', 'echo hi'));
    as.handleFrame(editApprovalSelect('a2', ['a.ts', 'b.ts']));
    as.handleFrame(writeApprovalSelect('a3', 'w.txt', 'hello'));

    const cards = permRequests(events);
    expect(cards).toHaveLength(3);
    for (const c of cards) {
      expect(c.isQuestion).toBe(false);
      expect(c.options.map((o) => o.optionId)).toEqual(['Approve', 'Deny']);
      expect(c.options.map((o) => o.kind)).toEqual(['allow_once', 'reject_once']);
    }
    expect(cards[0]!.body).toContain('echo hi');
    expect(cards[1]!.body).toContain('File: a.ts');
    expect(cards[2]!.body).toContain('Path: w.txt');
    void adapter.dispose();
  });

  it('应答回填：Approve 回 option 文本本身；取消回 cancelled（都显式发出）', () => {
    const { adapter, as, transport } = makeAdapter();
    as.handleFrame(bashApprovalSelect('a1', 'echo hi'));
    as.handleFrame(bashApprovalSelect('a2', 'echo bye'));
    adapter.answerPermission('a1', 'Approve');
    adapter.answerPermission('a2', undefined);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'a1', value: 'Approve' },
      { type: 'extension_ui_response', id: 'a2', cancelled: true },
    ]);
    void adapter.dispose();
  });

  it('18.14 真实三项审批：isQuestion=false、session 变体原样出卡并原样回传', () => {
    const { adapter, as, events, transport } = makeAdapter();
    // 真机 18.14.0 形态：审批选项族带 session 变体，绝不是提问卡。
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'a-18-14',
      method: 'select',
      title: 'Allow tool: bash\nCommand: echo WIRE_APPROVAL_OK',
      options: ['Approve', 'Approve Shell for this session', 'Deny'],
    });

    const cards = permRequests(events);
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.isQuestion).toBe(false);
    expect(card.options.map((o) => ({ optionId: o.optionId, kind: o.kind }))).toEqual([
      { optionId: 'Approve', kind: 'allow_once' },
      { optionId: 'Approve Shell for this session', kind: 'allow_session' },
      { optionId: 'Deny', kind: 'reject_once' },
    ]);
    // session 变体不翻译、不改写：卡片展示的就是引擎原文。
    expect(card.options[1]!.name).toBe('Approve Shell for this session');
    expect(card.body).toContain('echo WIRE_APPROVAL_OK');

    adapter.answerPermission('a-18-14', 'Approve Shell for this session');
    expect(uiResponses(transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'a-18-14',
        value: 'Approve Shell for this session',
      },
    ]);
    expect(events.find((event) => event.type === 'permission.resolved')).toMatchObject({
      requestId: 'a-18-14',
      optionId: 'Approve Shell for this session',
    });
    void adapter.dispose();
  });

  it('YOLO / 无人值守自动批准仍回确切 Approve（不选 session 变体、也不出卡）', () => {
    for (const opts of [{ permissionMode: 'yolo' }, { unattended: true }]) {
      const { adapter, as, events, transport } = makeAdapter(opts);
      as.handleFrame({
        type: 'extension_ui_request',
        id: 'auto-1',
        method: 'select',
        title: 'Allow tool: bash\nCommand: echo hi',
        options: ['Approve', 'Approve Shell for this session', 'Deny'],
      });
      expect(permRequests(events)).toHaveLength(0);
      expect(uiResponses(transport)).toEqual([
        { type: 'extension_ui_response', id: 'auto-1', value: 'Approve' },
      ]);
      void adapter.dispose();
    }
  });

  it('提问选项混入时 fail-closed：仍走提问卡（isQuestion=true），不当审批吞掉', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'q-1',
      method: 'select',
      title: 'Which shell should I use?',
      options: ['Approve', 'Deny', 'Other (type your own)'],
    });
    const cards = permRequests(events);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.isQuestion).toBe(true);
    void adapter.dispose();
  });
});

// --------------------------------------------------- P1 评审修复回归锚点（对抗评审 10 findings）

describe('OmpAdapter P1 评审修复锚点', () => {
  it('[m1] cancel 读被扣留输入的**真实字段** steering/followUp（读 withdrawn 的留痕永不触发）', async () => {
    const { adapter, transport } = makeAdapter();
    const info = vi.spyOn(log, 'info').mockImplementation(() => undefined);
    transport.request = async (command) => {
      transport.requests.push(command);
      if (command.type === 'abort_and_restore_queue') {
        return {
          success: true,
          data: { steering: [{ text: 'a' }, { text: 'b' }], followUp: [{ text: 'c' }], truncated: true },
        };
      }
      return { success: true, data: {} };
    };
    await adapter.cancel();
    const hit = info.mock.calls.find(
      (c) => c[0] === 'engine.omp' && c[1] === 'abort withdrew queued input',
    );
    expect(hit).toBeDefined();
    expect(hit?.[2]).toMatchObject({ count: 3, steering: 2, followUp: 1, truncated: true });
    info.mockRestore();
    void adapter.dispose();
  });

  it('[m2] 换审批档重启后重放会话级握手（set_subagent_subscription + set_ask_dialog 不再漏）', async () => {
    const { adapter, as, transport } = makeAdapter();
    as.engineSessionId = '/tmp/omp-fixture/session.jsonl';
    as.spawnEngine = vi.fn(async () => {
      as.transport = transport;
      as.approvalMode.noteSpawned(as.spawnOptions().permissionMode);
      return as.spawnOptions().permissionMode;
    });
    await adapter.setMode('yolo');
    const types = transport.requests.map((r) => r.type);
    expect(types).toContain('get_state');
    expect(transport.requests.some((r) => r.type === 'set_subagent_subscription' && r.level === 'events')).toBe(true);
    expect(transport.requests.some((r) => r.type === 'set_ask_dialog' && r.enabled === true)).toBe(true);
    void adapter.dispose();
  });

  it('[m3] 宿主工具结果超 1MiB 出站预算 → 收敛为显式 isError（绝不静默丢帧挂死回合）', () => {
    const { adapter, as, transport } = makeAdapter();
    const small = { content: [{ type: 'text', text: 'ok' }] };
    as.sendHostToolResult('c1', small);
    const passthrough = transport.sent.at(-1)!;
    expect(passthrough.type).toBe('host_tool_result');
    expect(passthrough.isError).toBeUndefined();

    const huge = { content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }] };
    as.sendHostToolResult('c2', huge);
    const truncated = transport.sent.at(-1)!;
    expect(truncated.type).toBe('host_tool_result');
    expect(truncated.isError).toBe(true);
    // 通告文本按语言本地化；断言与预算值绑定的锚点（不锁死中英文）。
    expect(String((truncated.result as { content: Array<{ text: string }> }).content[0]!.text)).toContain('1048576');
    void adapter.dispose();
  });

  it('[m4] 连续两轮 awaitingAsyncWork 都能登记（合成 key 带代级，tombstone 不再吞第二轮）', () => {
    const { adapter, as } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame({ type: 'agent_end', awaitingAsyncWork: true, isTerminal: false });
    expect(as.bgLedger.alive).toBe(1);
    as.handleFrame({ type: 'session_settled' });
    expect(as.bgLedger.alive).toBe(0);
    // 第二轮：若 key 固定，tombstone 会在这里把 register 拒掉 → alive 恒 0（旧 bug）。
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame({ type: 'agent_end', awaitingAsyncWork: true, isTerminal: false });
    expect(as.bgLedger.alive).toBe(1);
    void adapter.dispose();
  });

  it('[m5] 思考档值域校验 + get_state 回读实证（越域 / 回读不符都记 thinking-level-silent）', async () => {
    const { adapter, as, transport } = makeAdapter();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    as.modelEfforts = ['low', 'medium', 'high'];

    await as.applyThinkingLevel('ultra');
    expect(record).toHaveBeenCalledWith(
      'omp',
      'protocol-mismatch',
      'thinking-level-silent:out-of-domain',
      expect.anything(),
    );

    // 回读实证：目标 'high' 但引擎自报 thinkingLevel='low' → 记 not-applied。
    transport.request = async (command) => {
      transport.requests.push(command);
      if (command.type === 'get_state') return { success: true, data: { thinkingLevel: 'low' } };
      return { success: true, data: {} };
    };
    await as.applyThinkingLevel('high');
    expect(record).toHaveBeenCalledWith(
      'omp',
      'protocol-mismatch',
      'thinking-level-silent:not-applied',
      expect.anything(),
    );
    record.mockRestore();
    void adapter.dispose();
  });

  it('[m6] 看门狗强杀必须收口：reject 在途 prompt + turn.ended（不再永久悬挂）', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    const p = adapter.prompt('hi');
    await flush();
    expect(turnEnds(events)).toHaveLength(0);

    as.onTurnWatchdogKill();
    await expect(p).rejects.toThrow();
    expect(turnEnds(events)).toHaveLength(1);
    expect(turnEnds(events)[0]!.stopReason).toBe('error');
    expect(transport.disposed).toBe(1);
    void adapter.dispose();
  });

  it('[m7] 引擎自身撤销对话框（cancel{targetId}）必须成对 resume 看门狗', () => {
    const { adapter, as } = makeAdapter();
    const resume = vi.spyOn(as.turnWatchdog, 'resume');
    as.handleFrame(bashApprovalSelect('req-1', 'echo a'));
    resume.mockClear();
    as.handleFrame({ type: 'extension_ui_request', id: 'x', method: 'cancel', targetId: 'req-1' });
    expect(resume).toHaveBeenCalled();
    // 未命中的 cancel 不无谓 resume（幂等但语义清晰）。
    resume.mockClear();
    as.handleFrame({ type: 'extension_ui_request', id: 'y', method: 'cancel', targetId: 'no-such' });
    expect(resume).not.toHaveBeenCalled();
    resume.mockRestore();
    void adapter.dispose();
  });

  it('[m10] host_uri_request 显式回 isError（不让引擎悬挂）；tool_stream_update 归 DEFERRED 不刷 unknown-event', () => {
    const { adapter, as, transport } = makeAdapter();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    as.handleFrame({ type: 'host_uri_request', id: 'u1', operation: 'read', url: 'file:///x' });
    const sent = transport.sent.find((f) => f.type === 'host_uri_result');
    expect(sent).toMatchObject({ id: 'u1', isError: true, error: 'Cyberslots publishes no URI schemes' });
    expect(record).toHaveBeenCalledWith('omp', 'rejected-method', 'host-uri-scheme-unsupported', expect.anything());

    record.mockClear();
    as.handleFrame({ type: 'tool_stream_update', toolCallId: 't', toolName: 'bash' });
    expect(record.mock.calls.some((c) => String(c[2]).includes('frame:tool_stream_update'))).toBe(false);
    record.mockRestore();
    void adapter.dispose();
  });
});

describe('OmpAdapter 计划轴（plan 面不可达 → todo 轴承载 plan.update）', () => {
  const plans = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'plan.update' }> => e.type === 'plan.update');

  it('todo_reminder → plan.update（回合已开时按回合级投递，不全被吞成 DEFERRED）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame({
      type: 'todo_reminder',
      todos: [{ content: 'alpha', status: 'in_progress' }, { content: 'beta', status: 'pending' }],
      attempt: 1,
      maxAttempts: 3,
    });
    const plan = plans(events).at(-1)!;
    expect(plan.entries).toEqual([
      { content: 'alpha', status: 'in_progress' },
      { content: 'beta', status: 'pending' },
    ]);
    // 回合已开 → **不**带 sessionLevel（属于该回合的待办卡，进消息流）。
    expect(plan.sessionLevel).toBeUndefined();
    expect(plan.turnId).toBeGreaterThan(0);
    void adapter.dispose();
  });

  it('todo_reminder 无回合在飞 → 会话级回填卡（不凭空开回合喂假看门狗）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'todo_reminder', todos: [{ content: 'only', status: 'pending' }], attempt: 1 });
    const plan = plans(events).at(-1)!;
    expect(plan).toMatchObject({ turnId: 0, sessionLevel: true });
    // 未开回合：不得因为一条待办提醒就造出 turn.started（否则看门狗会在无收口回合上误报）。
    expect(events.some((e) => e.type === 'turn.started')).toBe(false);
    void adapter.dispose();
  });

  it('TodoStatus 5 值 → PlanEntry 3 值：blocked→pending、abandoned 如实丢弃、空清单=清空', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({
      type: 'todo_reminder',
      todos: [
        { content: 'blocked-one', status: 'blocked', blocker: '等上游' },
        { content: 'done-one', status: 'completed' },
        // `abandoned` 在 PlanEntry 值域里无位可放：映射成 pending 会把「已放弃」伪装成
        // 「待办」，映射成 completed 是谎报完成 —— 故整条丢弃（如实不展示）。
        { content: 'abandoned-one', status: 'abandoned' },
      ],
      attempt: 1,
    });
    expect(plans(events).at(-1)!.entries).toEqual([
      { content: 'blocked-one', status: 'pending' },
      { content: 'done-one', status: 'completed' },
    ]);
    // 空清单 = 清空（`entries: []` 让行条自行收起，与 kimi/dsh 同解）。
    as.handleFrame({ type: 'todo_reminder', todos: [], attempt: 2 });
    expect(plans(events).at(-1)!.entries).toEqual([]);
    void adapter.dispose();
  });

  it('todo_auto_clear 无 emitter（结构不可达）→ 归 DEFERRED，不刷 unknown-event 审计', () => {
    const { adapter, as } = makeAdapter();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    as.handleFrame({ type: 'todo_auto_clear' });
    expect(record.mock.calls.some((c) => String(c[2]).includes('frame:todo_auto_clear'))).toBe(false);
    record.mockRestore();
    void adapter.dispose();
  });
});

// ------------------------------- 恢复路径的模型兜底（2026-10-17 切引擎崩溃修复）
// 实测事故：omp → omp 切引擎时目标模型落空 → spawn 不带 `--model`；而原生交接
// 转录里模型是 `unknown/unknown` → omp 恢复时 `Could not restore model unknown/unknown`
// 直接退出（code=1）。兜底 = 恢复前用目录首项补模型（CS 权威值优先）。

describe('OmpAdapter 恢复路径的模型兜底', () => {
  const makeResumeFile = (): { dir: string; file: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-resume-'));
    const file = join(dir, 's.jsonl');
    writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: 's' })}\n`);
    return { dir, file };
  };

  it('★ 无 modelId 且带恢复路径 → 取目录首项补上（否则 omp 拒绝恢复并退出）', async () => {
    const { dir, file } = makeResumeFile();
    catalogState.models = [{ slug: 'p/x', provider: 'p', modelID: 'x' }];
    const { adapter, as } = makeAdapter({ resumeSessionId: file });
    await as.ensureResumeModel();
    expect(as.spawnOptions().modelId).toBe('p/x');
    // 恢复路径本身不被破坏（历史仍走原生恢复）。
    expect(as.spawnOptions().resumeSessionId).toBe(file);
    void adapter.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it('构造期已有 modelId → 目录兜底不覆盖（CS 权威值优先）', async () => {
    const { dir, file } = makeResumeFile();
    catalogState.models = [{ slug: 'p/x', provider: 'p', modelID: 'x' }];
    const { adapter, as } = makeAdapter({ resumeSessionId: file, modelId: 'google-antigravity/gemini-3.8-flash' });
    await as.ensureResumeModel();
    expect(as.spawnOptions().modelId).toBe('google-antigravity/gemini-3.8-flash');
    void adapter.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it('无恢复路径（新会话）→ 不触发兜底（模型由 CS 下发/引擎默认决定）', async () => {
    catalogState.models = [{ slug: 'p/x', provider: 'p', modelID: 'x' }];
    const { adapter, as } = makeAdapter({});
    await as.ensureResumeModel();
    expect(as.spawnOptions().modelId).toBeUndefined();
    void adapter.dispose();
  });
});

describe('OmpAdapter 工具调用前单点占位正文', () => {
  const bodyText = (events: EngineEvent[]): string[] =>
    events.flatMap((e) => (e.type === 'text.delta' || e.type === 'thinking.delta' ? [e.text] : []));

  it('★ 真机形态：同一 messageId 的 thinking/text 单点 + toolCall → 不产正文，只产工具卡', () => {
    const { adapter, as, events } = makeAdapter();
    for (const eventType of ['thinking_delta', 'text_delta']) {
      as.handleFrame({
        type: 'message_update',
        messageId: 'msg-9',
        assistantMessageEvent: { type: eventType, delta: '.' },
      });
    }
    expect(bodyText(events)).toEqual([]);
    as.handleFrame({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '.' },
          { type: 'text', text: '.' },
          { type: 'toolCall', id: 'read_47', name: 'read', arguments: { path: 'src/a.ts' } },
        ],
        stopReason: 'toolUse',
      },
    });
    as.handleFrame({ type: 'tool_execution_start', toolCallId: 'read_47', toolName: 'read', args: { path: 'src/a.ts' } });
    expect(bodyText(events)).toEqual([]);
    expect(toolCards(events, 'read_47')).toHaveLength(1);
    void adapter.dispose();
  });

  it('message_end 缺 content 时以 stopReason:toolUse 为工具证据，仍不提前放行', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'message_update', messageId: 'msg-8', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    as.handleFrame(assistantMessageEnd({}));
    expect(bodyText(events)).toEqual([]);
    void adapter.dispose();
  });

  it('message_end 缺席：tool_execution_start 是独立丢弃证据', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'message_update', messageId: 'msg-7', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    as.handleFrame({ type: 'tool_execution_start', toolCallId: 'bash_46', toolName: 'bash', args: { command: 'git diff' } });
    expect(bodyText(events)).toEqual([]);
    void adapter.dispose();
  });

  it('普通句末独立点 delta 立即放行；无工具的单点回答在 message_end 补发', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'message_update', messageId: 'msg-normal', assistantMessageEvent: { type: 'text_delta', delta: '已完成' } });
    as.handleFrame({ type: 'message_update', messageId: 'msg-normal', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    expect(bodyText(events)).toEqual(['已完成', '.']);

    as.handleFrame({ type: 'message_update', messageId: 'msg-dot', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    expect(bodyText(events)).toEqual(['已完成', '.']);
    as.handleFrame({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '.' }], stopReason: 'stop' } });
    expect(bodyText(events)).toEqual(['已完成', '.', '.']);
    void adapter.dispose();
  });

  it('message_end 与工具都缺席时，回合收尾冲刷正常单点，不丢尾段', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'message_update', messageId: 'msg-tail', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    expect(bodyText(events)).toEqual([]);
    as.handleFrame({ type: 'session_settled' });
    expect(bodyText(events)).toEqual(['.']);
    expect(turnEnds(events)).toHaveLength(1);
    void adapter.dispose();
  });
});

// ------------------------------------------------- conformance fixture 保鲜来源
// 下面两条是 `test/conformance/capability.conformance.test.ts` 里 omp 用例的**帧形来源**
// （`scripts/conformance-provenance.mjs` 按「文件 + 用例标题」逐条核对保鲜，改标题/删用例即红）。

describe('OmpAdapter conformance fixture 来源锚点', () => {
  it('compact 命令回执 → 压缩卡（in_progress → completed，绝不冒认成功）', async () => {
    const { adapter, events, transport } = makeAdapter();
    // 手动压缩**零事件审计**（32 报告 §06c）：起卡只能由「命令发起」表达，成败由响应归一；
    // 回执只带 `tokensBefore`（无 tokensAfter），标题按它成文。
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      return { success: true, data: { tokensBefore: 249_896 } };
    };
    await adapter.compact();
    expect(transport.requests.some((r) => r.type === 'compact')).toBe(true);
    const cards = events.filter(
      (e): e is ToolUpsert => e.type === 'tool.upsert' && e.toolKind === 'compact',
    );
    expect(cards.some((c) => c.status === 'in_progress')).toBe(true);
    expect(cards.some((c) => c.status === 'completed')).toBe(true);
    // 压缩回合必须以 background 收尾 —— 否则渲染层拿旧 usage 反复触发自动压缩（死循环）。
    expect(turnEnds(events).at(-1)).toMatchObject({ stopReason: 'background' });
    void adapter.dispose();
  });

  it('thinking_level_changed → thinking.update（带档位值域；生效只认事件）', () => {
    const { adapter, as, events } = makeAdapter();
    // `set_thinking_level` **无 data 回执**（32 报告 §06i）→「生效」只能由事件观察；
    // 值域随模型变化，故事件必须带 available（渲染层据此渲染档位）。
    as.modelEfforts = ['low', 'medium', 'high'];
    as.handleFrame({ type: 'thinking_level_changed', thinkingLevel: 'high' });
    const t = events.filter((e): e is ThinkingUpdate => e.type === 'thinking.update');
    expect(t.length).toBeGreaterThan(0);
    expect(t[0]).toMatchObject({ current: 'high', available: ['low', 'medium', 'high'] });
    // 无 thinkingLevel 的帧不臆断：不产事件（宁缺勿猜）。
    as.handleFrame({ type: 'thinking_level_changed' });
    expect(events.filter((e) => e.type === 'thinking.update').length).toBe(t.length);
    void adapter.dispose();
  });
});

// ---------------------------------------------------------- 压缩卡标准指标形态
//
// 2026-10-26 用户报障：omp 的压缩卡只剩「已压缩上下文（压缩前 310210 tokens）」——
// 既没有 `before (pct) → after (pct)` 前后对比行，也没有右侧「−X 已释放」，与
// claude / kimi / codex 的标准形态不一致。根因：omp 两条压缩回执都**只带
// `tokensBefore`**（手动 `CompactionResult` / 自动 `auto_compaction_end.result`，
// 32 报告 §06c + 28 号 §5），旧实现直接把「压缩前 N」写成自由文案，双端
// `CompactionCardView` 的 `parseCompaction` 认不出指标 → 落无指标兜底。
// 修法：压缩后补读一次 `contextUsage`（28 号 §5 的展示口径）当 after，
// 再走共享 `formatCompactionTitle` 出标准形态。

describe('OmpAdapter 压缩卡标准指标形态', () => {
  const compactCards = (events: EngineEvent[]): ToolUpsert[] =>
    events.filter((e): e is ToolUpsert => e.type === 'tool.upsert' && e.toolKind === 'compact');

  it('★ 手动压缩：回执 tokensBefore + 压缩后 contextUsage → before (pct) → after (pct) · 释放 X', async () => {
    const { adapter, events, transport } = makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      if (cmd.type === 'compact') return { success: true, data: { tokensBefore: 310_210 } };
      if (cmd.type === 'get_session_stats') {
        // 压缩后真值（引擎在压缩边界立即重算；28 号 §5：与 entry.tokensAfter 精确相等或差几十）。
        return { success: true, data: { contextUsage: { tokens: 41_893, contextWindow: 1_000_000 } } };
      }
      return { success: true, data: {} };
    };
    await adapter.compact();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('completed');
    expect(card?.title).toBe('已压缩上下文：310k (31.0%) → 41.9k (4.2%) · 释放 268k (26.8%)');
    // 卡面能出「前后对比行 / 已释放」全靠 parseCompaction 认得这些指标 —— 标题形态即契约。
    expect(parseCompaction(card?.title)).toMatchObject({
      status: 'completed',
      isAuto: false,
      beforeTokens: '310k',
      beforePct: '31.0%',
      afterTokens: '41.9k',
      afterPct: '4.2%',
      savedTokens: '268k',
      savedPct: '26.8%',
    });
    // 压缩后水位同时回灌占用环（卡面说释放了，环不能停在压缩前高位）。
    expect(events.filter((e) => e.type === 'usage.update').at(-1)).toMatchObject({
      used: 41_893,
      size: 1_000_000,
    });
    void adapter.dispose();
  });

  it('★ 压缩后水位补读失败：只报前值、绝不编造 after（不冒认「释放」）', async () => {
    const { adapter, events, transport } = makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      if (cmd.type === 'compact') return { success: true, data: { tokensBefore: 310_210 } };
      return { success: false, error: 'stats unavailable' };
    };
    await adapter.compact();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('completed');
    // 只报前值：不得出现「→ N」「释放 X」，否则就是拿不存在的读数编造收益。
    expect(card?.title).toBe('已压缩上下文（压缩前 310k tokens）');
    const parsed = parseCompaction(card?.title);
    expect(parsed?.beforeTokens).toBeUndefined();
    expect(parsed?.afterTokens).toBeUndefined();
    expect(parsed?.savedTokens).toBeUndefined();
    void adapter.dispose();
  });

  it('★ 自动压缩：auto_compaction_end 同样补读后值（标准自动压缩形态，收卡在补读之后）', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      if (cmd.type === 'get_session_stats') {
        return { success: true, data: { contextUsage: { tokens: 6_733, contextWindow: 200_000 } } };
      }
      return { success: true, data: {} };
    };
    as.handleFrame({ type: 'auto_compaction_start', reason: 'overflow', action: 'context-full' });
    as.handleFrame({ type: 'auto_compaction_end', aborted: false, willRetry: true, result: { tokensBefore: 49_796 } });
    // 收卡排在补读之后（异步）→ 让补读链路跑完再断言。
    await flush();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('completed');
    expect(card?.title).toBe('已自动压缩上下文：49.8k (24.9%) → 6.7k (3.4%) · 释放 43.1k (21.5%)');
    void adapter.dispose();
  });

  it('★ 失败回合的自动压缩（实拍 tokensBefore:0）：不拿 0 当前值编造「0 → N」', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      if (cmd.type === 'get_session_stats') {
        return { success: true, data: { contextUsage: { tokens: 7_531, contextWindow: 16_384 } } };
      }
      return { success: true, data: {} };
    };
    // 28 号 §4 附注：失败回合 usage 全 0 → result.tokensBefore 恒为 0。
    as.handleFrame({ type: 'auto_compaction_start', reason: 'overflow', action: 'context-full' });
    as.handleFrame({ type: 'auto_compaction_end', aborted: false, willRetry: true, result: { tokensBefore: 0 } });
    await flush();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('completed');
    // 0 是「未知」而非「压了 0」→ 退化为纯标记（卡面不铺自相矛盾的前后对比）。
    expect(card?.title).toBe('已自动压缩上下文');
    void adapter.dispose();
  });
});

// ------------------------------------------------- 手动压缩三分类（响应归一）
//
// 引擎 RPC `compact` 的三类结局（session-maintenance → #dispatchSerialCommand 的
// error 通道，错误原文无前缀）：成功带 `CompactionResult`；noop 抛
// `ManualCompactionNoOpError`（"Nothing to compact (session too small[ or already
// rolled over])"）；中止抛 `CompactionCancelledError`（默认文案 "Compaction
// cancelled"）。旧实现把后两类一律收成 failed 红卡 + protocol-mismatch 审计 ——
// noop 是引擎第一类结局而非协议违约，中止是主动取消而非故障；对齐 claude 的
// canceled「未发生压缩」兜底与 PiAdapter 的中性文案上抛（→ info toast）。

describe('OmpAdapter 手动压缩三分类', () => {
  const compactCards = (events: EngineEvent[]): ToolUpsert[] =>
    events.filter((e): e is ToolUpsert => e.type === 'tool.upsert' && e.toolKind === 'compact');

  it('★ noop：canceled「未发生压缩」+ 中性文案上抛（renderer 降级 info toast）', async () => {
    const { adapter, events, transport } = makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      // 实验压缩路径的变体：证明前缀锚定而非整串枚举。
      return { success: false, error: 'Nothing to compact (session too small or already rolled over)' };
    };
    await expect(adapter.compact()).rejects.toThrow('会话内容太少，无需压缩');
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('canceled');
    expect(card?.title).toBe('未发生压缩');
    // noop 回合同样必须 background 收尾（渲染层不得拿旧水位重复触发自动压缩）。
    expect(turnEnds(events).at(-1)).toMatchObject({ stopReason: 'background' });
    void adapter.dispose();
  });

  it('★ 中止：canceled「已中止压缩上下文」，不上抛（主动取消不是故障）', async () => {
    const { adapter, events, transport } = makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      return { success: false, error: 'Compaction cancelled' };
    };
    await expect(adapter.compact()).resolves.toBeUndefined();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('canceled');
    expect(card?.title).toBe('已中止压缩上下文');
    expect(turnEnds(events).at(-1)).toMatchObject({ stopReason: 'background' });
    void adapter.dispose();
  });

  it('★ 真失败：failed 红卡 + 引擎原文（绝不冒认成功）', async () => {
    const { adapter, events, transport } = makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      return { success: false, error: 'summarizer unavailable' };
    };
    await expect(adapter.compact()).resolves.toBeUndefined();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('failed');
    expect(card?.title).toBe('summarizer unavailable');
    expect(turnEnds(events).at(-1)).toMatchObject({ stopReason: 'background' });
    void adapter.dispose();
  });
});

// ------------------------------------------------------- narration / 失败分类

type Promote = Extract<EngineEvent, { type: 'thinking.promote' }>;
type ErrEvent = Extract<EngineEvent, { type: 'error' }>;

const promotes = (events: EngineEvent[]): Promote[] => events.filter((e): e is Promote => e.type === 'thinking.promote');
const errorEvents = (events: EngineEvent[]): ErrEvent[] => events.filter((e): e is ErrEvent => e.type === 'error');

/** 一条 `message_end`（`content` 由用例给定；usage 可省 —— `accountUsage` 有守卫）。 */
const assistantEnd = (messageId: string, content: Json[]): Json => ({
  type: 'message_end',
  messageId,
  message: { role: 'assistant', stopReason: 'toolUse', content },
});

describe('★ narration：引擎把「写给用户的正文」当思考块返回', () => {
  it('message_end 里 narration:true 的思考块 → 下发 thinking.promote（带 messageId 供折叠层命中）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame(
      assistantEnd('msg-1', [
        { type: 'thinking', thinking: '先想想…' },
        { type: 'thinking', thinking: '这是答复', narration: true },
        { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
      ]),
    );
    expect(promotes(events)).toEqual([
      { type: 'thinking.promote', turnId: 1, text: '这是答复', messageId: 'msg-1' },
    ]);
    void adapter.dispose();
  });

  it('不带 narration 的思考块一律不动（推理保持折叠）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame(assistantEnd('msg-1', [{ type: 'thinking', thinking: '纯推理' }]));
    expect(promotes(events)).toEqual([]);
    void adapter.dispose();
  });

  it('相邻两个 narration 块按**倒序**下发（折叠层靠后缀依次切开，最终正文顺序不变）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame(
      assistantEnd('msg-1', [
        { type: 'thinking', thinking: '推理' },
        { type: 'thinking', thinking: '第一段', narration: true },
        { type: 'thinking', thinking: '第二段', narration: true },
      ]),
    );
    expect(promotes(events).map((e) => e.text)).toEqual(['第二段', '第一段']);
    void adapter.dispose();
  });

  it('空文本的 narration 块不下发（不产生空正文段）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame(assistantEnd('msg-1', [{ type: 'thinking', thinking: '', narration: true }]));
    expect(promotes(events)).toEqual([]);
    void adapter.dispose();
  });
});

describe('★ prompt_result 结构化失败字段（retryable / code / httpStatus）', () => {
  const failPrompt = async (error: Json): Promise<EngineEvent[]> => {
    const { adapter, as, events, transport } = makeAdapter();
    const p = adapter.prompt('x');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);
    as.handleFrame({
      type: 'prompt_result',
      id: promptId,
      agentInvoked: true,
      status: 'error',
      sessionSettled: true,
      error,
    });
    await p;
    void adapter.dispose();
    return events;
  };

  it('retryable:false + code:cost_cap → 显式 transient:false（终态失败不得被当瞬时错误自动重试）', async () => {
    const events = await failPrompt({
      message: 'Cost cap reached: this session spent $1.00 of its $1.00 cap',
      retryable: false,
      code: 'cost_cap',
    });
    expect(errorEvents(events).at(-1)).toMatchObject({
      source: 'provider',
      code: 'cost_cap',
      transient: false,
      message: 'Cost cap reached: this session spent $1.00 of its $1.00 cap',
    });
  });

  it('retryable:true + httpStatus → transient:true 且状态码进错误卡', async () => {
    const events = await failPrompt({ message: 'upstream 529', retryable: true, httpStatus: 529 });
    expect(errorEvents(events).at(-1)).toMatchObject({
      source: 'provider',
      transient: true,
      status: 529,
    });
  });

  it('旧引擎不带这些字段 → 形状不变（不写 transient 键，交回文本兜底）', async () => {
    const events = await failPrompt({ message: 'boom' });
    const err = errorEvents(events).at(-1);
    expect(err?.message).toBe('boom');
    expect(err?.code).toBe('omp-prompt-error');
    expect(err !== undefined && 'transient' in err).toBe(false);
  });
});

// ------------------------------------------------------- 引擎重试 / dispose 结清顺序

describe('★ 引擎自动重试与 dispose 的结清顺序', () => {
  const retryEventTypes = (events: EngineEvent[]): string[] =>
    events
      .map((event) => event.type)
      .filter((type) => type === 'turn.retry.recovered' || type === 'turn.retry.exhausted' || type === 'turn.retry.cancelled');

  it('正常回合：recovered 在 turn.ended 之前，且 attempts 取 auto_retry_start', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    const pending = adapter.prompt('retry-normal');
    await flush();
    const promptId = String(transport.requests.find((request) => request.type === 'prompt')!.id);
    as.handleFrame({ type: 'auto_retry_start', attempt: 2, maxAttempts: 4, delayMs: 5, errorMessage: 'rate limited' });
    as.handleFrame(promptResultOk(promptId));
    await pending;

    const recoveredIndex = events.findIndex((event) => event.type === 'turn.retry.recovered');
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    expect(recoveredIndex).toBeGreaterThanOrEqual(0);
    expect(recoveredIndex).toBeLessThan(endedIndex);
    expect(events[recoveredIndex]).toMatchObject({ attempts: 2, source: 'engine' });
    expect(turnEnds(events)[0]!.stopReason).toBe('end_turn');
    void adapter.dispose();
  });

  it('error 回合：exhausted 在 turn.ended 之前，attempts ≥ 1', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    const pending = adapter.prompt('retry-error');
    await flush();
    const promptId = String(transport.requests.find((request) => request.type === 'prompt')!.id);
    as.handleFrame({ type: 'auto_retry_start', attempt: 3, maxAttempts: 3, delayMs: 5, errorMessage: 'upstream 529' });
    as.handleFrame(promptResultError(promptId));
    await pending;

    const exhaustedIndex = events.findIndex((event) => event.type === 'turn.retry.exhausted');
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    expect(exhaustedIndex).toBeGreaterThanOrEqual(0);
    expect(exhaustedIndex).toBeLessThan(endedIndex);
    expect(events[exhaustedIndex]).toMatchObject({ attempts: 3, source: 'engine' });
    expect(turnEnds(events)[0]!.stopReason).toBe('error');
    void adapter.dispose();
  });

  it('cancelEngineRetry：先发 cancelled 再 abort_retry；清 id 后不重复结算', async () => {
    const { adapter, as, events, transport } = makeAdapter();
    const pending = adapter.prompt('retry-cancel');
    await flush();
    const promptId = String(transport.requests.find((request) => request.type === 'prompt')!.id);
    as.handleFrame({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 5, errorMessage: 'rate limited' });
    // 在 abort_retry 发出那一刻检查：cancelled 必须已经 emit（不能先清 id 再发事件）。
    const originalRequest = transport.request.bind(transport);
    let eventsAtAbort: EngineEvent[] | undefined;
    transport.request = async (command) => {
      if (command.type === 'abort_retry') eventsAtAbort = events.slice();
      return originalRequest(command);
    };
    await adapter.cancelEngineRetry();

    expect(eventsAtAbort?.some((event) => event.type === 'turn.retry.cancelled')).toBe(true);
    expect(retryEventTypes(events)).toEqual(['turn.retry.cancelled']);
    expect(transport.requests.some((request) => request.type === 'abort_retry')).toBe(true);
    await adapter.cancelEngineRetry(); // 已清 id：no-op，不再发事件
    expect(retryEventTypes(events)).toEqual(['turn.retry.cancelled']);

    as.handleFrame(promptResultOk(promptId));
    await pending;
    expect(retryEventTypes(events)).toEqual(['turn.retry.cancelled']);
    void adapter.dispose();
  });

  it('dispose：在途 turn 以 cancelled 结清，重试 cancelled 在 turn.ended 前，prompt resolve', async () => {
    const { adapter, as, events } = makeAdapter();
    const pending = adapter.prompt('dispose-retry');
    const outcome = pending.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    );
    await flush();
    as.handleFrame({ type: 'auto_retry_start', attempt: 2, maxAttempts: 3, delayMs: 5, errorMessage: 'rate limited' });
    await adapter.dispose();

    await expect(outcome).resolves.toBe('resolved');
    expect(retryEventTypes(events)).toEqual(['turn.retry.cancelled']);
    const cancelledRetryIndex = events.findIndex((event) => event.type === 'turn.retry.cancelled');
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    expect(cancelledRetryIndex).toBeGreaterThanOrEqual(0);
    expect(cancelledRetryIndex).toBeLessThan(endedIndex);
    expect(turnEnds(events)).toHaveLength(1);
    expect(turnEnds(events)[0]!.stopReason).toBe('cancelled');
  });
});
