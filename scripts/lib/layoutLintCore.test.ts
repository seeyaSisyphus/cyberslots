// @vitest-environment jsdom
/**
 * layoutLintCore 几何扫描内核单元测试：
 * 锁住 0.5px 严容差、data-optical-offset 扣除、叠线（含伪元素 ::after）、贴边线、
 * 树缩进步长（data-align-step）、并排顶栏中线、居中标题与陈旧豁免检出。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildInjectableLintScript,
  parseLayoutExempt,
  parseOpticalOffset,
  runLayoutLintInPage,
  TOLERANCE_PX,
} from './layoutLintCore.mjs';

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }): void {
  const full = {
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  };
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(full as DOMRect);
}

describe('layoutLintCore 几何扫描内核', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('常量与标注解析器：容差锁定 0.5px，光学偏移与受控豁免枚举精确校验', () => {
    expect(TOLERANCE_PX).toBe(0.5);
    expect(parseOpticalOffset('y:+1px:chevron-glyph')).toEqual({ axis: 'y', px: 1, reason: 'chevron-glyph' });
    expect(parseOpticalOffset('x:-0.5px:brand-mark')).toEqual({ axis: 'x', px: -0.5, reason: 'brand-mark' });
    expect(parseOpticalOffset('top:1px')).toBeNull();

    expect(parseLayoutExempt('stacked-divider:segmented-track')).toEqual({
      rule: 'stacked-divider',
      reason: 'segmented-track',
      valid: true,
    });
    expect(parseLayoutExempt('stacked-divider:whatever')).toEqual({
      rule: 'stacked-divider',
      reason: 'whatever',
      valid: false,
    });
  });

  it('A4 对齐组（含树缩进步长）：0.5px 内放行，0.6px 漂移与多余缩进必红', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    mockRect(root, { left: 0, top: 0, width: 300, height: 200 });

    const r0 = document.createElement('div');
    r0.setAttribute('data-align-group', 'tree');
    r0.setAttribute('data-align-step', '24');
    const r1 = document.createElement('div');
    r1.setAttribute('data-align-group', 'tree');
    const r2 = document.createElement('div');
    r2.setAttribute('data-align-group', 'tree');
    root.append(r0, r1, r2);

    mockRect(r0, { left: 16, top: 0, width: 15, height: 18 });
    mockRect(r1, { left: 40, top: 24, width: 15, height: 18 }); // +24px 合法子级
    mockRect(r2, { left: 40.6, top: 48, width: 15, height: 18 }); // +24.6px 越过 0.5px 容差

    const res = runLayoutLintInPage(root);
    expect(res.ok).toBe(false);
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0].rule).toBe('align-group-drift');
    expect((res.violations[0] as { deltaPx?: number }).deltaPx).toBe(0.6);
  });

  it('A3 并排顶栏中线 + data-optical-offset 显式扣除后再验 0.5px 残差', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    mockRect(root, { left: 0, top: 0, width: 800, height: 100 });

    const a = document.createElement('div');
    a.setAttribute('data-topbar-group', 'ws');
    const b = document.createElement('div');
    b.setAttribute('data-topbar-group', 'ws');
    b.setAttribute('data-optical-offset', 'y:+1px:chevron-glyph');
    root.append(a, b);

    mockRect(a, { left: 0, top: 8, width: 100, height: 32 }); // cy = 24
    mockRect(b, { left: 200, top: 9, width: 100, height: 32 }); // cy = 25, 扣除 +1px => 24.0 残差 0

    const okRes = runLayoutLintInPage(root);
    expect(okRes.ok).toBe(true);

    // 若真实偏差 1.8px 而只声明 +1px，残差 0.8px > 0.5px 仍必须转红（不是盲跳过）
    mockRect(b, { left: 200, top: 9.8, width: 100, height: 32 });
    const badRes = runLayoutLintInPage(root);
    expect(badRes.ok).toBe(false);
    expect(badRes.violations[0].rule).toBe('topbar-axis-drift');
    expect((badRes.violations[0] as { deltaPx?: number }).deltaPx).toBe(0.8);
  });

  it('D4 叠线检测：捕获伪元素 ::after（如 card-sweep）与相邻 border-t 同位叠线', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    mockRect(root, { left: 0, top: 0, width: 400, height: 200 });

    const head = document.createElement('div');
    head.setAttribute('data-testid', 'sweep-head');
    const row = document.createElement('div');
    row.setAttribute('data-testid', 'overlap-row');
    row.style.borderTop = '1px solid rgb(200, 200, 200)';
    root.append(head, row);

    mockRect(head, { left: 0, top: 0, width: 400, height: 40 });
    mockRect(row, { left: 0, top: 40, width: 400, height: 32 });

    const origGCS = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === head && pseudo === '::after') {
        return {
          content: '""',
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          height: '1px',
          width: '400px',
          left: '0px',
          right: '0px',
          bottom: '0px',
          top: 'auto',
          backgroundColor: 'rgba(0, 0, 0, 0)',
          backgroundImage: 'linear-gradient(90deg, transparent, gold, transparent)',
          borderTopWidth: '0px',
          borderTopStyle: 'none',
          borderTopColor: 'transparent',
          borderBottomWidth: '0px',
          borderBottomStyle: 'none',
          borderBottomColor: 'transparent',
        } as unknown as CSSStyleDeclaration;
      }
      if (pseudo) {
        return { content: 'none' } as unknown as CSSStyleDeclaration;
      }
      return origGCS(el);
    });

    const res = runLayoutLintInPage(root, { scanPseudo: true });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.rule === 'stacked-divider')).toBe(true);
  });

  it('D3 弹窗静态顶栏硬线 & 陈旧豁免（stale-exemption）检出', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    mockRect(root, { left: 0, top: 0, width: 500, height: 300 });

    const hdr = document.createElement('div');
    hdr.setAttribute('data-dialog-header', '');
    hdr.style.borderBottom = '1px solid rgb(180, 180, 180)';

    const clean = document.createElement('div');
    clean.setAttribute('data-layout-exempt', 'edge-divider:scroll-divider');

    root.append(hdr, clean);
    mockRect(hdr, { left: 0, top: 0, width: 500, height: 40 });
    mockRect(clean, { left: 0, top: 40, width: 500, height: 40 });

    const res = runLayoutLintInPage(root);
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.rule === 'edge-divider')).toBe(true);
    expect(res.staleExemptions).toHaveLength(1);
    expect(res.staleExemptions[0].exempt).toBe('edge-divider:scroll-divider');
  });

  it('A6 对称居中标题：偏离中轴 > 0.5px 必红，0.5px 内放行', () => {
    const host = document.createElement('div');
    host.setAttribute('data-symmetric-header', '');
    const title = document.createElement('span');
    title.setAttribute('data-center-title', '');
    host.appendChild(title);
    document.body.appendChild(host);

    mockRect(host, { left: 0, top: 0, width: 300, height: 24 });
    mockRect(title, { left: 100, top: 0, width: 100, height: 24 }); // mid=150 vs 150
    expect(runLayoutLintInPage(host).ok).toBe(true);

    mockRect(title, { left: 108, top: 0, width: 100, height: 24 }); // mid=158 vs 150 -> +8px
    const bad = runLayoutLintInPage(host);
    expect(bad.ok).toBe(false);
    expect(bad.violations[0].rule).toBe('center-title-drift');
    expect((bad.violations[0] as { deltaPx?: number }).deltaPx).toBe(8);
  });

  it('buildInjectableLintScript 生成语法合法的自包含注入脚本', () => {
    const src = buildInjectableLintScript();
    expect(src).toContain('window.__CS_LAYOUT_LINT__');
    expect(() => new Function(src)).not.toThrow();
  });

  it('CSS Color 4 颜色解析（color(srgb 1 0 0) 可见 / / 0 与 #00000000 透明忽略）及 ring-1 / inset 0 1px 捕获', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    mockRect(root, { left: 0, top: 0, width: 400, height: 200 });

    const a = document.createElement('div');
    const b = document.createElement('div');
    const c = document.createElement('div');
    const d = document.createElement('div');
    root.append(a, b, c, d);
    mockRect(a, { left: 0, top: 0, width: 400, height: 40 });
    mockRect(b, { left: 0, top: 40, width: 400, height: 40 });
    mockRect(c, { left: 0, top: 100, width: 400, height: 40 });
    mockRect(d, { left: 0, top: 140, width: 400, height: 40 });

    const origGCS = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (pseudo) return { content: 'none' } as unknown as CSSStyleDeclaration;
      const base = origGCS(el);
      if (el === a) {
        return new Proxy(base, {
          get: (t, k) => (k === 'borderBottomWidth' ? '1px' : k === 'borderBottomStyle' ? 'solid' : k === 'borderBottomColor' ? 'color(srgb 1 0 0)' : Reflect.get(t, k)),
        });
      }
      if (el === b) {
        return new Proxy(base, {
          get: (t, k) => (k === 'boxShadow' ? 'inset 0 1px 0 0 oklch(0.7 0.1 180)' : Reflect.get(t, k)),
        });
      }
      if (el === c) {
        return new Proxy(base, {
          get: (t, k) => (k === 'borderBottomWidth' ? '1px' : k === 'borderBottomStyle' ? 'solid' : k === 'borderBottomColor' ? 'rgb(0 0 0 / 0)' : Reflect.get(t, k)),
        });
      }
      if (el === d) {
        return new Proxy(base, {
          get: (t, k) => (k === 'borderTopWidth' ? '1px' : k === 'borderTopStyle' ? 'solid' : k === 'borderTopColor' ? '#00000000' : Reflect.get(t, k)),
        });
      }
      return base;
    });

    const res = runLayoutLintInPage(root);
    // a(color(srgb 1 0 0)) 与 b(inset 0 1px ... oklch) 均为可见线且间距 0.5px → 命中 stacked-divider；c/d 透明不计入
    expect(res.violations.filter((v) => v.rule === 'stacked-divider')).toHaveLength(1);
    expect(res.stats.linesFound).toBe(2);
  });

  it('A1 同列壳内容轴与滚动条槽位均有可失败的反例', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const first = document.createElement('div');
    first.setAttribute('data-column-shell', 'workspace');
    const second = document.createElement('div');
    second.setAttribute('data-column-shell', 'workspace');
    root.append(first, second);
    mockRect(first, { left: 0, top: 0, width: 200, height: 30 });
    mockRect(second, { left: 0.6, top: 40, width: 200, height: 30 });
    const columnResult = runLayoutLintInPage(root);
    expect(columnResult.violations.some((v) => v.axiom === 'A1' && v.rule === 'column-shell-drift')).toBe(true);

    document.body.innerHTML = '';
    const scroll = document.createElement('div');
    const sibling = document.createElement('div');
    scroll.setAttribute('data-scroll-pair', 'editor');
    sibling.setAttribute('data-scroll-pair', 'editor');
    document.body.append(scroll, sibling);
    mockRect(scroll, { left: 0, top: 0, width: 100, height: 100 });
    mockRect(sibling, { left: 120, top: 0, width: 100, height: 100 });
    Object.defineProperty(scroll, 'offsetWidth', { value: 100 });
    Object.defineProperty(scroll, 'clientWidth', { value: 92 });
    Object.defineProperty(sibling, 'offsetWidth', { value: 100 });
    Object.defineProperty(sibling, 'clientWidth', { value: 100 });
    let gutter = '';
    vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({ scrollbarGutter: gutter }) as CSSStyleDeclaration);
    const scrollResult = runLayoutLintInPage(document.body);
    expect(scrollResult.violations.some((v) => v.axiom === 'A1' && v.rule === 'scrollbar-slot-asymmetry')).toBe(true);
    gutter = 'stable both-edges';
    const legalBothEdges = runLayoutLintInPage(document.body);
    expect(legalBothEdges.violations.some((v) => v.rule === 'scrollbar-slot-asymmetry')).toBe(false);
  });

  it('visibility / dpr / zoom / 裁剪祖先 / content-visibility / offscreen 都判 blind', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    mockRect(root, { left: 10, top: 10, width: 200, height: 40 });
    expect(runLayoutLintInPage(root, { zoomFactor: 1.25 })).toMatchObject({ ok: false, blind: true, reason: 'zoom-not-1' });

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    expect(runLayoutLintInPage(root)).toMatchObject({ ok: false, blind: true, reason: 'document-not-visible' });
    visibility.mockRestore();

    const dpr = vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2);
    expect(runLayoutLintInPage(root)).toMatchObject({ ok: false, blind: true, reason: 'dpr-not-1' });
    dpr.mockRestore();

    const clip = document.createElement('div');
    clip.style.overflow = 'hidden';
    document.body.appendChild(clip);
    root.remove();
    clip.appendChild(root);
    vi.spyOn(clip, 'getBoundingClientRect').mockReturnValue({ width: 0, height: 0 } as DOMRect);
    expect(runLayoutLintInPage(root)).toMatchObject({ ok: false, blind: true, reason: 'no-visible-elements' });
    vi.restoreAllMocks();

    clip.style.overflow = '';
    root.style.contentVisibility = 'hidden';
    expect(runLayoutLintInPage(root)).toMatchObject({ ok: false, blind: true, reason: 'no-visible-elements' });
    root.style.contentVisibility = '';
    mockRect(root, { left: 5000, top: 5000, width: 200, height: 40 });
    expect(runLayoutLintInPage(root)).toMatchObject({ ok: false, blind: true, reason: 'offscreen' });
  });

  it('A1 列壳右缘不把原生滚动条加回几何宽度', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const first = document.createElement('div');
    first.setAttribute('data-column-shell', 'shell');
    const second = document.createElement('div');
    second.setAttribute('data-column-shell', 'shell');
    root.append(first, second);
    mockRect(first, { left: 0, top: 0, width: 200, height: 30 });
    mockRect(second, { left: 0, top: 40, width: 200, height: 30 });
    Object.defineProperty(first, 'offsetWidth', { value: 200 });
    Object.defineProperty(first, 'clientWidth', { value: 185 });
    const result = runLayoutLintInPage(root);
    expect(result.violations.some((v) => v.rule === 'column-shell-drift')).toBe(false);
  });

  it('跳过祖先 opacity:0 或折叠 overflow:hidden(height:0) 子树；双端 stacked-divider 豁免不误报 stale', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    mockRect(root, { left: 0, top: 0, width: 400, height: 200 });

    const fadeWrap = document.createElement('div');
    fadeWrap.style.opacity = '0';
    const hiddenDrift = document.createElement('div');
    hiddenDrift.setAttribute('data-topbar-group', 'g');
    fadeWrap.appendChild(hiddenDrift);

    const collapseWrap = document.createElement('div');
    collapseWrap.style.overflow = 'hidden';
    const collapsedChild = document.createElement('div');
    collapsedChild.setAttribute('data-topbar-group', 'g');
    collapseWrap.appendChild(collapsedChild);

    const visA = document.createElement('div');
    visA.setAttribute('data-topbar-group', 'g');
    visA.setAttribute('data-layout-exempt', 'topbar-axis-drift:optical-ink');
    const visB = document.createElement('div');
    visB.setAttribute('data-topbar-group', 'g');

    // 两条都声明 stacked-divider 豁免的邻接线，不应因短路导致第二条被判 stale
    const l1 = document.createElement('div');
    l1.style.borderBottom = '1px solid rgb(200, 200, 200)';
    l1.setAttribute('data-layout-exempt', 'stacked-divider:segmented-track');
    const l2 = document.createElement('div');
    l2.style.borderTop = '1px solid rgb(200, 200, 200)';
    l2.setAttribute('data-layout-exempt', 'stacked-divider:segmented-track');

    root.append(fadeWrap, collapseWrap, visA, visB, l1, l2);
    mockRect(fadeWrap, { left: 0, top: 0, width: 400, height: 40 });
    mockRect(hiddenDrift, { left: 0, top: 100, width: 50, height: 32 });
    mockRect(collapseWrap, { left: 0, top: 40, width: 400, height: 0 });
    mockRect(collapsedChild, { left: 0, top: 120, width: 50, height: 32 });
    mockRect(visA, { left: 0, top: 12, width: 100, height: 32 }); // cy=28 (exempt)
    mockRect(visB, { left: 120, top: 8, width: 100, height: 32 }); // cy=24 (anchor)
    mockRect(l1, { left: 0, top: 50, width: 400, height: 20 });
    mockRect(l2, { left: 0, top: 70, width: 400, height: 20 });

    const res = runLayoutLintInPage(root);
    expect(res.ok).toBe(true);
    expect(res.violations).toHaveLength(0);
    expect(res.staleExemptions).toHaveLength(0);
  });

  it('data-optical-offset 超出 ±3px 或 reason 不在受控枚举内必须判非法', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    mockRect(root, { left: 0, top: 0, width: 400, height: 200 });
    const tooLarge = document.createElement('div');
    tooLarge.setAttribute('data-optical-offset', 'y:+4px:chevron-glyph');
    const unknownReason = document.createElement('div');
    unknownReason.setAttribute('data-optical-offset', 'y:+1px:bypass');
    const valid = document.createElement('div');
    valid.setAttribute('data-optical-offset', 'y:+1px:chevron-glyph');
    root.append(tooLarge, unknownReason, valid);
    mockRect(tooLarge, { left: 10, top: 10, width: 80, height: 24 });
    mockRect(unknownReason, { left: 110, top: 10, width: 80, height: 24 });
    mockRect(valid, { left: 210, top: 10, width: 80, height: 24 });
    const res = runLayoutLintInPage(root);
    const invalid = res.violations.filter((v) => v.rule === 'invalid-optical-offset');
    expect(invalid).toHaveLength(2);
    expect(invalid.map((v) => v.detail).join(' ')).toContain('+4px');
    expect(invalid.map((v) => v.detail).join(' ')).toContain('bypass');
  });

  it('隐藏选区或零可见元素必须 blind，不能假通过', () => {
    const root = document.createElement('div');
    root.style.display = 'none';
    const child = document.createElement('button');
    child.textContent = 'hidden';
    root.appendChild(child);
    document.body.appendChild(root);
    mockRect(root, { left: 0, top: 0, width: 400, height: 200 });
    mockRect(child, { left: 10, top: 10, width: 100, height: 30 });
    const result = runLayoutLintInPage(root);
    expect(result).toMatchObject({ ok: false, blind: true, reason: 'no-visible-elements' });
    expect(result.stats.elementsScanned).toBe(0);
  });
});
