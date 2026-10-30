/**
 * opencodeProtocol 待办解析单测（§2.4 / §2.5 / §2.2.5）。
 *
 * 这些纯函数是 `plan.update` 的唯一入口：空表必须清空、畸形帧必须不清空、
 * 四态必须归一、版本软门不能把 2.0.x 当成本可启用 —— 每一条都对应适配器侧
 * 的一条审计出口（`todo:not-array` / `todo:all-invalid` / `todo:partial-invalid` /
 * `todo:unknown-status`）。
 */
import { describe, expect, it } from 'vitest';

import type { PlanEntry } from '@shared/types';

import { OC_V2_ROUTES, TODO_TOOL, isOpencodeTodoCapableVersion, planStatus, todoSnapshot } from './opencodeProtocol';

describe('TODO_TOOL / OC_V2_ROUTES.config', () => {
  it('待办工具名与 /api/config 路由是常量真源', () => {
    expect(TODO_TOOL).toBe('todowrite');
    expect(OC_V2_ROUTES.config).toBe('/api/config');
  });
});

describe('planStatus：上游四态 → 本端三态', () => {
  it.each<[unknown, PlanEntry['status']]>([
    ['pending', 'pending'],
    ['in_progress', 'in_progress'],
    ['completed', 'completed'],
    // cancelled 落 completed：落 pending 会让「全取消」永远满足不了自隐（契约 198）。
    ['cancelled', 'completed'],
    // 未知/缺失 → pending（与上游客户端一致；适配器侧额外审计词表漂移）。
    ['done', 'pending'],
    ['', 'pending'],
    [undefined, 'pending'],
    [null, 'pending'],
    [1, 'pending'],
  ])('%s → %s', (input, expected) => {
    expect(planStatus(input)).toBe(expected);
  });
});

describe('todoSnapshot：合法快照', () => {
  it('空数组是「清空」，不是丢弃', () => {
    expect(todoSnapshot([])).toEqual({ ok: true, entries: [], dropped: 0, unknownStatus: 0 });
  });

  it('四态逐条归一，且只保留 content/status（不读 priority）', () => {
    const snap = todoSnapshot([
      { content: 'a', status: 'pending', priority: 'high' },
      { content: 'b', status: 'in_progress' },
      { content: 'c', status: 'completed' },
      { content: 'd', status: 'cancelled' },
    ]);
    expect(snap).toEqual({
      ok: true,
      entries: [
        { content: 'a', status: 'pending' },
        { content: 'b', status: 'in_progress' },
        { content: 'c', status: 'completed' },
        { content: 'd', status: 'completed' },
      ],
      dropped: 0,
      unknownStatus: 0,
    });
  });

  it('空白 content 原文保留（不 trim 存储值）', () => {
    const snap = todoSnapshot([
      { content: '  ', status: 'pending' },
      { content: '  缩进正文  ', status: 'in_progress' },
    ]);
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.entries).toEqual([
      { content: '  ', status: 'pending' },
      { content: '  缩进正文  ', status: 'in_progress' },
    ]);
    expect(snap.dropped).toBe(0);
  });

  it('未知 status → pending 并计数（仍发射）', () => {
    const snap = todoSnapshot([
      { content: 'a', status: 'done' },
      { content: 'b' },
      { content: 'c', status: 'cancelled' },
    ]);
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.entries.map((e) => e.status)).toEqual(['pending', 'pending', 'completed']);
    expect(snap.unknownStatus).toBe(2);
    expect(snap.dropped).toBe(0);
  });
});

describe('todoSnapshot：畸形帧不清空', () => {
  it.each<[unknown, string]>([
    [undefined, 'not-array'],
    [null, 'not-array'],
    ['x', 'not-array'],
    [42, 'not-array'],
    [{ content: 'a' }, 'not-array'],
    [[null, 1, {}, { content: '' }, { content: 5 }], 'all-invalid'],
  ])('非数组/全非法 → fail（%s）', (raw, reason) => {
    const snap = todoSnapshot(raw);
    expect(snap).toEqual({ ok: false, reason });
  });

  it('混合数组：发射过滤后的有效条目并计 dropped', () => {
    const snap = todoSnapshot([
      { content: 'a' },
      null,
      { content: '' },
      { content: 'b', status: 'completed' },
      { status: 'pending' },
    ]);
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.entries).toEqual([
      { content: 'a', status: 'pending' },
      { content: 'b', status: 'completed' },
    ]);
    expect(snap.dropped).toBe(3);
    // `{content:'a'}` 没有 status：按规范「未知 status」计数（归一 pending 并审计）。
    expect(snap.unknownStatus).toBe(1);
  });

  it('全部条目空串 → all-invalid（不能用垃圾帧清掉真清单）', () => {
    expect(todoSnapshot([{ content: '' }, { content: '' }])).toEqual({ ok: false, reason: 'all-invalid' });
  });
});

describe('isOpencodeTodoCapableVersion：2.1.0+ 才尝试', () => {
  it.each<[string | undefined, boolean]>([
    ['2.2.2', true],
    ['2.1.0', true],
    ['v2.1.0', true],
    ['2.1.4', true],
    ['3.0.0', true],
    ['2.0.20', false],
    ['v2.0.0', false],
    ['2.0', false],
    // v1 更早：根本没有 todowrite，不能误开。
    ['1.9.0', false],
    // 未知/不可解析 → 尝试（失败路径安全：无工具、无报错）。
    [undefined, true],
    ['', true],
    ['unknown', true],
    ['dev-build', true],
    ['2', true],
  ])('%s → %s', (version, expected) => {
    expect(isOpencodeTodoCapableVersion(version)).toBe(expected);
  });
});
