/**
 * antigravityWorkflowLog — AGY `run_workflow` 的纯文本解析边界。
 *
 * 只做四件事：精确识别 run_workflow 工具帧、把官方 `task-<n>.log` 全量快照解析为
 * `WorkflowPhaseView[]`、解析 task completion 里的最终 `Logs:` 区块、以及从子代理
 * `transcript_full.jsonl` 归一累计用量 / 实际模型 / finish result。
 *
 * 零 IO、零适配器依赖；转录行一律复用 `parseAntigravityTranscriptStep`，不复制其
 * wire 解析逻辑。任务日志按行全等判形，未知行只忽略、绝不猜成成员（契约 225）。
 */
import type { WorkflowAgentView, WorkflowPhaseView } from '@shared/types';

import { SubagentGenClock } from '../ompShared/subagentUsage';
import { mapWorkflowAgentState } from '../workflowView';
import { str } from './antigravityProtocol';
import {
  parseAntigravityTranscriptStep,
  type AntigravityTranscriptStep,
} from './antigravityTranscriptWatch';
import { agyRecord, parseAgyJsonRecord } from './dialect/wireParse';

export const ANTIGRAVITY_WORKFLOW_TOOL_NAME = 'run_workflow';
export const ANTIGRAVITY_WORKFLOW_TOOL_TITLE = 'Run run_workflow';

const PENDING_AGENT_PREFIX = 'agy-workflow-pending:';
const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const AGENT_LINE_RE = new RegExp(
  `^- \\[agent:[^\\]\\s](?:[^\\]]*[^\\]\\s])?\\] (.+?): (running|done|failed|error|canceled|cancelled|stopped|pending|queued)(?: \\((${UUID_SOURCE})\\))?(?:: (.*))?$`,
);
const PHASE_LINE_RE = /^- \[phase\] (.+)$/;
const LOGS_MARKER_RE = /^Logs:[ \t]*$/m;
const WORKFLOW_HEADER_RE = /Workflow "([^"]*)" (completed|failed|canceled|cancelled)\./;
const LOG_SECTION_RE = /^- \[([^\]]+)\]$/;
const LOG_FILE_LINE_RE = /(?:\r?\n)?Log:[^\r\n]*\s*$/i;
const USER_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;
const RESULT_ESCAPE_RE = /\\(?:u([0-9a-fA-F]{4})|([\\/"bfnrt]))/g;
const RESULT_ESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\',
  '/': '/',
  '"': '"',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

/** 精确识别 ACP / transcript 的 run_workflow：名称必须是全等 `run_workflow`，标题只认全等 `Run run_workflow`。 */
export function isAntigravityWorkflowTool(
  update: Record<string, unknown> | undefined,
  rawInput?: Record<string, unknown>,
): boolean {
  const input = rawInput ?? agyRecord(update?.rawInput);
  const title = str(update?.title);
  const updateName = str(update?.name);
  const inputName = str(input?.name);
  if (title !== undefined && title !== ANTIGRAVITY_WORKFLOW_TOOL_TITLE) return false;
  if (updateName !== undefined && updateName !== ANTIGRAVITY_WORKFLOW_TOOL_NAME) return false;
  if (inputName !== undefined && inputName !== ANTIGRAVITY_WORKFLOW_TOOL_NAME) return false;
  return (
    title === ANTIGRAVITY_WORKFLOW_TOOL_TITLE ||
    updateName === ANTIGRAVITY_WORKFLOW_TOOL_NAME ||
    inputName === ANTIGRAVITY_WORKFLOW_TOOL_NAME
  );
}

/** 官方任务日志在成员 UUID 到达前使用的稳定临时 id（同一快照内按 phase + role + 出场次序定位）。 */
export function antigravityWorkflowPendingAgentId(
  phaseIndex: number,
  role: string,
  ordinal: number,
): string {
  return `${PENDING_AGENT_PREFIX}${phaseIndex}:${role}:${ordinal}`;
}

export function isAntigravityWorkflowPendingAgentId(id: string): boolean {
  return id.startsWith(PENDING_AGENT_PREFIX);
}

function unescapeResultBody(body: string): string {
  return body.replace(
    RESULT_ESCAPE_RE,
    (_match: string, hex: string | undefined, escaped: string | undefined) => {
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      return RESULT_ESCAPES[escaped ?? ''] ?? escaped ?? '';
    },
  );
}

/** `done (uuid): "..."` 的正文：优先按 JSON 字符串解码；被引擎截断（缺右引号）时按同一转义表宽松解码。 */
function decodeTaskLogResult(raw: string): string {
  if (!raw.startsWith('"')) return raw.trimEnd();
  const closed = raw.endsWith('"');
  try {
    const parsed: unknown = parseAgyJsonRecord(closed ? raw : `${raw}"`);
    if (typeof parsed === 'string') return parsed;
  } catch {
    // 截断或非法转义：走宽松解码，保留已到达的正文。
  }
  return unescapeResultBody(closed ? raw.slice(1, -1) : raw.slice(1));
}

export interface AntigravityWorkflowTaskLogOptions {
  /** 上一次完整快照的 phases：用于把无 id 成员补挂 UUID 时保留已补的模型 / 用量等字段。 */
  previous?: readonly WorkflowPhaseView[];
}

/**
 * 官方 `task-<n>.log` 全量快照 → `WorkflowPhaseView[]`。
 *
 * 语法只认 `- [phase] <title>` 与 `- [agent:<type>] <role>: <state>[ (<uuid>)][: <result>]`；
 * 其余行（日志正文、`- [<role> Result]` 结果块、残缺行）一律忽略。同一 phase + role
 * 按出场次序编号，因而无 id 快照与随后补 UUID 的快照能稳定命中同一成员。
 */
export function parseAntigravityWorkflowTaskLog(
  text: string,
  options?: AntigravityWorkflowTaskLogOptions,
): WorkflowPhaseView[] {
  const previousById = new Map<string, WorkflowAgentView>();
  for (const phase of options?.previous ?? []) {
    for (const agent of phase.agents) previousById.set(agent.id, agent);
  }

  const phases: WorkflowPhaseView[] = [];
  const phaseIndexByTitle = new Map<string, number>();
  const roleCounts = new Map<string, number>();
  let currentPhaseIndex = -1;

  const ensurePhase = (title: string): number => {
    const existing = phaseIndexByTitle.get(title);
    if (existing !== undefined) {
      currentPhaseIndex = existing;
      return existing;
    }
    const index = phases.length;
    phases.push({ title, agents: [] });
    phaseIndexByTitle.set(title, index);
    currentPhaseIndex = index;
    return index;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.startsWith('- [')) continue;

    const phaseMatch = PHASE_LINE_RE.exec(line);
    if (phaseMatch) {
      ensurePhase(phaseMatch[1]!);
      continue;
    }

    const agentMatch = AGENT_LINE_RE.exec(line);
    if (!agentMatch) continue;

    const label = agentMatch[1]!.trim();
    if (!label) continue;
    if (currentPhaseIndex < 0) ensurePhase('');

    const phase = phases[currentPhaseIndex]!;
    const state = mapWorkflowAgentState(agentMatch[2]!);
    const childId = agentMatch[3];
    const result = agentMatch[4];
    const roleKey = `${currentPhaseIndex}\u0000${label}`;
    const ordinal = roleCounts.get(roleKey) ?? 0;
    roleCounts.set(roleKey, ordinal + 1);
    const pendingId = antigravityWorkflowPendingAgentId(currentPhaseIndex, label, ordinal);
    const id = childId ?? pendingId;
    const existingIndex = phase.agents.findIndex((agent) => agent.id === id || agent.id === pendingId);
    const prior = previousById.get(id) ?? previousById.get(pendingId);
    const agent: WorkflowAgentView = {
      ...(prior ?? (existingIndex >= 0 ? phase.agents[existingIndex] : {})),
      id,
      label,
      state,
      phaseIndex: currentPhaseIndex,
      phaseTitle: phase.title,
    };
    if (result !== undefined) agent.resultPreview = decodeTaskLogResult(result);
    if (existingIndex >= 0) {
      phase.agents[existingIndex] = agent;
    } else {
      phase.agents.push(agent);
    }
  }

  return phases;
}

export interface AntigravityWorkflowLogSection {
  title: string;
  phaseTitle: string;
  text: string;
}

export interface AntigravityWorkflowLogs {
  description?: string;
  /** 仅在 completion 头部明确给出结局时存在；缺头部不伪造 false。 */
  completed?: boolean;
  /** `Logs:` 之后的完整正文（已剥掉系统包装与尾部引擎日志路径）。 */
  logs: string;
  phaseTitles: string[];
  sections: AntigravityWorkflowLogSection[];
}

/**
 * task completion 的最终 `Logs:` 区块。结果块正文全量保留（契约 225），但不把
 * `- [<role> Result]` 猜成成员；`Log: file:///...` 只作引擎元数据剥除，绝不据此读盘。
 */
export function parseAntigravityWorkflowCompletionLogs(
  text: string,
): AntigravityWorkflowLogs | undefined {
  const marker = LOGS_MARKER_RE.exec(text);
  if (!marker) return undefined;

  const body = text
    .slice(marker.index + marker[0].length)
    .replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, '')
    .replace(LOG_FILE_LINE_RE, '')
    .replace(/\s+$/, '');
  const header = WORKFLOW_HEADER_RE.exec(text.slice(0, marker.index));
  const phaseTitles: string[] = [];
  const sections: AntigravityWorkflowLogSection[] = [];
  let section: AntigravityWorkflowLogSection | undefined;
  let currentPhaseTitle = '';

  const flush = (): void => {
    if (!section) return;
    section.text = section.text.replace(/\s+$/, '');
    sections.push(section);
    section = undefined;
  };

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const phaseMatch = PHASE_LINE_RE.exec(line);
    if (phaseMatch) {
      flush();
      currentPhaseTitle = phaseMatch[1]!;
      phaseTitles.push(currentPhaseTitle);
      continue;
    }
    if (AGENT_LINE_RE.test(line)) {
      flush();
      continue;
    }
    const sectionMatch = LOG_SECTION_RE.exec(line);
    if (sectionMatch && !sectionMatch[1]!.startsWith('agent:') && sectionMatch[1] !== 'phase') {
      flush();
      section = { title: sectionMatch[1]!, phaseTitle: currentPhaseTitle, text: '' };
      continue;
    }
    if (section) section.text += `${section.text ? '\n' : ''}${line}`;
  }
  flush();

  return {
    ...(header?.[1] !== undefined ? { description: header[1] } : {}),
    ...(header?.[2] !== undefined ? { completed: header[2] === 'completed' } : {}),
    logs: body,
    phaseTitles,
    sections,
  };
}

export interface AntigravityWorkflowChildSnapshot {
  taskPrompt?: string;
  model?: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  plannerCalls: number;
  toolCalls: number;
  generationMs?: number;
  finishResult?: string;
}

function normalizeTaskPrompt(content: string): string {
  const match = USER_REQUEST_RE.exec(content);
  return (match?.[1] ?? content).trim();
}

function finishResultOf(args: Record<string, unknown>): string | undefined {
  const value = args.result ?? args.Result;
  if (typeof value === 'string') return value;
  if (value === undefined) return undefined;
  return JSON.stringify(value);
}

/**
 * 子代理 `transcript_full.jsonl` 累计快照：任务书 / 最后实际模型 / input+cacheRead+output
 * 累计 / planner 调用数 / 工具调用数 / finish result。同名 step_index 只保留最后一条，
 * 避免全量重读时把同一 planner 请求重复计入。
 */
export function parseAntigravityWorkflowChildTranscript(
  text: string,
): AntigravityWorkflowChildSnapshot {
  const planners = new Map<number, Extract<AntigravityTranscriptStep, { kind: 'planner' }>>();
  const generationClock = new SubagentGenClock();
  let taskPrompt: string | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;

    let record: Record<string, unknown> | undefined;
    let step: AntigravityTranscriptStep | undefined;
    try {
      record = agyRecord(parseAgyJsonRecord(line));
      if (!record) continue;
      if (taskPrompt === undefined) {
        const content = str(record.content);
        if (
          content !== undefined &&
          str(record.source) === 'USER_EXPLICIT' &&
          str(record.type) === 'USER_INPUT'
        ) {
          taskPrompt = normalizeTaskPrompt(content);
        }
      }
      step = parseAntigravityTranscriptStep(line);
      generationClock.observeLine(JSON.stringify({
        timestamp: str(record.created_at),
        ...(step?.kind === 'planner'
          ? {
              message: {
                role: 'assistant',
                ...(step.model !== undefined ? { model: step.model } : {}),
                usage: {
                  input: step.inputTokens ?? 0,
                  cacheRead: step.cacheReadTokens ?? 0,
                  output: step.outputTokens ?? 0,
                },
              },
            }
          : {}),
      }));
    } catch {
      continue;
    }
    if (step?.kind === 'planner') planners.set(step.stepIndex, step);
  }

  const ordered = [...planners.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  let model: string | undefined;
  let finishResult: string | undefined;

  for (const step of ordered) {
    inputTokens += step.inputTokens ?? 0;
    cacheReadTokens += step.cacheReadTokens ?? 0;
    outputTokens += step.outputTokens ?? 0;
    if (step.model) model = step.model;
    toolCalls += step.toolCalls.length;
    for (const call of step.toolCalls) {
      if (call.name.toLowerCase() !== 'finish') continue;
      const result = finishResultOf(call.args);
      if (result !== undefined) finishResult = result;
    }
  }

  return {
    ...(taskPrompt !== undefined ? { taskPrompt } : {}),
    ...(model !== undefined ? { model } : {}),
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
    plannerCalls: ordered.length,
    toolCalls,
    ...(generationClock.totalMs() !== undefined ? { generationMs: generationClock.totalMs() } : {}),
    ...(finishResult !== undefined ? { finishResult } : {}),
  };
}
