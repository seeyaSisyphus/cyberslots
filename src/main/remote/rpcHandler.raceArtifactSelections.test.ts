/**
 * 远程 RPC 赛马产物魔法贴（RaceArtifactSelection）全链路契约测试：
 *  - session.send：注入 `<race-artifact>` 信封发给引擎，消息库与 displayText 保留短标记与 selections，
 *    自动命名剥离 `(race:...)` 机器出处；
 *  - 纯选区空文本（!text.trim() && selections.length > 0）放行发送/排队/steer；
 *  - 信任边界拦截非法 kind/artifactKind/非数组/超上限；
 *  - 缺 text 时从当前 deps.race 权威群组补齐正文（synced 队列编辑回填兜底）；
 *  - session.goalSet / session.enqueue / session.steerQueued（本机队列项）均正确消费 selections。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { AppSettings, RaceArtifactSelection, SessionMeta } from '@shared/types';
import { MAX_FILE_ATTACHMENTS } from './rpcShared';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: '新会话',
    cwd: '/repo',
    chatMode: 'chat',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  } as SessionMeta;
}

const sampleSelection: RaceArtifactSelection = {
  id: 'race-sel-1',
  kind: 'race_artifact',
  raceId: 'race-1',
  artifactKind: 'finalPlan',
  title: '最终方案 v1',
  roleLabel: '裁判',
  text: '# 方案正文\n\n采用分层架构。',
};

function setup(opts: { status?: SessionMeta['status']; raceBody?: string } = {}) {
  const meta = makeMeta({ status: opts.status ?? 'idle' });
  const sessions = {
    list: vi.fn(() => [meta]),
    require: vi.fn(() => meta),
    isUndoing: vi.fn(() => false),
    isDispatching: vi.fn(() => false),
    prompt: vi.fn(async (..._args: unknown[]) => ({ delivered: true })),
    steer: vi.fn(async (..._args: unknown[]) => true),
    enqueueRemote: vi.fn(async (..._args: unknown[]) => true),
    announceUser: vi.fn(),
    setGoal: vi.fn(async (..._args: unknown[]) => undefined),
    rename: vi.fn(),
  };
  const race = {
    get: vi.fn((id: string) =>
      id === 'race-1'
        ? {
            id: 'race-1',
            finalPlan: opts.raceBody ?? '# 权威方案正文',
            artifacts: {},
          }
        : null,
    ),
  };
  const rpc = new RpcHandler({
    settings: {
      get: () => ({ language: 'zh', engineOrder: ['codex'], remote: { enabled: false } }) as unknown as AppSettings,
    } as never,
    sessions: sessions as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    race: race as never,
    service: {
      push: vi.fn(),
      invalidateRuntime: vi.fn(),
      pushRuntimeFor: vi.fn(),
      promptEffort: vi.fn(() => undefined),
    } as never,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, sessions, race };
}

describe('rpcHandler · 赛马产物魔法贴 selections 链路', () => {
  it('session.send：引擎收 <race-artifact> 信封，落库保留 displayText 与 selections，自动命名不含机器出处', async () => {
    const { rpc, sessions } = setup();
    const res = await rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: '最终方案 v1 (裁判)(race:race-1:finalPlan) 请落实执行',
        nonce: 'n-race-send-1',
        selections: [sampleSelection],
      },
      ctx,
    );
    expect(res).toMatchObject({ accepted: true });
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
    const [, engineText, , , , , extras] = sessions.prompt.mock.calls[0]! as unknown[];
    expect(engineText).toContain('<race-artifact raceId="race-1" kind="finalPlan" title="最终方案 v1">');
    expect(engineText).toContain('采用分层架构。');
    expect(engineText).toContain('请落实执行');
    expect(extras).toEqual({
      displayText: '最终方案 v1 (裁判)(race:race-1:finalPlan) 请落实执行',
      selections: [sampleSelection],
    });
    expect(sessions.rename).toHaveBeenCalledWith('s1', '请落实执行');
  });

  it('session.send：纯引用空正文放行且自动命名回退产物标题', async () => {
    const { rpc, sessions } = setup();
    await rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: '最终方案 v1 (裁判)(race:race-1:finalPlan)',
        nonce: 'n-race-send-2',
        selections: [sampleSelection],
      },
      ctx,
    );
    expect(sessions.rename).toHaveBeenCalledWith('s1', '最终方案 v1');
  });

  it('selections 缺 text 时从 deps.race 权威群组读取兜底；preJudgeDetail 归一化为 preJudge', async () => {
    const { rpc, sessions } = setup({ raceBody: '## 从主进程兜底读取的最终方案' });
    await rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: '最终方案 v1 (裁判)(race:race-1:finalPlan)',
        nonce: 'n-race-send-3',
        selections: [
          {
            id: 'rs-fallback',
            kind: 'race_artifact',
            raceId: 'race-1',
            artifactKind: 'preJudgeDetail',
            title: '初审',
          },
          {
            id: 'rs-final',
            kind: 'race_artifact',
            raceId: 'race-1',
            artifactKind: 'finalPlan',
            title: '最终方案 v1',
            roleLabel: '裁判',
          },
        ],
      },
      ctx,
    );
    const [, engineText, , , , , extras] = sessions.prompt.mock.calls[0]! as [
      unknown,
      string,
      unknown,
      unknown,
      unknown,
      unknown,
      { selections: RaceArtifactSelection[] },
    ];
    expect(engineText).toContain('从主进程兜底读取的最终方案');
    expect(extras.selections[0]!.artifactKind).toBe('preJudge');
    expect(extras.selections[1]!.text).toBe('## 从主进程兜底读取的最终方案');
  });

  it('信任边界：非法 selections 形状 / 超限 / 非法 kind 均抛 -32602', async () => {
    const { rpc, sessions } = setup();
    await expect(
      rpc.handle('session.send', { sessionId: 's1', text: 'hi', nonce: 'n-bad-1', selections: 'bad' }, ctx),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      rpc.handle(
        'session.send',
        {
          sessionId: 's1',
          text: 'hi',
          nonce: 'n-bad-2',
          selections: Array.from({ length: MAX_FILE_ATTACHMENTS + 1 }, (_, i) => ({ ...sampleSelection, id: `s-${i}` })),
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      rpc.handle(
        'session.send',
        { sessionId: 's1', text: 'hi', nonce: 'n-bad-3', selections: [{ ...sampleSelection, kind: 'code' }] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(sessions.prompt).not.toHaveBeenCalled();
  });

  it('session.goalSet / session.enqueue / session.steerQueued（本机项）均透传 selections', async () => {
    const idleRpc = setup({ status: 'idle' });
    await idleRpc.rpc.handle(
      'session.goalSet',
      {
        sessionId: 's1',
        text: '最终方案 v1 (裁判)(race:race-1:finalPlan) 完成它',
        nonce: 'n-goal-1',
        selections: [sampleSelection],
      },
      ctx,
    );
    expect(idleRpc.sessions.announceUser).toHaveBeenCalledWith(
      's1',
      '最终方案 v1 (裁判)(race:race-1:finalPlan) 完成它',
      undefined,
      expect.any(String),
      { sentAsGoal: true, selections: [sampleSelection] },
    );
    const [, goalEngineText, , , , , goalExtras] = idleRpc.sessions.setGoal.mock.calls[0]! as unknown[];
    expect(goalEngineText).toContain('<race-artifact raceId="race-1"');
    expect(goalExtras).toEqual({
      displayText: '最终方案 v1 (裁判)(race:race-1:finalPlan) 完成它',
      selections: [sampleSelection],
    });

    const busyRpc = setup({ status: 'running' });
    await busyRpc.rpc.handle(
      'session.enqueue',
      {
        sessionId: 's1',
        text: '最终方案 v1 (裁判)(race:race-1:finalPlan)',
        clientId: 'cli-q1',
        selections: [sampleSelection],
      },
      ctx,
    );
    expect(busyRpc.sessions.enqueueRemote).toHaveBeenCalledWith(
      's1',
      '最终方案 v1 (裁判)(race:race-1:finalPlan)',
      undefined,
      'cli-q1',
      false,
      { selections: [sampleSelection] },
    );

    await busyRpc.rpc.handle(
      'session.steerQueued',
      {
        sessionId: 's1',
        id: 'local-q1',
        text: '最终方案 v1 (裁判)(race:race-1:finalPlan) 插话',
        selections: [sampleSelection],
      },
      ctx,
    );
    const [, steerEngine, , steerId, steerDisplay, steerSels] = busyRpc.sessions.steer.mock.calls[0]! as unknown[];
    expect(steerEngine).toContain('<race-artifact raceId="race-1"');
    expect(steerId).toBe('local-q1');
    expect(steerDisplay).toBe('最终方案 v1 (裁判)(race:race-1:finalPlan) 插话');
    expect(steerSels).toEqual([sampleSelection]);
  });
});
