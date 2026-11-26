/**
 * @vitest-environment jsdom
 *
 * liveFramePipeline 单测：
 * - L1 Canvas + createImageBitmap + rAF 原子绘制与 bmp.close() 显存释放；
 * - 解码在途单槽 latest-wins 丢弃中间帧；
 * - reset() / dispose() 过期代次丢弃位图并清空 canvas 尺寸；
 * - 解码异常不卡死后续帧；
 * - L3 无 2D 上下文降级单 <img> 与 blob URL 回收。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteScreencastFrame } from '../rpc/protocol';
import { LiveFramePipeline } from './liveFramePipeline';

function makeFrame(frameId: number, extra: Partial<RemoteScreencastFrame> = {}): RemoteScreencastFrame {
  return {
    sessionId: 's1',
    frameId,
    timestamp: 1000 + frameId * 100,
    kind: 'browser',
    data: '',
    jpeg: new Uint8Array([0xff, 0xd8, frameId, 0xff, 0xd9]),
    width: 1280,
    height: 720,
    ...extra,
  };
}

function fakeCanvasAndCtx() {
  const drawImage = vi.fn();
  const ctx = { drawImage } as unknown as CanvasRenderingContext2D;
  const canvas = document.createElement('canvas');
  canvas.getContext = vi.fn(() => ctx) as unknown as typeof canvas.getContext;
  return { canvas, ctx, drawImage };
}

describe('LiveFramePipeline', () => {
  const origCreateImageBitmap = globalThis.createImageBitmap;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.createImageBitmap = origCreateImageBitmap;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  });

  it('L1：createImageBitmap + rAF 原子调整尺寸并 drawImage，绘制后立即 bmp.close()', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    globalThis.cancelAnimationFrame = vi.fn();
    const close = vi.fn();
    globalThis.createImageBitmap = vi.fn(async () => ({ width: 1440, height: 810, close }) as unknown as ImageBitmap);

    const { canvas, drawImage } = fakeCanvasAndCtx();
    const fallbackImg = document.createElement('img');
    const rendered: Array<{ frameId: number; width: number; height: number }> = [];
    const pipeline = new LiveFramePipeline({
      onRendered: ({ frame, width, height }) => rendered.push({ frameId: frame.frameId, width, height }),
    });
    pipeline.attach(canvas, fallbackImg);
    expect(pipeline.usesCanvas).toBe(true);
    expect(fallbackImg.style.display).toBe('none');

    pipeline.push(makeFrame(1), { behindMs: 42 });
    await Promise.resolve();
    await Promise.resolve();

    // rAF 尚未执行：不得提前改 canvas 尺寸清屏，也不得提前 close 位图。
    expect(drawImage).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(rafQueue).toHaveLength(1);

    rafQueue.shift()!(16);
    await Promise.resolve();

    expect(canvas.width).toBe(1440);
    expect(canvas.height).toBe(810);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(rendered).toEqual([{ frameId: 1, width: 1440, height: 810 }]);

    pipeline.dispose();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it('单槽 latest-wins：解码在途连到 3 帧只解码首帧与末帧（丢弃中间旧帧）', async () => {
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });
    globalThis.cancelAnimationFrame = vi.fn();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    globalThis.createImageBitmap = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await firstGate;
      return { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap;
    });

    const { canvas } = fakeCanvasAndCtx();
    const drawnIds: number[] = [];
    const pipeline = new LiveFramePipeline({
      onRendered: ({ frame }) => drawnIds.push(frame.frameId),
    });
    pipeline.attach(canvas, null);

    pipeline.push(makeFrame(1));
    pipeline.push(makeFrame(2));
    pipeline.push(makeFrame(3));
    releaseFirst();

    await vi.waitFor(() => expect(drawnIds).toEqual([1, 3]));
    expect(calls).toBe(2);
    pipeline.dispose();
  });

  it('reset() 过期代次丢弃已解码位图（调用 close、不绘制）且解码失败后自动恢复', async () => {
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });
    globalThis.cancelAnimationFrame = vi.fn();
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    const staleClose = vi.fn();
    let call = 0;
    globalThis.createImageBitmap = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        await staleGate;
        return { width: 640, height: 360, close: staleClose } as unknown as ImageBitmap;
      }
      if (call === 2) {
        throw new Error('corrupt jpeg');
      }
      return { width: 1280, height: 720, close: vi.fn() } as unknown as ImageBitmap;
    });

    const { canvas, drawImage } = fakeCanvasAndCtx();
    const errors: unknown[] = [];
    const drawnIds: number[] = [];
    const pipeline = new LiveFramePipeline({
      onRendered: ({ frame }) => drawnIds.push(frame.frameId),
      onDecodeError: (e) => errors.push(e),
    });
    pipeline.attach(canvas, null);

    // 1. 过期代次：reset 之后首帧落回必须 close 且不绘制
    pipeline.push(makeFrame(1));
    pipeline.reset();
    releaseStale();
    await Promise.resolve();
    await Promise.resolve();
    expect(staleClose).toHaveBeenCalledTimes(1);
    expect(drawImage).not.toHaveBeenCalled();

    // 2. 损坏帧抛错后流水线不卡死，第 3 帧正常绘制
    pipeline.push(makeFrame(2));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    pipeline.push(makeFrame(3));
    await vi.waitFor(() => expect(drawnIds).toEqual([3]));
    pipeline.dispose();
  });

  it('L3 无 2D 上下文降级单 <img>：按需建 blob URL，翻帧与 dispose 完整 revoke 无泄漏', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let seq = 0;
    const created: string[] = [];
    const revoked: string[] = [];
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:test-${++seq}`;
      created.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });
    try {
      const canvas = document.createElement('canvas');
      canvas.getContext = vi.fn(() => null) as unknown as typeof canvas.getContext;
      const img = document.createElement('img');
      img.decode = vi.fn(async () => undefined);
      const rendered: number[] = [];
      const pipeline = new LiveFramePipeline({
        onRendered: ({ frame }) => rendered.push(frame.frameId),
      });
      pipeline.attach(canvas, img);
      expect(pipeline.usesCanvas).toBe(false);

      pipeline.push(makeFrame(1));
      await vi.waitFor(() => expect(rendered).toEqual([1]));
      expect(created).toEqual(['blob:test-1']);
      expect(revoked).toEqual([]);

      pipeline.push(makeFrame(2));
      await vi.waitFor(() => expect(rendered).toEqual([1, 2]));
      expect(revoked).toEqual(['blob:test-1']);

      pipeline.dispose();
      expect(revoked).toEqual(['blob:test-1', 'blob:test-2']);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
