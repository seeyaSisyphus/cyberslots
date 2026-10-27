/**
 * imageCap 预算收敛单测。
 *
 * 背景：omp RPC 的出站帧硬上限是 `ready.maxFrameBytes`（实测 1MiB），而手机端
 * 2048/q90 截图 base64 可达 1.6MB —— 旧实现只按最长边收敛，正好 2048 的图原样
 * 内联，整帧被传输层拒绝（omp-prompt-send-failed）。本文件钉住：
 *   · 无预算时保持旧口径（仅按 maxSide 重采样）；
 *   · 有预算时先降 JPEG 质量、再降边长，直到 base64 字符数落入预算；
 *   · 压不下返回 undefined（调用方按契约 465 降级路径注记）；
 *   · GIF/WebP 不转 JPEG（会丢动画帧）。
 *
 * 破坏性自检：删掉 `for (const quality of JPEG_QUALITY_LADDER)` 里的预算判断，
 * 「先降质量」「再降边长」两条即红；把 GIF 分支删掉，GIF 两条即红。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number; height: number; quality?: string }): FakeImage;
  toJPEG(quality: number): Buffer;
}

type Call =
  | { kind: 'jpeg'; width: number; height: number; quality: number }
  | { kind: 'resize'; width: number; height: number };

interface FakeState {
  image: FakeImage | undefined;
  calls: Call[];
}

const state = vi.hoisted<FakeState>(() => ({ image: undefined, calls: [] }));

vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => state.image,
  },
}));

import { readInlineImageCapped } from './imageCap';

function scaleBytes(bytes: Record<number, number>, scale: number): Record<number, number> {
  return Object.fromEntries(
    Object.entries(bytes).map(([quality, value]) => [quality, Math.max(1, Math.round(value * scale))]),
  );
}

function makeImage(
  width: number,
  height: number,
  qualityBytes: Record<number, number>,
  calls: Call[] = state.calls,
): FakeImage {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: ({ width: nextWidth, height: nextHeight }) => {
      calls.push({ kind: 'resize', width: nextWidth, height: nextHeight });
      const scale = (nextWidth * nextHeight) / (width * height);
      return makeImage(nextWidth, nextHeight, scaleBytes(qualityBytes, scale), calls);
    },
    toJPEG: (quality) => {
      calls.push({ kind: 'jpeg', width, height, quality });
      return Buffer.alloc(qualityBytes[quality] ?? 1);
    },
  };
}

const b64 = (bytes: number): number => Buffer.alloc(bytes).toString('base64').length;

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'image-cap-'));
  state.image = undefined;
  state.calls = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeImage(name: string, bytes: number): string {
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(bytes, 1));
  return path;
}

describe('readInlineImageCapped 旧口径（无预算）', () => {
  it('最长边不超过 maxSide：原样返回，不重编码', () => {
    state.image = makeImage(100, 80, { 80: 10_000 });
    const path = writeImage('small.jpg', 32);

    const image = readInlineImageCapped(path);

    expect(image?.mediaType).toBe('image/jpeg');
    expect(image?.data).toBe(Buffer.alloc(32, 1).toString('base64'));
    expect(state.calls).toEqual([]);
  });

  it('最长边超过 maxSide：等比缩到 2048 并以 q80 编码', () => {
    state.image = makeImage(4000, 3000, { 80: 20_000 });
    const path = writeImage('large.jpg', 32);

    const image = readInlineImageCapped(path);

    expect(image?.mediaType).toBe('image/jpeg');
    expect(state.calls).toEqual([
      { kind: 'resize', width: 2048, height: 1536 },
      { kind: 'jpeg', width: 2048, height: 1536, quality: 80 },
    ]);
  });
});

describe('readInlineImageCapped 按出站帧预算收敛', () => {
  it('原图 base64 已在上限内：原样返回', () => {
    state.image = makeImage(100, 80, { 80: 10_000 });
    const path = writeImage('small.jpg', 32);

    const image = readInlineImageCapped(path, 2048, b64(1000));

    expect(image?.data).toBe(Buffer.alloc(32, 1).toString('base64'));
    expect(state.calls).toEqual([]);
  });

  it('先降质量：2048/q80 超预算时继续 q70、q60、q50，不先降分辨率', () => {
    state.image = makeImage(2048, 1536, { 80: 10_000, 70: 9_000, 60: 8_000, 50: 7_000 });
    const path = writeImage('photo.jpg', 10_000);
    const budget = b64(7_000);

    const image = readInlineImageCapped(path, 2048, budget);

    expect(image?.data.length).toBeLessThanOrEqual(budget);
    expect(state.calls).toEqual([
      { kind: 'jpeg', width: 2048, height: 1536, quality: 80 },
      { kind: 'jpeg', width: 2048, height: 1536, quality: 70 },
      { kind: 'jpeg', width: 2048, height: 1536, quality: 60 },
      { kind: 'jpeg', width: 2048, height: 1536, quality: 50 },
    ]);
  });

  it('质量降到底仍超预算：继续降边长（1568 → 1280）', () => {
    state.image = makeImage(2048, 1536, { 80: 20_000, 70: 19_000, 60: 18_000, 50: 17_000 });
    const path = writeImage('photo.jpg', 20_000);
    const budget = b64(8_000);

    const image = readInlineImageCapped(path, 2048, budget);

    expect(image?.data.length).toBeLessThanOrEqual(budget);
    expect(state.calls.filter((call) => call.kind === 'resize')).toEqual([
      { kind: 'resize', width: 1568, height: 1176 },
      { kind: 'resize', width: 1280, height: 960 },
    ]);
    expect(state.calls.at(-1)).toEqual({ kind: 'jpeg', width: 1280, height: 960, quality: 80 });
  });

  it('所有候选都压不下：返回 undefined，交给调用方降级路径注记', () => {
    state.image = makeImage(2048, 1536, { 80: 1_000_000, 70: 1_000_000, 60: 1_000_000, 50: 1_000_000 });
    const path = writeImage('huge.jpg', 1_000_000);

    expect(readInlineImageCapped(path, 2048, b64(1_000))).toBeUndefined();
  });

  it('预算为 0：不读图、不编码，直接 undefined', () => {
    state.image = makeImage(100, 80, { 80: 10_000 });
    const path = writeImage('small.jpg', 32);

    expect(readInlineImageCapped(path, 2048, 0)).toBeUndefined();
    expect(state.calls).toEqual([]);
  });
});

describe('readInlineImageCapped 动画格式与异常输入', () => {
  it('GIF 在预算内原样返回，不转 JPEG', () => {
    const path = writeImage('anim.gif', 32);

    const image = readInlineImageCapped(path, 2048, b64(1000));

    expect(image?.mediaType).toBe('image/gif');
    expect(image?.data).toBe(Buffer.alloc(32, 1).toString('base64'));
    expect(state.calls).toEqual([]);
  });

  it('GIF 超出预算：返回 undefined，绝不转 JPEG', () => {
    const path = writeImage('anim.gif', 10_000);

    expect(readInlineImageCapped(path, 2048, b64(1_000))).toBeUndefined();
    expect(state.calls).toEqual([]);
  });

  it('文件缺失：返回 undefined', () => {
    expect(readInlineImageCapped(join(dir, 'missing.jpg'), 2048, b64(1_000))).toBeUndefined();
  });

  it('非图片扩展名：返回 undefined（不读盘）', () => {
    const path = writeImage('note.txt', 32);

    expect(readInlineImageCapped(path, 2048, b64(1_000))).toBeUndefined();
  });
});
