import type {
  ContentBlock,
  PromptResponse,
  SessionConfigOption,
  SessionNotification,
  ToolCallContent as AcpToolCallContent,
} from '@agentclientprotocol/sdk';

import type { PermissionOptionView, PlanEntry, SlashCommandInfo, ToolCallStatus, UnifiedMessage } from '@shared/types';
import { antigravityCanonicalModelId } from '@shared/antigravity';
import { captureTaskPrompt } from '@shared/subagentTranscript';

import { log } from '../../log/logger';
import { bucketsToBreakdown } from '../turnUsage';
import { isRecord, num, str } from './antigravityProtocol';

export function acpText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!isRecord(content)) return undefined;
  if (content.type === 'text') return str(content.text);
  if (content.type === 'resource' && isRecord(content.resource)) return str(content.resource.text);
  return undefined;
}

/** agy 的 rawInput 有两种形状：普通工具用小写键（`command` / `prompt`），
 *  `invoke_subagent` 这类 Go 结构体工具按导出字段原样透传（`Prompt` / `Role` /
 *  `TypeName`）。ACP 不归一化大小写，故这里统一按不区分大小写读取；只认字符串。 */
export function antigravityArg(
  input: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!input) return undefined;
  for (const key of keys) {
    const direct = str(input[key]);
    if (direct) return direct;
  }
  const entries = Object.entries(input);
  for (const key of keys) {
    const lowered = key.toLowerCase();
    for (const [actual, value] of entries) {
      if (actual.toLowerCase() !== lowered) continue;
      const text = str(value);
      if (text) return text;
    }
  }
  return undefined;
}

const SUBAGENT_TOOL = /invoke_subagent|start_subagent|define_subagent|subagent/;
const EXECUTE_TOOL = /run_command|send_command_input|command_status|notebook_execution/;
const EDIT_TOOL = /write_to_file|replace_file_content|multi_replace_file_content|notebook_edit|sed_file/;
const READ_TOOL = /view_file|list_dir|grep_search|find_by_name|search_web|read_url_content|read_resource|list_resources/;
const EXACT_SUBAGENT_TOOL = new RegExp(`^(?:${SUBAGENT_TOOL.source})$`);
const EXACT_EXECUTE_TOOL = new RegExp(`^(?:${EXECUTE_TOOL.source})$`);
const EXACT_EDIT_TOOL = new RegExp(`^(?:${EDIT_TOOL.source})$`);
const EXACT_READ_TOOL = new RegExp(`^(?:${READ_TOOL.source})$`);

/** ACP 工具分类。`rawInput.name` 与 `rawInput.toolName` **各自**参与子代理判定
 *  （agy 会把其中一个填成泛名、另一个才是真实工具名，取第一个命中即 task）；
 *  `CommandLine` 是命令的硬证据，压过 kind 的缺省/other。`title` 只允许**恰好
 *  等于**已知工具名时兜底 —— 命令原文里出现 `subagent` / `write_to_file` 是内容，
 *  不是工具身份（2026-11-09 误判回归）。 */
export function acpToolKind(kind: unknown, rawInput?: Record<string, unknown>, title?: string): string {
  const name = antigravityArg(rawInput, 'name');
  const toolName = antigravityArg(rawInput, 'toolName');
  if (name && SUBAGENT_TOOL.test(name.toLowerCase())) return 'task';
  if (toolName && SUBAGENT_TOOL.test(toolName.toLowerCase())) return 'task';
  // 真实 agy 的 invoke_subagent 不带 name/toolName，只有 `Prompt` + `TypeName`
  // （Go 导出字段）；这是子代理派发的结构化硬证据，不能只靠 title 是否恰好等于工具名。
  if (antigravityArg(rawInput, 'TypeName') && antigravityArg(rawInput, 'Prompt')) return 'task';
  if (kind === 'execute' || antigravityArg(rawInput, 'CommandLine')) return 'execute';
  switch (kind) {
    case 'read':
    case 'search':
    case 'fetch':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'think':
      return 'think';
    default:
      break;
  }
  const structured = name ?? toolName;
  if (structured) {
    const lower = structured.toLowerCase();
    if (EXECUTE_TOOL.test(lower)) return 'execute';
    if (EDIT_TOOL.test(lower)) return 'edit';
    if (READ_TOOL.test(lower)) return 'read';
  }
  const titleName = str(title)?.toLowerCase();
  if (titleName) {
    if (EXACT_SUBAGENT_TOOL.test(titleName)) return 'task';
    if (EXACT_EXECUTE_TOOL.test(titleName)) return 'execute';
    if (EXACT_EDIT_TOOL.test(titleName)) return 'edit';
    if (EXACT_READ_TOOL.test(titleName)) return 'read';
  }
  return 'other';
}

export function acpToolStatus(status: unknown): ToolCallStatus | undefined {
  switch (status) {
    case 'pending':
      return 'pending';
    case 'in_progress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return undefined;
  }
}

export function acpToolLocations(update: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(update.locations)) return undefined;
  const locations = update.locations
    .map((location) => (isRecord(location) ? str(location.path) : undefined))
    .filter((path): path is string => Boolean(path));
  return locations.length ? locations : undefined;
}

function rawOutputText(rawOutput: unknown): string | undefined {
  if (typeof rawOutput === 'string') return rawOutput;
  if (!isRecord(rawOutput)) return undefined;
  return str(rawOutput.output) ?? str(rawOutput.text) ?? str(rawOutput.error);
}

export function acpToolContent(
  update: Record<string, unknown>,
  rawInput: Record<string, unknown> | undefined,
): Parameters<typeof import('../toolCard').buildToolContent>[0] {
  const out: Parameters<typeof import('../toolCard').buildToolContent>[0] = {};
  const toolKind = acpToolKind(update.kind, rawInput, str(update.title));
  const texts: string[] = [];
  const content = Array.isArray(update.content) ? update.content as AcpToolCallContent[] : [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item.type === 'content') {
      const text = acpText(item.content);
      if (text) texts.push(text);
    } else if (item.type === 'diff') {
      const path = str(item.path);
      if (path) {
        out.diff = {
          path,
          ...(str(item.oldText) !== undefined ? { oldText: str(item.oldText) } : {}),
          ...(str(item.newText) !== undefined ? { newText: str(item.newText) } : {}),
        };
      }
    }
  }
  const output = rawOutputText(update.rawOutput);
  if (output && !texts.includes(output)) texts.push(output);
  if (texts.length) out.text = texts.join('\n');

  const input = rawInput ?? {};
  const command = antigravityArg(input, 'CommandLine', 'command');
  if (command) out.command = command;
  const exitCode = num(input.exitCode) ?? num(isRecord(update.rawOutput) ? update.rawOutput.exitCode : undefined);
  if (exitCode !== undefined) out.exitCode = exitCode;
  if (typeof input.content === 'string' && !('old_string' in input)) out.changeKind = 'add';
  else if ('old_string' in input || 'new_string' in input || 'oldText' in input) out.changeKind = 'modify';

  // 任务书只在**确认是子代理卡**时捕获：普通命令的 `description` 是命令说明，
  // 不是派发任务书（把它当子代理证据会让命令卡永久逃过历史收敛）。
  if (toolKind === 'task') {
    const task = captureTaskPrompt(antigravityArg(input, 'prompt', 'task', 'objective', 'description'));
    if (task) {
      out.taskPrompt = task.taskPrompt;
      out.taskPromptTruncated = task.taskPromptTruncated;
    }
  }
  return out;
}

/** 两份完全对称的重复输出（`X\nX`）收敛成一份；其余形态一律不猜。 */
function symmetricDuplicate(text: string): string | undefined {
  const middle = (text.length - 1) / 2;
  if (middle <= 0 || !Number.isInteger(middle) || text[middle] !== '\n') return undefined;
  const head = text.slice(0, middle);
  return head === text.slice(middle + 1) ? head : undefined;
}

/** 加载期收敛 Antigravity 历史里已知的**误判形态**：
 *
 *  - 误判签名 = `toolKind==='task'` + 带 `command` + `toolName===command`。
 *    误判来自 buildToolCard 的 toolName 回落 `rawInput.name ?? rawInput.toolName
 *    ?? update.title`：命令帧没有结构化工具名时 toolName 落成命令原文，而当时的
 *    title 子串判据又把含 `subagent` 的命令升成 task。真实 ACP 任务卡的 toolName
 *    是结构化工具名（`invoke_subagent` 等），别的引擎写的历史也是各自的工具名
 *    （`Bash` / `shell`……），都不会与 `command` 相等 —— 这条守卫同时挡住跨引擎历史。
 *  - 任一子代理证据字段在场即保留原样（subagent / taskPrompt / … / bgTracking），
 *    宁可漏收敛，不可把真实任务卡改坏。
 *  - 文本去重**只**在该误判卡上做，且只认两份完全对称的重复；正常 execute/read/
 *    search 卡的 `A\nA` 是合法输出，绝不启发式改写。
 */
export function reconcileAntigravityToolHistory(messages: UnifiedMessage[], sessionId?: string): UnifiedMessage[] {
  let changed = false;
  let demoted = 0;
  let deduped = 0;
  const out = messages.map((message) => {
    if (message.kind !== 'tool_call') return message;
    const content = message.content;
    if (
      !content?.command ||
      message.toolKind !== 'task' ||
      message.toolName !== content.command ||
      content.subagent ||
      content.taskPrompt ||
      content.taskPromptMissing ||
      content.taskPromptTruncated ||
      content.progress ||
      content.bgWait ||
      content.background ||
      content.receipt ||
      content.bgTracking
    ) return message;
    let next: UnifiedMessage = { ...message, toolKind: 'execute' };
    demoted += 1;
    const text = content.text;
    const dedupedText = text ? symmetricDuplicate(text) : undefined;
    if (dedupedText !== undefined) {
      next = { ...next, content: { ...content, text: dedupedText } };
      deduped += 1;
    }
    changed = true;
    return next;
  });
  if (changed) {
    log.debug('engine.antigravity', 'reconciled misfired task cards in history', {
      sessionId: sessionId ?? null,
      demoted,
      deduped,
    });
  }
  return changed ? out : messages;
}

export function acpPlanEntries(entries: unknown): PlanEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: PlanEntry[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const content = str(entry.content);
    if (!content) continue;
    out.push({
      content,
      status: entry.status === 'completed' ? 'completed' : entry.status === 'in_progress' ? 'in_progress' : 'pending',
      ...(str(entry.priority) ? { priority: str(entry.priority) } : {}),
    });
  }
  return out;
}

export function acpCommandCatalog(update: Record<string, unknown>): SlashCommandInfo[] {
  if (!Array.isArray(update.availableCommands)) return [];
  const out: SlashCommandInfo[] = [];
  for (const command of update.availableCommands) {
    if (!isRecord(command)) continue;
    const name = str(command.name);
    if (!name) continue;
    const hint = isRecord(command.input) ? str(command.input.hint) : undefined;
    out.push({
      name,
      ...(str(command.description) ? { description: str(command.description) } : {}),
      ...(hint ? { hint } : {}),
    });
  }
  return out;
}

export function acpPermissionOptions(options: unknown): PermissionOptionView[] {
  if (!Array.isArray(options)) return [];
  const out: PermissionOptionView[] = [];
  for (const option of options) {
    if (!isRecord(option)) continue;
    const optionId = str(option.optionId);
    const name = str(option.name);
    if (!optionId || !name) continue;
    out.push({
      optionId,
      name,
      kind: str(option.kind) ?? 'allow_once',
      ...(str(option.description) ? { description: str(option.description) } : {}),
    });
  }
  return out;
}

export function acpCumulativeBreakdown(response: PromptResponse | Record<string, unknown>): ReturnType<typeof bucketsToBreakdown> | undefined {
  const usage = isRecord(response.usage) ? response.usage : undefined;
  if (!usage) return undefined;
  const input = Math.max(0, Math.round(num(usage.inputTokens) ?? 0));
  const output = Math.max(0, Math.round(num(usage.outputTokens) ?? 0));
  const cacheRead = Math.max(0, Math.round(num(usage.cachedReadTokens) ?? 0));
  const cacheWrite = Math.max(0, Math.round(num(usage.cachedWriteTokens) ?? 0));
  const total = num(usage.totalTokens);
  const cached = cacheRead + cacheWrite;
  const excludesCache = total === undefined || Math.abs(total - (input + output + cached)) <= 1;
  const rawInput = excludesCache ? input : Math.max(0, input - cached);
  return bucketsToBreakdown({ input: rawInput, cacheRead, cacheWrite, output });
}

export function acpUsageUpdate(update: Record<string, unknown>): { used: number; size: number; costUsd?: number } | undefined {
  const used = num(update.used);
  const size = num(update.size);
  if (used === undefined && size === undefined) return undefined;
  const cost = isRecord(update.cost) ? num(update.cost.amount) : undefined;
  const currency = isRecord(update.cost) ? str(update.cost.currency) : undefined;
  return {
    used: Math.max(0, Math.round(used ?? 0)),
    size: Math.max(0, Math.round(size ?? 0)),
    ...(cost !== undefined && (!currency || currency === 'USD') ? { costUsd: cost } : {}),
  };
}

export function configOption(options: SessionConfigOption[], id: 'model' | 'thought_level' | 'mode'): SessionConfigOption | undefined {
  return options.find((option) => option.id === id || option.category === id);
}

export function configValues(option: SessionConfigOption | undefined): string[] {
  if (!option || !('options' in option) || !Array.isArray(option.options)) return [];
  return option.options.map((item) => (isRecord(item) && 'value' in item ? str(item.value) : undefined)).filter((value): value is string => Boolean(value));
}

/** 目录现在以 canonical 基名为模型身份（思考深度独立选择）。旧会话的
 *  `gemini-4-argon-high` 这类 variant 归一成基名；`thought` 仅用于兼容
 *  旧目录（available 仍是 variant 列表时）的回落。 */
export function resolveAntigravityModelId(
  base: string | undefined,
  _thought: string | undefined,
  available: readonly string[],
  previous?: string,
): string {
  if (base) {
    const canonical = antigravityCanonicalModelId(base, available);
    if (canonical) return canonical;
  }
  if (previous) {
    const canonical = antigravityCanonicalModelId(previous, available);
    if (canonical) return canonical;
  }
  return base ?? previous ?? '';
}

export function sessionUpdateOf(notification: SessionNotification): Record<string, unknown> | undefined {
  return isRecord(notification.update) ? notification.update : undefined;
}

export type AntigravityPromptBlock = ContentBlock;
