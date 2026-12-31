import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  findSensitiveCustomAcpArg,
  isForbiddenCustomAcpEnvKey,
  isValidCustomAcpProfileId,
} from '@shared/customAcp';
import {
  BUILT_IN_ENGINE_EXCLUDED_COMMANDS,
  CUSTOM_ACP_CATALOG_PRESETS,
} from '@shared/customAcpCatalog';
import { BUILT_IN_ENGINE_IDS } from '@shared/engines';
import { discoverLocalCustomAcp } from './discoverCustomAcp';

function makeExe(dir: string, name: string, body = '#!/bin/sh\nexit 0\n'): string {
  const full = join(dir, name);
  writeFileSync(full, body, 'utf8');
  if (process.platform !== 'win32') chmodSync(full, 0o755);
  return full;
}

describe('CUSTOM_ACP_CATALOG_PRESETS 目录卫生', () => {
  it('零内置 8 引擎冲突、零 npx/uvx、零敏感参数或黑名单 env', () => {
    const seenIds = new Set<string>();
    const builtInIds = new Set<string>(BUILT_IN_ENGINE_IDS);
    for (const preset of CUSTOM_ACP_CATALOG_PRESETS) {
      expect(seenIds.has(preset.id), `duplicate id: ${preset.id}`).toBe(false);
      seenIds.add(preset.id);
      expect(builtInIds.has(preset.id), `built-in collision: ${preset.id}`).toBe(false);
      expect(isValidCustomAcpProfileId(preset.id), `invalid id: ${preset.id}`).toBe(true);
      expect(preset.commands.length).toBeGreaterThan(0);
      for (const cmd of preset.commands) {
        expect(cmd).not.toBe('npx');
        expect(cmd).not.toBe('uvx');
        expect(BUILT_IN_ENGINE_EXCLUDED_COMMANDS.has(cmd.toLowerCase()), `excluded cmd: ${cmd}`).toBe(false);
      }
      expect(findSensitiveCustomAcpArg(preset.args), `sensitive arg in ${preset.id}`).toBeUndefined();
      if (preset.defaultEnv) {
        for (const key of Object.keys(preset.defaultEnv)) {
          expect(isForbiddenCustomAcpEnvKey(key), `forbidden env ${key} in ${preset.id}`).toBe(false);
        }
      }
    }
  });
});

describe('discoverLocalCustomAcp 本机只读自动发现', () => {
  let rootDir: string;

  beforeEach(() => {
    // realpath：Windows 的 tmpdir() 可能给 8.3 短名（RUNNER~1），发现侧会实解析，
    // 不先归一化会让「产品输出 vs 测试期望」在同一目录上判成两个字符串。
    rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-acp-discover-')));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('按优先级发现预设 CLI、第二梯队、启发式 *-acp，并排除内置引擎相关命令', async () => {
    const binDir = join(rootDir, 'bin');
    const altDir = join(rootDir, 'alt');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(altDir, { recursive: true });

    // Qoder 双命令同时存在时优先 qoderclicn
    const qoderCn = makeExe(binDir, 'qoderclicn');
    makeExe(altDir, 'qodercli');
    // 第二梯队专用包装器
    makeExe(binDir, 'amp-acp');
    // 启发式匹配
    makeExe(binDir, 'my-custom-acp');
    // 内置引擎 ACP 包装器必须被排除
    makeExe(binDir, 'claude-acp');
    makeExe(binDir, 'codex-acp');
    makeExe(binDir, 'agy_acp_server');
    // 非可执行文件应忽略
    const nonExec = join(binDir, 'fake-acp');
    writeFileSync(nonExec, 'not executable', 'utf8');
    if (process.platform !== 'win32') chmodSync(nonExec, 0o644);

    const res = await discoverLocalCustomAcp({
      env: { PATH: binDir },
      extraDirs: [altDir],
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: process.platform === 'win32' ? 'win32' : 'linux',
    });

    const ids = res.items.map((item) => item.id);
    expect(ids).toContain('qoder-cli');
    expect(ids).toContain('amp-acp');
    expect(ids).toContain('my-custom-acp');

    const qoder = res.items.find((item) => item.id === 'qoder-cli')!;
    expect(qoder.kind).toBe('popular');
    expect(qoder.commandName).toBe('qoderclicn');
    expect(qoder.commandPath).toBe(qoderCn);
    expect(qoder.args).toEqual(['--acp']);
    expect(qoder.runnable).toBe(true);
    expect(qoder.alreadyAdded).toBe(false);

    const amp = res.items.find((item) => item.id === 'amp-acp')!;
    expect(amp.kind).toBe('registry');
    expect(amp.args).toEqual([]);

    const heuristic = res.items.find((item) => item.id === 'my-custom-acp')!;
    expect(heuristic.kind).toBe('heuristic');
    expect(heuristic.args).toEqual([]);

    // 内置 8 引擎绝不误现
    expect(res.items.some((item) => ['claude-acp', 'codex-acp', 'agy_acp_server'].includes(item.commandName))).toBe(false);
    if (process.platform !== 'win32') {
      expect(res.items.some((item) => item.commandName === 'fake-acp')).toBe(false);
    }
  });

  it('按 id / 裸命令 / 绝对路径准确标记 alreadyAdded', async () => {
    const binDir = join(rootDir, 'bin');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(binDir, { recursive: true });
    makeExe(binDir, 'codebuddy');
    const goosePath = makeExe(binDir, 'goose');
    makeExe(binDir, 'devin');

    const res = await discoverLocalCustomAcp({
      env: { PATH: binDir },
      skipFallbackDirs: true,
      existingProfiles: [
        { id: 'my-cb', command: 'codebuddy' },
        { id: 'my-goose', command: goosePath },
      ],
      platform: process.platform === 'win32' ? 'win32' : 'linux',
    });

    const cb = res.items.find((item) => item.id === 'codebuddy')!;
    const goose = res.items.find((item) => item.id === 'goose')!;
    const devin = res.items.find((item) => item.id === 'devin')!;
    expect(cb.alreadyAdded).toBe(true);
    expect(cb.existingProfileId).toBe('my-cb');
    expect(goose.alreadyAdded).toBe(true);
    expect(goose.existingProfileId).toBe('my-goose');
    expect(devin.alreadyAdded).toBe(false);
  });

  it('Windows 复杂 shim 无法安全解包时如实标注 runnable: false 与 shim-unwrapped-rejected', async () => {
    const binDir = join(rootDir, 'winbin');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(binDir, { recursive: true });
    // 包含自定义 SET 环境变量的 .cmd shim 会被 strictShimUnwrap / hasCustomShimEnvironment 拒绝
    writeFileSync(
      join(binDir, 'codebuddy.cmd'),
      '@echo off\r\nSET SECRET_FLAG=1\r\nnode "%~dp0\\cli.js" %*\r\n',
      'utf8',
    );

    const res = await discoverLocalCustomAcp({
      env: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });

    const cb = res.items.find((item) => item.id === 'codebuddy');
    expect(cb).toBeDefined();
    expect(cb!.runnable).toBe(false);
    expect(cb!.issue).toBe('shim-unwrapped-rejected');
  });

  it('Grok Build 排除同名不兼容包 @vibe-kit/grok-cli，命中官方 @xai-official/grok 或官方原生 grok 二进制', async () => {
    const { mkdirSync } = await import('node:fs');
    const npmDir = join(rootDir, 'npm');
    const vibePkgDir = join(npmDir, 'node_modules', '@vibe-kit', 'grok-cli');
    mkdirSync(join(vibePkgDir, 'dist'), { recursive: true });
    writeFileSync(join(vibePkgDir, 'package.json'), JSON.stringify({ name: '@vibe-kit/grok-cli', version: '0.0.34' }), 'utf8');
    writeFileSync(join(vibePkgDir, 'dist', 'index.js'), '// no acp\n', 'utf8');
    writeFileSync(
      join(npmDir, 'grok.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@vibe-kit\\grok-cli\\dist\\index.js" %*\r\n',
      'utf8',
    );

    // 仅有 @vibe-kit/grok-cli 时不得误识别为 Grok Build
    const onlyVibe = await discoverLocalCustomAcp({
      env: { PATH: npmDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(onlyVibe.items.find((item) => item.id === 'grok')).toBeUndefined();

    // 后续 PATH 中存在官方原生 grok.exe 时应跳过 @vibe-kit/grok-cli 并命中官方二进制
    const officialBin = join(rootDir, 'official-grok');
    mkdirSync(officialBin, { recursive: true });
    const nativeGrok = makeExe(officialBin, 'grok.exe', 'MZ');
    const withOfficial = await discoverLocalCustomAcp({
      env: { PATH: `${npmDir};${officialBin}`, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    const grokNative = withOfficial.items.find((item) => item.id === 'grok');
    expect(grokNative).toBeDefined();
    expect(grokNative!.commandPath).toBe(nativeGrok);

    // 官方 npm 包 @xai-official/grok 应正常匹配
    const xaiNpmDir = join(rootDir, 'xai-npm');
    const xaiPkgDir = join(xaiNpmDir, 'node_modules', '@xai-official', 'grok');
    mkdirSync(join(xaiPkgDir, 'dist'), { recursive: true });
    writeFileSync(join(xaiPkgDir, 'package.json'), JSON.stringify({ name: '@xai-official/grok', version: '1.0.0' }), 'utf8');
    writeFileSync(join(xaiPkgDir, 'dist', 'cli.js'), '// acp\n', 'utf8');
    writeFileSync(
      join(xaiNpmDir, 'grok.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@xai-official\\grok\\dist\\cli.js" %*\r\n',
      'utf8',
    );
    const withXaiNpm = await discoverLocalCustomAcp({
      env: { PATH: xaiNpmDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(withXaiNpm.items.find((item) => item.id === 'grok')?.runnable).toBe(true);
  });

  it('MiniMax Code 存在随附 Node 运行时时在发现结果透出 detectedNodeRuntime', async () => {
    const { mkdirSync } = await import('node:fs');
    const minimaxRoot = join(rootDir, '.minimax-code');
    const pkgDir = join(minimaxRoot, 'node_modules', '@minimax-ai', 'code', 'dist');
    const runtimeDir = join(minimaxRoot, 'runtime', 'node-v22.19.0-win-x64');
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(pkgDir, 'cli.js'), '// minimax\n', 'utf8');
    const bundledNode = makeExe(runtimeDir, 'node.exe', 'MZ');
    writeFileSync(
      join(minimaxRoot, 'mcode.cmd'),
      '@ECHO off\r\nnode "%~dp0\\node_modules\\@minimax-ai\\code\\dist\\cli.js" %*\r\n',
      'utf8',
    );

    const res = await discoverLocalCustomAcp({
      env: { PATH: minimaxRoot, PATHEXT: '.EXE;.CMD' },
      homeDir: rootDir,
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    const mcode = res.items.find((item) => item.id === 'mcode');
    expect(mcode).toBeDefined();
    expect(mcode!.runnable).toBe(true);
    expect(mcode!.detectedNodeRuntime).toBe(bundledNode);
  });

  it('Muse Code 通过真实 ACP 适配器发现（含 ~/.cargo/bin 回退），忽略裸 muse 与无关同名 npm 包', async () => {
    const { mkdirSync } = await import('node:fs');

    // 1) 裸 muse 只说 MSP（muse serve），绝不得被误识别为 ACP；.cargo/bin 下的原生 muse-acp 应自动命中
    const fakeHome = join(rootDir, 'home');
    const cargoBin = join(fakeHome, '.cargo', 'bin');
    const localBin = join(fakeHome, '.local', 'bin');
    mkdirSync(cargoBin, { recursive: true });
    mkdirSync(localBin, { recursive: true });
    makeExe(localBin, 'muse');
    const onlyBareMuse = await discoverLocalCustomAcp({
      env: { PATH: localBin },
      homeDir: fakeHome,
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: process.platform === 'win32' ? 'win32' : 'linux',
    });
    expect(onlyBareMuse.items.find((item) => item.id === 'muse')).toBeUndefined();

    const cargoMuseAcp = makeExe(cargoBin, 'muse-acp');
    const fromCargoFallback = await discoverLocalCustomAcp({
      env: { PATH: '' },
      homeDir: fakeHome,
      skipFallbackDirs: false,
      existingProfiles: [],
      platform: process.platform === 'win32' ? 'win32' : 'linux',
    });
    const nativeMuse = fromCargoFallback.items.find((item) => item.id === 'muse');
    expect(nativeMuse).toBeDefined();
    expect(nativeMuse!.kind).toBe('popular');
    expect(nativeMuse!.commandName).toBe('muse-acp');
    expect(nativeMuse!.commandPath).toBe(cargoMuseAcp);
    expect(nativeMuse!.args).toEqual([]);
    expect(nativeMuse!.runnable).toBe(true);

    // 2) 不相关同名 npm 包 muse-acp 必须跳过
    const badNpmDir = join(rootDir, 'bad-muse-npm');
    const badPkgDir = join(badNpmDir, 'node_modules', 'muse-acp');
    mkdirSync(join(badPkgDir, 'bin'), { recursive: true });
    writeFileSync(join(badPkgDir, 'package.json'), JSON.stringify({ name: 'muse-acp', version: '0.0.1' }), 'utf8');
    writeFileSync(join(badPkgDir, 'bin', 'cli.js'), '// unrelated\n', 'utf8');
    writeFileSync(
      join(badNpmDir, 'muse-acp.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\muse-acp\\bin\\cli.js" %*\r\n',
      'utf8',
    );
    const withBadNpm = await discoverLocalCustomAcp({
      env: { PATH: badNpmDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(withBadNpm.items.find((item) => item.id === 'muse')).toBeUndefined();

    // 3) 官方 npm 适配器 @brokkai/muse-acp 与 @bex-co/muse-code-acp 均应正常匹配
    const brokkaiDir = join(rootDir, 'brokkai-npm');
    const brokkaiPkgDir = join(brokkaiDir, 'node_modules', '@brokkai', 'muse-acp');
    mkdirSync(join(brokkaiPkgDir, 'bin'), { recursive: true });
    writeFileSync(join(brokkaiPkgDir, 'package.json'), JSON.stringify({ name: '@brokkai/muse-acp', version: '0.29.0' }), 'utf8');
    writeFileSync(join(brokkaiPkgDir, 'bin', 'muse-acp.cjs'), '// acp\n', 'utf8');
    writeFileSync(
      join(brokkaiDir, 'muse-acp.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@brokkai\\muse-acp\\bin\\muse-acp.cjs" %*\r\n',
      'utf8',
    );
    const withBrokkai = await discoverLocalCustomAcp({
      env: { PATH: brokkaiDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(withBrokkai.items.find((item) => item.id === 'muse')?.runnable).toBe(true);
    expect(withBrokkai.items.find((item) => item.id === 'muse')?.commandName).toBe('muse-acp');

    const bexDir = join(rootDir, 'bex-npm');
    const bexPkgDir = join(bexDir, 'node_modules', '@bex-co', 'muse-code-acp');
    mkdirSync(join(bexPkgDir, 'dist'), { recursive: true });
    writeFileSync(join(bexPkgDir, 'package.json'), JSON.stringify({ name: '@bex-co/muse-code-acp', version: '0.11.0' }), 'utf8');
    writeFileSync(join(bexPkgDir, 'dist', 'index.js'), '// acp\n', 'utf8');
    writeFileSync(
      join(bexDir, 'muse-code-acp.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@bex-co\\muse-code-acp\\dist\\index.js" %*\r\n',
      'utf8',
    );
    const withBex = await discoverLocalCustomAcp({
      env: { PATH: bexDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(withBex.items.find((item) => item.id === 'muse')?.runnable).toBe(true);
    expect(withBex.items.find((item) => item.id === 'muse')?.commandName).toBe('muse-code-acp');
  });

  it('无扩展名 #!/usr/bin/env node 的 npm shim 可安全解包并探测随附 Node；复杂 shim 仍拒绝但透出 suggestedPath', async () => {
    const { mkdirSync } = await import('node:fs');
    const npmDir = join(rootDir, 'extless-npm');
    const grokPkgDir = join(npmDir, 'node_modules', '@xai-official', 'grok');
    const cbPkgDir = join(npmDir, 'node_modules', '@tencent-ai', 'codebuddy-code');
    const clinePkgDir = join(npmDir, 'node_modules', 'cline');
    mkdirSync(join(grokPkgDir, 'bin'), { recursive: true });
    mkdirSync(join(cbPkgDir, 'bin'), { recursive: true });
    mkdirSync(join(clinePkgDir, 'bin'), { recursive: true });
    mkdirSync(join(npmDir, 'runtime'), { recursive: true });
    const bundledNode = makeExe(join(npmDir, 'runtime'), 'node.exe', 'MZ');

    writeFileSync(join(grokPkgDir, 'package.json'), JSON.stringify({ name: '@xai-official/grok', version: '1.0.0' }), 'utf8');
    const grokEntry = join(grokPkgDir, 'bin', 'grok');
    writeFileSync(grokEntry, '#!/usr/bin/env node\nconsole.log("grok");\n', 'utf8');
    writeFileSync(
      join(npmDir, 'grok.cmd'),
      '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\@xai-official\\grok\\bin\\grok" %*\r\n',
      'utf8',
    );

    writeFileSync(join(cbPkgDir, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: '1.0.0' }), 'utf8');
    const cbEntry = join(cbPkgDir, 'bin', 'codebuddy');
    writeFileSync(cbEntry, '#!/usr/bin/env node\nconsole.log("cb");\n', 'utf8');
    writeFileSync(
      join(npmDir, 'codebuddy.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n',
      'utf8',
    );

    // 复杂 shim（含自定义 SET）仍被拒绝，但 prefill 候选 suggestedPath 指向底层真实入口
    writeFileSync(join(clinePkgDir, 'package.json'), JSON.stringify({ name: 'cline', version: '1.0.0' }), 'utf8');
    const clineEntry = join(clinePkgDir, 'bin', 'cline');
    writeFileSync(clineEntry, '#!/usr/bin/env node\nconsole.log("cline");\n', 'utf8');
    writeFileSync(
      join(npmDir, 'cline.cmd'),
      '@ECHO off\r\nSET CUSTOM_FLAG=1\r\nnode "%~dp0\\node_modules\\cline\\bin\\cline" %*\r\n',
      'utf8',
    );

    const res = await discoverLocalCustomAcp({
      env: { PATH: npmDir, PATHEXT: '.EXE;.CMD' },
      homeDir: rootDir,
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });

    const grok = res.items.find((item) => item.id === 'grok')!;
    expect(grok.runnable).toBe(true);
    expect(grok.resolvedPath).toBe(grokEntry);
    expect(grok.detectedNodeRuntime).toBe(bundledNode);

    const cb = res.items.find((item) => item.id === 'codebuddy')!;
    expect(cb.runnable).toBe(true);
    expect(cb.resolvedPath).toBe(cbEntry);
    expect(cb.detectedNodeRuntime).toBe(bundledNode);

    const cline = res.items.find((item) => item.id === 'cline')!;
    expect(cline.runnable).toBe(false);
    expect(cline.issue).toBe('shim-unwrapped-rejected');
    expect(cline.resolvedPath).toBeUndefined();
    expect(cline.suggestedPath).toBe(clineEntry);
  });

  it('GitHub Copilot 对 VS Code copilot-shim 降权（含软链真实路径）：有真实 CLI 时优先真实 CLI，仅转发器时标 runnable:false 且不透出 suggestedPath', async () => {
    const { mkdirSync, symlinkSync } = await import('node:fs');
    const shimDir = join(rootDir, 'Microsoft VS Code', 'bin', 'copilot-shim');
    const realDir = join(rootDir, 'real-copilot');
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(realDir, { recursive: true });
    const shimBin = makeExe(shimDir, 'copilot.exe', 'MZ');

    const onlyShim = await discoverLocalCustomAcp({
      env: { PATH: shimDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    const fallbackItem = onlyShim.items.find((item) => item.id === 'copilot');
    expect(fallbackItem).toBeDefined();
    expect(fallbackItem!.commandPath).toBe(shimBin);
    expect(fallbackItem!.deprioritizedForwarder).toBe(true);
    expect(fallbackItem!.runnable).toBe(false);
    expect(fallbackItem!.suggestedPath).toBeUndefined();
    expect(fallbackItem!.detectedNodeRuntime).toBeUndefined();
    expect(fallbackItem!.note).toContain('npm i -g @github/copilot');
    expect(fallbackItem!.note).toContain('install-copilot-cli');
    expect(fallbackItem!.note).not.toMatch(/run `?copilot`? in/i);

    const realBin = makeExe(realDir, 'copilot.exe', 'MZ');
    const withReal = await discoverLocalCustomAcp({
      env: { PATH: `${shimDir};${realDir}`, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    const realItem = withReal.items.find((item) => item.id === 'copilot');
    expect(realItem).toBeDefined();
    expect(realItem!.commandPath).toBe(realBin);
    expect(realItem!.runnable).toBe(true);
    expect(realItem!.deprioritizedForwarder).toBeUndefined();

    // POSIX：原始路径不含 copilot-shim、但软链真实路径落在 copilot-shim 下时同样识别为转发器
    if (process.platform !== 'win32') {
      const linkDir = join(rootDir, 'usr-bin-like');
      mkdirSync(linkDir, { recursive: true });
      const posixShim = makeExe(shimDir, 'copilot');
      symlinkSync(posixShim, join(linkDir, 'copilot'));
      const symOnly = await discoverLocalCustomAcp({
        env: { PATH: linkDir },
        skipFallbackDirs: true,
        existingProfiles: [],
        platform: 'linux',
      });
      const symItem = symOnly.items.find((item) => item.id === 'copilot');
      expect(symItem?.deprioritizedForwarder).toBe(true);
      expect(symItem?.runnable).toBe(false);
      expect(symItem?.resolvedPath).toBe(posixShim);
    }
  });

  it('启发层自动折叠与已命中预设同属一个 npm 包根的并列 *-acp / *-acp-server 入口（保留独立包、不同安装根、不可运行预设及已配置并列状态）', async () => {
    const { mkdirSync } = await import('node:fs');

    // 1) Windows npm shim 布局：codebuddy 与 codebuddy-acp-server 同属 @tencent-ai/codebuddy-code
    const winNpmDir = join(rootDir, 'cb-win-npm');
    const winCbPkgDir = join(winNpmDir, 'node_modules', '@tencent-ai', 'codebuddy-code');
    const winOtherPkgDir = join(winNpmDir, 'node_modules', 'other-agent');
    mkdirSync(join(winCbPkgDir, 'bin'), { recursive: true });
    mkdirSync(join(winOtherPkgDir, 'bin'), { recursive: true });
    writeFileSync(join(winCbPkgDir, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: '2.192.0' }), 'utf8');
    const winCbEntry = join(winCbPkgDir, 'bin', 'codebuddy');
    writeFileSync(winCbEntry, '#!/usr/bin/env node\nconsole.log("cb");\n', 'utf8');
    writeFileSync(join(winCbPkgDir, 'bin', 'codebuddy-acp-server'), '#!/usr/bin/env node\nconsole.log("cb-acp");\n', 'utf8');
    writeFileSync(join(winNpmDir, 'codebuddy.cmd'), '@ECHO off\r\n"%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n', 'utf8');
    writeFileSync(
      join(winNpmDir, 'codebuddy-acp-server.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy-acp-server" %*\r\n',
      'utf8',
    );
    // 不同 npm 包的 *-acp-server 仍应保留
    writeFileSync(join(winOtherPkgDir, 'package.json'), JSON.stringify({ name: 'other-agent', version: '1.0.0' }), 'utf8');
    writeFileSync(join(winOtherPkgDir, 'bin', 'other-acp-server'), '#!/usr/bin/env node\nconsole.log("other");\n', 'utf8');
    writeFileSync(join(winNpmDir, 'other-acp-server.cmd'), '@ECHO off\r\n"%~dp0\\node_modules\\other-agent\\bin\\other-acp-server" %*\r\n', 'utf8');

    const winRes = await discoverLocalCustomAcp({
      env: { PATH: winNpmDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    const winCb = winRes.items.find((item) => item.id === 'codebuddy');
    expect(winCb?.commandPath).toBe(join(winNpmDir, 'codebuddy.cmd'));
    expect(winCb?.resolvedPath).toBe(winCbEntry);
    expect(winCb?.runnable).toBe(true);
    expect(winRes.items.find((item) => item.commandName === 'codebuddy-acp-server')).toBeUndefined();
    expect(winRes.items.find((item) => item.commandName === 'other-acp-server')?.kind).toBe('heuristic');

    // 1b) 若用户此前已添加 codebuddy-acp-server，折叠后应把 alreadyAdded 关联回预设卡片
    const withExistingSibling = await discoverLocalCustomAcp({
      env: { PATH: winNpmDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [{ id: 'my-cb-sibling', command: join(winNpmDir, 'codebuddy-acp-server.cmd') }],
      platform: 'win32',
    });
    const linkedPreset = withExistingSibling.items.find((item) => item.id === 'codebuddy');
    expect(linkedPreset?.alreadyAdded).toBe(true);
    expect(linkedPreset?.existingProfileId).toBe('my-cb-sibling');
    expect(withExistingSibling.items.find((item) => item.commandName === 'codebuddy-acp-server')).toBeUndefined();

    // 2) 预设 shim 不可运行（如含自定义 SET）或拒绝的 pnpm/.bin shim 时，绝不隐藏可运行的并列或无关启发入口
    const rejDir = join(rootDir, 'cb-rejected-preset');
    const rejCbPkg = join(rejDir, 'node_modules', '.pnpm', '@tencent-ai+codebuddy-code@2.192.0', 'node_modules', '@tencent-ai', 'codebuddy-code');
    const otherPnpmPkg = join(rejDir, 'node_modules', '.pnpm', 'other-pkg@1.0.0', 'node_modules', 'other-pkg');
    mkdirSync(join(rejCbPkg, 'bin'), { recursive: true });
    mkdirSync(join(otherPnpmPkg, 'bin'), { recursive: true });
    writeFileSync(join(rejCbPkg, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: '2.192.0' }), 'utf8');
    writeFileSync(join(rejCbPkg, 'bin', 'codebuddy'), '#!/usr/bin/env node\nconsole.log("cb");\n', 'utf8');
    writeFileSync(join(rejCbPkg, 'bin', 'codebuddy-acp-server'), '#!/usr/bin/env node\nconsole.log("cb-acp");\n', 'utf8');
    writeFileSync(
      join(rejDir, 'codebuddy.cmd'),
      '@ECHO off\r\nSET CUSTOM_FLAG=1\r\nnode "%~dp0\\node_modules\\.pnpm\\@tencent-ai+codebuddy-code@2.192.0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n',
      'utf8',
    );
    writeFileSync(
      join(rejDir, 'codebuddy-acp-server.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\.pnpm\\@tencent-ai+codebuddy-code@2.192.0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy-acp-server" %*\r\n',
      'utf8',
    );
    writeFileSync(join(otherPnpmPkg, 'package.json'), JSON.stringify({ name: 'other-pkg', version: '1.0.0' }), 'utf8');
    writeFileSync(join(otherPnpmPkg, 'bin', 'other-pnpm-acp'), '#!/usr/bin/env node\nconsole.log("other");\n', 'utf8');
    writeFileSync(
      join(rejDir, 'other-pnpm-acp.cmd'),
      '@ECHO off\r\nSET OTHER_FLAG=1\r\nnode "%~dp0\\node_modules\\.pnpm\\other-pkg@1.0.0\\node_modules\\other-pkg\\bin\\other-pnpm-acp" %*\r\n',
      'utf8',
    );
    const rejRes = await discoverLocalCustomAcp({
      env: { PATH: rejDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(rejRes.items.find((item) => item.id === 'codebuddy')?.runnable).toBe(false);
    expect(rejRes.items.find((item) => item.commandName === 'codebuddy-acp-server')?.runnable).toBe(true);
    expect(rejRes.items.find((item) => item.commandName === 'other-pnpm-acp')?.kind).toBe('heuristic');

    // 3) 不同安装前缀下同包名的并列入口不误折叠
    const secondPrefixDir = join(rootDir, 'cb-second-prefix');
    const secondCbPkg = join(secondPrefixDir, 'node_modules', '@tencent-ai', 'codebuddy-code');
    mkdirSync(join(secondCbPkg, 'bin'), { recursive: true });
    writeFileSync(join(secondCbPkg, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: '2.192.0' }), 'utf8');
    writeFileSync(join(secondCbPkg, 'bin', 'codebuddy-acp-server'), '#!/usr/bin/env node\nconsole.log("cb-acp");\n', 'utf8');
    writeFileSync(
      join(secondPrefixDir, 'codebuddy-acp-server.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy-acp-server" %*\r\n',
      'utf8',
    );
    const crossPrefixRes = await discoverLocalCustomAcp({
      env: { PATH: `${winNpmDir};${secondPrefixDir}`, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(crossPrefixRes.items.find((item) => item.commandName === 'codebuddy-acp-server')?.commandPath).toBe(
      join(secondPrefixDir, 'codebuddy-acp-server.cmd'),
    );

    // 4) 仅有 codebuddy-acp-server（无 preset 主入口）时仍应作为启发候选回落发现
    const onlySiblingDir = join(rootDir, 'cb-only-sibling');
    const onlySiblingPkgDir = join(onlySiblingDir, 'node_modules', '@tencent-ai', 'codebuddy-code');
    mkdirSync(join(onlySiblingPkgDir, 'bin'), { recursive: true });
    writeFileSync(join(onlySiblingPkgDir, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: '2.192.0' }), 'utf8');
    writeFileSync(join(onlySiblingPkgDir, 'bin', 'codebuddy-acp-server'), '#!/usr/bin/env node\nconsole.log("cb-acp");\n', 'utf8');
    writeFileSync(
      join(onlySiblingDir, 'codebuddy-acp-server.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy-acp-server" %*\r\n',
      'utf8',
    );

    const onlySiblingRes = await discoverLocalCustomAcp({
      env: { PATH: onlySiblingDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(onlySiblingRes.items.find((item) => item.commandName === 'codebuddy-acp-server')?.kind).toBe('heuristic');

    // 5) Windows 工具链环境变量覆盖（BUN_INSTALL / CARGO_HOME / VOLTA_HOME / PNPM_HOME / NPM_CONFIG_PREFIX）
    const envRoot = join(rootDir, 'win-env-tools');
    const bunDir = join(envRoot, 'bun');
    const cargoDir = join(envRoot, 'cargo');
    const voltaDir = join(envRoot, 'volta');
    const pnpmEnvDir = join(envRoot, 'pnpm');
    const npmPrefixDir = join(envRoot, 'npm-prefix');
    mkdirSync(join(bunDir, 'bin'), { recursive: true });
    mkdirSync(join(cargoDir, 'bin'), { recursive: true });
    mkdirSync(join(voltaDir, 'bin'), { recursive: true });
    mkdirSync(pnpmEnvDir, { recursive: true });
    mkdirSync(npmPrefixDir, { recursive: true });
    const bunHit = makeExe(join(bunDir, 'bin'), 'bun-env-acp.exe', 'MZ');
    const cargoHit = makeExe(join(cargoDir, 'bin'), 'cargo-env-acp.exe', 'MZ');
    const voltaHit = makeExe(join(voltaDir, 'bin'), 'volta-env-acp.exe', 'MZ');
    const pnpmHit = makeExe(pnpmEnvDir, 'pnpm-env-acp.exe', 'MZ');
    const npmHit = makeExe(npmPrefixDir, 'npm-env-acp.exe', 'MZ');
    const winEnvRes = await discoverLocalCustomAcp({
      env: {
        PATH: '',
        PATHEXT: '.EXE;.CMD',
        BUN_INSTALL: bunDir,
        CARGO_HOME: cargoDir,
        VOLTA_HOME: voltaDir,
        PNPM_HOME: pnpmEnvDir,
        NPM_CONFIG_PREFIX: npmPrefixDir,
      },
      homeDir: join(envRoot, 'empty-home'),
      skipFallbackDirs: false,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(winEnvRes.items.find((item) => item.commandName === 'bun-env-acp')?.commandPath).toBe(bunHit);
    expect(winEnvRes.items.find((item) => item.commandName === 'cargo-env-acp')?.commandPath).toBe(cargoHit);
    expect(winEnvRes.items.find((item) => item.commandName === 'volta-env-acp')?.commandPath).toBe(voltaHit);
    expect(winEnvRes.items.find((item) => item.commandName === 'pnpm-env-acp')?.commandPath).toBe(pnpmHit);
    expect(winEnvRes.items.find((item) => item.commandName === 'npm-env-acp')?.commandPath).toBe(npmHit);
  });

  it.skipIf(process.platform === 'win32')('POSIX symlink 布局折叠同包并列 *-acp-server 且保留独立与仅存启发入口', async () => {
    const { mkdirSync, symlinkSync } = await import('node:fs');
    const posixRoot = join(rootDir, 'posix-global');
    const binDir = join(posixRoot, 'bin');
    const cbPkgDir = join(posixRoot, 'lib', 'node_modules', '@tencent-ai', 'codebuddy-code');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(cbPkgDir, 'bin'), { recursive: true });
    writeFileSync(join(cbPkgDir, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: '2.192.0' }), 'utf8');
    const posixCbReal = makeExe(join(cbPkgDir, 'bin'), 'codebuddy', '#!/usr/bin/env node\nconsole.log("cb");\n');
    makeExe(join(cbPkgDir, 'bin'), 'codebuddy-acp-server', '#!/usr/bin/env node\nconsole.log("cb-acp");\n');
    symlinkSync('../lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy', join(binDir, 'codebuddy'));
    symlinkSync(
      '../lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy-acp-server',
      join(binDir, 'codebuddy-acp-server'),
    );
    makeExe(binDir, 'standalone-acp');

    const posixRes = await discoverLocalCustomAcp({
      env: { PATH: binDir },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'linux',
    });
    const posixCb = posixRes.items.find((item) => item.id === 'codebuddy');
    expect(posixCb?.commandPath).toBe(join(binDir, 'codebuddy'));
    expect(posixCb?.resolvedPath).toBe(posixCbReal);
    expect(posixCb?.runnable).toBe(true);
    expect(posixRes.items.find((item) => item.commandName === 'codebuddy-acp-server')).toBeUndefined();
    expect(posixRes.items.find((item) => item.commandName === 'standalone-acp')?.kind).toBe('heuristic');

    // POSIX 仅有 codebuddy-acp-server 时保留启发回落
    const posixOnlyDir = join(rootDir, 'posix-only-sibling');
    mkdirSync(posixOnlyDir, { recursive: true });
    symlinkSync(join(cbPkgDir, 'bin', 'codebuddy-acp-server'), join(posixOnlyDir, 'codebuddy-acp-server'));
    const posixOnlyRes = await discoverLocalCustomAcp({
      env: { PATH: posixOnlyDir },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'linux',
    });
    expect(posixOnlyRes.items.find((item) => item.commandName === 'codebuddy-acp-server')?.kind).toBe('heuristic');
  });

  it('macOS (darwin) 自动发现隔离校验：~/Library/pnpm 回落、环境变量覆盖及同包软链折叠', async (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip('POSIX/darwin discovery test');
    }
    const { mkdirSync, symlinkSync } = await import('node:fs');
    const fakeHome = join(rootDir, 'mac-home');
    const pnpmDir = join(fakeHome, 'Library', 'pnpm');
    const customPnpmDir = join(fakeHome, 'custom-pnpm');
    const customNpmPrefix = join(fakeHome, 'custom-npm');
    const linuxPnpmDir = join(fakeHome, '.local', 'share', 'pnpm');
    const npmGlobal = join(fakeHome, '.npm-global');
    const binDir = join(npmGlobal, 'bin');
    const cbPkgDir = join(npmGlobal, 'lib', 'node_modules', '@tencent-ai', 'codebuddy-code');
    mkdirSync(pnpmDir, { recursive: true });
    mkdirSync(customPnpmDir, { recursive: true });
    mkdirSync(join(customNpmPrefix, 'bin'), { recursive: true });
    mkdirSync(linuxPnpmDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(cbPkgDir, 'bin'), { recursive: true });

    const darwinPnpmBin = makeExe(pnpmDir, 'darwin-only-acp');
    const customPnpmBin = makeExe(customPnpmDir, 'custom-pnpm-acp');
    const customNpmBin = makeExe(join(customNpmPrefix, 'bin'), 'custom-npm-acp');
    makeExe(linuxPnpmDir, 'linux-only-acp');
    writeFileSync(join(cbPkgDir, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: '2.192.0' }), 'utf8');
    const cbReal = makeExe(join(cbPkgDir, 'bin'), 'codebuddy', '#!/usr/bin/env node\nconsole.log("cb");\n');
    makeExe(join(cbPkgDir, 'bin'), 'codebuddy-acp-server', '#!/usr/bin/env node\nconsole.log("cb-acp");\n');
    symlinkSync('../lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy', join(binDir, 'codebuddy'));
    symlinkSync(
      '../lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy-acp-server',
      join(binDir, 'codebuddy-acp-server'),
    );

    // 1) 同包折叠断言完全隔离（skipFallbackDirs: true），不受宿主机 /usr/local/bin 污染
    const hermeticRes = await discoverLocalCustomAcp({
      env: { PATH: binDir },
      homeDir: fakeHome,
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'darwin',
    });
    const darwinCb = hermeticRes.items.find((item) => item.id === 'codebuddy');
    expect(darwinCb?.commandPath).toBe(join(binDir, 'codebuddy'));
    expect(darwinCb?.resolvedPath).toBe(cbReal);
    expect(darwinCb?.runnable).toBe(true);
    expect(hermeticRes.items.find((item) => item.commandName === 'codebuddy-acp-server')).toBeUndefined();

    // 2) 回落目录与工具链环境变量覆盖（PNPM_HOME / NPM_CONFIG_PREFIX）
    const fallbackRes = await discoverLocalCustomAcp({
      env: { PATH: '', PNPM_HOME: customPnpmDir, NPM_CONFIG_PREFIX: customNpmPrefix },
      homeDir: fakeHome,
      skipFallbackDirs: false,
      existingProfiles: [],
      platform: 'darwin',
    });
    expect(fallbackRes.items.find((item) => item.commandName === 'darwin-only-acp')?.commandPath).toBe(darwinPnpmBin);
    expect(fallbackRes.items.find((item) => item.commandName === 'custom-pnpm-acp')?.commandPath).toBe(customPnpmBin);
    expect(fallbackRes.items.find((item) => item.commandName === 'custom-npm-acp')?.commandPath).toBe(customNpmBin);
    expect(fallbackRes.items.find((item) => item.commandName === 'linux-only-acp')).toBeUndefined();
  });
});
