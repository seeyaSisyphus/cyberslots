/**
 * webDebugCard — 内置浏览器调试数据魔法贴（console/network/storage/mixed）的
 * 清洗、分类键与队列预览单一真源（纯函数，零平台依赖）。
 *
 * 供主进程 OutboxStore / 远程队列投影、桌面 QueuePanel / UserBubble、
 * 手机 SessionQueueRows 共同消费，杜绝双端/多层漂移。
 */

import type { WebDebugCard } from './domain/session';
import { cutText } from './text';

const WEB_DEBUG_CARD_KINDS = new Set<WebDebugCard['kind']>(['console', 'network', 'storage', 'mixed']);

/** 调试卡元数据安全边界（仅约束卡片摘要字段，绝不截断发给 agent 的原始报告正文）。 */
export const WEB_DEBUG_CARD_MAX_URL_CHARS = 2048;
export const WEB_DEBUG_CARD_MAX_PROMPT_CHARS = 2000;
export const WEB_DEBUG_CARD_MAX_SUMMARY_ITEMS = 3;
export const WEB_DEBUG_CARD_MAX_SUMMARY_ITEM_CHARS = 300;
export const WEB_DEBUG_CARD_MAX_COUNT = 1_000_000;

export type WebDebugCardKindKey = 'dbgConsole' | 'dbgNetwork' | 'dbgStorage' | 'dbgMixed';
export type WebDebugCardLabelKey = WebDebugCardKindKey | 'dbgMagicTitle';
export type WebDebugCardLabelT = (key: WebDebugCardLabelKey, params?: Record<string, string | number>) => string;

/** 校验、裁剪安全边界并深拷贝 WebDebugCard（用于直接 prompt、OutboxStore 与跨端投影入口）。 */
export function sanitizeWebDebugCard(raw: unknown): WebDebugCard | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== 'string' || !WEB_DEBUG_CARD_KINDS.has(obj.kind as WebDebugCard['kind'])) return undefined;
  if (typeof obj.url !== 'string') return undefined;
  if (
    typeof obj.n !== 'number' ||
    !Number.isFinite(obj.n) ||
    obj.n < 0 ||
    obj.n > Number.MAX_SAFE_INTEGER
  ) {
    return undefined;
  }
  const url = cutText(obj.url, WEB_DEBUG_CARD_MAX_URL_CHARS);
  const n = Math.min(Math.trunc(obj.n), WEB_DEBUG_CARD_MAX_COUNT);
  const rawPrompt = typeof obj.prompt === 'string' ? obj.prompt.trim() : '';
  const prompt = rawPrompt ? cutText(rawPrompt, WEB_DEBUG_CARD_MAX_PROMPT_CHARS) : undefined;
  const summary = Array.isArray(obj.summary)
    ? obj.summary
        .filter((s): s is string => typeof s === 'string' && s.length > 0)
        .slice(0, WEB_DEBUG_CARD_MAX_SUMMARY_ITEMS)
        .map((s) => cutText(s, WEB_DEBUG_CARD_MAX_SUMMARY_ITEM_CHARS))
        .filter((s) => s.length > 0)
    : undefined;
  return {
    kind: obj.kind as WebDebugCard['kind'],
    url,
    n,
    ...(prompt ? { prompt } : {}),
    ...(summary && summary.length > 0 ? { summary } : {}),
  };
}

/** 调试数据类别 → 双端同构 i18n 键（UserBubble 与队列行预览共用）。 */
export function webDebugCardKindI18nKey(kind: WebDebugCard['kind']): WebDebugCardKindKey {
  switch (kind) {
    case 'console':
      return 'dbgConsole';
    case 'network':
      return 'dbgNetwork';
    case 'mixed':
      return 'dbgMixed';
    case 'storage':
      return 'dbgStorage';
  }
}

/** 队列行展示摘要：优先展示「类别 · N 条」（附带用户提示词），避免原始网络/控制台报告撑满队列行。 */
export function formatWebDebugCardQueuePreview(card: WebDebugCard, t: WebDebugCardLabelT): string {
  const title = t('dbgMagicTitle', { kind: t(webDebugCardKindI18nKey(card.kind)), n: card.n });
  const prompt = card.prompt?.trim();
  return prompt ? `${title} · ${prompt}` : title;
}
