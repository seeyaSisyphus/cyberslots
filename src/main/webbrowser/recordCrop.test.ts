/**
 * @vitest-environment node
 *
 * 裁图落盘的「空白帧退化」测试（用户实测 P0：6 张交付裁图里 3 张纯白）。
 *
 * 判据是**交付物语义**而不是实现细节：
 *  - 有内容的重裁图 → 原样写盘；
 *  - 空白（点完就收起的菜单/弹窗）→ 退回采集时刻缩略图，**不再交付白图**；
 *  - 连缩略图都没有 → 不产附件（宁可缺图，也不给误导性证据）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const thumbPng = Buffer.from('THUMB');
vi.mock('electron', () => ({
  nativeImage: {
    createFromDataURL: () => ({ isEmpty: () => false, toPNG: () => thumbPng }),
  },
}));

const { ensureStepCrops, storeRecordCrop } = await import('./recordCrop');

const solid = (rgba: [number, number, number, number]): Buffer => {
  const b = Buffer.alloc(60 * 60 * 4);
  for (let i = 0; i < 60 * 60; i++) b.set(rgba, i * 4);
  return b;
};
const img = (bitmap: Buffer) => ({
  toBitmap: () => bitmap,
  toPNG: () => Buffer.from('REAL'),
});

let root = '';
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'rec-crop-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('storeRecordCrop', () => {
  it('有内容的帧：直接写盘并返回目录（供登记回收）', () => {
    const bitmap = solid([255, 255, 255, 255]);
    bitmap.set([10, 10, 10, 255], 0);
    bitmap.set([90, 90, 90, 255], 400);
    const saved = storeRecordCrop({ root, image: img(bitmap) as never });
    expect(saved).toBeTruthy();
    expect(existsSync(saved!.path)).toBe(true);
    expect(readFileSync(saved!.path).toString()).toBe('REAL');
    expect(saved!.dir.startsWith(root)).toBe(true);
  });

  it('空白帧 + 缩略图：退回采集时刻的缩略图（不再交付白图）', () => {
    const saved = storeRecordCrop({ root, image: img(solid([255, 255, 255, 255])) as never, thumbDataUrl: 'data:x' });
    expect(saved).toBeTruthy();
    expect(readFileSync(saved!.path)).toEqual(thumbPng);
  });

  it('空白帧且无缩略图：不产附件（不留白图，也不留空目录）', () => {
    expect(storeRecordCrop({ root, image: img(solid([255, 255, 255, 255])) as never })).toBeUndefined();
    // 截图链路直接失败（image=null）同样按空白处理
    expect(storeRecordCrop({ root, image: null, thumbDataUrl: 'data:x' })).toBeTruthy();
    expect(storeRecordCrop({ root, image: null })).toBeUndefined();
  });
});

describe('ensureStepCrops', () => {
  const step = (id: string, over: Record<string, unknown> = {}) => ({
    id, action: 'click', ownership: 'external', createdAt: 0,
    box: { x: 0, y: 0, width: 10, height: 10 }, ...over,
  });

  it('只补请求的步骤；已有可用附件则复用；无 box 跳过', async () => {
    const steps = [
      step('a'),
      step('b', { attachmentPath: '/tmp/exists.png' }),
      step('c', { box: undefined }),
      step('d'),
    ];
    writeFileSync('/tmp/exists.png', 'x');
    const seen: string[] = [];
    await ensureStepCrops(steps as never, new Set(['a', 'b', 'c']), async (s) => {
      seen.push(s.id);
      return `/tmp/${s.id}.png`;
    });
    expect(seen).toEqual(['a']);
    expect((steps[0] as { attachmentPath?: string }).attachmentPath).toBe('/tmp/a.png');
    rmSync('/tmp/exists.png', { force: true });
    rmSync('/tmp/a.png', { force: true });
  });

  it('截图失败不阻塞其余步骤', async () => {
    const steps = [step('a'), step('b')];
    await ensureStepCrops(steps as never, new Set(['a', 'b']), async (s) => {
      if (s.id === 'a') throw new Error('boom');
      return `/tmp/${s.id}.png`;
    });
    expect((steps[0] as { attachmentPath?: string }).attachmentPath).toBeUndefined();
    expect((steps[1] as { attachmentPath?: string }).attachmentPath).toBe('/tmp/b.png');
  });
});
