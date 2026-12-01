import { describe, expect, it } from 'vitest';

import {
  approvalArgs,
  approvalBody,
  approvalOptionViews,
  approvalTitle,
  autoResponseFor,
  backgroundStatusFromAsyncState,
  backgroundStatusFromTerminal,
  batchTaskOf,
  commandInfoFrom,
  engineProgressLine,
  frameBytes,
  goalInfoFrom,
  mapOmpTodoPhases,
  mapOmpTodos,
  outputTailLines,
  parseOmpDurationMs,
  parseTaskResultEnvelopes,
  singleValueResponse,
  splitModelRef,
  subagentBackgroundTaskId,
  subagentBackgroundTitle,
  subagentCardSig,
  toolCardContentFor,
} from './ompWire';
import { SubagentStream } from '../subagentStream';

describe('ompWire', () => {
  it('maps approval args, option views, titles, and truncated bodies without losing info', () => {
    expect(approvalArgs('default')).toEqual(['--approval-mode', 'always-ask']);
    expect(approvalArgs('auto')).toEqual(['--approval-mode', 'write']);
    expect(approvalArgs('yolo')).toEqual(['--auto-approve']);

    const views = approvalOptionViews(['Approve', 'Approve bash for this session', 'Deny']);
    expect(views.map((v) => [v.optionId, v.kind])).toEqual([
      ['Approve', 'allow_once'],
      ['Approve bash for this session', 'allow_session'],
      ['Deny', 'reject_once'],
    ]);
    expect(approvalTitle({ toolName: 'bash', known: true, args: {}, truncated: false })).toMatch(/命令|command/);
    expect(approvalBody({ toolName: 'bash', known: true, args: {}, body: 'ls', truncated: true })).toContain('ls');
  });

  it('maps todos, todoPhases, commands, and goal states cleanly', () => {
    expect(
      mapOmpTodos([
        { content: 'keep', status: 'in_progress' },
        { content: 'blocked item', status: 'blocked' },
        { content: 'drop me', status: 'abandoned' },
      ]),
    ).toEqual([
      { content: 'keep', status: 'in_progress' },
      { content: 'blocked item', status: 'pending' },
    ]);
    expect(mapOmpTodoPhases([{ tasks: [{ content: 'p1', status: 'completed' }] }])).toEqual([
      { content: 'p1', status: 'completed' },
    ]);

    expect(commandInfoFrom({ name: 'share' })).toBeUndefined();
    expect(commandInfoFrom({ name: 'skill:test', description: 'Run tests', input: { hint: '<file>' } })).toEqual({
      name: 'skill:test',
      description: 'Run tests',
      hint: '<file>',
    });

    expect(goalInfoFrom({ status: 'dropped', objective: 'x' })).toBeNull();
    expect(
      goalInfoFrom({ status: 'budget-limited', objective: 'Ship', tokensUsed: 120, timeUsedSeconds: 15 }),
    ).toMatchObject({ status: 'budgetLimited', objective: 'Ship', tokensUsed: 120, timeUsedSeconds: 15 });
  });

  it('parses task-result envelopes, durations, tool content, and subagent helpers', () => {
    expect(parseOmpDurationMs('1m30s')).toBe(90_000);
    const envs = parseTaskResultEnvelopes(
      '<task-result id="SubA" status="completed" duration="2s"><output>done</output></task-result>',
    );
    expect(envs).toEqual([{ id: 'SubA', status: 'completed', output: 'done', source: 'output', durationMs: 2000 }]);

    expect(batchTaskOf({ tasks: [{ task: 'inspect' }] })).toBe('inspect');
    expect(toolCardContentFor('bash', { command: 'pwd' }, undefined)).toEqual({ command: 'pwd' });
    expect(backgroundStatusFromTerminal('timed_out')).toBe('timed_out');
    expect(backgroundStatusFromAsyncState('weird')).toBe('lost');
    expect(subagentBackgroundTaskId({ id: 'a', parentToolCallId: 'p1' })).toBe('subagent:p1:a');
    expect(subagentBackgroundTitle({ agent: 'task', name: 'WorkerA' })).toBe('WorkerA');
    expect(subagentBackgroundTitle({ id: 'ReviewBackend-2', description: '后端审核' })).toBe('后端审核');
    expect(
      subagentBackgroundTitle({
        id: 'ReviewBackend-2',
        assignment: '# 你的审核切片：后端 app-api\n细节',
        task: 'Complete assignment thoroughly:\n\n# 你的审核切片：后端 app-api',
      }),
    ).toBe('# 你的审核切片：后端 app-api');
    expect(subagentBackgroundTitle({ id: 'ReviewBackend-2' })).toBe('ReviewBackend-2');
    expect(engineProgressLine({ recentTools: [{ intent: 'Reading file' }] })).toBe('Reading file');
    expect(outputTailLines(['l1', { line: 'l2' }])).toEqual(['l1', 'l2']);
    expect(frameBytes({ type: 'ping' })).toBe(Buffer.byteLength('{"type":"ping"}\n', 'utf8'));
    expect(splitModelRef('openai/gpt-5')).toEqual({ provider: 'openai', modelId: 'gpt-5' });

    const sig = subagentCardSig({
      id: 's1',
      viewKey: 'c1::s1',
      cardId: 'c1',
      turnId: 1,
      stream: new SubagentStream({ emit: () => {} }),
      line: 'working',
      confirmed: true,
      resultLen: 0,
      terminated: false,
      stats: { totalDurationMs: 1499 },
    });
    expect(JSON.parse(sig).stats.totalDurationMs).toBe(1);
  });

  it('computes single-value and unattended question responses safely', () => {
    expect(
      singleValueResponse(
        { method: 'confirm', title: 'Confirm', message: 'Proceed?', options: [], optional: false },
        'yes',
        undefined,
      ),
    ).toEqual({ confirmed: true });
    expect(
      autoResponseFor({ method: 'input', title: 'Secret', message: 'Enter?', options: [], optional: false }),
    ).toEqual({ cancelled: true });
  });

  it('enforces literal-option invariant on select singleValueResponse (no free-text leakage)', () => {
    const selectQ = {
      method: 'select' as const,
      title: 'Pick one',
      options: ['A', 'B', 'Other (type your own)'],
      optional: false,
    };
    expect(singleValueResponse(selectQ, 'A', undefined)).toEqual({ value: 'A' });
    expect(singleValueResponse(selectQ, undefined, '自定义回答')).toBeUndefined();
    expect(singleValueResponse(selectQ, 'NotInOptions', undefined)).toBeUndefined();
    expect(
      singleValueResponse(
        { method: 'input', title: 'Input', options: [], optional: false },
        undefined,
        'abc',
      ),
    ).toEqual({ value: 'abc' });
    expect(
      singleValueResponse(
        { method: 'editor', title: 'Editor', options: [], optional: false },
        undefined,
        'abc',
      ),
    ).toEqual({ value: 'abc' });
  });
});
