import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RaceHistoryStore } from './raceHistoryStore';
import type { RaceContextSnapshot } from '@shared/raceContext';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(): { store: RaceHistoryStore; dir: string; snapshot: RaceContextSnapshot } {
  const dir = mkdtempSync(join(tmpdir(), 'race-history-store-'));
  dirs.push(dir);
  return {
    dir,
    store: new RaceHistoryStore(dir),
    snapshot: { version: 1, raceId: 'r-1', mode: 'conversation', seedCount: 1, turns: 1, createdAt: 1, messages: [{ kind: 'user', id: 'u', text: 'q', turnId: 1, createdAt: 1 }] },
  };
}

describe('RaceHistoryStore', () => {
  it('按 raceId 原子保存并读回同一冻结快照；删除幂等', () => {
    const { store, dir, snapshot } = fixture();
    store.save(snapshot);
    expect(store.load('r-1')).toEqual(snapshot);
    expect(readFileSync(join(dir, 'r-1.json'), 'utf8')).toContain('"raceId":"r-1"');
    store.delete('r-1');
    store.delete('r-1');
    expect(store.load('r-1')).toBeUndefined();
  });

  it('启动对账只清理孤儿快照，存活 raceId 原样保留', () => {
    const { store, dir, snapshot } = fixture();
    store.save(snapshot);
    store.save({ ...snapshot, raceId: 'orphan' });
    writeFileSync(join(dir, 'orphan.json.tmp-1-1'), 'stale');
    expect(store.retain(new Set(['r-1']))).toEqual(['orphan']);
    expect(store.load('r-1')).toEqual(snapshot);
    expect(store.load('orphan')).toBeUndefined();
    expect(existsSync(join(dir, 'orphan.json.tmp-1-1'))).toBe(false);
    expect(readFileSync(join(dir, 'r-1.json'), 'utf8')).toContain('r-1');
  });

  it('损坏/伪造快照不进入角色上下文，也不抛断编排', () => {
    const { store, dir, snapshot } = fixture();
    writeFileSync(join(dir, 'r-1.json'), '{broken', 'utf8');
    expect(store.load('r-1')).toBeUndefined();
    writeFileSync(join(dir, 'r-1.json'), JSON.stringify({ ...snapshot, raceId: 'other' }), 'utf8');
    expect(store.load('r-1')).toBeUndefined();
    writeFileSync(join(dir, 'r-1.json'), JSON.stringify({ ...snapshot, messages: [null] }), 'utf8');
    expect(store.load('r-1')).toBeUndefined();
    writeFileSync(join(dir, 'r-1.json'), JSON.stringify({ ...snapshot, messages: [{ junk: true }] }), 'utf8');
    expect(store.load('r-1')).toBeUndefined();
    writeFileSync(join(dir, 'r-1.json'), JSON.stringify({ ...snapshot, turns: '1' }), 'utf8');
    expect(store.load('r-1')).toBeUndefined();
    writeFileSync(join(dir, 'r-1.json'), JSON.stringify({ ...snapshot, seedCount: 2 }), 'utf8');
    expect(store.load('r-1')).toBeUndefined();
    writeFileSync(join(dir, 'r-1.json'), JSON.stringify({ ...snapshot, turns: 0 }), 'utf8');
    expect(store.load('r-1')).toBeUndefined();
    writeFileSync(join(dir, 'r-1.json'), JSON.stringify({ ...snapshot, messages: [], seedCount: 0, turns: 0 }), 'utf8');
    expect(store.load('r-1')).toBeUndefined();
  });
});
