/**
 * planDoc utils — shared by the plan preview card (MessageItem) and the
 * right-side PlanDocPanel. Kept outside components so Vite Fast Refresh
 * stays happy (components-only exports rule).
 */

import type { EngineId, UnifiedMessage } from '@shared/types';

/**
 * 逐引擎**显式表态**：该引擎的计划是否只能靠正文流提升才有卡片。
 *
 * 为什么是显式全量表而不是排除式黑名单：黑名单的缺省分支是 `true`，新引擎接入时
 * 会**静默**获得「正文流提升成计划卡」的行为（把普通回复误判成计划卡）。
 * 改成 `Record<EngineId, boolean>` 后，新引擎必须在此登记，否则编译报错。
 */
const PLAN_STREAMS_AS_TEXT: Record<EngineId, boolean> = {
  kimi: false,
  claude: false,
  opencode: false,
  omp: false,
  codex: false,
  // antigravity 冻结：未核查其计划通道，保持原行为（原排除式实现的缺省 = true）。
  antigravity: true,
  dsh: true,
};

/**
 * 计划是否经正文流产出（= 需要靠 planDoc 提升才有计划卡）。
 *
 * 逐引擎核查过上游源码：kimi / claude / opencode / omp / codex 的 plan
 * 模式都有专属计划通道，计划从不以正文流出，正文流只是普通（探索/沟通）
 * 回复 —— 提升会把回复摘要误判成计划卡（实测 kimi：回复卡 + 评审卡双
 * 「Plan」同屏；实测 codex：回合中间的 388 字符诊断文本被提升成计划卡）。
 *  - kimi：计划写计划文件，ExitPlanMode 经 plan_review 审批呈现（agent-core-v2）；
 *  - claude：计划写 ~/.claude/plans/*.md，ExitPlanMode 模型入参不带计划，
 *    宿主侧注入 input.plan → 本端投 plan.document；
 *  - opencode：计划写 .opencode/plans/*.md，plan_exit 空参审批只引用文件路径；
 *  - omp：计划写 local://*-plan.md，xd://propose 提交（仅 slug），审批不携计划；
 *  - codex（2026-09 起接入原生协作 Plan 模式）：turn/start 下发
 *    collaborationMode: { mode: "plan" }，模型经 <proposed_plan> 产出专属
 *    Plan item，适配层投 plan.document 落卡 —— 无 <proposed_plan> 的普通
 *    正文一律保持普通回复。
 */
export function planStreamsAsText(engine: EngineId | undefined): boolean {
  // 未知引擎（类型外的脏值）保守取 true —— 与旧实现的缺省同口径。
  return engine ? (PLAN_STREAMS_AS_TEXT[engine] ?? true) : true;
}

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
