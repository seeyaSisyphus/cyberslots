// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import tailwindConfig from '../tailwind.config.js';

describe('字体系统与排版抗锯齿规范', () => {
  it('tailwind.config.js 声明 Noto Sans SC 作为首选 sans 字体并保留完备系统级回退栈', () => {
    const sans = tailwindConfig.theme?.extend?.fontFamily?.sans;
    expect(sans).toBeDefined();
    expect(Array.isArray(sans)).toBe(true);
    expect(sans[0]).toBe('"Noto Sans SC"');

    // 跨平台系统级 UI 回退栈
    expect(sans).toContain('-apple-system');
    expect(sans).toContain('BlinkMacSystemFont');
    expect(sans).toContain('"Segoe UI"');
    expect(sans).toContain('"PingFang SC"');
    expect(sans).toContain('"Microsoft YaHei UI"');
    expect(sans).toContain('sans-serif');
  });

  it('index.css 引入 @fontsource/noto-sans-sc 多字重分块样式（400 / 500 / 700）', () => {
    const cssPath = resolve(__dirname, '../src/renderer/src/styles/index.css');
    const css = readFileSync(cssPath, 'utf8');

    expect(css).toContain("@import '@fontsource/noto-sans-sc/400.css';");
    expect(css).toContain("@import '@fontsource/noto-sans-sc/500.css';");
    expect(css).toContain("@import '@fontsource/noto-sans-sc/700.css';");
  });

  it('index.css body 规则使用灰阶抗锯齿 antialiased 消除 ClearType 暗底锯齿', () => {
    const cssPath = resolve(__dirname, '../src/renderer/src/styles/index.css');
    const css = readFileSync(cssPath, 'utf8');

    // 匹配 body { ... } 规则
    const bodyMatch = css.match(/body\s*\{([^}]+)\}/);
    expect(bodyMatch).not.toBeNull();
    const bodyContent = bodyMatch![1]!;

    expect(bodyContent).toContain('antialiased');
    expect(bodyContent).not.toContain('subpixel-antialiased');
  });
});
