/**
 * changesVisibility 单测（与桌面端同构）：手动关闭后保持隐藏，清单内容真更新
 * （增删文件/行数变化/tracked 翻转）后恢复显示；顺序抖动不算更新。
 */

import { describe, expect, it } from 'vitest';
import type { RemoteSessionChangeEntry } from '../rpc/protocol';
import { changesSignature, resolveVisibleChanges } from './changesVisibility';

function entry(path: string, adds = 1, dels = 0, tracked?: boolean): RemoteSessionChangeEntry {
  return { path, name: path.split('/').pop()!, adds, dels, status: 'modified', sessions: 1, ...(tracked === undefined ? {} : { tracked }) };
}

const a = entry('D:/demo/a.ts', 3, 1);
const b = entry('D:/demo/b.ts', 2, 0);
const nested = entry('D:/demo/cyberslots/c.ts', 0, 0, false);

describe('mobile resolveVisibleChanges', () => {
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
