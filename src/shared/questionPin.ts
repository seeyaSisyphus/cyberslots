/**
 * questionPin — 吸顶提问胶囊「哪些 user 消息算一次提问」的唯一判据（纯函数）。
 *
 * 双端共用：判据曾分叉过一次 —— 手机端补了「纯图片（无文字）提问也算一问」与
 * 「赛马结果消息不是提问」，桌面端没跟（commit 6908570 的标题即为「移动端吸顶
 * 胶囊纯图片提问支持」）。后果是桌面胶囊会钉住空文本提问（摘要空白）或赛马结果
 * 消息（点击跳错位置）。判据收进本文件后两端同源。
 *
 * 类型收窄（`Extract<Msg, { kind: 'user' }>`）刻意留在各端调用点：两端消息类型
 * 不同（桌面 `UnifiedMessage` / 手机 `RemoteMessage`），本文件只管判定规则本身。
 */

import { isStrictSessionLinkReturnText } from './sessionLinkReturn';

/** 判据输入的最小形状。两端用户消息都满足：
 *  `attachments` 只有桌面端有、`imageCount` 只有手机端有，故两者都算「带图」。 */
export interface PinnableQuestionShape {
  kind?: string;
  text?: unknown;
  /** 手机端：随提问发送的图片数量。 */
  imageCount?: number;
  /** 手机端：随提问发送的文档数量。 */
  documentCount?: number;
  /** 手机端：随提问发送的文档文件名列表。 */
  documentNames?: readonly string[];
  /** 桌面端：随提问发送的附件（图片/文档）路径 / 数据。 */
  attachments?: readonly unknown[];
  /** 双端：随提问发送的结构化选区/批注（如纯浏览器批注，`text === ''`）。 */
  selections?: readonly unknown[];
  /** 赛马结果汇报是系统投递的 user 形态消息，不是用户提问。 */
  raceResult?: unknown;
}

/** 该消息是否算「一次提问」（吸顶胶囊的钉点）。 */
export function isPinnableQuestion(m: PinnableQuestionShape): boolean {
  if (m.kind !== 'user') return false;
  if (m.raceResult) return false;
  const text = typeof m.text === 'string' ? m.text : '';
  if (isStrictSessionLinkReturnText(text)) return false;
  if (text.trim().length > 0) return true;
  // 纯图片 / 纯文档 / 纯批注（无文字）提问也算一问：否则气泡会越过它钉住上一条文字提问。
  return (
    (m.imageCount ?? 0) > 0 ||
    (m.documentCount ?? 0) > 0 ||
    (m.documentNames?.length ?? 0) > 0 ||
    (m.attachments?.length ?? 0) > 0 ||
    (m.selections?.length ?? 0) > 0
  );
}

/** 把用户消息附带的文档清单浓缩为胶囊可读摘要；无文件名但有数量时回退 fallbackLabel。 */
export function formatPinnedQuestionDocuments(
  documentNames?: readonly string[],
  documentCount?: number,
  fallbackLabel = '',
): string {
  const names = (documentNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (names.length > 0) {
    const joined = names.join(', ');
    return fallbackLabel ? `${fallbackLabel} ${joined}` : joined;
  }
  return (documentCount ?? 0) > 0 ? fallbackLabel : '';
}

/** 从空正文提问的 selections 中提炼单行展示摘要（桌面 QuestionPin / TurnOutline 共用）。 */
export function formatPinnedQuestionSelections(selections?: readonly unknown[]): string {
  if (!selections?.length) return '';
  const items = selections.filter((s): s is Record<string, unknown> => !!s && typeof s === 'object');
  if (!items.length) return '';
  const anns = items.filter((s) => s.kind === 'annotation');
  if (anns.length > 0) {
    const first = anns[0]!;
    const raw =
      typeof first.instruction === 'string' && first.instruction.trim()
        ? first.instruction
        : typeof first.name === 'string'
          ? first.name
          : '';
    const text = raw.replace(/\s+/g, ' ').trim();
    if (text) return anns.length > 1 ? `🔖 ${text} (+${anns.length - 1})` : `🔖 ${text}`;
  }
  const labels = items
    .map((s) => {
      if (typeof s.title === 'string' && s.title.trim()) return s.title.trim();
      if (typeof s.name === 'string' && s.name.trim()) return s.name.trim();
      if (typeof s.fileName === 'string' && s.fileName.trim()) return s.fileName.trim();
      return '';
    })
    .filter(Boolean);
  return labels.join(' ').replace(/\s+/g, ' ').trim();
}
