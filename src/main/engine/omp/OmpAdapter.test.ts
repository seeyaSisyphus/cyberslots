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

import { afterEach, describe, expect, it, vi } from 'vitest';

/** omp 模型目录桩（`fetchOmpCatalogCached` 可变）：恢复路径的模型兜底用例按需改写。 */
const catalogState = vi.hoisted(() => ({ models: [] as Array<Record<string, unknown>> }));
const mockBridgeState = vi.hoisted(() => ({
  bridge: undefined as
    | {
        definitions: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>;
        has: (name: string) => boolean;
        call: (
          name: string,
          args: Record<string, unknown>,
          options: { onProgress?: (p: { content?: Array<{ type: string; text?: string }>; details?: unknown }) => void; signal?: AbortSignal },
        ) => Promise<{ content?: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean }>;
        close: () => Promise<void>;
      }
    | undefined,
}));

vi.mock('./identity', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./identity')>();
  return { ...orig, fetchOmpCatalogCached: async () => ({ models: catalogState.models }) };
});
vi.mock('./hostToolsBridge', () => ({
  OmpHostToolsBridge: {
    connect: async () => mockBridgeState.bridge,
  },
}));

import type { EngineEvent, PermissionMode, UnifiedMessage } from '@shared/types';
import { parseCompaction } from '@shared/compaction';
import { foldMessages } from '@shared/messageFold';
import { buildRenderItems } from '@shared/streamItems';
import { buildTurnConclusions } from '@shared/turnFold';
import { toRemoteMessages } from '../../remote/settingsProjection';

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
import { OmpAdapter, type OmpAdapterOptions, approvalBucket, buildOmpArgs } from './OmpAdapter';
import type { OmpExit, OmpFrame, OmpTransportLike, OmpTransportOptions } from './rpcTransport';

type Json = Record<string, unknown>;

interface FakeTransport extends OmpTransportLike {
  sent: Json[];
  requests: Json[];
  spawns: Array<{ args: string[]; cwd: string }>;
  initialArgs: string[];
  disposed: number;
  onSpawn?: () => Promise<void> | void;
  dispose(reason?: Error): Promise<void>;
}

/** 让已被调起的异步链路（request → pendingPrompt 建立）跑完。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const adapters: OmpAdapter[] = [];

afterEach(async () => {
  vi.useRealTimers();
  catalogState.models = [];
  mockBridgeState.bridge = undefined;
  for (const a of adapters.splice(0)) await a.dispose();
});

async function makeAdapter(
  opts: Partial<OmpAdapterOptions> & { sessionFile?: string } = {},
): Promise<{
  adapter: OmpAdapter;
  emitFrame: (frame: OmpFrame) => void;
  emitExit: (exit: OmpExit) => void;
  events: EngineEvent[];
  transport: FakeTransport;
}> {
  const { sessionFile, ...adapterOpts } = opts;
  const events: EngineEvent[] = [];
  let seq = 0;
  let onFrame: ((frame: OmpFrame) => void) | undefined;
  let onExit: ((exit: OmpExit) => void) | undefined;
  let startedOnce = false;
  const transport: FakeTransport = {
    sent: [],
    requests: [],
    spawns: [],
    initialArgs: [],
    disposed: 0,
    pid: 424242,
    stderrTail: '',
    isExited: false,
    get maxOutboundBytes() {
      return 1024 * 1024;
    },
    async start() {
      await transport.onSpawn?.();
    },
    send(frame) {
      this.sent.push(frame);
    },
    async request(command) {
      transport.requests.push(command);
      if (command.type === 'get_state') {
        return { success: true, data: sessionFile ? { sessionFile } : {} };
      }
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
  const adapter = new OmpAdapter(
    {
      cwd: '.',
      ...adapterOpts,
      createTransport: (transportOpts: OmpTransportOptions) => {
        onFrame = transportOpts.onFrame;
        onExit = transportOpts.onExit;
        if (!startedOnce) {
          startedOnce = true;
          transport.initialArgs = transportOpts.args;
        } else {
          transport.spawns.push({ args: transportOpts.args, cwd: transportOpts.cwd });
        }
        return transport;
      },
    },
    (e) => events.push(e),
  );
  adapters.push(adapter);
  await adapter.start();
  await flush();
  transport.requests.length = 0;
  transport.sent.length = 0;
  events.length = 0;
  return {
    adapter,
    emitFrame: (frame: OmpFrame) => onFrame?.(frame),
    emitExit: (exit: OmpExit) => onExit?.(exit),
    events,
    transport,
  };
}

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
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const p = adapter.prompt('hello');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);
    expect(events.some((e) => e.type === 'turn.started')).toBe(true);
    expect(turnEnds(events)).toHaveLength(0); // ack 已到，但回合未收

    emitFrame(promptResultOk(promptId));
    await p;
    expect(turnEnds(events)).toHaveLength(1);
    expect(turnEnds(events)[0]!.stopReason).toBe('end_turn');
  });

  it('无审批重启工作时 prompt 在首个 await 前同步投递', async () => {
    const { adapter, emitFrame, transport } = await makeAdapter();
    const p = adapter.prompt('sync');
    const request = transport.requests.find((r) => r.type === 'prompt');

    expect(request).toBeDefined();
    emitFrame(promptResultOk(String(request!.id)));
    await p;
  });

  it('prompt_result 只认当前 prompt 的 id（迟到/无主收据被过滤，不误收回合）', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const p = adapter.prompt('hi');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    emitFrame(promptResultOk('p-other'));
    expect(turnEnds(events)).toHaveLength(0);
    emitFrame(promptResultOk(promptId));
    await p;
    expect(turnEnds(events)).toHaveLength(1);
  });

  it('空载荷前置拦截：无正文且无图片 → 拒发（不下发命令、不开回合）', async () => {
    const { adapter, events, transport } = await makeAdapter();
    await expect(adapter.prompt('   ')).rejects.toThrow();
    expect(transport.requests.some((r) => r.type === 'prompt')).toBe(false);
    expect(events.some((e) => e.type === 'turn.started')).toBe(false);
  });

  it('被拒 prompt：双 response（ack 即拒）+ prompt_result{error} → 按 error 收口并出 provider 错', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    // 首个 response（被 request 兑现的 ack）即被拒形态；第二个 response 是无主帧事件。
    transport.request = async (command) => {
      transport.requests.push(command);
      return command.type === 'prompt' ? promptRejectResponse(String(command.id)) : { success: true, data: {} };
    };
    const p = adapter.prompt('boom');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    // 无主 response（success:true 的第二帧）不得结束回合
    emitFrame({ id: promptId, type: 'response', command: 'prompt', success: true });
    expect(turnEnds(events)).toHaveLength(0);

    emitFrame(promptResultError(promptId));
    await p;
    expect(turnEnds(events)[0]!.stopReason).toBe('error');
    expect(events.some((e) => e.type === 'error' && e.source === 'provider')).toBe(true);
  });
});

// --------------------------------------------------------------------- cancel

describe('OmpAdapter cancel 与审批档', () => {
  it('cancel() 先撤挂起审批（显式回 cancelled）再发协议中断', async () => {
    const { adapter, emitFrame, transport } = await makeAdapter();
    emitFrame(bashApprovalSelect('req-1', 'echo a'));
    await adapter.cancel();
    expect(uiResponses(transport)[0]).toEqual({ type: 'extension_ui_response', id: 'req-1', cancelled: true });
    expect(transport.requests[0]).toMatchObject({ type: 'abort_and_restore_queue' });
  });

  it('setPlanMode 诚实 no-op：不下发引擎动作、不 respawn、planMode 恒 false', async () => {
    const { adapter, events, transport } = await makeAdapter({ permissionMode: 'yolo' });
    await adapter.setPlanMode(true);
    await adapter.setPlanMode(false);
    expect(transport.requests).toHaveLength(0);
    expect(transport.sent).toHaveLength(0);
    expect(transport.disposed).toBe(0);
    const modes = modesUpdates(events);
    expect(modes.length).toBeGreaterThanOrEqual(2);
    expect(modes.every((m) => m.planMode === false)).toBe(true);
    expect(modes.every((m) => m.current === 'yolo')).toBe(true);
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
    const { adapter, events, transport } = await makeAdapter();
    await adapter.setMode('auto');
    expect(transport.disposed).toBe(0);
    expect(modesUpdates(events).at(-1)!.current).toBe('auto');
  });

  it('跨审批档且有会话 → 换参数重启进程并按会话文件路径精确恢复', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-mode-resume-'));
    const sessionFile = join(dir, 'session.jsonl');
    writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', version: 3, id: 's' })}\n`);
    try {
      const { adapter, transport } = await makeAdapter({ sessionFile });
      await adapter.setMode('yolo');
      expect(transport.disposed).toBe(1);
      expect(transport.spawns).toHaveLength(1);
      const args = transport.spawns[0]!.args;
      expect(args).toContain('--session');
      expect(args).toContain(sessionFile);
      expect(args).toContain('--auto-approve');
      expect(args).not.toContain('always-ask');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('在途回合切 yolo：不取消、等待期审批放行，回合收尾后才按新档重启', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter({
      permissionMode: 'default',
      sessionFile: '/tmp/omp-fixture/session.jsonl',
    });
    emitFrame({ type: 'agent_start' });

    emitFrame(bashApprovalSelect('req-before-switch', 'echo before'));
    await adapter.setMode('yolo');

    expect(transport.spawns).toHaveLength(0);
    expect(transport.disposed).toBe(0);
    expect(transport.requests.some((r) => r.type === 'abort' || r.type === 'abort_and_restore_queue')).toBe(false);
    expect(turnEnds(events)).toHaveLength(0);
    expect(uiResponses(transport)).toContainEqual({ type: 'extension_ui_response', id: 'req-before-switch', value: 'Approve' });

    emitFrame(bashApprovalSelect('req-after-switch', 'echo after'));
    expect(uiResponses(transport)).toContainEqual({ type: 'extension_ui_response', id: 'req-after-switch', value: 'Approve' });
    expect(permRequests(events).some((r) => r.requestId === 'req-after-switch')).toBe(false);

    emitFrame({ type: 'session_settled' });
    await vi.waitFor(() => {
      expect(transport.spawns).toHaveLength(1);
    });

    expect(turnEnds(events)).toHaveLength(1);
    expect(turnEnds(events)[0]!.stopReason).toBe('background');
    expect(transport.disposed).toBe(1);
    const args = transport.spawns[0]!.args;
    expect(args).toContain('--auto-approve');
    expect(args).not.toContain('always-ask');
  });

  it('回合收尾后的下一条 prompt 等审批档重启完成再投递', async () => {
    const { adapter, emitFrame, transport } = await makeAdapter({
      permissionMode: 'default',
      sessionFile: '/tmp/omp-fixture/session.jsonl',
    });
    emitFrame({ type: 'agent_start' });
    let releaseSpawn: (() => void) | undefined;
    transport.onSpawn = () =>
      new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      });

    await adapter.setMode('yolo');
    emitFrame({ type: 'session_settled' });
    await flush();
    const continued = adapter.prompt('continue');
    await flush();

    expect(transport.spawns).toHaveLength(1);
    expect(transport.requests.some((r) => r.type === 'prompt')).toBe(false);
    releaseSpawn?.();
    await vi.waitFor(() => {
      expect(transport.requests.some((r) => r.type === 'prompt')).toBe(true);
    });
    const promptRequest = transport.requests.find((r) => r.type === 'prompt');
    expect(promptRequest).toBeDefined();
    emitFrame(promptResultOk(String(promptRequest!.id)));
    await continued;
  });

  it('effort 准备期间切档会等 prompt 收尾后再重启，不向旧进程投递', async () => {
    const { adapter, emitFrame, transport } = await makeAdapter({
      permissionMode: 'default',
      sessionFile: '/tmp/omp-fixture/session.jsonl',
    });
    let releaseThinking: (() => void) | undefined;
    transport.request = async (command) => {
      transport.requests.push(command);
      if (command.type === 'set_thinking_level') {
        await new Promise<void>((resolve) => {
          releaseThinking = resolve;
        });
      }
      if (command.type === 'get_state') {
        return { success: true, data: { sessionFile: '/tmp/omp-fixture/session.jsonl' } };
      }
      return { success: true, data: {} };
    };

    const running = adapter.prompt('effort race', undefined, 'max');
    await flush();
    await adapter.setMode('yolo');
    expect(transport.spawns).toHaveLength(0);

    releaseThinking?.();
    await vi.waitFor(() => {
      expect(transport.requests.some((r) => r.type === 'prompt')).toBe(true);
    });
    const request = transport.requests.find((r) => r.type === 'prompt');
    expect(request).toBeDefined();
    emitFrame(promptResultOk(String(request!.id)));
    await running;
    await vi.waitFor(() => {
      expect(transport.spawns).toHaveLength(1);
    });

    expect(transport.disposed).toBe(1);
  });
});

describe('OmpAdapter 上下文水位代际', () => {
  it('fallback 在途时换代，不把正常销毁记成 context-usage-unavailable', async () => {
    const { adapter, emitFrame, transport } = await makeAdapter();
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

    emitFrame(assistantMessageEnd({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }));
    await flush();
    await adapter.dispose();
    rejectState?.(new Error('disposed'));
    await flush();

    expect(audit).not.toHaveBeenCalled();
    audit.mockRestore();
  });

  it('assistant message_end 后立即刷新，不等 prompt_result 收尾', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    transport.request = async (command) => {
      transport.requests.push(command);
      return command.type === 'get_session_stats'
        ? { success: true, data: { contextUsage: { tokens: 64_300, contextWindow: 1_000_000 } } }
        : { success: true, data: {} };
    };
    const running = adapter.prompt('live context');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    emitFrame(assistantMessageEnd({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }));
    await flush();

    expect(turnEnds(events)).toHaveLength(0);
    expect(events.filter((e) => e.type === 'usage.update').at(-1)).toMatchObject({ used: 64_300, size: 1_000_000 });
    emitFrame(promptResultOk(promptId));
    await running;
  });

  it('回合内读取与收尾读取乱序返回时，旧水位不得覆盖新水位', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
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

    emitFrame(assistantMessageEnd({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }));
    expect(pending).toHaveLength(1);
    emitFrame(promptResultOk(promptId));
    expect(pending).toHaveLength(2);

    pending[1]!({ success: true, data: { contextUsage: { tokens: 80_000, contextWindow: 1_000_000 } } });
    await flush();
    pending[0]!({ success: true, data: { contextUsage: { tokens: 64_300, contextWindow: 1_000_000 } } });
    await flush();

    expect(events.filter((e) => e.type === 'usage.update').at(-1)).toMatchObject({ used: 80_000, size: 1_000_000 });
    await running;
  });
});

// --------------------------------------------------------------------- 用量

describe('OmpAdapter 逐消息用量（增量口径）', () => {
  it('两帧相同 usage 必须累加（禁差分回归锚点）且按 provider/model 分账', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const p = adapter.prompt('hi');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    // 真机形态：cacheRead(7296) > input(185) → 出口归一 input += cache。
    const perCall = { input: 185, output: 196, cacheRead: 7296, cacheWrite: 0 };
    emitFrame(assistantMessageEnd(perCall));
    emitFrame(assistantMessageEnd(perCall));
    emitFrame(promptResultOk(promptId));
    await p;

    const usage = turnEnds(events)[0]!.usage!;
    expect(usage.inputTokens).toBe((185 + 7296) * 2); // 差分实现会给 0（第二帧被抵消）
    expect(usage.cachedInputTokens).toBe(7296 * 2);
    expect(usage.outputTokens).toBe(196 * 2);
    expect(usage.apiCalls).toBe(2);
    expect(usage.byModel?.[0]).toMatchObject({ model: 'wb/deepseek-v4.1-flash', inputTokens: (185 + 7296) * 2 });
  });
});

// ------------------------------------------------------------------- 子代理

describe('OmpAdapter 子代理卡关键判据', () => {
  it('lifecycle + progress → 卡：8 字段抽样 + <task-result> 键 = id', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame(subagentLifecycle());
    emitFrame(subagentProgress());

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
    emitFrame(asyncResultEnvelope('SubOk', 'SUB_OK'));
    expect(toolCards(events, 'call_1').at(-1)!.content?.text).toBe('SUB_OK');
  });

  it('task 工具卡工具名取自帧 toolName，不从 rawInput.name（实例名）反推', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_7',
      toolName: 'task',
      args: { tasks: [{ task: 'Reply with SUB_OK' }], rawInput: { name: 'instance-7' } },
    });
    const card = toolCards(events, 'call_7')[0]!;
    expect(card.toolName).toBe('task'); // 帧 toolName，而非 rawInput.name
    expect(card.content?.taskPrompt).toBe('Reply with SUB_OK'); // 任务书取自结构化 tasks[].task
  });

  it('★ read 标题取 args.path（含行区间）：同文件全文 + 区间可区分', async () => {
    // 旧实现标题取结果首行 `[path#hash]`（不含区间）→ 两次读取显示成同一行。
    const { emitFrame, events } = await makeAdapter();
    emitFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_r1',
      toolName: 'read',
      args: { path: 'src/a.ts:1-100' },
      intent: 'Read src/a.ts',
    });
    emitFrame({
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
    emitFrame({ type: 'tool_execution_update', toolCallId: 'call_r1', toolName: 'read', partialResult: envelope });
    emitFrame({ type: 'tool_execution_end', toolCallId: 'call_r1', toolName: 'read', result: envelope });
    const titles = toolCards(events, 'call_r1')
      .map((c) => c.title)
      .filter((t): t is string => t !== undefined);
    expect(titles.at(-1)).toBe('src/a.ts:1-100');
  });

  it('★ 单发 task：标题取 intent 并冻结，轮转的 Running agent 进度行不得覆盖', async () => {
    // 2026-10-17 用户实测：一个 task 调用派发子代理时，引擎的 partial 文本可能轮转
    // （"Running agent A..." → "Running agent B..."）。旧实现每帧把首行写进卡标题
    // → 卡头在两个名字之间快速闪动。标题真源 = start 帧的 intent。
    // **N>1 批量派发已改为一成员一张卡（父卡抑制）**，本用例守 N<=1 的父卡路径。
    const { emitFrame, events } = await makeAdapter();
    emitFrame({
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
    emitFrame(partial('Running agent RootCauseSweep...'));
    emitFrame(partial('Running agent PredicateAttack...'));
    const titles = toolCards(events, 'call_8').map((c) => c.title);
    expect(titles[0]).toBe('Dispatching adversarial reviews');
    expect(titles.slice(1)).toEqual([undefined, undefined]); // 不覆盖 → 卡头不闪
  });

  it('★ 批量派发：卡上聚合运行中的子代理 ids；一个终态后只剩其余的', async () => {
    // 取消按钮按 `content.subagent.ids` 寻址（一张卡可能聚合批量派发的多个子代理）。
    // 终态的不列入 —— 否则按钮会对着一个已结束的 id 发取消。
    const { emitFrame, events } = await makeAdapter();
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
    emitFrame(progress('A'));
    emitFrame(progress('B'));
    expect(toolCards(events, 'call_batch').at(-1)!.content?.subagent?.ids).toEqual(['A', 'B']);

    emitFrame({
      type: 'subagent_lifecycle',
      payload: { id: 'A', agent: 'reviewer', parentToolCallId: 'call_batch', detached: true, status: 'aborted' },
    });
    const afterOne = toolCards(events, 'call_batch').at(-1)!;
    expect(afterOne.content?.subagent?.ids).toEqual(['B']);
    // ★ 一个成员终态**不得收整张卡**：卡收终态会被 SettledTools.guard 锁死，
    //   存活成员的停止入口随之消失（2026-10-17 对抗审核 P1）。
    expect(afterOne.status).toBe('in_progress');
    expect(afterOne.content?.background).toBe(true);

    emitFrame({
      type: 'subagent_lifecycle',
      payload: { id: 'B', agent: 'reviewer', parentToolCallId: 'call_batch', detached: true, status: 'completed' },
    });
    const afterAll = toolCards(events, 'call_batch').at(-1)!;
    expect(afterAll.status).toBe('completed'); // 最后一个运行成员终态才收卡
    expect(afterAll.content?.background).toBe(false);
  });

  it('★ cancelSubagent 走 cancel_subagent RPC：false = no-op 成功，拒绝则抛错；不打断主回合', async () => {
    const { adapter, transport, events } = await makeAdapter();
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
  });
});

// --------------------------------------------------------------- 宿主工具桥

describe('OmpAdapter 宿主工具桥（回合制往返）', () => {
  it('host_tool_call → 桥 call → host_tool_result（帧级无 isError）', async () => {
    mockBridgeState.bridge = {
      definitions: [{ name: 'mcp__cs__ping', description: 'ping', parameters: {} }],
      has: (name: string) => name === 'mcp__cs__ping',
      call: async () => ({ content: [{ type: 'text', text: 'pong' }], details: { ok: true } }),
      close: async () => {},
    };
    const { emitFrame, transport } = await makeAdapter({
      hostMcpServers: [{ name: 'probe', command: 'echo', args: [] }],
    });
    emitFrame({ type: 'host_tool_call', id: 'hc-1', toolCallId: 'call_9', toolName: 'mcp__cs__ping', arguments: { q: 1 } });
    await flush();
    const result = transport.sent.find((f) => f.type === 'host_tool_result')!;
    expect(result).toMatchObject({
      type: 'host_tool_result',
      id: 'hc-1',
      result: { content: [{ type: 'text', text: 'pong' }], details: { ok: true } },
    });
    expect(result.isError).toBeUndefined();
  });

  it('宿主工具未注册 → 显式回 isError 结果（不静默悬挂）', async () => {
    const { emitFrame, transport } = await makeAdapter();
    emitFrame({ type: 'host_tool_call', id: 'hc-2', toolName: 'mcp__cs__nope', arguments: {} });
    await flush();
    const result = transport.sent.find((f) => f.type === 'host_tool_result')!;
    expect(result.id).toBe('hc-2');
    expect(result.isError).toBe(true);
  });
});

// --------------------------------------------------------------------- 审批

describe('OmpAdapter 审批 select → permission.request（选项族）', () => {
  it('bash/edit/write 三类 title 各自出卡；旧两项帧仍 Approve/Deny（正文保真）', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame(bashApprovalSelect('a1', 'echo hi'));
    emitFrame(editApprovalSelect('a2', ['a.ts', 'b.ts']));
    emitFrame(writeApprovalSelect('a3', 'w.txt', 'hello'));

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
  });

  it('应答回填：Approve 回 option 文本本身；取消回 cancelled（都显式发出）', async () => {
    const { adapter, emitFrame, transport } = await makeAdapter();
    emitFrame(bashApprovalSelect('a1', 'echo hi'));
    emitFrame(bashApprovalSelect('a2', 'echo bye'));
    adapter.answerPermission('a1', 'Approve');
    adapter.answerPermission('a2', undefined);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'a1', value: 'Approve' },
      { type: 'extension_ui_response', id: 'a2', cancelled: true },
    ]);
  });

  it('18.14 真实三项审批：isQuestion=false、session 变体原样出卡并原样回传', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    // 真机 18.14.0 形态：审批选项族带 session 变体，绝不是提问卡。
    emitFrame({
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
  });

  it('YOLO / 无人值守自动批准仍回确切 Approve（不选 session 变体、也不出卡）', async () => {
    const variants: Array<Partial<OmpAdapterOptions>> = [{ permissionMode: 'yolo' }, { unattended: true }];
    for (const opts of variants) {
      const { emitFrame, events, transport } = await makeAdapter(opts);
      emitFrame({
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
      }
  });

  it('提问选项混入时 fail-closed：仍走提问卡（isQuestion=true），不当审批吞掉', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({
      type: 'extension_ui_request',
      id: 'q-1',
      method: 'select',
      title: 'Which shell should I use?',
      options: ['Approve', 'Deny', 'Other (type your own)'],
    });
    const cards = permRequests(events);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.isQuestion).toBe(true);
  });
});

// --------------------------------------------------- P1 评审修复回归锚点（对抗评审 10 findings）

describe('OmpAdapter P1 评审修复锚点', () => {
  it('[m1] cancel 读被扣留输入的**真实字段** steering/followUp（读 withdrawn 的留痕永不触发）', async () => {
    const { adapter, transport } = await makeAdapter();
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
  });

  it('[m2] 换审批档重启后重放会话级握手（set_subagent_subscription + set_ask_dialog 不再漏）', async () => {
    const { adapter, transport } = await makeAdapter({ sessionFile: '/tmp/omp-fixture/session.jsonl' });
    await adapter.setMode('yolo');
    const types = transport.requests.map((r) => r.type);
    expect(types).toContain('get_state');
    expect(transport.requests.some((r) => r.type === 'set_subagent_subscription' && r.level === 'events')).toBe(true);
    expect(transport.requests.some((r) => r.type === 'set_ask_dialog' && r.enabled === true)).toBe(true);
  });

  it('[m3] 宿主工具结果超 1MiB 出站预算 → 收敛为显式 isError（绝不静默丢帧挂死回合）', async () => {
    const small = { content: [{ type: 'text', text: 'ok' }] };
    const huge = { content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }] };
    mockBridgeState.bridge = {
      definitions: [{ name: 'mcp__cs__small' }, { name: 'mcp__cs__huge' }],
      has: (name: string) => name === 'mcp__cs__small' || name === 'mcp__cs__huge',
      call: async (name: string) => (name === 'mcp__cs__small' ? small : huge),
      close: async () => {},
    };
    const { emitFrame, transport } = await makeAdapter({
      hostMcpServers: [{ name: 'probe', command: 'echo', args: [] }],
    });
    emitFrame({ type: 'host_tool_call', id: 'c1', toolCallId: 'call_s', toolName: 'mcp__cs__small', arguments: {} });
    await flush();
    const passthrough = transport.sent.at(-1)!;
    expect(passthrough.type).toBe('host_tool_result');
    expect(passthrough.isError).toBeUndefined();

    emitFrame({ type: 'host_tool_call', id: 'c2', toolCallId: 'call_h', toolName: 'mcp__cs__huge', arguments: {} });
    await flush();
    const truncated = transport.sent.at(-1)!;
    expect(truncated.type).toBe('host_tool_result');
    expect(truncated.isError).toBe(true);
    // 通告文本按语言本地化；断言与预算值绑定的锚点（不锁死中英文）。
    expect(String((truncated.result as { content: Array<{ text: string }> }).content[0]!.text)).toContain('1048576');
  });

  it('[m4] 连续两轮 awaitingAsyncWork 都能登记（合成 key 带代级，tombstone 不再吞第二轮）', async () => {
    const { emitFrame, events } = await makeAdapter();
    const lastBgAlive = () =>
      events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status').at(-1)?.alive;
    emitFrame({ type: 'agent_start' });
    emitFrame({ type: 'agent_end', awaitingAsyncWork: true, isTerminal: false });
    expect(lastBgAlive()).toBe(1);
    emitFrame({ type: 'session_settled' });
    expect(lastBgAlive()).toBe(0);
    // 第二轮：若 key 固定，tombstone 会在这里把 register 拒掉 → alive 恒 0（旧 bug）。
    emitFrame({ type: 'agent_start' });
    emitFrame({ type: 'agent_end', awaitingAsyncWork: true, isTerminal: false });
    expect(lastBgAlive()).toBe(1);
  });

  it('[m5] 思考档值域校验 + get_state 回读实证（越域 / 回读不符都记 thinking-level-silent）', async () => {
    const { adapter, emitFrame, transport } = await makeAdapter();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    emitFrame({ type: 'config_update', model: { provider: 'p', id: 'm', thinking: { efforts: ['low', 'medium', 'high'] } } });

    const p1 = adapter.prompt('hi', undefined, 'ultra');
    await flush();
    const req1 = transport.requests.find((r) => r.type === 'prompt')!;
    emitFrame(promptResultOk(String(req1.id)));
    await p1;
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
    const p2 = adapter.prompt('hi', undefined, 'high');
    await flush();
    const req2 = transport.requests.filter((r) => r.type === 'prompt').at(-1)!;
    emitFrame(promptResultOk(String(req2.id)));
    await p2;
    expect(record).toHaveBeenCalledWith(
      'omp',
      'protocol-mismatch',
      'thinking-level-silent:not-applied',
      expect.anything(),
    );
    record.mockRestore();
  });

  it('[m6] 看门狗强杀必须收口：reject 在途 prompt + turn.ended（不再永久悬挂）', async () => {
    const { adapter, events, transport } = await makeAdapter({ turnTimeoutMin: 1 });
    vi.useFakeTimers();
    const p = adapter.prompt('hi');
    const rejected = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(turnEnds(events)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(76_000);
    await rejected;
    expect(turnEnds(events)).toHaveLength(1);
    expect(turnEnds(events)[0]!.stopReason).toBe('error');
    expect(transport.disposed).toBe(1);
  });

  it('[m7] 引擎自身撤销对话框（cancel{targetId}）必须成对 resume 看门狗', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter({ turnTimeoutMin: 1 });
    vi.useFakeTimers();
    const p = adapter.prompt('hi');
    p.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    emitFrame(bashApprovalSelect('req-1', 'echo a'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(events.some((e) => e.type === 'error' && e.code === 'watchdog-idle-timeout')).toBe(false);

    // 未命中的 cancel 不无谓 resume（仍保持暂停态）。
    emitFrame({ type: 'extension_ui_request', id: 'y', method: 'cancel', targetId: 'no-such' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(events.some((e) => e.type === 'error' && e.code === 'watchdog-idle-timeout')).toBe(false);

    emitFrame({ type: 'extension_ui_request', id: 'x', method: 'cancel', targetId: 'req-1' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(events.some((e) => e.type === 'error' && e.code === 'watchdog-idle-timeout')).toBe(true);

    emitFrame(promptResultOk(promptId));
    await p;
  });

  it('[m10] host_uri_request 显式回 isError（不让引擎悬挂）；tool_stream_update 归 DEFERRED 不刷 unknown-event', async () => {
    const { emitFrame, transport } = await makeAdapter();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    emitFrame({ type: 'host_uri_request', id: 'u1', operation: 'read', url: 'file:///x' });
    const sent = transport.sent.find((f) => f.type === 'host_uri_result');
    expect(sent).toMatchObject({ id: 'u1', isError: true, error: 'Cyberslots publishes no URI schemes' });
    expect(record).toHaveBeenCalledWith('omp', 'rejected-method', 'host-uri-scheme-unsupported', expect.anything());

    record.mockClear();
    emitFrame({ type: 'tool_stream_update', toolCallId: 't', toolName: 'bash' });
    expect(record.mock.calls.some((c) => String(c[2]).includes('frame:tool_stream_update'))).toBe(false);
    record.mockRestore();
  });
});

describe('OmpAdapter 计划轴（plan 面不可达 → todo 轴承载 plan.update）', () => {
  const plans = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'plan.update' }> => e.type === 'plan.update');

  it('todo_reminder → plan.update（回合已开时按回合级投递，不全被吞成 DEFERRED）', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'agent_start' });
    emitFrame({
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
  });

  it('todo_reminder 无回合在飞 → 会话级回填卡（不凭空开回合喂假看门狗）', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'todo_reminder', todos: [{ content: 'only', status: 'pending' }], attempt: 1 });
    const plan = plans(events).at(-1)!;
    expect(plan).toMatchObject({ turnId: 0, sessionLevel: true });
    // 未开回合：不得因为一条待办提醒就造出 turn.started（否则看门狗会在无收口回合上误报）。
    expect(events.some((e) => e.type === 'turn.started')).toBe(false);
  });

  it('TodoStatus 5 值 → PlanEntry 3 值：blocked→pending、abandoned 如实丢弃、空清单=清空', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({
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
    emitFrame({ type: 'todo_reminder', todos: [], attempt: 2 });
    expect(plans(events).at(-1)!.entries).toEqual([]);
  });

  it('todo_auto_clear 无 emitter（结构不可达）→ 归 DEFERRED，不刷 unknown-event 审计', async () => {
    const { emitFrame } = await makeAdapter();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    emitFrame({ type: 'todo_auto_clear' });
    expect(record.mock.calls.some((c) => String(c[2]).includes('frame:todo_auto_clear'))).toBe(false);
    record.mockRestore();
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
    const { transport } = await makeAdapter({ resumeSessionId: file });
    const args = transport.initialArgs;
    expect(args).toContain('--model');
    expect(args[args.indexOf('--model') + 1]).toBe('p/x');
    // 恢复路径本身不被破坏（历史仍走原生恢复）。
    expect(args).toContain('--session');
    expect(args[args.indexOf('--session') + 1]).toBe(file);
    rmSync(dir, { recursive: true, force: true });
  });

  it('构造期已有 modelId → 目录兜底不覆盖（CS 权威值优先）', async () => {
    const { dir, file } = makeResumeFile();
    catalogState.models = [
      { slug: 'p/x', provider: 'p', modelID: 'x' },
      { slug: 'google-antigravity/gemini-3.8-flash', provider: 'google-antigravity', modelID: 'gemini-3.8-flash' },
    ];
    const { transport } = await makeAdapter({ resumeSessionId: file, modelId: 'google-antigravity/gemini-3.8-flash' });
    const args = transport.initialArgs;
    expect(args[args.indexOf('--model') + 1]).toBe('google-antigravity/gemini-3.8-flash');
    rmSync(dir, { recursive: true, force: true });
  });

  it('无恢复路径（新会话）→ 不触发兜底（模型由 CS 下发/引擎默认决定）', async () => {
    catalogState.models = [{ slug: 'p/x', provider: 'p', modelID: 'x' }];
    const { transport } = await makeAdapter({});
    expect(transport.initialArgs).not.toContain('--model');
  });

  it('会话文件自带可用 model_change → 优先恢复会话原模型，不盲切目录首项', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-resume-saved-'));
    const file = join(dir, 's.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 's' }),
        JSON.stringify({ type: 'model_change', model: 'google-vertex/gemini-3.1-pro-preview', role: 'default' }),
      ].join('\n') + '\n',
    );
    catalogState.models = [
      { slug: 'google-vertex/claude-fable-5-1@default', provider: 'google-vertex', modelID: 'claude-fable-5-1@default' },
      { slug: 'google-vertex/gemini-3.1-pro-preview', provider: 'google-vertex', modelID: 'gemini-3.1-pro-preview' },
    ];
    try {
      const { transport } = await makeAdapter({ resumeSessionId: file });
      const args = transport.initialArgs;
      expect(args[args.indexOf('--model') + 1]).toBe('google-vertex/gemini-3.1-pro-preview');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('会话文件模型为 unknown/unknown 或已下线 → 回退目录首项（防恢复崩溃）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-resume-unknown-'));
    const file = join(dir, 's.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 's' }),
        JSON.stringify({ type: 'message', message: { role: 'assistant', provider: 'unknown', model: 'unknown' } }),
      ].join('\n') + '\n',
    );
    catalogState.models = [
      { slug: 'p/x', provider: 'p', modelID: 'x' },
      { slug: 'p/y', provider: 'p', modelID: 'y' },
    ];
    try {
      const { transport } = await makeAdapter({ resumeSessionId: file });
      const args = transport.initialArgs;
      expect(args[args.indexOf('--model') + 1]).toBe('p/x');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('OmpAdapter 工具调用前单点占位正文', () => {
  const bodyText = (events: EngineEvent[]): string[] =>
    events.flatMap((e) => (e.type === 'text.delta' || e.type === 'thinking.delta' ? [e.text] : []));

  it('★ 真机形态：同一 messageId 的 thinking/text 单点 + toolCall → 不产正文，只产工具卡', async () => {
    const { emitFrame, events } = await makeAdapter();
    for (const eventType of ['thinking_delta', 'text_delta']) {
      emitFrame({
        type: 'message_update',
        messageId: 'msg-9',
        assistantMessageEvent: { type: eventType, delta: '.' },
      });
    }
    expect(bodyText(events)).toEqual([]);
    emitFrame({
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
    emitFrame({ type: 'tool_execution_start', toolCallId: 'read_47', toolName: 'read', args: { path: 'src/a.ts' } });
    expect(bodyText(events)).toEqual([]);
    expect(toolCards(events, 'read_47')).toHaveLength(1);
  });

  it('message_end 缺 content 时以 stopReason:toolUse 为工具证据，仍不提前放行', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'message_update', messageId: 'msg-8', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    emitFrame(assistantMessageEnd({}));
    expect(bodyText(events)).toEqual([]);
  });

  it('message_end 缺席：tool_execution_start 是独立丢弃证据', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'message_update', messageId: 'msg-7', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    emitFrame({ type: 'tool_execution_start', toolCallId: 'bash_46', toolName: 'bash', args: { command: 'git diff' } });
    expect(bodyText(events)).toEqual([]);
  });

  it('普通句末独立点 delta 立即放行；无工具的单点回答在 message_end 补发', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'message_update', messageId: 'msg-normal', assistantMessageEvent: { type: 'text_delta', delta: '已完成' } });
    emitFrame({ type: 'message_update', messageId: 'msg-normal', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    expect(bodyText(events)).toEqual(['已完成', '.']);

    emitFrame({ type: 'message_update', messageId: 'msg-dot', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    expect(bodyText(events)).toEqual(['已完成', '.']);
    emitFrame({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '.' }], stopReason: 'stop' } });
    expect(bodyText(events)).toEqual(['已完成', '.', '.']);
  });

  it('message_end 与工具都缺席时，回合收尾冲刷正常单点，不丢尾段', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'message_update', messageId: 'msg-tail', assistantMessageEvent: { type: 'text_delta', delta: '.' } });
    expect(bodyText(events)).toEqual([]);
    emitFrame({ type: 'session_settled' });
    expect(bodyText(events)).toEqual(['.']);
    expect(turnEnds(events)).toHaveLength(1);
  });
});

// ------------------------------------------------- conformance fixture 保鲜来源
// 下面两条是 `test/conformance/capability.conformance.test.ts` 里 omp 用例的**帧形来源**
// （`scripts/conformance-provenance.mjs` 按「文件 + 用例标题」逐条核对保鲜，改标题/删用例即红）。

describe('OmpAdapter conformance fixture 来源锚点', () => {
  it('compact 命令回执 → 压缩卡（in_progress → completed，绝不冒认成功）', async () => {
    const { adapter, events, transport } = await makeAdapter();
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
  });

  it('thinking_level_changed → thinking.update（带档位值域；生效只认事件）', async () => {
    const { emitFrame, events } = await makeAdapter();
    // `set_thinking_level` **无 data 回执**（32 报告 §06i）→「生效」只能由事件观察；
    // 值域随模型变化，故事件必须带 available（渲染层据此渲染档位）。
    emitFrame({ type: 'config_update', model: { provider: 'p', id: 'm', thinking: { efforts: ['low', 'medium', 'high'] } } });
    emitFrame({ type: 'thinking_level_changed', thinkingLevel: 'high' });
    const t = events.filter((e): e is ThinkingUpdate => e.type === 'thinking.update');
    expect(t.length).toBeGreaterThan(0);
    expect(t[0]).toMatchObject({ current: 'high', available: ['low', 'medium', 'high'] });
    // 无 thinkingLevel 的帧不臆断：不产事件（宁缺勿猜）。
    emitFrame({ type: 'thinking_level_changed' });
    expect(events.filter((e) => e.type === 'thinking.update').length).toBe(t.length);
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
    const { adapter, events, transport } = await makeAdapter();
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
  });

  it('★ 压缩后水位补读失败：只报前值、绝不编造 after（不冒认「释放」）', async () => {
    const { adapter, events, transport } = await makeAdapter();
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
  });

  it('★ 自动压缩：auto_compaction_end 同样补读后值（标准自动压缩形态，收卡在补读之后）', async () => {
    const { emitFrame, events, transport } = await makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      if (cmd.type === 'get_session_stats') {
        return { success: true, data: { contextUsage: { tokens: 6_733, contextWindow: 200_000 } } };
      }
      return { success: true, data: {} };
    };
    emitFrame({ type: 'auto_compaction_start', reason: 'overflow', action: 'context-full' });
    emitFrame({ type: 'auto_compaction_end', aborted: false, willRetry: true, result: { tokensBefore: 49_796 } });
    // 收卡排在补读之后（异步）→ 让补读链路跑完再断言。
    await flush();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('completed');
    expect(card?.title).toBe('已自动压缩上下文：49.8k (24.9%) → 6.7k (3.4%) · 释放 43.1k (21.5%)');
  });

  it('★ 失败回合的自动压缩（实拍 tokensBefore:0）：不拿 0 当前值编造「0 → N」', async () => {
    const { emitFrame, events, transport } = await makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      if (cmd.type === 'get_session_stats') {
        return { success: true, data: { contextUsage: { tokens: 7_531, contextWindow: 16_384 } } };
      }
      return { success: true, data: {} };
    };
    // 28 号 §4 附注：失败回合 usage 全 0 → result.tokensBefore 恒为 0。
    emitFrame({ type: 'auto_compaction_start', reason: 'overflow', action: 'context-full' });
    emitFrame({ type: 'auto_compaction_end', aborted: false, willRetry: true, result: { tokensBefore: 0 } });
    await flush();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('completed');
    // 0 是「未知」而非「压了 0」→ 退化为纯标记（卡面不铺自相矛盾的前后对比）。
    expect(card?.title).toBe('已自动压缩上下文');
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
    const { adapter, events, transport } = await makeAdapter();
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
  });

  it('★ 中止：canceled「已中止压缩上下文」，不上抛（主动取消不是故障）', async () => {
    const { adapter, events, transport } = await makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      return { success: false, error: 'Compaction cancelled' };
    };
    await expect(adapter.compact()).resolves.toBeUndefined();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('canceled');
    expect(card?.title).toBe('已中止压缩上下文');
    expect(turnEnds(events).at(-1)).toMatchObject({ stopReason: 'background' });
  });

  it('★ 真失败：failed 红卡 + 引擎原文（绝不冒认成功）', async () => {
    const { adapter, events, transport } = await makeAdapter();
    transport.request = async (cmd) => {
      transport.requests.push(cmd);
      return { success: false, error: 'summarizer unavailable' };
    };
    await expect(adapter.compact()).resolves.toBeUndefined();
    const card = compactCards(events).at(-1);
    expect(card?.status).toBe('failed');
    expect(card?.title).toBe('summarizer unavailable');
    expect(turnEnds(events).at(-1)).toMatchObject({ stopReason: 'background' });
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
  it('message_end 里 narration:true 的思考块 → 下发 thinking.promote（带 messageId 供折叠层命中）', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'agent_start' });
    emitFrame(
      assistantEnd('msg-1', [
        { type: 'thinking', thinking: '先想想…' },
        { type: 'thinking', thinking: '这是答复', narration: true },
        { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
      ]),
    );
    expect(promotes(events)).toEqual([
      { type: 'thinking.promote', turnId: 1, text: '这是答复', messageId: 'msg-1' },
    ]);
  });

  it('不带 narration 的思考块一律不动（推理保持折叠）', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'agent_start' });
    emitFrame(assistantEnd('msg-1', [{ type: 'thinking', thinking: '纯推理' }]));
    expect(promotes(events)).toEqual([]);
  });

  it('相邻两个 narration 块按**倒序**下发（折叠层靠后缀依次切开，最终正文顺序不变）', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'agent_start' });
    emitFrame(
      assistantEnd('msg-1', [
        { type: 'thinking', thinking: '推理' },
        { type: 'thinking', thinking: '第一段', narration: true },
        { type: 'thinking', thinking: '第二段', narration: true },
      ]),
    );
    expect(promotes(events).map((e) => e.text)).toEqual(['第二段', '第一段']);
  });

  it('空文本的 narration 块不下发（不产生空正文段）', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'agent_start' });
    emitFrame(assistantEnd('msg-1', [{ type: 'thinking', thinking: '', narration: true }]));
    expect(promotes(events)).toEqual([]);
  });
});

describe('★ prompt_result 结构化失败字段（retryable / code / httpStatus）', () => {
  const failPrompt = async (error: Json): Promise<EngineEvent[]> => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const p = adapter.prompt('x');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);
    emitFrame({
      type: 'prompt_result',
      id: promptId,
      agentInvoked: true,
      status: 'error',
      sessionSettled: true,
      error,
    });
    await p;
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
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const pending = adapter.prompt('retry-normal');
    await flush();
    const promptId = String(transport.requests.find((request) => request.type === 'prompt')!.id);
    emitFrame({ type: 'auto_retry_start', attempt: 2, maxAttempts: 4, delayMs: 5, errorMessage: 'rate limited' });
    emitFrame(promptResultOk(promptId));
    await pending;

    const recoveredIndex = events.findIndex((event) => event.type === 'turn.retry.recovered');
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    expect(recoveredIndex).toBeGreaterThanOrEqual(0);
    expect(recoveredIndex).toBeLessThan(endedIndex);
    expect(events[recoveredIndex]).toMatchObject({ attempts: 2, source: 'engine' });
    expect(turnEnds(events)[0]!.stopReason).toBe('end_turn');
  });

  it('error 回合：exhausted 在 turn.ended 之前，attempts ≥ 1', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const pending = adapter.prompt('retry-error');
    await flush();
    const promptId = String(transport.requests.find((request) => request.type === 'prompt')!.id);
    emitFrame({ type: 'auto_retry_start', attempt: 3, maxAttempts: 3, delayMs: 5, errorMessage: 'upstream 529' });
    emitFrame(promptResultError(promptId));
    await pending;

    const exhaustedIndex = events.findIndex((event) => event.type === 'turn.retry.exhausted');
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    expect(exhaustedIndex).toBeGreaterThanOrEqual(0);
    expect(exhaustedIndex).toBeLessThan(endedIndex);
    expect(events[exhaustedIndex]).toMatchObject({ attempts: 3, source: 'engine' });
    expect(turnEnds(events)[0]!.stopReason).toBe('error');
  });

  it('cancelEngineRetry：先发 cancelled 再 abort_retry；清 id 后不重复结算', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const pending = adapter.prompt('retry-cancel');
    await flush();
    const promptId = String(transport.requests.find((request) => request.type === 'prompt')!.id);
    emitFrame({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 5, errorMessage: 'rate limited' });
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

    emitFrame(promptResultOk(promptId));
    await pending;
    expect(retryEventTypes(events)).toEqual(['turn.retry.cancelled']);
  });

  it('dispose：在途 turn 以 cancelled 结清，重试 cancelled 在 turn.ended 前，prompt resolve', async () => {
    const { adapter, emitFrame, events } = await makeAdapter();
    const pending = adapter.prompt('dispose-retry');
    const outcome = pending.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    );
    await flush();
    emitFrame({ type: 'auto_retry_start', attempt: 2, maxAttempts: 3, delayMs: 5, errorMessage: 'rate limited' });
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

  it('auto_retry_start 携带硬配额 429 时立即发 abort_retry 且零 turn.retry.scheduled，终态按 error 收口', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const pending = adapter.prompt('quota-auto-retry');
    await flush();
    const promptId = String(transport.requests.find((request) => request.type === 'prompt')!.id);
    emitFrame({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 5000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056) (type=rate_limit_error)',
    });
    await flush();

    expect(events.some((event) => event.type === 'turn.retry.scheduled')).toBe(false);
    expect(transport.requests.some((request) => request.type === 'abort_retry')).toBe(true);

    emitFrame({ type: 'prompt_result', id: promptId, status: 'aborted', sessionSettled: true });
    await pending;

    const err = events.filter((e) => e.type === 'error').at(-1);
    expect(err).toMatchObject({ type: 'error', source: 'provider', transient: false });
    expect(turnEnds(events).at(-1)?.stopReason).toBe('error');
  });
});

describe('OmpAdapter 自发 2-turn / 跨回合子代理 jsonl 用量 / 退出与销毁终态回归', () => {
  it('★ prompt_result 后、agent_start 前到达的 custom async-result 不得被 dropLateAfterSettle 误丢，2-turn background 完整收敛', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const pending = adapter.prompt('dispatch bg');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    emitFrame({
      type: 'tool_execution_start',
      toolCallId: 'call-task-1',
      toolName: 'task',
      args: { tasks: [{ id: 't1', description: 'audit bg' }] },
    });
    emitFrame({
      type: 'subagent_lifecycle',
      payload: { id: 't1', agent: 'reviewer', parentToolCallId: 'call-task-1', detached: true, status: 'started' },
    });
    emitFrame({ type: 'agent_end', isTerminal: true, awaitingAsyncWork: true });
    emitFrame({ type: 'prompt_result', id: promptId, status: 'completed', sessionSettled: false });
    await pending;

    // 窗口缝隙：prompt_result 已落、agent_start 未起前收到 custom/async-result，不得丢弃。
    emitFrame(asyncResultEnvelope('t1', '子代理结论'));
    emitFrame({ type: 'agent_start' });
    emitFrame({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: '已整合子代理结论完成答复' },
    });
    emitFrame(assistantMessageEnd({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }));
    emitFrame({ type: 'agent_end', isTerminal: true, awaitingAsyncWork: false });
    emitFrame({ type: 'session_settled' });

    const cardFrames = events.filter(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'call-task-1',
    );
    expect(cardFrames.at(-1)?.status).toBe('completed');
    const ends = turnEnds(events);
    expect(ends).toHaveLength(2);
    expect(ends[0]!.backgroundPending).toBe(true);
    expect(ends[1]).toMatchObject({ stopReason: 'background', backgroundKind: 'task' });
    expect(ends[1]!.backgroundPending).not.toBe(true);
    expect(events.filter((e) => e.type === 'session.status').at(-1)).toMatchObject({ status: 'idle' });
    await adapter.dispose();
  });

  it('★ T1 子代理转写 jsonl 在 T1 结算后才落盘：不被 T2 openTurn 清零，也不混入 T2，由 takeBackgroundUsage 回收', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-bg-jsonl-'));
    try {
      const subFile = join(dir, 'sub-t1.jsonl');
      writeFileSync(subFile, '');
      const { adapter, emitFrame, events, transport } = await makeAdapter();

      const p1 = adapter.prompt('turn 1');
      await flush();
      const pid1 = String(transport.requests.find((r) => r.type === 'prompt')!.id);
      emitFrame({
        type: 'subagent_lifecycle',
        payload: { id: 'sub-t1', agent: 'reviewer', parentToolCallId: 'call-sub-t1', sessionFile: subFile, status: 'started' },
      });
      emitFrame({ type: 'prompt_result', id: pid1, status: 'completed', sessionSettled: true });
      await p1;

      // Turn 1 已结算后，子代理继续写转写并完成，随即 Turn 2 启动。
      writeFileSync(
        subFile,
        JSON.stringify({
          type: 'message',
          timestamp: new Date().toISOString(),
          message: { role: 'assistant', model: 'anthropic/claude-sonnet-4-6', usage: { input: 120, output: 30, cacheRead: 10, cacheWrite: 0 } },
        }) + '\n',
      );
      const p2 = adapter.prompt('turn 2');
      await flush();
      const pid2 = String(transport.requests.filter((r) => r.type === 'prompt').at(-1)!.id);
      emitFrame({ type: 'prompt_result', id: pid2, status: 'completed', sessionSettled: true });
      await p2;

      const ends = turnEnds(events);
      expect(ends).toHaveLength(2);
      expect(ends[1]!.usage).toBeUndefined();
      expect(adapter.takeBackgroundUsage()).toMatchObject({
        inputTokens: 130,
        cachedInputTokens: 10,
        outputTokens: 30,
        apiCalls: 1,
      });
      expect(adapter.takeBackgroundUsage()).toBeUndefined();
      await adapter.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 进程意外退出：先 emitError 再 turn.ended(error)，最终状态锁定 error 且不为 turn-abandoned', async () => {
    const { adapter, emitExit, events } = await makeAdapter();
    const pending = adapter.prompt('run');
    const outcome = pending.then(
      () => 'resolved' as const,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await flush();

    emitExit({ code: 1, signal: null, error: new Error('boom') });
    await expect(outcome).resolves.toBe('boom');
    const ends = turnEnds(events);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('error');
    const statuses = events
      .filter((e): e is Extract<EngineEvent, { type: 'session.status' }> => e.type === 'session.status')
      .map((e) => e.status);
    expect(statuses.at(-1)).toBe('error');
    await adapter.dispose();
  });

  it('★ dispose() 在途 turn 结算不补发 idle，终态维持 closed', async () => {
    const { adapter, events } = await makeAdapter();
    const pending = adapter.prompt('run');
    await flush();
    events.length = 0;
    await adapter.dispose();
    await pending;

    const statuses = events
      .filter((e): e is Extract<EngineEvent, { type: 'session.status' }> => e.type === 'session.status')
      .map((e) => e.status);
    expect(statuses).not.toContain('idle');
    expect(turnEnds(events).at(-1)?.stopReason).toBe('cancelled');
  });
});

describe('OmpAdapter 引导中遇主动停止与看门狗隔离', () => {
  it('用户 cancel() 标 cancelRequested（降级 completed 仍收口 cancelled）并阻断 steer()', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const p = adapter.prompt('run');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    await adapter.cancel();
    expect(transport.requests.some((r) => r.type === 'abort_and_restore_queue')).toBe(true);
    // 停止后 steer 必须被前置拦住，不再下发 steer RPC
    await expect(adapter.steer('late steer', undefined, 'q-after-stop')).resolves.toBe(false);
    expect(transport.requests.some((r) => r.type === 'steer')).toBe(false);

    // 引擎即便回降级 completed，因 cancelRequested=true 仍按 cancelled 收口
    emitFrame(promptResultOk(promptId));
    await p;
    expect(turnEnds(events).at(-1)?.stopReason).toBe('cancelled');
  });

  it('看门狗 abort 不置 cancelRequested（不把超时降级误判为用户主动取消）', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter({ turnTimeoutMin: 1 });
    vi.useFakeTimers();
    const p = adapter.prompt('slow turn');
    await vi.advanceTimersByTimeAsync(0);
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    // 推进到看门狗首次触发：下发 abort_and_restore_queue，但不置 cancelRequested
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.requests.some((r) => r.type === 'abort_and_restore_queue')).toBe(true);
    expect(events.some((e) => e.type === 'error' && e.code === 'watchdog-idle-timeout')).toBe(true);

    // 若引擎恢复并以 completed 收口，不得被误打成 cancelled
    emitFrame(promptResultOk(promptId));
    await p;
    expect(turnEnds(events).at(-1)?.stopReason).toBe('end_turn');
  });

  it('steer() 在无活跃回合时直接拒发；RPC 在途遇 cancel() 后补发 abort_and_restore_queue 并返回 false', async () => {
    const { adapter, emitFrame, transport } = await makeAdapter();
    // 空闲态拒发
    await expect(adapter.steer('idle steer', undefined, 'q-idle')).resolves.toBe(false);
    expect(transport.requests.some((r) => r.type === 'steer')).toBe(false);

    let resolveSteer!: (res: Json) => void;
    transport.request = async (command) => {
      transport.requests.push(command);
      if (command.type === 'steer') {
        return new Promise<Json>((resolve) => {
          resolveSteer = resolve;
        });
      }
      return { success: true, data: {} };
    };

    const p = adapter.prompt('working');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    const steerPromise = adapter.steer('mid-flight', undefined, 'q-mid');
    await flush();
    await adapter.cancel();
    const abortsBeforeSteerResolve = transport.requests.filter((r) => r.type === 'abort_and_restore_queue').length;

    resolveSteer({ success: true, data: {} });
    await expect(steerPromise).resolves.toBe(false);
    await flush();
    const abortsAfterSteerResolve = transport.requests.filter((r) => r.type === 'abort_and_restore_queue').length;
    expect(abortsAfterSteerResolve).toBeGreaterThan(abortsBeforeSteerResolve);

    emitFrame(promptResultOk(promptId));
    await p;
  });

  it('★ 真实 todowrite/wire 线序端到端回归：完整方案 stop → todo_reminder → todo → 补充说明，双端折叠与结论完整保留', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const p = adapter.prompt('给出完整方案');
    await flush();
    const promptId = String(transport.requests.find((r) => r.type === 'prompt')!.id);

    // 1) 前置真实工具调用（Bash）
    emitFrame({ type: 'agent_start' });
    emitFrame({ type: 'turn_start' });
    emitFrame({ type: 'tool_execution_start', toolCallId: 'tc-bash', toolName: 'bash', args: { command: 'ls' } });
    emitFrame({ type: 'tool_execution_end', toolCallId: 'tc-bash', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false });

    // 2) 主方案：thinking(msg-324) + 完整方案正文(msg-324, stop) → turn_end
    const fullPlan = '方案已按评审意见修订完毕。\n\n## 一、核心结论\n完整 7475 字方案主体';
    emitFrame({ type: 'message_update', messageId: 'msg-324', assistantMessageEvent: { type: 'thinking_delta', delta: '主方案思考' } });
    emitFrame({ type: 'message_update', messageId: 'msg-324', assistantMessageEvent: { type: 'text_delta', delta: fullPlan } });
    emitFrame({
      type: 'message_end',
      messageId: 'msg-324',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: '主方案思考' },
          { type: 'text', text: fullPlan },
        ],
      },
    });
    emitFrame({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop', duration: 200 } });

    // 3) 引擎注入 todo_reminder + 非终态 agent_end → 同一回合内续跑清理 todo + 输出补充说明
    const pendingTodos = [{ content: '按阻断/主要意见修订并复审', status: 'pending' }];
    emitFrame({ type: 'todo_reminder', todos: pendingTodos, attempt: 1, maxAttempts: 3 });
    emitFrame({ type: 'agent_end', isTerminal: false, yielded: false });
    emitFrame({ type: 'agent_start' });
    emitFrame({ type: 'turn_start' });

    emitFrame({ type: 'message_update', messageId: 'msg-325', assistantMessageEvent: { type: 'thinking_delta', delta: '清理过期 todo' } });
    emitFrame({
      type: 'message_end',
      messageId: 'msg-325',
      message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          { type: 'thinking', thinking: '清理过期 todo' },
          { type: 'toolCall', id: 'tc-todo', name: 'todo', arguments: { op: 'done' } },
        ],
      },
    });
    emitFrame({ type: 'tool_execution_start', toolCallId: 'tc-todo', toolName: 'todo', args: { op: 'done' } });
    emitFrame({ type: 'tool_execution_end', toolCallId: 'tc-todo', toolName: 'todo', result: { content: [{ type: 'text', text: 'Remaining items: none.' }] }, isError: false });

    const supplement = '已完成。方案正文与评审留痕已在上一条回复交付，以下为补齐补充。';
    emitFrame({ type: 'message_update', messageId: 'msg-327', assistantMessageEvent: { type: 'text_delta', delta: supplement } });
    emitFrame({
      type: 'message_end',
      messageId: 'msg-327',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: supplement }],
      },
    });
    emitFrame({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop', duration: 80 } });
    emitFrame({ type: 'agent_end', isTerminal: true, yielded: true });
    emitFrame(promptResultOk(promptId));
    await p;

    // text.continued 必须先于 plan.update 到达
    const continuedIdx = events.findIndex((e) => e.type === 'text.continued');
    const planIdx = events.findIndex((e) => e.type === 'plan.update');
    expect(continuedIdx).toBeGreaterThanOrEqual(0);
    expect(planIdx).toBeGreaterThan(continuedIdx);
    expect(events[continuedIdx]).toEqual({
      type: 'text.continued',
      turnId: 1,
      messageId: 'msg-324',
      reason: 'todo_reminder',
    });

    // 真实折叠 + 远程投影 + 双端 buildRenderItems / buildTurnConclusions 校验
    let seq = 0;
    let messages: UnifiedMessage[] = [];
    for (const ev of events) {
      messages = foldMessages(messages, ev, { now: () => 1000 + seq, uuid: () => `u-${seq++}` });
    }
    const desktopItems = buildRenderItems(messages);
    const desktopVisibleTexts = desktopItems.flatMap((it) =>
      it.type === 'msg' && it.msg.kind === 'text' ? [it.msg.text] : [],
    );
    expect(desktopVisibleTexts).toEqual([fullPlan, supplement]);
    const worked = desktopItems.find((it) => it.type === 'worked');
    expect(worked?.type).toBe('worked');
    if (worked?.type === 'worked') {
      const innerKinds = worked.items.map((it) => (it.type === 'tools' ? 'tools' : it.type === 'msg' ? it.msg.kind : 'worked'));
      expect(innerKinds).toContain('tools');
      expect(innerKinds).toContain('thinking');
      expect(innerKinds).not.toContain('text');
    }

    const remoteMsgs = toRemoteMessages(messages);
    const mobileItems = buildRenderItems(remoteMsgs);
    const mobileVisibleTexts = mobileItems.flatMap((it) =>
      it.type === 'msg' && it.msg.kind === 'text' ? [it.msg.text] : [],
    );
    expect(mobileVisibleTexts).toEqual([fullPlan, supplement]);

    const turnEnd = messages.find((m) => m.kind === 'turn_end')!;
    expect(buildTurnConclusions(messages).get(turnEnd.id)).toBe(`${fullPlan}\n\n${supplement}`);
    expect(buildTurnConclusions(remoteMsgs).get(turnEnd.id)).toBe(`${fullPlan}\n\n${supplement}`);

    // 连续 Reminder 2/3（plan entries 不变）也会给第二段 stop 正文落标且双方均保留
    const secondAdapter = await makeAdapter();
    const p2 = secondAdapter.adapter.prompt('多次提醒');
    await flush();
    const pid2 = String(secondAdapter.transport.requests.find((r) => r.type === 'prompt')!.id);
    secondAdapter.emitFrame({ type: 'agent_start' });
    secondAdapter.emitFrame({ type: 'message_update', messageId: 'r1', assistantMessageEvent: { type: 'text_delta', delta: '交付一' } });
    secondAdapter.emitFrame({ type: 'message_end', messageId: 'r1', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '交付一' }] } });
    secondAdapter.emitFrame({ type: 'todo_reminder', todos: pendingTodos, attempt: 1, maxAttempts: 3 });
    secondAdapter.emitFrame({ type: 'message_update', messageId: 'r2', assistantMessageEvent: { type: 'text_delta', delta: '交付二' } });
    secondAdapter.emitFrame({ type: 'message_end', messageId: 'r2', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '交付二' }] } });
    secondAdapter.emitFrame({ type: 'todo_reminder', todos: pendingTodos, attempt: 2, maxAttempts: 3 });
    secondAdapter.emitFrame({ type: 'message_update', messageId: 'r3', assistantMessageEvent: { type: 'thinking_delta', delta: '最终收口思考' } });
    secondAdapter.emitFrame({ type: 'message_update', messageId: 'r3', assistantMessageEvent: { type: 'text_delta', delta: '最终补充' } });
    secondAdapter.emitFrame({
      type: 'message_end',
      messageId: 'r3',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: '最终收口思考' }, { type: 'text', text: '最终补充' }] },
    });
    secondAdapter.emitFrame(promptResultOk(pid2));
    await p2;
    expect(secondAdapter.events.filter((e) => e.type === 'text.continued')).toHaveLength(2);
    let msgs2: UnifiedMessage[] = [];
    for (const ev of secondAdapter.events) {
      msgs2 = foldMessages(msgs2, ev, { now: () => 2000 + seq, uuid: () => `u2-${seq++}` });
    }
    expect(
      buildRenderItems(msgs2).flatMap((it) => (it.type === 'msg' && it.msg.kind === 'text' ? [it.msg.text] : [])),
    ).toEqual(['交付一', '交付二', '最终补充']);

    // 正常回合（无 todo_reminder）：零 text.continued 事件
    const cleanAdapter = await makeAdapter();
    const p3 = cleanAdapter.adapter.prompt('普通问答');
    await flush();
    const pid3 = String(cleanAdapter.transport.requests.find((r) => r.type === 'prompt')!.id);
    cleanAdapter.emitFrame({ type: 'agent_start' });
    cleanAdapter.emitFrame({ type: 'message_update', messageId: 'c1', assistantMessageEvent: { type: 'text_delta', delta: '正常答复' } });
    cleanAdapter.emitFrame({ type: 'message_end', messageId: 'c1', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '正常答复' }] } });
    cleanAdapter.emitFrame(promptResultOk(pid3));
    await p3;
    expect(cleanAdapter.events.some((e) => e.type === 'text.continued')).toBe(false);
  });

  it('★ auto_retry_start 拦截硬配额后若 session_settled 早于 prompt_result 到达仍发终态 error 与 error 收口', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const pending = adapter.prompt('quota-early-settled');
    await flush();
    const pid = String(transport.requests.find((r) => r.type === 'prompt')!.id);
    emitFrame({ type: 'agent_start' });
    emitFrame({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 5_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    expect(transport.requests.filter((r) => r.type === 'abort_retry')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'turn.retry.scheduled')).toHaveLength(0);

    // session_settled 早于 prompt_result 到达
    emitFrame({ type: 'session_settled' });
    // 迟到的 prompt_result 不得再补发重复 error / turn.ended
    emitFrame(promptResultOk(pid));
    await pending;

    const errs = events.filter((e) => e.type === 'error');
    const ended = turnEnds(events);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ transient: false, status: 429 });
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ stopReason: 'error' });
  });

  it('★ auto_retry_start 硬配额遇到 abort_retry/abort 均失败时强制收口并销毁 transport，cancelEngineRetry 拒绝时如实上抛', async () => {
    // 1. hard quota: abort_retry 返回 success:false 且 abort 也失败 → 立即以单次 error 收口并静默 dispose transport（即使 dispose 触发 onExit 也不得补发 omp-exit 错误）
    const h1 = await makeAdapter();
    const origReq1 = h1.transport.request.bind(h1.transport);
    h1.transport.request = async (cmd, opts) => {
      if (cmd.type === 'abort_retry') {
        h1.transport.requests.push(cmd);
        return { type: 'response', id: cmd.id, command: 'abort_retry', success: false, error: 'not retrying' };
      }
      if (cmd.type === 'abort') {
        h1.transport.requests.push(cmd);
        return { type: 'response', id: cmd.id, command: 'abort', success: false, error: 'abort denied' };
      }
      return origReq1(cmd, opts);
    };
    h1.transport.dispose = async () => {
      h1.transport.disposed += 1;
      h1.emitExit({ code: 1, signal: null, error: new Error('force killed') });
    };
    const pending1 = h1.adapter.prompt('quota-abort-both-fail');
    await flush();
    h1.emitFrame({ type: 'agent_start' });
    h1.emitFrame({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 5_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await pending1;
    await vi.waitFor(() => {
      expect(h1.transport.disposed).toBeGreaterThanOrEqual(1);
    });
    expect(h1.transport.requests.filter((r) => r.type === 'abort_retry')).toHaveLength(1);
    expect(h1.transport.requests.filter((r) => r.type === 'abort')).toHaveLength(1);
    expect(h1.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(h1.events.some((e) => e.type === 'error' && e.code === 'omp-exit')).toBe(false);
    expect(turnEnds(h1.events)).toHaveLength(1);
    expect(turnEnds(h1.events)[0]).toMatchObject({ stopReason: 'error' });

    // 2. cancelEngineRetry: abort_retry 返回 success:false 必须上抛拒绝
    const h2 = await makeAdapter();
    const origReq2 = h2.transport.request.bind(h2.transport);
    h2.transport.request = async (cmd, opts) => {
      if (cmd.type === 'abort_retry') {
        h2.transport.requests.push(cmd);
        return { type: 'response', id: cmd.id, command: 'abort_retry', success: false, error: 'rejected' };
      }
      return origReq2(cmd, opts);
    };
    const pending2 = h2.adapter.prompt('cancel-retry-reject');
    await flush();
    const pid2 = String(h2.transport.requests.find((r) => r.type === 'prompt')!.id);
    h2.emitFrame({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 5_000, errorMessage: 'HTTP 429' });
    await expect(h2.adapter.cancelEngineRetry()).rejects.toThrow(/abort_retry rejected/);
    h2.emitFrame(promptResultOk(pid2));
    await pending2;
  });

  it('★ P0-1/P0-2/P1-1: abortBlockedRetry 全失败静默强停、首次 abort_retry 成功后新 attempt 升级强停、旧回合迟到失败不误杀新回合', async () => {
    // 1. P0-1: abortBlockedRetry 遇到 abort_retry/abort_and_restore_queue/abort 全部失败 → 不吞错，静默强停并结清 turn
    const hStrict = await makeAdapter();
    const origStrict = hStrict.transport.request.bind(hStrict.transport);
    hStrict.transport.request = async (cmd, opts) => {
      if (cmd.type === 'abort_retry' || cmd.type === 'abort_and_restore_queue' || cmd.type === 'abort') {
        hStrict.transport.requests.push(cmd);
        return { type: 'response', id: cmd.id, command: cmd.type, success: false, error: 'denied' };
      }
      return origStrict(cmd, opts);
    };
    hStrict.transport.dispose = async () => {
      hStrict.transport.disposed += 1;
      hStrict.emitExit({ code: 1, signal: null, error: new Error('killed') });
    };
    const pStrict = hStrict.adapter.prompt('strict-never');
    await flush();
    hStrict.emitFrame({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 5_000, errorMessage: 'HTTP 429' });
    await hStrict.adapter.abortBlockedRetry(1);
    await pStrict;
    expect(hStrict.transport.disposed).toBe(1);
    expect(hStrict.events.some((e) => e.type === 'error' && e.code === 'omp-exit')).toBe(false);
    expect(turnEnds(hStrict.events)).toEqual([expect.objectContaining({ stopReason: 'error' })]);

    // 2. P0-2: 硬配额首次 abort_retry 返回 success:true，随后引擎仍发 attempt=2 → 升级 abort；若仍发 attempt=3 → 静默强停
    const hProg = await makeAdapter();
    hProg.transport.dispose = async () => {
      hProg.transport.disposed += 1;
      hProg.emitExit({ code: 1, signal: null, error: new Error('killed') });
    };
    const pProg = hProg.adapter.prompt('quota-progress');
    await flush();
    hProg.emitFrame({ type: 'agent_start' });
    hProg.emitFrame({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 5_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await flush();
    expect(hProg.transport.requests.filter((r) => r.type === 'abort_retry')).toHaveLength(1);
    // 同 attempt=1 重放仍去重
    hProg.emitFrame({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 5_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await flush();
    expect(hProg.transport.requests.filter((r) => r.type === 'abort')).toHaveLength(0);
    // 更高级 attempt=2 到达 → 作废旧确认，直接升级 abort
    hProg.emitFrame({
      type: 'auto_retry_start',
      attempt: 2,
      maxAttempts: 5,
      delayMs: 5_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await flush();
    expect(hProg.transport.requests.filter((r) => r.type === 'abort_retry')).toHaveLength(1);
    expect(hProg.transport.requests.filter((r) => r.type === 'abort')).toHaveLength(1);
    // 升级 abort 后引擎仍发 attempt=3 → 不回退重发 abort_retry，直接静默强停
    hProg.emitFrame({
      type: 'auto_retry_start',
      attempt: 3,
      maxAttempts: 5,
      delayMs: 5_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await pProg;
    await vi.waitFor(() => expect(hProg.transport.disposed).toBe(1));
    expect(hProg.transport.requests.filter((r) => r.type === 'abort_retry')).toHaveLength(1);
    expect(hProg.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(turnEnds(hProg.events)).toEqual([expect.objectContaining({ stopReason: 'error' })]);

    // 3. P1-1: 旧回合 1 的 abort_retry 延迟失败时若已进入新回合 2，绝不发 abort 也不 dispose 误杀新回合
    const hStale = await makeAdapter();
    let rejectOldAbortRetry!: (err: Error) => void;
    const origStale = hStale.transport.request.bind(hStale.transport);
    hStale.transport.request = async (cmd, opts) => {
      if (cmd.type === 'abort_retry') {
        hStale.transport.requests.push(cmd);
        return new Promise((_res, rej) => {
          rejectOldAbortRetry = rej;
        });
      }
      return origStale(cmd, opts);
    };
    const p1 = hStale.adapter.prompt('turn-1');
    await flush();
    const pid1 = String(hStale.transport.requests.find((r) => r.type === 'prompt')!.id);
    hStale.emitFrame({ type: 'agent_start' });
    hStale.emitFrame({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 5_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await flush();
    // 旧回合 1 先收尾，紧接着开启新回合 2
    hStale.emitFrame({ type: 'prompt_result', id: pid1, status: 'aborted', sessionSettled: true });
    await p1;
    const p2 = hStale.adapter.prompt('turn-2');
    await flush();
    const pid2 = String(hStale.transport.requests.filter((r) => r.type === 'prompt').at(-1)!.id);
    // 此时旧回合 1 的 abort_retry 迟到 reject：不得对新回合 2 发 abort 或 dispose
    rejectOldAbortRetry(new Error('stale abort_retry failed'));
    await flush();
    expect(hStale.transport.requests.filter((r) => r.type === 'abort')).toHaveLength(0);
    expect(hStale.transport.disposed).toBe(0);
    hStale.emitFrame(promptResultOk(pid2));
    await p2;

    // 4. Round-5 P1: 同一活跃回合内 transport A 的 abort_retry 在途时 transport 被换代为 B，A 迟到失败绝不 dispose B
    const hSwap = await makeAdapter();
    let rejectOldTransportAbortRetry!: (err: Error) => void;
    const origSwap = hSwap.transport.request.bind(hSwap.transport);
    hSwap.transport.request = async (cmd, opts) => {
      if (cmd.type === 'abort_retry') {
        hSwap.transport.requests.push(cmd);
        return new Promise((_res, rej) => {
          rejectOldTransportAbortRetry = rej;
        });
      }
      return origSwap(cmd, opts);
    };
    const pSwap = hSwap.adapter.prompt('same-turn-transport-swap');
    await flush();
    const pidSwap = String(hSwap.transport.requests.find((r) => r.type === 'prompt')!.id);
    hSwap.emitFrame({ type: 'agent_start' });
    hSwap.emitFrame({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 5_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await flush();
    // 模拟审批档重启换代为新 transport B（保留同一活跃回合）
    const newTransportRequests: Json[] = [];
    let newTransportDisposed = 0;
    const transportB: FakeTransport = {
      ...hSwap.transport,
      requests: newTransportRequests,
      async request(cmd) {
        newTransportRequests.push(cmd);
        return { success: true, data: {} };
      },
      async dispose() {
        newTransportDisposed += 1;
      },
    };
    (hSwap.adapter as unknown as { transport: FakeTransport | undefined }).transport = transportB;
    // 旧 transport A 的 abort_retry 迟到失败 → 必须识别为陈旧 transport，不得向 B 发 abort 也不得 dispose B
    rejectOldTransportAbortRetry(new Error('old transport A abort_retry failed'));
    await flush();
    expect(newTransportRequests.filter((r) => r.type === 'abort')).toHaveLength(0);
    expect(newTransportDisposed).toBe(0);
    // 原回合在新 transport B 上仍保持活跃，正常收口
    hSwap.emitFrame({ type: 'prompt_result', id: pidSwap, status: 'aborted', sessionSettled: true });
    await pSwap;
  });
});
