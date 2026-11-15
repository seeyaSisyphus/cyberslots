/**
 * ports — XAgent 领域层的窄依赖倒置接口，与 Electron / SessionManager 解耦，便于单测与演化。
 */

import type { XAgentEngineSnapshot } from '@shared/xagentResolve';
import type { XAgentSettings, XAgentTaskPublicView } from '@shared/xagent';
import type { EngineEvent, EngineId, PermissionMode, SessionMeta, SessionStatus, UsageInfo } from '@shared/types';

export interface XAgentCreateDerivedRequest {
  engine: EngineId;
  cwd: string;
  workspaceId?: string;
  modelId?: string;
  effort?: string;
  agentPreset?: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  worktree?: boolean;
  title: string;
  parentSessionId: string;
  derivedKind: 'xagent';
}

export interface XAgentSessionPort {
  metaOf(sessionId: string): SessionMeta | undefined;
  hasSession(sessionId: string): boolean;
  statusOf(sessionId: string): SessionStatus | undefined;
  createDerivedSession(req: XAgentCreateDerivedRequest): Promise<SessionMeta>;
  prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    origin?: 'auto' | 'user',
  ): Promise<{ delivered?: boolean; reason?: string } | void>;
  steer(sessionId: string, text: string, attachments?: string[]): Promise<boolean>;
  cancel(sessionId: string): Promise<void>;
  closeAndDeleteDerived(sessionId: string): Promise<void>;
  subscribe(sessionId: string, listener: (event: EngineEvent) => void): () => void;
  transcript(sessionId: string): string;
  automatedPromptBlockingStatus(sessionId: string): string | null;
  pendingAccountRecovery(sessionId: string): Promise<'resumed' | 'cancelled' | 'failed'> | undefined;
  answerPermission(sessionId: string, requestId: string, optionId?: string | string[], note?: string): void;
  injectHostEvent(sessionId: string, event: EngineEvent): boolean;
  announceUser(sessionId: string, text: string): void;
  linkChanges(parentSessionId: string, childSessionId: string): void;
  absorbChanges?(parentSessionId: string, childSessionId: string): void;
  estimateCostUsd?(sessionId: string, usage: UsageInfo, contextUsed?: number, resolvedModel?: string): number | undefined;
  settleWindowMs(engine: EngineId): number;
}

export interface XAgentCatalogPort {
  getCatalog(): Promise<readonly XAgentEngineSnapshot[]> | readonly XAgentEngineSnapshot[];
}

export interface XAgentSettingsPort {
  getSettings(): {
    xagent: XAgentSettings;
    engineDefaults?: Readonly<Partial<Record<string, import('@shared/types').EngineDefaults>>>;
    claudeMcpConfig?: string;
  };
}

export interface XAgentNotifyPort {
  onTasksChanged?(parentSessionId: string, tasks: XAgentTaskPublicView[]): void;
  onAskReturnReady?(parentSessionId: string, tasks: XAgentTaskPublicView[]): void;
}
