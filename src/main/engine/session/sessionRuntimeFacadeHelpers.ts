import { existsSync, statSync } from 'node:fs';
import { capabilityOf } from '@shared/engineCapabilities';
import { IPC } from '@shared/ipc';
import { sidechatIsolation } from '@shared/sidechat';
import type { BackgroundTaskSnapshot } from '@shared/backgroundTask';
import type { AppSettings, EngineEvent, EngineId, QueuedMessage, SessionMeta } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { writeJsonAtomic } from '../../util/atomicFile';
import { asCompactable } from '../EngineAdapter';
import { BackgroundTaskRegistry, type BackgroundTaskEngineEvent } from '../backgroundTaskRegistry';
import type { MessageStartupFacts, MessageStore } from '../messageStore';
import type { TurnInvariantMonitor } from '../turnInvariantMonitor';
import { classifyHostEvent } from './hostEventFilter';
import type { RuntimeSnapEntry } from './sessionManagerState';
import type { LiveSession, RenderTarget } from './sessionTypes';
import { runUsageSeedOnStart } from './usageSeedStart';

/** 懒建会话级后台任务台账。 */
export function ensureSessionBgTasks(
  sessions: Map<string, LiveSession>,
  sessionId: string,
  isHandovering: (sessionId: string) => boolean,
  forward: (sessionId: string, event: EngineEvent) => void,
  onBackgroundTasksSnapshot?: (sessionId: string, snapshot: BackgroundTaskSnapshot) => void,
): BackgroundTaskRegistry | undefined {
  const rec = sessions.get(sessionId);
  if (!rec) return undefined;
  if (!rec.bgTasks) {
    if (rec.meta.status === 'closed' && !isHandovering(sessionId)) return undefined;
    rec.bgTasks = new BackgroundTaskRegistry(sessionId, (snapshot) => {
      forward(sessionId, { type: 'background.tasks', snapshot });
      onBackgroundTasksSnapshot?.(sessionId, snapshot);
    });
  }
  return rec.bgTasks;
}

export function resetSessionEngineBgTasks(s: LiveSession): void {
  if (!s.bgTasks) return;
  s.bgTasks.reset({ keepHost: true });
  if (!s.bgTasks.hasHostTasks()) {
    s.bgTasks.dispose();
    s.bgTasks = undefined;
  }
}

/** 远程摘要签名：驻留或 pendingEvict 在飞写链期间用 store rev；未驻留合并 `.json` 与 `.journal.jsonl` 的 mtimeMs:size。 */
export function computeMessageRevisionStamp(
  messageStore: Pick<MessageStore, 'revOfIfResident' | 'pendingEvictRev'>,
  messagesFile: (sessionId: string) => string,
  sessionId: string,
): string | undefined {
  const rev = messageStore.revOfIfResident(sessionId) ?? messageStore.pendingEvictRev?.(sessionId);
  if (rev !== undefined) return `r${rev}`;
  try {
    const f = messagesFile(sessionId);
    const jf = f.replace(/\.json$/, '.journal.jsonl');
    const sStat = existsSync(f) ? statSync(f) : undefined;
    const jStat = existsSync(jf) ? statSync(jf) : undefined;
    if (!sStat && !jStat) return '0';
    const base = sStat ? `${Math.floor(sStat.mtimeMs)}:${sStat.size}` : '0';
    return jStat ? `${base}+j${Math.floor(jStat.mtimeMs)}:${jStat.size}` : base;
  } catch {
    return undefined;
  }
}

export function patchRuntimeSnapEntry(
  runtimeSnaps: Map<string, RuntimeSnapEntry>,
  sessionId: string,
  patch: Partial<RuntimeSnapEntry>,
): void {
  const cur = runtimeSnaps.get(sessionId) ?? {};
  runtimeSnaps.set(sessionId, { ...cur, ...patch });
}

function stripTransientOutboxItems(items: QueuedMessage[]): QueuedMessage[] {
  let dirty = false;
  for (const it of items) {
    if (it.dispatchContext !== undefined) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return items;
  return items.map((it) => {
    if (it.dispatchContext === undefined) return it;
    const { dispatchContext: _drop, ...rest } = it;
    return rest;
  });
}

export function pushOutboxSnapshotToTarget(
  target: RenderTarget | undefined,
  sessionId: string,
  items: QueuedMessage[],
): void {
  if (!target || target.isDestroyed?.()) return;
  target.send(IPC.outboxSnapshot, sessionId, stripTransientOutboxItems(items));
}

export function pushOutboxDispatchNoticeToTarget(target: RenderTarget | undefined, sessionId: string): void {
  if (!target || target.isDestroyed?.()) return;
  target.send(IPC.outboxDispatchNotice, sessionId);
}

export function pushAllOutboxSnapshotsToTarget(
  target: RenderTarget | undefined,
  snapshot: Record<string, QueuedMessage[]>,
): void {
  if (!target || target.isDestroyed?.()) return;
  for (const [sessionId, items] of Object.entries(snapshot)) {
    target.send(IPC.outboxSnapshot, sessionId, stripTransientOutboxItems(items));
  }
}

/** sidechat 分支初始化（唯一真源）：plan 隔离 + 引擎默认思考档。 */
export async function applySidechatSessionDefaults(deps: {
  meta: SessionMeta;
  settings: { get: () => AppSettings };
  sessions: Map<string, LiveSession>;
  setPlanMode: (sessionId: string, active: boolean) => Promise<boolean>;
  setEffort: (sessionId: string, effort: string | null) => void;
}): Promise<SessionMeta> {
  if (sidechatIsolation(deps.meta.engine) === 'plan') {
    deps.meta.planMode = await deps.setPlanMode(deps.meta.id, true);
  }
  const defaultEffort = deps.settings.get().engineDefaults?.[deps.meta.engine]?.effort;
  if (defaultEffort) deps.setEffort(deps.meta.id, defaultEffort);
  return deps.sessions.get(deps.meta.id)?.meta ?? deps.meta;
}

/** 上下文压缩（前置能力拒绝 + 主进程权威互斥锁 + runtime 唤起）。 */
export async function compactSessionRuntime(deps: {
  sessionId: string;
  require: (sessionId: string) => LiveSession;
  compactingSessions: Set<string>;
  ensureRuntime: (s: LiveSession) => Promise<void>;
}): Promise<void> {
  const s = deps.require(deps.sessionId);
  if (capabilityOf(s.meta.engine, 'compact')?.state === 'unsupported') {
    throw new Error(L(`引擎 ${s.meta.engine} 不支持上下文压缩`, `Engine ${s.meta.engine} does not support context compaction`));
  }
  if (deps.compactingSessions.has(deps.sessionId)) {
    throw new Error(L('压缩已在进行中，请等它完成', 'A compaction is already in progress — wait for it to finish'));
  }
  deps.compactingSessions.add(deps.sessionId);
  try {
    await deps.ensureRuntime(s);
    const compactable = asCompactable(s.adapter);
    if (!compactable) {
      throw new Error(L(`引擎 ${s.meta.engine} 不支持上下文压缩`, `Engine ${s.meta.engine} does not support context compaction`));
    }
    log.info('session', 'context compaction requested', { sessionId: deps.sessionId, engine: s.meta.engine });
    await compactable.compact();
  } finally {
    deps.compactingSessions.delete(deps.sessionId);
  }
}

export function evaluateLongSilenceInvariantsForSessions(
  sessions: Map<string, LiveSession>,
  turnInvariants: Pick<TurnInvariantMonitor, 'evaluateSilentFinalize' | 'hasOpenTurns'>,
  now = Date.now(),
): void {
  for (const s of sessions.values()) {
    const idleOrStuckRunning =
      s.meta.status === 'idle' ||
      (s.meta.status === 'running' && !turnInvariants.hasOpenTurns(s.meta.id));
    if (!s.adapter || !idleOrStuckRunning) continue;
    if (now - s.adapterLastUsedAt < 10 * 60_000) continue;
    turnInvariants.evaluateSilentFinalize(s.meta.id, s.meta.engine);
  }
}

export function seedSessionUsageOnStart(deps: {
  session: LiveSession;
  startupFacts?: MessageStartupFacts;
  lastUsageSnapshot: Map<string, { used: number; size: number }>;
  sessions: Map<string, LiveSession>;
  messageStore: Pick<MessageStore, 'readStartupFactsAsync'>;
  onEvent: (sessionId: string, event: EngineEvent) => void;
}): Promise<void> {
  return runUsageSeedOnStart({
    getContextWindow: () => deps.session.meta.contextWindow,
    getBranchSeedTokens: () => deps.session.meta.branchSeedTokens,
    getSnapshot: () => deps.lastUsageSnapshot.get(deps.session.meta.id),
    isCurrent: () => deps.sessions.get(deps.session.meta.id) === deps.session,
    getRuntimeGen: () => deps.session.runtimeGen,
    findLastMessage: (accept) =>
      deps.startupFacts
        ? Promise.resolve(deps.startupFacts.message)
        : deps.messageStore.readStartupFactsAsync(deps.session.meta.id, accept).then((facts) => facts.message),
    emit: (used, size) =>
      deps.onEvent(deps.session.meta.id, { type: 'usage.update', used, size, origin: 'resume-seed' }),
  });
}

/** 宿主服务受控事件注入白名单口。 */
export function injectSessionHostEvent(deps: {
  sessionId: string;
  event: EngineEvent;
  shuttingDown: boolean;
  sessions: Map<string, LiveSession>;
  isHandovering: (sessionId: string) => boolean;
  backgroundTasksSnapshot: (sessionId: string) => BackgroundTaskSnapshot | null;
  bgTasksFor: (sessionId: string) => BackgroundTaskRegistry | undefined;
  turnOpen: Set<string>;
  messageStore: Pick<MessageStore, 'flush'>;
  maybeNotify: (meta: SessionMeta, event: EngineEvent) => void;
  emitLocal: (sessionId: string, event: EngineEvent) => void;
  forward: (sessionId: string, event: EngineEvent) => void;
}): boolean {
  if (deps.shuttingDown) return false;
  const s = deps.sessions.get(deps.sessionId);
  if (!s || (s.meta.status === 'closed' && !deps.isHandovering(deps.sessionId))) return false;
  const verdict = classifyHostEvent(
    deps.event,
    (taskId) => deps.backgroundTasksSnapshot(deps.sessionId)?.tasks.some((t) => t.id === taskId && t.owner === 'host') === true,
  );
  if (verdict.kind === 'background') {
    deps.bgTasksFor(deps.sessionId)?.applyEvent(deps.event as BackgroundTaskEngineEvent);
    return true;
  }
  if (verdict.kind === 'reject') {
    if (verdict.unsupportedType) {
      log.warn('session', 'injectHostEvent rejected unsupported event type', {
        sessionId: deps.sessionId,
        type: deps.event.type,
      });
    }
    return false;
  }
  deps.maybeNotify(s.meta, deps.event);
  deps.emitLocal(deps.sessionId, deps.event);
  deps.forward(deps.sessionId, deps.event);
  if (!deps.turnOpen.has(deps.sessionId)) {
    deps.messageStore.flush(deps.sessionId);
  }
  return true;
}

export async function writeSessionsAtomically(
  metaFile: string,
  metas: SessionMeta[],
): Promise<void> {
  try {
    await writeJsonAtomic(metaFile, metas);
  } catch (err) {
    log.error('session', 'persist sessions.json failed', { count: metas.length }, err);
  }
}

export function singleActiveSessionIdForEngine(
  sessions: Map<string, LiveSession>,
  engine: EngineId,
): string | undefined {
  const matches = [...sessions.values()].filter((s) => s.adapter && s.meta.engine === engine);
  return matches.length === 1 ? matches[0]!.meta.id : undefined;
}
