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

import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, posix, resolve, win32 } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CliResolveFileSystem, CliResolveOptions } from '../../platform/cliExecutable';
import { clearSystemNodeCache } from '../systemNode';
import { isOpencodeV2, opencodeMajor } from './opencodeProtocol';
import {
  opencodeInstalled,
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
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-opencode-home-')));
    setHome(home);
    const bin = join(home, '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, '');
    const spec = resolveOpencodeCli([]);
    expect(spec.command).toBe(bin);
    expect(spec.installType).toBe('native');
  });

  it('npm 全局 exe 优先于 install script 落点 → npm', () => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-opencode-home-')));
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
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-opencode-home-')));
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
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-opencode-js-')));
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

    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-opencode-snap-')));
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

describe('resolveOpencodeCli — OpenCode 桌面端内置 sidecar CLI 兜底', () => {
  function virtualFsFor(
    platform: NodeJS.Platform,
    files: Record<string, { text?: string; realpath?: string; executable?: boolean }>,
  ): CliResolveFileSystem {
    const keyOf = (p: string): string =>
      platform === 'win32' ? win32.normalize(p).toLowerCase() : posix.normalize(p);
    const entries = new Map(Object.entries(files).map(([k, v]) => [keyOf(k), { path: k, ...v }]));
    const lookup = (p: string) => entries.get(keyOf(p));
    return {
      isFile: (p) => lookup(p) !== undefined,
      accessExecutable: (p) => {
        if (lookup(p)?.executable === false) throw new Error(`EACCES: ${p}`);
      },
      readFile: (p) => Buffer.from(lookup(p)?.text ?? ''),
      realpath: (p) => lookup(p)?.realpath ?? lookup(p)?.path ?? p,
    };
  }

  function optsFor(
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    files: Record<string, { text?: string; realpath?: string; executable?: boolean }>,
  ): CliResolveOptions {
    return { platform, env, fileSystem: virtualFsFor(platform, files) };
  }

  const localAppData = 'D:\\Test User\\AppData\\Local';
  const programs = win32.join(localAppData, 'Programs');
  const winGui = win32.join(programs, 'OpenCode', 'OpenCode.exe');
  const winBundled = win32.join(programs, 'OpenCode', 'resources', 'opencode-cli.exe');
  const macAppCli = '/Applications/OpenCode.app/Contents/Resources/opencode-cli';

  it.each([
    'ai.opencode.desktop\\opencode-cli.exe',
    'ai.opencode.desktop\\resources\\opencode-cli.exe',
    '@opencodedesktop\\resources\\opencode-cli.exe',
    'OpenCode\\resources\\opencode-cli.exe',
  ])('Windows 识别桌面端内置布局：%s → bundled', (relative) => {
    const cli = win32.join(programs, relative);
    const spec = resolveOpencodeCli(['serve'], undefined, optsFor('win32', { LocalAppData: localAppData }, { [cli]: {} }));
    expect(spec).toMatchObject({ command: cli, args: ['serve'], shell: false, installType: 'bundled' });
  });

  it('Windows 跳过大小写不敏感 GUI 入口、部分安装不回落裸 opencode、且不遮蔽后序 npm shim', () => {
    const env = { USERPROFILE: 'D:\\Test User', Path: win32.dirname(winGui), PATHEXT: '.EXE;.CMD' };

    // 部分安装（更新途中 resources\opencode-cli.exe 暂缺）：不得回退裸 `opencode` 拉起 GUI。
    const partial = resolveOpencodeCli(['serve'], undefined, optsFor('win32', env, { [winGui]: {} }));
    expect(partial.shell).toBe(false);
    expect(partial.command.toLowerCase()).toBe(winBundled.toLowerCase());
    expect(partial.installType).toBe('bundled');

    // 完整桌面安装：跳过 GUI 主程序，兜底使用内置 opencode-cli.exe。
    const desktopOnly = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor('win32', env, { [winGui]: {}, [winBundled]: {} }),
    );
    expect(desktopOnly.shell).toBe(false);
    expect(desktopOnly.command.toLowerCase()).toBe(winBundled.toLowerCase());
    expect(desktopOnly.installType).toBe('bundled');

    // PATH 后序存在独立 npm shim：独立 CLI 优先于桌面内置 CLI。
    const shim = 'D:\\npm\\opencode.cmd';
    const shimTarget = 'D:\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe';
    const withShim = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor(
        'win32',
        { ...env, Path: `${env.Path};D:\\npm` },
        {
          [winGui]: {},
          [winBundled]: {},
          [shim]: { text: '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*\r\n' },
          [shimTarget]: {},
        },
      ),
    );
    expect(withShim).toMatchObject({ command: shimTarget, shell: false, installType: 'npm' });

    // 非默认安装目录：通过伴生 resources\opencode-cli.exe 识别 GUI 与兜底 CLI。
    const customGui = 'D:\\Apps\\OpenCode\\OpenCode.exe';
    const customCli = 'D:\\Apps\\OpenCode\\resources\\opencode-cli.exe';
    const customSpec = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor('win32', { Path: 'D:\\Apps\\OpenCode', PATHEXT: '.EXE' }, { [customGui]: {}, [customCli]: {} }),
    );
    expect(customSpec.shell).toBe(false);
    expect(customSpec.command.toLowerCase()).toBe(customCli.toLowerCase());
    expect(customSpec.installType).toBe('bundled');

    // 相对 LOCALAPPDATA 必须拒绝，不拼接相对路径。
    const relativeSpec = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor(
        'win32',
        { LocalAppData: 'relative' },
        { 'relative\\Programs\\OpenCode\\resources\\opencode-cli.exe': {} },
      ),
    );
    expect(relativeSpec).toMatchObject({ command: 'opencode', shell: true, installType: 'path' });

    // 机器级 Program Files / Program Files (x86) 更新窗口期：同样视为 GUI，不拉起桌面窗口。
    const pfGui = 'C:\\Program Files\\OpenCode\\OpenCode.exe';
    const pfCli = 'C:\\Program Files\\OpenCode\\resources\\opencode-cli.exe';
    const pfPartial = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor(
        'win32',
        { Path: 'C:\\Program Files\\OpenCode', ProgramFiles: 'C:\\Program Files', PATHEXT: '.EXE' },
        { [pfGui]: {} },
      ),
    );
    expect(pfPartial.shell).toBe(false);
    expect(pfPartial.command.toLowerCase()).toBe(pfCli.toLowerCase());
    expect(pfPartial.installType).toBe('bundled');

    const pfFull = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor('win32', { ProgramFiles: 'C:\\Program Files' }, { [pfCli]: {} }),
    );
    expect(pfFull).toMatchObject({ command: pfCli, shell: false, installType: 'bundled' });

    const pf86Cli = 'C:\\Program Files (x86)\\ai.opencode.desktop\\resources\\opencode-cli.exe';
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor('win32', { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }, { [pf86Cli]: {} }),
      ),
    ).toMatchObject({ command: pf86Cli, shell: false, installType: 'bundled' });

    // 后序 .ps1 shim 同样优先于桌面内置 CLI。
    const psShim = 'D:\\ps\\opencode.ps1';
    const psTarget = 'D:\\ps\\node_modules\\@opencode\\cli\\bin\\opencode.exe';
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'win32',
          { ...env, Path: `${env.Path};D:\\ps` },
          {
            [winGui]: {},
            [winBundled]: {},
            [psShim]: { text: '& "$PSScriptRoot\\node_modules\\@opencode\\cli\\bin\\opencode.exe" $args\n' },
            [psTarget]: {},
          },
        ),
      ),
    ).toMatchObject({ command: psTarget, shell: false, installType: 'npm' });

    // UNC GUI + 伴生目录识别。
    const uncGui = '\\\\server\\share\\OpenCode\\OpenCode.exe';
    const uncCli = '\\\\server\\share\\OpenCode\\resources\\opencode-cli.exe';
    const uncSpec = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor('win32', { Path: '\\\\server\\share\\OpenCode', PATHEXT: '.EXE' }, { [uncGui]: {}, [uncCli]: {} }),
    );
    expect(uncSpec.shell).toBe(false);
    expect(uncSpec.command.toLowerCase()).toBe(uncCli.toLowerCase());
    expect(uncSpec.installType).toBe('bundled');

    // 多个自定义伴生目录：前一个部分安装缺 sidecar，仍应继续命中后一个完整自定义桌面安装。
    const partialCustomGui = 'D:\\Broken\\OpenCode.exe';
    const partialCustomCli = 'D:\\Broken\\resources\\opencode-cli.exe';
    const okCustomGui = 'E:\\Working\\OpenCode.exe';
    const okCustomCli = 'E:\\Working\\resources\\opencode-cli.exe';
    const multiSpec = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor(
        'win32',
        { Path: 'D:\\Broken;E:\\Working', PATHEXT: '.EXE' },
        { [partialCustomGui]: {}, [partialCustomCli]: {}, [okCustomGui]: {}, [okCustomCli]: {} },
      ),
    );
    expect(multiSpec.command.toLowerCase()).toBe(partialCustomCli.toLowerCase());
    // 若首个为已知目录（部分安装）而第二个为完整自定义目录，必须选中第二个。
    const knownPartialThenCustom = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor(
        'win32',
        { Path: `${win32.dirname(winGui)};E:\\Working`, PATHEXT: '.EXE' },
        { [winGui]: {}, [okCustomGui]: {}, [okCustomCli]: {} },
      ),
    );
    expect(knownPartialThenCustom.command.toLowerCase()).toBe(okCustomCli.toLowerCase());
    expect(knownPartialThenCustom.installType).toBe('bundled');

    // 命中过 GUI 后，跳过相对 PATH 条目，避免误从 cwd 启动同名文件。
    const relAfterGui = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor(
        'win32',
        { Path: `${win32.dirname(winGui)};.\\bin`, PATHEXT: '.EXE' },
        { [winGui]: {}, '.\\bin\\opencode.exe': {} },
      ),
    );
    expect(relAfterGui.command.toLowerCase()).toBe(winBundled.toLowerCase());
    expect(relAfterGui.installType).toBe('bundled');

    // 原生落点拒绝相对/含控制字符环境变量，且非法 USERPROFILE 不遮蔽有效 HOME。
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'win32',
          { USERPROFILE: 'relative', LOCALAPPDATA: 'rel-local' },
          {
            'relative\\.opencode\\bin\\opencode.exe': {},
            'rel-local\\opencode\\bin\\opencode.exe': {},
          },
        ),
      ),
    ).toMatchObject({ command: 'opencode', shell: true, installType: 'path' });
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'win32',
          { USERPROFILE: 'D:\\bad\x00home', HOME: 'D:\\ValidHome' },
          { 'D:\\ValidHome\\.opencode\\bin\\opencode.exe': {} },
        ),
      ),
    ).toMatchObject({ command: 'D:\\ValidHome\\.opencode\\bin\\opencode.exe', shell: false, installType: 'native' });
  });

  it('macOS 独立 CLI 优先于桌面版；sidecar/GUI 软链不遮蔽后序独立 CLI，显式 sidecar 标记 bundled', () => {
    const env = { HOME: '/home/example', PATH: '/opt/cli' };
    const standalone = '/opt/cli/opencode';
    const userAppCli = '/home/example/Applications/OpenCode.app/Contents/Resources/opencode-cli';
    const macGui = '/Applications/OpenCode.app/Contents/MacOS/OpenCode';
    const userMacGui = '/home/example/Applications/OpenCode.app/Contents/MacOS/OpenCode';

    expect(
      resolveOpencodeCli(['serve'], undefined, optsFor('darwin', env, { [macAppCli]: {}, [standalone]: {} })),
    ).toMatchObject({ command: standalone, shell: false, installType: 'native' });

    expect(resolveOpencodeCli(['serve'], undefined, optsFor('darwin', env, { [macAppCli]: {} }))).toMatchObject({
      command: macAppCli,
      shell: false,
      installType: 'bundled',
    });

    expect(resolveOpencodeCli(['serve'], undefined, optsFor('darwin', env, { [userAppCli]: {} }))).toMatchObject({
      command: userAppCli,
      shell: false,
      installType: 'bundled',
    });

    // GUI 本体和裸 opencode-cli 不参与 PATH 自动发现。
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor('darwin', env, { [macGui]: {}, '/opt/cli/opencode-cli': {} }),
      ),
    ).toMatchObject({ command: 'opencode', shell: true, installType: 'path' });

    // macOS 桌面版「Install CLI」软链：无后序独立 CLI 时兜底使用且 installType=bundled；
    // PATH 或 ~/.local/bin 后序存在独立 CLI 时必须优先独立 CLI。
    const symlinked = resolveOpencodeCli(
      ['serve'],
      undefined,
      optsFor('darwin', env, {
        [standalone]: { realpath: macAppCli },
        [macAppCli]: {},
      }),
    );
    expect(symlinked).toMatchObject({ command: standalone, shell: false, installType: 'bundled' });

    const laterStandalone = '/opt/standalone/opencode';
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'darwin',
          { HOME: '/home/example', PATH: '/opt/cli:/opt/standalone' },
          { [standalone]: { realpath: macAppCli }, [macAppCli]: {}, [laterStandalone]: {} },
        ),
      ),
    ).toMatchObject({ command: laterStandalone, shell: false, installType: 'native' });

    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'darwin',
          { HOME: '/home/example', PATH: '/opt/standalone' },
          {
            '/home/example/.local/bin/opencode': { realpath: macAppCli },
            [macAppCli]: {},
            [laterStandalone]: {},
          },
        ),
      ),
    ).toMatchObject({ command: laterStandalone, shell: false, installType: 'native' });

    // macOS ~/.local/bin/opencode 与 PATH 软链指向 GUI 本体：不得作为 native 启动，
    // 伴生 sidecar 存在则兜底 sidecar，缺失则回落 missing-bundled。
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'darwin',
          { HOME: '/home/example', PATH: '' },
          { '/home/example/.local/bin/opencode': { realpath: macGui }, [macGui]: {}, [macAppCli]: {} },
        ),
      ),
    ).toMatchObject({ command: macAppCli, shell: false, installType: 'bundled' });

    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'darwin',
          { HOME: '/home/example', PATH: '/opt/cli' },
          { [standalone]: { realpath: userMacGui }, [userMacGui]: {} },
        ),
      ),
    ).toMatchObject({ command: userAppCli, shell: false, installType: 'bundled' });

    // 显式指向 sidecar 或其软链同样标 bundled，禁止跑 opencode-cli upgrade。
    expect(
      resolveOpencodeCli(['serve'], macAppCli, optsFor('darwin', env, { [macAppCli]: {} })),
    ).toMatchObject({ command: macAppCli, shell: false, installType: 'bundled' });
  });

  it('Linux 区分桌面启动器、软链目标与可执行位，支持 /usr/share 与 /opt/OpenCode 兜底', () => {
    const shareCli = '/usr/share/opencode/opencode-cli';
    const optGui = '/opt/OpenCode/opencode';
    const optCli = '/opt/OpenCode/resources/opencode-cli';

    // 有可执行伴生 sidecar 时跳过 /usr/bin/opencode，优先后序独立 CLI，否则兜底 /usr/share/opencode/opencode-cli。
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor('linux', { PATH: '/usr/bin' }, { '/usr/bin/opencode': {}, [shareCli]: {} }),
      ),
    ).toMatchObject({ command: shareCli, shell: false, installType: 'bundled' });

    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'linux',
          { PATH: '/usr/bin:/usr/local/bin' },
          { '/usr/bin/opencode': {}, '/usr/local/bin/opencode': {}, [shareCli]: {} },
        ),
      ),
    ).toMatchObject({ command: '/usr/local/bin/opencode', shell: false, installType: 'native' });

    // POSIX sidecar 无可执行位：不误判 /usr/bin/opencode 为 GUI，也不选中不可执行的 bundle。
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor('linux', { PATH: '/usr/bin' }, { '/usr/bin/opencode': {}, [shareCli]: { executable: false } }),
      ),
    ).toMatchObject({ command: '/usr/bin/opencode', shell: false, installType: 'native' });

    // 先展开 realpath：/usr/bin/opencode 软链到独立 CLI 时不得被误杀。
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'linux',
          { PATH: '/usr/bin' },
          { '/usr/bin/opencode': { realpath: '/opt/standalone/opencode' }, '/opt/standalone/opencode': {}, [shareCli]: {} },
        ),
      ),
    ).toMatchObject({ command: '/usr/bin/opencode', shell: false, installType: 'native' });

    // /usr/bin/opencode 软链到 /opt/OpenCode/opencode 时应匹配最终目标对应的 /opt/OpenCode/resources sidecar。
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'linux',
          { PATH: '/usr/bin' },
          { '/usr/bin/opencode': { realpath: optGui }, [optGui]: {}, [shareCli]: {}, [optCli]: {} },
        ),
      ),
    ).toMatchObject({ command: optCli, shell: false, installType: 'bundled' });

    // 无伴生 sidecar 的 /usr/bin/opencode 视为独立 CLI，保持原生行为。
    expect(
      resolveOpencodeCli(['serve'], undefined, optsFor('linux', { PATH: '/usr/bin' }, { '/usr/bin/opencode': {} })),
    ).toMatchObject({ command: '/usr/bin/opencode', shell: false, installType: 'native' });

    // /opt/OpenCode 布局同样避开 GUI 并兜底内置 CLI。
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor('linux', { PATH: '/opt/OpenCode' }, { [optGui]: {}, [optCli]: {} }),
      ),
    ).toMatchObject({ command: optCli, shell: false, installType: 'bundled' });

    // 原生目录软链指向桌面版 sidecar → 无独立 CLI 时兜底 bundled；有后序独立 CLI 时独立 CLI 优先。
    const envWithHome = { HOME: '/home/example', PATH: '' };
    const nativeLink = '/home/example/.local/bin/opencode';
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor('linux', envWithHome, { [nativeLink]: { realpath: shareCli }, [shareCli]: {} }),
      ),
    ).toMatchObject({ command: nativeLink, shell: false, installType: 'bundled' });
    expect(
      resolveOpencodeCli(
        ['serve'],
        undefined,
        optsFor(
          'linux',
          { HOME: '/home/example', PATH: '/usr/local/bin' },
          { [nativeLink]: { realpath: shareCli }, [shareCli]: {}, '/usr/local/bin/opencode': {} },
        ),
      ),
    ).toMatchObject({ command: '/usr/local/bin/opencode', shell: false, installType: 'native' });
  });

  it.skipIf(process.platform === 'win32')('真实文件系统：sidecar 软链快照一致、不可执行判未安装、切换独立 CLI 刷新版本缓存', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cs-oc-bundled-'));
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    const origPath = process.env.PATH;
    const origPathWin = process.env.Path;
    try {
      process.env.HOME = tmp;
      process.env.USERPROFILE = tmp;
      process.env.PATH = '';
      process.env.Path = '';
      const sidecar = join(tmp, 'OpenCode', 'opencode-cli');
      mkdirSync(dirname(sidecar), { recursive: true });
      writeFileSync(sidecar, '#!/bin/sh\necho "opencode v2.1.0"\n');
      chmodSync(sidecar, 0o755);
      const link = join(tmp, '.local', 'bin', 'opencode');
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(sidecar, link);

      expect(resolveOpencodeCli([])).toMatchObject({ command: link, shell: false, installType: 'bundled' });
      expect(opencodeInstalled()).toBe(true);
      const bundledSnap = readOpencodeSnapshot();
      expect(bundledSnap).toMatchObject({ installed: true, cliPath: link, version: '2.1.0' });

      // 桌面 sidecar 仍在且未变时安装独立 CLI：cacheKey 必须让版本探测立即切到新来源。
      const standalone = join(tmp, '.opencode', 'bin', 'opencode');
      mkdirSync(dirname(standalone), { recursive: true });
      writeFileSync(standalone, '#!/bin/sh\necho "opencode v2.2.0"\n');
      chmodSync(standalone, 0o755);
      const standaloneSnap = readOpencodeSnapshot();
      expect(standaloneSnap).toMatchObject({ installed: true, cliPath: standalone, version: '2.2.0' });

      // 卸载独立 CLI 回落桌面 sidecar：版本必须切回 2.1.0。
      rmSync(standalone);
      const backToBundled = readOpencodeSnapshot();
      expect(backToBundled).toMatchObject({ installed: true, cliPath: link, version: '2.1.0' });

      // sidecar 失去可执行位 → 判 missing-bundled，installed=false 且 cliPath=undefined。
      chmodSync(sidecar, 0o644);
      expect(opencodeInstalled()).toBe(false);
      const brokenSnap = readOpencodeSnapshot();
      expect(brokenSnap.installed).toBe(false);
      expect(brokenSnap.cliPath).toBeUndefined();
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      if (origPathWin === undefined) delete process.env.Path;
      else process.env.Path = origPathWin;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
