/**
 * 手机端非图片附件（文档）主进程接收闸口 —— 2026-10-21。
 *
 * 本文件驱动**真实生产闸口**：用例经 RpcHandler.handle 走 session.send / goalSet /
 * enqueue / steerQueued / cron.save / race.create / race.steer / session.undo，
 * 类型判定（`attachmentKindFor`）、MIME 归一（`attachmentMimeForFile`）、
 * 张数与体积分桶判据全部是 rpcHandler 的生产实现；测试侧不重写任何 limit 判断。
 *
 * 覆盖（每条都能红）：
 *   - 会话路径文档落盘（name 保留、mime 归一、路径进 announceUser/prompt）；
 *   - 类型拒绝（.exe 即使声明 text/plain 也拒）先于任何落盘与消息落账；
 *   - 文档 10 张 / 10MiB 分桶、图片+文档合计 16MiB 整帧闸；
 *   - 图片与文档张数**互不挤占**（10 图 + 10 文档放行）；
 *   - goalSet / enqueue / steerQueued 同源传文档额度；
 *   - cron.save 文档不再被图片白名单拒绝，仍写入 cron-upload 中转目录；
 *   - race.create / race.steer 合并旧 images 与新 attachments；
 *   - session.undo 只回传 remote-upload 非图片文档（≤10MiB，超出跳过并保留其它）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
state.dir = mkdtempSync(join(tmpdir(), 'cs-attach-rpc-'));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.dir,
    getName: () => 'CyberSlots',
    getVersion: () => '0.1.0',
    on: () => undefined,
    whenReady: () => Promise.resolve(),
  },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// 只替掉真实落盘（临时目录 IO）：类型 / 张数 / 体积判据仍是 rpcHandler 的生产实现，
// 替身同时充当「拒绝必须先于落盘」的探针。
vi.mock('./attachmentStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./attachmentStore')>();
  return {
    ...actual,
    saveRemoteAttachments: vi.fn(async (_root: string, _sessionId: string, items: Array<{ name?: string; mime: string }>) =>
      items.map((item, index) => `C:/tmp/saved-${index}-${item.name ?? item.mime.replace(/\W+/g, '-')}`)),
  };
});

import type { SessionMeta } from '@shared/types';
import { MOBILE_DOCUMENT_BASE64_MAX } from '@shared/mobileAttachmentPolicy';
import { saveRemoteAttachments } from './attachmentStore';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

afterAll(() => {
  rmSync(state.dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
});

/** 每次 RPC 调用换一个 nonce：sendInFlight / goalInFlight 是模块级去重台账。 */
let nonceSeq = 0;
function nextNonce(): string {
  nonceSeq += 1;
  return `nd-${String(nonceSeq).padStart(12, '0')}`;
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
  name?: string;
  mime: string;
  dataBase64: string;
}

function docs(count: number, mime = 'application/pdf', name = 'doc.pdf'): Attachment[] {
  return Array.from({ length: count }, () => ({ name, mime, dataBase64: 'QQ==' }));
}

function images(count: number): Attachment[] {
  return Array.from({ length: count }, () => ({ mime: 'image/png', dataBase64: 'a' }));
}

/** 断言调用必须 reject，并取回 code/message（RemoteError 的 message 不可枚举）。 */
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

function makeSessionRpc(engine = 'codex', status: SessionMeta['status'] = 'idle') {
  const sessions = {
    list: vi.fn(() => [metaOf(engine, status)]),
    getMessages: vi.fn(() => []),
    isDispatching: vi.fn(() => false),
    isUndoing: vi.fn(() => false),
    announceUser: vi.fn(),
    prompt: vi.fn(async () => ({ delivered: true })),
    setGoal: vi.fn(async () => undefined),
    enqueueRemote: vi.fn(async () => undefined),
    steer: vi.fn(async () => true),
    undoToMessage: vi.fn(async (): Promise<{ text: string; attachments?: string[] }> => ({ text: 'old' })),
  };
  const service = { promptEffort: vi.fn(() => undefined), push: vi.fn() };
  const rpc = new RpcHandler({
    settings: { get: () => ({ language: 'zh', titleGen: undefined, engineOrder: ['codex'], remote: { enabled: false } }) },
    sessions,
    notifications: {},
    cron: {},
    registry: {},
    tracker: {},
    service,
    webPush: {},
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, sessions, service };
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

function makeCronRpc() {
  const saved: Record<string, unknown>[] = [];
  const cron = {
    save: vi.fn((task: Record<string, unknown>) => {
      saved.push(task);
    }),
    list: vi.fn(() => saved),
  };
  const sessions = { list: vi.fn(() => []), getMessages: vi.fn(() => []) };
  const rpc = new RpcHandler({
    settings: { get: () => ({ language: 'zh', titleGen: undefined, engineOrder: ['codex'], remote: { enabled: false } }) },
    sessions,
    cron,
    notifications: {},
    registry: {},
    tracker: {},
    service: { promptEffort: vi.fn(() => undefined) },
    webPush: {},
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, cron, saved };
}

function cronTask(attachments: unknown[]): Record<string, unknown> {
  return {
    id: 'task-1',
    name: '每天汇总',
    cron: '0 9 * * *',
    prompt: '汇总今天的提交',
    engine: 'codex',
    cwd: '',
    enabled: true,
    attachments,
  };
}

const CROC_SAVE_CTX = ctx;

describe('session.send —— 文档落盘与类型/额度闸', () => {
  it('文档落盘：保留 name、归一 MIME，路径进 announceUser 与 prompt', async () => {
    const { rpc, sessions } = makeSessionRpc();
    await rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: '看这份报告',
        nonce: nextNonce(),
        attachments: [{ name: '季度报告.pdf', mime: 'application/octet-stream', dataBase64: 'QUJD' }],
      },
      ctx,
    );
    const [root, sessionId, items] = vi.mocked(saveRemoteAttachments).mock.calls[0]!;
    expect(root).toBe(join(state.dir, 'remote-attachments'));
    expect(sessionId).toBe('s1');
    expect(items).toEqual([{ name: '季度报告.pdf', mime: 'application/pdf', dataBase64: 'QUJD' }]);
    expect(sessions.announceUser).toHaveBeenCalledTimes(1);
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
    const attachmentsArg = sessions.announceUser.mock.calls[0]![2] as string[];
    expect(attachmentsArg).toEqual(['C:/tmp/saved-0-季度报告.pdf']);
  });

  it('扩展名归一：无 MIME 的 .docx 按扩展名判定为文档并落盘', async () => {
    const { rpc } = makeSessionRpc();
    await rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: 'x',
        nonce: nextNonce(),
        attachments: [{ name: '方案.DOCX', mime: '', dataBase64: 'QQ==' }],
      },
      ctx,
    );
    const items = vi.mocked(saveRemoteAttachments).mock.calls[0]![2] as Array<{ mime: string }>;
    expect(items[0]!.mime).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  });

  it('类型拒绝：.exe（即使声明 text/plain）→ invalid_params: attachment，先于落盘与落账', async () => {
    const { rpc, sessions } = makeSessionRpc();
    const err = await rpcError(
      rpc.handle(
        'session.send',
        { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: [{ name: 'setup.exe', mime: 'text/plain', dataBase64: 'QQ==' }] },
        ctx,
      ),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('invalid_params: attachment');
    expect(saveRemoteAttachments).not.toHaveBeenCalled();
    expect(sessions.announceUser).not.toHaveBeenCalled();
  });

  it('文档张数 10 放行 / 11 拒（invalid_params: too many attachments，先于落盘）', async () => {
    const ok = makeSessionRpc();
    await ok.rpc.handle('session.send', { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: docs(10) }, ctx);
    expect(ok.sessions.announceUser).toHaveBeenCalledTimes(1);
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(1);

    const over = makeSessionRpc();
    const err = await rpcError(
      over.rpc.handle('session.send', { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: docs(11) }, ctx),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(1);
    expect(over.sessions.announceUser).not.toHaveBeenCalled();
  });

  it('文档体积：恰 10MiB 放行，10MiB+1 拒 attachment_too_large', async () => {
    const exact = makeSessionRpc();
    await exact.rpc.handle(
      'session.send',
      { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: [{ name: 'big.pdf', mime: 'application/pdf', dataBase64: 'a'.repeat(MOBILE_DOCUMENT_BASE64_MAX) }] },
      ctx,
    );
    expect(exact.sessions.announceUser).toHaveBeenCalledTimes(1);

    const over = makeSessionRpc();
    const err = await rpcError(
      over.rpc.handle(
        'session.send',
        {
          sessionId: 's1',
          text: 'x',
          nonce: nextNonce(),
          attachments: [{ name: 'big.pdf', mime: 'application/pdf', dataBase64: 'a'.repeat(MOBILE_DOCUMENT_BASE64_MAX + 1) }],
        },
        ctx,
      ),
    );
    expect(err.message).toBe('attachment_too_large');
    expect(over.sessions.announceUser).not.toHaveBeenCalled();
  });

  it('图片 + 文档合计 16MiB 整帧闸：7MiB 图 + 10MiB 文档 → attachment_too_large', async () => {
    const { rpc, sessions } = makeSessionRpc();
    const err = await rpcError(
      rpc.handle(
        'session.send',
        {
          sessionId: 's1',
          text: 'x',
          nonce: nextNonce(),
          attachments: [
            { mime: 'image/png', dataBase64: 'i'.repeat(7 * 1024 * 1024) },
            { name: 'big.pdf', mime: 'application/pdf', dataBase64: 'd'.repeat(10 * 1024 * 1024) },
          ],
        },
        ctx,
      ),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('attachment_too_large');
    expect(sessions.announceUser).not.toHaveBeenCalled();
  });

  it('图片与文档张数互不挤占：10 图 + 10 文档放行', async () => {
    const { rpc, sessions } = makeSessionRpc('codex');
    await rpc.handle(
      'session.send',
      { sessionId: 's1', text: 'x', nonce: nextNonce(), attachments: [...images(10), ...docs(10)] },
      ctx,
    );
    expect(sessions.announceUser).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveRemoteAttachments).mock.calls[0]![2]).toHaveLength(20);
  });
});

describe('goalSet / enqueue / steerQueued —— 文档额度同源', () => {
  it('goalSet：文档落盘并进 goal 附件；11 张拒', async () => {
    const ok = makeSessionRpc();
    await ok.rpc.handle('session.goalSet', { sessionId: 's1', text: '目标', nonce: nextNonce(), attachments: docs(2) }, ctx);
    expect(ok.sessions.setGoal).toHaveBeenCalledTimes(1);
    expect((ok.sessions.setGoal.mock.calls[0] as unknown[])[2]).toHaveLength(2);

    const over = makeSessionRpc();
    const err = await rpcError(
      over.rpc.handle('session.goalSet', { sessionId: 's1', text: '目标', nonce: nextNonce(), attachments: docs(11) }, ctx),
    );
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(over.sessions.setGoal).not.toHaveBeenCalled();
  });

  it('enqueue：忙碌会话文档入队；11 张拒', async () => {
    const ok = makeSessionRpc('codex', 'running');
    await ok.rpc.handle('session.enqueue', { sessionId: 's1', text: 'x', attachments: docs(2) }, ctx);
    expect(ok.sessions.enqueueRemote).toHaveBeenCalledTimes(1);

    const over = makeSessionRpc('codex', 'running');
    const err = await rpcError(over.rpc.handle('session.enqueue', { sessionId: 's1', text: 'x', attachments: docs(11) }, ctx));
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(over.sessions.enqueueRemote).not.toHaveBeenCalled();
  });

  it('steerQueued：仅文档（空文本）放行；11 张拒', async () => {
    const ok = makeSessionRpc('codex', 'running');
    await ok.rpc.handle('session.steerQueued', { sessionId: 's1', text: '  ', attachments: docs(1) }, ctx);
    expect(ok.sessions.steer).toHaveBeenCalledTimes(1);

    const over = makeSessionRpc('codex', 'running');
    const err = await rpcError(over.rpc.handle('session.steerQueued', { sessionId: 's1', text: 'x', attachments: docs(11) }, ctx));
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(over.sessions.steer).not.toHaveBeenCalled();
  });
});

describe('cron.save —— 文档不再被图片白名单拒绝', () => {
  it('文档写入 cron-upload 中转目录，任务附件带回落盘路径', async () => {
    const { rpc, cron, saved } = makeCronRpc();
    await rpc.handle(
      'cron.save',
      cronTask([{ name: '数据.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', dataBase64: 'QQ==' }]),
      CROC_SAVE_CTX,
    );
    expect(cron.save).toHaveBeenCalledTimes(1);
    const [root, sessionId, items] = vi.mocked(saveRemoteAttachments).mock.calls[0]!;
    expect(root).toBe(join(state.dir, 'remote-attachments', 'cron-upload'));
    expect(sessionId).toBe('task-1');
    expect(items).toEqual([
      {
        name: '数据.xlsx',
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        dataBase64: 'QQ==',
      },
    ]);
    expect(saved[0]!.attachments).toEqual(['C:/tmp/saved-0-数据.xlsx']);
  });

  it('文档 11 张拒（先于落盘）；图片 7 张仍按 cron 旧口径拒', async () => {
    const docOver = makeCronRpc();
    const err = await rpcError(docOver.rpc.handle('cron.save', cronTask(docs(11)), CROC_SAVE_CTX));
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(docOver.cron.save).not.toHaveBeenCalled();
    expect(saveRemoteAttachments).not.toHaveBeenCalled();

    const imgOver = makeCronRpc();
    const imgErr = await rpcError(imgOver.rpc.handle('cron.save', cronTask(images(7)), CROC_SAVE_CTX));
    expect(imgErr.message).toBe('invalid_params: too many attachments');
    expect(imgOver.cron.save).not.toHaveBeenCalled();
  });

  it('桌面路径字符串原样保留，不参与 base64 校验', async () => {
    const { rpc, saved } = makeCronRpc();
    await rpc.handle('cron.save', cronTask(['D:/docs/a.pdf', 'D:/docs/b.xlsx']), CROC_SAVE_CTX);
    expect(saveRemoteAttachments).not.toHaveBeenCalled();
    expect(saved[0]!.attachments).toEqual(['D:/docs/a.pdf', 'D:/docs/b.xlsx']);
  });
});

describe('race.create / race.steer —— 合并旧 images 与新 attachments', () => {
  it('race.create 同时接受 images 与 attachments（顺序：旧字段在前）', async () => {
    const { rpc, created } = makeRaceRpc();
    await rpc.handle(
      'race.create',
      {
        parentSessionId: 'sess-1',
        prompt: 'p',
        contextSeed: '',
        images: images(1),
        attachments: [{ name: '任务.pdf', mime: 'application/pdf', dataBase64: 'QQ==' }],
      },
      ctx,
    );
    expect(created).toHaveLength(1);
    const items = vi.mocked(saveRemoteAttachments).mock.calls[0]![2] as Array<{ name?: string; mime: string }>;
    expect(items).toHaveLength(2);
    expect(items[0]!.mime).toBe('image/png');
    expect(items[1]!.name).toBe('任务.pdf');
    expect((created[0]!.attachments as string[]).length).toBe(2);
  });

  it('race.create 文档 11 张拒（先于赛马创建与落盘）', async () => {
    const { rpc, created } = makeRaceRpc();
    const err = await rpcError(
      rpc.handle('race.create', { parentSessionId: 'sess-1', prompt: 'p', contextSeed: '', attachments: docs(11) }, ctx),
    );
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(created).toHaveLength(0);
    expect(saveRemoteAttachments).not.toHaveBeenCalled();
  });

  it('race.steer：仅文档（空文本）放行并进引擎 steer 附件；11 张拒', async () => {
    const group = {
      id: 'race-1',
      stage: 'building',
      interrupted: false,
      sessions: { builder: 'b1', auditor: 'a1' },
      roles: { builder: { engine: 'codex', modelId: '', effort: '' }, auditor: { engine: 'codex', modelId: '', effort: '' } },
    };
    const race = { get: () => group, sendSteering: vi.fn(async () => ({ delivery: 'steered' })) };
    const rpc = new RpcHandler({
      settings: { get: () => ({ language: 'zh', titleGen: undefined, engineOrder: ['codex'] }) },
      sessions: { list: () => [], getMessages: () => [] },
      notifications: {},
      cron: {},
      registry: {},
      tracker: {},
      service: { promptEffort: vi.fn(() => undefined) },
      webPush: {},
      onSettingsChanged: vi.fn(),
      race,
    } as never);

    await expect(
      rpc.handle('race.steer', { raceId: 'race-1', role: 'builder', text: '  ', attachments: [{ name: '补丁.md', mime: 'text/markdown', dataBase64: 'QQ==' }] }, ctx),
    ).resolves.toEqual({ delivery: 'steered' });
    expect(race.sendSteering).toHaveBeenCalledTimes(1);
    const steerArgs = race.sendSteering.mock.calls[0] as unknown[];
    expect(steerArgs[0]).toBe('race-1');
    expect(steerArgs[1]).toBe('b1');
    expect((steerArgs[3] as string[]).length).toBe(1);

    const err = await rpcError(
      rpc.handle('race.steer', { raceId: 'race-1', role: 'builder', text: 'x', attachments: docs(11) }, ctx),
    );
    expect(err.message).toBe('invalid_params: too many attachments');
    expect(race.sendSteering).toHaveBeenCalledTimes(1);
  });
});

describe('session.undo —— 回传 remote-upload 非图片文档', () => {
  it('失效通知标记 undo 原因，供移动端清理旧流式回答', async () => {
    const { rpc, service } = makeSessionRpc();
    await rpc.handle('session.undo', { sessionId: 's1', messageId: 'm1' }, ctx);
    expect(service.push).toHaveBeenCalledWith('session.invalidate', { sessionId: 's1', reason: 'undo' });
  });

  it('文档按 base64 回传（展示名去 uuid），图片仍走 images，工作区文件引用不内联', async () => {
    const sessionDir = join(state.dir, 'remote-attachments', 's1');
    mkdirSync(sessionDir, { recursive: true });
    const docPath = join(sessionDir, '123e4567-e89b-42d3-a456-426614174000-季度报告.pdf');
    const imgPath = join(sessionDir, '123e4567-e89b-42d3-a456-426614174001-shot.png');
    const workspacePath = join(state.dir, 'work', 'main.ts');
    mkdirSync(join(state.dir, 'work'), { recursive: true });
    writeFileSync(docPath, 'PDFDOC');
    writeFileSync(imgPath, Buffer.from('89504e470d0a1a0a', 'hex'));
    writeFileSync(workspacePath, 'const a = 1;');

    const { rpc, sessions } = makeSessionRpc();
    sessions.undoToMessage.mockResolvedValueOnce({ text: 'q', attachments: [docPath, imgPath, workspacePath] });

    const result = (await rpc.handle('session.undo', { sessionId: 's1', messageId: 'm1' }, ctx)) as {
      images?: string[];
      documents?: Array<{ name?: string; mime: string; dataBase64: string }>;
    };
    expect(result.images).toHaveLength(1);
    expect(result.documents).toEqual([
      { name: '季度报告.pdf', mime: 'application/pdf', dataBase64: Buffer.from('PDFDOC').toString('base64') },
    ]);
  });

  it('超过 10MiB 的文档跳过并保留其它（不整批失败）', async () => {
    const sessionDir = join(state.dir, 'remote-attachments', 's2');
    mkdirSync(sessionDir, { recursive: true });
    const bigPath = join(sessionDir, '123e4567-e89b-42d3-a456-426614174010-big.pdf');
    const smallPath = join(sessionDir, '123e4567-e89b-42d3-a456-426614174011-small.pdf');
    writeFileSync(bigPath, Buffer.alloc(8 * 1024 * 1024, 0x41)); // base64 ≈ 10.67MiB > 10MiB
    writeFileSync(smallPath, 'OK');

    const { rpc, sessions } = makeSessionRpc('codex', 'idle');
    sessions.list.mockReturnValue([metaOf('codex', 'idle', 's2')]);
    sessions.undoToMessage.mockResolvedValueOnce({ text: 'q', attachments: [bigPath, smallPath] });

    const result = (await rpc.handle('session.undo', { sessionId: 's2', messageId: 'm1' }, ctx)) as {
      documents?: Array<{ name?: string }>;
    };
    expect(result.documents?.map((d) => d.name)).toEqual(['small.pdf']);
  });

  it('非 remote-upload 的工作区文件不当作上传文档（只回 images/attachments）', async () => {
    const workDir = join(state.dir, 'work2');
    mkdirSync(workDir, { recursive: true });
    const filePath = join(workDir, 'notes.md');
    writeFileSync(filePath, '# hi');

    const { rpc, sessions } = makeSessionRpc('codex', 'idle');
    sessions.list.mockReturnValue([metaOf('codex', 'idle', 's3')]);
    sessions.undoToMessage.mockResolvedValueOnce({ text: 'q', attachments: [filePath] });

    const result = (await rpc.handle('session.undo', { sessionId: 's3', messageId: 'm1' }, ctx)) as {
      documents?: unknown[];
    };
    expect(result.documents).toBeUndefined();
  });
});
