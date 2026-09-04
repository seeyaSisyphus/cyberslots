/**
 * windowOpenPolicy 单测：window.open / target=_blank 决策表全分支覆盖。
 * 纯函数无 electron 依赖，直接跑。
 */

import { describe, expect, it } from 'vitest';

import {
  decideWindowOpen, parseWindowFeatures, POPUP_DEFAULT_SIZE, POPUP_SSO_SIZE,
  type WindowOpenInput,
} from './windowOpenPolicy';

const base: WindowOpenInput = {
  url: 'https://app.example.com/page',
  features: '',
  disposition: 'foreground-tab',
  hasPostBody: false,
  openerUrl: 'https://app.example.com/opener',
  root: 'D:\\proj\\demo',
  rules: [],
  tabFull: false,
  popupFull: false,
};

const decide = (over: Partial<WindowOpenInput>) => decideWindowOpen({ ...base, ...over });

describe('parseWindowFeatures', () => {
  it('解析尺寸与位置', () => {
    expect(parseWindowFeatures('width=800,height=600,left=50,top=60'))
      .toEqual({ width: 800, height: 600, x: 50, y: 60, hasSize: true, popup: false });
  });
  it('popup 标记：裸写 / yes / true / 1 为真，no/0 为假', () => {
    expect(parseWindowFeatures('popup').popup).toBe(true);
    expect(parseWindowFeatures('popup=yes').popup).toBe(true);
    expect(parseWindowFeatures('popup=1').popup).toBe(true);
    expect(parseWindowFeatures('popup=no').popup).toBe(false);
    expect(parseWindowFeatures('').popup).toBe(false);
  });
  it('垃圾值安全忽略', () => {
    const f = parseWindowFeatures('width=abc,height=,noopener');
    expect(f.hasSize).toBe(false);
    expect(f.width).toBeUndefined();
  });
});

describe('decideWindowOpen — 真实 popup 客窗', () => {
  it('about:blank → popup 默认尺寸', () => {
    expect(decide({ url: 'about:blank' })).toEqual({
      kind: 'allow-popup', sso: false, ...POPUP_DEFAULT_SIZE,
    });
  });
  it('空串与 about:blank#blocked 变体 → popup', () => {
    expect(decide({ url: '' }).kind).toBe('allow-popup');
    expect(decide({ url: 'about:blank#blocked' }).kind).toBe('allow-popup');
  });
  it('blob: / data: → popup（只在进程内有效）', () => {
    expect(decide({ url: 'blob:https://app.example.com/uuid' }).kind).toBe('allow-popup');
    expect(decide({ url: 'data:text/html,<p>hi</p>' }).kind).toBe('allow-popup');
  });
  it('带 postBody 的表单 target=_blank → popup（保 POST 请求体）', () => {
    expect(decide({ hasPostBody: true }).kind).toBe('allow-popup');
  });
  it('客窗数达上限 → deny', () => {
    const d = decide({ url: 'about:blank', popupFull: true });
    expect(d).toEqual({ kind: 'deny', reason: 'popup guest limit reached' });
  });
});

describe('decideWindowOpen — scheme 与脚本类', () => {
  it('mailto: → 交系统', () => {
    expect(decide({ url: 'mailto:a@b.com' }))
      .toEqual({ kind: 'open-external', url: 'mailto:a@b.com' });
  });
  it('javascript: → deny（防注入）', () => {
    expect(decide({ url: 'javascript:alert(1)' }).kind).toBe('deny');
  });
});

describe('decideWindowOpen — SSO 与对话框意图', () => {
  it('SSO 特征 + 尺寸 → popup（sso 标记，features 尺寸优先）', () => {
    expect(decide({
      url: 'https://idp.example.com/oauth/authorize?client_id=1',
      features: 'width=500,height=600',
      disposition: 'new-window',
    })).toEqual({ kind: 'allow-popup', sso: true, width: 500, height: 600 });
  });
  it('SSO 默认尺寸 = 520×720（features 缺尺寸时不命中 SSO 分支）', () => {
    // SSO_URL_RE 命中但 SSO_SIZE_RE 不命中 → 落入外链新 tab（维持旧行为）
    expect(POPUP_SSO_SIZE).toEqual({ width: 520, height: 720 });
    expect(decide({ url: 'https://idp.example.com/oauth/authorize' }).kind).toBe('new-tab');
  });
  it('对话框意图：new-window + 尺寸 → popup（含位置）', () => {
    expect(decide({
      url: 'https://app.example.com/report',
      features: 'width=800,height=600,left=50,top=60',
      disposition: 'new-window',
    })).toEqual({ kind: 'allow-popup', sso: false, width: 800, height: 600, x: 50, y: 60 });
  });
  it('对话框意图：new-window + popup 标记（无尺寸）→ popup 默认尺寸', () => {
    expect(decide({ features: 'popup', disposition: 'new-window' }))
      .toEqual({ kind: 'allow-popup', sso: false, ...POPUP_DEFAULT_SIZE });
  });
  it('new-window 无尺寸无 popup 标记 → 不视为对话框，走常规 tab 逻辑', () => {
    expect(decide({ disposition: 'new-window' }))
      .toEqual({ kind: 'new-tab', target: 'https://app.example.com/page' });
  });
});

describe('decideWindowOpen — tab / 导航 / 外链', () => {
  it('同源 → 新 tab；超限回退当前 tab 导航', () => {
    expect(decide({ url: 'https://app.example.com/other' }))
      .toEqual({ kind: 'new-tab', target: 'https://app.example.com/other' });
    expect(decide({ url: 'https://app.example.com/other', tabFull: true }))
      .toEqual({ kind: 'navigate-current', target: 'https://app.example.com/other' });
  });
  it('工程本地跨源（另一 dev server 端口）→ 当前 tab 导航', () => {
    expect(decide({ url: 'http://localhost:5173/preview' }))
      .toEqual({ kind: 'navigate-current', target: 'http://localhost:5173/preview' });
  });
  it('归属规则表声明的 local 域名 → 当前 tab 导航', () => {
    expect(decide({
      url: 'https://intranet.corp/app', rules: [{ pattern: 'intranet.corp', kind: 'local' }],
    })).toEqual({ kind: 'navigate-current', target: 'https://intranet.corp/app' });
  });
  it('外链 → 应用内新 tab；超限回退系统浏览器', () => {
    expect(decide({ url: 'https://other.com/x' }))
      .toEqual({ kind: 'new-tab', target: 'https://other.com/x' });
    expect(decide({ url: 'https://other.com/x', tabFull: true }))
      .toEqual({ kind: 'open-external', url: 'https://other.com/x' });
  });
  it('env 归属（工程环境）不拦 → 按外链处理', () => {
    expect(decide({
      url: 'https://staging.example.com/x', rules: [{ pattern: 'staging.example.com', kind: 'env' }],
    })).toEqual({ kind: 'new-tab', target: 'https://staging.example.com/x' });
  });
});
