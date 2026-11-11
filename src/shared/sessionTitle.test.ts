import { describe, expect, it } from 'vitest';

import {
  PENDING_SESSION_TITLE_TTL_MS,
  mergeSessionListTitles,
  mergeSessionTitle,
  mergeSessionTitleWithPending,
  upsertSessionSummary,
  type PendingSessionTitle,
} from './sessionTitle';

describe('会话标题版本合并', () => {
  it('旧推送不改标题，但其余状态照常更新', () => {
    const merged = mergeSessionTitle(
      { title: '新标题', titleUpdatedAt: 20, status: 'idle' },
      { title: '旧标题', titleUpdatedAt: 10, status: 'running' },
    );
    expect(merged).toEqual({ title: '新标题', titleUpdatedAt: 20, status: 'running' });
  });

  it('更新版本与旧客户端的无版本标题都按兼容规则处理', () => {
    expect(mergeSessionTitle({ title: '甲', titleUpdatedAt: 10 }, { title: '乙', titleUpdatedAt: 11 }).title).toBe('乙');
    expect(mergeSessionTitle({ title: '甲', titleUpdatedAt: 10 }, { title: '旧快照' }).title).toBe('甲');
    expect(mergeSessionTitle({ title: '旧数据' }, { title: '旧协议改名' }).title).toBe('旧协议改名');
    expect(mergeSessionTitle(undefined, { title: '首次' }).title).toBe('首次');
  });

  it('整表刷新逐会话合并，不误伤其他会话', () => {
    const merged = mergeSessionListTitles(
      [{ id: 'a', title: 'A 新', titleUpdatedAt: 20 }, { id: 'b', title: 'B 旧', titleUpdatedAt: 10 }],
      [{ id: 'a', title: 'A 旧', titleUpdatedAt: 10 }, { id: 'b', title: 'B 新', titleUpdatedAt: 11 }],
    );
    expect(merged.map((item) => item.title)).toEqual(['A 新', 'B 新']);
  });
});

describe('旧桌面 pending 改名账', () => {
  const pending: PendingSessionTitle = { title: '新标题', at: 1_000 };

  it('无版本旧列表不覆盖 pending 标题，也不伪造版本号', () => {
    const { value, settled } = mergeSessionTitleWithPending(
      { title: '新标题', titleUpdatedAt: 10, status: 'running' },
      { title: '旧标题', status: 'idle' },
      pending,
      1_001,
    );
    expect(value).toMatchObject({ title: '新标题', titleUpdatedAt: 10, status: 'idle' });
    expect(settled).toBe(false);
  });

  it('本地原本无版本时保持无版本（不凭空补版本）', () => {
    const { value } = mergeSessionTitleWithPending<{ title: string; titleUpdatedAt?: number }>(undefined, { title: '旧标题' }, pending, 1_001);
    expect(value.title).toBe('新标题');
    expect(value.titleUpdatedAt).toBeUndefined();
  });

  it('同标题回声 / 带版本回执结算 pending；超时放行', () => {
    expect(mergeSessionTitleWithPending(undefined, { title: '新标题' }, pending, 1_001).settled).toBe(true);
    expect(
      mergeSessionTitleWithPending(undefined, { title: '新标题', titleUpdatedAt: 20 }, pending, 1_001),
    ).toMatchObject({ settled: true, value: { title: '新标题', titleUpdatedAt: 20 } });
    expect(
      mergeSessionTitleWithPending(
        undefined,
        { title: '旧标题' },
        pending,
        pending.at + PENDING_SESSION_TITLE_TTL_MS,
      ),
    ).toMatchObject({ settled: true, value: { title: '旧标题' } });
  });

  it('整表合并：旧标题回声保留 pending，同标题回声后从账本删除', () => {
    const ledger = new Map<string, PendingSessionTitle>([['a', pending]]);
    const kept = mergeSessionListTitles(
      [{ id: 'a', title: '新标题' }],
      [{ id: 'a', title: '旧标题' }],
      ledger,
      1_001,
    );
    expect(kept[0]?.title).toBe('新标题');
    expect(ledger.has('a')).toBe(true);

    const settled = mergeSessionListTitles(kept, [{ id: 'a', title: '新标题' }], ledger, 1_002);
    expect(settled[0]?.title).toBe('新标题');
    expect(ledger.has('a')).toBe(false);
  });

  it('单条 upsert（rename 回执路径）同样走 pending 账', () => {
    const ledger = new Map<string, PendingSessionTitle>([['a', pending]]);
    const items = upsertSessionSummary(
      [{ id: 'a', title: '新标题' }],
      { id: 'a', title: '旧标题' },
      ledger,
      1_001,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('新标题');
  });
});

describe('无 pending 的合并边界', () => {
  it('pending 缺席：沿用基础合并且不结算', () => {
    expect(mergeSessionTitleWithPending(undefined, { title: 'a' }, undefined)).toEqual({
      value: { title: 'a' },
      settled: false,
    });
  });

  it('upsert 传入无 id 的条目：原列表副本返回', () => {
    const current = [{ id: 'a', title: 't' }];
    expect(upsertSessionSummary(current, undefined)).toEqual(current);
    expect(upsertSessionSummary(current, undefined)).not.toBe(current);
  });
});
