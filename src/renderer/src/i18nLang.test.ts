/**
 * i18nLang 单测：渲染层语言真源的**首帧默认口径**。
 *
 * settings 未就绪（init 未返回 / 设置读取失败）时 `useT()` 走模块初始值 —— 它必须与
 * 主进程 `DEFAULTS.language`（src/main/config/settings.ts，全新安装默认英文）一致，
 * 否则新用户会先看到一帧中文再被 settings 覆盖成英文。
 */

import { afterEach, describe, expect, it } from 'vitest';

import { getI18nLang, setI18nLang } from './i18nLang';

afterEach(() => {
  setI18nLang('en');
});

describe('i18nLang 首帧默认值', () => {
  it('模块初始值 = 英文（与主进程全新安装默认语言同口径）', () => {
    expect(getI18nLang()).toBe('en');
  });
});

describe('i18nLang 归一化', () => {
  it('setI18nLang 只认 en，其余（含 undefined / 脏值）归一化到 zh', () => {
    setI18nLang('zh');
    expect(getI18nLang()).toBe('zh');
    setI18nLang('en');
    expect(getI18nLang()).toBe('en');
    setI18nLang(undefined);
    expect(getI18nLang()).toBe('zh');
    setI18nLang('fr' as never);
    expect(getI18nLang()).toBe('zh');
  });
});
