/**
 * userAgent 单测：stripWrapperTokens 纯函数覆盖。
 *
 * 基准串取自真机实测（2026-09-22 / Electron 33.2.1 / Windows），
 * 即 chat.deepseek.com 弹「使用环境异常」时页面实际收到的那一串。
 */

import { describe, expect, it } from 'vitest';

import { stripWrapperTokens } from './userAgent';

/** 真机实测的 Electron 默认 UA（Windows）。 */
const REAL_WIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'CyberSlots/0.1.0 Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36';

const REAL_WIN_STRIPPED =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Chrome/130.0.6723.137 Safari/537.36';

describe('stripWrapperTokens', () => {
  it('剥掉真机实测串里的应用名与 Electron 段，得到标准 Chrome UA', () => {
    expect(stripWrapperTokens(REAL_WIN_UA, 'CyberSlots')).toBe(REAL_WIN_STRIPPED);
  });

  it('结果里不再含 electron（DeepSeek 等站点的检测判据）', () => {
    const ua = stripWrapperTokens(REAL_WIN_UA, 'CyberSlots');
    expect(ua.toLowerCase()).not.toContain('electron');
    expect(ua.toLowerCase()).not.toContain('cyberslots');
  });

  it('幂等：剥过的串再剥一次不变', () => {
    const once = stripWrapperTokens(REAL_WIN_UA, 'CyberSlots');
    expect(stripWrapperTokens(once, 'CyberSlots')).toBe(once);
  });

  it('appName 为空时只剥 Electron 段', () => {
    expect(stripWrapperTokens(REAL_WIN_UA, '')).toBe(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
      + 'CyberSlots/0.1.0 Chrome/130.0.6723.137 Safari/537.36',
    );
  });

  it('appName 命中保留词元时不误伤引擎词元（只剥 Electron）', () => {
    const base =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) '
      + 'Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36';
    expect(stripWrapperTokens(base, 'Chrome')).toBe(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) '
      + 'Chrome/130.0.6723.137 Safari/537.36',
    );
  });

  it('appName 含正则元字符时按字面剥，不当模式匹配', () => {
    const base =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
      + 'Cyber.Slots/1.0.0 Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36';
    expect(stripWrapperTokens(base, 'Cyber.Slots')).toBe(REAL_WIN_STRIPPED);
  });

  it('macOS 形态同样只剥封装段，保留平台描述', () => {
    const mac =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) '
      + 'CyberSlots/0.1.0 Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36';
    expect(stripWrapperTokens(mac, 'CyberSlots')).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) '
      + 'Chrome/130.0.6723.137 Safari/537.36',
    );
  });

  it('本就没有封装标记的纯 Chrome UA 原样返回', () => {
    expect(stripWrapperTokens(REAL_WIN_STRIPPED, 'CyberSlots')).toBe(REAL_WIN_STRIPPED);
  });

  it('剥完不留双空格（双空格本身是可查的指纹差异）', () => {
    expect(stripWrapperTokens(REAL_WIN_UA, 'CyberSlots')).not.toMatch(/ {2}/);
  });
});
