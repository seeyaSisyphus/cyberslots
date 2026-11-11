/**
 * omp 工具名 → CS 归一化工具类别 + 子代理转录展示目标（双端唯一真源）。
 *
 * 为什么要下沉到 shared：同一份映射有两类消费面 ——
 *   ① 适配器建卡 / 建转录条目（omp 的 `tool_execution_start`、omp ACP 的 tail）；
 *   ② `buildTranscriptMessages` 对**旧 omp 条目**的显示层自愈 —— 2026-10-19 前的
 *      适配器只把工具名写进 `text`，没有 `toolName`/`toolKind`；入参 JSON 仍在
 *      `input` 里，可无损还原成「命令 / 路径 / pattern + 工具名 + 类别」。
 * 两条面必须同口径，严禁主进程与渲染层各写一份。
 *
 * 本文件只依赖 shared 内部纯逻辑，不触 node / DOM / react。
 */

import { shellCommandTitle } from './shellCommand';

/** 工具名 → CS 归一化 `toolKind`（ACP 枚举口径：read|edit|search|execute|fetch|other）。 */
export function ompToolKind(toolName: string): string | undefined {
  switch (toolName.toLowerCase()) {
    case 'bash':
    case 'pwsh':
    case 'shell':
    case 'eval':
      return 'execute';
    case 'write':
    case 'edit':
      return 'edit';
    case 'read':
      return 'read';
    case 'glob':
    case 'grep':
    case 'find':
      return 'search';
    case 'web_search':
    case 'web_fetch':
    case 'fetch':
      return 'fetch';
    case 'task':
      return 'task';
    default:
      return undefined;
  }
}

/**
 * 子代理转录条目的**展示目标**（`SubagentTranscriptEntry.text`）：命令原文 / 路径 /
 * pattern —— 与主对话卡面标题同一口径，让子代理过程流复用主对话的 ShellCard /
 * ToolLine（工具名另存 `toolName`，不再拿展示目标当工具名）。
 *
 * 取不到返回 undefined：`SubagentStream.pushToolCall` 会回落到工具名，绝不产出空标题。
 */
export function ompToolTarget(
  toolName: string,
  args: Record<string, unknown> | undefined,
  cwd?: string,
): string | undefined {
  if (!args) return undefined;
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
  switch (toolName.toLowerCase()) {
    case 'bash':
    case 'pwsh':
    case 'shell': {
      const command = text(args.command) ?? text(args.cmd);
      return command ? shellCommandTitle(command, cwd ? { cwd } : {}) || command : undefined;
    }
    case 'eval':
      return text(args.code) ?? text(args.command);
    case 'read':
    case 'write':
    case 'edit':
      return text(args.path) ?? text(args.file_path);
    case 'grep':
    case 'glob':
      return text(args.pattern) ?? text(args.query) ?? text(args.path);
    case 'find':
      return text(args.path) ?? text(args.pattern);
    case 'web_search':
      return text(args.query) ?? text(args.url);
    case 'web_fetch':
    case 'fetch':
      return text(args.url) ?? text(args.query);
    default:
      return undefined;
  }
}

export interface ToolTargetSource {
  title: string;
  toolKind?: string;
  toolName?: string;
  locations?: readonly string[];
  diff?: { path: string };
  content?: { text?: string; command?: string; diff?: { path: string } };
  detail?: string;
  command?: string;
}

/**
 * 判断候选对象是否退化为「工具原名 / 动词自身」的复读噪声
 *（如 `Globbed glob`、`Grepped grep`、`Read read`、`Edited edit`、`Ran bash`）。
 */
export function isRedundantToolObject(object: string | undefined, verb: string, toolName: string): boolean {
  if (!object) return true;
  const obj = object.trim().toLowerCase();
  if (!obj) return true;
  if (obj === verb.trim().toLowerCase()) return true;
  const name = toolName.trim().toLowerCase();
  switch (verb) {
    case 'Globbed':
      return obj === 'glob' || (!!name && obj === name);
    case 'Grepped':
      return obj === 'grep' || (!!name && obj === name);
    case 'Searched':
      return obj === 'search' || obj === 'find' || (!!name && obj === name);
    case 'Searched web':
      return obj === 'web_search' || obj === 'websearch' || (!!name && obj === name);
    case 'Fetched':
      return obj === 'fetch' || obj === 'web_fetch' || obj === 'webfetch' || (!!name && obj === name);
    case 'Read':
      return obj === 'read' || (!!name && obj === name);
    case 'Listed':
      return obj === 'ls' || obj === 'list' || obj === 'list_dir' || (!!name && obj === name);
    case 'Edited':
      return (
        obj === 'edit' ||
        obj === 'patch' ||
        obj === 'modify' ||
        obj === 'str_replace_editor' ||
        obj === 'apply_patch' ||
        (!!name && obj === name)
      );
    case 'Wrote':
      return obj === 'write' || (!!name && obj === name);
    case 'Matched':
      return obj === 'ast_grep' || (!!name && obj === name);
    case 'Ran':
      return /^(?:bash|sh|zsh|pwsh|powershell|cmd|shell)(?:\.exe)?$/.test(obj);
    default:
      return false;
  }
}

/**
 * 存量/进行中工具行若 title 退化为裸工具名，尝试从 content/detail 的入参 JSON
 * 或 command 还原真正的展示目标（pattern / file_path / path / command / query / url）。
 */
export function extractJsonToolTarget(
  msg: ToolTargetSource,
  kind: 'execute' | 'search' | 'read' | 'fetch' | 'edit',
): string | undefined {
  if (kind === 'execute') {
    const cmd = (msg.command ?? msg.content?.command)?.trim();
    if (cmd && !cmd.startsWith('{') && !cmd.includes('Invoke-Expression')) {
      return cmd.split(/\r?\n/, 1)[0]!.trim() || undefined;
    }
  }
  const raw = (msg.content?.text ?? msg.detail ?? msg.command ?? msg.content?.command)?.trim();
  if (!raw || !raw.startsWith('{') || !raw.endsWith('}')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return undefined;
  };
  switch (kind) {
    case 'execute':
      return pick('command', 'cmd');
    case 'search':
      return pick('pattern', 'query', 'path', 'file_path');
    case 'read':
    case 'edit':
      return pick('file_path', 'path');
    case 'fetch':
      return pick('query', 'url');
  }
}

export function finalizeToolLabel(verb: string, object: string | undefined, toolName: string): { verb: string; object?: string } {
  if (isRedundantToolObject(object, verb, toolName)) return { verb };
  return { verb, object };
}

export function resolveDirectToolLabel(
  msg: ToolTargetSource,
  verb: string,
  kind: 'execute' | 'search' | 'fetch',
  toolName: string,
): { verb: string; object?: string } {
  const obj = isRedundantToolObject(msg.title, verb, toolName)
    ? (extractJsonToolTarget(msg, kind) ?? (kind === 'search' ? msg.locations?.[0] : undefined) ?? msg.title)
    : msg.title;
  return finalizeToolLabel(verb, obj, toolName);
}

export function resolveToolFileTarget(msg: ToolTargetSource, strippedTitle: string, isRead: boolean, toolName: string): string {
  const explicit = msg.locations?.[0] ?? msg.diff?.path ?? msg.content?.diff?.path;
  if (explicit) return explicit;
  const isEdit = msg.toolKind === 'edit' || msg.toolKind === 'write' || /edit|patch|write/.test(toolName);
  if ((isRead || isEdit) && isRedundantToolObject(strippedTitle, isRead ? 'Read' : 'Edited', toolName)) {
    return extractJsonToolTarget(msg, isRead ? 'read' : 'edit') ?? strippedTitle;
  }
  return strippedTitle;
}
