// @vitest-environment jsdom
/**
 * shared-ui ThinkingRevealWindow DOM/行为契约（跨端唯一实现的搬移保真锚点）：
 * - 外层逐字保留 `ml-[6px] mt-1.5 border-l-2 border-line pl-3.5`（左缩进 + 实色左边线，
 *   渐隐遮罩不作用于该层 —— 左边线必须保持实色连续）；
 * - 正文逐字保留 `no-scrollbar h-auto whitespace-pre-wrap leading-6 [overflow-wrap:anywhere]`；
 * - 流式 `max-h-[120px]` / 终态 `max-h-72`（5 行 120px 与展开全文两档）；
 * - 顶部遮罩只在 `scrollTop > 2` 时挂 `BODY_TOP_FADE_MASK`（WebkitMaskImage / maskImage
 *   必须成对），回到顶部即摘除；流式中写入后自动贴底（`scrollTop = scrollHeight`）；
 * - `text.trimEnd()` 后渲染；tone 默认 ink-soft，ink-faint 用于活动窗/组内推理正文；
 * - `className` / `textClassName` 追加在基础类名之后（端内只注入字号与墨色）。
 *
 * 任一类名/遮罩判据/贴底行为被「顺手重写」，本文件即红 —— 防止四端消费点各自漂移。
 */
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { BODY_TOP_FADE_MASK } from '@shared/fadeMasks';

import { ThinkingRevealWindow } from './ThinkingRevealWindow';

interface Mounted {
  host: HTMLDivElement;
  root: Root;
}

/** 挂载一个受控容器；调用方断言后必须 unmount + remove（测试基建自检要求）。 */
async function mount(node: ReactNode): Promise<Mounted> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return { host, root };
}

async function unmount({ host, root }: Mounted): Promise<void> {
  await act(async () => root.unmount());
  host.remove();
}

/** 旧四处实现逐字一致的层结构：外层缩进框 + 内层滚动视窗。 */
function parts(mounted: Mounted): { outer: HTMLDivElement; body: HTMLDivElement } {
  const outer = mounted.host.firstElementChild as HTMLDivElement;
  const body = outer.firstElementChild as HTMLDivElement;
  return { outer, body };
}

/** 成对读取顶部渐隐遮罩（标准属性 + Webkit 前缀，二者必须同值）。 */
function maskOf(body: HTMLDivElement): { standard: string; webkit: string } {
  const style = body.style as CSSStyleDeclaration & { webkitMaskImage?: string };
  return {
    standard: style.maskImage || style.getPropertyValue('mask-image'),
    webkit: style.webkitMaskImage || style.getPropertyValue('-webkit-mask-image'),
  };
}

/**
 * jsdom 的 CSSOM 会把渐变序列化：省略默认方向 `to bottom`、`#000` → `rgb(0, 0, 0)`。
 * 断言仍绑定真源常量（换成 WINDOW_TOP_FADE_MASK 会红），只按同一口径归一后比对。
 */
function normalizedCss(css: string): string {
  return css.replace('to bottom, ', '').replaceAll('#000', 'rgb(0, 0, 0)');
}

/** 外层导轨类名（前缀复用 ACTIVITY_RAIL_AXIS_CLASS 单一真源，再追加 mt-1.5 border-line）。 */
const OUTER_CLASSES = ['ml-[6px]', 'border-l-2', 'pl-3.5', 'mt-1.5', 'border-line'];

/** 旧实现逐字一致的正文基础类名（顺序即契约；其后接墨色 / 限高 / 端内字号）。 */
const BODY_BASE_CLASSES = ['no-scrollbar', 'h-auto', 'whitespace-pre-wrap', 'leading-6', '[overflow-wrap:anywhere]'];

describe('shared-ui ThinkingRevealWindow DOM 契约', () => {
  it('终态默认渲染：外层缩进/实色左边线、正文限高 max-h-72、tone 默认 ink-soft、尾随空白被裁掉', async () => {
    const mounted = await mount(<ThinkingRevealWindow text={'REASONING  \n\n'} streaming={false} textClassName="text-[13px]" />);
    const { outer, body } = parts(mounted);

    expect(Array.from(outer.classList)).toEqual(OUTER_CLASSES);
    expect(Array.from(body.classList)).toEqual([
      'no-scrollbar',
      'h-auto',
      'whitespace-pre-wrap',
      'leading-6',
      'text-ink-soft',
      '[overflow-wrap:anywhere]',
      'max-h-72',
      'overflow-y-auto',
      'text-[13px]',
    ]);
    expect(body.textContent).toBe('REASONING');
    expect(maskOf(body)).toEqual({ standard: '', webkit: '' });

    // 终态写入新正文：不自动贴底（只有流式才滚到底），遮罩保持不挂。
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 480 });
    await act(async () => {
      mounted.root.render(<ThinkingRevealWindow text={'REASONING TAIL'} streaming={false} textClassName="text-[13px]" />);
    });
    expect(body.scrollTop).toBe(0);
    expect(maskOf(body)).toEqual({ standard: '', webkit: '' });

    await unmount(mounted);
  });

  it('流式：正文限高 max-h-[120px]，写入后自动贴底并挂上成对遮罩', async () => {
    const mounted = await mount(<ThinkingRevealWindow text="HEAD" streaming textClassName="text-[13px]" />);
    const { body } = parts(mounted);

    expect(body.classList).toContain('max-h-[120px]');
    expect(body.classList).not.toContain('max-h-72');

    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 480 });
    await act(async () => {
      mounted.root.render(<ThinkingRevealWindow text="HEAD TAIL" streaming textClassName="text-[13px]" />);
    });

    expect(body.scrollTop).toBe(480);
    expect(maskOf(body)).toEqual({ standard: normalizedCss(BODY_TOP_FADE_MASK), webkit: normalizedCss(BODY_TOP_FADE_MASK) });

    await unmount(mounted);
  });

  it('StrictMode 重挂载恢复：流式不覆盖保存位置，遮罩同步恢复，后续新正文仍自动贴底', async () => {
    const positions: number[] = [];
    const mounted = await mount(
      <StrictMode>
        <ThinkingRevealWindow
          text="HEAD"
          streaming
          restoreScrollTop={60}
          onScrollPositionChange={(top) => positions.push(top)}
        />
      </StrictMode>,
    );
    const { body } = parts(mounted);
    expect(body.scrollTop).toBe(60);
    expect(maskOf(body)).toEqual({ standard: normalizedCss(BODY_TOP_FADE_MASK), webkit: normalizedCss(BODY_TOP_FADE_MASK) });
    expect(positions).toContain(60);

    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 480 });
    await act(async () => {
      mounted.root.render(
        <StrictMode>
          <ThinkingRevealWindow text="HEAD TAIL" streaming restoreScrollTop={60} onScrollPositionChange={(top) => positions.push(top)} />
        </StrictMode>,
      );
    });
    expect(body.scrollTop).toBe(480);

    body.scrollTop = 40;
    await act(async () => {
      body.dispatchEvent(new Event('scroll'));
    });
    expect(positions).toContain(40);
    await unmount(mounted);
  });

  it('用户滚动：scrollTop > 2 挂遮罩，回到顶部摘除；同值重复滚动不重挂', async () => {
    const mounted = await mount(<ThinkingRevealWindow text="BODY" streaming={false} textClassName="text-[13px]" />);
    const { body } = parts(mounted);

    body.scrollTop = 40;
    await act(async () => {
      body.dispatchEvent(new Event('scroll'));
    });
    expect(maskOf(body)).toEqual({ standard: normalizedCss(BODY_TOP_FADE_MASK), webkit: normalizedCss(BODY_TOP_FADE_MASK) });

    // scrolled === hasScrolledTop：不产生额外状态更新，遮罩保持（不是「每次滚动都重挂」）。
    await act(async () => {
      body.dispatchEvent(new Event('scroll'));
    });
    expect(maskOf(body)).toEqual({ standard: normalizedCss(BODY_TOP_FADE_MASK), webkit: normalizedCss(BODY_TOP_FADE_MASK) });

    // 边界：恰好 2px 不算「顶部有被卷入的行」。
    body.scrollTop = 2;
    await act(async () => {
      body.dispatchEvent(new Event('scroll'));
    });
    expect(maskOf(body)).toEqual({ standard: '', webkit: '' });

    await unmount(mounted);
  });

  it('tone=ink-faint 与 className/textClassName 追加在基础类名之后（12.5px 推理正文）', async () => {
    const mounted = await mount(
      <ThinkingRevealWindow text="BODY" streaming={false} tone="ink-faint" className="mt-3" textClassName="text-[12.5px]" />,
    );
    const { outer, body } = parts(mounted);

    expect(Array.from(outer.classList)).toEqual([...OUTER_CLASSES, 'mt-3']);
    expect(Array.from(body.classList)).toEqual([
      'no-scrollbar',
      'h-auto',
      'whitespace-pre-wrap',
      'leading-6',
      'text-ink-faint',
      '[overflow-wrap:anywhere]',
      'max-h-72',
      'overflow-y-auto',
      'text-[12.5px]',
    ]);
    expect(body.classList).not.toContain('text-ink-soft');

    await unmount(mounted);
  });

  it('maxLines（详细过程档）：按 calc(N × 1lh) 限高、不叠加 max-h-72/120px，流式仍自动贴底', async () => {
    for (const streaming of [false, true]) {
      const mounted = await mount(<ThinkingRevealWindow text="BODY" streaming={streaming} maxLines={20} />);
      const { body } = parts(mounted);
      // jsdom 的 cssstyle 会把 `calc(20 * 1lh)` 归一成 `calc(20lh)`；两种形态都接受。
      expect(body.style.maxHeight).toMatch(/^calc\(20\s*\*?\s*1?lh\)$/);
      // 标准档的 px 限高必须让位（max-h-72 = 288px 会把 20 行提前截断）。
      expect(body.classList).not.toContain('max-h-72');
      expect(body.classList).not.toContain('max-h-[120px]');
      expect(body.classList).toContain('overflow-y-auto');
      expect(body.classList).toContain('leading-6');
      await unmount(mounted);
    }
  });

  it('maxLines 缺省（标准档）：不写 style.maxHeight，类名与改造前逐字一致', async () => {
    const mounted = await mount(<ThinkingRevealWindow text="BODY" streaming={false} />);
    const { body } = parts(mounted);
    expect(body.style.maxHeight).toBe('');
    expect(body.classList).toContain('max-h-72');
    await unmount(mounted);
  });

  it('textClassName 缺省：基础类名不夹带空类名 token', async () => {
    const mounted = await mount(<ThinkingRevealWindow text="BODY" streaming={false} />);
    const { body } = parts(mounted);

    expect(body.className).toBe(
      [...BODY_BASE_CLASSES.slice(0, 4), 'text-ink-soft', '[overflow-wrap:anywhere]', 'max-h-72', 'overflow-y-auto'].join(' '),
    );

    await unmount(mounted);
  });
});
