import { describe, expect, it } from 'vitest';

import { classifyEntry, normalizeInstallType } from './cliInstallType';

describe('cliInstallType — 安装形态单一真源', () => {
  it('node_modules 布局（Windows / POSIX）→ npm', () => {
    expect(classifyEntry('C:\\npm\\node_modules\\@scope\\pkg\\cli.js')).toBe('npm');
    expect(classifyEntry('/usr/lib/node_modules/pkg/bin/cli.js')).toBe('npm');
  });

  it('绝对路径但不在 node_modules 下 → native', () => {
    expect(classifyEntry('C:\\Users\\x\\AppData\\Local\\omp\\omp.exe')).toBe('native');
    expect(classifyEntry('/home/x/.local/bin/claude')).toBe('native');
  });

  it('裸命令名 / 空值 → path', () => {
    expect(classifyEntry('claude')).toBe('path');
    expect(classifyEntry('')).toBe('path');
    expect(classifyEntry(undefined)).toBe('path');
  });

  it('兼容旧 omp 形态值', () => {
    expect(normalizeInstallType('native-exe')).toBe('native');
    expect(normalizeInstallType('npm-bun')).toBe('npm');
    expect(normalizeInstallType('path-shell')).toBe('path');
    expect(normalizeInstallType('npm-external')).toBe('npm-external');
    expect(normalizeInstallType('bundled')).toBe('bundled');
    expect(normalizeInstallType('unknown-value')).toBeUndefined();
    expect(normalizeInstallType(undefined)).toBeUndefined();
  });
});
