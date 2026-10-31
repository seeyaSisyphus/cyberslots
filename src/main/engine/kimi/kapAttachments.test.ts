import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KapAuditSummary, KapLeafLogger } from './kapCommon';
import {
  BLOCK_OVERHEAD,
  KAP_INLINE_BUDGET,
  KapAttachmentAssembler,
  PAYLOAD_RETENTION_MS,
  type FileMeta,
  type KapAttachmentHost,
} from './kapAttachments';

type Json = Record<string, unknown>;
type LogEntry = { level: 'debug' | 'info' | 'warn'; msg: string; data?: KapAuditSummary };
type AuditEntry = { kind: string; summary: KapAuditSummary };

const PAYLOAD_DIR = join(tmpdir(), 'cyberslots-kap-payloads');

function makeHost(overrides: Partial<KapAttachmentHost> = {}): {
  host: KapAttachmentHost;
  logs: LogEntry[];
  audits: AuditEntry[];
} {
  const logs: LogEntry[] = [];
  const audits: AuditEntry[] = [];
  const log: KapLeafLogger = {
    debug: (msg, data) => {
      logs.push({ level: 'debug', msg, data });
    },
    info: (msg, data) => {
      logs.push({ level: 'info', msg, data });
    },
    warn: (msg, data) => {
      logs.push({ level: 'warn', msg, data });
    },
  };
  const host: KapAttachmentHost = {
    server: () => ({ origin: 'http://kap.test', token: 'test-token' }),
    log,
    audit: (kind, summary) => {
      audits.push({ kind, summary });
    },
    l: (zh) => zh,
    ...overrides,
  };
  return { host, logs, audits };
}

function payloadFiles(): string[] {
  try {
    return readdirSync(PAYLOAD_DIR);
  } catch {
    return [];
  }
}

describe('KapAttachmentAssembler.build（KAP JSON body 预算）', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kap-attach-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  const put = (name: string, bytes: number): string => {
    const p = join(dir, name);
    writeFileSync(p, Buffer.alloc(bytes, 7));
    return p;
  };

  it('小图内联 base64，不触碰 server / upload', async () => {
    const { host, logs, audits } = makeHost({
      server: () => {
        throw new Error('inline path must not need server');
      },
    });
    const asm = new KapAttachmentAssembler(host);
    const p = put('small.png', 10 * 1024);
    const blocks = await asm.build('hi', [p]);
    expect(blocks).toEqual([
      { type: 'text', text: 'hi' },
      {
        type: 'image',
        source: { kind: 'base64', media_type: 'image/png', data: readFileSync(p).toString('base64') },
      },
    ]);
    expect(logs).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('大图超内联配额 → host.upload 真上传 + image/file_id 引用', async () => {
    const uploads: { path: string; server: { origin: string; token: string } }[] = [];
    const { host, logs } = makeHost({
      upload: async (path, server) => {
        uploads.push({ path, server });
        return { id: 'up-1', name: 'big.png', media_type: 'image/png', size: 1 };
      },
    });
    const asm = new KapAttachmentAssembler(host);
    const p = put('big.png', 800 * 1024);
    const blocks = await asm.build('hi', [p]);
    expect(blocks[0]).toEqual({ type: 'text', text: 'hi' });
    expect(blocks[1]).toEqual({ type: 'image', source: { kind: 'file', file_id: 'up-1' } });
    expect(uploads).toEqual([{ path: p, server: { origin: 'http://kap.test', token: 'test-token' } }]);
    expect(logs).toEqual([
      {
        level: 'debug',
        msg: expect.stringContaining('uploaded file ref'),
        data: { bytes: 800 * 1024 },
      },
    ]);
  });

  it('uploadOverride 优先于 host.upload 且不触碰 server', async () => {
    const hostUpload = vi.fn(async (): Promise<FileMeta> => {
      throw new Error('host.upload must be bypassed');
    });
    const { host } = makeHost({
      server: () => {
        throw new Error('override path must not need server');
      },
      upload: hostUpload,
    });
    const asm = new KapAttachmentAssembler(host);
    const p = put('big.png', 800 * 1024);
    const override = vi.fn(async (): Promise<FileMeta> => ({
      id: 'ov-1',
      name: 'big.png',
      media_type: 'image/png',
      size: 1,
    }));
    const blocks = await asm.build('hi', [p], override);
    expect(blocks[1]).toEqual({ type: 'image', source: { kind: 'file', file_id: 'ov-1' } });
    expect(override).toHaveBeenCalledWith(p);
    expect(hostUpload).not.toHaveBeenCalled();
  });

  it('多图按累积预算：第一张内联、第二张转上传', async () => {
    const { host } = makeHost();
    const asm = new KapAttachmentAssembler(host);
    const a = put('a.png', 500 * 1024);
    const b = put('b.png', 500 * 1024);
    const override = vi.fn(async (): Promise<FileMeta> => ({
      id: 'up-1',
      name: 'b.png',
      media_type: 'image/png',
      size: 1,
    }));
    const blocks = await asm.build('hi', [a, b], override);
    expect(blocks[1]?.type).toBe('image');
    expect((blocks[1]?.source as Json).kind).toBe('base64');
    expect(blocks[2]).toEqual({ type: 'image', source: { kind: 'file', file_id: 'up-1' } });
    expect(override).toHaveBeenCalledTimes(1);
    expect(override).toHaveBeenCalledWith(b);
  });

  it('大图上传失败 → 退化路径附注 + rejected-method 摘要审计', async () => {
    const { host, audits } = makeHost();
    const asm = new KapAttachmentAssembler(host);
    const p = put('fail.png', 800 * 1024);
    const override = vi.fn(async (): Promise<FileMeta> => {
      throw new Error('boom');
    });
    const blocks = await asm.build('hi', [p], override);
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as Json).text).toContain(`[附件] ${p}`);
    expect(audits).toEqual([
      { kind: 'rejected-method', summary: { phase: 'kap files upload', code: 'boom' } },
    ]);
  });

  it('非图片附件走 file 块；失败同样退化为路径附注', async () => {
    const { host, audits } = makeHost();
    const asm = new KapAttachmentAssembler(host);
    const p = join(dir, 'doc.pdf');
    writeFileSync(p, Buffer.alloc(1024, 1));
    const ok = vi.fn(async (): Promise<FileMeta> => ({
      id: 'f1',
      name: 'doc.pdf',
      media_type: 'application/pdf',
      size: 1024,
    }));
    const blocks = await asm.build('hi', [p], ok);
    expect(blocks[1]).toEqual({
      type: 'file',
      file_id: 'f1',
      name: 'doc.pdf',
      media_type: 'application/pdf',
      size: 1024,
    });

    const failed = vi.fn(async (): Promise<FileMeta> => {
      throw new Error('upload down');
    });
    const failedBlocks = await asm.build('hi', [p], failed);
    expect(failedBlocks).toHaveLength(1);
    expect((failedBlocks[0] as Json).text).toContain(`[附件] ${p}`);
    expect(audits).toEqual([
      { kind: 'rejected-method', summary: { phase: 'kap files upload', code: 'upload down' } },
    ]);
  });

  it('图片读取失败（文件被删）不触发上传，只留路径附注', async () => {
    const { host } = makeHost();
    const asm = new KapAttachmentAssembler(host);
    const missing = join(dir, 'deleted.png');
    const override = vi.fn(async (): Promise<FileMeta> => ({
      id: 'never',
      name: 'x',
      media_type: 'image/png',
      size: 1,
    }));
    const blocks = await asm.build('hi', [missing], override);
    expect(override).not.toHaveBeenCalled();
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as Json).text).toContain(`[附件] ${missing}`);
  });

  it('空正文：无附件保留空 text 块；纯附件消息不补 text 块', async () => {
    const { host } = makeHost();
    const asm = new KapAttachmentAssembler(host);
    expect(await asm.build('', undefined)).toEqual([{ type: 'text', text: '' }]);

    const p = put('only.png', 10 * 1024);
    const blocks = await asm.build('', [p]);
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as Json).type).toBe('image');
  });

  it('正文预算边界：等于上限不落盘，超 1 字节落盘 + 读取指引', async () => {
    const under = 'a'.repeat(KAP_INLINE_BUDGET - BLOCK_OVERHEAD);
    const { host: underHost, logs: underLogs } = makeHost();
    const underBlocks = await new KapAttachmentAssembler(underHost).build(under);
    expect(underBlocks).toEqual([{ type: 'text', text: under }]);
    expect(underLogs.filter((entry) => entry.level === 'info')).toEqual([]);

    const over = 'b'.repeat(KAP_INLINE_BUDGET - BLOCK_OVERHEAD + 1);
    const { host: overHost, logs: overLogs } = makeHost();
    const overBlocks = await new KapAttachmentAssembler(overHost).build(over);
    const note = String((overBlocks[0] as Json).text);
    expect(note).toContain('prompt-');
    expect(note).toContain('完整阅读');
    expect(overLogs).toEqual([
      { level: 'info', msg: expect.stringContaining('spilled to file'), data: { bytes: over.length } },
    ]);
    // payload 目录是进程级共享的；按内容认领本公司写入的文件，避免与并发用例互数。
    const created = payloadFiles().filter((name) => {
      try {
        return readFileSync(join(PAYLOAD_DIR, name), 'utf8') === over;
      } catch {
        return false;
      }
    });
    expect(created).toHaveLength(1);
    rmSync(join(PAYLOAD_DIR, created[0]!), { force: true });
  });

  it('payload 清扫只删 7 天前的 prompt-*，保留近期与不匹配文件', async () => {
    mkdirSync(PAYLOAD_DIR, { recursive: true });
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const oldPath = join(PAYLOAD_DIR, `prompt-${Date.now() - PAYLOAD_RETENTION_MS - 60_000}-${suffix}-old.txt`);
    const recentPath = join(PAYLOAD_DIR, `prompt-${Date.now()}-${suffix}-recent.txt`);
    const unrelatedPath = join(PAYLOAD_DIR, `keep-me-${suffix}.txt`);
    writeFileSync(oldPath, 'old');
    writeFileSync(recentPath, 'recent');
    writeFileSync(unrelatedPath, 'other');

    const blocks = await new KapAttachmentAssembler(makeHost().host).build('x'.repeat(KAP_INLINE_BUDGET));
    const spilled = /prompt-\d+-[a-f0-9]{8}\.txt/.exec(String((blocks[0] as Json).text))?.[0];
    await vi.waitFor(() => {
      expect(existsSync(oldPath)).toBe(false);
    });
    expect(existsSync(recentPath)).toBe(true);
    expect(existsSync(unrelatedPath)).toBe(true);

    rmSync(recentPath, { force: true });
    rmSync(unrelatedPath, { force: true });
    if (spilled) rmSync(join(PAYLOAD_DIR, spilled), { force: true });
  });
});

describe('KapAttachmentAssembler.uploadFile（multipart /files）', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kap-upload-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  const putPdf = (): string => {
    const p = join(dir, 'doc.pdf');
    writeFileSync(p, Buffer.alloc(1024, 1));
    return p;
  };

  it('POST /api/v1/files + Bearer 鉴权 + FormData(file) + 回包映射', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
      status: 200,
      json: async () => ({
        code: 0,
        data: { id: 'f1', name: 'server-name.pdf', media_type: 'application/pdf', size: 999 },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const asm = new KapAttachmentAssembler(makeHost().host);
    const p = putPdf();
    const meta = await asm.uploadFile(p);
    expect(meta).toEqual({ id: 'f1', name: 'server-name.pdf', media_type: 'application/pdf', size: 999 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0]!;
    expect(call[0]).toBe('http://kap.test/api/v1/files');
    expect(call[1].method).toBe('POST');
    expect(new Headers(call[1].headers).get('authorization')).toBe('Bearer test-token');
    expect(call[1].body).toBeInstanceOf(FormData);
    const file = (call[1].body as FormData).get('file');
    expect(file).toBeInstanceOf(Blob);
    expect((file as { name?: string }).name).toBe('doc.pdf');
    expect((file as Blob).type).toBe('application/pdf');
  });

  it('回包 data 缺字段：id 空串、name 用本地基名、media_type 用 octet、size 用本地字节数', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        status: 200,
        json: async () => ({ code: 0, data: {} }),
      })),
    );
    const asm = new KapAttachmentAssembler(makeHost().host);
    expect(await asm.uploadFile(putPdf())).toEqual({
      id: '',
      name: 'doc.pdf',
      media_type: 'application/octet-stream',
      size: 1024,
    });
  });

  it('信封 code 非 0 → 抛带 code/msg 的错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        status: 413,
        json: async () => ({ code: 50001, msg: 'Request body is too large' }),
      })),
    );
    const asm = new KapAttachmentAssembler(makeHost().host);
    await expect(asm.uploadFile(putPdf())).rejects.toThrow(
      'KAP POST /files → Request body is too large (code 50001)',
    );
  });

  it('code 0 但无 data → 抛 HTTP 状态兜底错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        status: 503,
        json: async () => ({ code: 0 }),
      })),
    );
    const asm = new KapAttachmentAssembler(makeHost().host);
    await expect(asm.uploadFile(putPdf())).rejects.toThrow('KAP POST /files → HTTP 503 (code 0)');
  });
});
