/**
 * dismissedRails 单测（共享真源 src/shared/dismissedRails.ts，双端签名表读写共用）。
 *
 * 这两条纯函数守的是「行条关闭记忆」的**脏值边界**：多一条会让行条永不重现
 * （用户看不到能力缺失/改动），少一条只是多弹一次。历史漂移正是这里 —— 桌面端与
 * 手机端各抄一份解析、校验宽严不一。
 */

import { describe, expect, it } from 'vitest';

import { parseDismissedSignatures, serializeDismissedSignatures } from './dismissedRails';

describe('parseDismissedSignatures', () => {
  it('正常表原样读出', () => {
    expect(parseDismissedSignatures('{"s1":"sig-a","s2":"sig-b"}')).toEqual({ s1: 'sig-a', s2: 'sig-b' });
  });

  it('空 / null / 非法 JSON → 空表（不抛）', () => {
    expect(parseDismissedSignatures(null)).toEqual({});
    expect(parseDismissedSignatures('')).toEqual({});
    expect(parseDismissedSignatures('{oops')).toEqual({});
    expect(parseDismissedSignatures('undefined')).toEqual({});
  });

  it('非对象形态（数组 / 标量）→ 空表（数组下标会被误当会话 id）', () => {
    expect(parseDismissedSignatures('["a","b"]')).toEqual({});
    expect(parseDismissedSignatures('42')).toEqual({});
    expect(parseDismissedSignatures('"sig"')).toEqual({});
  });

  it('只收字符串值：数字 / null / 对象一律丢弃（脏值进内存会让关闭记忆行为分叉）', () => {
    expect(parseDismissedSignatures('{"a":"ok","b":1,"c":null,"d":{},"e":[]}')).toEqual({ a: 'ok' });
  });

  it('空串签名是合法值（手机端撤销关闭即写空串），不得被过滤', () => {
    expect(parseDismissedSignatures('{"a":""}')).toEqual({ a: '' });
  });
});

describe('serializeDismissedSignatures', () => {
  it('只序列化字符串值（undefined 不得变成一条关闭记忆）', () => {
    expect(serializeDismissedSignatures({ a: 'sig', b: undefined })).toBe('{"a":"sig"}');
  });

  it('与 parse 往返一致', () => {
    const table = { s1: 'plan|x', s2: '', s3: 'shadow:drive-root:0:0' };
    expect(parseDismissedSignatures(serializeDismissedSignatures(table))).toEqual(table);
  });

  it('空表序列化为 {}（清空后不留残留键）', () => {
    expect(serializeDismissedSignatures({})).toBe('{}');
  });
});
