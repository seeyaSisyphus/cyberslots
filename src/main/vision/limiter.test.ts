/**
 * limiter 信号量单测：并发上限、FIFO 排队、动态 max、max<=0 直通。
 */

import { describe, expect, it } from 'vitest';
import { Limiter } from './limiter';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('Limiter', () => {
  it('并发不超过上限，超限任务排队', async () => {
    const limiter = new Limiter(2);
    let active = 0;
    let peak = 0;
    const task = async (): Promise<void> => {
      active++;
      peak = Math.max(peak, active);
      await sleep(10);
      active--;
    };
    await Promise.all(Array.from({ length: 6 }, () => limiter.run(task)));
    expect(peak).toBe(2);
  });

  it('任务按 FIFO 顺序执行', async () => {
    const limiter = new Limiter(1);
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3].map((id) =>
        limiter.run(async () => {
          order.push(id);
          await sleep(1);
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3]);
  });

  it('max <= 0 直通不限流', async () => {
    const limiter = new Limiter(0);
    let peak = 0;
    let active = 0;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        limiter.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await sleep(5);
          active--;
        }),
      ),
    );
    expect(peak).toBe(5);
  });

  it('max 运行时调整：收紧后新任务排队', async () => {
    const limiter = new Limiter(3);
    limiter.max = 1;
    let active = 0;
    let peak = 0;
    const task = async (): Promise<void> => {
      active++;
      peak = Math.max(peak, active);
      await sleep(5);
      active--;
    };
    await Promise.all(Array.from({ length: 4 }, () => limiter.run(task)));
    expect(peak).toBe(1);
  });

  it('任务抛错透传且释放槽位', async () => {
    const limiter = new Limiter(1);
    let ran = 0;
    await expect(
      limiter.run(async () => {
        ran++;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await limiter.run(async () => {
      ran++;
    });
    expect(ran).toBe(2);
  });

  it('signal 已中止：立即 reject，任务不执行', async () => {
    const limiter = new Limiter(2);
    const ctrl = new AbortController();
    ctrl.abort();
    let ran = false;
    await expect(
      limiter.run(async () => {
        ran = true;
      }, ctrl.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(ran).toBe(false);
  });

  it('排队任务在 signal 中止时移出队列：不执行、不占并发槽', async () => {
    const limiter = new Limiter(1);
    let releaseFirst!: () => void;
    const first = limiter.run(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const ctrl = new AbortController();
    let secondRan = false;
    const second = limiter.run(async () => {
      secondRan = true;
    }, ctrl.signal);
    ctrl.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });

    let thirdRan = false;
    const third = limiter.run(async () => {
      thirdRan = true;
    });
    releaseFirst();
    await first;
    await third;
    expect(secondRan).toBe(false);
    expect(thirdRan).toBe(true);
  });
});
