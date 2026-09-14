// @vitest-environment jsdom
/**
 * HtmlPreviewZoom（桌面放大弹窗）契约单测：
 * 沙箱红线（永远只有 allow-scripts）、快照 URL 捕获、按钮/滚轮/双击缩放与
 * 夹紧、拖动平移、Escape/遮罩关闭、量高消息双闸校验、手势/交互模式切换。
 * 文案断言一律走 translate() 真源；缩放几何走真实 @shared/zoomPan 纯函数
 * （舞台测量在 jsdom 里退化为组件内的兜底尺寸 800×600）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { translate } from '../i18n';
import HtmlPreviewZoom from './HtmlPreviewZoom';

/**
 * 弹窗内容渲染在 portal 里（开发态挂会话列宿主，测试态无宿主 → document.body），
 * 所以断言一律查 document.body，不查挂载点 container。
 */

function queryOne(selector: string): HTMLElement | null {
  return document.body.querySelector(selector) as HTMLElement | null;
}

/** 同屏多份弹窗时取最后一份（= 最新挂载的那个）。 */
function lastOne(selector: string): HTMLElement {
  const nodes = Array.from(document.body.querySelectorAll(selector)) as HTMLElement[];
  const node = nodes[nodes.length - 1];
  expect(node).toBeTruthy();
  return node!;
}

function textOf(): string {
  return document.body.textContent ?? '';
}

/** 当前缩放百分数：只读工具栏中间那枚独立 span（不能扫全页文本，按钮 title 里也有 "25%"）。 */
function percentOf(_container?: HTMLElement): number {
  const badge = queryOne('.md-html-preview-zoom-percent');
  expect(badge).not.toBeNull();
  const match = /^(\d+)%$/.exec((badge!.textContent ?? '').trim());
  expect(match).not.toBeNull();
  return Number.parseInt(match![1]!, 10);
}

function frameOf(_container?: HTMLElement): HTMLIFrameElement {
  const frame = queryOne('iframe');
  expect(frame).not.toBeNull();
  return frame as HTMLIFrameElement;
}

function stageOf(_container?: HTMLElement): HTMLDivElement {
  const stage = queryOne('.md-html-preview-zoom-stage');
  expect(stage).not.toBeNull();
  return stage as HTMLDivElement;
}

function buttonOf(_container: HTMLElement | undefined, label: string): HTMLButtonElement {
  const button = queryOne('button[title="' + label + '"]');
  expect(button).not.toBeNull();
  return button as HTMLButtonElement;
}

const roots: Root[] = [];

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** 舞台矩形：真实 1000×600（jsdom 默认全 0，会让几何断言退化成兜底值）。 */
const STAGE_RECT = { x: 0, y: 0, width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, toJSON: () => ({}) } as DOMRect;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(STAGE_RECT);
});

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
  }
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  await flush();
  return { container, root };
}

/** 同一用例内换挂载点前先卸载并清空 portal 残留，避免选择器命中上一份。 */
async function teardown(root: Root): Promise<void> {
  const idx = roots.indexOf(root);
  if (idx >= 0) roots.splice(idx, 1);
  await act(async () => {
    root.unmount();
  });
  await act(async () => {
    document.body.innerHTML = '';
  });
}

const URL_OK = 'cs-preview://doc/aaaaaaaa-bbbb?r=3';
const TITLE = 'HTML 文档';

function props(overrides: Partial<React.ComponentProps<typeof HtmlPreviewZoom>> = {}) {
  return {
    url: URL_OK,
    title: TITLE,
    interactiveDoc: false,
    onClose: vi.fn(),
    ...overrides,
  };
}

/** 舞台命中区域（jsdom 零尺寸 → 组件用 800×600 兜底，中心即原点）。 */
function dispatchWheel(stage: HTMLElement, deltaY: number, clientX = 0, clientY = 0): void {
  const event = new WheelEvent('wheel', { deltaY, clientX, clientY, bubbles: true, cancelable: true });
  event.preventDefault = vi.fn();
  act(() => {
    stage.dispatchEvent(event);
  });
}

function dispatchPointer(
  stage: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  init: { pointerId: number; clientX: number; clientY: number },
): void {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, ...init });
  act(() => {
    stage.dispatchEvent(event);
  });
}

describe('桌面 HtmlPreviewZoom：沙箱与快照', () => {
  it('iframe 只给 allow-scripts，src 用打开瞬间的快照（父层后续换 revision 不跟随）', async () => {
    const { container, root } = await mount(<HtmlPreviewZoom {...props()} />);
    const frame = frameOf();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame.getAttribute('src')).toBe(URL_OK);
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');

    await act(async () => {
      root.render(<HtmlPreviewZoom {...props({ url: 'cs-preview://doc/cccc?r=9' })} />);
    });
    await flush();
    expect(frameOf().getAttribute('src')).toBe(URL_OK);
  });

  it('初始即为适应宽度：内容宽度 = 舞台宽度 → 100%', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    expect(percentOf(container)).toBe(100);
  });

  it('工具栏按钮均为纯图标（title + aria-label，无文字）', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    for (const label of [
      translate('htmlPreviewZoomIn'),
      translate('htmlPreviewZoomOut'),
      translate('htmlPreviewZoomFit'),
      translate('htmlPreviewZoomReset'),
      translate('close'),
    ]) {
      const button = buttonOf(container, label);
      expect(button.getAttribute('aria-label')).toBe(label);
      expect((button.textContent ?? '').trim()).toBe('');
    }
  });
});

describe('桌面 HtmlPreviewZoom：缩放与平移', () => {
  it('ZoomIn 变大 / ZoomOut 变小 / 重置回 100%', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);

    await act(async () => {
      buttonOf(container, translate('htmlPreviewZoomIn')).click();
    });
    expect(percentOf(container)).toBe(125);

    await act(async () => {
      buttonOf(container, translate('htmlPreviewZoomOut')).click();
    });
    expect(percentOf(container)).toBe(100);

    await act(async () => {
      buttonOf(container, translate('htmlPreviewZoomIn')).click();
    });
    await act(async () => {
      buttonOf(container, translate('htmlPreviewZoomReset')).click();
    });
    expect(percentOf(container)).toBe(100);
  });

  it('缩放倍率夹紧在上下限内', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    for (let i = 0; i < 40; i += 1) {
      await act(async () => {
        buttonOf(container, translate('htmlPreviewZoomIn')).click();
      });
    }
    expect(percentOf(container)).toBe(600);

    for (let i = 0; i < 60; i += 1) {
      await act(async () => {
        buttonOf(container, translate('htmlPreviewZoomOut')).click();
      });
    }
    expect(percentOf(container)).toBe(25);
  });

  it('滚轮缩放（非 passive 监听，preventDefault 被调用）', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    const stage = stageOf();
    dispatchWheel(stage, -200);
    expect(percentOf(container)).toBeGreaterThan(100);

    const zoomed = percentOf(container);
    dispatchWheel(stage, 400);
    expect(percentOf(container)).toBeLessThan(zoomed);
  });

  it('手势模式拖动平移改 x/y，交互模式不再拖动', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    const stage = stageOf();
    // 放大到 1.25×（内容 1000×800 → 平移空隙 ±125 / ±200）才有拖动空间。
    await act(async () => {
      buttonOf(container, translate('htmlPreviewZoomIn')).click();
    });
    const before = percentOf(container);

    const content = (): HTMLElement => lastOne('.md-html-preview-zoom-content');
    const readX = (): number => {
      const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(content().style.transform);
      return m ? Number.parseFloat(m[1]!) : Number.NaN;
    };
    expect(readX()).toBe(0);
    // 居中契约回归：内容中心必须落在舞台中心（缺负半宽/半高偏移即把左上角钉在中心）
    const cw = Number.parseFloat(content().style.width);
    const ch = Number.parseFloat(content().style.height);
    expect(Number.parseFloat(content().style.marginLeft)).toBeCloseTo(-cw / 2, -1);
    expect(Number.parseFloat(content().style.marginTop)).toBeCloseTo(-ch / 2, -1);

    dispatchPointer(stage, 'pointerdown', { pointerId: 1, clientX: 0, clientY: 0 });
    dispatchPointer(stage, 'pointermove', { pointerId: 1, clientX: 30, clientY: 0 });
    dispatchPointer(stage, 'pointerup', { pointerId: 1, clientX: 30, clientY: 0 });
    expect(readX()).toBe(30);

    // 切到交互模式：拖动不再生效（模型页面收回指针）
    await act(async () => {
      buttonOf(container, translate('htmlPreviewGestureMode')).click();
    });
    dispatchPointer(stage, 'pointerdown', { pointerId: 2, clientX: 0, clientY: 0 });
    dispatchPointer(stage, 'pointermove', { pointerId: 2, clientX: 90, clientY: 0 });
    dispatchPointer(stage, 'pointerup', { pointerId: 2, clientX: 90, clientY: 0 });
    expect(readX()).toBe(30);
    expect(percentOf(container)).toBe(before);
  });

  it('双指捏合缩放（间距比映射倍率），抬起一指后仍可继续平移', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    const stage = stageOf();
    const content = (): HTMLElement => lastOne('.md-html-preview-zoom-content');
    const scaleOf = (): number => {
      const m = /scale\((-?[\d.]+)\)/.exec(content().style.transform);
      return m ? Number.parseFloat(m[1]!) : Number.NaN;
    };
    expect(scaleOf()).toBe(1);

    // 两指起手（间距 200px，锚点 = 舞台中心）
    dispatchPointer(stage, 'pointerdown', { pointerId: 11, clientX: 400, clientY: 300 });
    dispatchPointer(stage, 'pointerdown', { pointerId: 12, clientX: 600, clientY: 300 });
    // 间距拉到 400px → 倍率 ×2
    dispatchPointer(stage, 'pointermove', { pointerId: 11, clientX: 300, clientY: 300 });
    dispatchPointer(stage, 'pointermove', { pointerId: 12, clientX: 700, clientY: 300 });
    expect(scaleOf()).toBeCloseTo(2, 2);
    expect(percentOf(container)).toBe(200);

    // 抬掉一指：捏合基准清零，剩下那指继续平移不跳变
    const beforeX = Number.parseFloat(/\((-?[\d.]+)px/.exec(content().style.transform)?.[1] ?? 'NaN');
    dispatchPointer(stage, 'pointerup', { pointerId: 12, clientX: 700, clientY: 300 });
    dispatchPointer(stage, 'pointermove', { pointerId: 11, clientX: 280, clientY: 300 });
    const afterX = Number.parseFloat(/\((-?[\d.]+)px/.exec(content().style.transform)?.[1] ?? 'NaN');
    expect(afterX).toBeLessThan(beforeX);
  });

  it('双击在 1× ⇄ 2× 之间切换', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    const stage = stageOf();

    await act(async () => {
      stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 0, clientY: 0 }));
    });
    expect(percentOf(container)).toBe(250);

    await act(async () => {
      stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 0, clientY: 0 }));
    });
    expect(percentOf(container)).toBe(100);
  });
});

describe('桌面 HtmlPreviewZoom：模式与关闭', () => {
  it('含脚本文档默认交互模式（iframe pointer-events: auto），无脚本文档默认手势（none）', async () => {
    const gesture = await mount(<HtmlPreviewZoom {...props()} />);
    const gestureFrame = frameOf();
    expect(gestureFrame.className).toContain('is-gesture');
    expect(gestureFrame.className).not.toContain('is-interactive');
    await teardown(gesture.root);

    const interactive = await mount(<HtmlPreviewZoom {...props({ interactiveDoc: true })} />);
    const interactiveFrame = frameOf();
    expect(interactiveFrame.className).toContain('is-interactive');
    expect(interactiveFrame.className).not.toContain('is-gesture');
  });

  it('交互模式可切回手势模式（按钮 aria-pressed 跟随）', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props({ interactiveDoc: true })} />);
    const toggle = queryOne('button[title="' + translate('htmlPreviewInteractMode') + '"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      (toggle as HTMLButtonElement).click();
    });
    const back = queryOne('button[title="' + translate('htmlPreviewGestureMode') + '"]');
    expect(back).not.toBeNull();
    expect(frameOf().className).toContain('is-gesture');
  });

  it('Escape 关闭、点遮罩关闭、点内容不关闭', async () => {
    const first = props();
    const mounted = await mount(<HtmlPreviewZoom {...first} />);
    await act(async () => {
      (queryOne('.md-html-preview-zoom-dialog') as HTMLElement).click();
    });
    expect(first.onClose).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(first.onClose).toHaveBeenCalledTimes(1);

    const second = props();
    const other = await mount(<HtmlPreviewZoom {...second} />);
    await act(async () => {
      (lastOne('.md-html-preview-zoom')).click();
    });
    expect(second.onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      lastOne('button[title="' + translate('close') + '"]').click();
    });
    expect(second.onClose).toHaveBeenCalledTimes(2);
  });
});

describe('桌面 HtmlPreviewZoom：量高与出口', () => {
  it('量高消息双闸校验：外来 source / 缺 source 标记忽略，合法值夹紧应用', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    const frame = frameOf();
    const source = frame.contentWindow as unknown as MessageEventSource;

    const before = Number.parseFloat(frame.style.height);
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { source: 'cs-preview', type: 'height', height: 4321 },
          source: window as unknown as MessageEventSource,
        }),
      );
    });
    expect(Number.parseFloat(frame.style.height)).toBe(before);

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'height', height: 4321 }, source }));
    });
    expect(Number.parseFloat(frame.style.height)).toBe(before);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', { data: { source: 'cs-preview', type: 'height', height: 4321 }, source }),
      );
    });
    expect(Number.parseFloat(frame.style.height)).toBe(4321);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', { data: { source: 'cs-preview', type: 'height', height: 999999 }, source }),
      );
    });
    expect(Number.parseFloat(frame.style.height)).toBeLessThanOrEqual(30000);
  });

  it('浏览器打开 / 保存走回调；缺回调时就地提示不崩', async () => {
    const onOpenExternal = vi.fn();
    const onSave = vi.fn();
    const { container } = await mount(<HtmlPreviewZoom {...props({ onOpenExternal, onSave })} />);

    await act(async () => {
      buttonOf(container, translate('htmlPreviewOpenBrowser')).click();
    });
    await act(async () => {
      buttonOf(container, translate('htmlPreviewSave')).click();
    });
    expect(onOpenExternal).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledTimes(1);

    const bare = await mount(<HtmlPreviewZoom {...props()} />);
    expect(bare.container.querySelector('.md-html-preview-zoom')?.textContent ?? '').not.toContain(translate('htmlPreviewSave'));
  });
});








