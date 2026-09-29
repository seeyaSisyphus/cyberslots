/**
 * @vitest-environment jsdom
 *
 * useDripText（正文流式 drip 平滑）回归：
 * - 目标增长按节拍渐进释放（不是一次性整段上屏），且最终收齐；
 * - 大积压在排空上界内自适应加速；
 * - 目标回退/换段（非前缀延续）立即整体对齐；
 * - 非流式（active=false）立即对齐不做动画；
 * - emoji（代理对）不被切开。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tickForLength, useDripText } from './useDripText';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Probe({ target, active }: { target: string; active: boolean }): JSX.Element {
  const shown = useDripText(target, active);
  return <div data-testid="out">{shown}</div>;
}

const text = (): string => host.querySelector('[data-testid="out"]')?.textContent ?? '';

async function render(target: string, active = true): Promise<void> {
  await act(async () => {
    root.render(<Probe target={target} active={active} />);
  });
}

async function tick(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

describe('useDripText', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
  });

  it('目标增长渐进释放并最终收齐（不一拍整段上屏）', async () => {
    await render('');
    await render('你好，这是第一段正文。');
    // 首拍前不上屏；一拍后开始渐进释放。
    const before = text();
    await tick(40);
    const mid = text();
    expect(mid.length).toBeGreaterThan(before.length === mid.length ? 0 : before.length);
    expect(mid.length).toBeLessThan('你好，这是第一段正文。'.length);
    // 排空上界 ~320ms：1s 后必须收齐。
    await tick(1000);
    expect(text()).toBe('你好，这是第一段正文。');
  });

  it('低速追加回归逐字（打字机底噪）', async () => {
    await render('');
    await render('a');
    await tick(40);
    expect(text()).toBe('a');
    await render('ab');
    await tick(40);
    expect(text()).toBe('ab');
  });

  it('大积压自适应加速：300 字快速排大头，尾部几何收齐', async () => {
    await render('');
    const big = 'x'.repeat(300);
    await render(big);
    await tick(40);
    const early = text();
    expect(early.length).toBeGreaterThan(10); // 大积压每拍释放远不止 1 字
    await tick(700); // ~2 倍时间常数：几何排空大头已去（(7/8)^18 ≈ 0.09）
    expect(text().length).toBeGreaterThan(270);
    await tick(2500); // 尾部逐字收齐
    expect(text()).toBe(big);
  });

  it('目标回退/换段（非前缀延续）立即整体对齐', async () => {
    await render('');
    await render('第一回合正文很长很长');
    await tick(40); // 释放了一部分
    expect(text()).not.toBe('第二回合');
    await render('第二回合'); // 换回合：新目标不以旧显示为前缀
    expect(text()).toBe('第二回合');
  });

  it('非流式（active=false）立即对齐不做动画', async () => {
    await render('已经完成的正文，不需要打字机', false);
    expect(text()).toBe('已经完成的正文，不需要打字机');
  });

  it('emoji 代理对不被切开（瞬时不出现半个 surrogate）', async () => {
    await render('');
    await render('好👍🏽耶');
    // 逐拍推进过程中任一时刻都不应出现孤立高代理项（渲染成 ）。
    for (let i = 0; i < 20; i += 1) {
      await tick(40);
      const s = text();
      for (let j = 0; j < s.length; j += 1) {
        const c = s.charCodeAt(j);
        if (c >= 0xd800 && c <= 0xdbff) {
          expect(s.charCodeAt(j + 1) >= 0xdc00 && s.charCodeAt(j + 1) <= 0xdfff).toBe(true);
        }
      }
    }
    expect(text()).toBe('好👍🏽耶');
  });

  it('长正文降拍：正文超阈值后释放变慢，但仍在有限拍内收齐', async () => {
    await render('');
    // 12k 字落在第二档（80ms）—— 每 2 个基拍释放一次。
    const big = 'y'.repeat(12_000);
    await render(big);
    await tick(40);
    const after1 = text().length;
    await tick(40); // 第二个基拍：应释放
    const after2 = text().length;
    expect(after2).toBeGreaterThan(after1);
    // 排空时间常数与档位无关：给足时间必须收齐（不是无限拖）。
    await tick(30_000);
    expect(text()).toBe(big);
  });

  it('tickForLength 档位边界', () => {
    expect(tickForLength(0)).toBe(40);
    expect(tickForLength(8_000)).toBe(40);
    expect(tickForLength(8_001)).toBe(80);
    expect(tickForLength(20_000)).toBe(80);
    expect(tickForLength(20_001)).toBe(120);
    expect(tickForLength(40_000)).toBe(120);
    expect(tickForLength(40_001)).toBe(160);
    expect(tickForLength(10_000_000)).toBe(160);
  });
});
