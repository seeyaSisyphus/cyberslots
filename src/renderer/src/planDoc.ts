/**
 * planDoc utils — shared by the plan preview card (MessageItem) and the
 * right-side PlanDocPanel. Kept outside components so Vite Fast Refresh
 * stays happy (components-only exports rule).
 */

import type { UnifiedMessage } from '@shared/types';

export function extractPlanTitle(text: string): string | undefined {
  const m = text.match(/^#+\s+(.+)$/m);
  if (m?.[1]) return m[1].trim();
  // 无 md 标题时取首个有意义的文本行兜底（剥掉列表/引用/加粗等记号），
  // 避免下载文件名回落成千篇一律的「计划文档」。
  const line = text
    .split('\n')
    .map((l) => l.replace(/^[\s>*\-+•]+|^\d+[.、)]\s*/g, '').replace(/[*_`#]/g, '').trim())
    .find((l) => l.length >= 4);
  return line ? line.slice(0, 30) : undefined;
}

/**
 * 同回合只保留最新一张计划文档卡：Plan 模式下模型输出常先写一版草案、
 * 经工具调用后再写正式方案，两段「像文档」的文本会各生成一张 💡 Plan 卡
 * （实测一英一中两张并存）。新文本段成为 planDoc 时，把本回合更早的
 * planDoc 降级为普通正文，卡片只留最新一份；跨回合历史不受影响。
 *
 * @returns 处理后的消息列表 + 被降级的消息 id（供调用方同步 planPreview）。
 */
export function collapsePlanDocsPerTurn(
  messages: UnifiedMessage[],
  turnId: number,
): { messages: UnifiedMessage[]; demotedIds: string[] } {
  const last = messages[messages.length - 1];
  // 只在「新晋 planDoc 是最后一条」时收敛（由调用方先标记好再调用）。
  if (!last || last.kind !== 'text' || !last.planDoc) return { messages, demotedIds: [] };
  const demotedIds: string[] = [];
  const out = messages.map((m, i) => {
    if (i === messages.length - 1) return m;
    if (m.kind === 'text' && m.planDoc && m.turnId === turnId) {
      demotedIds.push(m.id);
      return { ...m, planDoc: false };
    }
    return m;
  });
  return demotedIds.length ? { messages: out, demotedIds } : { messages, demotedIds };
}

export function downloadMarkdown(title: string, text: string): void {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  // 文件名 = 标题 + 时间戳，重复下载/同名计划不会互相覆盖。
  const pad = (n: number): string => String(n).padStart(2, '0');
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const safe = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60).trim() || 'plan';
  a.download = `${safe}_${stamp}.md`;
  a.click();
  URL.revokeObjectURL(url);
}
