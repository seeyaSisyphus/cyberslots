/**
 * sessionAccessGuard — 只读 sidechat 的写控制面统一拒止闸口。
 *
 * 所有写控制面入口（模式切换 / Plan / Goal / Swarm / Tower / Worktree / 文件回退等）
 * 在落盘或下发引擎前必须经过本模块；只读策略优先级高于一切自动放行与 IPC/RPC 请求。
 * 抛出的 `AppCodedError('sidechat-guard')` 由桌面结果模型与手机 RPC 统一映射为 4030。
 * 审计日志只记会话 ID / 引擎 / 动作类别摘要，绝不落盘文件路径、payload 或消息正文。
 */
import type { AppSettings, McpServerEntry, SessionMeta } from '@shared/types';
import type { CollectedBuiltinMcp } from '../builtinMcp';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { asReadOnlyAttestable } from '../EngineAdapter';
import type { LiveSession } from './sessionTypes';
import { AppCodedError } from '../../app/appResult';
import { L } from '../../i18n';
import { log } from '../../log/logger';

export type SidechatGuardAction =
  | 'setMode'
  | 'setPlanMode'
  | 'setGoal'
  | 'controlGoal'
  | 'setSwarm'
  | 'setTower'
  | 'worktreeIsolate'
  | 'worktreeMigrate'
  | 'worktreeMerge'
  | 'quickCommit'
  | 'planImplement'
  | 'forkSession'
  | 'forkToEngine'
  | 'switchProvider'
  | 'fileRollback'
  | 'goalControl';

function reject(meta: Pick<SessionMeta, 'id' | 'engine' | 'sidechat' | 'raceId' | 'derivedKind'>, action: SidechatGuardAction): never {
  log.warn('session', 'read-only sidechat control blocked', {
    sessionId: meta.id,
    engine: meta.engine,
    action,
    reason: 'read-only',
  });
  throw new AppCodedError(
    'sidechat-guard',
    L(
      `只读 Sidechat 分支不允许执行 ${action} 操作`,
      `Read-only Sidechat does not allow ${action}`,
    ),
    { action },
  );
}

export function assertSessionWriteControlAllowed(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'sidechat' | 'raceId' | 'derivedKind'>,
  action: SidechatGuardAction,
): void {
  if (!sessionPolicyFor(meta).allowWriteControlOps) reject(meta, action);
}

export function assertSessionModeMutable(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'sidechat' | 'raceId' | 'derivedKind'>,
  action: 'setMode' | 'setPlanMode',
): void {
  if (!sessionPolicyFor(meta).modeMutable) reject(meta, action);
}

export function assertSessionFileRollbackAllowed(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'sidechat' | 'raceId' | 'derivedKind'>,
  action: SidechatGuardAction = 'fileRollback',
): void {
  if (!sessionPolicyFor(meta).allowFileRollback) reject(meta, action);
}

type ReadOnlyAttestableSession = Pick<LiveSession, 'meta' | 'adapter' | 'readOnlyAttested' | 'readOnlyDrift' | 'readOnlyToolMode'>;

/** 只读 sidechat 全生命周期断言入口（首启 / fork 接管 / 懒唤醒 / 恢复 / 热重启 / 重连 / 每回合投递前）。 */
export async function attestReadOnlySession(s: ReadOnlyAttestableSession, phase: string): Promise<void> {
  if (sessionPolicyFor(s.meta).accessMode !== 'read-only') return;
  if (s.readOnlyDrift) {
    log.warn('session', 'read-only dispatch blocked by prior drift', {
      sessionId: s.meta.id,
      engine: s.meta.engine,
      phase,
      reason: 'drift',
    });
    throw new AppCodedError(
      'sidechat-guard',
      L('只读分支检测到运行期模式漂移，已阻断后续投递', 'Read-only branch drifted at runtime; further prompts are blocked'),
      { phase, reason: 'drift' },
    );
  }
  const attestable = asReadOnlyAttestable(s.adapter);
  if (!attestable) {
    s.readOnlyAttested = false;
    log.warn('session', 'read-only attestation facet missing', {
      sessionId: s.meta.id,
      engine: s.meta.engine,
      phase,
      reason: 'missing-facet',
    });
    throw new AppCodedError(
      'sidechat-guard',
      L('只读分支缺少原生只读生效证明，已阻断投递', 'Read-only branch lacks native read-only attestation; prompt blocked'),
      { phase, reason: 'missing-facet' },
    );
  }
  try {
    const attestation = await attestable.assertReadOnlyEnforced();
    if (!attestation.active) {
      throw new Error('read-only not active');
    }
    s.readOnlyAttested = true;
    s.readOnlyToolMode = attestation.toolMode ?? 'unknown';
  } catch {
    s.readOnlyAttested = false;
    log.warn('session', 'read-only attestation failed', {
      sessionId: s.meta.id,
      engine: s.meta.engine,
      phase,
      reason: 'attestation-failed',
    });
    throw new AppCodedError(
      'sidechat-guard',
      L('只读分支原生只读围栏断言失败，已阻断投递', 'Read-only native fence attestation failed; prompt blocked'),
      { phase, reason: 'attestation-failed' },
    );
  }
}

/** 生命周期断言并广播实际工具模式（Pi 回落全关工具等）。 */
export async function attestReadOnlyAndAnnounce(
  s: Pick<LiveSession, 'meta' | 'adapter' | 'readOnlyAttested' | 'readOnlyDrift' | 'readOnlyToolMode'>,
  phase: string,
  forward: (sessionId: string, event: { type: 'session.meta'; patch: { readOnlyToolMode?: 'read-only-tools' | 'tools-disabled' | 'unknown' } }) => void,
): Promise<void> {
  await attestReadOnlySession(s, phase);
  if (sessionPolicyFor(s.meta).accessMode !== 'read-only') return;
  const toolMode = s.readOnlyToolMode;
  if (!toolMode || s.meta.readOnlyToolMode === toolMode) return;
  s.meta.readOnlyToolMode = toolMode;
  forward(s.meta.id, { type: 'session.meta', patch: { readOnlyToolMode: toolMode } });
}

/** 只读 sidechat 共享父 worktree：只确保存活，不给分支登记 ownership。 */
export async function ensureWorktreeAliveForSession(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'sidechat' | 'raceId' | 'derivedKind'>,
  worktree: { ensureAlive: (wt: NonNullable<SessionMeta['worktree']>) => Promise<void>; markOwnership: (wt: NonNullable<SessionMeta['worktree']>, owner: { sessionId: string; engine: SessionMeta['engine'] }) => Promise<void> },
  wt: NonNullable<SessionMeta['worktree']>,
  onOwnershipError: (err: unknown) => void,
): Promise<void> {
  await worktree.ensureAlive(wt);
  if (!sessionPolicyFor(meta).allowFileRollback) return;
  await worktree.markOwnership(wt, { sessionId: meta.id, engine: meta.engine }).catch(onOwnershipError);
}

const EMPTY_BUILTIN_MCP: CollectedBuiltinMcp = {
  active: [],
  acpMcpServers: [],
  ompHostMcpServers: [],
  codexConfigArgs: [],
  hintFlags: {},
  logDegraded() {},
  prewarm() {},
};

/** buildAdapter 单点 MCP 切断与只读冻结注入真源（sidechat 不收集内置 MCP、不挂外部 MCP）。 */
export function resolveAdapterMcpAccess(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'sidechat' | 'raceId' | 'derivedKind'>,
  settings: Pick<AppSettings, 'mcpManager' | 'mcpServers'>,
  collectBuiltin: () => CollectedBuiltinMcp,
): { readOnly: boolean; builtinMcp: CollectedBuiltinMcp; mcpEntries: McpServerEntry[] } {
  const policy = sessionPolicyFor(meta);
  const builtinMcp = policy.allowBuiltinMcp ? collectBuiltin() : EMPTY_BUILTIN_MCP;
  const mcpEntries = policy.allowExternalMcp && settings.mcpManager ? settings.mcpServers : [];
  return { readOnly: policy.accessMode === 'read-only', builtinMcp, mcpEntries };
}

/** 只读 sidechat 禁止原生/路由斜杠命令（防 /permission、/goal 等控制面绕过总闸）。 */
export function assertReadOnlyPromptNotSlash(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'sidechat' | 'raceId' | 'derivedKind'>,
  hasSlashRoute: boolean,
): void {
  if (sessionPolicyFor(meta).accessMode !== 'read-only' || !hasSlashRoute) return;
  log.warn('session', 'read-only sidechat slash command blocked', {
    sessionId: meta.id,
    engine: meta.engine,
    action: 'slash-command',
    reason: 'read-only',
  });
  throw new AppCodedError(
    'sidechat-guard',
    L('只读 Sidechat 分支不允许执行斜杠命令', 'Read-only Sidechat does not allow slash commands'),
    { action: 'slash-command' },
  );
}

/** Provider 切换窗口期拒止控制面与并发写入（避免向正在销毁的旧 Provider 适配器投递请求）。 */
export function assertNotProviderHandovering(
  isProviderHandovering: ((sessionId: string) => boolean) | undefined,
  sessionId: string,
): void {
  if (isProviderHandovering?.(sessionId)) {
    throw new Error(L('会话正在切换 Provider，请稍候再试', 'Session is switching provider — please wait'));
  }
}

/** Sidechat 转正专用源校验：只放行 sidechat === true，绝不放宽通用 forkSession 闸口（契约 705）。 */
export function assertPromotableSidechat(
  meta: Pick<SessionMeta, 'id' | 'sidechat' | 'raceId' | 'derivedKind' | 'archived'>,
): void {
  if (meta.sidechat !== true || meta.raceId || meta.derivedKind || meta.archived) {
    throw new AppCodedError(
      'invalid-params',
      L('只有活跃的 Sidechat 分支可以转正为正式对话', 'Only an active Sidechat branch can be promoted to a conversation'),
      { sessionId: meta.id },
    );
  }
}
