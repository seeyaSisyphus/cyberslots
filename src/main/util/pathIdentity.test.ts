import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { pathKeyOf } from './pathFlavor';
import {
  canonicalPathKey,
  canonicalPathOf,
  isPathWithinIdentity,
  pathIdentityKey,
  stripExtendedPathPrefix,
} from './pathIdentity';

const winHost = process.platform === 'win32';
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('pathIdentity extended-length 前缀', () => {
  it('盘符与 UNC 形态都剥成普通路径', () => {
    expect(stripExtendedPathPrefix('\\\\?\\C:\\Work\\a.ts')).toBe('C:\\Work\\a.ts');
    expect(stripExtendedPathPrefix('\\\\?\\UNC\\server\\share\\a.ts')).toBe('\\\\server\\share\\a.ts');
    expect(stripExtendedPathPrefix('C:\\Work')).toBe('C:\\Work');
  });

  it('身份键剥前缀后与普通写法同键（Windows 大小写不敏感）', () => {
    expect(pathIdentityKey('\\\\?\\C:\\Work\\a.ts')).toBe(pathIdentityKey('c:/work/a.ts'));
    expect(pathIdentityKey('\\\\?\\UNC\\Server\\Share\\a.ts')).toBe(pathIdentityKey('\\\\server\\share\\a.ts'));
  });

  it('包含关系剥前缀后判定，不把 extended 路径误当根外', () => {
    expect(isPathWithinIdentity('\\\\?\\C:\\Work\\a.ts', 'C:\\Work')).toBe(true);
    expect(isPathWithinIdentity('\\\\?\\C:\\Work2\\a.ts', 'C:\\Work')).toBe(false);
    expect(isPathWithinIdentity('\\\\?\\UNC\\server\\share\\dir\\a.ts', '\\\\server\\share')).toBe(true);
  });
});

describe('pathIdentity realpath', () => {
  it('符号链接与其目标同键；不存在的 Windows 形态路径回落词法 resolve', () => {
    const base = tempDir('cs-path-identity-');
    const real = join(base, 'real');
    const link = join(base, 'link');
    mkdirSync(real, { recursive: true });
    let linked = false;
    try {
      symlinkSync(real, link, 'dir');
      linked = true;
    } catch {
      // Windows 无权限建链接时跳过物理段（词法回落仍覆盖）
    }
    if (linked) {
      expect(canonicalPathKey(link)).toBe(canonicalPathKey(real));
      expect(pathKeyOf(canonicalPathOf(link))).toBe(pathKeyOf(canonicalPathOf(real)));
    }

    expect(canonicalPathKey('Z:/No/../Work')).toBe('z:/work');
    expect(pathKeyOf(canonicalPathOf('Z:/No/Such'))).toBe('z:/no/such');
  });

  it('POSIX 大小写不同的真实目录是不同身份（Windows 宿主除外）', () => {
    if (winHost) return;
    const base = tempDir('cs-path-case-');
    const upper = join(base, 'Work');
    const lower = join(base, 'work');
    mkdirSync(upper);
    mkdirSync(lower);
    expect(canonicalPathKey(upper)).toContain('/Work');
    expect(canonicalPathKey(lower)).toContain('/work');
    expect(canonicalPathKey(upper)).not.toBe(canonicalPathKey(lower));
  });
});
