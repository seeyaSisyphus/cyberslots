import { describe, expect, it, vi } from 'vitest';
import { SharedHistoryImageCache } from './HistoryImageCache';

const outcome = (text: string) => ({ ok: true as const, text });

describe('SharedHistoryImageCache', () => {
  it('命中刷新 LRU，热会话不会被后续 32 个会话挤出', async () => {
    const cache = new SharedHistoryImageCache();
    const transcribe = vi.fn(async (paths: string[]) => new Map(paths.map((p) => [p, outcome(p)])));
    await cache.resolve('hot', ['hot.png'], transcribe);
    for (let i = 0; i < 31; i++) await cache.resolve(`s${i}`, [`${i}.png`], transcribe);
    // hot 在第 32 个新会话之前命中会刷新到队首；再加入一个会话仍应保留 hot。
    await cache.resolve('hot', ['hot.png'], transcribe);
    await cache.resolve('new', ['new.png'], transcribe);
    await cache.resolve('hot', ['hot.png'], transcribe);
    expect(transcribe.mock.calls.filter((call) => call[0].includes('hot.png'))).toHaveLength(1);
  });

  it('交叠路径共享前批并只补缺失项', async () => {
    const cache = new SharedHistoryImageCache();
    const seen: string[] = [];
    const transcribe = vi.fn(async (paths: string[]) => {
      seen.push(...paths);
      await new Promise((resolve) => setTimeout(resolve, 1));
      return new Map(paths.map((p) => [p, outcome(p)]));
    });
    await Promise.all([
      cache.resolve('r', ['a', 'b'], transcribe),
      cache.resolve('r', ['b', 'c'], transcribe),
    ]);
    expect(seen.sort()).toEqual(['a', 'b', 'c']);
  });

  it('delete 后在途任务完成也不会复活缓存', async () => {
    const cache = new SharedHistoryImageCache();
    const transcribe = vi.fn(async (paths: string[]) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Map(paths.map((p) => [p, outcome(p)]));
    });
    const pending = cache.resolve('r', ['a'], transcribe);
    cache.delete('r');
    await pending;
    expect((cache as unknown as { cache: Map<string, unknown> }).cache.has('r')).toBe(false);
  });
});
