import { describe, expect, it } from 'vitest';
import type { CompatAuditSnapshot, EngineCliVersionsSnapshot } from './types';
import {
  compatWarningDismissKey,
  findNewCompatAuditFingerprints,
  selectEngineCompatWarning,
} from './engineCompatBanner';

const mkVersions = (
  current: string | undefined,
): EngineCliVersionsSnapshot => ({
  versions: [
    {
      engine: 'claude',
      current,
      state: 'current',
      channel: 'npm',
    },
  ],
  updating: [],
  queued: [],
});

describe('engineCompatBanner', () => {
  it('returns null when engine has no audit issues and version is certified or unknown', () => {
    expect(
      selectEngineCompatWarning({
        engine: 'claude',
        compatAudit: { engines: {}, logFile: '/tmp/compat.jsonl' },
        cliVersions: mkVersions('2.1.331'),
      }),
    ).toBeNull();

    expect(
      selectEngineCompatWarning({
        engine: 'claude',
        compatAudit: null,
        cliVersions: mkVersions(undefined),
      }),
    ).toBeNull();
  });

  it('flags uncertified CLI version without blocking execution', () => {
    const warning = selectEngineCompatWarning({
      engine: 'claude',
      compatAudit: { engines: {}, logFile: '/tmp/compat.jsonl' },
      cliVersions: mkVersions('9.9.9-untested'),
    });
    expect(warning).toEqual({
      engine: 'claude',
      reasons: ['uncertified-version'],
      auditCount: 0,
      installedVersion: '9.9.9-untested',
      certifiedList: ['2.1.331'],
    });
  });

  it('aggregates live compatAudit entries and picks latest detail', () => {
    const audit: CompatAuditSnapshot = {
      logFile: '/tmp/compat.jsonl',
      engines: {
        claude: [
          { kind: 'unknown-event', detail: 'event:older_frame', count: 1, firstTs: 10, lastTs: 20 },
          { kind: 'protocol-mismatch', detail: 'text-end-not-prefix', count: 3, firstTs: 30, lastTs: 50 },
        ],
      },
    };
    const warning = selectEngineCompatWarning({
      engine: 'claude',
      compatAudit: audit,
      cliVersions: mkVersions('2.1.331'),
    });
    expect(warning?.reasons).toEqual(['compat-audit']);
    expect(warning?.auditCount).toBe(4);
    expect(warning?.latestDetail).toBe('text-end-not-prefix');

    const key1 = compatWarningDismissKey(warning!);
    const key2 = compatWarningDismissKey({ ...warning!, auditCount: 5 });
    expect(key1).not.toBe(key2);
  });

  it('detects newly added fingerprints and count growth between audit snapshots', () => {
    const prev: CompatAuditSnapshot = {
      logFile: '/tmp/compat.jsonl',
      engines: {
        pi: [{ kind: 'unknown-event', detail: 'event:a', count: 1, firstTs: 1, lastTs: 1 }],
      },
    };
    const next: CompatAuditSnapshot = {
      logFile: '/tmp/compat.jsonl',
      engines: {
        pi: [
          { kind: 'unknown-event', detail: 'event:a', count: 2, firstTs: 1, lastTs: 2 },
          { kind: 'parse-error', detail: 'bad-json', count: 1, firstTs: 3, lastTs: 3 },
        ],
      },
    };
    const added = findNewCompatAuditFingerprints(prev, next);
    expect(added.map((a) => a.key)).toEqual(['pi:unknown-event:event:a', 'pi:parse-error:bad-json']);
  });
});
