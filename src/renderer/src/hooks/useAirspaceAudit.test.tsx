// @vitest-environment jsdom
/**
 * useAirspaceAudit — DEV 现场审计判据（契约 445）。
 *
 * jsdom 无排版：统一 mock `getBoundingClientRect` 喂受控矩形；`position: fixed`
 * 用内联 style 让 getComputedStyle 读到。覆盖：相交/不相交、safe 豁免、非 fixed、
 * 零尺寸、4px 左缘内缩、无 dock、2s 去重，以及 hook 真的在 300ms 后告警。
 */

import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../log/logger', () => ({ rlog: { warn } }));

import OverlaySurface from '../components/OverlaySurface';
import PopoverSurface from '../components/PopoverSurface';
import { useAirspaceStore } from '../store/airspaceStore';
import {
  createAirspaceAuditDeduper,
  findAirspaceAuditFindings,
  isAirspaceAuditEnabled,
  useAirspaceAudit,
} from './useAirspaceAudit';

const DOCK = { left: 800, top: 100, width: 200, height: 600 };
/** dock 有效左缘 = 804。 */
const INTERSECTING = { left: 850, top: 120, width: 100, height: 100 };

function makeRect(r: { left: number; top: number; width: number; height: number }): DOMRect {
  return {
    x: r.left,
    y: r.top,
    left: r.left,
    top: r.top,
    right: r.left + r.width,
    bottom: r.top + r.height,
    width: r.width,
    height: r.height,
    toJSON: () => ({}),
  } as DOMRect;
}

let rects = new WeakMap<Element, DOMRect>();
const originalRect = Element.prototype.getBoundingClientRect;
const roots: Root[] = [];

function setRect(el: Element, r: { left: number; top: number; width: number; height: number }): void {
  rects.set(el, makeRect(r));
}

function makeFixed(className: string, rect = INTERSECTING, position = 'fixed'): HTMLDivElement {
  const el = document.createElement('div');
  el.className = className;
  el.style.position = position;
  document.body.appendChild(el);
  setRect(el, rect);
  return el;
}

function dock(): HTMLDivElement {
  const el = document.createElement('div');
  el.setAttribute('data-web-dock-placeholder', '');
  document.body.appendChild(el);
  setRect(el, DOCK);
  return el;
}

function Probe(): null {
  useAirspaceAudit();
  return null;
}

function PopoverHarness(): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={anchorRef}>anchor</button>
      <PopoverSurface open anchorRef={anchorRef} onDismiss={() => {}} source="test.audit">
        <div>menu</div>
      </PopoverSurface>
    </>
  );
}

async function mount(): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<Probe />);
  });
}

async function mountUi(ui: React.ReactElement): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
}

beforeEach(() => {
  rects = new WeakMap();
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return rects.get(this) ?? makeRect({ left: 0, top: 0, width: 0, height: 0 });
  };
  document.body.innerHTML = '';
  warn.mockReset();
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  useAirspaceStore.getState().clear();
  document.body.innerHTML = '';
  Element.prototype.getBoundingClientRect = originalRect;
  vi.useRealTimers();
});

describe('findAirspaceAuditFindings', () => {
  it('fixed 且与 dock 有效区域相交 → 命中', () => {
    dock();
    makeFixed('fixed inset-0');
    const findings = findAirspaceAuditFindings(document);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.tag).toBe('div');
    expect(findings[0]?.className).toContain('fixed inset-0');
  });

  it('不相交 → 不命中', () => {
    dock();
    makeFixed('fixed inset-0', { left: 100, top: 120, width: 100, height: 100 });
    expect(findAirspaceAuditFindings(document)).toEqual([]);
  });

  it('data-airspace-safe 非空 → 豁免', () => {
    dock();
    const el = makeFixed('fixed inset-0');
    el.setAttribute('data-airspace-safe', 'boot-overlay');
    expect(findAirspaceAuditFindings(document)).toEqual([]);
  });

  it('非 fixed（absolute）→ 不命中', () => {
    dock();
    makeFixed('absolute inset-0', INTERSECTING, 'absolute');
    expect(findAirspaceAuditFindings(document)).toEqual([]);
  });

  it('零尺寸 → 不命中', () => {
    dock();
    makeFixed('fixed inset-0', { left: 850, top: 120, width: 0, height: 0 });
    expect(findAirspaceAuditFindings(document)).toEqual([]);
  });

  it('4px 左缘内缩：只压到 dock 左缘 4px 内不命中，越过内缩线才命中', () => {
    dock();
    makeFixed('fixed inset-0', { left: 800, top: 120, width: 4, height: 100 });
    expect(findAirspaceAuditFindings(document)).toEqual([]);
    makeFixed('fixed inset-0', { left: 800, top: 120, width: 5, height: 100 });
    expect(findAirspaceAuditFindings(document)).toHaveLength(1);
  });

  it('没有 dock 占位 → 不命中', () => {
    makeFixed('fixed inset-0');
    expect(findAirspaceAuditFindings(document)).toEqual([]);
  });
});

describe('合规原语不被 DEV 审计误报', () => {
  it('OverlaySurface window 根命中 dock 区域 → 零 finding', async () => {
    dock();
    await mountUi(
      <OverlaySurface mode="window" source="test.audit">
        <div>dialog</div>
      </OverlaySurface>,
    );
    const overlay = document.querySelector<HTMLElement>('body > div.fixed.inset-0');
    expect(overlay).not.toBeNull();
    // 合规原语必须带**非空** safe 标记（审计只认「有标记」，具体取值属于实现细节：
    // OverlaySurface 已降级为 LayerSurface 的兼容壳，标记随之变成 layer-surface-legacy）。
    expect(overlay!.getAttribute('data-airspace-safe') ?? '').not.toBe('');
    overlay!.style.position = 'fixed';
    setRect(overlay!, INTERSECTING);
    expect(findAirspaceAuditFindings(document)).toEqual([]);
  });

  it('PopoverSurface 遮罩与面板命中 dock 区域 → 零 finding', async () => {
    dock();
    await mountUi(<PopoverHarness />);
    const backdrop = document.querySelector<HTMLElement>('body > div.fixed.inset-0');
    const panel = document.querySelector<HTMLElement>('[data-airspace-popover]');
    expect(backdrop).not.toBeNull();
    expect(panel).not.toBeNull();
    expect(backdrop!.getAttribute('data-airspace-safe')).toBe('popover-surface');
    expect(panel!.getAttribute('data-airspace-safe')).toBe('popover-surface');
    backdrop!.style.position = 'fixed';
    panel!.style.position = 'fixed';
    setRect(backdrop!, INTERSECTING);
    setRect(panel!, INTERSECTING);
    expect(findAirspaceAuditFindings(document)).toEqual([]);
  });
});

describe('createAirspaceAuditDeduper', () => {
  it('同一签名 2s 内只放行一次，之后重新放行', () => {
    let now = 1000;
    const shouldLog = createAirspaceAuditDeduper(() => now);
    const finding = { tag: 'div', className: 'fixed inset-0', rect: { x: 0, y: 0, width: 1, height: 1 } };
    expect(shouldLog(finding)).toBe(true);
    expect(shouldLog(finding)).toBe(false);
    now += 1999;
    expect(shouldLog(finding)).toBe(false);
    now += 1;
    expect(shouldLog(finding)).toBe(true);
  });
});

describe('useAirspaceAudit（DEV hook）', () => {
  it('300ms trailing throttle 后告警，且不重复刷屏', async () => {
    vi.useFakeTimers();
    dock();
    await mount();
    makeFixed('fixed inset-0');
    // MutationObserver 回调是微任务；先冲刷再推进节流时钟。
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'airspace',
      'fixed element intersects web dock',
      expect.objectContaining({ tag: 'div', className: expect.stringContaining('fixed inset-0') }),
    );

    // 同一元素签名（tag + className）在 2s 去重窗口内：只改 style 不再记录。
    await act(async () => {
      const el = document.querySelector<HTMLElement>('div.fixed');
      if (el) el.style.zIndex = '10';
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('非 DEV 构建关闭审计（生产零成本）', () => {
    expect(isAirspaceAuditEnabled({ DEV: false })).toBe(false);
    expect(isAirspaceAuditEnabled({})).toBe(false);
    expect(isAirspaceAuditEnabled({ DEV: true })).toBe(true);
  });

  it('卸载后不再观察/告警', async () => {
    vi.useFakeTimers();
    dock();
    await mount();
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    makeFixed('fixed inset-0');
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(warn).not.toHaveBeenCalled();
  });
});
