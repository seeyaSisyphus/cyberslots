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

import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, posix, win32 } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CliResolveFileSystem, CliResolveOptions } from '../../platform/cliExecutable';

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
  deepseekDesktopLauncher,
  desktopArchiveFromArgs,
  dshInstalledStatic,
  dshNativeHandoverAvailable,
  isDshLaunchAvailable,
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

describe('resolveDsh · 启动与升级形态', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = (): string => {
    // native 口径：解析链（`resolveCliEntry` → `realpathSync.native`）会把 Windows
    // 8.3 短名（CI 的 `RUNNER~1`）展开成长名，夹具不先归一就会把同一文件断成两个路径。
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-update-resolve-')));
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

  it('PATH 兜底：无任何候选时返回裸命令名 + path 形态（隔离宿主机安装态）', () => {
    const emptyFs: CliResolveFileSystem = {
      isFile: () => false,
      fileSize: () => undefined,
      accessExecutable: () => undefined,
      readFile: () => {
        throw new Error('ENOENT');
      },
      realpath: (p) => p,
    };
    expect(resolveDshCliForUpdate({}, { platform: 'win32', env: { PATH: '' }, fileSystem: emptyFs })).toEqual({
      command: 'dsh',
      args: [],
      installType: 'path',
      shell: true,
    });
  });

  it('不可解包的 %* shim 将二次转义标记传入 DSH 启动规格', () => {
    const root = temp();
    const shim = join(root, 'DeepSeek Harness', 'dsh.cmd');
    mkdirSync(dirname(shim), { recursive: true });
    writeFileSync(shim, 'SET CUSTOM=1\r\n"%~dp0\\cli.js" %*\r\n');
    const launch = resolveDshLaunch({ cliPath: shim }, ['web'], { platform: 'win32' });
    expect(launch).toMatchObject({
      command: shim,
      shell: true,
      windowsCmdPassThrough: true,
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

describe('DeepSeek Harness Windows 桌面端内置 CLI 兜底', () => {
  const officialShim =
    [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'set "ELECTRON_RUN_AS_NODE=1"',
      '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
      'exit /b %errorlevel%',
    ].join('\r\n') + '\r\n';

  function virtualWinFs(
    files: Record<string, { text?: string; realpath?: string; size?: number }>,
    onRead?: (p: string) => void,
  ): CliResolveFileSystem {
    const entries = new Map(Object.entries(files).map(([k, v]) => [win32.normalize(k).toLowerCase(), { path: k, ...v }]));
    const lookup = (p: string) => entries.get(win32.normalize(p).toLowerCase());
    return {
      isFile: (p) => lookup(p) !== undefined,
      fileSize: (p) => {
        const hit = lookup(p);
        if (!hit) return undefined;
        return hit.size ?? Buffer.byteLength(hit.text ?? '', 'utf8');
      },
      accessExecutable: () => undefined,
      readFile: (p) => {
        onRead?.(p);
        const hit = lookup(p);
        if (!hit) throw new Error(`ENOENT: ${p}`);
        return Buffer.from(hit.text ?? '', 'utf8');
      },
      realpath: (p) => lookup(p)?.realpath ?? lookup(p)?.path ?? p,
    };
  }

  function winOpts(
    env: NodeJS.ProcessEnv,
    files: Record<string, { text?: string; realpath?: string; size?: number }>,
    onRead?: (p: string) => void,
  ): CliResolveOptions {
    return { platform: 'win32', env, fileSystem: virtualWinFs(files, onRead) };
  }

  const profile = 'C:\\Users\\示例';
  const roaming = `${profile}\\AppData\\Roaming`;
  const local = `${profile}\\AppData\\Local`;
  const desktopRoot = `${local}\\Programs\\DeepSeek Harness`;
  const desktopShim = `${desktopRoot}\\resources\\runtime\\cli\\bin\\dsh.cmd`;
  const desktopExe = `${desktopRoot}\\DeepSeek Harness.exe`;
  const desktopAsar = `${desktopRoot}\\resources\\app.asar`;
  const desktopEntry = `${desktopAsar}\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js`;
  const npmShim = `${roaming}\\npm\\dsh.cmd`;
  const pathStandalone = 'C:\\Tools\\dsh.cmd';
  const baseEnv = { USERPROFILE: profile, APPDATA: roaming, LOCALAPPDATA: local, PATH: 'C:\\Tools', PATHEXT: '.EXE;.CMD' };

  const desktopFiles = (shimBody = officialShim) => ({
    [desktopShim]: { text: shimBody },
    [desktopExe]: {},
    [desktopAsar]: {},
  });

  it('仅严格识别官方 5 行 dsh.cmd（容忍 BOM/LF 与空格 Unicode 路径），拒绝改名/篡改/超限/缺 companion', () => {
    const valid = deepseekDesktopLauncher(desktopShim, virtualWinFs(desktopFiles()));
    expect(valid).toEqual({ executable: desktopExe, archive: desktopAsar, entrypoint: desktopEntry });

    const withBomLf = deepseekDesktopLauncher(
      desktopShim,
      virtualWinFs(desktopFiles('\uFEFF' + officialShim.replace(/\r\n/g, '\n'))),
    );
    expect(withBomLf).toEqual({ executable: desktopExe, archive: desktopAsar, entrypoint: desktopEntry });

    // 改名、追加命令、篡改参数、超 16 KiB、缺 exe 或 app.asar 均必须拒绝
    const renamed = `${desktopRoot}\\resources\\runtime\\cli\\bin\\custom.cmd`;
    expect(deepseekDesktopLauncher(renamed, virtualWinFs({ [renamed]: { text: officialShim }, [desktopExe]: {}, [desktopAsar]: {} }))).toBeUndefined();
    expect(deepseekDesktopLauncher(desktopShim, virtualWinFs(desktopFiles(officialShim + 'echo bad\r\n')))).toBeUndefined();
    expect(deepseekDesktopLauncher(desktopShim, virtualWinFs(desktopFiles(officialShim.replace('--expose-internals', '--inspect'))))).toBeUndefined();
    expect(deepseekDesktopLauncher(desktopShim, virtualWinFs(desktopFiles(officialShim + ' '.repeat(16_384))))).toBeUndefined();
    expect(deepseekDesktopLauncher(desktopShim, virtualWinFs({ [desktopShim]: { text: officialShim }, [desktopAsar]: {} }))).toBeUndefined();
    expect(deepseekDesktopLauncher(desktopShim, virtualWinFs({ [desktopShim]: { text: officialShim }, [desktopExe]: {} }))).toBeUndefined();

    // fileSize 超限必须在 readFile 之前拒掉，避免主线程整文件读取
    const readPaths: string[] = [];
    const hugeFs = virtualWinFs(
      { [desktopShim]: { text: officialShim, size: 16 * 1024 + 1 }, [desktopExe]: {}, [desktopAsar]: {} },
      (p) => readPaths.push(p),
    );
    expect(deepseekDesktopLauncher(desktopShim, hugeFs)).toBeUndefined();
    expect(readPaths).toEqual([]);

    // 默认候选本身是软链时，必须先展开 realpath 再从真实目录定位 exe/app.asar
    const actualRoot = 'D:\\RealDesktop\\DeepSeek Harness';
    const actualShim = `${actualRoot}\\resources\\runtime\\cli\\bin\\dsh.cmd`;
    const actualExe = `${actualRoot}\\DeepSeek Harness.exe`;
    const actualAsar = `${actualRoot}\\resources\\app.asar`;
    const linked = deepseekDesktopLauncher(
      desktopShim,
      virtualWinFs({
        [desktopShim]: { text: officialShim, realpath: actualShim },
        [actualShim]: { text: officialShim },
        [actualExe]: {},
        [actualAsar]: {},
      }),
    );
    expect(linked).toMatchObject({ executable: actualExe, archive: actualAsar });

    // 父目录含 app.asar 子串时必须匹配紧邻 entrypoint 的那一个 archive，且拒绝 my-app.asar
    expect(
      desktopArchiveFromArgs([
        '--expose-internals',
        'C:\\Users\\user\\app.asar\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js',
        '--version',
      ]),
    ).toBe('C:\\Users\\user\\app.asar\\DeepSeek Harness\\resources\\app.asar');
    expect(
      desktopArchiveFromArgs([
        '--expose-internals',
        'C:\\Users\\user\\my-app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js',
        '--version',
      ]),
    ).toBeUndefined();
  });

  it('桌面端作为最后兜底：直接拉起 DeepSeek Harness.exe（shell:false + ELECTRON_RUN_AS_NODE=1，不走 cmd.exe 且不调系统 Node 闸口）', async () => {
    const env = { ...baseEnv, electron_run_as_node: '0', DSH_KEEP: 'yes' };
    const before = { ...env };
    const opts = winOpts(env, desktopFiles());

    const spec = resolveDshLaunch({}, ['web', '--port', '3080', 'a & b'], opts);
    expect(spec).toMatchObject({
      command: desktopExe,
      args: ['--expose-internals', desktopEntry, 'web', '--port', '3080', 'a & b'],
      shell: false,
      installType: 'bundled',
      desktopShim,
    });
    expect(spec.requiresNodeCheck).toBeUndefined();
    expect(spec.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(spec.env?.electron_run_as_node).toBeUndefined();
    expect(spec.env?.DSH_KEEP).toBe('yes');
    expect(env).toEqual(before);

    expect(resolveDshCliForUpdate({}, opts)).toEqual({
      command: desktopShim,
      args: [],
      installType: 'bundled',
      shell: false,
    });
    await expect(isDshLaunchAvailable({}, opts)).resolves.toBe(true);
  });

  it('优先级：PATH 独立 CLI 与 %APPDATA%\\npm\\dsh.cmd 均优先于桌面端（含桌面端 dsh.cmd 在 PATH 前序）', () => {
    // 桌面端 dsh.cmd 在 PATH 前序，后序有独立 CLI → 启动与升级均指向后序独立 CLI（不被 %APPDATA%\npm 抢锚）
    const desktopDir = win32.dirname(desktopShim);
    const coexistOpts = winOpts(
      { ...baseEnv, PATH: `${desktopDir};C:\\Tools` },
      {
        ...desktopFiles(),
        [pathStandalone]: { text: '@echo off\r\necho standalone\r\n' },
        [npmShim]: { text: '@echo off\r\necho npm\r\n' },
      },
    );
    const laterPathSpec = resolveDshLaunch({}, ['web'], coexistOpts);
    expect(laterPathSpec).toMatchObject({ command: pathStandalone, shell: true });
    expect(laterPathSpec.installType).toBeUndefined();
    expect(resolveDshCliForUpdate({}, coexistOpts)).toEqual({
      command: pathStandalone,
      args: [],
      installType: 'path',
    });

    // 自定义目录的失效官方模板 shim 在 PATH 前序 → 不得遮蔽后序独立 CLI 或完整桌面安装
    const brokenCustomShim = 'D:\\Broken\\dsh.cmd';
    const brokenThenStandalone = winOpts(
      { ...baseEnv, PATH: 'D:\\Broken;C:\\Tools' },
      {
        [brokenCustomShim]: { text: officialShim },
        [pathStandalone]: { text: '@echo off\r\necho standalone\r\n' },
      },
    );
    expect(resolveDshLaunch({}, ['web'], brokenThenStandalone)).toMatchObject({ command: pathStandalone, shell: true });
    expect(resolveDshCliForUpdate({}, brokenThenStandalone)).toMatchObject({ command: pathStandalone, installType: 'path' });
    const brokenThenDesktop = winOpts(
      { ...baseEnv, PATH: 'D:\\Broken' },
      { [brokenCustomShim]: { text: officialShim }, ...desktopFiles() },
    );
    expect(resolveDshLaunch({}, ['web'], brokenThenDesktop)).toMatchObject({ command: desktopExe, installType: 'bundled' });

    // 显式裸命令 cliPath:'dsh' / 'dsh.cmd' / '%VAR%' 同样延迟桌面端 shim 优先后序独立 CLI，且不跨出 PATH 回落默认目录
    expect(resolveDshLaunch({ cliPath: 'dsh' }, ['web'], coexistOpts)).toMatchObject({ command: pathStandalone, shell: true });
    expect(resolveDshCliForUpdate({ cliPath: 'dsh' }, coexistOpts)).toMatchObject({ command: pathStandalone, installType: 'path' });
    expect(resolveDshLaunch({ cliPath: 'dsh.cmd' }, ['web'], coexistOpts)).toMatchObject({ command: pathStandalone, shell: true });
    expect(
      resolveDshLaunch(
        { cliPath: '%MY_DSH%' },
        ['web'],
        winOpts(
          { ...baseEnv, PATH: `${desktopDir};C:\\Tools`, MY_DSH: 'dsh' },
          { ...desktopFiles(), [pathStandalone]: { text: '@echo off\r\necho standalone\r\n' } },
        ),
      ),
    ).toMatchObject({ command: pathStandalone, shell: true });
    expect(resolveDshLaunch({ cliPath: 'dsh' }, ['web'], winOpts({ ...baseEnv, PATH: '' }, desktopFiles()))).toMatchObject({
      command: 'dsh',
      shell: true,
    });

    // %APPDATA%\npm\dsh.cmd 软链指向自定义目录的有效桌面安装时，必须延后为桌面 fallback 而非丢弃
    const customRoot = 'D:\\Custom\\DeepSeek Harness';
    const customShim = `${customRoot}\\resources\\runtime\\cli\\bin\\dsh.cmd`;
    const customExe = `${customRoot}\\DeepSeek Harness.exe`;
    const customAsar = `${customRoot}\\resources\\app.asar`;
    const npmLinkedDesktop = winOpts(
      { ...baseEnv, PATH: '' },
      {
        [npmShim]: { text: officialShim, realpath: customShim },
        [customShim]: { text: officialShim },
        [customExe]: {},
        [customAsar]: {},
      },
    );
    expect(resolveDshLaunch({}, ['web'], npmLinkedDesktop)).toMatchObject({
      command: customExe,
      shell: false,
      installType: 'bundled',
      desktopShim: npmShim,
    });
    expect(resolveDshCliForUpdate({}, npmLinkedDesktop)).toEqual({
      command: npmShim,
      args: [],
      installType: 'bundled',
      shell: false,
    });

    // 官方目录布局 + 完整 companion 但模板已升级变更（未来桌面版）：不得从 PATH 丢弃，且仍作为最后 fallback 并标 bundled
    const futureShimBody = '@echo off\r\necho future desktop launcher\r\n';
    const futureOnlyOpts = winOpts({ ...baseEnv, PATH: desktopDir }, desktopFiles(futureShimBody));
    expect(resolveDshLaunch({}, ['web'], futureOnlyOpts)).toMatchObject({
      command: desktopShim,
      installType: 'bundled',
      desktopShim,
    });
    expect(resolveDshCliForUpdate({}, futureOnlyOpts)).toEqual({
      command: desktopShim,
      args: [],
      installType: 'bundled',
      shell: false,
    });
    const futureAndStandaloneOpts = winOpts(
      { ...baseEnv, PATH: `${desktopDir};C:\\Tools` },
      { ...desktopFiles(futureShimBody), [pathStandalone]: { text: '@echo off\r\necho standalone\r\n' } },
    );
    expect(resolveDshLaunch({}, ['web'], futureAndStandaloneOpts)).toMatchObject({ command: pathStandalone, shell: true });
    expect(resolveDshLaunch({}, ['web'], futureAndStandaloneOpts).installType).toBeUndefined();

    // 显式裸命令 cliPath:'dsh' 命中唯一 future layout 桌面 shim 时，与自动兜底一致标 bundled
    expect(resolveDshLaunch({ cliPath: 'dsh' }, ['web'], futureOnlyOpts)).toMatchObject({
      command: desktopShim,
      installType: 'bundled',
      desktopShim,
    });
    expect(resolveDshCliForUpdate({ cliPath: 'dsh' }, futureOnlyOpts)).toEqual({
      command: desktopShim,
      args: [],
      installType: 'bundled',
      shell: false,
    });

    // future layout 与 %APPDATA%\npm\dsh.cmd 并存时，npm 独立 CLI 胜出
    const futureAndNpmOpts = winOpts(
      { ...baseEnv, PATH: desktopDir },
      { ...desktopFiles(futureShimBody), [npmShim]: { text: '@echo off\r\necho npm\r\n' } },
    );
    expect(resolveDshLaunch({}, ['web'], futureAndNpmOpts)).toMatchObject({ command: npmShim, shell: true });
    expect(resolveDshLaunch({}, ['web'], futureAndNpmOpts).installType).toBeUndefined();

    // %APPDATA%\npm\dsh.cmd 软链指向 future layout 桌面安装时，延后为 desktop-shim bundled
    const npmLinkedFutureDesktop = winOpts(
      { ...baseEnv, PATH: '' },
      {
        [npmShim]: { text: futureShimBody, realpath: customShim },
        [customShim]: { text: futureShimBody },
        [customExe]: {},
        [customAsar]: {},
      },
    );
    expect(resolveDshLaunch({}, ['web'], npmLinkedFutureDesktop)).toMatchObject({
      command: customShim,
      installType: 'bundled',
      desktopShim: npmShim,
    });
    expect(resolveDshCliForUpdate({}, npmLinkedFutureDesktop)).toEqual({
      command: npmShim,
      args: [],
      installType: 'bundled',
      shell: false,
    });

    // 未来 layout shim 若直接引用 app.asar\...\cli.js，不得被 unwrapPackageShim 解包成 node <app.asar\...>
    const asarShimBody = '@echo off\r\nnode.exe "%~dp0\\..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*\r\n';
    const asarDesktopOpts = winOpts(
      { ...baseEnv, PATH: desktopDir },
      { ...desktopFiles(asarShimBody), [desktopEntry]: {} },
    );
    const asarDesktopSpec = resolveDshLaunch({}, ['web'], asarDesktopOpts);
    expect(asarDesktopSpec).toMatchObject({ command: desktopShim, shell: true, installType: 'bundled', desktopShim });
    expect(asarDesktopSpec.requiresNodeCheck).toBeUndefined();

    // 官方目录 dsh.cmd 被截断为 0 字节或仅空白时不得报为可用 desktop-shim
    for (const emptyBody of ['', '   \r\n\t']) {
      const emptyLayoutOpts = winOpts({ ...baseEnv, PATH: '' }, desktopFiles(emptyBody));
      expect(resolveDshLaunch({}, ['web'], emptyLayoutOpts)).toMatchObject({ command: 'dsh', shell: true });
      expect(resolveDshCliForUpdate({}, emptyLayoutOpts)).toEqual({
        command: 'dsh',
        args: [],
        installType: 'path',
        shell: true,
      });
    }

    // 显式 cliPath 指向官方 5 行模板但暂缺 companion（桌面端原地更新途中）：升级链路仍标 bundled 防误查 npm
    const partialOfficialExplicit = winOpts({ PATH: '' }, { [desktopShim]: { text: officialShim }, [desktopExe]: {} });
    expect(resolveDshCliForUpdate({ cliPath: desktopShim }, partialOfficialExplicit)).toEqual({
      command: desktopShim,
      args: [],
      installType: 'bundled',
      shell: false,
    });

    // 桌面端 dsh.cmd 在 PATH 上，无其他 PATH dsh，但 %APPDATA%\npm\dsh.cmd 存在 → npm 独立 CLI 胜出
    const npmOverDesktop = resolveDshLaunch(
      {},
      ['web'],
      winOpts(
        { ...baseEnv, PATH: desktopDir },
        { ...desktopFiles(), [npmShim]: { text: '@echo off\r\necho npm\r\n' } },
      ),
    );
    expect(npmOverDesktop).toMatchObject({ command: npmShim, shell: true });
    expect(resolveDshCliForUpdate({}, winOpts({ ...baseEnv, PATH: desktopDir }, { ...desktopFiles(), [npmShim]: { text: '@echo off\r\necho npm\r\n' } }))).toMatchObject({
      command: npmShim,
      installType: 'path',
    });

    // 显式 cliPath 指向篡改/部分安装的官方路径 dsh.cmd：启动与升级口径一致（均不标 bundled）
    const tamperedExplicitOpts = winOpts({ PATH: '' }, desktopFiles('@echo off\r\necho custom\r\n'));
    expect(resolveDshLaunch({ cliPath: desktopShim }, ['web'], tamperedExplicitOpts).installType).toBeUndefined();
    expect(resolveDshCliForUpdate({ cliPath: desktopShim }, tamperedExplicitOpts)).toMatchObject({
      command: desktopShim,
      installType: 'path',
    });

    // 显式 cliPath 指向桌面端 dsh.cmd：仍直接解包为 bundled Electron 启动，且升级链路标 bundled
    const explicitSpec = resolveDshLaunch({ cliPath: `"${desktopShim}"` }, ['web'], winOpts({ PATH: '' }, desktopFiles()));
    expect(explicitSpec).toMatchObject({
      command: desktopExe,
      shell: false,
      installType: 'bundled',
      desktopShim,
    });
    expect(resolveDshCliForUpdate({ cliPath: `"${desktopShim}"` }, winOpts({ PATH: '' }, desktopFiles()))).toEqual({
      command: desktopShim,
      args: [],
      installType: 'bundled',
      shell: false,
    });
  });

  it('支持 Program Files / Program Files (x86) 与缺省 LOCALAPPDATA 推导；拒绝相对或含控制字符根目录；不影响 POSIX', async () => {
    const pfShim = 'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd';
    const pfExe = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe';
    const pfAsar = 'C:\\Program Files\\DeepSeek Harness\\resources\\app.asar';
    expect(
      resolveDshLaunch(
        {},
        ['web'],
        winOpts({ ProgramFiles: 'C:\\Program Files', PATH: '' }, { [pfShim]: { text: officialShim }, [pfExe]: {}, [pfAsar]: {} }),
      ),
    ).toMatchObject({ command: pfExe, shell: false, installType: 'bundled', desktopShim: pfShim });

    const pf86Shim = 'C:\\Program Files (x86)\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd';
    const pf86Exe = 'C:\\Program Files (x86)\\DeepSeek Harness\\DeepSeek Harness.exe';
    const pf86Asar = 'C:\\Program Files (x86)\\DeepSeek Harness\\resources\\app.asar';
    expect(
      resolveDshLaunch(
        {},
        ['web'],
        winOpts({ 'ProgramFiles(x86)': 'C:\\Program Files (x86)', PATH: '' }, { [pf86Shim]: { text: officialShim }, [pf86Exe]: {}, [pf86Asar]: {} }),
      ),
    ).toMatchObject({ command: pf86Exe, shell: false, installType: 'bundled', desktopShim: pf86Shim });

    // LOCALAPPDATA 未设时从 USERPROFILE 推导；APPDATA 未设时亦从 USERPROFILE 推导 npm 路径
    expect(
      resolveDshLaunch(
        {},
        ['web'],
        winOpts({ USERPROFILE: profile, PATH: '' }, desktopFiles()),
      ),
    ).toMatchObject({ command: desktopExe, installType: 'bundled' });
    expect(
      resolveDshLaunch(
        {},
        ['web'],
        winOpts({ userprofile: profile, Path: '' }, { ...desktopFiles(), [npmShim]: { text: '@echo off\r\necho npm\r\n' } }),
      ),
    ).toMatchObject({ command: npmShim, shell: true });

    // LOCALAPPDATA / APPDATA 大小写重复且前项为 undefined 时必须继续查找已定义项
    expect(
      resolveDshLaunch(
        {},
        ['web'],
        winOpts({ LOCALAPPDATA: undefined, localappdata: local, PATH: '' }, desktopFiles()),
      ),
    ).toMatchObject({ command: desktopExe, installType: 'bundled' });
    expect(
      resolveDshLaunch(
        {},
        ['web'],
        winOpts({ APPDATA: undefined, appdata: roaming, PATH: '' }, { [npmShim]: { text: '@echo off\r\necho npm\r\n' } }),
      ),
    ).toMatchObject({ command: npmShim, shell: true });

    // UNC 自定义桌面安装目录
    const uncRoot = '\\\\server\\share\\DeepSeek Harness';
    const uncShim = `${uncRoot}\\resources\\runtime\\cli\\bin\\dsh.cmd`;
    const uncExe = `${uncRoot}\\DeepSeek Harness.exe`;
    const uncAsar = `${uncRoot}\\resources\\app.asar`;
    const uncOpts = winOpts(
      { Path: win32.dirname(uncShim), PATHEXT: '.CMD' },
      { [uncShim]: { text: officialShim }, [uncExe]: {}, [uncAsar]: {} },
    );
    expect(resolveDshLaunch({}, ['web'], uncOpts)).toMatchObject({
      command: uncExe,
      shell: false,
      installType: 'bundled',
      desktopShim: uncShim,
    });
    expect(resolveDshCliForUpdate({}, uncOpts)).toEqual({
      command: uncShim,
      args: [],
      installType: 'bundled',
      shell: false,
    });

    // LOCALAPPDATA / USERPROFILE / APPDATA / ProgramFiles 显式设为非法或空白值时不得静默推导
    for (const bad of ['', '   ', 'relative', '\\drive-relative', `${local}\u0000`]) {
      const badOpts = winOpts({ USERPROFILE: profile, LOCALAPPDATA: bad, APPDATA: bad, ProgramFiles: bad, PATH: '' }, desktopFiles());
      expect(resolveDshLaunch({}, ['web'], badOpts)).toMatchObject({ command: 'dsh', shell: true });
      expect(resolveDshCliForUpdate({}, badOpts)).toEqual({
        command: 'dsh',
        args: [],
        installType: 'path',
        shell: true,
      });
      await expect(isDshLaunchAvailable({}, badOpts)).resolves.toBe(false);
    }
    // 缺省 LOCALAPPDATA/APPDATA 但 USERPROFILE 非法时亦不得推导
    for (const badProfile of ['', '   ', 'relative', `${profile}\u0000`]) {
      const badProfileOpts = winOpts({ USERPROFILE: badProfile, PATH: '' }, { ...desktopFiles(), [npmShim]: { text: '@echo off\r\necho npm\r\n' } });
      expect(resolveDshLaunch({}, ['web'], badProfileOpts)).toMatchObject({ command: 'dsh', shell: true });
      await expect(isDshLaunchAvailable({}, badProfileOpts)).resolves.toBe(false);
    }

    // 部分安装（缺 app.asar）不可判为桌面可用，快照亦不得报已安装（且注入 opts 不探测宿主真实环境）
    const partialOpts = winOpts(
      { ...baseEnv, PATH: '' },
      { [desktopShim]: { text: officialShim }, [desktopExe]: {} },
    );
    expect(resolveDshLaunch({}, ['web'], partialOpts)).toMatchObject({ command: 'dsh', shell: true });
    expect(resolveDshCliForUpdate({}, partialOpts)).toEqual({
      command: 'dsh',
      args: [],
      installType: 'path',
      shell: true,
    });
    await expect(isDshLaunchAvailable({}, partialOpts)).resolves.toBe(false);
    await expect(readDshSnapshotAsync({}, partialOpts)).resolves.toMatchObject({ installed: false });
    await expect(readDshSnapshotAsync({}, winOpts(baseEnv, desktopFiles()))).resolves.toMatchObject({
      installed: true,
      cliPath: desktopShim,
    });

    // POSIX 不扫描 Windows 桌面路径
    const posixOpts: CliResolveOptions = {
      platform: 'linux',
      env: { ...baseEnv, PATH: '' },
      fileSystem: {
        isFile: (p) => p.includes('DeepSeek Harness'),
        accessExecutable: () => undefined,
        readFile: () => Buffer.from(officialShim, 'utf8'),
        realpath: (p) => posix.normalize(p),
      },
    };
    expect(resolveDshLaunch({}, ['web'], posixOpts)).toMatchObject({ command: 'dsh', shell: true });
    expect(resolveDshCliForUpdate({}, posixOpts)).toEqual({ command: 'dsh', args: [], installType: 'path', shell: true });
  });
});
