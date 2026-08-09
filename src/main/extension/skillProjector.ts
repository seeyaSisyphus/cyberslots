/**
 * skillProjector — 统一扩展管理 Phase 2：单点写引擎目录的 skill 投影器。
 *
 * 启用 = 把 userData/skills/<name> 投影到目标 skills 目录（symlink 优先，
 * 失败回退 copy）；禁用 = 只移除「自证属于自己」的投影。纯逻辑模块，
 * 不 import electron：目标目录由 SkillTargetDirResolver 注入，可直接 vitest。
 *
 * 硬性安全规则（逐条落实，不可放松）：
 *  - 目标已存在且不能自证属于本投影 → conflict / skipped-foreign，
 *    绝不覆盖、绝不删除用户文件；
 *  - origin 自证两路：symlink 以「链接目标 realpath 解析进 managedRoot/」
 *    自证；copy 以目录内 .cyberslots-origin.json 的 managedId 自证；
 *  - 所有路径比较 path.resolve 后 win32 小写化（盘符/大小写差异不误判）。
 */

import { promises as fs } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import type {
  ManagedSkillEntry,
  SkillProjectionMethod,
  SkillProjectionRecord,
  SkillTargetId,
} from '@shared/types';

import { computeContentHash, copyDirFiltered, ORIGIN_MARKER } from './skillStore';

/** 目标 skills 根目录解析器：生产侧由 skillService 用 homedir/codexHomeDir/
 *  kimiHomeDir 构建；测试注入临时目录。 */
export type SkillTargetDirResolver = (target: SkillTargetId) => string;

/** 投影结果：projected 带持久化记录（fallback 标记 symlink 失败回退 copy）；
 *  conflict 表示目标被外来目录占据，调用侧转 UI 提示。 */
export type SkillProjectionOutcome =
  | { status: 'projected'; record: SkillProjectionRecord; fallback: boolean }
  | { status: 'conflict'; path: string };

/** 默认目标目录表（方案硬性规定；omp 聚合引擎无本引擎目录，不开放）：
 *  codex → codexHome/skills（~/.codex/skills）
 *  kimi → kimiHome/skills（~/.kimi-code/skills）
 *  claude → ~/.claude/skills
 *  opencode → ~/.config/opencode/skills
 *  generic → ~/.agents/skills */
export function defaultSkillTargetDir(homeDir: string, codexHome: string, kimiHome: string): SkillTargetDirResolver {
  return (target) => {
    switch (target) {
      case 'codex':
        return join(codexHome, 'skills');
      case 'kimi':
        return join(kimiHome, 'skills');
      case 'claude':
        return join(homeDir, '.claude', 'skills');
      case 'opencode':
        return join(homeDir, '.config', 'opencode', 'skills');
      case 'generic':
        return join(homeDir, '.agents', 'skills');
    }
  };
}

/** 路径比较归一化：resolve 后 win32 小写化。 */
function normPath(p: string): string {
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** child 是否在 root 之内（root 本身或其下；尾随分隔符前缀比较，
 *  防 `/a/root2` 误命中 `/a/root` 前缀）。 */
function isUnder(child: string, root: string): boolean {
  const c = normPath(child);
  const r = normPath(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** origin 自证：dest 是否「本投影器为 managedId 所建」。
 *  symlink/junction → realpath 解析进 managedRoot 即 true（悬空链接无法
 *  自证，按外来处理）；真实目录 → 读 .cyberslots-origin.json 比对
 *  managedId；其余（标记缺失/损坏/不匹配）一律 false。 */
export async function verifyOrigin(destDir: string, managedRoot: string, managedId: string): Promise<boolean> {
  let st;
  try {
    st = await fs.lstat(destDir);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) {
    try {
      return isUnder(await fs.realpath(destDir), managedRoot);
    } catch {
      return false;
    }
  }
  try {
    const raw = await fs.readFile(join(destDir, ORIGIN_MARKER), 'utf8');
    const origin = JSON.parse(raw) as { managedId?: unknown };
    return origin.managedId === managedId;
  } catch {
    return false;
  }
}

/** 写 copy 投影的自证标记（内容含漂移检测基准 contentHash）。 */
async function writeOriginMarker(destDir: string, entry: ManagedSkillEntry): Promise<void> {
  const marker = {
    managedId: entry.id,
    contentHash: entry.contentHash,
    method: 'copy' as const,
    projectedAt: Date.now(),
  };
  await fs.writeFile(join(destDir, ORIGIN_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
}

/** 启用投影：把 srcDir（userData/skills/<name>）投到 destDir。
 *  目标已存在（含悬空 symlink）→ 自证属于自己则先 rm 再重建（刷新语义），
 *  否则返回 conflict 绝不覆盖。method 未指定先尝 symlink（Windows 用
 *  junction，不需管理员/开发者模式），失败回退 copy + origin 标记；
 *  method 显式指定则直接用该方式。父目录不存在自动 mkdir recursive。 */
export async function project(
  entry: ManagedSkillEntry,
  opts: { target: SkillTargetId; srcDir: string; destDir: string; method?: SkillProjectionMethod },
): Promise<SkillProjectionOutcome> {
  const { target, srcDir, destDir } = opts;
  // managedRoot 即 srcDir 的父目录（userData/skills）：symlink 自证基准。
  const managedRoot = dirname(srcDir);
  const occupied = await fs.lstat(destDir).then(
    () => true,
    () => false,
  );
  if (occupied) {
    if (await verifyOrigin(destDir, managedRoot, entry.id)) {
      // rm 对 symlink/junction 只删链接不删目标（清理安全语义）。
      await fs.rm(destDir, { recursive: true, force: true });
    } else {
      return { status: 'conflict', path: destDir };
    }
  }
  await fs.mkdir(dirname(destDir), { recursive: true });

  let method: SkillProjectionMethod;
  let fallback = false;
  if (opts.method === 'copy') {
    await copyDirFiltered(srcDir, destDir);
    await writeOriginMarker(destDir, entry);
    method = 'copy';
  } else {
    try {
      await fs.symlink(srcDir, destDir, 'junction');
      method = 'symlink';
    } catch (err) {
      if (opts.method === 'symlink') throw err; // 显式指定不容回退，错误上抛
      await copyDirFiltered(srcDir, destDir);
      await writeOriginMarker(destDir, entry);
      method = 'copy';
      fallback = true;
    }
  }
  const record: SkillProjectionRecord = { target, path: destDir, method, hash: entry.contentHash };
  return { status: 'projected', record, fallback };
}

/** 禁用投影：只移除自证属于自己的投影。
 *  'gone' = 目标已不存在（幂等）；'skipped-foreign' = 外来目录，绝不删；
 *  'removed' = 已删（symlink 只删链接，copy 整目录删）。 */
export async function unproject(
  destDir: string,
  managedRoot: string,
  managedId: string,
): Promise<'removed' | 'skipped-foreign' | 'gone'> {
  const occupied = await fs.lstat(destDir).then(
    () => true,
    () => false,
  );
  if (!occupied) return 'gone';
  if (!(await verifyOrigin(destDir, managedRoot, managedId))) return 'skipped-foreign';
  await fs.rm(destDir, { recursive: true, force: true });
  return 'removed';
}

/** copy 投影漂移检测：目标目录当前内容 hash !== 投影时刻 hash → true
 *  （用户改了引擎侧副本，或托管目录已更新待刷新）。origin 标记不计入
 *  hash（skillStore 已排除）。symlink 内容即托管目录，恒 false；
 *  目标缺失按未漂移处理（交由清理链路报 gone）。 */
export async function projectionDrifted(
  destDir: string,
  method: SkillProjectionMethod,
  managedHash: string,
): Promise<boolean> {
  if (method !== 'copy') return false;
  const occupied = await fs.lstat(destDir).then(
    () => true,
    () => false,
  );
  if (!occupied) return false;
  return (await computeContentHash(destDir)) !== managedHash;
}
