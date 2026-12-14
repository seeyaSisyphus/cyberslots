/**
 * domainEventBus + 平行订阅器（DesktopShellSubscriber / RemoteProjectionSubscriber）单测：
 *  1) `emit()` 同步同帧派发（不延后到微任务/定时器，保持与 16ms flushBatchNow 的因果序）；
 *  2) 订阅器异常隔离：一个订阅器抛错经 `log.error` 留痕，绝不阻断其他平行订阅器；
 *  3) `bridgeSessionDomainPort` 将 SessionDomainEventPort 全 9 类事件桥接到总线，退订后干净摘除；
 *  4) `DesktopShellSubscriber` 与 `RemoteProjectionSubscriber` 平行消费与 XAgent 可见性过滤；
 *  5) `wireClearField` 产生显式 `null` 哨兵（BP-REMOTE-002）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logSpy = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-bus-test' },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({ log: logSpy }));

import { defaultAntigravityWarmupSettings } from '@shared/antigravityWarmup';
import { IPC } from '@shared/ipc';
import type { EngineEventEnvelope, QueuedMessage, SessionMeta, SubagentApplyStatus } from '@shared/types';
import { createDomainEventPort } from '../engine/session/domainEventPort';
import { SettingsStore } from '../config/settings';
import type { RemoteService } from '../remote/remoteService';
import {
  attachRemoteProjectionSubscriber,
  seedRemoteInitialQueues,
  wireClearField,
} from '../remote/RemoteProjectionSubscriber';
import { attachDesktopShellSubscriber, type DesktopShellPort } from './DesktopShellSubscriber';
import { bridgeSessionDomainPort, createDomainEventBus } from './domainEventBus';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 'Session 1',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

describe('domainEventBus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('emit() 同步同帧执行类型订阅与全局订阅，不落微任务延后', () => {
    const bus = createDomainEventBus();
    const order: string[] = [];

    bus.on('cron.changed', () => {
      order.push('typed-1');
    });
    bus.on('cron.changed', () => {
      order.push('typed-2');
    });
    bus.subscribe((ev) => {
      order.push(`global:${ev.type}`);
    });

    bus.emit({ type: 'cron.changed' });
    order.push('after-emit');

    expect(order).toEqual(['typed-1', 'typed-2', 'global:cron.changed', 'after-emit']);
  });

  it('单订阅器抛错经 log.error 留痕，且不阻断同类型后续订阅器与全局订阅器', () => {
    const bus = createDomainEventBus();
    const seen: string[] = [];

    bus.on('session.closed', ({ sessionId }) => {
      seen.push(`before:${sessionId}`);
      throw new Error('subscriber boom');
    });
    bus.on('session.closed', ({ sessionId }) => {
      seen.push(`after:${sessionId}`);
    });
    bus.subscribe((ev) => {
      if (ev.type === 'session.closed') seen.push(`global:${ev.sessionId}`);
    });

    expect(() => bus.emit({ type: 'session.closed', sessionId: 's1' })).not.toThrow();
    expect(seen).toEqual(['before:s1', 'after:s1', 'global:s1']);
    expect(logSpy.error).toHaveBeenCalledWith(
      'app.bus',
      'domain event typed listener failed',
      { type: 'session.closed' },
      expect.any(Error),
    );
  });

  it('bridgeSessionDomainPort 同步桥接全 9 类 SessionDomainEventPort 事件，且支持退订', () => {
    const bus = createDomainEventBus();
    const port = createDomainEventPort();
    const received: string[] = [];

    bus.subscribe((ev) => {
      received.push(ev.type);
    });
    const unsub = bridgeSessionDomainPort(bus, port);

    const env: EngineEventEnvelope = {
      sessionId: 's1',
      ts: 1,
      event: { type: 'text.delta', turnId: 1, text: 'hi' },
    };
    const qItem: QueuedMessage = { id: 'q1', text: 'next', createdAt: 1 };
    const status: SubagentApplyStatus = { engine: 'codex', pending: 1, degraded: false };

    port.emitEnvelopeBatch([env]);
    port.emitMetasChanged();
    port.emitSessionClosed('s1');
    port.emitSessionArchived('s1');
    port.emitUserTurnDispatched('s1');
    port.emitOutboxSnapshot('s1', [qItem]);
    port.emitOutboxConsumed('s1', qItem);
    port.emitSubagentApplied(status);
    port.emitPlanImplemented('s1', 'm1');

    expect(received).toEqual([
      'session.eventsBatch',
      'session.metasChanged',
      'session.closed',
      'session.archived',
      'session.userTurnDispatched',
      'outbox.snapshot',
      'outbox.consumed',
      'session.subagentApplied',
      'session.planImplemented',
    ]);

    unsub();
    received.length = 0;
    port.emitMetasChanged();
    port.emitSessionClosed('s1');
    port.emitSessionArchived('s1');
    port.emitUserTurnDispatched('s1');
    port.emitPlanImplemented('s1', 'm2');
    expect(received).toEqual([]);
  });

  it('DesktopShellSubscriber 与 RemoteProjectionSubscriber 平行消费且相互异常隔离', () => {
    const bus = createDomainEventBus();
    const desktopCalls: string[] = [];
    const remoteCalls: string[] = [];

    const desktopPort: DesktopShellPort = {
      send: (ch) => desktopCalls.push(`ipc:${ch}`),
      listMetasForBroadcast: () => [makeMeta()],
      listOpenInteractions: () => [],
      listQuestionNotificationRequestIds: () => [],
      listCronTasks: () => [],
      listCronRuns: () => [],
      refreshTrayMenu: () => desktopCalls.push('tray'),
      syncPetStatus: () => desktopCalls.push('pet'),
      markNotificationReadForRequest: (sid, rid) => desktopCalls.push(`readReq:${sid}:${rid}`),
      markNotificationReadForKind: (sid, kind) => desktopCalls.push(`readKind:${sid}:${kind}`),
      markNotificationReadForSession: (sid) => {
        desktopCalls.push(`readSess:${sid}`);
        throw new Error('desktop shell failed');
      },
      onParentUserTurn: (sid) => desktopCalls.push(`userTurn:${sid}`),
      onParentTurnEnded: (sid) => desktopCalls.push(`turnEnd:${sid}`),
      onParentSessionClosed: (sid) => desktopCalls.push(`parentClose:${sid}`),
      onParentSessionArchived: (sid) => desktopCalls.push(`parentArchive:${sid}`),
    };

    const fakeRemote = {
      ingestEngineEvents: (batch: EngineEventEnvelope[]) => remoteCalls.push(`events:${batch.length}`),
      scheduleListChanged: () => remoteCalls.push('listChanged'),
      dropSession: (sid: string, opts?: { deleted?: boolean }) =>
        remoteCalls.push(opts?.deleted ? `drop:${sid}:deleted` : `drop:${sid}`),
      ingestSubagentApplyStatus: () => remoteCalls.push('subagentApply'),
      handleQueuesSync: (entries: Array<{ sessionId: string; items: unknown[] }>) =>
        remoteCalls.push(`queues:${entries.map((e) => `${e.sessionId}=${e.items.length}`).join(',')}`),
      handleQueueConsumed: (p: { sessionId: string; item: { id: string } }) =>
        remoteCalls.push(`consumed:${p.sessionId}:${p.item.id}`),
      handleNotificationsChanged: () => remoteCalls.push('notif'),
      push: (method: string, params: unknown) => {
        const p = params as { parentSessionId?: string };
        remoteCalls.push(`push:${method}:${p?.parentSessionId ?? ''}`);
      },
      pushRuntimeFor: (sid: string) => remoteCalls.push(`runtime:${sid}`),
      markSessionUpdated: (sid: string) => remoteCalls.push(`updated:${sid}`),
      rpc: {
        pushCronUpdated: () => remoteCalls.push('cronUpdated'),
        pushCronRunsUpdated: () => remoteCalls.push('cronRunsUpdated'),
      },
    } as unknown as RemoteService;

    const settings = { get: () => ({ language: 'zh' }) } as unknown as SettingsStore;
    const metas = new Map<string, SessionMeta>([
      ['s-vis', makeMeta({ id: 's-vis' })],
      ['s-arch', makeMeta({ id: 's-arch', archived: true })],
    ]);

    attachDesktopShellSubscriber(bus, desktopPort);
    attachRemoteProjectionSubscriber(bus, {
      getRemote: () => fakeRemote,
      settings,
      sessions: {
        metaOf: (id) => metas.get(id),
        outboxSnapshot: () => ({}),
      },
    });

    // Desktop 抛出异常时，Remote 仍收到 session.closed
    bus.emit({ type: 'session.closed', sessionId: 's-vis' });
    expect(desktopCalls).toContain('readSess:s-vis');
    expect(remoteCalls).toContain('drop:s-vis');

    // 用户回合派发、归档与永久删除事件经总线透传给 DesktopShellPort / RemoteProjectionSubscriber
    bus.emit({ type: 'session.userTurnDispatched', sessionId: 's-vis' });
    expect(desktopCalls).toContain('userTurn:s-vis');
    bus.emit({ type: 'session.archived', sessionId: 's-vis' });
    expect(desktopCalls).toContain('parentArchive:s-vis');
    expect(remoteCalls).toContain('drop:s-vis');
    bus.emit({ type: 'session.deleted', sessionId: 's-vis' });
    expect(remoteCalls).toContain('drop:s-vis:deleted');

    // XAgent 可见性过滤：归档会话只送桌面，不推远端；askReady 同步刷新远端 runtime 计数
    bus.emit({ type: 'xagent.changed', parentSessionId: 's-arch', tasks: [] });
    expect(desktopCalls).toContain(`ipc:${IPC.xagentTasksChanged}`);
    expect(remoteCalls.some((c) => c.startsWith('push:xagent.tasksChanged'))).toBe(false);

    bus.emit({ type: 'xagent.changed', parentSessionId: 's-vis', tasks: [] });
    expect(remoteCalls).toContain('push:xagent.tasksChanged:s-vis');
    expect(remoteCalls).toContain('updated:s-vis');

    bus.emit({ type: 'xagent.askReady', parentSessionId: 's-vis', tasks: [] });
    expect(remoteCalls).toContain('push:xagent.askReturnReady:s-vis');
    expect(remoteCalls).toContain('runtime:s-vis');

    // Cron 与初始 Outbox 播种
    bus.emit({ type: 'cron.changed' });
    bus.emit({ type: 'cron.runsChanged' });
    expect(desktopCalls).toContain(`ipc:${IPC.cronChanged}`);
    expect(desktopCalls).toContain(`ipc:${IPC.cronRunsChanged}`);
    expect(remoteCalls).toContain('cronUpdated');
    expect(remoteCalls).toContain('cronRunsUpdated');

    seedRemoteInitialQueues(fakeRemote, settings, {
      's-vis': [{ id: 'q1', text: 'hello', createdAt: 1 }],
    });
    expect(remoteCalls).toContain('queues:s-vis=1');

    // BP-REMOTE-002：wireClearField 显式 null 在 JSON 往返后保留键
    const clearWire = JSON.parse(JSON.stringify(wireClearField('modelLabel'))) as Record<string, unknown>;
    expect(Object.hasOwn(clearWire, 'modelLabel')).toBe(true);
    expect(clearWire.modelLabel).toBeNull();
  });

  it('DesktopShellSubscriber turn.ended 按存活交互清未读，绝不借用 backgroundPending', () => {
    const bus = createDomainEventBus();
    const readKinds: string[] = [];
    const readRequests: string[] = [];
    const turnEnded: string[] = [];
    let open: Array<{ kind: 'permission' | 'ask_user'; requestId: string; background?: boolean; blocking?: boolean; persistence?: 'turn' | 'session' }> = [];
    let notificationRequestIds: string[] = [];

    const port: DesktopShellPort = {
      send: () => undefined,
      listMetasForBroadcast: () => [],
      listOpenInteractions: () => open,
      listQuestionNotificationRequestIds: () => notificationRequestIds,
      listCronTasks: () => [],
      listCronRuns: () => [],
      refreshTrayMenu: () => undefined,
      syncPetStatus: () => undefined,
      markNotificationReadForRequest: (sid, rid) => readRequests.push(`${sid}:${rid}`),
      markNotificationReadForKind: (sid, kind) => readKinds.push(`${sid}:${kind}`),
      markNotificationReadForSession: () => undefined,
      onParentTurnEnded: (sid) => turnEnded.push(sid),
    };
    attachDesktopShellSubscriber(bus, port);
    const emitTurnEnd = (stopReason: string, extra: Record<string, unknown> = {}) =>
      bus.emit({
        type: 'session.eventsBatch',
        batch: [{
          sessionId: 's-vis',
          ts: 1,
          event: { type: 'turn.ended', turnId: 1, stopReason, ...extra },
        } as EngineEventEnvelope],
      });
    const emitContextLost = () =>
      bus.emit({
        type: 'session.eventsBatch',
        batch: [{
          sessionId: 's-vis',
          ts: 1,
          event: { type: 'session.contextLost', reason: 'provider-session-conflict', transcript: '' },
        } as EngineEventEnvelope],
      });

    // 没有任何 open 交互：backgroundPending=true 也不得扣留未读（正交性回归锚点）。
    emitTurnEnd('end_turn', { backgroundPending: true });
    expect(readKinds).toEqual(['s-vis:question']);
    expect(turnEnded).toEqual(['s-vis']);

    // 后台会话级交互 + 非中止收尾：保留未读。
    readKinds.length = 0;
    open = [{ kind: 'ask_user', requestId: 'q-bg', background: true }];
    emitTurnEnd('end_turn');
    expect(readKinds).toEqual([]);

    // 混合：1 张后台存活 + 1 张本回合已取消前台卡通知 → 只逐条清前台。
    readRequests.length = 0;
    notificationRequestIds = ['q-bg', 'q-fg-cancelled'];
    emitTurnEnd('end_turn');
    expect(readKinds).toEqual([]);
    expect(readRequests).toEqual(['s-vis:q-fg-cancelled']);
    notificationRequestIds = [];

    // 前台交互 + 非中止收尾：不可再答，清未读。
    readKinds.length = 0;
    open = [{ kind: 'ask_user', requestId: 'q-fg' }];
    emitTurnEnd('background');
    expect(readKinds).toEqual(['s-vis:question']);

    // 显式停止 / 中止：后台卡也必须清。
    readKinds.length = 0;
    open = [{ kind: 'ask_user', requestId: 'q-bg', background: true }];
    emitTurnEnd('cancelled', { userStopped: true });
    expect(readKinds).toEqual(['s-vis:question']);

    // contextLost 仍无条件清。
    readKinds.length = 0;
    emitContextLost();
    expect(readKinds).toEqual(['s-vis:question']);
    expect(turnEnded.filter((sid) => sid === 's-vis')).toHaveLength(5);
  });

  it('settings.changed：DesktopShellSubscriber 过滤内部键与心跳，RemoteProjectionSubscriber 走 toPublicSettings 差集守卫', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-bus-settings-'));
    try {
      const store = new SettingsStore(dir);
      const bus = createDomainEventBus();
      const desktopSent: unknown[] = [];
      const thresholdsApplied: number[] = [];
      const warmupUpdated = vi.fn();
      const remotePushed: Array<{ method: string; params: unknown }> = [];
      const onSettingsApplied = vi.fn();

      const desktopPort: DesktopShellPort = {
        send: (ch, ...args) => desktopSent.push([ch, ...args]),
        listMetasForBroadcast: () => [],
        listOpenInteractions: () => [],
        listQuestionNotificationRequestIds: () => [],
        listCronTasks: () => [],
        listCronRuns: () => [],
        refreshTrayMenu: vi.fn(),
        syncPetStatus: vi.fn(),
        markNotificationReadForRequest: vi.fn(),
        markNotificationReadForKind: vi.fn(),
        markNotificationReadForSession: vi.fn(),
        applyDeviceThresholds: (next) => thresholdsApplied.push(next.deviceMonitor.thresholdPercent),
        onAntigravityWarmupSettingsUpdated: warmupUpdated,
      };
      const fakeRemote = {
        onSettingsApplied,
        push: (method: string, params: unknown) => remotePushed.push({ method, params }),
      } as unknown as RemoteService;

      attachDesktopShellSubscriber(bus, desktopPort);
      attachRemoteProjectionSubscriber(bus, {
        getRemote: () => fakeRemote,
        settings: store,
        sessions: { metaOf: () => undefined, outboxSnapshot: () => ({}) },
      });

      const base = store.get();
      const withBounds = { ...base, windowBounds: { width: 1200, height: 800, x: 5, y: 6 } };
      const withPet = { ...withBounds, petPos: { x: 100, y: 200 } };
      const withDev1 = {
        ...withPet,
        remote: {
          enabled: false,
          relayUrl: '',
          hostId: '',
          hostSecretEncrypted: '',
          deviceTrustHours: 168,
          devices: [{ deviceId: 'd1', deviceName: 'P', tokenHash: 'h', pairedAt: 1, lastSeenAt: 10 }],
        },
      };
      const withDevHeartbeat = {
        ...withDev1,
        remote: {
          ...withDev1.remote,
          devices: [{ deviceId: 'd1', deviceName: 'P', tokenHash: 'h', pairedAt: 1, lastSeenAt: 9999 }],
        },
      };

      // 纯内部字段与设备心跳变更：桌面与远端均零广播
      bus.emit({ type: 'settings.changed', before: base, next: withBounds });
      bus.emit({ type: 'settings.changed', before: withBounds, next: withPet });
      bus.emit({ type: 'settings.changed', before: withDev1, next: withDevHeartbeat });
      expect(desktopSent).toEqual([]);
      expect(thresholdsApplied).toEqual([]);
      expect(warmupUpdated).not.toHaveBeenCalled();
      expect(remotePushed).toEqual([]);

      // 桌面内部字段（skills）：桌面收到 IPC.settingsChanged，但不无谓重算阈值/预热，远端不推 settings.updated
      const withSkill = { ...base, skills: [{ id: 's1', name: 's1', path: '/tmp/s1', targets: [] }] } as unknown as typeof base;
      bus.emit({ type: 'settings.changed', before: base, next: withSkill });
      expect(desktopSent).toHaveLength(1);
      expect(desktopSent[0]).toEqual([IPC.settingsChanged, withSkill]);
      expect(thresholdsApplied).toEqual([]);
      expect(warmupUpdated).not.toHaveBeenCalled();
      expect(remotePushed).toEqual([]);

      // 公开设置变更（deviceMonitor + language + antigravityWarmup）：双端均收到
      const baseWarmup = base.antigravityWarmup ?? defaultAntigravityWarmupSettings();
      const withPublic = {
        ...base,
        language: 'en' as const,
        deviceMonitor: { thresholdPercent: 75, minDurationSec: 30 },
        antigravityWarmup: { ...baseWarmup, enabled: !baseWarmup.enabled },
      };
      bus.emit({ type: 'settings.changed', before: base, next: withPublic });
      expect(desktopSent).toHaveLength(2);
      expect(thresholdsApplied).toEqual([75]);
      expect(warmupUpdated).toHaveBeenCalledTimes(1);
      expect(onSettingsApplied).toHaveBeenCalledWith(base, withPublic);
      expect(remotePushed).toHaveLength(1);
      expect(remotePushed[0]!.method).toBe('settings.updated');

      // 无 before（如技能落盘同引用连续发射）不得被误吞，且仍触发桌面阈值/预热与远端 onSettingsApplied
      desktopSent.length = 0;
      remotePushed.length = 0;
      thresholdsApplied.length = 0;
      warmupUpdated.mockClear();
      onSettingsApplied.mockClear();
      bus.emit({ type: 'settings.changed', next: withPublic });
      bus.emit({ type: 'settings.changed', next: withPublic });
      expect(desktopSent).toHaveLength(2);
      expect(thresholdsApplied).toEqual([75, 75]);
      expect(warmupUpdated).toHaveBeenCalledTimes(2);
      expect(onSettingsApplied).toHaveBeenNthCalledWith(1, undefined, withPublic);
      expect(onSettingsApplied).toHaveBeenNthCalledWith(2, undefined, withPublic);
      expect(remotePushed.filter((p) => p.method === 'settings.updated')).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('session.planImplemented：可见会话推送 session.invalidate，隐藏/归档/赛马/XAgent 会话不推（P1-1）', () => {
    const bus = createDomainEventBus();
    const pushed: Array<{ method: string; params: unknown }> = [];
    const fakeRemote = {
      push: (method: string, params: unknown) => pushed.push({ method, params }),
    } as unknown as RemoteService;
    const metas = new Map<string, SessionMeta>([
      ['s-vis', makeMeta({ id: 's-vis' })],
      ['s-side', makeMeta({ id: 's-side', sidechat: true })],
      ['s-arch', makeMeta({ id: 's-arch', archived: true })],
      ['s-race', makeMeta({ id: 's-race', raceId: 'r1' })],
      ['s-xagent', makeMeta({ id: 's-xagent', derivedKind: 'xagent' })],
    ]);

    attachRemoteProjectionSubscriber(bus, {
      getRemote: () => fakeRemote,
      settings: { get: () => ({ language: 'zh' }) } as unknown as SettingsStore,
      sessions: { metaOf: (id) => metas.get(id), outboxSnapshot: () => ({}) },
    });

    bus.emit({ type: 'session.planImplemented', sessionId: 's-vis', messageId: 'm1' });
    bus.emit({ type: 'session.planImplemented', sessionId: 's-side', messageId: 'm2' });
    bus.emit({ type: 'session.planImplemented', sessionId: 's-arch', messageId: 'm3' });
    bus.emit({ type: 'session.planImplemented', sessionId: 's-race', messageId: 'm4' });
    bus.emit({ type: 'session.planImplemented', sessionId: 's-xagent', messageId: 'm5' });
    bus.emit({ type: 'session.planImplemented', sessionId: 'missing', messageId: 'm6' });

    expect(pushed).toEqual([
      { method: 'session.invalidate', params: { sessionId: 's-vis', reason: 'plan-implemented' } },
      { method: 'session.invalidate', params: { sessionId: 's-side', reason: 'plan-implemented' } },
    ]);
  });
});
