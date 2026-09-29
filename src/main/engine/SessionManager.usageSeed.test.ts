/**
 * SessionManager 恢复会话用量种子（seedUsageOnStart / usageSnapshotFor）测试 ——
 * 不启动 Electron，直接实例化 SessionManager（tmp userData）。验证：
 * 恢复启动时无在册快照即从消息库最后一条 turn_end 合成 usage.update 种子帧
 * （origin 'resume-seed'，不参与满窗降切）；有快照不盖；远端投影回落同源。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-usage-seed-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, id: string, engine: EngineId, metaPatch?: Partial<SessionMeta>): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: {
      id,
      engine,
      title: id,
      cwd: '',
      chatMode: 'chat',
      modelId: 'deepseek-chat',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      ...metaPatch,
    } as SessionMeta,
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

function turnEnd(contextUsed: number, turnId: number): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `te-${turnId}`,
    turnId,
    stopReason: 'end_turn',
    usage: { inputTokens: contextUsed, outputTokens: 10, contextUsed },
    createdAt: turnId,
  };
}

/** 私有成员结构视图（与 SessionManager 的 private 字段名逐个对应；
 *  不做交叉类型 —— private 字段会把交叉缩减成 never）。 */
type SMInternals = {
  seedUsageOnStart(s: { meta: SessionMeta }): void;
  saveMessages(id: string, msgs: UnifiedMessage[]): Promise<void>;
  forward(id: string, event: unknown): void;
  lastUsageSnapshot: Map<string, { used: number; size: number }>;
  sessions: Map<string, { meta: SessionMeta }>;
};

describe('SessionManager 恢复会话用量种子', () => {
  it('无在册快照时从最后一条 turn_end 合成 resume-seed 帧并转发', async () => {
    const sm = makeSM();
    const smx = sm as unknown as SMInternals;
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    await smx.saveMessages('s1', [turnEnd(12000, 1), turnEnd(45000, 2)]);
    const forward = vi.spyOn(smx, 'forward').mockImplementation(() => undefined);
    smx.seedUsageOnStart(smx.sessions.get('s1')!);
    expect(forward).toHaveBeenCalledWith('s1', { type: 'usage.update', used: 45000, size: 200000, origin: 'resume-seed' });
    expect(smx.lastUsageSnapshot.get('s1')).toEqual({ used: 45000, size: 200000 });
  });

  it('已有在册快照（本进程跑过回合）时不播种、不覆盖', async () => {
    const sm = makeSM();
    const smx = sm as unknown as SMInternals;
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    await smx.saveMessages('s1', [turnEnd(45000, 1)]);
    smx.lastUsageSnapshot.set('s1', { used: 60000, size: 200000 });
    const forward = vi.spyOn(smx, 'forward').mockImplementation(() => undefined);
    smx.seedUsageOnStart(smx.sessions.get('s1')!);
    expect(forward).not.toHaveBeenCalled();
    expect(smx.lastUsageSnapshot.get('s1')).toEqual({ used: 60000, size: 200000 });
  });

  it('无历史（全新会话）不播种', () => {
    const sm = makeSM();
    const smx = sm as unknown as SMInternals;
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    const forward = vi.spyOn(smx, 'forward').mockImplementation(() => undefined);
    smx.seedUsageOnStart(smx.sessions.get('s1')!);
    expect(forward).not.toHaveBeenCalled();
    expect(smx.lastUsageSnapshot.has('s1')).toBe(false);
  });

  it('usageSnapshotFor：在册快照优先，缺失回落消息库种子，无数据 undefined', async () => {
    const sm = makeSM();
    const smx = sm as unknown as SMInternals;
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    injectSession(sm, 's2', 'codex', { contextWindow: 128000 });
    injectSession(sm, 's3', 'codex', { contextWindow: 100000 });
    await smx.saveMessages('s1', [turnEnd(45000, 1)]);
    await smx.saveMessages('s2', [turnEnd(30000, 1)]);
    smx.lastUsageSnapshot.set('s1', { used: 88000, size: 200000 });
    expect(sm.usageSnapshotFor('s1')).toEqual({ used: 88000, size: 200000 }); // 在册优先
    expect(sm.usageSnapshotFor('s2')).toEqual({ used: 30000, size: 128000 }); // 种子回落
    expect(sm.usageSnapshotFor('s3')).toBeUndefined(); // 无历史
    expect(sm.usageSnapshotFor('missing')).toBeUndefined(); // 无会话
  });
});
