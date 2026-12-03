import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  resolveTowerCommsDir,
  resolveTowerRepoRoot,
  towerInstanceKey,
  towerInstancePath,
} from './towerPath';

const roots: string[] = [];

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'tower-path-'));
  roots.push(root);
  return root;
}

async function writeState(path: string, sessionId?: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 1, sessionId }), 'utf8');
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('towerPath', () => {
  it('使用完整 sha256 隔离物理目录，并拒绝逃出 .tower', () => {
    expect(towerInstanceKey('session-test')).toBe('0a66466c292b4d132cb8baf7bd4447457020ff863f0ee6b2b18099c7ff2e0c0d');
    expect(towerInstancePath('/repo', 'session-test', '.tower/comms/state.json').replaceAll('\\', '/')).toBe(
      '/repo/.tower/instances/0a66466c292b4d132cb8baf7bd4447457020ff863f0ee6b2b18099c7ff2e0c0d/comms/state.json',
    );
    expect(() => towerInstancePath('/repo', 'session-test', '/outside')).toThrow(/escapes/);
  });

  it('legacy 与实例 worktree 都回落到源仓库根', () => {
    const key = towerInstanceKey('session_a');
    expect(resolveTowerRepoRoot('/repo/.tower/worktrees/wt-1/src')).toBe('/repo');
    expect(resolveTowerRepoRoot(`/repo/.tower/instances/${key}/worktrees/wt-1/src`)).toBe('/repo');
    expect(resolveTowerRepoRoot('C:\\repo\\.tower\\instances\\' + key + '\\worktrees\\wt-1')).toBe('C:\\repo');
    expect(resolveTowerRepoRoot('/repo/.tower/instances/not-a-hash/worktrees/wt-1')).toBe(
      '/repo/.tower/instances/not-a-hash/worktrees/wt-1',
    );
  });

  it('无引擎会话身份时不选择任何共享目录', async () => {
    const root = await repo();
    await writeState(join(root, '.tower/comms/state.json'), 'session_a');
    await expect(resolveTowerCommsDir(root, undefined)).resolves.toBeUndefined();
  });

  it('legacy 仅原主可用，其他对话得到自己的空实例路径', async () => {
    const root = await repo();
    await writeState(join(root, '.tower/comms/state.json'), 'session_a');
    await expect(resolveTowerCommsDir(root, 'session_a')).resolves.toBe(join(root, '.tower/comms'));
    await expect(resolveTowerCommsDir(root, 'session_b')).resolves.toBe(
      towerInstancePath(root, 'session_b', '.tower/comms'),
    );
  });

  it('实例存在时优先于 legacy，包括实例状态损坏需如实报错的情况', async () => {
    const root = await repo();
    const instance = towerInstancePath(root, 'session_a', '.tower/comms');
    await writeState(join(instance, 'state.json'), 'session_a');
    await writeState(join(root, '.tower/comms/state.json'), 'session_a');
    await expect(resolveTowerCommsDir(root, 'session_a')).resolves.toBe(instance);
    await rm(join(instance, 'state.json'), { force: true });
    await expect(resolveTowerCommsDir(root, 'session_a')).resolves.toBe(instance);
    await mkdir(join(instance, 'state.json'));
    await expect(resolveTowerCommsDir(root, 'session_a')).resolves.toBe(instance);
  });
});
