/**
 * codec/subagentCard — 子代理卡的**判据**与**随行文案**（跨引擎**单一真源**）。
 *
 * 为什么必须抽出来：原先 `claudeCodec.ts` 与 `codexCodec.ts` 各持一份逐字相同的
 * `isSubagentCard`，注释里写着「两处必须逐字同源」。本轮把子代理的「目标 + 结果」
 * 接进 omp / opencode / dsh 之后，同一批复用点变成**五处** —— 再各自抄一份就是把
 * 「跨引擎对齐」押在人工抄写上（抄漏一处 = 同一批卡在某个目标引擎上认不出来，
 * 而这类分叉在产物里只表现为「那张卡没了」，排障几乎无从下手）。
 *
 * 分层：本模块**只认 IR（`UnifiedMessage`）**，不认识任何引擎的原生格式 —— 每个
 * codec 自己决定「目标 + 结果」怎么落进自家产物（claude/codex = 真子代理工具调用、
 * omp = 自家 `task` 工具、opencode = 原生 `task` tool part、dsh = 命令文本降级）。
 *
 * 五个引擎**都**从这里取口径：claude/codex 的 `encode` 里内联着与 `subagentGoalText`
 * 同口径的目标拼装，而其**结果**已改走 `subagentResultText`（含「派发回执 ≠ 结果」
 * 守卫）；omp/opencode/dsh 目标与结果都直接调用本模块。**任何口径改动都要五处一致**：
 * 单测按引擎各断一次，分叉会当场红。
 */

import type { UnifiedMessage } from '@shared/types';

import { L } from '../../i18n';
import { toolResultBody } from './nativeShared';

/** 子代理卡在 IR 里的形态（各 codec 内部的同名别名都指它）。 */
export type SubagentCardMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/** 子代理任务书**缺失** / **已截断**的如实标注（写进「目标」正文里）。**绝不伪造**
 *  一本不存在的任务书：引擎没下发就写明没下发，采集侧截断过就写明截断过（IR 的
 *  `taskPromptMissing` / `taskPromptTruncated` 是显式布尔，不靠省略号反推，见
 *  @shared/types 的 ToolCallContent 与 @shared/subagentTranscript）。
 *  注：claude/codex 各自持有**逐字相同**的两个常量（上一轮实现，本轮不动）——
 *  改这里的值必须同步那两处。 */
export const SUBAGENT_PROMPT_MISSING = '（任务书缺失）';
export const SUBAGENT_PROMPT_TRUNCATED = '（任务书已截断）';

/** **派发回执 ≠ 结果**（跨引擎通用）：卡上 `receipt === true` 说明 `content.text`
 *  是后台派发的受理回执（引擎说「已派发」），结果尚未回传 —— 此时若强行把它当
 *  结果写给模型，模型会以为「活儿干完了」（假排队，用户明确禁止）。无结果正文时
 *  用这句如实标注，**不得当成结果**。 */
export const SUBAGENT_RECEIPT_NO_RESULT = '（派发回执：结果未回传）';

export function subagentPromptMissingLabel(): string {
  return L(SUBAGENT_PROMPT_MISSING, '(task prompt missing)');
}

export function subagentPromptTruncatedLabel(): string {
  return L(SUBAGENT_PROMPT_TRUNCATED, '(task prompt truncated)');
}

export function subagentReceiptNoResultLabel(): string {
  return L(SUBAGENT_RECEIPT_NO_RESULT, '(dispatch receipt: result not returned)');
}

/**
 * 这张 IR 卡是不是**子代理卡**（跨引擎判据 —— 每个 codec 都必须认同一批卡）。
 *
 * 三条判据，任一命中即是（各有实证的写入点）：
 *  1. `toolKind === 'task'` —— claude（ClaudeAdapter.ts:2606）、codex（CodexAdapter.ts:1372）、
 *     omp（OmpAdapter.ts:1655）、Kimi KAP 的**显式**归一化类目；
 *  2. `content.taskPrompt*` 三键任一在场 —— **唯一**写入者是子代理捕获点
 *     （`captureTaskPrompt` 的调用点：claude:3728 / codex:1430,1799 / omp:1317,1644 /
 *     opencode:1621 / KAP:2254），普通工具卡永远不写这三个键；
 *  3. `content.subagent` 在场 —— 各适配器只在子代理路径写它（模型/统计/角色元数据）。
 *     **判据 3 不可省**：opencode 的 `mapToolKind` 没有 task 分支
 *     （OpencodeAdapter.ts:2164-2173 → 落到 `'other'`），且它的任务书可能整段缺失
 *     （入参非字面字符串时不产 `taskPrompt`）—— 只靠 1/2 会漏掉这类卡。
 *
 * 判据**必须**只有这一份实现（claude/codex 也从此处导入）：五处若分叉，同一批卡会
 * 在五个目标引擎上一次认、一次不认（跨引擎对齐是硬要求）。
 */
export function isSubagentCard(m: SubagentCardMsg): boolean {
  return (
    m.toolKind === 'task' ||
    m.content?.taskPrompt !== undefined ||
    m.content?.taskPromptMissing === true ||
    m.content?.taskPromptTruncated === true ||
    m.content?.subagent !== undefined
  );
}

/**
 * 子代理卡的**目标**正文：取 `content.taskPrompt`（采集侧唯一真源）。
 *
 * 缺失 → 「（任务书缺失）」；已截断 → 正文尾部附「（任务书已截断）」；两者都在时
 * 缺失优先（没有正文就无所谓截断）。**绝不编一本假任务书**。
 */
export function subagentGoalText(m: SubagentCardMsg): string {
  const captured = m.content?.taskPrompt?.trim();
  if (!captured) return subagentPromptMissingLabel();
  return m.content?.taskPromptTruncated === true
    ? `${captured}\n\n${subagentPromptTruncatedLabel()}`
    : captured;
}

/** 工具结果正文：IR 的 `content.text` / `content.patch` **全文，不截断**（本档相对
 *  文本种子（工具输出 700 字符预览）的核心增益）。两者都在时并列（text 常是
 *  「已编辑」这类短标签，patch 才是真 diff），都不在时返回空串。 */
export function subagentResultBody(m: SubagentCardMsg): string {
  // 单一真源：与普通工具卡共用 `./nativeShared.toolResultBody`（契约 202）。
  return toolResultBody(m);
}

/**
 * 子代理卡的**结果**正文（五个引擎共用 —— claude/codex 也从这里取，见文件头）。
 *
 *  · **`receipt === true` → 「（派发回执：结果未回传）」+ 原回执文案**（回执优先于正文，
 *    见下）；
 *  · 有正文 → 原文全文（未完成/失败的卡前面加 `unfinishedMark`，与普通工具卡同款：
 *    结果没到就是没到，不装作到了）；
 *  · 无正文、非回执 → 完成态给 `emptyMark`（调用方传入的「（无输出）」占位），
 *    未完成态给 `unfinishedMark`。
 *
 *  **为什么回执判定必须排在正文之前**：`receipt === true` 的语义是「这张卡只有派发
 *  受理这一步」，而它的正文就是**回执文案本身**（omp fanout 终态写的是
 *  `Background task X complete.`，opencode 写的是「已在后台运行，完成后自动汇报 — X」）。
 *  真实生产者**在终态仍带这段文案**，所以只防「回执且无正文」等于没防：把回执当结果
 *  交给下游模型，就是谎报「活儿干完且有产出」。回执文案保留在标记**之后**，供人/AI 取证。
 */
export function subagentResultText(
  m: SubagentCardMsg,
  marks: { unfinished: string; empty: string },
): string {
  const body = subagentResultBody(m);
  const done = m.status === 'completed' || m.status === 'failed';
  const receiptMark = subagentReceiptNoResultLabel();
  if (m.content?.receipt === true) {
    return body ? `${receiptMark}\n\n${body}` : receiptMark;
  }
  if (body) return done ? body : `${marks.unfinished}\n\n${body}`;
  return done ? marks.empty : marks.unfinished;
}

/** 子代理卡的**如实计数**（进 `stats.extra`，键名与 claude/codex 一致）：只在真有
 *  子代理卡时才建键，不给每个会话挂一组恒 0 的噪声。任务书缺失/截断的**卡数**——
 *  对应的正文标注已在 goal/result 里就地写下，计数只为让调用方在分割线/日志里
 *  如实说话（绝不静默）。 */
export interface SubagentTally {
  cards: number;
  promptMissing: number;
  promptTruncated: number;
}

/** 累加一张子代理卡的计数（返回是否命中，省掉调用方自己判一次 isSubagentCard）。 */
export function tallySubagentCard(tally: SubagentTally, m: SubagentCardMsg): boolean {
  if (!isSubagentCard(m)) return false;
  tally.cards++;
  if (m.content?.taskPromptMissing === true) tally.promptMissing++;
  if (m.content?.taskPromptTruncated === true) tally.promptTruncated++;
  return true;
}
