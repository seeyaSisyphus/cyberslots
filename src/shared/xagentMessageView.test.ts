import { describe, expect, it } from 'vitest';
import { formatXAgentMessageView } from './xagentMessageView';

const helpers = {
  asRecord: (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined,
  trimmedString: (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined,
  parseResultJson: (text: string | undefined) => {
    if (!text) return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  },
};

describe('xagentMessageView', () => {
  it('renders resume mode and idempotent active receipt', () => {
    expect(formatXAgentMessageView(
      'mcp__cyberslots-agents__agent_resume',
      JSON.stringify({ ok: true, taskId: 'xa_1', resumeMode: 'restarted_with_handover', degraded: true }),
      helpers,
    )).toEqual({
      verb: 'Resumed',
      object: 'xa_1',
      detail: 'taskId: xa_1\nresumeMode: restarted_with_handover\ndegraded: true',
    });

    expect(formatXAgentMessageView(
      'agent_resume',
      JSON.stringify({ ok: true, taskId: 'xa_1', alreadyActive: true, task: { taskId: 'xa_1', status: 'running' } }),
      helpers,
    )).toEqual({
      verb: 'Resumed',
      object: 'xa_1',
      detail: 'taskId: xa_1\nstatus: running\nalreadyActive: true',
    });
  });

  it('renders retask lineage and handover mode', () => {
    expect(formatXAgentMessageView(
      'agent_retask',
      JSON.stringify({ ok: true, taskId: 'xa_new', sourceTaskId: 'xa_old', retaskMode: 'retasked_with_handover', degraded: true }),
      helpers,
    )).toEqual({
      verb: 'Retasked',
      object: 'xa_new',
      detail: 'taskId: xa_new\nsourceTaskId: xa_old\nretaskMode: retasked_with_handover\ndegraded: true',
    });
  });

  it('preserves full multiline and >200-char resultSummary/error without truncation', () => {
    const line1 = `heading-${'A'.repeat(240)}`;
    const line2 = `body-${'B'.repeat(12_500)}-TAIL`;
    const longMultilineSummary = `${line1}\n${line2}`;
    const longError = `ERR-HEAD-${'E'.repeat(500)}\nERR-TAIL`;

    expect(formatXAgentMessageView(
      'agent_wait',
      JSON.stringify({
        ok: true,
        settled: true,
        tasks: [
          { taskId: 'xa_long', engine: 'kimi', role: 'researcher', status: 'completed', resultSummary: `  ${longMultilineSummary}  ` },
          { taskId: 'xa_err', engine: 'codex', status: 'failed', error: longError },
          { taskId: 'xa_blank', engine: 'claude', status: 'completed', resultSummary: '   \n  ' },
        ],
      }),
      helpers,
    )).toEqual({
      verb: 'Waited',
      object: '3 agents',
      detail: [
        `- xa_long (researcher · kimi): completed — ${line1}\n  ${line2}`,
        `- xa_err (codex): failed — ERR-HEAD-${'E'.repeat(500)}\n  ERR-TAIL`,
        '- xa_blank (claude): completed',
        'settled: true',
      ].join('\n'),
    });

    expect(formatXAgentMessageView(
      'agent_status',
      JSON.stringify({
        ok: true,
        task: { taskId: 'xa_single', engine: 'kimi', status: 'completed', resultSummary: longMultilineSummary },
      }),
      helpers,
    )).toEqual({
      verb: 'Checked',
      object: 'xa_single',
      detail: [
        'taskId: xa_single',
        'engine: kimi',
        'status: completed',
        `resultSummary:\n  ${line1}\n  ${line2}`,
      ].join('\n'),
    });

    expect(formatXAgentMessageView(
      'agent_status',
      JSON.stringify({
        ok: true,
        task: { taskId: 'xa_single_err', engine: 'codex', status: 'failed', error: longError, resultSummary: '' },
      }),
      helpers,
    )).toEqual({
      verb: 'Checked',
      object: 'xa_single_err',
      detail: [
        `Error: ERR-HEAD-${'E'.repeat(500)}\n  ERR-TAIL`,
        'taskId: xa_single_err',
        'engine: codex',
        'status: failed',
      ].join('\n'),
    });
  });

  it('renders both error and partial resultSummary as well as active liveProgress', () => {
    const view = formatXAgentMessageView(
      'agent_wait',
      JSON.stringify({
        ok: true,
        settled: false,
        timedOut: true,
        tasks: [
          {
            taskId: 'xa_active',
            role: 'reviewer',
            engine: 'kimi',
            status: 'running',
            liveProgress: {
              phase: 'thinking',
              toolCallCount: 4,
              outputChars: 0,
              thinkingChars: 1200,
              lastActivityAt: 1000,
              idleMs: 2200,
            },
          },
          {
            taskId: 'xa_to',
            engine: 'kimi',
            status: 'timed_out',
            error: 'Subagent timed out after 120 minute(s)',
            resultSummary: 'Draft line 1\nDraft line 2',
          },
        ],
      }),
      helpers,
    );
    expect(view).toEqual({
      verb: 'Waited',
      object: '2 agents',
      detail: [
        '- xa_active (reviewer · kimi): running — thinking · 4 tools · 1200 think · 2s idle',
        '- xa_to (kimi): timed_out — Error: Subagent timed out after 120 minute(s)\n  Partial output: Draft line 1\n  Draft line 2',
        'settled: false',
        'timedOut: true',
      ].join('\n'),
    });

    const singleActive = formatXAgentMessageView(
      'agent_status',
      JSON.stringify({
        ok: true,
        task: {
          taskId: 'xa_single_run',
          engine: 'kimi',
          status: 'running',
          liveProgress: {
            phase: 'writing',
            toolCallCount: 3,
            outputChars: 5485,
            thinkingChars: 900,
            lastActivityAt: 1000,
            idleMs: 400,
          },
        },
      }),
      helpers,
    );
    expect(singleActive?.detail).toContain('liveProgress: writing · 3 tools · 5485 chars · 0s idle');
  });
});
