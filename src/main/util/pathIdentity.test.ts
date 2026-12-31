import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { pathKeyOf } from './pathFlavor';
import {
  canonicalPathKey,
  canonicalPathKeyAsync,
  canonicalPathOf,
  createScopedDirRealpathCache,
  isPathWithinIdentity,
  isPathWithinPhysical,
  pathIdentityKey,
  pathVolumeCaseInsensitive,
  physicalPathKey,
  samePhysicalPath,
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
    expect(stripExtendedPathPrefix('//?/C:/Work/a.ts')).toBe('C:/Work/a.ts');
    expect(stripExtendedPathPrefix('C:\\Work')).toBe('C:\\Work');
  });

  it('设备命名空间（Volume / GLOBALROOT）不剥成相对路径', () => {
    const volume = '\\\\?\\Volume{GUID}\\x';
    const globalRoot = '\\\\?\\GLOBALROOT\\Device\\x';
    expect(stripExtendedPathPrefix(volume)).toBe(volume);
    expect(stripExtendedPathPrefix(globalRoot)).toBe(globalRoot);
    expect(pathIdentityKey(volume)).toBe(pathKeyOf(volume));
    expect(isPathWithinIdentity('\\\\?\\Volume{GUID}\\x', '\\\\?\\Volume{GUID}')).toBe(true);
    expect(isPathWithinIdentity(volume, 'Volume{GUID}\\x')).toBe(false);
  });

  it('身份键剥前缀后与普通写法同键（Windows 大小写不敏感）', () => {
    expect(pathIdentityKey('\\\\?\\C:\\Work\\a.ts')).toBe(pathIdentityKey('c:/work/a.ts'));
    expect(pathIdentityKey('\\\\?\\UNC\\Server\\Share\\a.ts')).toBe(pathIdentityKey('\\\\server\\share\\a.ts'));
    expect(pathIdentityKey('\\\\?\\C:\\Work\\a.ts')).toBe(pathKeyOf('c:/work/a.ts'));
  });

  it('包含关系剥前缀后判定，不把 extended 路径误当根外', () => {
    expect(isPathWithinIdentity('\\\\?\\C:\\Work\\a.ts', 'C:\\Work')).toBe(true);
    expect(isPathWithinIdentity('\\\\?\\C:\\Work2\\a.ts', 'C:\\Work')).toBe(false);
    expect(isPathWithinIdentity('\\\\?\\UNC\\server\\share\\dir\\a.ts', '\\\\server\\share')).toBe(true);
  });
});

describe('pathIdentity realpath', () => {
  it('符号链接与其目标同键；不存在的 Windows 形态路径回落词法 resolve', (ctx) => {
    const base = tempDir('cs-path-identity-');
    const real = join(base, 'real');
    const link = join(base, 'link');
    mkdirSync(real, { recursive: true });
    let linked = false;
    try {
      symlinkSync(real, link, 'dir');
      linked = true;
    } catch {
      ctx.skip('当前环境不允许创建 symlink（Windows 权限）');
    }
    if (linked) {
      expect(canonicalPathKey(link)).toBe(canonicalPathKey(real));
      expect(pathKeyOf(canonicalPathOf(link))).toBe(pathKeyOf(canonicalPathOf(real)));
    }

    expect(canonicalPathKey('Z:/No/../Work')).toBe('z:/work');
    expect(pathKeyOf(canonicalPathOf('Z:/No/Such'))).toBe('z:/no/such');
  });

  it('canonicalPathKeyAsync 与符号链接目标的同步键一致', async (ctx) => {
    const base = tempDir('cs-path-identity-async-');
    const real = join(base, 'real');
    const link = join(base, 'link');
    mkdirSync(real, { recursive: true });
    try {
      symlinkSync(real, link, 'dir');
    } catch {
      ctx.skip('当前环境不允许创建 symlink（Windows 权限）');
    }
    expect(await canonicalPathKeyAsync(link)).toBe(canonicalPathKey(link));
    expect(await canonicalPathKeyAsync(link)).toBe(canonicalPathKey(real));
  });

  it('canonicalPathKeyAsync 的 realpath 失败回退与同步词法 resolve 一致', async () => {
    const missing = 'Z:/No/../Work';
    expect(await canonicalPathKeyAsync(missing)).toBe(canonicalPathKey(missing));
    expect(await canonicalPathKeyAsync(missing)).toBe('z:/work');
    // \\?\ extended-length 前缀等价
    expect(await canonicalPathKeyAsync('\\\\?\\C:\\Foo\\Bar')).toBe(canonicalPathKey('c:/foo/bar'));
  });

  it('POSIX 词法键保留大小写，物理身份按卷策略处理大小写别名', () => {
    if (winHost) return;
    const base = tempDir('cs-path-case-');
    const upper = join(base, 'Work');
    const lower = join(base, 'work');
    mkdirSync(upper);
    let lowerCreated = false;
    try {
      mkdirSync(lower);
      lowerCreated = true;
    } catch {
      // 默认大小写不敏感 APFS：lower 与 upper 已是同一目录。
    }
    if (lowerCreated) {
      expect(canonicalPathKey(upper)).toContain('/Work');
      expect(canonicalPathKey(lower)).toContain('/work');
      expect(canonicalPathKey(upper)).not.toBe(canonicalPathKey(lower));
    } else {
      expect(samePhysicalPath(upper, lower)).toBe(true);
    }
    const missingUpper = join(base, 'MissingWork');
    const missingLower = join(base, 'missingwork');
    expect(physicalPathKey(missingUpper, { caseInsensitive: true })).toBe(physicalPathKey(missingLower, { caseInsensitive: true }));
    expect(physicalPathKey(missingUpper, { caseInsensitive: false })).not.toBe(physicalPathKey(missingLower, { caseInsensitive: false }));
  });

  it.skipIf(process.platform !== 'darwin')('macOS 卷属性只读探测不创建探针文件，大小写别名按实际卷判定', () => {
    const base = tempDir('cs-case-volume-');
    const alias = join(dirname(base), basename(base).toUpperCase());
    const insensitive = pathVolumeCaseInsensitive(base);
    expect(samePhysicalPath(base, alias)).toBe(insensitive);
    expect(readdirSync(base).filter((name) => name.startsWith('.cs-case-probe-'))).toEqual([]);
  });

  it('大小写不敏感卷与 NFC/NFD 归一保留目录边界', () => {
    const oldRoot = '/Users/alice/Library/Application Support/CyberSlots';
    const caseAlias = '/Users/Alice/Library/Application Support/cyberslots/pasted/a.png';
    expect(isPathWithinPhysical(caseAlias, oldRoot, { caseInsensitive: true })).toBe(true);
    expect(isPathWithinPhysical(`${oldRoot}2/a.png`, oldRoot, { caseInsensitive: true })).toBe(false);
    expect(physicalPathKey('/tmp/Cafe\u0301', { caseInsensitive: true })).toBe(
      physicalPathKey('/tmp/café', { caseInsensitive: true }),
    );
  });

  it.skipIf(process.platform === 'win32')('非 ASCII / 纯数字目录名沿同卷祖先链探活大小写策略，不依赖外部 stat 子进程', () => {
    const base = tempDir('cs-nonascii-case-');
    const cjkDir = join(base, '数据', '2026');
    mkdirSync(cjkDir, { recursive: true });
    // 以 darwin 口径检测当前卷大小写属性（Linux ext4 为 false、macOS 默认 APFS 为 true），且不抛错、不写探针文件。
    const baseRes = pathVolumeCaseInsensitive(base, 'darwin');
    const cjkRes = pathVolumeCaseInsensitive(cjkDir, 'darwin');
    expect(cjkRes).toBe(baseRes);
    expect(readdirSync(cjkDir)).toEqual([]);
  });

  it('悬空/跨平台不可解析路径在 darwin 口径下不抛异常，且物理键保留既有祖先大小写', () => {
    expect(pathVolumeCaseInsensitive('Z:\\No\\Such\\Dir', 'darwin')).toBe(false);
    expect(() => physicalPathKey('Z:\\No\\Such\\Dir', { platform: 'darwin' })).not.toThrow();
    if (!winHost) {
      const base = tempDir('cs-mixed-case-');
      const upper = join(base, 'MixedParent');
      mkdirSync(upper, { recursive: true });
      expect(isPathWithinPhysical(join(upper, 'NewChild'), upper, { platform: 'darwin' })).toBe(true);
    }
  });

  it.skipIf(process.platform !== 'darwin')('未挂载的 macOS /Volumes/<vol> 子路径按大小写敏感 fail-closed（同步与异步一致）', async () => {
    const { physicalPathKeyDarwinAsync } = await import('./pathIdentity');
    const upper = '/Volumes/CaseSensVol/App';
    const lower = '/Volumes/CaseSensVol/app';
    expect(physicalPathKey(upper, { platform: 'darwin' })).not.toBe(physicalPathKey(lower, { platform: 'darwin' }));
    expect(await physicalPathKeyDarwinAsync(upper)).not.toBe(await physicalPathKeyDarwinAsync(lower));
  });

  it.skipIf(process.platform === 'win32')('darwin 口径下未落盘子路径的大小写收敛与实际卷属性严格一致（同步与异步）', async () => {
    const { physicalPathKeyDarwinAsync } = await import('./pathIdentity');
    const base = tempDir('cs-darwin-case-key-');
    const expectedSame = pathVolumeCaseInsensitive(base, 'darwin');
    const upper = join(base, 'MissingWork');
    const lower = join(base, 'missingwork');
    expect(physicalPathKey(upper, { platform: 'darwin' }) === physicalPathKey(lower, { platform: 'darwin' })).toBe(expectedSame);
    expect((await physicalPathKeyDarwinAsync(upper)) === (await physicalPathKeyDarwinAsync(lower))).toBe(expectedSame);
  });

  it.skipIf(process.platform !== 'darwin')('macOS 真实卷下直接比对 physicalPathKey / physicalPathKeyDarwinAsync 大小写别名', async () => {
    const { physicalPathKeyDarwinAsync } = await import('./pathIdentity');
    const base = tempDir('cs-darwin-mounted-');
    const alias = join(dirname(base), basename(base).toUpperCase());
    const expectedSame = pathVolumeCaseInsensitive(base, 'darwin');
    expect(physicalPathKey(base, { platform: 'darwin' }) === physicalPathKey(alias, { platform: 'darwin' })).toBe(expectedSame);
    expect((await physicalPathKeyDarwinAsync(base)) === (await physicalPathKeyDarwinAsync(alias))).toBe(expectedSame);
  });
});

describe('createScopedDirRealpathCache', () => {
  it('仅解析祖先目录并缓存命中与作用域内负结果（不跟随末段叶节点符号链接）', () => {
    const base = tempDir('cs-scoped-dir-cache-');
    const realDir = join(base, 'realDir');
    const linkDir = join(base, 'linkDir');
    const missingLeaf = join(linkDir, 'missing', 'leaf-link');
    mkdirSync(realDir, { recursive: true });

    const realpath = vi.fn((p: string) => {
      if (p === linkDir) return realDir;
      if (p === realDir) return realDir;
      throw new Error('ENOENT');
    });

    const cache1 = createScopedDirRealpathCache({ realpath });
    expect(cache1.canonicalizeAncestorDir(missingLeaf)).toBe(join(realDir, 'missing', 'leaf-link'));
    expect(cache1.canonicalizeAncestorDir(join(linkDir, 'missing', 'other-leaf'))).toBe(
      join(realDir, 'missing', 'other-leaf'),
    );
    // 仅调用过 missing 与 linkDir 各一次，未对 leaf-link / other-leaf 调用 realpath。
    expect(realpath).toHaveBeenCalledTimes(2);
    expect(realpath).not.toHaveBeenCalledWith(missingLeaf);
    expect(cache1.realpathDir(join(linkDir, 'missing'))).toBeNull();
    expect(realpath).toHaveBeenCalledTimes(2);

    // 新建作用域实例不得共享旧实例的负缓存。
    const cache2 = createScopedDirRealpathCache({
      realpath: vi.fn((p: string) => (p === join(linkDir, 'missing') ? join(realDir, 'now-exists') : realDir)),
    });
    expect(cache2.canonicalizeAncestorDir(missingLeaf)).toBe(join(realDir, 'now-exists', 'leaf-link'));
  });

  it('仅 Windows 形态键折叠大小写，POSIX/darwin 严格区分大小写', () => {
    const winRealpath = vi.fn(() => 'C:\\Real\\Work');
    const winCache = createScopedDirRealpathCache({ realpath: winRealpath });
    expect(winCache.realpathDir('C:\\Work\\Sub')).toBe('C:\\Real\\Work');
    expect(winCache.realpathDir('c:/work/sub')).toBe('C:\\Real\\Work');
    expect(winRealpath).toHaveBeenCalledTimes(1);

    if (!winHost) {
      const posixRealpath = vi.fn((p: string) => `/real${p}`);
      const posixCache = createScopedDirRealpathCache({ realpath: posixRealpath });
      expect(posixCache.realpathDir('/Volumes/Work')).toBe('/real/Volumes/Work');
      expect(posixCache.realpathDir('/Volumes/work')).toBe('/real/Volumes/work');
      expect(posixRealpath).toHaveBeenCalledTimes(2);
    }
  });
});
