/**
 * guard 闸口单测：realpathResolved（存在直解 / 不存在走祖先拼回）与
 * assertFsEditAllowed 三分支（deny 拒绝 / approve 强制审批 / 未命中放行）。
 * 纯函数直测，不经 IPC；tmp 目录造真实文件验证 realpath 行为。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FsGuardRule } from '@shared/types';
import { assertFsEditAllowed, realpathResolved } from './guard';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-guard-'));
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'a.txt'), 'x');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const rule = (pattern: string, effect: FsGuardRule['effect']): FsGuardRule => ({ id: pattern, pattern, ops: ['edit'], effect });

describe('realpathResolved', () => {
  it('存在的文件/目录直接返回 realpath', () => {
    expect(realpathResolved(join(dir, 'sub', 'a.txt'))).toBe(realpathSync.native(join(dir, 'sub', 'a.txt')));
    expect(realpathResolved(dir)).toBe(realpathSync.native(dir));
  });

  it('不存在的文件：realpath 最近已存在祖先后拼回', () => {
    expect(realpathResolved(join(dir, 'sub', 'new.txt'))).toBe(join(realpathSync.native(join(dir, 'sub')), 'new.txt'));
  });

  it('多级不存在：拼回全部缺失段', () => {
    expect(realpathResolved(join(dir, 'ghost', 'deep', 'f.txt'))).toBe(join(realpathSync.native(dir), 'ghost', 'deep', 'f.txt'));
  });
});

describe('assertFsEditAllowed', () => {
  // dir 由 beforeAll 赋值，describe 体在收集期执行 —— 必须惰性取。
  const target = (): string => realpathSync(join(dir, 'sub', 'a.txt'));
  const base = (): string => realpathSync(dir);

  it('deny 命中 → 抛错且消息含命中规则 pattern', () => {
    const rules = [rule(join(base(), 'sub'), 'deny')];
    expect(() => assertFsEditAllowed(rules, target())).toThrowError(/sub/);
    expect(() => assertFsEditAllowed(rules, target())).toThrowError(/拒绝编辑|denied/i);
  });

  it('approve 命中 → 抛错，明确面板直编不被允许、须走会话审批通道', () => {
    const rules = [rule(join(base(), '**'), 'approve')];
    expect(() => assertFsEditAllowed(rules, target())).toThrowError(/需人工审批|manual approval/i);
    expect(() => assertFsEditAllowed(rules, target())).toThrowError(/审批通道|approval channel/i);
  });

  it('未命中 / 空规则表 → 放行', () => {
    expect(() => assertFsEditAllowed([], target())).not.toThrow();
    expect(() => assertFsEditAllowed([rule('Z:/nowhere', 'deny')], target())).not.toThrow();
  });

  it('ops 过滤：仅 delete 的规则不拦截 edit', () => {
    const r: FsGuardRule = { id: 'd', pattern: join(base(), 'sub'), ops: ['delete'], effect: 'deny' };
    expect(() => assertFsEditAllowed([r], target())).not.toThrow();
  });
});
