import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearSystemNodeCache, resolveSystemNode } from './systemNode';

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
});
