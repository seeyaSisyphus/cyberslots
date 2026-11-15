import { describe, expect, it } from 'vitest';
import { XAGENT_FORBIDDEN_LOG_KEYS, XAGENT_LOG_EVENTS } from '@shared/xagentLogEvents';
import { FORBIDDEN_KEYS, KNOWN_EVENTS } from '../.agents/skills/xagent-diagnostics/scan.mjs';

describe('xagentLogEvents ↔ xagent-diagnostics scan.mjs sync', () => {
  it('keeps KNOWN_EVENTS and FORBIDDEN_KEYS strictly identical to @shared/xagentLogEvents', () => {
    expect([...KNOWN_EVENTS]).toEqual([...XAGENT_LOG_EVENTS]);
    expect([...FORBIDDEN_KEYS]).toEqual([...XAGENT_FORBIDDEN_LOG_KEYS]);
  });
});
