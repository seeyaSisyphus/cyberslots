import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { log } from '../../log/logger';
import { createInvariantLedger, type TurnInvariantViolation } from '../turnInvariantLedger';
import { ANTIGRAVITY_BG_PENDING_TIMEOUT_MS } from './AntigravityAdapter';
import { FAKE_AGENT_SESSION_ID, createAntigravityHarness } from './fixtures/fakeAgent';

/**
 * 后台接续 pending 保鲜期（agy 专属：`ANTIGRAVITY_BG_PENDING_TIMEOUT_MS` 不得沿用 30s）。
 *
 * agy 的接续信号只来自本地转录落盘，而转录是「整步 DONE 才写一行」：父回合在末路子代理结清后
 * 用 xhigh 深度思考合成大报告时，生成期间 transcript_full.jsonl 零增长。保鲜期若沿用其他引擎
 * 唤醒即播 turn.started 的 30s，pending 会在父回合思考途中提前清零、停止轮询，汇总回复落盘时
 * 已无人监听 —— 子代理结果就「回来了但没接续」。
 */

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T) =>
  events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);

const transcriptFile = (geminiDir: string): string => {
  const logsDir = join(
    geminiDir,
    'antigravity-cli',
    'brain',
    FAKE_AGENT_SESSION_ID,
    '.system_generated',
    'logs',
  );
  mkdirSync(logsDir, { recursive: true });
  const file = join(logsDir, 'transcript_full.jsonl');
  writeFileSync(file, '', 'utf8');
  return file;
};

const systemMessageLine = (childId: string): string =>
  JSON.stringify({
    step_index: 1,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-14T10:37:53Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=audit-report\n</SYSTEM_MESSAGE>`,
  }) + '\n';

const plannerResponseLine = (stepIndex: number, content: string): string =>
  JSON.stringify({ step_index: stepIndex, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content }) +
  '\n';

describe('AntigravityAdapter · 后台接续 pending 保鲜期', () => {
  it('末路子代理回传后父回合思考超过 30 秒才落盘 PLANNER_RESPONSE 时，pending 不提前超时，仍自动接续并正常收尾', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-slow-cont-'));
    const geminiDir = join(tempRoot, '.gemini');
    const txFile = transcriptFile(geminiDir);

    const childId = '51f7a528-f383-4340-bd5f-cab108c14234';
    const violations: TurnInvariantViolation[] = [];
    const ledger = createInvariantLedger({ onViolation: (v) => violations.push(v) });
    const events: EngineEvent[] = [];
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 1_000,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      eventSink: (event) => {
        events.push(event);
        ledger.observe('sess-slow-cont', event, 'antigravity');
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'task-slow', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-slow', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
          setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 20);
          continue;
        }
      `,
    });
    cleanups.push(async () => {
      vi.useRealTimers();
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    await h.adapter.start();
    await h.adapter.prompt('dispatch subagent');
    expect(of(events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });
    expect(of(events, 'turn.ended')[0]).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });

    appendFileSync(txFile, systemMessageLine(childId));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(of(events, 'background.status').at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });

    // 模拟 agy xhigh 思考合成近 60 秒才写出首条 PLANNER_RESPONSE（旧 30s TTL 会在此期间断开轮询）
    await vi.advanceTimersByTimeAsync(60_000);
    expect(of(events, 'background.status').some((e) => e.change === 'timeout')).toBe(false);
    expect(of(events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 1 });

    appendFileSync(txFile, plannerResponseLine(2, 'Synthesis after 60s thinking.'));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(of(events, 'turn.ended')).toHaveLength(2);
    expect(of(events, 'text.delta').map((e) => e.text).join('')).toContain('Synthesis after 60s thinking.');
    expect(of(events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    expect(of(events, 'turn.ended')[1]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });
    expect(violations).toEqual([]);
  });

  it('超过 ANTIGRAVITY_BG_PENDING_TIMEOUT_MS 仍无接续转录时，按超时清零 pending、记日志并停止轮询', async () => {
    expect(ANTIGRAVITY_BG_PENDING_TIMEOUT_MS).toBeGreaterThan(60_000);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-bg-timeout-'));
    const geminiDir = join(tempRoot, '.gemini');
    const txFile = transcriptFile(geminiDir);

    const childId = '61f7a528-f383-4340-bd5f-cab108c14235';
    const infoSpy = vi.spyOn(log, 'info');
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 5_000,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'task-never', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-never', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
          setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 20);
          continue;
        }
      `,
    });
    cleanups.push(async () => {
      vi.useRealTimers();
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    await h.adapter.start();
    await h.adapter.prompt('dispatch subagent');

    appendFileSync(txFile, systemMessageLine(childId));
    await vi.advanceTimersByTimeAsync(5_200);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 1 });

    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_BG_PENDING_TIMEOUT_MS + 6_000);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
    expect(infoSpy).toHaveBeenCalledWith(
      'engine.antigravity',
      'background continuation never started — pending count reset',
      { pending: 1 },
    );

    // 超时停止轮询后，再写入的转录行不再触发接续回合
    appendFileSync(txFile, plannerResponseLine(2, 'Too late.'));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
  });
});
