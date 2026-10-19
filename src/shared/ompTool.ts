/**
 * omp 工具名 → CS 归一化工具类别 + 子代理转录展示目标（双端唯一真源）。
 *
 * 为什么要下沉到 shared：同一份映射有两类消费面 ——
 *   ① 适配器建卡 / 建转录条目（omp-rpc 的 `tool_execution_start`、omp ACP 的 tail）；
 *   ② `buildTranscriptMessages` 对**旧 omp-rpc 条目**的显示层自愈 —— 2026-10-19 前的
 *      适配器只把工具名写进 `text`，没有 `toolName`/`toolKind`；入参 JSON 仍在
 *      `input` 里，可无损还原成「命令 / 路径 / pattern + 工具名 + 类别」。
 * 两条面必须同口径，严禁主进程与渲染层各写一份。
 *
 * 本文件只依赖 shared 内部纯逻辑，不触 node / DOM / react。
 */

import { shellCommandTitle } from './shellCommand';

/** 工具名 → CS 归一化 `toolKind`（ACP 枚举口径：read|edit|search|execute|fetch|other）。 */
export function ompToolKind(toolName: string): string | undefined {
  switch (toolName) {
    case 'bash':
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
  switch (toolName) {
    case 'bash': {
      const command = text(args.command);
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
      return text(args.pattern);
    case 'find':
      return text(args.path) ?? text(args.pattern);
    case 'web_search':
      return text(args.query);
    case 'fetch':
      return text(args.url);
    default:
      return undefined;
  }
}
