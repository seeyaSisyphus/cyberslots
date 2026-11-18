/**
 * DesktopShellSubscriber — 主进程领域事件的桌面壳平行订阅器。
 *
 * 消费 `DomainEventBus`，处理纯桌面副作用：渲染窗 IPC 推送、通知中心已读同步、
 * 托盘菜单刷新、桌宠状态同步。
 *
 * 严守 D9 / D6：不导入 electron / ipc.ts / remote / index.ts / cron / race；
 * 全部宿主能力经 `DesktopShellPort` 注入。
 */
import { IPC } from '@shared/ipc';
import type { CronRun, CronTask, SessionMeta } from '@shared/types';
import type { DomainEventBus } from './domainEventBus';
import { log } from '../log/logger';

export interface DesktopShellPort {
  send(channel: string, ...args: unknown[]): void;
  listMetasForBroadcast(): SessionMeta[];
  listCronTasks(): CronTask[];
  listCronRuns(): CronRun[];
  refreshTrayMenu(): void;
  syncPetStatus(): void;
  markNotificationReadForRequest(sessionId: string, requestId: string): void;
  markNotificationReadForKind(sessionId: string, kind: 'question'): void;
  markNotificationReadForSession(sessionId: string): void;
  onParentTurnEnded?(sessionId: string): void;
  onParentSessionClosed?(sessionId: string): void;
}

/** 订阅领域事件并执行桌面窗口 / 托盘 / 桌宠 / 通知已读同步。 */
export function attachDesktopShellSubscriber(
  bus: DomainEventBus,
  port: DesktopShellPort,
): () => void {
  const unsubs = [
    bus.on('session.eventsBatch', ({ batch }) => {
      for (const env of batch) {
        try {
          const ev = env.event;
          if (ev.type === 'permission.resolved') {
            port.markNotificationReadForRequest(env.sessionId, ev.requestId);
          } else if (ev.type === 'turn.ended' || ev.type === 'session.contextLost') {
            port.markNotificationReadForKind(env.sessionId, 'question');
            if (ev.type === 'turn.ended') port.onParentTurnEnded?.(env.sessionId);
          }
        } catch (err) {
          log.warn('app.bus', 'desktop shell batch hook failed', { sessionId: env?.sessionId, type: env?.event?.type }, err);
        }
      }
    }),
    bus.on('session.closed', ({ sessionId }) => {
      port.markNotificationReadForSession(sessionId);
      port.onParentSessionClosed?.(sessionId);
    }),
    bus.on('session.metasChanged', () => {
      port.send(IPC.sessionMetasChanged, port.listMetasForBroadcast());
    }),
    bus.on('session.subagentApplied', ({ status }) => {
      port.send(IPC.subagentApplyStatus, status);
    }),
    bus.on('cron.changed', () => {
      port.send(IPC.cronChanged, port.listCronTasks());
    }),
    bus.on('cron.runsChanged', () => {
      port.send(IPC.cronRunsChanged, port.listCronRuns());
    }),
    bus.on('xagent.changed', ({ parentSessionId, tasks }) => {
      port.send(IPC.xagentTasksChanged, { parentSessionId, tasks });
      port.refreshTrayMenu();
      port.syncPetStatus();
    }),
    bus.on('xagent.askReady', ({ parentSessionId, tasks }) => {
      port.send(IPC.xagentAskReturnReady, { parentSessionId, tasks });
    }),
    bus.on('antigravity.warmupUpdated', ({ status }) => {
      port.send(IPC.antigravityWarmupUpdated, status);
    }),
  ];
  return () => {
    for (const off of unsubs) off();
  };
}
