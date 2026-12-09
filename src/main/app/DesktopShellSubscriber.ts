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
import { survivesTurnEnd, type OpenInteraction } from '@shared/interactionPolicy';
import type { AppSettings, CronRun, CronTask, SessionMeta } from '@shared/types';
import type { DomainEventBus } from './domainEventBus';
import { log } from '../log/logger';

export interface DesktopShellPort {
  send(channel: string, ...args: unknown[]): void;
  listMetasForBroadcast(): SessionMeta[];
  /** 当前会话仍 open 的审批/提问卡（装配层从消息库只读映射；不反向依赖 SessionManager）。 */
  listOpenInteractions(sessionId: string): readonly OpenInteraction[];
  /** 当前会话未读 question 通知对应的 requestId（混合存活时逐条精确已读）。 */
  listQuestionNotificationRequestIds(sessionId: string): readonly string[];
  listCronTasks(): CronTask[];
  listCronRuns(): CronRun[];
  refreshTrayMenu(): void;
  syncPetStatus(): void;
  markNotificationReadForRequest(sessionId: string, requestId: string): void;
  markNotificationReadForKind(sessionId: string, kind: 'question'): void;
  markNotificationReadForSession(sessionId: string): void;
  onParentUserTurn?(sessionId: string): void;
  onParentTurnEnded?(sessionId: string): void;
  onParentSessionClosed?(sessionId: string): void;
  onParentSessionArchived?(sessionId: string): void;
  applyDeviceThresholds?(next: AppSettings): void;
  onAntigravityWarmupSettingsUpdated?(): void;
}

/** 剥离纯桌面内部瞬态键（windowBounds / petPos / remote.devices 心跳时间戳），避免高频持久化无谓广播。 */
function desktopRelevantSettingsJson(s: AppSettings): string {
  const { windowBounds: _wb, petPos: _pp, remote, ...rest } = s;
  const remoteCleaned = remote
    ? {
        ...remote,
        devices: Array.isArray(remote.devices)
          ? remote.devices.map(({ lastSeenAt: _seen, ...device }) => device)
          : [],
      }
    : undefined;
  return JSON.stringify({ ...rest, remote: remoteCleaned });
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
          } else if (ev.type === 'turn.ended') {
            // 未读保留只由「仍有存活交互」决定，绝不复用 backgroundPending（那是
            // 引擎后台工作信号，与提问是否可答正交）。没有存活交互时整类清；
            // 有存活时只清掉本回合已取消的前台卡通知，保留后台存活通知。
            const ctx = { stopReason: ev.stopReason, userStopped: ev.userStopped === true };
            const survivingRequestIds = new Set(
              port
                .listOpenInteractions(env.sessionId)
                .filter((it) => survivesTurnEnd(it, ctx))
                .map((it) => it.requestId),
            );
            if (survivingRequestIds.size === 0) {
              port.markNotificationReadForKind(env.sessionId, 'question');
            } else {
              for (const requestId of port.listQuestionNotificationRequestIds(env.sessionId)) {
                if (!survivingRequestIds.has(requestId)) {
                  port.markNotificationReadForRequest(env.sessionId, requestId);
                }
              }
            }
            port.onParentTurnEnded?.(env.sessionId);
          } else if (ev.type === 'session.contextLost') {
            port.markNotificationReadForKind(env.sessionId, 'question');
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
    bus.on('session.archived', ({ sessionId }) => {
      port.onParentSessionArchived?.(sessionId);
    }),
    bus.on('session.userTurnDispatched', ({ sessionId }) => {
      port.onParentUserTurn?.(sessionId);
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
    bus.on('sessionLink.changed', ({ snapshot }) => {
      port.send(IPC.sessionLinkChanged, snapshot);
    }),
    bus.on('antigravity.warmupUpdated', ({ status }) => {
      port.send(IPC.antigravityWarmupUpdated, status);
    }),
    bus.on('settings.changed', ({ next, before }) => {
      if (!before) {
        port.send(IPC.settingsChanged, next);
        port.applyDeviceThresholds?.(next);
        port.onAntigravityWarmupSettingsUpdated?.();
        return;
      }
      if (desktopRelevantSettingsJson(before) === desktopRelevantSettingsJson(next)) return;
      port.send(IPC.settingsChanged, next);
      if (JSON.stringify(before.deviceMonitor) !== JSON.stringify(next.deviceMonitor)) {
        port.applyDeviceThresholds?.(next);
      }
      if (
        JSON.stringify(before.antigravityWarmup) !== JSON.stringify(next.antigravityWarmup) ||
        before.antigravityCliPath !== next.antigravityCliPath
      ) {
        port.onAntigravityWarmupSettingsUpdated?.();
      }
    }),
  ];
  return () => {
    for (const off of unsubs) off();
  };
}
