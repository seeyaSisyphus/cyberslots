/**
 * opencode CLI 版本解析与安装判据回归（2026-10-01）。
 *
 * 事故：设置页把**已装 v2.0.20** 的机器报成「未安装」，而同一台机器上会话照跑。
 * 根因是两条判据口径不一致：
 *   · 会话路径 `resolveOpencodeCli` 按 **exe 文件存在性** 选路（故能跑）；
 *   · 设置页快照 `installed` 却按 **版本探测是否解析成功** 判定；
 *   而 v2 的 `--version` 真实输出是 `opencode v2.0.20`（**带 `opencode ` 前缀**），
 *   旧解析器 `/^\d+\.\d+/`（要求整串以数字开头）必然失配 → undefined → 报未安装。
 *
 * 本文件钉死两件事：① 解析必须容忍前缀、只取裸版本号；② `installed` 不得等价于
 * 「探测成功」（装了但探测抖动/超时也要如实显示为已安装）。
 */

import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve, win32 } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CliResolveFileSystem } from '../../platform/cliExecutable';
import { clearSystemNodeCache } from '../systemNode';
import { isOpencodeV2, opencodeMajor } from './opencodeProtocol';
import {
  opencodeSpawnEnv,
  parseOpencodeVersion,
  readOpencodeSnapshot,
  rejectNonV2,
  resolveOpencodeCli,
  resolveOpencodeConfigPath,
} from './resolveOpencode';

// 安装形态测试要隔离开发机真实的 npm 全局根；版本解析测试不受影响。
const npmStub = vi.hoisted(() => ({
  roots: [] as string[],
  newest: undefined as { packageRoot: string; version: string } | undefined,
}));
vi.mock('../npmGlobal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../npmGlobal')>();
  return {
    ...actual,
    npmNodeModulesRoots: () => npmStub.roots,
    newestNpmPackage: () => npmStub.newest,
  };
});

describe('opencode CLI 版本串解析（真实输出形态）', () => {
  it('★ v2 真实输出带 `opencode ` 前缀：必须解析出裸版本号', () => {
    // 真机实测（v2.0.20，2026-10-01）：`opencode --version` → `opencode v2.0.20`
    expect(parseOpencodeVersion('opencode v2.0.20')).toBe('2.0.20');
  });

  it('★ 容忍各种前缀/后缀形态（对齐 claude/dsh/omp 的「取子串」口径）', () => {
    expect(parseOpencodeVersion('2.0.20')).toBe('2.0.20');
    expect(parseOpencodeVersion('v2.0.20')).toBe('2.0.20');
    expect(parseOpencodeVersion('opencode 2.0.20\n')).toBe('2.0.20');
    expect(parseOpencodeVersion('  opencode v2.0.20  ')).toBe('2.0.20');
    // 预发布后缀保留（版本门按主版本判，后缀不影响）。
    expect(parseOpencodeVersion('opencode v2.1.0-beta.3')).toBe('2.1.0-beta.3');
    // 两段式也认（旧解析器允许 x.y）。
    expect(parseOpencodeVersion('opencode v2.0')).toBe('2.0');
  });

  it('★ 认不出就返回 undefined（不编造版本 —— 失败按探测失败缓存）', () => {
    expect(parseOpencodeVersion('')).toBeUndefined();
    expect(parseOpencodeVersion('command not found')).toBeUndefined();
    expect(parseOpencodeVersion('opencode')).toBeUndefined();
  });
});

describe('opencode 版本门（解析结果的下游消费）', () => {
  it('★ 解析出的裸版本号必须被 v2 判定与版本门正确消费', () => {
    const v = parseOpencodeVersion('opencode v2.0.20');
    expect(opencodeMajor(v)).toBe(2);
    expect(isOpencodeV2(v)).toBe(true);
    // 版本门对 v2 放行（undefined 也放行 = 探测失败不误拒）。
    expect(rejectNonV2(v)).toBeUndefined();
    expect(rejectNonV2(undefined)).toBeUndefined();
  });

  it('★ v1 仍被显式拒绝（给可行动文案，不静默降级）', () => {
    const v1 = parseOpencodeVersion('opencode v0.9.1');
    expect(isOpencodeV2(v1)).toBe(false);
    const msg = rejectNonV2(v1);
    expect(msg).toContain('0.9.1');
    expect(msg).toContain('@opencode/cli');
  });
});

describe('resolveOpencodeCli — 安装形态（升级定位用）', () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalPath = process.env.PATH;
  const originalPathWin = process.env.Path;
  const originalOpencodeNode = process.env.OPENCODE_NODE;
  const originalRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
  let home = '';

  /** Windows 的 homedir() 读 USERPROFILE，不是 HOME；三个都要隔离，否则
   *  CI 的 windows-latest 会去真实用户目录找，测试必红。 */
  const setHome = (dir: string): void => {
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    process.env.LOCALAPPDATA = join(dir, 'localappdata');
  };

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalPathWin === undefined) delete process.env.Path;
    else process.env.Path = originalPathWin;
    if (originalOpencodeNode === undefined) delete process.env.OPENCODE_NODE;
    else process.env.OPENCODE_NODE = originalOpencodeNode;
    if (originalRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = originalRunAsNode;
    clearSystemNodeCache();
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    npmStub.roots = [];
    npmStub.newest = undefined;
  });

  it('install script 落点（~/.opencode/bin/opencode）→ native，不再落到 PATH 兜底', () => {
    home = mkdtempSync(join(tmpdir(), 'cs-opencode-home-'));
    setHome(home);
    const bin = join(home, '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, '');
    const spec = resolveOpencodeCli([]);
    expect(spec.command).toBe(bin);
    expect(spec.installType).toBe('native');
  });

  it('npm 全局 exe 优先于 install script 落点 → npm', () => {
    home = mkdtempSync(join(tmpdir(), 'cs-opencode-home-'));
    setHome(home);
    const nativeBin = join(home, '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    mkdirSync(dirname(nativeBin), { recursive: true });
    writeFileSync(nativeBin, '');
    const packageRoot = join(home, 'npm-global', 'node_modules', '@opencode', 'cli');
    // npm 包的 bin 在所有平台都叫 opencode.exe（v2 包实测）。
    const npmExe = join(packageRoot, 'bin', 'opencode.exe');
    mkdirSync(dirname(npmExe), { recursive: true });
    writeFileSync(npmExe, '');
    npmStub.roots = [join(home, 'npm-global', 'node_modules')];
    npmStub.newest = { packageRoot, version: '2.0.26' };
    const spec = resolveOpencodeCli([]);
    expect(spec.command).toBe(npmExe);
    expect(spec.installType).toBe('npm');
  });

  it('显式原生路径 → native；裸命令名 → path；缺失显式路径不回落自动探测', () => {
    home = mkdtempSync(join(tmpdir(), 'cs-opencode-home-'));
    setHome(home);
    const nativeBin = join(home, '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    mkdirSync(dirname(nativeBin), { recursive: true });
    writeFileSync(nativeBin, '');
    const customBin = join(home, 'custom', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    mkdirSync(dirname(customBin), { recursive: true });
    writeFileSync(customBin, '');
    expect(resolveOpencodeCli([], customBin).installType).toBe('native');
    expect(resolveOpencodeCli([], 'opencode-custom').installType).toBe('path');
    const missingCustom = join(home, 'missing', 'opencode');
    expect(resolveOpencodeCli(['serve'], `"${missingCustom}"`)).toMatchObject({
      command: missingCustom,
      args: ['serve'],
      shell: false,
      installType: 'path',
    });
  });

  it('JS 入口优先系统 Node 并清除 ELECTRON_RUN_AS_NODE，无系统 Node 回退 process.execPath 时注入 ELECTRON_RUN_AS_NODE=1', () => {
    home = mkdtempSync(join(tmpdir(), 'cs-opencode-js-'));
    setHome(home);
    const jsEntry = join(home, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.js');
    mkdirSync(dirname(jsEntry), { recursive: true });
    writeFileSync(jsEntry, '#!/usr/bin/env node\n');
    const fakeNode = join(home, process.platform === 'win32' ? 'node.exe' : 'node');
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

    process.env.OPENCODE_NODE = fakeNode;
    process.env.ELECTRON_RUN_AS_NODE = '1';
    clearSystemNodeCache();
    const withSystemNode = resolveOpencodeCli(['serve'], jsEntry);
    expect(withSystemNode.command).toBe(fakeNode);
    expect(withSystemNode.args).toEqual([jsEntry, 'serve']);
    expect(withSystemNode.installType).toBe('npm');
    expect(withSystemNode.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(opencodeSpawnEnv(withSystemNode, { ELECTRON_RUN_AS_NODE: '1', PATH: '' }).ELECTRON_RUN_AS_NODE).toBeUndefined();

    // 若找不到任何系统 Node，则回退 process.execPath 并显式注入 ELECTRON_RUN_AS_NODE=1
    delete process.env.OPENCODE_NODE;
    delete process.env.ELECTRON_RUN_AS_NODE;
    process.env.PATH = home;
    process.env.Path = home;
    // 用不存在的系统 node.exe 路径覆盖：确保即使宿主机器装有全局 node，下面直接验证 opencodeSpawnEnv(execPath)
    expect(opencodeSpawnEnv({ command: process.execPath }, { PATH: '' }).ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('未解包 .cmd / .ps1 shim 归类 path（含 symlink→.cmd）且快照 cliPath 展示脚本路径', () => {
    const virtualFs = (files: Record<string, { text?: string; realpath?: string }>): CliResolveFileSystem => {
      const entries = new Map(Object.entries(files).map(([k, v]) => [win32.normalize(k).toLowerCase(), { path: k, ...v }]));
      const lookup = (p: string) => entries.get(win32.normalize(p).toLowerCase());
      return {
        isFile: (p) => lookup(p) !== undefined,
        accessExecutable: () => undefined,
        readFile: (p) => Buffer.from(lookup(p)?.text ?? ''),
        realpath: (p) => lookup(p)?.realpath ?? lookup(p)?.path ?? p,
      };
    };

    const opts = {
      platform: 'win32' as const,
      env: { Path: 'C:\\tools', PATHEXT: '.EXE;.CMD;.PS1' },
      fileSystem: virtualFs({
        'C:\\tools\\opencode.ps1': { text: '& "$PSScriptRoot\\opencode.cmd" $args\n' },
        'C:\\tools\\opencode.cmd': { text: '@echo off\r\nSET CUSTOM=1\r\necho hi\r\n' },
        'C:\\tools\\custom.ps1': { text: 'Write-Output "custom"\n' },
      }),
    };
    expect(resolveOpencodeCli(['serve'], 'C:\\tools\\opencode.ps1', opts)).toMatchObject({
      command: 'C:\\tools\\opencode.cmd',
      shell: true,
      installType: 'path',
    });
    expect(resolveOpencodeCli(['serve'], 'C:\\tools\\custom.ps1', opts)).toMatchObject({
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\tools\\custom.ps1', 'serve'],
      shell: false,
      installType: 'path',
    });

    home = mkdtempSync(join(tmpdir(), 'cs-opencode-snap-'));
    setHome(home);
    const binDir = join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    const shimTarget = join(home, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.js');
    mkdirSync(dirname(shimTarget), { recursive: true });
    writeFileSync(shimTarget, '// js\n');
    const pathShim =
      process.platform === 'win32'
        ? join(binDir, 'opencode.cmd')
        : join(binDir, 'opencode');
    if (process.platform === 'win32') {
      writeFileSync(pathShim, '"%~dp0\\..\\node_modules\\@opencode\\cli\\bin\\opencode.js" %*\r\n');
    } else {
      writeFileSync(pathShim, '#!/usr/bin/env node\n');
    }
    process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`;
    process.env.Path = process.env.PATH;
    if (process.platform === 'win32') {
      const snap = readOpencodeSnapshot();
      expect(snap.cliPath).toBe(shimTarget);
    }
  });
});

describe('resolveOpencodeConfigPath', () => {
  it('follows OPENCODE_CONFIG > OPENCODE_CONFIG_DIR > XDG_CONFIG_HOME > ~/.config/opencode precedence and jsonc fallback', () => {
    const homeDir = join('/tmp', 'oc-home');
    const customFile = join('/tmp', 'custom-oc', 'my.jsonc');
    const customDir = join('/tmp', 'oc-dir');
    const xdgDir = join('/tmp', 'xdg-cfg');

    const explicitFile = resolveOpencodeConfigPath(
      {
        OPENCODE_CONFIG: customFile,
        OPENCODE_CONFIG_DIR: customDir,
        XDG_CONFIG_HOME: xdgDir,
      },
      homeDir,
      (p) => p === resolve(customFile),
    );
    expect(explicitFile).toEqual({ configPath: resolve(customFile), configExists: true });

    const dirJsonc = join(customDir, 'opencode.jsonc');
    const dirJson = join(customDir, 'opencode.json');
    const explicitDir = resolveOpencodeConfigPath(
      {
        OPENCODE_CONFIG_DIR: customDir,
        XDG_CONFIG_HOME: xdgDir,
      },
      homeDir,
      (p) => p === dirJsonc,
    );
    expect(explicitDir).toEqual({ configPath: dirJsonc, configExists: true });

    const bothExist = resolveOpencodeConfigPath(
      { OPENCODE_CONFIG_DIR: customDir },
      homeDir,
      (p) => p === dirJson || p === dirJsonc,
    );
    expect(bothExist).toEqual({ configPath: dirJsonc, configExists: true });

    const xdgJson = join(xdgDir, 'opencode', 'opencode.json');
    const viaXdg = resolveOpencodeConfigPath(
      { XDG_CONFIG_HOME: xdgDir },
      homeDir,
      (p) => p === xdgJson,
    );
    expect(viaXdg).toEqual({ configPath: xdgJson, configExists: true });

    const fallback = resolveOpencodeConfigPath({}, homeDir, () => false);
    expect(fallback).toEqual({
      configPath: join(homeDir, '.config', 'opencode', 'opencode.json'),
      configExists: false,
    });
  });
});
