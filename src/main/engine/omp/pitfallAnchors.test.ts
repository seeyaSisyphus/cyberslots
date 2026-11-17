/**
 * omp 坑位锚点（P6）—— `.agents/skills/engine-onboard/references/04-pitfalls.md`
 * 的 **13 类元坑** + **逐引擎坑索引（omp 行）** 逐条一个**可执行回归锚点**。
 *
 * 为什么单独一个文件：这些坑的共同点是「**不报错、只是行为不对**」（同一个 bug 在
 * omp/claude/codex/kimi/opencode 各家各修过一遍）。把「防住它的那条判据」钉成用例，
 * 下一个接入者改坏时才有人替他喊停。每条 `it` 的**标题前缀**给坑位编号，正文注释写
 * 「防的是什么坑 / 历史事故出处」。
 *
 * 锚点纪律（技能红线 12「禁假绿」）：**不许 skip / todo**；改坏实现必须真红
 * （断言对着行为，不是对着实现细节的复述）。
 *
 * 框架：与 `OmpAdapter.test.ts` 同一手法 —— **不 spawn、不连网**，直调私有
 * `handleFrame` 驱动帧流，`transport` 换成记录出站帧的假对象；帧样本取自
 * `./fixtures/rpcSamples`（探针原始帧的脱敏副本，代码不引用 `.dev`）。
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { filterLocations } from '@shared/virtualPath';

// `node:child_process` 只被传输层用（本包唯一要真跑 `spawn` 的锚点是家族坑 a 的
// 「cwd 到位」—— 用受控假子进程驱动**真身**传输层，与 `rpcTransport.test.ts` 同法）。
const spawnState = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawnState.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: vi.fn(), awaitEngineTreeExit: vi.fn(async () => true) }));

import { compatAudit } from '../compatAudit';
import * as ompSharedResolve from '../ompShared/resolveOmp';
import { ASYNC_WORK_CEILING_MS, OmpAdapter, buildOmpArgs } from './OmpAdapter';
import * as ompResolve from './identity';
import { OmpTransport, type OmpFrame, type OmpTransportLike, type OmpTransportOptions } from './rpcTransport';
import { OmpSubagentUsage } from './subagentUsage';
import {
  READY_V2,
  asyncResultEnvelope,
  assistantMessageEnd,
  negotiateAck,
  promptResultOk,
  setEventFilterAck,
  subagentLifecycle,
} from './fixtures/rpcSamples';

type Json = Record<string, unknown>;

interface FakeTransport extends OmpTransportLike {
  sent: Json[];
  requests: Json[];
  disposed: number;
  onRequest?: (command: OmpFrame) => Promise<OmpFrame>;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const adapters: OmpAdapter[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const a of adapters.splice(0)) await a.dispose();
});

async function makeAdapter(opts: {
  onRequest?: (command: OmpFrame) => Promise<OmpFrame>;
  keepStartup?: boolean;
} = {}): Promise<{
  adapter: OmpAdapter;
  emitFrame: (frame: OmpFrame) => void;
  events: EngineEvent[];
  transport: FakeTransport;
}> {
  const events: EngineEvent[] = [];
  let seq = 0;
  let onFrame: ((frame: OmpFrame) => void) | undefined;
  const transport: FakeTransport = {
    sent: [],
    requests: [],
    disposed: 0,
    pid: 424242,
    stderrTail: '',
    isExited: false,
    onRequest: opts.onRequest,
    get maxOutboundBytes() {
      return 1024 * 1024;
    },
    async start() {
      return undefined;
    },
    send(frame) {
      this.sent.push(frame);
    },
    async request(command) {
      transport.requests.push(command);
      if (transport.onRequest) return transport.onRequest(command);
      if (command.type === 'get_state') {
        return { success: true, data: { sessionFile: '/tmp/omp-fixture/session.jsonl' } };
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
      createTransport: (transportOpts: OmpTransportOptions) => {
        onFrame = transportOpts.onFrame;
        return transport;
      },
    },
    (e) => events.push(e),
  );
  adapters.push(adapter);
  await adapter.start();
  await flush();
  if (!opts.keepStartup) {
    transport.requests.length = 0;
    transport.sent.length = 0;
    events.length = 0;
  }
  return {
    adapter,
    emitFrame: (frame: OmpFrame) => onFrame?.(frame),
    events,
    transport,
  };
}

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T): Extract<EngineEvent, { type: T }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

const cardsFor = (events: EngineEvent[], toolCallId: string) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === toolCallId);

/** 起一个宿主回合并返回其 prompt id（回合的收尾帧由调用方推进）。 */
async function openPrompt(
  adapter: OmpAdapter,
  transport: FakeTransport,
  text = 'hi',
): Promise<string> {
  void adapter.prompt(text);
  await flush();
  return String(transport.requests.find((r) => r.type === 'prompt')!.id);
}

// ============================================================ 元坑 1 静默吞错

describe('锚点 · omp 元坑 1（静默吞错把「协议写错」伪装成引擎不支持）', () => {
  it('【元坑1】可选面命令被拒 / 抛错必须经 compatAudit 记账 —— 不把协议失败读成「引擎没有这个能力」', async () => {
    // 防的坑（04-pitfalls §一.1）：`.catch(() => undefined)` 吞掉的是**降级路径本身**
    // —— omp 思考档因此 5 个月未生效、codex 协作模式 2 个月未生效。RPC 面同样有
    // 「无回执 / 静默拒绝」形态，故 `requestQuiet` 的两个分支（success!==true / throw）
    // 都**必须留痕**，否则「订阅没开」「ask 没开」会被读成「引擎不支持」。
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    await makeAdapter({
      keepStartup: true,
      onRequest: async (command) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionFile: '/tmp/omp-fixture/session.jsonl' } };
        }
        if (command.type === 'set_subagent_subscription') {
          return { success: false, error: 'unsupported' };
        }
        if (command.type === 'set_ask_dialog') {
          throw new Error('no response');
        }
        return { success: true, data: {} };
      },
    });

    expect(record).toHaveBeenCalledWith(
      'omp',
      'rejected-method',
      'set_subagent_subscription',
      expect.anything(),
    );
    // 抛错路径同样留痕（不是静默 return）。
    expect(record).toHaveBeenCalledWith('omp', 'rejected-method', 'set_ask_dialog', expect.anything());
    record.mockRestore();
  });

  it('【元坑1】两处「回读 / 水位拉取」失败必须记账：思考档回读失败、上下文两源皆失效', async () => {
    // 防的坑（红线 1）：这两条 `.catch(() => undefined)` 吞掉的正是**唯一的实证通道**——
    // 思考档回读失败会让「档位是否真生效」无声消失（omp 思考档旧伤同面）；上下文水位
    // 两源（get_session_stats / get_state）同时失效会让 ContextRing 静默停摆却无解释。
    const { adapter, emitFrame, transport } = await makeAdapter();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    transport.onRequest = async () => {
      throw new Error('rpc offline');
    };

    await expect(adapter.prompt('hi', undefined, 'high')).rejects.toThrow('rpc offline');
    expect(record).toHaveBeenCalledWith(
      'omp',
      'protocol-mismatch',
      'thinking-level-readback-failed',
      expect.anything(),
    );

    record.mockClear();
    emitFrame(assistantMessageEnd({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }));
    await flush();
    expect(record).toHaveBeenCalledWith(
      'omp',
      'protocol-mismatch',
      'context-usage-unavailable',
      expect.anything(),
    );
    record.mockRestore();
  });
});

// ================================================== 元坑 2 后台账本只增不减

describe('锚点 · omp 元坑 2（后台账本只增不减 → 死锁）', () => {
  it('【元坑2】父回合内消费完异步作业 → turn.ended 不背 backgroundPending（死锁回归锚点）', async () => {
    // 防的坑（04-pitfalls §一.2，两起真事故）：「子代理晚于父回合完成 → 引擎自起接续
    // 回合」的假设下，父回合内 `wait_agent` 消费完结果时接续回合**永不到来** →
    // backgroundPending 恒 true → 赛马初审死锁 / 台账挂整夜。
    // 判据：终态减记路径必须与登记同源，`turn.ended.backgroundPending` 只许在**账本
    // 真有存活项**时为 true（settleTurn 里 `bgLedger.hasPending()` 并入）。
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const promptId = await openPrompt(adapter, transport);

    emitFrame({ type: 'agent_start' });
    // 异步作业登记（真机形态：`details.async = {state, jobId, type}`）
    emitFrame({
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'bash',
      result: { content: [], details: { async: { state: 'running', jobId: 'bg_1', type: 'bash' } } },
    });
    expect(of(events, 'background.status').at(-1)?.alive).toBe(1);
    // 父回合内把结果消费完（引擎在 update 帧上报终态）→ 即刻减记
    emitFrame({
      type: 'tool_execution_update',
      toolCallId: 'c1',
      toolName: 'bash',
      partialResult: { content: [], details: { async: { state: 'completed', jobId: 'bg_1', type: 'bash' } } },
    });
    expect(of(events, 'background.status').at(-1)?.alive).toBe(0);

    emitFrame(promptResultOk(promptId));
    const ended = of(events, 'turn.ended').at(-1)!;
    // 只增不减的实现会在这里恒带 backgroundPending:true（= 旧死锁形态）。
    expect(ended.backgroundPending).toBeUndefined();
  });

  it('【元坑2】合成异步 key 有绝对生命周期上界：终态信号丢失时到点兜底收账（不永久挂起）', async () => {
    // 防的坑：`rpc:async:<gen>` 合成 key 的正常减记源只有 `agent_end{isTerminal}` /
    // `session_settled`；引擎静默（半死）时该信号永不到达，而登记它的回合收尾后
    // `turnWatchdog` 已 disarm —— 没有独立上界的话 `hasPending()` 恒 true，之后每个
    // `turn.ended` 都背 `backgroundPending`（旧 omp「台账挂一整夜」的同形态）。
    // 判据：到上界即自动收账，**只向「少计」方向容错**（宁可提前消停）。
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    vi.useFakeTimers();
    try {
      emitFrame({ type: 'agent_start' });
      emitFrame({ type: 'agent_end', awaitingAsyncWork: true, isTerminal: false });
      expect(of(events, 'background.status').at(-1)?.alive).toBe(1);
      vi.advanceTimersByTime(ASYNC_WORK_CEILING_MS + 1);
      expect(of(events, 'background.status').at(-1)!.alive).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    const promptId = await openPrompt(adapter, transport);
    emitFrame(promptResultOk(promptId));
    expect(of(events, 'turn.ended').at(-1)!.backgroundPending).toBeUndefined();
  });
});

// ============================================ 元坑 3 会话累计 usage 当回合值

describe('锚点 · omp 元坑 3（会话累计 usage 当回合值 → 数字翻倍 / 水位错）', () => {
  it('【元坑3】活动窗口（get_session_stats）只喂水位、不喂台账 —— 压缩重置不虚增/回退回合用量', async () => {
    // 防的坑（04-pitfalls §一.3 + 32 报告 §A8）：`get_session_stats` 是**活动窗口**
    // （压缩即重置 49796→26901），不是 lifetime 累计，更不能当回合消费量。
    // 判据：它只进 `usage.update`（ContextRing 水位）/ `contextUsed`，**绝不**进
    // 逐消息台账（inputTokens / apiCalls）。
    let window = 49_796;
    const { adapter, emitFrame, events, transport } = await makeAdapter({
      keepStartup: true,
      onRequest: async (command) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionFile: '/tmp/omp-fixture/session.jsonl' } };
        }
        if (command.type === 'get_session_stats') {
          return { success: true, data: { contextUsage: { tokens: window, contextWindow: 1_000_000 } } };
        }
        return { success: true, data: {} };
      },
    });
    expect(of(events, 'usage.update').at(-1)?.used).toBe(49_796);
    const promptId = await openPrompt(adapter, transport);

    // 压缩发生：活动窗口重置（回退），并在 assistant message_end 触发的刷新时读回。
    window = 26_901;
    // 本回合真发生了一次 API 调用（逐消息帧 = 增量口径的唯一台账来源）。
    emitFrame(assistantMessageEnd({ input: 185, output: 196, cacheRead: 7_296, cacheWrite: 0 }));
    await flush();

    emitFrame(promptResultOk(promptId));
    const usage = of(events, 'turn.ended').at(-1)!.usage!;
    // 台账 = 逐消息增量（含 cache 归一的 input+cacheRead），**不含**活动窗口。
    expect(usage.inputTokens).toBe(185 + 7_296);
    expect(usage.apiCalls).toBe(1);
    expect(usage.contextUsed).toBe(26_901); // 只作水位：取最后一次真值（压缩即重置）
  });
});

// ============================================== 元坑 4 只吃一条到达路径

describe('锚点 · omp 元坑 4 + omp 家族坑 d（只吃一条到达路径 / 空闲期事件黑洞）', () => {
  it('【元坑4·家族坑d】没有 prompt_result 的自发回合由 session_settled 收口（空闲期不黑洞）', async () => {
    // 防的坑（04-pitfalls §一.4 与 §二.d）：ACP 面「无开放 promptTurn 时引擎不发射事件」
    // 造成空闲期黑洞（靠 session_busy 重投兜底，曾挂死 136s）。RPC 面**消解**了这条：
    // 引擎自发回合（异步结果注入 / goal 续跑 / todo 提醒）正常发 `agent_start`/
    // `agent_end`，但**没有 prompt_result** —— 只认 prompt 响应的状态机会永久悬挂。
    // 判据：host=false 的回合必须由 `session_settled` 收口为 background 回合。
    const { emitFrame, events, transport } = await makeAdapter();
    emitFrame({ type: 'agent_start' }); // 自发回合（无宿主 prompt）
    expect(of(events, 'turn.started')).toHaveLength(1);
    expect(of(events, 'turn.ended')).toHaveLength(0);

    emitFrame({ type: 'agent_end', isTerminal: true, awaitingAsyncWork: false });
    emitFrame({ type: 'session_settled' });
    const ended = of(events, 'turn.ended').at(-1)!;
    expect(ended.stopReason).toBe('background');
    expect(ended.backgroundKind).toBe('task');
    expect(ended.showStats).toBe(true);
    expect(ended.backgroundPending).toBeUndefined(); // 账本已清（只向少计容错）
    expect(transport.requests.some((r) => r.type === 'prompt')).toBe(false); // 全程无宿主 prompt
  });
});

// ================================================= 元坑 5 增量文本 O(n²)

describe('锚点 · omp 元坑 5（增量文本无节流无上限 → O(n²)）', () => {
  it('【元坑5】过程流走共享 SubagentStream：尾沿节流（下发帧 ≪ 增量数）+ 收敛点现场读当前全文', async () => {
    // 防的坑（04-pitfalls §一.5，`4a16774` 同一个 bug 四家各修一遍）：按 delta 逐条
    // 重发**全文**会把 IPC 与落盘吹成 O(n²)。三件必备 = 节流器 + 上限 + **尾沿现场读
    // 当前值**（读闭包快照会丢节流窗口内的最新增量）。omp 一律走共享件
    // `subagentStream`（红线 11 / DENY_RULES `deny.local-transcript-coalescer`），
    // 本锚点从**行为**上钉死这两条（不重写实现，也不检查实现文本）。
    const { emitFrame, events } = await makeAdapter();
    emitFrame(subagentLifecycle({ status: 'started' }));
    const DELTAS = 400;
    for (let i = 0; i < DELTAS; i += 1) {
      emitFrame({
        type: 'subagent_event',
        payload: {
          id: 'SubOk',
          event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } },
        },
      });
    }
    // 节流：400 个增量绝不许变成 400 帧（每帧都带**当前全文**，那就是平方级）。
    const duringBurst = cardsFor(events, 'call_1');
    expect(duringBurst.length).toBeLessThan(30);

    emitFrame(subagentLifecycle({ status: 'completed' })); // 终态：先冲刷尾条再收卡
    const frames = cardsFor(events, 'call_1');
    expect(frames.length).toBeLessThan(30);
    const withTranscript = frames.filter((c) => (c.content?.progress?.transcript?.length ?? 0) > 0);
    // 现场读当前值：收敛点那一帧的正文必须是**累计全文**（不是窗口内的陈旧快照）。
    const last = withTranscript.at(-1)!.content!.progress!.transcript!.at(-1)!;
    expect(last.text).toBe('x'.repeat(DELTAS));
  });
});

// ================================================ 元坑 6 显式 undefined 擦键

describe('锚点 · omp 元坑 6（显式 undefined 擦键 / 浅合并）', () => {
  it('【元坑6】缺值帧不建键：tool.upsert 无 content 键、终态子代理卡无 stats 键（浅合并不擦上一帧）', async () => {
    // 防的坑（04-pitfalls §一.6，`d3c383c1`）：`content` 在渲染层是
    // `{...prev, ...next}` 浅合并 —— 显式 `undefined` 的键会**擦掉**上一帧的值。
    // 判据：产出侧必须「有值才建键」（`toolCard.ts` / `emitSubagentCard` 都靠条件展开
    // 实现；一旦写成 `{ content, subagent: { stats } }` 这种固定键，就退回擦键形态）。
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', intent: 'ls -la' });
    emitFrame({
      type: 'tool_execution_update',
      toolCallId: 'c1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'out' }] },
    });
    expect(cardsFor(events, 'c1').at(-1)!.content?.text).toBe('out');
    // 后续帧无正文（空 partialResult）→ **不许**带 content 键（带了就擦掉上面的 'out'）。
    emitFrame({ type: 'tool_execution_update', toolCallId: 'c1', toolName: 'bash', partialResult: { content: [] } });
    expect('content' in cardsFor(events, 'c1').at(-1)!).toBe(false);

    // 子代理：progress 帧带 stats，终态帧不带 → 终态卡必须**保活**上一帧的 stats
    //（否则收口瞬间卡面丢掉用量；2026-10-21 拆卡契约要求逐成员 stats 常驻）。
    emitFrame(subagentLifecycle({ status: 'started' }));
    emitFrame({
      type: 'subagent_progress',
      payload: {
        id: 'SubOk',
        parentToolCallId: 'call_1',
        progress: { id: 'SubOk', status: 'running', lastIntent: '想事情', tokens: 5384, durationMs: 12, toolCount: 0 },
      },
    });
    const withStats = cardsFor(events, 'call_1').filter((c) => c.content?.subagent?.stats !== undefined);
    expect(withStats.length).toBeGreaterThan(0);
    emitFrame(subagentLifecycle({ status: 'completed' }));
    const terminal = cardsFor(events, 'call_1').at(-1)!;
    expect(terminal.content?.subagent).toBeDefined(); // 模型徽标仍在
    expect((terminal.content!.subagent as Json).stats).toEqual({
      totalTokens: 5384,
      totalDurationMs: 12,
      totalToolUseCount: 0,
    });
  });
});

// =============================================== 元坑 7 虚拟协议路径污染

describe('锚点 · omp 元坑 7（虚拟协议路径污染变更台账）', () => {
  it('【元坑7】start 不凭 args 拼 locations；终态真实路径也必须过 filterLocations 真源', async () => {
    // 防的坑（04-pitfalls §一.7）：`agent://` `pr://` `xd://` 等虚拟命名空间会自然
    // 出现在工具 locations / 编辑路径里，漏过滤 = 「改了 0 个文件却多出一条变更」。
    // RPC 面无 `locations` 字段（32 报告 §06n：0 命中）→ **过滤责任回到适配器**：
    // start 不许凭 `args.path` 自己拼 locations；终态仅认 result.details.path，同走共享过滤。
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'tool_execution_start', toolCallId: 'c9', toolName: 'write', args: { path: 'agent://x', content: 'hi' } });
    emitFrame({ type: 'tool_execution_start', toolCallId: 'c10', toolName: 'edit', args: { path: '/tmp/a.ts', oldText: 'a', newText: 'b' } });
    for (const id of ['c9', 'c10']) {
      expect(cardsFor(events, id).every((c) => !('locations' in c))).toBe(true);
    }
    // 显示面照实（写入路径原样保留在 diff 里），但台账侧永远走共享过滤。
    expect(cardsFor(events, 'c10').at(-1)!.content?.diff?.path).toBe('/tmp/a.ts');
    expect(filterLocations(['agent://x', 'xd://y', '/tmp/a.ts'])).toEqual(['/tmp/a.ts']);
    expect(filterLocations(['agent://x'])).toBeUndefined();
  });
});

// ====================================================== 元坑 8 空内容被拒

describe('锚点 · omp 元坑 8（发空内容 → 上游拒且污染整段历史）', () => {
  it('【元坑8】按「最终载荷」判空：无正文且无可用图片才拒发；不可用附件降级为路径注记后照发（契约 465）', async () => {
    // 防的坑（04-pitfalls §一.8）：空 text 块会被上游 400 拒且**污染之后每一轮**。
    // 不变量是「最终载荷非空」（blocks >= 1）——判据必须是**最终载荷**，而不是
    // `attachments?.length`（后者会让「附件全不可用」的消息带着 0 个块发出去）。
    //
    // 契约 465 的交互（2026-10 起）：非图片 / 读不出的附件一律降级为正文里的
    // `[附件] <path>` 注记（引擎能用自己的文件工具按路径读）。因此「空白文本 +
    // 不可用附件」的最终载荷**非空** → 照发，而不是拒发；拒发的只剩「空白文本 +
    // 无附件」（或附件降级后仍无任何字节）这一种。
    const { adapter, emitFrame, events, transport } = await makeAdapter();

    // ① 空白文本 + 无附件 → 最终载荷为空 → 拒发，且不建回合。
    await expect(adapter.prompt('   ', [])).rejects.toThrow();
    expect(transport.requests.some((r) => r.type === 'prompt')).toBe(false);
    expect(events.some((e) => e.type === 'turn.started')).toBe(false);

    // ② 空白文本 + 不可用附件 → 附件降级为路径注记（不丢附件），载荷非空 → 照发。
    const withBrokenAttachment = adapter.prompt('   ', ['/nonexistent/not-an-image.png']);
    await flush();
    const first = transport.requests.find((r) => r.type === 'prompt')!;
    expect(String(first.message)).toContain('[附件] /nonexistent/not-an-image.png');
    emitFrame(promptResultOk(String(first.id)));
    await withBrokenAttachment;

    // ③ 对照组：有正文时照常下发（证明「拒的是空载荷」而不是「一律拒发」）。
    const ok = adapter.prompt(' 你好 ');
    await flush();
    const promptId = String(transport.requests.filter((r) => r.type === 'prompt').at(-1)!.id);
    emitFrame(promptResultOk(promptId));
    await ok;
    expect(transport.requests.some((r) => r.type === 'prompt')).toBe(true);
  });
});

// ============================================ 元坑 9 致命失败当正常文本吐回

describe('锚点 · omp 元坑 9（引擎把致命失败当正常正文吐回）', () => {
  it('【元坑9】尾沿特征命中 → 改判 provider error 且不发 contextLost（引擎上下文完好）', async () => {
    // 防的坑（04-pitfalls §一.9，`3097aa8` / `3c9b52a9`）：omp 把
    // 「Generation failed with finish reason: …」或畸形工具调用的回执 dump 当**普通正文**
    // 流回并正常 `end_turn` → 无人值守静默停摆。判据 = 头 8KB 缓冲命中生成失败签名 /
    // 64KB 尾沿命中回执 dump → 改判 error（进重试链），**发 provider error 但不发
    // `session.contextLost`**（引擎上下文完好，谎报丢上下文会误导用户重开会话）。
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const promptId = await openPrompt(adapter, transport);
    emitFrame({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Generation failed with finish reason: MALFORMED_FUNCTION_CALL' },
    });
    emitFrame(promptResultOk(promptId));
    const ended = of(events, 'turn.ended').at(-1)!;
    expect(ended.stopReason).toBe('error');
    const err = of(events, 'error').at(-1)!;
    expect(err.source).toBe('provider');
    expect(err.code).toBe('omp-generation-failed');
    expect(of(events, 'session.contextLost')).toHaveLength(0);
  });

  it('【元坑9】末位工具调用回执 dump 收尾同样改判（`call:` 签名域，只认末位）', async () => {
    // 防的坑（同 §一.9 的 2026-09-30 运维事故）：模型把「想发起工具调用」的念头
    // 序列化成正文吐出，引擎按 end_turn 正常收尾 —— 客户端眼里「成功」，任务静默停摆。
    // 该形态**无 GENERATION_FAILED 后缀**，只有回执 dump 几何可判（`endsWithToolCallEcho`）。
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const promptId = await openPrompt(adapter, transport);
    emitFrame({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: "```call:bash{'command':'ls -la'}\n```" },
    });
    emitFrame(promptResultOk(promptId));
    const ended = of(events, 'turn.ended').at(-1)!;
    expect(ended.stopReason).toBe('error');
    expect(of(events, 'error').at(-1)!.code).toBe('omp-tool-call-echo');
    expect(of(events, 'session.contextLost')).toHaveLength(0);
  });
});

describe('锚点 · omp 元坑 9 补（伪工具转录当正常正文吐回）', () => {
  /** 2026-10-18 实测事故节选：```cmd + 工具语法 + 伪输出围栏（两块）。 */
  const TRANSCRIPT = [
    '```cmd',
    'glob path="docs/features/04-features/*.md"',
    '```',
    '```',
    'docs/features/04-features/04-45-background-tasks.md',
    '```',
    '```cmd',
    'grep path="docs/features/04-features/*.md" pattern="WorkflowCard"',
    '```',
    '```',
    'docs/features/04-features/04-42-subagent-execution-modal.md:37: WorkflowCard',
    '```',
  ].join('\n');

  const sendText = (emitFrame: (frame: OmpFrame) => void, text: string): void => {
    emitFrame({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: text },
    });
  };

  it('【元坑9补】零真实 toolCall + 伪工具转录 → provider error（语言无关 code + transient）并改判 error', async () => {
    // 防的坑（2026-10-18 事故 `5a704743…`）：模型把工具调用写成 ```cmd 文本，
    // 整回合 27 处伪转录 / 0 个真实 toolCall，并编造测试通过与不存在的 commit SHA；
    // omp 按 end_turn 正常收尾，客户端此前按普通 text 落库、无任何错误态。
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const promptId = await openPrompt(adapter, transport);
    sendText(emitFrame, TRANSCRIPT);
    emitFrame(promptResultOk(promptId));
    const err = of(events, 'error').at(-1)!;
    expect(err).toMatchObject({
      source: 'provider',
      code: 'omp-text-tool-transcript',
      transient: true,
      retryMaxAttempts: 1,
    });
    expect(err.retryText).toContain('不要输出伪工具调用转录');
    expect(of(events, 'turn.ended').at(-1)!.stopReason).toBe('error');
    expect(of(events, 'session.contextLost')).toHaveLength(0);
  });

  it('【元坑9补】伪转录之后有真实 toolCall → 不改判（判据只看最后一次真实调用之后）', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const promptId = await openPrompt(adapter, transport);
    sendText(emitFrame, TRANSCRIPT);
    emitFrame({ type: 'tool_execution_start', toolCallId: 'tc-real-1', toolName: 'bash', args: { command: 'ls' } });
    emitFrame(promptResultOk(promptId));
    expect(of(events, 'error')).toHaveLength(0);
    expect(of(events, 'turn.ended').at(-1)!.stopReason).toBe('end_turn');
  });

  it('【元坑9补】host=false 引擎自发回合不判伪转录（可能夹带子代理/注入文本）', async () => {
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'agent_start' }); // 无宿主 prompt = 自发回合
    sendText(emitFrame, TRANSCRIPT);
    emitFrame({ type: 'session_settled' });
    expect(of(events, 'error')).toHaveLength(0);
    expect(of(events, 'turn.ended').at(-1)!.stopReason).toBe('background');
  });

  it('【元坑9补】真实 toolCall 之后又成规模伪转录 → 只记账、不改判（不重做已完成工作）', async () => {
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const promptId = await openPrompt(adapter, transport);
    emitFrame({ type: 'tool_execution_start', toolCallId: 'tc-real-2', toolName: 'bash', args: { command: 'ls' } });
    sendText(emitFrame, TRANSCRIPT);
    emitFrame(promptResultOk(promptId));
    expect(of(events, 'error')).toHaveLength(0);
    expect(of(events, 'turn.ended').at(-1)!.stopReason).toBe('end_turn');
  });
});

// ===================================== 元坑 10 平台层 + 逐引擎家族坑 a

describe('锚点 · omp 元坑 10 与家族坑 a（平台层复用 / cwd 与 --add-dir）', () => {
  it('【元坑10·红线11】omp 身份模块 = 共享解析件的薄包装：同一函数引用（禁 fork 一份）', () => {
    // 防的坑（04-pitfalls §一.10/§一.11）：树杀 / 系统 Node 探测 / 版本解析这一层
    // 是全仓唯一「提取后再没复发」的一层；解析与 env 必须是同一份实现
    //（`../ompShared/resolveOmp`），本目录只许新增**身份常量**。
    // 判据：引用相等（不是「行为像」，是同一个函数对象）。
    expect(ompResolve.resolveOmpCli).toBe(ompSharedResolve.resolveOmpCli);
    expect(ompResolve.ompSpawnEnv).toBe(ompSharedResolve.ompSpawnEnv);
    expect(ompResolve.fetchOmpCatalogCached).toBe(ompSharedResolve.fetchOmpCatalogCached);
    expect(ompResolve.OMP_ENGINE_ID).toBe('omp');
  });

  it('【家族坑a·契约408】spawn 用 argv 数组 + 显式会话 cwd，绝不过 shell 拼接；--add-dir 逐根下发', async () => {
    // 防的坑（04-pitfalls §二.a）：`--add-dir`（与 spawn cwd）决定 shell 工具的工作目录，
    // 漏传 = 命令落到 CLI 自己的 scratch 目录（用户看不见的角落里改文件）。
    // 另防契约 408：跨平台 spawn 外部 CLI **不得**依赖 shell 字符串拼接（注入面 + 转义坑）。
    const args = buildOmpArgs({ cwd: '/proj', extraDirs: ['/extra-a', '/extra-b'] });
    expect(args).toEqual(expect.arrayContaining(['--add-dir', '/extra-a', '--add-dir', '/extra-b']));

    // 真身传输层：受控假子进程，只断言「交给 spawn 的参数」。
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      exitCode: number | null;
      signalCode: string | null;
      killed: boolean;
      stdout: EventEmitter & { setEncoding(enc?: string): void };
      stderr: EventEmitter & { setEncoding(enc?: string): void };
      stdin: { write(chunk: string): boolean; end(): void; writable: boolean; destroyed: boolean };
    };
    child.pid = 4242;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    const mkStream = () => {
      const s = new EventEmitter() as EventEmitter & { setEncoding(enc?: string): void };
      s.setEncoding = () => {};
      return s;
    };
    child.stdout = mkStream();
    child.stderr = mkStream();
    child.stdin = {
      writable: true,
      destroyed: false,
      write(chunk: string): boolean {
        const line = chunk.trim();
        if (!line) return true;
        const frame = JSON.parse(line) as Json;
        const id = String(frame.id ?? '');
        const reply =
          frame.type === 'negotiate_protocol'
            ? negotiateAck(id)
            : frame.type === 'set_event_filter'
              ? setEventFilterAck(id)
              : undefined;
        if (reply) child.stdout.emit('data', `${JSON.stringify(reply)}\n`);
        return true;
      },
      end(): void {
        child.stdin.writable = false;
      },
    };
    spawnState.spawn.mockReset();
    spawnState.spawn.mockReturnValue(child);

    const transport = new OmpTransport({
      command: 'omp',
      args,
      cwd: '/proj',
      env: {},
      onFrame: () => undefined,
      onExit: () => undefined,
    });
    const started = transport.start();
    child.stdout.emit('data', `${JSON.stringify(READY_V2)}\n`);
    await started;

    const call = spawnState.spawn.mock.calls.at(-1)!;
    expect(call[0]).toBe('omp');
    expect(call[1]).toBe(args); // argv 数组原样（不是拼好的命令字符串）
    expect(call[2]).toMatchObject({ cwd: '/proj' });
    expect(call[2].shell).toBeUndefined(); // 契约 408：不过 shell
    await transport.dispose();
  });
});

// ================================ 元坑 11（出口清点）与元坑 13（状态机输入键）

describe('锚点 · omp 元坑 11（共享件加字段只改主路径 → 出口漏改）', () => {
  it('【元坑11】byModel 分账贯穿「在途快照」与「结算行」两个出口（加字段不许漏出口）', async () => {
    // 防的坑（04-pitfalls §一.11，实测两起）：给 `UsageInfo` 加 `byModel` 时
    // `checkpointRow` 三个调用点只接了 2 处 → 退出冲账把带分账的行整行冲掉，
    // 在途多模型回合瞬间退化成「整笔归主模型」。判据 = 同一批帧在**每个出口**上
    // 都带分账（快照出口 + 结算出口）。
    const { adapter, emitFrame, events, transport } = await makeAdapter();
    const promptId = await openPrompt(adapter, transport);
    emitFrame(assistantMessageEnd({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }));

    const snap = adapter.snapshotInFlightUsage()!;
    expect(snap.byModel?.[0]).toMatchObject({ model: 'wb/deepseek-v4.1-flash', inputTokens: 100 });

    emitFrame(promptResultOk(promptId));
    const usage = of(events, 'turn.ended').at(-1)!.usage!;
    expect(usage.byModel?.[0]).toMatchObject({ model: 'wb/deepseek-v4.1-flash', inputTokens: 100 });
    // 各段之和 ≡ 总量（分账不能只是「另记一份」）。
    expect(usage.byModel!.reduce((n, m) => n + m.inputTokens, 0)).toBe(usage.inputTokens!);
  });
});

describe('锚点 · omp 元坑 13（状态机提取物的输入键没贯穿三处）', () => {
  it('【元坑13】子代理用量采集按 sessionFile 分键：两个文件互不顶替，同文件重复登记幂等', () => {
    // 防的坑（04-pitfalls §一.13）：状态机类提取物若「去重按 key、落缓存单槽位」，
    // 缝里会长出「并发问两个不同入参时，第二方拿到第一方的结果」。omp 的子代理
    // 用量采集以 **sessionFile 为输入键**（RPC 帧天然带该字段，不做目录发现 ——
    // 见 `subagentUsage.ts` 头注：目录发现会把父会话一起读进来双计）。
    const dir = mkdtempSync(join(tmpdir(), 'omp-pit13-'));
    try {
      const fileA = join(dir, 'A.jsonl');
      const fileB = join(dir, 'B.jsonl');
      const line = (input: number) =>
        JSON.stringify({
          type: 'message',
          timestamp: new Date().toISOString(),
          message: { role: 'assistant', model: 'm', usage: { input, output: 1, cacheRead: 0, cacheWrite: 0 } },
        }) + '\n';
      writeFileSync(fileA, line(10));
      writeFileSync(fileB, line(1_000));

      const tracker = new OmpSubagentUsage();
      // 实例起始时刻**早于**文件出生 → 两文件都从 0 采（否则会按「上一实例已报过」
      // 从 EOF 起算，本锚点会假绿）。
      tracker.begin(Date.now() - 60_000);
      tracker.observe(fileA);
      tracker.observe(fileB);
      tracker.observe(fileA); // 重复登记：幂等（不得把 A 的 offset 重置 → 重复计）
      const first = tracker.harvest();
      expect(first.samples.map((s) => s.breakdown.inputTokens).sort((a, b) => a - b)).toEqual([10, 1_000]);
      // 再采一次：两文件都不重复出账（各自的 offset 独立推进）。
      expect(tracker.harvest().samples).toHaveLength(0);

      // 新内容只出现在 A（输入键各自独立，不被 B 的推进影响）。
      writeFileSync(fileA, line(10) + line(5));
      const third = tracker.harvest();
      expect(third.samples).toHaveLength(1);
      expect(third.samples[0]!.breakdown.inputTokens).toBe(5);
      tracker.clear();
      expect(tracker.harvest().samples).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// =============================================== 元坑 12 注释与代码对账

describe('锚点 · omp 元坑 12（「为什么不提取」的注释没对账 → 错注释变成护身符）', () => {
  it('【元坑12】头注声明的共享件必须真被接线：注释不是证据，代码才是', async () => {
    // 防的坑（04-pitfalls §一.12）：一句与代码不符的注释把一次零风险收敛挡了整整一轮
    // （「各家转录上限互不相同」—— 实测四家完全相同）。omp 头注明确声明
    // 「共享件直用（红线 11，禁重写）」清单；本锚点把**注释里的承诺**与**代码里的
    // import** 对账。特别注意 omp(ACP) 是**按设计不并入 BackgroundLedger** 的
    // 刻意分叉（04-pitfalls §一.2），omp **不得沉默继承**该分叉 —— 它的头注与
    // 实现都必须是「并入共享账本」。
    const src = readFileSync(join(process.cwd(), 'src/main/engine/omp/OmpAdapter.ts'), 'utf8');
    expect(src).toContain('共享件直用（红线 11，禁重写）');
    for (const mod of ['../toolCard', '../turnUsage', '../turnWatchdog', '../backgroundLedger', '../subagentStream']) {
      expect(src.includes(`from '${mod}'`)).toBe(true);
    }
    const transportSrc = readFileSync(join(process.cwd(), 'src/main/engine/omp/rpcTransport.ts'), 'utf8');
    expect(transportSrc.includes("from '../killTree'")).toBe(true);

    // 行为侧对账（同一件事的第二半）：账本真的是共享件的那一个（会广播快照），
    // 而不是本地裸计数（DENY_RULES `deny.hand-rolled-background-ledger` 的运行时孪生）。
    const { emitFrame, events } = await makeAdapter();
    emitFrame({ type: 'agent_start' });
    emitFrame({ type: 'agent_end', awaitingAsyncWork: true, isTerminal: false });
    expect(of(events, 'background.status').some((e) => e.change === 'started' && e.alive === 1)).toBe(true);
    emitFrame({ type: 'session_settled' });
    expect(of(events, 'background.status').at(-1)!.alive).toBe(0);
  });
});

// ================================== omp 家族坑 b / c（逐引擎坑索引）

describe('锚点 · omp 家族坑 b（`rawInput.name` 不是工具名）', () => {
  it('【家族坑b】工具名只认帧 `toolName`：缺失即不填 —— 绝不由 `rawInput.name`（实例名）反推', async () => {
    // 防的坑（04-pitfalls §二.b）：ACP 面的 `extractToolName` 取 `rawInput.name`，
    // 实为**子代理实例名** → 「这是什么工具」只能按载荷形态猜。RPC 的
    // `tool_execution_start` 直接给 `{toolCallId, toolName, args}`（超集），
    // 一旦又从 `rawInput.name` 反推，task 判定/工具卡标题就会再错一次。
    const { emitFrame, events } = await makeAdapter();
    emitFrame({
      type: 'tool_execution_start',
      toolCallId: 'c1',
      args: { rawInput: { name: 'instance-7' }, tasks: [{ task: 'Reply with SUB_OK' }] },
    });
    const card = cardsFor(events, 'c1')[0]!;
    expect(card.toolName).toBeUndefined(); // 帧没给名字就**不填**（不猜）
    expect(card.toolKind).toBeUndefined();
  });
});

describe('锚点 · omp 家族坑 c（`<task-result>` 匹配键 = id，同角色多实例不共槽位）', () => {
  it('【家族坑c】同角色多实例各落各卡：结果按 `id` 认回，不按角色名撞同一槽位（结果丢一半）', async () => {
    // 防的坑（04-pitfalls §二.c）：`<task-result>` 的匹配键是 **id（agentId）**，
    // 不是角色名 —— 同批同角色会撞同一槽位（历史事故：一批 5 个 task 只回来一半）。
    const { emitFrame, events } = await makeAdapter();
    emitFrame(subagentLifecycle({ id: 'SubA', parentToolCallId: 'call_A', sessionFile: '/tmp/omp-fixture/SubA.jsonl' }));
    emitFrame(subagentLifecycle({ id: 'SubB', parentToolCallId: 'call_B', sessionFile: '/tmp/omp-fixture/SubB.jsonl' }));
    expect(cardsFor(events, 'call_A').length).toBeGreaterThan(0);
    expect(cardsFor(events, 'call_B').length).toBeGreaterThan(0);

    emitFrame(asyncResultEnvelope('SubA', 'OUT_A'));
    expect(cardsFor(events, 'call_A').at(-1)!.content?.text).toBe('OUT_A');
    expect(cardsFor(events, 'call_B').at(-1)!.content?.text).toBeUndefined(); // 不许串台

    emitFrame(asyncResultEnvelope('SubB', 'OUT_B'));
    expect(cardsFor(events, 'call_B').at(-1)!.content?.text).toBe('OUT_B');
    expect(cardsFor(events, 'call_A').at(-1)!.content?.text).toBe('OUT_A'); // A 的结果不被覆盖
  });
});
