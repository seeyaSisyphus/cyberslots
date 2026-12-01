import { afterEach, describe, expect, it } from 'vitest';

import { L, mainLang, setMainLang, truncateMain } from './i18n';

describe('main/i18n', () => {
  afterEach(() => {
    setMainLang('zh');
  });

  it('setMainLang 切换中英文并在非法值时回退 zh', () => {
    setMainLang('en');
    expect(mainLang()).toBe('en');
    expect(L('中文', 'English')).toBe('English');

    setMainLang(undefined);
    expect(mainLang()).toBe('zh');
    expect(L('中文', 'English')).toBe('中文');

    setMainLang('fr');
    expect(mainLang()).toBe('zh');
  });

  it('truncateMain 按当前 mainLang 生成截断后缀并保护 UTF-16 代理对边界', () => {
    const sample = 'ab😀cd';

    setMainLang('zh');
    expect(truncateMain(sample, 3)).toBe('ab…[已截断 4 字符]');

    setMainLang('en');
    const enOut = truncateMain(sample, 3);
    expect(enOut).toBe('ab…[truncated 4 chars]');
    expect(enOut.includes('\ud83d')).toBe(false);
    expect(enOut.includes('\ude00')).toBe(false);
    expect(truncateMain(sample, 6)).toBe(sample);
  });
});
