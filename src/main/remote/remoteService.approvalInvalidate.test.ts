/**
 * RemoteService — permission.request / permission.resolved 触发手机端 session.invalidate 回归：
 *  1) 可见会话收到新 permission.request → 推 approval.new 与 session.invalidate；
 *     打开中的同 id 重放（duplicateSurface）不重复推 session.invalidate；
 *     已决卡（recentlyResolved）的同 id 重放被挡下，不推 approval.new 也不推 session.invalidate；
 *  2) 可见会话收到 permission.resolved → 推 approval.resolved 与 session.invalidate，
 *     使手机端立即拉取已答 ask_user 回显卡（含选项或 Other: 原文），不必等 turn.ended；
 *  3) sidechat 会话不推 approval.new / approval.resolved，但仍推 session.invalidate；
 *     archived 会话不推 approval.* 也不推 session.invalidate。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../engine/claude/resolveClaude', () => ({
  readClaudeAliasModelMap: () => ({}),
}));

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

function meta(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'antigravity',
    modelId: 'gemini-4-hydrogen',
    permissionMode: 'yolo',
    planMode: false,
    archived: false,
    sidechat: false,
    ...overrides,
  } as unknown as SessionMeta;
}

function makeService(metas: SessionMeta[]): {
  svc: RemoteService;
  pushed: Array<{ method: string; params: unknown }>;
  markReadForRequest: ReturnType<typeof vi.fn>;
} {
  const markReadForRequest = vi.fn();
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => metas,
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: { markReadForRequest } as unknown as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  const pushed: Array<{ method: string; params: unknown }> = [];
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    pushed.push({ method, params });
  };
  return { svc, pushed, markReadForRequest };
}

function env(sessionId: string, event: EngineEventEnvelope['event']): EngineEventEnvelope {
  return { sessionId, ts: Date.now(), event };
}

function askRequest(requestId: string, extra: Record<string, unknown> = {}): EngineEventEnvelope['event'] {
  return {
    type: 'permission.request',
    turnId: 1,
    requestId,
    isQuestion: true,
    title: '选择操作',
    options: [
      { optionId: '1', name: '选项 1', kind: 'allow_once' },
      { optionId: 'skip', name: '跳过', kind: 'reject_once' },
    ],
    ...extra,
  } as EngineEventEnvelope['event'];
}

describe('RemoteService permission.request / permission.resolved session.invalidate', () => {
  it('可见会话：新卡推 approval.new + session.invalidate，打开中重放与已决重放不重复推 invalidate，合法 reopen 推 invalidate', () => {
    const { svc, pushed } = makeService([meta('s1')]);

    svc.ingestEngineEvents([env('s1', askRequest('req-1'))]);
    expect(pushed.filter((p) => p.method === 'approval.new')).toHaveLength(1);
    expect(pushed.filter((p) => p.method === 'session.invalidate')).toEqual([
      { method: 'session.invalidate', params: { sessionId: 's1' } },
    ]);

    pushed.length = 0;
    // 打开中的同 requestId 重放（duplicateSurface=true）：原位升级 approval.new，但不重复推 session.invalidate
    svc.ingestEngineEvents([env('s1', askRequest('req-1', { background: true }))]);
    expect(pushed.filter((p) => p.method === 'approval.new')).toHaveLength(1);
    expect(pushed.filter((p) => p.method === 'session.invalidate')).toHaveLength(0);

    pushed.length = 0;
    // 作答收卡：推 approval.resolved + session.invalidate
    svc.ingestEngineEvents([
      env('s1', { type: 'permission.resolved', requestId: 'req-1', optionId: '1' }),
    ]);
    expect(pushed.filter((p) => p.method === 'approval.resolved')).toEqual([
      { method: 'approval.resolved', params: { sessionId: 's1', requestId: 'req-1', optionId: '1' } },
    ]);
    expect(pushed.filter((p) => p.method === 'session.invalidate')).toEqual([
      { method: 'session.invalidate', params: { sessionId: 's1' } },
    ]);

    pushed.length = 0;
    // 已决卡的普通重放被 recentlyResolved 拦截：既不推 approval.new，也不推 session.invalidate
    svc.ingestEngineEvents([env('s1', askRequest('req-1'))]);
    expect(pushed.filter((p) => p.method === 'approval.new')).toHaveLength(0);
    expect(pushed.filter((p) => p.method === 'session.invalidate')).toHaveLength(0);

    pushed.length = 0;
    // 合法「返回上一题」reopen=true：重新出卡并推 session.invalidate
    svc.ingestEngineEvents([env('s1', askRequest('req-1', { reopen: true }))]);
    expect(pushed.filter((p) => p.method === 'approval.new')).toHaveLength(1);
    expect(pushed.filter((p) => p.method === 'session.invalidate')).toEqual([
      { method: 'session.invalidate', params: { sessionId: 's1' } },
    ]);
  });

  it('可见会话自由文本作答收卡立即推 approval.resolved 与 session.invalidate 刷新回显卡', () => {
    const { svc, pushed, markReadForRequest } = makeService([meta('s1')]);

    svc.ingestEngineEvents([env('s1', askRequest('req-free'))]);
    pushed.length = 0;

    svc.ingestEngineEvents([
      env('s1', { type: 'permission.resolved', requestId: 'req-free', note: '自定义回答' }),
    ]);
    expect(markReadForRequest).toHaveBeenCalledWith('s1', 'req-free');
    expect(pushed.filter((p) => p.method === 'approval.resolved')).toEqual([
      { method: 'approval.resolved', params: { sessionId: 's1', requestId: 'req-free', optionId: undefined } },
    ]);
    expect(pushed.filter((p) => p.method === 'session.invalidate')).toEqual([
      { method: 'session.invalidate', params: { sessionId: 's1' } },
    ]);
  });

  it('sidechat 会话不推 approval.new/resolved，但在 permission.request 与 permission.resolved 仍推 session.invalidate；archived 会话全静默', () => {
    const { svc, pushed } = makeService([
      meta('sc1', { sidechat: true }),
      meta('ar1', { archived: true }),
    ]);

    svc.ingestEngineEvents([
      env('sc1', askRequest('req-sc')),
      env('sc1', { type: 'permission.resolved', requestId: 'req-sc', optionId: '1' }),
    ]);
    expect(pushed.filter((p) => p.method === 'approval.new' || p.method === 'approval.resolved')).toHaveLength(0);
    expect(pushed.filter((p) => p.method === 'session.invalidate')).toEqual([
      { method: 'session.invalidate', params: { sessionId: 'sc1' } },
      { method: 'session.invalidate', params: { sessionId: 'sc1' } },
    ]);

    pushed.length = 0;
    svc.ingestEngineEvents([
      env('ar1', askRequest('req-ar')),
      env('ar1', { type: 'permission.resolved', requestId: 'req-ar', optionId: '1' }),
    ]);
    expect(pushed).toHaveLength(0);
  });
});
