/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyThemeToDOM,
  isStandaloneDisplay,
  resolveStatusBarColor,
  setStatusBarThemeColor,
  statusBarColorFor,
  statusBarOverlayInset,
} from './index';

/** 临时替换 matchMedia，用于模拟「已安装 PWA 独立窗口」与普通浏览器标签页。 */
function stubMatchMedia(standalone: boolean): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: standalone && query === '(display-mode: standalone)',
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

describe('theme/index status bar and DOM theme', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  it('statusBarColorFor 应按主题派生顶部 UI 底色（浅色纯白 / 深色墨黑）', () => {
    expect(statusBarColorFor('light')).toBe('#ffffff');
    expect(statusBarColorFor('dark')).toBe('#1b1814');
  });

  it('setStatusBarThemeColor 应自动创建 meta[name="theme-color"] 若不存在', () => {
    expect(document.querySelectorAll('meta[name="theme-color"]').length).toBe(0);
    setStatusBarThemeColor('#1b1814');
    const meta = document.querySelector('meta[name="theme-color"]');
    expect(meta).not.toBeNull();
    expect(meta?.getAttribute('content')).toBe('#1b1814');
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

  it('applyThemeToDOM 应在 dark 模式下把根背景与顶部 UI 取色同步为墨黑，Apple 状态栏为 black-translucent', () => {
    applyThemeToDOM('dark');
    expect(document.documentElement.getAttribute('data-mode')).toBe('dark');
    expect(document.documentElement.style.backgroundColor).toBe('rgb(27, 24, 20)');
    expect(document.body.style.backgroundColor).toBe('rgb(27, 24, 20)');

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    expect(metaTheme?.getAttribute('content')).toBe('#1b1814');

    const appleMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    expect(appleMeta?.getAttribute('content')).toBe('black-translucent');
  });

  it('resolveStatusBarColor 只在「独立窗口 + 状态栏不透明」时降级为 manifest 烘焙兜底色，其余情况跟随主题', () => {
    // 兜底色 = manifest theme_color = #1b1814（与锁死的状态栏底色同源，保证图标对比度可读）
    expect(resolveStatusBarColor(statusBarColorFor('light'), true, false)).toBe('#1b1814');
    expect(resolveStatusBarColor(statusBarColorFor('dark'), true, false)).toBe('#1b1814');
    // 已进边到边（透明状态栏）与浏览器标签页：忠实跟随主题
    expect(resolveStatusBarColor(statusBarColorFor('dark'), true, true)).toBe('#1b1814');
    expect(resolveStatusBarColor(statusBarColorFor('light'), true, true)).toBe('#ffffff');
    expect(resolveStatusBarColor(statusBarColorFor('dark'), false, false)).toBe('#1b1814');
    expect(resolveStatusBarColor(statusBarColorFor('light'), false, true)).toBe('#ffffff');
  });

  it('statusBarOverlayInset 在无刘海/非边到边环境（含 jsdom）返回 0，作为纯白兜底的判定基准', () => {
    expect(statusBarOverlayInset()).toBe(0);
  });

  it('浏览器标签页模式（非独立窗口）下 theme-color 忠实跟随主题动态变色', () => {
    const restore = stubMatchMedia(false);
    try {
      expect(isStandaloneDisplay()).toBe(false);
      const meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      document.head.appendChild(meta);

      setStatusBarThemeColor(statusBarColorFor('dark'));
      expect(meta.getAttribute('content')).toBe('#1b1814');

      setStatusBarThemeColor(statusBarColorFor('light'));
      expect(meta.getAttribute('content')).toBe('#ffffff');
    } finally {
      restore();
    }
  });

  it('独立窗口（standalone）且状态栏未进边到边时，theme-color 降级为 manifest 烘焙兜底色（保证图标可读）', () => {
    const restore = stubMatchMedia(true);
    try {
      expect(isStandaloneDisplay()).toBe(true);
      const meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      document.head.appendChild(meta);

      // 浅色主题 + 锁死的深色状态栏 → 仍写深色，图标保持浅色可读
      setStatusBarThemeColor(statusBarColorFor('light'));
      expect(meta.getAttribute('content')).toBe('#1b1814');

      applyThemeToDOM('dark');
      expect(meta.getAttribute('content')).toBe('#1b1814');
      expect(document.documentElement.style.backgroundColor).toBe('rgb(27, 24, 20)');
    } finally {
      restore();
    }
  });
});
