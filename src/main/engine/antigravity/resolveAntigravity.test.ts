import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ANTIGRAVITY_ACP_VERIFIED_VERSION,
  antigravityVersionAtLeast,
  findAntigravityBinary,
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
});
