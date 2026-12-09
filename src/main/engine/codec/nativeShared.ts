/**
 * nativeShared — 原生 transcript codec 的共享纯函数（唯一真源）。
 *
 * claude / codex / dsh / omp / opencode 五个 codec 曾各持一份**逐字节相同**的
 * `answeredLabel` / `toolResultBody`。按契约 202（公共件提取禁止半迁移），实现只在
 * 本文件一份，codec 一律 `import { … } from './nativeShared'`；`engineParity` 的
 * `deny.local-answered-label` / `deny.local-tool-result-body` 拦 codec 里的本地
 * **定义形**复活（`function answeredLabel` / `function toolResultBody`）。
 */

import { CANCELLED_INTERACTION_OPTION_ID } from '@shared/interactionPolicy';
import { serializeSelections } from '@shared/selectionChips';
import { expandSessionLinkDisplayText, formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import type { UnifiedMessage } from '@shared/types';
import { L, mainLang } from '../../i18n';

/** 工具调用消息（IR）。 */
type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;
type UserMsg = Extract<UnifiedMessage, { kind: 'user' }>;

/**
 * 用户消息文本 + 选区信封合流（五个原生 codec 共用单一真源）：
 * 现代持久化在 `m.text` 仅存用户可见短文（纯浏览器批注为空串），选区本体存于
 * `m.selections`；历史上旧消息可能已将信封内联在 `m.text` 开头。此处先判重再前置，
 * 避免切引擎后纯批注整轮丢指令，也不对历史消息重复序列化。
 */
export function userMessageTextWithSelections(m: Pick<UserMsg, 'text' | 'selections' | 'sessionLinks'>): string {
  const srcText = m.text ?? '';
  const raw =
    m.sessionLinks?.length || srcText.includes('⟦SL:')
      ? formatSessionLinkPlainText(srcText, m.sessionLinks) || expandSessionLinkDisplayText(srcText, m.sessionLinks)
      : srcText;
  if (!m.selections?.length) return raw;
  const lang = mainLang();
  const envelope = serializeSelections(m.selections, lang);
  if (!envelope) return raw;
  const altEnvelope = serializeSelections(m.selections, lang === 'en' ? 'zh' : 'en');
  if (raw.startsWith(envelope) || (altEnvelope && raw.startsWith(altEnvelope))) return raw;
  return raw.trim() ? `${envelope}${raw}` : envelope.trimEnd();
}

/** 工具结果正文：IR 的 `content.text` / `content.patch` **全文，不截断** —— 这正是
 *  原生 transcript 档相对文本种子（工具输出 700 字符预览）的核心增益。两者都在时并列
 *  （text 常是「已编辑」这类短标签，patch 才是真 diff），都不在时返回空串（调用方给占位）。
 *  **子代理卡不走这里**：它用 `./subagentCard` 的 `subagentResultText`（多一条
 *  「派发回执 ≠ 结果」的标注），普通工具卡的口径与它逐字一致。 */
export function toolResultBody(m: ToolCallMsg): string {
  const parts: string[] = [];
  const text = m.content?.text?.trim();
  const patch = m.content?.patch?.trim();
  if (text) parts.push(text);
  if (patch && patch !== text) parts.push(patch);
  return parts.join('\n\n');
}

/** 权限/提问的作答标签。**与 historySeed 的私有 formatter（`optionName`）同口径**：
 *  文本种子与原生 codec 对同一次决策必须给同一句话。该 formatter 模块私有、未导出，
 *  故 codec 侧以本函数为唯一真源（改口径只改这里）。
 *  id 缺省 → 未回答；`__cancelled__` → 未回答（已取消）；命中 → 选项名；未命中 → 原 id。 */
export function answeredLabel(options: { optionId: string; name: string }[], id?: string): string {
  if (!id) return L('未回答', 'Unanswered');
  if (id === CANCELLED_INTERACTION_OPTION_ID) return L('未回答（已取消）', 'Unanswered (cancelled)');
  return options.find((o) => o.optionId === id)?.name ?? id;
}

export function unfinishedMark(): string {
  return L('（未完成/被中断）', '(incomplete/interrupted)');
}

export function noOutputMark(): string {
  return L('（无输出）', '(no output)');
}

export function appendPlainAttachments(baseText: string, plain: readonly string[]): string {
  if (!plain.length) return baseText;
  const line = L(`（附件: ${plain.join(', ')}）`, `(Attachment: ${plain.join(', ')})`);
  return `${baseText}\n${line}`;
}

export function formatPlanNote(
  entries: ReadonlyArray<{ status: 'pending' | 'in_progress' | 'completed'; content: string }>,
): string {
  const box = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
  return `${L('【计划】\n', '[Plan]\n')}${entries.map((e) => `  ${box[e.status]} ${e.content}`).join('\n')}`;
}

export function formatPermissionNote(m: {
  title: string;
  options: { optionId: string; name: string }[];
  answeredOptionId?: string;
}): string {
  return `${L('【权限】', '[Permission] ')}${m.title} → ${answeredLabel(m.options, m.answeredOptionId)}`;
}

export function formatAskUserNote(m: {
  question: string;
  answeredNote?: string;
  options: { optionId: string; name: string }[];
  answeredOptionId?: string;
}): string {
  return `${L('【AI 提问】', '[AI Question] ')}${m.question}${L(' → 用户回答: ', ' -> User answer: ')}${m.answeredNote ?? answeredLabel(m.options, m.answeredOptionId)}`;
}

export function formatErrorNote(message: string): string {
  return `${L('【错误】', '[Error] ')}${message}`;
}
