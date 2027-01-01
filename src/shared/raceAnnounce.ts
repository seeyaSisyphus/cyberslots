/**
 * raceAnnounce — 对话流「已发起赛马」单行居中分割线的清洗与解析真源（双端共用，纯函数）。
 *
 * 目标：
 * 1. 新发起公告写入干净的单行标题（复用 `cleanLine` + `truncateOneLine`，不另起第二套正则）；
 * 2. 跳过文档首行通用章节标题（如 `## 目标` / `## Goal`），避免单行被无意义节标题占满；
 * 3. 自愈历史已落盘的旧格式公告（带 `🏇`、`「…」`、换行、`—— 双方/三方规划中，点输入栏 🏇 进入观战`），
 *    免迁移直接按切引擎同族单行居中分割线展示，并将被清洗掉的多行/完整原文保留在 `detail` 供 `ⓘ` 查看。
 */

import { truncateOneLine } from './text';
import { cleanLine } from './thinkingPreview';
import type { RenderItemOf, StreamMsg } from './turnFold';

/** 新写入「已发起赛马」公告时的标题最大字符数（渲染层再由 CSS truncate 自适应宽度）。 */
export const RACE_ANNOUNCE_PROMPT_MAX = 80;

const FENCE_LINE_RE = /^(?:```|~~~)/;
const RULE_LINE_RE = /^(?:[-*_][ \t]*){3,}$/;
const TABLE_SEP_LINE_RE = /^\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?$/;
const HEADING_LINE_RE = /^[ \t]*#{1,6}[ \t]+/;
const GENERIC_SECTION_HEADING_RE =
  /^(?:目标|需求|任务|背景|概述|摘要|说明|背景与目标|目标与范围|goal|goals|objective|objectives|task|background|context|summary|overview|requirements?)$/i;

const LEGACY_ZH_RE = /^🏇?\s*已发起赛马[:：]\s*([\s\S]*)$/;
const NEW_ZH_RE = /^(?:🏇\s*)?已发起赛马(?:\s*·\s*([\s\S]*))?$/;
const LEGACY_ZH_SUFFIX_RE = /\s*(?:——|—)\s*(?:双方|三方)规划中(?:[，,]\s*点输入栏\s*🏇?\s*进入观战)?\s*$/;
const LEGACY_ZH_WATCH_RE = /[，,。.]?\s*点输入栏\s*🏇?\s*进入观战\s*$/;

const LEGACY_EN_RE = /^🏇?\s*Race started[:：]\s*([\s\S]*)$/i;
const NEW_EN_RE = /^(?:🏇\s*)?Race started(?:\s*·\s*([\s\S]*))?$/i;
const LEGACY_EN_SUFFIX_RE = /\s*(?:——|—|-)\s*(?:both|three) sides planning(?:,\s*click\s*🏇?\s*in the composer to watch)?\s*$/i;
const LEGACY_EN_WATCH_RE = /[,.]?\s*click\s*🏇?\s*in the composer to watch\s*$/i;

export interface RaceStartedDividerView {
  /** 前缀短标（「已发起赛马」 / 「Race started」）。 */
  label: string;
  /** 清洗后的单行任务摘要；无正文时缺省。 */
  title?: string;
  /** 可选完整详情（显式 `msg.detail`，或被清洗掉的原始多行/Markdown/超长文本）。 */
  detail?: string;
}

/**
 * 将赛马 prompt 清洗为适合单行分割线展示的摘要：
 * - 丢弃空行、代码围栏、分隔线、表格分隔行；
 * - 逐行复用 `cleanLine` 去行首 Markdown 结构符与 `**`，并剥掉反引号；
 * - 若首行是通用章节标题（如 `## 目标` / `## Goal`）且后续仍有正文，跳过该标题行；
 * - 压平为单行并按 Unicode 代理对安全规则截断。
 */
export function formatRaceAnnouncePrompt(raw: string, max = RACE_ANNOUNCE_PROMPT_MAX): string {
  if (!raw) return '';
  const items: Array<{ raw: string; cleaned: string }> = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (FENCE_LINE_RE.test(trimmed) || RULE_LINE_RE.test(trimmed) || TABLE_SEP_LINE_RE.test(trimmed)) {
      continue;
    }
    const cleaned = cleanLine(rawLine).replace(/`+/g, '').trim();
    if (cleaned) items.push({ raw: rawLine, cleaned });
  }
  if (items.length === 0) return '';
  if (
    items.length >= 2 &&
    HEADING_LINE_RE.test(items[0]!.raw) &&
    GENERIC_SECTION_HEADING_RE.test(items[0]!.cleaned)
  ) {
    items.shift();
  }
  const flat = items.map((x) => x.cleaned).join(' ').trim();
  if (!flat) return '';
  return truncateOneLine(flat, max);
}

/** 生成主进程/桌面同口径的「已发起赛马」单行公告文本；空 prompt 返回空串。 */
export function formatRaceStartedAnnounceText(rawPrompt: string, lang: 'zh' | 'en'): string {
  const title = rawPrompt ? formatRaceAnnouncePrompt(rawPrompt) : '';
  if (title) {
    return lang === 'en' ? `Race started · ${title}` : `已发起赛马 · ${title}`;
  }
  if (rawPrompt.trim()) {
    return lang === 'en' ? 'Race started' : '已发起赛马';
  }
  return '';
}

function unwrapOuterQuotes(raw: string, open: string, close: string): string {
  const s = raw.trim();
  if (!s.startsWith(open)) return s;
  const withoutOpen = s.slice(open.length);
  return withoutOpen.endsWith(close) ? withoutOpen.slice(0, -close.length).trim() : withoutOpen.trim();
}

function buildView(
  label: string,
  inner: string,
  explicitDetail: string | undefined,
): RaceStartedDividerView {
  const rawBody = inner.trim();
  const title = rawBody ? formatRaceAnnouncePrompt(rawBody, RACE_ANNOUNCE_PROMPT_MAX) || undefined : undefined;
  const detail = explicitDetail || (rawBody && rawBody !== title ? rawBody : undefined);
  return {
    label,
    ...(title ? { title } : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * 解析系统消息是否为「已发起赛马」分割线（兼容新格式与历史旧格式）。
 * 非此类消息返回 `null`。
 */
export function parseRaceStartedDivider(msg: { text: string; detail?: string }): RaceStartedDividerView | null {
  const text = msg.text.trim();
  if (!text) return null;
  const explicitDetail = msg.detail?.trim() || undefined;

  // 旧版中文：`🏇 已发起赛马：「...」—— 双方规划中，点输入栏 🏇 进入观战`
  const legacyZh = LEGACY_ZH_RE.exec(text);
  if (legacyZh) {
    const stripped = (legacyZh[1] ?? '')
      .replace(LEGACY_ZH_SUFFIX_RE, '')
      .replace(LEGACY_ZH_WATCH_RE, '')
      .trim();
    const inner = unwrapOuterQuotes(stripped, '「', '」');
    return buildView('已发起赛马', inner, explicitDetail);
  }

  // 新版中文：`已发起赛马 · ...` 或 bare `已发起赛马`
  const newZh = NEW_ZH_RE.exec(text);
  if (newZh) {
    return buildView('已发起赛马', newZh[1] ?? '', explicitDetail);
  }

  // 旧版英文：`🏇 Race started: “...” — both sides planning, click 🏇 in the composer to watch`
  const legacyEn = LEGACY_EN_RE.exec(text);
  if (legacyEn) {
    const stripped = (legacyEn[1] ?? '')
      .replace(LEGACY_EN_SUFFIX_RE, '')
      .replace(LEGACY_EN_WATCH_RE, '')
      .trim();
    const inner = stripped.startsWith('“')
      ? unwrapOuterQuotes(stripped, '“', '”')
      : unwrapOuterQuotes(stripped, '"', '"');
    return buildView('Race started', inner, explicitDetail);
  }

  // 新版英文：`Race started · ...` 或 bare `Race started`
  const newEn = NEW_EN_RE.exec(text);
  if (newEn) {
    return buildView('Race started', newEn[1] ?? '', explicitDetail);
  }

  return null;
}

const LEGACY_RESULT_TASK_RE =
  /(?:【任务】|\[Task\])\s*([\s\S]*?)(?=【最终方案|\[Final Plan|【审修结果】|【审计结果】|\[Audit Summary\]|\[Audit & Repair Summary\]|$)/i;

function isLegacyRaceResultText(text: string | undefined): boolean {
  if (!text) return false;
  const hasBodyHeader =
    text.includes('【最终方案') ||
    text.includes('【审修结果】') ||
    text.includes('【审计结果】') ||
    text.includes('[Final Plan') ||
    text.includes('[Audit Summary]') ||
    text.includes('[Audit & Repair Summary]');
  if (!hasBodyHeader) return false;
  const isZh =
    text.startsWith('以下是刚完成的方案赛马结果') ||
    text.startsWith('以下是刚完成的审计结果') ||
    text.includes('【任务】') ||
    text.includes('【执行结果】');
  const isEn =
    text.startsWith('The following is the result of a just-completed plan race') ||
    text.startsWith('The following is the result of a just-completed audit') ||
    text.includes('[Task]') ||
    text.includes('[Execution Result]');
  return isZh || isEn;
}

function readRaceResultPrompt(msg: { kind: string; text?: string; raceResult?: unknown }): string | undefined {
  const rr = msg.raceResult;
  if (rr && typeof rr === 'object' && 'prompt' in rr && typeof rr.prompt === 'string') {
    return rr.prompt;
  }
  if (msg.kind === 'user' && isLegacyRaceResultText(msg.text)) {
    const m = LEGACY_RESULT_TASK_RE.exec(msg.text ?? '');
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return undefined;
}

/** 判断一条流消息是否为赛马结果卡（一等公民 `race_result`、历史 `user + raceResult` 或旧纯文本汇报）。 */
export function isRaceResultStreamMsg(msg: { kind: string; text?: string; raceResult?: unknown }): boolean {
  if (msg.kind === 'race_result') return true;
  if (msg.kind === 'user' && Boolean(msg.raceResult)) return true;
  if (msg.kind === 'user' && isLegacyRaceResultText(msg.text)) return true;
  return false;
}

function normalizeMatchText(s: string): { text: string; truncated: boolean } {
  const trimmed = s.trim();
  if (trimmed.endsWith('…')) {
    return { text: trimmed.slice(0, -1).trim(), truncated: true };
  }
  return { text: trimmed, truncated: false };
}

/** 判断「已发起赛马」系统公告是否对应给定赛马结果卡（用于紧邻合并收编）。 */
export function raceStartedMatchesResult(
  startMsg: { text: string; detail?: string; createdAt?: number },
  resultMsg: { kind: string; text?: string; createdAt?: number; raceResult?: unknown },
): boolean {
  const startView = parseRaceStartedDivider(startMsg);
  if (!startView) return false;
  if (
    typeof startMsg.createdAt === 'number' &&
    typeof resultMsg.createdAt === 'number' &&
    startMsg.createdAt > 0 &&
    resultMsg.createdAt > 0 &&
    startMsg.createdAt > resultMsg.createdAt
  ) {
    return false;
  }
  const resultPromptRaw = readRaceResultPrompt(resultMsg);
  const startNorm = normalizeMatchText(startView.title ?? '');
  const resultNorm = normalizeMatchText(
    resultPromptRaw ? formatRaceAnnouncePrompt(resultPromptRaw, RACE_ANNOUNCE_PROMPT_MAX) : '',
  );
  if (!startNorm.text && !resultNorm.text) return true;
  if (!startNorm.text || !resultNorm.text) return false;
  if (startNorm.text === resultNorm.text) return true;
  // 旧版 colon 公告按 40 字硬切，或任一端经过 `…` 截断时允许安全前缀匹配。
  const isLegacy = /^🏇?\s*(?:已发起赛马|Race started)[:：]/i.test(startMsg.text.trim());
  const minLen = Math.min(startNorm.text.length, resultNorm.text.length);
  if (
    (startNorm.truncated || resultNorm.truncated || isLegacy) &&
    minLen >= 4 &&
    (resultNorm.text.startsWith(startNorm.text) || startNorm.text.startsWith(resultNorm.text))
  ) {
    return true;
  }
  return false;
}

/**
 * 紧邻同场收编（方案 1）：当「已发起赛马」系统公告与对应赛马结果卡之间没有夹着任何
 * 其他消息时，展示层隐藏该发起行（任务标题已收编进结果卡）；中间隔了其他对话时原样保留
 * 作为发起锚点。未命中时原样返回输入数组引用（零分配、不破坏 memo 稳定性）。
 */
export function collapseAdjacentRaceStarted<T extends StreamMsg>(
  items: Array<RenderItemOf<T>>,
): Array<RenderItemOf<T>> {
  if (items.length < 2) return items;
  let hidden: Set<number> | null = null;
  for (let i = 1; i < items.length; i += 1) {
    const cur = items[i]!;
    if (cur.type !== 'msg') continue;
    const curMsg = cur.msg as { kind: string; text?: string; createdAt?: number; raceResult?: unknown };
    if (!isRaceResultStreamMsg(curMsg)) continue;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (hidden?.has(j)) continue;
      const prev = items[j]!;
      if (prev.type !== 'msg' || prev.msg.kind !== 'system') break;
      const prevMsg = prev.msg as { text: string; detail?: string; createdAt?: number };
      if (!parseRaceStartedDivider(prevMsg)) break;
      if (raceStartedMatchesResult(prevMsg, curMsg)) {
        if (!hidden) hidden = new Set<number>();
        hidden.add(j);
        break;
      }
    }
  }
  if (!hidden) return items;
  return items.filter((_, idx) => !hidden!.has(idx));
}
