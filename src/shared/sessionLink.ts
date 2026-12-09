/**
 * sessionLink — 对话间互读与委派（SessionLink）的跨端唯一契约真源（纯函数，零平台依赖）。
 *
 * 架构职责：
 * - 定义协议版本 `SESSION_LINK_PROTOCOL_VERSION`、草稿胶囊模型、消息元信息与系统审计卡模型；
 * - 定义工作区作用域键、候选项资格/默认可读可派校验、引擎 MCP 能力判定（复用 `MCP_TOOL_SUPPORT`）；
 * - 提供纯收敛 sanitizer、执行计划派生（每轮最多 1 个 dispatch + 最多 6 个 read）及徽标/摘要格式化。
 */

import { MCP_TOOL_SUPPORT, type EngineId } from './domain/engine';
import type { SessionMeta } from './domain/session';
import { cutText, truncateOneLine } from './text';

export const SESSION_LINK_MIN_PROTOCOL_VERSION = 1;
export const SESSION_LINK_PROTOCOL_VERSION = 2;

/** 同一条提问草稿最多附带的读引用数与派发目标数。 */
export const MAX_SESSION_LINK_READ_TARGETS = 6;
export const MAX_SESSION_LINK_DISPATCH_TARGETS = 1;
export const MAX_SESSION_LINK_DRAFT_ITEMS =
  MAX_SESSION_LINK_READ_TARGETS + MAX_SESSION_LINK_DISPATCH_TARGETS;

/** 默认允许携带的多对话只读总字符帽（复用整会话种子安全地板 40K 口径）。 */
export const SESSION_LINK_TOTAL_READ_CHARS = 40_000;

/** 胶囊 id / 标题 / 错误摘录的驻留软上限（防恶意长串撑爆存储或 UI）。 */
const LINK_ID_MAX_CHARS = 64;
const TITLE_MAX_CHARS = 120;
const PREVIEW_MAX_CHARS = 140;
const SUMMARY_MAX_CHARS = 4_000;
const MAX_SELECTED_TURNS = 24;

export type SessionLinkMode = 'read' | 'dispatch';

export type SessionLinkReadScope =
  | 'last_turn'
  | 'recent_3'
  | 'recent_6'
  | 'full_summary'
  | 'turns';

export type SessionLinkDefaultReadScope = Exclude<SessionLinkReadScope, 'turns'>;

export interface SessionLinkDraftItem {
  /** 单条草稿胶囊在编辑态内的稳定唯一标识（DOM `[data-link-id]` 锚点）。 */
  id: string;
  targetSessionId: string;
  targetTitle?: string;
  targetEngine?: EngineId;
  targetKind?: 'chat' | 'project' | 'workspace';
  mode: SessionLinkMode;
  readScope: SessionLinkReadScope;
  /** `readScope === 'turns'` 时指定的用户提问消息 id 集合（按原序）。 */
  turnIds?: string[];
  /** 可选展示辅助下标（0-based 回合序号，仅展示提示用）。 */
  turnIndices?: number[];
  /** `mode === 'dispatch'` 时是否等待目标回合并自动回传结果（Phase 2 Auto-Return）。 */
  awaitReturn?: boolean;
  /** `mode === 'dispatch'` 时是否把宿主源对话上下文快照一并带给目标执行（复用 readScope/turnIds/turnIndices）。 */
  includeSourceContext?: boolean;
  crossWorkspace?: boolean;
  archived?: boolean;
}

export interface SessionLinkDispatchSource {
  sessionId: string;
  title: string;
  engine?: EngineId;
  messageId?: string;
  workspaceKey?: string;
  worktreePath?: string;
}

/** 落盘在目标对话 `kind: 'user'` 消息上的跨对话委派来源元信息。 */
export interface SessionLinkPromptMeta {
  version: 1;
  linkId: string;
  source: SessionLinkDispatchSource;
  awaitReturn?: boolean;
  depth?: number;
  rootSessionId?: string;
  via?: 'ui' | 'mcp';
  /** 仅服务端内部携带：MCP `session_dispatch` 的剩馀每轮读取字数上限。 */
  dispatchReadBudget?: number;
}

export type SessionLinkNoticeAction =
  | 'dispatched'
  | 'returned'
  | 'failed'
  | 'loopBlocked'
  | 'readOnly';

/** 落盘在发起对话（或阻断对话）上的系统审计卡（`kind: 'system'`, `notice.type === 'sessionLink'`）。 */
export interface SessionLinkSystemNotice {
  type: 'sessionLink';
  linkId: string;
  action: SessionLinkNoticeAction;
  targetSessionId: string;
  targetTitle: string;
  targetEngine?: EngineId;
  targetMessageId?: string;
  awaitReturn?: boolean;
  sourceContextScope?: SessionLinkReadScope;
  sourceContextTurnCount?: number;
  summary?: string;
  summaryTruncated?: boolean;
  error?: string;
  reason?: string;
  via?: 'ui' | 'mcp';
}

export type SessionLinkStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked';

export interface SessionLinkRecordView {
  linkId: string;
  sourceSessionId: string;
  sourceTitle: string;
  sourceMessageId?: string;
  targetSessionId: string;
  targetTitle: string;
  targetEngine?: EngineId;
  targetMessageId?: string;
  mode: 'dispatch';
  awaitReturn: boolean;
  status: SessionLinkStatus;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
  returnedAt?: number;
  returnAcceptedAt?: number;
  parentLinkId?: string;
  returnMessageId?: string;
  returnCommandId?: string;
  returnDispatchedAt?: number;
  clientNonce?: string;
  clientNonceKey?: string;
  depth: number;
  rootSessionId: string;
  via: 'ui' | 'mcp';
  blockedReason?: SessionLinkLoopReason;
  completionPending?: boolean;
  settlementTurnId?: number;
  summary?: string;
  error?: string;
  cancelReason?: string;
}

export type SessionLinkLoopReason =
  | 'cycle'
  | 'depth'
  | 'pair_rate'
  | 'fanout'
  | 'duplicate'
  | 'user_stopped'
  | 'error_hold'
  | 'untrusted';

export interface SessionLinkLoopAlert {
  id: string;
  sessionId: string;
  counterpartSessionId?: string;
  reason: SessionLinkLoopReason;
  message: string;
  createdAt: number;
  resolved?: boolean;
}

export interface SessionLinkSettings {
  enabled: boolean;
  allowCrossWorkspace: boolean;
  mcpToolsEnabled: boolean;
  defaultReadScope: SessionLinkDefaultReadScope;
  defaultAwaitReturn: boolean;
  defaultDispatchIncludeSourceContext: boolean;
  defaultDispatchSourceScope: SessionLinkDefaultReadScope;
  maxDepth: number;
  maxFanoutPerTurn: number;
  pairRateWindowMs: number;
  pairRateMax: number;
}

export const DEFAULT_SESSION_LINK_SETTINGS: SessionLinkSettings = {
  enabled: true,
  allowCrossWorkspace: true,
  mcpToolsEnabled: true,
  defaultReadScope: 'recent_3',
  defaultAwaitReturn: false,
  defaultDispatchIncludeSourceContext: false,
  defaultDispatchSourceScope: 'last_turn',
  maxDepth: 4,
  maxFanoutPerTurn: 3,
  pairRateWindowMs: 60_000,
  pairRateMax: 4,
};

export interface SessionLinkCandidate {
  sessionId: string;
  title: string;
  engine: EngineId;
  kind: 'chat' | 'project' | 'workspace';
  cwd?: string;
  workspaceKey: string;
  archived?: boolean;
  running?: boolean;
  turnCount: number;
  updatedAt: number;
  lastMessagePreview?: string;
  sameWorkspace?: boolean;
  mcpSupported?: boolean;
}

export interface SessionLinkTurnOutlineItem {
  id: string;
  turnIndex: number;
  question: string;
  imageOnly?: boolean;
  heading?: string;
  snippet?: string;
}

export interface SessionLinkOutlineResponse {
  sessionId: string;
  title: string;
  engine: EngineId;
  kind: 'chat' | 'project' | 'workspace';
  workspaceKey: string;
  totalTurns: number;
  offset: number;
  turns: SessionLinkTurnOutlineItem[];
  changedFiles: string[];
  hasCompactionSummary: boolean;
}

export interface SessionLinkDispatchExecutionPlan {
  readTargets: SessionLinkDraftItem[];
  dispatchTarget?: SessionLinkDraftItem;
  hasDispatch: boolean;
  /** true = 原始输入含 mode==='dispatch' 项，但在 sanitize 中被拒/剔除（例如归档/非法目标），绝不可降级为宿主执行。 */
  rejectedDispatch?: boolean;
}

export interface SessionLinkUiStateSnapshot {
  protocolVersion: number;
  settings: SessionLinkSettings;
  records: SessionLinkRecordView[];
  alerts: SessionLinkLoopAlert[];
}

export interface SessionLinkDispatchAck {
  ok: boolean;
  mode: 'read' | 'dispatch';
  linkId?: string;
  targetSessionId?: string;
  targetMessageId?: string;
  queued?: boolean;
  error?: string;
  blockedReason?: SessionLinkLoopReason;
}

/**
 * 判定派发失败回执是否应旋转前端 `clientNonce`：
 * - 带 `linkId` / `blockedReason` 或终态取消文案说明主进程已持久化终态（或环路拒绝），
 *   必须清除本地旧 nonce 允许用户重发；
 * - 无 `linkId`（纯网络抖动 / 预校验前报错）保留原 nonce 维持幂等去重。
 */
export function shouldRotateSessionLinkNonce(ack: SessionLinkDispatchAck | undefined): boolean {
  if (!ack || ack.ok) return false;
  return Boolean(
    ack.blockedReason ||
      ack.linkId ||
      /cancelled|restarted|Previous dispatch/i.test(ack.error ?? ''),
  );
}

/** 依实时会话元数据修正草稿胶囊陈旧的 `archived` 标记（仅当实时状态明确已知时覆写）。 */
export function reconcileSessionLinkDraftArchiveStates(
  links: readonly SessionLinkDraftItem[] | undefined,
  resolveArchived: (targetSessionId: string) => boolean | undefined,
): SessionLinkDraftItem[] | undefined {
  if (!links?.length) return undefined;
  let changed = false;
  const next = links.map((item) => {
    const liveArchived = resolveArchived(item.targetSessionId);
    if (liveArchived === undefined || liveArchived === Boolean(item.archived)) return item;
    changed = true;
    if (liveArchived) return { ...item, archived: true };
    const { archived: _dropArchived, ...rest } = item;
    return rest;
  });
  return changed ? next : [...links];
}

/** 构造包含完整执行语义的客户端幂等指纹：任一链接范围/等待策略/附件/选区变更都会生成新指纹。 */
export function buildSessionLinkSubmitFingerprint(input: {
  text: string;
  links: readonly SessionLinkDraftItem[];
  attachmentPaths?: readonly string[];
  selectionKeys?: readonly string[];
  effort?: string;
}): string {
  const linkPart = input.links
    .map((l) =>
      [
        l.id,
        l.mode,
        l.targetSessionId,
        l.readScope,
        l.awaitReturn ? '1' : '0',
        l.mode === 'dispatch' && l.includeSourceContext ? '1' : '0',
        l.turnIds?.join('|') ?? '',
        l.turnIndices?.join('|') ?? '',
      ].join(':'),
    )
    .join(',');
  const attPart = input.attachmentPaths?.join('\0') ?? '';
  const selPart = input.selectionKeys?.join('\0') ?? '';
  return JSON.stringify([input.text, linkPart, attPart, selPart, input.effort ?? '']);
}

export interface SessionLinkResolveDraftInput {
  hostSessionId: string;
  prompt: string;
  links?: readonly SessionLinkDraftItem[];
}

/** 复用共享引擎能力矩阵 `MCP_TOOL_SUPPORT`，零引擎字面量特判。 */
export function isSessionLinkMcpCapable(engine: EngineId): boolean {
  return MCP_TOOL_SUPPORT[engine] === 'supported';
}

function normalizePathKeyLocal(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export type WorkspaceScopeMeta = Pick<
  SessionMeta,
  'chatMode' | 'workspaceId' | 'cwd' | 'worktree'
>;

export function sessionKindForMeta(meta: Pick<SessionMeta, 'chatMode' | 'workspaceId'>): 'chat' | 'project' | 'workspace' {
  if (meta.workspaceId) return 'workspace';
  return meta.chatMode === 'work' ? 'project' : 'chat';
}

function hashNormalizedPath(norm: string): string {
  // Deterministic 64-bit FNV-1a (two 32-bit lanes) -> opaque workspace equality token without raw path leakage.
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    const c = norm.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000197);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `dir:${hex1}${hex2}`;
}

/** 计算工作区作用域键：同工作区 / 同项目（含隔离 worktree 回溯到主根）/ 纯聊天各自归组，对目录做不可逆哈希防跨区路径泄露。 */
export function computeWorkspaceScopeKey(meta: WorkspaceScopeMeta): string {
  if (meta.workspaceId) return `ws:${meta.workspaceId}`;
  const root = meta.worktree?.entries[0]?.repoRoot ?? meta.cwd;
  if (meta.chatMode === 'work' && root) {
    return hashNormalizedPath(normalizePathKeyLocal(root));
  }
  return 'chat';
}

export function isSessionHiddenFromLinkCatalog(
  meta: Pick<SessionMeta, 'sidechat' | 'raceId' | 'derivedKind'>,
): boolean {
  return Boolean(meta.sidechat || meta.raceId || meta.derivedKind);
}

export interface LinkEligibilityInput {
  targetSessionId: string;
  hostSessionId: string;
  targetWorkspaceKey: string;
  hostWorkspaceKey: string;
  allowCrossWorkspace: boolean;
  mode: SessionLinkMode;
  archived?: boolean;
  hidden?: boolean;
}

export function isEligibleSessionLinkTarget(input: LinkEligibilityInput): {
  ok: boolean;
  crossWorkspace: boolean;
  reason?: 'self' | 'hidden' | 'archived_dispatch' | 'cross_workspace_blocked';
} {
  const crossWorkspace =
    Boolean(input.targetWorkspaceKey && input.hostWorkspaceKey) &&
    input.targetWorkspaceKey !== input.hostWorkspaceKey;

  if (!input.targetSessionId || input.targetSessionId === input.hostSessionId) {
    return { ok: false, crossWorkspace, reason: 'self' };
  }
  if (input.hidden) {
    return { ok: false, crossWorkspace, reason: 'hidden' };
  }
  if (input.mode === 'dispatch' && input.archived) {
    return { ok: false, crossWorkspace, reason: 'archived_dispatch' };
  }
  if (crossWorkspace && !input.allowCrossWorkspace) {
    return { ok: false, crossWorkspace, reason: 'cross_workspace_blocked' };
  }
  return { ok: true, crossWorkspace };
}

export function sanitizeSessionLinkReadScope(
  value: unknown,
  fallback: SessionLinkReadScope = 'recent_3',
): SessionLinkReadScope {
  if (
    value === 'last_turn' ||
    value === 'recent_3' ||
    value === 'recent_6' ||
    value === 'full_summary' ||
    value === 'turns'
  ) {
    return value;
  }
  return fallback;
}

export function sanitizeSessionLinkDefaultReadScope(
  value: unknown,
  fallback: SessionLinkDefaultReadScope = 'recent_3',
): SessionLinkDefaultReadScope {
  const s = sanitizeSessionLinkReadScope(value, fallback);
  return s === 'turns' ? fallback : s;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeSessionLinkSettings(raw: unknown): SessionLinkSettings {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SESSION_LINK_SETTINGS.enabled,
    allowCrossWorkspace:
      typeof src.allowCrossWorkspace === 'boolean'
        ? src.allowCrossWorkspace
        : DEFAULT_SESSION_LINK_SETTINGS.allowCrossWorkspace,
    mcpToolsEnabled:
      typeof src.mcpToolsEnabled === 'boolean'
        ? src.mcpToolsEnabled
        : DEFAULT_SESSION_LINK_SETTINGS.mcpToolsEnabled,
    defaultReadScope: sanitizeSessionLinkDefaultReadScope(
      src.defaultReadScope,
      DEFAULT_SESSION_LINK_SETTINGS.defaultReadScope,
    ),
    defaultAwaitReturn:
      typeof src.defaultAwaitReturn === 'boolean'
        ? src.defaultAwaitReturn
        : DEFAULT_SESSION_LINK_SETTINGS.defaultAwaitReturn,
    defaultDispatchIncludeSourceContext:
      typeof src.defaultDispatchIncludeSourceContext === 'boolean'
        ? src.defaultDispatchIncludeSourceContext
        : DEFAULT_SESSION_LINK_SETTINGS.defaultDispatchIncludeSourceContext,
    defaultDispatchSourceScope: sanitizeSessionLinkDefaultReadScope(
      src.defaultDispatchSourceScope,
      DEFAULT_SESSION_LINK_SETTINGS.defaultDispatchSourceScope,
    ),
    maxDepth: clampInt(src.maxDepth, 1, 10, DEFAULT_SESSION_LINK_SETTINGS.maxDepth),
    maxFanoutPerTurn: clampInt(
      src.maxFanoutPerTurn,
      1,
      6,
      DEFAULT_SESSION_LINK_SETTINGS.maxFanoutPerTurn,
    ),
    pairRateWindowMs: clampInt(
      src.pairRateWindowMs,
      10_000,
      600_000,
      DEFAULT_SESSION_LINK_SETTINGS.pairRateWindowMs,
    ),
    pairRateMax: clampInt(src.pairRateMax, 1, 20, DEFAULT_SESSION_LINK_SETTINGS.pairRateMax),
  };
}

export function createSessionLinkDraftId(seed?: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  const base = seed ? cutText(seed.replace(/[^a-zA-Z0-9_-]/g, ''), 12) : '';
  return base ? `sl_${base}_${rand}` : `sl_${Date.now().toString(36)}_${rand}`;
}

/** 从候选会话构造草稿条目，供双端 `@@` 补全与功能选择器共用。 */
export function createSessionLinkDraftFromCandidate(
  candidate: SessionLinkCandidate,
  mode: SessionLinkMode,
  defaults: {
    defaultReadScope: SessionLinkReadScope;
    defaultAwaitReturn: boolean;
    defaultDispatchIncludeSourceContext?: boolean;
    defaultDispatchSourceScope?: SessionLinkDefaultReadScope;
  },
): SessionLinkDraftItem {
  return {
    id: createSessionLinkDraftId(candidate.sessionId),
    targetSessionId: candidate.sessionId,
    targetTitle: candidate.title,
    targetEngine: candidate.engine,
    targetKind: candidate.kind,
    mode,
    readScope: mode === 'dispatch' ? (defaults.defaultDispatchSourceScope ?? 'last_turn') : defaults.defaultReadScope,
    ...(mode === 'dispatch'
      ? {
          awaitReturn: defaults.defaultAwaitReturn,
          includeSourceContext: Boolean(defaults.defaultDispatchIncludeSourceContext),
        }
      : {}),
    crossWorkspace: candidate.sameWorkspace === false,
    archived: candidate.archived,
  };
}

export function sanitizeSessionLinkDraftItem(
  raw: unknown,
  defaultReadScope: SessionLinkReadScope = 'recent_3',
): SessionLinkDraftItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const targetSessionId =
    typeof r.targetSessionId === 'string'
      ? cutText(r.targetSessionId.trim(), LINK_ID_MAX_CHARS)
      : '';
  if (!targetSessionId) return undefined;
  const mode: SessionLinkMode = r.mode === 'dispatch' ? 'dispatch' : 'read';
  const readScope = sanitizeSessionLinkReadScope(r.readScope, defaultReadScope);
  const rawId =
    typeof r.id === 'string' && r.id.trim()
      ? r.id.trim().replace(/[⟦⟧:\r\n\s]/g, '_')
      : '';
  const id = rawId ? cutText(rawId, LINK_ID_MAX_CHARS) : createSessionLinkDraftId(targetSessionId);

  const turnIds = Array.isArray(r.turnIds)
    ? [...new Set(r.turnIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))].slice(
        0,
        MAX_SELECTED_TURNS,
      )
    : undefined;
  const turnIndices = Array.isArray(r.turnIndices)
    ? [...new Set(r.turnIndices.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0))].slice(
        0,
        MAX_SELECTED_TURNS,
      )
    : undefined;

  const item: SessionLinkDraftItem = {
    id,
    targetSessionId,
    mode,
    readScope,
  };
  if (typeof r.targetTitle === 'string' && r.targetTitle.trim()) {
    item.targetTitle = cutText(truncateOneLine(r.targetTitle, TITLE_MAX_CHARS), TITLE_MAX_CHARS);
  }
  if (typeof r.targetEngine === 'string' && r.targetEngine.trim()) {
    item.targetEngine = r.targetEngine.trim() as EngineId;
  }
  if (r.targetKind === 'chat' || r.targetKind === 'project' || r.targetKind === 'workspace') {
    item.targetKind = r.targetKind;
  }
  if (turnIds?.length) item.turnIds = turnIds;
  if (turnIndices?.length) item.turnIndices = turnIndices;
  if (mode === 'dispatch' && typeof r.awaitReturn === 'boolean') {
    item.awaitReturn = r.awaitReturn;
  }
  if (mode === 'dispatch' && typeof r.includeSourceContext === 'boolean') {
    item.includeSourceContext = r.includeSourceContext;
  }
  if (typeof r.crossWorkspace === 'boolean') item.crossWorkspace = r.crossWorkspace;
  if (typeof r.archived === 'boolean') item.archived = r.archived;
  return item;
}

/** 检测原始 links 输入中是否包含任何 `mode === 'dispatch'` 项（含未合法化/归档条目）。 */
export function hasDispatchSessionLinkItems(rawLinks: unknown): boolean {
  return (
    Array.isArray(rawLinks) &&
    rawLinks.some((entry) => Boolean(entry && typeof entry === 'object' && (entry as { mode?: unknown }).mode === 'dispatch'))
  );
}

/** 预校验原始 links：任何带 mode==='dispatch' 项缺失/非法/归档/不可达时直接拒收，绝不静默降级为宿主执行。 */
export function validateRawSessionLinkDispatchRequest(
  rawLinks: unknown,
  lookupTarget?: (targetSessionId: string) => { archived?: boolean } | undefined,
  isHiddenTarget?: (meta: { archived?: boolean }) => boolean,
): { ok: true } | { ok: false; error: string } {
  if (rawLinks === undefined) return { ok: true };
  if (!Array.isArray(rawLinks)) {
    return { ok: false, error: 'links must be an array' };
  }
  for (const entry of rawLinks) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as { mode?: unknown; targetSessionId?: unknown; archived?: unknown };
    if (raw.mode !== 'dispatch') continue;
    const targetId = typeof raw.targetSessionId === 'string' ? raw.targetSessionId.trim() : '';
    if (!targetId) {
      return { ok: false, error: 'Dispatch targetSessionId is required' };
    }
    if (lookupTarget) {
      const tMeta = lookupTarget(targetId);
      if (!tMeta) {
        return { ok: false, error: `Target session not found: ${targetId}` };
      }
      if (tMeta.archived) {
        return { ok: false, error: 'Archived session is read-only and cannot execute dispatched tasks' };
      }
      if (isHiddenTarget?.(tMeta)) {
        return { ok: false, error: 'Target internal derived session cannot be linked' };
      }
    } else if (raw.archived === true) {
      return { ok: false, error: 'Archived session is read-only and cannot execute dispatched tasks' };
    }
  }
  return { ok: true };
}

/** 归一化草稿引用列表：最多 1 个 dispatch（先到先保留），最多 6 个 read，去重相同目标+模式。 */
export function sanitizeSessionLinkDraftItems(
  raw: unknown,
  defaultReadScope: SessionLinkReadScope = 'recent_3',
): SessionLinkDraftItem[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const reads: SessionLinkDraftItem[] = [];
  let dispatch: SessionLinkDraftItem | undefined;
  const seenReadTargets = new Set<string>();

  for (const entry of raw) {
    const item = sanitizeSessionLinkDraftItem(entry, defaultReadScope);
    if (!item) continue;
    if (item.mode === 'dispatch') {
      if (item.archived) continue;
      if (!dispatch) dispatch = item;
      continue;
    }
    if (seenReadTargets.has(item.targetSessionId)) continue;
    if (reads.length >= MAX_SESSION_LINK_READ_TARGETS) continue;
    seenReadTargets.add(item.targetSessionId);
    reads.push(item);
  }

  const out = dispatch ? [...reads, dispatch] : reads;
  return out.length > 0 ? out : undefined;
}

/** 统一双端 store 的单条草稿胶囊更新逻辑：
 * - 切为 `dispatch` 时把其他 `dispatch` 项降级为 `read`，并按默认配置补全 `awaitReturn`；
 * - 从 `dispatch` 切回 `read` 且已有 6 条其他读取链接时拒绝修改（返回 rejectedReadCap），绝不静默删掉正在编辑的条目。 */
export function applySessionLinkDraftUpdateWithOutcome(
  current: readonly SessionLinkDraftItem[],
  linkId: string,
  patch: Partial<SessionLinkDraftItem>,
  defaultReadScope: SessionLinkReadScope = 'recent_3',
  defaultAwaitReturn = false,
  defaultDispatchIncludeSourceContext = false,
  defaultDispatchSourceScope: SessionLinkDefaultReadScope = 'last_turn',
): { next: SessionLinkDraftItem[] | undefined; rejectedReadCap: boolean } {
  const target = current.find((x) => x.id === linkId);
  if (!target) {
    return { next: current.length > 0 ? [...current] : undefined, rejectedReadCap: false };
  }
  const modeChanging = Boolean(patch.mode && patch.mode !== target.mode);
  const switchingToDispatch = patch.mode === 'dispatch' && target.mode !== 'dispatch';
  const switchingToRead = patch.mode === 'read' && target.mode === 'dispatch';
  const merged: SessionLinkDraftItem = {
    ...target,
    ...patch,
    ...(modeChanging && patch.turnIds === undefined ? { turnIds: undefined, turnIndices: undefined } : {}),
    ...(switchingToDispatch && patch.readScope === undefined ? { readScope: defaultDispatchSourceScope } : {}),
    ...(switchingToRead && patch.readScope === undefined ? { readScope: defaultReadScope } : {}),
    ...(switchingToDispatch && patch.awaitReturn === undefined && target.awaitReturn === undefined
      ? { awaitReturn: defaultAwaitReturn }
      : {}),
    ...(switchingToDispatch &&
    patch.includeSourceContext === undefined &&
    target.includeSourceContext === undefined
      ? { includeSourceContext: defaultDispatchIncludeSourceContext }
      : {}),
  };
  if (switchingToRead) {
    delete merged.awaitReturn;
    delete merged.includeSourceContext;
  }
  if (merged.mode === 'dispatch' && merged.archived) {
    return { next: current.length > 0 ? [...current] : undefined, rejectedReadCap: false };
  }
  if (target.mode === 'dispatch' && merged.mode === 'read') {
    const existingOtherReads = current.filter((x) => x.id !== linkId && x.mode === 'read');
    const alreadyInReads = existingOtherReads.some((x) => x.targetSessionId === merged.targetSessionId);
    const distinctOtherReadTargets = new Set(existingOtherReads.map((x) => x.targetSessionId)).size;
    if (!alreadyInReads && distinctOtherReadTargets >= MAX_SESSION_LINK_READ_TARGETS) {
      return { next: current.length > 0 ? [...current] : undefined, rejectedReadCap: true };
    }
  }
  const mapped: SessionLinkDraftItem[] = [];
  for (const item of current) {
    if (item.id === linkId) {
      mapped.push(merged);
    } else if (switchingToDispatch && item.mode === 'dispatch') {
      const { awaitReturn: _dropAwait, includeSourceContext: _dropSrc, ...rest } = item;
      mapped.push({
        ...rest,
        mode: 'read',
        readScope: defaultReadScope,
        turnIds: undefined,
        turnIndices: undefined,
      });
    } else {
      mapped.push(item);
    }
  }
  return { next: sanitizeSessionLinkDraftItems(mapped, defaultReadScope), rejectedReadCap: false };
}

export function applySessionLinkDraftUpdate(
  current: readonly SessionLinkDraftItem[],
  linkId: string,
  patch: Partial<SessionLinkDraftItem>,
  defaultReadScope: SessionLinkReadScope = 'recent_3',
  defaultAwaitReturn = false,
  defaultDispatchIncludeSourceContext = false,
  defaultDispatchSourceScope: SessionLinkDefaultReadScope = 'last_turn',
): SessionLinkDraftItem[] | undefined {
  return applySessionLinkDraftUpdateWithOutcome(
    current,
    linkId,
    patch,
    defaultReadScope,
    defaultAwaitReturn,
    defaultDispatchIncludeSourceContext,
    defaultDispatchSourceScope,
  ).next;
}

/** 统一双端审计卡/气泡的「等待回传」与告警状态判据（防 `awaitReturn: false` 或异常终态误挂加载徽标）。 */
export function deriveSessionLinkAuditView(
  notice: Pick<SessionLinkSystemNotice, 'action' | 'targetSessionId' | 'targetTitle' | 'awaitReturn'>,
  record?: Pick<SessionLinkRecordView, 'status' | 'awaitReturn'>,
): { warning: boolean; awaiting: boolean; targetLabel: string } {
  const warning = notice.action === 'loopBlocked' || notice.action === 'failed';
  const wantsReturn = record ? record.awaitReturn : Boolean(notice.awaitReturn);
  const awaiting =
    !warning &&
    notice.action !== 'returned' &&
    wantsReturn &&
    (record?.status === 'running' || record?.status === 'pending');
  return {
    warning,
    awaiting,
    targetLabel: notice.targetTitle || notice.targetSessionId,
  };
}

export function deriveSessionLinkExecutionPlan(
  links: readonly SessionLinkDraftItem[] | undefined,
): SessionLinkDispatchExecutionPlan {
  const rawHasDispatch = hasDispatchSessionLinkItems(links);
  const sanitized = sanitizeSessionLinkDraftItems(links);
  if (!sanitized) {
    return {
      readTargets: [],
      hasDispatch: rawHasDispatch,
      ...(rawHasDispatch ? { rejectedDispatch: true } : {}),
    };
  }
  const readTargets = sanitized.filter((x) => x.mode === 'read');
  const dispatchTarget = sanitized.find((x) => x.mode === 'dispatch');
  const rejectedDispatch = rawHasDispatch && !dispatchTarget;
  return {
    readTargets,
    ...(dispatchTarget ? { dispatchTarget } : {}),
    hasDispatch: Boolean(dispatchTarget) || rawHasDispatch,
    ...(rejectedDispatch ? { rejectedDispatch: true } : {}),
  };
}

export function sanitizeSessionLinkPromptMeta(raw: unknown): SessionLinkPromptMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.version !== undefined && r.version !== 1) return undefined;
  const linkId = typeof r.linkId === 'string' ? r.linkId.trim() : '';
  const srcRaw = r.source && typeof r.source === 'object' ? (r.source as Record<string, unknown>) : undefined;
  const sourceSessionId = typeof srcRaw?.sessionId === 'string' ? srcRaw.sessionId.trim() : '';
  if (!linkId || !sourceSessionId) return undefined;

  const source: SessionLinkDispatchSource = {
    sessionId: sourceSessionId,
    title:
      typeof srcRaw?.title === 'string' && srcRaw.title.trim()
        ? cutText(truncateOneLine(srcRaw.title, TITLE_MAX_CHARS), TITLE_MAX_CHARS)
        : sourceSessionId,
  };
  if (typeof srcRaw?.engine === 'string' && srcRaw.engine.trim()) {
    source.engine = srcRaw.engine.trim() as EngineId;
  }
  if (typeof srcRaw?.messageId === 'string' && srcRaw.messageId.trim()) {
    source.messageId = cutText(srcRaw.messageId.trim(), LINK_ID_MAX_CHARS);
  }
  if (typeof srcRaw?.workspaceKey === 'string' && srcRaw.workspaceKey.trim()) {
    source.workspaceKey = cutText(srcRaw.workspaceKey.trim(), 200);
  }
  if (typeof srcRaw?.worktreePath === 'string' && srcRaw.worktreePath.trim()) {
    source.worktreePath = cutText(srcRaw.worktreePath.trim(), 300);
  }

  const out: SessionLinkPromptMeta = {
    version: 1,
    linkId: cutText(linkId, LINK_ID_MAX_CHARS),
    source,
  };
  if (typeof r.awaitReturn === 'boolean') out.awaitReturn = r.awaitReturn;
  if (typeof r.depth === 'number' && Number.isInteger(r.depth) && r.depth >= 0) {
    out.depth = r.depth;
  }
  if (typeof r.rootSessionId === 'string' && r.rootSessionId.trim()) {
    out.rootSessionId = cutText(r.rootSessionId.trim(), LINK_ID_MAX_CHARS);
  }
  if (r.via === 'ui' || r.via === 'mcp') out.via = r.via;
  if (typeof r.dispatchReadBudget === 'number' && Number.isInteger(r.dispatchReadBudget) && r.dispatchReadBudget >= 0) {
    out.dispatchReadBudget = Math.min(SESSION_LINK_TOTAL_READ_CHARS, r.dispatchReadBudget);
  }
  return out;
}

export function sanitizeSessionLinkSystemNotice(raw: unknown): SessionLinkSystemNotice | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.type !== 'sessionLink') return undefined;
  const linkId = typeof r.linkId === 'string' ? r.linkId.trim() : '';
  const targetSessionId = typeof r.targetSessionId === 'string' ? r.targetSessionId.trim() : '';
  const action =
    r.action === 'dispatched' ||
    r.action === 'returned' ||
    r.action === 'failed' ||
    r.action === 'loopBlocked' ||
    r.action === 'readOnly'
      ? r.action
      : undefined;
  if (!linkId || !targetSessionId || !action) return undefined;

  const out: SessionLinkSystemNotice = {
    type: 'sessionLink',
    linkId: cutText(linkId, LINK_ID_MAX_CHARS),
    action,
    targetSessionId,
    targetTitle:
      typeof r.targetTitle === 'string' && r.targetTitle.trim()
        ? cutText(truncateOneLine(r.targetTitle, TITLE_MAX_CHARS), TITLE_MAX_CHARS)
        : targetSessionId,
  };
  if (typeof r.targetEngine === 'string' && r.targetEngine.trim()) {
    out.targetEngine = r.targetEngine.trim() as EngineId;
  }
  if (typeof r.targetMessageId === 'string' && r.targetMessageId.trim()) {
    out.targetMessageId = cutText(r.targetMessageId.trim(), LINK_ID_MAX_CHARS);
  }
  if (typeof r.awaitReturn === 'boolean') out.awaitReturn = r.awaitReturn;
  if (typeof r.summary === 'string' && r.summary.trim()) {
    out.summary = cutText(r.summary.trim(), SUMMARY_MAX_CHARS);
  }
  if (r.summaryTruncated === true) out.summaryTruncated = true;
  if (typeof r.error === 'string' && r.error.trim()) {
    out.error = cutText(truncateOneLine(r.error, 400), 400);
  }
  if (typeof r.reason === 'string' && r.reason.trim()) {
    out.reason = cutText(truncateOneLine(r.reason, 200), 200);
  }
  if (typeof r.sourceContextScope === 'string') {
    const sc = sanitizeSessionLinkReadScope(r.sourceContextScope);
    if (sc) out.sourceContextScope = sc;
  }
  if (
    typeof r.sourceContextTurnCount === 'number' &&
    Number.isInteger(r.sourceContextTurnCount) &&
    r.sourceContextTurnCount >= 0
  ) {
    out.sourceContextTurnCount = r.sourceContextTurnCount;
  }
  if (r.via === 'ui' || r.via === 'mcp') out.via = r.via;
  return out;
}

export function formatSessionLinkFlagLabel(
  meta: SessionLinkPromptMeta | undefined,
  opts: { fromLabel: string; returnLabel?: string },
): string | undefined {
  if (!meta) return undefined;
  const base = opts.fromLabel.replace('{title}', meta.source.title);
  return meta.awaitReturn && opts.returnLabel ? `${base} · ${opts.returnLabel}` : base;
}

/** 构造仅投递给目标模型侧的轻量委派信封（绝不进入显示气泡/自动命名）。 */
export function buildSessionLinkDispatchModelEnvelope(
  meta: SessionLinkPromptMeta | undefined,
  lang: 'zh' | 'en',
): string {
  if (!meta) return '';
  const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safeId = esc(cutText(truncateOneLine(meta.source.sessionId, 64), 64));
  const rawTitle = truncateOneLine(meta.source.title || meta.source.sessionId, 120);
  const safeAttrTitle = esc(rawTitle);
  const safeBodyTitle = rawTitle.replace(/<(\/?)session_link_dispatch\b([^>]*)>/gi, '&lt;$1session_link_dispatch$2&gt;');
  const awaitAttr = meta.awaitReturn ? ' await_return="true"' : '';
  const body =
    lang === 'en'
      ? meta.awaitReturn
        ? `Delegated task from conversation "${safeBodyTitle}". When this turn finishes, your final text output will automatically return to the source conversation. Execute the task directly and conclude with clear results, findings, or blockers.`
        : `Delegated task from conversation "${safeBodyTitle}". Execute the delegated task directly.`
      : meta.awaitReturn
        ? `来自对话「${safeBodyTitle}」的委派任务。本回合结束后，你的最终文本内容将自动回传给源对话继续推进，请直接执行任务并在回复末段明确给出执行结果、关键结论或阻塞原因。`
        : `来自对话「${safeBodyTitle}」的委派任务。请直接处理以下委派任务。`;
  return `<session_link_dispatch from_session="${safeId}" from_title="${safeAttrTitle}"${awaitAttr}>\n${body}\n</session_link_dispatch>`;
}

/** 统一双端（桌面 ChipInput/CardBar、移动 DraftRow/AuditCard）对胶囊范围短标签的格式化。 */
export function formatSessionLinkChipScopeTag(
  item: Pick<SessionLinkDraftItem, 'mode' | 'readScope' | 'turnIds' | 'turnIndices' | 'includeSourceContext'>,
  labels: {
    lastTurn: string;
    recent3: string;
    recent6: string;
    full: string;
    turns: string;
    sourcePrefix?: string;
  },
): string | undefined {
  if (item.mode === 'dispatch' && !item.includeSourceContext) return undefined;
  const turnsCount = (item.turnIds?.length ?? 0) || (item.turnIndices?.length ?? 0);
  let base: string;
  switch (item.readScope) {
    case 'last_turn':
      base = labels.lastTurn;
      break;
    case 'recent_6':
      base = labels.recent6;
      break;
    case 'full_summary':
      base = labels.full;
      break;
    case 'turns':
      base = turnsCount > 0 ? labels.turns.replace('{n}', String(turnsCount)) : labels.recent3;
      break;
    case 'recent_3':
    default:
      base = labels.recent3;
      break;
  }
  if (item.mode === 'dispatch') {
    const prefix = labels.sourcePrefix ?? '';
    return prefix ? `${prefix}${base}` : base;
  }
  return base;
}

export function previewSessionText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const s = truncateOneLine(text, PREVIEW_MAX_CHARS);
  return s || undefined;
}

/** 从跨会话草稿字典中清除指定会话自身的草稿，并剔除其他会话中引用该会话的失效项。 */
export function pruneTargetFromSessionLinkDrafts(
  drafts: Readonly<Record<string, SessionLinkDraftItem[] | undefined>>,
  targetSessionId: string,
  defaultReadScope: SessionLinkDefaultReadScope,
): Record<string, SessionLinkDraftItem[] | undefined> {
  if (!targetSessionId) return { ...drafts };
  const next: Record<string, SessionLinkDraftItem[] | undefined> = {};
  for (const [sid, list] of Object.entries(drafts)) {
    if (sid === targetSessionId || !list?.length) continue;
    const filtered = list.filter((item) => item.targetSessionId !== targetSessionId);
    if (filtered.length === list.length) {
      next[sid] = list;
      continue;
    }
    const normalized = sanitizeSessionLinkDraftItems(filtered, defaultReadScope);
    if (normalized?.length) next[sid] = normalized;
  }
  return next;
}
