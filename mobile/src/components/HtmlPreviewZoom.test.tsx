/**
 * HtmlPreviewZoom 手机端「放大查看」弹窗：手势模式平移/捏合、缩放工具条、量高校验。
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HtmlPreviewZoom from './HtmlPreviewZoom';
import { translate, useI18nStore, type MobileMsgKey } from '../i18n';

/** i18n key → 当前语言文案（key 尚未落地时 translate 回退为 key 本身，断言两端同源）。 */
function label(key: string): string {
  return translate(key as MobileMsgKey);
}

const DOC =
  '<!doctype html><html><head><meta charset="utf-8"><title>放大</title></head>' +
  '<body><h1>Hello</h1></body></html>';

const STAGE_W = 400;
const STAGE_H = 600;
/** 组件里 runtime 首帧占位高度（与实现同口径）：手势模式画布从它起始。 */
const DEFAULT_CONTENT_H = 800;

/** ResizeObserver 桩：observe 时立刻回调一次；组件读不到真实 rect 时保留视口兜底尺寸。 */
class MockResizeObserver {
  private readonly cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe(el: Element): void {
    this.cb([{ target: el } as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
  unobserve(): void {}
  disconnect(): void {}
}

/** jsdom 无 PointerEvent：用普通 Event 手动挂上 pointer 字段（React 合成事件照读）。 */
function ptr(type: string, id: number, x: number, y: number): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(ev, {
    pointerId: { value: id },
    pointerType: { value: 'touch' },
    isPrimary: { value: id === 1 },
    button: { value: 0 },
    clientX: { value: x },
    clientY: { value: y },
  });
  return ev;
}

function byTestId(id: string): HTMLElement | null {
  return document.querySelector('[data-testid="' + id + '"]');
}

function stage(): HTMLElement {
  return byTestId('html-preview-zoom-stage') as HTMLElement;
}

function canvas(): HTMLElement {
  return byTestId('html-preview-zoom-canvas') as HTMLElement;
}

function percent(): number {
  const text = byTestId('html-preview-zoom-percent')?.textContent ?? '';
  return Number(text.replace('%', ''));
}

/** 读画布 transform：居中定位 + translate(x,y) + scale(s)（zoomPan 契约的渲染式）。 */
function transformOf(): { x: number; y: number; scale: number } {
  const raw = canvas().style.transform;
  const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(raw);
  if (!m) throw new Error('unexpected transform: ' + raw);
  return { x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]) };
}

function button(key: string): HTMLButtonElement {
  const el = document.querySelector('button[aria-label="' + label(key) + '"]');
  if (!el) throw new Error('button not found: ' + key);
  return el as HTMLButtonElement;
}

/** 伪造一条来自帧内的消息：source 必须与 iframe.contentWindow 同引用才被采信。 */
function postFromFrame(frame: HTMLIFrameElement, data: unknown, source?: unknown): void {
  const event = new MessageEvent('message', { data });
  Object.defineProperty(event, 'source', { value: source ?? frame.contentWindow });
  window.dispatchEvent(event);
}

interface Mounted {
  frame: () => HTMLIFrameElement | null;
  onClose: ReturnType<typeof vi.fn>;
  onSave: ReturnType<typeof vi.fn>;
  unmount: () => Promise<void>;
}

async function mount(opts?: { interactiveDoc?: boolean; title?: string }): Promise<Mounted> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  const onSave = vi.fn();
  await act(async () => {
    root.render(
      <HtmlPreviewZoom
        html={DOC}
        title={opts?.title ?? 'HTML 文档'}
        interactiveDoc={opts?.interactiveDoc ?? false}
        onClose={onClose}
        onSave={onSave}
      />,
    );
  });
  return {
    frame: () => document.querySelector('[role="dialog"] iframe'),
    onClose,
    onSave,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

describe('HtmlPreviewZoom 放大查看弹窗', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    Object.defineProperty(window, 'innerWidth', { value: STAGE_W, configurable: true, writable: true });
    Object.defineProperty(window, 'innerHeight', { value: STAGE_H, configurable: true, writable: true });
    document.body.style.overflow = '';
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('弹窗骨架：dialog + sandbox=allow-scripts 的 iframe + 手势模式遮指针', async () => {
    const m = await mount();
    const frame = m.frame() as HTMLIFrameElement;
    expect(frame).toBeTruthy();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('srcdoc')).toBe(DOC);
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('allow')).toBe('');
    expect(frame.style.pointerEvents).toBe('none');
    expect(percent()).toBe(100);
    await m.unmount();
  });

  it('打开期锁住 body 滚动，卸载还原', async () => {
    const m = await mount();
    expect(document.body.style.overflow).toBe('hidden');
    await m.unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('关闭按钮回调 onClose，保存按钮复用 onSave', async () => {
    const m = await mount();
    await act(async () => {
      button('close').click();
      document.querySelector('button[aria-label="' + label('htmlPreviewSave') + '"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(m.onClose).toHaveBeenCalledTimes(1);
    expect(m.onSave).toHaveBeenCalledTimes(1);
    await m.unmount();
  });

  it('工具条：放大 / 缩小 / 重置改变百分比', async () => {
    const m = await mount();
    await act(async () => button('htmlPreviewZoomIn').click());
    const zoomed = percent();
    expect(zoomed).toBeGreaterThan(100);
    expect(transformOf().scale).toBeCloseTo(zoomed / 100, 5);

    await act(async () => button('htmlPreviewZoomOut').click());
    expect(percent()).toBeLessThanOrEqual(100);

    await act(async () => button('htmlPreviewZoomIn').click());
    await act(async () => button('htmlPreviewZoomReset').click());
    expect(percent()).toBe(100);
    // 重置 = 100% + 顶部对齐（长文档回到开头，而不是被垂直居中到中段）
    expect(transformOf()).toEqual({ x: 0, y: +((DEFAULT_CONTENT_H - STAGE_H) / 2), scale: 1 });
    await m.unmount();
  });

  it('适应宽度按钮回到 100%（fitWidthScale）', async () => {
    const m = await mount();
    await act(async () => button('htmlPreviewZoomIn').click());
    expect(percent()).toBeGreaterThan(100);
    await act(async () => button('htmlPreviewZoomFit').click());
    expect(percent()).toBe(100);
    await m.unmount();
  });

  it('双指捏合放大（两 pointer 分离 → 百分比上升）', async () => {
    const m = await mount();
    const el = stage();
    await act(async () => {
      el.dispatchEvent(ptr('pointerdown', 1, 200, 300));
      el.dispatchEvent(ptr('pointerdown', 2, 260, 300));
    });
    await act(async () => {
      el.dispatchEvent(ptr('pointermove', 1, 140, 300));
      el.dispatchEvent(ptr('pointermove', 2, 320, 300));
    });
    expect(percent()).toBeGreaterThan(100);
    await act(async () => {
      el.dispatchEvent(ptr('pointerup', 1, 140, 300));
      el.dispatchEvent(ptr('pointerup', 2, 320, 300));
    });
    await m.unmount();
  });

  it('放大后单指拖动平移画布（不拖出空隙由 clampTransform 兜）', async () => {
    const m = await mount();
    await act(async () => button('htmlPreviewZoomIn').click());
    const before = transformOf();
    const el = stage();
    await act(async () => {
      el.dispatchEvent(ptr('pointerdown', 1, 200, 300));
      el.dispatchEvent(ptr('pointermove', 1, 240, 330));
      el.dispatchEvent(ptr('pointerup', 1, 240, 330));
    });
    const after = transformOf();
    expect(after.x).toBeGreaterThan(before.x);
    expect(after.y).toBeGreaterThan(before.y);
    expect(after.scale).toBe(before.scale);
    await m.unmount();
  });

  it('双击放大到 doubleTap 倍数，再次双击回到 1x', async () => {
    const m = await mount();
    const el = stage();
    await act(async () => {
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 200, clientY: 300 }));
    });
    expect(percent()).toBeGreaterThan(100);
    // 同一次手势的合成 dblclick 会被吞（触屏双触已处理），隔开窗口后再双击才是新一次
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await act(async () => {
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 200, clientY: 300 }));
    });
    expect(percent()).toBe(100);
    // 回到 1× 时同样顶部对齐（长文档不该跳回中段）
    expect(transformOf().y).toBe(+((DEFAULT_CONTENT_H - STAGE_H) / 2));
    await m.unmount();
  });

  it('触屏双触（两次轻点）同样切换缩放', async () => {
    const m = await mount();
    const el = stage();
    const tap = async (x: number, y: number): Promise<void> => {
      await act(async () => {
        el.dispatchEvent(ptr('pointerdown', 1, x, y));
        el.dispatchEvent(ptr('pointerup', 1, x, y));
      });
    };
    await tap(200, 300);
    await tap(200, 300);
    expect(percent()).toBeGreaterThan(100);
    await m.unmount();
  });

  it('height 消息按帧来源校验并夹紧；非法来源被忽略', async () => {
    const m = await mount();
    const frame = m.frame() as HTMLIFrameElement;
    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 500 });
    });
    expect(canvas().style.height).toBe('500px');

    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 999999 });
    });
    expect(canvas().style.height).toBe('30000px');

    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 12000 }, window);
      postFromFrame(frame, { source: 'evil', type: 'height', height: 123 });
    });
    expect(canvas().style.height).toBe('30000px');
    await m.unmount();
  });

  it('交互模式：iframe = 舞台尺寸 + 恒等位姿（原生滚动），舞台不拦截不平移', async () => {
    const m = await mount({ interactiveDoc: true });
    const frame = m.frame() as HTMLIFrameElement;
    expect(frame.style.pointerEvents).toBe('auto');
    expect(frame.style.width).toBe(STAGE_W + 'px');
    expect(stage().style.touchAction).toBe('auto');
    // iframe 缩成舞台尺寸 → 帧内自成一屏可原生滚动（撑成整页高度时帧内无滚动区）
    expect(frame.style.height).toBe(STAGE_H + 'px');
    expect(canvas().style.transform).toBe('none');
    expect(percent()).toBe(100);

    const el = stage();
    await act(async () => {
      el.dispatchEvent(ptr('pointerdown', 1, 200, 300));
      el.dispatchEvent(ptr('pointermove', 1, 260, 340));
      el.dispatchEvent(ptr('pointerup', 1, 260, 340));
    });
    expect(percent()).toBe(100);
    expect(canvas().style.transform).toBe('none');

    // 交互模式下点工具条 → 自动切回手势模式（整页画布）并生效
    await act(async () => button('htmlPreviewZoomIn').click());
    expect(percent()).toBeGreaterThan(100);
    expect(frame.style.height).toBe(DEFAULT_CONTENT_H + 'px');
    await m.unmount();
  });

  it('模式切换按钮在 手势 ⇄ 交互 之间翻转指针策略', async () => {
    const m = await mount();
    await act(async () => button('htmlPreviewGestureMode').click());
    expect((m.frame() as HTMLIFrameElement).style.pointerEvents).toBe('auto');
    await act(async () => button('htmlPreviewInteractMode').click());
    expect((m.frame() as HTMLIFrameElement).style.pointerEvents).toBe('none');
    expect(stage().style.touchAction).toBe('none');
    await m.unmount();
  });

  it('初始顶部对齐：长文档打开即停在开头（不垂直居中到中段）', async () => {
    const m = await mount();
    const frame = m.frame() as HTMLIFrameElement;
    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 3000 });
    });
    const cur = transformOf();
    expect(cur.scale).toBe(1);
    // y = +溢出/2：把内容整体下移，顶边才贴住舞台顶边（取负会看到文档末尾）
    expect(cur.y).toBe(+((3000 * cur.scale - STAGE_H) / 2));
    expect(cur.y).not.toBe(0);
    // 不变量：舞台高/2 + y - 画布高/2 === 0 ⇔ 内容顶边 == 舞台顶边
    expect(STAGE_H / 2 + cur.y - Number((canvas().style.height || '0px').replace('px', '')) / 2).toBe(0);
    await m.unmount();
  });

  it('占位高度即顶部对齐；真实高度晚到（800 → 3000）且未交互时重算', async () => {
    const m = await mount();
    const frame = m.frame() as HTMLIFrameElement;
    expect(transformOf().y).toBe(+((DEFAULT_CONTENT_H - STAGE_H) / 2));
    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 3000 });
    });
    expect(transformOf().y).toBe(+((3000 - STAGE_H) / 2));
    await m.unmount();
  });

  it('手势模式画布 = 文档真实高度（含 height 消息更新）', async () => {
    const m = await mount();
    const frame = m.frame() as HTMLIFrameElement;
    expect(frame.style.height).toBe(DEFAULT_CONTENT_H + 'px');
    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 2400 });
    });
    expect(frame.style.height).toBe('2400px');
    await m.unmount();
  });

  it('用户拖动过之后高度消息只夹紧，不强制回顶部', async () => {
    const m = await mount();
    const frame = m.frame() as HTMLIFrameElement;
    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 3000 });
    });
    const topAligned = +((3000 - STAGE_H) / 2);
    expect(transformOf().y).toBe(topAligned);

    // 顶边已经在夹紧边界上：只能往上拖（向下拖会被 clamp 顶回 0 位移）
    const el = stage();
    await act(async () => {
      el.dispatchEvent(ptr('pointerdown', 1, 200, 500));
      el.dispatchEvent(ptr('pointermove', 1, 200, 300));
      el.dispatchEvent(ptr('pointerup', 1, 200, 300));
    });
    const moved = transformOf().y;
    expect(moved).toBeLessThan(topAligned);

    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 6000 });
    });
    expect(transformOf().y).toBe(moved);
    await m.unmount();
  });

  it('适应宽度与重置缩放都落回顶部对齐（不是垂直居中）', async () => {
    const m = await mount();
    const frame = m.frame() as HTMLIFrameElement;
    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 3000 });
    });
    const topAligned = { x: 0, y: +((3000 - STAGE_H) / 2), scale: 1 };
    await act(async () => button('htmlPreviewZoomIn').click());
    await act(async () => button('htmlPreviewZoomReset').click());
    expect(transformOf()).toEqual(topAligned);
    await act(async () => button('htmlPreviewZoomIn').click());
    await act(async () => button('htmlPreviewZoomFit').click());
    expect(transformOf()).toEqual(topAligned);
    await m.unmount();
  });

  it('交互模式点缩放按钮自动切回手势模式且位姿在夹紧区间内', async () => {
    const m = await mount({ interactiveDoc: true });
    const frame = m.frame() as HTMLIFrameElement;
    expect(canvas().style.transform).toBe('none');
    await act(async () => button('htmlPreviewZoomIn').click());
    expect(percent()).toBeGreaterThan(100);
    expect(frame.style.height).toBe(DEFAULT_CONTENT_H + 'px');
    const cur = transformOf();
    expect(cur.scale).toBeGreaterThan(1);
    const limitY = (DEFAULT_CONTENT_H * cur.scale - STAGE_H) / 2;
    expect(Math.abs(cur.y)).toBeLessThanOrEqual(limitY + 1e-9);
    await m.unmount();
  });

  it('交互 → 手势：未交互过重新顶部对齐，交互过保留原变换', async () => {
    const a = await mount({ interactiveDoc: true });
    const frameA = a.frame() as HTMLIFrameElement;
    await act(async () => {
      postFromFrame(frameA, { source: 'cs-preview', type: 'height', height: 3000 });
    });
    await act(async () => button('htmlPreviewInteractMode').click());
    expect(transformOf().y).toBe(+((3000 - STAGE_H) / 2));
    await a.unmount();

    const b = await mount();
    const frameB = b.frame() as HTMLIFrameElement;
    await act(async () => {
      postFromFrame(frameB, { source: 'cs-preview', type: 'height', height: 3000 });
    });
    await act(async () => button('htmlPreviewZoomIn').click());
    const before = transformOf();
    expect(before.scale).toBeGreaterThan(1);
    await act(async () => button('htmlPreviewGestureMode').click());
    await act(async () => button('htmlPreviewInteractMode').click());
    expect(transformOf()).toEqual(before);
    await b.unmount();
  });
});
