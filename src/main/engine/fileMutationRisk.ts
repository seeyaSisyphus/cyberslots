import type { EngineEvent } from '@shared/types';

/** tool.upsert 事件的窄类型 — 只读取判断「工具是否可能改动工作区文件」所需字段。 */
export type ToolUpsertEvent = Extract<EngineEvent, { type: 'tool.upsert' }>;

/** 统一定义的「会写文件/可能间接写文件」的 toolKind。 */
const MUTATING_KINDS = new Set(['edit', 'write', 'delete', 'move', 'execute', 'shell', 'bash', 'command', 'task']);

/** 与 SessionManager 的 editish 判定同口径：适配器可能不给 toolKind，只给标题。 */
const EDITISH_TITLE_RE = /^(?:writing|editing|creating|deleting|moving|修改|创建|删除|写入)/i;

/** shell/脚本类工具名（bash、shell、python、node、terminal 等）。 */
const SHELLISH_NAME_RE =
  /(?:^|[_\s\-/:.])(?:bash|shell|sh|cmd|command|terminal|powershell|pwsh|exec|execute|python|node)(?:$|[_\s\-/:.])/i;

/** 直接写文件的工具名（write_file、edit_file、apply_patch 等）。 */
const FILE_MUTATOR_NAME_RE =
  /(?:^|[_\s\-/:.])(?:edit_file|write_file|write|create_file|delete_file|move_file|remove_file|apply_patch|patch)(?:$|[_\s\-/:.])/i;

/**
 * 判断一个工具调用是否「有能力」改动工作区文件。
 *
 * 用途：ChangeTracker 在回合结束时会把「没有 fileChange 事件、也未被其他
 * 会话认领」的树间 diff 归因给本会话（用于捕获 shell 写文件）。但纯读回合
 * （浏览器导航、搜索、任务清单等）磁盘上若有并发改动，也会被误挂到本对话。
 * 只有本回合出现过这里判定为 true 的工具时，才允许这种无事件兜底归因。
 *
 * 注意：宁可在这里对「可能写」的工具放行（假阳性只影响归因），也不能漏掉
 * shell / 子代理等没有文件路径直报的工具（漏判会丢真实变更）。
 */
export function mayMutateWorkspaceFiles(event: Pick<ToolUpsertEvent, 'toolKind' | 'toolName' | 'title'>): boolean {
  const kind = (event.toolKind ?? '').toLowerCase();
  if (MUTATING_KINDS.has(kind)) return true;
  const name = (event.toolName ?? '').toLowerCase();
  if (SHELLISH_NAME_RE.test(name) || FILE_MUTATOR_NAME_RE.test(name)) return true;
  return EDITISH_TITLE_RE.test(event.title ?? '');
}
