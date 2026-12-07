import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearSystemNodeCache, findSystemNode, resolveSystemNode } from './systemNode';

function writeFakeNodeBinary(filePath: string, exitCode = 0, stdout = '22.14.0'): void {
  if (process.platform === 'win32') {
    if (exitCode === 0) {
      // Windows 上优先**硬链接**宿主 node.exe：复制一份 ~80MB 的二进制在 CI 上会让
      // 800ms 的版本探针（defaultProbeNodeVersion 的 NODE_PROBE_TIMEOUT_MS）超时，
      // 候选被误判为坏链 → 断言假红（实测 windows-latest）。硬链接零拷贝、指向同一
      // 真实 Node；跨卷等不支持硬链接的场景回退复制。
      try {
        linkSync(process.execPath, filePath);
      } catch {
        copyFileSync(process.execPath, filePath);
      }
    } else {
      writeFileSync(filePath, '');
    }
    return;
  }
  const echoLine = stdout ? `printf '%s\\n' '${stdout}'\n` : '';
  writeFileSync(filePath, `#!/bin/sh\n${echoLine}exit ${exitCode}\n`, 'utf8');
  chmodSync(filePath, 0o755);
}

describe('resolveSystemNode', () => {
  let tmpFile: string;

  beforeEach(() => {
    clearSystemNodeCache();
    tmpFile = join(tmpdir(), `test-mock-node-${Date.now()}.exe`);
    writeFakeNodeBinary(tmpFile);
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

  it('显式环境变量使用独立缓存键，不被默认 Node 结果覆盖', () => {
    process.env.TEST_CUSTOM_NODE = tmpFile;
    resolveSystemNode();
    expect(resolveSystemNode('TEST_CUSTOM_NODE')).toBe(tmpFile);
  });

  it('真实 Node 的 process.versions.node（无 v 前缀）可通过探针', () => {
    expect(findSystemNode({
      env: { PATH: dirname(process.execPath) },
      execPath: '/app/electron-not-system-node',
    })).toBe(process.execPath);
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
    writeFakeNodeBinary(join(dirA, exe));
    writeFakeNodeBinary(join(dirB, exe));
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
      rmSync(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      rmSync(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
    expect(
      findSystemNode({
        platform: 'darwin',
        env: { PATH: '', HOME: '/Users/alice' },
        execPath: '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
        readDir: () => [],
        fileExists: (p) => p === '/Users/alice/.local/node/bin/node',
      }),
    ).toBe('/Users/alice/.local/node/bin/node');

    expect(
      findSystemNode({
        platform: 'darwin',
        env: { PATH: '', HOME: '/Users/alice', NPM_CONFIG_PREFIX: '/Users/alice/.custom-node' },
        execPath: '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
        readDir: () => [],
        fileExists: (p) => p === '/Users/alice/.custom-node/bin/node',
      }),
    ).toBe('/Users/alice/.custom-node/bin/node');

    expect(
      findSystemNode({
        platform: 'darwin',
        env: { PATH: '', HOME: '/Users/alice', npm_config_prefix: '/Users/alice/.lower-node' },
        execPath: '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
        readDir: () => [],
        fileExists: (p) => p === '/Users/alice/.lower-node/bin/node',
      }),
    ).toBe('/Users/alice/.lower-node/bin/node');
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

  it.skipIf(process.platform === 'win32')('POSIX：拒绝同名目录、无执行权限文件、断链、非 Node 输出与失效 --version shim，且探针数量有界', () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-node-exec-'));
    const dirBin = join(root, 'bin-dir');
    const nonExecBin = join(root, 'non-exec');
    const brokenLinkBin = join(root, 'broken-link');
    const brokenShimBin = join(root, 'broken-shim');
    const decoyBin = join(root, 'decoy');
    const goodBin = join(root, 'good');
    const extraBins = Array.from({ length: 6 }, (_, i) => join(root, `extra-${i}`));
    try {
      mkdirSync(join(dirBin, 'node'), { recursive: true });

      mkdirSync(nonExecBin, { recursive: true });
      writeFileSync(join(nonExecBin, 'node'), '#!/bin/sh\necho v22.0.0\nexit 0\n', 'utf8');
      chmodSync(join(nonExecBin, 'node'), 0o644);

      mkdirSync(brokenLinkBin, { recursive: true });
      symlinkSync(join(root, 'missing-target'), join(brokenLinkBin, 'node'));

      mkdirSync(brokenShimBin, { recursive: true });
      writeFakeNodeBinary(join(brokenShimBin, 'node'), 1);

      mkdirSync(decoyBin, { recursive: true });
      writeFakeNodeBinary(join(decoyBin, 'node'), 0, 'not-a-node-binary');

      mkdirSync(goodBin, { recursive: true });
      writeFakeNodeBinary(join(goodBin, 'node'), 0);

      for (const dir of extraBins) {
        mkdirSync(dir, { recursive: true });
        writeFakeNodeBinary(join(dir, 'node'), 1);
      }

      expect(
        findSystemNode({
          platform: 'linux',
          env: { PATH: `${dirBin}:${nonExecBin}:${brokenLinkBin}:${brokenShimBin}:${decoyBin}:${goodBin}` },
          execPath: '/app/electron',
        }),
      ).toBe(join(goodBin, 'node'));

      let calls = 0;
      expect(
        findSystemNode({
          platform: 'linux',
          env: { PATH: extraBins.join(':') },
          execPath: '/app/electron',
          probeVersion: () => {
            calls += 1;
            return false;
          },
        }),
      ).toBeNull();
      expect(calls).toBeLessThanOrEqual(4);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it.skipIf(process.platform === 'win32')('POSIX：自动候选排除 Electron 软链，显式逃生门仍允许同一运行时', () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-node-self-link-'));
    try {
      const linked = join(root, 'node');
      symlinkSync(process.execPath, linked);
      expect(findSystemNode({
        platform: 'linux',
        env: { PATH: root },
        execPath: process.execPath,
        probeVersion: () => true,
      })).toBeNull();
      expect(findSystemNode({
        platform: 'linux',
        env: { PATH: root, TEST_CUSTOM_NODE: linked },
        execPath: process.execPath,
        customEnvVar: 'TEST_CUSTOM_NODE',
        probeVersion: () => true,
      })).toBe(linked);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
