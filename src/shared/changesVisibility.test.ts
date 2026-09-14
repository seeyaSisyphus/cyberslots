/**
 * changesVisibility 单测（共享真源 src/shared/changesVisibility.ts，双端合并）：输入框上方变更行条的可见性规则 ——
 * 手动关闭后保持隐藏，清单内容真更新（增删文件/行数变化/tracked 翻转）后恢复显示；
 * 顺序抖动不算更新。
 */

import { describe, expect, it } from 'vitest';

import { changesSignature, resolveVisibleChanges, type ChangeEntryLike } from './changesVisibility';

interface Entry extends ChangeEntryLike {
  name: string;
  status: 'modified' | 'added' | 'deleted' | 'accepted';
  sessions: number;
}

function entry(path: string, adds = 1, dels = 0, tracked?: boolean): Entry {
  return { path, name: path.split('/').pop()!, adds, dels, status: 'modified', sessions: 1, ...(tracked === undefined ? {} : { tracked }) };
}

const a = entry('D:/demo/a.ts', 3, 1);
const b = entry('D:/demo/b.ts', 2, 0);
const nested = entry('D:/demo/cyberslots/c.ts', 0, 0, false);

describe('resolveVisibleChanges（双端合并）', () => {
  it('空清单 → 隐藏', () => {
    expect(resolveVisibleChanges([], undefined)).toBeNull();
  });

  it('非空清单正常显示（含 git 不可见条目）', () => {
    expect(resolveVisibleChanges([a], undefined)).toEqual([a]);
    expect(resolveVisibleChanges([a, nested], undefined)).toEqual([a, nested]);
  });

  it('手动关闭：签名一致保持隐藏，清单真更新后恢复显示', () => {
    const sig = changesSignature([a, b]);
    expect(resolveVisibleChanges([a, b], sig)).toBeNull();
    // 新增文件 → 恢复显示。
    expect(resolveVisibleChanges([a, b, nested], sig)).not.toBeNull();
    // 行数变化 → 恢复显示。
    expect(resolveVisibleChanges([entry('D:/demo/a.ts', 5, 1), b], sig)).not.toBeNull();
    // tracked 翻转（省略视为 true）→ 恢复显示。
    expect(resolveVisibleChanges([entry('D:/demo/a.ts', 3, 1, false), b], sig)).not.toBeNull();
  });

  it('顺序抖动不算更新：排序后签名一致，仍隐藏', () => {
    const sig = changesSignature([a, b]);
    expect(resolveVisibleChanges([b, a], sig)).toBeNull();
  });

  it('tracked 省略与显式 true 等价、与 false 不等价', () => {
    expect(changesSignature([entry('D:/demo/a.ts', 3, 1)])).toBe(changesSignature([entry('D:/demo/a.ts', 3, 1, true)]));
    expect(changesSignature([nested])).not.toBe(changesSignature([entry('D:/demo/cyberslots/c.ts', 0, 0)]));
  });
});


describe('changesSignature 边界（迁移补充）', () => {
  it('空清单 → 空签名', () => {
    expect(changesSignature([])).toBe('');
  });

  it('单条目逐字节签名 path:adds:dels:tracked', () => {
    expect(changesSignature([a])).toBe('D:/demo/a.ts:3:1:1');
    expect(changesSignature([nested])).toBe('D:/demo/cyberslots/c.ts:0:0:0');
  });

  it('tracked 缺省记 1、false 记 0（手机端 RemoteSessionChangeEntry 同形）', () => {
    expect(changesSignature([entry('p.ts', 0, 0)])).toBe('p.ts:0:0:1');
    expect(changesSignature([entry('p.ts', 0, 0, true)])).toBe('p.ts:0:0:1');
    expect(changesSignature([entry('p.ts', 0, 0, false)])).toBe('p.ts:0:0:0');
  });

  it('中文 / 空格 / 反斜杠路径原样进签名', () => {
    expect(changesSignature([entry('D:\\项目\\文件 名.ts', 2, 3)])).toBe('D:\\项目\\文件 名.ts:2:3:1');
  });

  it('负数与超大行数原样进签名（不取整、不夹紧）', () => {
    expect(changesSignature([entry('p.ts', -5, 1e12)])).toBe('p.ts:-5:1000000000000:1');
  });

  it('脏数据：path 含换行/冒号按现状拼接（钉死现状，不做转义）', () => {
    expect(changesSignature([entry('a:1\nb', 0, 0)])).toBe('a:1\nb:0:0:1');
  });

  it('脏数据：字段缺失 → undefined 字面量进签名（钉死现状）', () => {
    expect(changesSignature([{} as unknown as ChangeEntryLike])).toBe('undefined:undefined:undefined:1');
  });

  it('脏数据：null 条目 → 抛 TypeError（与迁移前一致）', () => {
    expect(() => changesSignature([null as unknown as ChangeEntryLike])).toThrow(TypeError);
  });

  it('超大清单（5000 条）签名确定性且不丢条目', () => {
    const list = Array.from({ length: 5000 }, (_, i) => entry(`f${i}.ts`, i, 5000 - i));
    const sig = changesSignature(list);
    expect(sig.split('\n')).toHaveLength(5000);
    expect(changesSignature([...list].reverse())).toBe(sig);
  });

  it('中英混合顺序抖动：排序后签名一致', () => {
    const zh = entry('D:/项目/甲.ts', 1, 0);
    const en = entry('D:/demo/b.ts', 2, 0);
    expect(changesSignature([zh, en])).toBe(changesSignature([en, zh]));
  });
});

describe('resolveVisibleChanges 边界（迁移补充）', () => {
  it('可见时返回同一数组引用（消费端 useMemo 依赖稳定）', () => {
    const list = [a, nested];
    expect(resolveVisibleChanges(list, undefined)).toBe(list);
  });

  it('dismissed 为空串 / null（脏数据）不误隐藏', () => {
    expect(resolveVisibleChanges([a], '')).toEqual([a]);
    expect(resolveVisibleChanges([a], null as unknown as string)).toEqual([a]);
  });

  it('单条目关闭键命中 → 隐藏', () => {
    expect(resolveVisibleChanges([a], changesSignature([a]))).toBeNull();
  });

  it('超大清单（5000 条）显示与隐藏双向不误伤', () => {
    const list = Array.from({ length: 5000 }, (_, i) => entry(`f${i}.ts`, i, 1));
    expect(resolveVisibleChanges(list, undefined)).toBe(list);
    expect(resolveVisibleChanges(list, changesSignature(list))).toBeNull();
  });
});
