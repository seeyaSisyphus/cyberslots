import { win32 } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  isAbsolutePath,
  isPathWithin,
  isSamePath,
  isWindowsPath,
  pathKeyOf,
  pathNameKey,
  pathOps,
  pathOpsForPaths,
  relativePath,
  relativePathOr,
  stripExtendedPathPrefix,
} from './pathFlavor';

const winHost = process.platform === 'win32';

describe('pathFlavor 形态选择', () => {
  it('盘符/UNC 形态即使宿主不是 Windows 也选 win32', () => {
    expect(isWindowsPath('C:\\work')).toBe(true);
    expect(isWindowsPath('c:/work')).toBe(true);
    expect(isWindowsPath('\\\\server\\share')).toBe(true);
    expect(isWindowsPath('//server/share')).toBe(true);
    expect(isWindowsPath('/work')).toBe(false);
    expect(pathOps('C:/Work')).toBe(win32);
    expect(pathOps('\\\\server\\share')).toBe(win32);
    expect(pathOps('//server/share')).toBe(win32);
    expect(pathOps.length).toBe(1); // 旧公开签名保持单参
    expect(pathOpsForPaths('/a', 'C:/b')).toBe(win32);
    expect(isAbsolutePath('C:\\work')).toBe(true);
    expect(isAbsolutePath('C:/work')).toBe(true);
    expect(isAbsolutePath('C:work')).toBe(false); // 盘符相对，Windows 上也不是绝对
    expect(isAbsolutePath('relative')).toBe(false);
  });

  it('POSIX 形态在 Linux 宿主按 posix；Windows 宿主一律 win32', () => {
    if (winHost) expect(pathOps('/work')).toBe(win32);
    else expect(pathOps('/work')).not.toBe(win32);
    expect(isAbsolutePath('/work')).toBe(true);
  });
});

describe('pathFlavor 身份键与比较', () => {
  it('Windows 形态：大小写/分隔符/尾分隔符归一', () => {
    expect(pathKeyOf('C:/Work')).toBe('c:/work');
    expect(pathKeyOf('c:\\work\\')).toBe('c:/work');
    expect(pathKeyOf('C:\\Work\\sub\\..\\')).toBe('c:/work');
    expect(pathKeyOf('\\\\Server\\Share\\Dir\\')).toBe('//server/share/dir');
    expect(isSamePath('C:/Work', 'c:\\work\\')).toBe(true);
    expect(isSamePath('C:/Work', 'C:/Work2')).toBe(false);
  });

  it('POSIX 大小写是身份的一部分（Windows 宿主除外）', () => {
    if (winHost) return;
    expect(pathKeyOf('/Work')).toBe('/Work');
    expect(pathKeyOf('/work')).toBe('/work');
    expect(isSamePath('/Work', '/work')).toBe(false);
  });

  it.skipIf(winHost)('POSIX：反斜杠是文件名字符，不折叠成 .. 逃逸', () => {
    expect(pathKeyOf('/data/work\\..\\..\\etc/passwd')).toBe('/data/work\\..\\..\\etc/passwd');
    expect(isSamePath('/data/work\\..\\..\\etc/passwd', '/data/work')).toBe(false);
    expect(isPathWithin('/data/work\\..\\..\\etc/passwd', '/data/work')).toBe(false);
    // 真正用 `/` 的父级跳转仍会被折叠
    expect(isPathWithin('/data/work/sub/../../etc/passwd', '/data/work')).toBe(false);
  });

  it.skipIf(winHost)('跨 flavor 不可同键：POSIX 与 Windows 输入先比形态', () => {
    // Windows 宿主一律 win32：`/work`、`/etc/passwd` 这些无盘符路径会被归到**当前盘根**
    // （`C:\work`），于是 `C:/Work` 与 `/work` 变成同一位置、`/` 与 `\\` 也可能同键 ——
    // 这些断言只在 POSIX 宿主成立（那时 `/work` 是独立的 POSIX 命名空间）。
    expect(isSamePath('\\\\', '/')).toBe(false);
    expect(isSamePath('\\', '/')).toBe(false);
    expect(isPathWithin('/etc/passwd', '\\\\')).toBe(false);
    expect(isPathWithin('/etc/passwd', '\\')).toBe(false);
    expect(isSamePath('C:/Work', '/work')).toBe(false);
    expect(isPathWithin('C:\\Work\\a', '/work')).toBe(false);
  });

  it('relative 与 root/target 用同一 flavor（C:/Work 与 c:\\work）', () => {
    expect(relativePath('C:/Work', 'c:\\work\\app\\a.ts')).toBe('app\\a.ts');
    expect(relativePath('C:/Work', 'C:/Work')).toBe('');
    expect((relativePath('/Work', '/Work/app/a.ts') ?? '').split(/[\\/]/).join('/')).toBe('app/a.ts');
    // 跨盘符返回绝对 target（交给调用方按「根外」处理），不抛错
    expect(relativePath('C:/Work', 'D:\\other\\a.ts')).toBe('D:\\other\\a.ts');
    expect(relativePathOr('C:/Work', 'C:/Work/app')).toBe('app');
    expect(relativePathOr('C:/Work', 'app')).toBe('app');
  });

  it('relative 相对路径 fail closed（跨宿主通用）', () => {
    expect(relativePath('C:/Work', 'app\\a.ts')).toBeUndefined();
    expect(relativePath('/Work', 'app/a.ts')).toBeUndefined();
    expect(relativePath('relative', '/Work')).toBeUndefined();
    // Windows 语义的同盘绝对路径：正常算出相对路径（不是 fail closed；两种宿主同答案）
    expect((relativePath('C:/Work', 'C:/Work/app/a.ts') ?? '').split(/[\\/]/).join('/')).toBe('app/a.ts');
  });

  it.skipIf(winHost)('relative 跨 flavor fail closed（POSIX 宿主：/Work/app 是独立 POSIX 命名空间）', () => {
    // Windows 宿主上一律 win32：`/Work/app` 先归到当前盘根（C:\Work\app），与 `C:/Work`
    // 同盘 → 算得出 'app' 而非 undefined。故这条只在 POSIX 宿主断言。
    expect(relativePath('C:/Work', '/Work/app')).toBeUndefined();
  });

  it('extended-length：盘符/UNC 剥前缀后同键；设备命名空间保持绝对', () => {
    expect(stripExtendedPathPrefix('\\\\?\\C:\\Work')).toBe('C:\\Work');
    expect(stripExtendedPathPrefix('\\\\?\\UNC\\server\\share\\x')).toBe('\\\\server\\share\\x');
    expect(stripExtendedPathPrefix('//?/C:/Work')).toBe('C:/Work');
    expect(isSamePath('C:/Work', '\\\\?\\C:\\Work\\')).toBe(true);
    expect(isPathWithin('\\\\?\\C:\\Work\\x', 'C:\\Work')).toBe(true);
    expect(pathKeyOf('\\\\?\\C:\\Work')).toBe('c:/work');

    // Volume / GLOBALROOT 是设备命名空间：绝不能剥成 `Volume{GUID}\…`（相对路径）。
    const volume = '\\\\?\\Volume{GUID}\\x';
    const globalRoot = '\\\\?\\GLOBALROOT\\Device\\x';
    expect(stripExtendedPathPrefix(volume)).toBe(volume);
    expect(stripExtendedPathPrefix(globalRoot)).toBe(globalRoot);
    expect(isAbsolutePath(volume)).toBe(true);
    expect(pathKeyOf(volume).startsWith('//?/volume{guid}/')).toBe(true);
    expect(isPathWithin('\\\\?\\Volume{GUID}\\x', '\\\\?\\Volume{GUID}')).toBe(true);
    expect(isSamePath(volume, 'Volume{GUID}\\x')).toBe(false);
  });

  it('包含关系：根自身/盘根/UNC/.. 逃逸/前缀不误命中', () => {
    expect(isPathWithin('C:\\Work\\a.ts', 'C:\\')).toBe(true);
    expect(isPathWithin('C:\\Work', 'C:\\Work\\')).toBe(true);
    expect(isPathWithin('C:\\Work\\sub\\..\\a.ts', 'C:\\Work')).toBe(true);
    expect(isPathWithin('C:\\Work\\..\\Other\\a.ts', 'C:\\Work')).toBe(false);
    expect(isPathWithin('C:\\Work2\\a.ts', 'C:\\Work')).toBe(false);
    expect(isPathWithin('\\\\server\\share\\dir\\a.ts', '\\\\Server\\Share')).toBe(true);
    expect(isPathWithin('\\\\server\\share2\\a.ts', '\\\\server\\share')).toBe(false);
    expect(isPathWithin('/tmp/root/a.ts', '/tmp/root')).toBe(true);
    expect(isPathWithin('/tmp/root2/a.ts', '/tmp/root')).toBe(false);
    expect(isPathWithin('/tmp/root/a.ts', '/')).toBe(true);
  });

  it('末段键：Windows 形态大小写不分，POSIX 保留大小写', () => {
    expect(pathNameKey('C:/Program Files/NODEJS')).toBe('nodejs');
    expect(pathNameKey('\\\\server\\share\\npm')).toBe('npm');
    if (!winHost) {
      expect(pathNameKey('/opt/NODEJS')).toBe('NODEJS');
      expect(pathNameKey('/opt/bin/')).toBe('bin');
    }
  });
});
