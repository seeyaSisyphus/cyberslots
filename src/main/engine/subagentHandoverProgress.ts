/**
 * subagentHandoverProgress — 未完成/中断/失败原生子代理（含 Swarm Worker / Workflow）的
 * 进度提取与落盘转录补读，用于在账号切号或上下文交接生成 `contextSeed` 时保留已跑进度，
 * 减少新槽续跑时的重复劳动。
 */
import { antigravityAccountPoolSupported } from '@shared/antigravity';
import type {
  SessionMeta,
  SubagentTranscriptEntry,
  UnifiedMessage,
} from '@shared/types';

import { L } from '../i18n';
import { log } from '../log/logger';
import { readAntigravitySubagentTranscriptForSession } from './antigravity/antigravitySubagentTranscript';
import { isSubagentCard, type SubagentCardMsg } from './codec/subagentCard';

export const SUBAGENT_HANDOVER_GOAL_MAX_CHARS = 500;
export const SUBAGENT_HANDOVER_PROGRESS_MAX_CHARS = 2_400;
export const SUBAGENT_HANDOVER_TOTAL_MAX_CHARS = 12_000;
const SUBAGENT_HANDOVER_MIN_CARD_CHARS = 300;
const SUBAGENT_HANDOVER_STEP_OUT_MAX_CHARS = 240;
const SUBAGENT_HANDOVER_TEXT_MAX_CHARS = 600;
const MAX_ENRICHED_SUBAGENT_CARDS = 12;
const MAX_ENTRIES_PER_MULTI_CHILD = 80;

function clipInline(text: string, max: number): string {
  const normalized = text.trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max)}${L(`…（截断 ${normalized.length - max} 字）`, `… (truncated ${normalized.length - max} chars)`)}`;
}

/** 该工具卡是否是尚未拿到正常终态结果的子代理卡（失败/中断/进行中/仅派发回执）。 */
export function isUnfinishedSubagentCard(m: SubagentCardMsg): boolean {
  if (!isSubagentCard(m)) return false;
  return (
    m.status === 'failed' ||
    m.status === 'canceled' ||
    m.status === 'in_progress' ||
    m.status === 'pending' ||
    m.content?.receipt === true
  );
}

function summarizeTranscriptEntries(
  entries: readonly SubagentTranscriptEntry[],
  maxChars: number,
): string | undefined {
  if (entries.length === 0) return undefined;
  const resultByCallId = new Map<string, { ok?: boolean; output?: string }>();
  for (const entry of entries) {
    if (entry.kind === 'tool_result' && entry.toolCallId) {
      resultByCallId.set(entry.toolCallId, {
        ...(entry.ok !== undefined ? { ok: entry.ok } : {}),
        ...(entry.output !== undefined ? { output: entry.output } : {}),
      });
    }
  }

  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.kind === 'think' || entry.kind === 'tool_result') continue;
    if (entry.kind === 'tool_call') {
      const label = entry.toolName || entry.toolKind || 'tool';
      const target = (entry.text ?? '').replace(/\s+/g, ' ').trim();
      const paired = entry.toolCallId ? resultByCallId.get(entry.toolCallId) : undefined;
      const ok = entry.ok ?? paired?.ok;
      const output = entry.output ?? paired?.output;
      const statusTag = ok === false ? L('（失败）', ' (failed)') : entry.streaming ? L('（执行中）', ' (running)') : '';
      let line = `- [${label}] ${clipInline(target || label, 160)}${statusTag}`;
      if (ok === false && output?.trim()) {
        line += ` → ${clipInline(output.replace(/\s+/g, ' '), SUBAGENT_HANDOVER_STEP_OUT_MAX_CHARS)}`;
      }
      lines.push(line);
      continue;
    }
    if (entry.kind === 'user' && entry.text?.trim()) {
      lines.push(`- ${L('[后续指令]', '[Follow-up]')} ${clipInline(entry.text.replace(/\s+/g, ' '), SUBAGENT_HANDOVER_TEXT_MAX_CHARS)}`);
      continue;
    }
    if (entry.kind === 'text' && entry.text?.trim()) {
      lines.push(`- ${L('[阶段输出]', '[Stage output]')} ${clipInline(entry.text.replace(/\s+/g, ' '), SUBAGENT_HANDOVER_TEXT_MAX_CHARS)}`);
      continue;
    }
    if (entry.kind === 'notice' && entry.text?.trim()) {
      lines.push(`- ${L('[提示]', '[Notice]')} ${clipInline(entry.text.replace(/\s+/g, ' '), SUBAGENT_HANDOVER_STEP_OUT_MAX_CHARS)}`);
    }
  }
  if (lines.length === 0) return undefined;

  // 优先保留最新尾部步骤与阶段输出，避免被早期读文件步骤撑爆单条预算。
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const item = lines[i]!;
    const sep = kept.length > 0 ? 1 : 0;
    if (used + sep + item.length > maxChars) {
      if (kept.length === 0) {
        kept.push(clipInline(item, maxChars));
      }
      break;
    }
    kept.push(item);
    used += sep + item.length;
  }
  kept.reverse();
  const omitted = lines.length - kept.length;
  if (omitted > 0) {
    kept.unshift(
      L(
        `- …（此前已执行 ${omitted} 步，以下为中断前最新进展）`,
        `- ... (${omitted} earlier step(s) executed; latest pre-interruption progress below)`,
      ),
    );
  }
  return kept.join('\n');
}

function summarizeUnfinishedWorkflow(m: SubagentCardMsg, maxChars: number): string | undefined {
  const wf = m.content?.workflow;
  if (!wf || m.status === 'completed' || !wf.phases?.length) return undefined;
  const lines: string[] = [];
  for (let i = 0; i < wf.phases.length; i += 1) {
    const phase = wf.phases[i]!;
    const phaseLabel = phase.title?.trim() || `Phase ${i + 1}`;
    for (const agent of phase.agents ?? []) {
      const label = agent.label?.trim() || agent.id;
      const statusText = agent.state;
      const detail = (
        agent.resultPreview ??
        agent.error ??
        agent.lastToolSummary ??
        agent.lastToolName ??
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      const suffix = detail ? `: ${clipInline(detail, SUBAGENT_HANDOVER_STEP_OUT_MAX_CHARS)}` : '';
      lines.push(`- [${phaseLabel}/${label}] (${statusText})${suffix}`);
    }
  }
  if (lines.length === 0) return undefined;
  const effectiveMax = Math.max(1, maxChars);
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const item = lines[i]!;
    const sep = kept.length > 0 ? 1 : 0;
    if (used + sep + item.length > effectiveMax) {
      if (kept.length === 0) kept.push(clipInline(item, effectiveMax));
      break;
    }
    kept.push(item);
    used += sep + item.length;
  }
  kept.reverse();
  const omitted = lines.length - kept.length;
  if (omitted > 0) {
    kept.unshift(
      L(
        `- …（此前已省略 ${omitted} 项阶段成员）`,
        `- ... (${omitted} earlier phase member(s) omitted)`,
      ),
    );
  }
  return `${L('  ↳ 子工作流中断前进度：', '  ↳ Sub-workflow pre-interruption progress:')}\n${kept.map((l) => `    ${l}`).join('\n')}`;
}

/**
 * 为整份历史里的未完成子代理/工作流卡分配全局有界的进度预算（避免多卡并发撑爆 57.6k 交接窗口、挤掉对话正文）。
 * `historySeed.ts` 的 `renderTurn` 与 `cutoffByGreedy` 必须共用同一张预算表以维持贪心零兜底。
 */
export function computeUnfinishedSubagentBudgets(
  messages: readonly UnifiedMessage[],
  totalBudget = SUBAGENT_HANDOVER_TOTAL_MAX_CHARS,
): Map<UnifiedMessage, number> {
  const unfinished: UnifiedMessage[] = [];
  for (const m of messages) {
    if (m.kind !== 'tool_call' || m.toolKind === 'think' || m.toolKind === 'compact') continue;
    const isUnfinishedWf = Boolean(m.content?.workflow && m.status !== 'completed' && m.content.workflow.phases?.length);
    if (isUnfinishedWf || isUnfinishedSubagentCard(m)) {
      unfinished.push(m);
    }
  }
  const budgets = new Map<UnifiedMessage, number>();
  if (unfinished.length === 0) return budgets;
  const perCard =
    unfinished.length * SUBAGENT_HANDOVER_PROGRESS_MAX_CHARS <= totalBudget
      ? SUBAGENT_HANDOVER_PROGRESS_MAX_CHARS
      : Math.max(SUBAGENT_HANDOVER_MIN_CARD_CHARS, Math.floor(totalBudget / unfinished.length));
  for (const m of unfinished) {
    budgets.set(m, perCard);
  }
  return budgets;
}

/**
 * 为未完成/失败/中断的子代理或工作流卡生成紧凑的「目标 + 已执行进展」交接摘要，
 * 供 `historySeed.ts` 附在工具卡行下方。已完成且非回执的子代理卡返回 `undefined`（保持原样）。
 */
export function formatUnfinishedSubagentProgress(
  m: SubagentCardMsg,
  opts?: { maxChars?: number; goalMaxChars?: number },
): string | undefined {
  const maxChars = opts?.maxChars ?? SUBAGENT_HANDOVER_PROGRESS_MAX_CHARS;
  const goalMaxChars = opts?.goalMaxChars ?? SUBAGENT_HANDOVER_GOAL_MAX_CHARS;

  const wfSummary = summarizeUnfinishedWorkflow(m, maxChars);
  if (wfSummary) return wfSummary;

  if (!isUnfinishedSubagentCard(m)) return undefined;
  const sections: string[] = [];
  const goal = m.content?.taskPrompt?.trim();
  if (goal) {
    sections.push(`${L('  ↳ 子代理目标：', '  ↳ Subagent goal: ')}${clipInline(goal.replace(/\s+/g, ' '), goalMaxChars)}`);
  }
  const transcript = m.content?.progress?.transcript;
  const transcriptSummary = transcript?.length ? summarizeTranscriptEntries(transcript, maxChars) : undefined;
  if (transcriptSummary) {
    sections.push(
      `${L('  ↳ 子代理中断前进度：', '  ↳ Subagent pre-interruption progress:')}\n${transcriptSummary.split('\n').map((l) => `    ${l}`).join('\n')}`,
    );
  } else {
    const progressLine = m.content?.progress?.line?.trim();
    if (progressLine) {
      sections.push(
        `${L('  ↳ 子代理最近进度：', '  ↳ Subagent latest progress: ')}${clipInline(progressLine.replace(/\s+/g, ' '), SUBAGENT_HANDOVER_STEP_OUT_MAX_CHARS)}`,
      );
    }
  }
  return sections.length > 0 ? sections.join('\n') : undefined;
}

/**
 * Antigravity 账号交接/重播生成 `contextSeed` 前，为仍缺内存 `progress.transcript`
 * 的未完成/失败原生子代理卡按 `sessionFile` / `transcriptIds` 只读补读磁盘转录尾部。
 * 不修改原始消息数组与消息库；仅返回浅克隆数组供本次序列化使用。
 */
export async function enrichAntigravityUnfinishedSubagentProgress(
  messages: readonly UnifiedMessage[],
  meta: Pick<SessionMeta, 'engine' | 'cwd' | 'antigravityAccountSlot' | 'engineSessionId'>,
  userDataDir: string | undefined,
): Promise<UnifiedMessage[]> {
  if (!antigravityAccountPoolSupported(meta.engine) || !userDataDir || messages.length === 0) {
    return messages as UnifiedMessage[];
  }
  const targetIndices: number[] = [];
  for (let i = messages.length - 1; i >= 0 && targetIndices.length < MAX_ENRICHED_SUBAGENT_CARDS; i -= 1) {
    const m = messages[i]!;
    if (m.kind !== 'tool_call') continue;
    if (!isUnfinishedSubagentCard(m)) continue;
    if (m.content?.progress?.transcript?.length) continue;
    const primaryId = m.content?.subagent?.transcriptIds?.[0];
    if (!primaryId) continue;
    targetIndices.push(i);
  }
  if (targetIndices.length === 0) return messages as UnifiedMessage[];

  let cloned: UnifiedMessage[] | undefined;
  for (const idx of targetIndices) {
    const m = messages[idx] as SubagentCardMsg;
    const sub = m.content?.subagent;
    const ids = sub?.transcriptIds?.length ? sub.transcriptIds : [];
    const collected: SubagentTranscriptEntry[] = [];
    let seqBase = 0;
    const multiChild = ids.length > 1;
    for (let childIdx = 0; childIdx < ids.length; childIdx += 1) {
      const agentId = ids[childIdx]!;
      try {
        let res = await readAntigravitySubagentTranscriptForSession({
          meta,
          userDataDir,
          agentId,
          sessionFile: ids.length === 1 ? sub?.sessionFile : undefined,
          seqBase,
        });
        // 记录的 sessionFile 陈旧/不存在时，放开 sessionFile 回落跨槽 resolvedExisting 再补读一次。
        if (ids.length === 1 && sub?.sessionFile && res.entries.length === 0 && (res.missing || res.unavailable)) {
          res = await readAntigravitySubagentTranscriptForSession({
            meta,
            userDataDir,
            agentId,
            sessionFile: undefined,
            seqBase,
          });
        }
        if (res.entries.length > 0) {
          const slice = multiChild && res.entries.length > MAX_ENTRIES_PER_MULTI_CHILD
            ? res.entries.slice(-MAX_ENTRIES_PER_MULTI_CHILD)
            : res.entries;
          const entries = multiChild
            ? slice.map((entry) =>
                entry.toolCallId ? { ...entry, toolCallId: `c${childIdx}_${entry.toolCallId}` } : entry,
              )
            : slice;
          collected.push(...entries);
          seqBase = res.nextSeq ?? seqBase + entries.length;
        }
      } catch (err) {
        log.debug('engine.antigravity', 'read subagent transcript for handover seed failed', {
          agentId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (collected.length === 0) continue;
    cloned ??= [...messages];
    cloned[idx] = {
      ...m,
      content: {
        ...m.content,
        progress: {
          ...m.content?.progress,
          transcript: collected,
        },
      },
    };
  }
  return cloned ?? (messages as UnifiedMessage[]);
}
