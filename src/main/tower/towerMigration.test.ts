import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { assertKimiResumeAllowed, retainTowerInstanceForEngineSession } from './towerMigration';
import { KapApiError } from '../engine/kimi/kapCommon';
import { readTowerInbox } from './towerInbox';
import { readTowerSnapshot } from './towerSnapshot';
import { towerInstancePath } from './towerPath';

let symlinkFailures = 0;
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    symlink: async (target: string, path: string, type?: string) => {
      if (symlinkFailures > 0) {
        symlinkFailures -= 1;
        throw new Error('EPERM');
      }
      return actual.symlink(target, path, type);
    },
  };
});

const roots: string[] = [];

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'tower-retain-'));
  roots.push(root);
  return root;
}

async function writeInstanceState(root: string, sessionId: string, owner: unknown = sessionId): Promise<string> {
  const comms = towerInstancePath(root, sessionId, '.tower/comms');
  await mkdir(comms, { recursive: true });
  const stateFile = join(comms, 'state.json');
  await writeFile(stateFile, JSON.stringify({ version: 1, sessionId: owner, missions: [] }), 'utf8');
  return stateFile;
}

afterEach(async () => {
  symlinkFailures = 0;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('retainTowerInstanceForEngineSession', () => {
  it('同对话换引擎会话时以目录链接与保活凭证保留实例，不改写 owner', async () => {
    const root = await repo();
    const stateFile = await writeInstanceState(root, 'session-old');
    const stateBefore = await readFile(stateFile, 'utf8');
    await expect(retainTowerInstanceForEngineSession(root, 'session-old', 'session-new')).resolves.toBe('session-new');

    const previous = towerInstancePath(root, 'session-old', '.tower');
    const next = towerInstancePath(root, 'session-new', '.tower');
    const comms = join(next, 'comms');
    expect((await lstat(next)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(previous, 'comms', 'state.json'), 'utf8')).toBe(stateBefore);
    expect(JSON.parse(await readFile(join(comms, 'retain.json'), 'utf8'))).toEqual({ from: 'session-old', to: 'session-new' });
    await mkdir(join(comms, 'inbox'), { recursive: true });
    await writeFile(join(comms, 'inbox', 'retained.md'), '---\nfrom: tower\nto: worker\nsubject: retained\n---\n\nbody\n', 'utf8');
    expect((await readTowerSnapshot(root, 'session-new')).status).toBe('ok');
    expect((await readTowerInbox(root, 'session-new')).messages.map((m) => m.subject)).toEqual(['retained']);
    expect((await readTowerSnapshot(root, 'session-old')).status).toBe('ok');
  });

  it('legacy 原主换引擎会话时只链接 comms/worktrees，不递归包含 instances', async () => {
    const root = await repo();
    await mkdir(join(root, '.tower', 'comms'), { recursive: true });
    await mkdir(join(root, '.tower', 'worktrees', 'wt-1'), { recursive: true });
    await writeFile(join(root, '.tower', 'comms', 'state.json'), JSON.stringify({ version: 1, sessionId: 'session-old', missions: [] }), 'utf8');

    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');
    const next = towerInstancePath(root, 'session-new', '.tower');
    expect((await lstat(next)).isDirectory()).toBe(true);
    expect((await lstat(join(next, 'comms'))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(next, 'worktrees'))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(join(next, 'comms', 'retain.json'), 'utf8'))).toEqual({ from: 'session-old', to: 'session-new' });
    expect(JSON.parse(await readFile(join(next, 'comms', 'state.json'), 'utf8')).sessionId).toBe('session-old');
    expect((await readTowerSnapshot(root, 'session-new')).status).toBe('ok');
    await expect(lstat(join(next, 'instances'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('新实例已存在时不覆盖，previous 不存在或无关时不建链接', async () => {
    const root = await repo();
    await writeInstanceState(root, 'session-old');
    await writeInstanceState(root, 'session-new');
    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');
    expect((await lstat(towerInstancePath(root, 'session-new', '.tower'))).isSymbolicLink()).toBe(false);
    await expect(lstat(join(towerInstancePath(root, 'session-new', '.tower'), 'comms', 'retain.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    await retainTowerInstanceForEngineSession(root, 'session-missing', 'session-other');
    await expect(lstat(towerInstancePath(root, 'session-other', '.tower'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('第三方 owner 与非字符串 owner 都不能建立保活链接或获得读取别名', async () => {
    for (const owner of ['session-third', null, 42]) {
      const root = await repo();
      const stateFile = await writeInstanceState(root, 'session-old', owner);
      const before = await readFile(stateFile, 'utf8');
      await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');
      await expect(lstat(towerInstancePath(root, 'session-new', '.tower'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(lstat(join(towerInstancePath(root, 'session-old', '.tower'), 'comms', 'retain.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(stateFile, 'utf8')).toBe(before);
    }
  });

  it('保活别名必须同时匹配当前 id 和原 owner，不能借 marker 读取第三方实例', async () => {
    const root = await repo();
    await writeInstanceState(root, 'session-old');
    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');
    const marker = join(towerInstancePath(root, 'session-new', '.tower'), 'comms', 'retain.json');

    await writeFile(marker, JSON.stringify({ from: 'session-old', to: 'session-other' }), 'utf8');
    expect((await readTowerSnapshot(root, 'session-new')).status).toBe('owned-by-other-session');
    expect((await readTowerInbox(root, 'session-new')).ok).toBe(false);

    await writeFile(marker, JSON.stringify({ from: 'session-third', to: 'session-new' }), 'utf8');
    expect((await readTowerSnapshot(root, 'session-new')).status).toBe('owned-by-other-session');
    expect((await readTowerInbox(root, 'session-new')).ok).toBe(false);
  });

  it('空的半成品实例可重建，已有有效实例仍不覆盖', async () => {
    const root = await repo();
    await writeInstanceState(root, 'session-old');
    const next = towerInstancePath(root, 'session-new', '.tower');
    await mkdir(next, { recursive: true });

    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');

    expect((await lstat(next)).isSymbolicLink()).toBe(true);
    expect((await readTowerSnapshot(root, 'session-new')).status).toBe('ok');
  });

  it('legacy 建链失败后清理半成品并允许重试，原 owner 保持不变', async () => {
    const root = await repo();
    await mkdir(join(root, '.tower', 'comms'), { recursive: true });
    await mkdir(join(root, '.tower', 'worktrees', 'wt-1'), { recursive: true });
    await writeFile(join(root, '.tower', 'comms', 'state.json'), JSON.stringify({ version: 1, sessionId: 'session-old', missions: [] }), 'utf8');
    const next = towerInstancePath(root, 'session-new', '.tower');
    symlinkFailures = 2;
    await expect(retainTowerInstanceForEngineSession(root, 'session-old', 'session-new')).rejects.toThrow('EPERM');
    await expect(lstat(next)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(join(root, '.tower', 'comms', 'state.json'), 'utf8')).sessionId).toBe('session-old');
    await expect(lstat(join(root, '.tower', 'comms', 'retain.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    symlinkFailures = 0;

    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');
    expect((await lstat(join(next, 'comms'))).isSymbolicLink()).toBe(true);
    expect((await readTowerSnapshot(root, 'session-new')).status).toBe('ok');
  });

  it('已关塔的实例与 state-lost 实例仍保留目录，但不伪造 owner marker', async () => {
    for (const owner of [undefined, 'lost']) {
      const root = await repo();
      const stateFile = await writeInstanceState(root, 'session-old', owner === 'lost' ? 'session-old' : undefined);
      if (owner === undefined) {
        await writeFile(stateFile, JSON.stringify({ version: 1, missions: [] }), 'utf8');
      }
      if (owner === 'lost') {
        await rm(stateFile);
        await writeFile(join(towerInstancePath(root, 'session-old', '.tower/comms'), 'activity.log'), 'audit', 'utf8');
      }
      await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');
      const next = towerInstancePath(root, 'session-new', '.tower');
      expect((await lstat(next)).isSymbolicLink()).toBe(true);
      await expect(lstat(join(next, 'comms', 'retain.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      if (owner === 'lost') {
        expect(await readFile(join(next, 'comms', 'activity.log'), 'utf8')).toBe('audit');
      } else {
        expect((await readTowerSnapshot(root, 'session-new')).status).toBe('ok');
      }
    }
  });

  it('ownerless legacy 不因目录保活规则被自动认领', async () => {
    const root = await repo();
    await mkdir(join(root, '.tower', 'comms'), { recursive: true });
    await writeFile(join(root, '.tower', 'comms', 'state.json'), JSON.stringify({ version: 1, missions: [] }), 'utf8');
    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');
    await expect(lstat(towerInstancePath(root, 'session-new', '.tower'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('连续替换且尚未接管时沿已验证 marker 链合并，而不是断链', async () => {
    const root = await repo();
    await writeInstanceState(root, 'session-a');
    await retainTowerInstanceForEngineSession(root, 'session-a', 'session-b');
    await retainTowerInstanceForEngineSession(root, 'session-b', 'session-c');
    const next = towerInstancePath(root, 'session-c', '.tower');
    expect((await lstat(next)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(join(next, 'comms', 'retain.json'), 'utf8'))).toEqual({ from: 'session-a', to: 'session-c' });
    expect((await readTowerSnapshot(root, 'session-c')).status).toBe('ok');
  });

  it('空 previous 实例不阻断 legacy 回退，只有 comms 的半成品补齐 worktrees', async () => {
    const root = await repo();
    await mkdir(towerInstancePath(root, 'session-old', '.tower/comms'), { recursive: true });
    await mkdir(join(root, '.tower', 'comms'), { recursive: true });
    await mkdir(join(root, '.tower', 'worktrees', 'wt-1'), { recursive: true });
    await writeFile(join(root, '.tower', 'comms', 'state.json'), JSON.stringify({ version: 1, sessionId: 'session-old', missions: [] }), 'utf8');
    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');
    expect((await lstat(join(towerInstancePath(root, 'session-new', '.tower'), 'worktrees'))).isSymbolicLink()).toBe(true);

    const second = await repo();
    await mkdir(join(second, '.tower', 'comms'), { recursive: true });
    await mkdir(join(second, '.tower', 'worktrees', 'wt-1'), { recursive: true });
    await writeFile(join(second, '.tower', 'comms', 'state.json'), JSON.stringify({ version: 1, sessionId: 'session-old', missions: [] }), 'utf8');
    const next = towerInstancePath(second, 'session-new', '.tower');
    await mkdir(next, { recursive: true });
    await symlink(join(second, '.tower', 'comms'), join(next, 'comms'), 'dir');
    await retainTowerInstanceForEngineSession(second, 'session-old', 'session-new');
    expect((await lstat(join(next, 'worktrees'))).isSymbolicLink()).toBe(true);
    expect((await readTowerSnapshot(second, 'session-new')).status).toBe('ok');
  });

  it('previous 缺 worktrees 时仅从已验证的同主 legacy 补齐', async () => {
    const root = await repo();
    await writeInstanceState(root, 'session-old');
    await mkdir(join(root, '.tower', 'comms'), { recursive: true });
    await mkdir(join(root, '.tower', 'worktrees', 'wt-1'), { recursive: true });
    await writeFile(join(root, '.tower', 'comms', 'state.json'), JSON.stringify({ version: 1, sessionId: 'session-old', missions: [] }), 'utf8');

    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new');

    const next = towerInstancePath(root, 'session-new', '.tower');
    expect((await lstat(join(next, 'worktrees'))).isSymbolicLink()).toBe(true);
    expect((await readTowerSnapshot(root, 'session-new')).status).toBe('ok');
  });

  it('仅 40401 会话不存在允许回退保塔，占用和未知错误直接抛出', () => {
    expect(() => assertKimiResumeAllowed(false, new KapApiError(40401, 'missing', 'GET', '/sessions/x', 404))).not.toThrow();
    expect(() => assertKimiResumeAllowed(false, new KapApiError(40931, 'occupied', 'GET', '/sessions/x', 409))).toThrow();
    expect(() => assertKimiResumeAllowed(false, new KapApiError(50001, 'unknown', 'GET', '/sessions/x', 500))).toThrow();
    expect(() => assertKimiResumeAllowed(true, new KapApiError(40401, 'missing', 'GET', '/sessions/x', 404))).toThrow();
  });

  it('旧会话占用或错误未明时不允许建立保留链接', async () => {
    const root = await repo();
    await writeInstanceState(root, 'session-old');
    await retainTowerInstanceForEngineSession(root, 'session-old', 'session-new', false);
    await expect(lstat(towerInstancePath(root, 'session-new', '.tower'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(join(towerInstancePath(root, 'session-old', '.tower/comms/state.json')), 'utf8')).sessionId).toBe('session-old');
  });

  it('Kimi 适配器在 openSession 返回后按 resume 或 undo 保留提示保塔', () => {
    const src = readFileSync(join(__dirname, '..', 'engine', 'kimi', 'KimiKapAdapter.ts'), 'utf8');
    expect(src).toMatch(/retainTowerInstanceForEngineSession\(\s*this\.opts\.cwd,\s*this\.opts\.resumeSessionId \?\? this\.opts\.towerRetainFromSessionId,\s*await this\.openSession\(\),?\s*\)/);
    expect(src).toMatch(/assertKimiResumeAllowed\(this\.disposed, err\)/);
    const manager = readFileSync(join(__dirname, '..', 'engine', 'plugins', 'kimi.plugin.ts'), 'utf8');
    expect(manager).toContain('towerRetainFromSessionId: meta.towerRetainFromEngineSessionId');
  });
});
