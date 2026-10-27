/**
 * workspacePaths — 工作区目录规范化的纯函数集合（仅主进程）。
 *
 * 工作区身份 = 目录集合指纹（与顺序无关）：
 *   fingerprint = join(sort(workspacePathKey(realpath(root))))
 * 用于「会话中途加目录时自动复用已有工作区」的精确匹配；只做精确集合
 * 匹配，子集/超集不自动迁移。
 */

import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize, resolve } from 'node:path';

import type { WorkspaceInfo } from '@shared/types';
import { workspaceDisplayName } from '@shared/workspaceName';

import { L } from '../i18n';
import { pathKeyOf } from '../util/pathFlavor';

/** 跨平台路径比较键：resolve + 正斜杠 + 去尾 slash；Windows 语义不区分大小写。
 *  语义按**路径形态**选（见 util/pathFlavor）：`D:\…` 在 Linux 宿主上也按 win32
 *  折叠大小写 —— 同一目录的两种写法不该因为跑在哪个平台而判成两个工作区。 */
export function workspacePathKey(p: string): string {
  return pathKeyOf(p);
}

/** 两个绝对路径是否指向同一目录（符号链接需先经 canonicalWorkspaceRoot）。 */
export function isSameWorkspacePath(a: string, b: string): boolean {
  return workspacePathKey(a) === workspacePathKey(b);
}

/** 单个目录规范化：存在则 realpath（解符号链接/大小写），不存在则 resolve。 */
export function canonicalWorkspaceRoot(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(L('工作区目录不能为空', 'Workspace folder must not be empty'));
  }
  const trimmed = raw.trim();
  if (!isAbsolute(trimmed)) {
    throw new Error(L('工作区目录必须是绝对路径', 'Workspace folders must be absolute paths'));
  }
  const abs = resolve(trimmed);
  try {
    return existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

/** 规范目录集合：绝对化/realpath → 去重 → 拒绝嵌套根。 */
export function canonicalWorkspaceFolders(paths: string[]): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const root = canonicalWorkspaceRoot(raw);
    const key = workspacePathKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  if (roots.length === 0) {
    throw new Error(L('至少需要一个工作区目录', 'At least one workspace folder is required'));
  }
  for (let i = 0; i < roots.length; i++) {
    for (let j = 0; j < roots.length; j++) {
      if (i === j) continue;
      const a = workspacePathKey(roots[i]!);
      const b = workspacePathKey(roots[j]!);
      if (b.startsWith(a + '/')) {
        throw new Error(
          L(
            `不能把嵌套目录同时加入工作区：${roots[i]} 包含 ${roots[j]}`,
            `Nested folders cannot share a workspace: ${roots[i]} contains ${roots[j]}`,
          ),
        );
      }
    }
  }
  return roots;
}

/** 集合指纹：只看规范路径集合，不看名称与顺序。 */
export function workspaceFingerprint(roots: string[]): string {
  return roots.map((r) => workspacePathKey(r)).sort().join('\n');
}

/** 自动显示名（重名时保留完整路径语义交由 UI tooltip）。
 *  实现已下沉 `@shared/workspaceName` —— 手机端新建弹窗的预览与主进程落库必须同一答案；
 *  此处仅作主进程侧的具名转出，勿再抄一份 basename 版本。 */
export { workspaceDisplayName };

/** 在 settings.workspaces 中查找同集合工作区（精确匹配）。 */
export function findWorkspacesByFingerprint(workspaces: WorkspaceInfo[], roots: string[]): WorkspaceInfo[] {
  const fp = workspaceFingerprint(roots);
  const out: WorkspaceInfo[] = [];
  for (const ws of workspaces) {
    try {
      // 旧实体可能以符号链接/非规范路径落盘；匹配前统一 realpath 规范化。
      const canonical = canonicalWorkspaceFolders(ws.folders);
      if (workspaceFingerprint(canonical) === fp) out.push(ws);
    } catch {
      // 手编配置里的脏目录条目不参与匹配。
    }
  }
  return out;
}

/** 落盘 / 比较前的路径「表示」归一：正反斜杠统一到平台分隔符、压缩重复分隔符、
 *  去尾分隔符（盘根与 POSIX 根保留原样）。不做 realpath 与大小写修正 ——
 *  符号链接 / 真实大小写身份仍由 canonicalWorkspaceRoot 负责。
 *  动机：cwd 是项目分组键（project.list、桌面侧栏、手机端会话列表）的字符串
 *  来源，同一目录的 D:\a\b 与 D:/a/b 两种写法会拆成两个同名分组。 */
export function normalizeWorkspacePath(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  const normalized = normalize(trimmed);
  let out = normalized;
  while (out.length > 1 && (out.endsWith('/') || out.endsWith('\\'))) out = out.slice(0, -1);
  return !out || out.endsWith(':') ? normalized : out;
}
