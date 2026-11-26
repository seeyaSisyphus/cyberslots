import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RaceGroup } from '@shared/race';
import { RACES_FILE_VERSION, RaceRepository, normalizeLoadedRoles, parseRacesFile, reconcileLoaded } from './RaceRepository';

vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const cfg = { engine: 'omp', modelId: 'm' };
function race(over: Partial<RaceGroup> & { stage: RaceGroup['stage'] }): RaceGroup {
  return {
    id: 'r1',
    prompt: 'p',
    cwd: '',
    roles: { racerA: cfg, racerB: cfg, judge: cfg, builder: cfg, auditor: cfg },
    sessions: {},
    annotations: [],
    finalPlanVersion: 0,
    parentSessionId: 'host',
    ...over,
  } as unknown as RaceGroup;
}
const ALIVE = new Set(['host']);

describe('parseRacesFile', () => {
  it('裸数组 = v0；信封 = 其声明版本', () => {
    expect(parseRacesFile([{ id: 'a' }])).toMatchObject({ ok: true, version: 0 });
    expect(parseRacesFile({ schemaVersion: 1, races: [] })).toMatchObject({ ok: true, version: 1, races: [] });
  });

  it('版本高于本程序支持 / 形态非法：拒绝', () => {
    expect(parseRacesFile({ schemaVersion: RACES_FILE_VERSION + 1, races: [] }).ok).toBe(false);
    expect(parseRacesFile({ schemaVersion: 1 }).ok).toBe(false);
    expect(parseRacesFile('x').ok).toBe(false);
    expect(parseRacesFile(null).ok).toBe(false);
  });
});

describe('reconcileLoaded（载入期对账）', () => {
  it('已 done 原样保留', () => {
    const g = race({ stage: 'done', outcome: 'delivered', delivered: true });
    expect(reconcileLoaded([g], ALIVE)[0]).toBe(g);
  });

  it('宿主已删或无宿主：收敛为 aborted 终态且 delivered=false（与 finish() 同一派生）', () => {
    for (const parentSessionId of ['gone', undefined]) {
      const [r] = reconcileLoaded([race({ stage: 'building', parentSessionId })], ALIVE);
      expect(r).toMatchObject({ stage: 'done', outcome: 'aborted', delivered: false });
    }
  });

  it('工作阶段被打断：标 interrupted', () => {
    for (const stage of ['planning', 'rebuttal', 'building', 'auditing', 'repairing'] as const) {
      expect(reconcileLoaded([race({ stage })], ALIVE)[0]?.interrupted).toBe(true);
    }
  });

  it('judging 纯等待用户：不是打断（等采纳 / 已出方案等批注定稿 / finalPlanVersion=0 空批注 / 双批注已收敛 revisionPending=false）', () => {
    expect(reconcileLoaded([race({ stage: 'judging' })], ALIVE)[0]?.interrupted).toBe(false);
    const planned = race({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: '方案', finalPlanVersion: 1, annotations: [] });
    expect(reconcileLoaded([planned], ALIVE)[0]?.interrupted).toBe(false);
    const versionZero = race({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: '方案', finalPlanVersion: 0, annotations: [] });
    expect(reconcileLoaded([versionZero], ALIVE)[0]?.interrupted).toBe(false);
    const settledDouble = race({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: '方案 v2',
      finalPlanVersion: 2,
      annotations: ['批注1', '批注2'],
      revisionPending: false,
    });
    expect(reconcileLoaded([settledDouble], ALIVE)[0]?.interrupted).toBe(false);
  });

  it('judging 但裁判在出方案（已采纳未出方案）/ 批注已提交待修订：按打断恢复', () => {
    const fusing = race({ stage: 'judging', adopt: { strategy: 'adoptA' } });
    expect(reconcileLoaded([fusing], ALIVE)[0]?.interrupted).toBe(true);
    const revising = race({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: '方案', finalPlanVersion: 1, annotations: ['改'] });
    expect(reconcileLoaded([revising], ALIVE)[0]?.interrupted).toBe(true);
    const explicitPending = race({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: '方案 v2',
      finalPlanVersion: 2,
      annotations: ['改'],
      revisionPending: true,
    });
    expect(reconcileLoaded([explicitPending], ALIVE)[0]?.interrupted).toBe(true);
  });

  it('AI 初审在飞（未收场无推荐未采纳）：评审链已随进程死，按打断恢复；designate / off / 已收场不算', () => {
    const inflight = (preJudgeMode: RaceGroup['preJudgeMode'], extra: Partial<RaceGroup> = {}) =>
      reconcileLoaded([race({ stage: 'judging', preJudgeMode, ...extra })], ALIVE)[0]?.interrupted;
    expect(inflight('auto')).toBe(true);
    expect(inflight('designate')).toBe(false);
    expect(inflight('off')).toBe(false);
    expect(inflight('auto', { preJudgeSettled: true })).toBe(false);
  });
});

describe('normalizeLoadedRoles', () => {
  const fallback = () => 'codex' as const;

  it('退役 omp-rpc → omp；其余字段保留', () => {
    const r = normalizeLoadedRoles({ ...race({ stage: 'planning' }).roles, builder: { engine: 'omp-rpc', modelId: 'x', effort: 'high' } } as never, fallback);
    expect(r.changed).toBe(true);
    expect(r.roles.builder).toEqual({ engine: 'omp', modelId: 'x', effort: 'high' });
  });

  it('未知 / 非字符串引擎：回落到该角色默认引擎', () => {
    const r = normalizeLoadedRoles({ judge: { engine: 'nope', modelId: 'j' }, auditor: { engine: 7, modelId: 'a' } } as never, fallback);
    expect(r.roles.judge?.engine).toBe('codex');
    expect(r.roles.auditor?.engine).toBe('codex');
  });

  it('全部合法：不改动且保持同一引用（不触发无谓落盘）', () => {
    const roles = race({ stage: 'planning' }).roles;
    const r = normalizeLoadedRoles(roles, fallback);
    expect(r.changed).toBe(false);
    expect(r.roles).toBe(roles);
  });
});

describe('RaceRepository（真实文件）', () => {
  let dir: string;
  let file: string;
  const mk = () => new RaceRepository(() => file, () => 'codex');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'race-repo-'));
    file = join(dir, 'races.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('旧裸数组：读出后要求回写；save 升级为 v1 信封；再读无需回写', () => {
    writeFileSync(file, JSON.stringify([race({ stage: 'done', outcome: 'delivered', delivered: true })]));
    const first = mk().load(ALIVE);
    expect(first.groups).toHaveLength(1);
    expect(first.needsWrite).toBe(true);

    mk().save(first.groups);
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { schemaVersion: number; races: unknown[] };
    expect(onDisk.schemaVersion).toBe(RACES_FILE_VERSION);
    expect(onDisk.races).toHaveLength(1);

    const second = mk().load(ALIVE);
    expect(second.needsWrite).toBe(false);
    expect(second.groups[0]?.id).toBe('r1');
  });

  it('更高版本文件：拒绝加载，且 save 不会把它冲掉（旧程序不覆盖新数据）', () => {
    const newer = JSON.stringify({ schemaVersion: RACES_FILE_VERSION + 1, races: [{ id: 'future' }], extra: 'keep' });
    writeFileSync(file, newer);
    const repo = mk();
    expect(repo.load(ALIVE).groups).toEqual([]);
    repo.save([race({ stage: 'planning' })]);
    expect(readFileSync(file, 'utf8')).toBe(newer);
  });

  it('文件不存在：空起步、无需回写；损坏文件：空起步不抛', () => {
    expect(mk().load(ALIVE)).toEqual({ groups: [], needsWrite: false });
    writeFileSync(file, '{not json');
    const corrupted = mk();
    expect(corrupted.load(ALIVE)).toEqual({ groups: [], needsWrite: false, loadError: true });
    corrupted.save([race({ stage: 'planning' })]);
    expect(readFileSync(file, 'utf8')).toBe('{not json');
  });

  it('载入期引擎归一要求回写', () => {
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, races: [{ ...race({ stage: 'done' }), roles: { builder: { engine: 'omp-rpc', modelId: 'x' } } }] }));
    const r = mk().load(ALIVE);
    expect(r.needsWrite).toBe(true);
    expect(r.groups[0]?.roles.builder?.engine).toBe('omp');
  });
});
