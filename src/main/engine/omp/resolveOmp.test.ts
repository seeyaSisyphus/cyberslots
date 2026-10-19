import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { resolveOmpCli } from './resolveOmp';

describe('resolveOmpCli — 安装形态（升级定位用）', () => {
  const original = {
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  let dir = '';

  const restoreEnv = (key: keyof typeof original): void => {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  };

  const isolate = (): string => {
    dir = mkdtempSync(join(tmpdir(), 'cs-omp-install-'));
    process.env.LOCALAPPDATA = join(dir, 'local');
    process.env.APPDATA = join(dir, 'appdata');
    process.env.HOME = join(dir, 'home');
    process.env.USERPROFILE = join(dir, 'home');
    return dir;
  };

  afterEach(() => {
    restoreEnv('LOCALAPPDATA');
    restoreEnv('APPDATA');
    restoreEnv('HOME');
    restoreEnv('USERPROFILE');
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('官方安装器落点 %LOCALAPPDATA%\\omp\\omp.exe → native', () => {
    isolate();
    const exe = join(process.env.LOCALAPPDATA!, 'omp', 'omp.exe');
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, '');
    const spec = resolveOmpCli([]);
    expect(spec.command).toBe(exe);
    expect(spec.installType).toBe('native');
  });

  it('用户级 ~/.local/bin/omp（Windows 为 .exe）→ native', () => {
    isolate();
    const bin = join(
      process.env.HOME!,
      '.local',
      'bin',
      process.platform === 'win32' ? 'omp.exe' : 'omp',
    );
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, '');
    const spec = resolveOmpCli([]);
    expect(spec.command).toBe(bin);
    expect(spec.installType).toBe('native');
  });

  it('都找不到 → PATH 形态（path）', () => {
    isolate();
    const spec = resolveOmpCli([]);
    expect(spec.command).toBe('omp');
    expect(spec.installType).toBe('path');
  });
});
