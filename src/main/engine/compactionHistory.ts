/**
 * compactionHistory — 多轮已压缩会话的切引擎交接、同引擎文件级分叉与窗口估算。
 *
 * 背景：
 *   1. 原会话在引擎内多次执行 `/compact`（或自动压缩）后，引擎自身的活跃上下文仅包含
 *      「最近一次压缩摘要 + 压缩边界之后的增量轮次」，因此原会话在 1M 窗口内正常运行；
 *      但本程序 `MessageStore` 为保留前端完整阅读历史，持久化了从第 1 轮起的全部原始
 *      `UnifiedMessage[]`（含不截断的工具大输出，契约 225）。若切引擎 / 降级建种子直接
 *      按第 1 轮原始全量重建，会把早已被压缩释放的数百万字符重新灌入新引擎活跃上下文，
 *      直接超出目标 1M 窗口，且因活跃上下文已超限，连新会话内的 `/compact` 请求本身也会
 *      被上游以 HTTP 400 超窗拒绝。
 *   2. OMP 同引擎 `fork()` 此前无 `adapter.fork` 实现，退回从原始全量 IR 重建文本种子；
 *      补齐与 `forkClaudeTranscript` 同范式的 `forkOmpTranscript` 后，直接复制原生会话
 *      `.jsonl`（重写首行新会话头与目标 cwd），原封保留其中的 `type:'compaction'` 条目。
 *   3. `NativeCodec` 交接在目标窗口已知时同样受模型上下文窗口约束：用按字符类别与内联图片
 *      校准的 `estimateNativeTranscriptTokens` 参与预检闸门与 `branchSeedTokens`，既消除
 *      `1 字符 = 1 token` 对英文代码的 3–4 倍虚报超窗，又在真实超窗时准确拦截并引导进入
 *      `keep-prose`（正文全留、只裁早期工具输出）。
 *
 * 铁律：UI 消息库（`MessageStore`）始终保留全量原始历史供用户上翻查阅；本模块的切片仅作用于
 * 交付给目标引擎的上下文（`NativeCodec` / `contextSeed`）。
 */

import { isCompactionNotice, isCompletedCompactionMessage } from '@shared/compaction';
import { isContextOverflow } from '@shared/contextWindowNotice';
import { engineManifest, engineSupportsOverflowCompact } from '@shared/engines';
import { countTextTokens, NON_ASCII_TOKENS_PER_CHAR } from '@shared/seedTokens';
import { cutText } from '@shared/text';
import type { EngineId, EngineSwitchPlan, SessionMeta, UnifiedMessage } from '@shared/types';
import { L } from '../i18n';
import { log } from '../log/logger';
import {
  SUMMARY_CLOSE_TAG,
  SUMMARY_OPEN_TAG,
  extractEmbeddedCompactionSummary,
  findClaudeTranscript,
  forkClaudeTranscript,
  forkOmpTranscript,
  isValidOmpSessionFile,
  type FileLevelForkResult,
  type NativeCompactionExtract,
} from './compactionReaders';
import { codecFor } from './codec';
import { DEFAULT_MAX_IMAGES } from './codec/inlineImages';
import { toolResultParts, userMessageTextWithSelections } from './codec/nativeShared';
import { isSubagentCard } from './codec/subagentCard';
import { prepareHandoverDocuments } from './handoverDocuments';
import {
  HISTORY_SEED_CLOSER_EN,
  HISTORY_SEED_CLOSER_ZH,
  SEED_MAX_CHARS,
  SEED_RESERVE_RATIO,
  SEED_TIGHT_RATIO,
  estimateSeedTokens,
  handoverSeedByteBudget,
  handoverSeedCharLimit,
  handoverSeedTokenBudget,
  handoverSinglePromptCharLimit,
  jsonStringPayloadBytes,
  serializeHistoryFitted,
  serializeHistoryWithStats,
  type SeedStats,
} from './historySeed';
import { enginePlugin } from './plugins';

export type { FileLevelForkResult, NativeCompactionExtract };
export {
  extractEmbeddedCompactionSummary,
  findClaudeTranscript,
  forkClaudeTranscript,
  forkOmpTranscript,
  isValidOmpSessionFile,
  isCompletedCompactionMessage,
};

const SUMMARY_ID_PREFIX = 'compact-summary-';
/** 压缩摘要里文档正文附录的独立预算（每份 / 合计）。
 *
 *  这个附录**不经过** `serializeHistoryFitted`（它不能参与整轮省略），但会整段随
 *  摘要交付，仍须有硬上限：一份 120k 的提取正文单是附录就会吃掉大量上下文。文档是
 *  补充证据，故只给 4k/份、8k 合计，超出如实截断/未提取。
 *
 *  **总摘要仍压在 `SEED_MAX_CHARS`（40k）地板内**：有附录时对话 digest 的预算会
 *  让出附录的实际长度（提取预算上界即这 8k；见同步核心），否则 fork/重播种子自己
 *  的 40k fitter 会把整条摘要省略或硬截断。 */
export const DIGEST_DOCUMENT_MAX_CHARS = 4_000;
export const DIGEST_DOCUMENTS_TOTAL_CHARS = 8_000;
const MAX_ANCESTOR_HOPS = 16;

/** `resolveCompactedHistory` 的输出。 */
export interface CompactedHistoryResult {
  /** 交付给目标引擎的有效上下文消息序列（未发生压缩时返回原数组引用）。 */
  messages: UnifiedMessage[];
  /** 是否命中了压缩边界并完成了切片归并。 */
  compacted: boolean;
  /** 被归并进压缩摘要的早期 IR 消息条数。 */
  droppedMessages: number;
  /** 摘要来源：`native` = 原引擎/祖先原生会话摘要；`digest` = 本地受限正文摘要兜底。 */
  summarySource?: 'native' | 'digest';
}

export type SessionMetaLookup = (sessionId: string) => SessionMeta | undefined;

/** 从源会话的引擎原生存储读取最近一次压缩摘要（不存在或不支持时返回 undefined，不抛错）。 */
export function readNativeCompactionSummary(
  meta: Pick<SessionMeta, 'engine' | 'engineSessionId' | 'cwd'>,
): NativeCompactionExtract | undefined {
  const sid = meta.engineSessionId;
  if (!sid) return undefined;
  return enginePlugin(meta.engine)?.compactionReader?.(sid, meta.cwd);
}

// ────────────────────── IR 压缩边界解析与摘要归并 ──────────────────────

function collectEditedFiles(messages: ReadonlyArray<UnifiedMessage>): string[] {
  const edited = new Set<string>();
  for (const m of messages) {
    if (m.kind !== 'tool_call') continue;
    const editish = m.content?.changeKind !== undefined || m.content?.additions !== undefined || m.toolKind === 'edit';
    if (editish) {
      for (const loc of m.locations ?? []) edited.add(loc);
    }
  }
  return [...edited];
}

function stripCompactionCards(messages: ReadonlyArray<UnifiedMessage>): UnifiedMessage[] {
  return messages.filter(
    (m) => !(m.kind === 'tool_call' && m.toolKind === 'compact') && !(m.kind === 'text' && isCompactionNotice(m.text)),
  );
}

/**
 * 把历史里**前任交接留下的** `<compaction_summary>` 块抽出来，作为摘要的独立前段。
 *
 * 多跳交接（A→B，B 再次压缩）时，A 的摘要只是一条普通 user 消息；若让它跟着
 * `serializeHistoryFitted` 走，B 的 40k fitter 会把最早轮次（正是 A 的摘要）整轮省略，
 * 上一跳的文档正文随之消失。抽出后作为不参与省略的前段，正文原样保留；源消息里
 * 去掉块本身（避免既留在 transcript 又被前段重复一份）。
 */
function pullChainedSummaries(messages: ReadonlyArray<UnifiedMessage>): {
  messages: UnifiedMessage[];
  section: string;
} {
  const bodies: string[] = [];
  const out = messages.map((m) => {
    if (m.kind !== 'user' && m.kind !== 'text') return m;
    if (!m.text.includes(SUMMARY_OPEN_TAG)) return m;
    let rest = m.text;
    for (;;) {
      const open = rest.indexOf(SUMMARY_OPEN_TAG);
      if (open < 0) break;
      const close = rest.indexOf(SUMMARY_CLOSE_TAG, open + SUMMARY_OPEN_TAG.length);
      if (close < 0) break;
      const body = rest.slice(open + SUMMARY_OPEN_TAG.length, close).trim();
      if (body && !bodies.includes(body)) bodies.push(body);
      rest = `${rest.slice(0, open)}\n${rest.slice(close + SUMMARY_CLOSE_TAG.length)}`;
    }
    const cleaned = rest.trim();
    if (cleaned === m.text.trim()) return m;
    return { ...m, text: cleaned || L('（此前压缩摘要正文见下）', '(Prior compaction summary follows below)') };
  });
  return {
    messages: out,
    section: bodies.length
      ? `${L('此前压缩摘要（随交接继承，原文保留）：', 'Prior compaction summaries (inherited verbatim across handover):')}\n${bodies.join('\n\n')}`
      : '',
  };
}

/** 无原生摘要可读时（如远端引擎或原生文件已被清理），将压缩前历史浓缩为有界纯正文摘要（剥离原始工具大输出）。 */
function buildPreCompactionDigest(
  preHistory: ReadonlyArray<UnifiedMessage>,
  budgetChars = SEED_MAX_CHARS,
): string {
  const cleaned = stripCompactionCards(preHistory);
  const chained = pullChainedSummaries(cleaned);
  // 继承摘要不参与 fitter 的整轮省略：先从预算里让出它的长度，再序列化本轮增量。
  const fittedBudget = Math.max(1, budgetChars - (chained.section ? chained.section.length + 2 : 0));
  const fitted = serializeHistoryFitted(chained.messages, fittedBudget).text;
  const openTag = '<history>\n';
  const closeTag = '\n</history>';
  const start = fitted.indexOf(openTag);
  const end = start >= 0 ? fitted.lastIndexOf(closeTag) : -1;
  const body = start >= 0 && end > start ? fitted.slice(start + openTag.length, end).trim() : fitted.trim();
  return [chained.section, body].filter(Boolean).join('\n\n');
}

function findSummaryAcrossAncestors(
  meta: Pick<SessionMeta, 'engine' | 'engineSessionId' | 'cwd' | 'parentId' | 'derivedKind'>,
  lookupSession?: SessionMetaLookup,
): NativeCompactionExtract | undefined {
  const own = readNativeCompactionSummary(meta);
  if (own?.summary) return own;
  if (meta.derivedKind || !lookupSession || !meta.parentId) return undefined;
  const visited = new Set<string>();
  let curId: string | undefined = meta.parentId;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && curId; hop++) {
    if (visited.has(curId)) break;
    visited.add(curId);
    const parent = lookupSession(curId);
    if (!parent) break;
    const hit = readNativeCompactionSummary(parent);
    if (hit?.summary) return { summary: hit.summary, postUserTurns: 0, nativeCompacted: false };
    curId = parent.parentId;
  }
  return undefined;
}

function sliceIndexForTrailingUserTurns(history: ReadonlyArray<UnifiedMessage>, keepUserTurns: number): number {
  if (keepUserTurns <= 0) return history.length;
  let seen = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.kind === 'user') {
      seen++;
      if (seen === keepUserTurns) return i;
    }
  }
  return 0;
}

/** 最后一条「已成功完成」压缩卡的下标；-1 = 本历史里没有压缩边界。 */
function lastCompletedCompactionIndex(history: ReadonlyArray<UnifiedMessage>): number {
  for (let i = history.length - 1; i >= 0; i--) {
    if (isCompletedCompactionMessage(history[i]!)) return i;
  }
  return -1;
}

/** 同步核心的调用方输入：原生摘要预读结果 + 压缩前文档附录。 */
export interface ResolveCompactedHistoryOptions {
  /** `undefined` = 本函数自行读原生摘要；`null` = 调用方已确认没有；
   *  对象 = 调用方已读到（异步版用一次读取同时决定「是否兑现文档」与切片，避免二次扫盘）。 */
  nativeHit?: NativeCompactionExtract | null;
  /** 压缩前文档正文附录（异步版提取）。**独立于对话摘要的整轮省略**：随摘要消息
   *  一起交付，但不参与 `serializeHistoryFitted` 的省略/截断 —— 否则最早一轮的 PDF
   *  会随该轮被省略而再次丢失（正是本缺陷要根除的形态）。有附录时对话 digest 的
   *  预算会让出附录的实际长度（提取预算上界为 `DIGEST_DOCUMENTS_TOTAL_CHARS`），
   *  整条摘要仍压在 40k 地板内。 */
  preCompactionDocuments?: string;
}

/**
 * 同步版压缩边界解析（**不碰文档正文**）。
 *
 * 两条用途：① `planSwitchMeasurement` 的同步预检（不能 await pdfjs，只承诺「文本
 * 种子字符数的下界」，真实交付量由交接侧按实际种子长度补判，契约 469）；② 异步版
 * 在兑现完压缩前文档后的最终组装（此时 `options.nativeHit` 已传，不再二次扫盘）。
 * 需要**真实交付**的普通调用点必须用下面的异步 `resolveCompactedHistory`。
 */
export function resolveCompactedHistorySync(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'engineSessionId' | 'cwd' | 'parentId' | 'derivedKind'>,
  history: UnifiedMessage[],
  lookupSession?: SessionMetaLookup,
  options?: ResolveCompactedHistoryOptions,
): CompactedHistoryResult {
  if (history.length === 0) return { messages: history, compacted: false, droppedMessages: 0 };

  const lastCompactIdx = lastCompletedCompactionIndex(history);

  let cutIdx = -1;
  let postSliceStart = -1;
  let nativeHit: NativeCompactionExtract | undefined;

  if (lastCompactIdx >= 0) {
    cutIdx = lastCompactIdx;
    postSliceStart = lastCompactIdx + 1;
    nativeHit =
      options?.nativeHit === undefined
        ? findSummaryAcrossAncestors(meta, lookupSession)
        : (options.nativeHit ?? undefined);
  } else {
    // 兼容存量未落 IR 压缩卡但原生会话已压缩的场景（典型如 DSH `/compact`，含跨引擎延迟注入继承链）。
    let unmarkedHit = readNativeCompactionSummary(meta);
    let addedAfterSwitch = 0;
    if ((!unmarkedHit || !unmarkedHit.nativeCompacted) && !meta.derivedKind && meta.parentId && lookupSession) {
      let lastSwitchIdx = -1;
      for (let i = history.length - 1; i >= 0; i--) {
        const m = history[i]!;
        if (m.kind === 'system' && m.text.startsWith('⇄ ')) {
          lastSwitchIdx = i;
          break;
        }
      }
      if (lastSwitchIdx >= 0) {
        for (let i = lastSwitchIdx + 1; i < history.length; i++) {
          if (history[i]!.kind === 'user') addedAfterSwitch++;
        }
      }
      const parent = lookupSession(meta.parentId);
      const parentHit = parent ? readNativeCompactionSummary(parent) : undefined;
      if (parentHit?.nativeCompacted && parentHit.summary) unmarkedHit = parentHit;
    }
    if (unmarkedHit?.nativeCompacted && unmarkedHit.summary) {
      const idx = sliceIndexForTrailingUserTurns(history, unmarkedHit.postUserTurns + addedAfterSwitch);
      if (idx > 0) {
        cutIdx = idx;
        postSliceStart = idx;
        nativeHit = unmarkedHit;
      }
    }
  }

  if (cutIdx <= 0) {
    return { messages: history, compacted: false, droppedMessages: 0 };
  }

  const preHistory = history.slice(0, cutIdx);
  const hasSubstantive = preHistory.some(
    (m) =>
      m.kind === 'user' ||
      m.kind === 'text' ||
      (m.kind === 'tool_call' && m.toolKind !== 'think' && m.toolKind !== 'compact'),
  );
  if (!hasSubstantive) {
    return { messages: history, compacted: false, droppedMessages: 0 };
  }

  const postHistory = stripCompactionCards(history.slice(postSliceStart));
  const summarySource: 'native' | 'digest' = nativeHit?.summary ? 'native' : 'digest';
  // 有文档附录时，把对话 digest 的预算收紧**附录的实际长度**：摘要消息整体仍不超过
  // `SEED_MAX_CHARS` 地板，否则 fork / 重播种子自己的 40k fitter 会把这条摘要整轮
  // 省略或硬截断。文档附录在 fitter 之外单独拼接，永不参与整轮省略 —— 否则最早
  // 一轮的 PDF 会随该轮被省略而再次丢失（缺陷 2026-10-30 的核心形态）。
  const documentAppendix = options?.preCompactionDocuments;
  const editedFiles = collectEditedFiles(preHistory);
  const intro = L(
    '以下是本会话此前多轮对话的上下文压缩摘要（压缩前的原始工具输出与逐轮细节已由原会话压缩归并，请结合此摘要及后续增量对话继续工作）：',
    'Below is the compacted context summary from earlier turns of this session (raw tool outputs and earlier turn details were compacted by the prior session; continue working using this summary together with subsequent turns):',
  );
  const editedSection = editedFiles.length
    ? `${L('此前已改动的文件（磁盘上即当前状态）：', 'Previously modified files (current state on disk):')}\n${editedFiles.slice(0, 40).join('\n')}`
    : '';
  // **整条摘要消息**（intro / 改动清单 / 标签 / 正文 / 文档附录 / 继承摘要）都要压在
  // 40k 地板内，否则 fork / 重播种子自己的 fitter 会把它整轮省略或硬截断。这里把
  // 固定开销与文档附录先让出来，剩下的才是对话 digest 的预算。
  const summaryOverhead =
    intro.length + (editedSection ? editedSection.length + 2 : 0) + SUMMARY_OPEN_TAG.length + SUMMARY_CLOSE_TAG.length + 8;
  let summaryBody: string;
  if (nativeHit?.summary) {
    summaryBody = nativeHit.summary; // 原生摘要优先：不白跑 digest 序列化
  } else {
    const digestBody = buildPreCompactionDigest(
      preHistory,
      Math.max(1, SEED_MAX_CHARS - (documentAppendix?.length ?? 0) - summaryOverhead),
    );
    summaryBody = documentAppendix ? `${digestBody}\n\n${documentAppendix}` : digestBody;
  }

  const summarySections = [
    intro,
    ...(editedSection ? [editedSection] : []),
    `${SUMMARY_OPEN_TAG}\n${summaryBody}\n${SUMMARY_CLOSE_TAG}`,
  ];

  const anchor = history[Math.min(cutIdx, history.length - 1)]!;
  const firstPost = postHistory.find(
    (m) =>
      m.kind !== 'thinking' &&
      m.kind !== 'turn_end' &&
      m.kind !== 'system' &&
      !(m.kind === 'tool_call' && (m.toolKind === 'think' || m.toolKind === 'compact')),
  );
  const baseTurnId = firstPost?.turnId ?? anchor.turnId ?? 0;
  const baseTs = anchor.createdAt ?? 1;

  const summaryUser: UnifiedMessage = {
    kind: 'user',
    id: `${SUMMARY_ID_PREFIX}${anchor.id}`,
    turnId: baseTurnId,
    text: summarySections.join('\n\n'),
    createdAt: baseTs,
  };

  // 若增量消息为空或以新一轮 user 开头，补一条轻量助手确认以保持严格 user→assistant 交替（兼容五引擎 codec 表头/回合不变量）；
  // 若自动压缩发生在回合中途（增量消息以 tool_call / text 开头），则直接由 summaryUser 衔接该回合的助手动作。
  const needsAck = !firstPost || firstPost.kind === 'user';
  const prefix: UnifiedMessage[] = needsAck
    ? [
        summaryUser,
        {
          kind: 'text',
          id: `compact-ack-${anchor.id}`,
          turnId: baseTurnId,
          text: L(
            '已了解此前上下文压缩摘要，继续接续后续工作。',
            'Understood the prior compaction summary; continuing with subsequent work.',
          ),
          streaming: false,
          createdAt: baseTs + 1,
        },
      ]
    : [summaryUser];

  return {
    messages: [...prefix, ...postHistory],
    compacted: true,
    droppedMessages: preHistory.length,
    summarySource,
  };
}

export interface ResolveCompactedHistoryRequest {
  /** false = 只要压缩切片，不兑现文档（调用方稍后会自己解析）。缺省 true。 */
  withDocuments?: boolean;
}

/**
 * 解析会话用于切引擎 / 分叉 / 重播补种的**有效上下文历史**（真实交付口径）。
 *  - 若存在已完成压缩（IR 压缩完成卡，或 DSH 等原生日志含 `compaction/summary`），
 *    把最近一次压缩边界之前的消息归并为一条结构化压缩摘要问答对，后面紧接压缩后的全部增量消息；
 *  - 若从未压缩，原样返回 `history`（零拷贝）。
 *
 * 与 `resolveCompactedHistorySync` 的唯一差别：命中 **digest** 兜底摘要时，先把压缩前
 * 历史里的文档附件兑现成正文，再生成摘要。否则压缩边界会把带 attachments 的原始 user
 * 消息整段替换成摘要，调用方随后的 `prepareHandoverDocuments` 只能看到压缩后的增量 ——
 * 压缩前那份 PDF 永远补不回来（2026-10-30 缺陷：压缩后 fork / 切引擎 / resume 降级时
 * 模型「忽然读不到 PDF」）。
 *
 * 三条约束：
 *  - **原生摘要可用时不做任何文档提取**（白付 pdfjs，且原生摘要本来就不来自这批消息）；
 *  - 文档正文**不进 fitter**：它作为摘要正文的独立附录拼接，永不参与整轮省略/尾部
 *    截断（否则最早一轮的 PDF 会随该轮被省略而再次丢失）。附录自身有 4k/份、8k
 *    合计的预算，超出由提取器写明截断/未提取，绝不静默；
 *  - 只改压缩前那一段。压缩后的增量原样交给各通道（协议级原生文件块仍然有效；
 *    压缩前文档以文本附录交付，不再保留原生文件块 —— 摘要只承载正文，不重复承载文件）。
 *
 * `withDocuments=false` 是给**协议级延迟注入**的：切引擎那一刻的切片只用于估算，
 * 真正注入会在运行时从原始历史重新解析；此时不解析文档，避免同一份 PDF 付两遍。
 */

export async function resolveCompactedHistory(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'engineSessionId' | 'cwd' | 'parentId'>,
  history: UnifiedMessage[],
  lookupSession?: SessionMetaLookup,
  request?: ResolveCompactedHistoryRequest,
): Promise<CompactedHistoryResult> {
  if (request?.withDocuments === false) return resolveCompactedHistorySync(meta, history, lookupSession);
  const cutIdx = lastCompletedCompactionIndex(history);
  if (cutIdx <= 0) return resolveCompactedHistorySync(meta, history, lookupSession);
  // 原生摘要优先：命中即走同步解析（不做文档提取，也不读 preHistory 的附件）。
  // 这一次读取的结果同时交给同步核心，避免同一份原生转录被扫两遍。
  const nativeHit = findSummaryAcrossAncestors(meta, lookupSession) ?? null;
  if (nativeHit?.summary) return resolveCompactedHistorySync(meta, history, lookupSession, { nativeHit });
  const preHistory = history.slice(0, cutIdx);
  // **收集模式**：只拿文档附录，不改写 preHistory 消息 —— 改在最早一轮 user 上会跟着
  // 该轮一起被 fitter 省略，正是要根除的丢失形态。
  const prepared = await prepareHandoverDocuments(preHistory, new Set(), {
    maxCharsPerDocument: DIGEST_DOCUMENT_MAX_CHARS,
    maxTotalChars: DIGEST_DOCUMENTS_TOTAL_CHARS,
    collectDocumentText: true,
  });
  if (!prepared.documentText) return resolveCompactedHistorySync(meta, history, lookupSession, { nativeHit });
  log.info('documents', 'pre-compaction digest documents prepared', {
    sessionId: meta.id,
    engine: meta.engine,
    extracted: prepared.extracted,
    failed: prepared.failed,
    skipped: prepared.skipped,
    documentChars: prepared.documentChars,
    perDocumentMax: DIGEST_DOCUMENT_MAX_CHARS,
    totalMax: DIGEST_DOCUMENTS_TOTAL_CHARS,
  });
  return resolveCompactedHistorySync(meta, history, lookupSession, {
    nativeHit,
    preCompactionDocuments: prepared.documentText,
  });
}

/**
 * 把「压缩摘要」这一轮从待 budget 的历史里拆出来。
 *
 * 摘要由 `resolveCompactedHistory` 生成，id 前缀固定 `compact-summary-`；它后面可能
 * 跟一条助手确认（同属该摘要轮）。摘要轮是压缩前历史的**唯一**载体，绝不能被
 * `serializeHistoryFitted` 的整轮省略/尾部截断带走。
 */
function splitLeadingCompactionSummary(
  messages: ReadonlyArray<UnifiedMessage>,
): { pinned: UnifiedMessage[]; rest: UnifiedMessage[] } | undefined {
  const first = messages[0];
  if (!first || first.kind !== 'user' || !first.id.startsWith(SUMMARY_ID_PREFIX)) return undefined;
  let end = 1;
  while (end < messages.length && messages[end]!.kind !== 'user') end++;
  return { pinned: messages.slice(0, end), rest: messages.slice(end) };
}

/**
 * 交付用种子序列化：**压缩摘要轮不参与预算裁剪**，其余历史按剩余预算正常 fit。
 *
 * 为什么不能只靠 `serializeHistoryFitted`：40k 地板下摘要（≤40k）+ 任意增量轮必然
 * 超预算，fitter 会从最早的轮次开始整轮省略 —— 摘要正好是第一轮，于是「压缩后的
 * fork/重播把整段压缩前历史丢掉」（2026-10-30 审核实证：summary 40k + 8 轮增量 →
 * droppedTurns=1、PDF 附录消失）。摘要轮必须先钉住，再拿剩余预算装增量。
 *
 * 没有摘要轮（未压缩 / 全量档 / 原生摘要不是本地摘要轮）时逐字退化为
 * `serializeHistoryFitted`，行为不变。
 */
export interface SerializeHandoverOptions {
  /** 可选 UTF-8 JSON 字符串内容字节硬上限（不含外层双引号），供按字节限帧且出站不分片的引擎（如 omp 1MiB）钳制。 */
  maxJsonBytes?: number;
}

/** 按引擎物理单帧 UTF-8 字节预算收口 `serializeHandoverHistory`，消除调用点重复的预算推导分支。 */
export function serializeHandoverForEngine(
  engine: EngineId | undefined,
  messages: UnifiedMessage[],
  budgetChars: number,
  opts?: SerializeHandoverOptions,
): SeedStats {
  const engineByteBudget = handoverSeedByteBudget(engine);
  const maxJsonBytes =
    opts?.maxJsonBytes !== undefined && engineByteBudget !== undefined
      ? Math.min(opts.maxJsonBytes, engineByteBudget)
      : (opts?.maxJsonBytes ?? engineByteBudget);
  return serializeHandoverHistory(messages, budgetChars, maxJsonBytes !== undefined ? { maxJsonBytes } : undefined);
}

function emptySeedStats(res: SeedStats): SeedStats {
  return {
    text: '',
    turns: res.turns,
    droppedTurns: res.turns,
    truncated: res.turns > 0,
    keptToolOutputs: 0,
    droppedToolOutputs: res.keptToolOutputs + res.droppedToolOutputs,
    keptSubagentOutputs: 0,
    compactedDiffOutputs: 0,
  };
}

function clipTextToJsonBytes(text: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 0 || !text) return '';
  if (jsonStringPayloadBytes(text) <= maxJsonBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = cutText(text, mid);
    if (jsonStringPayloadBytes(candidate) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? cutText(text, lo) : '';
}

/** 将已生成的历史种子（如存量卡死会话）按 UTF-8 JSON 字符串字节上限硬截断，尽量保留 `<history>` 头与结束锚点。 */
export function clipSeedToJsonBytes(seed: string, maxJsonBytes: number): string {
  if (!seed || maxJsonBytes <= 0) return '';
  if (jsonStringPayloadBytes(seed) <= maxJsonBytes) return seed;
  const closer = L(HISTORY_SEED_CLOSER_ZH, HISTORY_SEED_CLOSER_EN);
  const suffix = `\n${closer}`;
  const marker = `${L('\n…（历史种子超出单帧上限已截断）', '\n…(history seed truncated to fit frame limit)')}${suffix}`;
  const markerBytes = jsonStringPayloadBytes(marker);
  if (maxJsonBytes >= markerBytes) {
    const head = clipTextToJsonBytes(seed, maxJsonBytes - markerBytes);
    if (head.includes('<history>')) return `${head}${marker}`;
  }
  const suffixBytes = jsonStringPayloadBytes(suffix);
  if (maxJsonBytes >= suffixBytes) {
    const head = clipTextToJsonBytes(seed, maxJsonBytes - suffixBytes);
    if (head.includes('<history>')) return `${head}${suffix}`;
  }
  return '';
}

function fitHistorySegmentToLimits(
  messages: UnifiedMessage[],
  budgetChars: number,
  maxJsonBytes?: number,
): SeedStats {
  const initial = serializeHistoryFitted(messages, budgetChars);
  // 剩余预算小于 `<history>` 信封固定开销时，不返回超限空信封，严守 budgetChars（含 Antigravity 57.6k 硬限）。
  if (initial.text.length > budgetChars) return emptySeedStats(initial);
  if (maxJsonBytes === undefined || !initial.text || jsonStringPayloadBytes(initial.text) <= maxJsonBytes) {
    return initial;
  }
  if (maxJsonBytes <= 0) return emptySeedStats(initial);
  let cur = initial;
  let curBudget = budgetChars;
  for (let round = 0; round < 8; round++) {
    const actualBytes = jsonStringPayloadBytes(cur.text);
    if (actualBytes <= maxJsonBytes) return cur;
    const prevLen = cur.text.length;
    const baseChars = Math.min(curBudget, prevLen);
    if (baseChars <= 1) return emptySeedStats(initial);
    const nextBudget = Math.min(
      baseChars - 1,
      Math.max(1, Math.floor((baseChars * maxJsonBytes * 0.96) / actualBytes)),
    );
    curBudget = nextBudget;
    const next = serializeHistoryFitted(messages, curBudget);
    if (next.text.length > budgetChars) return emptySeedStats(initial);
    if (!next.text) return next;
    if (jsonStringPayloadBytes(next.text) <= maxJsonBytes) return next;
    if (next.text.length >= prevLen) break;
    cur = next;
  }
  return emptySeedStats(initial);
}

export function serializeHandoverHistory(
  messages: UnifiedMessage[],
  budgetChars: number,
  opts?: SerializeHandoverOptions,
): SeedStats {
  const maxJsonBytes = opts?.maxJsonBytes;
  const split = splitLeadingCompactionSummary(messages);
  if (!split) {
    return fitHistorySegmentToLimits(messages, budgetChars, maxJsonBytes);
  }
  const pinned = serializeHistoryWithStats(split.pinned, { budget: 'full' });
  const restUserTurns = split.rest.filter((m) => m.kind === 'user').length;
  const pinnedBytes = maxJsonBytes !== undefined ? jsonStringPayloadBytes(pinned.text) : 0;
  // 钉住摘要轮自身就超过字符/UTF-8 字节上限时必须硬截断，避免突破协议硬限或导致收缩循环空转；
  // 预算容得下时保留末尾 HISTORY_SEED_CLOSER，保证后续 stripPriorHistorySeed 可干净剥离整段旧种子。
  if (pinned.text.length > budgetChars || (maxJsonBytes !== undefined && pinnedBytes > maxJsonBytes)) {
    const closer = L(HISTORY_SEED_CLOSER_ZH, HISTORY_SEED_CLOSER_EN);
    const suffix = `\n${closer}`;
    const marker = `${L('\n…（压缩摘要超出当前预算已截断）', '\n…(compaction summary truncated to fit budget)')}${suffix}`;
    const maxBytesForHead = (tail: string): number | undefined =>
      maxJsonBytes === undefined ? undefined : maxJsonBytes - jsonStringPayloadBytes(tail);
    let clipped = '';
    const markerHeadBytes = maxBytesForHead(marker);
    if (budgetChars >= marker.length && (markerHeadBytes === undefined || markerHeadBytes >= 0)) {
      const charClipped = cutText(pinned.text, budgetChars - marker.length);
      const head =
        markerHeadBytes !== undefined ? clipTextToJsonBytes(charClipped, markerHeadBytes) : charClipped;
      if (head.includes('<history>')) clipped = `${head}${marker}`;
    }
    const suffixHeadBytes = maxBytesForHead(suffix);
    if (!clipped && budgetChars >= suffix.length && (suffixHeadBytes === undefined || suffixHeadBytes >= 0)) {
      const charClipped = cutText(pinned.text, budgetChars - suffix.length);
      const head =
        suffixHeadBytes !== undefined ? clipTextToJsonBytes(charClipped, suffixHeadBytes) : charClipped;
      if (head.includes('<history>')) clipped = `${head}${suffix}`;
    }
    return {
      text: clipped,
      turns: pinned.turns + restUserTurns,
      droppedTurns: clipped ? restUserTurns : pinned.turns + restUserTurns,
      truncated: true,
      keptToolOutputs: clipped ? pinned.keptToolOutputs : 0,
      droppedToolOutputs: clipped ? pinned.droppedToolOutputs : pinned.keptToolOutputs + pinned.droppedToolOutputs,
      keptSubagentOutputs: clipped ? pinned.keptSubagentOutputs : 0,
      compactedDiffOutputs: clipped ? pinned.compactedDiffOutputs : 0,
    };
  }
  const sepLen = split.rest.length ? 2 : 0;
  const sepBytes = split.rest.length ? jsonStringPayloadBytes('\n\n') : 0;
  const restBudget = budgetChars - pinned.text.length - sepLen;
  const restMaxBytes = maxJsonBytes !== undefined ? maxJsonBytes - pinnedBytes - sepBytes : undefined;
  if (restBudget <= 0 || (restMaxBytes !== undefined && restMaxBytes <= 0) || !split.rest.length) {
    return {
      text: pinned.text,
      turns: pinned.turns + restUserTurns,
      droppedTurns: restUserTurns,
      truncated: pinned.truncated,
      keptToolOutputs: pinned.keptToolOutputs,
      droppedToolOutputs: pinned.droppedToolOutputs,
      keptSubagentOutputs: pinned.keptSubagentOutputs,
      compactedDiffOutputs: pinned.compactedDiffOutputs,
    };
  }
  const rest: SeedStats = fitHistorySegmentToLimits(split.rest, restBudget, restMaxBytes);
  const combined = [pinned.text, rest.text].filter(Boolean).join('\n\n');
  // 剩余预算小于 `<history>` 信封与改动清单不可再压底长时，放弃超限余部，严守 budgetChars 与 maxJsonBytes。
  if (combined.length > budgetChars || (maxJsonBytes !== undefined && jsonStringPayloadBytes(combined) > maxJsonBytes)) {
    return {
      text: pinned.text,
      turns: pinned.turns + restUserTurns,
      droppedTurns: restUserTurns,
      truncated: pinned.truncated,
      keptToolOutputs: pinned.keptToolOutputs,
      droppedToolOutputs: pinned.droppedToolOutputs,
      keptSubagentOutputs: pinned.keptSubagentOutputs,
      compactedDiffOutputs: pinned.compactedDiffOutputs,
    };
  }
  return {
    text: combined,
    turns: pinned.turns + rest.turns,
    droppedTurns: rest.droppedTurns,
    truncated: rest.truncated,
    keptToolOutputs: pinned.keptToolOutputs + rest.keptToolOutputs,
    droppedToolOutputs: pinned.droppedToolOutputs + rest.droppedToolOutputs,
    keptSubagentOutputs: pinned.keptSubagentOutputs + rest.keptSubagentOutputs,
    compactedDiffOutputs: pinned.compactedDiffOutputs + rest.compactedDiffOutputs,
  };
}

// ────────────────────── 原生转录上下文 Token 估算 ──────────────────────

const TOKENS_PER_INLINED_IMAGE = 1_600;

/**
 * 「正文全留」档按本份种子自身内容密度推导字符预算，并在渲染后按估算 token 复核收口。
 *
 * 为什么不能用全局固定比例换算：
 *   1. 纯中文种子约 0.9 token/字符、纯 ASCII 代码约 0.31 token/字符，固定比例必然顾此失彼；
 *   2. 混合历史（早期大量 ASCII 工具输出 + 近期中文问答）在裁掉早期 ASCII 输出后，剩余文本的
 *      中文密度会显著升高 —— 渲染后必须再用 `estimateSeedTokens(stats.text)` 复核，超标时按
 *      实测比例收紧重渲（最多 4 轮，实测 1–2 轮收敛），4 轮仍超标时兜底按最坏非 ASCII 密度
 *      `tokenBudget / 0.9` 硬钳制，同时始终受目标引擎物理字符硬限钳制。
 *
 * 预检（`keepProseFitFor`）与实际切换（`forkToEngineInner`）必须共用本函数，保证口径零漂移。
 */
export interface FitHandoverOptions {
  /** 最终会与拟合种子通过 `joinSeed` 拼接的前置/后置文本（如隔离注记、初始系统提示）；预留其字符与 token 开销以防二次拼接顶破双闸。 */
  extraText?: string;
}

export function fitHandoverHistoryForWindow(
  messages: UnifiedMessage[],
  windowTokens: number | undefined,
  engine?: EngineId,
  opts?: FitHandoverOptions,
): { stats: SeedStats; budgetChars: number; estTokens: number } {
  const extraText = opts?.extraText?.trim() ? opts.extraText : undefined;
  const extraChars = extraText ? extraText.length + 2 : 0;
  const extraTokens = extraText ? estimateSeedTokens(extraText) : 0;
  const rawTokenBudget = handoverSeedTokenBudget(windowTokens);
  const rawCharCap = handoverSeedCharLimit(windowTokens, engine);
  const rawByteCap = handoverSeedByteBudget(engine);
  const extraJsonBytes = extraText ? jsonStringPayloadBytes(extraText) + jsonStringPayloadBytes('\n\n') : 0;
  if (
    extraChars >= rawCharCap ||
    extraTokens >= rawTokenBudget ||
    (rawByteCap !== undefined && extraJsonBytes >= rawByteCap)
  ) {
    const turns = messages.filter((m) => m.kind === 'user').length;
    return {
      stats: {
        text: '',
        turns,
        droppedTurns: turns,
        truncated: turns > 0,
        keptToolOutputs: 0,
        droppedToolOutputs: 0,
        keptSubagentOutputs: 0,
        compactedDiffOutputs: 0,
      },
      budgetChars: 0,
      estTokens: 0,
    };
  }
  const tokenBudget = rawTokenBudget - extraTokens;
  const charCap = rawCharCap - extraChars;
  const serializeOpts: SerializeHandoverOptions | undefined =
    rawByteCap !== undefined ? { maxJsonBytes: rawByteCap - extraJsonBytes } : undefined;
  const usableTokens = windowTokens && windowTokens > 0 ? Math.floor(windowTokens * (1 - SEED_RESERVE_RATIO)) : 0;
  // 窗口未知或极小（落 40k 声明地板）：直接使用地板字符上限（扣除附注预留），确保与 UI 披露的保守预算一致。
  if (usableTokens <= SEED_MAX_CHARS) {
    const stats = serializeHandoverHistory(messages, charCap, serializeOpts);
    return { stats, budgetChars: charCap, estTokens: estimateSeedTokens(stats.text) };
  }

  const fullText = serializeHistoryWithStats(messages, { budget: 'full' }).text;
  const fullChars = fullText.length;
  const fullTokens = estimateSeedTokens(fullText);
  const derived =
    fullTokens > 0 && fullChars > 0
      ? Math.floor((tokenBudget * fullChars) / fullTokens)
      : tokenBudget;
  let charBudget = Math.max(1, Math.min(charCap, derived));
  let stats = serializeHandoverHistory(messages, charBudget, serializeOpts);
  let estTokens = estimateSeedTokens(stats.text);

  // 渲染后 token 复核：防止裁掉早期 ASCII 工具输出后，剩余高密度中文/高熵正文突破 tokenBudget。
  // 基于实测 `min(charBudget, stats.text.length)` 缩放，避免早期大块 ASCII 被裁导致 `charBudget > prevLen` 时提前跳出。
  for (let round = 0; round < 4 && estTokens > tokenBudget && charBudget > 1; round++) {
    const prevLen = stats.text.length;
    const baseChars = Math.min(charBudget, prevLen);
    if (baseChars <= 1) break;
    const nextBudget = Math.min(
      baseChars - 1,
      Math.max(1, Math.floor((baseChars * tokenBudget * 0.98) / estTokens)),
    );
    charBudget = nextBudget;
    stats = serializeHandoverHistory(messages, charBudget, serializeOpts);
    estTokens = estimateSeedTokens(stats.text);
    // 已无法进一步缩短时提前跳出，避免空转重渲。
    if (stats.text.length >= prevLen) break;
  }
  // 兜底硬钳制：若 4 轮后密度仍继续抬升导致略超 tokenBudget，按单字符最坏非 ASCII 权重 0.9 强制收口。
  if (estTokens > tokenBudget && charBudget > 1) {
    const worstCaseBudget = Math.max(
      1,
      Math.min(charCap, Math.floor(tokenBudget / NON_ASCII_TOKENS_PER_CHAR)),
    );
    if (worstCaseBudget < charBudget) {
      charBudget = worstCaseBudget;
      stats = serializeHandoverHistory(messages, charBudget, serializeOpts);
      estTokens = estimateSeedTokens(stats.text);
    }
  }
  return { stats, budgetChars: charBudget, estTokens };
}

/**
 * 估算 `NativeCodec` 写入目标引擎后实际进入模型上下文的 token 数：
 *  - 只统计六个 `NativeCodec` 真正编码进模型上下文的字段（排除 `turn_end` / `system` / `compact` 卡，以及不写推理链引擎的 `thinking`）；
 *  - 计入 `userMessageTextWithSelections` 选区信封、`nativeShared.toolResultBody` 的 text+patch 双留量及各 codec 的额外重复字段；
 *  - 区分 ASCII 代码文本（~3.2 字符/token）与非 ASCII 中文文本（~0.9 token/字符），并计入内联图片开销。
 */
export function estimateNativeTranscriptTokens(
  messages: ReadonlyArray<UnifiedMessage>,
  engine?: EngineId,
): number {
  if (messages.length === 0) return 0;
  const maxImages = engineManifest(engine)?.fiveImageLimit ? 5 : DEFAULT_MAX_IMAGES;
  const accounting = (engine ? codecFor(engine)?.tokenAccounting : undefined) ?? {};
  let lastPlanId: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.kind === 'plan') {
      lastPlanId = messages[i]!.id;
      break;
    }
  }
  let total = 0;
  let inlinedImages = 0;
  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        total += countTextTokens(userMessageTextWithSelections(m)) + 8;
        for (const att of m.attachments ?? []) {
          if (inlinedImages < maxImages) {
            inlinedImages++;
            total += TOKENS_PER_INLINED_IMAGE;
          } else {
            total += countTextTokens(att) + 4;
          }
        }
        break;
      }
      case 'text':
        total += countTextTokens(m.text) + 8;
        break;
      case 'thinking':
        if (accounting.includeThinking && m.text.trim()) {
          total += countTextTokens(m.text) + 8;
        }
        break;
      case 'tool_call': {
        if (m.toolKind === 'think' || m.toolKind === 'compact') break;
        const parts = toolResultParts(m);
        // 与 nativeShared.toolResultBody 同源：text 与 patch（原始或由 diff 派生的紧凑 unified diff）不同时双留量。
        const outTokens =
          accounting.includeDualTextAndPatch !== false &&
          parts.text &&
          parts.patch &&
          parts.text !== parts.patch
            ? countTextTokens(parts.text) + countTextTokens(parts.patch)
            : countTextTokens(parts.patch ?? parts.text ?? '');
        if (isSubagentCard(m)) {
          if (accounting.duplicateSubagentGoal) {
            // 无内置子代理工具的 codec（Pi / DSH）同时写入降级注记与工具命令，任务书实际占两份。
            const goal = m.content?.taskPrompt?.trim() || m.title;
            total +=
              countTextTokens(m.title) +
              countTextTokens(goal) * 2 +
              outTokens +
              48;
          } else {
            total +=
              countTextTokens(m.title) +
              countTextTokens(m.content?.taskPrompt ?? '') +
              outTokens +
              24;
          }
        } else {
          const diff =
            accounting.includeEditDiffArgs && m.toolKind === 'edit' ? m.content?.diff : undefined;
          const diffTokens = diff
            ? countTextTokens(diff.oldText ?? '') + countTextTokens(diff.newText ?? '')
            : 0;
          // OMP / DSH 命令侧只读原始 patch / text（不读 content.diff），故此处严禁使用 parts.patch 防误双计。
          const rawPatch = m.content?.patch?.trim() ?? '';
          const rawText = m.content?.text?.trim() ?? '';
          const editBodyDupTokens =
            accounting.duplicateEditBody && m.toolKind === 'edit'
              ? countTextTokens(rawPatch || rawText)
              : 0;
          total +=
            countTextTokens(m.title) +
            countTextTokens(m.content?.command ?? '') +
            outTokens +
            diffTokens +
            editBodyDupTokens +
            20;
        }
        break;
      }
      case 'plan':
        if (m.id === lastPlanId) {
          for (const e of m.entries) total += countTextTokens(e.content) + 4;
        }
        break;
      case 'permission':
        total += countTextTokens(m.title) + 12;
        break;
      case 'ask_user':
        total += countTextTokens(m.question) + countTextTokens(m.answeredNote ?? '') + 16;
        break;
      case 'error':
        total += countTextTokens(m.message) + 12;
        break;
      default:
        break;
    }
  }
  return Math.ceil(total);
}

// ────────────────────── 切引擎预检分级与同引擎文件级分叉决策 ──────────────────────

export interface SwitchMeasurementInput {
  srcMeta: Pick<SessionMeta, 'id' | 'engine' | 'engineSessionId' | 'cwd' | 'parentId'>;
  history: UnifiedMessage[];
  engine: EngineId;
  targetModel: string;
  window: number | undefined;
  nativeCapable: boolean;
  targetModelIssue: EngineSwitchPlan['targetModelIssue'];
  lookupSession?: SessionMetaLookup;
}

export interface SwitchMeasurementResult {
  plan: EngineSwitchPlan;
  effectiveHistory: UnifiedMessage[];
  compacted: boolean;
  nativeEstTokens: number;
}

/** 切引擎纯测量（统一承接压缩历史切片 + 文本种子与原生转录双通道窗口判定）。 */
export function planSwitchMeasurement(input: SwitchMeasurementInput): SwitchMeasurementResult {
  const { srcMeta, history, engine, targetModel, window, nativeCapable, targetModelIssue, lookupSession } = input;
  const overflowCompactable = nativeCapable && engineSupportsOverflowCompact(engine);
  if (!history.length) {
    return {
      plan: {
        tier: 'ok',
        seedChars: 0,
        estTokens: 0,
        turns: 0,
        targetModelId: targetModel,
        ...(nativeCapable ? { nativeCapable: true } : {}),
        ...(overflowCompactable ? { overflowCompactable: true } : {}),
        ...(targetModelIssue ? { targetModelIssue } : {}),
        ...(window && window > 0 ? { window, ratio: 0 } : {}),
      },
      effectiveHistory: history,
      compacted: false,
      nativeEstTokens: 0,
    };
  }

  // 预检保持同步（契约 469）：这里刻意用**不含文档正文**的同步切片，量到的是文本
  // 种子体量的下界；真实交接生成种子后还有一次「按实际内容与长度补判」。
  const resolved = resolveCompactedHistorySync(srcMeta, history, lookupSession);
  const effectiveHistory = resolved.messages;
  const measured = serializeHistoryWithStats(effectiveHistory, { budget: 'full' });
  const seedChars = effectiveHistory.length ? measured.text.length : 0;
  const textEstTokens = effectiveHistory.length ? estimateSeedTokens(measured.text) : 0;
  const nativeEstTokens = nativeCapable ? estimateNativeTranscriptTokens(effectiveHistory, engine) : 0;

  const base = {
    seedChars,
    estTokens: nativeCapable ? nativeEstTokens : textEstTokens,
    turns: measured.turns,
    targetModelId: targetModel,
    ...(nativeCapable ? { nativeCapable: true } : {}),
    ...(overflowCompactable ? { overflowCompactable: true } : {}),
    ...(targetModelIssue ? { targetModelIssue } : {}),
  };

  if (nativeCapable) {
    if (!window || window <= 0) {
      return { plan: { tier: 'ok', ...base }, effectiveHistory, compacted: resolved.compacted, nativeEstTokens };
    }
    const usable = window * (1 - SEED_RESERVE_RATIO);
    const over = nativeEstTokens > usable;
    return {
      plan: {
        tier: over ? 'over' : 'ok',
        ...(over ? { overReason: 'window' as const } : {}),
        ...base,
        window,
        ratio: nativeEstTokens / window,
      },
      effectiveHistory,
      compacted: resolved.compacted,
      nativeEstTokens,
    };
  }

  const protocolLimit = handoverSinglePromptCharLimit(engine);
  const byteLimit = handoverSeedByteBudget(engine);
  const overProtocol =
    seedChars > protocolLimit ||
    (byteLimit !== undefined && effectiveHistory.length > 0 && jsonStringPayloadBytes(measured.text) > byteLimit);
  if (overProtocol) {
    const windowExceeded = Boolean(window && window > 0 && textEstTokens > window * (1 - SEED_RESERVE_RATIO));
    return {
      plan: {
        tier: 'over',
        overReason: windowExceeded ? 'window' : 'single-prompt-limit',
        ...base,
        ...(window && window > 0 ? { window, ratio: textEstTokens / window } : {}),
      },
      effectiveHistory,
      compacted: resolved.compacted,
      nativeEstTokens: 0,
    };
  }
  if (!window || window <= 0) {
    return { plan: { tier: 'unknown', ...base }, effectiveHistory, compacted: resolved.compacted, nativeEstTokens: 0 };
  }
  const usable = window * (1 - SEED_RESERVE_RATIO);
  const ratio = textEstTokens / window;
  const tier = textEstTokens <= usable * SEED_TIGHT_RATIO ? 'ok' : textEstTokens <= usable ? 'tight' : 'over';
  return {
    plan: { tier, ...(tier === 'over' ? { overReason: 'window' as const } : {}), ...base, window, ratio },
    effectiveHistory,
    compacted: resolved.compacted,
    nativeEstTokens: 0,
  };
}

/** 同引擎分叉的文件级前置（由插件 `fileForkHandler` 统一委派；若父会话自身已超窗则让位给 fitted 种子自愈）。 */
export function supportsTrimmedFileFork(engine: EngineId): boolean {
  return enginePlugin(engine)?.supportsTrimmedFileFork === true;
}

export function removeUnsharedSidechatTranscript(
  meta: Pick<SessionMeta, 'id' | 'sidechat' | 'engine' | 'cwd' | 'engineSessionId'>,
  allSessions: Iterable<{ meta: Pick<SessionMeta, 'id' | 'engine' | 'cwd' | 'engineSessionId'> }>,
): Promise<import('./plugins/types').RemoveTranscriptResult> {
  return (
    enginePlugin(meta.engine)?.removeUnsharedSidechatTranscript?.(meta, allSessions) ??
    Promise.resolve({ status: 'skipped' })
  );
}

export function prepareFileLevelFork(
  srcMeta: Pick<SessionMeta, 'engine' | 'engineSessionId' | 'cwd'>,
  targetCwd: string,
  parentUsage: { used: number; size: number } | undefined,
  opts?: { trimToClosedTurn?: boolean },
): FileLevelForkResult {
  if (parentUsage && isContextOverflow(parentUsage.used, parentUsage.size)) {
    return { parentOverflowing: true, claudeForkKind: false, ompForkFile: false };
  }
  const sid = srcMeta.engineSessionId;
  const forked = sid ? enginePlugin(srcMeta.engine)?.fileForkHandler?.(srcMeta, sid, targetCwd, opts) : undefined;
  if (forked) return forked;
  return { parentOverflowing: false, claudeForkKind: false, ompForkFile: false };
}
