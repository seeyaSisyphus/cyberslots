import { describe, expect, it } from 'vitest';
import type { CompatAuditSnapshot, EngineCliVersionsSnapshot } from './types';
import { latestTestedVersion } from './engineCertification';
import { compatWarningDismissKey, selectEngineCompatWarning } from './engineCompatBanner';

const CLAUDE_CERTIFIED = latestTestedVersion('claude')!;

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
        cliVersions: mkVersions(CLAUDE_CERTIFIED),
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
      certifiedList: [CLAUDE_CERTIFIED],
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
      cliVersions: mkVersions(CLAUDE_CERTIFIED),
    });
    expect(warning?.reasons).toEqual(['compat-audit']);
    expect(warning?.auditCount).toBe(4);
    expect(warning?.latestDetail).toBe('text-end-not-prefix');

    const key1 = compatWarningDismissKey(warning!);
    const key2 = compatWarningDismissKey({ ...warning!, auditCount: 5 });
    expect(key1).not.toBe(key2);
  });
});
