/**
 * @vitest-environment node
 *
 * URL 脱敏唯一真源的规则测试。
 *
 * 重点锁两件事：
 *  1. **OAuth 授权码必须打码**（实测内网 `?session_state=…&code=…` 里 `code` 曾原样
 *     进消息体与引擎上下文 —— 拿到即可换会话的凭据）；
 *  2. 整词规则**不误伤业务字段**（`barcode` / `zipcode` / `countryCode`）—— 打码过头
 *     等于让所有 URL 都读不出参数，反而促成「随手关掉脱敏」。
 */

import { describe, expect, it } from 'vitest';

import { redactTextUrls, redactUrlForTool, stripUrlSensitive } from './urlRedact';

describe('redactUrlForTool', () => {
  it('OAuth / SSO 一次性凭据打码：code / auth_code / ticket / signature', () => {
    const out = redactUrlForTool('https://sso.example/cb?code=ca801f3f&state=xyz');
    expect(out).toContain('code=***');
    expect(out).toContain('state=xyz'); // state 不是凭据本身，保留可读性
    expect(redactUrlForTool('https://a.example/x?auth_code=1')).toContain('auth_code=***');
    expect(redactUrlForTool('https://a.example/x?ticket=ST-1')).toContain('ticket=***');
    expect(redactUrlForTool('https://a.example/x?signature=abc')).toContain('signature=***');
  });

  it('通用敏感词仍按子串打码（session 命中 session_state）', () => {
    const out = redactUrlForTool('https://e.example/s?session_state=33fcb107&q=1');
    expect(out).toContain('session_state=***');
    expect(out).toContain('q=1');
  });

  it('业务字段不被误伤（code 只按整词命中）', () => {
    for (const q of ['barcode=690', 'zipcode=100000', 'countryCode=CN', 'promo=barcode']) {
      expect(redactUrlForTool(`https://a.example/x?${q}`)).toContain(q);
    }
  });

  it('wss/ws 同样脱敏（WebSocket 的 query 也带令牌）', () => {
    const out = redactUrlForTool('wss://socket.example.com/ws?token=SECRETWS123&x=1#frag');
    expect(out).not.toContain('SECRETWS123');
    expect(out).not.toContain('frag');
    expect(out).toContain('x=1');
  });

  it('剥 hash（令牌常藏在 fragment）与 userinfo；非 http(s) 原样', () => {
    const out = redactUrlForTool('https://u:p@a.example/x?token=s#access_token=zzz');
    expect(out).not.toContain('zzz');
    expect(out).not.toContain('u:p@');
    expect(redactUrlForTool('file:///D:/a.png')).toBe('file:///D:/a.png');
  });

  it('A-m3 自定义协议脱敏 userinfo/hash/敏感 query 与控制字符，javascript/vbscript 收敛占位符', () => {
    const wp = redactUrlForTool('webpack://dev:superpass@src/app.ts?token=SECRET_TOK&v=1#secretFrag');
    expect(wp).not.toContain('dev:superpass@');
    expect(wp).not.toContain('SECRET_TOK');
    expect(wp).not.toContain('secretFrag');
    expect(wp).toContain('v=1');

    expect(redactUrlForTool('javascript:fetch("https://x?k=SECRET")')).toBe('<redacted-script-url>');
    expect(redactUrlForTool('  VbScript:MsgBox(1)')).toBe('<redacted-script-url>');

    const ctrl = redactUrlForTool('vscode-resource://user:pwd@host/p\r\n?auth=TOP#h');
    expect(ctrl).not.toMatch(/[\r\n]/);
    expect(ctrl).not.toContain('user:pwd');
    expect(ctrl).not.toContain('TOP');
    expect(ctrl).not.toContain('#h');
  });
});

describe('stripUrlSensitive / redactTextUrls', () => {
  it('错误级剥 query 与 hash', () => {
    expect(stripUrlSensitive('https://a.example/x?token=s#h')).toBe('https://a.example/x');
  });

  it('文本中的 URL 按模式脱敏', () => {
    expect(redactTextUrls('see https://a.example/x?token=s now', 'error')).toContain('https://a.example/x ');
    expect(redactTextUrls('see https://a.example/x?token=s&q=1', 'full')).toContain('token=***');
  });
});
