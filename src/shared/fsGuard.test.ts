/**
 * fsGuard 纯函数单测：路径规范化（反斜杠/盘符/尾斜杠）、规则匹配
 * （裸前缀/子路径/双星跨段/单段星/大小写）、op 过滤与首命中、settings 脏数据消毒。
 */
import { describe, expect, it } from 'vitest';

import { matchFsGuard, normalizeFsPath, ruleMatches, sanitizeFsGuardRules } from './fsGuard';
import type { FsGuardRule } from './types';

function rule(pattern: string, ops: FsGuardRule['ops'] = ['edit'], effect: FsGuardRule['effect'] = 'deny'): FsGuardRule {
  return { id: `r-${pattern}`, pattern, ops, effect };
}

describe('normalizeFsPath', () => {
  it('反斜杠转正斜杠', () => {
    expect(normalizeFsPath('D:\\work\\secret\\a.txt')).toBe('D:/work/secret/a.txt');
  });

  it('盘符统一大写', () => {
    expect(normalizeFsPath('d:/work')).toBe('D:/work');
    expect(normalizeFsPath('c:\\')).toBe('C:/');
  });

  it('去末尾斜杠但保留盘符根', () => {
    expect(normalizeFsPath('D:/work/')).toBe('D:/work');
    expect(normalizeFsPath('D:/work///')).toBe('D:/work');
    expect(normalizeFsPath('C:/')).toBe('C:/');
  });

  it('折叠重复斜杠、去首尾空白', () => {
    expect(normalizeFsPath('  D://work//secret  ')).toBe('D:/work/secret');
  });
});

describe('ruleMatches', () => {
  it('裸前缀：命中自身与其下所有路径', () => {
    const r = rule('D:/work/secret');
    expect(ruleMatches(r, 'D:/work/secret')).toBe(true);
    expect(ruleMatches(r, 'D:/work/secret/sub/a.txt')).toBe(true);
  });

  it('裸前缀：不命中同名字头兄弟与非前缀路径', () => {
    const r = rule('D:/work/secret');
    expect(ruleMatches(r, 'D:/work/secret2')).toBe(false);
    expect(ruleMatches(r, 'D:/work/other')).toBe(false);
  });

  it('末尾 /** 与裸前缀等价（含目录自身）', () => {
    const r = rule('D:/work/**');
    expect(ruleMatches(r, 'D:/work')).toBe(true);
    expect(ruleMatches(r, 'D:/work/a/b.txt')).toBe(true);
    expect(ruleMatches(r, 'D:/workshop')).toBe(false);
  });

  it('** 跨段、* 只匹配单段', () => {
    const star = rule('D:/work/*.ts');
    expect(ruleMatches(star, 'D:/work/a.ts')).toBe(true);
    expect(ruleMatches(star, 'D:/work/sub/a.ts')).toBe(false);

    const dstar = rule('D:/work/**/*.ts');
    expect(ruleMatches(dstar, 'D:/work/sub/deep/a.ts')).toBe(true);
  });

  it('大小写不敏感（pattern 与 target 两侧）', () => {
    const r = rule('d:/Work/SECRET');
    expect(ruleMatches(r, 'D:/work/secret/x.txt')).toBe(true);
    expect(ruleMatches(r, 'd:/work/secret')).toBe(true);
  });

  it('空 pattern 不命中', () => {
    expect(ruleMatches(rule('   '), 'D:/work')).toBe(false);
  });
});

describe('matchFsGuard', () => {
  it('按 op 过滤：delete 规则不影响 edit', () => {
    const rules = [rule('D:/work/secret', ['delete'])];
    expect(matchFsGuard(rules, 'edit', 'D:/work/secret/a.txt')).toBeUndefined();
    expect(matchFsGuard(rules, 'delete', 'D:/work/secret/a.txt')).toBe(rules[0]);
  });

  it('规则顺序首命中：先 deny 后 approve 返回 deny', () => {
    const deny = rule('D:/work', ['edit'], 'deny');
    const approve = rule('D:/work/secret/**', ['edit'], 'approve');
    expect(matchFsGuard([deny, approve], 'edit', 'D:/work/secret/a.txt')).toBe(deny);
    expect(matchFsGuard([approve, deny], 'edit', 'D:/work/secret/a.txt')).toBe(approve);
  });

  it('无命中返回 undefined', () => {
    expect(matchFsGuard([rule('D:/elsewhere')], 'edit', 'D:/work/a.txt')).toBeUndefined();
    expect(matchFsGuard([], 'edit', 'D:/work/a.txt')).toBeUndefined();
  });
});

describe('sanitizeFsGuardRules', () => {
  it('非数组输入归空表', () => {
    expect(sanitizeFsGuardRules(undefined)).toEqual([]);
    expect(sanitizeFsGuardRules('D:/work')).toEqual([]);
    expect(sanitizeFsGuardRules(null)).toEqual([]);
  });

  it('剔除脏行：缺 pattern / 空白 pattern / 无有效 ops / 非对象', () => {
    const dirty = [
      null,
      42,
      {},
      { pattern: '   ', ops: ['edit'] },
      { pattern: 'D:/a' }, // 缺 ops
      { pattern: 'D:/b', ops: [] },
      { pattern: 'D:/c', ops: ['read', 'write'] }, // 全是无效 op
      { pattern: 'D:/ok', ops: ['edit', 'bogus'], effect: 'deny' },
    ];
    expect(sanitizeFsGuardRules(dirty)).toEqual([{ id: 'rule-1', pattern: 'D:/ok', ops: ['edit'], effect: 'deny' }]);
  });

  it('effect 默认 approve，显式 deny 保留；缺 id 自动编号', () => {
    const out = sanitizeFsGuardRules([
      { pattern: 'D:/a', ops: ['edit'] },
      { id: 'mine', pattern: 'D:/b', ops: ['edit', 'delete'], effect: 'deny' },
    ]);
    expect(out[0]).toEqual({ id: 'rule-1', pattern: 'D:/a', ops: ['edit'], effect: 'approve' });
    expect(out[1]).toEqual({ id: 'mine', pattern: 'D:/b', ops: ['edit', 'delete'], effect: 'deny' });
  });

  it('pattern 去空白、保留用户显式空表', () => {
    expect(sanitizeFsGuardRules([{ pattern: '  D:/a  ', ops: ['edit'] }])[0]!.pattern).toBe('D:/a');
    expect(sanitizeFsGuardRules([])).toEqual([]);
  });
});
