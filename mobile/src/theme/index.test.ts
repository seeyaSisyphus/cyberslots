/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyThemeToDOM, setStatusBarThemeColor } from './index';

describe('theme/index status bar and DOM theme', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  it('setStatusBarThemeColor 应自动创建 meta[name="theme-color"] 若不存在', () => {
    expect(document.querySelectorAll('meta[name="theme-color"]').length).toBe(0);
    setStatusBarThemeColor('#ffffff');
    const meta = document.querySelector('meta[name="theme-color"]');
    expect(meta).not.toBeNull();
    expect(meta?.getAttribute('content')).toBe('#ffffff');
  });

  it('setStatusBarThemeColor 应更新已有 meta 的 content 并保留原有 media 属性', () => {
    const metaWithMedia = document.createElement('meta');
    metaWithMedia.setAttribute('name', 'theme-color');
    metaWithMedia.setAttribute('media', '(prefers-color-scheme: dark)');
    metaWithMedia.setAttribute('content', '#1b1814');
    document.head.appendChild(metaWithMedia);

    setStatusBarThemeColor('#ffffff');
    expect(metaWithMedia.getAttribute('content')).toBe('#ffffff');
    expect(metaWithMedia.getAttribute('media')).toBe('(prefers-color-scheme: dark)');
  });

  it('applyThemeToDOM 应在 light 模式下正确设置根背景、主题色及 Apple 状态栏为 default', () => {
    applyThemeToDOM('light');
    expect(document.documentElement.getAttribute('data-mode')).toBe('light');
    expect(document.documentElement.style.backgroundColor).toBe('rgb(255, 255, 255)');
    expect(document.body.style.backgroundColor).toBe('rgb(255, 255, 255)');

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    expect(metaTheme?.getAttribute('content')).toBe('#ffffff');

    const appleMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    expect(appleMeta?.getAttribute('content')).toBe('default');
  });

  it('applyThemeToDOM 应在 dark 模式下正确设置根背景、主题色及 Apple 状态栏为 black-translucent', () => {
    applyThemeToDOM('dark');
    expect(document.documentElement.getAttribute('data-mode')).toBe('dark');
    expect(document.documentElement.style.backgroundColor).toBe('rgb(27, 24, 20)');
    expect(document.body.style.backgroundColor).toBe('rgb(27, 24, 20)');

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    expect(metaTheme?.getAttribute('content')).toBe('#1b1814');

    const appleMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    expect(appleMeta?.getAttribute('content')).toBe('black-translucent');
  });

  it('已安装 PWA（standalone）下也应忠实响应传入的深色/浅色主题色，不被白条锁死', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === '(display-mode: standalone)',
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      // 深色主题传入深色，standalone 下忠实设置为深色
      setStatusBarThemeColor('#1b1814');
      expect(meta.getAttribute('content')).toBe('#1b1814');
      // 浅色主题传入浅色，standalone 下忠实设置为浅色
      setStatusBarThemeColor('#ffffff');
      expect(meta.getAttribute('content')).toBe('#ffffff');
    } finally {
      window.matchMedia = original;
    }
  });
});
