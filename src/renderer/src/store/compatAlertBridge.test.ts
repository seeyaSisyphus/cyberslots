// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import type { CompatAuditSnapshot } from '@shared/types';
import {
  notifyNewCompatAudit,
  resetCompatAlertBridgeForTest,
  seedCompatAuditBaseline,
} from './compatAlertBridge';
import { useToastStore } from './toastStore';

describe('compatAlertBridge', () => {
  beforeEach(() => {
    resetCompatAlertBridgeForTest();
    useToastStore.setState({ active: null });
  });

  it('does not toast for seeded baseline entries but immediately alerts once per new fingerprint', () => {
    const initial: CompatAuditSnapshot = {
      logFile: '/tmp/compat.jsonl',
      engines: {
        pi: [{ kind: 'unknown-event', detail: 'event:legacy_x', count: 1, firstTs: 1, lastTs: 1 }],
      },
    };
    seedCompatAuditBaseline(initial);
    expect(useToastStore.getState().active).toBeNull();

    const withNew: CompatAuditSnapshot = {
      logFile: '/tmp/compat.jsonl',
      engines: {
        pi: [
          { kind: 'unknown-event', detail: 'event:legacy_x', count: 2, firstTs: 1, lastTs: 2 },
          { kind: 'protocol-mismatch', detail: 'text-end-not-prefix', count: 1, firstTs: 3, lastTs: 3 },
        ],
      },
    };
    notifyNewCompatAudit(initial, withNew, 'pi');
    const toast1 = useToastStore.getState().active;
    expect(toast1).not.toBeNull();
    expect(toast1?.kind).toBe('warn');
    expect(toast1?.message).toContain('text-end-not-prefix');

    // Same fingerprint arriving again stays deduplicated
    useToastStore.setState({ active: null });
    notifyNewCompatAudit(withNew, withNew, 'pi');
    expect(useToastStore.getState().active).toBeNull();
  });
});
