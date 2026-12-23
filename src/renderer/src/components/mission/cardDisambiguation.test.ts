import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { buildDuplicateCardDisambiguations, formatCardStartTime } from './cardDisambiguation';

const base = (id: string, overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'claude',
  title: 'API输入校验',
  cwd: '',
  chatMode: 'chat',
  modelId: 'claude-sonnet-4-5',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  createdAt: new Date(2026, 11, 23, 14, 5, 10).getTime(),
  updatedAt: new Date(2026, 11, 23, 14, 5, 20).getTime(),
  pinned: false,
  ...overrides,
});

const FIXED_NOW = new Date(2026, 11, 23, 16, 0, 0).getTime();

describe('cardDisambiguation', () => {
  it('唯一标题或不足两张卡时返回共享空 Map', () => {
    const a = base('a', { title: '任务A' });
    const b = base('b', { title: '任务B' });
    const empty1 = buildDuplicateCardDisambiguations([a]);
    const empty2 = buildDuplicateCardDisambiguations([a, b]);
    expect(empty1.size).toBe(0);
    expect(empty2).toBe(empty1);
  });

  it('防御异常 modelId（undefined / 非字符串）与非法 createdAt（0 / 负数 / Infinity / NaN）', () => {
    const a = base('a', {
      modelId: undefined as unknown as string,
      createdAt: Number.POSITIVE_INFINITY,
    });
    const b = base('b', {
      modelId: 123 as unknown as string,
      createdAt: Number.NaN,
    });
    const c = base('c', {
      modelId: '   ',
      createdAt: 0,
    });
    const map = buildDuplicateCardDisambiguations([a, b, c], { now: FIXED_NOW });
    expect(map.get('a')).toEqual({ engineLabel: 'Claude Code' });
    expect(map.get('b')).toEqual({ engineLabel: 'Claude Code' });
    expect(map.get('c')).toEqual({ engineLabel: 'Claude Code' });
  });

  it('branchRole 严格限定在同名组内：父不在同组时不标 switched/fork', () => {
    const orphanA = base('orphan-a', { parentId: 'missing-parent', chained: true });
    const orphanB = base('orphan-b', { parentId: 'other-title-parent', chained: false });
    const map = buildDuplicateCardDisambiguations([orphanA, orphanB], { now: FIXED_NOW });
    expect(map.get('orphan-a')?.branchRole).toBeUndefined();
    expect(map.get('orphan-b')?.branchRole).toBeUndefined();
  });

  it('覆盖 parent/switched、普通 fork 与三级链（parent -> mid -> leaf）', () => {
    const parent = base('p', { createdAt: new Date(2026, 11, 23, 14, 1, 0).getTime() });
    const mid = base('m', {
      parentId: 'p',
      chained: true,
      engine: 'codex',
      modelId: 'gpt-5',
      createdAt: new Date(2026, 11, 23, 14, 2, 0).getTime(),
    });
    const leaf = base('l', {
      parentId: 'm',
      chained: true,
      engine: 'kimi',
      modelId: 'kimi-k2',
      createdAt: new Date(2026, 11, 23, 14, 3, 0).getTime(),
    });
    const regularFork = base('f', {
      parentId: 'p',
      chained: false,
      engine: 'pi',
      modelId: 'pi-1',
      createdAt: new Date(2026, 11, 23, 14, 4, 0).getTime(),
    });
    const map = buildDuplicateCardDisambiguations([parent, mid, leaf, regularFork], { now: FIXED_NOW });
    expect(map.get('p')?.branchRole).toBe('parent');
    expect(map.get('m')?.branchRole).toBe('switched');
    expect(map.get('l')?.branchRole).toBe('switched');
    expect(map.get('f')?.branchRole).toBe('fork');
  });

  it('空/空白标题按 fallbackTitle 归一，与字面兜底标题视为同名', () => {
    const empty = base('e', { title: '' });
    const spaces = base('s', { title: '   ' });
    const literal = base('lit', { title: '会话' });
    const map = buildDuplicateCardDisambiguations([empty, spaces, literal], {
      fallbackTitle: '会话',
      now: FIXED_NOW,
    });
    expect(map.size).toBe(3);
  });

  it('同引擎、同模型且同分钟内启动时自动启用 showSeconds 以便区分', () => {
    const a = base('a', { createdAt: new Date(2026, 11, 23, 14, 5, 10).getTime() });
    const b = base('b', { createdAt: new Date(2026, 11, 23, 14, 5, 42).getTime() });
    const c = base('c', { createdAt: new Date(2026, 11, 23, 14, 6, 0).getTime() });
    const map = buildDuplicateCardDisambiguations([a, b, c], { now: FIXED_NOW });
    expect(map.get('a')?.showSeconds).toBe(true);
    expect(map.get('b')?.showSeconds).toBe(true);
    expect(map.get('c')?.showSeconds).toBeUndefined();
  });

  it('传入 prev 且字段未变化时复用原 Map 与条目引用以保护 React.memo', () => {
    const a = base('a', { createdAt: new Date(2026, 11, 23, 14, 1, 0).getTime() });
    const b = base('b', {
      parentId: 'a',
      chained: true,
      engine: 'codex',
      modelId: 'gpt-5',
      createdAt: new Date(2026, 11, 23, 14, 2, 0).getTime(),
    });
    const unique = base('u', { title: '无关任务', updatedAt: 100 });
    const first = buildDuplicateCardDisambiguations([a, b, unique], { now: FIXED_NOW });
    const second = buildDuplicateCardDisambiguations(
      [a, b, { ...unique, updatedAt: 200 }],
      { prev: first, now: FIXED_NOW },
    );
    expect(second).toBe(first);

    const bRenamedEngine = { ...b, engine: 'kimi' as const };
    const third = buildDuplicateCardDisambiguations([a, bRenamedEngine, unique], {
      prev: first,
      now: FIXED_NOW,
    });
    expect(third).not.toBe(first);
    expect(third.get('a')).toBe(first.get('a'));
    expect(third.get('b')).not.toBe(first.get('b'));
  });

  it('formatCardStartTime 区分当天、跨天、秒级与非法时间戳', () => {
    expect(formatCardStartTime(new Date(2026, 11, 23, 9, 5, 7).getTime(), FIXED_NOW)).toBe('09:05');
    expect(formatCardStartTime(new Date(2026, 11, 23, 9, 5, 7).getTime(), FIXED_NOW, true)).toBe('09:05:07');
    expect(formatCardStartTime(new Date(2026, 11, 22, 23, 45, 9).getTime(), FIXED_NOW)).toBe('12-22 23:45');
    expect(formatCardStartTime(new Date(2026, 11, 22, 23, 45, 9).getTime(), FIXED_NOW, true)).toBe('12-22 23:45:09');
    expect(formatCardStartTime(0, FIXED_NOW)).toBe('');
    expect(formatCardStartTime(Number.POSITIVE_INFINITY, FIXED_NOW)).toBe('');
  });
});
