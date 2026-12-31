import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  findBundledNodeRuntimeAsync,
  findBundledNodeRuntimeSync,
  findSystemNodeOnPathSync,
  resolveExplicitNodeRuntime,
} from './customAcpRuntime';

function makeBin(filePath: string, body = '#!/bin/sh\nexit 0\n'): string {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, body, 'utf8');
  if (process.platform !== 'win32') chmodSync(filePath, 0o755);
  return filePath;
}

describe('customAcpRuntime 随附 / 显式 / 系统 Node.js 运行时解析', () => {
  let rootDir: string;

  beforeEach(() => {
    // realpath：Windows 的 tmpdir() 可能给 8.3 短名（RUNNER~1），运行时解析侧会实解析，
    // 不先归一化会让「产品输出 vs 测试期望」在同一目录上判成两个字符串。
    rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-acp-runtime-')));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('发现 MiniMax 风格私有安装根内的版本化随附 Node（含 mcode.cmd 回退 PATH 与直指 cli.js 两种入口）', async () => {
    const minimaxRoot = join(rootDir, '.minimax-code');
    const cliJs = makeBin(join(minimaxRoot, 'node_modules', '@minimax-ai', 'code', 'dist', 'cli.js'), '// cli\n');
    const bundledNode = makeBin(
      process.platform === 'win32'
        ? join(minimaxRoot, 'runtime', 'node-v22.19.0-win-x64', 'node.exe')
        : join(minimaxRoot, 'runtime', 'node-v22.19.0-linux-x64', 'bin', 'node'),
    );
    const shim = join(minimaxRoot, 'mcode.cmd');
    writeFileSync(
      shim,
      '@ECHO off\r\nSET dp0=%~dp0\r\nnode "%dp0%\\node_modules\\@minimax-ai\\code\\dist\\cli.js" %*\r\n',
      'utf8',
    );

    const syncFromShim = findBundledNodeRuntimeSync({
      entryPath: cliJs,
      shimPath: shim,
      homeDir: rootDir,
      execPath: '/fake/electron',
    });
    const asyncFromShim = await findBundledNodeRuntimeAsync({
      entryPath: cliJs,
      shimPath: shim,
      homeDir: rootDir,
      execPath: '/fake/electron',
    });
    const syncDirectJs = findBundledNodeRuntimeSync({
      entryPath: cliJs,
      homeDir: rootDir,
      execPath: '/fake/electron',
    });

    expect(syncFromShim).toBe(bundledNode);
    expect(asyncFromShim).toBe(bundledNode);
    expect(syncDirectJs).toBe(bundledNode);
  });

  it('优先使用 shim 显式锚定的随附解释器（%dp0%\\node.exe）', async () => {
    const dir = join(rootDir, 'tool-home');
    const cliJs = makeBin(join(dir, 'node_modules', 'demo', 'cli.js'), '// cli\n');
    makeBin(join(dir, 'custom-rt', 'node.exe'));
    const shim = join(dir, 'demo.cmd');
    writeFileSync(
      shim,
      [
        '@ECHO off',
        'SET dp0=%~dp0',
        'IF EXIST "%dp0%\\custom-rt\\node.exe" (',
        '  SET "_prog=%dp0%\\custom-rt\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        ')',
        '"%_prog%" "%dp0%\\node_modules\\demo\\cli.js" %*',
      ].join('\r\n'),
      'utf8',
    );

    const foundSync = findBundledNodeRuntimeSync({
      entryPath: cliJs,
      shimPath: shim,
      platform: 'win32',
      homeDir: rootDir,
      execPath: 'C:\\Electron\\CyberSlots.exe',
    });
    const foundAsync = await findBundledNodeRuntimeAsync({
      entryPath: cliJs,
      shimPath: shim,
      platform: 'win32',
      homeDir: rootDir,
      execPath: 'C:\\Electron\\CyberSlots.exe',
    });
    expect(foundSync?.toLowerCase()).toContain('custom-rt');
    expect(foundAsync?.toLowerCase()).toContain('custom-rt');
  });

  it('私有安装根随附 Node 优先于通用目录同级 node，且不扫描通用全局 npm 子目录', () => {
    const privateRoot = join(rootDir, '.minimax-code');
    const sharedBin = join(rootDir, '.local', 'bin');
    const cliJs = makeBin(join(privateRoot, 'node_modules', '@minimax-ai', 'code', 'cli.js'), '// cli\n');
    const privateNode = makeBin(
      process.platform === 'win32' ? join(privateRoot, 'node', 'node.exe') : join(privateRoot, 'node', 'bin', 'node'),
    );
    makeBin(join(sharedBin, process.platform === 'win32' ? 'node.exe' : 'node'));
    const shimInShared = makeBin(join(sharedBin, 'mcode'));

    const hit = findBundledNodeRuntimeSync({
      entryPath: cliJs,
      shimPath: shimInShared,
      homeDir: rootDir,
      execPath: '/fake/electron',
    });
    expect(hit).toBe(privateNode);

    // 通用全局目录（.npm-global）不得误扫其子目录作为随附运行时
    const globalNpm = join(rootDir, '.npm-global');
    const globalCli = makeBin(join(globalNpm, 'node_modules', 'pkg', 'cli.js'), '// cli\n');
    makeBin(
      process.platform === 'win32'
        ? join(globalNpm, 'runtime', 'node.exe')
        : join(globalNpm, 'runtime', 'bin', 'node'),
    );
    const none = findBundledNodeRuntimeSync({
      entryPath: globalCli,
      homeDir: rootDir,
      execPath: '/fake/electron',
    });
    expect(none).toBeUndefined();
  });

  it('resolveExplicitNodeRuntime 强校验路径、拒绝 UNC / shim 脚本并按 fail-closed 报错', () => {
    const okNode = makeBin(join(rootDir, 'my-node', process.platform === 'win32' ? 'node.exe' : 'node'));
    const ok = resolveExplicitNodeRuntime(okNode);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.path).toBe(okNode);

    const missing = resolveExplicitNodeRuntime(join(rootDir, 'does-not-exist-node'));
    expect(missing.ok).toBe(false);

    const unc = resolveExplicitNodeRuntime('\\\\evil-host\\share\\node.exe');
    expect(unc.ok).toBe(false);

    const cmdShim = makeBin(join(rootDir, 'node.cmd'), '@echo off\r\n');
    const shimRes = resolveExplicitNodeRuntime(cmdShim);
    expect(shimRes.ok).toBe(false);
  });

  it('findSystemNodeOnPathSync 命中 PATH 原生 node 且排除 execPath 与脚本 shim', () => {
    const binA = join(rootDir, 'binA');
    const binB = join(rootDir, 'binB');
    const electronSelf = makeBin(join(binA, process.platform === 'win32' ? 'node.exe' : 'node'));
    const realSystemNode = makeBin(join(binB, process.platform === 'win32' ? 'node.exe' : 'node'));
    const sep = process.platform === 'win32' ? ';' : ':';

    const hit = findSystemNodeOnPathSync({
      env: { PATH: `${binA}${sep}${binB}`, PATHEXT: '.EXE;.CMD' },
      execPath: electronSelf,
    });
    expect(hit).toBe(realSystemNode);
  });

  it('extractNpmPackageInfoFromPath 与 inspectNpmPackageNameAsync 忽略 .bin/.pnpm 并优先读取包根 package.json', async () => {
    const { extractNpmPackageInfoFromPath, inspectNpmPackageNameAsync } = await import('./customAcpRuntime');
    const dotBinDir = join(rootDir, 'node_modules', '.bin');
    const dotBinShim = join(dotBinDir, 'foo-acp.cmd');
    mkdirSync(dotBinDir, { recursive: true });
    writeFileSync(
      dotBinShim,
      '@ECHO off\r\nREM node_modules\\fake-comment-pkg\\cli.js\r\nnode "%~dp0\\..\\node_modules\\.pnpm\\@scope+real-pkg@1.2.3\\node_modules\\@scope\\real-pkg\\bin\\foo-acp" %*\r\n',
      'utf8',
    );
    expect(extractNpmPackageInfoFromPath(dotBinShim)).toBeUndefined();
    expect(await inspectNpmPackageNameAsync(dotBinShim, undefined, { platform: 'win32' })).toBe('@scope/real-pkg');

    const pkgRoot = join(rootDir, 'node_modules', '@scope', 'real-pkg');
    const distDir = join(pkgRoot, 'dist');
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@scope/real-pkg' }), 'utf8');
    writeFileSync(join(distDir, 'package.json'), JSON.stringify({ name: 'dist-sub-marker', type: 'module' }), 'utf8');
    const entry = join(distDir, 'cli.js');
    writeFileSync(entry, '// cli\n', 'utf8');
    expect(extractNpmPackageInfoFromPath(entry)?.root).toBe(pkgRoot);
    expect(await inspectNpmPackageNameAsync(entry, entry, { platform: process.platform })).toBe('@scope/real-pkg');
  });
});
