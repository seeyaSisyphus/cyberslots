import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const cacheDir = join(tmpdir(), 'cyberslots-document-failure-test');
vi.mock('electron', () => ({ app: { getPath: () => cacheDir } }));

import { DocumentFailureCache } from './documentFailureCache';

function makeCache(): DocumentFailureCache {
  return new DocumentFailureCache();
}

afterEach(() => {
  const c = makeCache();
  c.clear();
});

describe('documentFailureCache', () => {
  it('remember + shouldExtract：同一 engine/model/ext 命中，其他组合不命中', () => {
    const c = makeCache();
    c.remember('kimi', 'kimi-k3', ['.pdf']);
    expect(c.shouldExtract('kimi', 'kimi-k3', '.pdf')).toBe(true);
    expect(c.shouldExtract('kimi', 'kimi-k3', '.docx')).toBe(false);
    expect(c.shouldExtract('kimi', 'other', '.pdf')).toBe(false);
  });

  it('从明确的不支持错误中自动记录；网络错误不误记', () => {
    const c = makeCache();
    expect(c.rememberFromError('kimi', 'kimi-k3', ['/a/b.pdf'], new Error('unsupported document type: application/pdf'))).toBe(true);
    expect(c.shouldExtract('kimi', 'kimi-k3', '.pdf')).toBe(true);
    expect(c.rememberFromError('kimi', 'kimi-k3', ['/a/b.pdf'], new Error('connect ECONNRESET'))).toBe(false);
  });

  it('错误中提到了具体扩展名时只记对应扩展名', () => {
    const c = makeCache();
    c.rememberFromError('kimi', 'm', ['/a/b.pdf', '/a/c.docx'], new Error('model does not support .docx files'));
    expect(c.shouldExtract('kimi', 'm', '.docx')).toBe(true);
    expect(c.shouldExtract('kimi', 'm', '.pdf')).toBe(false);
  });

  it('clear 清空负缓存', () => {
    const c = makeCache();
    c.remember('kimi', 'm', ['.pdf']);
    c.clear();
    expect(c.shouldExtract('kimi', 'm', '.pdf')).toBe(false);
  });
});
