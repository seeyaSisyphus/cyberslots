import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

let mockedUserDataDir = '';
vi.mock('electron', () => ({
  app: {
    getPath: () => mockedUserDataDir || process.cwd(),
  },
}));

import { OutboxStore } from '../outbox/OutboxStore';
import { CommandCausalityTracker } from '../engine/session/commandCausality';
import { SessionQueueCoordinator, type QueueCoordinatorHost } from '../engine/session/sessionQueueCoordinator';
import { DEFAULT_SESSION_LINK_SETTINGS, SESSION_LINK_PROTOCOL_VERSION, type SessionLinkDraftItem } from '@shared/sessionLink';
import { filterVisibleSessionLinkState, createSessionLinkRoutes } from '../remote/rpcSessionLinkRoutes';
import { handleQueueConsumedImpl, handleQueuesSyncImpl, type RemoteQueueSyncHost } from '../remote/remoteProjectionHelpers';
import { toSessionDigest } from '../remote/settingsProjection';
import { MAX_SINGLE_EVENT_BYTES, RemoteSessionResume } from '../remote/remoteSessionResume';
import { dispatchXAgentRpc } from '../remote/xagentRpc';
import { SessionDispatchAppService } from '../app/sessionDispatch';
import { SessionLinkAppService } from '../app/sessionLinkApp';
import { SessionLinkReader } from './SessionLinkReader';
import { SessionLinkService } from './SessionLinkService';
import { SessionLinkStore } from './SessionLinkStore';
import { createSessionLinkSessionPort } from './sessionPortImpl';
import { sanitizeRemotePublicPatch } from '../remote/rpcSettingsPatch';
import { toPublicSettings, toRemoteMessages } from '../remote/settingsProjection';
import type { AppSettings, SessionMeta, UnifiedMessage } from '@shared/types';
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

  it('preserves read sessionLinks and strips dispatch links in handleQueuesSyncImpl / handleQueueConsumedImpl', () => {
    const pushed: Array<{ method: string; params: unknown }> = [];
    const queueMirror = new Map();
    const syncHost: RemoteQueueSyncHost = {
      isInactive: () => false,
      queueMirror,
      push: (method, params) => pushed.push({ method, params }),
    };
    handleQueuesSyncImpl(syncHost, [
      {
        sessionId: 's1',
        items: [
          {
            id: 'q-sync-sl',
            text: 'Check ⟦SL:c1⟧',
            sessionLinks: [
              { id: 'c1', targetSessionId: 's2', mode: 'read', readScope: 'last_turn' },
              { id: 'c_bad', targetSessionId: 's3', mode: 'dispatch', readScope: 'recent_3', archived: true },
            ],
          },
        ],
      },
    ]);
    handleQueueConsumedImpl(syncHost, {
      sessionId: 's1',
      item: {
        id: 'q-sync-sl',
        text: 'Check ⟦SL:c1⟧',
        sessionLinks: [
          { id: 'c1', targetSessionId: 's2', mode: 'read', readScope: 'last_turn' },
          { id: 'c_bad', targetSessionId: 's3', mode: 'dispatch', readScope: 'recent_3', archived: true },
        ],
      },
    });
    expect(queueMirror.get('s1')?.[0]?.sessionLinks).toEqual([
      { id: 'c1', targetSessionId: 's2', mode: 'read', readScope: 'last_turn' },
    ]);
    expect((pushed[0]!.params as { items: Array<{ sessionLinks?: unknown }> }).items[0]?.sessionLinks).toEqual([
      { id: 'c1', targetSessionId: 's2', mode: 'read', readScope: 'last_turn' },
    ]);
    expect((pushed[1]!.params as { item: { sessionLinks?: unknown } }).item.sessionLinks).toEqual([
      { id: 'c1', targetSessionId: 's2', mode: 'read', readScope: 'last_turn' },
    ]);

    const digest = toSessionDigest(
      { id: 's-dig', status: 'idle', interrupted: { at: 1 } as never },
      [
        {
          kind: 'user',
          id: 'u-dig',
          turnId: 1,
          text: 'Check ⟦SL:c1⟧ and ⟦SL:orphan⟧',
          createdAt: 100,
          sessionLinks: [{ id: 'c1', targetSessionId: 's2', targetTitle: 'Auth', mode: 'read', readScope: 'last_turn' }],
        },
      ],
    );
    expect(digest.activity).toBe('Check [📖 Auth] and');
    expect(digest.activity).not.toContain('⟦SL:');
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
      error: 'Err secret [redacted-placeholder]',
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

    // Kimi R9 P2-3: sessionLink.submit checks attachment limits against dispatch target engine (not host) and rejects cross-workspace uploads BEFORE disk write
    const attTmp = mkdtempSync(join(tmpdir(), 'sl-rpc-att-'));
    mockedUserDataDir = attTmp;
    try {
      const submitTargetPort: SessionLinkServicePort = {
        ...mockPort,
        submitFromUi: vi.fn(async () => ({ ok: true, mode: 'dispatch' as const, linkId: 'lnk_att_ok', targetSessionId: 's_omp' })),
      };
      const metasMap = new Map([
        ['s_claude', { id: 's_claude', engine: 'claude', cwd: '/repo/same', title: 'Host Claude', chatMode: 'work', status: 'idle', updatedAt: 1 }],
        ['s_omp', { id: 's_omp', engine: 'omp', cwd: '/repo/same', title: 'Target OMP', chatMode: 'work', status: 'idle', updatedAt: 1 }],
        ['s_other', { id: 's_other', engine: 'omp', cwd: '/repo/other', title: 'Other WS', chatMode: 'work', status: 'idle', updatedAt: 1 }],
      ]);
      const attRoutes = createSessionLinkRoutes(() => ({
        apps: { sessionLink: new SessionLinkAppService({ sessionLink: submitTargetPort }) },
        deps: {
          sessions: {
            list: () => [...metasMap.values()],
            metaOf: (id: string) => metasMap.get(id),
          },
        } as unknown as import('../remote/rpcShared').RpcDeps,
        requireSession: (id) => ({ id: String(id) }),
      }));
      const sixPngs = Array.from({ length: 6 }, (_, i) => ({
        name: `img${i}.png`,
        mime: 'image/png',
        dataBase64: 'iVBORw0KGgo=',
      }));
      await expect(
        attRoutes['sessionLink.submit']!(
          {
            hostSessionId: 's_claude',
            text: 'Dispatch 6 images to OMP',
            attachments: sixPngs,
            links: [{ id: 'c_omp', targetSessionId: 's_omp', mode: 'dispatch', readScope: 'recent_3' }],
          },
          {} as never,
        ),
      ).rejects.toThrow();
      // Reject happened before ingestAttachments wrote any upload files to disk
      const uploadsRoot = join(attTmp, 'remote-attachments');
      if (existsSync(uploadsRoot)) {
        expect(readdirSync(uploadsRoot)).toEqual([]);
      }
      expect(submitTargetPort.submitFromUi).not.toHaveBeenCalled();

      // Cross-workspace dispatch with attachment rejects cleanly without hitting disk
      const crossAck = (await attRoutes['sessionLink.submit']!(
        {
          hostSessionId: 's_claude',
          text: 'Cross ws upload',
          attachments: [sixPngs[0]!],
          links: [{ id: 'c_cross', targetSessionId: 's_other', mode: 'dispatch', readScope: 'recent_3' }],
        },
        {} as never,
      )) as { ok: boolean; error?: string };
      expect(crossAck.ok).toBe(false);
      if (existsSync(uploadsRoot)) {
        expect(readdirSync(uploadsRoot)).toEqual([]);
      }

      // Kimi R9 P2-2: Real OutboxStore + SessionQueueCoordinator dequeue path serializes read-mode selections ONCE with clean displayText
      const coordOutbox = new OutboxStore({ filePath: join(attTmp, 'coord-outbox.json'), debounceMs: 50 });
      const causality = new CommandCausalityTracker();
      const dispatchedPrompts: Array<{ text: string; displayText?: string; selectionsCount: number }> = [];
      const hostMeta = {
        id: 'A',
        engine: 'claude' as const,
        title: 'Host A',
        cwd: '/repo/same',
        chatMode: 'work' as const,
        modelId: 'sonnet',
        permissionMode: 'default' as const,
        planMode: false,
        status: 'idle' as const,
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      };
      const coordPrompt: QueueCoordinatorHost['prompt'] = async (
        _sid,
        text,
        _atts,
        _eff,
        _uid,
        _origin,
        extras,
        _ack,
        _skip,
        _cmd,
        onAccepted,
      ) => {
        dispatchedPrompts.push({
          text,
          displayText: extras?.displayText,
          selectionsCount: extras?.selections?.length ?? 0,
        });
        onAccepted?.();
        return { delivered: true };
      };
      const coord = new SessionQueueCoordinator({
        sessions: new Map([
          [
            'A',
            {
              meta: hostMeta,
              adapter: { id: 'adp' },
              runtime: undefined,
            } as unknown as import('../engine/session/sessionTypes').LiveSession,
          ],
        ]),
        outbox: coordOutbox,
        commandCausality: causality,
        isDispatching: () => false,
        isUndoing: () => false,
        isClosing: () => false,
        isCancelling: () => false,
        worktreeOpBlocking: () => false,
        hasActiveTurnRetry: () => false,
        isShuttingDown: () => false,
        prompt: coordPrompt,
        steer: async () => false,
        cancelSteer: async () => 'unknown',
        setGoal: async () => {},
        onQueueConsumed: () => {},
        newId: () => 'coord-id',
        dispatchDelayMs: 0,
      } as unknown as QueueCoordinatorHost);

      const slStoreCoord = new SessionLinkStore(() => join(attTmp, 'coord-links.json'));
      const slSvcCoord = new SessionLinkService({
        sessions: {
          list: () => [hostMeta, { ...hostMeta, id: 'B', title: 'Target B' }],
          metaOf: (id) => (id === 'A' ? hostMeta : id === 'B' ? { ...hostMeta, id: 'B', title: 'Target B' } : undefined),
          hasSession: (id) => id === 'A' || id === 'B',
          getMessages: () => [],
          getMessagesAsync: async () => [],
          isUserStopped: () => false,
          isSessionBusy: () => false,
          outboxList: (sid) => coordOutbox.get(sid),
          automatedPromptBlockingStatus: () => null,
          appendSystemNote: async () => {},
          enqueuePrompt: async (inp) => {
            coordOutbox.enqueue({
              sessionId: inp.sessionId,
              id: inp.clientId,
              text: inp.text,
              selections: inp.selections,
              sessionLinks: inp.sessionLinks,
              ...(inp.effort ? { effort: inp.effort } : {}),
            });
          },
          prompt: async () => ({ delivered: true }),
          onCommandSettled: () => () => {},
        },
        settings: {
          get: () => ({ ...DEFAULT_SESSION_LINK_SETTINGS }),
          getSettings: () => ({ sessionLink: { ...DEFAULT_SESSION_LINK_SETTINGS } } as unknown as AppSettings),
          getLanguage: () => 'en',
        },
        store: slStoreCoord,
        notify: { onStateChanged: () => {} },
      });

      coordOutbox.enqueue({ sessionId: 'A', id: 'existing-head', text: 'First queued item' });
      const readEnqAck = await slSvcCoord.submitFromUi({
        hostSessionId: 'A',
        text: 'Read B with selection',
        selections: [
          {
            id: 'sel-once',
            path: '/repo/same/x.ts',
            fileName: 'x.ts',
            ext: 'ts',
            startLine: 1,
            endLine: 2,
            text: 'const y = 2;',
          },
        ],
        links: [{ id: 'lr_c', targetSessionId: 'B', mode: 'read', readScope: 'recent_3' }],
      });
      expect(readEnqAck.ok).toBe(true);
      expect(readEnqAck.queued).toBe(true);
      await coord.tryDispatchNext('A');
      await coord.tryDispatchNext('A');
      await vi.waitFor(() => {
        expect(dispatchedPrompts).toHaveLength(2);
      });
      const secondDispatch = dispatchedPrompts[1]!;
      expect(secondDispatch.selectionsCount).toBe(1);
      expect(secondDispatch.displayText).toBe('Read B with selection');
      expect((secondDispatch.text.match(/\/repo\/same\/x\.ts/g) ?? []).length).toBe(1);

      // Kimi R10 P2-3: Real createSessionLinkSessionPort -> OutboxStore -> SessionQueueCoordinator preserves inline marker displayText when dispatching to busy target B
      const portOutboxPath = join(attTmp, 'port-outbox.json');
      const portOutbox = new OutboxStore({ filePath: portOutboxPath, debounceMs: 50 });
      const readerMeta = { ...hostMeta, id: 'R', title: 'Reader R' };
      const targetBMeta = { ...hostMeta, id: 'B', title: 'Target B' };
      const realCausality = new CommandCausalityTracker();
      const portDispatched: Array<{ sid: string; text: string; displayText?: string }> = [];
      const realCoordPrompt: QueueCoordinatorHost['prompt'] = async (
        sid,
        text,
        _atts,
        _eff,
        _uid,
        _origin,
        extras,
        _ack,
        _skip,
        _cmd,
        onAccepted,
      ) => {
        portDispatched.push({ sid, text, displayText: extras?.displayText });
        onAccepted?.();
        return { delivered: true };
      };
      const realCoord = new SessionQueueCoordinator({
        sessions: new Map([
          [
            'B',
            {
              meta: targetBMeta,
              adapter: { id: 'adp' },
              runtime: undefined,
            } as unknown as import('../engine/session/sessionTypes').LiveSession,
          ],
        ]),
        outbox: portOutbox,
        commandCausality: realCausality,
        isDispatching: () => false,
        isUndoing: () => false,
        isClosing: () => false,
        isCancelling: () => false,
        worktreeOpBlocking: () => false,
        hasActiveTurnRetry: () => false,
        isShuttingDown: () => false,
        prompt: realCoordPrompt,
        steer: async () => false,
        cancelSteer: async () => 'unknown',
        setGoal: async () => {},
        onQueueConsumed: () => {},
        newId: () => 'port-coord-id',
        dispatchDelayMs: 0,
      } as unknown as QueueCoordinatorHost);

      const fakeSessionMgr = {
        list: () => [hostMeta, targetBMeta, readerMeta],
        metaOf: (id: string) =>
          id === 'A' ? hostMeta : id === 'B' ? targetBMeta : id === 'R' ? readerMeta : undefined,
        getMessages: (id: string): UnifiedMessage[] =>
          id === 'R' ? [{ kind: 'text', id: 'r1', turnId: 1, text: 'Reader context payload', streaming: false, createdAt: 5 }] : [],
        peekCachedMessages: () => undefined,
        getMessagesAsync: async (id: string): Promise<UnifiedMessage[]> =>
          id === 'R' ? [{ kind: 'text', id: 'r1', turnId: 1, text: 'Reader context payload', streaming: false, createdAt: 5 }] : [],
        isUserStopped: () => false,
        isErrorHeld: () => false,
        isSessionBusy: () => false,
        isDispatching: () => false,
        outboxList: (sid: string) => portOutbox.get(sid),
        automatedPromptBlockingStatus: () => null,
        appendSystemNote: async () => {},
        prompt: async () => ({ delivered: true }),
        outboxEnqueue: async (inp: Parameters<OutboxStore['enqueue']>[0]) => ({ enqueued: portOutbox.enqueue(inp) }),
        outboxFlushSyncOrThrow: () => {
          portOutbox.flushSyncOrThrow();
        },
        outboxRemove: (sid: string, id: string) => portOutbox.remove(sid, id),
        commandCausality: realCausality,
      } as unknown as import('../engine/SessionManager').SessionManager;

      const realPort = createSessionLinkSessionPort(fakeSessionMgr);
      const slSvcPort = new SessionLinkService({
        sessions: realPort,
        settings: {
          get: () => ({ ...DEFAULT_SESSION_LINK_SETTINGS }),
          getSettings: () => ({ sessionLink: { ...DEFAULT_SESSION_LINK_SETTINGS } } as unknown as AppSettings),
          getLanguage: () => 'zh',
        },
        store: slStoreCoord,
        notify: { onStateChanged: () => {} },
      });

      portOutbox.enqueue({ sessionId: 'B', id: 'busy-head-b', text: 'Existing busy task' });
      const queuedDispAck = await slSvcPort.submitFromUi({
        hostSessionId: 'A',
        text: '⟦SL:lr_q⟧ Queued dispatch task',
        links: [
          { id: 'lr_q', targetSessionId: 'R', targetTitle: 'Reader R', mode: 'read', readScope: 'recent_3' },
          { id: 'ld_q', targetSessionId: 'B', targetTitle: 'Target B', mode: 'dispatch', awaitReturn: false, readScope: 'recent_3' },
        ],
      });
      expect(queuedDispAck.ok).toBe(true);
      expect(queuedDispAck.queued).toBe(true);
      const queuedItem = portOutbox.get('B')[1]!;
      expect(queuedItem.text).toContain('[📖 Reader R]');
      expect(queuedItem.displayText).toContain('⟦SL:lr_q⟧');
      expect(queuedItem.displayText).not.toContain('⟦SL:ld_q⟧');

      portOutbox.flushSyncOrThrow();
      const reloadedOutbox = new OutboxStore({ filePath: portOutboxPath });
      expect(reloadedOutbox.get('B')[1]?.displayText).toContain('⟦SL:lr_q⟧');

      await realCoord.tryDispatchNext('B');
      await realCoord.tryDispatchNext('B');
      await vi.waitFor(() => {
        expect(portDispatched).toHaveLength(2);
      });
      expect(portDispatched[1]!.text).toContain('[📖 Reader R]');
      expect(portDispatched[1]!.displayText).toContain('⟦SL:lr_q⟧');
      expect(portDispatched[1]!.displayText).not.toContain('⟦SL:ld_q⟧');

      await slSvcPort.stop();
      await slSvcCoord.stop();
    } finally {
      mockedUserDataDir = '';
      rmSync(attTmp, { recursive: true, force: true });
    }
  });

  it('autoTitleIfDefault expands ⟦SL:id⟧ without falling back to raw orphan markers and SessionLinkReader.listCandidates expands previews', async () => {
    const renamed: Array<{ sessionId: string; title: string }> = [];
    const hostMeta: SessionMeta = {
      id: 's_host_t',
      engine: 'claude',
      title: '新会话',
      cwd: '/repo/ws',
      chatMode: 'work',
      modelId: 'sonnet',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 10,
      updatedAt: 20,
      pinned: false,
    };
    const orphanMeta: SessionMeta = { ...hostMeta, id: 's_orphan_t', title: 'New chat' };
    const candInline: SessionMeta = { ...hostMeta, id: 's_cand_inline', title: 'Inline Candidate' };
    const candOrphan: SessionMeta = { ...hostMeta, id: 's_cand_orphan', title: 'Orphan Only' };
    const links: SessionLinkDraftItem[] = [
      { id: 'sl_1', targetSessionId: 's_target', targetTitle: 'Auth Service', mode: 'read', readScope: 'recent_3' },
    ];

    const appSvc = new SessionDispatchAppService({
      sessions: {
        list: () => [hostMeta, orphanMeta],
        metaOf: (id) => (id === 's_host_t' ? hostMeta : id === 's_orphan_t' ? orphanMeta : undefined),
        prompt: async () => ({ delivered: true }),
        steer: async () => true,
        cancelSteer: async () => 'cancelled',
        cancel: async () => ({}),
        cancelSubagents: async () => ({ cancelled: 0, noop: 0, failed: 0 }),
        setGoal: async () => {},
        controlGoal: async () => {},
        fork: async () => hostMeta,
        warmUp: async () => {},
        rename: (sessionId, title) => {
          renamed.push({ sessionId, title });
        },
      },
      settings: {
        get: () => ({ language: 'zh', titleGen: { mode: 'off' } }) as unknown as AppSettings,
      },
    });

    await appSvc.prompt({
      sessionId: 's_host_t',
      text: '⟦SL:sl_1⟧ 检查登录鉴权流程',
      sessionLinks: links,
      autoTitle: true,
    });
    expect(renamed).toContainEqual({ sessionId: 's_host_t', title: '[📖 Auth Service] 检查登录鉴权' });

    await appSvc.prompt({
      sessionId: 's_orphan_t',
      text: '⟦SL:orphan_only⟧',
      autoTitle: true,
    });
    expect(renamed.find((r) => r.sessionId === 's_orphan_t')).toBeUndefined();

    const reader = new SessionLinkReader(
      {
        list: () => [hostMeta, candInline, candOrphan],
        metaOf: (id) => [hostMeta, candInline, candOrphan].find((m) => m.id === id),
        hasSession: (id) => [hostMeta, candInline, candOrphan].some((m) => m.id === id),
        getMessages: (id) => {
          if (id === 's_cand_inline') {
            return [
              {
                kind: 'user',
                id: 'mu1',
                turnId: 1,
                text: 'Compare ⟦SL:sl_1⟧ and ⟦SL:orphan⟧',
                sessionLinks: links,
                createdAt: 10,
              },
            ];
          }
          if (id === 's_cand_orphan') {
            return [
              { kind: 'text', id: 'mt0', turnId: 1, text: 'Fallback answer text', streaming: false, createdAt: 5 },
              { kind: 'user', id: 'mu2', turnId: 2, text: '⟦SL:orphan⟧', createdAt: 10 },
            ];
          }
          return [];
        },
        isSessionBusy: () => false,
        appendSystemNote: async () => {},
        prompt: async () => ({ delivered: true }),
        onCommandSettled: () => () => {},
      },
      {
        get: () => ({ ...DEFAULT_SESSION_LINK_SETTINGS }),
        getSettings: () => ({ sessionLink: { ...DEFAULT_SESSION_LINK_SETTINGS } } as unknown as AppSettings),
        getLanguage: () => 'zh',
      },
    );
    const candidates = reader.listCandidates({ hostSessionId: 's_host_t' });
    const inlineItem = candidates.find((c) => c.sessionId === 's_cand_inline');
    const orphanItem = candidates.find((c) => c.sessionId === 's_cand_orphan');
    expect(inlineItem?.lastMessagePreview).toContain('Compare [📖 Auth Service] and');
    expect(inlineItem?.lastMessagePreview).not.toContain('⟦SL:');
    expect(orphanItem?.lastMessagePreview).toBe('Fallback answer text');
  });

  it('Audit fixes B5 & B7: validates fileAttachments/selections against Host roots across same-repo worktrees and avoids orphaned upload writes on disabled/replay/reject', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sl-rpc-b5b7-'));
    const prevUserData = mockedUserDataDir;
    mockedUserDataDir = dir;
    try {
      const hostMeta: SessionMeta = {
        id: 's_host_wt',
        engine: 'claude',
        title: 'Main Repo',
        cwd: '/repo',
        workspaceRoots: ['/repo'],
        chatMode: 'work',
        modelId: 'sonnet',
        permissionMode: 'default',
        planMode: false,
        status: 'idle',
        createdAt: 100,
        updatedAt: 200,
        pinned: false,
      };
      const targetWtMeta: SessionMeta = {
        id: 's_target_wt',
        engine: 'codex',
        title: 'Isolated WT',
        cwd: '/userData/worktrees/wt-1',
        workspaceRoots: ['/userData/worktrees/wt-1'],
        worktree: {
          branch: 'feat/wt-1',
          entries: [
            {
              sourceRepo: '/repo',
              repoRoot: '/repo',
              branch: 'feat/wt-1',
              path: '/userData/worktrees/wt-1',
              managed: true,
              baseCommit: 'deadbeef',
            },
          ],
        },
        chatMode: 'work',
        modelId: 'gpt-5',
        permissionMode: 'default',
        planMode: false,
        status: 'idle',
        createdAt: 100,
        updatedAt: 200,
        pinned: false,
      };

      const metasMap = new Map<string, SessionMeta>([
        [hostMeta.id, hostMeta],
        [targetWtMeta.id, targetWtMeta],
      ]);

      let settingsEnabled = true;
      let submitResult: { ok: boolean; mode: 'dispatch'; linkId?: string; error?: string; blockedReason?: 'cycle' } = {
        ok: true,
        mode: 'dispatch',
        linkId: 'lnk_wt_1',
      };
      let replayAck: { ok: boolean; mode: 'dispatch'; linkId: string } | undefined;

      const submitSpy = vi.fn(async () => submitResult);
      const mockPort: SessionLinkServicePort = {
        listCandidates: () => [],
        getOutline: vi.fn(),
        readSlice: vi.fn(),
        materializeReadLinks: vi.fn(async () => ''),
        submitFromUi: submitSpy,
        peekClientNonceReplay: vi.fn(async () => replayAck),
        getState: () => ({
          protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
          settings: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: settingsEnabled },
          records: [],
          alerts: [],
        }),
        cancelLink: vi.fn(async () => true),
        dismissAlerts: vi.fn(),
        setComposerPresence: vi.fn(),
        onSessionDeleted: vi.fn(),
        onSessionClosed: vi.fn(),
        onTurnEnded: vi.fn(),
      };
      const routes = createSessionLinkRoutes(() => ({
        apps: { sessionLink: new SessionLinkAppService({ sessionLink: mockPort }) },
        deps: {
          sessions: {
            list: () => [...metasMap.values()],
            metaOf: (id: string) => metasMap.get(id),
          },
        } as unknown as import('../remote/rpcShared').RpcDeps,
        requireSession: (id) => ({ id: String(id) }),
      }));

      // B5: Host fileAttachment & CodeSelection inside /repo succeed even though Target is worktree /userData/worktrees/wt-1
      const wtAck = await routes['sessionLink.submit']!(
        {
          hostSessionId: hostMeta.id,
          text: 'Inspect host file on worktree target',
          fileAttachments: ['/repo/src/app.ts'],
          selections: [
            {
              id: 'sel-wt',
              path: '/repo/src/app.ts',
              fileName: 'app.ts',
              ext: 'ts',
              startLine: 1,
              endLine: 10,
              text: 'export const a = 1;',
            },
          ],
          links: [{ id: 'c_wt', targetSessionId: targetWtMeta.id, mode: 'dispatch', readScope: 'recent_3' }],
        },
        {} as never,
      );
      expect(wtAck).toMatchObject({ ok: true, linkId: 'lnk_wt_1' });
      // 产品按宿主路径语义归一：Windows 上 /repo/src/app.ts 会落到当前盘符根，
      // 期望值同样走 resolve，避免把 POSIX 字面量当成跨平台真值。
      const hostFilePath = resolve('/repo/src/app.ts');
      expect(submitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          attachments: [hostFilePath],
          selections: [expect.objectContaining({ path: hostFilePath })],
        }),
      );

      // B7a: Disabled settings skips attachment write to disk
      settingsEnabled = false;
      const uploadsDir = join(dir, 'remote-attachments', targetWtMeta.id);
      const disAck = await routes['sessionLink.submit']!(
        {
          hostSessionId: hostMeta.id,
          text: 'Disabled',
          attachments: [{ name: 'a.png', mime: 'image/png', dataBase64: 'iVBORw0KGgo=' }],
          links: [{ id: 'c_dis', targetSessionId: targetWtMeta.id, mode: 'dispatch', readScope: 'recent_3' }],
        },
        {} as never,
      );
      expect(disAck).toMatchObject({ ok: false });
      expect(existsSync(uploadsDir)).toBe(false);
      settingsEnabled = true;

      // B7b: clientNonce replay skips attachment write to disk
      replayAck = { ok: true, mode: 'dispatch', linkId: 'lnk_replayed' };
      const repAck = await routes['sessionLink.submit']!(
        {
          hostSessionId: hostMeta.id,
          text: 'Replay',
          attachments: [{ name: 'b.png', mime: 'image/png', dataBase64: 'iVBORw0KGgo=' }],
          links: [{ id: 'c_rep', targetSessionId: targetWtMeta.id, mode: 'dispatch', readScope: 'recent_3' }],
          clientNonce: 'n_replay',
        },
        {} as never,
      );
      expect(repAck).toEqual(replayAck);
      expect(existsSync(uploadsDir)).toBe(false);
      replayAck = undefined;

      // B7c: loopBlocked / !ok unlinks uploaded files so no orphan remains on disk
      submitResult = { ok: false, mode: 'dispatch', linkId: 'sl_blk_1', blockedReason: 'cycle', error: 'cycle' };
      const blkAck = await routes['sessionLink.submit']!(
        {
          hostSessionId: hostMeta.id,
          text: 'Blocked',
          attachments: [{ name: 'c.png', mime: 'image/png', dataBase64: 'iVBORw0KGgo=' }],
          links: [{ id: 'c_blk', targetSessionId: targetWtMeta.id, mode: 'dispatch', readScope: 'recent_3' }],
        },
        {} as never,
      );
      expect(blkAck).toMatchObject({ ok: false, blockedReason: 'cycle' });
      expect(readdirSync(uploadsDir)).toEqual([]);

      // B8: sessionLink.sourceOutline route & OutboxStore transient dispatchContext roundtrip (omitted from remote projection)
      const sourceOutlineSpy = vi.fn(async () => ({
        sessionId: hostMeta.id,
        title: hostMeta.title,
        engine: hostMeta.engine,
        kind: 'project' as const,
        workspaceKey: 'dir:/repo/main',
        totalTurns: 1,
        offset: 0,
        turns: [{ id: 'u_src_1', turnIndex: 0, question: 'Host question' }],
        changedFiles: [],
        hasCompactionSummary: false,
      }));
      const srcPort: SessionLinkServicePort = {
        ...mockPort,
        getSourceOutline: sourceOutlineSpy,
      };
      const srcRoutes = createSessionLinkRoutes(() => ({
        apps: { sessionLink: new SessionLinkAppService({ sessionLink: srcPort }) },
        deps: {
          sessions: {
            list: () => [...metasMap.values()],
            metaOf: (id: string) => metasMap.get(id),
          },
        } as unknown as import('../remote/rpcShared').RpcDeps,
        requireSession: (id) => ({ id: String(id) }),
      }));
      const srcOutlineRes = await srcRoutes['sessionLink.sourceOutline']!({ hostSessionId: hostMeta.id }, {} as never);
      expect(sourceOutlineSpy).toHaveBeenCalledWith({ hostSessionId: hostMeta.id, offset: undefined, limit: undefined });
      expect((srcOutlineRes as { turns: Array<{ id: string }> }).turns[0]?.id).toBe('u_src_1');

      const outboxTmp = join(dir, 'outbox-dc.json');
      const dcOutbox = new OutboxStore({ filePath: outboxTmp });
      const enq = dcOutbox.enqueue({
        sessionId: 'B',
        text: 'Exec task',
        dispatchContext: '<dispatch_source_context id="A">Snapshot</dispatch_source_context>',
      });
      expect(dcOutbox.get('B')[0]?.dispatchContext).toContain('<dispatch_source_context');
      expect(enq.item.dispatchContext).toContain('<dispatch_source_context');
      const pushedQueues: unknown[] = [];
      handleQueuesSyncImpl(
        {
          isInactive: () => false,
          queueMirror: new Map(),
          push: (_method, params) => pushedQueues.push(params),
        },
        [{ sessionId: 'B', items: [{ id: enq.item.id, text: enq.item.text }] }],
      );
      expect(JSON.stringify(pushedQueues)).not.toContain('dispatchContext');
      dcOutbox.flushSyncOrThrow();
      const reloaded = new OutboxStore({ filePath: outboxTmp });
      expect(reloaded.get('B')[0]?.dispatchContext).toContain('Snapshot');

      // Transient dispatchReadBudget on UnifiedMessage.sessionLink is stripped from RemoteMessage projection
      const { toRemoteMessages } = await import('../remote/settingsProjection');
      const [remoteUser] = toRemoteMessages([
        {
          kind: 'user',
          id: 'u-proj-sl',
          turnId: 1,
          text: 'Delegated work',
          createdAt: 500,
          sessionLink: {
            version: 1,
            linkId: 'sl_proj_1',
            source: { sessionId: 'A', title: 'Host A' },
            awaitReturn: true,
            dispatchReadBudget: 15_000,
          },
        },
      ]);
      expect(remoteUser?.kind === 'user' ? remoteUser.sessionLink?.linkId : undefined).toBe('sl_proj_1');
      expect(remoteUser?.kind === 'user' ? remoteUser.sessionLink?.dispatchReadBudget : 'unexpected').toBeUndefined();
    } finally {
      mockedUserDataDir = prevUserData;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
