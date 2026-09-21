/**
 * fileIconTable 单测 —— 文件类型表与查表规则（双端唯一真源）。
 *
 * 守护的是「两端同一文件显示同一图标/同色」这件事：表数据本身已由
 * `Record<FileIconName, LucideIcon>` 在两端壳里做全量编译期约束，这里钉住
 * 查表层级优先级（精确文件名 > 扩展名 > 未命中）与 extOf 的边界口径。
 */

import { describe, expect, it } from 'vitest';

import { extOf, iconSpecFor } from './fileIconTable';

describe('extOf — 扩展名口径', () => {
  it('取最后一个点之后的小写串', () => {
    expect(extOf('a.TS')).toBe('ts');
    expect(extOf('archive.tar.gz')).toBe('gz');
  });

  it('无点、或点在首位（点文件）时返回空串 —— 与两端旧实现一致', () => {
    expect(extOf('Makefile')).toBe('');
    expect(extOf('.bashrc')).toBe('');
    expect(extOf('')).toBe('');
  });
});

describe('iconSpecFor — 查表层级优先级', () => {
  it('精确文件名命中 name 层（压得过扩展名与品牌扩展名）', () => {
    expect(iconSpecFor('package.json')).toEqual({ spec: { icon: 'Package', color: 'err' }, level: 'name' });
    expect(iconSpecFor('tsconfig.json')).toEqual({ spec: { icon: 'FileCog', color: 'accent' }, level: 'name' });
  });

  it('文件名大小写不敏感', () => {
    expect(iconSpecFor('PACKAGE.JSON').level).toBe('name');
  });

  it('扩展名命中 ext 层', () => {
    expect(iconSpecFor('main.tsx')).toEqual({ spec: { icon: 'FileCode2', color: 'accent' }, level: 'ext' });
    expect(iconSpecFor('data.json')).toEqual({ spec: { icon: 'FileJson', color: 'accent' }, level: 'ext' });
  });

  it('未命中的扩展名 / 无扩展名 → none 层（调用方走各自兜底 FileText）', () => {
    expect(iconSpecFor('weird.zzz')).toEqual({ level: 'none' });
    expect(iconSpecFor('Makefile')).toEqual({ level: 'none' });
  });

  it('精确文件名优先于其扩展名条目（package.json 不落 json 的 FileJson）', () => {
    const byName = iconSpecFor('package.json');
    const byExt = iconSpecFor('other.json');
    expect(byName.level).toBe('name');
    expect(byName.spec?.icon).not.toBe(byExt.spec?.icon);
  });
});
