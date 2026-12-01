import { existsSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearSystemNodeCache, findSystemNode, resolveSystemNode } from './systemNode';

describe('resolveSystemNode', () => {
  let tmpFile: string;

  beforeEach(() => {
    clearSystemNodeCache();
    tmpFile = join(tmpdir(), `test-mock-node-${Date.now()}.exe`);
    writeFileSync(tmpFile, '');
  });

  afterEach(() => {
    clearSystemNodeCache();
    delete process.env.TEST_CUSTOM_NODE;
    try {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
  });

  it('显式环境变量逃生门优先采纳', () => {
    process.env.TEST_CUSTOM_NODE = tmpFile;
    const resolved = resolveSystemNode('TEST_CUSTOM_NODE');
    expect(resolved).toBe(tmpFile);
  });

  it('显式环境变量指向不存在文件时不采纳，回退正常探测', () => {
    process.env.TEST_CUSTOM_NODE = join(tmpdir(), 'non-existent-node-12345.exe');
    const resolved = resolveSystemNode('TEST_CUSTOM_NODE');
    // 不应返回那个不存在的文件
    expect(resolved).not.toBe(process.env.TEST_CUSTOM_NODE);
  });

  it('多次调用结果一致（有缓存）', () => {
    const first = resolveSystemNode();
    const second = resolveSystemNode();
    expect(first).toBe(second);
  });

  it('缓存命中后不再重新扫描 PATH；clear 后按新 PATH 重扫', () => {
    const dirA = mkdtempSync(join(tmpdir(), 'cs-node-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'cs-node-b-'));
    const exe = process.platform === 'win32' ? 'node.exe' : 'node';
    writeFileSync(join(dirA, exe), '');
    writeFileSync(join(dirB, exe), '');
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = dirA;
      clearSystemNodeCache();
      expect(resolveSystemNode()).toBe(join(dirA, exe));

      process.env.PATH = dirB;
      expect(resolveSystemNode()).toBe(join(dirA, exe));

      clearSystemNodeCache();
      expect(resolveSystemNode()).toBe(join(dirB, exe));
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe('findSystemNode 平台候选（可注入，不改 process.platform）', () => {
  it('POSIX：按 PATH 顺序取第一个存在的 node', () => {
    expect(
      findSystemNode({
        platform: 'linux',
        env: { PATH: '/opt/tools:/usr/bin' },
        execPath: '/app/electron',
        fileExists: (p) => p === '/opt/tools/node' || p === '/usr/bin/node',
      }),
    ).toBe('/opt/tools/node');
  });

  it('Windows：PATH 里取 node.exe，并用 win32 分隔符拼候选', () => {
    expect(
      findSystemNode({
        platform: 'win32',
        env: { PATH: 'C:\\Tools;D:\\nodejs' },
        execPath: 'C:\\app\\electron.exe',
        fileExists: (p) => p === 'D:\\nodejs\\node.exe',
      }),
    ).toBe('D:\\nodejs\\node.exe');
  });

  it('Windows：PATH 没有时回退 ProgramFiles，再回退 ProgramFiles(x86)', () => {
    expect(
      findSystemNode({
        platform: 'win32',
        env: { PATH: '', ProgramFiles: 'C:\\Program Files' },
        execPath: 'C:\\app\\electron.exe',
        fileExists: (p) => p === 'C:\\Program Files\\nodejs\\node.exe',
      }),
    ).toBe('C:\\Program Files\\nodejs\\node.exe');

    expect(
      findSystemNode({
        platform: 'win32',
        env: {
          PATH: '',
          ProgramFiles: 'C:\\Program Files',
          'ProgramFiles(x86)': 'C:\\Program Files (x86)',
        },
        execPath: 'C:\\app\\electron.exe',
        fileExists: (p) => p === 'C:\\Program Files (x86)\\nodejs\\node.exe',
      }),
    ).toBe('C:\\Program Files (x86)\\nodejs\\node.exe');
  });

  it('Windows：自身排除按路径身份大小写不敏感', () => {
    expect(
      findSystemNode({
        platform: 'win32',
        env: { PATH: 'C:\\Tools' },
        execPath: 'c:\\tools\\node.exe',
        fileExists: (p) => p === 'C:\\Tools\\NODE.EXE',
      }),
    ).toBeNull();
  });

  it('POSIX：自身排除保留大小写（/opt/Node 与 /opt/node 不是同一个文件）', () => {
    expect(
      findSystemNode({
        platform: 'linux',
        env: { PATH: '/opt/tools' },
        execPath: '/opt/tools/NODE',
        fileExists: (p) => p === '/opt/tools/node',
      }),
    ).toBe('/opt/tools/node');

    expect(
      findSystemNode({
        platform: 'linux',
        env: { PATH: '/opt/tools' },
        execPath: '/opt/tools/node',
        fileExists: (p) => p === '/opt/tools/node',
      }),
    ).toBeNull();
  });

  it('darwin：PATH 为空时回退 Homebrew / /usr/local/bin 标准候选并排除自身', () => {
    expect(
      findSystemNode({
        platform: 'darwin',
        env: { PATH: '', HOME: '/Users/alice' },
        execPath: '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
        fileExists: (p) => p === '/opt/homebrew/bin/node',
      }),
    ).toBe('/opt/homebrew/bin/node');

    expect(
      findSystemNode({
        platform: 'darwin',
        env: { PATH: '', HOME: '/Users/alice' },
        execPath: '/opt/homebrew/bin/node',
        fileExists: (p) => p === '/opt/homebrew/bin/node' || p === '/usr/local/bin/node',
      }),
    ).toBe('/usr/local/bin/node');

    expect(
      findSystemNode({
        platform: 'darwin',
        env: { PATH: '', HOME: '/Users/alice' },
        execPath: '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
        readDir: (p) => (p === '/Users/alice/.nvm/versions/node' ? ['v20.10.0', 'v22.14.0'] : []),
        fileExists: (p) => p === '/Users/alice/.nvm/versions/node/v22.14.0/bin/node',
      }),
    ).toBe('/Users/alice/.nvm/versions/node/v22.14.0/bin/node');
  });

  it('空 PATH / 全部候选不存在 → null', () => {
    expect(
      findSystemNode({
        platform: 'linux',
        env: { PATH: '::' },
        execPath: '/app/electron',
        fileExists: () => false,
      }),
    ).toBeNull();
  });
});
