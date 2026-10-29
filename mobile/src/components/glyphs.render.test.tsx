// @vitest-environment jsdom
/**
 * 字形数据下沉（梯队 3.6 / WS-E）—— 移动端壳渲染等价测试。
 *
 * 断言链条：@shared/fileBrandLogos + @shared/engineGlyphs 的**唯一真源**字节由
 * src/shared/*.test.ts 的迁移前指纹钉死；本文件钉死「移动端壳只消费同一份数据、
 * 渲染出的 SVG 逐项等于真源」，两侧合起来等价覆盖「同一输入 → 同一 SVG 输出」。
 * 迁移前后的完整渲染串取证（35 个文件名取样 + 6 个引擎 id）已逐字节一致。
 */

import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { AGY_ARCH_PATH, AGY_STOPS, ENGINE_GLYPH_PATHS, METAL_STOPS, OMP_STOPS, PI_MARK_PATHS, PI_MARK_VIEWBOX, engineGlyphInkTransform } from '@shared/engineGlyphs';
import { BRAND_LOGOS, brandSpecFor as sharedBrandSpecFor, brandSpecForFilename as sharedBrandSpecForFilename, type BrandLogoKey } from '@shared/fileBrandLogos';

import { EngineIcon } from './EngineIcon';
import { BrandLogoGlyph, FileTypeIcon, brandSpecFor, brandSpecForFilename, type BrandSpec } from './fileBrandLogos';

const ENGINE_IDS = ['codex', 'kimi', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'] as const;

/** 挂载组件并返回渲染出的根元素（jsdom 环境）。 */
function mount(node: ReactElement): { el: Element; unmount: () => void } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  const el = host.firstElementChild;
  if (!el) throw new Error('组件未渲染出根元素');
  return {
    el,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const stopPairs = (el: Element): Array<[string | null, string | null]> =>
  [...el.querySelectorAll('stop')].map((s) => [s.getAttribute('offset'), s.getAttribute('stop-color')]);


describe('品牌字形壳 → @shared/fileBrandLogos（唯一真源贯通）', () => {
  it('24 个品牌键渲染出的字形与真源逐字节一致', () => {
    const keys = Object.keys(BRAND_LOGOS) as BrandLogoKey[];
    expect(keys).toHaveLength(24);
    for (const key of keys) {
      const spec: BrandSpec = BRAND_LOGOS[key];
      const { el, unmount } = mount(createElement(BrandLogoGlyph, { spec }));
      expect(el.tagName.toLowerCase()).toBe('svg');
      expect(el.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(el.getAttribute('aria-hidden')).toBe('true');
      expect(el.getAttribute('fill'), `品牌 ${key} 配色漂移`).toBe(spec.color ?? 'currentColor');
      const path = el.querySelector('path');
      expect(path?.getAttribute('d'), `品牌 ${key} 渲染的 path 漂移`).toBe(spec.d);
      unmount();
    }
  });

  it('size / className 透传（默认 13）', () => {
    const big = mount(createElement(BrandLogoGlyph, { spec: BRAND_LOGOS.vue, size: 18, className: 'oc-chip-logo' }));
    expect(big.el.getAttribute('width')).toBe('18');
    expect(big.el.getAttribute('height')).toBe('18');
    expect(big.el.getAttribute('class')).toBe('oc-chip-logo');
    big.unmount();
    const dflt = mount(createElement(BrandLogoGlyph, { spec: BRAND_LOGOS.vue }));
    expect(dflt.el.getAttribute('width')).toBe('13');
    expect(dflt.el.getAttribute('height')).toBe('13');
    dflt.unmount();
  });

  it('壳内的查表函数就是 shared 唯一实现（未端内重抄）', () => {
    expect(brandSpecFor).toBe(sharedBrandSpecFor);
    expect(brandSpecForFilename).toBe(sharedBrandSpecForFilename);
  });

  it('FileTypeIcon：命中品牌走 shared 字形，未命中回退 lucide 线稿', () => {
    const hit = mount(createElement(FileTypeIcon, { name: 'app.vue' }));
    expect(hit.el.getAttribute('fill')).toBe(BRAND_LOGOS.vue.color);
    expect(hit.el.querySelector('path')?.getAttribute('d')).toBe(BRAND_LOGOS.vue.d);
    hit.unmount();
    const miss = mount(createElement(FileTypeIcon, { name: 'unknown.xyz' }));
    expect(miss.el.getAttribute('class') ?? '').toContain('text-ink-faint');
    expect(miss.el.querySelector('path')?.getAttribute('d')).not.toBe(BRAND_LOGOS.vue.d);
    miss.unmount();
  });
});


describe('引擎字形壳 → @shared/engineGlyphs（唯一真源贯通）', () => {
  it('8 个引擎 id 渲染出的字形 / 渐变与真源逐字节一致', () => {
    for (const id of ENGINE_IDS) {
      const { el, unmount } = mount(createElement(EngineIcon, { engine: id }));
      expect(el.tagName.toLowerCase()).toBe('svg');
      expect(el.getAttribute('aria-hidden')).toBe('true');
      expect(el.getAttribute('width')).toBe('14');
      if (id === 'pi') {
        expect(el.getAttribute('viewBox')).toBe(PI_MARK_VIEWBOX);
        expect([...el.querySelectorAll('path')].map((p) => [p.getAttribute('d'), p.getAttribute('fill')])).toEqual(
          PI_MARK_PATHS.map((p) => [p.d, p.fill]),
        );
        expect(el.querySelectorAll('stop')).toHaveLength(0);
      } else if (id === 'antigravity') {
        expect(el.getAttribute('viewBox')).toBe('0 0 24 24');
        expect(el.getAttribute('fill')).toBe('none');
        const path = el.querySelector('path');
        expect(path?.getAttribute('d')).toBe(AGY_ARCH_PATH);
        expect(path?.getAttribute('stroke-width')).toBe('3');
        expect(stopPairs(el)).toEqual(AGY_STOPS.map(([offset, color]) => [offset, color]));
      } else {
        expect(el.getAttribute('viewBox')).toBe(id === 'dsh' ? '0 0 50 50' : '0 0 24 24');
        const path = el.querySelector('path');
        expect(path?.getAttribute('d'), `引擎 ${id} 字形漂移`).toBe(ENGINE_GLYPH_PATHS[id]);
        if (id === 'opencode') {
          expect(el.getAttribute('fill')).toBe(`url(#${el.querySelector('linearGradient')?.id})`);
          expect(stopPairs(el)).toEqual(METAL_STOPS.map(([offset, color]) => [offset, color]));
        } else if (id === 'omp') {
          expect(el.getAttribute('fill')).toBe(`url(#${el.querySelector('linearGradient')?.id})`);
          expect(stopPairs(el)).toEqual(OMP_STOPS.map(([offset, color]) => [offset, color]));
        } else {
          expect(el.getAttribute('fill')).toBe('currentColor');
          expect(el.querySelectorAll('stop')).toHaveLength(0);
        }
        if (id === 'claude') {
          expect(el.getAttribute('style') ?? '').toContain('var(--claude-brand');
        }
      }
      unmount();
    }
  });

  it('★ Pi：官方三色像素 mark 真实渲染，path/fill 与 shared 真源逐字节一致', () => {
    const { el, unmount } = mount(createElement(EngineIcon, { engine: 'pi' }));
    expect(el.tagName.toLowerCase()).toBe('svg');
    expect(el.getAttribute('viewBox')).toBe(PI_MARK_VIEWBOX);
    expect([...el.querySelectorAll('path')].map((p) => [p.getAttribute('d'), p.getAttribute('fill')])).toEqual(
      PI_MARK_PATHS.map((p) => [p.d, p.fill]),
    );
    expect(el.querySelectorAll('stop')).toHaveLength(0);
    unmount();
  });

  it('★ 退役 id omp-rpc 展示层归一到 omp：字形与「Oh My Pi」逐字节一致', () => {
    // 滚动升级场景：手机 PWA 先更新、桌面宿主仍旧版 → 宿主仍发 `omp-rpc`。
    // 不归一时 `ENGINE_GLYPH_PATHS['omp-rpc']` 为 undefined → 图标位置留空。
    const legacy = mount(createElement(EngineIcon, { engine: 'omp-rpc' }));
    expect(legacy.el.querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.omp);
    expect(stopPairs(legacy.el)).toEqual(OMP_STOPS.map(([offset, color]) => [offset, color]));
    legacy.unmount();
  });

  it('字形墨迹光学归一（所有位置默认生效）：8 个引擎都包 <g transform>，以 DSH 鲸鱼为基准光学等重', () => {
    for (const id of ENGINE_IDS) {
      const { el, unmount } = mount(createElement(EngineIcon, { engine: id }));
      const inkGroup = [...el.children].find((c) => c.tagName.toLowerCase() === 'g');
      expect(inkGroup, `${id} 缺少墨迹归一外壳 → 图标会有白边、与同名尺寸的其他引擎不等大`).toBeDefined();
      expect(inkGroup?.getAttribute('transform')).toBe(engineGlyphInkTransform(id));
      // 归一只是呈现层 <g> 缩放：官方字形 path 必须仍在原位（契约 478）。
      expect(el.querySelector('path'), `${id} 归一后字形丢失`).toBeTruthy();
      unmount();
    }
  });

  it('size / className 透传（默认 14）', () => {
    const big = mount(createElement(EngineIcon, { engine: 'codex', size: 22, className: 'shrink-0' }));
    expect(big.el.getAttribute('width')).toBe('22');
    expect(big.el.getAttribute('height')).toBe('22');
    expect(big.el.getAttribute('class')).toBe('shrink-0');
    big.unmount();
    const dflt = mount(createElement(EngineIcon, { engine: 'codex' }));
    expect(dflt.el.getAttribute('width')).toBe('14');
    dflt.unmount();
  });
});
