import { describe, expect, it } from 'vitest';

import {
  backupCorruptInteractionValue,
  copyRailOpenSession,
  createInteractionClock,
  emptyRailOpenSnapshot,
  forgetRailOpenSession,
  mergeRailOpenSnapshots,
  parseRailOpenSnapshot,
  pruneRailOpenSessions,
  railFeatureKey,
  readRailOpen,
  readRailOpenStorage,
  reconcileRailOpenSessions,
  serializeRailOpenSnapshot,
  setRailOpen,
  writeRailOpenStorage,
  type RailOpenSnapshot,
} from './interactionState';

function snapshotWith(value: unknown): RailOpenSnapshot {
  return { v: 1, h: { desktop: { s1: { plan: value } } } };
}

describe('interactionState 单调时钟', () => {
  it('同毫秒也严格区分请求起点与后续写入', () => {
    const clock = createInteractionClock();
    expect(clock.next(100)).toBe(100);
    expect(clock.next(100)).toBe(101);
    expect(clock.next(50)).toBe(102);
    clock.observe(200);
    expect(clock.next(100)).toBe(201);
    clock.reset();
    expect(clock.next(1)).toBe(1);
  });
});

describe('interactionState Rail 快照编解码', () => {
  it('区分 empty / corrupt / future-version / ok', () => {
    expect(parseRailOpenSnapshot(null).status).toBe('empty');
    expect(parseRailOpenSnapshot('{bad').status).toBe('corrupt');
    expect(parseRailOpenSnapshot('{"v":2,"h":{}}').status).toBe('future-version');
    expect(parseRailOpenSnapshot('{"v":1,"h":{}}').status).toBe('ok');
    expect(parseRailOpenSnapshot('{"v":1,"h":[]}').status).toBe('corrupt');
  });

  it('保留未知 entry 与未知 feature，过滤原型污染键', () => {
    const raw = '{"v":1,"h":{"desktop":{"s1":{"plan":{"v":true,"t":4},"future.rail":{"x":1},"__proto__":{"v":true,"t":1}}}}}';
    const parsed = parseRailOpenSnapshot(raw);
    expect(parsed.status).toBe('ok');
    expect(readRailOpen(parsed.snapshot, 'desktop', 's1', 'future.rail')).toBeUndefined();

    const next = setRailOpen(parsed.snapshot, 'desktop', 's1', 'queue', false, 5);
    expect(next.h.desktop?.s1?.['future.rail']).toEqual({ x: 1 });
    expect(Object.hasOwn(next.h.desktop?.s1 ?? {}, '__proto__')).toBe(false);
    expect(parseRailOpenSnapshot(serializeRailOpenSnapshot(next)).snapshot).toEqual(next);
  });
});

describe('interactionState 注入式 storage 边界', () => {
  it('读取异常与未来版本可区分；损坏留证失败时不得继续写', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    values.set('cs.ui.railOpen.v1', '{bad');
    expect(readRailOpenStorage(storage).status).toBe('corrupt');
    expect(backupCorruptInteractionValue(storage, '{bad')).toBe(true);
    expect(values.get('cs.ui.railOpen.v1.corrupt')).toBe('{bad');

    const blocked = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    };
    expect(readRailOpenStorage(blocked).status).toBe('read-threw');
    expect(backupCorruptInteractionValue(blocked, '{bad')).toBe(false);
    expect(writeRailOpenStorage(blocked, emptyRailOpenSnapshot())).toBe(false);
  });

  it('空快照删除物理 key，非空快照可回读', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    const snap = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 's1', 'plan', true, 1);
    expect(writeRailOpenStorage(storage, snap)).toBe(true);
    expect(readRailOpen(readRailOpenStorage(storage).snapshot, 'desktop', 's1', 'plan')).toBe(true);
    expect(writeRailOpenStorage(storage, emptyRailOpenSnapshot())).toBe(true);
    expect(values.has('cs.ui.railOpen.v1')).toBe(false);
  });
});

describe('interactionState 用户选择与实例守卫', () => {
  it('读取 true/false/undefined，raceId 不匹配视为无覆盖', () => {
    let snap = emptyRailOpenSnapshot();
    snap = setRailOpen(snap, 'desktop', 's1', 'race.artifacts', true, 10, 'race-a');
    snap = setRailOpen(snap, 'desktop', 's1', 'plan', false, 11);

    expect(readRailOpen(snap, 'desktop', 's1', 'race.artifacts', 'race-a')).toBe(true);
    expect(readRailOpen(snap, 'desktop', 's1', 'race.artifacts', 'race-b')).toBeUndefined();
    expect(readRailOpen(snap, 'desktop', 's1', 'race.artifacts')).toBeUndefined();
    expect(readRailOpen(snap, 'desktop', 's1', 'plan')).toBe(false);
    expect(readRailOpen(snap, 'desktop', 's2', 'plan')).toBeUndefined();
  });

  it('同 feature 同毫秒连写仍严格递增，toggle 可依赖有效值', () => {
    const first = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 's1', 'plan', false, 10);
    const second = setRailOpen(first, 'desktop', 's1', 'plan', true, 10);
    expect(second.h.desktop?.s1?.plan).toEqual({ v: true, t: 11 });
  });

  it('railFeatureKey 只在有子区时加分隔', () => {
    expect(railFeatureKey('changes')).toBe('changes');
    expect(railFeatureKey('changes', 'committed')).toBe('changes.committed');
  });
});

describe('interactionState 生命周期', () => {
  it('派生复制一次且之后独立，forget 清理空 host', () => {
    const source = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 'a', 'plan', true, 10);
    const copied = copyRailOpenSession(source, 'desktop', 'a', 'b', 10);
    expect(readRailOpen(copied, 'desktop', 'b', 'plan')).toBe(true);

    const changed = setRailOpen(copied, 'desktop', 'b', 'plan', false, 11);
    expect(readRailOpen(changed, 'desktop', 'a', 'plan')).toBe(true);
    expect(readRailOpen(changed, 'desktop', 'b', 'plan')).toBe(false);
    expect(forgetRailOpenSession(changed, 'desktop', 'a').h.desktop).toBeDefined();
    expect(forgetRailOpenSession(forgetRailOpenSession(changed, 'desktop', 'a'), 'desktop', 'b').h.desktop).toBeUndefined();
  });

  it('过期列表只删请求前已存在的孤儿，保留请求后复制/写入', () => {
    let snap = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 'old', 'plan', true, 10);
    snap = setRailOpen(snap, 'desktop', 'fresh', 'plan', true, 20);
    snap = reconcileRailOpenSessions(snap, 'desktop', new Set(), 15);

    expect(readRailOpen(snap, 'desktop', 'old', 'plan')).toBeUndefined();
    expect(readRailOpen(snap, 'desktop', 'fresh', 'plan')).toBe(true);
  });

  it('删除墓碑阻止 stale 快照复活；更新用户选择可显式复活并保留版本字段', () => {
    const stale = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 'victim', 'plan', true, 10);
    const deleted = forgetRailOpenSession(stale, 'desktop', 'victim', 20);
    const merged = mergeRailOpenSnapshots(deleted, stale);

    expect(readRailOpen(merged, 'desktop', 'victim', 'plan')).toBeUndefined();
    expect(merged.d?.desktop?.victim).toBe(20);
    expect(parseRailOpenSnapshot(serializeRailOpenSnapshot(merged)).snapshot).toEqual(merged);

    const revived = setRailOpen(merged, 'desktop', 'victim', 'plan', false, 21);
    expect(readRailOpen(revived, 'desktop', 'victim', 'plan')).toBe(false);
    expect(revived.d?.desktop?.victim).toBeUndefined();
  });

  it('合并按 entry 时间取新值并保留其它会话', () => {
    const left = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 'a', 'plan', true, 10);
    const right = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 'b', 'queue', false, 11);
    const newer = setRailOpen(right, 'desktop', 'a', 'plan', false, 12);
    const merged = mergeRailOpenSnapshots(left, newer);

    expect(readRailOpen(merged, 'desktop', 'a', 'plan')).toBe(false);
    expect(readRailOpen(merged, 'desktop', 'b', 'queue')).toBe(false);
  });

  it('同 t 不同值以 incoming 为准，相同快照合并不产生新对象', () => {
    const base = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 'a', 'plan', true, 10);
    const incoming = setRailOpen(emptyRailOpenSnapshot(), 'desktop', 'a', 'plan', false, 10);
    expect(readRailOpen(mergeRailOpenSnapshots(base, incoming), 'desktop', 'a', 'plan')).toBe(false);
    expect(mergeRailOpenSnapshots(incoming, incoming)).toBe(incoming);
  });

  it('移动端 LRU 只裁最旧会话，不需要权威列表', () => {
    let snap = emptyRailOpenSnapshot();
    snap = setRailOpen(snap, 'host-a', 'old', 'plan', true, 1);
    snap = setRailOpen(snap, 'host-a', 'new', 'plan', true, 2);
    snap = pruneRailOpenSessions(snap, 'host-a', 1);

    expect(readRailOpen(snap, 'host-a', 'old', 'plan')).toBeUndefined();
    expect(readRailOpen(snap, 'host-a', 'new', 'plan')).toBe(true);
  });

  it('损坏 entry 不冒充用户选择', () => {
    const snap = snapshotWith({ v: 'true', t: 1 });
    expect(readRailOpen(snap, 'desktop', 's1', 'plan')).toBeUndefined();
  });
});
