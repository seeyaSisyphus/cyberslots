import { describe, expect, it } from 'vitest';

import * as toolView from './kapToolView';
import { displaySummary, mapTodoEntries, stringifyOutput } from './kapToolView';

describe('kapToolView stringifyOutput（legacy 4000 口径）', () => {
  it('null/undefined 无输出；空串与 4000 整边界不截断', () => {
    expect(stringifyOutput(null)).toBeUndefined();
    expect(stringifyOutput(undefined)).toBeUndefined();
    expect(stringifyOutput('')).toBe('');
    expect(stringifyOutput('x'.repeat(4000))).toBe('x'.repeat(4000));
    expect(stringifyOutput(0)).toBe('0');
  });

  it('字符串超 4000 → 前 4000 + 省略号（legacy 路径绝不全文下发）', () => {
    const out = stringifyOutput('x'.repeat(4001))!;
    expect(out).toHaveLength(4001);
    expect(out.slice(0, 4000)).toBe('x'.repeat(4000));
    expect(out.endsWith('…')).toBe(true);
  });

  it('对象先 JSON 化再按 4000 截断；小对象保持 JSON 原文', () => {
    expect(stringifyOutput({ a: 1 })).toBe('{"a":1}');
    const out = stringifyOutput({ body: 'y'.repeat(5000) })!;
    expect(out).toHaveLength(4001);
    expect(out.endsWith('…')).toBe(true);
    expect(out.startsWith('{"body":"yyyy')).toBe(true);
  });

  it('不可 JSON 序列化时回落 String（不抛错）', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(stringifyOutput(circular)).toBe('[object Object]');
  });
});

describe('kapToolView mapTodoEntries', () => {
  it('非数组/空数组 → undefined（调用方据此清面板）', () => {
    expect(mapTodoEntries(undefined)).toBeUndefined();
    expect(mapTodoEntries(null)).toBeUndefined();
    expect(mapTodoEntries({})).toBeUndefined();
    expect(mapTodoEntries('todo')).toBeUndefined();
    expect(mapTodoEntries([])).toBeUndefined();
  });

  it('done→completed、in_progress→in_progress、其余/缺省→pending；正文取 title', () => {
    expect(
      mapTodoEntries([
        { title: 'a', status: 'done' },
        { title: 'b', status: 'in_progress' },
        { title: 'c', status: 'weird' },
        { title: 'd' },
        { status: 'done' },
      ]),
    ).toEqual([
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'in_progress' },
      { content: 'c', status: 'pending' },
      { content: 'd', status: 'pending' },
      { content: '', status: 'completed' },
    ]);
  });
});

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
