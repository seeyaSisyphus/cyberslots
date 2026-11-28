/**
 * ports — XAgent 领域层的窄依赖倒置接口，与 Electron / SessionManager 解耦，便于单测与演化。
 */

import type { XAgentEngineSnapshot } from '@shared/xagentResolve';
import type { XAgentSettings, XAgentTaskPublicView } from '@shared/xagent';
import type {
  EngineEvent,
  EngineId,
  PermissionMode,
  SessionMeta,
  SessionStatus,
  SubagentTranscriptEntry,
  UsageInfo,
} from '@shared/types';

export interface XAgentStreamFrame {
  line: string;
  transcript?: SubagentTranscriptEntry[];
}

export interface XAgentSubagentStream {
  readonly transcript: readonly SubagentTranscriptEntry[];
  pushText(delta: string, opts?: { line?: string | false; kind?: 'text' | 'think' }): void;
  pushThink(delta: string, opts?: { line?: string | false }): void;
  pushToolCall(entry: {
    toolCallId: string;
    toolName?: string;
    text?: string;
    input?: string;
    toolKind?: Extract<EngineEvent, { type: 'tool.upsert' }>['toolKind'];
    locations?: string[];
    diff?: { path: string; oldText?: string; newText?: string };
    patch?: string;
    changeKind?: 'add' | 'modify' | 'delete';
    additions?: number;
    deletions?: number;
  }): void;
  pushToolResult(entry: {
    toolCallId: string;
    toolName?: string;
    text?: string;
    output?: string;
    ok?: boolean;
    locations?: string[];
    diff?: { path: string; oldText?: string; newText?: string };
    patch?: string;
    changeKind?: 'add' | 'modify' | 'delete';
    additions?: number;
    deletions?: number;
  }): void;
  patchTool?(
    toolCallId: string,
    patch: {
      ok?: boolean;
      output?: string;
      text?: string;
      input?: string;
      toolKind?: string;
      toolName?: string;
      streaming?: boolean;
      locations?: string[];
      diff?: { path: string; oldText?: string; newText?: string };
      patch?: string;
      changeKind?: 'add' | 'modify' | 'delete';
      additions?: number;
      deletions?: number;
    },
  ): boolean;
  setLine(line: string, opts?: { force?: boolean }): void;
  close(): void;
  cancel(): void;
}

export interface XAgentSessionUsageSnapshot {
  usage: UsageInfo;
  costUsd?: number;
  resolvedModel?: string;
  genMs?: number;
  rateMs?: number;
  rateOutput?: number;
}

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
    ack?: 'dispatch',
    onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
  ): Promise<{ delivered?: boolean; reason?: string } | void>;
  isDispatching?(sessionId: string): boolean;
  steer(sessionId: string, text: string, attachments?: string[]): Promise<boolean>;
  cancel(sessionId: string): Promise<void>;
  closeDerived(sessionId: string): Promise<void>;
  closeAndDeleteDerived(sessionId: string): Promise<void>;
  configureDerivedForReuse(
    sessionId: string,
    config: { modelId?: string; effort?: string; permissionMode: PermissionMode },
  ): Promise<void>;
  subscribe(sessionId: string, listener: (event: EngineEvent) => void): () => void;
  transcript(sessionId: string): string;
  automatedPromptBlockingStatus(sessionId: string): string | null;
  pendingAccountRecovery(sessionId: string): Promise<'resumed' | 'cancelled' | 'failed'> | undefined;
  answerPermission(sessionId: string, requestId: string, optionId?: string | string[], note?: string): void;
  injectHostEvent(sessionId: string, event: EngineEvent): boolean;
  currentTurnId?(sessionId: string): number;
  announceUser(sessionId: string, text: string): void;
  linkChanges(parentSessionId: string, childSessionId: string): void;
  absorbChanges?(parentSessionId: string, childSessionId: string): void | Promise<void>;
  estimateCostUsd?(sessionId: string, usage: UsageInfo, contextUsed?: number, resolvedModel?: string): number | undefined;
  captureUsageSnapshot?(sessionId: string): XAgentSessionUsageSnapshot | undefined;
  settleWindowMs(engine: EngineId): number;
  createSubagentStream(emit: (frame: XAgentStreamFrame) => void): XAgentSubagentStream;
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
