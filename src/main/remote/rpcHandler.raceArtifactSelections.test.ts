/**
 * 远程 RPC 赛马产物魔法贴（RaceArtifactSelection）全链路契约测试：
 *  - session.send：注入 `<race-artifact>` 信封发给引擎，消息库与 displayText 保留短标记与 selections，
 *    自动命名剥离 `(race:...)` 机器出处；
 *  - 纯选区空文本（!text.trim() && selections.length > 0）放行发送/排队/steer；
 *  - 信任边界拦截非法 kind/artifactKind/非数组/超上限；
 *  - 缺 text 时从当前 deps.race 权威群组补齐正文（synced 队列编辑回填兜底）；
 *  - session.goalSet / session.enqueue / session.steerQueued（本机队列项）均正确消费 selections。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

import type {
  AnnotationSelection,
  AppSettings,
  ChatSelection,
  CodeSelection,
  QueuedMessage,
  RaceArtifactSelection,
  SessionMeta,
  TerminalSelection,
  UnifiedMessage,
} from '@shared/types';
import { USER_IMAGE_RETURN_MAX_BYTES } from './attachmentStore';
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

function setup(
  opts: {
    status?: SessionMeta['status'];
    raceBody?: string;
    messages?: UnifiedMessage[];
    outbox?: QueuedMessage[];
    hasOutboxList?: boolean;
  } = {},
) {
  const meta = makeMeta({ status: opts.status ?? 'idle' });
  const sessions: Record<string, unknown> = {
    list: vi.fn(() => [meta]),
    require: vi.fn(() => meta),
    isUndoing: vi.fn(() => false),
    isDispatching: vi.fn(() => false),
    prompt: vi.fn(async (..._args: unknown[]) => ({ delivered: true })),
    steer: vi.fn(async (..._args: unknown[]) => true),
    enqueueRemote: vi.fn(async (..._args: unknown[]) => true),
    removeRemoteQueued: vi.fn(async (..._args: unknown[]) => true),
    getMessages: vi.fn(() => opts.messages ?? []),
    announceUser: vi.fn(),
    setGoal: vi.fn(async (..._args: unknown[]) => undefined),
    rename: vi.fn(),
  };
  if (opts.hasOutboxList !== false) {
    sessions.outboxList = vi.fn(() => opts.outbox ?? []);
  }
  const typedSessions = sessions as {
    list: ReturnType<typeof vi.fn>;
    require: ReturnType<typeof vi.fn>;
    isUndoing: ReturnType<typeof vi.fn>;
    isDispatching: ReturnType<typeof vi.fn>;
    prompt: ReturnType<typeof vi.fn>;
    steer: ReturnType<typeof vi.fn>;
    enqueueRemote: ReturnType<typeof vi.fn>;
    removeRemoteQueued: ReturnType<typeof vi.fn>;
    getMessages: ReturnType<typeof vi.fn>;
    outboxList?: ReturnType<typeof vi.fn>;
    announceUser: ReturnType<typeof vi.fn>;
    setGoal: ReturnType<typeof vi.fn>;
    rename: ReturnType<typeof vi.fn>;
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
  return { rpc, sessions: typedSessions, race };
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

describe('rpcHandler · 全量 4 类魔法贴 selections + removeQueued + selectionSnapshot', () => {
  const codeSel: CodeSelection = {
    id: 'code-1',
    path: '/repo/src/../src/app.ts',
    fileName: 'app.ts',
    ext: 'ts',
    startLine: 5,
    endLine: 12,
    text: 'export const x = 1;',
  };
  const termSel: TerminalSelection = {
    id: 'term-1',
    termId: 'pty-1',
    cwd: '/repo',
    fileName: 'repo',
    text: 'npm test ok',
  };
  const annSel: AnnotationSelection = {
    id: 'ann-1',
    kind: 'annotation',
    instruction: '把提交按钮改宽',
    url: 'https://example.test/form',
    selector: '#submit',
    componentPath: 'Form > SubmitBtn',
    componentSource: 'src/Form.tsx:42',
    box: { x: 10, y: 20, width: 120, height: 36 },
  };

  it('session.send 放行 CodeSelection / TerminalSelection / AnnotationSelection，归一化路径并剥离客户端附件路径', async () => {
    const { rpc, sessions } = setup();
    await rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: '看这三个选区',
        nonce: 'n-all-kinds-1',
        selections: [
          { ...codeSel, ext: undefined },
          termSel,
          {
            ...annSel,
            attachmentPath: '/etc/shadow',
            attachmentPaths: ['/etc/passwd'],
          },
        ],
      },
      ctx,
    );
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
    const [, engineText, , , , , extras] = sessions.prompt.mock.calls[0]! as [
      unknown,
      string,
      unknown,
      unknown,
      unknown,
      unknown,
      { displayText: string; selections: ChatSelection[] },
    ];
    const expectedAppTs = resolve('/repo/src/app.ts');
    expect(engineText).toContain(`<selection path="${expectedAppTs}" lines="5-12">`);
    expect(engineText).toContain('<terminal cwd="/repo">');
    expect(engineText).toContain('<browser-annotation>');
    expect(engineText).toContain('Request: 把提交按钮改宽');
    expect(extras.selections[0]).toEqual({ ...codeSel, path: expectedAppTs, ext: '' });
    expect(extras.selections[1]).toEqual(termSel);
    expect(extras.selections[2]).toEqual(annSel);
    expect('attachmentPath' in (extras.selections[2] as unknown as Record<string, unknown>)).toBe(false);
    expect('attachmentPaths' in (extras.selections[2] as unknown as Record<string, unknown>)).toBe(false);
  });

  it('纯选区空正文自动命名按首个选区类型回退：annotation→instruction，code/terminal→fileName', async () => {
    const annRpc = setup();
    await annRpc.rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: '页面批注：把提交按钮改宽(https://example.test/form)',
        nonce: 'n-title-ann',
        selections: [annSel],
      },
      ctx,
    );
    expect(annRpc.sessions.rename).toHaveBeenCalledWith('s1', '把提交按钮改宽');

    const codeRpc = setup();
    const expectedCodePath = resolve('/repo/src/app.ts');
    await codeRpc.rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: `app.ts#L5-12(${expectedCodePath})`,
        nonce: 'n-title-code',
        selections: [{ ...codeSel, path: '/repo/src/app.ts' }],
      },
      ctx,
    );
    expect(codeRpc.sessions.rename).toHaveBeenCalledWith('s1', 'app.ts');

    const termRpc = setup();
    await termRpc.rpc.handle(
      'session.send',
      {
        sessionId: 's1',
        text: 'repo 1 行(/repo)',
        nonce: 'n-title-term',
        selections: [termSel],
      },
      ctx,
    );
    expect(termRpc.sessions.rename).toHaveBeenCalledWith('s1', 'repo');
  });

  it('信任边界：四处 RPC 入口（send/goalSet/enqueue/steerQueued）均按会话工作区拦截越权 CodeSelection.path', async () => {
    const outsideCode: CodeSelection = { ...codeSel, path: '/etc/passwd' };
    const relativeCode: CodeSelection = { ...codeSel, path: 'src/app.ts' };
    const idleRpc = setup({ status: 'idle' });
    await expect(
      idleRpc.rpc.handle('session.send', { sessionId: 's1', text: 'hi', nonce: 'n-sec-0001', selections: [outsideCode] }, ctx),
    ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: selection_path', data: { path: '/etc/passwd' } });
    await expect(
      idleRpc.rpc.handle('session.goalSet', { sessionId: 's1', text: 'hi', nonce: 'n-sec-0002', selections: [relativeCode] }, ctx),
    ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: selection_path', data: { path: 'src/app.ts' } });

    const busyRpc = setup({ status: 'running' });
    await expect(
      busyRpc.rpc.handle('session.enqueue', { sessionId: 's1', text: 'hi', selections: [outsideCode] }, ctx),
    ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: selection_path', data: { path: '/etc/passwd' } });
    await expect(
      busyRpc.rpc.handle('session.steerQueued', { sessionId: 's1', id: 'q1', text: 'hi', selections: [outsideCode] }, ctx),
    ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: selection_path', data: { path: '/etc/passwd' } });

    expect(idleRpc.sessions.prompt).not.toHaveBeenCalled();
    expect(idleRpc.sessions.setGoal).not.toHaveBeenCalled();
    expect(busyRpc.sessions.enqueueRemote).not.toHaveBeenCalled();
    expect(busyRpc.sessions.steer).not.toHaveBeenCalled();
  });

  it('信任边界：非法 annotation box / url、非法 terminal cwd(\\0)、非法 code 行号/ext 均抛 -32602', async () => {
    const { rpc } = setup();
    await expect(
      rpc.handle(
        'session.send',
        { sessionId: 's1', text: 'hi', nonce: 'n-inv-0001', selections: [{ ...annSel, box: { x: 0, y: 0, width: Number.NaN, height: 10 } }] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      rpc.handle(
        'session.send',
        { sessionId: 's1', text: 'hi', nonce: 'n-inv-0002', selections: [{ ...annSel, url: 'u'.repeat(2049) }] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      rpc.handle(
        'session.send',
        { sessionId: 's1', text: 'hi', nonce: 'n-inv-0003', selections: [{ ...termSel, cwd: '/repo\0bad' }] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      rpc.handle(
        'session.send',
        { sessionId: 's1', text: 'hi', nonce: 'n-inv-0004', selections: [{ ...codeSel, path: '/repo/a.ts', startLine: 10, endLine: 5 }] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      rpc.handle(
        'session.send',
        { sessionId: 's1', text: 'hi', nonce: 'n-inv-0005', selections: [{ ...codeSel, path: '/repo/a.ts', ext: 'e'.repeat(33) }] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('session.removeQueued：被删排队项含 selections 时回带供手机恢复；无选区或缺省时仅回 { ok: true }', async () => {
    const outbox: QueuedMessage[] = [
      { id: 'q-with-sel', text: 'hi', selections: [termSel] },
      { id: 'q-plain', text: 'plain' },
    ];
    const { rpc, sessions } = setup({ outbox });

    const withSel = await rpc.handle('session.removeQueued', { sessionId: 's1', id: 'q-with-sel' }, ctx);
    expect(withSel).toEqual({ ok: true, selections: [termSel] });
    expect(sessions.removeRemoteQueued).toHaveBeenCalledWith('s1', 'q-with-sel');

    const plain = await rpc.handle('session.removeQueued', { sessionId: 's1', id: 'q-plain' }, ctx);
    expect(plain).toEqual({ ok: true });
    expect('selections' in (plain as Record<string, unknown>)).toBe(false);

    const noOutbox = setup({ hasOutboxList: false });
    await expect(noOutbox.rpc.handle('session.removeQueued', { sessionId: 's1', id: 'q-with-sel' }, ctx)).resolves.toEqual({ ok: true });
  });

  it('session.selectionSnapshot：支持 queue:<id> 队列查表与 AnnotationSelection 截图 data URL 内联（含超限/缺失静默省略）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-sel-snap-'));
    try {
      const validPng = join(dir, 'shot.png');
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      writeFileSync(validPng, pngBytes);

      const bigPng = join(dir, 'huge.png');
      writeFileSync(bigPng, Buffer.alloc(USER_IMAGE_RETURN_MAX_BYTES + 1));

      const bmpFile = join(dir, 'unsupported.bmp');
      writeFileSync(bmpFile, Buffer.from([0x42, 0x4d, 0x00, 0x00]));

      const missingPng = join(dir, 'missing.png');

      const annValid: AnnotationSelection = { ...annSel, id: 'ann-valid', attachmentPath: validPng };
      const annHuge: AnnotationSelection = { ...annSel, id: 'ann-huge', attachmentPath: bigPng };
      const annBmp: AnnotationSelection = { ...annSel, id: 'ann-bmp', attachmentPath: bmpFile };
      const annMissing: AnnotationSelection = { ...annSel, id: 'ann-missing', attachmentPath: missingPng };

      const messages: UnifiedMessage[] = [
        {
          kind: 'user',
          id: 'msg-1',
          turnId: 1,
          text: 'check',
          createdAt: 10,
          selections: [annValid, annHuge, annBmp, annMissing],
        },
      ];
      const outbox: QueuedMessage[] = [
        {
          id: 'q-item-1',
          text: 'queued',
          selections: [termSel, annValid],
        },
      ];
      const { rpc } = setup({ messages, outbox });

      const okRes = await rpc.handle('session.selectionSnapshot', { sessionId: 's1', messageId: 'msg-1', selectionId: 'ann-valid' }, ctx);
      expect(okRes).toEqual({
        selection: annValid,
        screenshotDataUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
      });

      const hugeRes = await rpc.handle('session.selectionSnapshot', { sessionId: 's1', messageId: 'msg-1', selectionId: 'ann-huge' }, ctx);
      expect(hugeRes).toEqual({ selection: annHuge });
      expect('screenshotDataUrl' in (hugeRes as Record<string, unknown>)).toBe(false);

      const bmpRes = await rpc.handle('session.selectionSnapshot', { sessionId: 's1', messageId: 'msg-1', selectionId: 'ann-bmp' }, ctx);
      expect(bmpRes).toEqual({ selection: annBmp });

      const missingRes = await rpc.handle('session.selectionSnapshot', { sessionId: 's1', messageId: 'msg-1', selectionId: 'ann-missing' }, ctx);
      expect(missingRes).toEqual({ selection: annMissing });

      const qTermRes = await rpc.handle('session.selectionSnapshot', { sessionId: 's1', messageId: 'queue:q-item-1', selectionId: 'term-1' }, ctx);
      expect(qTermRes).toEqual({ selection: termSel });

      const qAnnRes = await rpc.handle('session.selectionSnapshot', { sessionId: 's1', messageId: 'queue:q-item-1', selectionId: 'ann-valid' }, ctx);
      expect(qAnnRes).toEqual({
        selection: annValid,
        screenshotDataUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
      });

      await expect(
        rpc.handle('session.selectionSnapshot', { sessionId: 's1', messageId: 'queue:unknown', selectionId: 'term-1' }, ctx),
      ).rejects.toMatchObject({ code: 4000, message: 'selection_not_found' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
