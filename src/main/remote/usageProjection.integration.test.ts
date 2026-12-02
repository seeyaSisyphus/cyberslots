/**
 * 上下文占用投影的**端到端闭环**（2026-09-20 手机端报障的复现与回归）。
 *
 * 报障：手机端点压缩后，输入框里的「上下文占用」卡仍停在压缩前的高位（卡片已显示释放）。
 *
 * 这条链有四个环，本用例把它们**真的连起来**（只有渲染层不在内）：
 *   ClaudeAdapter 发 `usage.update{used, size=0}`（适配器不知窗口）
 *     → `SessionManager.onEngineEvent` 用本会话已知窗口**补齐 size**（唯一知道窗口的层）
 *     → `forward` 合批 → `engineEventTap`
 *     → `RemoteService.ingestEngineEvents` 写 runtime 缓存并 push `session.runtime`
 *     → 手机端 `runtimeBySession[sid].usage`（ContextRing 数据源）
 *
 * 覆盖三种走向：
 *   ① 引擎报了窗口 → 原样投影；
 *   ② 引擎没报但有已知窗口 → **补齐后投影**（旧实现整条丢失 → 就是那次报障）；
 *   ③ 窗口完全未知 → **不下发**（不把 size=0 送进下游污染 chatStore/ContextRing）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => state.dir },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// 窗口解析器整模块替换：本用例关心的是「补齐/下发」的接线，不是解析源。
vi.mock('../engine/modelContextWindow', () => ({ resolveModelContextWindow: async () => 0 }));

import type { EngineAdapter } from '../engine/EngineAdapter';
import type { EngineEvent, SessionMeta } from '@shared/types';
import { summarizeMessages } from '@shared/usageSummary';
import { toRemoteMessages } from './settingsProjection';
import type { SessionRuntimeView } from '@shared/remote';
import { SessionManager } from '../engine/SessionManager';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

const SID = 's1';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'usage-proj-'));
  dirs.push(state.dir);
});

const META = {
  id: SID,
  engine: 'claude',
  modelId: 'sonnet',
  permissionMode: 'default',
  planMode: false,
  archived: false,
  sidechat: false,
} as unknown as SessionMeta;

/** 桩适配器：记录窗口下发（本链其余成员零调用）。 */
function stubAdapter(sink: number[]): EngineAdapter {
  return {
    setContextWindow: (size: number) => sink.push(size),
    dispose: async () => undefined,
  } as unknown as EngineAdapter;
}

function makeSessions(): { sm: SessionManager; windows: number[] } {
  const sm = new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  const windows: number[] = [];
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SID, {
    meta: META,
    adapter: stubAdapter(windows),
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
  return { sm, windows };
}

function makeRemote(usageSeed?: { used: number; size: number }): { svc: RemoteService; runtime: SessionRuntimeView[] } {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [META],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      // buildRuntimeView 同处读取判拒投影（ShadowGitPill 数据源）；本用例不涉判拒。
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => usageSeed,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  const runtime: SessionRuntimeView[] = [];
  (svc as unknown as { push: (m: string, p: unknown) => void }).push = (method, params) => {
    if (method === 'session.runtime') runtime.push((params as { runtime: SessionRuntimeView }).runtime);
  };
  return { svc, runtime };
}

describe('上下文占用：适配器 → SessionManager → 手机端 runtime 投影（端到端）', () => {
  /** 接好全链：engineEventTap → RemoteService.ingestEngineEvents。 */
  function wire(): { sm: SessionManager; runtime: SessionRuntimeView[]; windows: number[]; feed: (e: EngineEvent) => void } {
    const { sm, windows } = makeSessions();
    const { svc, runtime } = makeRemote();
    sm.domainEvents.onEnvelopeBatch((batch) => svc.ingestEngineEvents([...batch]));
    const internals = sm as unknown as { onEngineEvent: (s: string, e: EngineEvent) => void; flushBatch: () => void };
    const feed = (e: EngineEvent): void => {
      internals.onEngineEvent(SID, e);
      internals.flushBatch();
    };
    return { sm, runtime, windows, feed };
  }

  const usageOf = (runtime: SessionRuntimeView[]) => runtime.at(-1)?.usage;

  it('① 引擎报了窗口 → 原样投影到手机端', () => {
    const { runtime, feed } = wire();
    feed({ type: 'usage.update', used: 794_600, size: 1_000_000 });
    expect(usageOf(runtime)).toEqual({ used: 794_600, size: 1_000_000 });
  });

  it('★② 压缩回灌（引擎只知 used、size=0）→ 补齐窗口后投影（旧实现在此整条丢失 → 报障）', () => {
    const { runtime, feed, windows } = wire();
    feed({ type: 'usage.update', used: 794_600, size: 1_000_000 }); // 窗口已知
    expect(usageOf(runtime)).toEqual({ used: 794_600, size: 1_000_000 });
    // 压缩后：适配器发 size=0（它不知窗口），必须被补齐后到达手机端
    feed({ type: 'usage.update', used: 11_900, size: 0 });
    expect(usageOf(runtime)).toEqual({ used: 11_900, size: 1_000_000 });
    // 并顺手把窗口补给了适配器（重建后自愈，见 SessionManager 的 usage.update 分支）
    expect(windows).toContain(1_000_000);
  });

  it('③ 窗口完全未知 → 不下发 size=0 的帧（防污染下游），但仍记下 used', () => {
    const { runtime, feed } = wire();
    feed({ type: 'usage.update', used: 11_900, size: 0 });
    expect(runtime.some((r) => r.usage !== undefined)).toBe(false);
  });

  it('④ 引擎报了窗口就照用（不被已知窗口覆盖）', () => {
    const { runtime, feed } = wire();
    feed({ type: 'usage.update', used: 794_600, size: 1_000_000 });
    feed({ type: 'usage.update', used: 5_000, size: 200_000 });
    expect(usageOf(runtime)).toEqual({ used: 5_000, size: 200_000 });
  });

  it('⑤ 无事件冷态：buildRuntimeView 回落 SessionManager 种子（恢复会话免跑回合）；事件到达后事件优先', () => {
    const { svc } = makeRemote({ used: 45_000, size: 200_000 });
    // 无 usage.update 事件：回落种子（手机端冷连接即见占用）。
    expect(svc.buildRuntimeView(META).usage).toEqual({ used: 45_000, size: 200_000 });
    // 事件到达后：事件值（更新鲜）优先于种子。
    svc.ingestEngineEvents([{ sessionId: SID, event: { type: 'usage.update', used: 60_000, size: 200_000 }, ts: Date.now() }]);
    expect(svc.buildRuntimeView(META).usage).toEqual({ used: 60_000, size: 200_000 });
  });

  it('⑥ 远程消息投影保留 permission/ask_user 的 toolCallId/resolvedAt 与 usage.toolCalls，保证双端 llmMs / t/s / toolCalls 一致', () => {
    const t0 = 1_700_000_000_000;
    const desktopMsgs = [
      { kind: 'user' as const, id: 'u-1', turnId: 1, text: 'run', createdAt: t0 },
      {
        kind: 'tool_call' as const,
        id: 'tc-1',
        turnId: 1,
        toolCallId: 'tc-1',
        title: 'bash',
        toolKind: 'execute' as const,
        status: 'completed' as const,
        durationMs: 3_000,
        createdAt: t0 + 1_000,
      },
      // 工具内嵌审批：带 toolCallId，不重复计入 standaloneWaitMs
      {
        kind: 'permission' as const,
        id: 'perm-1',
        turnId: 1,
        requestId: 'req-1',
        toolCallId: 'tc-1',
        title: 'Approve',
        options: [],
        answeredOptionId: 'yes',
        createdAt: t0 + 1_500,
        resolvedAt: t0 + 3_500,
      },
      // 独立提问：必须保留 resolvedAt 才扣出 4_000ms standaloneWaitMs
      {
        kind: 'ask_user' as const,
        id: 'ask-1',
        turnId: 1,
        requestId: 'req-ask',
        question: 'Continue?',
        options: [],
        answeredOptionId: 'yes',
        createdAt: t0 + 5_000,
        resolvedAt: t0 + 9_000,
      },
      {
        kind: 'turn_end' as const,
        id: 'te-1',
        turnId: 1,
        stopReason: 'end_turn',
        durationMs: 12_000,
        createdAt: t0 + 12_000,
        usage: { inputTokens: 100, outputTokens: 250, apiCalls: 2, toolCalls: 4 },
      },
    ];
    const remoteMsgs = toRemoteMessages(desktopMsgs);
    const desktopSummary = summarizeMessages(desktopMsgs);
    const remoteSummary = summarizeMessages(remoteMsgs);
    expect(remoteSummary.llmMs).toBe(desktopSummary.llmMs);
    expect(remoteSummary.toolMs).toBe(desktopSummary.toolMs);
    expect(remoteSummary.tokensPerSec).toBeCloseTo(desktopSummary.tokensPerSec!, 6);
    expect(remoteMsgs.at(-1)).toMatchObject({ kind: 'turn_end', usage: { toolCalls: 4 } });
  });
});
