/**
 * 加载期收敛：赛马结果卡的交付态对齐 + 同 raceId 去重（healRaceResultCards）。
 *
 * 本用例走**真实加载链路**（写快照 → 新建实例 → getMessages 触发 load →
 * reconcile），而不是直接调内部函数 —— 本仓对「接了但没生效」有明确先例
 *（见 usageInputNormalization.wiring.test.ts）：读源码字符串证明不了真被挂上。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';

import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-raceheal-'));
  dirs.push(state.dir);
  // messages/ 由 MessageStore 惰性创建；预置历史快照要先建目录。
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
});

function makeSM(): SessionManager {
  const sm = new SessionManager(
    { get: () => ({ cnyRate: 7.2, errorRetry: { enabled: false }, notifications: {}, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id, engine, title: id, cwd: '', chatMode: 'chat',
    modelId: 'deepseek-chat', permissionMode: 'default', planMode: false,
    status: 'idle', createdAt: 1, updatedAt: 1, pinned: false,
  } as SessionMeta;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, engine),
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

/** 权威赛马（只给收敛用到的字段）。 */
function race(over: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-1',
    stage: 'done',
    delivered: true,
    outcome: 'overridden',
    auditOverridden: true,
    audit: { passed: false, issues: [] },
    repairRound: 3,
    maxRepairRounds: 3,
    finalPlanVersion: 1,
    finalPlan: '# 方案\n步骤一',
    ...over,
  } as RaceGroup;
}

function card(over: Partial<Extract<UnifiedMessage, { kind: 'user' }>['raceResult']> = {}, id = 'card-1'): UnifiedMessage {
  return {
    kind: 'user',
    id,
    turnId: 1,
    createdAt: 1,
    text: [
      '以下是刚完成的方案赛马结果，请阅读了解，后续我会就方案提问：',
      '',
      '【任务】\n把闪烁修掉',
      '',
      '【最终方案 v1】\n# 方案\n步骤一',
      '',
      '【执行结果】审计未通过 · 修复 3 轮 · 未交付',
    ].join('\n'),
    raceResult: {
      raceId: 'race-1',
      prompt: '把闪烁修掉',
      finalPlan: '# 方案\n步骤一',
      version: 1,
      delivered: false,
      auditPassed: false,
      repairRound: 3,
      ...over,
    },
  };
}

const body = (id = 'body-1'): UnifiedMessage => ({
  kind: 'text', id, turnId: 1, text: '助手正文', streaming: false, createdAt: 2,
});

/** 把一份历史写进快照文件，再用新实例 + lookup 走真实加载路径读回。 */
function loadWith(
  msgs: UnifiedMessage[],
  lookup: (raceId: string) => RaceGroup | undefined,
): UnifiedMessage[] {
  writeFileSync(join(state.dir, 'messages', 's1.json'), JSON.stringify(msgs), 'utf8');
  const sm = makeSM();
  injectSession(sm, 's1', 'claude');
  sm.setRaceLookup(lookup);
  return sm.getMessages('s1');
}

const diskOf = () => JSON.parse(readFileSync(join(state.dir, 'messages', 's1.json'), 'utf8')) as UnifiedMessage[];

/** 触发全量快照落盘（flush 只写 journal；.json 由 snapshot 产出）。 */
const snapshotOf = (sm: SessionManager, id: string): Promise<void> =>
  (sm as unknown as { messageStore: { snapshot: (s: string, o?: { awaitFresh?: boolean }) => Promise<void> } })
    .messageStore.snapshot(id, { awaitFresh: true });

describe('healRaceResultCards（加载期收敛）', () => {
  it('★ 陈旧卡 + 权威 overridden ⇒ 交付字段与正文尾行双对齐', () => {
    const out = loadWith([card()], (id) => (id === 'race-1' ? race() : undefined));
    const m = out[0] as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(m.raceResult).toMatchObject({ delivered: true, overridden: true });
    expect(m.text).toContain('【执行结果】审计未通过 · 修复 3 轮 · 已交付（人工放行）');
  });

  it('★ 同 raceId 两张卡 ⇒ 去重只留与权威一致的那张，其它消息原样保留', () => {
    const out = loadWith([card({}, 'old-1'), body(), card({ delivered: true, overridden: true }, 'new-1')], (id) =>
      id === 'race-1' ? race() : undefined,
    );
    expect(out.map((m) => m.id)).toEqual(['body-1', 'new-1']);
  });

  it('★ race 不在权威表 ⇒ 不改、不标脏（原样返回同一数组引用）', () => {
    const msgs = [card()];
    const out = loadWith(msgs, () => undefined);
    expect(out).toEqual(msgs);
    expect((out[0] as Extract<UnifiedMessage, { kind: 'user' }>).raceResult?.delivered).toBe(false);
  });

  it('★ lookup 缺失（未注入）⇒ 不改、不标脏', () => {
    writeFileSync(join(state.dir, 'messages', 's1.json'), JSON.stringify([card()]), 'utf8');
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const out = sm.getMessages('s1');
    expect((out[0] as Extract<UnifiedMessage, { kind: 'user' }>).raceResult?.delivered).toBe(false);
  });

  it('★ 幂等：已对齐的卡再次加载不再标脏（磁盘字节不变）', async () => {
    const lookup = (id: string): RaceGroup | undefined => (id === 'race-1' ? race() : undefined);
    // 第一次加载：陈旧卡 → 收敛改写 → 快照落盘。
    writeFileSync(join(state.dir, 'messages', 's1.json'), JSON.stringify([card()]), 'utf8');
    const sm1 = makeSM();
    injectSession(sm1, 's1', 'claude');
    sm1.setRaceLookup(lookup);
    expect((sm1.getMessages('s1')[0] as Extract<UnifiedMessage, { kind: 'user' }>).raceResult?.delivered).toBe(true);
    await snapshotOf(sm1, 's1');
    const before = readFileSync(join(state.dir, 'messages', 's1.json'), 'utf8');
    expect(before).toContain('已交付（人工放行）');

    // 第二次加载：内容已一致 ⇒ 收敛不得再改任何字节。
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'claude');
    sm2.setRaceLookup(lookup);
    const out = sm2.getMessages('s1');
    expect((out[0] as Extract<UnifiedMessage, { kind: 'user' }>).raceResult?.delivered).toBe(true);
    // 未标脏 ⇒ snapshot 提前返回 ⇒ 磁盘字节逐字节不变。
    await snapshotOf(sm2, 's1');
    expect(readFileSync(join(state.dir, 'messages', 's1.json'), 'utf8')).toBe(before);
  });

  it('★ 多实例纯净性：两个实例各用各的 lookup，不串味（防模块级单例退化）', () => {
    // 同一份磁盘数据，两个实例给不同权威态 —— 收敛结果必须各自独立。
    const msgs = [card()];
    const overridden = loadWith(msgs, (id) => (id === 'race-1' ? race() : undefined));
    expect((overridden[0] as Extract<UnifiedMessage, { kind: 'user' }>).raceResult?.delivered).toBe(true);

    writeFileSync(join(state.dir, 'messages', 's1.json'), JSON.stringify(msgs), 'utf8');
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'claude');
    // 第二个实例：权威是「未交付」的终局态（预算耗尽），不该被上一实例的 lookup 污染。
    sm2.setRaceLookup((id) =>
      id === 'race-1' ? race({ delivered: false, outcome: 'undelivered', auditOverridden: undefined }) : undefined,
    );
    const out2 = sm2.getMessages('s1');
    expect((out2[0] as Extract<UnifiedMessage, { kind: 'user' }>).raceResult?.delivered).toBe(false);
  });

  it('未终结的赛马（无 outcome）不动卡片', () => {
    const out = loadWith([card()], (id) =>
      id === 'race-1' ? race({ stage: 'auditing', delivered: undefined, outcome: undefined }) : undefined,
    );
    expect((out[0] as Extract<UnifiedMessage, { kind: 'user' }>).raceResult?.delivered).toBe(false);
  });

  it('旧盘数据无 outcome 字段 ⇒ 走 raceOutcome 回落派生（不直读 delivered）', () => {
    // 旧数据形态：无 outcome，但 delivered+auditOverridden 齐备 ⇒ 应为 overridden。
    const legacy = race({ outcome: undefined, delivered: true, auditOverridden: true });
    const out = loadWith([card()], (id) => (id === 'race-1' ? legacy : undefined));
    const m = out[0] as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(m.raceResult?.delivered).toBe(true);
    expect(m.raceResult?.overridden).toBe(true);
    expect(m.text).toContain('已交付（人工放行）');
  });
});

describe('healRaceResultCards 落盘', () => {
  it('收敛结果随下次快照落地（读路径不回写，但脏标记生效）', async () => {
    writeFileSync(join(state.dir, 'messages', 's1.json'), JSON.stringify([card()]), 'utf8');
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    sm.setRaceLookup((id) => (id === 'race-1' ? race() : undefined));
    // 加载即收敛（内存已对齐），但**读路径不写盘** —— 磁盘仍是旧的。
    expect((sm.getMessages('s1')[0] as Extract<UnifiedMessage, { kind: 'user' }>).raceResult?.delivered).toBe(true);
    expect(readFileSync(join(state.dir, 'messages', 's1.json'), 'utf8')).not.toContain('已交付（人工放行）');
    // 下次快照把收敛结果固化。
    await snapshotOf(sm, 's1');
    const disk = diskOf().find((m) => m.id === 'card-1') as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(disk.raceResult?.delivered).toBe(true);
  });
});
