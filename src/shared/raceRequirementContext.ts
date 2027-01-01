/**
 * raceRequirementContext — 分阶段赛马需求送达、信息防火墙与声明式发令准入纯核（零平台依赖）。
 *
 * 收口以下跨端单一真源：
 *  1. `projectSeedTurnRowView`：轮次行开关态 / 可点灰字预览 / 无障碍标签；
 *  2. `buildStagedTranscript`：通道 B（24k）与通道 A（48k）统一第三人称参考数据块序列化；
 *  3. `normalizeDistilledSpec` / `countPendingConfirmItems` / `findPendingConfirmRange`：提炼稿清洗与待确认项解析；
 *  4. `evaluateRaceLaunchReadiness`：4 模式声明式发令准入（双端 canSubmit + 主进程校验共用）；
 *  5. `stepDownEffort`：思考档降档；
 *  6. `deriveRaceDisplayPrompt`：空框派生展示标题。
 */

import { isCompactionNotice } from './compaction';
import { CANCELLED_INTERACTION_OPTION_ID } from './interactionPolicy';
import { raceFlowSpec, type RaceWorkflowMode } from './raceFlow';
import { findVirtualArtifactRef, hasReadOnlyPlanDirective } from './racePlanGuard';
import { isRaceResultOverridden } from './raceResultReport';
import {
  isRaceSeedSelectableMessage,
  type RaceSeedItem,
  type SeedLang,
  type SeedSourceMessage,
} from './raceSeed';
import { isEngineBookkeepingText, isFenceOnlyText } from './mdFence';
import type { RaceAssistantPolicy } from './raceContext';
import { stripThinkTagResidue } from './thinkTagResidue';
import { cleanLine } from './thinkingPreview';

export { classifySeedToolCallWrite } from './raceSeed';

/** 通道 A（需求提炼器）输入预算：单次总结无多轮工具 Loop，给足完整长对话空间。 */
export const STAGED_CHANNEL_A_MAX = 160_000;
/** 通道 B（第三人称参考数据块）输入预算：独立于 legacy `SEED_CONVERSATION_TEXT_MAX`（24k）。 */
export const STAGED_CHANNEL_B_MAX = 100_000;
/** 超预算时首轮锚点限额（再与总预算 15% 取小，避免超长第 1 轮吞掉大半预算）。 */
export const STAGED_HEAD_ANCHOR_MAX = 2_500;
/** 通道 A 定向回填单轮实施汇报字符上限（头 25% + 尾 75%）。 */
export const STAGED_BACKFILL_REPORT_MAX = 1_200;

export type StagedTurnBudgetStatus = 'kept' | 'clipped' | 'omitted';

export interface StagedSeedBudgetEstimate {
  /** 未钳位真实估算字符数（含外层标签开销）。 */
  readonly rawChars: number;
  /** 通道 B 直带上限。 */
  readonly channelBMax: number;
  /** 通道 A 提炼上限。 */
  readonly channelAMax: number;
  /** 是否超出通道 B 上限（发令时会按优先级裁剪并省略中段）。 */
  readonly exceedsChannelB: boolean;
  /** 是否连通道 A（自动提炼）上限也超出。 */
  readonly exceedsChannelA: boolean;
  /** 预计完整省略的轮数。 */
  readonly omittedCount: number;
  /** 预计部分截断（如首轮限额或单轮超长/只留提问未留回复）的轮数。 */
  readonly clippedCount: number;
  /** `item.id` → 预算分配状态（仅包含已勾选且会进入参考块的条目）。 */
  readonly statusById: Readonly<Record<string, StagedTurnBudgetStatus>>;
}

interface StagedTurnSlot {
  id: string;
  userPart: string;
  assistantPart: string;
  explicitAssistant: boolean;
}

interface StagedTurnAlloc {
  userText: string;
  assistantText: string;
  clipped: boolean;
}

const STAGED_TAG_OVERHEAD =
  '<originating_conversation-00000000>\n\n</originating_conversation-00000000>'.length;

function formatStagedGap(count: number, lang: SeedLang): string {
  return lang === 'en'
    ? `… (${count} historical turn(s) omitted)`
    : `…（此处省略 ${count} 轮历史参考）`;
}

function renderStagedBody(
  slots: readonly StagedTurnSlot[],
  allocs: readonly StagedTurnAlloc[],
  directSection: string | undefined,
  lang: SeedLang,
): string {
  const blocks: string[] = [];
  let gapRun = 0;
  for (let i = 0; i < slots.length; i += 1) {
    const alloc = allocs[i]!;
    const text = alloc.userText && alloc.assistantText
      ? `${alloc.userText}\n\n${alloc.assistantText}`
      : (alloc.userText || alloc.assistantText);
    if (text) {
      if (gapRun > 0) {
        blocks.push(formatStagedGap(gapRun, lang));
        gapRun = 0;
      }
      blocks.push(text);
    } else {
      gapRun += 1;
    }
  }
  if (gapRun > 0) blocks.push(formatStagedGap(gapRun, lang));
  if (directSection) blocks.push(directSection);
  return blocks.join('\n\n');
}

function clipHeadTail(text: string, maxChars: number, headRatio = 0.25): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  if (maxChars <= 6) return text.slice(text.length - maxChars);
  const marker = '\n…\n';
  const budget = Math.max(0, maxChars - marker.length);
  const head = Math.floor(budget * headRatio);
  const tail = budget - head;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

function allocateStagedBudget(
  slots: readonly StagedTurnSlot[],
  directSection: string | undefined,
  bodyBudget: number,
  lang: SeedLang,
): {
  body: string;
  totalBodyChars: number;
  truncated: boolean;
  turnCount: number;
  droppedTurnCount: number;
  clippedTurnCount: number;
  statusById: Record<string, StagedTurnBudgetStatus>;
} {
  const fullAllocs: StagedTurnAlloc[] = slots.map((s) => ({
    userText: s.userPart,
    assistantText: s.assistantPart,
    clipped: false,
  }));
  const fullBody = renderStagedBody(slots, fullAllocs, directSection, lang);
  const totalBodyChars = fullBody.length;
  if (totalBodyChars <= bodyBudget) {
    const statusById: Record<string, StagedTurnBudgetStatus> = {};
    for (const s of slots) statusById[s.id] = 'kept';
    return {
      body: fullBody,
      totalBodyChars,
      truncated: false,
      turnCount: slots.length,
      droppedTurnCount: 0,
      clippedTurnCount: 0,
      statusById,
    };
  }

  const n = slots.length;
  const allocs: StagedTurnAlloc[] = slots.map(() => ({
    userText: '',
    assistantText: '',
    clipped: false,
  }));
  const fits = (idx: number, next: StagedTurnAlloc, limit: number): boolean => {
    const prev = allocs[idx]!;
    allocs[idx] = next;
    const len = renderStagedBody(slots, allocs, directSection, lang).length;
    allocs[idx] = prev;
    return len <= limit;
  };
  const tryCommit = (idx: number, next: StagedTurnAlloc, limit = bodyBudget): boolean => {
    if (!fits(idx, next, limit)) return false;
    allocs[idx] = next;
    return true;
  };
  const clipSlotToFit = (idx: number, text: string, headRatio: number): string => {
    let lo = 0;
    let hi = text.length;
    let best = '';
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cand = clipHeadTail(text, mid, headRatio);
      if (fits(idx, { userText: cand, assistantText: '', clipped: true }, bodyBudget)) {
        best = cand;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  };

  // 超预算时为首轮锚点预留小额空间（≤2,500 且 ≤预算 15%），避免超长第 1 轮吞掉大半预算。
  const headCap = bodyBudget >= 400 ? Math.min(STAGED_HEAD_ANCHOR_MAX, Math.floor(bodyBudget * 0.15)) : 0;
  const headReserve =
    n > 1 && headCap > 0 && slots[0]!.userPart
      ? Math.min(slots[0]!.userPart.length, headCap) + formatStagedGap(1, lang).length + 4
      : 0;

  // P1：从末尾向前保连续的「提问 + 助手方案」成对窗口。
  for (let i = n - 1; i >= 0; i -= 1) {
    const s = slots[i]!;
    const pair: StagedTurnAlloc = { userText: s.userPart, assistantText: s.assistantPart, clipped: false };
    const limit = i > 0 ? Math.max(0, bodyBudget - headReserve) : bodyBudget;
    if (tryCommit(i, pair, limit)) continue;
    // 若最后 1 轮本身超预算，先放宽 headReserve 再逐级保尾裁剪，确保末轮不至于整轮消失。
    if (i === n - 1) {
      if (tryCommit(i, pair, bodyBudget)) break;
      if (s.userPart && s.assistantPart && tryCommit(i, { userText: s.userPart, assistantText: '', clipped: true })) {
        let lo = 0;
        let hi = s.assistantPart.length;
        let best = '';
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const cand = clipHeadTail(s.assistantPart, mid, 0.25);
          if (fits(i, { userText: s.userPart, assistantText: cand, clipped: true }, bodyBudget)) {
            best = cand;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (best) allocs[i] = { userText: s.userPart, assistantText: best, clipped: true };
      } else if (s.userPart) {
        const cand = clipSlotToFit(i, s.userPart, 0.25);
        if (cand) allocs[i] = { userText: cand, assistantText: '', clipped: true };
      } else if (s.assistantPart) {
        const cand = clipSlotToFit(i, s.assistantPart, 0.25);
        if (cand) allocs[i] = { userText: '', assistantText: cand, clipped: true };
      }
    }
    break;
  }

  // P2：首轮锚点（限额保留开场目标与尾部约束，70% 头 + 30% 尾）。
  if (n > 1 && headCap > 0 && !allocs[0]!.userText && !allocs[0]!.assistantText && slots[0]!.userPart) {
    const rawHead = slots[0]!.userPart;
    if (rawHead.length <= headCap) {
      tryCommit(0, { userText: rawHead, assistantText: '', clipped: false });
    } else {
      const clippedHead = clipHeadTail(rawHead, headCap, 0.7);
      tryCommit(0, { userText: clippedHead, assistantText: '', clipped: true });
    }
  }

  // P3：用户显式点开的助手方案（从新到旧优先保住）。
  for (let i = n - 1; i >= 0; i -= 1) {
    const s = slots[i]!;
    if (!s.explicitAssistant || !s.assistantPart || allocs[i]!.assistantText) continue;
    const nextUser = allocs[i]!.userText || s.userPart;
    const nextClipped = allocs[i]!.userText ? allocs[i]!.clipped : false;
    tryCommit(i, { userText: nextUser, assistantText: s.assistantPart, clipped: nextClipped });
  }

  // P4：中段轮次提问优先（从新到旧尽力装填）。
  for (let i = n - 1; i >= 0; i -= 1) {
    const s = slots[i]!;
    if (!s.userPart || allocs[i]!.userText) continue;
    tryCommit(i, { ...allocs[i]!, userText: s.userPart });
  }

  // P5：仍有剩余预算时，从新到旧补足其余助手回复。
  for (let i = n - 1; i >= 0; i -= 1) {
    const s = slots[i]!;
    if (!s.assistantPart || allocs[i]!.assistantText) continue;
    tryCommit(i, { ...allocs[i]!, assistantText: s.assistantPart });
  }

  let body = renderStagedBody(slots, allocs, directSection, lang);
  if (body.length > bodyBudget) {
    const fallbackGap = n > 0 ? formatStagedGap(n, lang) : '';
    body = fallbackGap && fallbackGap.length <= bodyBudget ? fallbackGap : body.slice(0, bodyBudget);
  }

  const statusById: Record<string, StagedTurnBudgetStatus> = {};
  let turnCount = 0;
  let droppedTurnCount = 0;
  let clippedTurnCount = 0;
  for (let i = 0; i < n; i += 1) {
    const s = slots[i]!;
    const a = allocs[i]!;
    if (!a.userText && !a.assistantText) {
      statusById[s.id] = 'omitted';
      droppedTurnCount += 1;
    } else if (
      a.clipped ||
      (s.userPart && !a.userText) ||
      (s.assistantPart && !a.assistantText)
    ) {
      statusById[s.id] = 'clipped';
      turnCount += 1;
      clippedTurnCount += 1;
    } else {
      statusById[s.id] = 'kept';
      turnCount += 1;
    }
  }

  return {
    body,
    totalBodyChars,
    truncated: true,
    turnCount,
    droppedTurnCount,
    clippedTurnCount,
    statusById,
  };
}

/** 分阶段模式预览预算估算（与 `buildStagedTranscript` 共用同一分配器；返回未钳位真实字数及逐轮状态）。 */
export function estimateStagedSeedBudget(
  items: readonly RaceSeedItem[],
  lang: SeedLang,
  mode: 'user-only' | 'conversation',
): StagedSeedBudgetEstimate {
  const slots: StagedTurnSlot[] = [];
  let turnNum = 0;
  for (const it of items) {
    if (!it.checked) continue;
    const text = it.text.trim();
    const userPart = !it.isRaceResult && text
      ? `${lang === 'en' ? `[Turn ${turnNum + 1} · Historical User Request]` : `[第 ${turnNum + 1} 轮 · 历史用户提问]`}\n${text}`
      : '';
    let assistantPart = '';
    if (mode === 'conversation' && it.includeAssistant !== false && it.assistantText?.trim()) {
      const clean = stripInvolvedFilesLines(it.assistantText);
      if (clean) {
        if (it.isRaceResult) {
          if (it.hasRaceFinalPlan) {
            const label =
              lang === 'en'
                ? `[Turn ${turnNum + 1} · Historical Race Result]`
                : `[第 ${turnNum + 1} 轮 · 历史赛马交付卡]`;
            assistantPart = `${label}\n${clean}`;
          }
        } else {
          const label =
            lang === 'en' ? `[Turn ${turnNum + 1} · Prior Assistant Analysis]` : `[第 ${turnNum + 1} 轮 · 前任助手分析]`;
          assistantPart = `${label}\n${clean}`;
        }
      }
    }
    if (userPart || assistantPart) {
      slots.push({
        id: it.id,
        userPart,
        assistantPart,
        explicitAssistant: Boolean(
          mode === 'conversation' &&
          it.includeAssistant === true &&
          assistantPart &&
          it.assistantIsolationSource !== 'default',
        ),
      });
      turnNum += 1;
    }
  }
  if (slots.length === 0) {
    return {
      rawChars: 0,
      channelBMax: STAGED_CHANNEL_B_MAX,
      channelAMax: STAGED_CHANNEL_A_MAX,
      exceedsChannelB: false,
      exceedsChannelA: false,
      omittedCount: 0,
      clippedCount: 0,
      statusById: {},
    };
  }
  const bodyBudgetB = Math.max(0, STAGED_CHANNEL_B_MAX - STAGED_TAG_OVERHEAD);
  const alloc = allocateStagedBudget(slots, undefined, bodyBudgetB, lang);
  const rawChars = STAGED_TAG_OVERHEAD + alloc.totalBodyChars;
  return {
    rawChars,
    channelBMax: STAGED_CHANNEL_B_MAX,
    channelAMax: STAGED_CHANNEL_A_MAX,
    exceedsChannelB: rawChars > STAGED_CHANNEL_B_MAX,
    exceedsChannelA: rawChars > STAGED_CHANNEL_A_MAX,
    omittedCount: alloc.droppedTurnCount,
    clippedCount: alloc.clippedTurnCount,
    statusById: alloc.statusById,
  };
}

/** 分阶段模式预览字符估算（未钳位真实估算字符数）。 */
export function estimateStagedSeedChars(
  items: readonly RaceSeedItem[],
  lang: SeedLang,
  mode: 'user-only' | 'conversation',
): number {
  return estimateStagedSeedBudget(items, lang, mode).rawChars;
}
const INVOLVED_FILES_LINE_RE = /^(?:涉及文件[:：]|Files:\s).*$/i;

function stripInvolvedFilesLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !INVOLVED_FILES_LINE_RE.test(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function approxCharCount(text: string): number {
  return text.replace(/\s+/g, '').length;
}

/** 生成 16 位随机 hex nonce（64-bit，纯 Web Crypto，零 Node crypto 依赖；缺失时抛错）。 */
export function generateStagedNonce(): string {
  const c = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
  if (!c?.getRandomValues) {
    throw new Error('crypto.getRandomValues is required to generate staged context nonce');
  }
  const bytes = new Uint8Array(8);
  c.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 不可逆转义正文里与外层随机 nonce 同名的开/闭标签（含属性变体），防止提示词边界逃逸。 */
export function escapeNonceClosingTag(text: string, tagName: string): string {
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`<\\s*(/)?\\s*${escapedTag}(?:\\s[^>]*)?>`, 'gi'), (_m, slash?: string) =>
    slash ? '[REDACTED-CLOSE-TAG]' : '[REDACTED-OPEN-TAG]',
  );
}

/** 轻量稳定 FNV-1a 64-bit 转 hex 短哈希（零 Node 依赖，供 shared 与无头 hook 通用）。 */
export function shortStableHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

// ------------------------------------------------ 1. 行内视图投影（SSOT）

export type SeedTurnAssistantState = 'none' | 'included' | 'isolated-default' | 'isolated-manual';

export interface SeedTurnRowView {
  readonly assistantState: SeedTurnAssistantState;
  readonly hasAssistant: boolean;
  readonly previewSummary: string;
  readonly previewBody: string;
  readonly ariaLabel: string;
}

/** 仅凭 `RaceSeedItem` 确定性派生轮次行开关态、灰字预览与无障碍标签。 */
export function projectSeedTurnRowView(item: RaceSeedItem, lang: SeedLang = 'zh'): SeedTurnRowView {
  const rawBody = item.assistantText ? stripInvolvedFilesLines(item.assistantText) : '';
  const hasAssistant = Boolean(item.assistantText?.trim());
  let assistantState: SeedTurnAssistantState = 'none';
  if (hasAssistant) {
    if (item.includeAssistant === false) {
      assistantState = item.assistantIsolationSource === 'default' ? 'isolated-default' : 'isolated-manual';
    } else {
      assistantState = 'included';
    }
  }
  const chars = approxCharCount(rawBody);
  let previewSummary = '';
  if (hasAssistant) {
    if (item.hasWriteTools) {
      const files = item.writeFileCount ?? 0;
      if (files > 0) {
        previewSummary =
          lang === 'en'
            ? `Edited ${files} file${files > 1 ? 's' : ''} · ~${chars} chars`
            : `改了 ${files} 个文件 · 约 ${chars} 字`;
      } else {
        previewSummary = lang === 'en' ? `Contains code edits · ~${chars} chars` : `含代码修改 · 约 ${chars} 字`;
      }
    } else {
      previewSummary = lang === 'en' ? `~${chars} chars` : `约 ${chars} 字`;
    }
  }
  const stateText =
    assistantState === 'included'
      ? lang === 'en'
        ? 'reply included'
        : '含助手回复'
      : assistantState === 'isolated-default'
        ? lang === 'en'
          ? 'reply isolated by default'
          : '默认隔离助手回复'
        : assistantState === 'isolated-manual'
          ? lang === 'en'
            ? 'reply manually isolated'
            : '已手动隔离助手回复'
          : '';
  const ariaLabel = previewSummary
    ? `${previewSummary}${stateText ? ` · ${stateText}` : ''}`
    : stateText;
  return {
    assistantState,
    hasAssistant,
    previewSummary,
    previewBody: rawBody,
    ariaLabel,
  };
}

// -------------------------------------- 2. 第三人称参考数据块序列化器（SSOT）

export interface StagedTranscriptInput {
  /** 宿主原始消息列表（严格剥离 tool_call / permission / system / error / 涉及文件行）。 */
  messages: readonly SeedSourceMessage[];
  /** 已勾选的用户轮次 id（按时间正序保留）。 */
  includedIds: readonly string[];
  /** 用户显式保留助手回复的轮次 id（优先级最高）。 */
  includeAssistantIds?: ReadonlySet<string>;
  /** 用户手动剥离助手回复的轮次 id（通道 A 永不回填）。 */
  stripAssistantIds?: ReadonlySet<string>;
  /** 系统按默认策略隔离助手回复的轮次 id（通道 A 按 4 条件定向回填实施汇报）。 */
  defaultStrippedIds?: ReadonlySet<string>;
  /** 助手正文隔离总策略（exclude-all = 仅用户要求；include-all = 解除默认隔离；default-isolated = 维持逐轮分层）。 */
  assistantPolicy?: RaceAssistantPolicy;
  /** 用户在编辑器中改写过的轮次文本。 */
  editedTexts?: Readonly<Record<string, string>>;
  /** 与有序 `RaceAttachmentManifest` 对齐的每轮图片序号（`[图 N]`）。 */
  imageIndicesByTurn?: ReadonlyMap<string, readonly number[]>;
  /** 本次直传图片在 `RaceAttachmentManifest` 中的有序编号（`[图 N]`）。 */
  directImageIndices?: readonly number[];
  /** 输出语言。 */
  lang?: SeedLang;
  /** 字符预算（通道 B 默认 24_000；通道 A 默认 48_000）。 */
  maxChars?: number;
  /** 通道用途：`'channel-a'` 允许对符合 4 条件的 defaultStripped 轮回填最后一条实施汇报。 */
  channel?: 'channel-a' | 'channel-b';
  /** 可注入随机 nonce（测试确定性用；缺省现场生成 8 位 hex）。 */
  nonce?: string;
}

export interface StagedTranscriptResult {
  readonly block: string;
  /** 实际保留进包的轮数（含部分截断，不含被完整省略的轮次）。 */
  readonly turnCount: number;
  /** 被完整省略的轮数。 */
  readonly droppedTurnCount: number;
  /** 被部分截断（首轮限额/单轮超长/只留提问未留回复）的轮数。 */
  readonly clippedTurnCount: number;
  /** 未截断时的估算字符总数（含外层标签）。 */
  readonly totalChars: number;
  readonly nonce: string;
  readonly tagName: string;
  readonly truncated: boolean;
  readonly contentHash: string;
}

interface ParsedTurnBlock {
  id: string;
  userText: string;
  isRaceResult: boolean;
  raceStatus?: string;
  raceFinalPlan?: string;
  assistantTexts: string[];
  askUserQa: string[];
}

function formatHistoricalRaceStatus(
  m: SeedSourceMessage,
  lang: SeedLang,
): { status: string; hasFinalPlan: boolean; finalPlan: string } {
  const race = m.raceResult;
  if (!race) return { status: '', hasFinalPlan: false, finalPlan: '' };
  const finalPlan = (race.finalPlan ?? '').trim();
  const delivered = race.delivered !== false;
  const overridden = isRaceResultOverridden({
    delivered,
    overridden: race.overridden,
    auditPassed: race.auditPassed,
    auditStatus: race.auditStatus,
    deliveryKind: race.deliveryKind,
  });
  let status: string;
  if (race.deliveryKind === 'plan') {
    status = lang === 'en' ? (delivered ? 'Plan finalized' : 'Not finalized') : delivered ? '方案已定稿' : '未完成';
  } else if (!delivered) {
    status =
      lang === 'en'
        ? race.auditStatus === 'not_run'
          ? 'Not audited · Not delivered'
          : 'Not delivered'
        : race.auditStatus === 'not_run'
          ? '未审计 · 未交付'
          : '未交付';
  } else if (overridden) {
    status = lang === 'en' ? 'Audit failed · manual override' : '审计未通过 · 人工放行';
  } else {
    status = lang === 'en' ? 'Delivered' : '已交付';
  }
  return { status, hasFinalPlan: Boolean(finalPlan), finalPlan };
}

const ASK_USER_SENTINEL_IDS = new Set(['__note__', CANCELLED_INTERACTION_OPTION_ID, '__other__', '__back__']);

function extractAnsweredAskUser(m: SeedSourceMessage, lang: SeedLang): string | null {
  const q = typeof m.question === 'string' ? m.question.trim() : '';
  if (!q) return null;
  const options = Array.isArray(m.options) ? m.options : [];
  const labelOf = (optId: string): string => {
    const matched = options.find((o) => o && o.optionId === optId);
    return matched && typeof matched.name === 'string' && matched.name.trim() ? matched.name.trim() : optId;
  };
  const selectedIds: string[] = [];
  if (Array.isArray(m.answeredOptionIds) && m.answeredOptionIds.length > 0) {
    for (const id of m.answeredOptionIds) {
      const trimmed = typeof id === 'string' ? id.trim() : '';
      if (trimmed && !ASK_USER_SENTINEL_IDS.has(trimmed) && !selectedIds.includes(trimmed)) {
        selectedIds.push(trimmed);
      }
    }
  } else if (typeof m.answeredOptionId === 'string') {
    const trimmed = m.answeredOptionId.trim();
    if (trimmed && !ASK_USER_SENTINEL_IDS.has(trimmed)) {
      selectedIds.push(trimmed);
    }
  }
  const parts: string[] = selectedIds.map(labelOf).filter(Boolean);
  const note = typeof m.answeredNote === 'string' ? m.answeredNote.trim() : '';
  if (note && !parts.includes(note)) parts.push(note);
  const a = parts.join(lang === 'en' ? ', ' : '、').trim();
  if (!a) return null;
  return lang === 'en' ? `Clarification Q: ${q}\nUser Answer: ${a}` : `澄清提问：${q}\n用户回答：${a}`;
}

function collectTurnBlocks(
  messages: readonly SeedSourceMessage[],
  includedIds: readonly string[],
  editedTexts: Readonly<Record<string, string>> | undefined,
  lang: SeedLang,
): ParsedTurnBlock[] {
  const included = new Set(includedIds);
  const seenUserTexts = new Set<string>();
  const turns: ParsedTurnBlock[] = [];
  let current: ParsedTurnBlock | null = null;
  let currentTurnId: number | undefined;

  for (const m of messages) {
    if (m.kind === 'race_result' && !isRaceSeedSelectableMessage(m)) continue;
    if (m.kind === 'user' || m.kind === 'race_result') {
      current = null;
      currentTurnId = undefined;
      if (!included.has(m.id)) continue;
      const raceMeta = m.raceResult ? formatHistoricalRaceStatus(m, lang) : undefined;
      const hasEdited = editedTexts?.[m.id] !== undefined;
      const isDerivedRacePrompt = Boolean(m.raceResult?.promptDerived) && !hasEdited;
      const baseText = (
        hasEdited
          ? (editedTexts?.[m.id] ?? '')
          : isDerivedRacePrompt
            ? ''
            : (m.kind === 'race_result' ? m.raceResult?.prompt : undefined) ?? m.text ?? ''
      ).trim();
      const hasAttachments = Boolean(
        m.attachments?.length || (m.imageCount ?? 0) > 0 || (m.documentCount ?? 0) > 0,
      );
      if (m.raceResult && !hasEdited && !raceMeta?.hasFinalPlan && !hasAttachments) {
        if (isDerivedRacePrompt || !baseText || seenUserTexts.has(baseText)) {
          continue;
        }
      }
      if (!baseText && !hasAttachments && !raceMeta?.hasFinalPlan) {
        continue;
      }
      if (baseText && (!m.raceResult || hasEdited)) {
        seenUserTexts.add(baseText);
      }
      current = {
        id: m.id,
        userText: baseText,
        isRaceResult: Boolean(m.raceResult),
        raceStatus: raceMeta?.status,
        raceFinalPlan: raceMeta?.hasFinalPlan ? raceMeta.finalPlan : undefined,
        assistantTexts: [],
        askUserQa: [],
      };
      currentTurnId = m.turnId;
      turns.push(current);
      continue;
    }
    if (!current) continue;
    if (
      currentTurnId !== undefined &&
      m.turnId !== undefined &&
      currentTurnId > 0 &&
      m.turnId > 0 &&
      m.turnId !== currentTurnId
    ) {
      current = null;
      continue;
    }
    if (m.kind === 'text') {
      if (m.streaming) continue;
      const raw = (m.text ?? '').trim();
      if (!raw || isCompactionNotice(raw)) continue;
      if (!m.planDoc && (isEngineBookkeepingText(raw) || isFenceOnlyText(raw))) continue;
      const cleaned = stripInvolvedFilesLines(raw);
      if (cleaned) current.assistantTexts.push(cleaned);
      continue;
    }
    if (m.kind === 'ask_user') {
      const qa = extractAnsweredAskUser(m, lang);
      if (qa) current.askUserQa.push(qa);
    }
    // 严格剥离 tool_call / permission / system / error / thinking / turn_end
  }

  return turns;
}

/** 构造统一第三人称结构化参考数据块（通道 A 与通道 B 共享协议）。 */
export function buildStagedTranscript(input: StagedTranscriptInput): StagedTranscriptResult {
  const lang = input.lang ?? 'zh';
  const channel = input.channel ?? 'channel-b';
  const maxChars = input.maxChars ?? (channel === 'channel-a' ? STAGED_CHANNEL_A_MAX : STAGED_CHANNEL_B_MAX);
  const nonce = input.nonce ?? generateStagedNonce();
  const tagName = channel === 'channel-a' ? `transcript-${nonce}` : `originating_conversation-${nonce}`;
  const turns = collectTurnBlocks(input.messages, input.includedIds, input.editedTexts, lang);

  if (turns.length === 0 && !input.directImageIndices?.length) {
    return {
      block: '',
      turnCount: 0,
      droppedTurnCount: 0,
      clippedTurnCount: 0,
      totalChars: 0,
      nonce,
      tagName,
      truncated: false,
      contentHash: shortStableHash(''),
    };
  }

  const openTag = `<${tagName}>`;
  const closeTag = `</${tagName}>`;
  const overhead = openTag.length + closeTag.length + 2;
  const bodyBudget = Math.max(0, maxChars - overhead);

  const includeSet = input.includeAssistantIds;
  const stripSet = input.stripAssistantIds;
  const defaultStripSet = input.defaultStrippedIds;
  const excludeAll = input.assistantPolicy === 'exclude-all';
  const includeAll = input.assistantPolicy === 'include-all';
  const resolveTurnVisibility = (id: string): { manuallyStripped: boolean; defaultStripped: boolean; explicitlyIncluded: boolean } => {
    if (excludeAll) return { manuallyStripped: true, defaultStripped: false, explicitlyIncluded: false };
    const explicitlyIncluded = includeSet?.has(id) === true;
    const manuallyStripped = !explicitlyIncluded && stripSet?.has(id) === true;
    const defaultStripped =
      !includeAll && !explicitlyIncluded && !manuallyStripped && defaultStripSet?.has(id) === true;
    return { manuallyStripped, defaultStripped, explicitlyIncluded };
  };
  // 计算最后一个确实会被输出的后续轮次下标（排除无正文/无图/被剥离的空赛马末轮）
  let lastEmittableIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i]!;
    const hasImg = (input.imageIndicesByTurn?.get(t.id)?.length ?? 0) > 0;
    const hasUser = Boolean(t.userText || hasImg || !t.isRaceResult);
    const hasQa = t.askUserQa.length > 0;
    const { manuallyStripped: manStrip, defaultStripped: defStrip } = resolveTurnVisibility(t.id);
    const hasVisibleRaceCard = t.isRaceResult && !manStrip && !defStrip && Boolean(t.raceFinalPlan);
    const hasVisibleAssistant = !manStrip && !defStrip && t.assistantTexts.length > 0;
    if (hasUser || hasQa || hasVisibleRaceCard || hasVisibleAssistant) {
      lastEmittableIdx = i;
      break;
    }
  }

  const slots: StagedTurnSlot[] = [];
  let turnSeq = 0;
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i]!;
    const turnNum = turnSeq + 1;
    const imgNums = input.imageIndicesByTurn?.get(t.id) ?? [];
    const imgSuffix = imgNums.length
      ? ' ' + imgNums.map((n) => (lang === 'en' ? `[Image ${n}]` : `[图 ${n}]`)).join(' ')
      : '';
    const userLabel =
      lang === 'en'
        ? `[Turn ${turnNum} · Historical User Request]`
        : `[第 ${turnNum} 轮 · 历史用户提问]`;
    const userParts: string[] = [];
    if (t.userText || imgSuffix || !t.isRaceResult) {
      const safeUser = escapeNonceClosingTag(t.userText || (imgSuffix ? '' : '—'), tagName);
      userParts.push(`${userLabel}${imgSuffix}${safeUser ? `\n${safeUser}` : ''}`);
    }
    if (t.askUserQa.length > 0) {
      userParts.push(...t.askUserQa.map((qa) => escapeNonceClosingTag(qa, tagName)));
    }

    const { manuallyStripped, defaultStripped, explicitlyIncluded } = resolveTurnVisibility(t.id);
    const assistantParts: string[] = [];

    // 历史赛马交付卡：无 finalPlan 时绝不回落 auditSummary
    if (t.isRaceResult && !manuallyStripped && !defaultStripped) {
      if (t.raceFinalPlan) {
        const cardLabel =
          lang === 'en'
            ? `[Turn ${turnNum} · Historical Race Result (${t.raceStatus ?? 'Delivered'})]`
            : `[第 ${turnNum} 轮 · 历史赛马交付卡（${t.raceStatus ?? '已交付'}）]`;
        assistantParts.push(`${cardLabel}\n${escapeNonceClosingTag(t.raceFinalPlan, tagName)}`);
      }
    }

    if (!manuallyStripped && !defaultStripped && t.assistantTexts.length > 0) {
      const aLabel =
        lang === 'en'
          ? `[Turn ${turnNum} · Prior Assistant Analysis]`
          : `[第 ${turnNum} 轮 · 前任助手分析]`;
      assistantParts.push(`${aLabel}\n${escapeNonceClosingTag(t.assistantTexts.join('\n\n'), tagName)}`);
    } else if (
      channel === 'channel-a' &&
      defaultStripped &&
      i < lastEmittableIdx &&
      t.assistantTexts.length > 0
    ) {
      // 通道 A 定向回填 4 条件：defaultStripped + 非手动剥离 + 后跟 ≥1 个已勾选可输出轮 + 非末轮
      const lastText = t.assistantTexts[t.assistantTexts.length - 1]!;
      const clipped = clipHeadTail(lastText, STAGED_BACKFILL_REPORT_MAX, 0.25);
      const rLabel =
        lang === 'en'
          ? `[Turn ${turnNum} · Prior Assistant Implementation Report (for resolving follow-up user replies only)]`
          : `[第 ${turnNum} 轮 · 前任助手实施汇报（仅供解析后续用户回应）]`;
      assistantParts.push(`${rLabel}\n${escapeNonceClosingTag(clipped, tagName)}`);
    }

    if (userParts.length > 0 || assistantParts.length > 0) {
      slots.push({
        id: t.id,
        userPart: userParts.join('\n\n'),
        assistantPart: assistantParts.join('\n\n'),
        explicitAssistant: explicitlyIncluded && assistantParts.length > 0,
      });
      turnSeq += 1;
    }
  }

  if (slots.length === 0 && !input.directImageIndices?.length) {
    return {
      block: '',
      turnCount: 0,
      droppedTurnCount: 0,
      clippedTurnCount: 0,
      totalChars: 0,
      nonce,
      tagName,
      truncated: false,
      contentHash: shortStableHash(''),
    };
  }

  const directSection = input.directImageIndices?.length
    ? `${lang === 'en' ? '[Direct Attached Images]' : '[本次直传附图]'}\n${input.directImageIndices
        .map((n) => (lang === 'en' ? `[Image ${n}]` : `[图 ${n}]`))
        .join(' ')}`
    : undefined;

  const alloc = allocateStagedBudget(slots, directSection, bodyBudget, lang);
  const block = `${openTag}\n${alloc.body}\n${closeTag}`;
  return {
    block,
    turnCount: alloc.turnCount,
    droppedTurnCount: alloc.droppedTurnCount,
    clippedTurnCount: alloc.clippedTurnCount,
    totalChars: overhead + alloc.totalBodyChars,
    nonce,
    tagName,
    truncated: alloc.truncated,
    contentHash: shortStableHash(block),
  };
}

// ------------------------- 3. 提炼草稿清洗与 ## 待确认项 三层解析（SSOT）

const PENDING_HEADING_RE = /^##\s*(?:待确认项|待确认|Open Questions?|Pending Confirmations?|To Confirm)\s*$/i;
const EMPTY_NONE_LINE_RE = /^[-*•]?\s*(?:无|暂无|无待确认项|none|n\/a)\s*[。.]?$/i;
const CHECKED_ITEM_RE = /^[-*•]\s*\[[xX]\]\s*/;
const BULLET_ITEM_RE = /^(?:[-*•]|\d+[.)、])\s+\S/;
const HEADING_VARIANT_MAP: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^##\s*(?:目标|任务目标|需求目标|Goal|Objectives?)\s*$/i, '## 目标', '## Goal'],
  [/^##\s*(?:范围与约束|约束与明确不做项|约束与不做的事|约束条件|Scope\s*&\s*Constraints|Constraints)\s*$/i, '## 范围与约束', '## Scope & Constraints'],
  [/^##\s*(?:关键要求|已确认的需求与方案|功能要求|核心需求|Key Requirements?|Confirmed Requirements?(?:\s*&\s*Plan)?|Requirements?)\s*$/i, '## 关键要求', '## Key Requirements'],
  [/^##\s*(?:验收标准|验收条件|Acceptance Criteria)\s*$/i, '## 验收标准', '## Acceptance Criteria'],
  [/^##\s*(?:待确认项|待确认|Open Questions?|Pending Confirmations?|To Confirm)\s*$/i, '## 待确认项', '## Open Questions'],
];

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
/** 内部提示词/转录封装标签（仅匹配 ≥6 位 hex nonce 的独立封装块，避免误伤普通 HTML/JSX 标签）。 */
const INTERNAL_NONCE_TAG_PATTERN =
  '(?:transcript|originating_conversation|user_prefix|previous_draft|user_edits)-[0-9a-f]{6,}';
const INTERNAL_NONCE_OPEN_LINE_RE = new RegExp(`^<(${INTERNAL_NONCE_TAG_PATTERN})(?:\\s[^>]*)?>$`, 'i');
const INTERNAL_NONCE_CLOSE_LINE_RE = new RegExp(`^<\\/(?:${INTERNAL_NONCE_TAG_PATTERN})(?:\\s[^>]*)?>$`, 'i');
const INTERNAL_NONCE_INLINE_BLOCK_LINE_RE = new RegExp(
  `^<(${INTERNAL_NONCE_TAG_PATTERN})(?:\\s[^>]*)?>.*<\\/\\1(?:\\s[^>]*)?>$`,
  'i',
);
/** 紧邻内部封装标签之前的提示词引导标签行（中文/英文）。 */
const INTERNAL_BLOCK_PREAMBLE_RE =
  /^(?:用户手写主框前缀|上一版提炼草稿|用户在草稿块内的手改内容|User-authored prompt prefix|Previous distilled draft|User inline edits inside the previous draft)[^\n]*[:：]$/;

function updateFenceState(
  line: string,
  state: { char: string; len: number } | null,
): { char: string; len: number } | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return state;
  const marker = m[1]!;
  if (!state) return { char: marker[0]!, len: marker.length };
  if (marker[0] === state.char && marker.length >= state.len && line.trim().slice(marker.length).trim() === '') {
    return null;
  }
  return state;
}

/** 纯字符偏移定位 `## 待确认项` 章节范围（零 DOM 依赖，跳过代码围栏，保持原串 CRLF/LF 偏移）。 */
export function findPendingConfirmRange(text: string): { start: number; end: number } | null {
  let pos = 0;
  let fence: { char: string; len: number } | null = null;
  let sectionStart = -1;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const rawLineEnd = nl === -1 ? text.length : nl;
    const lineEnd = rawLineEnd > pos && text.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    const line = text.slice(pos, lineEnd);
    const nextFence = updateFenceState(line, fence);
    if (nextFence !== fence) {
      fence = nextFence;
    } else if (!fence) {
      const trimmed = line.trim();
      if (sectionStart === -1 && PENDING_HEADING_RE.test(trimmed)) {
        sectionStart = pos;
      } else if (sectionStart !== -1 && /^##\s+\S/.test(trimmed)) {
        return { start: sectionStart, end: pos };
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return sectionStart === -1 ? null : { start: sectionStart, end: text.length };
}

/** 统计未消解的 `## 待确认项` 条数（忽略围栏、`- 无`、`- [x]`；纯段落至少计 1）。 */
export function countPendingConfirmItems(text: string): number {
  const normalized = text.replace(/\r\n/g, '\n');
  const range = findPendingConfirmRange(normalized);
  if (!range) return 0;
  const section = normalized.slice(range.start, range.end);
  const lines = section.split('\n').slice(1);
  let fence: { char: string; len: number } | null = null;
  let bulletCount = 0;
  let hasParagraph = false;
  for (const raw of lines) {
    const nextFence = updateFenceState(raw, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    const trimmed = raw.trim();
    if (fence || !trimmed || EMPTY_NONE_LINE_RE.test(trimmed)) continue;
    if (CHECKED_ITEM_RE.test(trimmed)) continue;
    if (BULLET_ITEM_RE.test(trimmed)) {
      bulletCount += 1;
    } else if (!/^[-*•]\s*$/.test(trimmed)) {
      hasParagraph = true;
    }
  }
  return bulletCount > 0 ? bulletCount : hasParagraph ? 1 : 0;
}

export interface NormalizedDistilledSpec {
  readonly spec: string;
  readonly specHash: string;
  readonly warnings: string[];
  readonly pendingCount: number;
  readonly validHeading: boolean;
}

function parseDistilledSections(
  text: string,
  lang: SeedLang,
): Array<{ heading: string; body: string[]; isPending: boolean }> {
  const lines = text.split('\n');
  const sections: Array<{ heading: string; body: string[]; isPending: boolean }> = [];
  let current: { heading: string; body: string[]; isPending: boolean } | null = null;
  let fence: { char: string; len: number } | null = null;
  let skipInternalTag: string | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (skipInternalTag) {
      const closeRe = new RegExp(`^<\\/${skipInternalTag}(?:\\s[^>]*)?>$`, 'i');
      if (closeRe.test(trimmed)) skipInternalTag = null;
      continue;
    }
    const nextFence = updateFenceState(rawLine, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      if (current) current.body.push(rawLine);
      continue;
    }
    if (!fence) {
      const popPreambleIfMatched = (): void => {
        if (!current) return;
        while (current.body.length > 0 && current.body[current.body.length - 1]!.trim() === '') {
          current.body.pop();
        }
        const last = current.body[current.body.length - 1]?.trim() ?? '';
        if (INTERNAL_BLOCK_PREAMBLE_RE.test(last)) {
          current.body.pop();
        }
      };
      if (INTERNAL_NONCE_INLINE_BLOCK_LINE_RE.test(trimmed)) {
        popPreambleIfMatched();
        continue;
      }
      const openMatch = INTERNAL_NONCE_OPEN_LINE_RE.exec(trimmed);
      if (openMatch) {
        skipInternalTag = openMatch[1]!.toLowerCase();
        popPreambleIfMatched();
        continue;
      }
      if (INTERNAL_NONCE_CLOSE_LINE_RE.test(trimmed)) {
        continue;
      }
    }
    if (!fence && /^##\s+/.test(trimmed)) {
      let heading = trimmed;
      const isPending = PENDING_HEADING_RE.test(heading);
      for (const [re, zhH, enH] of HEADING_VARIANT_MAP) {
        if (re.test(heading)) {
          heading = lang === 'en' ? enH : zhH;
          break;
        }
      }
      current = { heading, body: [], isPending };
      sections.push(current);
      continue;
    }
    if (current) {
      // 压平嵌套子项（缩进列表 -> 顶级列表说明行）
      if (!fence && /^\s{2,}[-*•]\s+/.test(rawLine)) {
        current.body.push(rawLine.trimStart());
      } else {
        current.body.push(rawLine);
      }
    }
  }
  return sections;
}

/** 清洗 `## 待确认项` 正文：仅保留围栏外有效列表项（过滤复述的说明段落与噪声）。 */
function filterPendingSectionBody(body: readonly string[]): { lines: string[]; hasBullet: boolean } {
  const lines: string[] = [];
  let fence: { char: string; len: number } | null = null;
  let hasBullet = false;
  for (const rawLine of body) {
    const nextFence = updateFenceState(rawLine, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      lines.push(rawLine);
      continue;
    }
    if (fence) {
      lines.push(rawLine);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed) {
      lines.push(rawLine);
      continue;
    }
    if (EMPTY_NONE_LINE_RE.test(trimmed)) continue;
    if (BULLET_ITEM_RE.test(trimmed)) {
      hasBullet = true;
      lines.push(rawLine);
    }
  }
  return { lines, hasBullet };
}

/** 清洗提炼草稿：剥思考块/外层围栏/开场白/内部封装标签块（围栏感知）、统一二级标题、删空节、压平嵌套并复跑纯净度门槛。 */
export function normalizeDistilledSpec(raw: string, lang: SeedLang = 'zh'): NormalizedDistilledSpec {
  let s = raw.replace(/\r\n/g, '\n');
  s = s.replace(/<(?:think|thought)>[\s\S]*?<\/(?:think|thought)>/gi, '').trim();
  const outerFence = /^(`{3,}|~{3,})(?:markdown|md)?\s*\n([\s\S]*?)\n\1\s*$/i.exec(s);
  if (outerFence) s = outerFence[2]!.trim();

  // 先做围栏感知扫描：若存在围栏外真 `## ` 标题，则自动忽略开场白与前导代码块内的伪 `## `
  let sections = parseDistilledSections(s, lang);
  // 若全文仅被开场白后的整块 markdown 围栏包裹（无围栏外标题），解包该围栏再解析
  if (sections.length === 0) {
    const wrappedAfterPreamble = /(?:^|\n)(`{3,}|~{3,})(?:markdown|md)?\s*\n([\s\S]*?)\n\1\s*$/i.exec(s);
    if (wrappedAfterPreamble) {
      sections = parseDistilledSections(wrappedAfterPreamble[2]!.trim(), lang);
    }
  }

  const keptSections = sections
    .map((sec) => {
      if (!sec.isPending) return sec;
      const filtered = filterPendingSectionBody(sec.body);
      return filtered.hasBullet ? { ...sec, body: filtered.lines } : { ...sec, body: [] };
    })
    .filter((sec) => {
      const nonEmpty = sec.body.map((l) => l.trim()).filter(Boolean);
      if (nonEmpty.length === 0) return false;
      if (nonEmpty.length === 1 && EMPTY_NONE_LINE_RE.test(nonEmpty[0]!)) return false;
      return true;
    });

  const spec = keptSections
    .map((sec) => `${sec.heading}\n${sec.body.join('\n').trim()}`)
    .join('\n\n')
    .trim();

  const warnings: string[] = [];
  if (hasReadOnlyPlanDirective(spec)) {
    warnings.push(
      lang === 'en'
        ? 'Draft contains round-wide read-only planning wording; remove before executing.'
        : '草稿混入规划期整轮只读措辞，执行前建议移除。',
    );
  }
  const vref = findVirtualArtifactRef(spec);
  if (vref) {
    warnings.push(
      lang === 'en'
        ? `Draft references engine-private virtual path (${vref}).`
        : `草稿引用了引擎私有虚拟路径（${vref}）。`,
    );
  }
  const hasSubstantiveSection = keptSections.some((sec) => !sec.isPending);
  const validHeading = /^##\s+\S/.test(spec) && hasSubstantiveSection;
  return {
    spec,
    specHash: shortStableHash(spec),
    warnings,
    pendingCount: countPendingConfirmItems(spec),
    validHeading,
  };
}

// ------------------------------------------- 4. 声明式发令准入（SSOT）

export interface RaceLaunchReadinessInput {
  prompt: string;
  sourcePlan?: string;
  checkedContextCount?: number;
  /** 所选上下文里包含的用户原话轮次计数（`build_audit` 空框仅靠勾选上下文时至少须含 1 条用户原话）。 */
  checkedUserCount?: number;
  /** 是否存在可继承的克隆 sidecar 载荷（含 stagedContextBlock 或 launchSupplement）。 */
  hasCloneBundle?: boolean;
  hostChanges?: { ready: boolean; hasChanges: boolean };
  /** `audit_repair` 空主框且无勾选上下文时，用户是否显式确认「无需求，仅查通用缺陷」。 */
  auditGenericDefectOnly?: boolean;
  /** 仅 planning 模式且 preJudgeMode === 'designate' 时检查策略有效性。 */
  designateInvalid?: boolean;
  /** 是否存在可用的宿主或工作区目录。 */
  hasCwd?: boolean;
}

export type RaceLaunchReadinessReason =
  | 'ok'
  | 'missing_cwd'
  | 'designate_needs_reselect'
  | 'confirm_generic_audit_only'
  | 'missing_input';

export interface RaceLaunchReadinessResult {
  readonly canSubmit: boolean;
  readonly reason: RaceLaunchReadinessReason;
  readonly basis?: 'prompt' | 'sourcePlan' | 'checkedContext' | 'hostChanges' | 'cloneBundle';
}

/** 4 档工作流统一发令准入纯函数（桌面 canSubmit、手机 canSubmit、主进程建场校验同源）。 */
export function evaluateRaceLaunchReadiness(
  mode: RaceWorkflowMode,
  input: RaceLaunchReadinessInput,
): RaceLaunchReadinessResult {
  if (input.hasCwd === false) return { canSubmit: false, reason: 'missing_cwd' };
  const spec = raceFlowSpec(mode);
  if (spec.participatesInPlanning && input.designateInvalid) {
    return { canSubmit: false, reason: 'designate_needs_reselect' };
  }
  if (input.prompt.trim().length > 0) {
    return { canSubmit: true, reason: 'ok', basis: 'prompt' };
  }
  if (input.hasCloneBundle && spec.contextChannel === 'staged-block') {
    return { canSubmit: true, reason: 'ok', basis: 'cloneBundle' };
  }
  let sawUnconfirmedHostChanges = false;
  for (const basis of spec.emptyPromptBasis) {
    if (basis === 'sourcePlan' && input.sourcePlan && input.sourcePlan.trim().length > 0) {
      return { canSubmit: true, reason: 'ok', basis: 'sourcePlan' };
    }
    if (basis === 'checkedContext' && (input.checkedContextCount ?? 0) > 0) {
      if (mode === 'build_audit' && input.checkedUserCount !== undefined && input.checkedUserCount <= 0) {
        continue;
      }
      return { canSubmit: true, reason: 'ok', basis: 'checkedContext' };
    }
    if (basis === 'hostChanges' && input.hostChanges?.ready && input.hostChanges.hasChanges) {
      if (mode === 'audit_repair' && !input.auditGenericDefectOnly) {
        sawUnconfirmedHostChanges = true;
        continue;
      }
      return { canSubmit: true, reason: 'ok', basis: 'hostChanges' };
    }
  }
  if (sawUnconfirmedHostChanges) {
    return { canSubmit: false, reason: 'confirm_generic_audit_only' };
  }
  return { canSubmit: false, reason: 'missing_input' };
}

// ------------------------------------------- 5. 思考档降档 & 标题派生

/** 从低到高有序的 supportedEfforts 中向下退一档；最低或未知时返回 undefined。 */
export function stepDownEffort(
  supportedEfforts: readonly string[],
  currentEffort: string | undefined,
): string | undefined {
  if (supportedEfforts.length < 2) return undefined;
  const idx = currentEffort ? supportedEfforts.indexOf(currentEffort) : supportedEfforts.length - 1;
  if (idx <= 0) return undefined;
  return supportedEfforts[idx - 1];
}

export interface DeriveRaceDisplayPromptOptions {
  mode: RaceWorkflowMode;
  sourcePlan?: string;
  firstCheckedSeedText?: string;
  hasHostChanges?: boolean;
  lang?: SeedLang;
}

/** 空主框发令时单一真源派生展示标题（持久化置 promptDerived: true）。 */
export function deriveRaceDisplayPrompt(opts: DeriveRaceDisplayPromptOptions): string {
  const lang = opts.lang ?? 'zh';
  const src = opts.sourcePlan?.trim();
  if (src) {
    const firstLine = src
      .split('\n')
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find(Boolean);
    if (firstLine) {
      const clipped = firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
      return opts.mode === 'build_audit'
        ? lang === 'en'
          ? `Build & audit: ${clipped}`
          : `执行并审计：${clipped}`
        : lang === 'en'
          ? `Critique: ${clipped}`
          : `审辩方案：${clipped}`;
    }
  }
  const seedHead = opts.firstCheckedSeedText?.trim();
  if (seedHead) {
    const flat = seedHead.replace(/\s+/g, ' ');
    return flat.length > 48 ? `${flat.slice(0, 48)}…` : flat;
  }
  if (opts.mode === 'audit_repair' && opts.hasHostChanges) {
    return lang === 'en' ? 'Audit current workspace changes' : '审计当前工作区改动';
  }
  if (opts.mode === 'build_audit') {
    return lang === 'en' ? 'Build & audit from selected context' : '按所选上下文执行并审计';
  }
  return lang === 'en' ? 'Race from selected context' : '按所选上下文发起赛马';
}

// ------------------------------------------- 6. 提炼流式滚尾预览

/** 单帧预览上限（完整 Unicode 码点，不切断 emoji 代理对）。 */
export const DISTILL_STREAM_PREVIEW_MAX = 120;

/** 结构性噪声行：代码围栏（含语言后缀）/ 分隔线 / 表格分隔 —— 清洗后无信息量。 */
const DISTILL_PREVIEW_FENCE_LINE_RE = /^(?:`{3,}|~{3,})/;
const DISTILL_PREVIEW_RULE_LINE_RE = /^(?:-{3,}|\*{3,}|_{3,}|={3,})$/;
const DISTILL_PREVIEW_TABLE_SEP_LINE_RE = /^\|[\s:|-]*\|$/;
/** 孤立代理项（缓冲尾部被切断的半截 emoji）：直接丢弃，绝不渲染。 */
const LONE_SURROGATE_RE = /^[\uD800-\uDFFF]$/;

/**
 * 提炼流式滚尾预览：把主进程维护的尾部缓冲压成单行可读文本（纯函数，零平台依赖）。
 *
 * 清洗口径与思考行同源（不另起第二份正则）：先过 `stripThinkTagResidue`（防偶发
 * `<think>` 残留），再逐行复用 `cleanLine`（去行首结构符 / 剥 `**` / 压平空白）并
 * 剥行内反引号；结构性噪声行（围栏 / 分隔线 / 表格分隔）整行丢弃，最后按**完整
 * Unicode 码点**取最新尾部 ≤120 字符（新字从右侧推进）。
 *
 * @param rawTail 主进程维护的尾部滚动缓冲（≤400 字符）
 * @returns 单行预览；当前尾部暂无可显示内容（围栏 / 分隔线 / 标题前缀等）时返回空串，
 *          调用方须保留上一帧有效预览（防闪烁）
 */
export function formatDistillStreamPreview(rawTail: string): string {
  if (!rawTail) return '';
  const body = stripThinkTagResidue(rawTail);
  if (!body.trim()) return '';
  const parts: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (
      DISTILL_PREVIEW_FENCE_LINE_RE.test(trimmed) ||
      DISTILL_PREVIEW_RULE_LINE_RE.test(trimmed) ||
      DISTILL_PREVIEW_TABLE_SEP_LINE_RE.test(trimmed)
    ) {
      continue;
    }
    const cleaned = cleanLine(rawLine).replace(/`+/g, '').trim();
    if (cleaned) parts.push(cleaned);
  }
  if (parts.length === 0) return '';
  const flat = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const codePoints = Array.from(flat).filter((ch) => !LONE_SURROGATE_RE.test(ch));
  if (codePoints.length === 0) return '';
  return codePoints.length > DISTILL_STREAM_PREVIEW_MAX
    ? codePoints.slice(-DISTILL_STREAM_PREVIEW_MAX).join('')
    : codePoints.join('');
}
