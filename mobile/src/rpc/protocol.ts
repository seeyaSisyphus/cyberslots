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
  /** 会话级多根工作区（普通项目会话缺省）；列表卡显示「cwd 基名 +N」。 */
  workspaceRoots?: string[];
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
  /** 会话级工作区（slot 顺序）；旧桌面/普通项目会话可能缺省。 */
  workspaceId?: string;
  workspaceRoots?: string[];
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
  | { kind: 'user'; id: string; turnId: number; text: string; createdAt: number; steer?: boolean; sentAsGoal?: boolean; imageCount?: number }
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
      /** 展开明细（ToolLine/ShellCard 展开瀑布流，桌面同款）：输出正文尾截 4KB，截断加 … 前缀。 */
      detail?: string;
      /** grep/glob 等搜索类命中数（行尾 N results 位）。 */
      matches?: number;
      /** shell 退出码（非 0 显 Exit N）。 */
      exitCode?: number;
      /** read 对象位取首个路径显文件名（同桌面 toolLabel）。 */
      locations?: string[];
    }
  | { kind: 'plan'; id: string; turnId: number; entries: PlanEntry[]; createdAt: number }
  | {
      kind: 'permission';
      id: string;
      turnId: number;
      /** 对应 PendingApproval.requestId：流内记录行点击精确打开审批卡。 */
      requestId: string;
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
      /** 对应 PendingApproval.requestId：流内提问卡点击精确打开应答卡。 */
      requestId: string;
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
  | {
      kind: 'turn_end';
      id: string;
      turnId: number;
      stopReason: string;
      durationMs?: number;
      apiDurationMs?: number;
      createdAt: number;
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        cachedInputTokens?: number;
        contextUsed?: number;
        approx?: boolean;
      };
      engine?: string;
      modelId?: string;
      effort?: string;
    };

export interface SessionRuntimeView {
  models: { current: string; available: string[] };
  thinking?: { current: string; available: string[] };
  modes: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  capabilities?: SessionCapabilities;
  kimiChannel?: 'kap' | 'acp';
  usage?: { used: number; size: number };
}

export interface EngineInfo {
  id: EngineId;
  label: string;
  available: boolean;
}

/** project.list 条目 — 桌面 NewSessionView 同口径（work 会话 cwd 去重）。 */
export interface RemoteProjectEntry {
  cwd: string;
  name: string;
}

/** workspace.list 条目 — 多目录工作区（路径不外发，只给数量）。 */
export interface RemoteWorkspaceEntry {
  id: string;
  name: string;
  folderCount: number;
}

/** fs.browse 条目 — 手机端目录浏览器（只列子目录，不含文件）。 */
export interface RemoteFsEntry {
  name: string;
  path: string;
}

/** fs.browse 返回 — path='' 表示根层（Windows 盘符列表）；parent 缺省 = 无上级。 */
export interface RemoteFsListing {
  path: string;
  parent?: string;
  dirs: RemoteFsEntry[];
  truncated?: boolean;
}

/** session.workspaceUpdate 返回 — 与桌面投影同构；ambiguous 命中多个同名
 *  工作区实体时让用户选择后带 workspaceId 重试；untrusted 需先 trust.confirm。 */
export interface RemoteSessionWorkspaceUpdateResult {
  meta: SafeSessionMeta;
  ambiguous?: RemoteWorkspaceEntry[];
  untrusted?: { engine: EngineId; cwd: string };
}

/** session.send 附件载荷（手机相册图片）。mime 白名单 png/jpeg/webp/gif。 */
export interface RemoteUserAttachment {
  name?: string;
  mime: string;
  dataBase64: string;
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

/** session.locate 响应 — 通知点击定位：found=false 会话不存在；
 *  found=true 无 reason = 手机可见（本地列表滞后）；reason = 不可见原因。 */
export interface SessionLocateResult {
  found: boolean;
  reason?: 'archived' | 'race' | 'sidechat';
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

/** 已配对上下文  独立 PWA/浏览器上下文的一次性迁移码（10 分钟有效）。 */
export interface DeviceTransferCode {
  v: 1;
  relay: string;
  hostId: string;
  ticket: string;
  expiresAt: number;
}

