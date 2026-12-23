/**
 * workspaceFacts — 「本会话工作区事实」的纯函数投影与工作区公告（无 electron / 无 I/O）。
 *
 * 为什么是**发送时现算**而不是写进 contextSeed：`contextSeed` 是严格一次性的（投递成功后
 * `promptInner` 清空），而所有「让模型失忆」的出口（新会话首条、undo 重发、resume 降级、
 * 懒唤醒、热重启、跨引擎 fork、中途增删根、worktree 迁移、contextLost）最终都汇聚到
 * `promptInner` 的同一个 `engineText`。事实做成**每次派发的只读前缀**，一处接入即全覆盖，
 * 不需要新字段、新注入面、新落盘（进程重启后从 `meta` 重算）。
 *
 * 本文件不写任何 `engine === '...'` 字面量比较（engine-literals 门禁：新文件出现比较即红）。
 */

import type { SessionMeta } from '@shared/types';

import { L } from '../i18n';
import { workspacePathKey } from '../workspace/workspacePaths';

/** 事实块硬上限（字符）。首根必列：单根路径本身超限属病态输入，宁可超限也不给空清单。 */
export const WORKSPACE_FACTS_MAX_CHARS = 400;
/** 截断时尾部省略行预留（保证「已列根 + 省略行」仍 ≤ 上限）。 */
const OMIT_RESERVE = 56;
/** 旧版一次性种子里**已经列过根清单**的标记：升级后首条据此一次性去重（不做自动清洗）。
 *  两个来源：create 的多根提示、旧 workspaceUpdate 公告（冻结引擎时代会附「当前根目录列表」）。 */
const LEGACY_ROOT_LIST_MARKERS = ['本会话绑定多根工作区', '当前根目录列表'];

/** 去重：路径身份复用 workspacePaths 单一真源（Windows 大小写 / 尾斜杠归一）。 */
function uniqueRoots(roots: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of roots) {
    if (!root) continue;
    const key = workspacePathKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(root);
  }
  return out;
}

/**
 * 本会话工作区事实块。返回 undefined = 不注入：
 * - `chatMode !== 'work'`：纯聊天会话的 cwd 是自管 scratch 目录，绝不能泄露（契约 47/230）；
 * - 隔离 worktree 会话：调用方把根目录**映射后**再传进来（`mapRootToWorktree`），源路径绝不
 *   出现在事实里（契约 369/47）；缺 `workspaceRoots` 快照或 worktree 没有 entries（无法映射）
 *   时宁可不注入 —— 加载期 hydration 仍按旧行为回填源目录，故映射是这里唯一的防线；
 * - 旧会话升级首条：旧种子已列过根清单，这条不再重复（一次性去重）；
 * - 去重后 < 2 根：cwd 就是模型已知的唯一根，再列一遍只是噪声。
 */
export function workspaceFactsText(
  meta: Pick<SessionMeta, 'cwd' | 'chatMode' | 'workspaceRoots' | 'worktree'>,
  roots: readonly string[],
  seed?: string,
): string | undefined {
  if (meta.chatMode !== 'work' || !meta.cwd) return undefined;
  // entries 缺键/为空 = 历史脏数据（pathRebase 对 worktree.entries 按可选处理）：无法映射，
  // 宁可不注入也不把源路径投给隔离会话。
  if (meta.worktree && (!meta.workspaceRoots?.length || !meta.worktree.entries?.length)) return undefined;
  if (seed && LEGACY_ROOT_LIST_MARKERS.some((marker) => seed.includes(marker))) return undefined;
  const list = uniqueRoots(roots);
  if (list.length < 2) return undefined;
  const head =
    `【会话工作区事实】本会话绑定 ${list.length} 个工作区根目录（按 slot 顺序；可用绝对路径访问，` +
    `搜索/索引可能仅覆盖当前目录）。当前工作目录（相对路径基准）：${meta.cwd}`;
  const lines = [head];
  let used = head.length;
  let shown = 0;
  for (const root of list) {
    const line = `- ${root}`;
    // 首根必列（shown > 0 才允许截断）：只给「另有 N 个根」而没有任何路径，比不注入更差。
    if (shown > 0 && used + line.length + 1 + OMIT_RESERVE > WORKSPACE_FACTS_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
    shown += 1;
  }
  if (shown < list.length) lines.push(`- …另有 ${list.length - shown} 个根目录（见会话工作区设置）`);
  return lines.join('\n');
}

/** 事实块前置（幂等：已以同一事实块开头则不重复追加）。 */
export function withWorkspaceFacts(text: string, facts: string | undefined): string {
  if (!facts || text.startsWith(facts)) return text;
  return `${facts}\n\n${text}`;
}

/** contextSeed 追加：任一段为空即跳过（替代散落各处的三元 / filter(Boolean) 拼装）。 */
export function joinSeed(existing: string | undefined, ...parts: Array<string | undefined>): string | undefined {
  const all = [existing, ...parts].filter((p): p is string => !!p);
  return all.length ? all.join('\n\n') : undefined;
}

export interface WorkspaceChangeNoteInput {
  /** 工作区名（可能为空：仅切 active / 普通项目）。 */
  label?: string;
  /** label 为空时的显示名兜底（workspaceDisplayName 单一真源）。 */
  fallbackLabel: string;
  activeCwd: string;
  roots: readonly string[];
  added: readonly string[];
  removed: readonly string[];
  activeChanged: boolean;
}

/**
 * 会话中途增/删根/切 active 的一次性公告。
 * 只写增量：新增不列路径（事实块逐发承载），移除列路径（事实块不会再列）。
 */
export function workspaceChangeNote(input: WorkspaceChangeNoteInput): string | undefined {
  const { label, fallbackLabel, activeCwd, added, removed, activeChanged } = input;
  const name = label ?? fallbackLabel;
  if (added.length || removed.length) {
    const removedText = removed.length
      ? `\n${L(`已从本会话移除：${removed.join('\n')}`, `Removed from this conversation:\n${removed.join('\n')}`)}`
      : '';
    return L(
      `本会话工作区已更新为「${name}」。\n当前工作目录（相对路径基准）：${activeCwd}${removedText}`,
      `This conversation's workspace is now "${name}".\nCurrent working directory (base for relative paths): ${activeCwd}${removedText}`,
    );
  }
  if (activeChanged) {
    return L(`本会话当前工作目录已切换为：${activeCwd}`, `Current working directory switched to: ${activeCwd}`);
  }
  return undefined;
}

/** 合流回源公告（根清单由事实块承载，此处只说「回到源目录」这件增量）。 */
export function rebindNote(cwd: string): string {
  return L(
    `隔离区的改动已合并回源仓库，本会话已回到源目录继续工作。当前工作目录（相对路径基准）：${cwd}`,
    `The isolated checkout was merged back; this conversation now works in the source folder. Current working directory: ${cwd}`,
  );
}

/** 迁移进隔离区公告：只说迁移与分支（根清单归事实块逐发承载）。 */
export function worktreeMigrateNote(branch: string, cwd: string): string {
  return L(
    `本会话已迁移到隔离 worktree（分支 ${branch}）继续工作，改动不再直接写入源目录。当前工作目录（相对路径基准）：${cwd}`,
    `This conversation was migrated to an isolated worktree (branch ${branch}); changes no longer write to the source folders directly. Current working directory: ${cwd}`,
  );
}

/** 派生隔离 worktree 公告 + 选项 A 依赖软链警示（随 contextSeed 注入新子会话）。 */
export function worktreeIsolateNote(
  branch: string,
  cwd: string,
  sourceRoots: readonly string[],
  isolatedRoots: readonly string[],
): string {
  const sourceRoot = sourceRoots[0] ?? '';
  if (isolatedRoots.length <= 1) {
    return L(
      `本对话已派生到独立的 Git Worktree 隔离检出（分支 ${branch}），当前工作目录（相对路径基准）：${cwd}。\n` +
        `此前对话历史中出现的源目录路径（${sourceRoot}）仅作参考，禁止修改源目录中的任何文件，所有代码编辑、文件读写与命令执行必须落在当前隔离目录 ${cwd} 内。\n` +
        `隔离目录中的 node_modules 可能以符号链接共享自源目录，如需执行 npm install / npm ci / npm prune 等改动依赖的操作，请先删除该软链接再安装，切勿直接穿透修改源目录依赖。`,
      `This conversation was branched into an isolated Git worktree checkout (branch ${branch}). Current working directory (base for relative paths): ${cwd}.\n` +
        `Any source folder paths mentioned earlier in the conversation (${sourceRoot}) are for reference only — do NOT modify files in the source folder; keep all code edits, file reads/writes, and command executions inside ${cwd}.\n` +
        `node_modules in the isolated checkout may be symlinked to share dependencies from the source folder. Before running npm install / npm ci / npm prune or any dependency-modifying command, remove that symlink first so you never mutate source dependencies.`,
    );
  }
  const sourceList = sourceRoots.map((root) => `- ${root}`).join('\n');
  const isolatedList = isolatedRoots.map((root) => `- ${root}`).join('\n');
  return L(
    `本对话已派生到独立的 Git Worktree 隔离检出（分支 ${branch}），当前工作目录（相对路径基准）：${cwd}。\n` +
      `本会话全部隔离根目录：\n${isolatedList}\n` +
      `此前对话历史中出现的以下源目录仅作参考：\n${sourceList}\n` +
      `禁止修改任何源目录中的文件，所有代码编辑、文件读写与命令执行必须落在上述隔离根目录内。\n` +
      `隔离目录中的 node_modules 可能以符号链接共享自源目录，如需执行 npm install / npm ci / npm prune 等改动依赖的操作，请先删除该软链接再安装，切勿直接穿透修改源目录依赖。`,
    `This conversation was branched into isolated Git worktree checkouts (branch ${branch}). Current working directory (base for relative paths): ${cwd}.\n` +
      `All isolated workspace roots for this conversation:\n${isolatedList}\n` +
      `The following source folders mentioned earlier in the conversation are for reference only:\n${sourceList}\n` +
      `Do NOT modify files in any source folder; keep all code edits, file reads/writes, and command executions inside the isolated roots listed above.\n` +
      `node_modules in the isolated checkouts may be symlinked to share dependencies from the source folders. Before running npm install / npm ci / npm prune or any dependency-modifying command, remove that symlink first so you never mutate source dependencies.`,
  );
}

/** 子目录 / 非 git 目录的告警注记（增根时可能出现）。 */
export function warningNote(warnings: readonly string[]): string | undefined {
  return warnings.length ? warnings.map((w) => `⚠ ${w}`).join('\n') : undefined;
}
