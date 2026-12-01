import { afterEach, describe, expect, it } from 'vitest';

import { setMainLang } from '../i18n';
import {
  assertSupportedComputerPlatform,
  computerUseSessionSupported,
  hasX11Display,
  isWaylandSession,
} from './platform';

describe('computerUseSessionSupported — computer use 平台能力单一真源', () => {
  it('win32 与 darwin 可用；其它未知平台不可用', () => {
    expect(computerUseSessionSupported({}, 'win32')).toBe(true);
    expect(computerUseSessionSupported({}, 'darwin')).toBe(true);
    expect(computerUseSessionSupported({}, 'freebsd' as NodeJS.Platform)).toBe(false);
  });

  it('linux 仅 X11 会话可用：Wayland 硬拒、DISPLAY 缺失硬拒（与 planLinuxSidecar 预检同口径）', () => {
    expect(computerUseSessionSupported({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }, 'linux')).toBe(true);
    expect(computerUseSessionSupported({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }, 'linux')).toBe(false);
    // 未标记 wayland 且 DISPLAY 在 → X11 兜底放行（同侧车预检：只显式拒 wayland）。
    expect(computerUseSessionSupported({ DISPLAY: ':0' }, 'linux')).toBe(true);
    expect(computerUseSessionSupported({ XDG_SESSION_TYPE: 'x11' }, 'linux')).toBe(false);
    expect(computerUseSessionSupported({}, 'linux')).toBe(false);
  });

  it('谓词：wayland 大小写不敏感；DISPLAY 空串视为无图形会话', () => {
    expect(isWaylandSession({ XDG_SESSION_TYPE: 'Wayland' })).toBe(true);
    expect(isWaylandSession({ XDG_SESSION_TYPE: 'x11' })).toBe(false);
    expect(isWaylandSession({})).toBe(false);
    expect(hasX11Display({ DISPLAY: ':0.0' })).toBe(true);
    expect(hasX11Display({ DISPLAY: '' })).toBe(false);
    expect(hasX11Display({})).toBe(false);
  });
});

describe('assertSupportedComputerPlatform', () => {
  afterEach(() => {
    setMainLang('zh');
  });

  it('win32 / linux / darwin 放行；不支持平台按中英文与 general / sidecar 用途抛错', () => {
    for (const ok of ['win32', 'linux', 'darwin'] as const) {
      expect(() => assertSupportedComputerPlatform('general', ok)).not.toThrow();
      expect(() => assertSupportedComputerPlatform('sidecar', ok)).not.toThrow();
    }

    setMainLang('zh');
    expect(() => assertSupportedComputerPlatform('general', 'freebsd' as NodeJS.Platform)).toThrow(
      '当前平台 freebsd 不支持。',
    );
    expect(() => assertSupportedComputerPlatform('sidecar', 'freebsd' as NodeJS.Platform)).toThrow(
      '无法启动桌面侧车',
    );

    setMainLang('en');
    expect(() => assertSupportedComputerPlatform('general', 'freebsd' as NodeJS.Platform)).toThrow(
      'computer use currently supports Windows, macOS, and Linux (X11 sessions); platform freebsd is unsupported.',
    );
    expect(() => assertSupportedComputerPlatform('sidecar', 'freebsd' as NodeJS.Platform)).toThrow(
      'cannot start the desktop sidecar.',
    );
  });
});
