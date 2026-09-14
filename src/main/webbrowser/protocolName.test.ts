/**
 * protocolName 单测：schemeOfExternalUrl 与 parseRegSchemeName 纯函数覆盖。
 * lookupProtocolName 依赖本机注册表，不纳入单测。
 */

import { describe, expect, it } from 'vitest';

import { parseRegSchemeName, schemeOfExternalUrl } from './protocolName';

describe('schemeOfExternalUrl', () => {
  it('提取常见外部协议并小写归一', () => {
    expect(schemeOfExternalUrl('zoommtg://zoom.us/join?confno=1')).toBe('zoommtg');
    expect(schemeOfExternalUrl('MSTEAMS://teams.microsoft.com/l/meetup')).toBe('msteams');
    expect(schemeOfExternalUrl('mailto:a@b.com')).toBe('mailto');
    expect(schemeOfExternalUrl('tel:+8613800000000')).toBe('tel');
    expect(schemeOfExternalUrl('vscode://file/c:/proj')).toBe('vscode');
  });
  it('http(s) 不算外部协议', () => {
    expect(schemeOfExternalUrl('https://example.com/x')).toBeNull();
    expect(schemeOfExternalUrl('http://example.com')).toBeNull();
  });
  it('非法/残缺形态返回 null', () => {
    expect(schemeOfExternalUrl('')).toBeNull();
    expect(schemeOfExternalUrl('not a url')).toBeNull();
    expect(schemeOfExternalUrl('://missing-scheme')).toBeNull();
    expect(schemeOfExternalUrl('1abc://digit-start')).toBeNull();
  });
});

describe('parseRegSchemeName', () => {
  it('英文 (Default) 行 + URL: 前缀剥离', () => {
    const out = '\r\nHKEY_CLASSES_ROOT\\zoommtg\r\n    (Default)    REG_SZ    URL:Zoom Meetings\r\n\r\n';
    expect(parseRegSchemeName(out)).toBe('Zoom Meetings');
  });
  it('中文 (默认) 行', () => {
    const out = '\r\nHKEY_CLASSES_ROOT\\msteams\r\n    (默认)    REG_SZ    URL:msteams 协议\r\n';
    expect(parseRegSchemeName(out)).toBe('msteams 协议');
  });
  it('无 URL: 前缀原样返回', () => {
    const out = '    (Default)    REG_SZ    Slack Protocol';
    expect(parseRegSchemeName(out)).toBe('Slack Protocol');
  });
  it('空值 / value not set → null', () => {
    expect(parseRegSchemeName('    (Default)    REG_SZ    ')).toBeNull();
    expect(parseRegSchemeName('    (Default)    REG_SZ    (value not set)')).toBeNull();
    expect(parseRegSchemeName('    (默认)    REG_SZ    (数值未设置)')).toBeNull();
  });
  it('找不到默认值行 / 垃圾输出 → null', () => {
    expect(parseRegSchemeName('')).toBeNull();
    expect(parseRegSchemeName('ERROR: The system was unable to find the specified registry key or value.')).toBeNull();
    expect(parseRegSchemeName('    URL Protocol    REG_SZ    ')).toBeNull();
  });
});
