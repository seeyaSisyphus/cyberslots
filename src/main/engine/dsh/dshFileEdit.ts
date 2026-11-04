import type { ToolCallContent } from '@shared/types';

import { buildToolContent } from '../toolCard';
import { isObj } from './protocol';

export interface DshToolCardParts {
  toolKind: string;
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

export function dshToolCardParts(name: string, args: string, mappedKind: string): DshToolCardParts {
  const fileEdit = mappedKind === 'edit' ? dshFileEdit(name, parseJsonObject(args)) : undefined;
  const toolKind = fileEdit?.toolKind ?? mappedKind;
  const command = toolKind === 'execute' ? dshExecuteCommand(args) : args;
  const content = buildToolContent({
    ...(args
      ? toolKind === 'execute'
        ? { command: command.slice(0, 20_000) }
        : { text: args.slice(0, 20_000) }
      : {}),
    ...(fileEdit?.diff ? { diff: fileEdit.diff } : {}),
  });
  return { toolKind, locations: fileEdit?.locations, content };
}

function dshFileEdit(name: string, args: Args): DshFileEdit | undefined {
  switch (name.toLowerCase()) {
    case 'edit':
      return edit(args);
    case 'write':
      return write(args);
    case 'str_replace_editor':
      return strReplaceEditor(args);
    default:
      return undefined;
  }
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
    const value: unknown = JSON.parse(text);
    return isObj(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
