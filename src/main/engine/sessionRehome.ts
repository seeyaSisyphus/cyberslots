/**
 * sessionRehome — 会话跨工作目录迁移（合流回源 / 迁入隔离区 / 切换主目录）、
 * 协议级原生延迟注入与引擎会话降级披露的叶子模块（契约 310 / 契约 448）。
 *
 * 两条语义彻底分流：
 *  1. 计划内换目录（cwd rehome）：优先经 NativeCodec 在新目录合成/导入原生会话；
 *     无可用 codec 时退回 keep-prose 文本种子，主行中性披露、统计明细收进 `detail`（ⓘ），
 *     合流回源场景直接原位合并进「✅ 隔离区改动已合并回源仓库」同一条系统消息。
 *  2. 同目录意外丢会话（unexpected downgrade）：保留 `⚠ 未能恢复自己的会话记录` 警示前缀，
 *     但主行收敛为单行摘要，统计真账收进 `detail`（ⓘ）。
 */

import { randomUUID } from 'node:crypto';

import { formatEngineSwitchDetail, fullHandoverBlocked } from '@shared/engineSwitch';
import { engineSupportsOverflowCompact, isCustomAcpEngine } from '@shared/engines';
import { projectHistoryForHandover } from '@shared/raceHandoverProjection';
import type { WorktreeMergeFinalizeEntry } from '@shared/ipc';
import type { AppSettings, EngineEvent, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';

import { L, mainLang } from '../i18n';
import { log } from '../log/logger';
import { codecFor, NativeInjectFailure, type NativeCodec, type NativeCodecContext, type NativeCodecStats } from './codec';
import { compatAudit } from './compatAudit';
import { estimateNativeTranscriptTokens, resolveCompactedHistory, serializeHandoverForEngine } from './compactionHistory';
import { isDocumentNativeForced } from './documentPolicy';
import { prepareHandoverDocuments } from './handoverDocuments';
import {
  HISTORY_SEED_CLOSER_EN,
  HISTORY_SEED_CLOSER_ZH,
  SEED_RESERVE_RATIO,
  isSeedDowngradeSystemNotice,
  type SeedStats,
} from './historySeed';
import type { MessageStore } from './messageStore';
import { CWD_BOUND_SESSION_ENGINES, cwdBoundResumeBlocked } from './sessionCwdBinding';
import { joinSeed } from './workspaceFacts';

export type RehomeHandoverOutcome =
  | {
      kind: 'native';
      turns: number;
      capImages: boolean;
      stats: Pick<NativeCodecStats, 'toolCalls' | 'images' | 'imagesSkipped'>;
    }
  | { kind: 'pending-inject' }
  | { kind: 'text-seed'; stats: SeedStats; unverifiedNative?: boolean };

export interface RehomeAnchor {
  /** 合流公告消息 id；缺省 = 独立目录迁移（无公告需要回填）。 */
  noteId?: string;
}

/** 消息列表里是否存在值得跨目录交接/披露的真实对话内容（纯 system/turn_end 除外）。 */
export function isModelIdHidden(modelId: string | undefined, hiddenSlugs?: ReadonlySet<string>): boolean {
  if (!modelId || !hiddenSlugs?.size) return false;
  if (hiddenSlugs.has(modelId)) return true;
  if (modelId.includes('/') || modelId.includes(':')) return false;
  for (const h of hiddenSlugs) {
    if (h.endsWith(`/${modelId}`) || h.endsWith(`:${modelId}`)) return true;
  }
  return false;
}

export function hasConversationalHistory(messages: readonly UnifiedMessage[]): boolean {
  return messages.some(
    (m) =>
      m.kind === 'user' ||
      m.kind === 'text' ||
      m.kind === 'tool_call' ||
      m.kind === 'plan' ||
      m.kind === 'permission' ||
      m.kind === 'ask_user',
  );
}

/** 文本重播种子是否发生了预算裁剪（丢早期工具输出原文 / 整轮省略 / 尾部截断）。 */
export function isSeedTrimmed(stats: Pick<SeedStats, 'droppedTurns' | 'droppedToolOutputs' | 'truncated'>): boolean {
  return stats.droppedTurns > 0 || stats.droppedToolOutputs > 0 || stats.truncated;
}

/** 剥掉已存在于 contextSeed 头部的上一份历史重播种子，仅保留尾部的工作区/目录变更注记。 */
export function stripPriorHistorySeed(seed: string | undefined): string | undefined {
  if (!seed || !seed.includes('<history>')) return seed;
  const idxZh = seed.lastIndexOf(HISTORY_SEED_CLOSER_ZH);
  const idxEn = seed.lastIndexOf(HISTORY_SEED_CLOSER_EN);
  if (idxZh < 0 && idxEn < 0) {
    const closeTag = seed.lastIndexOf('</history>');
    if (closeTag < 0) return undefined;
    const afterTag = seed.slice(closeTag + '</history>'.length).trim();
    return afterTag.length > 0 ? afterTag : undefined;
  }
  const end = idxEn > idxZh ? idxEn + HISTORY_SEED_CLOSER_EN.length : idxZh + HISTORY_SEED_CLOSER_ZH.length;
  const rest = seed.slice(end).trim();
  return rest.length > 0 ? rest : undefined;
}

/** 原生交接统计子句（切引擎分割线与跨目录原生迁移共用单一真源，能力位驱动图片子句）。 */
export function formatNativeStatsSummary(
  capImages: boolean,
  stats: Pick<NativeCodecStats, 'toolCalls' | 'images' | 'imagesSkipped'>,
): { zh: string; en: string } {
  const notInlinedZh = !capImages && stats.imagesSkipped ? `、${stats.imagesSkipped} 张图片未内联（退化为路径）` : '';
  const notInlinedEn = !capImages && stats.imagesSkipped ? `, ${stats.imagesSkipped} images not inlined (fell back to paths)` : '';
  return {
    zh: capImages
      ? `${stats.toolCalls} 次工具调用、${stats.images} 张图片${stats.imagesSkipped ? `、${stats.imagesSkipped} 张未内联` : ''}`
      : `${stats.toolCalls} 次工具调用${notInlinedZh}`,
    en: capImages
      ? `${stats.toolCalls} tool calls, ${stats.images} images${stats.imagesSkipped ? `, ${stats.imagesSkipped} not inlined` : ''}`
      : `${stats.toolCalls} tool calls${notInlinedEn}`,
  };
}

/** 合流回源系统公告主文本（cleanup=true 时，含保留检出与自动 stash 披露）。 */
export function buildWorktreeMergeSummaryText(params: {
  rows: readonly WorktreeMergeFinalizeEntry[];
  kept: readonly string[];
  stashNote: string;
}): string {
  const summary = params.rows.map((r) => `${r.branch} → ${r.baseTip?.slice(0, 8)}`).join(', ');
  const body =
    params.kept.length > 0
      ? L(
          `✅ 隔离区改动已合并回源仓库（${summary}）。\n⚠ 检出仍有未提交改动，已保留未删：${params.kept.join('、')}`,
          `✅ Merged back to the source repo (${summary}).\n⚠ Checkout(s) had uncommitted changes and were preserved: ${params.kept.join(', ')}`,
        )
      : L(
          `✅ 隔离区改动已合并回源仓库（${summary}），隔离检出与任务分支已清理。`,
          `✅ Merged back to the source repo (${summary}); isolated checkout and task branch cleaned up.`,
        );
  return body + params.stashNote;
}

function appendHeadlineTag(baseText: string, tag: string): string {
  if (!tag) return baseText;
  const nl = baseText.indexOf('\n');
  const head = nl >= 0 ? baseText.slice(0, nl) : baseText;
  const tail = nl >= 0 ? baseText.slice(nl) : '';
  const punct = head.endsWith('。') ? '。' : head.endsWith('.') ? '.' : '';
  const stem = punct ? head.slice(0, -1) : head;
  return `${stem}${tag}${punct}${tail}`;
}

function formatRehomeSeedDetail(engine: EngineId, stats: SeedStats, returnedToSource: boolean): string {
  const label = ENGINE_LABELS[engine] ?? engine;
  const kept = Math.max(0, stats.turns - stats.droppedTurns);
  const trimmed = isSeedTrimmed(stats);
  const subZh = stats.keptSubagentOutputs > 0 ? `、${stats.keptSubagentOutputs} 条子代理结论` : '';
  const subEn = stats.keptSubagentOutputs > 0 ? `, ${stats.keptSubagentOutputs} subagent conclusions` : '';
  const diffZh =
    stats.compactedDiffOutputs > 0 ? `（含 ${stats.compactedDiffOutputs} 条由快照合成的紧凑 diff）` : '';
  const diffEn =
    stats.compactedDiffOutputs > 0 ? ` (${stats.compactedDiffOutputs} compact diffs synthesized from snapshots)` : '';
  const leadZh = returnedToSource ? '工作目录已切回源仓库' : '工作目录已切换';
  const leadEn = returnedToSource ? 'Working directory returned to the source repository' : 'Working directory changed';

  if (!trimmed) {
    return L(
      `${leadZh}，已在新目录建立 ${label} 会话并完整同步本地历史：\n` +
        `• 全部 ${kept}/${stats.turns} 轮提问与回答原文${subZh}、${stats.keptToolOutputs} 条工具输出${diffZh}均已带入。`,
      `${leadEn}; started a ${label} session in the new directory with full local history:\n` +
        `• All ${kept}/${stats.turns} turns of Q&A${subEn} and ${stats.keptToolOutputs} tool outputs${stats.compactedDiffOutputs > 0 ? `${diffEn} carried` : ' carried in full'}.`,
    );
  }

  return L(
    `${leadZh}，已在新目录建立 ${label} 会话并按窗口同步本地历史：\n` +
      `• 保留 ${kept}/${stats.turns} 轮问答原文${subZh}、最近 ${stats.keptToolOutputs} 条工具输出${diffZh}` +
      (stats.droppedToolOutputs > 0 ? `；较早 ${stats.droppedToolOutputs} 条工具输出仅保留标题行` : '') +
      (stats.droppedTurns > 0 ? `；最早 ${stats.droppedTurns} 轮仅保留提问清单` : '') +
      (stats.truncated ? '；另有尾部截断' : '') +
      `。\n• 磁盘上的文件是当前真实状态、不受影响；需要早期文件细节时可让模型重新读取。`,
    `${leadEn}; started a ${label} session in the new directory with window-fitted local history:\n` +
      `• Kept ${kept}/${stats.turns} turns of Q&A${subEn} and the latest ${stats.keptToolOutputs} tool outputs${stats.compactedDiffOutputs > 0 ? diffEn : ' verbatim'}` +
      (stats.droppedToolOutputs > 0 ? `; earlier ${stats.droppedToolOutputs} tool outputs kept as headlines` : '') +
      (stats.droppedTurns > 0 ? `; earliest ${stats.droppedTurns} turns reduced to their question list` : '') +
      (stats.truncated ? '; plus a tail truncation' : '') +
      `.\n• Files on disk are unaffected and current; ask the model to re-read files if early details are needed.`,
  );
}

/** 把跨目录接续结果合并进「✅ 隔离区改动已合并回源仓库」公告（单行 + ⓘ detail）。 */
export function applyRehomeToMergeNote(
  baseMergeText: string,
  engine: EngineId,
  outcome: RehomeHandoverOutcome,
): { text: string; detail: string } {
  const label = ENGINE_LABELS[engine] ?? engine;
  if (outcome.kind === 'native') {
    const summary = formatNativeStatsSummary(outcome.capImages, outcome.stats);
    return {
      text: baseMergeText,
      detail: L(
        `工作目录已切回源仓库，${label} 会话已在新目录原生接续：\n` +
          `• 完整迁移 ${outcome.turns} 轮（${summary.zh}），由引擎原生解析。`,
        `Working directory returned to the source repository; ${label} session continued natively in the new directory:\n` +
          `• Migrated ${outcome.turns} turns in full (${summary.en}), parsed natively by the engine.`,
      ),
    };
  }
  if (outcome.kind === 'pending-inject') {
    return {
      text: baseMergeText,
      detail: L(
        `工作目录已切回源仓库，待 ${label} 会话唤醒后原位导入历史上下文。`,
        `Working directory returned to the source repository; history will be imported natively once the ${label} session wakes up.`,
      ),
    };
  }
  const trimmed = isSeedTrimmed(outcome.stats);
  const tag = !trimmed
    ? L(' · 上下文已完整同步', ' · Context synced in full')
    : outcome.stats.droppedTurns > 0
      ? L(' · 早期上下文已精简', ' · Early context trimmed')
      : outcome.stats.droppedToolOutputs > 0
        ? L(' · 早期工具输出已精简', ' · Early tool outputs trimmed')
        : L(' · 上下文尾部已截断', ' · Context tail truncated');
  return {
    text: appendHeadlineTag(baseMergeText, tag),
    detail:
      formatRehomeSeedDetail(engine, outcome.stats, true) +
      (outcome.unverifiedNative
        ? L(
            '\n• 原生导入未能核实，目标引擎可能已收到部分历史；若上下文重复，请让模型忽略重播部分。',
            '\n• Native import could not be verified; the engine may already hold some history. If context is duplicated, ask the model to ignore the replayed copy.',
          )
        : ''),
  };
}

/** 非合流场景（迁入隔离区 / 切换主目录 / 旧版失配唤醒）的计划内目录迁移提示：
 *  原生迁移与待注入保持静默（与 claude/codex 一致）；文本种子单行中性披露 + ⓘ 明细。 */
export function buildStandaloneRehomeNote(
  engine: EngineId,
  outcome: RehomeHandoverOutcome,
): { text: string; detail: string } | undefined {
  if (outcome.kind !== 'text-seed') return undefined;
  const label = ENGINE_LABELS[engine] ?? engine;
  const kept = Math.max(0, outcome.stats.turns - outcome.stats.droppedTurns);
  const trimmed = isSeedTrimmed(outcome.stats);
  const text = !trimmed
    ? L(
        `ℹ 工作目录已切换，${label} 已在新目录同步全部 ${kept} 轮上下文`,
        `ℹ Working directory changed; ${label} synced all ${kept} turns in the new directory`,
      )
    : L(
        `ℹ 工作目录已切换，${label} 已按窗口同步上下文（${
          outcome.stats.droppedTurns > 0 ? '早期上下文已精简' : outcome.stats.droppedToolOutputs > 0 ? '早期工具输出已精简' : '上下文尾部已截断'
        }）`,
        `ℹ Working directory changed; ${label} synced window-fitted context (${
          outcome.stats.droppedTurns > 0 ? 'early context trimmed' : outcome.stats.droppedToolOutputs > 0 ? 'early tool outputs trimmed' : 'context tail truncated'
        })`,
      );
  return {
    text,
    detail: formatRehomeSeedDetail(engine, outcome.stats, false),
  };
}

/** 同目录意外丢会话（引擎记录缺失/崩溃降级）的单行警示 + ⓘ 明细。 */
export function buildUnexpectedSeedDowngradeNote(
  engine: EngineId,
  stats: SeedStats | undefined,
  budget: number | undefined,
): { text: string; detail: string } | undefined {
  if (!stats) return undefined;
  const kept = Math.max(0, stats.turns - stats.droppedTurns);
  const label = ENGINE_LABELS[engine] ?? engine;
  const trimmed = isSeedTrimmed(stats);
  const trimTagZh = !trimmed
    ? ''
    : stats.droppedTurns > 0
      ? ' · 早期上下文已精简'
      : stats.droppedToolOutputs > 0
        ? ' · 早期工具输出已精简'
        : ' · 上下文尾部已截断';
  const trimTagEn = !trimmed
    ? ''
    : stats.droppedTurns > 0
      ? ' · early context trimmed'
      : stats.droppedToolOutputs > 0
        ? ' · early tool outputs trimmed'
        : ' · context tail truncated';

  const text = L(
    `⚠ ${label} 未能恢复自己的会话记录，已按新会话继续（${kept}/${stats.turns} 轮历史已重播${trimTagZh}）`,
    `⚠ ${label} could not restore its own session; continuing in a fresh one (${kept}/${stats.turns} turns replayed${trimTagEn})`,
  );
  const replayDiffZh =
    stats.compactedDiffOutputs > 0 ? `（含 ${stats.compactedDiffOutputs} 条紧凑 diff）` : '原文';
  const replayDiffEn =
    stats.compactedDiffOutputs > 0 ? ` (${stats.compactedDiffOutputs} compact diffs)` : '';
  const detail = L(
    `本地历史已重播为新会话上下文：\n` +
      `• ${kept}/${stats.turns} 轮完整带上（提问与回答原文、${stats.keptSubagentOutputs} 条子代理结论、最近 ${stats.keptToolOutputs} 条工具输出${replayDiffZh}）` +
      (stats.droppedToolOutputs > 0 ? `；较早的 ${stats.droppedToolOutputs} 条工具输出只留标题行` : '') +
      (stats.droppedTurns > 0 ? `；最早 ${stats.droppedTurns} 轮只保留提问清单` : '') +
      (stats.truncated ? '；另有尾部截断' : '') +
      `（预算 ${budget ?? 0} 字符）。\n` +
      `• 磁盘上的文件是当前真实状态、不受影响；若回答缺少早期工具输出原文，可在本机查看或让它重新读取文件。`,
    `Local history was replayed as context in a fresh session:\n` +
      `• ${kept}/${stats.turns} turns carried in full (questions and answers verbatim, ${stats.keptSubagentOutputs} subagent conclusions, latest ${stats.keptToolOutputs} tool outputs${replayDiffEn})` +
      (stats.droppedToolOutputs > 0 ? `; earlier ${stats.droppedToolOutputs} tool outputs kept only as headlines` : '') +
      (stats.droppedTurns > 0 ? `; earliest ${stats.droppedTurns} turns reduced to their question list` : '') +
      (stats.truncated ? '; plus a tail truncation' : '') +
      ` (budget ${budget ?? 0} chars).\n` +
      `• Files on disk are unaffected and current; if early tool output text is missing, re-open or ask the model to re-read files.`,
  );
  return { text, detail };
}

/** 合流预检：仅在「cwd 绑死 + 无可用 NativeCodec + 历史超重播预算必然裁剪」时返回 true。 */
export function shouldWarnMergeReturnTrimsContext(params: {
  meta: Pick<SessionMeta, 'engine' | 'engineSessionId'>;
  nativeCapable: boolean;
  messages: readonly UnifiedMessage[];
  budget: number;
}): boolean {
  if (!params.meta.engineSessionId) return false;
  if (!CWD_BOUND_SESSION_ENGINES.has(params.meta.engine)) return false;
  if (params.nativeCapable) return false;
  if (!hasConversationalHistory(params.messages)) return false;
  const stats = serializeHandoverForEngine(params.meta.engine, [...params.messages], params.budget);
  return isSeedTrimmed(stats);
}

/** 原位改写消息库中的一条 system 消息，并下发带 `put` op 的信封同步双端。 */
export function patchStoredSystemNote(
  messageStore: MessageStore,
  sessionId: string,
  target: { kind: 'id'; id: string } | { kind: 'last-switch-divider' },
  patch: { text?: string; detail?: string },
  forwardPatched: (message: UnifiedMessage, afterId: string | null) => void,
): UnifiedMessage | undefined {
  const messages = messageStore.get(sessionId);
  const idx =
    target.kind === 'id'
      ? messages.findIndex((m) => m.id === target.id && m.kind === 'system')
      : messages.findLastIndex((m) => m.kind === 'system' && m.text.startsWith('⇄ '));
  if (idx < 0) return undefined;
  const before = messages[idx] as Extract<UnifiedMessage, { kind: 'system' }>;
  const next: UnifiedMessage = {
    ...before,
    ...(patch.text !== undefined ? { text: patch.text } : {}),
    ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
  };
  if (!messageStore.patch(sessionId, before.id, () => next)) return undefined;
  messageStore.flush(sessionId);
  forwardPatched(next, idx > 0 ? messages[idx - 1]!.id : null);
  return next;
}

/**
 * 写入或原位更新「意外降级重播」披露公告：
 * 倒序扫描尾部连续 `system` 消息（遇非 `system` 消息或跨引擎切换分割线 `⇄` 立即停止），
 * 若已存在降级公告则相同跳过、不同则原位 patch，杜绝空闲边界堆叠多条相同告警。
 */
export async function upsertUnexpectedSeedDowngradeNote(params: {
  sessionId: string;
  engine: SessionMeta['engine'];
  stats: SeedStats | undefined;
  budget: number | undefined;
  messages: readonly UnifiedMessage[];
  messageStore?: MessageStore;
  forwardPatched: (message: UnifiedMessage, afterId: string | null) => void;
  appendSystemNote: (note: UnifiedMessage) => Promise<void>;
}): Promise<void> {
  const built = buildUnexpectedSeedDowngradeNote(params.engine, params.stats, params.budget);
  if (!built) return;
  for (let i = params.messages.length - 1; i >= 0; i--) {
    const m = params.messages[i]!;
    if (m.kind !== 'system' || m.text.trimStart().startsWith('⇄')) break;
    if (!isSeedDowngradeSystemNotice(m.text)) continue;
    if (m.text === built.text && m.detail === built.detail) return;
    if (
      params.messageStore &&
      patchStoredSystemNote(
        params.messageStore,
        params.sessionId,
        { kind: 'id', id: m.id },
        { text: built.text, detail: built.detail },
        params.forwardPatched,
      )
    ) {
      return;
    }
    break;
  }
  await params.appendSystemNote({
    kind: 'system',
    id: randomUUID(),
    turnId: -1,
    text: built.text,
    detail: built.detail,
    createdAt: Date.now(),
  });
}

/** 文件级 NativeCodec 编码 + 物化（切引擎 fork 与同引擎跨目录 rehome 共用）。 */
export function runNativeHandover(
  codec: NativeCodec,
  cwd: string,
  model: string,
  history: UnifiedMessage[],
  agentPreset?: string,
  userDataDir?: string,
  modelProvider?: string,
): { engineSessionId: string; chars: number; path: string; stats: NativeCodecStats } | undefined {
  if (codec.available && !codec.available()) {
    const reason = codec.unavailableReason?.() ?? 'native transcript handover not supported by this CLI/build';
    compatAudit.record(codec.engine, 'rejected-method', `native transcript handover not supported by this CLI/build: ${reason}`);
    log.warn('session', 'native transcript handover unsupported, falling back to text seed', {
      engine: codec.engine,
      cwd,
      reason,
      note: codec.capability.note,
    });
    return undefined;
  }
  if (!codec.encode || !codec.materialize) {
    throw new Error(`codec ${codec.engine} is protocol-level (no encode/materialize) — use the pending-inject path`);
  }
  const cleanProvider = modelProvider?.trim();
  const ctx: NativeCodecContext = {
    sessionId: randomUUID(),
    cwd,
    model,
    agentPreset,
    ...(cleanProvider ? { modelProvider: cleanProvider } : {}),
    ...(userDataDir ? { userDataDir } : {}),
    now: Date.now(),
  };
  try {
    if (codec.newSessionId) ctx.sessionId = codec.newSessionId(ctx);
    const { artifact, stats } = codec.encode(projectHistoryForHandover(history), ctx);
    const path = codec.materialize(artifact, ctx);
    const engineSessionId = codec.resumeTargetFromPath ? path : ctx.sessionId;
    const chars = artifact.length;
    log.info('session', 'native session artifact synthesized', {
      engine: codec.engine,
      engineSessionId,
      path,
      chars,
      turns: stats.turns,
      toolCalls: stats.toolCalls,
      images: stats.images,
      imagesSkipped: stats.imagesSkipped,
      skipped: stats.skipped,
      ...(stats.extra ?? {}),
    });
    return { engineSessionId, chars, path, stats };
  } catch (err) {
    compatAudit.record(codec.engine, 'parse-error', `native handover failed: ${err instanceof Error ? err.message : String(err)}`);
    log.warn('session', 'native transcript handover failed, falling back to text seed', {
      engine: codec.engine,
      cwd,
      engineSessionId: ctx.sessionId,
    }, err);
    return undefined;
  }
}

/** 零 I/O 判断引擎是否具备可用的原生会话搬家编解码器（含未实现可选 available?() 的 piNativeCodec）。 */
export function isNativeRehomeCodecAvailable(engine: EngineId): boolean {
  const codec = codecFor(engine);
  if (!codec) return false;
  try {
    return !codec.available || codec.available();
  } catch {
    return false;
  }
}

export function resolveRehomeNativeCodec(params: {
  engine: EngineId;
  effectiveModelId: string;
  history: readonly UnifiedMessage[];
}): NativeCodec | undefined {
  if (!hasConversationalHistory(params.history)) return undefined;
  return isNativeRehomeCodecAvailable(params.engine) ? codecFor(params.engine) : undefined;
}

export interface CwdRehomeSessionRef {
  meta: SessionMeta;
}

export interface CwdRehomeHost {
  readonly userDataDir?: string;
  getMessages(sessionId: string): UnifiedMessage[];
  /** 可选异步水合消息读口（还原扩展侧车 patch/input/taskPrompt/selections 与子代理转录，防原生/文本交接丢上下文）。 */
  getHydratedMessagesAsync?(sessionId: string): Promise<UnifiedMessage[]>;
  lookupSessionMeta(sessionId: string): SessionMeta | undefined;
  effectiveModelId(sessionId: string, meta: SessionMeta): string;
  settings(): AppSettings;
  persistMetas(): void;
  seedHistoryFor(sessionId: string, opts?: { branchSeed?: 'replace' | 'add' }): Promise<{ wrote: boolean; stats?: SeedStats; budget?: number }>;
  patchNoteById(sessionId: string, noteId: string, patch: { text?: string; detail?: string }): UnifiedMessage | undefined;
  appendSystemNote(sessionId: string, note: UnifiedMessage): Promise<void>;
}

export async function emitRehomeOutcome(
  host: Pick<CwdRehomeHost, 'patchNoteById' | 'appendSystemNote'>,
  sessionId: string,
  engine: EngineId,
  outcome: RehomeHandoverOutcome,
  mergeNote?: { id: string; text: string },
): Promise<void> {
  if (mergeNote) {
    host.patchNoteById(sessionId, mergeNote.id, applyRehomeToMergeNote(mergeNote.text, engine, outcome));
    return;
  }
  const standalone = buildStandaloneRehomeNote(engine, outcome);
  if (!standalone) return;
  await host.appendSystemNote(sessionId, {
    kind: 'system',
    id: randomUUID(),
    turnId: -1,
    text: standalone.text,
    detail: standalone.detail,
    createdAt: Date.now(),
  });
}

export async function runPrepareCwdRehome(
  host: CwdRehomeHost,
  s: CwdRehomeSessionRef,
  trailingNote: string | undefined,
  mergeNote?: { id: string; text: string },
): Promise<void> {
  const messages = host.getHydratedMessagesAsync
    ? await host.getHydratedMessagesAsync(s.meta.id)
    : host.getMessages(s.meta.id);
  const cwdBlocked = cwdBoundResumeBlocked(s.meta, s.meta.engineSessionId);
  const nonResumableCustomAcp =
    isCustomAcpEngine(s.meta.engine) && s.meta.acpResumable === false && Boolean(s.meta.engineSessionId);
  const needsFreshAfterCwdChange = cwdBlocked || nonResumableCustomAcp;
  if (!needsFreshAfterCwdChange || !hasConversationalHistory(messages)) {
    if (needsFreshAfterCwdChange) {
      s.meta.engineSessionId = undefined;
      s.meta.engineSessionCwd = s.meta.cwd;
    }
    s.meta.contextSeed = joinSeed(s.meta.contextSeed, trailingNote);
    host.persistMetas();
    return;
  }
  const modelId = host.effectiveModelId(s.meta.id, s.meta);
  const codec = resolveRehomeNativeCodec({
    engine: s.meta.engine,
    effectiveModelId: modelId,
    history: messages,
  });
  if (codec?.encode && codec.materialize) {
    const effective = (await resolveCompactedHistory(s.meta, messages, (sid) => host.lookupSessionMeta(sid))).messages;
    const prepared = await prepareHandoverDocuments(effective, new Set());
    const native = runNativeHandover(
      codec,
      s.meta.cwd,
      modelId,
      prepared.messages,
      s.meta.agentPreset,
      host.userDataDir,
      s.meta.codexProviderId,
    );
    if (native) {
      s.meta.engineSessionId = native.engineSessionId;
      s.meta.engineSessionCwd = s.meta.cwd;
      s.meta.contextSeed = joinSeed(stripPriorHistorySeed(s.meta.contextSeed), trailingNote);
      host.persistMetas();
      await emitRehomeOutcome(
        host,
        s.meta.id,
        s.meta.engine,
        { kind: 'native', turns: native.stats.turns, capImages: codec.capability.images, stats: native.stats },
        mergeNote,
      );
      return;
    }
  } else if (codec?.inject && !codec.encode) {
    s.meta.engineSessionId = undefined;
    s.meta.engineSessionCwd = s.meta.cwd;
    s.meta.nativeHandoverPending = codec.engine;
    s.meta.nativeRehomePending = mergeNote ? { noteId: mergeNote.id } : {};
    s.meta.contextSeed = joinSeed(stripPriorHistorySeed(s.meta.contextSeed), trailingNote);
    host.persistMetas();
    await emitRehomeOutcome(host, s.meta.id, s.meta.engine, { kind: 'pending-inject' }, mergeNote);
    return;
  }
  s.meta.contextSeed = joinSeed(s.meta.contextSeed, trailingNote);
  const seeded = await host.seedHistoryFor(s.meta.id);
  s.meta.engineSessionId = undefined;
  s.meta.engineSessionCwd = s.meta.cwd;
  host.persistMetas();
  if (seeded.stats) {
    await emitRehomeOutcome(host, s.meta.id, s.meta.engine, { kind: 'text-seed', stats: seeded.stats }, mergeNote);
  }
}

export interface PendingInjectHost extends CwdRehomeHost {
  dropPendingHandoverReceipt(sessionId: string): void;
  setCompletedHandoverReceipt(sessionId: string, stats: NativeCodecStats): void;
  clearUsageSeedCache(sessionId: string): void;
  forward(sessionId: string, event: EngineEvent): void;
  closeSession(sessionId: string): Promise<void>;
  patchDividerDetail(sessionId: string, detail: string): UnifiedMessage | undefined;
  /** 主进程消息库当前快照，只用于重启后按持久化 noteId 恢复锚点正文。 */
  getMessages(sessionId: string): UnifiedMessage[];
  documentNativeExtensions(s: CwdRehomeSessionRef): Set<string>;
  adapterModelDocumentExtensions(): ReadonlySet<string> | undefined;
  nativeInjectTransport(): unknown;
  /** 可选：查询目标引擎当前可用目录中的最大上下文窗口，供文档提取后复闸判定更大模型自救是否仍成立。 */
  maxAvailableContextWindow?(engine: EngineId, currentWindow: number): Promise<number | undefined>;
}

function resolvePendingMergeNote(
  host: Pick<PendingInjectHost, 'getMessages'>,
  sessionId: string,
  rehome: SessionMeta['nativeRehomePending'],
): { id: string; text: string } | undefined {
  const noteId = rehome?.noteId;
  if (!noteId) return undefined;
  const note = host
    .getMessages(sessionId)
    .find((m): m is Extract<UnifiedMessage, { kind: 'system' }> => m.id === noteId && m.kind === 'system');
  return note ? { id: note.id, text: note.text } : undefined;
}

function patchAnchorWithSeed(
  host: Pick<PendingInjectHost, 'patchNoteById' | 'getMessages'>,
  sessionId: string,
  engine: EngineId,
  rehome: SessionMeta['nativeRehomePending'],
  stats: SeedStats | undefined,
  unverifiedNative = false,
): void {
  const mergeNote = resolvePendingMergeNote(host, sessionId, rehome);
  if (!mergeNote || !stats) return;
  host.patchNoteById(sessionId, mergeNote.id, applyRehomeToMergeNote(mergeNote.text, engine, { kind: 'text-seed', stats, unverifiedNative }));
}

/** 协议级原生交接延迟注入（切引擎 fork 与同会话跨目录 rehome 共用）。 */
export async function runPendingNativeHandover(host: PendingInjectHost, s: CwdRehomeSessionRef): Promise<void> {
  const engine = s.meta.nativeHandoverPending;
  if (!engine) return;
  const sessionId = s.meta.id;
  const rehome = s.meta.nativeRehomePending;
  s.meta.nativeHandoverPending = undefined;
  s.meta.nativeRehomePending = undefined;
  host.persistMetas();

  const fallbackEarly = async (): Promise<void> => {
    host.dropPendingHandoverReceipt(sessionId);
    const seeded = await host.seedHistoryFor(sessionId);
    patchAnchorWithSeed(host, sessionId, s.meta.engine, rehome, seeded.stats);
  };

  if (engine !== s.meta.engine) {
    log.warn('session', 'stale native handover pending marker dropped', { sessionId, pendingEngine: engine, engine: s.meta.engine });
    compatAudit.record(
      engine,
      'rejected-method',
      `stale native handover marker dropped (session engine is now ${s.meta.engine}) — falling back to text seed`,
    );
    await fallbackEarly();
    return;
  }
  const codec = codecFor(engine);
  if (!codec?.inject || codec.encode) {
    compatAudit.record(engine, 'rejected-method', 'protocol-level native injection unavailable for this engine');
    log.warn('session', 'native injection pending but no protocol-level codec — falling back to text seed', { sessionId, engine });
    await fallbackEarly();
    return;
  }
  if (codec.available && !codec.available()) {
    compatAudit.record(engine, 'rejected-method', 'protocol-level native injection not supported in this environment');
    log.warn('session', 'native injection pending but codec availability gate is closed — falling back to text seed', {
      sessionId,
      engine,
      note: codec.capability.note,
    });
    await fallbackEarly();
    return;
  }
  const engineSessionId = s.meta.engineSessionId;
  if (!engineSessionId) {
    compatAudit.record(engine, 'rejected-method', 'adapter returned no engine session id for injection');
    log.warn('session', 'native injection skipped: no engine session id — falling back to text seed', { sessionId, engine });
    await fallbackEarly();
    return;
  }
  const history = host.getHydratedMessagesAsync
    ? await host.getHydratedMessagesAsync(sessionId)
    : host.getMessages(sessionId);
  if (!history.length) {
    log.info('session', 'native injection skipped: no history to inject', { sessionId, engine });
    host.dropPendingHandoverReceipt(sessionId);
    s.meta.branchSeedTokens = undefined;
    s.meta.forkSeedCount = undefined;
    s.meta.raceHandoverReceipt = undefined;
    host.clearUsageSeedCache(sessionId);
    host.persistMetas();
    host.forward(sessionId, { type: 'session.meta', patch: { forkSeedCount: undefined, raceHandoverReceipt: undefined } });
    return;
  }
  const transport = host.nativeInjectTransport();
  if (transport === undefined) {
    compatAudit.record(engine, 'rejected-method', 'adapter provides no native inject transport');
    log.warn('session', 'native injection skipped: adapter has no inject transport — falling back to text seed', { sessionId, engine });
    await fallbackEarly();
    return;
  }
  try {
    const projectedHistory = projectHistoryForHandover(history);
    const effective = s.meta.raceHandoverReceipt
      ? projectedHistory
      : (await resolveCompactedHistory(s.meta, projectedHistory, (sid) => host.lookupSessionMeta(sid))).messages;
    const docNativeExts = host.documentNativeExtensions(s);
    const modelDocs = host.adapterModelDocumentExtensions();
    const docSettings = host.settings().documentAttachments;
    const userForcedNative = docSettings
      ? isDocumentNativeForced(s.meta.engine, s.meta.modelId || '', docSettings)
      : false;
    const nativeForHandover =
      modelDocs === undefined && !userForcedNative ? new Set<string>() : docNativeExts;
    const prepared = await prepareHandoverDocuments(effective, nativeForHandover);
    // 文档提取正文后复用同一窗口闸（fullHandoverBlocked）复核：
    // 1) 落入 (0.75W, W] 预留带（行条不现）一律回落文本裁剪种子；
    // 2) 真超窗（> W）且既无超窗分片压缩也无更大可用模型时同样回落，避免陷入无解超窗 400。
    const postTokens =
      prepared.messages !== effective ? estimateNativeTranscriptTokens(prepared.messages, engine) : undefined;
    if (postTokens !== undefined && s.meta.contextWindow && s.meta.contextWindow > 0) {
      const win = s.meta.contextWindow;
      const usable = Math.floor(win * (1 - SEED_RESERVE_RATIO));
      if (postTokens > usable) {
        const maxWindow =
          postTokens > win && host.maxAvailableContextWindow
            ? await host.maxAvailableContextWindow(engine, win).catch(() => undefined)
            : undefined;
        if (
          fullHandoverBlocked(
            {
              tier: 'over',
              nativeCapable: true,
              window: win,
              estTokens: postTokens,
              overflowCompactable: engineSupportsOverflowCompact(engine),
              ...(maxWindow && maxWindow > 0 ? { maxModelWindow: maxWindow } : {}),
            },
            'full',
          )
        ) {
          log.warn('session', 'native injection skipped after document extraction exceeded usable window — falling back to text seed', {
            sessionId,
            engine,
            preTokens: estimateNativeTranscriptTokens(effective, engine),
            postTokens,
            usable,
            maxWindow,
          });
          await fallbackEarly();
          return;
        }
      }
    }
    const ctx: NativeCodecContext & { transport: unknown } = {
      sessionId: engineSessionId,
      cwd: s.meta.cwd,
      model: s.meta.modelId,
      now: Date.now(),
      transport,
      handoverDocuments: prepared.inline,
    };
    const stats = await codec.inject(prepared.messages, ctx);
    let needPersist = false;
    if (postTokens !== undefined) {
      s.meta.branchSeedTokens = postTokens;
      host.clearUsageSeedCache(sessionId);
      needPersist = true;
    }
    if (s.meta.raceHandoverReceipt) {
      s.meta.raceHandoverReceipt = { ...s.meta.raceHandoverReceipt, channel: 'native', turns: stats.turns, chars: 0, droppedTurns: 0, truncated: false, pending: undefined };
      host.forward(sessionId, { type: 'session.meta', patch: { raceHandoverReceipt: s.meta.raceHandoverReceipt } });
      needPersist = true;
    }
    if (needPersist) host.persistMetas();
    host.setCompletedHandoverReceipt(sessionId, stats);
    log.info('session', 'native injection into engine session completed', {
      sessionId,
      engine,
      engineSessionId: ctx.sessionId,
      turns: stats.turns,
      toolCalls: stats.toolCalls,
      images: stats.images,
      imagesSkipped: stats.imagesSkipped,
      skipped: stats.skipped,
      ...(stats.extra ?? {}),
    });
    const nativeSummary = formatNativeStatsSummary(codec.capability.images, stats);
    if (rehome) {
      const mergeNote = resolvePendingMergeNote(host, sessionId, rehome);
      if (mergeNote) {
        host.patchNoteById(sessionId, mergeNote.id, applyRehomeToMergeNote(mergeNote.text, engine, {
          kind: 'native',
          turns: stats.turns,
          capImages: codec.capability.images,
          stats,
        }));
      }
    } else {
      const lang = mainLang();
      const doneDetail = formatEngineSwitchDetail({
        mode: 'pending-inject',
        lang,
        turns: stats.turns,
        nativeDetail: nativeSummary[lang],
        completed: true,
      });
      const patched = host.patchDividerDetail(sessionId, doneDetail);
      if (!patched) {
        await host.appendSystemNote(sessionId, {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text: L(
            `✓ 原生注入完成：${stats.turns} 轮（${nativeSummary.zh}）。`,
            `✓ Native injection complete: ${stats.turns} turns (${nativeSummary.en}).`,
          ),
          createdAt: Date.now(),
        });
      }
    }
  } catch (err) {
    const phase = err instanceof NativeInjectFailure ? err.phase : 'imported-unverified';
    compatAudit.record(engine, 'parse-error', `native injection failed: ${err instanceof Error ? err.message : String(err)}`);
    log.warn('session', 'native injection failed, falling back to text seed', { sessionId, engine, phase }, err);
    host.dropPendingHandoverReceipt(sessionId);
    if (phase === 'session-destroyed') {
      s.meta.engineSessionId = undefined;
      host.persistMetas();
      await host.closeSession(sessionId);
    }
    const seeded = await host.seedHistoryFor(sessionId, { branchSeed: phase === 'imported-unverified' ? 'add' : undefined });
    if (rehome) {
      patchAnchorWithSeed(host, sessionId, s.meta.engine, rehome, seeded.stats, phase === 'imported-unverified');
    } else {
      await host.appendSystemNote(sessionId, {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: L(
          '⚠ 原生注入未能核实（回读超时或不通过）：已回落为文本种子交接（历史仍会作为一条消息带给目标引擎，结构保真度较低）。注意：目标引擎**可能已收到**那份合成历史（真实失败与「写进去了但读不到」无法在客户端区分）——若发现上下文重复，可回退本次切换。',
          '⚠ Native injection could not be verified (read-back timed out or mismatched): fell back to a text-seed handover (history is still delivered as one message, with lower structural fidelity). Note: the target engine **may already have received** the synthesized history (a real failure and a "written but unreadable" case are indistinguishable client-side) — if you see duplicated context, revert this switch.',
        ),
        createdAt: Date.now(),
      });
    }
  }
}
