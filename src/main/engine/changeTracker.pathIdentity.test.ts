/**
 * ChangeTracker 路径身份定向用例（契约 202/203）：
 *  - `listMerged` 的合并键走共享 `pathKeyOf`：Windows 形态折叠大小写/分隔符；
 *  - `isGitInvisible` 的 root 终止键同样走共享 `pathKeyOf`，POSIX 上保留大小写 ——
 *    旧实现无条件小写会把 `/Work` 与 `/work` 当成同一根，漏掉兄弟目录里的嵌套 git。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { SessionChangeEntry } from '@shared/ipc';

import { ChangeTracker } from './changeTracker';

beforeAll(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cs-ct-path-identity-'));
});

afterAll(() => {
  rmSync(state.dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function entry(path: string): SessionChangeEntry {
  return { path, name: path.split(/[\\/]/).pop() ?? path, adds: 0, dels: 0, status: 'modified', sessions: 1 };
}

describe('ChangeTracker 路径身份', () => {
  it('listMerged：Windows 形态大小写/分隔符不同的同一文件只出现一次（Linux 宿主）', async () => {
    const tracker = new ChangeTracker();
    tracker.link('host', 'builder', 'C:\\Work');
    vi.spyOn(tracker, 'list').mockImplementation(async (sessionId: string) =>
      sessionId === 'host' ? [entry('C:\\Work\\a.ts')] : [entry('c:/work/a.ts')],
    );
    const merged = await tracker.listMerged('host', 'C:\\Work');
    expect(merged).toHaveLength(1);
    expect(merged[0]!.path).toBe('C:\\Work\\a.ts');
  });

  it.skipIf(process.platform === 'win32')('listMerged：POSIX 大小写不同是两条变更（不折叠）', async () => {
    const tracker = new ChangeTracker();
    tracker.link('host', 'builder', '/tmp/Work');
    vi.spyOn(tracker, 'list').mockImplementation(async (sessionId: string) =>
      sessionId === 'host' ? [entry('/tmp/Work/a.ts')] : [entry('/tmp/work/a.ts')],
    );
    const merged = await tracker.listMerged('host', '/tmp/Work');
    expect(merged).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32')('isGitInvisible：POSIX 大小写不同的兄弟目录仍是嵌套 git（不误判根内）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'cs-ct-case-'));
    try {
      const root = join(base, 'Work');
      const sibling = join(base, 'work');
      mkdirSync(root);
      mkdirSync(join(sibling, '.git'), { recursive: true });
      const file = join(sibling, 'x.txt');
      writeFileSync(file, 'x\n');

      const tracker = new ChangeTracker();
      tracker.noteEdit('case-session', file, root);
      const entries = await tracker.list('case-session', root);
      expect(entries.map((e) => e.path)).toContain(file);
      expect(entries.find((e) => e.path === file)?.tracked).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
