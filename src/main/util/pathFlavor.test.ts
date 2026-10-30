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
  relativePath,
} from './pathFlavor';

const winHost = process.platform === 'win32';

describe('pathFlavor 形态选择', () => {
  it('盘符/UNC 形态即使宿主不是 Windows 也选 win32', () => {
    expect(isWindowsPath('C:\\work')).toBe(true);
    expect(isWindowsPath('c:/work')).toBe(true);
    expect(isWindowsPath('\\\\server\\share')).toBe(true);
    expect(isWindowsPath('/work')).toBe(false);
    expect(pathOps('C:/Work')).toBe(win32);
    expect(pathOps('\\\\server\\share')).toBe(win32);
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

  it('relative 与 root/target 用同一 flavor（C:/Work 与 c:\\work）', () => {
    expect(relativePath('C:/Work', 'c:\\work\\app\\a.ts')).toBe('app\\a.ts');
    expect(relativePath('C:/Work', 'C:/Work')).toBe('');
    expect((relativePath('/Work', '/Work/app/a.ts') ?? '').split(/[\\/]/).join('/')).toBe('app/a.ts');
    // 跨盘符返回绝对 target（交给调用方按「根外」处理），不抛错
    expect(relativePath('C:/Work', 'D:\\other\\a.ts')).toBe('D:\\other\\a.ts');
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
