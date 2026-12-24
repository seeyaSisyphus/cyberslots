import type {
  PlanEntry,
  SlashCommandInfo,
  SubagentTranscriptEntry,
} from '@shared/types';
import { ompToolKind, ompToolTarget } from '@shared/ompTool';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import type { AskOption, AskQuestion, GenericQuestion, ParsedAskQuestions } from '../askForm';
import type { OmpFrame } from '../rpcTransport';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export type SubagentTitleTier = 'id' | 'name' | 'description';

export interface SubagentTitleCandidate {
  title: string;
  tier: SubagentTitleTier;
}

/** 提取子代理候选标题及优先级（`description` / `assignment` > `name` > `task` > `id`，不用 `agent`）。 */
export function subagentTitleCandidate(payload: Record<string, unknown>): SubagentTitleCandidate | undefined {
  const progress = isRecord(payload.progress) ? payload.progress : undefined;
  const description =
    firstNonEmptyLine(str(payload.description)) ??
    firstNonEmptyLine(progress ? str(progress.description) : undefined) ??
    firstNonEmptyLine(str(payload.assignment)) ??
    firstNonEmptyLine(progress ? str(progress.assignment) : undefined);
  if (description !== undefined) return { title: description, tier: 'description' };
  const name =
    firstNonEmptyLine(str(payload.name)) ??
    firstNonEmptyLine(progress ? str(progress.name) : undefined);
  if (name !== undefined) return { title: name, tier: 'name' };
  const task =
    firstNonEmptyLine(str(payload.task)) ??
    firstNonEmptyLine(progress ? str(progress.task) : undefined);
  if (task !== undefined) return { title: task, tier: 'description' };
  const id =
    firstNonEmptyLine(str(payload.id)) ??
    firstNonEmptyLine(progress ? str(progress.id) : undefined);
  if (id !== undefined) return { title: id, tier: 'id' };
  return undefined;
}

/** 子代理 rail 标题：人类可读描述/任务书首行 → 模型自选 name → 帧 id 兜底（不用 `agent`）。 */
export function subagentBackgroundTitle(payload: Record<string, unknown>): string | undefined {
  return subagentTitleCandidate(payload)?.title;
}

/** 批量 task（`args.tasks[]`）首个槽位的任务书（RPC 实测派发恒走批量形态）。 */
export function batchTaskOf(args: Record<string, unknown>): unknown {
  const tasks = args.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return undefined;
  const first = tasks[0];
  return isRecord(first) ? first.task : undefined;
}

/** 工具结果/进度信封里的后台任务结构（`details.async`）。 */
export function asyncJobOf(envelope: unknown): Record<string, unknown> | undefined {
  if (!isRecord(envelope)) return undefined;
  const details = isRecord(envelope.details) ? envelope.details : undefined;
  return details && isRecord(details.async) ? details.async : undefined;
}

/**
 * 巨型诊断字段裁剪（2026-12-14 omp `details.trace` 风暴事故）。
 *
 * omp 的 bash 工具把每次 fork 累积进 `details.trace.units[]`，并随进度/终态帧全量重发
 * （实测单帧 2.9MB）。`trace` 在本仓库**没有任何功能消费方** —— 真正被读取的是
 * `details.async`（后台任务生命周期）、`details.jobs` / `details.cancelled`（批量任务）、
 * `details.progress`（进度）与 `details.resolvedPath` / `details.path`（文件 locations），
 * 这些键一律原样保留。只把超过 16KiB 的诊断字段换成摘要（体量 + 事件数），
 * 小 trace 原样保留（常规命令零行为变化）。不改动入参，未裁剪时返回原对象。
 */
const OVERSIZED_DIAGNOSTIC_KEYS = new Set(['trace']);
const MAX_DIAGNOSTIC_BYTES = 16 * 1024;

export function stripOversizedToolDiagnostics<T>(envelope: T): T {
  if (!isRecord(envelope) || !isRecord(envelope.details)) return envelope;
  const details = envelope.details;
  let patched: Record<string, unknown> | undefined;
  for (const key of Object.keys(details)) {
    if (!OVERSIZED_DIAGNOSTIC_KEYS.has(key)) continue;
    const value = details[key];
    if (value === undefined) continue;
    let bytes: number;
    try {
      bytes = JSON.stringify(value)?.length ?? 0;
    } catch {
      continue; // 循环引用等异常结构：不碰，交给下游原有容错
    }
    if (bytes <= MAX_DIAGNOSTIC_BYTES) continue;
    patched ??= { ...details };
    const units = isRecord(value) && Array.isArray(value.units) ? value.units.length : undefined;
    patched[key] = {
      omitted: true,
      bytes,
      ...(units !== undefined ? { events: units } : {}),
      reason: 'oversized engine diagnostics stripped (omp trace-storm guard)',
    };
  }
  if (!patched) return envelope;
  return { ...envelope, details: patched } as T;
}

/** 文件工具终态的 `details.resolvedPath` → locations。 */
export function resolvedToolLocationsFor(toolName: string, value: unknown): string[] | undefined {
  if (toolName !== 'edit' && toolName !== 'write') return undefined;
  if (!isRecord(value) || !isRecord(value.details)) return undefined;
  const path = str(value.details.resolvedPath);
  return path ? [path] : undefined;
}

export function resultText(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (!isRecord(value)) return undefined;
  const content = value.content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    const text = str(item.text);
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function toolResultLocationsFor(toolName: string, value: unknown): string[] | undefined {
  if (toolName !== 'edit' && toolName !== 'write') return undefined;
  if (!isRecord(value) || !isRecord(value.details)) return undefined;
  const path = str(value.details.path) ?? str(value.details.file_path);
  return path ? [path] : undefined;
}

/** `recentOutput` 是字符串数组；对象形态按 text/line 兜底。 */
export function outputTailLines(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const lines: string[] = [];
  for (const item of raw) {
    const line = str(item) ?? (isRecord(item) ? (str(item.text) ?? str(item.line)) : undefined);
    if (line !== undefined) lines.push(line);
  }
  return lines.length > 0 ? lines.slice(-20) : undefined;
}

/** 进度帧的引擎原生当前行：`lastIntent` → 最近工具的 intent/tool。 */
export function engineProgressLine(progress: Record<string, unknown>): string | undefined {
  const intent = str(progress.lastIntent);
  if (intent !== undefined) return intent;
  const recentTools = Array.isArray(progress.recentTools) ? progress.recentTools : undefined;
  const lastTool = recentTools && recentTools.length > 0 ? recentTools[recentTools.length - 1] : undefined;
  return isRecord(lastTool) ? (str(lastTool.intent) ?? str(lastTool.tool)) : undefined;
}

/** 终态帧上的错误正文（`error` 可为字符串或 `{message}`；`errorMessage` 兜底）。 */
export function errorTextOf(detail: Record<string, unknown> | undefined): string | undefined {
  if (!detail) return undefined;
  const error = detail.error;
  if (typeof error === 'string' && error.length > 0) return error;
  if (isRecord(error)) {
    const message = str(error.message);
    if (message) return message;
  }
  return str(detail.errorMessage);
}

/** omp 待办 → CyberSlots 计划条目。 */
export function mapOmpTodos(raw: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: PlanEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const content = str(item.content);
    if (!content) continue;
    const status = str(item.status) ?? 'pending';
    if (status === 'abandoned') continue;
    out.push({
      content,
      status: status === 'completed' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending',
    });
  }
  return out.length > 0 ? out : undefined;
}

/** `TodoPhase[]` 拍平为计划条目。 */
export function mapOmpTodoPhases(raw: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const flat: unknown[] = [];
  for (const phase of raw) {
    if (!isRecord(phase) || !Array.isArray(phase.tasks)) continue;
    flat.push(...phase.tasks);
  }
  return mapOmpTodos(flat);
}

/** GUI 语境下不适用/危险的斜杠命令。 */
export const COMMAND_BLACKLIST = new Set<string>([
  'share',
  'export',
  'stats',
  'computer',
  'browser',
  'join',
  'collab',
  'say',
  'quit',
  'exit',
]);

/** RPC 命令目录项 → CS 斜杠菜单项。 */
export function commandInfoFrom(item: Record<string, unknown>): SlashCommandInfo | undefined {
  const name = str(item.name);
  if (!name || COMMAND_BLACKLIST.has(name)) return undefined;
  const description = str(item.description);
  const input = isRecord(item.input) ? item.input : undefined;
  const hint = input ? str(input.hint) : undefined;
  const rawSource = str(item.source)?.trim();
  const source = rawSource ? rawSource : undefined;
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    ...(hint !== undefined ? { hint } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

export function isOptionalInput(placeholder: string | undefined): boolean {
  return /\boptional\b|\bskip\b/i.test(placeholder ?? '');
}

/** 解析富 `ask` 帧的 `questions[]`（逐字段校验；不合法条目计入 `dropped`）。 */
export function parseAskQuestions(frame: Record<string, unknown>): ParsedAskQuestions {
  const raw = Array.isArray(frame.questions) ? frame.questions : [];
  const questions: AskQuestion[] = [];
  let dropped = 0;
  for (const item of raw) {
    if (!isRecord(item)) {
      dropped += 1;
      continue;
    }
    const id = str(item.id);
    const question = str(item.question);
    const optionsRaw = Array.isArray(item.options) ? item.options : undefined;
    if (!id || !question || !optionsRaw) {
      dropped += 1;
      continue;
    }
    const options: AskOption[] = [];
    for (const optionValue of optionsRaw) {
      if (!isRecord(optionValue)) {
        dropped += 1;
        continue;
      }
      const label = str(optionValue.label);
      if (!label) {
        dropped += 1;
        continue;
      }
      const description = str(optionValue.description);
      options.push(description ? { label, description } : { label });
    }
    const header = str(item.header);
    const recommended =
      typeof item.recommended === 'number' && Number.isInteger(item.recommended) && item.recommended >= 0
        ? item.recommended
        : undefined;
    questions.push({
      id,
      question,
      ...(header ? { header } : {}),
      options,
      multi: item.multi === true,
      ...(recommended !== undefined ? { recommended } : {}),
    });
  }
  return { questions, dropped };
}

export function parseGenericQuestion(frame: Record<string, unknown>): GenericQuestion | undefined {
  const method = str(frame.method);
  const title = str(frame.title) ?? '';
  switch (method) {
    case 'select': {
      const raw = Array.isArray(frame.options) ? frame.options : [];
      const options = raw.filter((option): option is string => typeof option === 'string' && option.length > 0);
      if (options.length === 0) return undefined;
      return { method: 'select', title, options, optional: false };
    }
    case 'confirm': {
      const message = str(frame.message);
      return { method: 'confirm', title, options: [], ...(message ? { message } : {}), optional: false };
    }
    case 'input': {
      const placeholder = str(frame.placeholder);
      return {
        method: 'input',
        title,
        options: [],
        ...(placeholder ? { placeholder } : {}),
        optional: isOptionalInput(placeholder),
      };
    }
    case 'editor': {
      const prefill = str(frame.prefill);
      return { method: 'editor', title, options: [], ...(prefill ? { prefill } : {}), optional: false };
    }
    default:
      return undefined;
  }
}

export interface OmpCompactionMarker {
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly tokensFreed?: number;
}

/** 提取 `omp` `shake`/`spotlight` 通过 `message_start` 广播的 `idle-compaction-marker` 水位指标。 */
export function extractOmpCompactionMarker(frame: OmpFrame): OmpCompactionMarker | undefined {
  const msg = isRecord(frame.message) ? frame.message : undefined;
  if (!msg || str(msg.role) !== 'custom' || str(msg.customType) !== 'idle-compaction-marker') {
    return undefined;
  }
  const details = isRecord(msg.details) ? msg.details : undefined;
  if (!details) return undefined;
  const tokensBefore = num(details.tokensBefore);
  const tokensAfter = num(details.tokensAfter);
  const tokensFreed = num(details.tokensFreed);
  if (tokensBefore === undefined && tokensAfter === undefined && tokensFreed === undefined) {
    return undefined;
  }
  return {
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    ...(tokensFreed !== undefined ? { tokensFreed } : {}),
  };
}

export function extractOmpCompactionTokensBefore(frame: OmpFrame): number | undefined {
  const result = isRecord(frame.result) ? frame.result : undefined;
  return result ? num(result.tokensBefore) : undefined;
}

export function extractOmpControlPlaneArgs(frame: OmpFrame): Record<string, unknown> {
  return isRecord(frame.arguments) ? frame.arguments : {};
}

export function hasExplicitOmpDefaultModelChange(raw: string): boolean {
  if (!raw.includes('"model_change"')) return false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes('"model_change"')) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    if (entry.type !== 'model_change' || entry.resolvedModelIsFallback === true) continue;
    const role = str(entry.role) ?? 'default';
    if (role !== 'default') continue;
    if (str(entry.model)) return true;
    if (str(entry.provider) && str(entry.modelId)) return true;
  }
  return false;
}

export function extractOmpSavedResumeModel(raw: string): string | undefined {
  let saved: string | undefined;
  let hasExplicitDefault = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    if (entry.type === 'model_change') {
      if (entry.resolvedModelIsFallback === true) continue;
      const role = str(entry.role) ?? 'default';
      if (role !== 'default') continue;
      const explicit = str(entry.model);
      if (explicit) {
        saved = explicit;
        hasExplicitDefault = true;
      } else {
        const provider = str(entry.provider);
        const modelId = str(entry.modelId);
        if (provider && modelId) {
          saved = `${provider}/${modelId}`;
          hasExplicitDefault = true;
        }
      }
    } else if (!hasExplicitDefault && entry.type === 'message' && isRecord(entry.message)) {
      const msg = entry.message;
      if (msg.role !== 'assistant') continue;
      const provider = str(msg.provider);
      const model = str(msg.model);
      if (provider && model && model !== '<synthetic>') {
        saved = `${provider}/${model}`;
      }
    }
  }
  return saved;
}

export function extractOmpDataRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function extractOmpSubRecord(parent: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(parent)) return undefined;
  const child = parent[key];
  return isRecord(child) ? child : undefined;
}

export function extractOmpCommandsArray(data: unknown): SlashCommandInfo[] {
  if (!isRecord(data) || !Array.isArray(data.commands)) return [];
  const commands: SlashCommandInfo[] = [];
  for (const item of data.commands) {
    if (!isRecord(item)) continue;
    const info = commandInfoFrom(item);
    if (info) commands.push(info);
  }
  return commands;
}

export function extractOmpModelSlugs(
  data: unknown,
  isBlocked: (provider: string | undefined, slug: string) => boolean,
): string[] {
  const models = isRecord(data) && Array.isArray(data.models) ? data.models : [];
  const values: string[] = [];
  for (const m of models) {
    if (!isRecord(m)) continue;
    const provider = str(m.provider);
    const id = str(m.id);
    const slug = provider && id ? `${provider}/${id}` : id;
    if (slug && !isBlocked(provider, slug)) values.push(slug);
  }
  return values;
}

export function extractOmpAssistantDelta(frame: OmpFrame): { type?: string; delta?: string } | undefined {
  const event = isRecord(frame.assistantMessageEvent) ? frame.assistantMessageEvent : undefined;
  if (!event) return undefined;
  return { type: str(event.type), delta: str(event.delta) };
}

export function extractOmpNarrationTexts(message: Record<string, unknown>): string[] {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i];
    if (!isRecord(block) || block.type !== 'thinking' || block.narration !== true) continue;
    const text = str(block.thinking);
    if (text !== undefined) texts.push(text);
  }
  return texts;
}

export function ompMessageHasDeliverableText(message: Record<string, unknown>): boolean {
  const content = message.content;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      return true;
    }
    if (
      block.type === 'thinking' &&
      block.narration === true &&
      typeof block.thinking === 'string' &&
      block.thinking.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

export function extractOmpDetailsJobs(envelope: unknown): {
  jobs: Array<{ id: string; jobId?: string; type?: string; status?: string }>;
  cancelled: Array<{ id: string; status?: string }>;
} {
  if (!isRecord(envelope) || !isRecord(envelope.details)) {
    return { jobs: [], cancelled: [] };
  }
  const details = envelope.details;
  const jobs: Array<{ id: string; jobId?: string; type?: string; status?: string }> = [];
  if (Array.isArray(details.jobs)) {
    for (const j of details.jobs) {
      if (!isRecord(j)) continue;
      const id = str(j.jobId) ?? str(j.id);
      if (!id) continue;
      jobs.push({
        id,
        ...(str(j.jobId) ? { jobId: str(j.jobId) } : {}),
        ...(str(j.type) ? { type: str(j.type) } : {}),
        ...(str(j.status) ? { status: str(j.status) } : {}),
      });
    }
  }
  const cancelled: Array<{ id: string; status?: string }> = [];
  if (Array.isArray(details.cancelled)) {
    for (const c of details.cancelled) {
      if (!isRecord(c)) continue;
      const id = str(c.id);
      if (!id) continue;
      cancelled.push({ id, ...(str(c.status) ? { status: str(c.status) } : {}) });
    }
  }
  return { jobs, cancelled };
}

export function extractOmpBatchJobEntries(
  envelope: unknown,
): Array<{ id: string; raw: Record<string, unknown> }> {
  if (!isRecord(envelope) || !isRecord(envelope.details)) return [];
  const details = envelope.details;
  const out: Array<{ id: string; raw: Record<string, unknown> }> = [];
  for (const key of ['jobs', 'results'] as const) {
    const list = details[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      const id = str(entry.id) ?? str(entry.jobId);
      if (id) out.push({ id, raw: entry });
    }
  }
  return out;
}

export function extractOmpDispatchMembers(
  args: Record<string, unknown> | undefined,
): Array<{ id: string; title?: string; titleTier?: SubagentTitleTier; agent?: string; taskPrompt?: string }> {
  const tasks = args?.tasks;
  if (!Array.isArray(tasks) || tasks.length <= 1) return [];
  const out: Array<{
    id: string;
    title?: string;
    titleTier?: SubagentTitleTier;
    agent?: string;
    taskPrompt?: string;
  }> = [];
  tasks.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const name = str(entry.name);
    const rawId = str(entry.id);
    const id = name ?? rawId ?? `slot:${index}`;
    const agent = str(entry.agent);
    const taskPrompt = str(entry.task);
    const titleCandidate = subagentTitleCandidate({
      ...(str(entry.description) ? { description: entry.description } : {}),
      ...(str(entry.assignment) ? { assignment: entry.assignment } : {}),
      ...(name ? { name } : {}),
      ...(!name && taskPrompt ? { task: taskPrompt } : {}),
      ...(rawId ? { id: rawId } : {}),
    });
    out.push({
      id,
      ...(titleCandidate ? { title: titleCandidate.title, titleTier: titleCandidate.tier } : {}),
      ...(agent ? { agent } : {}),
      ...(taskPrompt ? { taskPrompt } : {}),
    });
  });
  return out;
}

export function extractOmpBatchAckProgress(frame: OmpFrame): {
  asyncRunning: boolean;
  items: Array<{
    index: number;
    id: string;
    title?: string;
    titleTier?: SubagentTitleTier;
    agent?: string;
    taskPrompt?: string;
    taskPromptTruncated?: boolean;
    tokens?: number;
    durationMs?: number;
    toolCount?: number;
    model?: string;
    status?: string;
  }>;
} {
  const result = isRecord(frame.result) ? frame.result : undefined;
  const details = result && isRecord(result.details) ? result.details : undefined;
  const asyncRec = details && isRecord(details.async) ? details.async : undefined;
  const asyncRunning = str(asyncRec?.state) === 'running';
  const progressList = details && Array.isArray(details.progress) ? details.progress : [];
  const items: Array<{
    index: number;
    id: string;
    title?: string;
    titleTier?: SubagentTitleTier;
    agent?: string;
    taskPrompt?: string;
    taskPromptTruncated?: boolean;
    tokens?: number;
    durationMs?: number;
    toolCount?: number;
    model?: string;
    status?: string;
  }> = [];
  progressList.forEach((entry, fallbackIndex) => {
    if (!isRecord(entry)) return;
    const index = num(entry.index) ?? fallbackIndex;
    const id = str(entry.id) ?? str(entry.name) ?? `slot:${index}`;
    const agent = str(entry.agent);
    const captured = captureTaskPrompt(entry.task) ?? captureTaskPrompt(entry.assignment);
    const titleCandidate = subagentTitleCandidate(entry);
    const tokens = num(entry.tokens);
    const durationMs = num(entry.durationMs);
    const toolCount = num(entry.toolCount);
    const model = str(entry.resolvedModel) ?? str(entry.resolvedModelIdentity);
    const status = str(entry.status);
    items.push({
      index,
      id,
      ...(titleCandidate !== undefined ? { title: titleCandidate.title, titleTier: titleCandidate.tier } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(captured !== undefined
        ? { taskPrompt: captured.taskPrompt, taskPromptTruncated: captured.taskPromptTruncated }
        : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  });
  return { asyncRunning, items };
}

export function extractOmpSubagentItemsList(
  data: unknown,
): Array<{ id: string; parentToolCallId?: string; sessionFile?: string }> {
  if (!isRecord(data) || !Array.isArray(data.subagents)) return [];
  const out: Array<{ id: string; parentToolCallId?: string; sessionFile?: string }> = [];
  for (const item of data.subagents) {
    if (!isRecord(item)) continue;
    const id = str(item.id);
    if (id === undefined) continue;
    const parentToolCallId = str(item.parentToolCallId);
    const sessionFile = str(item.sessionFile);
    out.push({
      id,
      ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      ...(sessionFile !== undefined ? { sessionFile } : {}),
    });
  }
  return out;
}

export function extractOmpJsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as unknown);
    } catch {
      // 运行中半行/坏行：跳过这一行
    }
  }
  return out;
}

export function extractOmpSubagentBlockRecord(raw: unknown): Record<string, unknown> | undefined {
  return isRecord(raw) ? raw : undefined;
}

export interface ParsedMcpLine {
  readonly id?: string;
  readonly method?: string;
  readonly progressToken?: string;
  readonly params?: Record<string, unknown>;
  readonly errorMessage?: string;
  readonly hasError: boolean;
  readonly result: unknown;
}

export function parseMcpLineMessage(line: string): ParsedMcpLine | 'non-json' | 'not-object' {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return 'non-json';
  }
  if (!isRecord(message)) return 'not-object';
  const id = typeof message.id === 'string' ? message.id : undefined;
  const method = typeof message.method === 'string' ? message.method : undefined;
  const params = isRecord(message.params) ? message.params : undefined;
  const progressToken =
    params && typeof params.progressToken === 'string' ? params.progressToken : undefined;
  const hasError = isRecord(message.error);
  const errorMessage =
    hasError && isRecord(message.error) && typeof message.error.message === 'string'
      ? message.error.message
      : undefined;
  return {
    id,
    method,
    progressToken,
    params,
    hasError,
    errorMessage,
    result: message.result,
  };
}

export function parseMcpHttpResponsePayload(
  text: string,
  id: string,
): { hasError: boolean; errorMessage?: string; result: unknown } | undefined {
  const candidates: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) candidates.push(trimmed);
  else {
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('data:')) candidates.push(line.slice(5).trim());
    }
  }
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (isRecord(parsed) && parsed.id === id) {
      const hasError = isRecord(parsed.error);
      const errorMessage =
        hasError && isRecord(parsed.error) && typeof parsed.error.message === 'string'
          ? parsed.error.message
          : undefined;
      return { hasError, errorMessage, result: parsed.result };
    }
  }
  return undefined;
}

export function extractMcpToolEntries(
  result: unknown,
): Array<{ name: string; description?: string; inputSchema?: unknown }> {
  const tools = isRecord(result) && Array.isArray(result.tools) ? result.tools : [];
  const out: Array<{ name: string; description?: string; inputSchema?: unknown }> = [];
  for (const item of tools) {
    if (!isRecord(item) || typeof item.name !== 'string' || item.name.length === 0) continue;
    out.push({
      name: item.name,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(item.inputSchema !== undefined ? { inputSchema: item.inputSchema } : {}),
    });
  }
  return out;
}

export function coerceMcpCallResult(result: unknown): {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
} {
  if (!isRecord(result)) return { content: [], isError: true };
  const rawContent = Array.isArray(result.content) ? result.content : [];
  const content: Array<{ type: 'text'; text: string }> = [];
  for (const block of rawContent) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      content.push({ type: 'text', text: block.text });
    }
  }
  return {
    content,
    ...(result.isError === true ? { isError: true } : {}),
  };
}

export function extractOmpInputSchemaRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function extractMcpOutcome(result: unknown): {
  content: Array<Record<string, unknown>>;
  details?: unknown;
  isError?: boolean;
} {
  if (!isRecord(result)) return { content: [], isError: true };
  const content = Array.isArray(result.content)
    ? result.content.filter(isRecord).map((item) => ({ ...item }))
    : [];
  return {
    content,
    ...(result.structuredContent !== undefined ? { details: result.structuredContent } : {}),
    ...(result.isError === true ? { isError: true } : {}),
  };
}

export function extractOmpContextAndWindow(data: unknown): Record<string, unknown> | undefined {
  return extractOmpSubRecord(data, 'contextUsage');
}

export function extractOmpMessageFields(frame: OmpFrame): Record<string, unknown> | undefined {
  return isRecord(frame.message) ? frame.message : undefined;
}

export function extractOmpErrorFields(frame: OmpFrame): Record<string, unknown> | undefined {
  return isRecord(frame.error) ? frame.error : undefined;
}

export function extractOmpArgsFields(frame: OmpFrame): Record<string, unknown> | undefined {
  return isRecord(frame.args) ? frame.args : undefined;
}

export function extractOmpUsageFields(message: Record<string, unknown>): Record<string, unknown> | undefined {
  return isRecord(message.usage) ? message.usage : undefined;
}

export function extractOmpGoalRecord(value: unknown): Record<string, unknown> | undefined {
  return extractOmpSubRecord(value, 'goal');
}

export const OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES = 20_000;

export function parseOmpSubagentEntries(
  rawEntries: readonly unknown[],
  opts: { cwd?: string; seqBase?: number } = {},
): { entries: SubagentTranscriptEntry[]; taskPrompt?: string; nextSeq: number; truncated: boolean } {
  const out: SubagentTranscriptEntry[] = [];
  let seq = Math.max(0, Math.trunc(opts.seqBase ?? 0));
  let taskPrompt: string | undefined;

  const safeJson = (v: unknown) => {
    try {
      return JSON.stringify(v ?? {});
    } catch {
      return String(v);
    }
  };
  const messageText = (content: unknown): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const parts: string[] = [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join('\n');
  };
  const timestampOf = (entry: Record<string, unknown>, message: Record<string, unknown>): number => {
    const iso = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    if (Number.isFinite(iso)) return iso;
    const ms = typeof message.timestamp === 'number' ? message.timestamp : Number.NaN;
    return Number.isFinite(ms) ? ms : 0;
  };

  for (const raw of rawEntries) {
    if (!isRecord(raw) || raw.type !== 'message') continue;
    const message = isRecord(raw.message) ? raw.message : undefined;
    if (!message) continue;
    const role = typeof message.role === 'string' ? message.role : '';
    const ts = timestampOf(raw, message);

    if (role === 'user') {
      if (taskPrompt === undefined) {
        const text = messageText(message.content);
        if (text.trim()) taskPrompt = text;
      }
      continue;
    }

    if (role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          out.push({ seq: seq++, kind: 'text', text: block.text, ts });
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          out.push({ seq: seq++, kind: 'think', text: block.thinking, ts });
        } else if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
          const args = isRecord(block.arguments) ? block.arguments : undefined;
          const target = ompToolTarget(block.name, args, opts.cwd);
          const toolKind = ompToolKind(block.name);
          out.push({
            seq: seq++,
            kind: 'tool_call',
            text: target ?? block.name,
            toolName: block.name,
            ...(toolKind !== undefined ? { toolKind } : {}),
            input: safeJson(block.arguments),
            toolCallId: block.id,
            ts,
          });
        }
      }
      continue;
    }

    if (role === 'toolResult') {
      const toolCallId = str(message.toolCallId);
      const output = messageText(message.content);
      out.push({
        seq: seq++,
        kind: 'tool_result',
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(output ? { output } : {}),
        ok: message.isError !== true,
        ts,
      });
    }
  }

  let truncated = false;
  let retained = out;
  if (out.length > OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES) {
    truncated = true;
    retained = out.slice(out.length - OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES);
  }
  return {
    ...(taskPrompt !== undefined ? { taskPrompt } : {}),
    entries: retained,
    nextSeq: seq,
    truncated,
  };
}
