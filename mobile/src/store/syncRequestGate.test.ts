/**
 * 手机端因果同步闸门（`mobile/src/store/syncRequestGate.ts`）单测。
 *
 * 闸门把「宿主 (producerEpoch, revision) 版本」与「旧桌面无 sync 时的客户端代次 +
 * 并发推送 pin」统一到一个入口：拉取回包必须按 token 判活、按 revision 判新旧、
 * 按 key 保留拉取期间已推送的新值；`resetAll()` 必须让所有在途回包作废。
 * 用例覆盖标量/集合/记录/按 key 子集四种出口与 legacy 回退分支。
 */
import { describe, expect, it } from 'vitest';

import type { RemoteSyncEnvelopeMeta } from '@shared/remoteSync';
import { SyncRequestGate } from './syncRequestGate';

function sync(over: Partial<RemoteSyncEnvelopeMeta> = {}): RemoteSyncEnvelopeMeta {
  return { lane: 'sessions', producerEpoch: 'e1', revision: 1, key: '*', authoritative: true, ...over };
}

interface Item {
  id: string;
  v: string;
}

const idOf = (item: Item): string => item.id;

function emptyCursor() {
  return { retiredEpochs: [], maxRevision: 0, authoritativeRevision: 0, byKeyRevision: {} };
}

describe('SyncRequestGate · 拉取代次与 epoch', () => {
  it('beginPull 每车道独立递增 gen，token 携带 resetGen 与 scopeKey', () => {
    const gate = new SyncRequestGate();
    const a = gate.beginPull('sessions');
    const b = gate.beginPull('sessions');
    const c = gate.beginPull('approvals');
    const scoped = gate.beginPull('toolActivity', 's1');

    expect(a).toEqual({ lane: 'sessions', scopeKey: '*', gen: 1, resetGen: 0 });
    expect(b).toMatchObject({ lane: 'sessions', gen: 2 });
    expect(c).toMatchObject({ lane: 'approvals', gen: 1 });
    expect(scoped).toMatchObject({ lane: 'toolActivity', scopeKey: 's1', gen: 1 });
    expect(gate.getAuthoritativeEpoch()).toBeUndefined();
    expect(gate.getCursor('sessions')).toEqual(emptyCursor());
  });

  it('setAuthoritativeEpoch：同 epoch 保留游标，换 epoch 退役旧游标并清 legacy 代次', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('e1');
    expect(gate.getAuthoritativeEpoch()).toBe('e1');

    const accepted = gate.acceptScalarPull(
      gate.beginPull('settings'),
      sync({ lane: 'settings', producerEpoch: 'e1', revision: 3, key: '*' }),
    );
    expect(accepted).toMatchObject({ accept: true, legacy: false, reason: 'accepted' });
    const cursorAtE1 = gate.getCursor('settings');
    expect(cursorAtE1.authoritativeRevision).toBe(3);

    // 同 epoch（1-RTT 恢复）不动游标对象。
    gate.setAuthoritativeEpoch('e1');
    expect(gate.getCursor('settings')).toBe(cursorAtE1);
    // undefined 不改变现状。
    gate.setAuthoritativeEpoch(undefined);
    expect(gate.getAuthoritativeEpoch()).toBe('e1');

    gate.setAuthoritativeEpoch('e2');
    const cursorAtE2 = gate.getCursor('settings');
    expect(cursorAtE2).toMatchObject({
      producerEpoch: 'e2',
      retiredEpochs: ['e1'],
      authoritativeRevision: 0,
      byKeyRevision: {},
    });

    // 旧 epoch 的拉取回包不得落地（握手已声明新 epoch）。
    const stale = gate.acceptScalarPull(
      gate.beginPull('settings'),
      sync({ lane: 'settings', producerEpoch: 'e1', revision: 4, key: '*' }),
    );
    expect(stale).toMatchObject({ accept: false, reason: 'epoch_mismatch' });
  });

  it('resetAll：作废全部在途拉取、清空 epoch 与游标，之后新 token 从 resetGen+1 开始', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('e1');
    const inFlight = gate.beginPull('sessions');
    expect(gate.isPullTokenValid(inFlight)).toBe(true);
    gate.acceptPush(
      'sessions',
      's1',
      sync({ lane: 'sessions', producerEpoch: 'e1', revision: 2, key: 's1' }),
    );
    gate.beginPull('toolActivity', 's1');

    gate.resetAll();
    expect(gate.getAuthoritativeEpoch()).toBeUndefined();
    expect(gate.isPullTokenValid(inFlight)).toBe(false);

    const collection = gate.resolveCollectionPull(
      inFlight,
      [{ id: 'old', v: 'old' }],
      [{ id: 'new', v: 'new' }],
      idOf,
      undefined,
    );
    expect(collection).toMatchObject({ applied: false, legacy: false, reason: 'epoch_mismatch' });
    expect(collection.items).toEqual([{ id: 'old', v: 'old' }]);

    expect(gate.acceptScalarPull(inFlight, undefined)).toMatchObject({
      accept: false,
      reason: 'reset_invalidated',
    });
    expect(
      gate.resolveScopedRecordPull(inFlight, ['s1\nbrowser'], { 's1\nbrowser': 'old' }, {}, undefined),
    ).toEqual({ applied: false, record: { 's1\nbrowser': 'old' } });

    const fresh = gate.beginPull('sessions');
    expect(fresh).toMatchObject({ gen: 1, resetGen: 1 });
    expect(gate.isPullTokenValid(fresh)).toBe(true);
    expect(gate.getCursor('sessions')).toEqual(emptyCursor());
  });
});

describe('SyncRequestGate · legacy（旧桌面无 sync）', () => {
  it('同 scope 后发拉取先回：旧代次回包被丢弃，新代次落地并可推进下一轮', () => {
    const gate = new SyncRequestGate();
    const older = gate.beginPull('sessions', 'list');
    const newer = gate.beginPull('sessions', 'list');

    const fresh = gate.resolveCollectionPull(newer, [], [{ id: 'new', v: 'new' }], idOf, undefined);
    expect(fresh).toMatchObject({ applied: true, legacy: true, reason: 'legacy_missing_sync' });
    expect(fresh.items).toEqual([{ id: 'new', v: 'new' }]);

    expect(gate.isPullTokenValid(older)).toBe(false);
    const stale = gate.resolveCollectionPull(older, [], [{ id: 'old', v: 'old' }], idOf, undefined);
    expect(stale).toMatchObject({ applied: false, legacy: true, reason: 'legacy_missing_sync' });
    expect(stale.items).toEqual([]);

    const next = gate.beginPull('sessions', 'list');
    expect(gate.isPullTokenValid(next)).toBe(true);
    expect(gate.resolveCollectionPull(next, [], [{ id: 'next', v: 'next' }], idOf, undefined)).toMatchObject({
      applied: true,
      items: [{ id: 'next', v: 'next' }],
    });
    // 另一个 scope 不受影响。
    expect(gate.isPullTokenValid(gate.beginPull('sessions', 'other'))).toBe(true);
  });

  it('拉取在途时收到推送：pin 住 key，旧快照不得覆盖或复活该 key', () => {
    const gate = new SyncRequestGate();
    const pull = gate.beginPull('approvals');
    expect(gate.acceptPush('approvals', 's1\nr1', undefined)).toEqual({ accept: true, legacy: true });

    const res = gate.resolveCollectionPull(
      pull,
      [
        { id: 's1\nr1', v: 'local' },
        { id: 's1\nr2', v: 'stale' },
      ],
      [
        { id: 's1\nr1', v: 'snapshot' },
        { id: 's2\nr2', v: 'new' },
      ],
      idOf,
      undefined,
    );
    expect(res).toMatchObject({ applied: true, legacy: true });
    expect(res.items).toEqual([
      { id: 's1\nr1', v: 'local' },
      { id: 's2\nr2', v: 'new' },
    ]);
    expect(res.pinnedKeys).toEqual(new Set(['s1\nr1']));
  });

  it('标量拉取：带 sync 的推送 pin 住 "*" 时旧快照不落地；无 pin 时按代次接受', () => {
    const gate = new SyncRequestGate();
    const pinnedToken = gate.beginPull('settings', 'settings');
    gate.acceptPush('settings', '*', undefined);
    expect(gate.acceptScalarPull(pinnedToken, undefined)).toMatchObject({
      accept: false,
      legacy: true,
      reason: 'legacy_pinned_by_push',
    });

    const accepted = gate.acceptScalarPull(gate.beginPull('settings', 'settings'), undefined);
    expect(accepted).toMatchObject({ accept: true, legacy: true, reason: 'legacy_accepted' });
  });
});

describe('SyncRequestGate · 带 sync 的推送', () => {
  it('按因果接受/拒绝推送，并始终把实体 key pin 给在途拉取', () => {
    const gate = new SyncRequestGate();
    const pull = gate.beginPull('toolActivity', 's1');

    const first = gate.acceptPush(
      'toolActivity',
      's1\nbrowser',
      sync({ lane: 'toolActivity', producerEpoch: 'e1', revision: 2, key: 's1\nbrowser', authoritative: false }),
    );
    expect(first).toMatchObject({ accept: true, legacy: false });
    expect(first.decision).toMatchObject({ reason: 'accepted' });

    const stale = gate.acceptPush(
      'toolActivity',
      's1\nbrowser',
      sync({ lane: 'toolActivity', producerEpoch: 'e1', revision: 2, key: 's1\nbrowser', authoritative: false }),
    );
    expect(stale).toMatchObject({ accept: false, legacy: false });
    expect(stale.decision).toMatchObject({ reason: 'stale_key' });

    expect(
      gate.acceptPush(
        'toolActivity',
        's1\nbrowser',
        sync({ lane: 'toolActivity', producerEpoch: 'e1', revision: 3, key: 's1\nbrowser', authoritative: false }),
      ).accept,
    ).toBe(true);

    // lane 不符的推送被拒（pin 按 lane 隔离，不会误伤其它车道的在途拉取）。
    const mismatch = gate.acceptPush(
      'approvals',
      's1\nr1',
      sync({ lane: 'toolActivity', producerEpoch: 'e1', revision: 9, key: 's1\nr1', authoritative: false }),
    );
    expect(mismatch).toMatchObject({ accept: false, decision: { reason: 'lane_mismatch' } });

    // 同车道的第二次实体推送：key 与在途拉取无关，但仍须 pin 住它。
    const pinned = gate.acceptPush(
      'toolActivity',
      's1\nr1',
      sync({ lane: 'toolActivity', producerEpoch: 'e1', revision: 4, key: 's1\nr1', authoritative: false }),
    );
    expect(pinned).toMatchObject({ accept: true, legacy: false });

    const legacyResolve = gate.resolveCollectionPull(
      pull,
      [
        { id: 's1\nbrowser', v: 'pushed' },
        { id: 's1\nr1', v: 'pinned' },
      ],
      [
        { id: 's1\nbrowser', v: 'stale' },
        { id: 's1\nr1', v: 'stale' },
      ],
      idOf,
      undefined,
    );
    expect(legacyResolve.items).toEqual([
      { id: 's1\nbrowser', v: 'pushed' },
      { id: 's1\nr1', v: 'pinned' },
    ]);
    expect(legacyResolve.pinnedKeys).toEqual(new Set(['s1\nbrowser', 's1\nr1']));
  });
});

describe('SyncRequestGate · 集合拉取对账', () => {
  it('带 sync：保留拉取期间推送的新 key，旧快照不复活更高 revision 删除的 key', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('e1');

    const pull = gate.beginPull('sessions');
    gate.acceptPush(
      'sessions',
      'p',
      sync({ lane: 'sessions', producerEpoch: 'e1', revision: 6, key: 'p', authoritative: false }),
    );
    gate.acceptPush(
      'sessions',
      'd',
      sync({ lane: 'sessions', producerEpoch: 'e1', revision: 6, key: 'd', authoritative: false }),
    );

    const res = gate.resolveCollectionPull(
      pull,
      [
        { id: 'p', v: 'pushed' },
        { id: 'a', v: 'old' },
      ],
      [
        { id: 'a', v: 'snap' },
        { id: 'd', v: 'resurrect' },
      ],
      idOf,
      sync({ lane: 'sessions', producerEpoch: 'e1', revision: 5, key: '*' }),
    );

    expect(res).toMatchObject({ applied: true, legacy: false, reason: 'accepted' });
    expect(res.items).toEqual([
      { id: 'p', v: 'pushed' },
      { id: 'a', v: 'snap' },
    ]);
    expect(res.pinnedKeys).toEqual(new Set(['p', 'd']));
    expect(gate.getCursor('sessions')).toMatchObject({
      producerEpoch: 'e1',
      maxRevision: 6,
      authoritativeRevision: 5,
      byKeyRevision: { p: 6, d: 6 },
    });
  });

  it('带 sync：迟到旧快照整体拒绝；更新的快照可继续推进', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('e1');
    gate.acceptScalarPull(
      gate.beginPull('sessions'),
      sync({ lane: 'sessions', producerEpoch: 'e1', revision: 8, key: '*' }),
    );

    const stale = gate.resolveCollectionPull(
      gate.beginPull('sessions'),
      [{ id: 'a', v: 'newer' }],
      [{ id: 'a', v: 'stale' }],
      idOf,
      sync({ lane: 'sessions', producerEpoch: 'e1', revision: 7, key: '*' }),
    );
    expect(stale).toMatchObject({ applied: false, legacy: false, reason: 'stale_authoritative' });
    expect(stale.items).toEqual([{ id: 'a', v: 'newer' }]);

    const fresh = gate.resolveCollectionPull(
      gate.beginPull('sessions'),
      stale.items,
      [{ id: 'a', v: 'newest' }],
      idOf,
      sync({ lane: 'sessions', producerEpoch: 'e1', revision: 9, key: '*' }),
    );
    expect(fresh.applied).toBe(true);
    expect(fresh.items).toEqual([{ id: 'a', v: 'newest' }]);
    expect(gate.getCursor('sessions').authoritativeRevision).toBe(9);
  });

  it('带 sync：preserveItem 在快照缺项时保留本地项', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('e1');
    const res = gate.resolveCollectionPull(
      gate.beginPull('sessions'),
      [{ id: 'keep', v: 'local' }],
      [],
      idOf,
      sync({ lane: 'sessions', producerEpoch: 'e1', revision: 2, key: '*' }),
      { preserveItem: (item) => item.id === 'keep' },
    );
    expect(res.items).toEqual([{ id: 'keep', v: 'local' }]);
  });
});

describe('SyncRequestGate · 记录拉取对账', () => {
  it('带 sync：整表替换、删除缺失 key、preserveKey 保留指定项', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('e1');
    const res = gate.resolveRecordPull(
      gate.beginPull('subagentApply'),
      { a: 'old', b: 'deleted' },
      { a: 'new', c: 'added' },
      sync({ lane: 'subagentApply', producerEpoch: 'e1', revision: 4, key: '*' }),
    );
    expect(res).toMatchObject({ applied: true, legacy: false, reason: 'accepted' });
    expect(res.record).toEqual({ a: 'new', c: 'added' });
    expect(res.pinnedKeys).toEqual(new Set());

    const preserve = gate.resolveRecordPull(
      gate.beginPull('subagentApply'),
      { keep: 'local' },
      {},
      sync({ lane: 'subagentApply', producerEpoch: 'e1', revision: 5, key: '*' }),
      { preserveKey: (key) => key === 'keep' },
    );
    expect(preserve.record).toEqual({ keep: 'local' });
  });

  it('legacy：并发推送 pin 的 key 保留本地值，其余按快照替换；旧代次回包丢弃', () => {
    const gate = new SyncRequestGate();
    const pull = gate.beginPull('subagentApply');
    gate.acceptPush('subagentApply', 'engine:a', undefined);

    const res = gate.resolveRecordPull(
      pull,
      { 'engine:a': 'local', other: 'old' },
      { 'engine:a': 'stale', other: 'new' },
      undefined,
    );
    expect(res).toMatchObject({ applied: true, legacy: true });
    expect(res.record).toEqual({ 'engine:a': 'local', other: 'new' });

    const older = gate.beginPull('subagentApply');
    const newer = gate.beginPull('subagentApply');
    gate.resolveRecordPull(newer, {}, { a: 'new' }, undefined);
    const stale = gate.resolveRecordPull(older, { a: 'current' }, { a: 'stale' }, undefined);
    expect(stale).toMatchObject({ applied: false, legacy: true, reason: 'legacy_missing_sync' });
    expect(stale.record).toEqual({ a: 'current' });
  });
});

describe('SyncRequestGate · 按 key 子集拉取（toolActivity browser/computer）', () => {
  it('带 sync：按每 key revision 分别裁决，推送过的 browser 保留、未推送的 computer 采用快照', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('e1');
    gate.acceptPush(
      'toolActivity',
      's1\nbrowser',
      sync({ lane: 'toolActivity', producerEpoch: 'e1', revision: 5, key: 's1\nbrowser', authoritative: false }),
    );

    const res = gate.resolveScopedRecordPull(
      gate.beginPull('toolActivity', 's1'),
      ['s1\nbrowser', 's1\ncomputer'],
      {
        's1\nbrowser': { running: 3, summary: 'click' },
        's1\ncomputer': { running: 9 },
      },
      {
        's1\nbrowser': { running: 1 },
        's1\ncomputer': { running: 4 },
      },
      sync({ lane: 'toolActivity', producerEpoch: 'e1', revision: 4, key: 's1' }),
    );

    expect(res.applied).toBe(true);
    expect(res.record).toEqual({
      's1\nbrowser': { running: 3, summary: 'click' },
      's1\ncomputer': { running: 4 },
    });
    expect(gate.getCursor('toolActivity')).toMatchObject({
      maxRevision: 5,
      byKeyRevision: { 's1\nbrowser': 5, 's1\ncomputer': 4 },
    });

    // 再来一份不高于各 key 版本的快照：两边都保留当前值。
    const stale = gate.resolveScopedRecordPull(
      gate.beginPull('toolActivity', 's1'),
      ['s1\nbrowser', 's1\ncomputer'],
      res.record,
      { 's1\nbrowser': { running: 0 }, 's1\ncomputer': { running: 0 } },
      sync({ lane: 'toolActivity', producerEpoch: 'e1', revision: 4, key: 's1' }),
    );
    expect(stale.applied).toBe(true);
    expect(stale.record).toEqual(res.record);
  });

  it('legacy：推送 pin 的 computer 保留本地，browser 采用快照；旧代次回包丢弃', () => {
    const gate = new SyncRequestGate();
    const pull = gate.beginPull('toolActivity', 's1');
    gate.acceptPush('toolActivity', 's1\ncomputer', undefined);

    const res = gate.resolveScopedRecordPull(
      pull,
      ['s1\nbrowser', 's1\ncomputer'],
      { 's1\ncomputer': { running: 2 } },
      {
        's1\nbrowser': { running: 1 },
        's1\ncomputer': { running: 9 },
      },
      undefined,
    );
    expect(res).toEqual({
      applied: true,
      record: {
        's1\nbrowser': { running: 1 },
        's1\ncomputer': { running: 2 },
      },
    });

    const older = gate.beginPull('toolActivity', 's1');
    const newer = gate.beginPull('toolActivity', 's1');
    gate.resolveScopedRecordPull(newer, ['k'], { k: 'current' }, { k: 'new' }, undefined);
    expect(
      gate.resolveScopedRecordPull(older, ['k'], { k: 'current' }, { k: 'stale' }, undefined),
    ).toEqual({ applied: false, record: { k: 'current' } });
  });

  it('带 sync：lane / epoch 不符直接拒绝且不写游标', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('e1');

    const laneMismatch = gate.resolveScopedRecordPull(
      gate.beginPull('toolActivity', 's1'),
      ['s1\nbrowser'],
      { 's1\nbrowser': 'current' },
      { 's1\nbrowser': 'incoming' },
      sync({ lane: 'approvals', producerEpoch: 'e1', revision: 2, key: 's1' }),
    );
    expect(laneMismatch).toEqual({ applied: false, record: { 's1\nbrowser': 'current' } });

    const epochMismatch = gate.resolveScopedRecordPull(
      gate.beginPull('toolActivity', 's1'),
      ['s1\nbrowser'],
      { 's1\nbrowser': 'current' },
      { 's1\nbrowser': 'incoming' },
      sync({ lane: 'toolActivity', producerEpoch: 'old-epoch', revision: 2, key: 's1' }),
    );
    expect(epochMismatch).toEqual({ applied: false, record: { 's1\nbrowser': 'current' } });
    expect(gate.getCursor('toolActivity').maxRevision).toBe(0);
  });
});
