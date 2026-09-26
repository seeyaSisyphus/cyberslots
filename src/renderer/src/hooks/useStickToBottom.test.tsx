// @vitest-environment jsdom
/**
 * useStickToBottom —— 桌面端「流式输出时上滑又被自动贴底」竞争回归。
 *
 * 缺陷（用户报障）：流式输出期滚轮上滑，ResizeObserver 会抢在滚轮那次 scroll 事件
 * 投递到主线程**之前**执行钉底 —— 此时主线程读到的 scrollTop 还是旧的「贴底」值，
 * 于是 `scrollTop = scrollHeight` 把用户刚滚出来的位置抹掉；随后到达的 scroll 事件
 * 又读到被抹平后的贴底位置（near=true），把跟随态「确认」保留。表现 = 越流越粘，
 * 上滑之后 AI 一继续输出就被拽回底部。
 *
 * 三道闸各自都要有用例（缺一即复发）：
 *   闸 1 输入层立即打断（滚轮/触摸，先于滚动生效）；
 *   闸 2 位置归属校验（视口不在我们上次留下的位置就不写，与事件时序无关）；
 *   闸 3 粘性打断 + 复挂门禁（near=true 不得单凭读数恢复跟随）。
 * 并守住两条既有行为：内容不满一屏复位贴底、真贴底时逐帧跟随（含真实回到底缘后复挂）。
 *
 * 另含 2026-09-20 修过的回归：BrowserPanel / ComputerPanel 复用的本 hook 缺
 * ChatView 私有实现里的「不满一屏」分支，导致 atBottom 永无机会纠正、
 * 「回到底部」按钮悬在无可滚动的列表上。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useStickToBottom } from './useStickToBottom';

let container: HTMLDivElement;
let root: Root;
let api: ReturnType<typeof useStickToBottom> | null = null;
let roCallbacks: Array<() => void> = [];
/** jsdom 无布局引擎：用一个可变的 scrollTop 模拟真实滚动位置（钉底会改写它）。 */
let scrollTop = 0;
let scrollHeight = 1000;
let clientHeight = 200;

/** jsdom 无 ResizeObserver：捕获回调供用例手动触发（hook 内不依赖布局计算）。 */
class ResizeObserverStub {
  constructor(cb: () => void) {
    roCallbacks.push(cb);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function Probe(): JSX.Element {
  api = useStickToBottom([1, 2, 3], 'k');
  return (
    <div ref={api.scrollRef} onScroll={api.onScroll}>
      <div ref={api.contentRef} />
    </div>
  );
}

/** 给滚动容器装上 jsdom 不提供的布局度量（scrollTop 反映真实位置，可被钉底改写）。 */
function geo(el: HTMLElement, height: number, viewport: number, top: number): void {
  scrollHeight = height;
  clientHeight = viewport;
  scrollTop = top;
  Object.defineProperty(el, 'scrollHeight', { get: () => scrollHeight, configurable: true });
  Object.defineProperty(el, 'clientHeight', { get: () => clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', {
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - clientHeight)));
    },
    configurable: true,
  });
}

function scroller(): HTMLElement {
  return container.firstChild as HTMLElement;
}

/** 内容高度变化 → 逐帧贴底的回调（真实实现由 ResizeObserver 触发）。 */
async function fireResize(): Promise<void> {
  await act(async () => {
    for (const cb of roCallbacks) cb();
  });
}

/** 滚轮：在滚动生效前就把用户意图交给 hook（真实实现里这是 compositor 之前的输入事件）。 */
async function wheel(el: HTMLElement, deltaY: number): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
  });
}

async function scrollTo(el: HTMLElement, top: number): Promise<void> {
  await act(async () => {
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
}

/** 只投递一次 scroll 事件（位置已由 geo 设好）。 */
async function fireScroll(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
}

/** jsdom 的 TouchEvent 不接受普通对象当 touches：手工挂 touches 后投递。 */
async function touch(el: HTMLElement, type: 'touchstart' | 'touchmove' | 'touchend', clientY?: number): Promise<void> {
  await act(async () => {
    const ev = new Event(type, { bubbles: true }) as Event & { touches?: unknown };
    Object.defineProperty(ev, 'touches', { value: clientY == null ? [] : [{ clientY }] });
    el.dispatchEvent(ev);
  });
}

async function render(): Promise<void> {
  await act(async () => {
    root.render(<Probe />);
  });
  // 越过 resetKey 的 500ms switchGuard 窗口，否则离底判定会被屏蔽
  await act(async () => {
    vi.advanceTimersByTime(600);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  roCallbacks = [];
  scrollTop = 0;
  scrollHeight = 1000;
  clientHeight = 200;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('useStickToBottom', () => {
  // ───────────────────────────── 本次修复的核心竞争 ─────────────────────────────

  it('闸 1：贴底态滚轮上滚后，内容增高触发 ResizeObserver 不得钉底（合成器已滚动、scroll 事件尚未投递）', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800); // 初始贴底

    // 用户滚轮上滚：此时主线程还没收到 scroll 事件，scrollTop 读数仍是旧的贴底值。
    await wheel(el, -120);

    // 同帧内容增高（流式 drip 撑高）→ ResizeObserver 回调先到主线程。
    geo(el, 1400, 200, 800);
    await fireResize();

    // 用户位置必须原样保留（旧实现在这里会写成 1400 = 拽回底部）。
    expect(scrollTop).toBe(800);
    expect(api!.atBottom).toBe(false);
  });

  it('闸 3：打断后 scroll 事件读到 near=true（惯性残帧/钉底落位伪装）不得复挂跟随', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);

    await wheel(el, -120); // 打断
    // 打断后视口被推到「接近底部但未到缘」的位置（惯性残帧的典型读数）：
    // scrollHeight 1200 - 940 - 200 = 60 → near（<80）但未到缘（>12）。
    geo(el, 1200, 200, 940);
    await fireScroll(el);

    expect(api!.atBottom).toBe(false);
    // 静止窗口过去也不得复挂（未真实到底缘）。
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(api!.atBottom).toBe(false);

    // 此时内容继续增高 → 仍不得钉底。
    geo(el, 1500, 200, 940);
    await fireResize();
    expect(scrollTop).toBe(940);
  });

  it('打断后下滚停在 near 带内（12~80px）：必须恢复跟随，不得留下「不跟随也没按钮」死区', async () => {
    await render();
    const el = scroller();
    geo(el, 2000, 200, 1800); // 贴底
    await fireScroll(el);

    await wheel(el, -120); // 上滚打断
    expect(api!.atBottom).toBe(false);

    await wheel(el, 120); // 明确向下回滚
    // 滚轮一格约 100px：停在距底 50px（near 带内，但够不到 12px 的严格到缘）。
    geo(el, 2000, 200, 1750); // 2000 - 1750 - 200 = 50 → near，非 atEdge
    await fireScroll(el);

    // 旧缺陷：near 被「downwardIntent」放行后跟随态置真、按钮随之隐藏，
    // 但粘性打断只在 12px 内才清除 → canFollow() 恒假、按钮又不显示，
    // 内容在视口下方增高不产生 scroll 事件，用户被卡在「静默不跟随」态。
    expect(api!.atBottom).toBe(true);
    // 跟随必须真的活着：内容增高 → 钉底（用当前实际位置推进，避免测试自己
    // 把视口挪到基准之外而误判）。
    geo(el, 2400, 200, scrollTop);
    await fireResize();
    expect(scrollTop).toBe(2200); // 2400 - 200
  });

  it('闸 2：视口被挪走（无输入信号通道）时位置归属校验拒绝写回，不抹掉用户位置', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireScroll(el); // 让 onScroll 记录位置基准（挂载时的基准是 scrollHeight=0 的旧值）
    expect(api!.atBottom).toBe(true);
    geo(el, 1000, 200, 800);
    await fireResize(); // 贴底写一次，建立「我们上次留下的位置」基准
    expect(scrollTop).toBe(800);

    // 模拟拖滚动条/其他程序化滚动：位置变了但没有可识别的输入信号。
    geo(el, 1000, 200, 300);
    await fireResize();

    // 位置归属校验：不在我们上次留下的位置 → 一律不写。
    expect(scrollTop).toBe(300);
  });

  it('拖滚动条通道（无滚轮事件）：scrollTop 真实向历史位移即打断，随后增高不钉底', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireResize();
    expect(api!.atBottom).toBe(true);

    await scrollTo(el, 300); // 真实向历史方向移动
    expect(api!.atBottom).toBe(false);

    geo(el, 1400, 200, 300);
    await fireResize();
    expect(scrollTop).toBe(300);
  });

  it('复挂：滚轮下滚真实到底缘后恢复跟随，新内容继续贴底（不得修成永久离底）', async () => {
    await render();
    const el = scroller();
    geo(el, 1200, 200, 1000);
    await wheel(el, -120); // 先上滚打断
    expect(api!.atBottom).toBe(false);

    // 明确向下回滚（滚轮下滚）+ 真实到底缘 → 复挂。
    await wheel(el, 120);
    await scrollTo(el, 1000); // scrollHeight 1200 - 1000 - 200 = 0 → 到底缘
    expect(api!.atBottom).toBe(true);

    // 复挂后内容增高 → 继续贴底。
    geo(el, 1500, 200, 1000);
    await fireResize();
    expect(scrollTop).toBe(1300); // 1500 - 200
  });

  it('「回到底部」按钮：恢复跟随并贴底，之后新内容继续跟随', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await wheel(el, -120);
    expect(api!.atBottom).toBe(false);

    await act(async () => {
      api!.scrollToBottom();
    });
    expect(api!.atBottom).toBe(true);

    geo(el, 1600, 200, 800);
    await fireResize();
    expect(scrollTop).toBe(1400);
  });

  it('interrupt()（刻度条/吸顶提问胶囊跳转前调用）：置粘性打断，在途推流不得把落点拽回底部', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireResize();
    expect(api!.atBottom).toBe(true);

    // 跳转：先打断，再落到历史位置（模拟 scrollIntoView 的落点）。
    await act(async () => {
      api!.interrupt();
    });
    await scrollTo(el, 200);

    // 在途推流增高 → 不得拽回。
    geo(el, 1500, 200, 200);
    await fireResize();
    expect(scrollTop).toBe(200);
    expect(api!.atBottom).toBe(false);
  });

  it('interrupt() 不置 upwardGesture：打断后停在底缘只能靠静止窗口复挂，该通道不得被废掉', async () => {
    await render();
    const el = scroller();
    geo(el, 2000, 200, 1800); // 贴底（2000 - 1800 - 200 = 0）
    await fireScroll(el); // 记录位置基准，后续 scroll 的 step 才是 0

    await act(async () => {
      api!.interrupt();
    });

    // 停在底缘（dist=0）且本次 scroll 的 step=0 → 向下累计位移为 0，够不到 4px 的
    // 显式复挂门槛（`atEdge && accum>=4`）。此时**唯一**能复挂的通道就是 120ms
    // 静止确认窗口，而它被 `!upwardGesture` 守着 —— 若 interrupt() 误置
    // upwardGesture（程序化跳转没有手势来收尾，该标志再也不会被复位），窗口被跳过，
    // 跟随就此永久锁死：按钮消失、后续内容再也不贴底。
    await fireScroll(el);

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(api!.atBottom).toBe(true);

    geo(el, 2400, 200, 1800);
    await fireResize();
    expect(scrollTop).toBe(2200); // 2400 - 200，跟随已恢复
  });

  it('触摸通道：手指下滑累计超过阈值即打断（慢拖单帧位移过不了逐帧阈值）', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);

    await touch(el, 'touchstart', 100);
    // 三帧各 3px（慢速拖动）：逐帧取阈值永远过不了，必须按累计位移判定。
    for (const y of [103, 106, 109]) await touch(el, 'touchmove', y);

    geo(el, 1400, 200, 800);
    await fireResize();
    expect(scrollTop).toBe(800);
    expect(api!.atBottom).toBe(false);
  });

  // ───────────────────────────── 既有行为不回归 ─────────────────────────────

  it('上滚离底后内容收缩到不足一屏 → 复位贴底（2026-09-20 修的缺陷）', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 500);

    // 用户上滚离底
    await act(async () => {
      api!.onScroll();
    });
    expect(api!.atBottom).toBe(false);

    // 内容收缩到不足一屏 → ResizeObserver 触发，应就地复位贴底
    geo(el, 120, 200, 0);
    await fireResize();
    expect(api!.atBottom).toBe(true);
  });

  it('仍在贴底态时 ResizeObserver 逐帧贴底（既有行为不回归）', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 0);

    await fireResize();
    expect(api!.atBottom).toBe(true);
    expect(scrollTop).toBe(800); // 1000 - 200
  });

  it('回调接线：onPersist 收到贴底/离底两态（切会话位置记忆的数据源）', async () => {
    const persist: Array<boolean> = [];
    function ProbeWithCallbacks(): JSX.Element {
      api = useStickToBottom([1, 2, 3], 'k', {
        onPersist: (_el, atBottom) => persist.push(atBottom),
      });
      return (
        <div ref={api.scrollRef} onScroll={api.onScroll}>
          <div ref={api.contentRef} />
        </div>
      );
    }
    await act(async () => {
      root.render(<ProbeWithCallbacks />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    const el = scroller();
    geo(el, 1000, 200, 800);

    // 上滚到明确离底 → onPersist(false)
    await wheel(el, -120);
    await scrollTo(el, 200); // 1000 - 200 - 200 = 600 → 明确离底
    expect(persist[persist.length - 1]).toBe(false);

    // 滚回底部 → onPersist(true)
    await wheel(el, 120);
    await scrollTo(el, 800); // 1000 - 800 - 200 = 0 → 到底
    expect(persist[persist.length - 1]).toBe(true);
  });
});
