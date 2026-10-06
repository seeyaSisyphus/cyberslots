/**
 * parseWebNotifyPayload 单测 —— 不可信页面数据的形状校验/截断。
 * 覆盖：合法、非法 JSON、非对象、未知 type、空字段丢弃、超长截断、badge 归一。
 */

import { describe, expect, it } from 'vitest';

import { NOTIFY_BODY_MAX, NOTIFY_TITLE_MAX, parseWebNotifyPayload } from './webNotifyPayload';

describe('parseWebNotifyPayload', () => {
  it('合法 notification 原样解析', () => {
    const p = parseWebNotifyPayload(JSON.stringify({ type: 'notification', title: '张三', body: '在吗', tag: 'm1', ts: 123 }));
    expect(p).toEqual({ type: 'notification', title: '张三', body: '在吗', tag: 'm1', ts: 123 });
  });

  it('非法 JSON → null', () => {
    expect(parseWebNotifyPayload('{not json')).toBeNull();
  });

  it('非对象 → null', () => {
    expect(parseWebNotifyPayload('"str"')).toBeNull();
    expect(parseWebNotifyPayload('42')).toBeNull();
    expect(parseWebNotifyPayload('null')).toBeNull();
  });

  it('未知 type → null（白名单）', () => {
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'evil', title: 'x' }))).toBeNull();
    expect(parseWebNotifyPayload(JSON.stringify({ title: 'x' }))).toBeNull();
  });

  it('标题与正文都空 → null（丢弃噪声）', () => {
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'notification', title: '', body: '' }))).toBeNull();
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'notification' }))).toBeNull();
  });

  it('仅标题或仅正文都保留', () => {
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'notification', title: 'T' }))?.type).toBe('notification');
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'notification', body: 'B' }))?.type).toBe('notification');
  });

  it('超长 title/body 截断（纵深防御，防注入层被篡改）', () => {
    const p = parseWebNotifyPayload(JSON.stringify({
      type: 'notification', title: 'T'.repeat(9999), body: 'B'.repeat(9999),
    }));
    expect((p as { title: string }).title.length).toBe(NOTIFY_TITLE_MAX);
    expect((p as { body: string }).body.length).toBe(NOTIFY_BODY_MAX);
  });

  it('非字符串字段归一为空串（不抛）', () => {
    const p = parseWebNotifyPayload(JSON.stringify({ type: 'notification', title: 123, body: { a: 1 } }));
    expect(p).toBeNull(); // 两字段都归一为空 → 丢弃
  });

  it('badge 归一：非数/负数/小数', () => {
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'badge', count: 5 }))).toEqual({ type: 'badge', count: 5 });
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'badge', count: -3 }))).toEqual({ type: 'badge', count: 0 });
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'badge', count: 2.9 }))).toEqual({ type: 'badge', count: 2 });
    expect(parseWebNotifyPayload(JSON.stringify({ type: 'badge', count: 'x' }))).toEqual({ type: 'badge', count: 0 });
  });

  it('ts 非数时回落当前时刻（不抛）', () => {
    const before = Date.now();
    const p = parseWebNotifyPayload(JSON.stringify({ type: 'notification', title: 'T', ts: 'nope' })) as { ts: number };
    expect(p.ts).toBeGreaterThanOrEqual(before);
  });
});
