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
