/**
 * rpcSessionReadHandlers — 会话摘要、消息读取、导出与运行时视图投影 RPC。
 */
import { isAbsolute, join, relative } from 'node:path';
import { stat, writeFile } from 'node:fs/promises';
import { app } from 'electron';
import type { SearchHit } from '@shared/ipc';
import type { SessionMeta, UnifiedMessage, WorkflowAgentTranscript } from '@shared/types';
import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { engineSupportsSessionProviderSwitch } from '@shared/codexProvider';
import { subagentTranscriptFileLayoutOf } from '@shared/engineCapabilities';
import { engineHasModelProvider } from '@shared/engineModelCatalog';
import { ENGINE_MANIFESTS } from '@shared/engines';
import { isAnnotationSelection } from '@shared/selectionChips';
import { isUsageSeedScanCandidate, usageSeedFromMessages } from '@shared/usageSeed';
import { xagentDigestFields } from './xagentRpc';
import { isRemoteVisible, type RemoteMessage, type RemoteMessageBody, type RemoteSelectionSnapshotResult, type RemoteStreamSnapshot, type SafeSessionMeta, type SessionDigest, type SessionSummary, type RemoteTurnOutlineResult } from '@shared/remote';
import { buildSessionExportContent, exportFormatExtension, safeFileName } from '../engine/sessionExport';
import * as engineCatalogFacade from '../engine/engineCatalogFacade';
import { assertFsEditAllowed } from '../fs/guard';
import { buildRemoteTurnOutline, sliceRemoteMessages, tailRemoteMessages } from './sessionMessageReads';
import { log } from '../log/logger';
import { RemoteError } from './deviceRegistry';
import { USER_IMAGE_RETURN_MAX_BYTES } from './attachmentStore';
import { inlineImageDataUrlAsync, inlineImageMime } from '../engine/attachments';
import { toSafeMeta, toSessionDigest, toSessionSummary } from './settingsProjection';
import { resolveRemoteCatalogScope } from './remoteCatalogFallbacks';
import { readMessageStampForRemote } from './sessionRuntimeMirror';
import { SCOPE, requireRemoteSessionOrSidechat, requireRemoteSessionOrSidechatAllowArchived, str, throwAsRemoteError, type RpcCtx, type RpcDeps, msgLang, messageBodyOf } from './rpcShared';

/** 运行时目录/思考档位补水合判定已统一收口到 EngineManifest（hydratesRemoteCatalog / hydratesThinkingFallback）。 */

export interface SessionDigestCacheEntry {
  stamp: string;
  status: SessionMeta['status'];
  interrupted: boolean;
  digest: SessionDigest;
  usedTokens: number | null;
}

export interface RpcSessionReadHost {
  readonly deps: RpcDeps;
  readonly digestCache: Map<string, SessionDigestCacheEntry>;
  readonly compactingSessions?: ReadonlySet<string>;
  hydrateEngineCatalog(meta: SessionMeta): Promise<void>;
}

export function sessionList(host: RpcSessionReadHost, ctx?: RpcCtx): SessionSummary[] {
  ctx?.stampSync?.('sessions', '*', true);
  const metas = host.deps.sessions.list();
  return metas.filter(isRemoteVisible).map((m) => toSessionSummary(m));
}

/** session.listArchived — 手机归档页列表：只投影已归档的普通会话（不含赛马/sidechat）。 */
export function sessionListArchived(host: RpcSessionReadHost): SessionSummary[] {
  return host.deps.sessions
    .list()
    .filter((m) => m.archived && !m.sidechat && !m.raceId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((m) => toSessionSummary(m));
}

/** session.search  跨会话搜索。默认仍严格经过 isRemoteVisible 过滤；
 *  手机归档页传入 sessionIds 时只搜该范围，并放行其中的已归档普通会话。
 *  async：底层 search 已改 async 带让位（防冷启全库检索冻住主进程），
 *  handle 的调用方（handleClientRpc）本就 await，链路天然兼容。 */
export async function sessionSearch(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<SearchHit[]> {
  const query = str(params.query, 'query', 200).trim();
  if (!query) return [];
  const limit =
    typeof params.limit === 'number' && Number.isFinite(params.limit)
      ? Math.max(1, Math.min(100, Math.floor(params.limit)))
      : 50;

  let scope: Set<string> | undefined;
  if (params.sessionIds !== undefined) {
    if (!Array.isArray(params.sessionIds)) throw new RemoteError(-32602, 'invalid_params: sessionIds');
    const ids = params.sessionIds.filter((x): x is string => typeof x === 'string' && !!x);
    scope = new Set(ids.slice(0, 1000));
  }

  const hits = await host.deps.sessions.search(scope ? { query, limit, sessionIds: [...scope] } : { query, limit });
  const sessionMap = new Map(host.deps.sessions.list().map((s) => [s.id, s]));
  return hits.filter((h) => {
    const meta = sessionMap.get(h.sessionId);
    if (!meta || meta.sidechat || meta.raceId) return false;
    if (scope) return scope.has(meta.id) && (isRemoteVisible(meta) || meta.archived);
    return isRemoteVisible(meta);
  });
}

/** `session.digests` 主机级共享并发度=4 信号量 + 按会话在飞去重（仅共享消息派生，绝不共享 ctx / stampSync）。 */
const DIGEST_CONCURRENCY = 4;
const digestInFlightByHost = new WeakMap<
  RpcSessionReadHost['digestCache'],
  Map<string, Promise<{ stamp: string; digest: SessionDigest; usedTokens: number | null; degraded: boolean }>>
>();

interface DigestSemaphore {
  active: number;
  waiters: Array<() => void>;
}
const digestSemaphoreByHost = new WeakMap<RpcSessionReadHost['digestCache'], DigestSemaphore>();

async function withDigestConcurrency<T>(
  cacheKey: RpcSessionReadHost['digestCache'],
  fn: () => Promise<T>,
): Promise<T> {
  let sem = digestSemaphoreByHost.get(cacheKey);
  if (!sem) {
    sem = { active: 0, waiters: [] };
    digestSemaphoreByHost.set(cacheKey, sem);
  }
  if (sem.active >= DIGEST_CONCURRENCY || sem.waiters.length > 0) {
    await new Promise<void>((resolve) => sem!.waiters.push(resolve));
  } else {
    sem.active += 1;
  }
  try {
    return await fn();
  } finally {
    const next = sem.waiters.shift();
    if (next) next();
    else sem.active -= 1;
  }
}

/** 严格按 `settingsProjection.ts:digestActivity` 的 5 态语义判定尾部扫描是否已闭合。 */
function isTailSatisfiedForDigest(
  meta: SessionMeta,
  reversed: readonly UnifiedMessage[],
  sawUser: boolean,
): boolean {
  const hasPlan = reversed.some((m) => m.kind === 'plan');
  if (!hasPlan) return false;
  const hasUsage =
    Boolean(meta.branchSeedTokens && meta.branchSeedTokens > 0) ||
    reversed.some((m) => isUsageSeedScanCandidate(m, meta.contextWindow));
  if (!hasUsage) return false;

  if (meta.status === 'error') {
    return sawUser || reversed.some((m) => m.kind === 'error');
  }
  if (meta.status === 'awaiting') {
    return (
      sawUser ||
      reversed.some(
        (m) =>
          (m.kind === 'permission' && m.answeredOptionId === undefined) ||
          (m.kind === 'ask_user' && m.answeredOptionId === undefined && !(m.multiSelect && m.answeredOptionIds?.length)),
      )
    );
  }
  if (meta.status === 'running' || meta.status === 'starting') {
    return (
      sawUser ||
      reversed.some(
        (m) =>
          (m.kind === 'tool_call' && m.status !== 'canceled' && m.title.trim().length > 0) ||
          (m.kind === 'text' && m.text.trim().length > 0),
      )
    );
  }
  if (meta.interrupted) {
    // interrupted 分支不遇 user 停（settingsProjection.ts:862-871），须命中实际内容才算满足。
    return reversed.some(
      (m) =>
        (m.kind === 'tool_call' && m.status !== 'canceled' && m.title.trim().length > 0) ||
        (m.kind === 'text' && m.text.trim().length > 0) ||
        (m.kind === 'user' && (m.text.trim().length > 0 || Boolean(m.sessionLinks?.length))),
    );
  }
  // idle / closed（done）：必须命中非空 text 或遇到 user 边界，绝不被尾部的 tool_call 提前截断。
  return sawUser || reversed.some((m) => m.kind === 'text' && m.text.trim().length > 0);
}

async function readMessagesForRemote(
  sessions: RpcDeps['sessions'],
  sessionId: string,
): Promise<{ messages: UnifiedMessage[]; degraded: boolean }> {
  if (typeof sessions.readMessagesColdAsync === 'function') {
    const res = await sessions.readMessagesColdAsync(sessionId);
    return { messages: res.messages, degraded: Boolean(res.degraded) };
  }
  return { messages: sessions.getMessages(sessionId), degraded: false };
}

async function readStampAsyncForRemote(sessions: RpcDeps['sessions'], meta: SessionMeta): Promise<string> {
  if (typeof sessions.readMessagesStampAsync === 'function') {
    return (await sessions.readMessagesStampAsync(meta.id)) ?? `${meta.updatedAt}`;
  }
  return readMessageStampForRemote(sessions, meta.id) ?? `${meta.updatedAt}`;
}

function usageFromTokens(usedTokens: number | null, contextWindow?: number): { used: number; size: number } | null {
  if (usedTokens === null) return null;
  return { used: usedTokens, size: contextWindow && contextWindow > 0 ? contextWindow : 0 };
}

/** session.digests — 手机首页卡片批量摘要（上下文占用/todo 进度/当前行）。
 *  异步非驻留冷读 + 主机级并发=4 信号量 + 单飞去重 + 有界重试 + 预读 usedTokens 复用（封死同步 getMessages 旁路）。 */
export async function sessionDigests(
  host: RpcSessionReadHost,
  params: Record<string, unknown> = {},
  ctx?: RpcCtx,
): Promise<SessionDigest[]> {
  if (params.sessionIds !== undefined && !Array.isArray(params.sessionIds)) {
    throw new RemoteError(-32602, 'invalid_params: sessionIds');
  }
  const sessionIds = Array.isArray(params.sessionIds)
    ? new Set(params.sessionIds.filter((x): x is string => typeof x === 'string' && !!x))
    : undefined;
  const scopeKey = sessionIds ? [...sessionIds].sort().join(',') || '(empty)' : '*';
  const targets = host.deps.sessions
    .list()
    .filter((meta) => isRemoteVisible(meta) && (!sessionIds || sessionIds.has(meta.id)));

  let hostInFlight = digestInFlightByHost.get(host.digestCache);
  if (!hostInFlight) {
    hostInFlight = new Map();
    digestInFlightByHost.set(host.digestCache, hostInFlight);
  }

  const results = new Array<SessionDigest | undefined>(targets.length);
  let anyDegraded = false;
  const processTarget = async (idx: number): Promise<void> => {
    let meta = targets[idx]!;
    let digest: SessionDigest | undefined;
    let usedTokens: number | null = null;
    let settled = false;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latestMeta = host.deps.sessions.list().find((m) => m.id === meta.id);
      if (latestMeta) meta = latestMeta;
      const status = meta.status;
      const interrupted = Boolean(meta.interrupted);
      const stamp = await readStampAsyncForRemote(host.deps.sessions, meta);
      const hit = host.digestCache.get(meta.id);
      if (hit && hit.stamp === stamp && hit.status === status && hit.interrupted === interrupted) {
        const postHitMeta = host.deps.sessions.list().find((m) => m.id === meta.id) ?? meta;
        const postHitStamp = await readStampAsyncForRemote(host.deps.sessions, postHitMeta);
        const finalHitMeta = host.deps.sessions.list().find((m) => m.id === meta.id) ?? postHitMeta;
        const hitConsistent =
          postHitStamp === stamp &&
          finalHitMeta.status === status &&
          Boolean(finalHitMeta.interrupted) === interrupted;
        if (hitConsistent) {
          digest = hit.digest;
          usedTokens = hit.usedTokens;
          settled = true;
          meta = finalHitMeta;
          break;
        }
        if (attempt < 2) {
          meta = finalHitMeta;
          continue;
        }
        anyDegraded = true;
        log.warn(SCOPE, 'session.digests unstable cache hit skipped', { sessionId: meta.id });
        meta = finalHitMeta;
        break;
      }

      const key = `${meta.id}\0${stamp}\0${status}\0${interrupted ? 1 : 0}`;
      let p = hostInFlight!.get(key);
      if (!p) {
        const snapshotMeta = meta;
        p = withDigestConcurrency(host.digestCache, async () => {
          let msgs: UnifiedMessage[] | undefined;
          let degraded = false;
          if (typeof host.deps.sessions.scanColdDigestTailAsync === 'function') {
            const tail = await host.deps.sessions.scanColdDigestTailAsync(snapshotMeta.id, (rev, sawUser) =>
              isTailSatisfiedForDigest(snapshotMeta, rev, sawUser),
            );
            if (tail) msgs = tail.messages;
          }
          if (!msgs) {
            const cold = await readMessagesForRemote(host.deps.sessions, snapshotMeta.id);
            msgs = cold.messages;
            degraded = cold.degraded;
          }
          const usageSeed = usageSeedFromMessages(msgs, snapshotMeta.contextWindow, snapshotMeta.branchSeedTokens);
          const built = toSessionDigest(snapshotMeta, msgs, usageSeed ?? undefined);
          return { stamp, digest: built, usedTokens: usageSeed ? usageSeed.used : null, degraded };
        }).finally(() => {
          if (hostInFlight!.get(key) === p) hostInFlight!.delete(key);
        });
        hostInFlight!.set(key, p);
      }
      const derived = await p;

      const postMeta = host.deps.sessions.list().find((m) => m.id === meta.id) ?? meta;
      const postStamp = await readStampAsyncForRemote(host.deps.sessions, postMeta);
      const consistent =
        postStamp === derived.stamp &&
        postMeta.status === status &&
        Boolean(postMeta.interrupted) === interrupted;
      if ((!consistent || derived.degraded) && attempt < 2) {
        meta = postMeta;
        continue;
      }
      if (derived.degraded || !consistent) {
        anyDegraded = true;
        log.warn(
          SCOPE,
          derived.degraded ? 'session.digests degraded read skipped' : 'session.digests unstable read skipped',
          { sessionId: meta.id },
        );
        meta = postMeta;
        break;
      }
      digest = derived.digest;
      usedTokens = derived.usedTokens;
      settled = true;
      host.digestCache.set(meta.id, {
        stamp: derived.stamp,
        status,
        interrupted,
        digest,
        usedTokens,
      });
      if (host.digestCache.size > 256) {
        const oldest = host.digestCache.keys().next().value;
        if (oldest) host.digestCache.delete(oldest);
      }
      meta = postMeta;
      break;
    }

    if (!settled || !digest) return;
    const preloadedUsage = usageFromTokens(usedTokens, meta.contextWindow);
    const runtime = host.deps.service.buildRuntimeView(meta, { preloadedUsageFallback: preloadedUsage });
    results[idx] = {
      ...digest,
      usage: runtime.usage && runtime.usage.size > 0 ? { used: runtime.usage.used, size: runtime.usage.size } : undefined,
      bg: runtime.bg,
      ...xagentDigestFields(host.deps.xagent, meta.id, runtime.backgroundTasks, runtime.bg),
    };
  };

  await Promise.all(targets.map((_, idx) => processTarget(idx)));
  // 严格因果签章红线：仅在最终同步段且无降级读时签章并立即返回，期间绝不再 await。
  if (!anyDegraded) ctx?.stampSync?.('digests', scopeKey, !sessionIds);
  return results.filter((d): d is SessionDigest => d !== undefined);
}

export function sessionGetMeta(host: RpcSessionReadHost, params: Record<string, unknown>): SafeSessionMeta {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  return toSafeMeta(meta);
}

/** session.locate — 通知点击定位：只回答「该会话在手机上为何不可见」，
 *  不外发标题/正文等任何内容。可见 = { found:true }；不可见带 reason
 * （archived=已归档 / race=赛马角色 / sidechat=分支）；不存在 =
 * { found:false }。requireRemoteSession 对隐藏会话一律按不存在拒绝，
 * 手机端无从区分 —— 这里补一个只泄露存在性与类别的旁路查询，让
 * 「点击前刚被归档」的场景给出准确文案而非笼统的「不可在手机查看」。 */
export function sessionLocate(host: RpcSessionReadHost, params: Record<string, unknown>): { found: boolean; reason?: 'archived' | 'race' | 'sidechat' } {
  const sessionId = params.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError(-32602, 'invalid_params');
  const m = host.deps.sessions.list().find((s) => s.id === sessionId);
  if (!m) return { found: false };
  if (isRemoteVisible(m)) return { found: true };
  return { found: true, reason: m.archived ? 'archived' : m.raceId ? 'race' : 'sidechat' };
}

export async function sessionGetMessages(
  host: RpcSessionReadHost,
  params: Record<string, unknown>,
): Promise<{ total: number; items: RemoteMessage[] }> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  let lastDegraded = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const preStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    const { messages: msgs, degraded } = await readMessagesForRemote(host.deps.sessions, meta.id);
    const postStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    if (degraded || postStamp !== preStamp) {
      lastDegraded = degraded;
      if (attempt < 2) continue;
      break;
    }
    return sliceRemoteMessages(msgs, params, msgLang(host.deps));
  }
  throw new RemoteError(5001, lastDegraded ? 'session_messages_degraded' : 'session_messages_unstable');
}

/** 手机端渐进式首屏专用：一次 RPC 同时返回 total、尾部窗口与活跃流基线（有界重试防跨拍错位）。 */
export async function sessionGetMessagesTail(
  host: RpcSessionReadHost,
  params: Record<string, unknown>,
): Promise<{ total: number; items: RemoteMessage[]; stream?: RemoteStreamSnapshot; thinking?: RemoteStreamSnapshot }> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  let lastDegraded = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const preStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    const { messages: msgs, degraded } = await readMessagesForRemote(host.deps.sessions, meta.id);
    // 在读取 postStamp 之前同步捕获流基线：若期间消息推进则 postStamp !== preStamp 会触发重试。
    const live = host.deps.service?.getActiveStreamSnapshots?.(meta.id, msgs);
    const postStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    if (degraded || postStamp !== preStamp) {
      lastDegraded = degraded;
      if (attempt < 2) continue;
      break;
    }
    const result = tailRemoteMessages(msgs, params, msgLang(host.deps));
    return {
      ...result,
      ...(live?.stream ? { stream: live.stream } : {}),
      ...(live?.thinking ? { thinking: live.thinking } : {}),
    };
  }
  throw new RemoteError(5001, lastDegraded ? 'session_messages_degraded' : 'session_messages_unstable');
}

/** session.getTurnOutline：手机端「回合目录」抽屉读取全会话轻量问答大纲（放行已归档会话，带戳有界重试与损坏传播）。 */
export async function sessionGetTurnOutline(
  host: RpcSessionReadHost,
  params: Record<string, unknown>,
): Promise<RemoteTurnOutlineResult> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const skipSeed = meta.sidechat ? meta.forkSeedCount : 0;
  let lastDegraded = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const preStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    const { messages: msgs, degraded } = await readMessagesForRemote(host.deps.sessions, meta.id);
    const postStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    if (degraded || postStamp !== preStamp) {
      lastDegraded = degraded;
      if (attempt < 2) continue;
      break;
    }
    return buildRemoteTurnOutline(msgs, skipSeed);
  }
  throw new RemoteError(5001, lastDegraded ? 'session_messages_degraded' : 'session_messages_unstable');
}

/** session.messageBody：手机端展开工具卡时按需拉取**全文正文**。
 *  投影对终态超阈值的 detail/command/子代理过程流只带 `*Deferred` 标记（见
 *  settingsProjection 的 REMOTE_BODY_INLINE_MAX）—— 大正文不随帧，展开时取回。
 *  **恒回全文、永不截断**（数据层去截断原则不变），handler 内不做 defer 判断（幂等）。 */
export function sessionMessageBody(host: RpcSessionReadHost, params: Record<string, unknown>): RemoteMessageBody {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  return messageBodyOf(host.deps, meta.id, params.messageId);
}

/** session.workflowTranscript：手机端展开 Workflow 子代理执行过程时按需拉取逐字转录。
 *  读盘与路径校验复用 SessionManager（单一真源），此处只做会话守卫 + 委托。 */
export async function sessionWorkflowTranscript(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<WorkflowAgentTranscript> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const messageId = str(params.messageId, 'messageId', 64);
  const agentId = str(params.agentId, 'agentId', 128);
  return host.deps.sessions.workflowAgentTranscript(meta.id, messageId, agentId);
}

/** session.selectionSnapshot：手机端点击选区/批注魔法贴时按需拉取快照正文（支持 `queue:<id>` 排队项与历史 user 消息）。
 *  快照可能达数万字符，不随消息投影下发（投影只带 RemoteSelectionRef 标记视图）；
 *  命中带截图路径的批注时在字节上限内附带 screenshotDataUrl。 */
export async function sessionSelectionSnapshot(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<RemoteSelectionSnapshotResult> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const messageId = str(params.messageId, 'messageId', 128);
  const selectionId = str(params.selectionId, 'selectionId', 128);
  const selections = messageId.startsWith('queue:')
    ? host.deps.sessions.outboxList?.(meta.id)?.find((q) => q.id === messageId.slice(6))?.selections
    : host.deps.sessions
        .getMessages(meta.id)
        .find((m): m is Extract<UnifiedMessage, { kind: 'user' }> => m.kind === 'user' && m.id === messageId)
        ?.selections;
  const sel = selections?.find((s) => s.id === selectionId);
  if (!sel) throw new RemoteError(4000, 'selection_not_found');
  let screenshotDataUrl: string | undefined;
  if (isAnnotationSelection(sel) && sel.attachmentPath) {
    try {
      if (inlineImageMime(sel.attachmentPath) && (await stat(sel.attachmentPath)).size <= USER_IMAGE_RETURN_MAX_BYTES) {
        screenshotDataUrl = await inlineImageDataUrlAsync(sel.attachmentPath, USER_IMAGE_RETURN_MAX_BYTES);
      }
    } catch {
      // 文件不存在/不可读时静默省略截图，仍返回选区快照
    }
  }
  return { selection: sel, ...(screenshotDataUrl ? { screenshotDataUrl } : {}) };
}

/** session.exportData — 获取会话导出数据（含完整消息序列化结果与建议文件名）。 */
export function sessionExportData(host: RpcSessionReadHost, params: Record<string, unknown>): {
  content: string;
  fileName: string;
  size: number;
  format: 'markdown' | 'json' | 'text';
  defaultHostDir: string;
  messageCount: number;
  totalTurns: number;
} {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const formatRaw = typeof params.format === 'string' ? params.format : 'markdown';
  const format: 'markdown' | 'json' | 'text' =
    formatRaw === 'json' ? 'json' : formatRaw === 'text' ? 'text' : 'markdown';
  const messages =
    format === 'json' && typeof host.deps.sessions.getHydratedMessagesSync === 'function'
      ? host.deps.sessions.getHydratedMessagesSync(meta.id)
      : host.deps.sessions.getMessages(meta.id);
  const includeThinking = params.includeThinking !== false;
  const includeTools = params.includeTools !== false;

  const content = buildSessionExportContent(meta, messages, { format, includeThinking, includeTools });
  const ext = exportFormatExtension(format);
  const titleClean = safeFileName(meta.title) || 'chat';
  const fileName = `${titleClean}.${ext}`;

  let defaultHostDir = '';
  if (meta.cwd) {
    defaultHostDir = meta.cwd;
  } else {
    try {
      defaultHostDir = app.getPath('documents');
    } catch {
      defaultHostDir = '';
    }
  }

  let totalTurns = 0;
  for (const m of messages) {
    if (m.kind === 'user') totalTurns += 1;
  }

  return {
    content,
    fileName,
    size: Buffer.byteLength(content, 'utf8'),
    format,
    defaultHostDir,
    messageCount: messages.length,
    totalTurns,
  };
}

/** session.exportToHost — 保存导出文件至电脑主机指定目录。 */
export async function sessionExportToHost(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<{ ok: true; path: string; bytes: number }> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const targetDir = str(params.targetDir, 'targetDir', 1024).trim();
  if (!targetDir || targetDir.includes('\0') || !isAbsolute(targetDir)) {
    throw new RemoteError(-32602, 'invalid_params: targetDir must be an absolute path');
  }

  const st = await stat(targetDir).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new RemoteError(-32602, 'target directory does not exist or is not a directory');
  }

  const rawFileName = str(params.fileName, 'fileName', 255).trim();
  const cleanFileName = safeFileName(rawFileName.replace(/[/\\]/g, '_'));
  if (!cleanFileName) {
    throw new RemoteError(-32602, 'invalid_params: fileName');
  }

  const fullPath = join(targetDir, cleanFileName);
  const rel = relative(targetDir, fullPath);
  if (rel.startsWith('..') || isAbsolute(rel) || rel.includes('..')) {
    throw new RemoteError(-32602, 'path traversal blocked');
  }

  try {
    assertFsEditAllowed(host.deps.settings.get().fsGuard, fullPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RemoteError(-32602, msg);
  }

  const content = str(params.content, 'content', 50 * 1024 * 1024);
  await writeFile(fullPath, content, 'utf8');
  const bytes = Buffer.byteLength(content, 'utf8');
  log.info(SCOPE, 'session exported to host via remote', { sessionId: meta.id, path: fullPath, bytes });
  return { ok: true, path: fullPath, bytes };
}

/** session.getUserImages — 按 messageIds 批量回传用户消息中的图片 data URL，
 *  供手机端历史消息缩略图/灯箱使用；只返回 2MB 内的白名单图片，不暴露附件路径。
 *  sidechat 分支放行（手机 SideChatOverlay 重开后回读分支历史图）。 */
export async function sessionGetUserImages(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<Record<string, string[]>> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const rawIds = params.messageIds;
  if (!Array.isArray(rawIds)) throw new RemoteError(-32602, 'invalid_params: messageIds');
  if (rawIds.length > 100) throw new RemoteError(-32602, 'invalid_params: too many messageIds');
  const ids = rawIds.filter((x): x is string => typeof x === 'string');
  if (ids.length === 0) return {};
  const wanted = new Set(ids);
  let all: UnifiedMessage[] | undefined;
  let lastDegraded = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const preStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    const { messages, degraded } = await readMessagesForRemote(host.deps.sessions, meta.id);
    const postStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    if (degraded || postStamp !== preStamp) {
      lastDegraded = degraded;
      if (attempt < 2) continue;
      break;
    }
    all = messages;
    break;
  }
  if (!all) {
    throw new RemoteError(5001, lastDegraded ? 'session_messages_degraded' : 'session_messages_unstable');
  }
  const out: Record<string, string[]> = {};
  for (const m of all) {
    if (m.kind !== 'user' || !wanted.has(m.id)) continue;
    const urls: string[] = [];
    for (const p of m.attachments ?? []) {
      if (!inlineImageMime(p)) continue;
      // inlineImageDataUrlAsync 内含异步 stat(isFile + size <= maxBytes) 与 readFile，避免重复 stat。
      const url = await inlineImageDataUrlAsync(p, USER_IMAGE_RETURN_MAX_BYTES);
      if (url) urls.push(url);
    }
    if (urls.length) out[m.id] = urls;
  }
  return out;
}

/** session.markPlanImplemented — 标记某计划消息为已实施（一次性按钮状态持久化）。
 *  委托 SessionManager：await 落盘 + 推送渲染层同步内存标记（防陈旧内存回写覆盖）。 */
export async function sessionMarkPlanImplemented(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<{ ok: boolean }> {
  const meta = requireRemoteSessionOrSidechat(host.deps.sessions, params.sessionId);
  const messageId = typeof params.messageId === 'string' ? params.messageId : undefined;
  if (!messageId) return { ok: false };
  let changed: boolean;
  try {
    changed = await host.deps.sessions.markPlanImplemented(meta.id, messageId);
  } catch (err) {
    if ((err as { code?: string }).code === 'sidechat-guard') throwAsRemoteError(err);
    throw err;
  }
  if (changed) host.deps.service.push('session.invalidate', { sessionId: meta.id });
  return { ok: true };
}

/** `session.getRuntime` 对 `multiProvider === undefined` 的按会话补水合退避，
 *  防止旧 Kimi CLI 无 provider 或探针持续失败时每次读取都重复 spawn。 */
const PROVIDER_HYDRATE_RETRY_MS = 60_000;
const PROVIDER_HYDRATE_CACHE_MAX = 128;
const providerHydrateAttemptAt = new WeakMap<RpcSessionReadHost['deps']['service'], Map<string, number>>();

function canRetryProviderHydrate(service: RpcSessionReadHost['deps']['service'], key: string, now: number): boolean {
  let map = providerHydrateAttemptAt.get(service);
  if (!map) {
    map = new Map();
    providerHydrateAttemptAt.set(service, map);
  }
  const last = map.get(key);
  if (last !== undefined && now - last < PROVIDER_HYDRATE_RETRY_MS) return false;
  if (map.size >= PROVIDER_HYDRATE_CACHE_MAX) {
    for (const [k, ts] of map.entries()) {
      if (now - ts >= PROVIDER_HYDRATE_RETRY_MS) map.delete(k);
    }
    if (map.size >= PROVIDER_HYDRATE_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  map.delete(key);
  map.set(key, now);
  return true;
}

/** getRuntime 必须给手机端「打开会话即可见思考深度选择器」的确定视图：
 *  codex/claude/omp 由 buildRuntimeView 静态兜底；kimi/opencode/dsh 依赖
 *  模型目录，这里在缺省时补一次水合再返回（warmUp 并发水合只做去重），
 *  避免手机端 warmUp 与 getRuntime 竞态拿到空 thinking 后不再重试。
 *  模型展示名同理由此兜底：目录型引擎（codex/omp/opencode/dsh）缺 labels
 *  时补一次水合 —— 手机端不持有目录，缺投影就只能显示原始 slug。 */
async function resolveRuntimePreloadedUsage(
  host: RpcSessionReadHost,
  meta: SessionMeta,
): Promise<{ preloadedUsageFallback?: { used: number; size: number } | null } | undefined> {
  const live = host.deps.sessions.liveUsageSnapshotFor?.(meta.id);
  if (live) return { preloadedUsageFallback: live };
  if (typeof host.deps.sessions.readMessagesColdAsync !== 'function') return undefined;
  const stamp = await readStampAsyncForRemote(host.deps.sessions, meta);
  const hit = host.digestCache.get(meta.id);
  if (hit && hit.stamp === stamp) {
    return { preloadedUsageFallback: usageFromTokens(hit.usedTokens, meta.contextWindow) };
  }
  let msgs: UnifiedMessage[] | undefined;
  if (typeof host.deps.sessions.scanColdDigestTailAsync === 'function') {
    const tail = await host.deps.sessions.scanColdDigestTailAsync(
      meta.id,
      (rev) =>
        Boolean(meta.branchSeedTokens && meta.branchSeedTokens > 0) ||
        rev.some((m) => isUsageSeedScanCandidate(m, meta.contextWindow)),
    );
    if (tail) msgs = tail.messages;
  }
  if (!msgs) {
    const cold = await readMessagesForRemote(host.deps.sessions, meta.id);
    if (cold.degraded) {
      // 降级冷读必须显式返回 null 省略历史 usage，禁止落回 buildRuntimeView -> usageSnapshotFor 同步 getMessages。
      log.warn(SCOPE, 'session.getRuntime degraded cold usage skipped', { sessionId: meta.id });
      return { preloadedUsageFallback: null };
    }
    msgs = cold.messages;
  }
  const seed = usageSeedFromMessages(msgs, meta.contextWindow, meta.branchSeedTokens);
  return { preloadedUsageFallback: seed ?? null };
}

export async function sessionGetRuntime(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<unknown> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  host.deps.service.noteRuntimeObserved?.(meta.id);
  const usageOpts = await resolveRuntimePreloadedUsage(host, meta);
  let view = usageOpts ? host.deps.service.buildRuntimeView(meta, usageOpts) : host.deps.service.buildRuntimeView(meta);
  if (
    !view.swarmSnapshot &&
    subagentTranscriptFileLayoutOf(meta.engine) === 'antigravity-brain' &&
    host.deps.sessions.refreshSwarmSnapshot
  ) {
    await host.deps.sessions.refreshSwarmSnapshot(meta.id);
    view = usageOpts ? host.deps.service.buildRuntimeView(meta, usageOpts) : host.deps.service.buildRuntimeView(meta);
  }
  const manifest = ENGINE_MANIFESTS[meta.engine];
  const needsThinking = !view.thinking && manifest.hydratesThinkingFallback;
  const needsLabels = !view.models.labels && manifest.hydratesRemoteCatalog;
  // 主条件看三态 multiProvider === undefined（权威 false 绝不再补水合；去掉 hydratesRemoteCatalog
  // 限制以覆盖 kimi）；失败/空映射按会话+模型做 60s 退避防反复探测。
  const needsProviders =
    engineHasModelProvider(meta.engine) &&
    view.models.multiProvider === undefined &&
    canRetryProviderHydrate(host.deps.service, `${meta.engine}:${meta.id}:${meta.modelId}`, Date.now());
  const needsSlotFallback =
    antigravityAccountPoolSupported(meta.engine) &&
    typeof host.deps.service.hasCatalogFallback === 'function' &&
    !host.deps.service.hasCatalogFallback(meta.engine, meta.antigravityAccountSlot);
  const needsCodexProviderScope =
    engineSupportsSessionProviderSwitch(meta.engine) &&
    (!view.providerScope ||
      (typeof host.deps.service.hasCatalogFallback === 'function' &&
        !host.deps.service.hasCatalogFallback(meta.engine, resolveRemoteCatalogScope(meta))));
  const configRev =
    Object.keys(engineCatalogFacade).includes('engineConfigsRevision') &&
    typeof engineCatalogFacade.engineConfigsRevision === 'function'
      ? engineCatalogFacade.engineConfigsRevision()
      : 0;
  const needsBaseUrlRefresh =
    (engineHasModelProvider(meta.engine) || engineSupportsSessionProviderSwitch(meta.engine)) &&
    host.deps.service.needsModelBaseUrlRefresh?.(meta.engine, configRev) === true &&
    canRetryProviderHydrate(host.deps.service, `baseUrl:${meta.engine}:${configRev}`, Date.now());
  if (
    needsThinking ||
    needsLabels ||
    needsProviders ||
    needsSlotFallback ||
    needsCodexProviderScope ||
    needsBaseUrlRefresh
  ) {
    await host.hydrateEngineCatalog(meta);
    view = usageOpts ? host.deps.service.buildRuntimeView(meta, usageOpts) : host.deps.service.buildRuntimeView(meta);
  }
  const cursor = host.deps.service.getRuntimeCursor?.(meta.id);
  return cursor ? { ...view, ...cursor } : view;
}
