/**
 * domainEventBus + 平行订阅器（DesktopShellSubscriber / RemoteProjectionSubscriber）单测：
 *  1) `emit()` 同步同帧派发（不延后到微任务/定时器，保持与 16ms flushBatchNow 的因果序）；
 *  2) 订阅器异常隔离：一个订阅器抛错经 `log.error` 留痕，绝不阻断其他平行订阅器；
 *  3) `bridgeSessionDomainPort` 将 SessionDomainEventPort 全 6 类事件桥接到总线，退订后干净摘除；
 *  4) `DesktopShellSubscriber` 与 `RemoteProjectionSubscriber` 平行消费与 XAgent 可见性过滤；
 *  5) `wireClearField` 产生显式 `null` 哨兵（BP-REMOTE-002）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logSpy = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-bus-test' },
}));
vi.mock('../log/logger', () => ({ log: logSpy }));

import { IPC } from '@shared/ipc';
import type { EngineEventEnvelope, QueuedMessage, SessionMeta, SubagentApplyStatus } from '@shared/types';
import { createDomainEventPort } from '../engine/session/domainEventPort';
import type { SettingsStore } from '../config/settings';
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

  it('bridgeSessionDomainPort 同步桥接全 6 类 SessionDomainEventPort 事件，且支持退订', () => {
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
    port.emitOutboxSnapshot('s1', [qItem]);
    port.emitOutboxConsumed('s1', qItem);
    port.emitSubagentApplied(status);

    expect(received).toEqual([
      'session.eventsBatch',
      'session.metasChanged',
      'session.closed',
      'outbox.snapshot',
      'outbox.consumed',
      'session.subagentApplied',
    ]);

    unsub();
    received.length = 0;
    port.emitMetasChanged();
    port.emitSessionClosed('s1');
    expect(received).toEqual([]);
  });

  it('DesktopShellSubscriber 与 RemoteProjectionSubscriber 平行消费且相互异常隔离', () => {
    const bus = createDomainEventBus();
    const desktopCalls: string[] = [];
    const remoteCalls: string[] = [];

    const desktopPort: DesktopShellPort = {
      send: (ch) => desktopCalls.push(`ipc:${ch}`),
      listMetasForBroadcast: () => [makeMeta()],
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
      onParentTurnEnded: (sid) => desktopCalls.push(`turnEnd:${sid}`),
      onParentSessionClosed: (sid) => desktopCalls.push(`parentClose:${sid}`),
    };

    const fakeRemote = {
      ingestEngineEvents: (batch: EngineEventEnvelope[]) => remoteCalls.push(`events:${batch.length}`),
      scheduleListChanged: () => remoteCalls.push('listChanged'),
      dropSession: (sid: string) => remoteCalls.push(`drop:${sid}`),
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

    // XAgent 可见性过滤：归档会话只送桌面，不推远端
    bus.emit({ type: 'xagent.changed', parentSessionId: 's-arch', tasks: [] });
    expect(desktopCalls).toContain(`ipc:${IPC.xagentTasksChanged}`);
    expect(remoteCalls.some((c) => c.startsWith('push:xagent.tasksChanged'))).toBe(false);

    bus.emit({ type: 'xagent.changed', parentSessionId: 's-vis', tasks: [] });
    expect(remoteCalls).toContain('push:xagent.tasksChanged:s-vis');
    expect(remoteCalls).toContain('updated:s-vis');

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
});
