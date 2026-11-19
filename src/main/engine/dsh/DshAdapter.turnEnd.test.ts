/**
 * dsh turn/end 终止原因映射回归。
 *
 * 0.2.x 起 `TurnEndReasonMap` 多了 `forked`：只由 **fork 种子收口**写入
 * （源会话在 fork 边界仍未收尾的回合，见 dsh `session/src/fork.ts`），实时
 * 回合永不发它。它若落进 `stopReasonOf` 的 default 分支，每次 fork 会话回放
 * 都会记一条 `turn/end:unknown-reason` —— 真实协议漂移反而被噪声淹没。
 *
 * 走**真实 wire 帧 → normalizeFollowItem → stopReasonOf** 的链路；对照用例
 * 用未登记原因（真漂移）证明「不记审计」那条断言不是空断言。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PermissionMode } from '@shared/types';

import { compatAudit } from '../compatAudit';
import { DshAdapter } from './DshAdapter';
import { decodeDshNormalizedEvent } from './dshWireDecoder';
import { normalizeFollowItem, type DshNormalizedEvent } from './protocol';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
const adapters: DshAdapter[] = [];

/** 原始 SessionWireEvent 帧（`{type:'event', event:{type, seq, time, data}}`）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

function makeAdapter(): DshAdapter {
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new FakeDshHost(),
    () => undefined,
  );
  adapters.push(adapter);
  return adapter;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const a of adapters.splice(0)) void a.dispose();
});

/** 直达私有判据（与同目录其余 DshAdapter 单测同一接缝写法）。 */
function stopReason(adapter: DshAdapter, evt: DshNormalizedEvent): string {
  if (evt.kind !== 'turnEnd') throw new Error(`expected turnEnd, got ${evt.kind}`);
  return dshAdapterSeam(adapter).stopReasonOf(evt);
}

function turnEnd(seq: number, reason: unknown): DshNormalizedEvent | null {
  return normalizeFollowItem('app-ses1', wire('turn/end', seq, { turn: 1, reason }));
}

describe('dsh turn/end 原因映射', () => {
  it('★ forked（fork 种子收口）按正常收尾，且不记 unknown-reason 审计', () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const evt = turnEnd(2, { kind: 'forked' });
    expect(evt).toMatchObject({ kind: 'turnEnd', reason: 'forked' });

    expect(stopReason(makeAdapter(), evt!)).toBe('end_turn');
    expect(audit.mock.calls.some(([, , detail]) => detail === 'turn/end:unknown-reason')).toBe(false);
  });

  it('对照：未登记的终止原因仍按正常收尾但必须记审计（证明上一条不是空断言）', () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const evt = turnEnd(2, { kind: 'ghost' });
    expect(evt).toMatchObject({ kind: 'turnEnd', reason: 'unknown' });

    expect(stopReason(makeAdapter(), evt!)).toBe('end_turn');
    expect(audit).toHaveBeenCalledWith('dsh', 'unknown-event', 'turn/end:unknown-reason', expect.anything());
  });

  it('前序回合已报错时 forked 仍判 error（不把失败洗成正常完成）', () => {
    const adapter = makeAdapter();
    // 种子里先出现一条失败回合（errorMessage 置位 turnHadError），随后的 forked
    // 收口必须沿用失败语义；改成恒 end_turn 即让这条用例红。
    const errored = turnEnd(1, { kind: 'error', error: { message: 'provider exploded' } });
    expect(errored).toMatchObject({ kind: 'turnEnd', reason: 'error' });
    dshAdapterSeam(adapter).onEvent(errored!);

    const evt = turnEnd(2, { kind: 'forked' });
    expect(evt).toMatchObject({ kind: 'turnEnd', reason: 'forked' });
    expect(stopReason(adapter, evt!)).toBe('error');
  });

  it('CONTENT_REFUSED 透传结构化 errorCode 至事件流与解码器（v0.2.2-rc.3+ 安全拒答）', () => {
    const evt = turnEnd(1, {
      kind: 'error',
      error: {
        code: 'CONTENT_REFUSED',
        message: 'DeepSeek refused to answer under its content safety review.',
      },
    });
    expect(evt).toMatchObject({
      kind: 'turnEnd',
      reason: 'error',
      errorCode: 'CONTENT_REFUSED',
    });

    const frames = decodeDshNormalizedEvent(evt!, { turnId: 1 });
    expect(frames).toContainEqual({
      kind: 'error',
      turnId: 1,
      source: 'provider',
      code: 'CONTENT_REFUSED',
      message: 'DeepSeek refused to answer under its content safety review.',
    });

    const events: unknown[] = [];
    const adapter = new DshAdapter(
      { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
      new FakeDshHost(),
      (e) => events.push(e),
    );
    adapters.push(adapter);
    const seam = dshAdapterSeam(adapter);
    seam.onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    seam.onEvent(evt!);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'error',
        source: 'provider',
        code: 'CONTENT_REFUSED',
        message: 'DeepSeek refused to answer under its content safety review.',
      }),
    );
  });
});

describe('dsh 多回合序号防串、错位 usage 入携带池与 hostExit 终态保真', () => {
  it('★ 活跃 turn 1 期间忽略过期 turnStart(turn=2) 与 turnEnd(turn=99)，错位 assistantSettled 用量进 takeBackgroundUsage', () => {
    const events: unknown[] = [];
    const adapter = new DshAdapter(
      { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
      new FakeDshHost(),
      (e) => events.push(e),
    );
    adapters.push(adapter);
    const seam = dshAdapterSeam(adapter);

    seam.onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    seam.onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 2 });
    seam.onEvent({ kind: 'turnEnd', sessionId: 'ses1', turn: 99, reason: 'completed' });
    expect(events.some((e) => (e as { type?: string }).type === 'turn.ended')).toBe(false);

    seam.onEvent({
      kind: 'assistantSettled',
      sessionId: 'ses1',
      turn: 99,
      step: 1,
      text: '',
      thinking: '',
      usage: { input: 200, output: 20, reasoning: 0, cacheRead: 10, cacheWrite: 0 },
    });
    seam.onEvent({
      kind: 'assistantSettled',
      sessionId: 'ses1',
      turn: 1,
      step: 1,
      text: 'ok',
      thinking: '',
      usage: { input: 50, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    });
    seam.onEvent({ kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'completed' });

    const ended = events.filter((e) => (e as { type?: string }).type === 'turn.ended') as Array<{ usage?: { inputTokens?: number; outputTokens?: number } }>;
    expect(ended).toHaveLength(1);
    expect(ended[0]?.usage).toMatchObject({ inputTokens: 50, outputTokens: 5 });
    expect(adapter.takeBackgroundUsage()).toMatchObject({ inputTokens: 210, cachedInputTokens: 10, outputTokens: 20, apiCalls: 1 });
  });

  it('★ prompt 在途时 host.onExit：finally 不得把 error 覆写成 idle', async () => {
    class ExitHost extends FakeDshHost {
      exitCb?: () => void;
      override onExit(fn: () => void): () => void {
        this.exitCb = fn;
        return super.onExit(fn);
      }
    }
    vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { method?: string; payload?: { args?: { request?: { sessionId?: string } } } };
      const u = String(url);
      const m = req.method ?? (u.includes('session/projections') ? 'session/projections' : '');
      const result = m === 'session/projections'
        ? { ok: true, value: null }
        : m === 'session/create'
          ? { ok: true, value: { sessionId: req.payload?.args?.request?.sessionId ?? 'app-ses1', agentPreset: 'standard' } }
          : { ok: true, value: { accepted: true } };
      return new Response(JSON.stringify({ type: 'server-response', rpcId: 'x', result }), { status: 200 });
    });
    const host = new ExitHost();
    const events: Array<{ type: string; status?: string; stopReason?: string }> = [];
    const adapter = new DshAdapter(
      { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
      host,
      (e) => events.push(e as { type: string; status?: string; stopReason?: string }),
    );
    adapters.push(adapter);
    await adapter.start();

    const p = adapter.prompt('hi');
    for (let i = 0; i < 40 && !events.some((e) => e.type === 'turn.started'); i += 1) {
      await new Promise<void>((r) => setTimeout(r, 5));
    }
    host.exitCb?.();
    await p;

    expect(events.filter((e) => e.type === 'turn.ended').at(-1)?.stopReason).toBe('error');
    const statuses = events.filter((e) => e.type === 'session.status').map((e) => e.status);
    expect(statuses.at(-1)).toBe('error');
  });
});
