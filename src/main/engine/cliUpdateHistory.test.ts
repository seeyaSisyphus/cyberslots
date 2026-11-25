import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { latestTestedVersion } from '@shared/engineCertification';
import {
  computeRollbackTargets,
  ENGINE_CLI_HISTORY_FILENAME,
  readCliUpdateHistory,
  readEngineCliHistoryEntry,
  recordCliAutoRollback,
  recordCliRollbackSuccess,
  recordCliUpgradeSuccess,
} from './cliUpdateHistory';

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'cs-cli-history-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('cliUpdateHistory 持久化与回退目标推导', () => {
  it('升级成功后原子写入 previousVersion / upgradedTo / backupPath', () => {
    recordCliUpgradeSuccess(tempDir, {
      engine: 'claude',
      from: '2.1.331',
      to: '2.1.335',
      backupPath: '/tmp/claude.2.1.331.bak',
      now: '2026-11-25T10:00:00.000Z',
    });
    const entry = readEngineCliHistoryEntry(tempDir, 'claude');
    expect(entry).toEqual({
      previousVersion: '2.1.331',
      upgradedTo: '2.1.335',
      upgradedAt: '2026-11-25T10:00:00.000Z',
      backupPath: '/tmp/claude.2.1.331.bak',
    });
  });

  it('回退成功后记录 rolledBackFrom（防重踩）并清掉已消费的 previousVersion', () => {
    recordCliUpgradeSuccess(tempDir, { engine: 'claude', from: '2.1.331', to: '2.1.335' });
    recordCliRollbackSuccess(tempDir, {
      engine: 'claude',
      from: '2.1.335',
      to: '2.1.331',
      now: '2026-11-25T11:00:00.000Z',
    });
    const entry = readEngineCliHistoryEntry(tempDir, 'claude');
    expect(entry).toEqual({
      rolledBackFrom: '2.1.335',
      rolledBackAt: '2026-11-25T11:00:00.000Z',
    });
  });

  it('装后自动回滚同样写入 rolledBackFrom', () => {
    recordCliAutoRollback(tempDir, {
      engine: 'kimi',
      badVersion: '2.7.9',
      now: '2026-11-25T12:00:00.000Z',
    });
    expect(readEngineCliHistoryEntry(tempDir, 'kimi')?.rolledBackFrom).toBe('2.7.9');
  });

  it('损坏 JSON 静默回退为空账本，不抛错', () => {
    writeFileSync(join(tempDir, ENGINE_CLI_HISTORY_FILENAME), '{broken json', 'utf8');
    expect(readCliUpdateHistory(tempDir)).toEqual({ version: 1, engines: {} });
  });

  it('npm 形态：previous 优先于 tested，去重，且严格低于当前版本', () => {
    const tested = latestTestedVersion('claude')!;
    const targets = computeRollbackTargets({
      engine: 'claude',
      currentVersion: '9.9.9',
      method: 'npm',
      formatNpmCommand: (v) => `npm install -g @anthropic-ai/claude-code@${v}`,
      historyEntry: { previousVersion: '9.9.8' },
    });
    expect(targets.map((t) => ({ version: t.version, source: t.source, method: t.method }))).toEqual([
      { version: '9.9.8', source: 'previous', method: 'npm' },
      { version: tested, source: 'tested', method: 'npm' },
    ]);
    expect(targets[0]!.command).toBe('npm install -g @anthropic-ai/claude-code@9.9.8');

    // previous 与 tested 相同时去重，只保留 previous 这一项
    const dedup = computeRollbackTargets({
      engine: 'claude',
      currentVersion: '9.9.9',
      method: 'npm',
      formatNpmCommand: (v) => `npm install -g @anthropic-ai/claude-code@${v}`,
      historyEntry: { previousVersion: tested },
    });
    expect(dedup).toHaveLength(1);
    expect(dedup[0]!.source).toBe('previous');

    // 当前版本已不高于目标版本时不提供回退项
    const none = computeRollbackTargets({
      engine: 'claude',
      currentVersion: tested,
      method: 'npm',
      formatNpmCommand: (v) => `npm install -g @anthropic-ai/claude-code@${v}`,
      historyEntry: { previousVersion: '9.9.9' },
    });
    expect(none).toEqual([]);
  });

  it('原生形态：仅当本地 .bak 真实存在时才产出 backup 回退目标', () => {
    const binPath = join(tempDir, 'omp.exe');
    const bakPath = `${binPath}.19.1.0.bak`;
    writeFileSync(binPath, 'new-bin');

    const withoutBak = computeRollbackTargets({
      engine: 'omp',
      currentVersion: '19.2.0',
      method: 'self',
      nativeTargetPath: binPath,
      historyEntry: { previousVersion: '19.1.0', backupPath: bakPath },
    });
    expect(withoutBak).toEqual([]);

    writeFileSync(bakPath, 'old-bin');
    const withBak = computeRollbackTargets({
      engine: 'omp',
      currentVersion: '19.2.0',
      method: 'self',
      nativeTargetPath: binPath,
      historyEntry: { previousVersion: '19.1.0', backupPath: bakPath },
    });
    expect(withBak).toHaveLength(1);
    expect(withBak[0]).toMatchObject({
      version: '19.1.0',
      source: 'previous',
      method: 'backup',
      backupPath: bakPath,
    });
  });

  it('安全边界：拒绝跨目录 backupPath、软链目标、脚本目标与非法非 semver 版本串', () => {
    const binDir = join(tempDir, 'bin');
    const otherDir = join(tempDir, 'other');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });

    const binPath = join(binDir, 'omp.exe');
    const outsideBak = join(otherDir, 'omp.exe.19.1.0.bak');
    writeFileSync(binPath, 'bin');
    writeFileSync(outsideBak, 'evil-bin');

    // 跨目录 backupPath 必须被拒
    expect(
      computeRollbackTargets({
        engine: 'omp',
        currentVersion: '19.2.0',
        method: 'self',
        nativeTargetPath: binPath,
        historyEntry: { previousVersion: '19.1.0', backupPath: outsideBak },
      }),
    ).toEqual([]);

    // 软链接目标绝不允许原地替换
    const linkPath = join(binDir, 'omp-link.exe');
    const linkBak = `${linkPath}.19.1.0.bak`;
    symlinkSync(binPath, linkPath);
    writeFileSync(linkBak, 'old');
    expect(
      computeRollbackTargets({
        engine: 'omp',
        currentVersion: '19.2.0',
        method: 'self',
        nativeTargetPath: linkPath,
        historyEntry: { previousVersion: '19.1.0', backupPath: linkBak },
      }),
    ).toEqual([]);

    // 含 shebang 的脚本文件拒绝原生覆盖
    const scriptPath = join(binDir, 'omp-script');
    const scriptBak = `${scriptPath}.19.1.0.bak`;
    writeFileSync(scriptPath, '#!/bin/sh\necho hi\n');
    writeFileSync(scriptBak, 'old');
    expect(
      computeRollbackTargets({
        engine: 'omp',
        currentVersion: '19.2.0',
        method: 'self',
        nativeTargetPath: scriptPath,
        historyEntry: { previousVersion: '19.1.0', backupPath: scriptBak },
      }),
    ).toEqual([]);

    // 4 段非法版本 / 注入串不得借 localeCompare 渗入回退目标
    expect(
      computeRollbackTargets({
        engine: 'claude',
        currentVersion: '2.6.2.1',
        method: 'npm',
        formatNpmCommand: (v) => `npm i -g pkg@${v}`,
        historyEntry: { previousVersion: '2.6.10' },
      }),
    ).toEqual([]);
    expect(
      computeRollbackTargets({
        engine: 'claude',
        currentVersion: '9.9.9',
        method: 'npm',
        formatNpmCommand: (v) => `npm i -g pkg@${v}`,
        historyEntry: { previousVersion: '../evil' },
      }).some((t) => t.version === '../evil'),
    ).toBe(false);
  });

  it('回退到更低的 tested 版本时，清掉已高于新版本的旧 previousVersion 与 backupPath', () => {
    recordCliUpgradeSuccess(tempDir, {
      engine: 'claude',
      from: '2.1.334',
      to: '2.1.335',
      backupPath: '/tmp/a.bak',
    });
    recordCliRollbackSuccess(tempDir, {
      engine: 'claude',
      from: 'v2.1.335',
      to: '2.1.331',
    });
    const entry = readEngineCliHistoryEntry(tempDir, 'claude');
    expect(entry?.previousVersion).toBeUndefined();
    expect(entry?.backupPath).toBeUndefined();
    expect(entry?.rolledBackFrom).toBe('2.1.335');
  });
});
