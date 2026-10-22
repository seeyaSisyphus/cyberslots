// @vitest-environment jsdom
/**
 * HtmlPreviewZoom（桌面放大弹窗）契约单测：
 * 沙箱红线（永远只有 allow-scripts）、快照 URL 捕获、按钮/滚轮/双击缩放与
 * 夹紧、拖动平移、滚轮滚动 / Ctrl+滚轮缩放、打开与高度晚到的顶部对齐、交互模式
 * 帧内原生滚动、Escape/遮罩关闭、量高消息双闸校验、手势/交互模式切换。
 * 文案断言一律走 translate() 真源；缩放几何走真实 @shared/zoomPan 纯函数
 * （舞台测量在 jsdom 里退化为组件内的兜底尺寸 800×600）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ZOOM_LIMITS, fitWidthScale } from '@shared/zoomPan';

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

/** 画布（承��� iframe 的居中容器）：手势模式套 translate/scale，交互模式恒 none。 */
function contentOf(): HTMLElement {
  return lastOne('.md-html-preview-zoom-content');
}

/** 当前画布位姿：交互模式不套画布变换 → 视作恒等位姿。 */
function poseOf(): { x: number; y: number; scale: number } {
  const style = contentOf().style.transform;
  if (style === 'none' || style === '') return { x: 0, y: 0, scale: 1 };
  const match = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\((-?[\d.]+)\)/.exec(style);
  expect(match).not.toBeNull();
  return {
    x: Number.parseFloat(match![1]!),
    y: Number.parseFloat(match![2]!),
    scale: Number.parseFloat(match![3]!),
  };
}

function buttonOf(_container: HTMLElement | undefined, label: string): HTMLButtonElement {
  const button = queryOne('button[aria-label="' + label + '"]');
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

/** 滚轮派发：默认落在舞台中心；preventDefault 换成 spy 以断言「手抓过、没把页面滚走」。 */
function dispatchWheel(
  stage: HTMLElement,
  init: { deltaY?: number; deltaX?: number; ctrlKey?: boolean; clientX?: number; clientY?: number } = {},
): { preventDefault: ReturnType<typeof vi.fn> } {
  const event = new WheelEvent('wheel', { clientX: 0, clientY: 0, bubbles: true, cancelable: true, ...init });
  const preventDefault = vi.fn();
  event.preventDefault = preventDefault;
  act(() => {
    stage.dispatchEvent(event);
  });
  return { preventDefault };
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

/** 帧内量高消息（runtime 协议：source 必须就是本帧 contentWindow，否则被双闸丢弃）。 */
async function dispatchHeight(height: number): Promise<void> {
  const source = frameOf().contentWindow as unknown as MessageEventSource;
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', { data: { source: 'cs-preview', type: 'height', height }, source }),
    );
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

  it('工具栏按钮均为纯图标（aria-label + Tooltip，无文字）', async () => {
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

  it('滚轮语义对齐浏览器：普通滚轮 = 平移滚动（缩放不变），Ctrl/⌘ + 滚轮 = 缩放', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props()} />);
    const stage = stageOf();
    await dispatchHeight(3000); // 长文档才有滚动余量（初始顶部对齐 y = +1200）
    const before = poseOf();
    expect(before.scale).toBe(1);

    const scrolled = dispatchWheel(stage, { deltaY: 200 });
    const after = poseOf();
    expect(scrolled.preventDefault).toHaveBeenCalledTimes(1);
    expect(after.scale).toBe(before.scale); // 普通滚轮不改缩放
    expect(after.y).toBeCloseTo(before.y - 200, 5); // 向下滚 → 内容上移 → 看到下文

    const zoomed = dispatchWheel(stage, { deltaY: -200, ctrlKey: true });
    expect(zoomed.preventDefault).toHaveBeenCalledTimes(1);
    expect(poseOf().scale).toBeGreaterThan(after.scale); // Ctrl+滚轮才缩放
    expect(percentOf(container)).toBeGreaterThan(100);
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

    // 切到交互模式：拖动不再生效（帧拿回指针 + 帧内原生滚动），百分比恒 100%
    await act(async () => {
      buttonOf(container, translate('htmlPreviewGestureMode')).click();
    });
    expect(percentOf(container)).toBe(100);
    dispatchPointer(stage, 'pointerdown', { pointerId: 2, clientX: 0, clientY: 0 });
    dispatchPointer(stage, 'pointermove', { pointerId: 2, clientX: 90, clientY: 0 });
    dispatchPointer(stage, 'pointerup', { pointerId: 2, clientX: 90, clientY: 0 });

    // 切回手势模式：位姿原样保留（交互模式既没被拖动污染，也没丢用户缩放）
    await act(async () => {
      buttonOf(container, translate('htmlPreviewInteractMode')).click();
    });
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
    const toggle = queryOne('button[aria-label="' + translate('htmlPreviewInteractMode') + '"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      (toggle as HTMLButtonElement).click();
    });
    const back = queryOne('button[aria-label="' + translate('htmlPreviewGestureMode') + '"]');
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
      lastOne('button[aria-label="' + translate('close') + '"]').click();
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

describe('桌面 HtmlPreviewZoom：顶部对齐与交互模式原生滚动', () => {
  const STAGE = { width: 1000, height: 600 };
  const longDoc = { width: 1000, height: 3000 };

  it('打开即顶部对齐：长文档 y = +溢出/2（内容顶边贴舞台顶边），不是垂直居中', async () => {
    await mount(<HtmlPreviewZoom {...props()} />);
    await dispatchHeight(3000);

    const pose = poseOf();
    const scale = fitWidthScale(STAGE, longDoc);
    // 顶部对齐 = 内容整体下移半个溢出量（+）：0 是垂直居中（旧 bug：一打开停在文档中段），
    // 负值反而是文档末尾 —— 真实 Chromium 实测（同一套 DOM/CSS），别按 scrollTop 的心智写。
    expect(pose.y).toBeCloseTo((longDoc.height * scale - STAGE.height) / 2, 5);
    expect(pose.y).toBeGreaterThan(0);

    // 语义断言（比数字更硬）：内容顶边（居中 margin + translate(y)）恰好落在舞台顶边。
    const canvasH = Number.parseFloat(contentOf().style.height);
    expect(STAGE.height / 2 + pose.y - canvasH / 2).toBeCloseTo(0, 5);
  });

  it('高度晚到（800 占位 → 3000 真实）仍顶部对齐，不开在中段', async () => {
    await mount(<HtmlPreviewZoom {...props()} />);
    expect(poseOf().y).toBeCloseTo((800 - STAGE.height) / 2, 5);

    await dispatchHeight(3000);
    expect(poseOf().y).toBeCloseTo((3000 - STAGE.height) / 2, 5);
  });

  it('交互模式帧 = 舞台高度（帧内原生滚动），手势模式帧 = 整篇高度', async () => {
    const interactive = await mount(<HtmlPreviewZoom {...props({ interactiveDoc: true })} />);
    await dispatchHeight(3000);
    // 帧收进舞台尺寸 → 帧内浏览器原生滚动可用（旧 bug：帧被撑成整篇高度后无处可滚）
    expect(Number.parseFloat(frameOf().style.height)).toBe(STAGE.height);
    expect(contentOf().style.transform).toBe('none'); // 交互模式不套画布变换
    await teardown(interactive.root);

    await mount(<HtmlPreviewZoom {...props()} />);
    await dispatchHeight(3000);
    expect(Number.parseFloat(frameOf().style.height)).toBe(3000); // 手势模式 = 整页画布
  });

  it('交互模式点缩放按钮：自动切回手势模式并生效（不再「点了没反应」）', async () => {
    const { container } = await mount(<HtmlPreviewZoom {...props({ interactiveDoc: true })} />);
    await dispatchHeight(3000);
    expect(percentOf(container)).toBe(100);

    await act(async () => {
      buttonOf(container, translate('htmlPreviewZoomIn')).click();
    });

    expect(poseOf().scale).toBeCloseTo(ZOOM_LIMITS.step, 5);
    expect(percentOf(container)).toBe(125);
    expect(Number.parseFloat(frameOf().style.height)).toBe(3000); // 画布回到整篇高度
    const toggle = queryOne('button[aria-label="' + translate('htmlPreviewGestureMode') + '"]');
    expect(toggle?.getAttribute('aria-pressed')).toBe('false'); // 已切回手势模式
  });

  it('用户动过之后高度再变只夹紧：绝不抢回顶部对齐位姿', async () => {
    await mount(<HtmlPreviewZoom {...props()} />);
    await dispatchHeight(3000);
    const stage = stageOf();

    // 向上拖 200px：内容跟手（y 从 +1200 → +1000）
    dispatchPointer(stage, 'pointerdown', { pointerId: 1, clientX: 0, clientY: 0 });
    dispatchPointer(stage, 'pointermove', { pointerId: 1, clientX: 0, clientY: -200 });
    dispatchPointer(stage, 'pointerup', { pointerId: 1, clientX: 0, clientY: -200 });
    expect(poseOf().y).toBeCloseTo(1000, 5);

    await dispatchHeight(5000); // 新的半空隙 ±2200：只夹紧，绝不回 +2200
    expect(poseOf().y).toBeCloseTo(1000, 5);
  });
});

describe('桌面 HtmlPreviewZoom：遮罩纯透明（契约 289）', () => {
  it('遮罩层采用纯透明（bg-transparent），杜绝会话列 bg-black 污浊黑块', async () => {
    await mount(<HtmlPreviewZoom {...props()} />);
    const overlay = queryOne('.md-html-preview-zoom');
    expect(overlay).not.toBeNull();
    expect(overlay!.className).toContain('bg-transparent');
    expect(overlay!.className).not.toContain('bg-black/');
  });
});
