import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CliResolveFileSystem } from '../../platform/cliExecutable';
import { clearSystemNodeCache } from '../systemNode';
import {
  ANTIGRAVITY_ACP_VERIFIED_VERSION,
  antigravityCliMissing,
  antigravityCliMissingMessage,
  antigravitySpawnEnv,
  antigravityVersionAtLeast,
  findAntigravityBinary,
  invalidateAntigravityCliPresence,
  resolveAntigravityCli,
} from './resolveAntigravity';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resolveAntigravity', () => {
  it('显式原生入口直接 spawn，不经过 shell 或 Node 包装', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-resolve-'));
    dirs.push(dir);
    const binary = join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    writeFileSync(binary, 'fixture');
    expect(findAntigravityBinary(binary)).toBe(binary);
    expect(resolveAntigravityCli(['acp'], binary)).toMatchObject({
      command: binary,
      args: ['acp'],
      entry: binary,
      installType: 'native',
    });
  });

  it('显式裸命令名交给 PATH 解析', () => {
    expect(resolveAntigravityCli(['--version'], 'agy-custom')).toMatchObject({
      command: 'agy-custom',
      args: ['--version'],
      installType: 'path',
    });
  });

  it('版本比较只服务于显式版本门，未知版本不编造失败', () => {
    expect(ANTIGRAVITY_ACP_VERIFIED_VERSION).toBe('1.5.3');
    expect(antigravityVersionAtLeast('1.5.3', '1.5.3')).toBe(true);
    expect(antigravityVersionAtLeast('1.5.4', '1.5.3')).toBe(true);
    expect(antigravityVersionAtLeast('1.4.7', '1.5.3')).toBe(false);
    expect(antigravityVersionAtLeast('1.10.0', '1.9.9')).toBe(true);
    expect(antigravityVersionAtLeast(undefined, '1.5.3')).toBe(true);
  });

  it('Windows .cmd 解析到真实 JS 入口，带空格的目录不经过 shell 分词', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      const dir = mkdtempSync(join(tmpdir(), 'agy-resolve-win-'));
      dirs.push(dir);
      const shim = join(dir, 'agy.cmd');
      const script = join(dir, 'node_modules', 'agy-cli', 'dist', 'agy.cjs');
      mkdirSync(join(dir, 'node_modules', 'agy-cli', 'dist'), { recursive: true });
      writeFileSync(script, '// fixture');
      writeFileSync(shim, `node "%~dp0\\node_modules\\agy-cli\\dist\\agy.cjs" %*`);
      const spec = resolveAntigravityCli(['acp', '--gemini-dir', 'C:\\profile with spaces'], shim);
      expect(spec.args).toEqual([expect.stringMatching(/agy\.cjs$/), 'acp', '--gemini-dir', 'C:\\profile with spaces']);
      expect(spec.command).not.toBe(shim);
      expect(spec.shell).toBeUndefined();
    } finally {
      platform.mockRestore();
    }
  });

  it('antigravitySpawnEnv 在 process.execPath 时注入 ELECTRON_RUN_AS_NODE=1，其余形态清除且保留账号隔离 env', () => {
    const accountEnv = { HOME: '/isolated/slot-2', GEMINI_HOME: '/isolated/slot-2/.gemini', ELECTRON_RUN_AS_NODE: '1' };
    expect(antigravitySpawnEnv({ command: process.execPath }, { HOME: '/isolated/slot-2' })).toEqual({
      HOME: '/isolated/slot-2',
      ELECTRON_RUN_AS_NODE: '1',
    });
    expect(antigravitySpawnEnv({ command: '/usr/bin/node' }, accountEnv)).toEqual({
      HOME: '/isolated/slot-2',
      GEMINI_HOME: '/isolated/slot-2/.gemini',
    });
    expect(antigravitySpawnEnv({ command: 'C:\\tools\\agy.exe' }, accountEnv).ELECTRON_RUN_AS_NODE).toBeUndefined();

    const prevAgyNode = process.env.AGY_NODE;
    try {
      const dir = mkdtempSync(join(tmpdir(), 'agy-node-env-'));
      dirs.push(dir);
      const nodeBin = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
      if (process.platform === 'win32') {
        // 硬链接优先：复制 ~80MB 的宿主 node.exe 在 coverage lane 上会让 800ms 版本探针超时，
        // 候选被误判坏链而回落到 Program Files 的 node（CI windows-latest 实测）。
        try {
          linkSync(process.execPath, nodeBin);
        } catch {
          copyFileSync(process.execPath, nodeBin);
        }
      } else {
        writeFileSync(nodeBin, "#!/bin/sh\nprintf '%s\\n' '22.14.0'\nexit 0\n", 'utf8');
        chmodSync(nodeBin, 0o755);
      }
      process.env.AGY_NODE = nodeBin;
      clearSystemNodeCache();
      const jsFile = join(dir, 'node_modules', 'agy-cli', 'dist', 'agy.cjs');
      mkdirSync(join(dir, 'node_modules', 'agy-cli', 'dist'), { recursive: true });
      writeFileSync(jsFile, '// js\n');
      const spec = resolveAntigravityCli(['acp'], jsFile);
      expect(spec.command).toBe(nodeBin);
      expect(spec.installType).toBe('npm');
      expect(spec.env).toBeUndefined();
    } finally {
      if (prevAgyNode === undefined) delete process.env.AGY_NODE;
      else process.env.AGY_NODE = prevAgyNode;
      clearSystemNodeCache();
    }
  });

  it('带引号的显式路径与 Windows 无后缀路径正确解析', () => {
    const files = new Map<string, string>([['c:\\tools\\agy.exe', '']]);
    const fsStub: CliResolveFileSystem = {
      isFile: (p) => files.has(win32.normalize(p).toLowerCase()),
      accessExecutable: () => undefined,
      readFile: () => Buffer.from(''),
      realpath: (p) => p,
    };
    const opts = { platform: 'win32' as const, env: { PATHEXT: '.EXE;.CMD' }, fileSystem: fsStub };
    expect(resolveAntigravityCli(['acp'], '  "C:\\tools\\agy.exe"  ', opts)).toMatchObject({
      command: 'C:\\tools\\agy.exe',
      installType: 'native',
    });
    expect(resolveAntigravityCli(['acp'], 'C:\\tools\\agy', opts)).toMatchObject({
      command: 'C:\\tools\\agy.exe',
      installType: 'native',
    });
  });
});

describe('resolveAntigravity · 未安装（Windows spawn EINVAL 事故面）', () => {
  const envKeys = ['PATH', 'HOME', 'USERPROFILE', 'APPDATA'] as const;
  const savedEnv = new Map<string, string | undefined>();

  /** 把定位面收敛到一个空目录：PATH/HOME/APPDATA 全指过去，确保本机真装的 agy 不干扰。 */
  function isolateLocations(): void {
    const empty = mkdtempSync(join(tmpdir(), 'agy-resolve-empty-'));
    dirs.push(empty);
    for (const key of envKeys) {
      if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
      process.env[key] = empty;
    }
    invalidateAntigravityCliPresence();
  }

  afterEach(() => {
    for (const key of envKeys) {
      const prev = savedEnv.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    savedEnv.clear();
    invalidateAntigravityCliPresence();
  });

  it('定位不到 agy 时不得回落成 agy.cmd（Node ≥20 在 Windows 上同步 EINVAL）', () => {
    isolateLocations();
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      expect(antigravityCliMissing()).toBe(true);
      const spec = resolveAntigravityCli(['acp', '--gemini-dir', 'C:\\profile with spaces']);
      // 关键：命令不能是 .cmd（那条路必然 EINVAL），而是标记 missing 让调用方给可读文案。
      expect(spec.missing).toBe(true);
      expect(spec.command).toBe('agy');
      expect(spec.shell).toBeUndefined();
    } finally {
      platform.mockRestore();
    }
  });

  it('「未找到」文案可读，显式路径无效时指向设置项', () => {
    isolateLocations();
    expect(antigravityCliMissingMessage()).toMatch(/未找到 agy/);
    expect(antigravityCliMissingMessage('D:\\tools\\agy.exe')).toMatch(/D:\\tools\\agy\.exe/);
    // 显式配置永远不算「未安装」：能不能跑交给 spawn 报真因。
    expect(antigravityCliMissing('agy-custom')).toBe(false);
  });

  it('显式路径指向不存在的文件时也标 missing（不得归到 .cmd 直接 spawn）', () => {
    isolateLocations();
    const spec = resolveAntigravityCli(['acp'], join(tmpdir(), 'agy-not-here', 'agy.cmd'));
    expect(spec.missing).toBe(true);
    expect(spec.command).toBe('agy');
  });
});
