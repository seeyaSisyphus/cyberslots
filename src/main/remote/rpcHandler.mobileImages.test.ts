/**
 * 手机端图片附件闸口：引擎感知张数 + 入口感知体积（2026-10-05）。
 *
 * 背景：session.send / goalSet / enqueue / steerQueued 四条会话路径与 race.create
 * 此前共用一把写死的 6 张 / 5MiB 闸（MAX_ATTACHMENTS / MAX_ATTACHMENTS_BASE64_TOTAL，
 * 该口径现只留给 cron 路径）。现口径：张数按引擎取（omp-rpc 5 张 —— 其未知 provider
 * 的整请求图片预算会静默裁掉最旧图片；其余引擎 10 张），体积按入口取（普通会话
 * 7MiB，赛马 5MiB —— 赛马图片会扇出给多名选手），唯一真源是 @shared/mobileImagePolicy。
 *
 * 本文件驱动的是**真实生产闸口**：用例经由 RpcHandler.handle 走各 RPC 方法，
 * 张数判据由 imageLimitForEngine / raceImageLimitForEngines 计算、
 * 体积判据由 ingestAttachments 内的两道 RemoteError 执行 ——
 * 测试侧不重写任何 limit 判断（无同义反复实现）。
 *
 * 覆盖（每条都能红，见下方用例）：
 *   - omp-rpc 会话 6 张拒 / 5 张放；非 omp-rpc 10 张放 / 11 张拒；
 *   - 单张 7MiB+1 base64 拒 attachment_too_large，恰 7MiB 放行；
 *   - 赛马含 omp-rpc 选手 6 张拒 / 5 张放；不含 omp-rpc 6 张放 / 7 张拒；
 *   - 赛马单张 5MiB+1 拒（证明赛马走 5MiB 而非会话的 7MiB）；
 *   - goalSet / enqueue / steerQueued 三条路径同源（omp-rpc 6 张一律拒）；
 *   - 两类拒绝都发生在任何落盘与消息落账之前（saveRemoteAttachments / announceUser 未被触碰）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// 只替掉真实落盘（临时目录 IO）：mime 白名单 / 张数 / 体积三道判据仍是
// rpcHandler 的生产实现，本替身还充当「拒绝必须先于落盘」的探针。
vi.mock('./attachmentStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./attachmentStore')>();
  return { ...actual, saveRemoteAttachments: vi.fn(async () => ['C:/tmp/saved.png']) };
});

import { MOBILE_IMAGE_BASE64_MAX, RACE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import type { SessionMeta } from '@shared/types';
import { saveRemoteAttachments } from './attachmentStore';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

/** 每次 RPC 调用换一个 nonce：sendInFlight / goalInFlight 是模块级去重台账，
 *  跨用例复用同一 nonce 会命中缓存直接返回旧结果、不再走落账与投递。 */
let nonceSeq = 0;
function nextNonce(): string {
  nonceSeq += 1;
  return `n-${String(nonceSeq).padStart(12, '0')}`;
}

function metaOf(engine: string, status: SessionMeta['status'] = 'idle', id = 's1'): SessionMeta {
  return {
    id,
    engine,
    title: 'T',
    cwd: '',
    chatMode: 'chat',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

interface Attachment {
  mime: string;
  dataBase64: string;
}

function images(count: number): Attachment[] {
  return Array.from({ length: count }, () => ({ mime: 'image/png', dataBase64: 'a' }));
}

/** 断言调用必须 reject，并取回 code/message（RemoteError 的 message 不可枚举，不用 toMatchObject）。 */
async function rpcError(promise: Promise<unknown>): Promise<{ code: number | undefined; message: string }> {
  let caught: unknown;
  let rejected = false;
  try {
    await promise;
  } catch (err) {
    rejected = true;
    caught = err;
  }
  expect(rejected).toBe(true);
  const e = caught as { code?: number; message?: string } | undefined;
  return { code: e?.code, message: e?.message ?? String(caught) };
}

function makeSessionRpc(engine: string, status: SessionMeta['status'] = 'idle') {
  const sessions = {
    list: vi.fn(() => [metaOf(engine, status)]),
    isDispatching: vi.fn(() => false),
    isUndoing: vi.fn(() => false),
    announceUser: vi.fn(),
    prompt: vi.fn(async () => ({ delivered: true })),
    setGoal: vi.fn(async () => undefined),
    enqueueRemote: vi.fn(async () => undefined),
    steer: vi.fn(async () => true),
  };
  const rpc = new RpcHandler({
    settings: { get: () => ({ language: 'zh', titleGen: undefined, engineOrder: ['codex'], remote: { enabled: false } }) },
    sessions,
    notifications: {},
    cron: {},
    registry: {},
    tracker: {},
    service: { promptEffort: vi.fn(() => undefined) },
    webPush: {},
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, sessions };
}

const RACE_ROLES_CODEX = {
  racerA: { engine: 'codex', modelId: '', effort: '' },
  racerB: { engine: 'codex', modelId: '', effort: '' },
  judge: { engine: 'codex', modelId: '', effort: '' },
  builder: { engine: 'codex', modelId: '', effort: '' },
  auditor: { engine: 'codex', modelId: '', effort: '' },
};

function makeRaceRpc() {
  const created: Record<string, unknown>[] = [];
  const group = {
    id: 'race-1',
    prompt: 'p',
    cwd: '',
    roles: RACE_ROLES_CODEX,
    stage: 'planning',
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
  };
  const sessions = {
    list: vi.fn(() => [{ ...metaOf('codex'), id: 'sess-1', title: 'Host' }]),
    getMessages: vi.fn(() => []),
  };
  const rpc = new RpcHandler({
    settings: {
      get: () => ({
        language: 'zh',
        titleGen: undefined,
        race: { enableRacerC: false, defaultPreJudgeMode: 'off', defaultDesignateStrategy: 'adoptA', roles: RACE_ROLES_CODEX },
      }),
    },
    sessions,
    notifications: {},
    cron: {},
    registry: {},
    tracker: {},
    service: { promptEffort: vi.fn(() => undefined) },
    webPush: {},
    onSettingsChanged: vi.fn(),
    race: {
      create: (req: Record<string, unknown>) => {
        created.push(req);
        return group;
      },
    },
  } as never);
  return { rpc, created };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('session 路径：张数按引擎、体积按 7MiB', () => {
  it('omp-rpc 会话：6 张拒（invalid_params: too many attachments），5 张放行', async () => {
    const { rpc, sessions } = makeSessionRpc('omp-rpc');
    const err = await rpcError(
      rpc.handle('session.send', { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: images(6) }, ctx),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('invalid_params: too many attachments');
    // 拒绝必须先于任何落盘与消息落账。
    expect(saveRemoteAttachments).not.toHaveBeenCalled();
    expect(sessions.announceUser).not.toHaveBeenCalled();

    await rpc.handle('session.send', { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: images(5) }, ctx);
    expect(sessions.announceUser).toHaveBeenCalledTimes(1);
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(1);
  });

  it('非 omp-rpc 会话：10 张放行，11 张拒', async () => {
    const { rpc, sessions } = makeSessionRpc('codex');
    await rpc.handle('session.send', { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: images(10) }, ctx);
    expect(sessions.announceUser).toHaveBeenCalledTimes(1);
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(1);

    const err = await rpcError(
      rpc.handle('session.send', { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: images(11) }, ctx),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(sessions.announceUser).toHaveBeenCalledTimes(1);
  });

  it('单张恰 7MiB base64 放行；7MiB+1 拒 attachment_too_large（> 才拒）', async () => {
    const { rpc, sessions } = makeSessionRpc('codex');
    await rpc.handle(
      'session.send',
      { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: [{ mime: 'image/png', dataBase64: 'a'.repeat(MOBILE_IMAGE_BASE64_MAX) }] },
      ctx,
    );
    expect(sessions.announceUser).toHaveBeenCalledTimes(1);

    const err = await rpcError(
      rpc.handle(
        'session.send',
        {
          sessionId: 's1',
          text: 'x',
          nonce: nextNonce(),
          attachments: [{ mime: 'image/png', dataBase64: 'a'.repeat(MOBILE_IMAGE_BASE64_MAX + 1) }],
        },
        ctx,
      ),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('attachment_too_large');
    expect(sessions.announceUser).toHaveBeenCalledTimes(1);
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(1);
  });

  it('goalSet / enqueue / steerQueued 三条路径同源：omp-rpc 会话 6 张一律拒', async () => {
    const goalSet = makeSessionRpc('omp-rpc');
    const goalErr = await rpcError(
      goalSet.rpc.handle('session.goalSet', { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: images(6) }, ctx),
    );
    expect(goalErr.message).toBe('invalid_params: too many attachments');
    expect(goalSet.sessions.announceUser).not.toHaveBeenCalled();
    expect(saveRemoteAttachments).not.toHaveBeenCalled();

    // 排队/引导路径要求会话处于忙碌态（空闲会被 4005 提前挡掉，测不到闸口）。
    const enqueue = makeSessionRpc('omp-rpc', 'running');
    const enqueueErr = await rpcError(
      enqueue.rpc.handle('session.enqueue', { sessionId: 's1', text: 'x', attachments: images(6) }, ctx),
    );
    expect(enqueueErr.message).toBe('invalid_params: too many attachments');
    expect(enqueue.sessions.enqueueRemote).not.toHaveBeenCalled();

    const steer = makeSessionRpc('omp-rpc', 'running');
    const steerErr = await rpcError(
      steer.rpc.handle('session.steerQueued', { sessionId: 's1', text: 'x', attachments: images(6) }, ctx),
    );
    expect(steerErr.message).toBe('invalid_params: too many attachments');
    expect(steer.sessions.steer).not.toHaveBeenCalled();

    // 同一批路径在非 omp-rpc 会话放行 6 张（证明不是把闸门整体下调到 5）。
    const ok = makeSessionRpc('codex', 'running');
    await ok.rpc.handle('session.enqueue', { sessionId: 's1', text: 'x', attachments: images(6) }, ctx);
    expect(ok.sessions.enqueueRemote).toHaveBeenCalledTimes(1);
  });
});

describe('race.create：张数按实际收图选手（A/B + 可选 C）', () => {
  it('含 omp-rpc 选手：6 张拒，5 张放行（收口到 omp 预算）', async () => {
    const { rpc, created } = makeRaceRpc();
    const roles = { racerA: { engine: 'omp-rpc', modelId: '' } };
    const err = await rpcError(
      rpc.handle('race.create', { parentSessionId: 'sess-1', prompt: 'p', contextSeed: '', roles, images: images(6) }, ctx),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('invalid_params: too many attachments');
    // 拒绝先于赛马创建（更先于落盘）。
    expect(created).toHaveLength(0);
    expect(saveRemoteAttachments).not.toHaveBeenCalled();

    await rpc.handle(
      'race.create',
      { parentSessionId: 'sess-1', prompt: 'p', contextSeed: '', roles, images: images(5) },
      ctx,
    );
    expect(created).toHaveLength(1);
  });

  it('不含 omp-rpc：6 张放行（保持原额度），7 张拒', async () => {
    const { rpc, created } = makeRaceRpc();
    await rpc.handle('race.create', { parentSessionId: 'sess-1', prompt: 'p', contextSeed: '', images: images(6) }, ctx);
    expect(created).toHaveLength(1);

    const err = await rpcError(
      rpc.handle('race.create', { parentSessionId: 'sess-1', prompt: 'p', contextSeed: '', images: images(7) }, ctx),
    );
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(created).toHaveLength(1);
  });

  it('赛马体积额度是 5MiB：恰 5MiB 放行，5MiB+1 拒 attachment_too_large', async () => {
    const { rpc, created } = makeRaceRpc();
    await rpc.handle(
      'race.create',
      { parentSessionId: 'sess-1', prompt: 'p', contextSeed: '', images: [{ mime: 'image/png', dataBase64: 'a'.repeat(RACE_IMAGE_BASE64_MAX) }] },
      ctx,
    );
    expect(created).toHaveLength(1);

    const err = await rpcError(
      rpc.handle(
        'race.create',
        {
          parentSessionId: 'sess-1',
          prompt: 'p',
          contextSeed: '',
          images: [{ mime: 'image/png', dataBase64: 'a'.repeat(RACE_IMAGE_BASE64_MAX + 1) }],
        },
        ctx,
      ),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('attachment_too_large');
    expect(created).toHaveLength(1);
  });
});
