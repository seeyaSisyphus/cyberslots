/**
 * ClaudeAdapter 子代理（Task 工具）聚卡单测：claude stream-json 把子代理活动以
 * 带 parent_tool_use_id 的 assistant/user/stream_event 转发出来（--forward-subagent-text）。
 * 回归锚点 —— ① Task/Agent 卡标题取 description；② 子代理文本/思考 delta 聚进卡进度行，
 * 不混进主正文流；③ 子代理工具调用不进主时间线，只投父卡进度行（↳ 前缀）；
 * ④ 同步 Task 的 tool_result 收卡带摘要（异步 Agent 生命周期见下方专节）。
 * 不经真实子进程：直调私有 handleLine 驱动事件流。
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

const spawnIsolationMocks = vi.hoisted(() => ({
  spawnOverride: undefined as ((...args: unknown[]) => unknown) | undefined,
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: unknown[]) =>
      spawnIsolationMocks.spawnOverride
        ? spawnIsolationMocks.spawnOverride(...args)
        : (actual.spawn as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('../../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: spawnIsolationMocks.isolate,
}));

import type { EngineEvent } from '@shared/types';
import { killEngineTree } from '../killTree';

// 杀树必须可断言（审核补强）：真机上 killEngineTree 的 taskkill 无法在单测执行，
// mock 后以「谁在何时被杀」为行为锚点 —— 删掉实现里的 killEngineTree 调用必须转红。
vi.mock('../killTree', () => ({
  killEngineTree: vi.fn(),
  awaitEngineTreeExit: vi.fn(async () => undefined),
}));
import {
  ClaudeAdapter,
  DEFAULT_CLAUDE_FALLBACK_PROFILE,
  clampEffortToListed,
  claudeSpawnEffortLevel,
  effectiveClaudeMode,
  parseEffortOptions,
} from './ClaudeAdapter';
import { CLAUDE_PLUGIN } from '../plugins/claude.plugin';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
  type FakeClaudeSessionOptions,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

/** 公开流输入句柄（仅调用公开 `ingestStreamLine`）。 */
type StreamHandle = {
  handleLine(line: string): void;
};

function makeAdapter(): { adapter: ClaudeAdapter; as: StreamHandle; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', turnTimeoutMin: 0 }, (e) => events.push(e));
  return { adapter, as: { handleLine: (raw) => adapter.ingestStreamLine(raw) }, events };
}

interface FakeTurnHarness {
  session: FakeClaudeSession;
  adapter: ClaudeAdapter;
  as: StreamHandle;
  events: EngineEvent[];
  written: Json[];
  rawWrites: string[];
  startTurn: (text?: string, effort?: string) => Promise<{ promise: Promise<void>; isActive: () => boolean }>;
  isTurnActive: () => boolean;
}

function makeTurnHarness(options: FakeClaudeSessionOptions = {}): FakeTurnHarness {
  const written: Json[] = [];
  const rawWrites: string[] = [];
  const userOnStdin = options.onStdinMessage;
  const session = createFakeClaudeSession({
    autoAckControl: false,
    ...options,
    onStdinMessage: (msg, proc) => {
      written.push(msg);
      rawWrites.push(JSON.stringify(msg));
      userOnStdin?.(msg, proc);
    },
  });
  let turnCount = 0;
  const startTurn = async (text = 'go', effort?: string) => {
    turnCount++;
    let done = false;
    const promise = session.adapter.prompt(text, undefined, effort).finally(() => {
      done = true;
      turnCount = Math.max(0, turnCount - 1);
    });
    await Promise.resolve();
    await Promise.resolve();
    return { promise, isActive: () => !done };
  };
  return {
    session,
    adapter: session.adapter,
    as: { handleLine: (raw) => session.adapter.ingestStreamLine(raw) },
    events: session.events,
    written,
    rawWrites,
    startTurn,
    isTurnActive: () => turnCount > 0,
  };
}

const upserts = (events: EngineEvent[]) => events.filter((e) => e.type === 'tool.upsert');
const line = (ev: Json) => JSON.stringify(ev);
/** 等子代理收卡的去抖窗口（SUBAGENT_CLOSE_DELAY_MS=500）兑现。 */
const flushClose = () => new Promise((r) => setTimeout(r, 560));

/** 驱动一轮完整的 Task 子代理生命周期（真实协议：--forward-subagent-text 以
 *  完整 assistant 消息转发子代理正文/思考，非 stream_event delta）。 */
function driveSubagentLifecycle(as: StreamHandle): void {
  // 主线程：Task tool_use 开卡
  as.handleLine(line({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码', prompt: '审一审', subagent_type: 'coder' } }] },
  }));
  // 子代理转发：完整 text 块
  as.handleLine(line({
    type: 'assistant',
    parent_tool_use_id: 'task-1',
    message: { role: 'assistant', content: [{ type: 'text', text: '正在审计模块' }] },
  }));
  // 子代理转发：thinking 块
  as.handleLine(line({
    type: 'assistant',
    parent_tool_use_id: 'task-1',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: '需要先看目录结构' }] },
  }));
  // 子代理转发：内部工具调用
  as.handleLine(line({
    type: 'assistant',
    parent_tool_use_id: 'task-1',
    message: { content: [{ type: 'tool_use', id: 'inner-1', name: 'Bash', input: { command: 'ls src' } }] },
  }));
  // 收卡：Task 的 tool_result
  as.handleLine(line({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: '审计结论：无重大问题' }] },
  }));
}

describe('ClaudeAdapter 子代理（Task）聚卡', () => {
  it('Bash 卡：原始命令行随首帧进 content.command（结果帧只覆盖 text）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-cmd', name: 'Bash', input: { command: 'npm test -- --run' } }] } }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-cmd', content: 'ok' }] } }));
    const frames = upserts(events).filter((e) => e.toolCallId === 'bash-cmd');
    expect(frames[0]?.content?.command).toBe('npm test -- --run');
    // 首帧不再预置 text（Command 段已负责呈现命令，预置会让进行中的卡命令出现两遍）。
    expect(frames[0]?.content?.text).toBeUndefined();
    // 结果帧只有输出、不带 command —— 两帧的合并（command 保活）由渲染层 foldMessage
    // 负责，见 chatStore.subagent.test.ts 的 command 保活用例。
    expect(frames.at(-1)?.content?.text).toBe('ok');
    expect(frames.at(-1)?.content?.command).toBeUndefined();
    await adapter.dispose();
  });

  it('Task 卡标题取 description，不是字面量 "Task"', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    expect(upserts(events).some((e) => e.toolCallId === 'task-1' && e.title === '审计代码')).toBe(true);
    await adapter.dispose();
  });

  it('子代理完整 text 块驱动进度行，不进主正文流', async () => {
    const { adapter, as, events } = makeAdapter();
    // 仅 text 作为首个进度源（lastEmit=0 立发），聚焦断言完整消息路径。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码' } }] } }));
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'task-1', message: { role: 'assistant', content: [{ type: 'text', text: '正在审计模块' }] } }));
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    const prog = upserts(events).find((e) => e.toolCallId === 'task-1' && e.content?.progress?.line);
    expect(prog?.content?.progress?.line).toContain('正在审计模块');
    await adapter.dispose();
  });

  it('子代理 thinking 块驱动进度行（完整消息路径）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码' } }] } }));
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'task-1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '需要先看目录结构' }] } }));
    const prog = upserts(events).find((e) => e.toolCallId === 'task-1' && String(e.content?.progress?.line ?? '').includes('需要先看目录结构'));
    expect(prog).toBeTruthy();
    await adapter.dispose();
  });

  it('进度行累积进 tail（工具行立发时带全量尾部）', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    // 内部工具（force=true）立发，其 progress.tail 应含 text 与 thinking 两条稳定行。
    const toolProg = upserts(events).find((e) => e.toolCallId === 'task-1' && String(e.content?.progress?.line ?? '').includes('↳'));
    expect(toolProg?.content?.progress?.tail).toEqual(expect.arrayContaining(['正在审计模块', '需要先看目录结构']));
    await adapter.dispose();
  });

  it('子代理内部工具调用不进主时间线，只投父卡进度行（↳ 前缀）', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    // 内部工具不再出主时间线卡（劈开正文/时序错乱事故回归锚点）—— 只有父卡进度行。
    expect(upserts(events).some((e) => e.toolCallId === 'inner-1')).toBe(false);
    expect(upserts(events).some((e) => e.toolCallId === 'task-1' && String(e.content?.progress?.line ?? '').includes('↳'))).toBe(true);
    await adapter.dispose();
  });

  it('tool_result 收卡：completed + 结果摘要', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    await flushClose();
    const close = upserts(events).find((e) => e.toolCallId === 'task-1' && e.status === 'completed');
    expect(close?.content?.text).toContain('审计结论：无重大问题');
    await adapter.dispose();
  });

  it('tool_result 无文本时回退子代理正文缓冲作摘要', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-2', name: 'Task', input: { description: '排查' } }] } }));
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'task-2', message: { role: 'assistant', content: [{ type: 'text', text: '结论：缓冲溢出' }] } }));
    // tool_result 不提供摘要文本 → 应回退 textBuf。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task-2', content: [] }] } }));
    await flushClose();
    const close = upserts(events).find((e) => e.toolCallId === 'task-2' && e.status === 'completed');
    expect(close?.content?.text).toContain('结论：缓冲溢出');
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- 异步后台 Agent 生命周期

/**
 * 异步后台 Agent（2.1.220 实测 scripts/probe-claude-subagents.mjs）单测。协议事实：
 * 模型发出的子代理工具名是 Agent（init 工具表 canonical 名 Task，两者都认）；
 * tool_use 后 CLI 立即回一条「Async agent launched successfully」派发回执
 * tool_result（非完成）；主回合 result 照常到达（CLI 不扣留）——但仍有后台
 * Agent 在跑时适配器挂起回合收尾（不判终、保持 running、用量累积），等全部
 * system/task_notification 收卡 + 注入回合播报的末次 result 才真正 turn.ended。
 * 回归锚点 —— ① Agent 名识别 + 标题取 description；② 派发回执不收卡（多
 * subagent「一发出就 Done」事故锚点）；③ result 到达时 Agent 在跑 → 挂起不判终
 * （「没执行完就出统计行/会话置闲」事故锚点）；④ task_notification 收卡；
 * ⑤ 挂起期多个 result 的 usage 合并成一行总账；⑥ 注入回合未跟随的静默兜底
 * （有待应答权限/提问卡时让位重排，不强制收回合掐死提问卡）。
 * 经 `createFakeClaudeSession` 走真实 `prompt()` / `cancel()` / `ingestStreamLine` / child `exit`。
 */

const turnEnded = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');

describe('ClaudeAdapter 异步后台 Agent 生命周期', () => {
  it('Agent 工具名识别：开卡标题取 description，toolKind=task', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索项目结构', prompt: '看看', subagent_type: 'Explore' } }] },
    }));
    const open = upserts(events).find((e) => e.toolCallId === 'agent-1');
    expect(open?.title).toBe('探索项目结构');
    expect(open?.toolKind).toBe('task');
    expect(open?.status).toBe('in_progress');
    await adapter.dispose();
  });

  it('全生命周期：派发回执不收卡 → result 挂起不判终 → 通知收卡 → 末次 result 才收尾（usage 总账）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    // 立即派发回执（引擎内部元数据）—— 不收卡，只投「后台运行中」进度行。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully. Task ID: t-1 …' }] } }));
    expect(upserts(events).some((e) => e.toolCallId === 'agent-1' && e.status === 'completed')).toBe(false);
    expect(upserts(events).some((e) => e.toolCallId === 'agent-1' && String(e.content?.progress?.line ?? '').includes('后台运行'))).toBe(true);
    // 主回合 result 到达但 Agent 仍在跑 —— 回合挂起：不发 turn.ended、不置 idle
    //（subagent 没执行完不算一轮结束：统计行/侧栏「执行中」都等真正终点）。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 100, output_tokens: 50 }, duration_ms: 1000 }));
    expect(turnEnded(events)).toHaveLength(0);
    await Promise.resolve();
    expect(turn.isActive()).toBe(true);
    expect(upserts(events).some((e) => e.toolCallId === 'agent-1' && e.status === 'completed')).toBe(false);
    // agent 完成：task_notification 带 summary —— 收卡，但回合仍挂起（等注入播报）。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '探索报告全文' }));
    const close = upserts(events).find((e) => e.toolCallId === 'agent-1' && e.status === 'completed');
    expect(close?.content?.text).toContain('探索报告全文');
    expect(turnEnded(events)).toHaveLength(0);
    // 注入回合播报：init 在挂起回合内到达（promptActive）→ 不另起回合。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
    // 末次 result 才真正收尾，统计行是全程总账（主派发 100/50 + 注入播报 10/5）。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, duration_ms: 500 }));
    await turn.promise;
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.stopReason).toBe('end_turn');
    expect(turn.isActive()).toBe(false);
    expect(ended[0]!.usage?.inputTokens).toBe(110);
    expect(ended[0]!.usage?.outputTokens).toBe(55);
    expect(ended[0]!.durationMs).toBe(1500);
    await adapter.dispose();
  });

  it('兜底：最后一个 Agent 收卡后注入回合未跟随（静默满窗）→ 强制收尾', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-9', name: 'Agent', input: { description: '探索' } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-9', tool_use_id: 'agent-9' }));
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-9', content: 'Async agent launched successfully.' }] } }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 100, output_tokens: 50 } }));
      expect(turnEnded(events)).toHaveLength(0);
      await Promise.resolve();
      expect(turn.isActive()).toBe(true);
      // 最后一个 Agent 收卡 → arm 兜底；注入回合始终不来（静默 15s）→ 强制收尾。
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-9', tool_use_id: 'agent-9', status: 'completed', summary: '报告' }));
      expect(turnEnded(events)).toHaveLength(0);
      vi.advanceTimersByTime(16_000);
      await turn.promise;
      const ended = turnEnded(events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.stopReason).toBe('end_turn');
      expect(ended[0]!.usage?.inputTokens).toBe(100);
      expect(turn.isActive()).toBe(false);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('兜底收回合让位于待应答提问卡：清账后恢复兜底判定正常收尾', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-8', name: 'Agent', input: { description: '探索' } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-8', tool_use_id: 'agent-8' }));
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-8', content: 'Async agent launched successfully.' }] } }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      // 收卡挂起 + AskUserQuestion 提问卡弹出（无人应答）。
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-8', tool_use_id: 'agent-8', status: 'completed', summary: '报告' }));
      driveAskUser(as);
      expect(permRequests(events)).toHaveLength(1);
      // 静默满窗也不强制收尾 —— 收回合会把挂起中的提问卡标 __cancelled__。
      vi.advanceTimersByTime(16_000);
      expect(turnEnded(events)).toHaveLength(0);
      await Promise.resolve();
      expect(turn.isActive()).toBe(true);
      // 重排轮询仍在走（防「return 不重排」回归）：再满一窗依旧让位。
      vi.advanceTimersByTime(16_000);
      expect(turnEnded(events)).toHaveLength(0);
      // 应答清账后：下一轮兜底恢复正常判定并收尾。
      adapter.answerPermission(permRequests(events)[0]!.requestId, 'skip');
      vi.advanceTimersByTime(16_000);
      await turn.promise;
      const ended = turnEnded(events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.stopReason).toBe('end_turn');
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  /** 2026-09-26 用户实报：输入框显示空闲但引擎仍在执行。根因 = 兜底收回合把
   *  「前台工具长执行 / LLM 请求在途」的静默误判成「引擎消停」而提前收尾
   *  （会话 34ea623d：前台 node -e 跑 22s 触发，此后 127 条消息全挂错 turnId、
   *  4.56M token 未入账）。两条活性判据的锚点见下。 */
  it('★ 前台工具在途：兜底不火灾（工具返回前引擎仍在跑，不得判消停）', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-9', name: 'Agent', input: { description: '探索' } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-9', tool_use_id: 'agent-9' }));
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-9', content: 'Async agent launched successfully.' }] } }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 100, output_tokens: 50 } }));
      // 最后一个 Agent 收卡 → arm 兜底。
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-9', tool_use_id: 'agent-9', status: 'completed', summary: '报告' }));
      // 主线程前台 Bash 起跑（长执行，tool_result 迟迟不回）—— 静默窗内引擎在跑。
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'node -e "扫全库"' } }] } }));
      vi.advanceTimersByTime(60_000);
      expect(turnEnded(events)).toHaveLength(0);
      await Promise.resolve();
      expect(turn.isActive()).toBe(true);
      // 工具返回 → 出账；再满一窗（相位 15s + 静默窗 15s 上界）才收尾。
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: 'done' }] } }));
      vi.advanceTimersByTime(31_000);
      await turn.promise;
      const ended = turnEnded(events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.stopReason).toBe('end_turn');
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ LLM 请求在途（TTFT 静默）：兜底不火灾；响应帧到达后才恢复正常收尾', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-7', name: 'Agent', input: { description: '探索' } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-7', tool_use_id: 'agent-7' }));
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-7', content: 'Async agent launched successfully.' }] } }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-7', tool_use_id: 'agent-7', status: 'completed', summary: '报告' }));
      // 接续请求发出（requesting 单发帧）→ 响应未开始，TTFT 静默。
      as.handleLine(line({ type: 'system', subtype: 'status', status: 'requesting' }));
      vi.advanceTimersByTime(60_000);
      expect(turnEnded(events)).toHaveLength(0);
      await Promise.resolve();
      expect(turn.isActive()).toBe(true);
      // 响应帧到达 → 清零；再满一窗才收尾。
      as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 5 } } } }));
      vi.advanceTimersByTime(31_000);
      await turn.promise;
      expect(turnEnded(events)).toHaveLength(1);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ api_error 重试退避不清在途标（否则退避静默 >15s 照旧误收尾）', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-6', name: 'Agent', input: { description: '探索' } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-6', tool_use_id: 'agent-6' }));
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-6', content: 'Async agent launched successfully.' }] } }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-6', tool_use_id: 'agent-6', status: 'completed', summary: '报告' }));
      as.handleLine(line({ type: 'system', subtype: 'status', status: 'requesting' }));
      // 重试退避：api_error 是非 status 帧，但**不得**清零在途标。
      // 真机形态（1dc760a8）：连续 api_error 各自刷新 lastActivityAt，退避停止后
      // 进入**长静默**——若无在途标，这段静默 >15s 就会误收尾。故断言必须跨过
      // 静默窗（只推进 14s 会退化成「测 lastActivityAt 刷新」，是假锚点）。
      // 钉死这条规则，防后人改回「任意非 status 帧清零」把真机事故放回来。
      for (let i = 0; i < 3; i++) {
        as.handleLine(line({ type: 'system', subtype: 'api_error', error: { message: 'overloaded' } }));
        vi.advanceTimersByTime(10_000);
        expect(turnEnded(events)).toHaveLength(0);
      }
      // 退避停止后的长静默：靠在途标让位，绝不火灾。
      vi.advanceTimersByTime(60_000);
      expect(turnEnded(events)).toHaveLength(0);
      await Promise.resolve();
      expect(turn.isActive()).toBe(true);
      // 请求最终失败：`result(error_during_execution)` 走 interrupted 收尾 ——
      // 同步 finishTurn（handleResult 内联，不经定时器），故此处无需再推进时钟。
      as.handleLine(line({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} }));
      await turn.promise;
      expect(turnEnded(events)).toHaveLength(1);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('子代理转发的内部工具不入在途账（只主线程工具参与兜底判据）', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-5', name: 'Agent', input: { description: '探索' } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-5', tool_use_id: 'agent-5' }));
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-5', content: 'Async agent launched successfully.' }] } }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-5', tool_use_id: 'agent-5', status: 'completed', summary: '报告' }));
      // 子代理转发的内部工具（带 parent_tool_use_id）：不返 tool_result 也不造主卡、也不挡收尾。
      as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'agent-5', message: { content: [{ type: 'tool_use', id: 'inner-1', name: 'Bash', input: { command: 'ls' } }] } }));
      expect(upserts(events).some((e) => e.toolCallId === 'inner-1')).toBe(false);
      vi.advanceTimersByTime(16_000);
      await turn.promise;
      expect(turnEnded(events)).toHaveLength(1);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('多个 Agent 陆续完成：每个注入回合 result 都继续挂起，全部收卡后才收尾', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    for (const [i, id] of ['agent-a', 'agent-b'].entries()) {
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { description: `任务${i}` } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: `t-${i}`, tool_use_id: id }));
    }
    // 主 result：两个 Agent 在跑 → 挂起。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(turnEnded(events)).toHaveLength(0);
    // agent-a 完成 → 注入回合 result：agent-b 仍在跑 → 继续挂起。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-0', tool_use_id: 'agent-a', status: 'completed', summary: 'A 报告' }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(turnEnded(events)).toHaveLength(0);
    await Promise.resolve();
    expect(turn.isActive()).toBe(true);
    // agent-b 完成 → 注入回合 result：全部收卡 → 真正收尾。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-b', status: 'completed', summary: 'B 报告' }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    await turn.promise;
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.usage?.inputTokens).toBe(30);
    expect(turn.isActive()).toBe(false);
    await adapter.dispose();
  });

  it('无 task_started 时凭回执文本前缀识别异步派发；failed 终态收卡', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-2', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-2', content: 'Async agent launched successfully. Task ID: x' }] } }));
    expect(upserts(events).some((e) => e.toolCallId === 'agent-2' && e.status === 'completed')).toBe(false);
    as.handleLine(line({ type: 'system', subtype: 'task_notification', tool_use_id: 'agent-2', status: 'failed', summary: '炸了' }));
    const close = upserts(events).find((e) => e.toolCallId === 'agent-2' && e.status === 'failed');
    expect(close?.content?.text).toContain('炸了');
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await turn.promise;
    await adapter.dispose();
  });

  it('异步派发分支投 background 标记 upsert（task_started 登记与回执文本前缀两路径）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    // 路径一：task_started 已登记（asyncTaskIds 命中）。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully. Task ID: t-1' }] } }));
    // 路径二：无 task_started，仅凭回执文本前缀识别。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-2', name: 'Agent', input: { description: '巡检' } }] } }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-2', content: 'Async agent launched successfully. Task ID: x' }] } }));
    for (const id of ['agent-1', 'agent-2']) {
      const open = upserts(events).find((e) => e.toolCallId === id && e.status === 'in_progress');
      const bg = upserts(events).find((e) => e.toolCallId === id && e.content?.background === true);
      expect(bg).toBeTruthy();
      // background 标记与开卡同一回合号（turnId 变量名取对）。
      expect(bg?.turnId).toBe(open?.turnId);
      // background 标记本身不收卡。
      expect(upserts(events).some((e) => e.toolCallId === id && e.status === 'completed')).toBe(false);
    }
    void turn;
    await adapter.dispose();
  });

  it('注入回合：空闲 init 起独立回合，其 result 以 background/task/showStats 收尾', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    // 正常回合收尾。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    await turn.promise;
    expect(turnEnded(events)).toHaveLength(1);
    // 空闲期 init = 注入回合开始（task_notification 驱动的引擎自发迷你回合）。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1', model: 'm' }));
    expect(events.some((e) => e.type === 'turn.started' && e.turnId === 2)).toBe(true);
    // 契约 575：注入回合须有本回合可见产出（正文/思考/新工具卡/计划/交互卡）才发 showStats=true。
    as.handleLine(
      line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '后台任务已完成' } } }),
    );
    // 注入回合期间发 prompt 会等待注入回合结束；下面也直接测 result 收尾。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    const ended = turnEnded(events);
    expect(ended).toHaveLength(2);
    expect(ended[1]!.turnId).toBe(2);
    expect(ended[1]!.stopReason).toBe('background');
    expect(ended[1]!.backgroundKind).toBe('task');
    expect(ended[1]!.showStats).toBe(true);
    await adapter.dispose();
  });

  it('★ 契约 575：连续排空的无可见产出注入回合不发 showStats 且不泄漏上轮 turnOutputChars（防 0.03s/0.01s/0.008s 幽灵行）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    // 第 1 轮：有正文输出（累加 turnOutputChars），最后 502 报错结束。
    const turn = await h.startTurn('继续任务');
    as.handleLine(
      line({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'A'.repeat(204) } },
      }),
    );
    as.handleLine(line({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'API Error: 502', duration_ms: 5_000 }));
    await turn.promise;

    // Claude 排空 4 条队列中的 task-notification（每条只发 init + 空 result，无正文/思考/工具）：
    for (const ms of [26, 12, 10, 8]) {
      as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1', model: 'minimax/MiniMax-M4[1M]' }));
      as.handleLine(
        line({
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 0,
          duration_ms: ms,
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        }),
      );
    }

    // 第 5 条注入回合报错但无任何可见产出：同样不得发 showStats，也不得凭残留 turnOutputChars 伪造 approx usage。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1', model: 'minimax/MiniMax-M4[1M]' }));
    as.handleLine(line({ type: 'result', subtype: 'error', is_error: true, result: 'API Error: 502', duration_ms: 383_972 }));

    // 第 6 条注入回合真正产生思考+正文：必须正常带 showStats=true 呈现统计行。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1', model: 'minimax/MiniMax-M4[1M]' }));
    as.handleLine(
      line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '已汇总 5 个后台任务结果' } } }),
    );
    as.handleLine(
      line({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        duration_ms: 4_200,
        usage: { input_tokens: 1_200, output_tokens: 80 },
      }),
    );

    const ended = turnEnded(events);
    expect(ended).toHaveLength(7);
    // 4 个空合并注入回合（turn 2..5）：不得带 showStats，且不得伪造 approx usage。
    for (const ev of ended.slice(1, 5)) {
      expect(ev.stopReason).toBe('background');
      expect(ev.showStats).toBeUndefined();
      expect(ev.usage).toBeUndefined();
    }
    // 空报错注入回合（turn 6）：不得带 showStats，也不得伪造 approx usage。
    expect(ended[5]!.stopReason).toBe('error');
    expect(ended[5]!.showStats).toBeUndefined();
    expect(ended[5]!.usage).toBeUndefined();
    // 真正产出正文的注入回合（turn 7）：必须带 showStats=true。
    expect(ended[6]!.stopReason).toBe('background');
    expect(ended[6]!.showStats).toBe(true);
    expect(ended[6]!.usage?.outputTokens).toBe(80);
    await adapter.dispose();
  });

  it('prompt() 在注入回合期间串行等待，注入回合收尾后才发出', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events, written } = h;
    const t1 = await h.startTurn();
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;
    // 注入回合开始。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(events.some((e) => e.type === 'turn.started' && e.turnId === 2)).toBe(true);
    // 注入回合期间 prompt：串行等待，不立即写 stdin（防交错污染）。
    const p = adapter.prompt('继续');
    await new Promise((r) => setTimeout(r, 20));
    expect(written.filter((w) => w.type === 'user')).toHaveLength(1); // 仅首轮 'go'
    // 注入回合收尾 → 放行：user 消息写出、新回合开始。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await new Promise((r) => setTimeout(r, 20));
    expect(written.filter((w) => w.type === 'user')).toHaveLength(2);
    expect(events.some((e) => e.type === 'turn.started' && e.turnId === 3)).toBe(true);
    // prompt 回合收尾 → promise 兑现。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p;
    await adapter.dispose();
  });

  it('进程退出时仍开着的 Agent 卡标 canceled（后台代理随进程陪葬）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events, session } = h;
    await session.start();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-3', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-3', tool_use_id: 'agent-3' }));
    session.process()!.emitExit(1, null);
    expect(upserts(events).some((e) => e.toolCallId === 'agent-3' && e.status === 'canceled')).toBe(true);
    await adapter.dispose();
  });

  it('未登记 id 的转发事件直接丢弃（防幽灵卡）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'ghost-1', message: { role: 'assistant', content: [{ type: 'text', text: '幽灵正文' }] } }));
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'ghost-1', message: { content: [{ type: 'tool_use', id: 'ghost-inner', name: 'Bash', input: { command: 'ls' } }] } }));
    expect(upserts(events).some((e) => e.toolCallId === 'ghost-1' || e.toolCallId === 'ghost-inner')).toBe(false);
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    await adapter.dispose();
  });

  it('stop_reason=tool_deferred 也正常收尾（无子代理在跑时）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'tool_deferred', usage: { input_tokens: 100, output_tokens: 50 } }));
    await turn.promise;
    expect(turnEnded(events)).toHaveLength(1);
    expect(turn.isActive()).toBe(false);
    await adapter.dispose();
  });
});


describe('effectiveClaudeMode（权限档 × plan 开关）', () => {
  it('plan 开启：一律下发 plan（权限档仅记账）', () => {
    expect(effectiveClaudeMode('default', true)).toBe('plan');
    expect(effectiveClaudeMode('auto', true)).toBe('plan');
    expect(effectiveClaudeMode('yolo', true)).toBe('plan');
  });

  it('plan 关闭：恢复权限档映射', () => {
    expect(effectiveClaudeMode('default', false)).toBe('default');
    expect(effectiveClaudeMode('auto', false)).toBe('acceptEdits');
    expect(effectiveClaudeMode('yolo', false)).toBe('bypassPermissions');
  });
});



/**
 * ExitPlanMode 计划审批门回归锚点：plan 审批是工作流决策，不随 auto/yolo
 * 自动放行（与 omp xd://propose 自批事故同族）。仅赛马无人值守自动批准。
 */
describe('ClaudeAdapter ExitPlanMode 计划审批门', () => {
  const exitPlanControl = (requestId: string): Json => ({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: '# 完整计划\n\n步骤正文' } },
  });

  it('yolo 交互会话仍弹计划审批卡，且带计划全文 body', async () => {
    const h = makeTurnHarness({ permissionMode: 'yolo' });
    await h.session.start();
    h.as.handleLine(line(exitPlanControl('r-yolo-plan')));
    const req = h.events.find((e) => e.type === 'permission.request');
    expect(req).toMatchObject({
      type: 'permission.request',
      title: '批准计划并开始执行？',
      body: '# 完整计划\n\n步骤正文',
      planReview: true,
    });
    expect(h.written.some((w) => w.type === 'control_response')).toBe(false); // 等用户拍板
    if (!req || req.type !== 'permission.request') throw new Error('missing plan permission request');
    h.adapter.answerPermission(req.requestId, 'allow_once');
    expect(h.written.some((w) => w.type === 'control_response' && (((w.response as Json).response as Json)?.behavior === 'allow'))).toBe(true);
    await h.adapter.dispose();
  });

  it('yolo 普通工具仍自动放行（不因计划审批门退化）', async () => {
    const h = makeTurnHarness({ permissionMode: 'yolo' });
    await h.session.start();
    h.as.handleLine(line({
      type: 'control_request',
      request_id: 'r-yolo-bash',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
    }));
    expect(h.events.some((e) => e.type === 'permission.request')).toBe(false);
    expect(h.written.some((w) => w.type === 'control_response' && (((w.response as Json).response as Json)?.behavior === 'allow'))).toBe(true);
    await h.adapter.dispose();
  });

  it('无人值守（赛马）ExitPlanMode 自动批准，不挂审批卡', async () => {
    const h = makeTurnHarness({ unattended: true });
    await h.session.start();
    h.as.handleLine(line(exitPlanControl('r-unattended-plan')));
    expect(h.events.some((e) => e.type === 'permission.request')).toBe(false);
    expect(h.written.some((w) => w.type === 'control_response' && (((w.response as Json).response as Json)?.behavior === 'allow'))).toBe(true);
    await h.adapter.dispose();
  });

  it('拒绝附 note（计划批注）→ deny message 用批注原文喂回模型', async () => {
    const h = makeTurnHarness({ permissionMode: 'default' });
    await h.session.start();
    h.as.handleLine(line(exitPlanControl('r-plan-note')));
    const req = h.events.find((e) => e.type === 'permission.request');
    if (!req || req.type !== 'permission.request') throw new Error('missing plan permission request');
    h.adapter.answerPermission(req.requestId, 'reject_once', '请根据以下批注修改上述方案：1. 「X」— 改成 Y');
    const resp = h.written.find((w) => w.type === 'control_response') as { response?: { response?: Json } } | undefined;
    expect(resp?.response?.response).toMatchObject({
      behavior: 'deny',
      message: '请根据以下批注修改上述方案：1. 「X」— 改成 Y',
    });
    expect(h.events.some((e) => e.type === 'permission.resolved' && e.optionId === 'reject_once')).toBe(true);
    await h.adapter.dispose();
  });
});


/**
 * 待办槽语义收口回归锚点：`plan.update` 唯一语义 = 引擎原生原子任务清单。
 * ExitPlanMode 的计划文本（方案文档）曾按行正则拆成 entries 投 plan.update，
 * 事故实测把 36 行计划刷成「待办 0/36」散文卡（全 pending 永不满足
 * planVisibility 的全完成自隐条件，长期挂在输入框上方）—— 现改投 plan.document。
 * 成对锚点：既要「不产 plan.update」，也要「原生 todo 通道未被打断」，
 * 否则单边否定锚点防不住把整条待办通道误删。
 */
describe('ClaudeAdapter 计划文本不进待办槽', () => {
  const exitPlanToolUse = (plan: string): Json => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'plan-tu-1', name: 'ExitPlanMode', input: { plan } }] },
  });

  it('ExitPlanMode 计划文本投 plan.document，不产 plan.update', async () => {
    const { adapter, as, events } = makeAdapter();
    const plan = '# 修改 thinkSplitter\n\n1. 会话落库证据核对\n- 围栏代码块感知\n- 行内代码状态机';
    as.handleLine(line(exitPlanToolUse(plan)));
    expect(events.some((e) => e.type === 'plan.update')).toBe(false);
    const docs = events.filter((e) => e.type === 'plan.document');
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ type: 'plan.document', text: plan });
    // 无 questionRequestId：带 id 会在手机端合成一张永不可答的 plan_exit 审批卡。
    expect(docs[0]?.questionRequestId).toBeUndefined();
    await adapter.dispose();
  });

  it('入参用 planText 键（版本差异形态）时同样投 plan.document', async () => {
    const { adapter, as, events } = makeAdapter();
    const plan = '# 兼容键计划\n\n- 步骤一';
    as.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'plan-tu-2', name: 'ExitPlanMode', input: { planText: plan } }] },
    }));
    expect(events.some((e) => e.type === 'plan.update')).toBe(false);
    const docs = events.filter((e) => e.type === 'plan.document');
    expect(docs).toHaveLength(1);
    expect(docs[0]?.text).toBe(plan);
    await adapter.dispose();
  });

  it('Task* 原生任务清单仍照常投 plan.update（通道未被打断）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tc-1', name: 'TaskCreate', input: { subject: '收口待办槽语义', description: '把计划文本移出待办通道' } }] } }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'Task #1 created successfully: 收口待办槽语义' }] } }));
    const plans = events.filter((e) => e.type === 'plan.update');
    expect(plans.length).toBeGreaterThan(0);
    expect(plans.at(-1)?.entries).toMatchObject([{ content: '收口待办槽语义', status: 'pending' }]);
    await adapter.dispose();
  });
});


// ---------------------------------------------------------------- AskUserQuestion

/**
 * AskUserQuestion 提问流单测：can_use_tool 控制请求 → 逐问出提问卡 →
 * 收齐后 allow + updatedInput.answers 注入。经 `createFakeClaudeSession` 捕获 stdin 写出的
 * control_response（不经真实子进程）。
 */
async function makeAdapterWithStdin(options: FakeClaudeSessionOptions = {}): Promise<FakeTurnHarness> {
  const h = makeTurnHarness(options);
  await h.session.start();
  return h;
}

const ASK_INPUT = {
  questions: [
    {
      question: '是否需要命令面板？', header: '范围', multiSelect: false,
      options: [
        { label: '暂不做', description: '保持现状' },
        { label: '做', description: '加 Ctrl+K' },
      ],
    },
    {
      question: '取消回合用哪个键？', header: '快捷键', multiSelect: false,
      options: [
        { label: 'Esc', description: '中断生成' },
        { label: '不需要快捷键', description: '只点按钮' },
      ],
    },
  ],
};

function driveAskUser(as: StreamHandle, input: unknown = ASK_INPUT): void {
  as.handleLine(line({
    type: 'control_request',
    request_id: 'cli-req-1',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input },
  }));
}

const permRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

const lastControlResponse = (written: Json[]) => {
  const list = written.filter((w) => w.type === 'control_response');
  return list[list.length - 1] as Json | undefined;
};

describe('ClaudeAdapter AskUserQuestion 提问流', () => {
  it('逐问出卡：第一问带 (1/2) 前缀，选项 = label + 跳过，header/说明进 body', async () => {
    const { adapter, as, events } = await makeAdapterWithStdin();
    driveAskUser(as);
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(1);
    const card = reqs[0]!;
    expect(card.isQuestion).toBe(true);
    expect(card.title).toBe('(1/2) 是否需要命令面板？');
    expect(card.options.map((o) => o.optionId)).toEqual(['暂不做', '做', 'skip']);
    expect(card.body).toContain('范围');
    expect(card.body).toContain('• 暂不做 — 保持现状');
    await adapter.dispose();
  });

  it('选项作答推进下一问；note 原文作答收齐后 allow + answers 注入', async () => {
    const { adapter, as, events, written } = await makeAdapterWithStdin();
    driveAskUser(as);
    const first = permRequests(events)[0]!;
    adapter.answerPermission(first.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.title).toBe('(2/2) 取消回合用哪个键？');
    adapter.answerPermission(second.requestId, undefined, '这是什么');
    const resp = lastControlResponse(written);
    const inner = (resp?.response as Json)?.response as Json;
    expect(resp?.type).toBe('control_response');
    expect((resp?.response as Json)?.request_id).toBe('cli-req-1');
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toEqual({
      '是否需要命令面板？': '暂不做',
      '取消回合用哪个键？': '这是什么',
    });
    await adapter.dispose();
  });

  it('跳过 = 整单拒绝：回 deny，未出卡的子问题一并清账', async () => {
    const { adapter, as, events, written } = await makeAdapterWithStdin();
    driveAskUser(as);
    const first = permRequests(events)[0]!;
    adapter.answerPermission(first.requestId, 'skip');
    expect(permRequests(events)).toHaveLength(1);
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('deny');
    await adapter.dispose();
  });

  it('结构不符（无可解析子问题）退回普通权限卡兜底', async () => {
    const { adapter, as, events } = await makeAdapterWithStdin();
    driveAskUser(as, { questions: [] });
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.isQuestion).toBe(false);
    await adapter.dispose();
  });

  it('多选题：卡片带 multiSelect 标记，数组作答 join 注入', async () => {
    const { adapter, as, events, written } = await makeAdapterWithStdin();
    driveAskUser(as, {
      questions: [
        {
          question: '要哪些范围？', header: '范围', multiSelect: true,
          options: [
            { label: '前端', description: 'UI' },
            { label: '后端', description: 'API' },
            { label: '文档', description: 'docs' },
          ],
        },
      ],
    });
    const card = permRequests(events)[0]!;
    expect(card.multiSelect).toBe(true);
    expect(card.title).toBe('要哪些范围？');
    adapter.answerPermission(card.requestId, ['前端', '文档']);
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toEqual({ '要哪些范围？': '前端, 文档' });
    await adapter.dispose();
  });

  it('回上一题：Q2 回切 → Q2 收卡、Q1 同 requestId 重出，改答后 answers 是新值', async () => {
    const { adapter, as, events, written } = await makeAdapterWithStdin();
    driveAskUser(as);
    const first = permRequests(events)[0]!;
    expect(first.canBack).toBe(false);
    // 普通 requested 省略 reopen 键（不写 false）。
    expect('reopen' in first).toBe(false);
    adapter.answerPermission(first.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.canBack).toBe(true);
    expect('reopen' in second).toBe(false);
    adapter.answerPermission(second.requestId, '__back__');
    // Q2 收卡（resolved 不带 optionId），Q1 用同一 requestId 重出。
    const resolvedQ2 = events
      .filter((e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved')
      .filter((e) => e.requestId === second.requestId);
    expect(resolvedQ2).toHaveLength(1);
    expect(resolvedQ2[0]!.optionId).toBeUndefined();
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(3);
    const q1Again = reqs[2]!;
    expect(q1Again.requestId).toBe(first.requestId);
    expect(q1Again.title).toBe('(1/2) 是否需要命令面板？');
    expect(q1Again.canBack).toBe(false);
    expect(q1Again.reopen).toBe(true);
    // 改答 Q1 → 推进 Q2（同一 requestId 再出）→ 作答收齐，answers 是改后的值。
    adapter.answerPermission(q1Again.requestId, '做');
    const q2Again = permRequests(events)[3]!;
    expect(q2Again.requestId).toBe(second.requestId);
    expect(q2Again.reopen).toBe(true);
    adapter.answerPermission(q2Again.requestId, 'Esc');
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toEqual({
      '是否需要命令面板？': '做',
      '取消回合用哪个键？': 'Esc',
    });
    await adapter.dispose();
  });

  it('yolo 也出卡：提问不是权限门（bypassPermissions 空答事故回归）', async () => {
    const { adapter, as, events, written } = await makeAdapterWithStdin({ permissionMode: 'yolo' });
    as.handleLine(line({
      type: 'control_request',
      request_id: 'cli-req-9',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: ASK_INPUT },
    }));
    const card = permRequests(events)[0]!;
    expect(card.isQuestion).toBe(true);
    adapter.answerPermission(card.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    adapter.answerPermission(second.requestId, 'Esc');
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toEqual({
      '是否需要命令面板？': '暂不做',
      '取消回合用哪个键？': 'Esc',
    });
    await adapter.dispose();
  });

  it('无人值守：不出卡，空答放行（防赛马死锁）', async () => {
    const { adapter, as, events, written } = await makeAdapterWithStdin({ unattended: true });
    as.handleLine(line({
      type: 'control_request',
      request_id: 'cli-req-10',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: ASK_INPUT },
    }));
    expect(permRequests(events)).toHaveLength(0);
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toBeUndefined();
    await adapter.dispose();
  });

  it('回合末仍挂起的提问由 pipeline/K6 结清：result 到达即回带裸 resolved', async () => {
    const h = await makeAdapterWithStdin();
    const { adapter, as, events, written } = h;
    const turn = await h.startTurn();
    driveAskUser(as);
    const card = permRequests(events)[0]!;
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === card.requestId)).toBe(false);

    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 10, output_tokens: 5 },
      duration_ms: 5,
    }));
    await turn.promise;

    const resolved = events.filter(
      (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.requestId).toBe(card.requestId);
    // K6 回合末一律裸 resolved：未作答不得伪造 optionId。
    expect(resolved[0]!.optionId).toBeUndefined();
    expect(turnEnded(events).at(-1)?.stopReason).toBe('end_turn');
    // 引擎侧没有被伪造的应答（挂起 control_request 由回合终止自行失效）。
    expect(written.filter((w) => w.type === 'control_response')).toHaveLength(0);
    await adapter.dispose();
  });

  it('dispose：本地 flow 先摘除，挂起提问由 pipeline.dispose 统一结清', async () => {
    const { adapter, as, events } = await makeAdapterWithStdin();
    driveAskUser(as);
    const card = permRequests(events)[0]!;
    await adapter.dispose();
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === card.requestId)).toBe(true);
  });
});

describe('ClaudeAdapter 协议面单源', () => {
  it('缺省 profile 与插件 protocolProfile 是同一对象（禁止适配器内再抄一份）', () => {
    expect(DEFAULT_CLAUDE_FALLBACK_PROFILE).toBe(CLAUDE_PLUGIN.protocolProfile);
  });
});

describe('ClaudeAdapter system prompt 注入（--append-system-prompt）', () => {
  it('systemPrompt 注入为 spawn flag（追加语义）', async () => {
    const { session, adapter } = makeTurnHarness({ systemPrompt: '【工具提示】hint' });
    await session.start();
    const args = session.spawnCalls[0]!.args;
    const idx = args.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('【工具提示】hint');
    await adapter.dispose();
  });

  it('无 systemPrompt 不注入 flag', async () => {
    const { session, adapter } = makeTurnHarness();
    await session.start();
    const args = session.spawnCalls[0]!.args;
    expect(args).not.toContain('--append-system-prompt');
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- compact_boundary

/**
 * compact_boundary 回灌 usage.update 单测：压缩完成后，应用层 ContextRing
 * 必须立即拿到 postTokens，否则下一回合发送会被 Composer.ctxFull 按陈旧
 * 高位 used 误弹「上下文已满」（postTokens 只拿来做文案、没回灌的回归锚点）。
 * 覆盖三条路径：manual /compact（text.delta 文案 + usage.update）、
 * auto-compact（tool.upsert 卡 + usage.update）、post 缺失（used=0 兜底清假红）。
 */
async function startCompactTurn(h: FakeTurnHarness): Promise<{ promise: Promise<void> }> {
  const promise = h.adapter.compact();
  await Promise.resolve();
  await Promise.resolve();
  return { promise };
}

const usageUpdates = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'usage.update' }> => e.type === 'usage.update');

describe('ClaudeAdapter compact_boundary 回灌 usage', () => {
  it.each(['compact_boundary', 'compact_result'])('manual %s：真实 SDK snake_case 数值展示、分段与水位回填', async (subtype) => {
    const h = makeTurnHarness();
    const p = await startCompactTurn(h);
    h.adapter.setContextWindow(1_000_000);
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 249896 } } } }));
    h.as.handleLine(line({ type: 'system', subtype: 'status', status: 'compacting' }));
    h.as.handleLine(line({
      type: 'system', subtype,
      compact_metadata: { trigger: 'manual', pre_tokens: 249896, post_tokens: 14554 },
    }));
    const ups = upserts(h.events);
    expect(ups).toContainEqual(expect.objectContaining({
      toolKind: 'compact',
      status: 'in_progress',
      title: '正在压缩上下文…',
    }));
    expect(ups).toContainEqual(expect.objectContaining({
      toolKind: 'compact',
      status: 'completed',
      title: '已压缩上下文：250k (25.0%) → 14.6k (1.5%) · 释放 235k (23.5%)',
    }));
    expect(h.events.some((e) => e.type === 'text.delta')).toBe(false);
    expect(usageUpdates(h.events)).toMatchObject([{ used: 14554, size: 1_000_000 }]);
    // 随后 empty result 沿用的是回填后的 14554（而不是压缩前的 249896）。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p.promise;
    expect(usageUpdates(h.events).at(-1)).toMatchObject({ used: 14554, size: 1_000_000 });
    await h.adapter.dispose();
  });

  it.each(['compact_boundary', 'compact_result'])('auto %s：SDK snake_case 更新工具标题与水位，不污染正文', async (subtype) => {
    const { adapter, as, events } = makeAdapter();
    adapter.setContextWindow(1_000_000);
    as.handleLine(line({
      type: 'system', subtype,
      compact_metadata: { trigger: 'auto', pre_tokens: 167746, post_tokens: 12797 },
    }));
    expect(upserts(events)).toMatchObject([{
      title: '已自动压缩上下文：168k (16.8%) → 12.8k (1.3%) · 释放 155k (15.5%)', status: 'completed',
    }]);
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    expect(usageUpdates(events)).toMatchObject([{ used: 12797 }]);
    await adapter.dispose();
  });

  it('SDK post_tokens 为 0 是有效值，不回退陈旧 camelCase 数据', async () => {
    const h = makeTurnHarness();
    const p = await startCompactTurn(h);
    h.as.handleLine(line({
      type: 'system', subtype: 'compact_boundary',
      compact_metadata: { pre_tokens: 1000, post_tokens: 0 },
      compactMetadata: { preTokens: 2000, postTokens: 500 },
    }));
    expect(upserts(h.events)).toContainEqual(expect.objectContaining({
      toolKind: 'compact',
      status: 'completed',
      title: '已压缩上下文：1.0k → 0 tokens · 释放 1.0k',
    }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p.promise;
    await h.adapter.dispose();
  });
  it.each([undefined, -1, 'invalid'])('SDK 缺失/无效 post_tokens=%s 不捏造压缩后数值', async (post) => {
    const h = makeTurnHarness();
    const p = await startCompactTurn(h);
    h.as.handleLine(line({
      type: 'system', subtype: 'compact_boundary',
      compact_metadata: { pre_tokens: 249896, post_tokens: post },
    }));
    expect(upserts(h.events)).toContainEqual(expect.objectContaining({
      toolKind: 'compact',
      status: 'completed',
      title: '已压缩上下文',
    }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p.promise;
    await h.adapter.dispose();
  });
  it('manual /compact：compact_boundary 后立即发 usage.update(used=postTokens)', async () => {
    const h = makeTurnHarness();
    h.adapter.setContextWindow(1_000_000);
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1_261_000 } } } }));
    const p = await startCompactTurn(h);
    h.as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { preTokens: 1_261_000, postTokens: 4_500 },
    }));
    const ups = usageUpdates(h.events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.used).toBe(4_500);
    expect(ups[0]!.size).toBe(1_000_000);
    // 下一回合 empty result 沿用的是回灌后读数 4_500，不再沿用陈旧高位。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p.promise;
    expect(usageUpdates(h.events).at(-1)?.used).toBe(4_500);
    await h.adapter.dispose();
  });

  it('auto-compact：compact_boundary 同样回灌 usage.update', async () => {
    const h = makeTurnHarness();
    h.adapter.setContextWindow(1_000_000);
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 920_000 } } } }));
    h.as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { preTokens: 920_000, postTokens: 180_000 },
    }));
    const ups = usageUpdates(h.events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.used).toBe(180_000);
    expect(ups[0]!.size).toBe(1_000_000);
    // 工具卡仍照常出（解释 ContextRing 骤降）。
    expect(upserts(h.events)).toHaveLength(1);
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(usageUpdates(h.events).at(-1)?.used).toBe(180_000);
    await h.adapter.dispose();
  });

  it('compact_result 子类型同样回灌（auto-compact 兼容变体）', async () => {
    const { adapter, as, events } = makeAdapter();
    adapter.setContextWindow(1_000_000);
    as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 950_000 } } } }));
    as.handleLine(line({
      type: 'system',
      subtype: 'compact_result',
      compactMetadata: { preTokens: 950_000, postTokens: 200_000 },
    }));
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.used).toBe(200_000);
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(usageUpdates(events).at(-1)?.used).toBe(200_000);
    await adapter.dispose();
  });

  it('postTokens 缺失：清零内部读数并发 usage.update(used=0)，ContextRing 不残留假红', async () => {
    const h = makeTurnHarness();
    h.adapter.setContextWindow(1_000_000);
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1_261_000 } } } }));
    const p = await startCompactTurn(h);
    h.as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      // 旧版 CLI / 反向代理剥掉 compactMetadata
    }));
    // 代理剥 metadata 场景（2026-08-13 实测）：立即发 used=0 清环。
    const ups = usageUpdates(h.events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.used).toBe(0);
    expect(ups[0]!.size).toBe(1_000_000);
    // 关键断言：陈旧高位已清零，随后 empty result 不会再吐出 1_261_000。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p.promise;
    expect(usageUpdates(h.events)).toHaveLength(1);
    await h.adapter.dispose();
  });

  it('postTokens 缺失且 lastContextSize 未知（=0）：只清零内部读数，usage.update 带 used=0', async () => {
    const h = makeTurnHarness();
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1_261_000 } } } }));
    const p = await startCompactTurn(h);
    h.as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      // 反向代理剥掉 compactMetadata，且无 postTokens 可回灌
    }));
    expect(usageUpdates(h.events)).toMatchObject([{ used: 0, size: 0 }]);
    // 确认陈旧读数已清零：empty result 不会补发旧值。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p.promise;
    expect(usageUpdates(h.events)).toHaveLength(1);
    await h.adapter.dispose();
  });

  it('lastContextSize 未知（=0）：仍发 usage.update（size 交 SessionManager 补）', async () => {
    const h = makeTurnHarness();
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1_261_000 } } } }));
    const p = await startCompactTurn(h);
    h.as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { preTokens: 1_261_000, postTokens: 4_500 },
    }));
    expect(usageUpdates(h.events)).toMatchObject([{ used: 4_500, size: 0 }]);
    // 随后带上 modelUsage 窗口时，沿用的是回灌的 4_500。
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: {},
      modelUsage: { m: { contextWindow: 1_000_000 } },
    }));
    await p.promise;
    expect(usageUpdates(h.events).at(-1)).toMatchObject({ used: 4_500, size: 1_000_000 });
    await h.adapter.dispose();
  });

  it('★ 主进程下发窗口后：usage.update 带 size、压缩卡片恢复百分比（代理剥 modelUsage 的兜底）', async () => {
    const h = makeTurnHarness();
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1_261_000 } } } }));
    // 主进程从模型目录/习得表解析到窗口后下发（见 EngineAdapter.setContextWindow）
    h.adapter.setContextWindow(1_000_000);
    const p = await startCompactTurn(h);
    h.as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { preTokens: 1_261_000, postTokens: 4_500 },
    }));
    // ① 更新带上了真实窗口（下游 ContextRing / 手机端 runtime 不再是 size=0）
    expect(usageUpdates(h.events)).toMatchObject([{ used: 4_500, size: 1_000_000 }]);
    // ② 卡片恢复百分比形态（无窗口时只有干数字「798k → 11.9k tokens · 释放 …」）
    const title = upserts(h.events).at(-1)!.title!;
    expect(title).toMatch(/\d+(\.\d+)?%/);
    expect(title).not.toContain('tokens ·');
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p.promise;
    await h.adapter.dispose();
  });
});

// ---------------------------------------------------------------- compact 卡兜底收尾

/**
 * 2026-09-30 事故锚点（会话「赛马继续按钮失效」）：压缩回合被上游拒收（400 超窗）时
 * 引擎不会发 compact_boundary / compact_result，卡片会永远停在「正在压缩上下文…」
 * ——手机端一直显示压缩中、落库卡在 in_progress，直到应用重启才被加载期收敛。
 * 兜底必须挂在**回合收尾点**：那里才能确定本回合不会再有 compact_boundary；同时
 * 正常路径要标记已收尾，否则同一 toolCallId 的 upsert 会把「已压缩上下文 N→M」
 * 顶成「压缩失败」。
 */
describe('ClaudeAdapter compact 卡兜底收尾', () => {
  const compactCards = (events: EngineEvent[]) => upserts(events).filter((e) => e.toolKind === 'compact');

  const openCompactCard = async (h: FakeTurnHarness): Promise<{ promise: Promise<void> }> => {
    const p = await startCompactTurn(h);
    h.as.handleLine(line({ type: 'system', subtype: 'status', status: 'compacting' }));
    return p;
  };

  it('★ 压缩回合 error 收尾（上游 400 超窗实测形态）：卡收 failed，不停在进行中', async () => {
    const h = makeTurnHarness();
    const p = await openCompactCard(h);
    const open = compactCards(h.events);
    expect(open).toMatchObject([{ status: 'in_progress' }]);
    // 合成 id 必须跨适配器代唯一（随机取号）：只钉「同轮四帧同 id」契约，不钉字面量。
    const cardId = open[0]!.toolCallId;
    expect(cardId).toMatch(/^compact-[0-9a-f-]{36}$/);

    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: true,
      session_id: 's-x',
      usage: {},
      result: "API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1153198 tokens (1121198 in the messages, 32000 in the completion).",
    }));
    await p.promise;

    const cards = compactCards(h.events);
    expect(cards.at(-1)).toMatchObject({ toolCallId: cardId, status: 'failed', title: '上下文压缩失败' });
    // 进行中帧只此一帧，之后必被终态覆盖（渲染层 upsert 同 id）
    expect(cards.filter((c) => c.status === 'in_progress')).toHaveLength(1);
    await h.adapter.dispose();
  });

  it('★ status{compact_result:failed} 直接收 failed 卡并回灌真值（CLI 2.1.274 实测：失败后照发 result success，此前只能靠兜底收成 canceled）', async () => {
    const h = makeTurnHarness();
    // 环上是另一条路由的陈旧读数（2026-09-30 实测同会话两条路由差 1.86×）。
    h.adapter.setContextWindow(1_048_576);
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 602_400 } } } }));
    const p = await openCompactCard(h);
    const cardId = compactCards(h.events)[0]!.toolCallId;
    h.as.handleLine(line({
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'failed',
      compact_error:
        "Error during compaction: API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1158168 tokens (1126168 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.",
    }));
    // CLI 失败后照发 result{subtype:'success'} → 回合正常闭合。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, session_id: 's-x', usage: {} }));
    await p.promise;

    const cards = compactCards(h.events);
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'failed']);
    expect(cards.at(-1)).toMatchObject({ toolCallId: cardId, status: 'failed', title: '上下文压缩失败' });
    // 拒收文案里的 token 数是这份路由下唯一可信的上下文真值 → 回灌占用环
    const ups = usageUpdates(h.events);
    expect(ups[0]).toMatchObject({ used: 1_126_168, size: 0 });
    // result 帧的 usage 兜底不得把压缩前的陈旧读数顶回来。
    expect(ups.at(-1)).toMatchObject({ used: 1_126_168 });
    // 不发 error 事件：回合本身没报错，turnError 悬挂会误派失败通知 + 污染下一回合。
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(turnEnded(h.events).at(-1)?.stopReason).toBe('background');
    await h.adapter.dispose();
  });

  it('压缩回合正常结束却没压缩结果（消息不足类）：收 canceled「未发生压缩」', async () => {
    const h = makeTurnHarness();
    const p = await openCompactCard(h);
    const cardId = compactCards(h.events)[0]!.toolCallId;
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, session_id: 's-x', usage: { input_tokens: 10, output_tokens: 5 } }));
    await p.promise;

    expect(compactCards(h.events).at(-1)).toMatchObject({ toolCallId: cardId, status: 'canceled', title: '未发生压缩' });
    await h.adapter.dispose();
  });

  it('★ 两次压缩（模拟适配器代重建后局部 turnId 重计）绝不共用同一卡 id —— 2026-10-02 事故回归', async () => {
    const first = makeTurnHarness();
    const p1 = await openCompactCard(first);
    first.as.handleLine(line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 900_000, post_tokens: 9_000 } }));
    first.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p1.promise;
    const idA = compactCards(first.events)[0]!.toolCallId;

    const second = makeTurnHarness();
    const p2 = await openCompactCard(second);
    second.as.handleLine(line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 564_395, post_tokens: 7_511 } }));
    second.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p2.promise;
    const idB = compactCards(second.events)[0]!.toolCallId;

    expect(idA).not.toBe(idB);
    // 两代的同轮四帧仍各自同 id 配对（in_progress → completed 就地刷新）。
    expect(compactCards(first.events).map((c) => c.toolCallId)).toEqual([idA, idA]);
    expect(compactCards(second.events).map((c) => c.toolCallId)).toEqual([idB, idB]);
    await first.adapter.dispose();
    await second.adapter.dispose();
  });
  it('★ auto-compact：换回合（turnId 递增）必须换号（防跨回合并卡）', async () => {
    const h = makeTurnHarness();
    h.adapter.setContextWindow(1_000_000);
    const t1 = await h.startTurn('turn 1');
    h.as.handleLine(line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 900_000, post_tokens: 9_000 } }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    const t2 = await h.startTurn('turn 2');
    h.as.handleLine(line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 500_000, post_tokens: 5_000 } }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t2.promise;

    const ids = compactCards(h.events).map((c) => c.toolCallId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.every((id) => /^auto-compact-[0-9a-f-]{36}$/.test(id))).toBe(true);
    await h.adapter.dispose();
  });
  it('★ auto-compact：同回合 boundary + result 双至必须并成一张卡（同 id），且与手动卡不共用 id', async () => {
    const h = makeTurnHarness();
    h.adapter.setContextWindow(1_000_000);
    const t1 = await h.startTurn('normal turn');
    h.as.handleLine(line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 900_000, post_tokens: 9_000 } }));
    h.as.handleLine(line({ type: 'system', subtype: 'compact_result', compact_metadata: { pre_tokens: 900_000, post_tokens: 9_000 } }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;
    const autoIds = compactCards(h.events).map((c) => c.toolCallId);
    expect(autoIds).toHaveLength(2);
    expect(autoIds[0]).toBe(autoIds[1]); // 同回合双帧并一张卡
    expect(autoIds[0]).toMatch(/^auto-compact-[0-9a-f-]{36}$/);

    // 手动卡命名空间必须独立：把同一实例切到手动压缩回合，取号不得与 auto 相同。
    const p2 = await openCompactCard(h);
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p2.promise;
    const manualIds = compactCards(h.events).map((c) => c.toolCallId);
    const lastManual = manualIds[manualIds.length - 1]!;
    expect(lastManual).toMatch(/^compact-[0-9a-f-]{36}$/);
    expect(lastManual).not.toBe(autoIds[0]);
    await h.adapter.dispose();
  });
  it('★ 同一适配器实例内连续两次压缩（turnId 递增）也必须换新卡 id —— 键控回归锚点', async () => {
    const h = makeTurnHarness();
    const p1 = await openCompactCard(h);
    h.as.handleLine(line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 900_000, post_tokens: 9_000 } }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p1.promise;
    const firstIds = compactCards(h.events).map((c) => c.toolCallId);

    const p2 = await openCompactCard(h);
    h.as.handleLine(line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 564_395, post_tokens: 7_511 } }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p2.promise;
    const all = compactCards(h.events);
    const secondIds = all.slice(firstIds.length).map((c) => c.toolCallId);

    expect(firstIds).toEqual([firstIds[0], firstIds[0]]); // 同回合两帧同 id
    expect(secondIds).toEqual([secondIds[0], secondIds[0]]);
    expect(secondIds[0]).not.toBe(firstIds[0]); // 换回合必须换号（撞号即本缺陷）
    await h.adapter.dispose();
  });
  it('正常压缩路径不被兜底覆盖：compact_boundary 的完成帧是最后一帧', async () => {
    const h = makeTurnHarness();
    h.adapter.setContextWindow(1_000_000);
    const p = await openCompactCard(h);
    h.as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'manual', pre_tokens: 249896, post_tokens: 14554 },
    }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, session_id: 's-x', usage: { input_tokens: 10, output_tokens: 5 } }));
    await p.promise;

    const cards = compactCards(h.events);
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'completed']);
    expect(cards.at(-1)!.title).toContain('已压缩上下文');
    await h.adapter.dispose();
  });
});

// ---------------------------------------------------------------- stream_event usage（ContextRing 单次占用）

/**
 * 回归锚点（2026-08-19 实测）：MiniMax 等 Anthropic 兼容端点把真实 usage 放在流末
 * message_delta，message_start 与 CLI 转发的 assistant 快照 usage 恒 0；官方 API 则
 * 在 message_start。只认 assistant 快照时 lastApiInputTokens 永不更新，result 兜底
 * 成回合累计值（多工具循环回合轻易 >1M），ContextRing 假红撑满。
 */
describe('ClaudeAdapter stream_event 单次 usage 提取', () => {
  it('message_delta 带真实 usage（MiniMax 形态）：更新单次占用，全零 message_start 不生效', async () => {
    const { adapter, as, events } = makeAdapter();
    adapter.setContextWindow(1_000_000);
    // MiniMax 形态：message_start 全零 —— 不得更新（随后空 result 不产 usage.update）
    as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 0, output_tokens: 0 } } } }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(usageUpdates(events)).toHaveLength(0);
    // 流末 message_delta 携带全量 usage（实测 in=21583 cacheRead=128）
    as.handleLine(line({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 21_583, output_tokens: 104, cache_read_input_tokens: 128 } } }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(usageUpdates(events).at(-1)?.used).toBe(21_583 + 128);
    await adapter.dispose();
  });

  it('message_start 带真实 usage（官方 API 形态）：更新且不被只含 output 的 message_delta 冲掉', async () => {
    const { adapter, as, events } = makeAdapter();
    adapter.setContextWindow(1_000_000);
    as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 31_241, cache_read_input_tokens: 1_200, cache_creation_input_tokens: 50 } } } }));
    // 官方 message_delta 只有 output_tokens —— 输入侧为 0 不得回退读数
    as.handleLine(line({ type: 'stream_event', event: { type: 'message_delta', delta: {}, usage: { output_tokens: 87 } } }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(usageUpdates(events).at(-1)?.used).toBe(31_241 + 1_200 + 50);
    await adapter.dispose();
  });

  it('子代理 stream_event 的 usage 不混入主线程占用', async () => {
    const { adapter, as, events } = makeAdapter();
    adapter.setContextWindow(1_000_000);
    as.handleLine(line({ type: 'stream_event', parent_tool_use_id: 'task-9', event: { type: 'message_delta', delta: {}, usage: { input_tokens: 5_000, cache_read_input_tokens: 100 } } }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(usageUpdates(events)).toHaveLength(0);
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- 动态工作流（Workflow 工具）

/**
 * Claude Code 2.1.220 实测：`Workflow` 工具调用后会启动 `local_workflow` 后台任务；
 * 主回合 result 不扣留（与后台 Agent 不同），完成通知走 system/task_notification；
 * 子代理成员由顶层 `workflow_agent` 事件推送。
 */
describe('ClaudeAdapter 动态工作流（Workflow）', () => {
  it('Workflow tool_use 打开 toolKind=workflow 聚合卡', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-1',
          name: 'Workflow',
          input: { name: 'deep-research', description: 'Deep research harness', args: '研究一个问题' },
        }],
      },
    }));
    const open = upserts(events).find((e) => e.toolCallId === 'wf-1');
    expect(open?.toolKind).toBe('workflow');
    expect(open?.title).toBe('deep-research');
    expect(open?.status).toBe('in_progress');
    expect(open?.content?.workflow?.name).toBe('deep-research');
    await adapter.dispose();
  });

  it('★ 真实形态（入参无 name）：task_started.workflow_name 必须覆盖占位名 —— 卡头显示真名而非 "Workflow"', async () => {
    // 反例锚点（2026-10-09 用户报障「claude code 和 dsh 的 workflow 有具体的名字/标题吗」）：
    // 本机 34 次真实 `Workflow` 调用**零次**带顶层 `name`（20 次 script / 14 次 scriptPath /
    // 10 次 resumeFromRunId），真名只存在于脚本首行 `export const meta = { name }`，引擎经
    // `system/task_started.workflow_name` 下发（CLI 2.1.292 二进制 schema 自证：`meta.name
    // from the workflow script (e.g. 'spec'). Only set when task_type is 'local_workflow'`）。
    // 旧实现：tool_use 先以 `str(input.name) || 'Workflow'` 播种占位，task_started 到达时
    // `ensureWorkflowView` 只在 `!view.name` 时写入 ⇒ 占位名永久占位，真名被丢。本机消息库
    // 58 张 claude workflow 卡 **100% 显示 "Workflow"**，dsh 侧（无条件覆盖）则全部正确。
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-name',
          name: 'Workflow',
          // 真实入参形状：只有 script（无 name）——占位名由此诞生。
          input: { script: "export const meta = { name: 'upstream-borrow-scan', phases: [] }" },
        }],
      },
    }));
    // 播种帧：此刻引擎还没下发真名，占位可接受（卡已建、用户看得到进度）。
    expect(upserts(events).find((e) => e.toolCallId === 'wf-name')?.title).toBe('Workflow');

    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-name',
      tool_use_id: 'wf-name',
      task_type: 'local_workflow',
      workflow_name: 'upstream-borrow-scan',
      description: 'Upstream vs CyberSlots deep comparison',
    }));

    const after = upserts(events).filter((e) => e.toolCallId === 'wf-name').at(-1);
    expect(after?.title).toBe('upstream-borrow-scan');
    expect(after?.content?.workflow?.name).toBe('upstream-borrow-scan');
    // 后台账本徽标同源：登记标题必须是真名（此前同样出 "Workflow"）。
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'started', alive: 1, title: 'upstream-borrow-scan' });
    await adapter.dispose();
  });

  it('★ 真名覆盖不得吃掉入参真名：input.name 与 workflow_name 不同时以引擎下发为准，相同则原样', async () => {
    // 边界：`{name, args}` 具名调用形态（会话被限制为具名 workflow 时）两处都可能给名。
    // 引擎的 `workflow_name` 来自脚本 meta.name —— 它才是运行实体身份（落盘 wf_*.json 的
    // `workflowName` 与 journal 同源）；入参 name 只是调度入口。冲突时以引擎下发为准。
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-both',
          name: 'Workflow',
          input: { name: 'alias-name', args: '问题' },
        }],
      },
    }));
    expect(upserts(events).find((e) => e.toolCallId === 'wf-both')?.title).toBe('alias-name');
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-both',
      tool_use_id: 'wf-both',
      task_type: 'local_workflow',
      workflow_name: 'canonical-name',
    }));
    const after = upserts(events).filter((e) => e.toolCallId === 'wf-both').at(-1);
    expect(after?.title).toBe('canonical-name');
    expect(after?.content?.workflow?.name).toBe('canonical-name');
    await adapter.dispose();
  });

  it('★ workflow_name 缺席时保留既有名（不得回落兜底串冲掉入参名）', async () => {
    // 旧 CLI / 快照回放：task_started 可能不带 workflow_name（`task_type==='local_workflow'`
    // 仍是 workflow 分支判据）。此时不得把已播下的入参真名冲成兜底串。
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-noname',
          name: 'Workflow',
          input: { name: 'keep-me', args: '问题' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-noname',
      tool_use_id: 'wf-noname',
      task_type: 'local_workflow',
    }));
    const after = upserts(events).filter((e) => e.toolCallId === 'wf-noname').at(-1);
    expect(after?.title).toBe('keep-me');
    expect(after?.content?.workflow?.name).toBe('keep-me');
    await adapter.dispose();
  });

  it('全生命周期：task_started + workflow_agent 聚合、主回合不被挂起、task_notification 收卡', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    events.length = 0;
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-2',
          name: 'Workflow',
          input: { name: 'deep-research', description: '调研', args: '问题' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-2',
      tool_use_id: 'wf-2',
      task_type: 'local_workflow',
      workflow_name: 'deep-research',
      description: '调研',
    }));
    // 2026-10-08 误杀事故回归锚点：workflow 起跑必须登记共享后台账本
    // （活性守卫/双端徽标/延迟完成的唯一数据源，契约 199）。
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'started', alive: 1, title: 'deep-research' });
    // 派发回执：成功启动，WorkflowCard 保持 in_progress。
    as.handleLine(line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'wf-2', content: 'Workflow launched' }] },
    }));
    expect(upserts(events).some((e) => e.toolCallId === 'wf-2' && e.status === 'completed')).toBe(false);

    // 两个子代理成员分别落在不同 phase。
    as.handleLine(line({
      type: 'workflow_agent',
      index: 0,
      label: 'scope',
      phaseIndex: 0,
      phaseTitle: 'Scope',
      agentId: 'a-1',
      state: 'done',
      model: 'MiniMax-M3',
      tokens: 100,
      toolCalls: 2,
      durationMs: 8000,
      resultPreview: '{"angles":[]}',
    }));
    as.handleLine(line({
      type: 'workflow_agent',
      index: 1,
      label: 'search:官方',
      phaseIndex: 1,
      phaseTitle: 'Search',
      agentId: 'a-2',
      state: 'progress',
      model: 'MiniMax-M3',
      lastToolName: 'WebSearch',
      lastToolSummary: '3 results',
      tokens: 50,
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'wf-task-2',
      usage: { total_tokens: 150, tool_uses: 3, duration_ms: 8000 },
    }));

    const latest = upserts(events).filter((e) => e.toolCallId === 'wf-2').at(-1);
    expect(latest?.content?.workflow?.phases.map((p) => p.title)).toEqual(['Scope', 'Search']);
    expect(latest?.content?.workflow?.agentsTotal).toBe(2);
    expect(latest?.content?.workflow?.agentsDone).toBe(1);
    expect(latest?.content?.workflow?.usage?.totalTokens).toBe(150);
    expect(latest?.content?.workflow?.phases[1]?.agents[0]?.state).toBe('running');

    // 关键差异：后台 Workflow 不挂起主回合 —— result 立即正常 turn.ended。
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 10, output_tokens: 5 },
    }));
    await turn.promise;
    expect(turnEnded(events)).toHaveLength(1);
    expect(turn.isActive()).toBe(false);
    // 回合照常结束，但 turn.ended 必须背 backgroundPending=true（workflow 仍在跑，
    // 活性守卫靠它认出「主对话空闲 ≠ 可以杀进程」）。
    expect(turnEnded(events)[0]!.backgroundPending).toBe(true);

    // 后台完成通知收卡。
    as.handleLine(line({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'wf-task-2',
      tool_use_id: 'wf-2',
      status: 'completed',
      summary: '调研报告全文',
    }));
    const close = upserts(events).find((e) => e.toolCallId === 'wf-2' && e.status === 'completed');
    expect(close?.content?.workflow?.summary).toBe('调研报告全文');
    // 终态结算：started → terminated（alive 归零、pending+1 待接续回合消费）。
    expect(bgStatus(events).map((e) => e.change)).toEqual(['started', 'terminated']);
    expect(bgStatus(events).at(-1)).toMatchObject({ alive: 0, pending: 1 });
    await adapter.dispose();
  });

  it('★ task_notification 终态喂携带池：成员调用数按 1+toolCalls 估算、按模型分账，token 不双计', async () => {
    // 反例锚点（2026-10-09 用户报障）：claude workflow 数百成员的 API 调用数从未入账
    // （面板 870 次全是主线程 num_turns）—— 成员 token 已含在 result.modelUsage 差分里，
    // 携带池**只补 calls**；若连 token 一起喂，本断言的零 token 段即转红（双计现形）。
    const h = makeTurnHarness();
    const { adapter, as } = h;
    await h.startTurn();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-calls',
          name: 'Workflow',
          input: { name: 'deep-research', description: '调研', args: '问题' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-calls',
      tool_use_id: 'wf-calls',
      task_type: 'local_workflow',
      workflow_name: 'deep-research',
    }));
    as.handleLine(line({
      type: 'workflow_agent',
      index: 0, label: 'scope', phaseIndex: 0, phaseTitle: 'Scope', agentId: 'a-1',
      state: 'done', model: 'MiniMax-M3', tokens: 100, toolCalls: 2,
    }));
    as.handleLine(line({
      type: 'workflow_agent',
      index: 1, label: 'search', phaseIndex: 0, phaseTitle: 'Scope', agentId: 'a-2',
      state: 'done', model: 'kimi/k3', tokens: 50,
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'wf-task-calls',
      tool_use_id: 'wf-calls',
      status: 'completed',
    }));
    const u = adapter.takeBackgroundUsage();
    // a-1：1+2=3 次；a-2：tokens>0 但无工具信号 → 硬下限 1 次。合计 4，标估算。
    expect(u).toMatchObject({ apiCalls: 4, apiCallsEstimated: true, inputTokens: 0, outputTokens: 0 });
    expect(u?.totalTokens).toBeUndefined(); // 零 token 不建键（usageFromBreakdown 纪律）
    const seg = Object.fromEntries((u?.byModel ?? []).map((s) => [s.model, s.calls ?? 0]));
    expect(seg).toEqual({ 'MiniMax-M3': 3, 'kimi/k3': 1 });
    // finish+reset：再取为空（各轮冲账是互不重叠的增量）。
    expect(adapter.takeBackgroundUsage()).toBeUndefined();
    await adapter.dispose();
  });

  it('★ 旧形态 CLI（无逐成员快照）回退：整场 tool_uses 按原值入账、放弃逐成员 +1', async () => {
    const { adapter, as } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-legacy',
          name: 'Workflow',
          input: { name: 'deep-research', description: '调研', args: '问题' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-legacy',
      tool_use_id: 'wf-legacy',
      task_type: 'local_workflow',
      workflow_name: 'deep-research',
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'wf-task-legacy',
      usage: { total_tokens: 999, tool_uses: 7, duration_ms: 1000 },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'wf-task-legacy',
      tool_use_id: 'wf-legacy',
      status: 'completed',
    }));
    const u = adapter.takeBackgroundUsage();
    expect(u).toMatchObject({ apiCalls: 7, apiCallsEstimated: true });
    expect(u?.byModel).toBeUndefined(); // 成员模型归属不可得，不臆造段
    await adapter.dispose();
  });


  it('已起跑的 workflow 派发回执失败：账本发 reset 回滚、不播假喜报', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-rej',
          name: 'Workflow',
          input: { name: 'deep-research', description: '调研' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-rej',
      tool_use_id: 'wf-rej',
      task_type: 'local_workflow',
      workflow_name: 'deep-research',
    }));
    expect(bgStatus(events).map((e) => e.change)).toEqual(['started']);
    as.handleLine(line({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'wf-rej', content: 'permission denied', is_error: true }],
      },
    }));
    // reset 而非 terminated：任务根本没起跑，terminated 会播报「后台任务已完成」。
    expect(bgStatus(events).map((e) => e.change)).toEqual(['started', 'reset']);
    expect(bgStatus(events).at(-1)).toMatchObject({ alive: 0, pending: 0 });
    await adapter.dispose();
  });

  it('workflow 在跑时进程退出：卡收 canceled + 账本归零广播（活性残留不自愈则下一代被误杀）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events, session } = h;
    const turn = await h.startTurn();
    events.length = 0;
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-exit',
          name: 'Workflow',
          input: { name: 'deep-research', description: '调研' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-exit',
      tool_use_id: 'wf-exit',
      task_type: 'local_workflow',
      workflow_name: 'deep-research',
    }));
    // 在途成员：进程退出时它不会再有 agent-end 帧 —— 卡收 canceled 必须连成员一起落定，
    // 否则留下「已取消 + 成员行永久转圈」的卡（用户 2026-10-21 报障的同型形态）。
    as.handleLine(line({
      type: 'workflow_agent',
      index: 0, label: 'search:官方', phaseIndex: 0, phaseTitle: 'Search', agentId: 'a-exit',
      state: 'start', model: 'k3-256k',
    }));
    expect(bgStatus(events).map((e) => e.change)).toEqual(['started']);
    session.process()!.emitExit(1, null);
    await turn.promise;
    // 在途 workflow 卡统一收 canceled（永无终态事件）。
    const canceled = upserts(events).filter((e) => e.toolCallId === 'wf-exit' && e.status === 'canceled');
    expect(canceled).toHaveLength(1);
    expect(canceled[0]?.content?.workflow?.phases[0]?.agents[0]?.state, '取消后不得残留 running 成员').toBe(
      'cancelled',
    );
    expect(canceled[0]?.content?.workflow?.agentsDone).toBe(1);
    // 账本归零广播：alive 1→0 reset（不发则渲染层「后台运行中」永久滞留）。
    expect(bgStatus(events).map((e) => e.change)).toEqual(['started', 'reset']);
    expect(bgStatus(events).at(-1)).toMatchObject({ alive: 0, pending: 0 });
    await adapter.dispose();
  });

  it('Workflow tool_result 被拒/失败时立即收为 failed', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-3',
          name: 'Workflow',
          input: { name: 'deep-research', description: '调研' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'wf-3',
          content: 'Review dynamic workflow before running',
          is_error: true,
        }],
      },
    }));
    const close = upserts(events).find((e) => e.toolCallId === 'wf-3' && e.status === 'failed');
    expect(close?.content?.workflow?.error).toContain('Review dynamic workflow');
    await adapter.dispose();
  });

  /**
   * 回归锚点（2026-10-03 CLI 2.1.287 真机实测）：workflow 的 phase/agent 快照
   * **不再作为顶层 `workflow_agent` 帧**发出，而是内嵌在 `task_progress.workflow_progress[]`
   * 数组里（元素 `{type:'workflow_phase'|'workflow_agent'}`）。本用例用**真实抓取帧**做
   * fixture —— 若适配层只认顶层帧，phases 会恒空、本用例转红。
   */
  it('2.1.287 内嵌形状：task_progress.workflow_progress[] 的 phase/agent 被聚合（顶层帧不出现）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    await h.startTurn();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-4',
          name: 'Workflow',
          input: { name: 'probe', description: 'minimal' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wgvzwbzha',
      tool_use_id: 'wf-4',
      task_type: 'local_workflow',
      workflow_name: 'probe',
      description: 'minimal',
    }));
    // 真实 2.1.287 帧：phase 声明 + 两个 agent 内嵌在 workflow_progress[]（无顶层 workflow_agent）。
    as.handleLine(line({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'wgvzwbzha',
      tool_use_id: 'tool_5bzMk6Kb3ZxiNtpUK4H1WQ3w',
      description: 'A: beta',
      usage: { total_tokens: 0, tool_uses: 0, duration_ms: 5197 },
      workflow_progress: [
        { type: 'workflow_phase', index: 1, title: 'A' },
        { type: 'workflow_phase', index: 2, title: 'B' },
        {
          type: 'workflow_agent', index: 1, label: 'alpha', phaseIndex: 1, phaseTitle: 'A',
          agentId: 'a63a07cc4f649a422', model: 'k3-256k[1m]', state: 'start',
          startedAt: 1791001436312, queuedAt: 1791001436310, attempt: 1,
          promptPreview: 'Return the single word ALPHA.', lastProgressAt: 1791001436325,
        },
        {
          type: 'workflow_agent', index: 2, label: 'beta', phaseIndex: 1, phaseTitle: 'A',
          agentId: 'ac35869aaaf54afc5', model: 'k3-256k[1m]', state: 'start',
          startedAt: 1791001436325, queuedAt: 1791001436310, attempt: 1,
          promptPreview: 'Return the single word BETA.', lastProgressAt: 1791001441350,
        },
      ],
    }));

    const latest = upserts(events).filter((e) => e.toolCallId === 'wf-4').at(-1);
    const wf = latest?.content?.workflow;
    // phase 分组来自内嵌 workflow_phase 条目（顶层帧从未出现）
    expect(wf?.phases.map((p) => p.title)).toEqual(['A', 'B']);
    // 两个 agent 归入 phase A
    expect(wf?.phases[0]?.agents.map((a) => a.label)).toEqual(['alpha', 'beta']);
    expect(wf?.agentsTotal).toBe(2);
    // 字段保真：model / promptPreview / startedAt / attempt 逐字段到位
    const a0 = wf?.phases[0]?.agents[0];
    expect(a0?.model).toBe('k3-256k[1m]');
    expect(a0?.promptPreview).toBe('Return the single word ALPHA.');
    expect(a0?.startedAt).toBe(1791001436312);
    expect(a0?.attempt).toBe(1);
    // state 保真（2.1.287 在途词汇 = 'start'）：必须归一为 'running' 而非 'queued'
    // —— 否则双端 BrandSpinner 与实时计时恒不显示（`mapWorkflowAgentState` 补 'start' 前此处为假绿）。
    expect(a0?.state).toBe('running');
    expect(wf?.phases[0]?.agents[1]?.state).toBe('running');
    await adapter.dispose();
  });

  it('★ 取消终态：task_notification(cancelled) 必须同帧落定在途成员（否则成员行永久转圈）', async () => {
    // 能红点（2026-10-21 用户实拍）：旧实现只写 `view.status = 'canceled'`，取消时
    // 在途成员不会再有 `workflow_agent` 终态帧 → 卡头「已取消」而 `audit:core-failure`
    // 成员行一直转圈（双端同构），会话重开也不自愈（成员结局只写在视图里）。
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-cancel',
          name: 'Workflow',
          input: { script: "export const meta = { name: 'p5-quality-gate-implementation' }" },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-cancel',
      tool_use_id: 'wf-cancel',
      task_type: 'local_workflow',
      workflow_name: 'p5-quality-gate-implementation',
    }));
    as.handleLine(line({
      type: 'workflow_agent',
      index: 0, label: 'probe:audit', phaseIndex: 0, phaseTitle: 'Probe', agentId: 'a-done', state: 'done',
    }));
    as.handleLine(line({
      type: 'workflow_agent',
      index: 1, label: 'audit:core-failure', phaseIndex: 1, phaseTitle: 'Audit', agentId: 'a-running',
      state: 'start', model: 'k3-256k', lastToolSummary: 'ls -la scripts/arch-budget-guard.mjs',
    }));

    as.handleLine(line({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'wf-task-cancel',
      tool_use_id: 'wf-cancel',
      status: 'cancelled',
      summary: '已取消',
    }));

    const close = upserts(events).filter((e) => e.toolCallId === 'wf-cancel').at(-1);
    expect(close?.status).toBe('canceled');
    const wf = close?.content?.workflow;
    expect(wf?.status).toBe('canceled');
    expect(wf?.phases[1]?.agents[0]?.state, '取消后不得残留 running 成员').toBe('cancelled');
    expect(wf?.phases[0]?.agents[0]?.state, '已完成成员不得被 run 终态抹平').toBe('done');
    expect(wf?.agentsDone).toBe(2);
    await adapter.dispose();
  });

  it('★ 完成终态：task_notification(completed) 时仍 running 的成员落 done（帧丢失不猜 failed）', async () => {
    // 能红点：只改 run 状态 → 成员停在 running；一律猜 failed → 已完成成员被标红叉。
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'wf-done', name: 'Workflow', input: { script: 'x' } }] },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-done',
      tool_use_id: 'wf-done',
      task_type: 'local_workflow',
      workflow_name: 'wf-done',
    }));
    as.handleLine(line({
      type: 'workflow_agent',
      index: 0, label: 'final', phaseIndex: 0, phaseTitle: 'Final', agentId: 'a-lost-end', state: 'start',
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'wf-task-done',
      tool_use_id: 'wf-done',
      status: 'completed',
      summary: '完成',
    }));

    const close = upserts(events).filter((e) => e.toolCallId === 'wf-done').at(-1);
    expect(close?.status).toBe('completed');
    expect(close?.content?.workflow?.phases[0]?.agents[0]?.state).toBe('done');
    expect(close?.content?.workflow?.agentsDone).toBe(1);
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- 后台任务挂起账本

/**
 * 后台任务挂起账本（background.status / turn.ended.backgroundPending 契约）单测。
 * 精确链路：tool_use 嗅探 run_in_background===true 记 started（Bash/Agent，包源
 * sdk-tools.d.ts 核实入参）；task_notification 终态记 terminated（bgAlive−1 护 0、
 * pendingCont+1）；注入回合（空闲 init 独立回合 / 挂起回合内 init 合并播报）消费
 * pending。回归锚点 —— ① 嗅探去重与标题；② 收卡→pending；③ 注入回合消费后
 * turn.ended 不背挂起（drain 点）；④ error 提前收尾→迟到注入回合收账；⑤ pending
 * 30s 超时兜底（与 15s 兜底收回合定时器并存）；⑥ 拒绝/派发失败回滚 started 防泄漏；
 * ⑦ （重）spawn 归零 reset 自愈；⑧ 注入回合认领末个 pending 后必须补发归零
 * 快照（不发则渲染层「后台运行中」永久滞留）；⑨ 用户中止收尾账本就地归零。
 */
const bgStatus = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

describe('ClaudeAdapter 后台任务挂起账本', () => {
  // 2.1.259 真机实测：CLI 的 v2 task 系统给**任何跑得够久的工具调用**都发
  // task_started/task_notification —— 前台 Bash 跑满数秒即发
  // `{task_type:'local_bash', is_backgrounded:false}`，每次前台 Agent 派发必发
  // `{task_type:'local_agent', is_backgrounded:false}`。这些**不是**后台任务：
  // 旧实现无条件入账，实测一条会话产出 144 条假「后台任务已完成」公告 + 171 次
  // pendingCont 兜底超时（完成语义被推迟）。以下三例锁死新口径。
  it('前台慢命令（is_backgrounded:false）的 task_notification 不动账本、不广播 terminated', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-fg', name: 'Bash', input: { command: 'node -e "setTimeout(()=>{},6000)"' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-fg', tool_use_id: 'bash-fg', task_type: 'local_bash', is_backgrounded: false }));
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-fg', tool_use_id: 'bash-fg', status: 'completed' }));
    expect(bgStatus(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('前台 Agent（is_backgrounded:false）：账本零事件，但卡片照旧按通知收口', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-fg', name: 'Agent', input: { description: '复核', prompt: '看' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-a', tool_use_id: 'agent-fg', task_type: 'local_agent', is_backgrounded: false }));
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-a', tool_use_id: 'agent-fg', status: 'completed', summary: '报告' }));
    expect(bgStatus(events)).toHaveLength(0);
    const close = upserts(events).filter((e) => e.toolCallId === 'agent-fg' && e.status === 'completed');
    expect(close).toHaveLength(1);
    await adapter.dispose();
  });

  it('显式异步回执（无 task_started / 无 run_in_background 入参）也入账：通知照常记 terminated', async () => {
    // 兼容路径：CLI 未发 task_started、入参也没带 run_in_background，但回执文本明确
    // 是「Async agent launched successfully」= 后台派发确证 —— 不登记就会让随后的
    // 终态通知被门控挡在账本外（pending / 完成语义退化）。
    const first = makeAdapter();
    first.as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-ack', name: 'Agent', input: { description: '隐式异步', prompt: '看' } }] } }));
    first.as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-ack', content: 'Async agent launched successfully. Task ID: t-ack' }] } }));
    first.as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-ack', tool_use_id: 'agent-ack', status: 'completed', summary: '报告' }));
    expect(bgStatus(first.events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
    await first.adapter.dispose();

    // 同一路径的另一种时序：task_started 到了但引擎自陈 is_backgrounded:false
    //（回执仍明确异步）—— 结论不变。
    const second = makeAdapter();
    second.as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-ack2', name: 'Agent', input: { description: '隐式异步', prompt: '看' } }] } }));
    second.as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-ack2', tool_use_id: 'agent-ack2', task_type: 'local_agent', is_backgrounded: false }));
    second.as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-ack2', content: 'Async agent launched successfully. Task ID: t-ack2' }] } }));
    second.as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-ack2', tool_use_id: 'agent-ack2', status: 'completed', summary: '报告' }));
    expect(bgStatus(second.events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
    await second.adapter.dispose();
  });

  it('引擎自陈 is_backgrounded:true（tool 入参无 run_in_background）仍照常入账', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-bg2', name: 'Agent', input: { description: '隐式后台', prompt: '看' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-b2', tool_use_id: 'agent-bg2', task_type: 'local_agent', is_backgrounded: true }));
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-b2', tool_use_id: 'agent-bg2', status: 'completed', summary: '报告' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
    await adapter.dispose();
  });

  it('★ 子代理内部后台命令的 task_started 不得在主会话建占位卡/入账（僵尸后台卡回归）', async () => {
    // 2026-10-20 真机事故：workflow 子代理用 run_in_background 跑 git clone，
    // task_started 被转发到父流 → 旧实现建了一张只有 call ID 的 {background:true}
    // pending 卡；终态 task_notification 只投递给子代理，父会话永远等不到 →
    // 移动端 BackgroundRail 从消息流派生，永久显示「后台任务 (2)」。
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    events.length = 0;
    // 子代理转发的 tool_use：只进子代理转录，不进主时间线；其 id 会被 subagentToolUseIds 登记。
    const forwarded = (id: string) => line({
      type: 'assistant',
      parent_tool_use_id: 'agent-1',
      message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'git clone --depth 1 …', description: 'Sparse clone beaker', run_in_background: true } }] },
    });
    as.handleLine(forwarded('sub-bash-2'));
    // 形态一：只发带 parent_task_id 的 task_started（**不先发** forwarded tool_use），
    // 单独验证 parent_task_id 半支；否则两个判据冗余、删掉任一半支测试仍绿。
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 'sub-task-1', tool_use_id: 'sub-bash-1', task_type: 'local_bash', is_backgrounded: true, parent_task_id: 'agent-task-1' }));
    // 形态二：workflow 内部 agent 发起的任务不带 parent_task_id —— 由 subagentToolUseIds 兜底识别。
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 'sub-task-2', tool_use_id: 'sub-bash-2', task_type: 'local_bash', is_backgrounded: true }));
    // 父会话不得为子代理内部工具发任何卡（尤其不得发占位背景卡）。
    expect(upserts(events).some((e) => e.toolCallId === 'sub-bash-1' || e.toolCallId === 'sub-bash-2')).toBe(false);
    // 不得动共享后台账本（没有 started 快照）。
    expect(bgStatus(events)).toHaveLength(0);
    // 不进回合挂起（result 到达后立即收尾，而非被 sub-bash 挂住）。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await turn.promise;
    expect(turnEnded(events)).toHaveLength(1);
    // 迟到终态同样不得凭空造卡/报喜。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 'sub-task-1', tool_use_id: 'sub-bash-1', status: 'completed', summary: 'done' }));
    expect(upserts(events).some((e) => e.toolCallId === 'sub-bash-1')).toBe(false);
    expect(bgStatus(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('子代理内部的 workflow task_started 同样不得在主会话开 workflow 卡', async () => {
    // 同源闸门：workflow 分支在主会话里同样只认领主线程发起的 Workflow 工具。
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      parent_tool_use_id: 'agent-1',
      message: { content: [{ type: 'tool_use', id: 'sub-wf-1', name: 'Workflow', input: { script: 'export const meta = { name: "nested" }' } }] },
    }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 'sub-wf-task-1', tool_use_id: 'sub-wf-1', task_type: 'local_workflow', workflow_name: 'nested' }));
    expect(upserts(events).some((e) => e.toolCallId === 'sub-wf-1')).toBe(false);
    expect(bgStatus(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('对照：主线程自动后台化的 local_bash 仍建背景卡并入账', async () => {
    // 防过度收窄：主线程工具（不会进 subagentToolUseIds）的 task_started 必须照旧。
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    await h.startTurn();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'main-bash-1', name: 'Bash', input: { command: 'npm run dev' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 'main-task-1', tool_use_id: 'main-bash-1', task_type: 'local_bash', is_backgrounded: true }));
    const frames = upserts(events).filter((e) => e.toolCallId === 'main-bash-1');
    expect(frames.some((e) => e.content?.background === true)).toBe(true);
    // 已进 asyncTaskIds 与 bgTaskToolUses：result 会挂起回合，且 task_notification 触发 terminated 账本增量。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(turnEnded(events)).toHaveLength(0);
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 'main-task-1', tool_use_id: 'main-bash-1', status: 'completed', summary: 'stopped' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
    await adapter.dispose();
  });

  it('自动后台化占位卡用 task_started.description 作可读标题（无主线程工具卡时）', async () => {
    // 用户可见名不能是 call_00_…：无工具卡时旧实现由 messageFold 回落到 toolCallId。
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-desc', tool_use_id: 'bash-desc', task_type: 'local_bash', is_backgrounded: true, description: 'Sparse clone beaker' }));
    const mark = upserts(events).find((e) => e.toolCallId === 'bash-desc' && e.content?.background === true);
    expect(mark?.title).toBe('Sparse clone beaker');
    await adapter.dispose();
  });

  it('主线程已有工具卡时，占位帧不覆盖卡面命令标题', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-title', name: 'Bash', input: { command: 'npm run dev', description: '启动开发服务器' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-title', tool_use_id: 'bash-title', task_type: 'local_bash', is_backgrounded: true, description: '启动开发服务器' }));
    const frames = upserts(events).filter((e) => e.toolCallId === 'bash-title');
    // 断言「有效标题」而非「末帧没有 title 键」：实现若带相同标题的帧也应等价通过。
    const effective = frames.at(-1)?.title ?? frames[0]?.title;
    expect(effective).toBe('npm run dev');
    await adapter.dispose();
  });

  it('占位卡标题单行化并截 60 字（防多行/超长 description 破坏卡面）', async () => {
    const { adapter, as, events } = makeAdapter();
    const raw = 'Sparse clone beaker\nwith a very long description that exceeds sixty characters for sure';
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-long', tool_use_id: 'bash-long', task_type: 'local_bash', is_backgrounded: true, description: raw }));
    const mark = upserts(events).find((e) => e.toolCallId === 'bash-long' && e.content?.background === true);
    const title = mark?.title ?? '';
    expect(title).not.toContain('\n');
    expect(title.startsWith('Sparse clone beaker ')).toBe(true);
    expect(title.length).toBeLessThanOrEqual(61);
    await adapter.dispose();
  });

  it('后台派发立即失败回滚时登记一并清掉：迟到通知不再重复入账', async () => {
    // 回滚路径（is_error 的 tool_result）要同时回收 bgTaskToolUses 里的登记 ——
    // 否则这条 id 会在账本里滞留，后续（不该来的）终态通知照旧入账，凭空多出
    // 一条「后台任务已完成」。
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-bg', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-bg', content: 'permission denied', is_error: true }] } }));
    // 回滚发 reset 而非 terminated：任务根本没起跑，terminated 会在渲染层播报
    // 「后台任务已完成」（假报喜）。
    expect(bgStatus(events).map((e) => e.change)).toEqual(['started', 'reset']);
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-bg', tool_use_id: 'bash-bg', status: 'failed' }));
    expect(bgStatus(events).map((e) => e.change)).toEqual(['started', 'reset']);
    await adapter.dispose();
  });

  it('tool_use 嗅探：Bash/Agent 的 run_in_background===true 记 started（去重 + 标题）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索', prompt: '看', run_in_background: true } }] } }));
    // 同一 tool_use 重复到达不重计；无后台参数的前台调用不计。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-2', name: 'Bash', input: { command: 'ls' } }] } }));
    const bg = bgStatus(events);
    expect(bg).toHaveLength(2);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0, title: 'npm test' });
    expect(bg[1]).toMatchObject({ change: 'started', alive: 2, pending: 0, title: '探索' });
    await adapter.dispose();
  });

  it('挂起链路：收卡记 terminated(pending+1)，挂起回合内 init 消费，末次 result 收尾不背挂起', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully. Task ID: t-1' }] } }));
    // 主 result 到达但 Agent 仍在跑 → 挂起不判终。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(turnEnded(events)).toHaveLength(0);
    // 收卡 = terminated：alive 1→0，pending 0→1（快照带嗅探时的标题）。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '报告' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1, title: '探索' });
    // 挂起回合内的 init = 注入接续回合开始（合并播报）：消费 pending，不另起回合。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
    // 末个 pending 被认领 = 账本清零：必须补发归零快照（否则渲染层「后台运行中」滞留）。
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    // 末次 result 收尾：backgroundPending=false —— 完成语义不再延迟。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    await turn.promise;
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('error 提前收尾带挂起快照；迟到注入回合消费 pending 后以 background/task 收尾', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    // 回合 error 收尾（不挂起）：bgAlive=1 → turn.ended 背 backgroundPending。
    as.handleLine(line({ type: 'result', subtype: 'error', is_error: true, usage: {} }));
    await turn.promise;
    const e1 = turnEnded(events);
    expect(e1).toHaveLength(1);
    expect(e1[0]!.stopReason).toBe('error');
    expect(e1[0]!.backgroundPending).toBe(true);
    // 迟到收卡 = terminated：pending 1。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '报告' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
    // 空闲 init = 注入回合开始：消费 pending（护 0）+ 补发归零快照。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    const e2 = turnEnded(events);
    expect(e2).toHaveLength(2);
    expect(e2[1]!.stopReason).toBe('background');
    expect(e2[1]!.backgroundKind).toBe('task');
    expect(e2[1]!.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('注入回合无 pending 可领时清零 bgAlive 收账（漏计/残账自愈）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    // 嗅探到后台 Bash 启动，但 task_started/通知丢失（假设）：bgAlive 残 1。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await turn.promise;
    expect(turnEnded(events)[0]!.backgroundPending).toBe(true);
    // 空闲 init = 注入回合：无 pending → 清零收账 + 广播 terminated(0,0)。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 0 });
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(turnEnded(events)[1]!.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('pending 30s 无人认领：超时清零并广播 timeout 快照（与 15s 兜底收回合并存）', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
      // 派发回执（真协议里异步 Agent 的 tool_result 恒为立即返回的这句）：本用例
      // 只关心「收卡 → 兜底」时序，但 tool_use 一旦入在途账就必须有配对出账，
      // 否则兜底守卫会永久让位（见 ClaudeAdapter 的 toolCallSeen 生命周期契约）。
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully.' }] } }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      // 收卡 → pending 1（同时 arm 15s 兜底收回合）。
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '报告' }));
      expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
      // 注入回合始终不来：15s 兜底强制收尾，turn.ended 仍背 backgroundPending。
      vi.advanceTimersByTime(16_000);
      await turn.promise;
      const ended = turnEnded(events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.backgroundPending).toBe(true);
      // 累计 30s+：pending 超时清零 + 广播 timeout（两定时器互不冲突）。
      vi.advanceTimersByTime(15_000);
      expect(bgStatus(events).at(-1)).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('嗅探后被拒/派发失败（is_error tool_result）：回滚 started，bgAlive 不泄漏', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    events.length = 0;
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    expect(bgStatus(events)).toHaveLength(1);
    // 用户拒绝 → is_error 即时回执（后台任务从未起跑）：回滚启动计数。
    // 快照 change=reset（计数自愈语义），不发 terminated —— 否则渲染层会播报
    // 「后台任务已完成」，而这条命令压根没跑起来。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: 'User rejected', is_error: true }] } }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await turn.promise;
    expect(turnEnded(events)[0]!.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('（重）spawn 归零：进程退出/重起时清账并广播 reset', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events, session } = h;
    await session.start();
    events.length = 0;
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    expect(bgStatus(events)).toHaveLength(1);
    session.process()!.emitExit(1, null);
    const bg = bgStatus(events);
    expect(bg).toHaveLength(2);
    expect(bg[1]).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    await adapter.dispose();
  });

  it('用户中止收尾：interrupted 账本就地归零，turn.ended 不背挂起', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-7', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-7', tool_use_id: 'agent-7' }));
    // Agent 在跑 → result 挂起不判终。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(turnEnded(events)).toHaveLength(0);
    // 用户中止：CLI 回 error_during_execution → interrupted 收尾。被打断回合里的
    // 后台任务陪葬（永无 task_notification）→ 账本就地归零，reset 快照先于
    // turn.ended，徽章与主进程镜像同步熄灭。
    as.handleLine(line({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} }));
    await turn.promise;
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.stopReason).toBe('interrupted');
    expect(ended[0]!.backgroundPending).toBe(false);
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    await adapter.dispose();
  });

  it('stopKillTimer 撤掉后台 drain fallback，防旧 exit 错收下一回合', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events, session } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-bg', name: 'Agent', input: { description: 'background', run_in_background: true } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-bg', tool_use_id: 'agent-bg', task_type: 'local_agent' }));
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-bg', content: 'Async agent launched successfully.' }] } }));
      // 主 result 到达，后台 Agent 尚存 → held；通知到达后会安排 15s drain fallback。
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-bg', tool_use_id: 'agent-bg', status: 'completed', summary: 'done' }));
      await adapter.cancel();
      vi.advanceTimersByTime(5_100);
      // 5 秒升级时撤掉了 15 秒 drain fallback；接下来应维持原回合直到旧 child exit。
      vi.advanceTimersByTime(20_000);
      expect(turnEnded(events)).toHaveLength(0);
      expect(turn.isActive()).toBe(true);
      session.process()!.emitExit(1, null);
      await turn.promise;
      expect(turnEnded(events)).toHaveLength(1);
      expect(turnEnded(events)[0]!.stopReason).toBe('interrupted');
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it('watchdog 已派杀后忽略迟到 result，直到 child exit 才收尾', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness({ turnTimeoutMin: 0.01 });
      const { adapter, as, events, session } = h;
      const turn = await h.startTurn();
      // 推进越过 0.01min + 15s kill grace → onTurnWatchdogFire 升级 watchdogKilling 并派杀。
      vi.advanceTimersByTime(16_000);
      expect(events.some((e) => e.type === 'error' && e.code === 'watchdog-kill-escalated')).toBe(true);
      // watchdog 已派杀后：迟到 result 必须被忽略。
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      expect(turnEnded(events)).toHaveLength(0);
      await Promise.resolve();
      expect(turn.isActive()).toBe(true);
      // 看门狗 kill 的 exit 分支才以 error 兑现回合收尾。
      session.process()!.emitExit(1, null);
      await turn.promise;
      expect(turnEnded(events)).toHaveLength(1);
      expect(turnEnded(events)[0]!.stopReason).toBe('error');
      expect(turn.isActive()).toBe(false);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it('stopKilling 与 watchdogKilling 交叠：用户停止优先收尾，双标记不跨代残留', async () => {
    // 审核补锚点：停止宽限与看门狗火灾可能抢跑（两者都杀同一进程树）。exit 到达时
    // 两个标记同时在场 —— 语义必须按「用户停止优先」，且两标记都要消费，否则残留
    // 到下一代会让真实意外退出被静默改判（吞掉崩溃错误）。
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness({ turnTimeoutMin: 0.01 });
      const { adapter, as, events, session } = h;
      const t1 = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-bg', name: 'Bash', input: { command: 'poll login', run_in_background: true } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-bg', tool_use_id: 'bash-bg', task_type: 'local_bash' }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      // 看门狗率先升级：watchdogKilling = true。
      vi.advanceTimersByTime(16_000);
      expect(events.some((e) => e.type === 'error' && e.code === 'watchdog-kill-escalated')).toBe(true);
      // 用户紧接着点停止并在宽限后升级：stopKilling = true 与 watchdogKilling 交叠在场。
      await adapter.cancel();
      vi.advanceTimersByTime(5_100);
      session.process()!.emitExit(1, null);
      await t1.promise;
      const ended = turnEnded(events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.stopReason).toBe('interrupted');
      // 下一代真实意外退出必须回到通用错误路径（防残留标记静默改判）：
      // 重开一回合 → 进程崩溃 → 必须出「意外退出」错误，而非静默 interrupted。
      const t2 = await h.startTurn('next');
      session.process()!.emitExit(9, null);
      await t2.promise;
      const errMsgs = events
        .filter((e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error')
        .map((e) => String(e.message ?? ''));
      expect(errMsgs.some((m) => m.includes('意外退出'))).toBe(true);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 挂起态用户停止：引擎对 interrupt 零响应 → 短宽限杀树、按 interrupted 收尾', async () => {
    // 2026-09-28 实测回归（会话 sess-sample-1）：后台 bash 轮询任务挂起后连续两次点停止，
    // CLI 对 interrupt 零帧零收尾（transcript 不再更新），UI 只能干等 30 分钟看门狗。
    // 本锚点锁死修复：宽限内没有收尾就杀进程树，exit 按 interrupted 收尾（不报错误）。
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events, written, session } = h;
      const turn = await h.startTurn();
      // 挂起链路：后台 bash 在跑 + 主 result 已到 → turnHeld（迟迟不出 turn.ended）。
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-bg', name: 'Bash', input: { command: 'poll login', run_in_background: true } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-bg', tool_use_id: 'bash-bg', task_type: 'local_bash' }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      expect(turnEnded(events)).toHaveLength(0);
      const child = session.process()!;
      vi.mocked(killEngineTree).mockClear();
      await adapter.cancel();
      expect(written.some((w) => (w.request as Json | undefined)?.subtype === 'interrupt')).toBe(true);
      // 宽限内引擎零响应：不收尾、不杀。
      vi.advanceTimersByTime(4_000);
      expect(turnEnded(events)).toHaveLength(0);
      expect(vi.mocked(killEngineTree)).not.toHaveBeenCalled();
      // 宽限到点：真正派单杀掉这棵进程树（后台任务一并陪葬）—— 本断言防止
      // 「只置标记不杀」的假修复：删掉实现里的 killEngineTree 调用必须转红。
      vi.advanceTimersByTime(1_100);
      expect(vi.mocked(killEngineTree)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(killEngineTree)).toHaveBeenCalledWith(child);
      // 进程退出（真机由 exit 事件驱动）→ interrupted 收尾 + 账本归零 + 不弹错误。
      child.emitExit(1, null);
      await turn.promise;
      const ended = turnEnded(events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.stopReason).toBe('interrupted');
      expect(ended[0]!.backgroundPending).toBe(false);
      expect(bgStatus(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(turn.isActive()).toBe(false);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('杀树派单到 exit 间忽略旧代协议帧，避免 drain 提前放行新 prompt', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events, session } = h;
      const turn = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-bg', name: 'Bash', input: { command: 'poll login', run_in_background: true } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-bg', tool_use_id: 'bash-bg', task_type: 'local_bash' }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      await adapter.cancel();
      vi.advanceTimersByTime(5_100);
      // taskkill 是异步派单：exit 前模拟旧进程排队输出的后台终态 / 注入帧。
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-bg', tool_use_id: 'bash-bg', status: 'completed' }));
      as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-old' }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
      expect(turnEnded(events)).toHaveLength(0);
      expect(turn.isActive()).toBe(true);
      // child exit 才是唯一权威收尾点。
      session.process()!.emitExit(1, null);
      await turn.promise;
      expect(turnEnded(events)).toHaveLength(1);
      expect(turnEnded(events)[0]!.stopReason).toBe('interrupted');
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it('挂起态用户停止：宽限内引擎正常收尾 → 撤杀，不杀进程树', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, events, session } = h;
      const t1 = await h.startTurn();
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-bg', name: 'Bash', input: { command: 'poll login', run_in_background: true } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-bg', tool_use_id: 'bash-bg', task_type: 'local_bash' }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      const child = session.process()!;
      await adapter.cancel();
      // 宽限内后台任务恰好完成：通知 → 挂起回合内 init（合并播报）→ result 收尾。
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-bg', tool_use_id: 'bash-bg', status: 'completed' }));
      as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
      await t1.promise;
      expect(turnEnded(events)).toHaveLength(1);
      // finishTurn 已撤掉杀树计时：越过宽限窗也不杀、不误伤活进程，后续 prompt 复用同一子进程。
      vi.mocked(killEngineTree).mockClear();
      vi.advanceTimersByTime(10_000);
      expect(vi.mocked(killEngineTree)).not.toHaveBeenCalled();
      const t2 = await h.startTurn('follow up');
      expect(session.process()).toBe(child);
      expect(session.spawnCalls).toHaveLength(1);
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await t2.promise;
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('非挂起态用户停止：不 arm 杀树宽限（普通 interrupt 路径零变化）', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      const { adapter, as, written } = h;
      const turn = await h.startTurn();
      vi.mocked(killEngineTree).mockClear();
      await adapter.cancel();
      expect(written.some((w) => (w.request as Json | undefined)?.subtype === 'interrupt')).toBe(true);
      vi.advanceTimersByTime(60_000);
      expect(vi.mocked(killEngineTree)).not.toHaveBeenCalled();
      as.handleLine(line({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} }));
      await turn.promise;
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ClaudeAdapter — goal 生命周期单测
// 经 `createFakeClaudeSession` 捕获 stdin 写出并注入 stdout 事件流（零私有旁路）。
// ─────────────────────────────────────────────────────────────────────────────

async function makeGoalAdapter(): Promise<FakeTurnHarness> {
  const h = makeTurnHarness({
    onStdinMessage: (msg, proc) => {
      const content = (msg.message as { content?: Array<{ text?: string }> } | undefined)?.content;
      const text = content?.[0]?.text ?? '';
      if (text === '/goal clear') {
        proc.pushStdoutJson({ type: 'result', subtype: 'success', is_error: false, usage: {} });
      }
    },
  });
  await h.session.start();
  return h;
}

/** 完整驱动 setGoal 流程：让 setGoal 过 waitEngineQuiesce（microtick yield）、
 *  发 init 认领首回合、发 result 收尾注入回合 → setGoal resolve。 */
async function driveGoalSetup(h: FakeTurnHarness, objective: string): Promise<void> {
  const p = h.adapter.setGoal!(objective);
  // yield：setGoal 内 await waitEngineQuiesce() 需要一个 microtick 才过去设 goalCommandPending
  await Promise.resolve();
  h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
  await p;
  // 收尾 init 开的注入回合，否则后续 controlGoal clear 的 waitEngineQuiesce 会因 injectedTurnActive 挂起
  h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
}

const goalUpdates = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'goal.update' }> => e.type === 'goal.update');
const notices = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'system.notice' }> => e.type === 'system.notice');

describe('ClaudeAdapter goal 生命周期', () => {
  it('setGoal → goal.update active，controlGoal clear → goal.update null', async () => {
    const h = await makeGoalAdapter();
    await driveGoalSetup(h, '完成所有测试');
    const upds = goalUpdates(h.events);
    expect(upds.length).toBeGreaterThanOrEqual(1);
    expect(upds.at(-1)!.goal?.status).toBe('active');
    expect(upds.at(-1)!.goal?.objective).toBe('完成所有测试');
    await h.adapter.controlGoal!('clear');
    expect(goalUpdates(h.events).at(-1)!.goal).toBeNull();
    await h.adapter.dispose();
  });

  it('controlGoal pause → status=paused，resume → status=active', async () => {
    const h = await makeGoalAdapter();
    await driveGoalSetup(h, '重构模块');
    await h.adapter.controlGoal!('pause');
    expect(goalUpdates(h.events).at(-1)!.goal?.status).toBe('paused');
    await h.adapter.controlGoal!('resume');
    expect(goalUpdates(h.events).at(-1)!.goal?.status).toBe('active');
    await h.adapter.dispose();
  });

  it('pause 标记 + 续跑 init → interrupt 发出，多次续跑计数推进直到第 3 次升级 clear', async () => {
    const h = await makeGoalAdapter();
    await driveGoalSetup(h, '目标X');
    await h.adapter.controlGoal!('pause');
    const interruptCount = () =>
      h.written.filter((w) => w.type === 'control_request' && (w.request as Json | undefined)?.subtype === 'interrupt').length;
    // 第 1 次续跑 init → 发第 1 个 interrupt（暂不升级 clear）。
    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
    expect(interruptCount()).toBe(1);
    expect(goalUpdates(h.events).at(-1)!.goal?.status).toBe('paused');
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    // 第 2 次续跑 init → 发第 2 个 interrupt（仍不升级）。
    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
    expect(interruptCount()).toBe(2);
    expect(goalUpdates(h.events).at(-1)!.goal?.status).toBe('paused');
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await h.adapter.dispose();
  });

  it('连续 3 次 interrupt 升级 clear + 系统公告 + 延迟落笔 /goal clear', async () => {
    const h = await makeGoalAdapter();
    await driveGoalSetup(h, '目标Y');
    await h.adapter.controlGoal!('pause');
    for (let i = 0; i < 2; i++) {
      h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    }
    const clearBefore = h.rawWrites.filter((s) => s.includes('/goal clear')).length;
    // 第 3 次续跑 init → 先发 interrupt，并置 null + 系统公告 + 延迟落笔标记。
    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
    expect(h.written.filter((w) => (w.request as Json | undefined)?.subtype === 'interrupt')).toHaveLength(3);
    expect(goalUpdates(h.events).at(-1)!.goal).toBeNull();
    expect(notices(h.events).some((n) => /暂停无法生效/.test(n.text) || /Pause could not take effect/.test(n.text))).toBe(true);
    // 本轮注入回合 finishTurn 兑现延迟落笔 → 向 CLI 写出 /goal clear。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(h.rawWrites.filter((s) => s.includes('/goal clear')).length).toBe(clearBefore + 1);
    await h.adapter.dispose();
  });

  it('goal token 累计：handleResult 里 goal active 时叠加 inputTokens+outputTokens', async () => {
    vi.useFakeTimers();
    try {
      const h = await makeGoalAdapter();
      await driveGoalSetup(h, '目标Z');
      const turn = await h.startTurn();
      h.as.handleLine(line({
        type: 'result',
        subtype: 'success',
        is_error: false,
        usage: { input_tokens: 100, output_tokens: 50 },
      }));
      await turn.promise;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(goalUpdates(h.events).at(-1)?.goal?.tokensUsed).toBe(150);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('干净回合收尾后 goal active → 武装完成推断定时器；续跑 init 清除；30s 静默 → 推断 complete', async () => {
    vi.useFakeTimers();
    try {
      const h = await makeGoalAdapter();
      await driveGoalSetup(h, '目标W');
      const turn = await h.startTurn();
      // 正常回合干净收尾（goal active）→ 同样武装完成推断定时器
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await turn.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(goalUpdates(h.events).at(-1)?.goal?.status).toBe('active');
      // 续跑 init 到达 → 定时器清除（引擎还在跑，尚未完成），注入回合开始
      h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
      // 再过 20s（累计已 35s，距 init 仅 20s）→ 若旧定时器未被 init 清除，此刻已被误判 complete。
      await vi.advanceTimersByTimeAsync(20_000);
      expect(goalUpdates(h.events).at(-1)?.goal?.status).toBe('active');
      // 注入回合 result 收尾 → 定时器重新武装 → 推进 30s → 完成推断触发
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(goalUpdates(h.events).at(-1)?.goal?.status).toBe('complete');
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop-hook-error 后 30s 无续跑 → 推断 blocked（不误判 complete）+ 中途公告', async () => {
    vi.useFakeTimers();
    try {
      const h = await makeGoalAdapter();
      await driveGoalSetup(h, '目标K');
      const turn = await h.startTurn();
      // hook 报错（goal active）→ 机制性故障记账 + 节流公告
      h.as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error', text: 'Stop hook error occurred' }));
      // 干净回合收尾 → 看门狗照常武装（续跑仍可能来）
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await turn.promise;
      // 30s 静默：无续跑是评估挂了而非判完成 → blocked，绝不 complete
      await vi.advanceTimersByTimeAsync(30_000);
      expect(goalUpdates(h.events).at(-1)?.goal?.status).toBe('blocked');
      expect(notices(h.events).some((n) => /停在中途|stalled mid-way/.test(n.text))).toBe(true);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hook 报错后续跑 init 仍到达 → 复位故障记账，之后 30s 静默正常推断 complete', async () => {
    vi.useFakeTimers();
    try {
      const h = await makeGoalAdapter();
      await driveGoalSetup(h, '目标R');
      const turn = await h.startTurn();
      h.as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error' }));
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await turn.promise;
      // 续跑真的发生 = 机制仍在工作 → 故障记账复位、看门狗清除
      h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
      // 后续回合干净收尾后再静默 → 正常 complete（不被旧故障记账污染）
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(goalUpdates(h.events).at(-1)?.goal?.status).toBe('complete');
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('setGoal 首回合可见化：stdin 发 /goal 文本，init 认领 → turn.started + running', async () => {
    const h = await makeGoalAdapter();
    const p = h.adapter.setGoal!('问候用户');
    await Promise.resolve(); // yield 让 setGoal 过 waitEngineQuiesce 设好 goalCommandPending
    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
    await p;
    expect(h.rawWrites.some((w) => w.includes('/goal 问候用户'))).toBe(true);
    expect(h.events.some((e) => e.type === 'turn.started')).toBe(true);
    expect(h.events.some((e) => e.type === 'session.status' && e.status === 'running')).toBe(true);
    await h.adapter.dispose();
  });

  it('setGoal 8s 无 init 认领 → goal 降级 blocked + 失败公告', async () => {
    vi.useFakeTimers();
    try {
      const h = await makeGoalAdapter();
      const p = h.adapter.setGoal!('目标T');
      await vi.advanceTimersByTimeAsync(8_000);
      await p;
      expect(goalUpdates(h.events).at(-1)!.goal?.status).toBe('blocked');
      expect(notices(h.events).some((n) => /设置目标失败|Failed to set goal/.test(n.text))).toBe(true);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('controlGoal clear 向 CLI 发 /goal clear（实锤语法，非无参查询）', async () => {
    const h = await makeGoalAdapter();
    await driveGoalSetup(h, '目标C');
    await h.adapter.controlGoal!('clear');
    expect(h.rawWrites.some((w) => w.includes('/goal clear'))).toBe(true);
    await h.adapter.dispose();
  });

  it('goal 活跃期 stop-hook-error → 系统公告一次（节流，第二次不再公告）', async () => {
    const h = await makeGoalAdapter();
    await driveGoalSetup(h, '目标H');
    const before = notices(h.events).length;
    h.as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error', text: 'Stop hook error occurred' }));
    h.as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error', text: 'Stop hook error occurred' }));
    expect(notices(h.events).length).toBe(before + 1);
    expect(notices(h.events).at(-1)!.text).toMatch(/Stop hook/);
    await h.adapter.dispose();
  });

  it('并发 setGoal 串行：第二个在首回合收尾前不得写 stdin，并先 clear 旧 goal', async () => {
    const h = await makeGoalAdapter();
    const p1 = h.adapter.setGoal!('并发A');
    const p2 = h.adapter.setGoal!('并发B');
    // 两个调用都越过 waitEngineQuiesce 的首次检查：互斥位必须保证只有 A 动笔。
    await Promise.resolve();
    await Promise.resolve();
    const goalWrites = () => h.rawWrites.filter((w) => w.includes('/goal ')).map((w) => JSON.parse(w).message.content[0].text as string);
    expect(goalWrites()).toEqual(['/goal 并发A']);
    // A 的 init 认领后，B 因 injectedTurnActive 仍不能写。
    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
    await p1;
    await Promise.resolve();
    expect(goalWrites()).toEqual(['/goal 并发A']);
    // A 的首回合收尾后，B 获得 stdin 权：先 /goal clear 旧目标，再写 B。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(goalWrites()).toEqual(['/goal 并发A', '/goal clear', '/goal 并发B']);
    // 认领 B 首回合，让 p2 正常兑现。
    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
    await p2;
    await h.adapter.dispose();
  });

  it('prompt 等待 goal 首回合：init 认领后仍不写 stdin，回合收尾才动笔', async () => {
    const h = await makeGoalAdapter();
    const p = h.adapter.setGoal!('目标P');
    await Promise.resolve();
    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
    await p;
    const texts = () => h.rawWrites.map((w) => JSON.parse(w).message.content[0].text as string);
    const pp = h.adapter.prompt('普通追问');
    await Promise.resolve();
    await Promise.resolve();
    expect(texts()).toEqual(['/goal 目标P']);
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await Promise.resolve();
    await Promise.resolve();
    expect(texts()).toEqual(['/goal 目标P', '普通追问']);
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await pp;
    await h.adapter.dispose();
  });

  it('replace goal 会清除旧完成看门狗：残留 timer 不得把新 goal 误判终态', async () => {
    vi.useFakeTimers();
    try {
      const h = await makeGoalAdapter();
      await driveGoalSetup(h, '目标A');
      await vi.advanceTimersByTimeAsync(10_000);
      const p = h.adapter.setGoal!('目标B');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
      await p;
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await vi.advanceTimersByTimeAsync(20_000);
      const last = goalUpdates(h.events).at(-1)?.goal;
      expect(last?.objective).toBe('目标B');
      expect(last?.status).toBe('active');
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pendingCont>0 的 init 是后台汇报回合：不复位 goalHookBroken，也不误触发 pause', async () => {
    vi.useFakeTimers();
    try {
      // 子场景一：pause 状态下遇到后台汇报 init，不得发出 interrupt。
      const h1 = await makeGoalAdapter();
      await driveGoalSetup(h1, '目标G1');
      const t1 = await h1.startTurn();
      h1.as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bg-a1', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
      h1.as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 'tk-1', tool_use_id: 'bg-a1' }));
      h1.as.handleLine(line({ type: 'result', subtype: 'error', is_error: true, usage: {} }));
      await t1.promise;
      h1.as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 'tk-1', tool_use_id: 'bg-a1', status: 'completed', summary: '报告' }));
      await h1.adapter.controlGoal!('pause');
      const interruptsBefore = h1.written.filter((w) => (w.request as Json | undefined)?.subtype === 'interrupt').length;
      h1.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
      expect(h1.written.filter((w) => (w.request as Json | undefined)?.subtype === 'interrupt').length).toBe(interruptsBefore);
      expect(bgStatus(h1.events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
      h1.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await h1.adapter.dispose();

      // 子场景二：active 状态且已发生 stop-hook-error，遇到后台汇报 init 不复位 goalHookBroken（30s 后仍判 blocked）。
      const h2 = await makeGoalAdapter();
      await driveGoalSetup(h2, '目标G2');
      const t2 = await h2.startTurn();
      h2.as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bg-a2', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
      h2.as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 'tk-2', tool_use_id: 'bg-a2' }));
      h2.as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error', text: 'Stop hook error occurred' }));
      h2.as.handleLine(line({ type: 'result', subtype: 'error', is_error: true, usage: {} }));
      await t2.promise;
      h2.as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 'tk-2', tool_use_id: 'bg-a2', status: 'completed', summary: '报告' }));
      h2.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
      h2.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(goalUpdates(h2.events).at(-1)?.goal?.status).toBe('blocked');
      await h2.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('start() 时 emit goal.update null 冲残留 GoalBar', async () => {
    const h = makeTurnHarness();
    await h.session.start();
    expect(h.events.some((e) => e.type === 'goal.update' && e.goal === null)).toBe(true);
    await h.adapter.dispose();
  });
});

describe('ClaudeAdapter init MCP 健康回显', () => {
  it('mcp_servers failed + mcp_server_errors（2.1.219+ 配置无效跳过）合并提示一次，init 重发不刷屏', async () => {
    const { adapter, as, events } = makeAdapter();
    const init = {
      type: 'system', subtype: 'init', session_id: 's1',
      mcp_servers: [{ name: 'bad-conn', status: 'failed' }, { name: 'ok-srv', status: 'connected' }],
      mcp_server_errors: [{ name: 'bad-cfg', type: 'invalid_config', message: 'Skipped — invalid MCP server config' }],
    };
    as.handleLine(line(init));
    as.handleLine(line(init)); // init 每回合重发 → 仍只报一次
    const errs = events.filter((e) => e.type === 'error');
    expect(errs).toHaveLength(1);
    const msg = String((errs[0] as { message?: string }).message);
    expect(msg).toContain('bad-conn');
    expect(msg).toContain('bad-cfg');
    expect(msg).not.toContain('ok-srv');
    await adapter.dispose();
  });

  it('MCP 全健康不报（含无 mcp_server_errors 字段的旧版 init）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's1', mcp_servers: [{ name: 'ok-srv', status: 'connected' }] }));
    expect(events.some((e) => e.type === 'error')).toBe(false);
    await adapter.dispose();
  });
});

describe('ClaudeAdapter effort 记账（2.1.251 per-model 持久化防御）', () => {
  it('配过 effort 的会话 setModel 后下回合经 prompt() 重发 /effort 对齐', async () => {
    const h = makeTurnHarness({
      effort: 'high',
      onStdinMessage: (msg, proc) => {
        const text = ((msg.message as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text) ?? '';
        if (text.startsWith('/effort ')) {
          proc.pushStdoutJson({ type: 'result', subtype: 'success', is_error: false, usage: {} });
        }
      },
    });
    await h.session.start();
    // 首轮 spawn 旗标已带 --effort high → 第一轮 prompt 不重复发 /effort。
    const t1 = await h.startTurn('turn 1');
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;
    expect(h.rawWrites.some((w) => w.includes('/effort '))).toBe(false);
    // 切换模型 → appliedEffort 失效；下一回合经 prompt() 主动重发 /effort high。
    await h.adapter.setModel('opus');
    expect(h.events.some((e) => e.type === 'models.update' && e.current === 'opus')).toBe(true);
    const t2 = await h.startTurn('turn 2', 'high');
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t2.promise;
    expect(h.rawWrites.some((w) => w.includes('/effort high'))).toBe(true);
    await h.adapter.dispose();
  });

  it('未配 effort 的会话 setModel 不动记账（无 /effort 可重发）', async () => {
    const h = makeTurnHarness();
    await h.session.start();
    await h.adapter.setModel('opus');
    const t1 = await h.startTurn('turn 1');
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;
    expect(h.rawWrites.some((w) => w.includes('/effort '))).toBe(false);
    await h.adapter.dispose();
  });
});

/**
 * 思考档 xhigh 的版本兼容 + 权限模式热切回执 —— 两条都是"设置了其实没生效"
 * 的静默失败类缺陷（2026-09-16 审计发现）：
 *  ① xhigh 是较新档位，旧版 CLI 的 --effort argParser 对未知档直接抛
 *     InvalidArgumentError（**进程起不来**）→ 启动旗标恒钳到 high，精确档由
 *     首个回合的 /effort 热切补齐；回执若报"值域只有 low|medium|high|max"，
 *     按引擎自报值域回落并公告（reconcileEffort）。
 *  ② 运行期切 yolo（bypassPermissions）要求会话启动时 bypass 可用 → 启动带
 *     --allow-dangerously-skip-permissions；若仍被拒（组织策略禁用），回执
 *     回滚档位并公告，杜绝"点了 yolo 其实还在 default"。
 */
describe('ClaudeAdapter 思考档 xhigh 兼容与权限热切回执', () => {
  it('--effort 启动旗标把 xhigh 钳到 high（旧版 CLI 未知档会拒启）', async () => {
    expect(claudeSpawnEffortLevel('xhigh')).toBe('high');
    expect(claudeSpawnEffortLevel('max')).toBe('max');
    expect(claudeSpawnEffortLevel(undefined)).toBeUndefined();

    const { session, adapter } = makeTurnHarness({ effort: 'xhigh' });
    await session.start();
    const args = session.spawnCalls[0]!.args;
    expect(args.join(' ')).toContain('--effort high');
    expect(args.join(' ')).not.toContain('xhigh');
    await adapter.dispose();
  });

  it('启动旗标恒带 --allow-dangerously-skip-permissions（运行期切 yolo 的前提）', async () => {
    const { session, adapter } = makeTurnHarness();
    await session.start();
    expect(session.spawnCalls[0]!.args).toContain('--allow-dangerously-skip-permissions');
    await adapter.dispose();
  });

  it('解析 /effort 回执里的引擎自报值域（不接受时返回空）', () => {
    expect(parseEffortOptions('Invalid argument: xhigh. Valid options are: low|medium|high|max')).toEqual([
      'low',
      'medium',
      'high',
      'max',
    ]);
    expect(parseEffortOptions('Valid options are: low, medium, high.')).toEqual(['low', 'medium', 'high']);
    expect(parseEffortOptions('Effort level set to max')).toEqual([]);
  });

  it('回落档 = 不高于请求档的最近档（值域外取最低）', () => {
    expect(clampEffortToListed('xhigh', ['low', 'medium', 'high', 'max'])).toBe('high');
    expect(clampEffortToListed('max', ['low', 'medium', 'high'])).toBe('high');
    expect(clampEffortToListed('low', ['low', 'medium', 'high'])).toBe('low');
    expect(clampEffortToListed('low', ['medium', 'high'])).toBe('medium');
  });

  it('set_permission_mode 被拒 → 档位回滚到上次已接受值 + 公告', async () => {
    const h = await makeAdapterWithStdin();
    await h.adapter.setMode('yolo');
    const req = h.written.find((w) => w.type === 'control_request' && (w.request as Json | undefined)?.subtype === 'set_permission_mode');
    expect(req).toBeTruthy();
    h.as.handleLine(line({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: String(req!.request_id),
        error: 'Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration',
      },
    }));
    const modes = h.events.filter((e) => e.type === 'modes.update');
    expect(modes[modes.length - 1]).toMatchObject({ current: 'default' });
    expect(h.events.some((e) => e.type === 'system.notice' && e.text.includes('回退'))).toBe(true);
    await h.adapter.dispose();
  });

  it('set_permission_mode 成功回执 → 记账推进（后续被拒回退到新值），不公告不回滚', async () => {
    const h = await makeAdapterWithStdin();
    await h.adapter.setMode('auto');
    const autoReq = h.written.find((w) => w.type === 'control_request' && (w.request as Json | undefined)?.subtype === 'set_permission_mode');
    h.as.handleLine(line({ type: 'control_response', response: { subtype: 'success', request_id: String(autoReq!.request_id) } }));
    expect(h.events.some((e) => e.type === 'system.notice')).toBe(false);
    // 再切 yolo 并被拒 → 证明上次已接受值确实推进到了 auto 而非停留 default。
    await h.adapter.setMode('yolo');
    const yoloReqs = h.written.filter((w) => w.type === 'control_request' && (w.request as Json | undefined)?.subtype === 'set_permission_mode');
    const yoloReq = yoloReqs[yoloReqs.length - 1]!;
    h.as.handleLine(line({ type: 'control_response', response: { subtype: 'error', request_id: String(yoloReq.request_id), error: 'disabled' } }));
    const modes = h.events.filter((e) => e.type === 'modes.update');
    expect(modes[modes.length - 1]).toMatchObject({ current: 'auto' });
    await h.adapter.dispose();
  });
});

// ---------------------------------------------------------------- modelUsage 主模型窗口优先
// 回归锚点（2026-09-17 实测）：result.modelUsage 会携带子代理/次级模型条目，旧
// 「末位 wins」把 ContextRing 打成子代理窗口（主模型 deepseek-flash[1M]=1000k 被
// 后置的 union-alpha[262k]=200k 覆盖）。必须按当前主模型基础 id 精确择取，
// 匹配不到才回退末位值。
vi.mock('./resolveClaude', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./resolveClaude')>();
  return {
    ...mod,
    // 测试机环境隔离：sonnet 别名恒解析到带 1M 变体后缀的网关模型。
    resolveClaudeActualModelId: (alias: string) => (alias === 'sonnet' ? 'deepseek-flash[1M]' : alias),
    resolveClaudeCustomModelId: () => undefined,
  };
});

describe('ClaudeAdapter result.modelUsage 主模型窗口优先', () => {
  const resultWithModelUsage = (modelUsage: Json) =>
    line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 141_000, output_tokens: 800 },
      modelUsage,
    });

  it('多模型条目时取主模型窗口，不被后置子代理条目覆盖', async () => {
    const { adapter, as, events } = makeAdapter();
    await adapter.setModel('sonnet');
    // 主模型条目在前、子代理条目在后（旧逻辑必取后者 200k）。
    as.handleLine(resultWithModelUsage({
      'deepseek-flash[1M]': { contextWindow: 1_000_000 },
      'union-alpha[262k]': { contextWindow: 200_000 },
    }));
    expect(usageUpdates(events).at(-1)).toMatchObject({ used: 141_000, size: 1_000_000 });
    await adapter.dispose();
  });

  it('别名映射不带变体后缀时按基础 id 匹配（键带 [1M] 也命中）', async () => {
    const { adapter, as, events } = makeAdapter();
    await adapter.setModel('haiku'); // mock 下解析为 'haiku'（无后缀）
    as.handleLine(resultWithModelUsage({ 'haiku[256k]': { contextWindow: 256_000 } }));
    expect(usageUpdates(events).at(-1)?.size).toBe(256_000);
    await adapter.dispose();
  });

  it('匹配不到主模型条目时回退末位值（未知布局兼容）', async () => {
    const { adapter, as, events } = makeAdapter();
    await adapter.setModel('opus');
    as.handleLine(resultWithModelUsage({ 'union-alpha[262k]': { contextWindow: 200_000 } }));
    expect(usageUpdates(events).at(-1)?.size).toBe(200_000);
    await adapter.dispose();
  });

  it('default 槽位无映射时按 init 实报的后端模型名兜底匹配', async () => {
    const { adapter, as, events } = makeAdapter();
    await adapter.setModel('default'); // mock 下解析为 'default'，直接匹配必不中
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1', model: 'deepseek-flash[1M]' }));
    as.handleLine(resultWithModelUsage({
      'deepseek-flash[1M]': { contextWindow: 1_000_000 },
      'union-alpha[262k]': { contextWindow: 200_000 },
    }));
    expect(usageUpdates(events).at(-1)?.size).toBe(1_000_000);
    await adapter.dispose();
  });
});

describe('ClaudeAdapter 后台 Bash 派发态与收卡', () => {
  const bashUse = (id: string, input: Json) =>
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input }] } });
  /** 派发回执（真实模板：2.1.220 实测 "Command running in background with ID: …"）。 */
  const receipt = (id: string) =>
    line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'Command running in background with ID: b1. Output is being written to: /tmp/b1.log' }] },
    });
  const notification = (toolUseId: string, status: string, summary?: string) =>
    line({ type: 'system', subtype: 'task_notification', task_id: 't-bg', tool_use_id: toolUseId, status, ...(summary ? { summary } : {}) });

  it('CLI 自动后台化（入参无 run_in_background）：task_started 即挂 in background 标，通用收卡显式翻回', async () => {
    const { adapter, as, events } = makeAdapter();
    // 入参没有 run_in_background —— 是引擎自己决定把命令放进后台。
    as.handleLine(bashUse('bg-auto', { command: 'sleep 600' }));
    as.handleLine(
      line({
        type: 'system',
        subtype: 'task_started',
        task_id: 't-auto',
        tool_use_id: 'bg-auto',
        task_type: 'local_bash',
        is_backgrounded: true,
      }),
    );
    const marked = upserts(events).filter((e) => e.toolCallId === 'bg-auto').at(-1)!;
    expect(marked.content?.background).toBe(true);

    // 完成时才回来的真 tool_result 走通用收卡 → 标必须翻回（否则徽标永远滞留）。
    as.handleLine(
      line({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'bg-auto', content: 'done' }] },
      }),
    );
    const closed = upserts(events).filter((e) => e.toolCallId === 'bg-auto').at(-1)!;
    expect(closed.status).toBe('completed');
    expect(closed.content?.background).toBe(false);
    await adapter.dispose();
  });

  it('入参带 run_in_background 的卡不走自动后台化支路（标记归派发回执支路，不重复挂）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(bashUse('bg-sniffed', { command: 'sleep 600', run_in_background: true }));
    as.handleLine(
      line({
        type: 'system',
        subtype: 'task_started',
        task_id: 't-1',
        tool_use_id: 'bg-sniffed',
        task_type: 'local_bash',
        is_backgrounded: true,
      }),
    );
    expect(upserts(events).some((e) => e.toolCallId === 'bg-sniffed' && e.content?.background === true)).toBe(false);
    await adapter.dispose();
  });

  // ── 前台 task_started 误标回归（2026-09-26）────────────────────────────
  // CLI 的 v2 task 系统给**任何跑得够久的工具调用**都发 task_started —— 前台调用照发
  //（本机实测：`tool_use Agent{run_in_background:false}` → `task_started{is_backgrounded:false}`）。
  // 旧实现无条件把 tool_use_id 收进 asyncTaskIds，于是前台 Agent 也命中异步派发支路：
  // 打 `background:true`、卡不收敛、播「已在后台运行…」，并**误挂起主回合**。以下三例锁死。
  it('前台 Agent（is_backgrounded:false）：不进 asyncTaskIds、不挂后台标、不挂起回合', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    // 前台 Agent：入参无 run_in_background，引擎自陈 is_backgrounded:false。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-fg', name: 'Agent', input: { description: '复核', prompt: '看', subagent_type: 'reviewer' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-fg', tool_use_id: 'agent-fg', task_type: 'local_agent', is_backgrounded: false }));
    // 同步结果先于通知到达（生产实证的误标触发序）：结构化明示非 async → 走同步收卡。
    as.handleLine(line({
      type: 'user',
      tool_use_result: { status: 'completed', agentId: 'a1', resolvedModel: 'union-alpha[262k]', content: [{ type: 'text', text: '报告' }] },
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent-fg', content: '报告' }] },
    }));
    await flushClose();
    const frames = upserts(events).filter((e) => e.toolCallId === 'agent-fg');
    // 全程无 background 标记、无「已在后台运行」回执文案。
    expect(frames.some((e) => e.content?.background === true)).toBe(false);
    expect(frames.some((e) => /已在后台运行/.test(String(e.content?.progress?.line ?? '')))).toBe(false);
    // 卡正常收敛为 completed（不是永远 in_progress）。
    expect(frames.at(-1)?.status).toBe('completed');
    // 收卡**之后**迟到的前台通知必须是纯 no-op（本 bug 生产触发序的尾巴）：卡已删、
    // 通知不得复活它、不得改判、更不得因误登记而播「后台任务已完成」公告。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-fg', tool_use_id: 'agent-fg', status: 'completed', summary: '报告' }));
    expect(upserts(events).filter((e) => e.toolCallId === 'agent-fg')).toHaveLength(frames.length);
    expect(bgStatus(events).some((e) => e.change === 'terminated')).toBe(false);
    // 主回合 result 不被误挂起：正常收尾。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    await turn.promise;
    expect(turnEnded(events)).toHaveLength(1);
    await adapter.dispose();
  });

  it('前台 Bash（is_backgrounded:false）同样不进 asyncTaskIds（判据与 bgTaskToolUses 同一）', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events } = h;
    const turn = await h.startTurn();
    events.length = 0;
    as.handleLine(bashUse('bash-fg', { command: 'node -e "setTimeout(()=>{},6000)"' }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-fg2', tool_use_id: 'bash-fg', task_type: 'local_bash', is_backgrounded: false }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await turn.promise;
    expect(turnEnded(events)).toHaveLength(1);
    expect(bgStatus(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('真·后台 Agent（is_backgrounded:true）不受收窄影响：照常挂标并保持不收敛', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-bg', name: 'Agent', input: { description: '后台盘点', prompt: '看', subagent_type: 'explorer' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-bg9', tool_use_id: 'agent-bg', task_type: 'local_agent', is_backgrounded: true }));
    // 后台派发回执（结构化明示 isAsync:true）→ 挂标 + 不收敛。
    as.handleLine(line({
      type: 'user',
      tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a9', outputFile: 'x.output', canReadOutputFile: true },
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent-bg', content: 'Async agent launched successfully. Task ID: t-bg9' }] },
    }));
    const frames = upserts(events).filter((e) => e.toolCallId === 'agent-bg');
    // 派发帧挂标（其后还会跟一条进度行帧，故按内容找而不是取末帧）。
    const dispatch = frames.find((e) => e.content?.background === true)!;
    expect(dispatch).toBeTruthy();
    expect(dispatch.status).toBeUndefined();
    expect(frames.some((e) => /已在后台运行/.test(String(e.content?.progress?.line ?? '')))).toBe(true);
    // 未收卡：不存在终态帧。
    expect(frames.some((e) => e.status === 'completed')).toBe(false);
    // 真终态仍由 task_notification 收卡（且标记翻回）。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-bg9', tool_use_id: 'agent-bg', status: 'completed', summary: '盘点完成' }));
    const closed = upserts(events).filter((e) => e.toolCallId === 'agent-bg' && e.status === 'completed').at(-1)!;
    expect(closed.content?.background).toBe(false);
    expect(closed.content?.text).toBe('盘点完成');
    await adapter.dispose();
  });

  it('协议退化兜底：无 task_started 但回执确证异步 → 仍按后台派发处理', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-ack', name: 'Agent', input: { description: '隐式异步', prompt: '看' } }] } }));
    // 没收到 task_started；回执文本 + 结构化 isAsync:true 双确证。
    as.handleLine(line({
      type: 'user',
      tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a8' },
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent-ack', content: 'Async agent launched successfully. Task ID: t-ack' }] },
    }));
    const frames = upserts(events).filter((e) => e.toolCallId === 'agent-ack');
    const dispatch = frames.find((e) => e.content?.background === true)!;
    expect(dispatch).toBeTruthy();
    expect(dispatch.status).toBeUndefined();
    // 卡未被同步收卡（后台卡要等 task_notification）。
    expect(frames.some((e) => e.status === 'completed')).toBe(false);
    await adapter.dispose();
  });

  it('前台同步结果即使文本命中异步回执前缀，也不得被当后台派发（结构化证据优先）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-edge', name: 'Agent', input: { description: '边界', prompt: '看' } }] } }));
    // 病态输入：结果正文以异步回执前缀开头，但结构化明示是同步结果（带 agentId、无 isAsync）。
    as.handleLine(line({
      type: 'user',
      tool_use_result: { status: 'completed', agentId: 'a7', content: [{ type: 'text', text: '报告' }] },
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent-edge', content: 'Async agent launched successfully. (这是子代理自己的报告正文)' }] },
    }));
    await flushClose();
    const frames = upserts(events).filter((e) => e.toolCallId === 'agent-edge');
    expect(frames.some((e) => e.content?.background === true)).toBe(false);
    expect(frames.at(-1)?.status).toBe('completed');
    await adapter.dispose();
  });

  it('派发回执不收敛卡片（保持 in_progress），真终态由 task_notification 收卡', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(bashUse('bg-1', { command: 'npx vitest run', description: '跑全量测试', run_in_background: true }));
    as.handleLine(receipt('bg-1'));
    const dispatched = upserts(events).filter((e) => e.toolCallId === 'bg-1').at(-1)!;
    // 回执帧不带 status = 卡保持 in_progress（否则渲染层会显示「已完成」而命令还在跑）。
    expect(dispatched.status).toBeUndefined();
    expect(dispatched.content?.background).toBe(true);
    expect(dispatched.content?.receipt).toBe(true);
    expect(String(dispatched.content?.text)).toContain('已在后台运行');
    as.handleLine(notification('bg-1', 'completed', '测试全绿'));
    const closed = upserts(events).filter((e) => e.toolCallId === 'bg-1').at(-1)!;
    expect(closed.status).toBe('completed');
    expect(closed.content?.text).toBe('测试全绿');
    // 标记必须显式翻回（渲染层 content 是浅合并）：否则已完成的卡永远挂着
    // in background / dispatched 徽标。
    expect(closed.content?.background).toBe(false);
    expect(closed.content?.receipt).toBe(false);
    await adapter.dispose();
  });

  it('引擎进程陪葬（exit/restart）：后台命令卡收 canceled 且标记翻回，不永久转圈', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events, session } = h;
    await session.start();
    as.handleLine(bashUse('bg-exit', { command: 'npx vitest run', run_in_background: true }));
    as.handleLine(receipt('bg-exit'));
    expect(upserts(events).filter((e) => e.toolCallId === 'bg-exit').at(-1)!.status).toBeUndefined();
    // 进程退出路径（child exit）。
    session.process()!.emitExit(1, null);
    const last = upserts(events).filter((e) => e.toolCallId === 'bg-exit').at(-1)!;
    expect(last.status).toBe('canceled');
    expect(last.content?.background).toBe(false);
    expect(last.content?.receipt).toBe(false);
    await adapter.dispose();
  });

  it('嗅探登记的后台 Agent：通知收卡后迟到 AgentOutput 不改写卡面，exit 扫卡不再碰它', async () => {
    const h = makeTurnHarness();
    const { adapter, as, events, session } = h;
    await session.start();
    // Agent 带 run_in_background → 同时进 bgSniffedToolUses 与 subagentCards。
    as.handleLine(
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bg-agent', name: 'Agent', input: { description: '探索', prompt: '看', run_in_background: true } }] } }),
    );
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bg-agent', content: 'Async agent launched successfully. Task ID: t-a' }] } }));
    as.handleLine(notification('bg-agent', 'completed', '真报告'));
    const closed = upserts(events).filter((e) => e.toolCallId === 'bg-agent').at(-1)!;
    expect(closed.status).toBe('completed');
    expect(closed.content?.text).toBe('真报告');
    // 迟到的 AgentOutput（真实乱序形态）：只补挂 meta，不得回退成派发回执文案。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bg-agent', content: 'agent finished', tool_use_result: { model: 'm', totalTokens: 7 } }] } }));
    const after = upserts(events).filter((e) => e.toolCallId === 'bg-agent').at(-1)!;
    // 收卡后的真 summary 必须还在（既没被回执文案顶掉，也没被重发的派发帧复活徽标）。
    expect(after.content?.text).toBe('真报告');
    expect(after.content?.background).not.toBe(true);
    // exit 扫卡：该 id 已从嗅探集合清掉，不得把 completed 翻成 canceled。
    session.process()!.emitExit(1, null);
    expect(upserts(events).filter((e) => e.toolCallId === 'bg-agent').every((f) => f.status !== 'canceled')).toBe(true);
    await adapter.dispose();
  });

  it('乱序保护：通知先到时，迟到的派发回执不改写卡面真 summary', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(bashUse('bg-2', { command: 'npx vitest run', run_in_background: true }));
    as.handleLine(notification('bg-2', 'completed', '真结果'));
    as.handleLine(receipt('bg-2'));
    const frames = upserts(events).filter((e) => e.toolCallId === 'bg-2');
    const last = frames.at(-1)!;
    expect(last.status).toBe('completed');
    expect(last.content?.text).toBe('真结果');
    expect(String(last.content?.text)).not.toContain('Command running in background');
    await adapter.dispose();
  });

  it('标题：公告取人写 description，卡面维持命令展示标签', async () => {
    const { adapter, as, events } = makeAdapter();
    const cmd = 'npx vitest run > /tmp/x.log 2>&1; sed -e s/x/y/ | grep FAIL | head -12';
    as.handleLine(bashUse('bg-3', { command: cmd, description: '跑全量测试抓失败', run_in_background: true }));
    expect(bgStatus(events)[0]).toMatchObject({ change: 'started', title: '跑全量测试抓失败' });
    const card = upserts(events).find((e) => e.toolCallId === 'bg-3')!;
    // 卡面仍是命令口径（@shared/shellCommand 展示标签），不是公告的人话标题。
    expect(String(card.title)).toContain('npx vitest run');
    await adapter.dispose();
  });

  it('无 description：公告标题退到命令首行并截断，绝不整条管道/多行原文', async () => {
    const { adapter, as, events } = makeAdapter();
    const cmd = 'npx vitest run > /tmp/x.log 2>&1; sed -e s/x/y/ | grep FAIL | head -12';
    as.handleLine(bashUse('bg-4', { command: cmd, run_in_background: true }));
    const title = String((bgStatus(events)[0] as { title?: string }).title ?? '');
    expect(title).not.toContain('\n');
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith('…')).toBe(true);
    await adapter.dispose();
  });

  it('前台 Bash / Agent 收尾不污染后台账本，Agent 通知后即收卡', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(bashUse('fg-1', { command: 'ls' }));
    expect(bgStatus(events)).toHaveLength(0);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'fg-agent', name: 'Agent', input: { description: '探索', prompt: '看' } }] } }));
    as.handleLine(notification('fg-agent', 'completed', '报告'));
    expect(upserts(events).filter((e) => e.toolCallId === 'fg-agent').at(-1)?.status).toBe('completed');
    expect(bgStatus(events)).toHaveLength(0);
    await adapter.dispose();
  });
});


// ---------------------------------------------------------------- resume 补拉上下文用量（get_context_usage）

/**
 * resume 既有会话后适配器主动发一次 get_context_usage 控制请求（SDK 原生通道，
 * 与 /context 同数据路径），响应到达即 emit 引擎新鲜帧 usage.update（不标 origin），
 * 让 ContextRing 不等首个回合结束即有读数。回归锚点 —— ① 仅 --resume/--fork-session
 * 路径发请求，全新会话（--session-id）不发；② success 回执 → usage.update
 * （used=totalTokens、size=maxTokens，不带 origin）；③ error 回执静默降级（不发
 * usage.update、不抛错）。挂假 child 捕获 stdin 写出的控制请求，直调 handleLine
 * 驱动 control_response。
 */
describe('ClaudeAdapter resume 补拉上下文用量（get_context_usage）', () => {
  async function makeResumeAdapter(opts: { resumeSessionId?: string }): Promise<FakeTurnHarness> {
    return makeAdapterWithStdin({ resumeSessionId: opts.resumeSessionId });
  }

  it('resume 会话：发 get_context_usage，success 回执 → usage.update（无 origin）', async () => {
    const { adapter, as, events, written } = await makeResumeAdapter({ resumeSessionId: 'eng-1' });
    const req = written.find((w) => w.type === 'control_request' && (w.request as Json | undefined)?.subtype === 'get_context_usage');
    expect(req).toBeTruthy();
    const requestId = String(req!.request_id);
    expect(requestId.startsWith('ctx-usage-')).toBe(true);
    // detail:'summary' 走引擎本地即时估算（不发 token-count 请求），resume 预取不被串行 API 长时间挂起。
    expect((req!.request as Json).detail).toBe('summary');
    // success 回执：used=totalTokens、size=maxTokens（与引擎 percentage 同对值），
    // 引擎新鲜帧绝不标 origin（resume-seed 是 SessionManager 种子兜底专属）。
    as.handleLine(line({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: { totalTokens: 43210, maxTokens: 1000000, rawMaxTokens: 1000000, percentage: 4 } },
    }));
    const updates = usageUpdates(events);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ used: 43210, size: 1000000 });
    expect((updates[0] as { origin?: string }).origin).toBeUndefined();
    await adapter.dispose();
  });

  it('全新会话不补拉；error 回执静默降级（不发 usage.update、不抛错）', async () => {
    // 全新会话（无 resumeSessionId）：任何路径都不得发 get_context_usage。
    const fresh = await makeResumeAdapter({});
    expect(fresh.written.some((w) => w.type === 'control_request' && (w.request as Json | undefined)?.subtype === 'get_context_usage')).toBe(false);
    await fresh.adapter.dispose();

    // resume 会话的 error 回执：静默降级，resume 主流程不受影响。
    const { adapter, as, events, written } = await makeResumeAdapter({ resumeSessionId: 'eng-2' });
    const req = written.find((w) => w.type === 'control_request' && (w.request as Json | undefined)?.subtype === 'get_context_usage');
    expect(req).toBeTruthy();
    expect(() =>
      as.handleLine(line({
        type: 'control_response',
        response: { subtype: 'error', request_id: String(req!.request_id), error: 'boom' },
      })),
    ).not.toThrow();
    expect(usageUpdates(events)).toHaveLength(0);
    await adapter.dispose();
  });
});

// ------------------------------------------------- 内部命令迟到回执（幽灵 turn_end 根治）

/**
 * 2026-10-03 实测事故锚点：`/effort` 的兜底超时（8s）先到、真回合已放行起跑，
 * 那条本地命令的 result 才姗姗来迟。旧实现里 `internalCommandDone` 单槽已被清空，
 * 迟到的 result 落进 `handleResult` 的正常收尾路径 —— 产出一条**无 usage** 的
 * turn_end（durationMs 120 ⇒ 界面「0.1s」假统计行 + 复制按钮），紧接着真回合
 * 继续跑，用户看到「刚提问就冒出完成态却没中断」。
 *
 * 证据链（会话 92e77393，19:08 从 kimi 原生交接切 claude）：
 *   · 19:08:29.526 prompt dispatched → applyEffort 发 /effort max
 *   · ~19:08:37.5  8s 兜底超时 → 清 internalCommandDone、放行正文
 *   · 19:08:39.659 turn 3 起跑（++turnId、promptActive=true）
 *   · 19:08:39.759 CLI 才执行 /effort（transcript: system/local_command）
 *   · 19:08:39.779 本地命令 result 到达 ⇒ 幽灵 turn_end{durationMs:120, usage 缺}
 * 全库同签名（无 usage + 时长 <3s）共 71 条，其中 claude 69 条、紧邻 user 消息 60 条。
 *
 * 修复口径：兜底超时**登记挂账**（expireInternalCommand），迟到帧按签名吞掉
 * （isStaleInternalCommandResult：非 error + num_turns=0 + usage 四桶全零；
 * `modelUsage` 是历史累计口径、不作判据，只种差分基线）。只向「少计」方向
 * 容错 —— 真回合必然至少一次模型调用。
 */

/** 在假时钟下触发 `/effort max` 8s 兜底超时并起跑真回合（挂账自动入账、无需手动置私域）。 */
async function startTurnAfterEffortTimeout(options: FakeClaudeSessionOptions = {}): Promise<{
  h: FakeTurnHarness;
  turnPromise: Promise<void>;
  isSettled: () => boolean;
}> {
  const h = makeTurnHarness({ effort: 'high', ...options });
  await h.session.start();
  let settled = false;
  const turnPromise = h.adapter.prompt('hi', undefined, 'max').finally(() => {
    settled = true;
  });
  await Promise.resolve();
  // `/effort max` 8s 兜底超时 → 登记挂账并放行真回合起跑。
  await vi.advanceTimersByTimeAsync(8_100);
  return { h, turnPromise, isSettled: () => settled };
}

describe('ClaudeAdapter resume 首帧累计基线（无内部命令兜底）', () => {
  it('★ resume 首帧 modelUsage 是历史累计：只记逐调用帧的本回合量，不把历史当回合账', async () => {
    const h = makeTurnHarness({ resumeSessionId: 'resume-old-session' });
    const { adapter, as, events } = h;
    const t1 = await h.startTurn('turn 1');
    // 本回合唯一一次真实 API 调用：逐调用帧带 1,000 上行 / 50 下行。
    as.handleLine(line({
      type: 'assistant',
      message: {
        id: 'msg-resume-1',
        model: 'wb/g:deepseek-flash[1M]',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 },
      },
    }));
    // 子代理/次级模型的逐调用帧也必须计入 resume 首回合；它们不在 result.usage
    // 里，只能从在途帧取得。若 peek 发生在 clearInFlight 之后，这条会整笔丢失。
    as.handleLine(line({
      type: 'assistant',
      parent_tool_use_id: 'task-1',
      message: {
        id: 'msg-resume-sub-1',
        model: 'stealth/union-alpha',
        role: 'assistant',
        content: [{ type: 'text', text: 'subagent ok' }],
        usage: { input_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 30 },
      },
    }));
    // resume 真机形状：result.modelUsage 是会话历史累计（899M cached + 1M 新量）。
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      duration_ms: 1_000,
      usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 },
      modelUsage: {
        'wb/g:deepseek-flash[1M]': {
          inputTokens: 900_000_000,
          cacheReadInputTokens: 899_000_000,
          cacheCreationInputTokens: 0,
          outputTokens: 1_000_000,
        },
        'stealth/union-alpha': {
          inputTokens: 2_000,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 30,
        },
      },
    }));
    await t1.promise;
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    // 修复前：整份 900M 历史被当作本回合，用户看到 9 亿+ token。
    // 主线程 1,000/50 + 子代理 2,000/30；resume 首帧只能从帧流取到这两笔。
    expect(ended[0]!.usage?.inputTokens).toBe(3_000);
    expect(ended[0]!.usage?.outputTokens).toBe(80);
    expect(ended[0]!.usage?.totalTokens).toBe(3_080);
    expect(ended[0]!.usage?.byModel?.some((m) => m.model === 'stealth/union-alpha')).toBe(true);

    // 下一回合：CLI 继续报「上一代累计 + 本回合增量」，此时基线已在首帧种好，
    // 必须只记 2,000 / 80，而不是再次把 900M 历史算进来（也不应把首帧算两遍）。
    const t2 = await h.startTurn('turn 2');
    as.handleLine(line({
      type: 'assistant',
      message: {
        id: 'msg-resume-2',
        model: 'wb/g:deepseek-flash[1M]',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok again' }],
        usage: { input_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 80 },
      },
    }));
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      duration_ms: 1_000,
      usage: { input_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 80 },
      modelUsage: {
        'wb/g:deepseek-flash[1M]': {
          inputTokens: 900_002_000,
          cacheReadInputTokens: 899_000_000,
          cacheCreationInputTokens: 0,
          outputTokens: 1_000_080,
        },
      },
    }));
    await t2.promise;
    const ended2 = turnEnded(events);
    expect(ended2).toHaveLength(2);
    expect(ended2[1]!.usage?.inputTokens).toBe(2_000);
    expect(ended2[1]!.usage?.outputTokens).toBe(80);
    expect(ended2[1]!.usage?.totalTokens).toBe(2_080);
    await adapter.dispose();
  });

  it('★ resume 首帧即使 result.modelUsage 被剥掉，也必须用帧流覆盖子代理用量', async () => {
    const h = makeTurnHarness({ resumeSessionId: 'resume-old-session' });
    const { adapter, as, events } = h;
    const t1 = await h.startTurn();
    as.handleLine(line({
      type: 'assistant',
      message: {
        id: 'msg-no-mu-main',
        model: 'wb/g:deepseek-flash[1M]',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 },
      },
    }));
    as.handleLine(line({
      type: 'assistant',
      parent_tool_use_id: 'task-no-mu',
      message: {
        id: 'msg-no-mu-sub',
        model: 'stealth/union-alpha',
        role: 'assistant',
        content: [{ type: 'text', text: 'subagent ok' }],
        usage: { input_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 30 },
      },
    }));
    // 反向代理剥掉 modelUsage，只留 result.usage（仅主线程）。
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      duration_ms: 1_000,
      usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 },
    }));
    await t1.promise;
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.usage?.inputTokens).toBe(3_000);
    expect(ended[0]!.usage?.outputTokens).toBe(80);
    expect(ended[0]!.usage?.byModel?.some((m) => m.model === 'stealth/union-alpha')).toBe(true);
    await adapter.dispose();
  });
});

describe('ClaudeAdapter 内部命令迟到回执（幽灵 turn_end 回归锚点）', () => {
  it('★ 兜底超时后迟到的本地命令 result 被吞掉：不产生无 usage 的假 turn_end', async () => {
    vi.useFakeTimers();
    try {
      const { h, turnPromise, isSettled } = await startTurnAfterEffortTimeout();
      // 迟到的 /effort result —— 真机形状：无 usage 字段、num_turns 缺席/0。
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, duration_ms: 120, result: 'Set effort level to max' }));
      expect(turnEnded(h.events)).toHaveLength(0);
      expect(isSettled()).toBe(false); // 真回合**不受影响**，继续跑
      // 挂账按序消费：若再发一帧相同零用量 result（真回合本身零用量完成），不再被吞。
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await turnPromise;
      expect(turnEnded(h.events)).toHaveLength(1);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 迟到回执带历史累计 modelUsage（resume 真实形状）同样被吞，且只种基线不产回合账', async () => {
    vi.useFakeTimers();
    try {
      const { h, turnPromise, isSettled } = await startTurnAfterEffortTimeout({ resumeSessionId: 'resume-old' });
      const history = { inputTokens: 7_653_674, outputTokens: 84_808, cacheReadInputTokens: 7_067_008, cacheCreationInputTokens: 0 };
      h.as.handleLine(line({
        type: 'result', subtype: 'success', is_error: false, num_turns: 0, duration_ms: 54,
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: { 'wb/g:deepseek-flash[1M]': history },
        result: 'Set effort level to max',
      }));
      expect(turnEnded(h.events)).toHaveLength(0);
      expect(isSettled()).toBe(false);
      // 基线已种：随后真回合的 result（历史累计 + 本回合增量）只记增量。
      h.as.handleLine(line({
        type: 'result', subtype: 'success', is_error: false, num_turns: 2, duration_ms: 5_000,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: { 'wb/g:deepseek-flash[1M]': { ...history, inputTokens: history.inputTokens + 1_000, outputTokens: history.outputTokens + 50 } },
      }));
      await turnPromise;
      const ended = turnEnded(h.events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.usage?.totalTokens ?? 0).toBeLessThan(10_000); // 未种基线 ≈ 7.7M
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 迟到回执随行的 <synthetic> 回显帧不算本回合活动：吞帧守卫不被自家回显毒化', async () => {
    vi.useFakeTimers();
    try {
      const { h, turnPromise, isSettled } = await startTurnAfterEffortTimeout();
      // 随行回显帧（T-1ms）：本地合成，绝非 API 调用。
      h.as.handleLine(line({
        type: 'assistant',
        message: {
          id: '6b45af2b-7144-442c-a754-bd9b6715eba5', model: '<synthetic>', role: 'assistant',
          content: [{ type: 'text', text: 'Set effort level to max (this session only)' }],
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
        local_command_source: '<local-command-stdout>Set effort level to max (this session only)</local-command-stdout>',
      }));
      h.as.handleLine(line({
        type: 'result', subtype: 'success', is_error: false, num_turns: 0, duration_ms: 82,
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: { 'wb/g:deepseek-flash[1M]': { inputTokens: 12_510_527, outputTokens: 119_516, cacheReadInputTokens: 11_463_936, cacheCreationInputTokens: 0 } },
        result: 'Set effort level to max (this session only)',
      }));
      expect(turnEnded(h.events)).toHaveLength(0); // 修复前：这里冒出 0.1s 幽灵 turn_end
      expect(isSettled()).toBe(false);
      // 真回合正常收尾。
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await turnPromise;
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 准时兼现的内部命令回执同样只种基线：resume 首回合不再整段重记历史用量', async () => {
    const h = makeTurnHarness({ effort: 'high', resumeSessionId: 'resume-old' });
    await h.session.start();
    const p = h.adapter.prompt('hi', undefined, 'max');
    await Promise.resolve();
    const history = { inputTokens: 886_173, outputTokens: 32_654, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    // /effort 在 8s 超时前准时回执 → 兑现 internalCommandDone 且种下 modelUsage 基线。
    h.as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 0, duration_ms: 34,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { 'wb/g:deepseek-flash[1M]': history },
      result: 'Set effort level to max',
    }));
    await Promise.resolve();
    await Promise.resolve();
    // 首轮 prompt 已写出到 stdin，且内部命令没发出 turn.ended。
    expect(h.rawWrites.some((w) => w.includes('"text":"hi"'))).toBe(true);
    expect(turnEnded(h.events)).toHaveLength(0);
    // 真回合收尾：result 携带历史 + 本回合增量 → 只记增量。
    h.as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 3, duration_ms: 20_000,
      usage: { input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { 'wb/g:deepseek-flash[1M]': { ...history, inputTokens: history.inputTokens + 2_000, outputTokens: history.outputTokens + 80 } },
    }));
    await p;
    const ended = turnEnded(h.events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.usage?.totalTokens ?? 0).toBeLessThan(10_000); // 未种基线 ≈ 918k
    await h.adapter.dispose();
  });

  it('★ 真回合 result 照常收尾（零用量但带 num_turns 的帧不被误吞）', async () => {
    vi.useFakeTimers();
    try {
      const { h, turnPromise, isSettled } = await startTurnAfterEffortTimeout();
      // 真回合：num_turns>0（引擎自报至少一轮 agentic 调用）。
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: {}, modelUsage: {} }));
      await turnPromise;
      expect(turnEnded(h.events)).toHaveLength(1);
      expect(isSettled()).toBe(true);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 无挂账时零用量 result 不被吞（绝不无条件吞帧）', async () => {
    const h = makeTurnHarness();
    const turn = await h.startTurn();
    // 刻意不触发挂账：零用量终态帧照常收尾。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await turn.promise;
    expect(turnEnded(h.events)).toHaveLength(1);
    await h.adapter.dispose();
  });

  it('★ 本回合已有真实活动时不吞（宁可漏吞，绝不误吞挂死回合）', async () => {
    vi.useFakeTimers();
    try {
      for (const seed of ['output', 'tool', 'apiFrame'] as const) {
        const { h, turnPromise } = await startTurnAfterEffortTimeout();
        if (seed === 'output') {
          h.as.handleLine(line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'real output' } } }));
        }
        if (seed === 'tool') {
          h.as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.ts' } }] } }));
        }
        if (seed === 'apiFrame') {
          h.as.handleLine(line({
            type: 'assistant',
            message: { id: 'msg_1', model: 'deepseek-flash', role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }], usage: { input_tokens: 0, output_tokens: 0 } },
          }));
        }
        h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
        await turnPromise;
        expect(turnEnded(h.events), `seed=${seed} 不得被吞`).toHaveLength(1);
        // 挂账仍未被消费：下一轮无活动零用量 result 仍会被吞。
        const t2 = await h.startTurn('turn 2');
        h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
        expect(turnEnded(h.events), `seed=${seed} 挂账应保留`).toHaveLength(1);
        expect(t2.isActive()).toBe(true);
        h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
        await t2.promise;
        await h.adapter.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 冷启动慢回执（兜底超时后 90s 才到）仍在宽限内被吞：不落「0s」幽灵行', async () => {
    vi.useFakeTimers();
    try {
      const { h, turnPromise, isSettled } = await startTurnAfterEffortTimeout();
      // 推进 90s：超旧 60s 窗口，仍在新 10min 上限内。
      await vi.advanceTimersByTimeAsync(90_000);
      h.as.handleLine(line({
        type: 'result', subtype: 'success', is_error: false, num_turns: 0, duration_ms: 29,
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: { 'wb/g:deepseek-flash[1M]': { inputTokens: 9_100_000, outputTokens: 120_000, cacheReadInputTokens: 8_900_000, cacheCreationInputTokens: 0 } },
        result: 'Set effort level to max',
      }));
      expect(turnEnded(h.events)).toHaveLength(0); // 回退到 60s 窗口：这里冒出幽灵 turn_end
      expect(isSettled()).toBe(false);
      // 挂账已被按序消费 → 随后零用量 result 正常结束回合。
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await turnPromise;
      expect(turnEnded(h.events)).toHaveLength(1);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 挂账超宽限窗口即作废：绝不无限期吞帧（10min 窗口外）', async () => {
    vi.useFakeTimers();
    try {
      const { h, turnPromise } = await startTurnAfterEffortTimeout();
      await vi.advanceTimersByTimeAsync(600_001);
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await turnPromise;
      expect(turnEnded(h.events)).toHaveLength(1); // 超窗 ⇒ 不吞
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 未超时的内部命令仍走单槽快路径（正常兼现，不登记挂账）', async () => {
    const h = makeTurnHarness({ effort: 'high' });
    await h.session.start();
    const p = h.adapter.prompt('hi', undefined, 'max');
    await Promise.resolve();
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {}, result: 'ok' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(turnEnded(h.events)).toHaveLength(0);
    // 没登记过挂账 → 后续零用量 result 立即收尾，不被误吞。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p;
    expect(turnEnded(h.events)).toHaveLength(1);
    await h.adapter.dispose();
  });

  it('★ sendInternalCommand 兜底超时同样登记挂账（/goal clear 同族隐患）', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness();
      await h.session.start();
      const setP = h.adapter.setGoal!('目标');
      await Promise.resolve();
      h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-goal', model: 'm' }));
      await setP;
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      // clear 不自动回执 → 8s 兜底到点放行并登记挂账。
      const clearP = h.adapter.controlGoal!('clear');
      await Promise.resolve();
      expect(h.rawWrites.some((w) => w.includes('/goal clear'))).toBe(true);
      await vi.advanceTimersByTimeAsync(8_100);
      await clearP;
      // 挂账已生效：下一轮迟到的 /goal clear 回执被吞。
      const t = await h.startTurn('after clear');
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      expect(turnEnded(h.events)).toHaveLength(1); // 仅首轮 goal 注入回合，新回合仍未收尾
      expect(t.isActive()).toBe(true);
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await t.promise;
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 换代 spawn / dispose 清空挂账（跨代不认账）', async () => {
    vi.useFakeTimers();
    try {
      const { h, turnPromise } = await startTurnAfterEffortTimeout();
      // 模拟旧进程退出后再启新代（spawnProcess 清空 staleInternalResults）。
      h.session.process()!.emitExit(1, null);
      await turnPromise;
      const t2 = await h.startTurn('next gen', 'max'); // 已 appliedEffort=max 不重发 /effort，只 trigger spawn
      expect(h.session.spawnCalls).toHaveLength(2);
      h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
      await t2.promise;
      // 两轮各自收尾（第二轮不被上一代残留挂账误吞）。
      expect(turnEnded(h.events)).toHaveLength(2);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 内部 /effort 排在 resume 残留 task-notification 之后（queued）：前序 result 不得抢兑现，杜绝 0.02s 假回合', async () => {
    const h = makeTurnHarness({ effort: 'high', resumeSessionId: 'resume-old' });
    await h.session.start();
    const p = h.adapter.prompt('继续处理中断的任务，从上次中断处接着完成。', undefined, 'max');
    await Promise.resolve();
    const effortReq = h.written.find((w) => w.type === 'user');
    const effortUuid = String(effortReq?.uuid ?? '');
    expect(effortUuid).toBeTruthy();

    // CLI 正在排空 resume 残留的 task-notification，先回告 /effort 处于 queued。
    h.as.handleLine(line({ type: 'command_lifecycle', command_uuid: effortUuid, state: 'queued', session_id: 'resume-old' }));
    // 前序 task-notification 结束发出 result（无 local_command）：不得抢先兑现 /effort。
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 0,
      duration_ms: 12,
      result: 'No response requested.',
      usage: {},
    }));
    await Promise.resolve();
    await Promise.resolve();
    // 用户正文此时尚未写出到 stdin，也未产出任何幽灵 turn.ended。
    expect(h.rawWrites.some((w) => w.includes('继续处理中断的任务'))).toBe(false);
    expect(turnEnded(h.events)).toHaveLength(0);

    // 接着 CLI 开始并完成真正的 /effort max。
    h.as.handleLine(line({ type: 'command_lifecycle', command_uuid: effortUuid, state: 'started', session_id: 'resume-old' }));
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      local_command: 'effort',
      num_turns: 0,
      duration_ms: 15,
      result: 'Set effort level to max (this session only)',
      usage: {},
    }));
    await Promise.resolve();
    await Promise.resolve();

    // 此时用户正文才真正写出，且无 15ms 幽灵 turn.ended。
    expect(h.rawWrites.some((w) => w.includes('继续处理中断的任务'))).toBe(true);
    expect(turnEnded(h.events)).toHaveLength(0);

    // 用户真实回合完成。
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '继续执行中' } } }));
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      duration_ms: 62_000,
      usage: { input_tokens: 1_000, output_tokens: 120 },
    }));
    await p;
    const ended = turnEnded(h.events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.durationMs).toBe(62_000);
    await h.adapter.dispose();
  });

  it('★ 无 command_lifecycle 时：前序非 local_command 抢先放行后，迟到的 local_command:"effort" 仍被精准吞掉（用户手输 /effort 不受影响）', async () => {
    const h = makeTurnHarness({ effort: 'high' });
    await h.session.start();
    const p = h.adapter.prompt('普通提问正文', undefined, 'max');
    await Promise.resolve();

    // 模拟旧通道/竞态下某条不带 local_command 的空 result 抢先兑现了 /effort（不触发超时）。
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, usage: {} }));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.rawWrites.some((w) => w.includes('普通提问正文'))).toBe(true);

    // 真正的 /effort result（带 local_command:'effort', 15ms）在普通提问零活动期到达 → 必须被吞掉！
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      local_command: 'effort',
      num_turns: 0,
      duration_ms: 15,
      result: 'Set effort level to max',
      usage: {},
    }));
    expect(turnEnded(h.events)).toHaveLength(0);

    // 普通提问真实完成。
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      duration_ms: 3_200,
      usage: { input_tokens: 500, output_tokens: 40 },
    }));
    await p;
    expect(turnEnded(h.events)).toHaveLength(1);
    expect(turnEnded(h.events)[0]!.durationMs).toBe(3_200);

    // 用户显式手输 /effort low：activePromptSlashCommand === 'effort'，不得被误吞。
    const manual = h.adapter.prompt('/effort low');
    await Promise.resolve();
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      local_command: 'effort',
      num_turns: 0,
      duration_ms: 9,
      result: 'Set effort level to low',
      usage: {},
    }));
    await manual;
    expect(turnEnded(h.events)).toHaveLength(2);
    await h.adapter.dispose();
  });

  it('★ reconcileEffort 回落档串行等待完成，不与后续用户正文竞态', async () => {
    const h = makeTurnHarness({ effort: 'high' });
    await h.session.start();
    const p = h.adapter.prompt('用户正文', undefined, 'xhigh');
    await Promise.resolve();
    expect(h.rawWrites.some((w) => w.includes('/effort xhigh'))).toBe(true);

    // 引擎拒绝 xhigh，要求回落到 high。
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      local_command: 'effort',
      num_turns: 0,
      duration_ms: 10,
      result: 'Invalid argument: xhigh. Valid options are: low|medium|high|max',
      usage: {},
    }));
    await Promise.resolve();
    await Promise.resolve();

    // 必须先发回落 /effort high，且此时用户正文尚未抢跑写出。
    expect(h.rawWrites.some((w) => w.includes('/effort high'))).toBe(true);
    expect(h.rawWrites.some((w) => w.includes('用户正文'))).toBe(false);

    // 回落 /effort high 完成后，才写出用户正文。
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      local_command: 'effort',
      num_turns: 0,
      duration_ms: 8,
      result: 'Set effort level to high',
      usage: {},
    }));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.rawWrites.some((w) => w.includes('用户正文'))).toBe(true);
    expect(turnEnded(h.events)).toHaveLength(0);

    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1_500, usage: { input_tokens: 100, output_tokens: 20 } }));
    await p;
    expect(turnEnded(h.events)).toHaveLength(1);
    expect(turnEnded(h.events)[0]!.durationMs).toBe(1_500);
    await h.adapter.dispose();
  });
});

// ------------------------------------------------- agents-init 回执证据档不假降级

/**
 * 同族缺陷锚点（同日实测日志）：`syncAgentsInit` 的 5s 兜底定时器在**成功回执
 * 到达时没有 clear** —— 回执 3s 后定时器照常火灾，再发一条 `degraded: true` 的
 * `subagents.update`，把刚拿到的 ack 证据档覆盖成 assumed。
 * 实测：19:08:27.817 acknowledged → 19:08:31.448 ack timeout (treated as delivered)。
 */
describe('ClaudeAdapter agents initialize 证据档（ack 不被超时假降级）', () => {
  it('★ 成功回执后撤掉 5s 兜底定时器：不再补发 degraded 帧', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness({ subagentRoles: [{ slug: 'coder', description: '写代码' }] });
      await h.session.start();
      const initReq = h.written.find((w) => w.type === 'control_request' && (w.request as Json | undefined)?.subtype === 'initialize');
      expect(initReq).toBeTruthy();
      const requestId = String(initReq!.request_id);

      // 引擎回执 success（真机 3.3s 后到达）。
      h.as.handleLine(line({ type: 'control_response', response: { subtype: 'success', request_id: requestId } }));

      // 越过原 5s 兜底点：不得再冒出 degraded 帧。
      vi.advanceTimersByTime(6_000);
      const subs = h.events.filter((e) => e.type === 'subagents.update') as Array<{ degraded?: boolean }>;
      expect(subs).toHaveLength(1);
      expect(subs[0]!.degraded).toBe(false);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 无回执时兜底照常兑现（degraded=true，功能不回退）', async () => {
    vi.useFakeTimers();
    try {
      const h = makeTurnHarness({ subagentRoles: [{ slug: 'coder', description: '写代码' }] });
      await h.session.start();
      vi.advanceTimersByTime(6_000);
      const subs = h.events.filter((e) => e.type === 'subagents.update') as Array<{ degraded?: boolean }>;
      expect(subs).toHaveLength(1);
      expect(subs[0]!.degraded).toBe(true);
      await h.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ClaudeAdapter 进程退出终态 / reset 接续 / 超时后 result 进携带池 / 跨回合卡片 turnId 回归', () => {
  it('★ 进程意外退出时：finishTurn 不得先发 idle 再发 error，终态锁定 error', async () => {
    const h = makeTurnHarness();
    await h.session.start();
    h.events.length = 0;
    const t = await h.startTurn('hi');
    h.session.process()!.emitExit(1, null);
    await t.promise;

    const statuses = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'session.status' }> => e.type === 'session.status')
      .map((e) => e.status);
    expect(statuses).not.toContain('idle');
    expect(statuses.at(-1)).toBe('error');
    const ends = h.events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('error');
    await h.adapter.dispose();
  });

  it('★ 自发注入回合期间发生 conversation_reset：先结清 turnSettlement 再切 idle，后续自发 init+assistant 不丢正文', async () => {
    const h = makeTurnHarness();
    await h.session.start();
    const t1 = await h.startTurn('init');
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's1' }));
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '旧自发正文' } } }));
    h.as.handleLine(line({ type: 'conversation_reset', new_conversation_id: 'conv-after-injected', trigger: 'clear' }));
    h.as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's2' }));
    h.as.handleLine(line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '重置后自发正文' } } }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));

    const texts = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
      .map((e) => e.text);
    expect(texts).toContain('重置后自发正文');
    // T1 (init) + T2 (cancelled by conversation_reset) + T3 (post-reset init+result) = 3 distinct settled turns
    expect(h.events.filter((e) => e.type === 'turn.ended')).toHaveLength(3);
    await h.adapter.dispose();
  });

  it('★ 回合已结算后迟到的 result：已推进的累计基线差额转入 takeBackgroundUsage，不凭空蒸发', async () => {
    const h = makeTurnHarness();
    await h.session.start();
    const t = await h.startTurn('t1');
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      usage: { input_tokens: 100, output_tokens: 20 },
      modelUsage: { 'claude-sonnet-4-6': { inputTokens: 100, cacheReadInputTokens: 0, outputTokens: 20 } },
    }));
    await t.promise;

    // 模拟 watchdog/cancel 结算后再到达的孤立 result（带 300 in / 50 out 增量）。
    h.as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      usage: { input_tokens: 300, output_tokens: 50 },
      modelUsage: { 'claude-sonnet-4-6': { inputTokens: 400, cacheReadInputTokens: 0, outputTokens: 70 } },
    }));

    expect(h.adapter.takeBackgroundUsage()).toMatchObject({
      inputTokens: 300,
      outputTokens: 50,
    });
    expect(h.adapter.takeBackgroundUsage()).toBeUndefined();
    await h.adapter.dispose();
  });

  it('★ T1 打开的后台任务跨越到 T2 后才进度与收卡：所有 tool.upsert 保留 T1 出生 turnId', async () => {
    const h = makeTurnHarness();
    await h.session.start();

    const t1 = await h.startTurn('turn 1');
    h.as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'bash-t1',
          name: 'Bash',
          input: { command: 'sleep 30', run_in_background: true },
        }],
      },
    }));
    h.as.handleLine(line({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'bash-t1', content: 'Command running in background', is_error: false }],
      },
    }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    const t1TurnId = (h.events.find((e) => e.type === 'turn.started') as Extract<EngineEvent, { type: 'turn.started' }>).turnId;

    const t2 = await h.startTurn('turn 2');
    h.as.handleLine(line({ type: 'tool_progress', tool_use_id: 'bash-t1', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 12 }));
    h.as.handleLine(line({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-bash-1',
      tool_use_id: 'bash-t1',
      status: 'completed',
      summary: 'done',
    }));
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t2.promise;

    const cardFrames = upserts(h.events).filter((e) => e.toolCallId === 'bash-t1');
    expect(cardFrames.length).toBeGreaterThanOrEqual(3);
    expect(cardFrames.every((e) => e.turnId === t1TurnId)).toBe(true);
    expect(cardFrames.at(-1)?.status).toBe('completed');
    await h.adapter.dispose();
  });

  it('真实 spawn（非 createProcess 替身）触发 Linux 子进程 cgroup 隔离', async () => {
    spawnIsolationMocks.isolate.mockClear();
    const fakeProc = Object.assign(new EventEmitter(), {
      pid: 9901,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      killed: false,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    spawnIsolationMocks.spawnOverride = () => fakeProc;
    const adapter = new ClaudeAdapter({ cwd: '.', cliEntry: __filename, turnTimeoutMin: 0 }, () => undefined);
    try {
      await adapter.start();
      expect(spawnIsolationMocks.isolate).toHaveBeenCalledWith({
        pid: 9901,
        kind: 'engine-session',
        tag: 'claude',
      });
    } finally {
      spawnIsolationMocks.spawnOverride = undefined;
      await adapter.dispose();
    }
  });

  it('P1-1: 旧回合阻断重试的 cancel 延迟失败时若已进入新回合，绝不强杀子进程误伤新回合', async () => {
    const h = makeTurnHarness();
    const proc = h.session.process();
    const t1 = await h.startTurn('turn-1');
    const liveProc = proc ?? h.session.process()!;
    const killSpy = vi.spyOn(liveProc, 'kill');

    let rejectCancel!: (err: Error) => void;
    vi.spyOn(h.adapter, 'cancel').mockImplementationOnce(
      () =>
        new Promise<void>((_res, rej) => {
          rejectCancel = rej;
        }),
    );

    h.as.handleLine(
      line({
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 5,
        error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
        error_status: 429,
      }),
    );
    await vi.waitFor(() => expect(rejectCancel).toBeDefined());

    // 旧回合 1 先收尾，开启新回合 2
    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    const t2 = await h.startTurn('turn-2');
    // 旧回合 1 的 cancel 迟到 reject → 不得强杀新回合 2 所在子进程
    rejectCancel(new Error('stale claude cancel failed'));
    await new Promise((r) => setTimeout(r, 15));
    expect(killSpy).not.toHaveBeenCalled();

    h.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t2.promise;

    // Round-5 P2: 非 escalate 入口直接收到过期 turnId 时必须先判 isTargetActive() 拒绝，不得误取消正在运行的新回合
    const hStaleEntry = makeTurnHarness();
    const cancelEntrySpy = vi.spyOn(hStaleEntry.adapter, 'cancel');
    const tFresh1 = await hStaleEntry.startTurn('turn-1');
    hStaleEntry.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await tFresh1.promise;
    const tFresh2 = await hStaleEntry.startTurn('turn-2');
    const sysRouterHost = (
      hStaleEntry.adapter as unknown as {
        systemRouter: { host: { abortBlockedRetry?: (turnId: number, opts?: { escalate?: boolean }) => Promise<void> } };
      }
    ).systemRouter.host;
    // 当前活跃回合是 turnId=2；以过期 turnId=1 直接调用非 escalate 入口不得触发 cancel()
    await sysRouterHost.abortBlockedRetry?.(1);
    expect(cancelEntrySpy).not.toHaveBeenCalled();
    hStaleEntry.as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await tFresh2.promise;
    await hStaleEntry.adapter.dispose();
    await h.adapter.dispose();
  });
});
