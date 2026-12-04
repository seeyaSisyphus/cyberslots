/**
 * ClaudeAdapter 中断与收尾不变量回归锚点。
 *
 * 接入真实 TurnInvariantMonitor 验证以下场景不产生任何 runtime invariant 违例
 * （`tool.in-progress-at-turn-end` / `permission.blocking-mismatch`）：
 *   1. 工具运行中 + 挂起 can_use_tool 审批 → 用户点停止（adapter.cancel()）→ aborted_tools 收尾
 *   2. 工具运行中 + 挂起 can_use_tool 审批 → CLI 直接 aborted_tools 收尾（未先调 cancel）
 *   3. 工具运行中 + 挂起 can_use_tool 审批 → 子进程强杀退出（emitExit(null, 'SIGTERM')）
 *   4. 正常 end_turn 下 run_in_background=true 的后台 Bash 卡不被误扫为 canceled/failed（防提前收敛）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { MemoryChildProcess } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { compatAudit } from '../compatAudit';
import { CLAUDE_PROTOCOL_PROFILE } from '../plugins/claude.plugin';
import { TurnInvariantMonitor, type TurnInvariantViolation } from '../turnInvariantMonitor';
import { ClaudeAdapter } from './ClaudeAdapter';

type Json = Record<string, unknown>;

const line = (ev: Json): string => JSON.stringify(ev);

interface Harness {
  adapter: ClaudeAdapter;
  events: EngineEvent[];
  violations: TurnInvariantViolation[];
  process: () => MemoryChildProcess | undefined;
  startTurn: (text?: string) => Promise<{ promise: Promise<void> }>;
  handleLine: (raw: string) => void;
  dispose: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

async function makeMonitoredAdapter(): Promise<Harness> {
  const events: EngineEvent[] = [];
  const violations: TurnInvariantViolation[] = [];
  let child: MemoryChildProcess | undefined;
  const monitor = new TurnInvariantMonitor({
    consoleHighlight: false,
    steerProfile: CLAUDE_PROTOCOL_PROFILE.steer,
    usageTimingProfile: CLAUDE_PROTOCOL_PROFILE.usage.timing,
    onRuntimeViolation: (_sessionId, _engine, violation) => {
      violations.push(violation);
    },
  });

  const adapter = new ClaudeAdapter(
    {
      cwd: '.',
      cliEntry: 'fake-claude',
      turnTimeoutMin: 0,
      createProcess: (opts) => {
        const proc = new MemoryChildProcess(opts.command, opts.args);
        child = proc;
        proc.stdin.on('data', (chunk: string) => {
          for (const raw of chunk.split(/\r?\n/)) {
            if (!raw.trim()) continue;
            try {
              const msg = JSON.parse(raw) as Json;
              if (
                msg.type === 'control_request' &&
                typeof msg.request_id === 'string' &&
                (msg.request as Json | undefined)?.subtype === 'initialize'
              ) {
                proc.pushStdoutJson({
                  type: 'control_response',
                  response: { subtype: 'success', request_id: msg.request_id, response: {} },
                });
              }
            } catch {
              /* ignore non-json test data */
            }
          }
        });
        return proc;
      },
    },
    (event) => {
      events.push(event);
      monitor.observe('sess-1', 'claude', event);
    },
  );

  await adapter.start();

  const dispose = async (): Promise<void> => {
    await adapter.dispose();
    monitor.dispose();
  };
  cleanups.push(dispose);

  return {
    adapter,
    events,
    violations,
    process: () => child,
    startTurn: async (text = 'go') => {
      const promise = adapter.prompt(text);
      await Promise.resolve();
      await Promise.resolve();
      return { promise };
    },
    handleLine: (raw) => adapter.ingestStreamLine(raw),
    dispose,
  };
}

beforeEach(() => {
  vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('ClaudeAdapter 中断与回合收尾不变量', () => {
  it('用户点停止（cancel + aborted_tools）清理挂起权限与前台工具卡，零不变量违例', async () => {
    const h = await makeMonitoredAdapter();
    const turn = await h.startTurn();

    h.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'call_bash_1', name: 'Bash', input: { command: 'ls -la' } }] },
    }));
    h.handleLine(line({
      type: 'control_request',
      request_id: 'cli-req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls -la' } },
    }));
    const permReq = h.events.find((e) => e.type === 'permission.request') as Extract<EngineEvent, { type: 'permission.request' }>;
    expect(permReq).toBeDefined();

    await h.adapter.cancel();
    expect(h.events.some((e) => e.type === 'permission.resolved' && e.requestId === permReq.requestId)).toBe(true);

    h.handleLine(line({
      type: 'result',
      subtype: 'success',
      terminal_reason: 'aborted_tools',
      usage: {},
    }));
    await turn.promise;

    const toolSettleIdx = h.events.findIndex(
      (e) => e.type === 'tool.upsert' && e.toolCallId === 'call_bash_1' && e.status === 'canceled',
    );
    const turnEndedIdx = h.events.findIndex((e) => e.type === 'turn.ended');
    expect(toolSettleIdx).toBeGreaterThan(-1);
    expect(turnEndedIdx).toBeGreaterThan(toolSettleIdx);
    expect(h.events[turnEndedIdx]).toMatchObject({ type: 'turn.ended', stopReason: 'interrupted' });
    expect(h.events.at(-1)).toMatchObject({ type: 'session.status', status: 'idle' });
    expect(h.violations).toEqual([]);
  });

  it('未先调 cancel 直接收到 aborted_tools 时也清掉挂起权限与前台工具卡，零不变量违例', async () => {
    const h = await makeMonitoredAdapter();
    const turn = await h.startTurn();

    h.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'call_edit_1', name: 'Edit', input: { file_path: 'a.ts' } }] },
    }));
    h.handleLine(line({
      type: 'control_request',
      request_id: 'cli-req-2',
      request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'a.ts' } },
    }));
    const permReq = h.events.find((e) => e.type === 'permission.request') as Extract<EngineEvent, { type: 'permission.request' }>;

    h.handleLine(line({
      type: 'result',
      subtype: 'success',
      terminal_reason: 'aborted_tools',
      usage: {},
    }));
    await turn.promise;

    expect(h.events.some((e) => e.type === 'permission.resolved' && e.requestId === permReq.requestId)).toBe(true);
    const toolSettleIdx = h.events.findIndex(
      (e) => e.type === 'tool.upsert' && e.toolCallId === 'call_edit_1' && e.status === 'canceled',
    );
    const turnEndedIdx = h.events.findIndex((e) => e.type === 'turn.ended');
    expect(toolSettleIdx).toBeGreaterThan(-1);
    expect(turnEndedIdx).toBeGreaterThan(toolSettleIdx);
    expect(h.violations).toEqual([]);
  });

  it('子进程被强杀（SIGTERM exit）时清掉挂起权限与前台工具卡，零不变量违例', async () => {
    const h = await makeMonitoredAdapter();
    const turn = await h.startTurn();

    h.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'call_read_1', name: 'Read', input: { file_path: 'README.md' } }] },
    }));
    h.handleLine(line({
      type: 'control_request',
      request_id: 'cli-req-3',
      request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'README.md' } },
    }));
    const permReq = h.events.find((e) => e.type === 'permission.request') as Extract<EngineEvent, { type: 'permission.request' }>;

    h.process()!.emitExit(null, 'SIGTERM');
    await turn.promise;

    expect(h.events.some((e) => e.type === 'permission.resolved' && e.requestId === permReq.requestId)).toBe(true);
    const toolSettleIdx = h.events.findIndex(
      (e) => e.type === 'tool.upsert' && e.toolCallId === 'call_read_1' && e.status === 'failed',
    );
    const turnEndedIdx = h.events.findIndex((e) => e.type === 'turn.ended');
    expect(toolSettleIdx).toBeGreaterThan(-1);
    expect(turnEndedIdx).toBeGreaterThan(toolSettleIdx);
    expect(h.violations).toEqual([]);
  });

  it('正常 end_turn 下后台 Bash 卡保留运行态，不被误扫为 canceled 或 failed', async () => {
    const h = await makeMonitoredAdapter();
    const turn = await h.startTurn();

    h.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'call_bg_1', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] },
    }));
    h.handleLine(line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'call_bg_1', content: 'Running in background' }] },
    }));
    h.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 10, output_tokens: 5 },
      duration_ms: 20,
    }));
    await turn.promise;

    const bgEvents = h.events.filter(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'call_bg_1',
    );
    expect(bgEvents.some((e) => e.status === 'canceled' || e.status === 'failed')).toBe(false);
    expect(h.events.find((e) => e.type === 'turn.ended')).toMatchObject({
      type: 'turn.ended',
      stopReason: 'end_turn',
      backgroundPending: true,
    });
    expect(h.violations).toEqual([]);
  });
});
