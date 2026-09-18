/**
 * ClaudeAdapter subagent roles（initialize.agents）单测：
 *   - spawn 后同步下发控制帧（零配置则零帧）
 *   - setSubagentModels 记账并广播 pending
 *   - initialize 成功/失败 control_response 清 pending（degraded 语义）
 * 不落真实子进程：fake child 的 stdin.write 捕获上行帧。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, ResolvedSubagentDef } from '@shared/types';
import { ClaudeAdapter } from './ClaudeAdapter';

// CLAUDE_CODE_SUBAGENT_MODEL 语义版本门（2.1.251 起 override→default，见
// resolveClaude.claudeSubagentModelOverridesAll）做成可控桩：真值依赖本机
// claude 版本探测，单测不落真实 CLI；默认 true（旧语义）保持既有断言确定。
const gate = vi.hoisted(() => ({ overridesAll: true }));
vi.mock('./resolveClaude', async (importActual) => ({
  ...(await importActual<typeof import('./resolveClaude')>()),
  claudeSubagentModelOverridesAll: () => gate.overridesAll,
}));

type Json = Record<string, unknown>;

/** 回合进行态（手动 arm，见 armRealTurn —— 不经真实 spawn 即可让 result 真正收尾）。 */
type TurnState = {
  promptActive: boolean;
  turnDone: (() => void) | undefined;
  turnId: number;
  injectedTurnActive: boolean;
};

interface FakeChild {
  stdin: { write(s: string): boolean };
  pid?: number;
  kill?(): void;
}

function make(defs: ResolvedSubagentDef[]) {
  const events: EngineEvent[] = [];
  const written: Json[] = [];
  const child: FakeChild = { stdin: { write: (s) => { written.push(JSON.parse(s) as Json); return true; } } };
  const adapter = new ClaudeAdapter({ cwd: '.', subagentRoles: defs }, (e) => events.push(e));
  (adapter as unknown as { child: FakeChild }).child = child;
  const priv = adapter as unknown as {
    syncAgentsInit(): void;
    handleLine(line: string): void;
    setSubagentModels(d: ResolvedSubagentDef[]): void;
  };
  return { adapter, events, written, priv };
}

const explorer: ResolvedSubagentDef = { slug: 'explorer', description: '只读探索', prompt: 'prompt', tools: ['Read', 'Grep'], model: 'haiku' };

describe('ClaudeAdapter subagent roles', () => {
  it('spawn 后同步下发 initialize.agents（model/tools 进帧，inherit 省略）', () => {
    const { events, written, priv, adapter } = make([explorer]);
    priv.syncAgentsInit();
    const frame = written.find((w) => w.type === 'control_request' && String(w.request_id).startsWith('agents-init-'));
    expect(frame).toBeTruthy();
    expect(frame?.request).toMatchObject({ subtype: 'initialize', agents: { explorer: { description: '只读探索', prompt: 'prompt', tools: ['Read', 'Grep'], model: 'haiku' } } });
    expect(events.some((e) => e.type === 'subagents.update' && e.applied)).toBe(false);
    void adapter.dispose();
  });

  it('空 defs = 零配置零帧', () => {
    const { written, priv, adapter } = make([]);
    priv.syncAgentsInit();
    expect(written).toHaveLength(0);
    void adapter.dispose();
  });

  it('setSubagentModels 广播 pending；success 回执清 pending', () => {
    const { events, written, priv, adapter } = make([explorer]);
    priv.syncAgentsInit();
    const requestId = (written.find((w) => w.type === 'control_request') as Json).request_id as string;
    priv.setSubagentModels([{ ...explorer, model: 'opus' }]);
    expect(events.some((e) => e.type === 'subagents.update' && e.applied === false)).toBe(true);
    priv.handleLine(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId } }));
    expect(events.some((e) => e.type === 'subagents.update' && e.applied === true)).toBe(true);
    void adapter.dispose();
    });

    it('error 回执 degraded 清 pending 并给系统公告', () => {
      const { events, written, priv, adapter } = make([explorer]);
      priv.syncAgentsInit();
      const requestId = (written.find((w) => w.type === 'control_request') as Json).request_id as string;
      priv.handleLine(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'unsupported' } }));
      expect(events.some((e) => e.type === 'subagents.update' && e.applied === true && e.degraded === true)).toBe(true);
      expect(events.some((e) => e.type === 'system.notice')).toBe(true);
      void adapter.dispose();
    });

      it('顶层 tool_use_result 结构化报告写入卡片 model/stats', async () => {
      const { events, priv, adapter } = make([explorer]);
      priv.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: 'probe', subagent_type: 'explorer' } }] } }));
      priv.handleLine(JSON.stringify({
        type: 'user',
        tool_use_result: {
          status: 'completed',
          agentId: 'a1',
          agentType: 'explorer',
          content: [{ type: 'text', text: 'PROBE_OK' }],
          resolvedModel: 'claude-haiku-4-5',
          totalTokens: 123,
          totalDurationMs: 456,
          totalToolUseCount: 1,
        },
        message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: 'PROBE_OK' }] },
      }));
      await new Promise((r) => setTimeout(r, 600));
      const ups = events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'task-1');
      const close = ups.find((e) => e.status === 'completed');
      expect(close?.content?.subagent).toMatchObject({ model: 'claude-haiku-4-5', agentType: 'explorer' });
      expect(close?.content?.subagent?.stats).toMatchObject({ totalTokens: 123, totalDurationMs: 456, totalToolUseCount: 1 });
      await adapter.dispose();
    });

    it('转发消息自带 message.model → 运行中即以增量帧点亮模型徽标', async () => {
      // 实测：子代理转发的 assistant 消息带 message.model（如 stealth/union-alpha），
      // 比收卡时的 tool_use_result.resolvedModel 早得多 —— 卡还在跑就能显示模型。
      const { events, priv, adapter } = make([explorer]);
      priv.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-m', name: 'Agent', input: { description: '复核', prompt: '看代码' } }] } }));
      const forwarded = JSON.stringify({ type: 'assistant', parent_tool_use_id: 'agent-m', message: { model: 'stealth/union-alpha', content: [{ type: 'text', text: '子代理正文' }] } });
      priv.handleLine(forwarded);
      const ups = events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'agent-m');
      // 专属的元数据帧（只带 subagent、无 progress）：不二次收敛卡片状态（不带 status）。
      const metaFrames = ups.filter((e) => e.content?.subagent?.model === 'stealth/union-alpha' && !e.content?.progress);
      expect(metaFrames).toHaveLength(1);
      expect(metaFrames[0]?.status).toBeUndefined();
      // 卡未收口前模型已可见（进度帧也会带上卡内元数据 —— 与专属帧双通道）。
      expect(ups.some((e) => e.content?.subagent?.model === 'stealth/union-alpha')).toBe(true);
      expect(ups.some((e) => e.status === 'completed')).toBe(false);
      // 同模型重复到达不重复发专属帧。
      priv.handleLine(forwarded);
      expect(ups.filter((e) => e.content?.subagent?.model === 'stealth/union-alpha' && !e.content?.progress)).toHaveLength(1);
      await adapter.dispose();
    });

    it('后台子代理：通知先收卡，迟到的 AgentOutput 仍补挂模型与真实统计', async () => {
      // 实测 2.1.259（第三方端点）帧序：task_started → task_notification（收卡删卡，
      // 其 usage 恒 0/0）→ **之后**才到 Agent 工具自身的 tool_result（resolvedModel
      // 与真实 token 只在这里）。补挂必须仍然发生，且不得带 status 二次收敛卡片。
      const { events, priv, adapter } = make([]);
      priv.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '回复 OK', prompt: '只回复 OK', subagent_type: 'general-purpose' } }] } }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'agent-1', is_backgrounded: true }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 't1', tool_use_id: 'agent-1', status: 'completed', summary: 'OK', usage: { total_tokens: 0, tool_uses: 0, duration_ms: 7812 } }));
      priv.handleLine(JSON.stringify({
        type: 'user',
        tool_use_result: {
          status: 'completed', agentId: 'a1', agentType: 'general-purpose',
          content: [{ type: 'text', text: 'OK' }],
          resolvedModel: 'union-alpha[262k][1m]',
          totalTokens: 15250, totalDurationMs: 7813, totalToolUseCount: 0,
        },
        message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'OK' }] },
      }));
      await new Promise((r) => setTimeout(r, 600));
      const ups = events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'agent-1');
      const late = ups.filter((e) => e.status === undefined && e.content?.subagent?.model).at(-1);
      expect(late?.content?.subagent).toMatchObject({ model: 'union-alpha[262k][1m]', agentType: 'general-purpose' });
      // 统计以迟到报告为准（通知自带的 0 token 被真实 15250 覆盖）。
      expect(late?.content?.subagent?.stats).toMatchObject({ totalTokens: 15250, totalDurationMs: 7813 });
      // 补挂帧本身不带 status（元数据帧不二次收敛）；其后仍按既有普通工具收卡
      // 路径补一条 completed（该帧不带 subagent，不会回写元数据）。
      const afterNotify = ups.slice(ups.findIndex((e) => e.status === 'completed') + 1);
      expect(afterNotify.map((e) => e.status)).toEqual([undefined, 'completed']);
      expect(afterNotify[1]?.content?.subagent).toBeUndefined();
      await adapter.dispose();
    });

    it('迟到报告只带部分字段：已有统计与类别不被清空，逐字段覆盖', async () => {
      // 通知已给出统计 {125, 7800, 2}；迟到报告**只有** resolvedModel。
      const { events, priv, adapter } = make([]);
      priv.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-2', name: 'Agent', input: { description: '审计', prompt: '审计', subagent_type: 'explorer' } }] } }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 't2', tool_use_id: 'agent-2' }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 't2', tool_use_id: 'agent-2', status: 'completed', summary: '完成', usage: { total_tokens: 125, tool_uses: 2, duration_ms: 7800 } }));
      priv.handleLine(JSON.stringify({
        type: 'user',
        tool_use_result: { status: 'completed', content: [{ type: 'text', text: 'OK' }], resolvedModel: 'claude-haiku-4-5' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'agent-2', content: 'OK' }] },
      }));
      await new Promise((r) => setTimeout(r, 600));
      const late = events
        .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'agent-2' && e.status === undefined && !!e.content?.subagent)
        .at(-1);
      // 模型来自迟到报告；统计沿用通知值（不清空、不被 undefined 覆写）。
      expect(late?.content?.subagent).toMatchObject({
        model: 'claude-haiku-4-5',
        stats: { totalTokens: 125, totalDurationMs: 7800, totalToolUseCount: 2 },
      });
      await adapter.dispose();
    });

    it('迟到报告的显式 0 视为有效值，覆盖通知里的非零统计', async () => {
      const { events, priv, adapter } = make([]);
      priv.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-3', name: 'Agent', input: { description: '审计', prompt: '审计' } }] } }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 't3', tool_use_id: 'agent-3' }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 't3', tool_use_id: 'agent-3', status: 'completed', summary: '完成', usage: { total_tokens: 999, tool_uses: 9, duration_ms: 9000 } }));
      priv.handleLine(JSON.stringify({
        type: 'user',
        tool_use_result: { status: 'completed', content: [{ type: 'text', text: 'OK' }], resolvedModel: 'union-alpha[262k][1m]', totalTokens: 0, totalToolUseCount: 0, totalDurationMs: 7813 },
        message: { content: [{ type: 'tool_result', tool_use_id: 'agent-3', content: 'OK' }] },
      }));
      await new Promise((r) => setTimeout(r, 600));
      const late = events
        .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'agent-3' && e.status === undefined && !!e.content?.subagent)
        .at(-1);
      expect(late?.content?.subagent?.stats).toMatchObject({ totalTokens: 0, totalToolUseCount: 0, totalDurationMs: 7813 });
      await adapter.dispose();
    });

    // 「迟到报告台账」生命周期边界（收卡删卡后靠它补挂模型/统计，见 closedSubagentToolUses）。
    const closeAgentCard = (priv: { handleLine(l: string): void }, n: number): void => {
      const id = `agent-${n}`;
      priv.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { description: '复核', prompt: '看' } }] } }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: `t-${n}`, tool_use_id: id, is_backgrounded: true }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: `t-${n}`, tool_use_id: id, status: 'completed', summary: '报告' }));
    };
    const lateReport = (id: string, model: string): string =>
      JSON.stringify({
        type: 'user',
        tool_use_result: { status: 'completed', content: [{ type: 'text', text: 'OK' }], resolvedModel: model },
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'OK' }] },
      });
    /** 手动 arm 一个**真实在途回合**（同 ClaudeAdapter.test.ts 的 armTurn：直调
     *  handleLine，不经真实 spawn）—— 空闲态收到的 result 会被 finishTurn 提前返回，
     *  那样测不出「跨回合边界」。 */
    const armRealTurn = (t: TurnState): void => {
      t.promptActive = true;
      if (t.turnId < 1) t.turnId = 1;
      t.turnDone = () => {
        t.turnDone = undefined;
        t.promptActive = false;
      };
    };
    const modelFrames = (events: EngineEvent[]) =>
      events
        .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert')
        .map((e) => [e.toolCallId, e.content?.subagent?.model] as const)
        .filter(([, m]) => m != null);

    it('迟到报告台账上限 64 逐出最旧：第 65 张卡后首张的迟到报告不再补挂', async () => {
      const { events, priv, adapter } = make([]);
      for (let i = 1; i <= 65; i++) closeAgentCard(priv, i);
      priv.handleLine(lateReport('agent-1', 'model-old'));
      priv.handleLine(lateReport('agent-65', 'model-new'));
      const frames = modelFrames(events);
      expect(frames.some(([id, m]) => id === 'agent-1' && m === 'model-old')).toBe(false);
      expect(frames.some(([id, m]) => id === 'agent-65' && m === 'model-new')).toBe(true);
      await adapter.dispose();
    });

    it('迟到报告跨真实回合边界仍补挂：通知收卡 → 接续回合收尾 → 迟到报告落到新回合', async () => {
      const { events, priv, adapter } = make([]);
      const t = adapter as unknown as TurnState;
      armRealTurn(t);
      priv.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-x', name: 'Agent', input: { description: '复核', prompt: '看', run_in_background: true } }] } }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 't-x', tool_use_id: 'agent-x', is_backgrounded: true }));
      priv.handleLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-x', content: 'Async agent launched successfully. Task ID: t-x' }] } }));
      priv.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
      expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(0); // 后台在跑 → 挂起不判终
      // 通知收卡（登记迟到报告台账）+ CLI 自起的接续回合。
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 't-x', tool_use_id: 'agent-x', status: 'completed', summary: '报告' }));
      priv.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1' }));
      armRealTurn(t); // 接续回合在途
      priv.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
      expect(events.filter((e) => e.type === 'turn.ended').length).toBeGreaterThanOrEqual(1); // 真收尾
      // 下一回合里的迟到报告：仍绑原 toolCallId，落到新回合，且不带 status。
      const nextTurn = t.turnId + 1;
      t.turnId = nextTurn;
      armRealTurn(t);
      priv.handleLine(lateReport('agent-x', 'model-cross'));
      const frames = modelFrames(events).filter(([, m]) => m === 'model-cross');
      expect(frames).toHaveLength(1);
      expect(frames[0]?.[0]).toBe('agent-x');
      const meta = events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'agent-x' && e.content?.subagent?.model === 'model-cross')[0];
      expect(meta?.status).toBeUndefined();
      expect(meta?.turnId).toBe(nextTurn);
      await adapter.dispose();
    });

    it('会话销毁清空迟到报告台账', async () => {
      const { priv, adapter } = make([]);
      closeAgentCard(priv, 9);
      const internals = adapter as unknown as { closedSubagentToolUses: Map<string, unknown> };
      expect(internals.closedSubagentToolUses.size).toBe(1);
      await adapter.dispose();
      expect(internals.closedSubagentToolUses.size).toBe(0);
    });

  it('全局 env 覆盖检测（<2.1.251 旧语义）：有具体模型时 emit conflict', () => {
      const prev = process.env.CLAUDE_CODE_SUBAGENT_MODEL;
      process.env.CLAUDE_CODE_SUBAGENT_MODEL = 'sonnet';
      try {
        const { events, adapter } = make([explorer]);
        expect(events.some((e) => e.type === 'subagents.conflict' && e.active === true && e.env === 'CLAUDE_CODE_SUBAGENT_MODEL')).toBe(true);
        void adapter.dispose();
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;
        else process.env.CLAUDE_CODE_SUBAGENT_MODEL = prev;
      }
    });

    it('全局 env 语义变更（≥2.1.251 仅作默认）：不再 emit 覆盖冲突', () => {
      gate.overridesAll = false;
      const prev = process.env.CLAUDE_CODE_SUBAGENT_MODEL;
      process.env.CLAUDE_CODE_SUBAGENT_MODEL = 'sonnet';
      try {
        const { events, adapter } = make([explorer]);
        expect(events.some((e) => e.type === 'subagents.conflict' && e.active === true)).toBe(false);
        void adapter.dispose();
      } finally {
        gate.overridesAll = true;
        if (prev === undefined) delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;
        else process.env.CLAUDE_CODE_SUBAGENT_MODEL = prev;
      }
    });

  });
