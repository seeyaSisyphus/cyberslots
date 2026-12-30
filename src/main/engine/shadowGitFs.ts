/**
 * shadowGitFs — 影子 git 异步文件与磁盘余量原语（从 shadowGit.ts 外拆，消除主线程同步 IO）。
 *
 * 严格红线（契约 738）：本模块绝不包含 `hasSafeShadowParentChain` —— 该同步安全闸原位留在 `shadowGit.ts`。
 */

import { access, mkdir, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SHADOW_EMPTY_EXCLUDES_NAME = 'empty-excludes';

export function emptyExcludesPathFor(gitdir: string): string {
  return join(gitdir, 'info', SHADOW_EMPTY_EXCLUDES_NAME);
}

/** 异步确认 `<gitdir>/info/empty-excludes` 存在（与 `shadowGit.test.ts:369` 保持同语义：仅在 HEAD 存在时创建）。 */
export async function ensureEmptyExcludesFileAsync(gitdir: string, requireHead = false): Promise<string> {
  const file = emptyExcludesPathFor(gitdir);
  if (requireHead) {
    try {
      await access(join(gitdir, 'HEAD'));
    } catch {
      return file;
    }
  }
  try {
    await access(file);
    return file;
  } catch {
    /* create below */
  }
  try {
    await mkdir(join(gitdir, 'info'), { recursive: true });
    await writeFile(file, '', 'utf8');
  } catch {
    /* ignore */
  }
  return file;
}

/** 异步查询 userData 所在盘可用空闲字节（优先 bavail 排除 ext4 root 保留块；失败放行不阻断快照）。 */
export async function readFreeDiskBytesAsync(dirPath: string): Promise<number> {
  try {
    const s = await statfs(dirPath);
    const blocks = typeof s.bavail === 'number' && Number.isFinite(s.bavail) ? s.bavail : s.bfree;
    if (!(s.bsize > 0) || !(blocks >= 0)) return Number.POSITIVE_INFINITY;
    return blocks * s.bsize;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Per-root 快照尾沿单飞合并器：1 个在飞 + 至多 1 个尾沿排队，保证后到调用必捕获自身抵达后的树态。 */
export class SnapshotFlightCoalescer<T> {
  private readonly flights = new Map<string, { running: Promise<T>; trailing?: Promise<T> }>();

  schedule(key: string, run: () => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing) {
      if (existing.trailing) return existing.trailing;
      const runNext = (): Promise<T> => this.start(key, run);
      const trailing = existing.running.then(runNext, runNext);
      existing.trailing = trailing;
      return trailing;
    }
    return this.start(key, run);
  }

  private start(key: string, run: () => Promise<T>): Promise<T> {
    const p = run();
    const entry: { running: Promise<T>; trailing?: Promise<T> } = { running: p };
    this.flights.set(key, entry);
    const clear = (): void => {
      if (!entry.trailing && this.flights.get(key) === entry) {
        this.flights.delete(key);
      }
    };
    p.then(clear, clear);
    return p;
  }
}
