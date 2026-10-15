import { describe, expect, it } from 'vitest';

import { mermaidLightboxDataUrl, standaloneSvg } from './mermaidSvg';

const SAMPLE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="100%" style="max-width: 200px;"><text x="10" y="30">ok</text></svg>';
const DATA_URL_PREFIX = 'data:image/svg+xml;charset=utf-8,';

describe('standaloneSvg', () => {
  it('按 viewBox 显式定尺寸，并剥除响应式 width 与 style', () => {
    const out = standaloneSvg(SAMPLE);
    expect(out.width).toBe(200);
    expect(out.height).toBe(100);
    expect(out.text).toContain('width="200"');
    expect(out.text).toContain('height="100"');
    expect(out.text).not.toContain('width="100%"');
    expect(out.text).not.toContain('max-width');
  });

  it('缺 viewBox 时兜底 800x600', () => {
    const out = standaloneSvg('<svg><text>ok</text></svg>');
    expect(out.width).toBe(800);
    expect(out.height).toBe(600);
    expect(out.text).toContain('width="800"');
  });

  it('viewBox 小数尺寸向上取整', () => {
    const out = standaloneSvg('<svg viewBox="0 0 123.4 56.7"></svg>');
    expect(out.width).toBe(124);
    expect(out.height).toBe(57);
  });
});

describe('mermaidLightboxDataUrl', () => {
  it('生成 svg data URL，底色矩形紧跟开标签垫在所有图形之下', () => {
    const url = mermaidLightboxDataUrl(SAMPLE, '#102030');
    expect(url.startsWith(DATA_URL_PREFIX)).toBe(true);
    const decoded = decodeURIComponent(url.slice(DATA_URL_PREFIX.length));
    expect(decoded).toContain('<rect width="100%" height="100%" fill="#102030"/>');
    expect(decoded.indexOf('<rect width="100%"')).toBeLessThan(decoded.indexOf('<text'));
    // 底色注入不丢独立尺寸归一化
    expect(decoded).toContain('width="200"');
    expect(decoded).toContain('height="100"');
  });

  it('底色含引号/尖括号时剥除，防注入断属性', () => {
    const url = mermaidLightboxDataUrl(SAMPLE, 'red" onload="alert(1)');
    const decoded = decodeURIComponent(url.slice(DATA_URL_PREFIX.length));
    expect(decoded).toContain('fill="red onload=alert(1)"');
    expect(decoded).not.toContain('fill="red""');
  });

  it('底色为空时兜底白色', () => {
    const url = mermaidLightboxDataUrl(SAMPLE, '   ');
    const decoded = decodeURIComponent(url.slice(DATA_URL_PREFIX.length));
    expect(decoded).toContain('fill="#ffffff"');
  });
});
