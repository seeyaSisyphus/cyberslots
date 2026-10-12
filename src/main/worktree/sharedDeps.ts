/**
 * 共享依赖软链（隔离检出开箱可验证）：
 * worktree 检出创建/重建后，把检出内各 package 根的 node_modules 软链到源检出
 * 对应目录 —— 闸口 = 两侧 package-lock.json（任一侧缺则退比 package.json）逐字节
 * 一致；不一致（检出基于旧提交或分支改过依赖）、目标已存在、源仓无依赖一律跳过
 * 不阻断。会话借此免 npm install 直接跑 typecheck / vitest。
 * 红线：只读消费源仓依赖 —— 严禁经此软链执行 npm install / ci / prune（junction
 * 透明可写，会穿透写源仓依赖造成静默漂移）；任务需改依赖时必须先摘链真实安装。
 * 删除安全由 stripLinks 防线保证（只摘链不碰目标）。
 */

import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, symlink } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { log } from '../log/logger';

/** package 根扫描深度上限（根=0；本仓 mobile 一层、resources/* 两层内足够）。 */
const SCAN_MAX_DEPTH = 3;

export interface SharedDepsResult {
  /** 已建链的 package 根（相对检出路径，'' = 检出根）。 */
  linked: string[];
  /** 依赖清单漂移跳过的 package 根（防链错版本，检出该根退回无依赖现状）。 */
  drifted: string[];
}

/** 由台账条目推导源检出顶层（sourceRepo 可能是顶层下 relCwd 处的子目录）。 */
export function sourceTopOf(e: { sourceRepo: string; relCwd?: string }): string {
  if (!e.relCwd) return e.sourceRepo;
  let p = e.sourceRepo;
  for (const _seg of e.relCwd.split('/').filter(Boolean)) p = dirname(p);
  return p;
}

/** 建共享依赖链主入口：全函数不抛 —— 任何失败只记日志，检出无依赖照常可用。 */
export async function linkSharedDeps(checkoutPath: string, sourceTop: string): Promise<SharedDepsResult> {
  const result: SharedDepsResult = { linked: [], drifted: [] };
  try {
    for (const rel of await findPackageRoots(checkoutPath)) {
      try {
        const status = await linkOne(checkoutPath, sourceTop, rel);
        if (status === 'linked') result.linked.push(rel);
        else if (status === 'drifted') result.drifted.push(rel);
      } catch (err) {
        log.warn('worktree', 'shared deps link failed', { checkoutPath, pkgRoot: rel || '.' }, err instanceof Error ? err : undefined);
      }
    }
    if (result.linked.length > 0 || result.drifted.length > 0) {
      log.info('worktree', 'shared deps resolved', { checkoutPath, linked: result.linked.length, drifted: result.drifted.length });
    }
  } catch (err) {
    log.warn('worktree', 'shared deps scan failed', { checkoutPath }, err instanceof Error ? err : undefined);
  }
  return result;
}

/** 单 package 根建链：目标已存在 / 源仓无依赖 → skipped；清单漂移 → drifted。 */
async function linkOne(checkoutPath: string, sourceTop: string, rel: string): Promise<'linked' | 'drifted' | 'skipped'> {
  const destDir = rel ? join(checkoutPath, ...rel.split('/')) : checkoutPath;
  const srcDir = rel ? join(sourceTop, ...rel.split('/')) : sourceTop;
  // 幂等只增不覆盖：目标已存在（真实目录 = 会话自装 / 既有软链）一律不碰。
  if (await lstat(join(destDir, 'node_modules')).catch(() => null)) return 'skipped';
  const srcModules = join(srcDir, 'node_modules');
  if (!existsSync(srcModules)) return 'skipped';
  if (!(await depsMatch(destDir, srcDir))) return 'drifted';
  await symlink(srcModules, join(destDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return 'linked';
}

/** 列出检出内本程序自建的共享依赖软链（相对检出根的 posix 路径，如
 *  `node_modules` / `mobile/node_modules`）：package 根扫描口径同 linkSharedDeps，
 *  只认 symlink/junction（真实目录 = 会话自装，与本通道无关）。
 *  用途 = 脏判定与提交排除：软链在 git 视角是非目录条目，仓库 `node_modules/`
 *  目录型 ignore（尾斜杠只匹配目录）覆盖不到它，裸 `git status` 会把自建软链
 *  误报成未提交产出，堵死合流/预检，甚至被 add -A 收进任务分支。 */
export async function listSharedDepLinks(checkoutPath: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const rel of await findPackageRoots(checkoutPath)) {
      const nm = rel ? `${rel}/node_modules` : 'node_modules';
      const st = await lstat(join(checkoutPath, ...nm.split('/'))).catch(() => null);
      if (st?.isSymbolicLink()) out.push(nm);
    }
  } catch (err) {
    // 同 linkSharedDeps：扫描失败不阻断主流程，退化为无豁免（裸 porcelain 口径）。
    log.warn('worktree', 'shared deps link scan failed', { checkoutPath }, err instanceof Error ? err : undefined);
  }
  return out;
}

/** 依赖闸口：两侧 package-lock.json 逐字节一致才共享；任一侧缺 lockfile 退比 package.json。 */
async function depsMatch(checkoutDir: string, srcDir: string): Promise<boolean> {
  const [cLock, sLock] = await Promise.all([
    readFile(join(checkoutDir, 'package-lock.json')).catch(() => null),
    readFile(join(srcDir, 'package-lock.json')).catch(() => null),
  ]);
  if (cLock && sLock) return cLock.equals(sLock);
  const [cPkg, sPkg] = await Promise.all([
    readFile(join(checkoutDir, 'package.json')).catch(() => null),
    readFile(join(srcDir, 'package.json')).catch(() => null),
  ]);
  return cPkg !== null && sPkg !== null && cPkg.equals(sPkg);
}

/** 浅扫检出内 package 根（含根 ''；跳过 node_modules 与隐藏目录，限深 SCAN_MAX_DEPTH）。 */
async function findPackageRoots(checkoutPath: string): Promise<string[]> {
  const roots: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const names = await readdir(dir).catch(() => [] as string[]);
    if (names.includes('package.json')) roots.push(relative(checkoutPath, dir).split(sep).join('/'));
    if (depth >= SCAN_MAX_DEPTH) return;
    for (const name of names) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const p = join(dir, name);
      const st = await lstat(p).catch(() => null);
      if (st?.isDirectory()) await walk(p, depth + 1);
    }
  };
  await walk(checkoutPath, 0);
  return roots.sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
}
