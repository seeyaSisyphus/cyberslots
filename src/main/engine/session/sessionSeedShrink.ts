import type { EngineEvent, SessionMeta, UnifiedMessage } from '@shared/types';
import { log } from '../../log/logger';
import { throwIfAborted } from '../../util/async';
import { clipSeedToJsonBytes, resolveCompactedHistory, serializeHandoverForEngine } from '../compactionHistory';
import { prepareHandoverDocuments } from '../handoverDocuments';
import {
  estimateSeedTokens,
  handoverSeedByteBudget,
  handoverSinglePromptByteLimit,
  jsonStringPayloadBytes,
} from '../historySeed';
import type { MessageStore } from '../messageStore';
import { isUnfinishedSubagentCard } from '../subagentHandoverProgress';
import type { EngineHandoverReceipt, LiveSession } from './sessionTypes';

export interface SeedShrinkHost {
  readonly sessions: Map<string, LiveSession>;
  readonly messageStore?: Partial<Pick<MessageStore, 'getHydratedSync'>>;
  readonly handoverReceipts: Map<string, EngineHandoverReceipt>;
  readonly usageSeedCache: Map<string, unknown>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  getMessages: (sessionId: string) => UnifiedMessage[];
  replaySeedBudgetForSync: (sessionId: string) => number;
  persistMetas: () => void;
  persistMetasNow?: () => Promise<void>;
  forward: (sessionId: string, event: EngineEvent) => void;
}

export type SeedAbortable = <T>(signal: AbortSignal, promise: Promise<T>) => Promise<T>;

export interface SeedShrinkDetail {
  seedChars: number;
  budget?: number;
  seedBytes?: number;
  maxJsonBytes?: number;
}

/** 回写收窄后的 contextSeed，并同步调整 branchSeedTokens、水位快照与落盘（契约 849 / 850）。 */
export async function applyShrunkSeed(
  host: SeedShrinkHost,
  s: { meta: SessionMeta },
  nextSeed: string,
  reason: 'window' | 'frame-limit',
  detail: SeedShrinkDetail,
): Promise<void> {
  const prevSeed = s.meta.contextSeed ?? '';
  const prevSeedTokens = estimateSeedTokens(prevSeed);
  const prevSeedChars = prevSeed.length;
  s.meta.contextSeed = nextSeed || undefined;
  if (s.meta.branchSeedTokens !== undefined) {
    const prevBranch = s.meta.branchSeedTokens;
    // 兼容升级前按 1:1 字符数落盘的旧 branchSeedTokens：避免把 `prevSeedChars - prevSeedTokens` 误当原生增量；
    // 同时保留 imported-unverified 等无 engineSessionId 但携带原生 E+S 上界的 E 部分（不乐观下调）。
    const basePrevSeed = prevBranch === prevSeedChars ? prevSeedChars : prevSeedTokens;
    const nativePart = Math.max(0, prevBranch - basePrevSeed);
    s.meta.branchSeedTokens = nativePart + estimateSeedTokens(nextSeed);
    host.usageSeedCache.delete(s.meta.id);
    const snap = host.lastUsageSnapshot.get(s.meta.id);
    if (snap && snap.used === prevBranch) {
      const size = s.meta.contextWindow && s.meta.contextWindow > 0 ? s.meta.contextWindow : snap.size;
      host.lastUsageSnapshot.set(s.meta.id, { used: s.meta.branchSeedTokens, size });
      if (size > 0) {
        host.forward(s.meta.id, {
          type: 'usage.update',
          used: s.meta.branchSeedTokens,
          size,
          origin: 'resume-seed',
        });
      }
    }
  }
  log.warn(
    'session',
    reason === 'frame-limit'
      ? 'contextSeed exceeds engine single-frame byte limit — regenerating narrower'
      : 'contextSeed exceeds current window budget — regenerating narrower',
    { sessionId: s.meta.id, ...detail },
  );
  if (reason === 'frame-limit' && host.persistMetasNow) {
    await host.persistMetasNow();
  } else {
    host.persistMetas();
  }
}

/** 按字符预算与可选 UTF-8 JSON 字节上限重新序列化收窄后的历史种子；无消息源时直接对存量种子硬截断。 */
export async function buildShrunkSeed(
  host: SeedShrinkHost,
  s: { meta: SessionMeta },
  signal: AbortSignal,
  abortable: SeedAbortable,
  budgetChars: number,
  maxJsonBytes?: number,
): Promise<string> {
  const shrinkSource =
    typeof host.messageStore?.getHydratedSync === 'function'
      ? host.messageStore.getHydratedSync(s.meta.id, (m) => isUnfinishedSubagentCard(m))
      : host.getMessages(s.meta.id);
  const effectiveSource =
    shrinkSource.length > 0
      ? (await abortable(signal, resolveCompactedHistory(s.meta, shrinkSource, (sid) => host.sessions.get(sid)?.meta))).messages
      : shrinkSource;
  const shrunkHistory = (await abortable(signal, prepareHandoverDocuments(effectiveSource, new Set()))).messages;
  throwIfAborted(signal);
  if (shrunkHistory.length > 0) {
    const shrunk = serializeHandoverForEngine(
      s.meta.engine,
      shrunkHistory,
      budgetChars,
      maxJsonBytes !== undefined ? { maxJsonBytes } : undefined,
    );
    if (shrunk.text) return shrunk.text;
  }
  return maxJsonBytes !== undefined && s.meta.contextSeed
    ? clipSeedToJsonBytes(s.meta.contextSeed, maxJsonBytes)
    : '';
}

/** 区分「逻辑窗口预算」与「引擎物理单帧 UTF-8 字节硬限」：物理超限时即使 contextSeedIsHandover 也允许自愈收窄。 */
export async function shrinkContextSeedIfNeeded(
  host: SeedShrinkHost,
  s: { meta: SessionMeta },
  signal: AbortSignal,
  abortable: SeedAbortable,
): Promise<void> {
  if (!s.meta.contextSeed) return;
  const seedByteBudget = handoverSeedByteBudget(s.meta.engine);
  const currentBytes = seedByteBudget !== undefined ? jsonStringPayloadBytes(s.meta.contextSeed) : 0;
  const overPhysicalFrame = seedByteBudget !== undefined && currentBytes > seedByteBudget;
  if (!overPhysicalFrame) {
    if (host.handoverReceipts.has(s.meta.id) || s.meta.contextSeedIsHandover === true) return;
    const budgetNow = host.replaySeedBudgetForSync(s.meta.id);
    if (s.meta.contextSeed.length <= budgetNow) return;
    const nextSeed = await buildShrunkSeed(host, s, signal, abortable, budgetNow);
    await applyShrunkSeed(host, s, nextSeed, 'window', {
      seedChars: s.meta.contextSeed.length,
      budget: budgetNow,
    });
    return;
  }
  const budgetNow = host.replaySeedBudgetForSync(s.meta.id);
  const prevChars = s.meta.contextSeed.length;
  const nextSeed = await buildShrunkSeed(host, s, signal, abortable, budgetNow, seedByteBudget);
  await applyShrunkSeed(host, s, nextSeed, 'frame-limit', {
    seedChars: prevChars,
    seedBytes: currentBytes,
    maxJsonBytes: seedByteBudget,
  });
}

/** 最终组帧前（已拼接 workspaceFacts / 只读约束 / 附件注记 / 用户提问）复核单帧字节上限，超限时二次收窄种子。 */
export async function clampPromptSeedToFrameLimit(params: {
  host: SeedShrinkHost;
  session: { meta: SessionMeta };
  signal: AbortSignal;
  abortable: SeedAbortable;
  engineText: string;
  seedAttached: boolean;
  attachments: readonly string[] | undefined;
}): Promise<{ engineText: string; seedAttached: boolean }> {
  const { host, session: s, signal, abortable, attachments } = params;
  let { engineText, seedAttached } = params;
  const rawByteLimit = handoverSinglePromptByteLimit(s.meta.engine);
  if (rawByteLimit === undefined || !seedAttached || !s.meta.contextSeed) {
    return { engineText, seedAttached };
  }
  const prevSeed = s.meta.contextSeed;
  const attNoteBytes = (attachments ?? []).reduce(
    (sum, p) => sum + jsonStringPayloadBytes(`\n[附件] ${p}`),
    0,
  );
  const frameEnvelopeBytes = 4096;
  const estimatedFrameBytes = jsonStringPayloadBytes(engineText) + attNoteBytes + frameEnvelopeBytes;
  if (estimatedFrameBytes <= rawByteLimit) {
    return { engineText, seedAttached };
  }
  const prevSeedBytes = jsonStringPayloadBytes(prevSeed);
  const availableSeedBytes = Math.max(0, prevSeedBytes - (estimatedFrameBytes - rawByteLimit) - 256);
  const budgetNow = host.replaySeedBudgetForSync(s.meta.id);
  const nextSeed =
    availableSeedBytes > 0
      ? await buildShrunkSeed(host, s, signal, abortable, budgetNow, availableSeedBytes)
      : '';
  const seedIdx = engineText.indexOf(prevSeed);
  if (seedIdx >= 0) {
    const after = engineText.slice(seedIdx + prevSeed.length);
    const strippedAfter = !nextSeed ? after.replace(/^\n\n/, '') : after;
    engineText = `${engineText.slice(0, seedIdx)}${nextSeed}${strippedAfter}`;
  }
  if (!nextSeed) seedAttached = false;
  await applyShrunkSeed(host, s, nextSeed, 'frame-limit', {
    seedChars: prevSeed.length,
    seedBytes: prevSeedBytes,
    maxJsonBytes: availableSeedBytes,
  });
  return { engineText, seedAttached };
}
