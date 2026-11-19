import type { ToolCallContent } from '@shared/types';

import { buildToolContent } from '../toolCard';
import { isObj } from './protocol';
import { parseDshJsonUnknown } from './dialect/wireParse';

export interface DshToolCardParts {
  toolKind: string;
  title: string;
  locations?: readonly string[];
  content?: ToolCallContent;
}

interface DshFileEdit {
  toolKind?: 'read';
  locations?: readonly string[];
  diff?: ToolCallContent['diff'];
}

type Args = Record<string, unknown> | undefined;
type Diff = NonNullable<ToolCallContent['diff']>;

export function dshExecuteCommand(args: string): string {
  return stringOf(parseJsonObject(args)?.command) ?? args;
}

/** 工具名是否只是 shell 解释器名（无命令信息，如 `pwsh` / `powershell.exe`）。 */
function isBareInterpreter(name: string): boolean {
  return /^(?:pwsh|powershell|cmd|bash|sh|zsh)(?:\.exe)?$/i.test(name.trim());
}

/** 从引擎执行包装里取出真正的命令：`try { Invoke-Expression \"<cmd>\" } …`
 *  收口锚定引擎已知尾缀 `; $__ok = $?`（退一档 `; $__ok`）；再取不到返回 undefined。 */
function invokeExpressionPayload(args: string): string | undefined {
  const m =
    /Invoke-Expression\s+\\?"([\s\S]*?)\\?"\s*;\s*\$__ok\s*=\s*\$\?/.exec(args) ??
    /Invoke-Expression\s+\\?"([\s\S]*?)\\?"\s*;\s*\$__ok/.exec(args);
  const payload = m?.[1]?.trim();
  return payload || undefined;
}

export function dshToolCardParts(name: string, args: string, mappedKind: string): DshToolCardParts {
  const parsed = parseJsonObject(args);
  const fileEdit = mappedKind === 'edit' ? dshFileEdit(name, parsed) : undefined;
  const toolKind = fileEdit?.toolKind ?? mappedKind;
  const command = toolKind === 'execute' ? dshExecuteCommand(args) : args;
  const inner = isBareInterpreter(name) ? invokeExpressionPayload(args) : undefined;
  const title = inner ?? dshToolTitle(toolKind, parsed, fileEdit) ?? name;
  const content = buildToolContent({
    ...(args
      ? toolKind === 'execute'
        ? { command: command.slice(0, 20_000) }
        : { text: args.slice(0, 20_000) }
      : {}),
    ...(fileEdit?.diff ? { diff: fileEdit.diff } : {}),
  });
  return {
    toolKind,
    title,
    locations: fileEdit?.locations,
    content,
  };
}

function dshToolTitle(toolKind: string, args: Args, fileEdit: DshFileEdit | undefined): string | undefined {
  if (fileEdit?.locations?.[0]) return fileEdit.locations[0];
  switch (toolKind) {
    case 'execute':
      return pathOf(args?.command) ?? pathOf(args?.cmd);
    case 'read':
      return pathOf(args?.file_path) ?? pathOf(args?.path);
    case 'search':
      return pathOf(args?.pattern) ?? pathOf(args?.query) ?? pathOf(args?.path) ?? pathOf(args?.file_path);
    case 'fetch':
      return pathOf(args?.query) ?? pathOf(args?.url);
    default:
      return undefined;
  }
}

function dshFileEdit(name: string, args: Args): DshFileEdit | undefined {
  switch (name.toLowerCase()) {
    case 'edit':
      return edit(args);
    case 'write':
      return write(args);
    case 'str_replace_editor':
      return strReplaceEditor(args);
    case 'apply_patch':
      return applyPatch(args);
    default:
      return undefined;
  }
}

/**
 * `apply_patch` 的入参是**一整段 patch 文本**（`*** Begin Patch` … `*** End Patch`），
 * 路径藏在 `*** Add|Update|Delete File:` / `*** Move to:` 头行里。这里只做**路径**
 * 提取（卡面 locations + 变更归因）；逐文件 old/new 正文由官方 `presentationMeta.diffs`
 * 在结果帧补齐（见 DshAdapter 的 toolResult）。提取失败只返回空对象 —— 不猜路径，
 * 卡面仍以 patch 原文展示。
 */
function applyPatch(args: Args): DshFileEdit {
  const input = stringOf(args?.input);
  if (!input) return {};
  const paths: string[] = [];
  for (const line of input.split(/\r?\n/)) {
    const m = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/.exec(line)
      ?? /^\*\*\* Move to:\s*(.+)$/.exec(line);
    const path = m?.[1]?.trim();
    if (path) paths.push(path);
  }
  const unique = [...new Set(paths)];
  return unique.length ? { locations: unique } : {};
}

function edit(args: Args): DshFileEdit {
  const path = pathOf(args?.file_path);
  if (!path) return {};
  const diff: Diff = { path };
  const oldText = stringOf(args?.old_string);
  const newText = stringOf(args?.new_string);
  if (args?.replace_all !== true && oldText && newText !== undefined) {
    diff.oldText = oldText;
    diff.newText = newText;
  }
  return { locations: [path], diff };
}

function write(args: Args): DshFileEdit {
  const path = pathOf(args?.file_path);
  if (!path) return {};
  const diff: Diff = { path };
  const newText = stringOf(args?.content);
  if (newText !== undefined) diff.newText = newText;
  return { locations: [path], diff };
}

function strReplaceEditor(args: Args): DshFileEdit {
  const path = pathOf(args?.path);
  if (args?.command === 'view') return { toolKind: 'read', ...(path ? { locations: [path] } : {}) };
  if (!path) return {};
  if (args?.command === 'insert') return { locations: [path] };
  if (args?.command !== 'create' && args?.command !== 'str_replace') return {};
  const diff: Diff = { path };
  if (args?.command === 'create') {
    const newText = stringOf(args?.file_text);
    if (newText !== undefined) diff.newText = newText;
  } else {
    const oldText = stringOf(args?.old_str);
    if (oldText) {
      diff.oldText = oldText;
      diff.newText = stringOf(args?.new_str) ?? '';
    }
  }
  return { locations: [path], diff };
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function pathOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** 工具入参 JSON → 对象（解析失败/非对象返回 undefined，不抛）。 */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  if (!text.trim()) return undefined;
  try {
    const value: unknown = parseDshJsonUnknown(text);
    return isObj(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
