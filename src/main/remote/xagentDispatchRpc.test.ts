import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
import { XAGENT_DISPATCH_SPEC_VERSION, XAgentDispatchUnavailableError } from '@shared/xagentDispatch';
import type { AppSettings, QueuedMessage, SessionMeta } from '@shared/types';
import { createDomainEventBus } from '../app/domainEventBus';
import type { RemoteService } from './remoteService';
import { attachRemoteProjectionSubscriber, seedRemoteInitialQueues, toRemoteQueueConsumedItem, toRemoteQueuedItem } from './RemoteProjectionSubscriber';
import { RemoteError } from './deviceRegistry';
import { sessionEnqueue, sessionRemoveQueued, sessionSteerQueued, type RpcSessionControlHost } from './rpcSessionControlHandlers';
import { remoteSessionSend, type RpcSessionRouteHost } from './rpcSessionRoutes';
import { pickQueueXAgentFields, toPublicSettings, toRemoteMessages } from './settingsProjection';
import { throwAsRemoteError } from './rpcShared';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-test', getName: () => 'CyberSlots', getVersion: () => '0.1.0' },
  BrowserWindow: class {},
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function baseMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'claude',
    title: 'Main',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

function makeSettings(over: Partial<AppSettings> = {}): AppSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['codex', 'claude'],
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'managed' },
    computerUse: false,
    computerUseMode: 'foreground',
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
    titleGen: { mode: 'program', baseUrl: '', apiKey: '', model: '' },
    workspaces: [],
    remote: { enabled: false },
    xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: true },
    ...over,
  } as unknown as AppSettings;
}

describe('settings & queue XAgent dispatch projections', () => {
  it('exposes xagentDispatchVersion in PublicSettings and preserves valid xagentDispatch in message/queue projections', () => {
    const pub = toPublicSettings(makeSettings());
    expect(pub.xagentDispatchVersion).toBe(XAGENT_DISPATCH_SPEC_VERSION);

    const spec = { version: 1 as const, dispatchId: 'd1', targets: [{ engine: 'codex' as const, modelId: 'gpt-5.4' }] };
    expect(pickQueueXAgentFields({ xagentDispatch: spec })).toEqual({ xagentDispatch: spec });
    expect(pickQueueXAgentFields({ xagentDispatch: { targets: [{}], access: 'worktree' } })).toEqual({});

    const msgs = toRemoteMessages([{
      kind: 'user',
      id: 'u1',
      turnId: 1,
      text: 'delegate this',
      createdAt: 100,
      xagentDispatch: spec,
    }]);
    expect(msgs[0]).toMatchObject({ kind: 'user', xagentDispatch: spec });
  });
});

describe('remote RPC routes & queue control with xagentDispatch', () => {
  function makeRouteHost(meta: SessionMeta, xagentEnabled = true) {
    const prompt = vi.fn(async () => ({ delivered: true as const }));
    const host = {
      deps: {
        sessions: {
          list: () => [meta],
          metaOf: () => meta,
          hasSession: () => true,
          isDispatching: () => false,
          isUndoing: () => false,
        },
        service: { promptEffort: () => 'high' },
        settings: { get: () => makeSettings({ xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: xagentEnabled } }) },
      },
      apps: {
        sessionDispatch: { prompt },
      },
    } as unknown as RpcSessionRouteHost;
    return { host, prompt };
  }

  function makeControlHost(meta: SessionMeta, opts: { xagentEnabled?: boolean; outboxItems?: unknown[] } = {}) {
    const enqueueRemote = vi.fn(async () => true);
    const steer = vi.fn(async () => true);
    const removeRemoteQueued = vi.fn(async () => true);
    const host = {
      deps: {
        sessions: {
          list: () => [meta],
          metaOf: () => meta,
          hasSession: () => true,
          isDispatching: () => false,
          isUndoing: () => false,
          outboxList: () => opts.outboxItems ?? [],
        },
        settings: { get: () => makeSettings({ xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: opts.xagentEnabled ?? true } }) },
      },
      apps: {
        sessionDispatch: { enqueueRemote, steer, steerRemoteQueued: vi.fn(async () => undefined), removeRemoteQueued },
      },
    } as unknown as RpcSessionControlHost;
    return { host, enqueueRemote, steer };
  }

  it('forwards valid xagentDispatch on session.send, session.enqueue, and unsynced session.steerQueued', async () => {
    const validSpec = { targets: [{ engine: 'codex', modelId: 'gpt-5.4' }] };
    const { host: routeHost, prompt } = makeRouteHost(baseMeta());
    await remoteSessionSend(routeHost, { sessionId: 's1', text: 'check', nonce: 'nonce-0001', xagentDispatch: validSpec }, { connId: 'c1', deviceId: 'd1' });
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1',
      xagentDispatch: { version: 1, targets: [{ engine: 'codex', modelId: 'gpt-5.4' }] },
    }));

    const { host: ctrlHost, enqueueRemote, steer } = makeControlHost(baseMeta({ status: 'running' }), {
      outboxItems: [{ id: 'q-synced', xagentDispatch: { version: 1, targets: [{ engine: 'codex' }] } }],
    });
    await sessionEnqueue(ctrlHost, { sessionId: 's1', text: 'later', clientId: 'c1', xagentDispatch: validSpec });
    expect(enqueueRemote).toHaveBeenCalledWith(expect.objectContaining({
      xagentDispatch: { version: 1, targets: [{ engine: 'codex', modelId: 'gpt-5.4' }] },
    }));

    await sessionSteerQueued(ctrlHost, { sessionId: 's1', id: 'local-1', text: 'steer now', xagentDispatch: validSpec });
    expect(steer).toHaveBeenCalledWith(expect.objectContaining({
      xagentDispatch: { version: 1, targets: [{ engine: 'codex', modelId: 'gpt-5.4' }] },
    }));

    const removed = await sessionRemoveQueued(ctrlHost, { sessionId: 's1', id: 'q-synced' });
    expect(removed.xagentDispatch).toEqual({ version: 1, targets: [{ engine: 'codex' }] });
  });

  it('rejects disabled XAgent / unsupported caller / goal+xagent collisions explicitly (never strips silently)', async () => {
    const validSpec = { targets: [{ engine: 'codex' }] };

    const { host: disabledRoute, prompt } = makeRouteHost(baseMeta(), false);
    await expect(
      remoteSessionSend(disabledRoute, { sessionId: 's1', text: 'check', nonce: 'nonce-0002', xagentDispatch: validSpec }, { connId: 'c1', deviceId: 'd1' }),
    ).rejects.toMatchObject({ code: 4012 } satisfies Partial<RemoteError>);
    expect(prompt).not.toHaveBeenCalled();

    const { host: kimiRoute } = makeRouteHost(baseMeta({ engine: 'kimi' }), true);
    await expect(
      remoteSessionSend(kimiRoute, { sessionId: 's1', text: 'check', nonce: 'nonce-0003', xagentDispatch: validSpec }, { connId: 'c1', deviceId: 'd1' }),
    ).rejects.toMatchObject({ code: 4012 } satisfies Partial<RemoteError>);

    const { host: ctrlHost, enqueueRemote, steer } = makeControlHost(baseMeta({ status: 'running' }), { xagentEnabled: true });
    await expect(
      sessionEnqueue(ctrlHost, { sessionId: 's1', text: 'both', goal: true, xagentDispatch: validSpec }),
    ).rejects.toMatchObject({ code: -32602 } satisfies Partial<RemoteError>);
    expect(enqueueRemote).not.toHaveBeenCalled();

    const { host: disabledCtrl } = makeControlHost(baseMeta({ status: 'running' }), { xagentEnabled: false });
    await expect(
      sessionSteerQueued(disabledCtrl, { sessionId: 's1', id: 'local-2', text: 'steer', xagentDispatch: validSpec }),
    ).rejects.toMatchObject({ code: 4012 } satisfies Partial<RemoteError>);
    expect(steer).not.toHaveBeenCalled();

    const steerSyncedHost = makeControlHost(baseMeta({ status: 'running' }), { xagentEnabled: false }).host;
    (steerSyncedHost.apps.sessionDispatch.steerRemoteQueued as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new XAgentDispatchUnavailableError('session_capability'),
    );
    await expect(
      sessionSteerQueued(steerSyncedHost, { sessionId: 's1', id: 'q-synced', text: 'steer', synced: true }),
    ).rejects.toMatchObject({ code: 4012 } satisfies Partial<RemoteError>);

    expect(() => throwAsRemoteError(new XAgentDispatchUnavailableError('session_capability'))).toThrowError(
      expect.objectContaining({ code: 4012 }),
    );
  });

  it('projects xagentDispatch in RemoteProjectionSubscriber queue snapshots, consumed events, and startup seed', () => {
    const spec = { version: 1 as const, dispatchId: 'd-proj', targets: [{ engine: 'codex' as const }] };
    const queued: QueuedMessage = { id: 'q1', text: 'Queue item', createdAt: 10, xagentDispatch: spec };
    expect(toRemoteQueuedItem(queued, 'zh').xagentDispatch).toEqual(spec);
    expect(toRemoteQueueConsumedItem(queued, 'zh').xagentDispatch).toEqual(spec);

    const handleQueuesSync = vi.fn();
    const handleQueueConsumed = vi.fn();
    const remote = { handleQueuesSync, handleQueueConsumed } as unknown as RemoteService;
    const settings = { get: () => makeSettings() } as never;
    const bus = createDomainEventBus();
    const unsub = attachRemoteProjectionSubscriber(bus, {
      getRemote: () => remote,
      settings,
      sessions: { metaOf: () => baseMeta(), outboxSnapshot: () => ({ s1: [queued] }) },
    });

    bus.emit({ type: 'outbox.snapshot', sessionId: 's1', items: [queued] });
    bus.emit({ type: 'outbox.consumed', sessionId: 's1', item: queued });
    seedRemoteInitialQueues(remote, settings, { s1: [queued] });

    expect(handleQueuesSync).toHaveBeenCalledWith([{ sessionId: 's1', items: [expect.objectContaining({ id: 'q1', xagentDispatch: spec })] }]);
    expect(handleQueueConsumed).toHaveBeenCalledWith({ sessionId: 's1', item: expect.objectContaining({ id: 'q1', xagentDispatch: spec }) });
    expect(handleQueuesSync).toHaveBeenCalledTimes(2);
    unsub();
  });
});
