import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { extractOmpErrorLine, isBlockedOmpProvider, resolveOmpCli } from './resolveOmp';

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


describe('extractOmpErrorLine — Bun 源码噪声中提取根因', () => {
  it('跳过前 7 行 Bun dump，取 ^error: 根因行', () => {
    const stderr = [
      '61929 | `)){let{promise:se,resolve:pe}=Promise.withResolvers()...',
      '61930 | ',
      '61931 | `),source:"user"};return Hpe(w,{id:s.id...',
      '61932 | `);throw new L(`multiple windows match ...',
      '61933 | ${u}`)}return s(l[0])...',
      '61934 | `),loader:"js"}})}})}function Skp(){Fwi()}...',
      '',
      'error: Settings config is invalid: /tmp/x/config.yml (moved to /tmp/x/config.yml.broken-1): SyntaxError: YAML Parse error: Unexpected token',
      '    at #Me (file:///cli.js:61934:38999)',
    ].join('\n');
    const out = extractOmpErrorLine(stderr);
    expect(out).toBe(
      'error: Settings config is invalid: /tmp/x/config.yml (moved to /tmp/x/config.yml.broken-1): SyntaxError: YAML Parse error: Unexpected token',
    );
    expect(out).not.toContain('61929');
    expect(out).not.toContain('file://');
  });

  it('没有 error: 时取最后一个非栈行', () => {
    expect(extractOmpErrorLine('a\n    at foo (file:///x)\nWarning: models.yml validation failed')).toBe(
      'Warning: models.yml validation failed',
    );
  });
});

describe('isBlockedOmpProvider — 切断 google-antigravity 旁路', () => {
  it('拦截 google-antigravity provider 与 slug 前缀，放行常规供应商', () => {
    expect(isBlockedOmpProvider('google-antigravity')).toBe(true);
    expect(isBlockedOmpProvider('GOOGLE-ANTIGRAVITY')).toBe(true);
    expect(isBlockedOmpProvider(undefined, 'google-antigravity/gemini-4-argon')).toBe(true);
    expect(isBlockedOmpProvider('openrouter', 'openrouter/anthropic/claude-sonnet-4')).toBe(false);
    expect(isBlockedOmpProvider('wb', 'wb/kimi-k3.1-pro')).toBe(false);
  });
});
