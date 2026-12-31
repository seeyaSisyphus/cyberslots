import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pathIdentity from '../util/pathIdentity';

import { CUSTOM_ACP_CHAT_ONLY_CWD } from '@shared/customAcp';
import {
  CUSTOM_ACP_STORE_FILENAME,
  CustomAcpProfileStore,
  rebaseCustomAcpProfilesFile,
  type SafeStoragePort,
} from './customAcpProfileStore';

function createMockSafeStorage(initialAvailable = true): SafeStoragePort & {
  available: boolean;
  encryptCalls: number;
  decryptCalls: number;
} {
  const port = {
    available: initialAvailable,
    encryptCalls: 0,
    decryptCalls: 0,
    isEncryptionAvailable() {
      return port.available;
    },
    encryptString(plainText: string) {
      port.encryptCalls += 1;
      return Buffer.from(`enc:${plainText}`, 'utf8');
    },
    decryptString(encrypted: Buffer) {
      port.decryptCalls += 1;
      const raw = encrypted.toString('utf8');
      if (!raw.startsWith('enc:')) throw new Error('corrupt ciphertext');
      return raw.slice(4);
    },
  };
  return port;
}

function makeDummyExe(dir: string, name: string): string {
  const p = join(dir, name);
  writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(p, 0o755);
  return p;
}

describe('CustomAcpProfileStore', () => {
  let rootDir: string;
  let exeA: string;
  let exeB: string;

  beforeEach(() => {
    // realpath：Windows 的 tmpdir() 可能给 8.3 短名（RUNNER~1），存储侧会实解析，
    // 不先归一化会让「产品输出 vs 测试期望」在同一目录上判成两个字符串。
    rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-acp-store-')));
    exeA = makeDummyExe(rootDir, 'mock-cli-a.sh');
    exeB = makeDummyExe(rootDir, 'mock-cli-b.sh');
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('CRUD + 公开脱敏投影 + POSIX 0600 原子写 + 排序与锚点', async () => {
    const ss = createMockSafeStorage(true);
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ss });

    const snap1 = await store.upsert({
      label: 'QoderCN',
      command: exeA,
      args: ['--acp'],
      envPatch: { set: { MY_TOKEN: 'super-secret-value-12345' } },
      enabled: true,
    });
    expect(snap1.profiles).toHaveLength(1);
    const p1 = snap1.profiles[0]!;
    expect(p1.label).toBe('QoderCN');
    expect(p1.envMeta).toEqual([{ key: 'MY_TOKEN', isSet: true }]);
    expect(JSON.stringify(snap1)).not.toContain('super-secret-value-12345');

    // Public 投影绝不泄露本地路径 / 参数 / envMeta
    const pub = store.getPublicProfiles();
    expect(pub).toHaveLength(1);
    expect('command' in pub[0]!).toBe(false);
    expect('args' in pub[0]!).toBe(false);
    expect('envMeta' in pub[0]!).toBe(false);

    // 落盘文件不得含明文密钥，POSIX 权限严格 0600
    const rawFile = readFileSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME), 'utf8');
    expect(rawFile).not.toContain('super-secret-value-12345');
    if (process.platform !== 'win32') {
      const mode = statSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // 新增第二个配置、排序与锚点
    const snap2 = await store.upsert({ label: 'CodeBuddy', command: exeB, args: ['--acp'], enabled: true });
    expect(snap2.profiles).toHaveLength(2);
    const id2 = snap2.profiles[1]!.id;

    const reordered = await store.reorder([id2, p1.id]);
    expect(reordered.profiles.map((p) => p.id)).toEqual([id2, p1.id]);

    const anchored = await store.setGroupAnchor({ afterBuiltin: 'codex' });
    expect(anchored.groupAnchor).toEqual({ afterBuiltin: 'codex' });

    const afterDelete = await store.delete(p1.id);
    expect(afterDelete.profiles.map((p) => p.id)).toEqual([id2]);
    expect(store.getTargetState(p1.id)).toBe('deleted');
  });

  it('安全校验：拒绝含密钥的参数、高危加载器环境变量与 UNC 路径', async () => {
    const ss = createMockSafeStorage(true);
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ss });

    await expect(
      store.upsert({ label: 'BadArg', command: exeA, args: ['--api-key=sk-1234567890'], enabled: true }),
    ).rejects.toThrow();

    await expect(
      store.upsert({
        label: 'BadEnvLoader',
        command: exeA,
        args: ['--acp'],
        envPatch: { set: { NODE_OPTIONS: '--require /evil.js' } },
        enabled: true,
      }),
    ).rejects.toThrow();

    await expect(
      store.upsert({
        label: 'BadElectronEnv',
        command: exeA,
        args: ['--acp'],
        envPatch: { set: { ELECTRON_RUN_AS_NODE: '1' } },
        enabled: true,
      }),
    ).rejects.toThrow();

    await expect(
      store.upsert({ label: 'BadUnc', command: '\\\\evil-server\\share\\cli.exe', args: ['--acp'], enabled: true }),
    ).rejects.toThrow();
  });

  it('惰性 safeStorage 解密：load() 零解密调用，spawn 时按需解密，不可用时 fail-closed', async () => {
    const ss1 = createMockSafeStorage(true);
    const store1 = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ss1 });
    const snap = await store1.upsert({
      label: 'LazyTest',
      command: exeA,
      args: ['--acp'],
      envPatch: { set: { API_SECRET: 'token-999888777' } },
      enabled: true,
    });
    const profileId = snap.profiles[0]!.id;

    // 新实例 load() 不得触发 safeStorage.decryptString
    const ss2 = createMockSafeStorage(true);
    const store2 = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ss2 });
    store2.load();
    expect(ss2.decryptCalls).toBe(0);
    expect(store2.getAdminSnapshot().profiles).toHaveLength(1);
    expect(ss2.decryptCalls).toBe(0);

    // 仅在 resolveForSpawn() 时惰性解密
    const resolved = store2.resolveForSpawn(profileId);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.decryptedEnv.API_SECRET).toBe('token-999888777');
    }
    expect(ss2.decryptCalls).toBeGreaterThan(0);

    // safeStorage 不可用时 fail-closed（既有加密 env 禁止启动，新增 env 禁止保存）
    const ssUnavailable = createMockSafeStorage(false);
    const store3 = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ssUnavailable });
    store3.load();
    const failResolved = store3.resolveForSpawn(profileId);
    expect(failResolved.ok).toBe(false);
    await expect(
      store3.upsert({
        label: 'NoSS',
        command: exeA,
        args: ['--acp'],
        envPatch: { set: { FOO: 'bar' } },
        enabled: true,
      }),
    ).rejects.toThrow();
  });

  it('损坏或来自更新版本的 JSON 只读保护原文件且拒绝覆写', async () => {
    const filePath = join(rootDir, CUSTOM_ACP_STORE_FILENAME);
    const futurePayload = JSON.stringify({ version: 99, profiles: [{ id: 'future' }] });
    writeFileSync(filePath, futurePayload, 'utf8');

    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    store.load();
    const snap = store.getAdminSnapshot();
    expect(snap.storeCorrupt).toBe(true);

    await expect(store.upsert({ label: 'Blocked', command: exeA, args: [], enabled: true })).rejects.toThrow();
    expect(readFileSync(filePath, 'utf8')).toBe(futurePayload);
  });

  it('信任记录按 (profileId, realPath, cwdKey) 隔离，含纯聊天键且换路径自动失效', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    const snap = await store.upsert({ label: 'TrustOne', command: exeA, args: ['--acp'], enabled: true });
    const id = snap.profiles[0]!.id;
    const wsDir = join(rootDir, 'project-a');

    expect(await store.isTrustedGrantAsync(id, wsDir)).toBe(false);
    expect(await store.isTrustedGrantAsync(id, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);

    await store.addTrustedGrant(id, wsDir);
    expect(await store.isTrustedGrantAsync(id, wsDir)).toBe(true);
    expect(await store.isTrustedGrantAsync(id, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);

    await store.addTrustedGrant(id, CUSTOM_ACP_CHAT_ONLY_CWD);
    expect(await store.isTrustedGrantAsync(id, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(true);

    // 修改可执行文件路径 → 自动吊销旧路径的信任授权
    await store.upsert({ id, label: 'TrustOne', command: exeB, args: ['--acp'], enabled: true });
    expect(await store.isTrustedGrantAsync(id, wsDir)).toBe(false);
    expect(await store.isTrustedGrantAsync(id, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);
  });

  it('数据目录迁移 rebaseCustomAcpProfilesFile：位于旧目录内的配置置 needsRebind 并吊销信任', async () => {
    const oldDataDir = join(rootDir, 'old-data');
    const newDataDir = join(rootDir, 'new-data');
    const externalDir = join(rootDir, 'external-bin');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(oldDataDir, { recursive: true });
    mkdirSync(newDataDir, { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    const insideOldExe = makeDummyExe(oldDataDir, 'inside-cli.sh');
    const outsideExe = makeDummyExe(externalDir, 'outside-cli.sh');

    const store = new CustomAcpProfileStore({ dataDir: () => newDataDir, safeStorage: createMockSafeStorage(true) });
    const s1 = await store.upsert({ label: 'Inside', command: insideOldExe, args: ['--acp'], enabled: true });
    const insideId = s1.profiles[0]!.id;
    const s2 = await store.upsert({ label: 'Outside', command: outsideExe, args: ['--acp'], enabled: true });
    const outsideId = s2.profiles[1]!.id;
    await store.addTrustedGrant(insideId, CUSTOM_ACP_CHAT_ONLY_CWD);
    await store.addTrustedGrant(outsideId, CUSTOM_ACP_CHAT_ONLY_CWD);

    const changed = rebaseCustomAcpProfilesFile(newDataDir, oldDataDir);
    expect(changed).toBe(true);

    const reloaded = new CustomAcpProfileStore({ dataDir: () => newDataDir, safeStorage: createMockSafeStorage(true) });
    reloaded.load();
    expect(reloaded.getTargetState(insideId)).toBe('needs-rebind');
    expect(await reloaded.isTrustedGrantAsync(insideId, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);
    expect(reloaded.getTargetState(outsideId)).toBe('active');
    expect(await reloaded.isTrustedGrantAsync(outsideId, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(true);
  });

  it('自定义 defaultModel / defaultEffort 持久化：undefined 保留、空串清空、不失效信任', async () => {
    const exe = makeDummyExe(rootDir, 'defaults-cli.sh');
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    const s1 = await store.upsert({
      id: 'defaults-acp',
      label: 'Defaults ACP',
      command: exe,
      args: ['--acp'],
      enabled: true,
      defaultModel: '  model-alpha  ',
      defaultEffort: 'high',
    });
    expect(s1.profiles[0]!.defaultModel).toBe('model-alpha');
    expect(s1.profiles[0]!.defaultEffort).toBe('high');
    await store.addTrustedGrant('defaults-acp', CUSTOM_ACP_CHAT_ONLY_CWD);

    // 停用/启用时不传 defaultModel/defaultEffort 必须保留原值且信任不失效
    const s2 = await store.upsert({
      id: 'defaults-acp',
      label: 'Defaults ACP',
      command: exe,
      args: ['--acp'],
      enabled: false,
    });
    expect(s2.profiles[0]!.defaultModel).toBe('model-alpha');
    expect(s2.profiles[0]!.defaultEffort).toBe('high');
    // 停用态运行时拒绝授权判定，但底层信任记录未被清空
    expect(await store.isTrustedGrantAsync('defaults-acp', CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);

    // 重新启用并显式空串清空默认值：原信任记录依然有效
    const s3 = await store.upsert({
      id: 'defaults-acp',
      label: 'Defaults ACP',
      command: exe,
      args: ['--acp'],
      enabled: true,
      defaultModel: '',
      defaultEffort: '   ',
    });
    expect(s3.profiles[0]!.defaultModel).toBeUndefined();
    expect(s3.profiles[0]!.defaultEffort).toBeUndefined();
    expect(await store.isTrustedGrantAsync('defaults-acp', CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(true);
  });

  it('写盘失败回滚内存，后续成功写入不会夹带失败操作；旧探针按 configRevision 丢弃', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    const created = await store.upsert({ id: 'keep-me', label: 'Keep Me', command: exeA, args: [], enabled: true });
    const revision = created.profiles[0]!.configRevision;
    await store.updateProbeResult({ profileId: 'keep-me', mode: 'session', status: 'session-ready', checkedAt: Date.now() }, revision);

    const filePath = join(rootDir, CUSTOM_ACP_STORE_FILENAME);
    rmSync(filePath, { force: true });
    mkdirSync(filePath);
    await expect(store.delete('keep-me')).rejects.toThrow();
    expect(store.getProfile('keep-me')).toBeDefined();

    rmSync(filePath, { recursive: true, force: true });
    await store.upsert({ id: 'second', label: 'Second', command: exeB, args: [], enabled: true });
    const reloaded = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    reloaded.load();
    expect(reloaded.getAdminSnapshot().profiles.map((p) => p.id).sort()).toEqual(['keep-me', 'second']);

    const changed = await store.upsert({ id: 'keep-me', label: 'Keep Me', command: exeB, args: [], enabled: true });
    const nextRevision = changed.profiles[0]!.configRevision;
    expect(nextRevision).toBeGreaterThan(revision);
    await store.updateProbeResult({ profileId: 'keep-me', mode: 'session', status: 'session-ready', checkedAt: Date.now() }, revision);
    expect(store.getAdminSnapshot().profiles.find((p) => p.id === 'keep-me')?.status).toBe('unverified');
    await store.updateProbeResult({ profileId: 'keep-me', mode: 'session', status: 'session-ready', checkedAt: Date.now() }, nextRevision);
    expect(store.getAdminSnapshot().profiles.find((p) => p.id === 'keep-me')?.status).toBe('session-ready');
  });

  it('同 ID 删除重建后，旧 generation 探针不得写入新 Profile', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    const first = await store.upsert({ id: 'same-id', label: 'First', command: exeA, args: [], enabled: true });
    const firstGeneration = first.profiles[0]!.generation!;
    await store.delete('same-id');
    const rebuilt = await store.upsert({ id: 'same-id', label: 'Rebuilt', command: exeB, args: [], enabled: true });
    const nextGeneration = rebuilt.profiles[0]!.generation!;
    expect(nextGeneration).not.toBe(firstGeneration);
    expect(rebuilt.profiles[0]!.configRevision).toBe(1);

    await store.updateProbeResult({ profileId: 'same-id', mode: 'session', status: 'session-ready', checkedAt: Date.now() }, 1, firstGeneration);
    expect(store.getAdminSnapshot().profiles[0]!.status).toBe('unverified');
    await store.updateProbeResult({ profileId: 'same-id', mode: 'session', status: 'session-ready', checkedAt: Date.now() }, 1, nextGeneration);
    expect(store.getAdminSnapshot().profiles[0]!.status).toBe('session-ready');
  });

  it('显式 nodeRuntime 持久化/信任吊销/fail-closed 与随附 Node 自动解析，且永不泄露至 Public 投影', async () => {
    const minimaxDir = join(rootDir, '.minimax-code');
    const cliDir = join(minimaxDir, 'node_modules', '@minimax-ai', 'code', 'dist');
    const runtimeDir =
      process.platform === 'win32'
        ? join(minimaxDir, 'runtime', 'node-v22.19.0-win-x64')
        : join(minimaxDir, 'runtime', 'node-v22.19.0-linux-x64', 'bin');
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    const cliJs = makeDummyExe(cliDir, 'cli.js');
    const bundledNode = makeDummyExe(runtimeDir, process.platform === 'win32' ? 'node.exe' : 'node');
    const customNode = makeDummyExe(rootDir, process.platform === 'win32' ? 'custom-node.exe' : 'custom-node');

    const store = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(true),
      env: { ...process.env, HOME: rootDir, USERPROFILE: rootDir },
    });
    const created = await store.upsert({
      id: 'mcode',
      label: 'MiniMax Code',
      command: cliJs,
      args: ['acp'],
      enabled: true,
    });
    expect(created.profiles[0]!.nodeRuntime).toBeUndefined();

    // 未显式指定时自动命中私有安装根内的随附 Node，绝不回落 Electron
    const autoResolved = store.resolveForSpawn('mcode');
    expect(autoResolved.ok).toBe(true);
    if (autoResolved.ok) {
      expect(autoResolved.runtimeSource).toBe('bundled');
      expect(autoResolved.usesElectronNode).toBe(false);
      expect(autoResolved.spawnSpec.command).toBe(bundledNode);
    }

    await store.addTrustedGrant('mcode', CUSTOM_ACP_CHAT_ONLY_CWD);
    expect(await store.isTrustedGrantAsync('mcode', CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(true);

    // 显式设置 nodeRuntime：切换运行时吊销旧信任、递增 configRevision 并进入信任披露
    const withRuntime = await store.upsert({
      id: 'mcode',
      label: 'MiniMax Code',
      command: cliJs,
      args: ['acp'],
      nodeRuntime: customNode,
      enabled: true,
    });
    expect(withRuntime.profiles[0]!.nodeRuntime).toBe(customNode);
    expect(withRuntime.profiles[0]!.configRevision).toBe(2);
    expect(await store.isTrustedGrantAsync('mcode', CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);
    expect(store.getTrustSummary('mcode', CUSTOM_ACP_CHAT_ONLY_CWD)?.commandDisplay).toContain(customNode);

    const explicitResolved = store.resolveForSpawn('mcode');
    expect(explicitResolved.ok).toBe(true);
    if (explicitResolved.ok) {
      expect(explicitResolved.runtimeSource).toBe('explicit');
      expect(explicitResolved.spawnSpec.command).toBe(customNode);
      expect(autoResolved.ok && explicitResolved.configFingerprint.hash).not.toBe(
        autoResolved.ok ? autoResolved.configFingerprint.hash : '',
      );
    }

    // 停用时不传 nodeRuntime 必须保留原值
    const toggled = await store.upsert({
      id: 'mcode',
      label: 'MiniMax Code',
      command: cliJs,
      args: ['acp'],
      enabled: false,
    });
    expect(toggled.profiles[0]!.nodeRuntime).toBe(customNode);

    // Public 投影绝不暴露 nodeRuntime
    expect('nodeRuntime' in store.getPublicProfiles()[0]!).toBe(false);

    // 显式 nodeRuntime 指向不存在路径时 fail-closed，绝不静默回落 Electron
    await store.upsert({
      id: 'mcode',
      label: 'MiniMax Code',
      command: cliJs,
      args: ['acp'],
      nodeRuntime: join(rootDir, 'missing-node-binary'),
      enabled: true,
    });
    const failed = store.resolveForSpawn('mcode');
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe('spawn-failed');
      expect(failed.message).toContain('Node.js runtime');
    }
  });

  it('持久化探针 exitCode / exitSignal / 脱敏 stderrSummary，跨重启保留且绝不泄露至 Public 投影', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    const created = await store.upsert({
      id: 'mcode-diag',
      label: 'MiniMax Diag',
      command: exeA,
      args: ['acp'],
      enabled: true,
    });
    const rev = created.profiles[0]!.configRevision;
    const gen = created.profiles[0]!.generation;

    await store.updateProbeResult(
      {
        profileId: 'mcode-diag',
        mode: 'handshake',
        status: 'spawn-failed',
        error: 'ACP stdout stream ended (exit code 1)',
        exitCode: 1,
        exitSignal: null,
        stderrSummary: 'NODE_MODULE_VERSION 127 requires NODE_MODULE_VERSION 149\nAuthorization: Bearer sk-secret-99999999999999999999',
        checkedAt: 123456,
      },
      rev,
      gen,
    );

    const reloaded = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    reloaded.load();
    const admin = reloaded.getProfile('mcode-diag')!;
    expect(admin.lastError).toBe('ACP stdout stream ended (exit code 1)');
    expect(admin.lastExitCode).toBe(1);
    expect(admin.lastExitSignal).toBeNull();
    expect(admin.lastStderrSummary).toContain('NODE_MODULE_VERSION 127');
    expect(admin.lastStderrSummary).not.toContain('sk-secret-99999999999999999999');

    const pub = reloaded.getPublicProfiles()[0]!;
    expect('lastError' in pub).toBe(false);
    expect('lastExitCode' in pub).toBe(false);
    expect('lastStderrSummary' in pub).toBe(false);
  });

  it('H7b promptUsageMode 持久化、省略保留原值且不影响 configRevision / configFingerprint', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    await store.upsert({
      id: 'copilot-custom',
      label: 'Copilot Custom',
      command: exeA,
      args: ['--acp'],
      promptUsageMode: 'cumulative',
      enabled: true,
    });
    const before = store.resolveForSpawn('copilot-custom');
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    expect(before.profile.promptUsageMode).toBe('cumulative');

    // 省略 promptUsageMode（如启用开关切换）保留原值，且不增加 configRevision
    await store.upsert({
      id: 'copilot-custom',
      label: 'Copilot Custom',
      command: exeA,
      args: ['--acp'],
      enabled: false,
    });
    expect(store.getProfile('copilot-custom')?.promptUsageMode).toBe('cumulative');
    expect(store.getProfile('copilot-custom')?.configRevision).toBe(before.profile.configRevision);

    // 显式切到 per-turn：持久化生效但不改变 configRevision 与 configFingerprint
    await store.upsert({
      id: 'copilot-custom',
      label: 'Copilot Custom',
      command: exeA,
      args: ['--acp'],
      promptUsageMode: 'per-turn',
      enabled: true,
    });
    const after = store.resolveForSpawn('copilot-custom');
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.profile.promptUsageMode).toBe('per-turn');
    expect(after.profile.configRevision).toBe(before.profile.configRevision);
    expect(after.configFingerprint.hash).toBe(before.configFingerprint.hash);

    const reloaded = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    reloaded.load();
    expect(reloaded.getProfile('copilot-custom')?.promptUsageMode).toBe('per-turn');
  });

  it('macOS 信任目录规范化：异步物理归一、冻结持久化键防软链重指向转移、NFC/NFD 与 <chat-only> 非空洞校验', async (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip('POSIX symlink and darwin path semantics');
    }
    const store = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(true),
      platform: 'darwin',
    });
    await store.upsert({
      id: 'darwin-cli',
      label: 'Darwin CLI',
      command: exeA,
      args: ['--acp'],
      enabled: true,
    });

    const realProj = join(rootDir, 'real-proj');
    const secretProj = join(rootDir, 'secret-proj');
    const linkProj = join(rootDir, 'link-proj');
    mkdirSync(realProj, { recursive: true });
    mkdirSync(secretProj, { recursive: true });
    symlinkSync(realProj, linkProj, 'dir');

    // 1) 通过软链授信时，落盘冻结为物理路径，可通过真路径命中与撤销
    await store.addTrustedGrant('darwin-cli', linkProj);
    expect(await store.isTrustedGrantAsync('darwin-cli', realProj)).toBe(true);
    expect(await store.isTrustedGrantAsync('darwin-cli', linkProj)).toBe(true);
    const saved = JSON.parse(readFileSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME), 'utf8')) as {
      trustedGrants: Array<{ cwdKey: string }>;
    };
    expect(saved.trustedGrants[0]?.cwdKey).toBe(
      realpathSync.native(realProj).replace(/^\/(var|tmp|etc)(?=\/|$)/, '/private/$1').normalize('NFC'),
    );
    // 软链重指向 secretProj 后绝不得转移既有授权
    unlinkSync(linkProj);
    symlinkSync(secretProj, linkProj, 'dir');
    expect(await store.isTrustedGrantAsync('darwin-cli', secretProj)).toBe(false);
    expect(await store.isTrustedGrantAsync('darwin-cli', linkProj)).toBe(false);
    expect(await store.isTrustedGrantAsync('darwin-cli', realProj)).toBe(true);
    await store.removeTrustedGrant('darwin-cli', realProj);
    expect(await store.isTrustedGrantAsync('darwin-cli', realProj)).toBe(false);

    // 2) 旧版持久化记录含任意用户软链 cwdKey 或 realPath 时，重指向绝不得转移授权
    unlinkSync(linkProj);
    symlinkSync(secretProj, linkProj, 'dir');
    const legacyExeLink = join(rootDir, 'legacy-exe-link.sh');
    symlinkSync(exeB, legacyExeLink);
    const raw = JSON.parse(readFileSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME), 'utf8')) as {
      trustedGrants: Array<{ profileId: string; realPath: string; cwdKey: string; grantedAt: number }>;
    };
    raw.trustedGrants = [
      { profileId: 'darwin-cli', realPath: legacyExeLink, cwdKey: realProj, grantedAt: Date.now() },
      { profileId: 'darwin-cli', realPath: exeA, cwdKey: linkProj, grantedAt: Date.now() },
    ];
    writeFileSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME), JSON.stringify(raw), 'utf8');
    const legacyStore = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(true),
      platform: 'darwin',
    });
    legacyStore.load();
    // 持久化 cwdKey 不做动态 realpath：不会把授权转给 secretProj
    expect(await legacyStore.isTrustedGrantAsync('darwin-cli', secretProj)).toBe(false);
    // 持久化 realPath 不做动态 realpath：command 切到 exeB 时既不会放行也不会漏删旧授权
    await legacyStore.upsert({
      id: 'darwin-cli',
      label: 'Darwin CLI',
      command: exeB,
      args: ['--acp'],
      enabled: true,
    });
    expect(await legacyStore.isTrustedGrantAsync('darwin-cli', realProj)).toBe(false);
    const afterPrune = JSON.parse(readFileSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME), 'utf8')) as {
      trustedGrants: Array<{ realPath: string }>;
    };
    expect(afterPrune.trustedGrants.some((g) => g.realPath === legacyExeLink)).toBe(false);

    // 3) 实际落盘目录上的 darwin NFC / NFD 等价（不依赖不存在路径）
    const nfcDir = join(rootDir, 'caf\u00e9-dir');
    const nfdDir = join(rootDir, 'cafe\u0301-dir');
    mkdirSync(nfdDir, { recursive: true });
    await legacyStore.addTrustedGrant('darwin-cli', nfdDir);
    expect(await legacyStore.isTrustedGrantAsync('darwin-cli', nfcDir)).toBe(true);
    await legacyStore.removeTrustedGrant('darwin-cli', nfcDir);
    expect(await legacyStore.isTrustedGrantAsync('darwin-cli', nfdDir)).toBe(false);

    // 4) 纯聊天 sentinel 原样落盘，且不会被当成相对 process.cwd() 的目录
    await legacyStore.addTrustedGrant('darwin-cli', CUSTOM_ACP_CHAT_ONLY_CWD);
    const chatSaved = JSON.parse(readFileSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME), 'utf8')) as {
      trustedGrants: Array<{ cwdKey: string }>;
    };
    expect(chatSaved.trustedGrants.some((g) => g.cwdKey === CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(true);
    expect(await legacyStore.isTrustedGrantAsync('darwin-cli', CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(true);
    expect(await legacyStore.isTrustedGrantAsync('darwin-cli', join(process.cwd(), CUSTOM_ACP_CHAT_ONLY_CWD))).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('Linux 下 NFC 与 NFD 目录/可执行文件保持严格区分', async () => {
    const nfcDir = join(rootDir, 'lin-caf\u00e9');
    const nfdDir = join(rootDir, 'lin-cafe\u0301');
    mkdirSync(nfcDir, { recursive: true });
    mkdirSync(nfdDir, { recursive: true });
    const nfcExe = makeDummyExe(rootDir, 'cli-caf\u00e9.sh');
    const nfdExe = makeDummyExe(rootDir, 'cli-cafe\u0301.sh');

    const store = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(true),
      platform: 'linux',
    });
    await store.upsert({ id: 'u-cli', label: 'Unicode CLI', command: nfcExe, args: ['--acp'], enabled: true });
    await store.addTrustedGrant('u-cli', nfcDir);
    expect(await store.isTrustedGrantAsync('u-cli', nfcDir)).toBe(true);
    expect(await store.isTrustedGrantAsync('u-cli', nfdDir)).toBe(false);
    await store.removeTrustedGrant('u-cli', nfdDir);
    expect(await store.isTrustedGrantAsync('u-cli', nfcDir)).toBe(true);
    // 切换至 NFD 可执行文件时不得沿用 NFC 授权
    await store.upsert({ id: 'u-cli', label: 'Unicode CLI', command: nfdExe, args: ['--acp'], enabled: true });
    expect(await store.isTrustedGrantAsync('u-cli', nfcDir)).toBe(false);
    expect(nfcExe).not.toBe(nfdExe);

    // rebaseCustomAcpProfilesFile 在非 darwin 且未传 caseInsensitive 时保持 NFC/NFD 严格区分，但仍识别符号链接 oldRoot
    const migDir = join(rootDir, 'lin-mig');
    mkdirSync(migDir, { recursive: true });
    const nfdRootExe = makeDummyExe(nfdDir, 'sibling.sh');
    const migStore = new CustomAcpProfileStore({ dataDir: () => migDir, safeStorage: createMockSafeStorage(true) });
    await migStore.upsert({ id: 'sib', label: 'Sibling', command: nfdRootExe, args: [], enabled: true });
    expect(rebaseCustomAcpProfilesFile(migDir, nfcDir, { platform: 'linux' })).toBe(false);

    const nfdLink = join(rootDir, 'lin-nfd-link');
    symlinkSync(nfdDir, nfdLink, 'dir');
    expect(rebaseCustomAcpProfilesFile(migDir, nfdLink, { platform: 'linux' })).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('POSIX ~/ 展开与 rebaseCustomAcpProfilesFile 大小写隔离及 ~/ 迁移', async () => {
    const oldRoot = join(rootDir, 'OldUserData');
    mkdirSync(oldRoot, { recursive: true });
    const nestedExe = makeDummyExe(oldRoot, 'inside-cli.sh');

    const migrateDir = join(rootDir, 'migrate');
    mkdirSync(migrateDir, { recursive: true });
    const migStore = new CustomAcpProfileStore({
      dataDir: () => migrateDir,
      safeStorage: createMockSafeStorage(true),
      env: { ...process.env, HOME: rootDir },
    });
    await migStore.upsert({ id: 'tilde-mig', label: 'Tilde Mig', command: '~/OldUserData/inside-cli.sh', args: [], enabled: true });
    expect(migStore.resolveForSpawn('tilde-mig').ok).toBe(true);
    const workDir = join(rootDir, 'work');
    mkdirSync(workDir, { recursive: true });
    await migStore.addTrustedGrant('tilde-mig', workDir);
    expect(await migStore.isTrustedGrantAsync('tilde-mig', workDir)).toBe(true);

    // 验证 ~/ 形式在迁移时命中 oldRoot 并吊销信任（同时显式断言 physOpts 透传 platform: 'darwin'）
    const physSpy = vi.spyOn(pathIdentity, 'isPathWithinPhysical');
    try {
      expect(rebaseCustomAcpProfilesFile(migrateDir, oldRoot, { platform: 'darwin', env: { ...process.env, HOME: rootDir } })).toBe(true);
      expect(physSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ platform: 'darwin' }),
      );
    } finally {
      physSpy.mockRestore();
    }
    const migReloaded = new CustomAcpProfileStore({
      dataDir: () => migrateDir,
      safeStorage: createMockSafeStorage(true),
      env: { ...process.env, HOME: rootDir },
    });
    migReloaded.load();
    expect(migReloaded.getProfile('tilde-mig')?.needsRebind).toBe(true);
    expect(await migReloaded.isTrustedGrantAsync('tilde-mig', workDir)).toBe(false);
    expect(nestedExe).toContain('OldUserData');

    // 使用未落盘目录校验 caseInsensitive: false vs true（避免 macOS 默认 APFS realpath 折叠已存在目录）
    const missingDir = join(rootDir, 'missing-mig');
    mkdirSync(missingDir, { recursive: true });
    const missingOldRoot = join(rootDir, 'MissingOldUserData');
    const missingStoreFile = join(missingDir, CUSTOM_ACP_STORE_FILENAME);
    writeFileSync(
      missingStoreFile,
      JSON.stringify({
        version: 1,
        groupAnchor: {},
        profiles: [
          {
            id: 'missing-tilde',
            label: 'Missing Tilde',
            command: '~/MissingOldUserData/inside-cli.sh',
            args: [],
            enabled: true,
            order: 0,
            icon: { kind: 'monogram', text: 'MT' },
            colorToken: 'slate',
            generation: 'gen-1',
            configRevision: 1,
          },
        ],
        trustedGrants: [],
      }),
      'utf8',
    );
    expect(rebaseCustomAcpProfilesFile(missingDir, missingOldRoot.toLowerCase(), { caseInsensitive: false, env: { ...process.env, HOME: rootDir } })).toBe(false);
    expect(rebaseCustomAcpProfilesFile(missingDir, missingOldRoot.toLowerCase(), { caseInsensitive: true, env: { ...process.env, HOME: rootDir } })).toBe(true);
  });

  it('Windows 盘符根 / 尾斜杠 / UNC 形态信任键与延迟 darwin 异步归一并发竞态防护', async () => {
    const winStore = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(true),
      platform: 'win32',
    });
    await winStore.upsert({ id: 'win-cli', label: 'Win CLI', command: exeA, args: [], enabled: true });
    await winStore.addTrustedGrant('win-cli', 'C:\\');
    expect(await winStore.isTrustedGrantAsync('win-cli', 'c:/')).toBe(true);
    // 裸 'C:' 是盘符相对路径，不得与驱动器根 'C:\' 混同或互相撤销
    expect(await winStore.isTrustedGrantAsync('win-cli', 'C:')).toBe(false);
    await winStore.removeTrustedGrant('win-cli', 'C:');
    expect(await winStore.isTrustedGrantAsync('win-cli', 'C:\\')).toBe(true);
    await winStore.removeTrustedGrant('win-cli', 'C:/');
    expect(await winStore.isTrustedGrantAsync('win-cli', 'C:\\')).toBe(false);
    await winStore.addTrustedGrant('win-cli', 'C:\\Repo\\');
    expect(await winStore.isTrustedGrantAsync('win-cli', 'c:/repo')).toBe(true);
    expect(await winStore.isTrustedGrantAsync('win-cli', '\\\\server\\share\\repo')).toBe(false);
    await winStore.removeTrustedGrant('win-cli', 'C:/REPO/');
    expect(await winStore.isTrustedGrantAsync('win-cli', 'C:\\Repo')).toBe(false);

    // 并发 add -> remove -> add 按互斥顺序落定且仅保留 1 条记录
    const targetDir = join(rootDir, 'race-dir');
    mkdirSync(targetDir, { recursive: true });
    await Promise.all([
      winStore.addTrustedGrant('win-cli', targetDir),
      winStore.removeTrustedGrant('win-cli', targetDir),
      winStore.addTrustedGrant('win-cli', targetDir),
    ]);
    const savedWin = JSON.parse(readFileSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME), 'utf8')) as {
      trustedGrants: Array<{ profileId: string; cwdKey: string }>;
    };
    expect(savedWin.trustedGrants.filter((g) => g.profileId === 'win-cli')).toHaveLength(1);

    // 延迟 darwin 异步 cwd 归一：确认待决 add 绑定 exeA（不误授给并发切到的 exeB），且待决 isTrustedGrantAsync 在切换后返回 false
    let releaseAdd!: () => void;
    let releaseCheck!: () => void;
    let markAddEntered!: () => void;
    let markCheckEntered!: () => void;
    const addEntered = new Promise<void>((resolve) => {
      markAddEntered = resolve;
    });
    const checkEntered = new Promise<void>((resolve) => {
      markCheckEntered = resolve;
    });
    let callIdx = 0;
    const realFn = pathIdentity.physicalPathKeyDarwinAsync;
    const spy = vi.spyOn(pathIdentity, 'physicalPathKeyDarwinAsync').mockImplementation(async (p: string) => {
      callIdx += 1;
      if (callIdx === 1) {
        markAddEntered();
        await new Promise<void>((resolve) => {
          releaseAdd = resolve;
        });
      } else if (callIdx === 4) {
        markCheckEntered();
        await new Promise<void>((resolve) => {
          releaseCheck = resolve;
        });
      }
      return realFn(p);
    });
    try {
      const macDir = join(rootDir, 'race-mac-data');
      mkdirSync(macDir, { recursive: true });
      const macStore = new CustomAcpProfileStore({
        dataDir: () => macDir,
        safeStorage: createMockSafeStorage(true),
        platform: 'darwin',
      });
      await macStore.upsert({ id: 'mac-race', label: 'Mac Race', command: exeA, args: [], enabled: true });

      const pendingAdd = macStore.addTrustedGrant('mac-race', targetDir);
      await addEntered;
      const pendingSwitch = macStore.upsert({ id: 'mac-race', label: 'Mac Race', command: exeB, args: [], enabled: true });
      releaseAdd();
      await Promise.all([pendingAdd, pendingSwitch]);
      // callIdx=2: add 绑定了 exeA，随后的 upsert 切到 exeB 已吊销旧授权
      expect(await macStore.isTrustedGrantAsync('mac-race', targetDir)).toBe(false);

      // callIdx=3: 再次授信 exeB；callIdx=4: isTrustedGrantAsync 挂起期间停用 profile → 恢复后必须返回 false
      await macStore.addTrustedGrant('mac-race', targetDir);
      const pendingCheck = macStore.isTrustedGrantAsync('mac-race', targetDir);
      await checkEntered;
      await macStore.upsert({ id: 'mac-race', label: 'Mac Race', command: exeB, args: [], enabled: false });
      releaseCheck();
      expect(await pendingCheck).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
