import { describe, expect, it } from 'vitest';

import * as toolView from './kapToolView';
import { displaySummary, mapTodoEntries } from './kapToolView';

describe('kapToolView displaySummary（审批卡单行摘要）', () => {
  it('null/字符串/原始值/无 kind 对象/数组各出口', () => {
    expect(displaySummary(null)).toBe('');
    expect(displaySummary(undefined)).toBe('');
    expect(displaySummary('raw text')).toBe('raw text');
    expect(displaySummary(42)).toBe('42');
    expect(displaySummary({})).toBe('');
    expect(displaySummary({ kind: 'unknown_kind' })).toBe('unknown_kind');
    expect(displaySummary([1, 2])).toBe('');
    // 数组即使挂了 display 字段也不得被当记录读（asRecord 的数组拒绝语义）。
    const arrayWithKind = Object.assign(['x'], { kind: 'command', command: 'rm -rf' });
    expect(displaySummary(arrayWithKind)).toBe('');
    expect(displaySummary(new Date())).toBe('');
  });

  it('command/file_io/diff/search/url_fetch 沿用原始展示字段', () => {
    expect(displaySummary({ kind: 'command', command: 'git status' })).toBe('git status');
    expect(displaySummary({ kind: 'file_io', operation: 'read', path: '/tmp/a.ts' })).toBe('read /tmp/a.ts');
    expect(displaySummary({ kind: 'file_io', operation: 'read' })).toBe('read');
    expect(displaySummary({ kind: 'file_io' })).toBe('');
    expect(displaySummary({ kind: 'diff', path: '/tmp/b.ts' })).toBe('edit /tmp/b.ts');
    expect(displaySummary({ kind: 'search', query: 'needle' })).toBe('search needle');
    expect(displaySummary({ kind: 'url_fetch', url: 'https://example.com' })).toBe('https://example.com');
  });

  it('agent_call/skill_call/plan_review/goal_start 走本地化文案', () => {
    expect(displaySummary({ kind: 'agent_call', agent_name: 'explore' })).toBe('子代理 explore');
    expect(displaySummary({ kind: 'skill_call', skill_name: 'commit' })).toBe('skill commit');
    expect(displaySummary({ kind: 'plan_review' })).toBe('退出计划评审');
    expect(displaySummary({ kind: 'goal_start', objective: '修复 bug【附件 1（/tmp/a.png）】' })).toBe(
      '启动 Goal：修复 bug',
    );
  });

  it('displayView 不在本叶子（任务书捕获证据留在 adapter）', () => {
    expect('displayView' in toolView).toBe(false);
  });
});

describe('kapToolView mapTodoEntries（计划面板）', () => {
  it('done → completed、in_progress 保留、未知状态回落 pending', () => {
    expect(
      mapTodoEntries([
        { title: '第一步', status: 'done' },
        { title: '第二步', status: 'in_progress' },
        { title: '第三步', status: 'whatever' },
      ]),
    ).toEqual([
      { content: '第一步', status: 'completed' },
      { content: '第二步', status: 'in_progress' },
      { content: '第三步', status: 'pending' },
    ]);
  });

  it('非数组/空数组 → undefined', () => {
    expect(mapTodoEntries(undefined)).toBeUndefined();
    expect(mapTodoEntries({ title: 'x' })).toBeUndefined();
    expect(mapTodoEntries([])).toBeUndefined();
  });
});
