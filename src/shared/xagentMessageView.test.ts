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
  compactValue: (value: unknown) => String(value),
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
});
