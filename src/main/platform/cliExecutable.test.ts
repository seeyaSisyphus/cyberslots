import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  hasCustomShimEnvironment,
  isRegularFile,
  resolveCliEntry,
  resolveCommandOnPath,
  resolveExplicitCliTarget,
  stripSurroundingQuotes,
  unwrapPackageShim,
  type CliResolveFileSystem,
  type CliResolveOptions,
  type ResolvedCliEntry,
} from './cliExecutable';

interface VirtualFile {
  text?: string;
  executable?: boolean;
  realpath?: string;
}

function virtualFileSystem(files: Record<string, VirtualFile>, platform: NodeJS.Platform): CliResolveFileSystem {
  const keyOf = (filePath: string): string => {
    const normalized = platform === 'win32' ? win32.normalize(filePath) : filePath;
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const entries = new Map<string, { path: string; file: VirtualFile }>();
  for (const [filePath, file] of Object.entries(files)) entries.set(keyOf(filePath), { path: filePath, file });
  const lookup = (filePath: string): { path: string; file: VirtualFile } | undefined => entries.get(keyOf(filePath));
  return {
    isFile: (filePath) => lookup(filePath) !== undefined,
    accessExecutable: (filePath) => {
      if (!lookup(filePath)?.file.executable) throw new Error(`not executable: ${filePath}`);
    },
    readFile: (filePath) => {
      const hit = lookup(filePath);
      if (!hit) throw new Error(`missing file: ${filePath}`);
      return Buffer.from(hit.file.text ?? '');
    },
    realpath: (filePath) => {
      const hit = lookup(filePath);
      if (!hit) throw new Error(`missing file: ${filePath}`);
      return hit.file.realpath ?? hit.path;
    },
  };
}

function windowsOptions(
  files: Record<string, VirtualFile>,
  path = 'C:\\npm',
  pathExt = '.COM;.EXE;.BAT;.CMD',
): CliResolveOptions {
  return {
    env: { Path: path, PATHEXT: pathExt },
    platform: 'win32',
    fileSystem: virtualFileSystem(files, 'win32'),
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-cli-executable-'));
  tempDirs.push(dir);
  return dir;
}

function requiredEntry(spec: ResolvedCliEntry | undefined): ResolvedCliEntry {
  if (!spec) throw new Error('expected a resolved CLI entry');
  return spec;
}

describe('stripSurroundingQuotes', () => {
  it('剥离成对首尾引号并保留不配对或内部含引号的串', () => {
    expect(stripSurroundingQuotes('  "C:\\Program Files\\cli.exe"  ')).toBe('C:\\Program Files\\cli.exe');
    expect(stripSurroundingQuotes("'/opt/bin/cli'")).toBe('/opt/bin/cli');
    expect(stripSurroundingQuotes('"C:\\Users\\O\'Brien\\cli.exe"')).toBe("C:\\Users\\O'Brien\\cli.exe");
    expect(stripSurroundingQuotes('"C:\\unclosed')).toBe('"C:\\unclosed');
    expect(stripSurroundingQuotes('"a" "b"')).toBe('"a" "b"');
  });
});

describe('resolveCommandOnPath', () => {
  it('Windows 遵循 PATHEXT 顺序、大小写不敏感键名、Path 大小写与引号条目', () => {
    const files = {
      'C:\\tools\\agent.cmd': { text: 'cmd' },
      'C:\\tools\\agent.exe': {},
    };
    const cmdFirst = windowsOptions(files, '"C:\\tools"', '.CMD;.EXE');
    expect(resolveCommandOnPath('agent', cmdFirst)).toBe('C:\\tools\\agent.cmd');
    const exeFirst = windowsOptions(files, '"C:\\tools"', '.EXE;.CMD');
    expect(resolveCommandOnPath('agent', exeFirst)).toBe('C:\\tools\\agent.exe');

    const lowerPathExt: CliResolveOptions = {
      env: { Path: 'C:\\tools', pathext: '.CMD;.EXE' },
      platform: 'win32',
      fileSystem: virtualFileSystem(files, 'win32'),
    };
    expect(resolveCommandOnPath('agent', lowerPathExt)).toBe('C:\\tools\\agent.cmd');
  });

  it('命令自带已知扩展名时不追加 PATHEXT，并补查缺省的 ps1', () => {
    const opts = windowsOptions({ 'C:\\npm\\agent.ps1': { text: 'ps1' } }, 'C:\\npm', '.EXE');
    expect(resolveCommandOnPath('agent.ps1', opts)).toBe('C:\\npm\\agent.ps1');
    expect(resolveCommandOnPath('agent', opts)).toBe('C:\\npm\\agent.ps1');
    expect(resolveCommandOnPath('C:\\npm\\agent', opts)).toBeUndefined();
  });

  it('POSIX 默认要求 X_OK，requireExecutable:false 保留非执行文件夹具语义', () => {
    const fileSystem = virtualFileSystem({ '/opt/bin/agent': { executable: false } }, 'linux');
    const opts = { env: { PATH: '/opt/bin' }, platform: 'linux', fileSystem } as const;
    expect(resolveCommandOnPath('agent', opts)).toBeUndefined();
    expect(resolveCommandOnPath('agent', { ...opts, requireExecutable: false })).toBe('/opt/bin/agent');
  });

  it('目录不是可执行入口', () => {
    const root = tempDir();
    mkdirSync(join(root, 'agent'));
    expect(isRegularFile(join(root, 'agent'))).toBe(false);
    expect(resolveCommandOnPath('agent', { env: { PATH: root }, platform: process.platform })).toBeUndefined();
  });
});

describe('unwrapPackageShim / resolveCliEntry', () => {
  it('npm v1 full cmd-shim（含 CALL :find_dp0 与 endLocal 模板）解包 cli.js 后直传', () => {
    const cli = 'C:\\npm\\node_modules\\pkg\\cli.js';
    const shim = 'C:\\npm\\agent.cmd';
    const opts = windowsOptions({
      [shim]: {
        text: [
          '@ECHO off',
          'GOTO start',
          ':find_dp0',
          'SET dp0=%~dp0',
          'EXIT /b',
          ':start',
          'SETLOCAL',
          'CALL :find_dp0',
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ') ELSE (',
          '  SET "_prog=node"',
          '  SET PATHEXT=%PATHEXT:;.JS;=;%',
          ')',
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*',
          '',
        ].join('\r\n'),
      },
      [cli]: {},
    });
    expect(unwrapPackageShim(shim, opts)).toBe(cli);
    const spec = requiredEntry(resolveCliEntry(shim, ['--resume', 'sid'], { ...opts, nodeRuntime: '/node' }));
    expect(spec).toMatchObject({ command: '/node', args: [cli, '--resume', 'sid'], shell: false, unwrapped: true });
  });

  it('npm v2 .cmd 解包 exe 后直接执行', () => {
    const exe = 'C:\\npm\\node_modules\\pkg\\bin\\agent.exe';
    const shim = 'C:\\npm\\agent.cmd';
    const opts = windowsOptions({ [shim]: { text: '"%~dp0\\node_modules\\pkg\\bin\\agent.exe" %*\r\n' }, [exe]: {} });
    expect(requiredEntry(resolveCliEntry(shim, ['acp'], opts))).toMatchObject({
      command: exe,
      args: ['acp'],
      shell: false,
      realPath: exe,
      unwrapped: true,
    });
  });

  it('pnpm（global/5、../node_modules、../lib/node_modules 与多分支 ps1）与 yarn global 均可解包', () => {
    const pnpmCli = 'C:\\pnpm\\node_modules\\pkg\\dist\\cli.mjs';
    const pnpmShim = 'C:\\pnpm\\bin\\agent.cmd';
    expect(
      unwrapPackageShim(
        pnpmShim,
        windowsOptions({ [pnpmShim]: { text: '"%~dp0\\..\\node_modules\\pkg\\dist\\cli.mjs" %*\r\n' }, [pnpmCli]: {} }),
      ),
    ).toBe(pnpmCli);

    const pnpmGlobalCli = 'C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules\\pkg\\cli.js';
    const pnpmGlobalShim = 'C:\\Users\\me\\AppData\\Local\\pnpm\\agent.cmd';
    expect(
      unwrapPackageShim(
        pnpmGlobalShim,
        windowsOptions({
          [pnpmGlobalShim]: {
            text: '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\global\\5\\node_modules\\pkg\\cli.js" %*\r\n) ELSE (\r\n  node "%~dp0\\global\\5\\node_modules\\pkg\\cli.js" %*\r\n)\r\n',
          },
          [pnpmGlobalCli]: {},
        }),
      ),
    ).toBe(pnpmGlobalCli);

    const pnpmGlobalPs1 = 'C:\\Users\\me\\AppData\\Local\\pnpm\\agent.ps1';
    expect(
      unwrapPackageShim(
        pnpmGlobalPs1,
        windowsOptions({
          [pnpmGlobalPs1]: {
            text: [
              '#!/usr/bin/env pwsh',
              '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
              '$exe=""',
              'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
              '  $exe=".exe"',
              '}',
              '$ret=0',
              'if (Test-Path "$basedir/node$exe") {',
              '  if ($MyInvocation.ExpectingInput) {',
              '    $input | & "$basedir/node$exe" "$basedir/global/5/node_modules/pkg/cli.js" $args',
              '  } else {',
              '    & "$basedir/node$exe" "$basedir/global/5/node_modules/pkg/cli.js" $args',
              '  }',
              '  $ret=$LASTEXITCODE',
              '} else {',
              '  & "node$exe" "$basedir/global/5/node_modules/pkg/cli.js" $args',
              '  $ret=$LASTEXITCODE',
              '}',
              'exit $ret',
            ].join('\n'),
          },
          [pnpmGlobalCli]: {},
        }),
      ),
    ).toBe(pnpmGlobalCli);

    const libCli = 'C:\\nvm\\lib\\node_modules\\pkg\\cli.js';
    const libShim = 'C:\\nvm\\bin\\agent.cmd';
    expect(
      unwrapPackageShim(
        libShim,
        windowsOptions({ [libShim]: { text: '"%~dp0\\..\\lib\\node_modules\\pkg\\cli.js" %*\r\n' }, [libCli]: {} }),
      ),
    ).toBe(libCli);

    const yarnCli = 'C:\\Users\\me\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\pkg\\cli.js';
    const yarnShim = 'C:\\Users\\me\\AppData\\Local\\Yarn\\bin\\agent.cmd';
    expect(
      unwrapPackageShim(
        yarnShim,
        windowsOptions({
          [yarnShim]: { text: '@"%~dp0\\node.exe" "%~dp0\\..\\Data\\global\\node_modules\\pkg\\cli.js" %*\r\n' },
          [yarnCli]: {},
        }),
      ),
    ).toBe(yarnCli);
  });

  it('本地 node_modules/.bin shim（含 @scope 与无 scope）与 UNC（\\\\srv 与 //srv）路径正确解包', () => {
    const scopedCli = 'C:\\repo\\node_modules\\@scope\\pkg\\bin\\cli.js';
    const scopedShim = 'C:\\repo\\node_modules\\.bin\\agent.cmd';
    expect(
      unwrapPackageShim(
        scopedShim,
        windowsOptions({ [scopedShim]: { text: '"%dp0%\\..\\@scope\\pkg\\bin\\cli.js" %*\r\n' }, [scopedCli]: {} }),
      ),
    ).toBe(scopedCli);

    const pkgCli = 'C:\\repo\\node_modules\\pkg\\cli.js';
    const pkgShim = 'C:\\repo\\node_modules\\.bin\\pkg.cmd';
    expect(
      unwrapPackageShim(
        pkgShim,
        windowsOptions({ [pkgShim]: { text: '"%dp0%\\..\\pkg\\cli.js" %*\r\n' }, [pkgCli]: {} }),
      ),
    ).toBe(pkgCli);

    const linkedCli = 'C:\\repo\\workspace-pkg\\cli.js';
    const linkedShim = 'C:\\repo\\node_modules\\.bin\\linked.cmd';
    expect(
      unwrapPackageShim(
        linkedShim,
        windowsOptions({ [linkedShim]: { text: '"%dp0%\\..\\..\\workspace-pkg\\cli.js" %*\r\n' }, [linkedCli]: {} }),
      ),
    ).toBe(linkedCli);

    const uncBackTarget = '\\\\srv\\share\\npm\\node_modules\\pkg\\cli.js';
    const uncBackShim = '\\\\srv\\share\\npm\\agent.cmd';
    expect(
      unwrapPackageShim(
        uncBackShim,
        windowsOptions({ [uncBackShim]: { text: '"%~dp0\\node_modules\\pkg\\cli.js" %*\r\n' }, [uncBackTarget]: {} }),
      ),
    ).toBe(uncBackTarget);

    const uncSlashShim = '//srv/share/npm/agent.cmd';
    expect(
      unwrapPackageShim(
        uncSlashShim,
        windowsOptions({ [uncSlashShim]: { text: '"%~dp0\\node_modules\\pkg\\cli.js" %*\r\n' }, [uncBackTarget]: {} }),
      ),
    ).toBe(uncBackTarget);

    const inlineUncShim = 'C:\\bin\\unc-inline.cmd';
    expect(
      unwrapPackageShim(
        inlineUncShim,
        windowsOptions({
          [inlineUncShim]: { text: '"//srv/share/npm/node_modules/pkg/cli.js" %*\r\n' },
          [uncBackTarget]: {},
        }),
      ),
    ).toBe(uncBackTarget);
  });

  it.each(['$basedir', '$PSScriptRoot'])('PowerShell %s shim 解包 JS 入口', (base) => {
    const cli = 'C:\\npm\\node_modules\\pkg\\cli.cjs';
    const shim = 'C:\\npm\\agent.ps1';
    const opts = windowsOptions({ [shim]: { text: `& "${base}/node_modules/pkg/cli.cjs" $args\n` }, [cli]: {} }, 'C:\\npm', '.PS1');
    expect(requiredEntry(resolveCliEntry(shim, ['--session', 'a b'], { ...opts, nodeRuntime: '/node' })).args).toEqual([
      cli,
      '--session',
      'a b',
    ]);
  });

  it('BOM、空白行与注释行（@echo off / rem / :: / # / <#...#>）里的目标绝不解包', () => {
    const cli = 'C:\\tools\\node_modules\\pkg\\cli.js';
    const remShim = 'C:\\tools\\rem.cmd';
    expect(
      unwrapPackageShim(
        remShim,
        windowsOptions({
          [remShim]: { text: '\uFEFF@echo off\r\n\r\nrem "%~dp0\\node_modules\\pkg\\cli.js" %*\r\n:: "%~dp0\\node_modules\\pkg\\cli.js" %*\r\n' },
          [cli]: {},
        }),
      ),
    ).toBeUndefined();

    const psCommentShim = 'C:\\tools\\comment.ps1';
    expect(
      unwrapPackageShim(
        psCommentShim,
        windowsOptions({
          [psCommentShim]: {
            text: '\uFEFF# & "$PSScriptRoot\\node_modules\\pkg\\cli.js" $args\n<#\n& "$PSScriptRoot\\node_modules\\pkg\\cli.js" $args\n#>\n',
          },
          [cli]: {},
        }),
      ),
    ).toBeUndefined();
  });

  it('前置命令（call 非 :find_dp0 / &&）、解释器 pre-args 与额外参数一律拒绝解包', () => {
    const cli = 'C:\\tools\\node_modules\\pkg\\cli.js';
    const exe = 'C:\\tools\\node_modules\\pkg\\agent.exe';
    const cases: Array<[string, string]> = [
      ['C:\\tools\\call.cmd', '@echo off\r\ncall "%~dp0\\setup.cmd"\r\n"%~dp0\\node_modules\\pkg\\cli.js" %*\r\n'],
      ['C:\\tools\\and.cmd', '@echo off\r\necho pre && "%~dp0\\node_modules\\pkg\\cli.js" %*\r\n'],
      ['C:\\tools\\node-prearg.cmd', 'node --max-old-space-size=4096 "%~dp0\\node_modules\\pkg\\cli.js" %*\r\n'],
      ['C:\\tools\\prog-prearg.cmd', 'SET "_prog=node"\r\n"%_prog%" --no-warnings "%~dp0\\node_modules\\pkg\\cli.js" %*\r\n'],
      ['C:\\tools\\exe-flag.cmd', '"%~dp0\\node_modules\\pkg\\agent.exe" --settings x %*\r\n'],
      ['C:\\tools\\trailing-and.cmd', '"%~dp0\\node_modules\\pkg\\cli.js" %* && echo done\r\n'],
      ['C:\\tools\\ps-prearg.ps1', '& "$PSScriptRoot\\node.exe" --no-warnings "$PSScriptRoot\\node_modules\\pkg\\cli.js" $args\n'],
      ['C:\\tools\\ps-precmd.ps1', 'Write-Host "starting"\n& "$PSScriptRoot\\node_modules\\pkg\\cli.js" $args\n'],
    ];
    for (const [shim, text] of cases) {
      const opts = windowsOptions({ [shim]: { text }, [cli]: {}, [exe]: {} });
      expect(unwrapPackageShim(shim, opts), shim).toBeUndefined();
    }
  });

  it('SET / SETX / if set / (set ...) / && set / ${env:...} / Set-Item Env: 均判为自定义环境', () => {
    expect(hasCustomShimEnvironment('SET dp0=%~dp0\r\nSET "_prog=node"\r\nSET NODE_PATH=x\r\n$env:PATHEXT=".EXE"\r\n${env:BASEDIR}="y"')).toBe(
      false,
    );
    expect(hasCustomShimEnvironment('rem SET FOO=bar\r\n:: SET BAZ=qux\r\n# $env:FOO="bar"')).toBe(false);
    expect(hasCustomShimEnvironment('\uFEFF$env:FOO=\'bar\'')).toBe(true);
    expect(hasCustomShimEnvironment('${env:ANTHROPIC_BASE_URL} = "https://proxy.example"')).toBe(true);
    expect(hasCustomShimEnvironment('Set-Item -Path "Env:\\MY_VAR" -Value "1"')).toBe(true);
    expect(hasCustomShimEnvironment('set-item env:FOO bar')).toBe(true);
    expect(hasCustomShimEnvironment('if "%A%"=="1" set FOO=bar')).toBe(true);
    expect(hasCustomShimEnvironment('(set FOO=bar)')).toBe(true);
    expect(hasCustomShimEnvironment('echo ok && set FOO=bar')).toBe(true);
    expect(hasCustomShimEnvironment('SETX FOO bar')).toBe(true);
    expect(hasCustomShimEnvironment('if defined X setx FOO bar')).toBe(true);
  });

  it('自定义环境 wrapper 拒解包且 .cmd 回落 shell:true、.ps1 回落 powershell.exe（不跳同目录 exe/cmd）', () => {
    const cli = 'C:\\tools\\node_modules\\pkg\\cli.js';
    const cmdShim = 'C:\\tools\\agent.cmd';
    const cmdFs = virtualFileSystem(
      {
        [cmdShim]: { text: 'if 1==1 set FOO=bar\r\n"%~dp0\\node_modules\\pkg\\cli.js" %*\r\n' },
        [cli]: {},
      },
      'win32',
    );
    const readSpy = vi.spyOn(cmdFs, 'readFile');
    const cmdOpts: CliResolveOptions = { env: { Path: 'C:\\tools', PATHEXT: '.CMD' }, platform: 'win32', fileSystem: cmdFs };
    expect(
      requiredEntry(
        resolveCliEntry(cmdShim, ['--flag'], {
          ...cmdOpts,
          fallbackJsLookup: () => cli,
        }),
      ),
    ).toMatchObject({ command: cmdShim, args: ['--flag'], shell: true, realPath: cmdShim, unwrapped: false });
    expect(readSpy).toHaveBeenCalledTimes(1);

    const psShim = 'C:\\tools\\agent.ps1';
    const psExe = 'C:\\tools\\agent.exe';
    const psCmd = 'C:\\tools\\agent.cmd';
    const psOpts = windowsOptions({
      [psShim]: { text: '${env:FOO}=\'bar\'\n& "$PSScriptRoot\\agent.exe" $args\n' },
      [psExe]: {},
      [psCmd]: { text: '"%~dp0\\node_modules\\pkg\\cli.js" %*\r\n' },
      'C:\\tools\\node_modules\\pkg\\cli.js': {},
    });
    expect(resolveCliEntry(psShim, ['--a'], { ...psOpts, unwrappedShimPolicy: 'reject' })).toBeUndefined();
    expect(requiredEntry(resolveCliEntry(psShim, ['--a', 'b c'], psOpts))).toEqual({
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psShim, '--a', 'b c'],
      label: `powershell ${psShim}`,
      shell: false,
      realPath: psShim,
      unwrapped: false,
    });
  });

  it('.ps1 同目录回退仅限纯净透传；含额外 flag 或前置命令时走 powershell.exe', () => {
    const cleanPs = 'C:\\tools\\clean.ps1';
    const cleanExe = 'C:\\tools\\clean.exe';
    const cleanCmd = 'C:\\tools\\clean.cmd';
    const cleanCli = 'C:\\tools\\node_modules\\pkg\\cli.js';
    const cleanOpts = windowsOptions({
      [cleanPs]: { text: '# clean passthrough\n& "$PSScriptRoot\\clean.exe" $args\n' },
      [cleanExe]: {},
    });
    expect(requiredEntry(resolveCliEntry(cleanPs, ['--arg'], cleanOpts))).toEqual({
      command: cleanExe,
      args: ['--arg'],
      label: cleanExe,
      shell: false,
      realPath: cleanExe,
      unwrapped: false,
    });

    // 当 .ps1 显式指向同名 .cmd（即使 .exe 也存在）时只按 .ps1 实际目标继续解析
    const psToCmdOpts = windowsOptions({
      [cleanPs]: { text: '& "$basedir/clean.cmd" $args\n' },
      [cleanExe]: {},
      [cleanCmd]: { text: '"%~dp0\\node_modules\\pkg\\cli.js" %*\r\n' },
      [cleanCli]: {},
    });
    expect(requiredEntry(resolveCliEntry(cleanPs, ['x'], { ...psToCmdOpts, nodeRuntime: '/node' }))).toMatchObject({
      command: '/node',
      args: [cleanCli, 'x'],
      shell: false,
      realPath: cleanCli,
      unwrapped: true,
    });

    const flagPs = 'C:\\tools\\flagged.ps1';
    const flagExe = 'C:\\tools\\flagged.exe';
    const flagOpts = windowsOptions({
      [flagPs]: { text: '& "$PSScriptRoot\\flagged.exe" --settings custom.json $args\n' },
      [flagExe]: {},
    });
    expect(resolveCliEntry(flagPs, [], { ...flagOpts, unwrappedShimPolicy: 'reject' })).toBeUndefined();
    expect(requiredEntry(resolveCliEntry(flagPs, ['--ok'], flagOpts))).toEqual({
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', flagPs, '--ok'],
      label: `powershell ${flagPs}`,
      shell: false,
      realPath: flagPs,
      unwrapped: false,
    });
  });

  it('符号链接指向不可解包 .cmd / .ps1 时按 realPath 分流（.cmd shell:true，.ps1 走 powershell.exe）', () => {
    const linkCmd = 'C:\\bin\\agent';
    const realCmd = 'C:\\tools\\agent.cmd';
    const cmdOpts = windowsOptions({
      [linkCmd]: { realpath: realCmd },
      [realCmd]: { text: 'SET CUSTOM=1\r\necho custom\r\n' },
    });
    expect(requiredEntry(resolveCliEntry(linkCmd, ['--v'], cmdOpts))).toEqual({
      command: realCmd,
      args: ['--v'],
      label: realCmd,
      shell: true,
      realPath: realCmd,
      unwrapped: false,
    });

    const linkPs1 = 'C:\\bin\\agent-ps';
    const realPs1 = 'C:\\tools\\agent.ps1';
    const psOpts = windowsOptions({
      [linkPs1]: { realpath: realPs1 },
      [realPs1]: { text: 'Write-Output "custom"\n' },
    });
    expect(requiredEntry(resolveCliEntry(linkPs1, ['--v'], psOpts))).toEqual({
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', realPs1, '--v'],
      label: `powershell ${realPs1}`,
      shell: false,
      realPath: realPs1,
      unwrapped: false,
    });
  });

  it('resolveExplicitCliTarget 剥离首尾引号、补全 Windows 无后缀路径、区分缺失裸命令与缺失路径', () => {
    const opts = windowsOptions({
      'C:\\Program Files\\agent\\tool.exe': {},
      'C:\\bin\\mytool.cmd': {},
    });
    expect(resolveExplicitCliTarget('  "C:\\Program Files\\agent\\tool.exe"  ', opts)).toEqual({
      kind: 'file',
      path: 'C:\\Program Files\\agent\\tool.exe',
    });
    expect(resolveExplicitCliTarget('C:\\Program Files\\agent\\tool', opts)).toEqual({
      kind: 'file',
      path: 'C:\\Program Files\\agent\\tool.exe',
    });
    expect(resolveExplicitCliTarget('mytool', { ...opts, env: { Path: 'C:\\bin', PATHEXT: '.EXE;.CMD' } })).toEqual({
      kind: 'file',
      path: 'C:\\bin\\mytool.cmd',
    });
    expect(resolveExplicitCliTarget('missing-alias', opts)).toEqual({
      kind: 'missing',
      path: 'missing-alias',
      bare: true,
    });
    expect(resolveExplicitCliTarget('C:\\missing\\tool.exe', opts)).toEqual({
      kind: 'missing',
      path: 'C:\\missing\\tool.exe',
      bare: false,
    });
    expect(resolveExplicitCliTarget('   ', opts)).toBeUndefined();
  });

  it('resolveExplicitCliTarget 在 macOS/POSIX 展开 ~ 与 ~/ 前缀', () => {
    const fileSystem = virtualFileSystem({ '/Users/alice/bin/claude': {} }, 'darwin');
    expect(
      resolveExplicitCliTarget('~/bin/claude', {
        platform: 'darwin',
        env: { HOME: '/Users/alice' },
        fileSystem,
      }),
    ).toEqual({
      kind: 'file',
      path: '/Users/alice/bin/claude',
    });
    expect(
      resolveExplicitCliTarget('~/bin/missing-cli', {
        platform: 'darwin',
        env: { HOME: '/Users/alice' },
        fileSystem,
      }),
    ).toEqual({
      kind: 'missing',
      path: '/Users/alice/bin/missing-cli',
      bare: false,
    });
  });
});

describe('当前 OS 真实 spawn 参数保真', () => {
  it('多行、空格、shell 元字符与末尾 resume 逐字节到达 process.argv', async () => {
    const root = tempDir();
    const entry = join(root, 'argv.cjs');
    writeFileSync(entry, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n", 'utf8');
    const prompt = 'first paragraph\n\nsecond paragraph with spaces $(id) `id` ; & | %PATH% "quoted"';
    const session = 'session id with spaces';
    const args = ['--append-system-prompt', prompt, '--resume', session];
    const spec = requiredEntry(resolveCliEntry(entry, args, { nodeRuntime: process.execPath }));
    expect(spec.shell).toBe(false);

    const seen = await new Promise<string[]>((resolve, reject) => {
      const child = spawn(spec.command, spec.args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => (stdout += chunk));
      child.stderr.on('data', (chunk: string) => (stderr += chunk));
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code !== 0) reject(new Error(`child exited ${code}: ${stderr}`));
        else resolve(JSON.parse(stdout) as string[]);
      });
    });
    expect(seen).toEqual(args);
    expect(seen[1]).toBe(prompt);
    expect(seen.slice(-2)).toEqual(['--resume', session]);
  });
});
