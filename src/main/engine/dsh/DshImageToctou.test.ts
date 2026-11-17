/**
 * `dshImageRefToDataUrl` 的 **stat→read TOCTOU 复判**（对抗审核 nit 的回归锚点）。
 *
 * 为什么单独一个文件：要把 `statSync`（报一个小 size）与 `readFileSync`（返回超限字节）
 * **拆开**打桩 —— 其余图片用例都依赖真实落盘，不能整文件 mock `node:fs`。
 * 修复前没有「按真实读到的字节数再判一次」，本用例期望的 `too-large` 永远取不到
 *（会一路走到摘要校验 → `corrupt`）。
 */

import { describe, expect, it, vi } from 'vitest';

const fsMocks = vi.hoisted(() => ({
  statSync: vi.fn<() => { size: number }>(),
  readFileSync: vi.fn<() => Buffer>(),
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statSync: fsMocks.statSync, readFileSync: fsMocks.readFileSync };
});

import { DSH_CARD_IMAGE_MAX_BYTES, dshImageRefToDataUrl } from '../codec/dshCodec';

describe('dshImageRefToDataUrl · stat→read 之间的 TOCTOU 复判', () => {
  it('★ stat 报小、read 返回超限字节 → 判 too-large（只信真实读到的字节数）', () => {
    const sha = 'a'.repeat(64);
    // stat 说 16 字节（顺利过闸门）……
    fsMocks.statSync.mockImplementation(() => ({ size: 16 }));
    // ……read 实际返回超限实体（读取期被替换 / 增长的形态）。
    fsMocks.readFileSync.mockImplementation(() => Buffer.alloc(DSH_CARD_IMAGE_MAX_BYTES + 1));
    const out = dshImageRefToDataUrl('/tmp/home-irrelevant', { attachmentId: `sha256:${sha}`, mediaType: 'image/png' });
    expect(out).toEqual({ ok: false, reason: 'too-large' });
  });
});
