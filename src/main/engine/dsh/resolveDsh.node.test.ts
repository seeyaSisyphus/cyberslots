/**
 * 源码树形态 Node 版本闸口回归。
 *
 * 事故：0.2.1-rc.2 起 deepseek-harness 根 `engines.node` 从 `^22.19 || >=24`
 * 收窄为 `>=24.9`；旧闸口仍按 22.19 放行 —— Node 22.19 通过闸口，spawn 新源码树
 * 后 boot 直接失败（缺行内类型擦除等运行时 API）。下限取 24.9 两代通吃：旧树声明
 * `^22.19 || >=24` 同样接受 24.9。
 *
 * Electron 回退按真值判定：本机 Electron 44.5.1 内置 Node 24.21（`zstdFrames.ts`
 * 真机实测记录）已过 24.9 下限；旧 Electron 33 的 Node 20.18 必须被拒。裸跑
 * `--version` 报的是 Electron 自身版本（44.5.1 / 旧版 33.x），绝不能当 Node 版本。
 */

import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 闸口只跑 `node --version`；按命令名回造版本号，避免真 spawn。
vi.mock('../spawnProbe', () => ({
  spawnProbe: async (spec: { command: string; env?: NodeJS.ProcessEnv }) => ({
    status: 0,
    stdout: `${probeVersion(spec)}\n`,
    stderr: '',
    timedOut: false,
  }),
}));

/** 函数声明会提升，mock 工厂在模块求值早期调用也安全。 */
function probeVersion(spec: { command: string; env?: NodeJS.ProcessEnv }): string {
  const nodeMode = !!spec.env?.ELECTRON_RUN_AS_NODE;
  if (spec.command === 'electron') return nodeMode ? 'v24.21.0' : 'v44.5.1'; // Node 模式才报内置 Node 真值
  if (spec.command === 'electron-33') return nodeMode ? 'v20.18.0' : 'v33.2.1'; // 旧 Electron 33 的内置 Node
  if (spec.command.includes('dsh')) return 'dsh 0.1.6';
  return spec.command.replace(/^node-/, 'v');
}

import { clearSystemNodeCache } from '../systemNode';
import {
  assertDshNodeRuntime,
  assertDshProtocolVersion,
  dshInstalledStatic,
  dshNativeHandoverAvailable,
  noteDshResolveInput,
  readDshSnapshotAsync,
  resolveDshCliForUpdate,
  resolveDshLaunch,
} from './resolveDsh';

describe('assertDshNodeRuntime · 源码树 Node 下限 = 24.9', () => {
  it('24.9 与更高版本放行', async () => {
    await expect(assertDshNodeRuntime('node-24.9.0')).resolves.toBeUndefined();
    await expect(assertDshNodeRuntime('node-25.1.0')).resolves.toBeUndefined();
  });

  it('★ 22.19（旧树下限）被拒 —— 能过旧闸口但新树 boot 不受支持', async () => {
    await expect(assertDshNodeRuntime('node-22.19.0')).rejects.toThrow(/24\.9/);
  });

  it('24.8 被拒（下限是 24.9 而不是 24）', async () => {
    await expect(assertDshNodeRuntime('node-24.8.0')).rejects.toThrow(/24\.9/);
  });

  it('★ Electron 44 回退按内置 Node 真值放行（Node 24.21，不被 Electron 44.5.1 冒充）', async () => {
    await expect(
      assertDshNodeRuntime('electron', { ...process.env, ELECTRON_RUN_AS_NODE: '1' }),
    ).resolves.toBeUndefined();
  });

  it('★ 旧 Electron 33 回退按内置 Node 20.18 拒绝（不被裸 --version 的 33.x 冒充）', async () => {
    await expect(
      assertDshNodeRuntime('electron-33', { ...process.env, ELECTRON_RUN_AS_NODE: '1' }),
    ).rejects.toThrow(/20\.18/);
  });
});

describe('resolveDshCliForUpdate · 升级锚定的形态判定', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-update-resolve-'));
    dirs.push(dir);
    return dir;
  };

  it.skipIf(process.platform === 'win32')('★ POSIX npm bin 符号链接：realpath 后归 npm（不是 native）', () => {
    const root = temp();
    const binJs = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    mkdirSync(dirname(binJs), { recursive: true });
    writeFileSync(binJs, '#!/usr/bin/env node\n');
    const link = join(root, 'bin', 'dsh');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(binJs, link);
    const resolved = resolveDshCliForUpdate({ cliPath: link });
    expect(resolved.installType).toBe('npm');
    expect(resolved.command).toBe(binJs);
  });

  it('原生可执行：不在 node_modules 布局 → native（不误当 npm 升级）', () => {
    const root = temp();
    const exe = join(root, 'bin', 'dsh');
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, 'binary');
    const resolved = resolveDshCliForUpdate({ cliPath: exe });
    expect(resolved.installType).toBe('native');
  });

  it('★ 源码树：node + bin.ts，installType=native（编排层判「源码检出」不代管）', () => {
    const root = temp();
    const binTs = join(root, 'apps', 'cli', 'src', 'bin.ts');
    mkdirSync(dirname(binTs), { recursive: true });
    writeFileSync(binTs, '// entry\n');
    const resolved = resolveDshCliForUpdate({ sourceDir: root });
    expect(resolved.installType).toBe('native');
    expect(resolved.args).toEqual(['--import', 'tsx/esm', binTs]);
    expect(/node(\.exe)?$/i.test(resolved.command) || resolved.command === process.execPath).toBe(true);
  });

  it('PATH 兜底：裸命令名 + path 形态（交给 shim 反查 npm 全局根）', () => {
    expect(resolveDshCliForUpdate({})).toEqual({
      command: 'dsh',
      args: [],
      installType: 'path',
      shell: true,
    });
  });

  it('PATH 裸命令 cliPath 在 5 处消费者同源（启动/静态安装/原生交接/快照/升级锚定）且缺失显式路径不静默回落', async () => {
    const prevPath = process.env.PATH;
    const prevPathWin = process.env.Path;
    const prevDshNode = process.env.DSH_NODE;
    const prevRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
    const root = temp();
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const fakeNode = join(root, process.platform === 'win32' ? 'node.exe' : 'node');
    if (process.platform === 'win32') {
      // 硬链接优先：复制 ~80MB 的宿主 node.exe 在 coverage lane 上会让 800ms 版本探针超时，
      // 候选被误判坏链而回落到 Program Files 的 node（CI windows-latest 实测）。
      try {
        linkSync(process.execPath, fakeNode);
      } catch {
        copyFileSync(process.execPath, fakeNode);
      }
    } else {
      writeFileSync(fakeNode, "#!/bin/sh\nprintf '%s\\n' '22.14.0'\nexit 0\n", 'utf8');
      chmodSync(fakeNode, 0o755);
    }

    try {
      let bareCmd: string;
      let expectedTarget: string;
      let expectedUpdateInstallType: 'npm' | 'path';
      if (process.platform === 'win32') {
        bareCmd = 'dsh-next';
        expectedTarget = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
        mkdirSync(dirname(expectedTarget), { recursive: true });
        writeFileSync(expectedTarget, '// bin\n');
        const cmdShim = join(binDir, 'dsh-next.cmd');
        writeFileSync(cmdShim, '"%~dp0\\..\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n');
        expectedUpdateInstallType = 'path';
      } else {
        bareCmd = 'dsh-next';
        expectedTarget = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
        mkdirSync(dirname(expectedTarget), { recursive: true });
        writeFileSync(expectedTarget, '#!/usr/bin/env node\n');
        const link = join(binDir, 'dsh-next');
        symlinkSync(expectedTarget, link);
        chmodSync(expectedTarget, 0o755);
        expectedUpdateInstallType = 'npm';
      }

      process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
      process.env.Path = process.env.PATH;
      process.env.DSH_NODE = fakeNode;
      process.env.ELECTRON_RUN_AS_NODE = '1';
      clearSystemNodeCache();

      const launch = resolveDshLaunch({ cliPath: bareCmd }, ['web', '--port', '3080']);
      expect(launch.command).toBe(fakeNode);
      expect(launch.args).toEqual([expectedTarget, 'web', '--port', '3080']);
      expect(launch.requiresNodeCheck).toBe(true);
      expect(launch.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();

      expect(dshInstalledStatic({ cliPath: bareCmd })).toBe(true);
      const snap = await readDshSnapshotAsync({ cliPath: bareCmd });
      expect(snap.installed).toBe(true);
      expect(snap.cliPath).toBe(join(binDir, process.platform === 'win32' ? 'dsh-next.cmd' : 'dsh-next'));
      expect(snap.version).toBe('0.1.6');
      noteDshResolveInput({ cliPath: bareCmd });
      expect(dshNativeHandoverAvailable()).toBe(true);

      const updateSpec = resolveDshCliForUpdate({ cliPath: bareCmd });
      expect(updateSpec.installType).toBe(expectedUpdateInstallType);
      await expect(assertDshProtocolVersion({ cliPath: bareCmd })).resolves.toBeUndefined();

      // 显式缺失路径不得静默回落到 sourceDir
      const src = join(root, 'src-tree');
      mkdirSync(join(src, 'apps', 'cli', 'src'), { recursive: true });
      writeFileSync(join(src, 'apps', 'cli', 'src', 'bin.ts'), '// bin\n');
      const missingCli = join(root, 'no-such', 'dsh');
      expect(resolveDshLaunch({ cliPath: missingCli, sourceDir: src }, ['web']).command).toBe(missingCli);
      expect(dshInstalledStatic({ cliPath: missingCli, sourceDir: src })).toBe(false);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevPathWin === undefined) delete process.env.Path;
      else process.env.Path = prevPathWin;
      if (prevDshNode === undefined) delete process.env.DSH_NODE;
      else process.env.DSH_NODE = prevDshNode;
      if (prevRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = prevRunAsNode;
      clearSystemNodeCache();
    }
  });
});
