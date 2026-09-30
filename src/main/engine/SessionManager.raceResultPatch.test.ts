/**
 * SessionManager.patchRaceResultCard —— 赛马结果卡交付态翻案（人工放行）。
 *
 * 事故现场（2026-09-30 用户报障「人工放行后顶部赛马卡还显示未交付」）：
 * 旧实现在**渲染层视图**里"合并"同 raceId 的卡，落库的仍是「未交付」——
 * 渲染层一重启就水合回旧态，导出/搜索/换引擎种子也读到自相矛盾的正文。
 * 本用例锚定：翻案必须发生在主进程权威库，且**不依赖会话空闲**。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  state.dir = mkdtempSync(join(tmpdir(), 'sm-racecard-'));
  dirs.push(state.dir);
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

function injectSession(sm: SessionManager, id: string, engine: EngineId, status: SessionMeta['status'] = 'idle'): void {
  const meta = { ...metaOf(id, engine), status };
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta,
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

const snapFile = (id: string) => join(state.dir, 'messages', `${id}.json`);

/** 渲染层 target 桩：分别收「引擎事件批」与「赛马卡翻案推送」。 */
function attachTarget(sm: SessionManager): { batches: unknown[][]; patched: unknown[] } {
  const sink = { batches: [] as unknown[][], patched: [] as unknown[] };
  (sm as unknown as { attach: (t: unknown) => void }).attach({
    isDestroyed: () => false,
    send: (ch: string, payload: unknown) => {
      if (ch === 'session:race-result-patched') sink.patched.push(payload);
      else sink.batches.push(payload as unknown[]);
    },
  });
  return sink;
}

/** 直写一条消息进权威库（模拟历史落库）。 */
function seed(sm: SessionManager, sessionId: string, msg: UnifiedMessage): void {
  (sm as unknown as { messageStore: { append: (s: string, m: UnifiedMessage) => void } }).messageStore.append(sessionId, msg);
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

const overrideDelivery = {
  delivered: true,
  overridden: true,
  auditPassed: false,
  repairRound: 3,
  version: 1,
  finalPlan: '# 方案\n步骤一',
};

describe('patchRaceResultCard（人工放行翻案）', () => {
  it('★ 按 raceId 命中并就地改写交付字段 + 正文尾行', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    seed(sm, 's1', card());
    const ok = await sm.patchRaceResultCard({ sessionId: 's1', raceId: 'race-1', delivery: overrideDelivery });
    expect(ok).toBe(true);
    const m = sm.getMessages('s1')[0] as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(m.raceResult).toMatchObject({ delivered: true, overridden: true });
    expect(m.text).toContain('【执行结果】审计未通过 · 修复 3 轮 · 已交付（人工放行）');
    expect(m.text).not.toContain('· 未交付');
  });

  it('★ await 返回 ⇒ .json 快照已含该变更（同 markPlanImplemented 的可观测契约）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    seed(sm, 's1', card());
    await sm.patchRaceResultCard({ sessionId: 's1', raceId: 'race-1', delivery: overrideDelivery });
    const onDisk = JSON.parse(readFileSync(snapFile('s1'), 'utf8')) as UnifiedMessage[];
    const diskCard = onDisk.find((m) => m.id === 'card-1') as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(diskCard.raceResult?.delivered).toBe(true);
    expect(diskCard.text).toContain('已交付（人工放行）');
  });

  it('★ 宿主会话 running 时仍能翻案（纯元数据直写，不需要会话空闲）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', 'running');
    seed(sm, 's1', card());
    await expect(
      sm.patchRaceResultCard({ sessionId: 's1', raceId: 'race-1', delivery: overrideDelivery }),
    ).resolves.toBe(true);
    const m = sm.getMessages('s1')[0] as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(m.raceResult?.delivered).toBe(true);
  });

  it('无该 raceId 的卡 → false（调用方据此走首次交付路径）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    seed(sm, 's1', card({ raceId: 'other-race' }));
    await expect(
      sm.patchRaceResultCard({ sessionId: 's1', raceId: 'race-1', delivery: overrideDelivery }),
    ).resolves.toBe(false);
  });

  it('★ 同 raceId 两张卡 → 去重只留与权威一致的那张，且不碰其它消息', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    seed(sm, 's1', card({}, 'old-1'));
    seed(sm, 's1', { kind: 'text', id: 'body-1', turnId: 1, text: '助手正文', streaming: false, createdAt: 2 });
    seed(sm, 's1', card({ delivered: true, overridden: true }, 'new-1'));
    const ok = await sm.patchRaceResultCard({ sessionId: 's1', raceId: 'race-1', delivery: overrideDelivery });
    expect(ok).toBe(true);
    const ids = sm.getMessages('s1').map((m) => m.id);
    // 与权威态一致的 new-1 留下，被取代的 old-1 删除；助手正文原样保留。
    expect(ids).toEqual(['body-1', 'new-1']);
  });

  it('★ 推送 session:race-result-patched，携带改写后的整条消息与被删 id', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const sink = attachTarget(sm);
    seed(sm, 's1', card({}, 'old-1'));
    seed(sm, 's1', card({ delivered: true, overridden: true }, 'new-1'));
    await sm.patchRaceResultCard({ sessionId: 's1', raceId: 'race-1', delivery: overrideDelivery });
    expect(sink.patched).toHaveLength(1);
    expect(sink.patched[0]).toMatchObject({
      sessionId: 's1',
      message: { id: 'new-1' },
      removedIds: ['old-1'],
    });
  });

  it('幂等：重复翻案不改变结果、不再删任何卡', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    seed(sm, 's1', card());
    await sm.patchRaceResultCard({ sessionId: 's1', raceId: 'race-1', delivery: overrideDelivery });
    const first = JSON.stringify(sm.getMessages('s1'));
    await sm.patchRaceResultCard({ sessionId: 's1', raceId: 'race-1', delivery: overrideDelivery });
    expect(JSON.stringify(sm.getMessages('s1'))).toBe(first);
  });
});
