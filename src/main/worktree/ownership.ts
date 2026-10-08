/**
 * 检出归属锚点（按 codex-thread.json，契约 365）：
 * 在每个隔离检出的 git admin 区落一份 `cyberslots-session.json` 归属记录 ——
 * 会话台账（sessions.json）丢失或会话被删后，磁盘上的检出目录仍能反查
 * 「它当初属于哪个会话」（孤儿检出启动清扫的点名依据 / 未来管理界面）。
 *
 * 落点经 `git -C <checkout> rev-parse --git-path <name>` 解析：linked worktree
 * 下 git 会把相对名解析到该检出自己的 admin 目录（.git/worktrees/<name>/），
 * 主检出落在 .git/ 下 —— 不污染工作树、不进 git status。检出被删除时 git
 * 连 admin 目录一起收走，无需显式清理。
 *
 * 容错口径：读 = 文件缺失 / JSON 损坏 / 字段缺一律 null（绝不抛）；
 * 写 = 原子写（唯一 tmp + rename，契约 298：写失败不丢旧记录、不留半截），
 * 失败抛给调用方按 best-effort 记账（markOwnership 单条 log.warn 不阻断）。
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';

import { writeJsonAtomic } from '../util/atomicFile';
import { gitEnv } from './WorktreeService';

const execFileAsync = promisify(execFile);

/** 归属锚点文件名（git admin 区文件，不是工作树文件）。 */
export const OWNERSHIP_FILE = 'cyberslots-session.json';

/** 归属锚点记录：version 供未来 schema 演进判别（当前恒 1）。 */
export interface WorktreeOwnerRecord {
  version: 1;
  sessionId: string;
  engine: string;
  branch: string;
  sourceRepo: string;
  createdAt: number;
}

/** 解析锚点落点（绝对路径）；返回值可能是相对 checkout 的路径，统一 resolve。
 *  检出不是 git 目录 / git 不可用 → null（读路径据此回 null，写路径据此抛错）。 */
async function ownershipPath(checkoutPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', checkoutPath, 'rev-parse', '--git-path', OWNERSHIP_FILE], {
      timeout: 15000,
      windowsHide: true,
      env: gitEnv(),
    });
    const p = stdout.trim();
    if (!p) return null;
    return isAbsolute(p) ? p : resolve(checkoutPath, p);
  } catch {
    return null;
  }
}

/** 写归属锚点（原子写）。检出不是 git 目录时抛错，由调用方按 best-effort 处置。 */
export async function writeOwnership(checkoutPath: string, record: WorktreeOwnerRecord): Promise<void> {
  const dest = await ownershipPath(checkoutPath);
  if (!dest) throw new Error(`not a git checkout: ${checkoutPath}`);
  await mkdir(dirname(dest), { recursive: true });
  await writeJsonAtomic(dest, record);
}

/** 读归属锚点：文件缺失 / JSON 损坏 / 必备字段缺一律 null（容错，不抛）。 */
export async function readOwnership(checkoutPath: string): Promise<WorktreeOwnerRecord | null> {
  const dest = await ownershipPath(checkoutPath);
  if (!dest) return null;
  try {
    const raw = JSON.parse(await readFile(dest, 'utf8')) as Partial<WorktreeOwnerRecord> | null;
    if (
      !raw ||
      raw.version !== 1 ||
      typeof raw.sessionId !== 'string' ||
      !raw.sessionId ||
      typeof raw.engine !== 'string' ||
      !raw.engine ||
      typeof raw.branch !== 'string' ||
      !raw.branch ||
      typeof raw.sourceRepo !== 'string' ||
      !raw.sourceRepo ||
      typeof raw.createdAt !== 'number'
    ) {
      return null;
    }
    return raw as WorktreeOwnerRecord;
  } catch {
    return null;
  }
}
