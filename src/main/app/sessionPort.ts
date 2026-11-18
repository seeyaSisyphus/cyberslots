/**
 * sessionPort — 会话子系统的窄命令/查询/领域事件端口。
 *
 * 将跨模块调用收敛为纯类型接口，由 `SessionManager` 在结构上满足，
 * 避免 `app` / `race` / `cron` / `remote` 直接以值或全量类形式耦合 `SessionManager` 内部实现。
 */

import type { SessionManager } from '../engine/SessionManager';

export type { SessionDomainEventPort } from '../engine/session/domainEventPort';

/** 会话只读查询端口。 */
export type SessionQueryPort = Pick<
  SessionManager,
  | 'list'
  | 'metaOf'
  | 'hasSession'
  | 'isArchived'
  | 'isSessionBusy'
  | 'getMessages'
  | 'transcript'
  | 'changesDigest'
  | 'sessionModelOf'
  | 'normalizeModelName'
  | 'engineRef'
  | 'adapterEpochOf'
  | 'turnSettlementProfileFor'
  | 'handoverReceipt'
  | 'automatedPromptBlockingStatus'
  | 'commandIdForTurn'
  | 'pendingAccountRecovery'
  | 'remoteRuntimeSnapshot'
  | 'backgroundTasksSnapshot'
  | 'remoteBackgroundCounts'
  | 'shadowRefusalFor'
  | 'usageSnapshotFor'
  | 'towerSnapshotFor'
  | 'towerRunningFor'
  | 'turnElapsedFor'
  | 'messageStampForRemote'
  | 'sessionUsageCost'
>;

/** 会话命令与订阅端口。 */
export type SessionCommandPort = Pick<
  SessionManager,
  | 'create'
  | 'createRaceRole'
  | 'setArchived'
  | 'delete'
  | 'prompt'
  | 'cancel'
  | 'steer'
  | 'rename'
  | 'setModel'
  | 'forkToEngine'
  | 'enqueueCron'
  | 'announceUser'
  | 'appendSystemText'
  | 'patchRaceResultCard'
  | 'linkChanges'
  | 'linkRaceRoleFamilies'
  | 'setRaceLookup'
  | 'subscribe'
  | 'onCommandSettled'
  | 'refreshSubagentRoles'
  | 'refreshBuiltinAgentOverrides'
  | 'requestSubagentApply'
  | 'domainEvents'
>;

/** 组合端口（供同时读写会话的宿主协调器使用）。 */
export type SessionPort = SessionCommandPort & SessionQueryPort;
