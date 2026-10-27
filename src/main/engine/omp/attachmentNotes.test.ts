/**
 * OMP 附件预算分配单测。
 *
 * 背景：`prompt` / `steer` 的 images 是单帧 base64 内联，omp 传输层单帧上限
 * 1MiB。`partitionOmpAttachments` 负责把「帧预算 − 正文/JSON 开销」按图片原始
 * 体积分配，逐张压到预算内；压不下的图片必须降级为 `[附件] path`（契约 465），
 * 不能让整条消息因为一张大图而发不出去。
 *
 * 本文件用 mock 的 `readInlineImageCapped` 精确控制每张图拿到的预算与产出长度，
 * 真实压缩阶梯由 `src/main/engine/imageCap.test.ts` 覆盖。
 *
 * 破坏性自检：把 `sort((a, b) => b.size - a.size)` 删掉，「大图先分预算」即红；
 * 把 `remaining -= img.data.length` 删掉，「预算逐张扣减」即红；把
 * `maxTotalBase64Chars: 0` 的短路删掉，「零预算全降级」即红。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface CapCall {
  path: string;
  maxSide: number;
  maxBase64Chars: number | undefined;
}

const capState = vi.hoisted(() => ({
  calls: [] as CapCall[],
  data: new Map<string, string | undefined>(),
}));

vi.mock('../imageCap', () => ({
  ENGINE_INLINE_MAX_SIDE: 2048,
  readInlineImageCapped: (path: string, maxSide: number, maxBase64Chars?: number) => {
    capState.calls.push({ path, maxSide, maxBase64Chars });
    const data = capState.data.get(path);
    return data === undefined ? undefined : { mediaType: 'image/jpeg', data };
  },
}));

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { partitionOmpAttachments } from './attachmentNotes';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omp-attachments-'));
  capState.calls = [];
  capState.data.clear();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeFile(name: string, bytes: number): string {
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(bytes, 1));
  return path;
}

describe('partitionOmpAttachments 出站帧预算', () => {
  it('按原始体积降序分配预算，输出仍按输入顺序', () => {
    const big = writeFile('big.png', 1000);
    const small = writeFile('small.png', 100);
    capState.data.set(big, 'B'.repeat(400));
    capState.data.set(small, 'S'.repeat(100));

    const result = partitionOmpAttachments([big, small], { maxTotalBase64Chars: 1000 });

    expect(capState.calls).toEqual([
      { path: big, maxSide: 2048, maxBase64Chars: 500 },
      { path: small, maxSide: 2048, maxBase64Chars: 600 },
    ]);
    expect(result.images.map((image) => image.data)).toEqual(['B'.repeat(400), 'S'.repeat(100)]);
    expect(result.notes).toEqual([]);
    expect(result.budgetSkipped).toEqual([]);
  });

  it('大图压不下时降级为注记，剩余预算留给小图', () => {
    const big = writeFile('big.png', 1000);
    const small = writeFile('small.png', 100);
    capState.data.set(big, undefined);
    capState.data.set(small, 'S'.repeat(100));

    const result = partitionOmpAttachments([big, small], { maxTotalBase64Chars: 1000 });

    expect(capState.calls).toEqual([
      { path: big, maxSide: 2048, maxBase64Chars: 500 },
      { path: small, maxSide: 2048, maxBase64Chars: 1000 },
    ]);
    expect(result.images.map((image) => image.data)).toEqual(['S'.repeat(100)]);
    expect(result.notes).toEqual([`[附件] ${big}`]);
    expect(result.budgetSkipped).toEqual([big]);
  });

  it('非图片附件保持输入顺序，且不参与预算分配', () => {
    const doc = writeFile('notes.md', 100);
    const img = writeFile('photo.png', 1000);
    const pdf = writeFile('spec.pdf', 100);
    capState.data.set(img, 'I'.repeat(10));

    const result = partitionOmpAttachments([doc, img, pdf], { maxTotalBase64Chars: 500 });

    expect(capState.calls).toEqual([{ path: img, maxSide: 2048, maxBase64Chars: 500 }]);
    expect(result.notes).toEqual([`[附件] ${doc}`, `[附件] ${pdf}`]);
    expect(result.images).toHaveLength(1);
  });

  it('零预算：所有图片直接降级为注记，不读图', () => {
    const img = writeFile('photo.png', 1000);

    const result = partitionOmpAttachments([img], { maxTotalBase64Chars: 0 });

    expect(capState.calls).toEqual([{ path: img, maxSide: 2048, maxBase64Chars: 0 }]);
    expect(result.images).toEqual([]);
    expect(result.notes).toEqual([`[附件] ${img}`]);
    expect(result.budgetSkipped).toEqual([img]);
  });

  it('不传预算：保持旧口径（maxBase64Chars undefined）', () => {
    const img = writeFile('photo.png', 1000);
    capState.data.set(img, 'I'.repeat(10));

    const result = partitionOmpAttachments([img]);

    expect(capState.calls).toEqual([{ path: img, maxSide: 2048, maxBase64Chars: undefined }]);
    expect(result.images).toHaveLength(1);
    expect(result.notes).toEqual([]);
  });

  it('缺失的图片文件：降级为注记，但不计入「预算不足」', () => {
    const missing = join(dir, 'missing.png');

    const result = partitionOmpAttachments([missing], { maxTotalBase64Chars: 1000 });

    expect(result.notes).toEqual([`[附件] ${missing}`]);
    expect(result.budgetSkipped).toEqual([]);
  });
});
