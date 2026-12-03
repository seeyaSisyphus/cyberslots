import type {
  ClientSideConnection,
  ContentBlock,
  LoadSessionResponse,
  NewSessionResponse,
  ToolCallContent as AcpToolCallContent,
} from '@agentclientprotocol/sdk';

import type { UnifiedMessage } from '@shared/types';
import { antigravityCanonicalModelId } from '@shared/antigravity';
import { isSwarmAuxiliaryMember } from '@shared/swarmRail';
import { captureTaskPrompt } from '@shared/subagentTranscript';

import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { acpText } from '../acp/acpWire';
import { compatAudit } from '../compatAudit';
import { num, str } from './antigravityProtocol';
import {
  acpRecordProp,
  canonicalSwarmToolName,
  decodeAntigravitySwarmTasks,
  stripOuterQuotes,
} from './dialect';
import { agyRecord } from './dialect/wireParse';
import type { AntigravitySessionParams } from './antigravitySessionInput';
import type { AntigravityTurnSuppression } from './antigravityTurnSuppression';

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
const EDIT_TOOL = /write_to_file|replace_file_content|multi_replace_file_content|edit_file|write_file|notebook_edit|sed_file/;
const READ_TOOL = /view_file|list_dir|grep_search|find_by_name|search_web|read_url_content|read_resource|list_resources|read_board/;
const EXACT_SUBAGENT_TOOL = new RegExp(`^(?:${SUBAGENT_TOOL.source})$`);
const EXACT_EXECUTE_TOOL = new RegExp(`^(?:${EXECUTE_TOOL.source})$`);
const EXACT_EDIT_TOOL = new RegExp(`^(?:${EDIT_TOOL.source})$`);
const EXACT_READ_TOOL = new RegExp(`^(?:${READ_TOOL.source})$`);

function unquoteArg(val: string | undefined): string | undefined {
  return stripOuterQuotes(val);
}

export function acpSwarmAction(rawInput?: Record<string, unknown>): string | undefined {
  return unquoteArg(antigravityArg(rawInput, 'action'))?.toLowerCase();
}

export function acpSwarmTasksSignature(rawInput?: Record<string, unknown>): string | undefined {
  return decodeAntigravitySwarmTasks(acpRecordProp(rawInput, 'tasks'))?.signature;
}

export function acpSwarmPromptText(rawInput?: Record<string, unknown>): string | undefined {
  const brief = antigravityArg(rawInput, 'brief');
  const decoded = decodeAntigravitySwarmTasks(acpRecordProp(rawInput, 'tasks'));
  if (!decoded) return brief;
  return brief ? `${brief}\n\n${decoded.lines.join('\n')}` : decoded.lines.join('\n');
}

export function acpSwarmWorkerName(rawInput?: Record<string, unknown>): string | undefined {
  const candidate = unquoteArg(antigravityArg(rawInput, 'name'));
  if (candidate && candidate.toLowerCase() !== 'swarm') return candidate;
  const decoded = decodeAntigravitySwarmTasks(acpRecordProp(rawInput, 'tasks'));
  if (!decoded) return undefined;
  return decoded.firstWorkerName ?? 'workers';
}

/** 显式识别带非 Swarm 工具身份/执行证据的 ACP 帧，防止标题或泛字段 collide 进 Swarm 工具分类。 */
export function isExplicitNonSwarmTool(
  update: Record<string, unknown>,
  rawInput?: Record<string, unknown>,
): boolean {
  if (update.kind === 'execute' || antigravityArg(rawInput, 'CommandLine') !== undefined) return true;
  if (
    typeof update.kind === 'string' &&
    update.kind !== '' &&
    update.kind !== 'other' &&
    update.kind !== 'switch_mode'
  ) {
    return true;
  }
  const explicitName = str(update.name) ?? antigravityArg(rawInput, 'toolName');
  if (explicitName && canonicalSwarmToolName(explicitName) === undefined) return true;
  const title = str(update.title)?.trim();
  if (title && /^run\s+\S+/i.test(title) && canonicalSwarmToolName(title) === undefined) return true;
  return false;
}

/** ACP 工具分类。`rawInput.name` 与 `rawInput.toolName` **各自**参与子代理判定
 *  （agy 会把其中一个填成泛名、另一个才是真实工具名，取第一个命中即 task）；
 *  `CommandLine` 是命令的硬证据，压过 kind 的缺省/other。`title` 只允许**恰好
 *  等于**已知工具名时兜底 —— 命令原文里出现 `subagent` / `write_to_file` 是内容，
 *  不是工具身份（2026-11-09 误判回归）。 */
export function acpSwarmWorkerAction(update: Record<string, unknown>, rawInput?: Record<string, unknown>): boolean {
  if (isExplicitNonSwarmTool(update, rawInput)) return false;
  if (acpSwarmAction(rawInput) !== 'add') return false;
  if (canonicalSwarmToolName(str(update.name) ?? str(update.title)) === 'swarm') return true;
  if (canonicalSwarmToolName(antigravityArg(rawInput, 'toolName')) === 'swarm') return true;
  const topName = unquoteArg(antigravityArg(rawInput, 'name'));
  const explicitWorkerName = topName && topName.toLowerCase() !== 'swarm' ? topName : undefined;
  if (antigravityArg(rawInput, 'brief') !== undefined && explicitWorkerName !== undefined) return true;
  const decodedTasks = decodeAntigravitySwarmTasks(acpRecordProp(rawInput, 'tasks'));
  return Boolean(
    decodedTasks &&
      ((decodedTasks.workerNames?.length ?? 0) > 0 || explicitWorkerName !== undefined) &&
      acpSwarmWorkerName(rawInput) !== undefined,
  );
}

/** `monitor` / `narrator` 属常驻守护成员，不持有交付终态，绑定会话路径后立即收为回执卡。 */
export function acpSwarmAuxiliaryAction(update: Record<string, unknown>, rawInput?: Record<string, unknown>): boolean {
  if (!acpSwarmWorkerAction(update, rawInput)) return false;
  const rawTasks = acpRecordProp(rawInput, 'tasks');
  if (Array.isArray(rawTasks) && rawTasks.length > 0) {
    const decoded = decodeAntigravitySwarmTasks(rawTasks);
    if (!decoded) return false;
    const named = decoded.workerNames ?? [];
    if (named.length === rawTasks.length) {
      return named.every((name) => isSwarmAuxiliaryMember(name));
    }
    if (named.length > 0 && !named.every((name) => isSwarmAuxiliaryMember(name))) {
      return false;
    }
    const topName = unquoteArg(antigravityArg(rawInput, 'name'));
    return Boolean(topName && topName.toLowerCase() !== 'swarm' && isSwarmAuxiliaryMember(topName));
  }
  const workerName = acpSwarmWorkerName(rawInput);
  return Boolean(workerName && isSwarmAuxiliaryMember(workerName));
}

export function acpToolKind(kind: unknown, rawInput?: Record<string, unknown>, title?: string, updateName?: string): string {
  if (kind === 'execute' || antigravityArg(rawInput, 'CommandLine')) return 'execute';
  if (acpSwarmWorkerAction({ kind, name: updateName, title }, rawInput)) return 'task';
  const swarmAct = acpSwarmAction(rawInput);
  const swarmTool = !isExplicitNonSwarmTool({ kind, name: updateName, title }, rawInput)
    ? canonicalSwarmToolName(updateName) ??
      canonicalSwarmToolName(antigravityArg(rawInput, 'toolName', 'name')) ??
      canonicalSwarmToolName(str(title))
    : undefined;
  if (swarmTool === 'swarm' && (swarmAct === 'status' || swarmAct === 'models')) return 'read';
  if (swarmTool === 'read_board') return 'read';
  if (swarmTool !== undefined) return 'other';
  const name = antigravityArg(rawInput, 'name');
  const toolName = antigravityArg(rawInput, 'toolName');
  if (name && SUBAGENT_TOOL.test(name.toLowerCase())) return 'task';
  if (toolName && SUBAGENT_TOOL.test(toolName.toLowerCase())) return 'task';
  // 真实 agy 的 invoke_subagent 不带 name/toolName，只有 `Prompt` + `TypeName`
  // （Go 导出字段）；这是子代理派发的结构化硬证据，不能只靠 title 是否恰好等于工具名。
  if (antigravityArg(rawInput, 'TypeName') && antigravityArg(rawInput, 'Prompt')) return 'task';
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

function mcpContentText(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parts: string[] = [];
  for (const rawItem of raw) {
    if (typeof rawItem === 'string' && rawItem) {
      parts.push(rawItem);
      continue;
    }
    const item = agyRecord(rawItem);
    if (!item) continue;
    if ((item.type === 'text' || item.type === undefined) && typeof item.text === 'string' && item.text) {
      parts.push(item.text);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function rawOutputText(rawOutputRaw: unknown): string | undefined {
  if (typeof rawOutputRaw === 'string') return rawOutputRaw;
  if (Array.isArray(rawOutputRaw)) return mcpContentText(rawOutputRaw);
  const rawOutput = agyRecord(rawOutputRaw);
  if (!rawOutput) return undefined;
  const direct = str(rawOutput.output) ?? str(rawOutput.text) ?? str(rawOutput.error);
  if (direct) return direct;
  const contentText = mcpContentText(rawOutput.content);
  if (contentText) return contentText;
  if (rawOutput.result !== undefined && rawOutput.result !== null) {
    if (typeof rawOutput.result === 'string') return rawOutput.result;
    const nested = rawOutputText(rawOutput.result);
    if (nested) return nested;
    const resultRec = agyRecord(rawOutput.result);
    if (resultRec && Object.keys(resultRec).length > 0) {
      try {
        return JSON.stringify(resultRec);
      } catch {
        return undefined;
      }
    }
  }
  if (typeof rawOutput.ok === 'boolean') {
    try {
      return JSON.stringify(rawOutput);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** ACP 内容块与 rawOutput 的合并正文。回执识别与卡片正文必须读同一份文本，
 * 否则会出现「卡上有回执、状态机却没看见」的半接线。 */
export function acpToolOutputText(update: Record<string, unknown>): string | undefined {
  const texts: string[] = [];
  const content = Array.isArray(update.content) ? update.content as AcpToolCallContent[] : [];
  for (const rawItem of content) {
    const item = agyRecord(rawItem);
    if (!item || item.type !== 'content') continue;
    const text = acpText(item.content);
    if (text) texts.push(text);
  }
  const output = rawOutputText(update.rawOutput);
  if (output && !texts.includes(output)) texts.push(output);
  return texts.length ? texts.join('\n') : undefined;
}

/** 角色名是用户/模型给这次派发的人写身份；TypeName 往往是 self/code-auditor
 * 这类技术类型。Swarm 成员优先取 roster `name`；其余优先取 Role，再回退到协议的角色字段与原始标题。 */
export function acpSubagentTitle(
  rawInput: Record<string, unknown> | undefined,
  fallback: string,
  toolKind: string,
): string {
  if (toolKind === 'task' && acpSwarmAction(rawInput) === 'add') {
    const worker = acpSwarmWorkerName(rawInput);
    if (worker) {
      const rawN = acpRecordProp(rawInput, 'n');
      const nVal =
        num(rawN) ??
        (typeof rawN === 'string' && /^\d+$/.test(rawN.trim()) ? Number(rawN.trim()) : undefined);
      const rawTasks = acpRecordProp(rawInput, 'tasks');
      const count = nVal ?? (Array.isArray(rawTasks) ? rawTasks.length : undefined);
      return count && count > 1 ? `${worker} (×${count})` : worker;
    }
  }
  const role = toolKind === 'task'
    ? antigravityArg(rawInput, 'role', 'subagent_type', 'type_name')
    : undefined;
  const title = role?.split(/\r?\n/, 1)[0]?.trim();
  return title || fallback;
}

const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONVERSATION_UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
const CONVERSATION_TEXT_RE = /["']?conversation(?:_id|Id)["']?\s*[:=]\s*["']?([0-9a-f-]{36})["']?/gi;
const CONVERSATION_ARRAY_TEXT_RE = /["']?conversation(?:_ids?|Ids?)["']?\s*[:=]\s*\[([^\]]+)\]/gi;
const DISPATCH_RECEIPT_RE = /(?:^|\n)Created the following subagents?:|The subagents? will send you a message/i;

function addStructuredConversationId(candidate: unknown, out: Set<string>): void {
  const id = str(candidate);
  // 结构字段由引擎明确命名为 conversationId(s)，兼容测试/旧版本的非 UUID id；
  // 正文回执仍只认 UUID，避免把普通文本里的同名字段误认领成子会话。
  if (id && id.length <= 128 && !/\s/.test(id)) out.add(id);
}

function collectConversationIds(rawValue: unknown, out: Set<string>): void {
  if (Array.isArray(rawValue)) {
    for (const item of rawValue) collectConversationIds(item, out);
    return;
  }
  const value = agyRecord(rawValue);
  if (!value) return;
  for (const [key, child] of Object.entries(value)) {
    if (/^conversation_?ids?$/i.test(key)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          if (typeof item === 'string') addStructuredConversationId(item, out);
          else collectConversationIds(item, out);
        }
      } else {
        addStructuredConversationId(child, out);
      }
    } else {
      collectConversationIds(child, out);
    }
  }
}

/** 子会话 id 只从工具输出认领，绝不从任务书或父会话 id 猜测。 */
export function acpSubagentConversationIds(update: Record<string, unknown>): string[] {
  const out = new Set<string>();
  collectConversationIds(update.rawOutput, out);
  const text = acpToolOutputText(update);
  if (text) {
    for (const match of text.matchAll(CONVERSATION_TEXT_RE)) {
      const id = match[1];
      if (id && CONVERSATION_ID_RE.test(id)) out.add(id);
    }
    for (const match of text.matchAll(CONVERSATION_ARRAY_TEXT_RE)) {
      const inner = match[1];
      if (!inner) continue;
      for (const uuidMatch of inner.matchAll(CONVERSATION_UUID_GLOBAL_RE)) {
        if (CONVERSATION_ID_RE.test(uuidMatch[0])) out.add(uuidMatch[0]);
      }
    }
  }
  return [...out];
}

export function isInvokeSubagent(rawInput: Record<string, unknown> | undefined, update: Record<string, unknown>): boolean {
  const name = antigravityArg(rawInput, 'name', 'toolName');
  if (name && /(?:invoke|start)_subagent/i.test(name)) return true;
  // title 只是兜底：必须恰好等于工具名。命令原文/标题里出现 `invoke_subagent`
  // 子串是内容，不是工具身份（普通命令不得被认成子代理）。
  const title = str(update.title)?.trim().toLowerCase();
  if (title && EXACT_SUBAGENT_TOOL.test(title)) return true;
  return Boolean(antigravityArg(rawInput, 'TypeName') && antigravityArg(rawInput, 'Prompt'));
}

/**
 * 识别 agy 的异步子代理派发。ACP 的 completed 可能只表示派发回执已返回；
 * 子会话的 SYSTEM_MESSAGE 才承载真实结果。原生转录也可补齐空回执的子会话 id。
 * 这个旧函数名用于「不暴露不可实现的取消 id」，并不意味着卡片必须 detached：
 * invoke_subagent 走可结算的 background；只有无终态通道的 swarm 才用 detached。
 */
export function acpSubagentIsDetached(
  update: Record<string, unknown>,
  rawInput: Record<string, unknown> | undefined,
  status: string | undefined,
): boolean {
  if (acpSwarmWorkerAction(update, rawInput)) return true;
  if (!isInvokeSubagent(rawInput, update)) return false;
  const text = acpToolOutputText(update);
  if (text && DISPATCH_RECEIPT_RE.test(text)) return true;
  if (acpSubagentConversationIds(update).length > 0) return true;
  return status === 'completed' && !text;
}

export function acpToolContent(
  update: Record<string, unknown>,
  rawInput: Record<string, unknown> | undefined,
  updateName?: string,
): Parameters<typeof import('../toolCard').buildToolContent>[0] {
  const out: Parameters<typeof import('../toolCard').buildToolContent>[0] = {};
  const toolKind = acpToolKind(update.kind, rawInput, str(update.title), updateName);
  const content = Array.isArray(update.content) ? update.content as AcpToolCallContent[] : [];
  let diffPath: string | undefined;
  const oldHunks: string[] = [];
  const newHunks: string[] = [];
  let hasOldText = false;
  let hasNewText = false;
  for (const rawItem of content) {
    const item = agyRecord(rawItem);
    if (!item || item.type !== 'diff') continue;
    const path = str(item.path);
    if (!path) continue;
    if (diffPath !== undefined && diffPath !== path) {
      oldHunks.length = 0;
      newHunks.length = 0;
      hasOldText = false;
      hasNewText = false;
    }
    diffPath = path;
    const oldText = str(item.oldText);
    const newText = str(item.newText);
    if (oldText !== undefined) {
      hasOldText = true;
      oldHunks.push(oldText);
    }
    if (newText !== undefined) {
      hasNewText = true;
      newHunks.push(newText);
    }
  }
  if (diffPath) {
    out.diff = {
      path: diffPath,
      ...(hasOldText ? { oldText: oldHunks.join('\n') } : {}),
      ...(hasNewText ? { newText: newHunks.join('\n') } : {}),
    };
  }
  const output = acpToolOutputText(update);
  if (output) out.text = output;

  const input = rawInput ?? {};
  const command = antigravityArg(input, 'CommandLine', 'command');
  if (command) out.command = command;
  const rawOutput = agyRecord(update.rawOutput);
  const exitCode = num(input.exitCode) ?? num(rawOutput?.exitCode) ?? num(rawOutput?.exit_code);
  if (exitCode !== undefined) out.exitCode = exitCode;
  if (typeof input.content === 'string' && !('old_string' in input)) out.changeKind = 'add';
  else if (
    'old_string' in input ||
    'new_string' in input ||
    'oldText' in input ||
    'Edits' in input ||
    'Target' in input ||
    'Replacement' in input
  ) {
    out.changeKind = 'modify';
  }

  // 任务书只在**确认是子代理卡**时捕获：普通命令的 `description` 是命令说明，
  // 不是派发任务书（把它当子代理证据会让命令卡永久逃过历史收敛）。
  if (toolKind === 'task') {
    const rawPrompt =
      acpSwarmAction(input) === 'add'
        ? acpSwarmPromptText(input)
        : antigravityArg(input, 'prompt', 'task', 'objective', 'description', 'brief');
    const task = captureTaskPrompt(rawPrompt);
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

export type AntigravityPromptBlock = ContentBlock;

const CHILD_SCOPED_TOOL_CALL_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

/** 识别 agy >= 1.5.16 转发到父 ACP 流的子会话工具调用 id（`<childUuid>:<childCallId>`）。 */
export function parseAntigravityChildToolCallId(
  toolCallId: string,
  parentSessionId?: string,
): { childId: string; callId: string } | undefined {
  const match = CHILD_SCOPED_TOOL_CALL_RE.exec(toolCallId);
  if (!match) return undefined;
  const childId = match[1]!;
  if (parentSessionId && childId.toLowerCase() === parentSessionId.toLowerCase()) return undefined;
  return { childId, callId: match[2]! };
}

/** Prefer history-free `session/resume` on an already-open session; fall back to `session/load` with replay suppression only when allowed. */
export async function resumeOrLoadAntigravitySession(input: {
  connection: Pick<ClientSideConnection, 'loadSession' | 'resumeSession'>;
  params: AntigravitySessionParams & { sessionId: string };
  preferNativeResume: boolean;
  suppression: Pick<AntigravityTurnSuppression, 'runReplay'>;
  shouldFallback: (error: unknown) => boolean;
}): Promise<LoadSessionResponse & Partial<NewSessionResponse>> {
  const outcome = await input.suppression.runReplay(
    async () => {
      if (input.preferNativeResume && typeof input.connection.resumeSession === 'function') {
        try {
          const session = await input.connection.resumeSession(input.params);
          return { session, expectReplay: false };
        } catch (error) {
          if (!input.shouldFallback(error)) throw error;
          log.debug('engine.antigravity', 'session/resume failed; falling back to session/load', {
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const session = await input.connection.loadSession(input.params);
      return { session, expectReplay: true };
    },
    (result) => result.expectReplay,
  );
  return outcome.session;
}

/**
 * Fork the active ACP session via `session/fork` when advertised (`agy >= 1.5.22`), closing
 * the forked child handle in the parent ACP process so the branch resumes cleanly later.
 */
export async function forkAntigravitySession(input: {
  connection: Pick<ClientSideConnection, 'unstable_forkSession' | 'closeSession'>;
  params: AntigravitySessionParams & { sessionId: string };
  preferNativeFork: boolean;
  canCloseForkedChild: boolean;
}): Promise<{ engineSessionId: string } | null> {
  if (!input.preferNativeFork || typeof input.connection.unstable_forkSession !== 'function') {
    return null;
  }
  try {
    const forked = await withDeadline(
      input.connection.unstable_forkSession(input.params),
      30_000,
      () => new Error('Antigravity session/fork timed out'),
    );
    const forkedId = str(forked.sessionId)?.trim();
    if (!forkedId || forkedId === input.params.sessionId) return null;
    if (input.canCloseForkedChild && typeof input.connection.closeSession === 'function') {
      try {
        await withDeadline(
          input.connection.closeSession({ sessionId: forkedId }),
          1_000,
          () => new Error('Antigravity forked session/close timed out'),
        );
      } catch (closeError) {
        log.debug('engine.antigravity', 'forked session close skipped', {
          forkedId,
          detail: closeError instanceof Error ? closeError.message : String(closeError),
        });
      }
    }
    return { engineSessionId: forkedId };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    compatAudit.record('antigravity', 'rejected-method', 'session/fork failed; falling back to seed', detail);
    log.warn('engine.antigravity', 'session/fork rejected; falling back to seed', { detail });
    return null;
  }
}
