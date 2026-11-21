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
});
