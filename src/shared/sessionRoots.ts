/**
 * sessionRoots — 会话生效工作区根目录的唯一真源（纯函数，零平台依赖）。
 *
 * 桌面端 `fs:resolve` / 手机端 `fs.resolve` 与渲染层的绝对路径界内判定必须共用
 * 同一份根集合口径：优先会话级 `workspaceRoots` 快照，旧数据/普通项目回退 `cwd`。
 * 严禁任一端再内联一份 `workspaceRoots?.length ? ... : [cwd]`（契约 362）。
 */

import { baseName } from './format';
import type { SessionMeta } from './types';

/** 会话生效的 workspace 根目录（保持 slot 顺序；无工作区返回空数组）。 */
export function sessionRootsOf(meta: Pick<SessionMeta, 'cwd' | 'workspaceRoots'>): string[] {
  if (meta.workspaceRoots?.length) return [...meta.workspaceRoots];
  if (meta.cwd) return [meta.cwd];
  return [];
}

export interface RootAffinityHit {
  root: string;
  rel: string;
}

/** 把 `<根基名>/<rel>` 的工作区相对写法还原为根内相对路径；不是该根前缀时返回 null。
 *  AI 在多根会话里常把目录基名写进引用（`app-api/config/x.json`），
 *  这一步让「根前缀」成为定位信号，而不是掉进别的根的同名兜底。 */
export function rootAffinityPath(root: string, rawPath: string): string | null {
  const rootName = baseName(root);
  if (!rootName) return null;
  const rawNorm = rawPath.replace(/^\.?[\\/]+/, '').replace(/[\\/]+/g, '/');
  const firstSep = rawNorm.indexOf('/');
  if (firstSep <= 0) return null;
  if (rawNorm.slice(0, firstSep).toLowerCase() !== rootName.toLowerCase()) return null;
  return rawNorm.slice(firstSep + 1);
}

/** 全部根中恰好一个根名亲和时返回该根；根名重复/无亲和返回 null（不按根序猜）。 */
export function rootAffinityOf(roots: readonly string[], rawPath: string): RootAffinityHit | null {
  const hits: RootAffinityHit[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (seen.has(root)) continue;
    seen.add(root);
    const rel = rootAffinityPath(root, rawPath);
    if (rel !== null) hits.push({ root, rel });
  }
  return hits.length === 1 ? hits[0]! : null;
}
