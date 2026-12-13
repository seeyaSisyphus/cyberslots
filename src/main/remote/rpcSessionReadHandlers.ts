/**
 * rpcSessionReadHandlers — 会话摘要、消息读取、导出与运行时视图投影 RPC。
 */
import { isAbsolute, join, relative } from 'node:path';
import { stat, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { app } from 'electron';
import type { SearchHit } from '@shared/ipc';
import type { SessionMeta, UnifiedMessage, WorkflowAgentTranscript } from '@shared/types';
import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { subagentTranscriptFileLayoutOf } from '@shared/engineCapabilities';
import { engineHasModelProvider } from '@shared/engineModelCatalog';
import { ENGINE_MANIFESTS } from '@shared/engines';
import { isAnnotationSelection } from '@shared/selectionChips';
import { xagentDigestFields } from './xagentRpc';
import { isRemoteVisible, type RemoteMessage, type RemoteMessageBody, type RemoteSelectionSnapshotResult, type RemoteStreamSnapshot, type SafeSessionMeta, type SessionDigest, type SessionSummary, type RemoteTurnOutlineResult } from '@shared/remote';
import { buildSessionExportContent, exportFormatExtension, safeFileName } from '../engine/sessionExport';
import { assertFsEditAllowed } from '../fs/guard';
import { buildRemoteTurnOutline, sliceRemoteMessages, tailRemoteMessages } from './sessionMessageReads';
import { log } from '../log/logger';
import { RemoteError } from './deviceRegistry';
import { USER_IMAGE_RETURN_MAX_BYTES } from './attachmentStore';
import { inlineImageDataUrl, inlineImageMime } from '../engine/attachments';
import { toSafeMeta, toSessionDigest, toSessionSummary } from './settingsProjection';
import { readMessageStampForRemote } from './sessionRuntimeMirror';
import { SCOPE, requireRemoteSession, requireRemoteSessionOrSidechatAllowArchived, str, type RpcCtx, type RpcDeps, msgLang, messageBodyOf } from './rpcShared';

/** 运行时目录/思考档位补水合判定已统一收口到 EngineManifest（hydratesRemoteCatalog / hydratesThinkingFallback）。 */

export interface RpcSessionReadHost {
  readonly deps: RpcDeps;
  readonly digestCache: Map<string, { stamp: string; digest: SessionDigest }>;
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

/** session.digests — 手机首页卡片批量摘要（上下文占用/todo 进度/当前行）。
 *  只读投影：消息经 getMessages 尾扫、usage 取 RemoteService runtime 缓存；
 *  mtime 签名命中缓存时零磁盘读取。 */
export function sessionDigests(host: RpcSessionReadHost, params: Record<string, unknown> = {}, ctx?: RpcCtx): SessionDigest[] {
  if (params.sessionIds !== undefined && !Array.isArray(params.sessionIds)) {
    throw new RemoteError(-32602, 'invalid_params: sessionIds');
  }
  const sessionIds = Array.isArray(params.sessionIds)
    ? new Set(params.sessionIds.filter((x): x is string => typeof x === 'string' && !!x))
    : undefined;
  const scopeKey = sessionIds ? [...sessionIds].sort().join(',') || '(empty)' : '*';
  ctx?.stampSync?.('digests', scopeKey, !sessionIds);
  const out: SessionDigest[] = [];
  for (const meta of host.deps.sessions.list()) {
    if (!isRemoteVisible(meta) || (sessionIds && !sessionIds.has(meta.id))) continue;
    const stamp = readMessageStampForRemote(host.deps.sessions, meta.id) ?? `${meta.updatedAt}`;
    const hit = host.digestCache.get(meta.id);
    // runtime 投影（usage / bg）与磁盘缓存解耦，两条路径都要用 → 统一现取一次。
    const runtime = host.deps.service.buildRuntimeView(meta);
    let digest = hit && hit.stamp === stamp ? hit.digest : undefined;
    if (!digest) {
      digest = toSessionDigest(meta, host.deps.sessions.getMessages(meta.id), runtime.usage);
      host.digestCache.set(meta.id, { stamp, digest });
      // 缓存上限兜底（会话删除后残留）：超 256 条按插入序淘汰最旧。
      if (host.digestCache.size > 256) {
        const oldest = host.digestCache.keys().next().value;
        if (oldest) host.digestCache.delete(oldest);
      }
    }
    // usage / bg 统一在 if/else **之后**覆盖（runtime 缓存不走磁盘，代价为零）：
    // 二者都不进消息文件签名，缓存命中路径漏了它们就会滞留在旧值 —— bg 尤其
    // 致命（「后台任务启动之后才连上手机的会话」将永远看不到徽标）。
    digest = {
      ...digest,
      usage: runtime.usage && runtime.usage.size > 0 ? { used: runtime.usage.used, size: runtime.usage.size } : undefined,
      bg: runtime.bg,
      ...xagentDigestFields(host.deps.xagent, meta.id, runtime.backgroundTasks, runtime.bg),
    };
    out.push(digest);
  }
  return out;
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

export function sessionGetMessages(host: RpcSessionReadHost, params: Record<string, unknown>): { total: number; items: RemoteMessage[] } {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  return sliceRemoteMessages(host.deps.sessions.getMessages(meta.id), params, msgLang(host.deps));
}

/** 手机端渐进式首屏专用：一次 RPC 同时返回 total、尾部窗口与活跃流基线（中途进入/回前台无缝续流）。 */
export function sessionGetMessagesTail(
  host: RpcSessionReadHost,
  params: Record<string, unknown>,
): { total: number; items: RemoteMessage[]; stream?: RemoteStreamSnapshot; thinking?: RemoteStreamSnapshot } {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const result = tailRemoteMessages(host.deps.sessions.getMessages(meta.id), params, msgLang(host.deps));
  const live = host.deps.service?.getActiveStreamSnapshots?.(meta.id);
  return {
    ...result,
    ...(live?.stream ? { stream: live.stream } : {}),
    ...(live?.thinking ? { thinking: live.thinking } : {}),
  };
}

/** session.getTurnOutline：手机端「回合目录」抽屉读取全会话轻量问答大纲（放行已归档会话）。 */
export function sessionGetTurnOutline(host: RpcSessionReadHost, params: Record<string, unknown>): RemoteTurnOutlineResult {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  // 仅 sidechat 临时分支隐藏 forkSeedCount 之前的父会话历史；普通 fork / worktree 派生 / 切引擎
  // 在主消息流里完整渲染继承历史，回合目录必须与消息流一致保留全量轮次。
  const skipSeed = meta.sidechat ? meta.forkSeedCount : 0;
  return buildRemoteTurnOutline(host.deps.sessions.getMessages(meta.id), skipSeed);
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
export function sessionSelectionSnapshot(host: RpcSessionReadHost, params: Record<string, unknown>): RemoteSelectionSnapshotResult {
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
      if (inlineImageMime(sel.attachmentPath) && statSync(sel.attachmentPath).size <= USER_IMAGE_RETURN_MAX_BYTES) {
        screenshotDataUrl = inlineImageDataUrl(sel.attachmentPath);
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
export function sessionGetUserImages(host: RpcSessionReadHost, params: Record<string, unknown>): Record<string, string[]> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const rawIds = params.messageIds;
  if (!Array.isArray(rawIds)) throw new RemoteError(-32602, 'invalid_params: messageIds');
  const ids = rawIds.filter((x): x is string => typeof x === 'string');
  if (ids.length > 100) throw new RemoteError(-32602, 'invalid_params: too many messageIds');
  if (ids.length === 0) return {};
  const wanted = new Set(ids);
  const all = host.deps.sessions.getMessages(meta.id);
  const out: Record<string, string[]> = {};
  for (const m of all) {
    if (m.kind !== 'user' || !wanted.has(m.id)) continue;
    const urls: string[] = [];
    for (const p of m.attachments ?? []) {
      if (!inlineImageMime(p)) continue;
      try {
        if (statSync(p).size > USER_IMAGE_RETURN_MAX_BYTES) continue;
        const url = inlineImageDataUrl(p);
        if (url) urls.push(url);
      } catch {
        // 文件被移动/删除时跳过该图，保留其它图。
      }
    }
    if (urls.length) out[m.id] = urls;
  }
  return out;
}

/** session.markPlanImplemented — 标记某计划消息为已实施（一次性按钮状态持久化）。
 *  委托 SessionManager：await 落盘 + 推送渲染层同步内存标记（防陈旧内存回写覆盖）。 */
export async function sessionMarkPlanImplemented(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<{ ok: boolean }> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const messageId = typeof params.messageId === 'string' ? params.messageId : undefined;
  if (!messageId) return { ok: false };
  const changed = await host.deps.sessions.markPlanImplemented(meta.id, messageId);
  if (changed) host.deps.service.push('session.invalidate', { sessionId: meta.id });
  return { ok: true };
}

/** getRuntime 必须给手机端「打开会话即可见思考深度选择器」的确定视图：
 *  codex/claude/omp 由 buildRuntimeView 静态兜底；kimi/opencode/dsh 依赖
 *  模型目录，这里在缺省时补一次水合再返回（warmUp 并发水合只做去重），
 *  避免手机端 warmUp 与 getRuntime 竞态拿到空 thinking 后不再重试。
 *  模型展示名同理由此兜底：目录型引擎（codex/omp/opencode/dsh）缺 labels
 *  时补一次水合 —— 手机端不持有目录，缺投影就只能显示原始 slug。 */
export async function sessionGetRuntime(host: RpcSessionReadHost, params: Record<string, unknown>): Promise<unknown> {
  const meta = requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  host.deps.service.noteRuntimeObserved?.(meta.id);
  let view = host.deps.service.buildRuntimeView(meta);
  if (
    !view.swarmSnapshot &&
    subagentTranscriptFileLayoutOf(meta.engine) === 'antigravity-brain' &&
    host.deps.sessions.refreshSwarmSnapshot
  ) {
    await host.deps.sessions.refreshSwarmSnapshot(meta.id);
    view = host.deps.service.buildRuntimeView(meta);
  }
  const manifest = ENGINE_MANIFESTS[meta.engine];
  const needsThinking = !view.thinking && manifest.hydratesThinkingFallback;
  const needsLabels = !view.models.labels && manifest.hydratesRemoteCatalog;
  const needsProviders =
    !view.models.providers && manifest.hydratesRemoteCatalog && engineHasModelProvider(meta.engine);
  const needsSlotFallback =
    antigravityAccountPoolSupported(meta.engine) &&
    typeof host.deps.service.hasCatalogFallback === 'function' &&
    !host.deps.service.hasCatalogFallback(meta.engine, meta.antigravityAccountSlot);
  if (needsThinking || needsLabels || needsProviders || needsSlotFallback) {
    await host.hydrateEngineCatalog(meta);
    view = host.deps.service.buildRuntimeView(meta);
  }
  const cursor = host.deps.service.getRuntimeCursor?.(meta.id);
  return cursor ? { ...view, ...cursor } : view;
}
