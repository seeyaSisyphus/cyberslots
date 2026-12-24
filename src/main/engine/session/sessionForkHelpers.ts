import { randomUUID } from 'node:crypto';
import { formatAntigravityAccountLabel } from '@shared/antigravity';
import type { SessionMeta, SessionWorktree, UnifiedMessage } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import {
  fitHandoverHistoryForWindow,
  prepareFileLevelFork,
  resolveCompactedHistory,
  serializeHandoverForEngine,
  supportsTrimmedFileFork,
  type FileLevelForkResult,
} from '../compactionHistory';
import { removeOmpForkFile } from '../compactionReaders';
import { prepareHandoverDocuments } from '../handoverDocuments';
import { handoverSeedByteBudget, jsonStringPayloadBytes, type SeedStats } from '../historySeed';

export interface ForkFileLevelContext {
  seedOnly: boolean;
  sourceCompacting: boolean;
  slotChanged: boolean;
  runtimeEnsureFailed: boolean;
  /** 允许在 `seedOnly` 下尝试裁剪至闭合回合的文件级副本（worktree 等场景按策略显式收口，缺省 true）。 */
  allowTrimmedFork?: boolean;
}

/** 统一解析 fork 的文件级分叉路径：omp 非压缩/无未消费种子时允许在副本上回退到最后闭合回合边界。 */
export function resolveForkFileLevel(
  srcMeta: SessionMeta,
  cwd: string,
  parentUsage: { used: number; size: number } | undefined,
  ctx: ForkFileLevelContext,
  fileForkFn: typeof prepareFileLevelFork = prepareFileLevelFork,
): FileLevelForkResult | undefined {
  if (!ctx.seedOnly) return fileForkFn(srcMeta, cwd, parentUsage);
  const canTrimmedOmpFileFork =
    ctx.allowTrimmedFork !== false &&
    supportsTrimmedFileFork(srcMeta.engine) &&
    !ctx.sourceCompacting &&
    !ctx.slotChanged &&
    !ctx.runtimeEnsureFailed &&
    !srcMeta.contextSeed;
  if (!canTrimmedOmpFileFork) return undefined;
  return fileForkFn(srcMeta, cwd, parentUsage, { trimToClosedTurn: true });
}

/** fork 持久化失败时的统一回滚（内存会话、分叉出的 omp `.jsonl` 副本、新 worktree 与元数据落盘）。 */
export async function rollbackFailedFork(params: {
  id: string;
  createdOmpForkFile: string | undefined;
  forkedWorktree: SessionWorktree | undefined;
  deleteSession: (id: string) => void;
  cleanupWorktree: (wt: SessionWorktree) => Promise<void>;
  persistMetas: () => void;
  persistMetasNow?: () => Promise<void>;
}): Promise<void> {
  params.deleteSession(params.id);
  if (params.createdOmpForkFile) {
    const res = await removeOmpForkFile(params.createdOmpForkFile);
    if (res.status === 'failed') {
      log.warn(
        'session',
        'rollback failed to remove forked omp transcript',
        { sessionId: params.id },
        res.error instanceof Error ? res.error : undefined,
      );
    }
  }
  if (params.forkedWorktree) {
    await params.cleanupWorktree(params.forkedWorktree).catch((cleanupErr) => {
      log.warn(
        'worktree',
        'rollback cleanup failed on fork',
        { sessionId: params.id },
        cleanupErr instanceof Error ? cleanupErr : undefined,
      );
    });
  }
  if (params.persistMetasNow) await params.persistMetasNow().catch(() => undefined);
  else params.persistMetas();
}

/** 持久化 fork 产出的会话与消息快照；任一步失败时统一回滚全部副作用并原样重抛错误。 */
export async function commitForkOrRollback(params: {
  id: string;
  parentId: string;
  meta: SessionMeta;
  history: UnifiedMessage[];
  sidechat: boolean;
  createdOmpForkFile: string | undefined;
  forkedWorktree: SessionWorktree | undefined;
  applySidechatDefaults: (meta: SessionMeta) => Promise<SessionMeta>;
  persistMetas: () => void;
  persistMetasOrThrow?: () => Promise<void>;
  persistMetasNow?: () => Promise<void>;
  saveMessages: (
    id: string,
    history: UnifiedMessage[],
    opts: { copyTranscriptsFrom: string },
  ) => Promise<void>;
  deleteSession: (id: string) => void;
  cleanupWorktree: (wt: SessionWorktree) => Promise<void>;
}): Promise<SessionMeta> {
  try {
    const result = params.sidechat ? await params.applySidechatDefaults(params.meta) : params.meta;
    if (params.persistMetasOrThrow) await params.persistMetasOrThrow();
    else params.persistMetas();
    await params.saveMessages(params.id, params.history, { copyTranscriptsFrom: params.parentId });
    return result;
  } catch (err) {
    await rollbackFailedFork({
      id: params.id,
      createdOmpForkFile: params.createdOmpForkFile,
      forkedWorktree: params.forkedWorktree,
      deleteSession: params.deleteSession,
      cleanupWorktree: params.cleanupWorktree,
      persistMetas: params.persistMetas,
      persistMetasNow: params.persistMetasNow,
    });
    throw err;
  }
}

/** 在需要文本种子分叉时统一执行压缩切片、未终态子代理补全、文档抽取与窗口/字节预算裁剪。 */
export async function buildForkTextSeed(params: {
  srcMeta: SessionMeta;
  history: UnifiedMessage[];
  lookupMeta: (sid: string) => SessionMeta | undefined;
  resolveWindow: () => Promise<number | undefined>;
  hydrateSubagents: (messages: UnifiedMessage[]) => UnifiedMessage[];
}): Promise<{ forkWindow: number | undefined; forkSeed: SeedStats }> {
  const effectiveHistory = (await resolveCompactedHistory(params.srcMeta, params.history, params.lookupMeta)).messages;
  const forkWindow = await params.resolveWindow();
  const forkSeedSource = params.hydrateSubagents(effectiveHistory);
  const forkSeedHistory = (await prepareHandoverDocuments(forkSeedSource, new Set())).messages;
  const forkSeed = fitHandoverHistoryForWindow(forkSeedHistory, forkWindow, params.srcMeta.engine).stats;
  return { forkWindow, forkSeed };
}

/** 构建 Antigravity 分支账号不支持原模型而自动回退时的系统公告。 */
export function buildBranchFallbackNote(
  slot: number,
  slotEmail: string | undefined,
  fallback: { fromModelId: string; toModelId: string },
): UnifiedMessage {
  const slotLabel = formatAntigravityAccountLabel(slot, slotEmail);
  return {
    kind: 'system',
    id: randomUUID(),
    turnId: -1,
    text: L(
      `⚠ Antigravity ${slotLabel} 不支持原模型 ${fallback.fromModelId}，分支已自动切换为 ${fallback.toModelId}。`,
      `⚠ Antigravity ${slotLabel} does not support model ${fallback.fromModelId}; this branch switched to ${fallback.toModelId}.`,
    ),
    createdAt: Date.now(),
  };
}

/** 构建 worktree 分叉警告的系统公告。 */
export function buildForkWarningsNote(warnings: readonly string[]): UnifiedMessage {
  return {
    kind: 'system',
    id: randomUUID(),
    turnId: -1,
    text: warnings.map((w) => `⚠ ${w}`).join('\n'),
    createdAt: Date.now(),
  };
}

/** 扣除尾部附注字符与 UTF-8 JSON 字节预留后序列化交接历史；附注本身已占满预算时返回 undefined。 */
export function serializeSeedWithSuffixReserve(
  engine: SessionMeta['engine'],
  messages: UnifiedMessage[],
  budgetChars: number,
  extraSuffix: string | undefined,
): SeedStats | undefined {
  const extraReserve = extraSuffix ? extraSuffix.length + 2 : 0;
  if (extraReserve >= budgetChars) return undefined;
  const byteBudget = handoverSeedByteBudget(engine);
  const extraJsonBytes = extraSuffix
    ? jsonStringPayloadBytes(extraSuffix) + jsonStringPayloadBytes('\n\n')
    : 0;
  if (byteBudget !== undefined && extraJsonBytes >= byteBudget) return undefined;
  return serializeHandoverForEngine(
    engine,
    messages,
    budgetChars - extraReserve,
    byteBudget !== undefined ? { maxJsonBytes: byteBudget - extraJsonBytes } : undefined,
  );
}
