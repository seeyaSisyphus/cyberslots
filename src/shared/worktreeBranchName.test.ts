import { describe, expect, it } from 'vitest';

import {
  MAX_WORKTREE_BRANCH_NAME_LEN,
  sanitizeWorktreeBranchSlug,
  validateWorktreeBranchName,
  type WorktreeBranchNameErrorCode,
} from './worktreeBranchName';

describe('validateWorktreeBranchName', () => {
  it('空串与纯空白归一为空字符串（自动命名）', () => {
    expect(validateWorktreeBranchName('')).toEqual({ ok: true, normalized: '' });
    expect(validateWorktreeBranchName('   ')).toEqual({ ok: true, normalized: '' });
    expect(validateWorktreeBranchName('\t\n  ')).toEqual({ ok: true, normalized: '' });
  });

  it('合法分支名（含斜杠、中文、下划线、连字符、段内点号、首尾空白裁剪）', () => {
    expect(validateWorktreeBranchName('  feat/login-fix_v2  ')).toEqual({
      ok: true,
      normalized: 'feat/login-fix_v2',
    });
    expect(validateWorktreeBranchName('feat/修复-登录_v2')).toEqual({
      ok: true,
      normalized: 'feat/修复-登录_v2',
    });
    expect(validateWorktreeBranchName('release/v1.2.3')).toEqual({
      ok: true,
      normalized: 'release/v1.2.3',
    });
    expect(validateWorktreeBranchName('user@feat/a{b}')).toEqual({
      ok: true,
      normalized: 'user@feat/a{b}',
    });
  });

  it('长度边界：120 允许，121 报 too-long', () => {
    expect(MAX_WORKTREE_BRANCH_NAME_LEN).toBe(120);
    const exact = 'a'.repeat(120);
    expect(validateWorktreeBranchName(exact)).toEqual({ ok: true, normalized: exact });
    expect(validateWorktreeBranchName('a'.repeat(121))).toEqual({ ok: false, code: 'too-long' });
  });

  it('覆盖全部 WorktreeBranchNameErrorCode 违规形态', () => {
    const cases: Array<[string, WorktreeBranchNameErrorCode]> = [
      ['feat/a b', 'whitespace'],
      ['feat/a\u00a0b', 'whitespace'],
      ['feat/\x00a', 'control-char'],
      ['feat/\x1fb', 'control-char'],
      ['feat/\x7fc', 'control-char'],
      ['feat/a\tb', 'control-char'],
      ['@', 'bare-at'],
      ['feat~1', 'invalid-char'],
      ['feat^2', 'invalid-char'],
      ['feat:a', 'invalid-char'],
      ['feat?a', 'invalid-char'],
      ['feat*a', 'invalid-char'],
      ['feat[0]', 'invalid-char'],
      ['feat\\a', 'invalid-char'],
      ['feat@{1}', 'at-brace'],
      ['@{u}', 'at-brace'],
      ['feat..bar', 'double-dot'],
      ['..', 'double-dot'],
      ['feat//bar', 'double-slash'],
      ['/feat', 'leading-slash'],
      ['feat/', 'trailing-slash'],
      ['-feat', 'leading-dash'],
      ['--branch', 'leading-dash'],
      ['.feat', 'leading-dot'],
      ['feat.', 'trailing-dot'],
      ['feat/.hidden', 'slash-dot'],
      ['a/b/.c', 'slash-dot'],
      ['feat.lock', 'trailing-lock'],
      ['feat/sub.lock', 'trailing-lock'],
      ['feat.lock/sub', 'trailing-lock'],
    ];

    for (const [input, expectedCode] of cases) {
      expect(validateWorktreeBranchName(input), input).toEqual({ ok: false, code: expectedCode });
    }
  });
});

describe('sanitizeWorktreeBranchSlug', () => {
  it('生成单路径段安全 slug + 6 位小写十六进制哈希', () => {
    expect(sanitizeWorktreeBranchSlug('feat/login-fix', 'A1B2C3D4')).toBe('feat-login-fix-a1b2c3');
    expect(sanitizeWorktreeBranchSlug('feat/修复 登录', 'deadbeef')).toBe('feat-deadbe');
  });

  it('纯非 ASCII / 符号 / 空串回退到 branch', () => {
    expect(sanitizeWorktreeBranchSlug('中文分支名', '123456')).toBe('branch-123456');
    expect(sanitizeWorktreeBranchSlug('///...---', 'abcdef')).toBe('branch-abcdef');
    expect(sanitizeWorktreeBranchSlug('', 'abcdef')).toBe('branch-abcdef');
  });

  it('Windows 保留设备名（含带扩展名）回退到 branch', () => {
    const reserved = ['con', 'CON', 'prn', 'aux', 'nul', 'com1', 'COM9', 'lpt1', 'LPT9', 'con.txt', 'aux.tar.gz'];
    for (const name of reserved) {
      expect(sanitizeWorktreeBranchSlug(name, 'abc123'), name).toBe('branch-abc123');
    }
  });

  it('超长分支名截断至最多 40 字符并清理尾部点号与连字符', () => {
    const raw = `${'a'.repeat(39)}-bbbbbb`;
    const result = sanitizeWorktreeBranchSlug(raw, 'ff00aa');
    expect(result).toBe(`${'a'.repeat(39)}-ff00aa`);
    expect(result.length).toBeLessThanOrEqual(47);

    const longDots = `${'x'.repeat(39)}.yyyy`;
    expect(sanitizeWorktreeBranchSlug(longDots, '112233')).toBe(`${'x'.repeat(39)}-112233`);
  });

  it('非法/不足 6 位 hashHex6 清洗与兜底 000000', () => {
    expect(sanitizeWorktreeBranchSlug('feat/a', 'G!H@12#z34$5678')).toBe('feat-a-123456');
    expect(sanitizeWorktreeBranchSlug('feat/a', '')).toBe('feat-a-000000');
    expect(sanitizeWorktreeBranchSlug('feat/a', 'zzzz')).toBe('feat-a-000000');
  });

  it('单路径段安全不变式：结果绝不含 /、\\、..、控制字符或保留名', () => {
    const adversarial = [
      'a/b/c',
      'a\\b\\c',
      'foo..bar',
      '...',
      'con.foo',
      '../etc/passwd',
      'feat\x00\x1f\x7fname',
      '.hidden/.dot',
      '---.---',
    ];
    for (const input of adversarial) {
      const slug = sanitizeWorktreeBranchSlug(input, 'cafe99');
      expect(slug).not.toContain('/');
      expect(slug).not.toContain('\\');
      expect(slug).not.toContain('..');
      expect(/[\x00-\x1f\x7f]/.test(slug)).toBe(false);
      expect(/^[A-Za-z0-9][A-Za-z0-9._-]*-[a-f0-9]{1,6}$/.test(slug)).toBe(true);
    }
  });
});
