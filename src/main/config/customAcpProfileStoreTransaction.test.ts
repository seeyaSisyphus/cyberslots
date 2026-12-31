import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CustomAcpProfileStore, type SafeStoragePort } from './customAcpProfileStore';
import { writeJsonAtomic } from '../util/atomicFile';

vi.mock('../util/atomicFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../util/atomicFile')>();
  return { ...actual, writeJsonAtomic: vi.fn(actual.writeJsonAtomic) };
});

function storage(): SafeStoragePort {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`),
    decryptString: (buf) => buf.toString().slice(4),
  };
}

describe('CustomAcpProfileStore 未提交事务可见性', () => {
  let rootDir: string;
  let exeA: string;
  let exeB: string;

  beforeEach(() => {
    // Windows runner 的 tmpdir 常带 8.3 短名（如 RUNNER~1），而 store 的 realPath 是长名；
    // 建目录时就地归一化，避免断言按短名比较。
    rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'acp-store-transaction-')));
    exeA = join(rootDir, 'a.sh');
    exeB = join(rootDir, 'b.sh');
    writeFileSync(exeA, '#!/bin/sh\nexit 0\n');
    writeFileSync(exeB, '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') {
      chmodSync(exeA, 0o755);
      chmodSync(exeB, 0o755);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('写盘 pending 时同步读取保持旧快照，提交成功后才可见新配置', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: storage() });
    await store.upsert({ id: 'profile', label: 'Profile', command: exeA, args: [], enabled: true });
    const gate = Promise.withResolvers<void>();
    vi.mocked(writeJsonAtomic).mockImplementationOnce(async () => {
      await gate.promise;
    });
    const saving = store.upsert({ id: 'profile', label: 'Profile', command: exeB, args: [], enabled: true });
    await vi.waitFor(() => {
      expect(writeJsonAtomic).toHaveBeenCalled();
    });
    expect(store.getTargetState('profile')).toBe('active');
    expect(store.resolveForSpawn('profile')).toMatchObject({ ok: true, realPath: exeA });
    gate.resolve();
    await saving;
    expect(store.resolveForSpawn('profile')).toMatchObject({ ok: true, realPath: exeB });
  });

  it('删除 pending 时不提前暴露删除态，失败回滚后仍可启动', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: storage() });
    await store.upsert({ id: 'profile', label: 'Profile', command: exeA, args: [], enabled: true });
    const gate = Promise.withResolvers<void>();
    vi.mocked(writeJsonAtomic).mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error('injected write failure');
    });
    const deleting = store.delete('profile');
    await vi.waitFor(() => {
      expect(writeJsonAtomic).toHaveBeenCalled();
    });
    expect(store.getTargetState('profile')).toBe('active');
    gate.resolve();
    await expect(deleting).rejects.toThrow('injected write failure');
    expect(store.resolveForSpawn('profile')).toMatchObject({ ok: true, realPath: exeA });
  });

  it('事务期间首次生成的 fingerprint key 会合并进最终快照', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: storage() });
    await store.upsert({ id: 'profile', label: 'Profile', command: exeA, args: [], enabled: true });
    const gate = Promise.withResolvers<void>();
    vi.mocked(writeJsonAtomic).mockImplementationOnce(async () => {
      await gate.promise;
    });
    const saving = store.upsert({ id: 'profile', label: 'Profile', command: exeB, args: [], enabled: true });
    await vi.waitFor(() => {
      expect(writeJsonAtomic).toHaveBeenCalled();
    });
    expect(store.resolveForSpawn('profile')).toMatchObject({ ok: true, realPath: exeA });
    gate.resolve();
    await saving;
    await vi.waitFor(() => {
      const raw = JSON.parse(readFileSync(join(rootDir, 'custom-acp-profiles.json'), 'utf8')) as { encFingerprintKey?: string };
      expect(raw.encFingerprintKey).toBeTruthy();
    });
  });
});
