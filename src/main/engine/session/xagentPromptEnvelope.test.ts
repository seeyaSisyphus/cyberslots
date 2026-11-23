import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { applyXAgentDispatchEnvelope } from './xagentPromptEnvelope';

const meta = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's1',
  engine: 'codex',
  title: 'test',
  chatMode: 'chat',
  modelId: 'test-model',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  cwd: '/repo',
  status: 'idle',
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

describe('applyXAgentDispatchEnvelope', () => {
  it('prefixes once before selections and keeps displayText pristine', () => {
    const result = applyXAgentDispatchEnvelope({
      meta: meta(),
      xagentEnabled: true,
      text: '<selection>code</selection>请评审',
      extras: { xagentDispatch: { targets: [{ engine: 'claude' }] } },
      newId: () => 'new-id',
    });
    expect(result.text).toMatch(/^\[CyberSlots UI XAgent Delegation v1\][\s\S]*<selection>code<\/selection>请评审$/);
    expect(result.text.match(/\[CyberSlots UI XAgent Delegation v1\]/g)).toHaveLength(1);
    expect(result.extras?.displayText).toBe('<selection>code</selection>请评审');
    expect(result.extras?.xagentDispatch?.dispatchId).toBe('new-id');
  });

  it('reuses the existing dispatch id for retry/nonce dedupe', () => {
    const result = applyXAgentDispatchEnvelope({
      meta: meta(),
      text: 'retry',
      extras: { xagentDispatch: { dispatchId: 'same-id', targets: [{ engine: 'codex' }] } },
      newId: () => 'different-id',
    });
    expect(result.extras?.xagentDispatch?.dispatchId).toBe('same-id');
  });

  it('passes through messages without a spec unchanged', () => {
    const extras = { displayText: 'plain' };
    expect(applyXAgentDispatchEnvelope({ meta: meta(), text: 'raw', extras, newId: () => 'x' })).toEqual({
      text: 'raw',
      extras,
    });
  });

  it.each([
    [{ raceId: 'legacy-race' }, 'legacy race'],
    [{ sidechat: true }, 'sidechat'],
    [{ archived: true }, 'archived'],
    [{ derivedKind: 'xagent' as const }, 'derived'],
  ])('rejects capability failures without degrading to a plain prompt', (patch, _label) => {
    expect(() => applyXAgentDispatchEnvelope({
      meta: meta(patch),
      text: 'must not send',
      extras: { xagentDispatch: { targets: [{ engine: 'codex' }] } },
      newId: () => 'x',
    })).toThrow('XAGENT_DISPATCH_UNAVAILABLE');
  });

  it('rejects a disabled global setting', () => {
    expect(() => applyXAgentDispatchEnvelope({
      meta: meta(),
      xagentEnabled: false,
      text: 'must not send',
      extras: { xagentDispatch: { targets: [{ engine: 'codex' }] } },
      newId: () => 'x',
    })).toThrow('XAGENT_DISPATCH_UNAVAILABLE');
  });

  it('rejects empty envelopes but allows attachment-only prompts', () => {
    expect(() => applyXAgentDispatchEnvelope({
      meta: meta(),
      text: '',
      extras: { xagentDispatch: { targets: [{ engine: 'codex' }] } },
      newId: () => 'x',
    })).toThrow('empty_prompt');
    expect(() => applyXAgentDispatchEnvelope({
      meta: meta(),
      text: '',
      attachments: ['/repo/a.png'],
      extras: { xagentDispatch: { targets: [{ engine: 'codex' }] } },
      newId: () => 'x',
    })).not.toThrow();
    expect(() => applyXAgentDispatchEnvelope({
      meta: meta(),
      text: 'serialized envelope text',
      extras: { displayText: '  ', xagentDispatch: { targets: [{ engine: 'codex' }] } },
      newId: () => 'x',
    })).toThrow('empty_prompt');
  });
});
