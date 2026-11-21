/**
 * 跨端同步因果原语单测（`src/shared/remoteSync.ts`）。
 *
 * 这些纯函数是手机端拉取/推送对账的地基：`(producerEpoch, revision)` 游标要能
 * 拒绝迟到的旧快照、隔离已退役 epoch、按 key 剪枝，并让集合/记录对账在
 * push-before-pull、push-during-pull、pull-pull、push-push 四种交错下都不复活
 * 已被更新的实体。用例直接钉住每条出口判据与状态迁移，不做实现复刻。
 */
import { describe, expect, it } from 'vitest';

import {
  createEmptySyncCursorState,
  evaluateRemoteSync,
  isRemoteSyncNewer,
  isValidRemoteSyncMeta,
  reconcileVersionedCollection,
  reconcileVersionedRecord,
  switchSyncEpoch,
  type RemoteSyncCursorState,
  type RemoteSyncEnvelopeMeta,
  type RemoteSyncLane,
} from './remoteSync';

function cursor(over: Partial<RemoteSyncCursorState> = {}): RemoteSyncCursorState {
  return {
    producerEpoch: 'e1',
    retiredEpochs: [],
    maxRevision: 0,
    authoritativeRevision: 0,
    byKeyRevision: {},
    ...over,
  };
}

function meta(over: Partial<RemoteSyncEnvelopeMeta> = {}): RemoteSyncEnvelopeMeta {
  return { lane: 'sessions', producerEpoch: 'e1', revision: 1, key: 's1', ...over };
}

interface Item {
  id: string;
  v: string;
}

const idOf = (item: Item): string => item.id;

describe('isValidRemoteSyncMeta', () => {
  it('接受合法 sync 元数据，拒绝缺字段/类型错误/负 revision', () => {
    expect(isValidRemoteSyncMeta(meta())).toBe(true);
    expect(isValidRemoteSyncMeta(meta({ revision: 0 }))).toBe(true);
    expect(isValidRemoteSyncMeta(meta({ key: '*', authoritative: true }))).toBe(true);

    expect(isValidRemoteSyncMeta(undefined)).toBe(false);
    expect(isValidRemoteSyncMeta(null)).toBe(false);
    expect(isValidRemoteSyncMeta([])).toBe(false);
    expect(isValidRemoteSyncMeta(meta({ lane: '' as unknown as RemoteSyncLane }))).toBe(false);
    expect(isValidRemoteSyncMeta(meta({ producerEpoch: '' }))).toBe(false);
    expect(isValidRemoteSyncMeta(meta({ key: '' }))).toBe(false);
    expect(isValidRemoteSyncMeta(meta({ revision: -1 }))).toBe(false);
    expect(isValidRemoteSyncMeta(meta({ revision: 1.5 }))).toBe(false);
    expect(
      isValidRemoteSyncMeta({ ...meta(), authoritative: 'yes' } as unknown as RemoteSyncEnvelopeMeta),
    ).toBe(false);
  });
});

describe('evaluateRemoteSync · 游标裁决', () => {
  it('无 sync（旧桌面）：legacy_missing_sync，状态原样返回', () => {
    const state = cursor();
    const res = evaluateRemoteSync(state, undefined);
    expect(res).toMatchObject({ accept: false, reason: 'legacy_missing_sync', epochChanged: false });
    expect(res.nextState).toBe(state);
  });

  it('非法 sync：invalid_sync，不推进游标', () => {
    const state = cursor({ maxRevision: 3, authoritativeRevision: 2 });
    const res = evaluateRemoteSync(state, meta({ revision: -1 }));
    expect(res).toMatchObject({ accept: false, reason: 'invalid_sync', epochChanged: false });
    expect(res.nextState).toBe(state);
  });

  it('lane 不匹配：lane_mismatch（期望 lane 由调用方给出）', () => {
    const res = evaluateRemoteSync(cursor(), meta({ lane: 'approvals' }), { expectedLane: 'sessions' });
    expect(res).toMatchObject({ accept: false, reason: 'lane_mismatch', epochChanged: false });
  });

  it('producerEpoch 与握手声明不一致：epoch_mismatch（旧主机回包整体作废）', () => {
    const res = evaluateRemoteSync(cursor(), meta({ producerEpoch: 'old' }), {
      authoritativeEpoch: 'new',
    });
    expect(res).toMatchObject({ accept: false, reason: 'epoch_mismatch', epochChanged: false });
  });

  it('已退役 epoch 的迟到帧：retired_epoch，不切 epoch、不推进游标', () => {
    const state = cursor({ producerEpoch: 'e2', retiredEpochs: ['e1'], authoritativeRevision: 4 });
    const res = evaluateRemoteSync(state, meta({ producerEpoch: 'e1', key: '*', revision: 99 }));
    expect(res).toMatchObject({ accept: false, reason: 'retired_epoch', epochChanged: false });
    expect(res.nextState).toBe(state);
  });

  it('握手声明可复活退役 epoch（authoritativeEpoch 匹配时）', () => {
    const state = cursor({ producerEpoch: 'e2', retiredEpochs: ['e1'], authoritativeRevision: 7 });
    const res = evaluateRemoteSync(state, meta({ producerEpoch: 'e1', key: '*', revision: 1 }), {
      authoritativeEpoch: 'e1',
    });
    expect(res).toMatchObject({ accept: true, reason: 'accepted', epochChanged: true });
    expect(res.nextState).toMatchObject({
      producerEpoch: 'e1',
      retiredEpochs: ['e2'],
      authoritativeRevision: 1,
      byKeyRevision: {},
    });
  });

  it('新 epoch 的普通推送：接受并重置该 epoch 的游标（epochChanged=true）', () => {
    const state = cursor({
      producerEpoch: 'e1',
      maxRevision: 9,
      authoritativeRevision: 4,
      byKeyRevision: { a: 9 },
    });
    const res = evaluateRemoteSync(state, meta({ producerEpoch: 'e2', key: 's1', revision: 1 }));
    expect(res).toMatchObject({ accept: true, reason: 'accepted', epochChanged: true });
    expect(res.nextState).toEqual({
      producerEpoch: 'e2',
      retiredEpochs: ['e1'],
      maxRevision: 1,
      authoritativeRevision: 0,
      byKeyRevision: { s1: 1 },
    });
  });

  it('整表权威快照：接受后按 revision 剪掉 <= authoritativeRevision 的 per-key 版本', () => {
    const state = cursor({
      maxRevision: 12,
      authoritativeRevision: 5,
      byKeyRevision: { a: 3, b: 5, c: 10, d: 12 },
    });
    const res = evaluateRemoteSync(state, meta({ key: '*', revision: 8 }));
    expect(res).toMatchObject({ accept: true, reason: 'accepted', epochChanged: false });
    expect(res.nextState).toEqual({
      producerEpoch: 'e1',
      retiredEpochs: [],
      // maxRevision 只增不减：旧快照 revision 低于历史峰值也不回退。
      maxRevision: 12,
      authoritativeRevision: 8,
      byKeyRevision: { c: 10, d: 12 },
    });
  });

  it('key === "*" 即使未标 authoritative 也按整表快照处理', () => {
    const res = evaluateRemoteSync(cursor(), meta({ key: '*', revision: 2, authoritative: false }));
    expect(res.accept).toBe(true);
    expect(res.nextState.authoritativeRevision).toBe(2);
    expect(res.nextState.byKeyRevision).toEqual({});
  });

  it('权威快照不新于已应用版本：stale_authoritative', () => {
    const state = cursor({ authoritativeRevision: 5, maxRevision: 5 });
    expect(evaluateRemoteSync(state, meta({ key: '*', revision: 5 }))).toMatchObject({
      accept: false,
      reason: 'stale_authoritative',
    });
    expect(evaluateRemoteSync(state, meta({ key: '*', revision: 3 }))).toMatchObject({
      accept: false,
      reason: 'stale_authoritative',
    });
  });

  it('单 key 推送不高于该 key 或整表版本：stale_key', () => {
    expect(
      evaluateRemoteSync(cursor({ byKeyRevision: { s1: 5 } }), meta({ key: 's1', revision: 5 })),
    ).toMatchObject({ accept: false, reason: 'stale_key' });
    expect(
      evaluateRemoteSync(
        cursor({ authoritativeRevision: 10, maxRevision: 10 }),
        meta({ key: 'other', revision: 10 }),
      ),
    ).toMatchObject({ accept: false, reason: 'stale_key' });
  });

  it('单 key 推送高于 floor：接受且只推进该 key，权威版本不变', () => {
    const state = cursor({ maxRevision: 20, authoritativeRevision: 0, byKeyRevision: { s1: 5 } });
    const res = evaluateRemoteSync(state, meta({ key: 's1', revision: 6 }));
    expect(res).toMatchObject({ accept: true, reason: 'accepted', epochChanged: false });
    expect(res.nextState).toEqual({
      producerEpoch: 'e1',
      retiredEpochs: [],
      maxRevision: 20,
      authoritativeRevision: 0,
      byKeyRevision: { s1: 6 },
    });
  });
});

describe('switchSyncEpoch', () => {
  it('同 epoch / 空 epoch：不变更，返回同一状态对象', () => {
    const state = cursor({ authoritativeRevision: 3 });
    expect(switchSyncEpoch(state, 'e1')).toEqual({
      changed: false,
      rejectedRetired: false,
      nextState: state,
    });
    expect(switchSyncEpoch(state, '')).toEqual({
      changed: false,
      rejectedRetired: false,
      nextState: state,
    });
    expect(switchSyncEpoch(state, 'e1').nextState).toBe(state);
    expect(switchSyncEpoch(state, '').nextState).toBe(state);
  });

  it('被动切换到退役 epoch：拒绝（rejectedRetired）', () => {
    const state = cursor({ producerEpoch: 'e2', retiredEpochs: ['e1'] });
    const res = switchSyncEpoch(state, 'e1');
    expect(res).toEqual({ changed: false, rejectedRetired: true, nextState: state });
  });

  it('切换到全新 epoch：旧 epoch 入退役表，游标清零', () => {
    const state = cursor({
      producerEpoch: 'e1',
      retiredEpochs: ['e0'],
      maxRevision: 9,
      authoritativeRevision: 7,
      byKeyRevision: { a: 9 },
    });
    const res = switchSyncEpoch(state, 'e2');
    expect(res.changed).toBe(true);
    expect(res.rejectedRetired).toBe(false);
    expect(res.nextState).toEqual({
      producerEpoch: 'e2',
      retiredEpochs: ['e0', 'e1'],
      maxRevision: 0,
      authoritativeRevision: 0,
      byKeyRevision: {},
    });
  });

  it('authoritative 切换可重新激活退役 epoch，并把当前 epoch 入退役表', () => {
    const state = cursor({ producerEpoch: 'e2', retiredEpochs: ['e0', 'e1'] });
    const res = switchSyncEpoch(state, 'e1', { authoritative: true });
    expect(res.changed).toBe(true);
    expect(res.nextState.producerEpoch).toBe('e1');
    expect(res.nextState.retiredEpochs).toEqual(['e0', 'e2']);
    expect(res.nextState.authoritativeRevision).toBe(0);
  });

  it('retiredEpochs 有界：最多 16 条，淘汰最旧的一条', () => {
    const retired = Array.from({ length: 16 }, (_, i) => `r${i + 1}`);
    const state = cursor({ producerEpoch: 'e0', retiredEpochs: retired });
    const res = switchSyncEpoch(state, 'e17');
    expect(res.changed).toBe(true);
    expect(res.nextState.retiredEpochs).toHaveLength(16);
    expect(res.nextState.retiredEpochs).not.toContain('r1');
    expect(res.nextState.retiredEpochs).toContain('e0');
    expect(res.nextState.retiredEpochs.at(-1)).toBe('e0');
  });
});

describe('reconcileVersionedCollection · 拉取/推送交错', () => {
  it('无 sync：legacy 回退，原样返回当前项（浅拷贝，游标不动）', () => {
    const state = cursor();
    const current: Item[] = [{ id: 'a', v: 'old' }];
    const res = reconcileVersionedCollection(state, current, [{ id: 'b', v: 'new' }], idOf, undefined);
    expect(res).toMatchObject({ applied: false, legacy: true, reason: 'legacy_missing_sync' });
    expect(res.items).toEqual(current);
    expect(res.items).not.toBe(current);
    expect(res.nextCursor).toBe(state);
  });

  it('pull 权威快照：在场项用快照值，缺失项视为删除，新增项补入', () => {
    const res = reconcileVersionedCollection(
      cursor(),
      [
        { id: 'a', v: 'old' },
        { id: 'b', v: 'gone' },
      ],
      [
        { id: 'a', v: 'snap' },
        { id: 'c', v: 'new' },
      ],
      idOf,
      meta({ key: '*', revision: 5 }),
    );
    expect(res).toMatchObject({ applied: true, legacy: false, reason: 'accepted' });
    expect(res.items).toEqual([
      { id: 'a', v: 'snap' },
      { id: 'c', v: 'new' },
    ]);
    expect(res.nextCursor.authoritativeRevision).toBe(5);
  });

  it('push-during-pull：本地较新 key 保留，且快照不得复活已被更高 revision 删除的 key', () => {
    // 拉取开始后收到两次 push（p / d 均到 revision 6），随后 revision 5 的整表快照到达。
    const state = cursor({
      authoritativeRevision: 4,
      maxRevision: 6,
      byKeyRevision: { p: 6, d: 6 },
    });
    const res = reconcileVersionedCollection(
      state,
      [
        { id: 'p', v: 'pushed' },
        { id: 'a', v: 'old' },
      ],
      [
        { id: 'a', v: 'snap' },
        { id: 'd', v: 'resurrect' },
      ],
      idOf,
      meta({ key: '*', revision: 5 }),
    );
    expect(res.applied).toBe(true);
    expect(res.items).toEqual([
      { id: 'p', v: 'pushed' },
      { id: 'a', v: 'snap' },
    ]);
    // 两个 key 的 push 版本都高于快照，剪枝后保留。
    expect(res.nextCursor.byKeyRevision).toEqual({ p: 6, d: 6 });
    expect(res.nextCursor.authoritativeRevision).toBe(5);
  });

  it('push-before-pull：push 的 key revision <= 快照 revision 时以快照为准', () => {
    const state = cursor({ authoritativeRevision: 2, byKeyRevision: { a: 3 } });
    const res = reconcileVersionedCollection(
      state,
      [{ id: 'a', v: 'pushed' }],
      [{ id: 'a', v: 'snap' }],
      idOf,
      meta({ key: '*', revision: 5 }),
    );
    expect(res.items).toEqual([{ id: 'a', v: 'snap' }]);
    expect(res.nextCursor.authoritativeRevision).toBe(5);
    expect(res.nextCursor.byKeyRevision).toEqual({});
  });

  it('pull-pull：迟到的旧快照被拒绝，当前列表保持新快照结果', () => {
    const state = cursor({ authoritativeRevision: 8, maxRevision: 8 });
    const current: Item[] = [{ id: 'a', v: 'newer' }];
    const stale = reconcileVersionedCollection(
      state,
      current,
      [{ id: 'a', v: 'stale' }],
      idOf,
      meta({ key: '*', revision: 7 }),
    );
    expect(stale).toMatchObject({ applied: false, legacy: false, reason: 'stale_authoritative' });
    expect(stale.items).toEqual(current);
    expect(stale.items).not.toBe(current);

    const fresh = reconcileVersionedCollection(
      stale.nextCursor,
      stale.items,
      [{ id: 'a', v: 'newest' }],
      idOf,
      meta({ key: '*', revision: 9 }),
    );
    expect(fresh.applied).toBe(true);
    expect(fresh.items).toEqual([{ id: 'a', v: 'newest' }]);
  });

  it('preserveItem：快照缺失但被调用方标记保留的项不丢', () => {
    const res = reconcileVersionedCollection(
      cursor(),
      [
        { id: 'keep', v: 'local' },
        { id: 'drop', v: 'stale' },
      ],
      [],
      idOf,
      meta({ key: '*', revision: 3 }),
      { preserveItem: (item) => item.id === 'keep' },
    );
    expect(res.items).toEqual([{ id: 'keep', v: 'local' }]);
  });

  it('当前列表重复 key 只保留首项，不重复输出', () => {
    const res = reconcileVersionedCollection(
      cursor(),
      [
        { id: 'a', v: '1' },
        { id: 'a', v: '2' },
      ],
      [{ id: 'a', v: '9' }],
      idOf,
      meta({ key: '*', revision: 2 }),
    );
    expect(res.items).toEqual([{ id: 'a', v: '9' }]);
  });
});

describe('reconcileVersionedRecord · 键值快照对账', () => {
  it('无 sync：legacy 回退，记录浅拷贝、游标不动', () => {
    const state = cursor();
    const current = { a: 'old' };
    const res = reconcileVersionedRecord(state, current, { b: 'new' }, undefined);
    expect(res).toMatchObject({ applied: false, legacy: true, reason: 'legacy_missing_sync' });
    expect(res.record).toEqual(current);
    expect(res.record).not.toBe(current);
    expect(res.nextCursor).toBe(state);
  });

  it('权威快照：更新在场 key、删除缺失 key、补入新增 key，preserveKey 保留指定项', () => {
    const res = reconcileVersionedRecord(
      cursor(),
      { a: 'old', b: 'deleted', c: 'keep' },
      { a: 'new', d: 'added' },
      meta({ key: '*', revision: 5 }),
      { preserveKey: (key) => key === 'c' },
    );
    expect(res.applied).toBe(true);
    expect(res.record).toEqual({ a: 'new', c: 'keep', d: 'added' });
    expect(res.nextCursor.authoritativeRevision).toBe(5);
  });

  it('push-during-pull：key revision > 快照 revision 时保留本地值且不复活被删 key', () => {
    const state = cursor({ authoritativeRevision: 4, maxRevision: 6, byKeyRevision: { x: 6, y: 6 } });
    const res = reconcileVersionedRecord(
      state,
      { x: 'pushed' },
      { x: 'stale', y: 'resurrect' },
      meta({ key: '*', revision: 5 }),
    );
    expect(res.record).toEqual({ x: 'pushed' });
    expect(res.nextCursor.byKeyRevision).toEqual({ x: 6, y: 6 });
  });

  it('pull-pull：旧记录快照被拒绝，记录保持现值', () => {
    const state = cursor({ authoritativeRevision: 8, maxRevision: 8 });
    const current = { a: 'newer' };
    const res = reconcileVersionedRecord(state, current, { a: 'stale' }, meta({ key: '*', revision: 8 }));
    expect(res).toMatchObject({ applied: false, legacy: false, reason: 'stale_authoritative' });
    expect(res.record).toEqual(current);
    expect(res.record).not.toBe(current);
  });
});

describe('createEmptySyncCursorState / isRemoteSyncNewer', () => {
  it('空游标可带/不带 producerEpoch，计数全零', () => {
    expect(createEmptySyncCursorState()).toEqual({
      retiredEpochs: [],
      maxRevision: 0,
      authoritativeRevision: 0,
      byKeyRevision: {},
    });
    expect(createEmptySyncCursorState('e1')).toEqual({
      producerEpoch: 'e1',
      retiredEpochs: [],
      maxRevision: 0,
      authoritativeRevision: 0,
      byKeyRevision: {},
    });
  });

  it('isRemoteSyncNewer：无基线/换 epoch 视为更新，同 epoch 严格大于才更新', () => {
    expect(isRemoteSyncNewer({ producerEpoch: 'e1', revision: 1 }, undefined)).toBe(true);
    expect(isRemoteSyncNewer({ producerEpoch: 'e2', revision: 1 }, { producerEpoch: 'e1', revision: 9 })).toBe(true);
    expect(isRemoteSyncNewer({ producerEpoch: 'e1', revision: 2 }, { producerEpoch: 'e1', revision: 1 })).toBe(true);
    expect(isRemoteSyncNewer({ producerEpoch: 'e1', revision: 1 }, { producerEpoch: 'e1', revision: 1 })).toBe(false);
    expect(isRemoteSyncNewer({ producerEpoch: 'e1', revision: 0 }, { producerEpoch: 'e1', revision: 1 })).toBe(false);
  });
});
