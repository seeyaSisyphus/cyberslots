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

  it('applyThemeToDOM 应在 dark 模式下正确设置根背景与 Apple 状态栏，状态栏 theme-color 保持固定白色', () => {
    applyThemeToDOM('dark');
    expect(document.documentElement.getAttribute('data-mode')).toBe('dark');
    expect(document.documentElement.style.backgroundColor).toBe('rgb(27, 24, 20)');
    expect(document.body.style.backgroundColor).toBe('rgb(27, 24, 20)');

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    expect(metaTheme?.getAttribute('content')).toBe('#ffffff');

    const appleMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    expect(appleMeta?.getAttribute('content')).toBe('black-translucent');
  });

  it('setStatusBarThemeColor 固定设置为白色 #ffffff 规避 Chrome PWA 状态栏锁死 bug', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);

    setStatusBarThemeColor('#1b1814');
    expect(meta.getAttribute('content')).toBe('#ffffff');

    setStatusBarThemeColor('#ffffff');
    expect(meta.getAttribute('content')).toBe('#ffffff');
  });
});
