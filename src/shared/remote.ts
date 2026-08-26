/**
 * 远程控制协议类型 SSOT（docs/远程控制实施规格.md §3.7）。
 *
 * 桌面主进程与手机端共用此文件定义的线上形态；mobile/ 侧维护一份
 * 同构精简拷贝（无 Electron/Node 依赖）。持久化形态 RemoteDeviceRecord
 * 落在 ./types（AppSettings 所在文件），此处只做类型再导出，避免循环依赖。
 */

import type {
  BrowserActionPreview,
  ComputerActionPreview,
  EngineId,
  NotificationKind,
  PermissionMode,
  PermissionOptionView as PermissionOptionViewFull,
  PlanEntry,
  SessionCapabilities,
  SessionMeta,
  SessionStatus,
  ToolCallStatus,
} from './types';

export { type PairedDevicePublic, type RemoteDeviceRecord } from './types';

export const REMOTE_PROTOCOL_VERSION = 1;

/** 设备信任窗口（滑动，按小时计）：距上次成功认证/活跃超过该时长后，
 *  该设备令牌自动过期并从台账移除，手机需重新扫码。 */
export const DEVICE_TRUST_HOURS_MIN = 1;
export const DEVICE_TRUST_HOURS_MAX = 24 * 365; // 最长 1 年，按小时配置
export const DEFAULT_DEVICE_TRUST_HOURS = 168; // 默认 7 天

export function sanitizeDeviceTrustHours(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_DEVICE_TRUST_HOURS;
  return Math.max(DEVICE_TRUST_HOURS_MIN, Math.min(DEVICE_TRUST_HOURS_MAX, n));
}

/** 手机可见会话 = 桌面侧栏普通会话，不含归档/赛马角色/sidechat。 */
export function isRemoteVisible(m: Pick<SessionMeta, 'archived' | 'sidechat' | 'raceId'>): boolean {
  return !m.archived && !m.sidechat && !m.raceId;
}

// ─── relay 信封 ───

/** relay 信封 — relay 只消费 conn/relay，不解读 rpc 业务字段 */
export interface RelayEnvelope {
  v: 1;
  /** 仅 relay 控制帧为 true；业务帧不得设置 */
  relay?: boolean;
  /** client→host 由 relay 注入；host→client 有值=单播该 client，无值=广播全部 */
  conn?: string;
  rpc: RpcRequest | RpcResponse | RpcEvent;
}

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

// ─── 数据投影 ───

export interface SessionSummary {
  id: string;
  engine: EngineId;
  title: string;
  cwd: string;
  /** 会话级多根工作区（普通项目会话缺省）；列表卡显示「cwd 基名 +N」。 */
  workspaceRoots?: string[];
  status: SessionStatus;
  chatMode: SessionMeta['chatMode'];
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  unread?: boolean;
  pinned: boolean;
  updatedAt: number;
  completedAt?: number;
  interrupted?: { at: number };
  lastMessagePreview?: string; // MVP 留空（Phase 2 尾消息缓存）
}

/** 白名单投影；新增 SessionMeta 内部字段默认不外泄（Pick 的 key 不写 ?，可选性由原类型保留） */
export type SafeSessionMeta = Pick<
  SessionMeta,
  | 'id'
  | 'engine'
  | 'title'
  | 'cwd'
  | 'chatMode'
  | 'modelId'
  | 'effort'
  | 'permissionMode'
  | 'planMode'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
  | 'completedAt'
  | 'pinned'
  | 'unread'
  | 'interrupted'
  | 'capabilities'
  | 'kimiChannel'
  | 'parentId'
  | 'workspaceId'
  | 'workspaceRoots'
  | 'chained'
>;

/** 历史消息中的工具审批预览：剥 previewImage（历史截图体积大且手机回看价值低） */
export type RemoteBrowserActionPreview = Omit<BrowserActionPreview, 'previewImage'>;
export type RemoteComputerActionPreview = Omit<ComputerActionPreview, 'previewImage'>;

/** session.send 的附件载荷（手机相册图片，base64；主进程落盘后走既有附件管线）。
 *  mime 白名单 png/jpeg/webp/gif；单帧总 base64 上限由 rpcHandler 校验。 */
export interface RemoteUserAttachment {
  /** 原始文件名（可选，仅日志/扩展名兜底用） */
  name?: string;
  mime: string;
  dataBase64: string;
}

/** project.list 条目 — 与桌面 NewSessionView useProjects 同口径（工作目录去重）。 */
export interface RemoteProjectEntry {
  cwd: string;
  name: string;
}

/** workspace.list 条目 — 多目录工作区（folders 路径不外发，只给数量）。 */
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

/** session.workspaceUpdate 返回 — meta 走 SafeSessionMeta 投影；
 *  ambiguous/untrusted 语义与桌面 SessionWorkspaceUpdateResult 一致。 */
export interface RemoteSessionWorkspaceUpdateResult {
  meta: SafeSessionMeta;
  /** 同目录集合命中多个工作区实体：调用方让用户选择后带 workspaceId 重试。 */
  ambiguous?: RemoteWorkspaceEntry[];
  /** 新根未过信任门（workspaceAutoTrust 关时）：确认后走 trust.confirm 再重试。 */
  untrusted?: { engine: EngineId; cwd: string };
}

/** 手机可渲染消息投影：剥 attachments/selections/webDebugCard/raceResult 与工具正文 */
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
      /** 展开明细（手机端 ToolLine/ShellCard 展开瀑布流，桌面同款）：输出正文尾截 4KB，截断加 … 前缀。 */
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
      browserAction?: RemoteBrowserActionPreview;
      computerAction?: RemoteComputerActionPreview;
      answeredOptionId?: string;
      createdAt: number;
    }
  | {
      kind: 'ask_user';
      id: string;
      turnId: number;
      /** 对应 PendingApproval.requestId：流内提问卡点击精确打开应答卡。 */
      requestId: string;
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
  | {
      kind: 'turn_end';
      id: string;
      turnId: number;
      stopReason: string;
      durationMs?: number;
      apiDurationMs?: number;
      createdAt: number;
      /** 回合统计（手机端统计行同桌面 TurnStats）：原始 usage 白名单投影。 */
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        cachedInputTokens?: number;
        contextUsed?: number;
        approx?: boolean;
      };
      /** 引擎/模型/思考深度快照（回答信息卡；旧消息缺省回退会话当前值）。 */
      engine?: EngineId;
      modelId?: string;
      effort?: string;
    };

/** 手机侧选项视图与桌面 PermissionOptionView 同构（独立命名避免 mobile 拷贝牵连）。 */
export type PermissionOptionViewLite = PermissionOptionViewFull;

export interface SessionRuntimeView {
  models: { current: string; available: string[] };
  thinking?: { current: string; available: string[] };
  modes: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  capabilities?: SessionCapabilities;
  kimiChannel?: 'kap' | 'acp';
  /** 上下文占用（ContextRing 数据源）：usage.update 事件投影；首个事件前缺省。 */
  usage?: { used: number; size: number };
}

export interface EngineInfo {
  id: EngineId;
  label: string;
  available: boolean;
}

export interface PendingApproval {
  sessionId: string;
  /** browser:/computer: 前缀即工具层审批；opencode plan_exit 用 questionRequestId */
  requestId: string;
  isQuestion: boolean;
  multiSelect?: boolean;
  canBack?: boolean;
  planReview?: boolean;
  /** opencode plan_exit 拦截产物：body=计划全文，只提供一个「按此计划实施」动作（无拒绝按钮，同桌面） */
  planDocument?: boolean;
  title: string;
  body?: string;
  toolCallId?: string;
  options: { optionId: string; name: string; kind: string }[];
  origin?: 'engine' | 'browser' | 'computer';
  browserAction?: BrowserActionPreview;
  computerAction?: ComputerActionPreview;
  /** 高风险 = 工具层 write/navigate 审批、敏感字段、localStorage values、network body */
  dangerous: boolean;
  createdAt: number;
}

/** 通知中心条目外发视图：kind 用字符串宽化，避免手机拷贝牵连联合类型。 */
export interface RemoteNotificationItem {
  id: string;
  sessionId?: string;
  kind: NotificationKind;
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

export interface PairingOffer {
  v: 1;
  protocolVersion: 1;
  relay: string; // wss://relay.example.com/ws
  hostId: string;
  invite: string; // 一次性邀请令牌，10 分钟
  expiresAt: number;
  hostName: string;
}

/** auth 成功响应载荷（deviceToken 仅 type='invite' 返回一次） */
export interface AuthResult {
  ok: true;
  protocolVersion: number;
  deviceId: string;
  deviceName: string;
  hostName: string;
  appVersion: string;
  deviceToken?: string;
}

/** desktop → renderer 的远程状态推送 / remote:get-status 返回体 */
export interface RemoteStatusView {
  enabled: boolean;
  connected: boolean;
  relayUrl: string;
  hostId: string;
  /** hostSecret 是否已生成（渲染层据此启用「显示」按钮；值本身永不外发）。 */
  hostSecretPresent: boolean;
  devices: { deviceId: string; deviceName: string; pairedAt: number; lastSeenAt: number }[];
  /** 设备信任窗口（小时）。滑动过期：超过该时长未成功认证/活跃的 token 自动失效。 */
  deviceTrustHours: number;
  lastError?: string;
  protocolVersion: number;
  reconnectAttempt: number;
  safeStorageAvailable: boolean;
}
