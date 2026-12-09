import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { OutboxStore } from '../outbox/OutboxStore';
import { DEFAULT_SESSION_LINK_SETTINGS, SESSION_LINK_PROTOCOL_VERSION, type SessionLinkDraftItem } from '@shared/sessionLink';
import { createSessionLinkRoutes, filterVisibleSessionLinkState } from '../remote/rpcSessionLinkRoutes';
import { MAX_SINGLE_EVENT_BYTES, RemoteSessionResume } from '../remote/remoteSessionResume';
import { dispatchXAgentRpc } from '../remote/xagentRpc';
import { SessionLinkAppService } from '../app/sessionLinkApp';
import { SessionLinkStore } from './SessionLinkStore';
import { sanitizeRemotePublicPatch } from '../remote/rpcSettingsPatch';
import { toPublicSettings, toRemoteMessages } from '../remote/settingsProjection';
import type { AppSettings, UnifiedMessage } from '@shared/types';
import type { SessionLinkServicePort } from './ports';

describe('OutboxStore + RPC + Projection SessionLink parity', () => {
  it('persists and sanitizes sessionLinks and sessionLink on OutboxStore reload', () => {
    const dir = mkdtempSync(join(tmpdir(), 'outbox-sl-'));
    try {
      const store1 = new OutboxStore({ filePath: join(dir, 'outbox.json') });
      // Archived / invalid dispatch links must fail closed instead of downgrading into host queue execution
      expect(() =>
        store1.enqueue({
          sessionId: 's1',
          text: 'Blocked dispatch',
          sessionLinks: [{ id: 'c2', targetSessionId: 's3', mode: 'dispatch', readScope: 'recent_3', archived: true }],
        }),
      ).toThrow(/sessionLink\.submit/);

      const links: SessionLinkDraftItem[] = [
        { id: 'c1', targetSessionId: 's2', targetTitle: 'Target 2', mode: 'read', readScope: 'recent_3' },
      ];
      store1.enqueue({
        sessionId: 's1',
        text: 'Check ⟦SL:c1⟧',
        sessionLinks: links,
        sessionLink: {
          version: 1,
          linkId: 'sl_abc',
          source: { sessionId: 's0', title: 'Parent Chat' },
          awaitReturn: true,
        },
      });
      store1.flushSync();

      const store2 = new OutboxStore({ filePath: join(dir, 'outbox.json') });
      const reloaded = store2.get('s1');
      expect(reloaded).toHaveLength(1);
      expect(reloaded[0]!.sessionLinks).toHaveLength(1);
      expect(reloaded[0]!.sessionLinks![0]!.targetSessionId).toBe('s2');
      expect(reloaded[0]!.sessionLink?.linkId).toBe('sl_abc');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('projects sessionLinks, sessionLink meta, sessionLink system notice, and PublicSettings', () => {
    const userMsg: UnifiedMessage = {
      kind: 'user',
      id: 'm1',
      turnId: 1,
      text: 'Hello',
      createdAt: 100,
      sessionLinks: [{ id: 'c1', targetSessionId: 's2', mode: 'read', readScope: 'last_turn' }],
      sessionLink: { version: 1, linkId: 'l1', source: { sessionId: 's0', title: 'S0' }, awaitReturn: true },
    };
    const sysMsg: UnifiedMessage = {
      kind: 'system',
      id: 'm2',
      turnId: -1,
      text: 'Dispatched',
      createdAt: 101,
      notice: {
        type: 'sessionLink',
        linkId: 'l1',
        action: 'dispatched',
        targetSessionId: 's2',
        targetTitle: 'Target 2',
      },
    };
    const projected = toRemoteMessages([userMsg, sysMsg], 'en');
    expect(projected[0]).toMatchObject({
      kind: 'user',
      sessionLinks: [{ id: 'c1', targetSessionId: 's2', mode: 'read', readScope: 'last_turn' }],
      sessionLink: { linkId: 'l1', awaitReturn: true },
    });
    expect(projected[1]).toMatchObject({
      kind: 'system',
      notice: { type: 'sessionLink', action: 'dispatched', targetSessionId: 's2' },
    });

    const settings = {
      language: 'en',
      themeMode: 'dark',
      closeBehavior: 'quit',
      defaultPermissionMode: 'default',
      defaultPlanMode: false,
      engineOrder: ['claude'],
      notifications: { taskComplete: true, question: true, error: true },
      browserUse: { enabled: false, mode: 'builtin' },
      computerUse: false,
      engineDefaults: {},
      composerLayout: undefined,
      errorRetry: { enabled: true, maxAttempts: 3 },
      workspaceAutoTrust: false,
      cronParallelConcurrency: 5,
      race: {},
      sessionLink: { ...DEFAULT_SESSION_LINK_SETTINGS, maxDepth: 6 },
    } as unknown as AppSettings;

    const pub = toPublicSettings(settings);
    expect(pub.sessionLinkProtocolVersion).toBe(SESSION_LINK_PROTOCOL_VERSION);
    expect(pub.sessionLink?.maxDepth).toBe(6);

    const patch = sanitizeRemotePublicPatch({ sessionLink: { maxDepth: 99, allowCrossWorkspace: false } }, settings);
    expect(patch?.sessionLink?.maxDepth).toBe(10); // clamped
    expect(patch?.sessionLink?.allowCrossWorkspace).toBe(false);
  });

  it('routes sessionLink.* RPC calls cleanly through SessionLinkAppService', async () => {
    const mockPort: SessionLinkServicePort = {
      listCandidates: vi.fn(() => []),
      getOutline: vi.fn(async () => ({
        sessionId: 's2',
        title: 'S2',
        engine: 'claude' as const,
        kind: 'project' as const,
        workspaceKey: 'dir:/a',
        totalTurns: 0,
        offset: 0,
        turns: [],
        changedFiles: [],
        hasCompactionSummary: false,
      })),
      readSlice: vi.fn(),
      materializeReadLinks: vi.fn(async () => ''),
      submitFromUi: vi.fn(async () => ({ ok: true as const, mode: 'dispatch' as const, linkId: 'sl-1' })),
      getState: vi.fn(() => ({
        protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
        settings: DEFAULT_SESSION_LINK_SETTINGS,
        records: [],
        alerts: [],
      })),
      cancelLink: vi.fn(async () => true),
      dismissAlerts: vi.fn(),
      setComposerPresence: vi.fn(),
      onSessionDeleted: vi.fn(),
      onSessionClosed: vi.fn(),
      onTurnEnded: vi.fn(),
    };
    const apps = { sessionLink: new SessionLinkAppService({ sessionLink: mockPort }) };
    const routes = createSessionLinkRoutes(() => ({
      apps,
      requireSession: (id) => ({ id: String(id) }),
    }));

    const stateRes = await routes['sessionLink.state']!({}, { stampSync: vi.fn() } as never);
    expect((stateRes as { protocolVersion: number }).protocolVersion).toBe(SESSION_LINK_PROTOCOL_VERSION);

    const subRes = await routes['sessionLink.submit']!(
      {
        hostSessionId: 's1',
        text: 'go',
        links: [{ id: 'c1', targetSessionId: 's2', mode: 'dispatch', readScope: 'recent_3' }],
      },
      {} as never,
    );
    expect(subRes).toMatchObject({ ok: true, linkId: 'sl-1' });
  });

  it('bounds remote sessionLink payloads under 128KiB replay cap and cuts surrogate nonces safely', async () => {
    const heavyRecords = Array.from({ length: 200 }, (_, i) => ({
      linkId: `lnk_${i}`,
      sourceSessionId: 's1',
      sourceTitle: 'Host',
      targetSessionId: 's2',
      targetTitle: `Target ${i}`,
      mode: 'dispatch' as const,
      awaitReturn: true,
      status: i === 199 ? ('running' as const) : ('completed' as const),
      returnedAt: i === 199 ? undefined : i + 10,
      createdAt: i + 1,
      updatedAt: i + 2,
      depth: 1,
      rootSessionId: 's1',
      via: 'ui' as const,
      summary: 'X'.repeat(4_000),
      error: 'Err secret sk-0123456789abcdef0123456789abcdef',
      clientNonce: 'n'.repeat(64),
      clientNonceKey: 'k'.repeat(64),
    }));
    const filtered = filterVisibleSessionLinkState(undefined, heavyRecords, []);
    const serializedBytes = Buffer.byteLength(JSON.stringify(filtered), 'utf8');
    expect(serializedBytes).toBeLessThan(MAX_SINGLE_EVENT_BYTES);
    expect(filtered.records.some((r) => r.linkId === 'lnk_199')).toBe(true);
    expect(filtered.records.every((r) => r.summary === undefined && r.error === undefined && r.clientNonce === undefined)).toBe(true);

    const resume = new RemoteSessionResume();
    const beforeCursor = resume.currentCursor();
    resume.recordBroadcast('sessionLink.changed', filtered);
    const probe = resume.negotiate(beforeCursor);
    expect(probe.status).toBe('replayed');
    expect((probe.events ?? []).map((e) => e.method)).toContain('sessionLink.changed');

    const mockPort: SessionLinkServicePort = {
      listCandidates: vi.fn(() => []),
      getOutline: vi.fn(),
      readSlice: vi.fn(),
      materializeReadLinks: vi.fn(async () => ''),
      submitFromUi: vi.fn(async (req) => ({ ok: true as const, mode: 'dispatch' as const, linkId: req.clientNonce })),
      getState: vi.fn(() => ({
        protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
        settings: DEFAULT_SESSION_LINK_SETTINGS,
        records: [],
        alerts: [],
      })),
      cancelLink: vi.fn(async () => true),
      dismissAlerts: vi.fn(),
      setComposerPresence: vi.fn(),
      onSessionDeleted: vi.fn(),
      onSessionClosed: vi.fn(),
      onTurnEnded: vi.fn(),
    };
    const apps = { sessionLink: new SessionLinkAppService({ sessionLink: mockPort }) };
    const routes = createSessionLinkRoutes(() => ({ apps, requireSession: (id) => ({ id: String(id) }) }));
    const res = (await routes['sessionLink.submit']!(
      {
        hostSessionId: 's1',
        text: 'go',
        effort: 'xhigh',
        links: [{ id: 'c1', targetSessionId: 's2', mode: 'dispatch', readScope: 'recent_3' }],
        clientNonce: '🧩'.repeat(40),
      },
      {} as never,
    )) as { linkId?: string };
    const nonceUsed = res.linkId ?? '';
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(nonceUsed)).toBe(false);
    expect(mockPort.submitFromUi).toHaveBeenCalledWith(
      expect.objectContaining({ effort: 'xhigh' }),
    );

    // xagent.composerPresence bridges to onComposerPresence (SessionLink typing yield)
    const onComposerPresence = vi.fn();
    expect(
      await dispatchXAgentRpc(
        'xagent.composerPresence',
        { sessionId: 's1', active: true },
        { requireSession: (id) => ({ id: String(id) } as never), onComposerPresence },
      ),
    ).toEqual({ ok: true });
    expect(onComposerPresence).toHaveBeenCalledWith('s1', true);

    // SessionLinkStore bounds oversized rootSessionId without breaking UTF-16 surrogates on persist/reload
    const storeDir = mkdtempSync(join(tmpdir(), 'sl-store-root-'));
    try {
      const storeW = new SessionLinkStore(() => join(storeDir, 'links.json'));
      storeW.upsertRecord({
        linkId: 'lnk_root_cap',
        sourceSessionId: 's1',
        sourceTitle: 'S1',
        targetSessionId: 's2',
        targetTitle: 'S2',
        mode: 'dispatch',
        awaitReturn: false,
        status: 'running',
        createdAt: 1,
        updatedAt: 2,
        depth: 1,
        rootSessionId: '🧩'.repeat(50),
        via: 'ui',
      });
      await storeW.flush();
      const storeR = new SessionLinkStore(() => join(storeDir, 'links.json'));
      const loadedRoot = storeR.getRecord('lnk_root_cap')?.rootSessionId ?? '';
      expect(loadedRoot.length).toBeLessThanOrEqual(64);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(loadedRoot)).toBe(false);
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }

    // Pathological huge single active record + 50 heavy alerts stay strictly <= 64KiB
    const hugeAlerts = Array.from({ length: 50 }, (_, i) => ({
      id: `al_${i}_${'A'.repeat(200)}`,
      sessionId: `s1_${'B'.repeat(200)}`,
      counterpartSessionId: `s2_${'C'.repeat(200)}`,
      reason: 'cycle' as const,
      message: 'M'.repeat(2_000),
      createdAt: i + 1,
    }));
    const hugeSingle = [
      {
        linkId: `lnk_${'L'.repeat(500)}`,
        sourceSessionId: 's1',
        sourceTitle: 'S'.repeat(100_000),
        targetSessionId: 's2',
        targetTitle: 'T'.repeat(100_000),
        mode: 'dispatch' as const,
        awaitReturn: true,
        status: 'running' as const,
        createdAt: 1,
        updatedAt: 2,
        depth: 1,
        rootSessionId: 's1',
        via: 'ui' as const,
      },
    ];
    const boundedHeavy = filterVisibleSessionLinkState(undefined, hugeSingle, hugeAlerts);
    expect(Buffer.byteLength(JSON.stringify(boundedHeavy), 'utf8')).toBeLessThanOrEqual(64 * 1024);
    const cursorBeforeHeavy = resume.currentCursor();
    resume.recordBroadcast('sessionLink.changed', boundedHeavy);
    const probeHeavy = resume.negotiate(cursorBeforeHeavy);
    expect(probeHeavy.status).toBe('replayed');
  });
});
