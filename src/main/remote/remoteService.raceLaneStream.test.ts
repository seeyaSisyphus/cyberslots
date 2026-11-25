import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope, SessionMeta, UnifiedMessage } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { MAX_STREAM_ACCUMULATED_CHARS } from './laneStreamTracker';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import type { RpcCtx } from './rpcShared';

interface SentFrame {
  connId: string;
  method: string;
  params: Record<string, unknown>;
}

function makeRaceHarness(
  initialMsgs: Record<string, UnifiedMessage[]> = {},
  opts: {
    metaOverrides?: Partial<Record<string, Partial<SessionMeta>>>;
    onFlushBatchNow?: () => void;
  } = {},
) {
  const metas: SessionMeta[] = [
    {
      id: 'sess-normal',
      title: 'normal',
      engine: 'kimi',
      cwd: '/repo',
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      sidechat: false,
      ...(opts.metaOverrides?.['sess-normal'] ?? {}),
    } as SessionMeta,
    {
      id: 'sess-race-a',
      title: 'racerA',
      engine: 'kimi',
      cwd: '/repo',
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      sidechat: false,
      raceId: 'race-1',
      ...(opts.metaOverrides?.['sess-race-a'] ?? {}),
    } as SessionMeta,
    {
      id: 'sess-prejudge',
      title: 'preJudge',
      engine: 'claude',
      cwd: '/repo',
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      sidechat: false,
      raceId: 'race-1',
      ...(opts.metaOverrides?.['sess-prejudge'] ?? {}),
    } as SessionMeta,
  ];
  const msgMap = new Map<string, UnifiedMessage[]>(Object.entries(initialMsgs));
  const flushBatchNow = vi.fn(() => {
    opts.onFlushBatchNow?.();
  });
  const raceGroup = {
    id: 'race-1',
    parentSessionId: 'sess-normal',
    stage: 'planning',
    sessions: { racerA: 'sess-race-a', preJudge: 'sess-prejudge' },
    roles: { racerA: { engine: 'kimi', modelId: 'k2' } },
  };
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({
        language: 'zh',
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
      }),
      set: () => ({
        language: 'zh',
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
      }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => metas,
      getMessages: (id: string) => msgMap.get(id) ?? [],
      flushBatchNow,
      usageSnapshotFor: () => undefined,
      shadowRefusalFor: () => null,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: { list: () => [], markReadForRequest: vi.fn() } as unknown as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
    race: { get: (id: string) => (id === 'race-1' ? raceGroup : null) } as unknown as RemoteServiceDeps['race'],
  };

  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;

  const sent: SentFrame[] = [];
  const fakeLeg = {
    tag: 'r0',
    sendRaw: (frame: { conn?: string; rpc?: { method?: string; params?: Record<string, unknown> } }) => {
      if (frame.conn && frame.rpc?.method) {
        sent.push({ connId: `r0:${frame.conn}`, method: frame.rpc.method, params: frame.rpc.params ?? {} });
      }
    },
  };
  const conns = (svc as unknown as { conns: Map<string, unknown> }).conns;
  for (const raw of ['c1', 'c2']) {
    conns.set(`r0:${raw}`, {
      connId: `r0:${raw}`,
      rawConnId: raw,
      leg: fakeLeg,
      authed: true,
      deviceId: `dev-${raw}`,
      authFailures: 0,
      lastSeenAt: Date.now(),
      rate: { tokens: 90, lastAt: Date.now(), overLimitStreak: 0, limited: 0, limitedByMethod: new Map(), limitedSince: Date.now() },
    });
  }

  return { svc, sent, msgMap, flushBatchNow, metas };
}

const env = (sessionId: string, event: EngineEventEnvelope['event']): EngineEventEnvelope => ({
  sessionId,
  ts: Date.now(),
  event,
});

const ctxFor = (connId: string): RpcCtx => ({ connId, deviceId: `dev-${connId}` });

describe('RemoteService 赛马泳道按需流式订阅与思考通道', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('未订阅的赛马角色零推送、零污染全局回放环；订阅后仅单播给订阅连接', async () => {
    vi.useFakeTimers();
    const { svc, sent } = makeRaceHarness();

    // 未订阅：text.delta / thinking.delta / turn.ended 均不得泄露到任何连接或回放环
    svc.ingestEngineEvents([
      env('sess-race-a', { type: 'thinking.delta', turnId: 1, text: '先想一下' }),
      env('sess-race-a', { type: 'text.delta', turnId: 1, text: '未订阅阶段' }),
    ]);
    vi.advanceTimersByTime(500);
    expect(sent).toHaveLength(0);
    expect(svc.resume.currentCursor().seq).toBe(0);

    // 仅 r0:c1 订阅 racerA
    const subRes = await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'));
    expect(subRes).toEqual({ ok: true, sessionId: 'sess-race-a' });

    svc.ingestEngineEvents([
      env('sess-race-a', { type: 'thinking.delta', turnId: 2, text: '开始思考' }),
      env('sess-race-a', { type: 'text.delta', turnId: 2, text: '流式正文' }),
    ]);
    vi.advanceTimersByTime(200);

    const c1Events = sent.filter((f) => f.connId === 'r0:c1');
    const c2Events = sent.filter((f) => f.connId === 'r0:c2');
    expect(c2Events).toHaveLength(0);
    expect(c1Events.some((f) => f.method === 'session.thinking' && f.params.append === '开始思考' && f.params.reset === true)).toBe(true);
    expect(c1Events.some((f) => f.method === 'session.stream' && f.params.append === '流式正文' && f.params.offset === 0)).toBe(true);
    // 赛马泳道单播不污染全局 RemoteSessionResume 广播游标
    expect(svc.resume.currentCursor().seq).toBe(0);

    // 回合结束通知同样仅发给订阅连接
    svc.ingestEngineEvents([env('sess-race-a', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' })]);
    vi.advanceTimersByTime(300);
    expect(sent.some((f) => f.connId === 'r0:c1' && f.method === 'session.turnEnded')).toBe(true);
    expect(sent.some((f) => f.connId === 'r0:c2' && f.method === 'session.turnEnded')).toBe(false);
  });

  it('中途订阅泳道返回当前活跃回合基线，后续增量按精确 offset 与段分隔衔接', async () => {
    vi.useFakeTimers();
    const { svc, sent } = makeRaceHarness({
      'sess-race-a': [
        { kind: 'user', id: 'u1', turnId: 1, text: 'prompt', createdAt: 100 },
        { kind: 'text', id: 't1', turnId: 1, text: '已写前半段', streaming: true, createdAt: 110 },
      ],
    });

    const sub = (await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'))) as {
      ok: boolean;
      sessionId: string;
      stream?: { turnId: number; text: string };
    };
    expect(sub).toEqual({
      ok: true,
      sessionId: 'sess-race-a',
      stream: { turnId: 1, text: '已写前半段' },
    });

    svc.ingestEngineEvents([env('sess-race-a', { type: 'text.delta', turnId: 1, text: '后半段' })]);
    vi.advanceTimersByTime(200);

    const streamPush = sent.find((f) => f.connId === 'r0:c1' && f.method === 'session.stream');
    expect(streamPush?.params).toMatchObject({
      sessionId: 'sess-race-a',
      turnId: 1,
      append: '后半段',
      offset: '已写前半段'.length,
    });
  });

  it('取消订阅与隐藏连接抑制生效；preJudge 放行', async () => {
    vi.useFakeTimers();
    const { svc, sent } = makeRaceHarness();

    const pre = await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'preJudge' }, ctxFor('r0:c1'));
    expect(pre).toEqual({ ok: true, sessionId: 'sess-prejudge' });

    // 隐藏态连接抑制流式帧并记入 dirtySessionIds
    svc.resume.setConnHidden('r0:c1', true);
    svc.ingestEngineEvents([env('sess-prejudge', { type: 'text.delta', turnId: 1, text: '隐藏期' })]);
    vi.advanceTimersByTime(200);
    expect(sent.filter((f) => f.method === 'session.stream')).toHaveLength(0);
    const vis = svc.resume.setConnHidden('r0:c1', false);
    expect(vis.dirtySessionIds).toContain('sess-prejudge');

    // 取消订阅后不再推送
    await svc.rpc.handle('race.unsubscribeLane', { raceId: 'race-1', role: 'preJudge' }, ctxFor('r0:c1'));
    sent.length = 0;
    svc.ingestEngineEvents([env('sess-prejudge', { type: 'text.delta', turnId: 1, text: '取消后' })]);
    vi.advanceTimersByTime(200);
    expect(sent).toHaveLength(0);
  });

  it('普通会话 session.getMessagesTail 在活跃流期间附带 stream / thinking 基线', async () => {
    vi.useFakeTimers();
    const { svc } = makeRaceHarness({
      'sess-normal': [{ kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 100 }],
    });

    svc.ingestEngineEvents([
      env('sess-normal', { type: 'thinking.delta', turnId: 1, text: '思考内容' }),
    ]);
    const tailDuringThink = (await svc.rpc.handle(
      'session.getMessagesTail',
      { sessionId: 'sess-normal', limit: 20 },
      ctxFor('r0:c1'),
    )) as { stream?: { turnId: number; text: string }; thinking?: { turnId: number; text: string } };
    expect(tailDuringThink.thinking).toEqual({ turnId: 1, text: '思考内容' });
    expect(tailDuringThink.stream).toBeUndefined();

    svc.ingestEngineEvents([
      env('sess-normal', { type: 'text.delta', turnId: 1, text: '实时正文' }),
    ]);
    const tailDuringText = (await svc.rpc.handle(
      'session.getMessagesTail',
      { sessionId: 'sess-normal', limit: 20 },
      ctxFor('r0:c1'),
    )) as { stream?: { turnId: number; text: string }; thinking?: { turnId: number; text: string } };
    expect(tailDuringText.stream).toEqual({ turnId: 1, text: '实时正文' });
    // 正文启动后思考段收尾，不再作为活跃思考快照下发
    expect(tailDuringText.thinking).toBeUndefined();
  });

  it('subscribeLane 先同步冲刷 16ms 批量队列再建基线，避免重播已落盘增量', async () => {
    vi.useFakeTimers();
    let flushed = false;
    const { svc, sent, msgMap, flushBatchNow } = makeRaceHarness(
      {
        'sess-race-a': [
          { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 10 },
          { kind: 'text', id: 't1', turnId: 1, text: '已落盘', streaming: true, createdAt: 11 },
        ],
      },
      {
        onFlushBatchNow: () => {
          flushed = true;
          // 模拟 16ms 队列里在途的 text.delta 在 subscribe 前落盘并注入
          msgMap.set('sess-race-a', [
            { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 10 },
            { kind: 'text', id: 't1', turnId: 1, text: '已落盘+队列中', streaming: true, createdAt: 11 },
          ]);
        },
      },
    );

    const sub = (await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'))) as {
      ok: boolean;
      stream?: { turnId: number; text: string };
    };
    expect(flushBatchNow).toHaveBeenCalledTimes(1);
    expect(flushed).toBe(true);
    expect(sub.stream).toEqual({ turnId: 1, text: '已落盘+队列中' });

    // 紧接着新来的增量按刷新后的精确 offset 续写，不会重复「队列中」
    svc.ingestEngineEvents([env('sess-race-a', { type: 'text.delta', turnId: 1, text: '新尾巴' })]);
    vi.advanceTimersByTime(200);
    const frame = sent.find((f) => f.connId === 'r0:c1' && f.method === 'session.stream');
    expect(frame?.params).toMatchObject({
      append: '新尾巴',
      offset: '已落盘+队列中'.length,
    });
  });

  it('退订或断开归零时清理赛马流缓冲，重连再次订阅按最新 SessionManager 基线重建', async () => {
    vi.useFakeTimers();
    const { svc, sent, msgMap } = makeRaceHarness({
      'sess-race-a': [
        { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 10 },
        { kind: 'text', id: 't1', turnId: 1, text: '前半', streaming: true, createdAt: 11 },
      ],
    });

    await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'));
    // 退订归零：清理残留缓冲
    await svc.rpc.handle('race.unsubscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'));

    // 无人订阅期间引擎继续写了更多正文并落盘到 SessionManager
    msgMap.set('sess-race-a', [
      { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 10 },
      { kind: 'text', id: 't1', turnId: 1, text: '前半+离席期间新内容', streaming: true, createdAt: 11 },
    ]);

    // 再次订阅必须返回离席期间包含新内容的基线，而不是旧冻结缓存
    const resub = (await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'))) as {
      ok: boolean;
      stream?: { turnId: number; text: string };
    };
    expect(resub.stream).toEqual({ turnId: 1, text: '前半+离席期间新内容' });

    sent.length = 0;
    svc.ingestEngineEvents([env('sess-race-a', { type: 'text.delta', turnId: 1, text: '！' })]);
    vi.advanceTimersByTime(200);
    expect(sent.find((f) => f.method === 'session.stream')?.params).toMatchObject({
      append: '！',
      offset: '前半+离席期间新内容'.length,
    });
  });

  it('同 toolCallId 原位更新不打断活跃思考；新 toolCallId 启动先发 ended=true 收口帧，且透传权威 messageId', async () => {
    vi.useFakeTimers();
    const { svc, sent, msgMap } = makeRaceHarness({
      'sess-race-a': [
        { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 10 },
        { kind: 'tool_call', id: 'k1', turnId: 1, toolCallId: 'tc-exist', title: 'Read', toolKind: 'read', status: 'in_progress', createdAt: 11 },
        { kind: 'thinking', id: 'srv-th-1', turnId: 1, text: '思考开始', streaming: true, createdAt: 12 },
      ],
    });

    const sub = (await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'))) as {
      ok: boolean;
      thinking?: { turnId: number; text: string; messageId?: string };
    };
    expect(sub.thinking).toEqual({ turnId: 1, text: '思考开始', messageId: 'srv-th-1' });

    // 同 id 工具原位刷新（tc-exist 已存在于基线）：不得打断或收口思考
    svc.ingestEngineEvents([
      env('sess-race-a', {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-exist',
        title: 'Read',
        toolKind: 'read',
        status: 'completed',
      }),
      env('sess-race-a', { type: 'thinking.delta', turnId: 1, text: '+续写' }),
    ]);
    vi.advanceTimersByTime(200);

    const thinkFrames1 = sent.filter((f) => f.method === 'session.thinking');
    expect(thinkFrames1).toHaveLength(1);
    expect(thinkFrames1[0]!.params).toMatchObject({
      append: '+续写',
      offset: '思考开始'.length,
      messageId: 'srv-th-1',
    });
    expect(thinkFrames1[0]!.params.ended).toBeUndefined();
    expect(thinkFrames1[0]!.params.reset).toBeUndefined();

    // 真正新工具启动（tc-new）：必须立即发出 ended=true 收口帧
    sent.length = 0;
    svc.ingestEngineEvents([
      env('sess-race-a', {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-new',
        title: 'Bash',
        toolKind: 'execute',
        status: 'in_progress',
      }),
    ]);
    const closeFrame = sent.find((f) => f.method === 'session.thinking');
    expect(closeFrame?.params).toMatchObject({
      turnId: 1,
      append: '',
      ended: true,
      messageId: 'srv-th-1',
    });

    // 顺带验证 plan.update(非 sessionLevel) 与 user.echo 也会在后续正文前插 \n\n 分隔符
    msgMap.set('sess-race-a', [
      { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 10 },
      { kind: 'text', id: 't1', turnId: 1, text: '段一', streaming: false, createdAt: 13 },
    ]);
    sent.length = 0;
    svc.ingestEngineEvents([
      env('sess-race-a', { type: 'text.delta', turnId: 1, text: '段一' }),
      env('sess-race-a', { type: 'plan.update', turnId: 1, entries: [] }),
      env('sess-race-a', { type: 'text.delta', turnId: 1, text: '段二' }),
    ]);
    vi.advanceTimersByTime(200);
    const combined = sent
      .filter((f) => f.method === 'session.stream')
      .map((f) => String(f.params.append ?? ''))
      .join('');
    expect(combined).toBe('段一\n\n段二');
  });

  it('forkSeedCount 继承历史与非运行态（idle/archived）不泄出活跃流快照', async () => {
    const { svc } = makeRaceHarness(
      {
        'sess-normal': [
          { kind: 'user', id: 'u-inh', turnId: 1, text: '父会话', createdAt: 1 },
          { kind: 'text', id: 't-inh', turnId: 1, text: '继承父历史未收尾正文', streaming: true, createdAt: 2 },
        ],
        'sess-race-a': [
          { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 1 },
          { kind: 'text', id: 't1', turnId: 1, text: '已停止残留', streaming: true, createdAt: 2 },
        ],
      },
      {
        metaOverrides: {
          'sess-normal': { forkSeedCount: 2, status: 'running' },
          'sess-race-a': { status: 'idle' },
        },
      },
    );

    const tail = (await svc.rpc.handle(
      'session.getMessagesTail',
      { sessionId: 'sess-normal', limit: 20 },
      ctxFor('r0:c1'),
    )) as { stream?: unknown; thinking?: unknown };
    expect(tail.stream).toBeUndefined();
    expect(tail.thinking).toBeUndefined();

    const subIdle = (await svc.rpc.handle(
      'race.subscribeLane',
      { raceId: 'race-1', role: 'racerA' },
      ctxFor('r0:c1'),
    )) as { ok: boolean; stream?: unknown; thinking?: unknown };
    expect(subIdle.ok).toBe(true);
    expect(subIdle.stream).toBeUndefined();
    expect(subIdle.thinking).toBeUndefined();
  });

  it('race.unsubscribeLane 传入不存在的 raceId 时安全空操作，不误清空该连接其他活跃泳道订阅', async () => {
    vi.useFakeTimers();
    const { svc, sent } = makeRaceHarness();
    await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'));

    const res = await svc.rpc.handle('race.unsubscribeLane', { raceId: 'deleted-race', role: 'racerA' }, ctxFor('r0:c1'));
    expect(res).toEqual({ ok: true });

    svc.ingestEngineEvents([env('sess-race-a', { type: 'text.delta', turnId: 1, text: '仍在推送' })]);
    vi.advanceTimersByTime(200);
    expect(sent.some((f) => f.connId === 'r0:c1' && f.method === 'session.stream' && f.params.append === '仍在推送')).toBe(true);
  });

  it('单回合正文超过 MAX_STREAM_ACCUMULATED_CHARS 时熔断流式推送并回退 session.invalidate', async () => {
    vi.useFakeTimers();
    const { svc, sent } = makeRaceHarness();
    await svc.rpc.handle('race.subscribeLane', { raceId: 'race-1', role: 'racerA' }, ctxFor('r0:c1'));

    svc.ingestEngineEvents([
      env('sess-race-a', { type: 'text.delta', turnId: 1, text: 'a'.repeat(MAX_STREAM_ACCUMULATED_CHARS - 10) }),
    ]);
    vi.advanceTimersByTime(200);
    expect(sent.some((f) => f.method === 'session.stream')).toBe(true);

    sent.length = 0;
    svc.ingestEngineEvents([
      env('sess-race-a', { type: 'text.delta', turnId: 1, text: 'b'.repeat(50) }),
    ]);
    vi.advanceTimersByTime(2000);
    expect(sent.filter((f) => f.method === 'session.stream')).toHaveLength(0);
    expect(sent.some((f) => f.method === 'session.invalidate')).toBe(true);
  });
});
