/**
 * 协议类型 — src/shared/remote.ts 的同构精简拷贝（无 Electron/Node 依赖）。
 * 修改桌面端协议时同步此文件（字段只增不改语义）。
 */

export const REMOTE_PROTOCOL_VERSION = 1;

export interface RpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}
export interface RpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
export interface RpcEvent {
  jsonrpc: '2.0';
  method: string;
  params: unknown;
}

/** relay 控制帧（手机只关心 host 的生死）。 */
export interface RelayControlFrame {
  v: 1;
  relay: true;
  rpc: { jsonrpc: '2.0'; method: string; params: Record<string, unknown> };
}

export type Envelope = { v: 1; rpc: RpcResponse | RpcEvent | RpcRequest };

export type EngineId = string;
export type PermissionMode = 'default' | 'auto' | 'yolo';
export type SessionStatus = 'starting' | 'idle' | 'running' | 'awaiting' | 'error' | 'closed';

export interface SessionCapabilities {
  goal: boolean;
  steer: boolean;
  fork: boolean;
  compact: boolean;
  swarm?: boolean;
}

export interface SessionSummary {
  id: string;
  engine: EngineId;
  title: string;
  cwd: string;
  status: SessionStatus;
  chatMode: 'chat' | 'work';
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  unread?: boolean;
  pinned: boolean;
  updatedAt: number;
  completedAt?: number;
  interrupted?: { at: number };
}

export type SafeSessionMeta = SessionSummary & {
  createdAt: number;
  parentId?: string;
  chained?: boolean;
};

export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'canceled' | 'proposed';

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: string;
}

export interface PermissionOptionViewLite {
  optionId: string;
  name: string;
  kind: string;
}

export type RemoteMessage =
  | { kind: 'user'; id: string; turnId: number; text: string; createdAt: number; steer?: boolean; sentAsGoal?: boolean }
  | { kind: 'text'; id: string; turnId: number; text: string; streaming: boolean; createdAt: number; planDoc?: boolean }
  | { kind: 'thinking'; id: string; turnId: number; text: string; streaming: boolean; createdAt: number; durationMs?: number }
  | {
      kind: 'tool_call';
      id: string;
      turnId: number;
      title: string;
      toolKind: string;
      toolName?: string;
      status: ToolCallStatus;
      durationMs?: number;
      createdAt: number;
    }
  | { kind: 'plan'; id: string; turnId: number; entries: PlanEntry[]; createdAt: number }
  | {
      kind: 'permission';
      id: string;
      turnId: number;
      title: string;
      body?: string;
      options: PermissionOptionViewLite[];
      origin?: 'engine' | 'browser' | 'computer';
      browserAction?: Record<string, unknown>;
      computerAction?: Record<string, unknown>;
      answeredOptionId?: string;
      createdAt: number;
    }
  | {
      kind: 'ask_user';
      id: string;
      turnId: number;
      question: string;
      body?: string;
      options: PermissionOptionViewLite[];
      multiSelect?: boolean;
      canBack?: boolean;
      answeredOptionId?: string;
      answeredOptionIds?: string[];
      answeredNote?: string;
      createdAt: number;
    }
  | { kind: 'error'; id: string; turnId: number; message: string; createdAt: number }
  | { kind: 'system'; id: string; turnId: number; text: string; createdAt: number }
  | { kind: 'turn_end'; id: string; turnId: number; stopReason: string; durationMs?: number; apiDurationMs?: number; createdAt: number };

export interface SessionRuntimeView {
  models: { current: string; available: string[] };
  thinking?: { current: string; available: string[] };
  modes: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  capabilities?: SessionCapabilities;
  kimiChannel?: 'kap' | 'acp';
}

export interface EngineInfo {
  id: EngineId;
  label: string;
  available: boolean;
}

export interface PendingApproval {
  sessionId: string;
  requestId: string;
  isQuestion: boolean;
  multiSelect?: boolean;
  canBack?: boolean;
  planReview?: boolean;
  planDocument?: boolean;
  title: string;
  body?: string;
  toolCallId?: string;
  options: { optionId: string; name: string; kind: string }[];
  origin?: 'engine' | 'browser' | 'computer';
  browserAction?: BrowserActionPreview;
  computerAction?: ComputerActionPreview;
  dangerous: boolean;
  createdAt: number;
}

export interface BrowserActionPreview {
  tool: string;
  tier: string;
  summary: string;
  selector?: string;
  x?: number;
  y?: number;
  sensitive?: boolean;
  previewImage?: string;
  outbound?: { captures: string; endpoint: string };
  dataAccess?: {
    category: 'console' | 'network' | 'localStorage';
    title: string;
    url: string;
    count?: number;
    keys?: string[];
    values?: boolean;
    includeBody?: boolean;
  };
}

export interface ComputerActionPreview {
  tool: string;
  tier: string;
  summary: string;
  x?: number;
  y?: number;
  targetApp?: string;
  previewImage?: string;
  outbound?: { captures: string; endpoint: string };
}

export interface RemoteNotificationItem {
  id: string;
  sessionId?: string;
  kind: string;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
}

export interface PublicSettings {
  themeMode: string;
  language: string;
  closeBehavior: 'quit' | 'tray';
  defaultPermissionMode: PermissionMode;
  defaultPlanMode: boolean;
  engineOrder: EngineId[];
  notifications: { taskComplete: boolean; question: boolean; error: boolean };
  vision: { enabled: boolean };
  browserUse: { enabled: boolean; mode: string };
  computerUse: boolean;
  computerUseMode: string;
  kimiPreferKap: boolean;
  dshEnabled?: boolean;
  autoCompactRatio: number;
  engineTurnTimeoutMin: number;
}

export interface RemoteCronTask {
  id: string;
  name: string;
  cron: string;
  crons?: string[];
  enabled: boolean;
  sessionId?: string;
  engine: EngineId;
  onceAt?: number;
  onceAfter?: 'disable' | 'delete';
  createdAt: number;
  lastRunAt?: number;
  lastResult?: 'ok' | 'error';
  lastSessionId?: string;
}

export interface AuthResult {
  ok: true;
  protocolVersion: number;
  deviceId: string;
  deviceName: string;
  hostName: string;
  appVersion: string;
  deviceToken?: string;
}

export interface PairingOffer {
  v: 1;
  protocolVersion: 1;
  relay: string;
  hostId: string;
  invite: string;
  expiresAt: number;
  hostName: string;
}
