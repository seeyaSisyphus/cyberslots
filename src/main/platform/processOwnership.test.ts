import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const identityMock = vi.hoisted(() => vi.fn<() => Promise<string | undefined>>());
vi.mock('./processIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./processIdentity')>();
  return { ...actual, identity: identityMock };
});
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  flushManagedChildRegistryForTest,
  readDarwinProcessIdentitySync,
  readManagedChildRecords,
  registerDarwinManagedChild,
  updateManagedChildRecordsSync,
} from './processOwnership';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-process-ownership-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  identityMock.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('processOwnership registry locking and identity retry', () => {
  it('拿不到活锁时绝不执行读改写事务，死锁则可核验后回收', () => {
    const dir = tempDir();
    const file = join(dir, 'children.json');
    writeFileSync(file, '[]', 'utf8');
    const lockDir = `${file}.lock`;
    mkdirSync(lockDir, { recursive: true });
    const selfIdentity = readDarwinProcessIdentitySync(process.pid);
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ token: 'other', pid: process.pid, identity: selfIdentity }), 'utf8');

    const updater = vi.fn((records) => records);
    updateManagedChildRecordsSync(updater, file);
    expect(updater).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe('[]');
    expect(existsSync(lockDir)).toBe(true);

    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ token: 'dead', pid: 999_999_999 }), 'utf8');
    updateManagedChildRecordsSync((records) => {
      records.push({
        pid: 4242,
        ppid: 1,
        parentIdentity: 'ps:parent',
        childIdentity: 'ps:child',
        pathHint: 'opencode',
        kind: 'opencode-serve',
        createdAt: Date.now(),
      });
      return records;
    }, file);
    expect(readManagedChildRecords(file).map((r) => r.pid)).toEqual([4242]);

    rmSync(lockDir, { recursive: true, force: true });
    mkdirSync(lockDir, { recursive: true });
    const staleAt = new Date(Date.now() - 10_000);
    utimesSync(lockDir, staleAt, staleAt);
    updateManagedChildRecordsSync((records) => records, file);
    expect(existsSync(lockDir)).toBe(false);
  });

  it('超过旧 128 条上限也不会静默丢弃活记录', () => {
    const dir = tempDir();
    const file = join(dir, 'children.json');
    const records = Array.from({ length: 132 }, (_, index) => ({
      pid: index + 100,
      ppid: 1,
      parentIdentity: 'ps:parent',
      childIdentity: `ps:child-${index}`,
      pathHint: 'opencode',
      kind: 'opencode-serve',
      createdAt: index,
    }));
    updateManagedChildRecordsSync(() => records, file);
    expect(readManagedChildRecords(file)).toHaveLength(132);
  });

  it('登记身份瞬时不可读后重试一次，仍成功落盘', async () => {
    const dir = tempDir();
    const file = join(dir, 'children.json');
    identityMock
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce('ps:child-after-retry');
    registerDarwinManagedChild({
      pid: 4343,
      ppid: 1,
      parentIdentity: 'ps:parent',
      pathHint: 'opencode',
      kind: 'opencode-serve',
      filePath: file,
    });
    await flushManagedChildRegistryForTest();
    expect(identityMock).toHaveBeenCalledTimes(2);
    expect(readManagedChildRecords(file)[0]?.childIdentity).toBe('ps:child-after-retry');
  });
});
