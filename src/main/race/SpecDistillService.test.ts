import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RaceDistillEvent } from '@shared/raceDistill';
import type { EngineEvent, SessionMeta, UnifiedMessage } from '@shared/types';
import type { SpecDistillSessionPort } from '../app/sessionPort';
import type { DerivedUsageSnapshot } from '../usage/derivedCostRollup';
import { buildRaceDistillPrompt } from './raceDistillPrompts';
import { SpecDistillService } from './SpecDistillService';

const tempRoots: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-spec-distill-test-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeRig {
  userDataDir: string;
  scratchRoot: string;
  service: SpecDistillService;
  events: RaceDistillEvent[];
  createdReqs: Array<Record<string, unknown>>;
  promptCalls: Array<{ sid: string; text: string; attachments?: string[]; effort?: string }>;
  cancelledIds: string[];
  deletedIds: string[];
  emitSessionEvent: (sid: string, ev: EngineEvent) => void;
  emitHostDeleted: (sid: string) => void;
  derivedUsageOf: (hostId: string) => DerivedUsageSnapshot[];
  metas: Map<string, SessionMeta>;
}

function createRig(opts: {
  usageBySession?: Record<string, { input: number; output: number; cached: number; costUsd: number }>;
  hostMessages?: UnifiedMessage[];
  onPrompt?: (sid: string, text: string, emit: (ev: EngineEvent) => void) => void | Promise<void>;
  /** 模拟真实适配器：prompt() 阻塞直至 cancel(sid) 或 turn.ended 触发。 */
  blockPromptUntilSettled?: boolean;
  onDelete?: (sid: string) => void | Promise<void>;
  getSupportedEfforts?: (engine: string, modelId: string | undefined) => readonly string[] | undefined | Promise<readonly string[] | undefined>;
  attemptTimeoutMs?: number;
  stateFileContents?: string;
  strandedScratchIds?: readonly string[];
  residualSessionIds?: readonly string[];
} = {}): FakeRig {
  const userDataDir = makeTempRoot();
  const scratchRoot = join(userDataDir, 'scratch');
  mkdirSync(scratchRoot, { recursive: true });
  const metas = new Map<string, SessionMeta>();
  const hostMeta: SessionMeta = {
    id: 'host-session-1',
    engine: 'claude',
    title: 'Host',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'claude-sonnet',
    effort: 'high',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    locked: false,
  };
  metas.set(hostMeta.id, hostMeta);
  for (const id of opts.residualSessionIds ?? []) {
    metas.set(id, { ...hostMeta, id, cwd: '', derivedKind: 'specDistill' });
  }
  for (const id of opts.strandedScratchIds ?? []) {
    mkdirSync(join(scratchRoot, id), { recursive: true });
  }
  if (opts.stateFileContents !== undefined) {
    writeFileSync(join(userDataDir, 'spec-distill-state.json'), opts.stateFileContents);
  }

  const listeners = new Map<string, Set<(ev: EngineEvent) => void>>();
  const deleteListeners = new Set<(sid: string) => void>();
  const promptSettleBySid = new Map<string, () => void>();
  let usageResolver: ((pid: string) => DerivedUsageSnapshot[]) | undefined;
  let seq = 0;
  const createdReqs: Array<Record<string, unknown>> = [];
  const promptCalls: Array<{ sid: string; text: string; attachments?: string[]; effort?: string }> = [];
  const cancelledIds: string[] = [];
  const deletedIds: string[] = [];
  const events: RaceDistillEvent[] = [];

  const emitSessionEvent = (sid: string, ev: EngineEvent): void => {
    for (const cb of [...(listeners.get(sid) ?? [])]) cb(ev);
    if (ev.type === 'turn.ended') {
      promptSettleBySid.get(sid)?.();
      promptSettleBySid.delete(sid);
    }
  };

  const defaultHostMessages: UnifiedMessage[] = opts.hostMessages ?? [
    { kind: 'user', id: 'u1', turnId: 1, text: 'Build feature X', createdAt: 1 },
  ];

  const port: SpecDistillSessionPort = {
    list: () => [...metas.values()],
    metaOf: (id) => metas.get(id),
    hasSession: (id) => metas.has(id),
    isArchived: (id) => Boolean(metas.get(id)?.archived),
    getMessages: (id) => (id === hostMeta.id ? defaultHostMessages : []),
    scratchRoot: () => scratchRoot,
    scratchDirOf: (id) => join(scratchRoot, id),
    create: async (req) => {
      createdReqs.push(req as unknown as Record<string, unknown>);
      seq += 1;
      const sid = `tempdistill_${seq}_abcdef`;
      const cwd = join(scratchRoot, sid);
      mkdirSync(cwd, { recursive: true });
      const m: SessionMeta = {
        ...hostMeta,
        id: sid,
        engine: req.engine,
        cwd,
        derivedKind: req.derivedKind,
        parentId: undefined,
      };
      metas.set(sid, m);
      return m;
    },
    prompt: async (sid, text, attachments, effort) => {
      promptCalls.push({ sid, text, attachments, effort });
      if (opts.blockPromptUntilSettled) {
        const settled = new Promise<void>((resolveSettle) => {
          promptSettleBySid.set(sid, resolveSettle);
        });
        await opts.onPrompt?.(sid, text, (ev) => emitSessionEvent(sid, ev));
        await settled;
        return { delivered: true } as never;
      }
      await opts.onPrompt?.(sid, text, (ev) => emitSessionEvent(sid, ev));
      return { delivered: true } as never;
    },
    cancel: async (sid) => {
      cancelledIds.push(sid);
      promptSettleBySid.get(sid)?.();
      promptSettleBySid.delete(sid);
      return { cancelled: true } as never;
    },
    delete: async (id) => {
      await opts.onDelete?.(id);
      deletedIds.push(id);
      metas.delete(id);
    },
    subscribe: (sid, cb) => {
      let set = listeners.get(sid);
      if (!set) {
        set = new Set();
        listeners.set(sid, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    },
    snapshotSessionUsage: (sid) => {
      const u = opts.usageBySession?.[sid];
      if (!u) return undefined;
      return {
        usage: {
          inputTokens: u.input,
          outputTokens: u.output,
          cachedInputTokens: u.cached,
          totalTokens: u.input + u.output,
        },
        costUsd: u.costUsd,
        resolvedModel: 'claude-sonnet',
      };
    },
    registerDerivedSessionsResolver: () => () => {},
    registerDerivedUsageResolver: (_kind, resolver) => {
      usageResolver = resolver;
      return () => {};
    },
    domainEvents: {
      onSessionDeleted: (cb) => {
        deleteListeners.add(cb);
        return () => deleteListeners.delete(cb);
      },
      onSessionArchived: () => () => {},
      onSessionClosed: () => () => {},
    },
  };

  let idSeq = 0;
  const service = new SpecDistillService({
    sessions: port,
    userDataDir: () => userDataDir,
    onEvent: (ev) => events.push(ev),
    getSupportedEfforts: opts.getSupportedEfforts,
    attemptTimeoutMs: opts.attemptTimeoutMs,
    nextId: () => `task_${++idSeq}_12345678`,
    now: () => 1_700_000_000_000,
  });

  return {
    userDataDir,
    scratchRoot,
    service,
    events,
    createdReqs,
    promptCalls,
    cancelledIds,
    deletedIds,
    emitSessionEvent,
    emitHostDeleted: (sid) => {
      metas.delete(sid);
      for (const cb of deleteListeners) cb(sid);
    },
    derivedUsageOf: (hostId) => usageResolver?.(hostId) ?? [],
    metas,
  };
}

describe('SpecDistillService', () => {
  it('异步初始化成功：start 等待状态读取完成后才创建临时会话并保留既有用量账本', async () => {
    const rig = createRig({
      stateFileContents: JSON.stringify({
        version: 1,
        inflightScratch: [],
        usageRecords: {
          'old-task:old-temp': {
            hostSessionId: 'host-session-1',
            taskId: 'old-task',
            tempSessionId: 'old-temp',
            snapshot: {
              derivedSessionId: 'old-temp',
              snapshotKey: 'old-task:old-temp',
              input: 7,
              output: 3,
              cached: 0,
              ts: 1,
            },
          },
        },
      }),
      onPrompt: (_sid, _text, emit) => {
        emit({ type: 'text.delta', turnId: 1, text: '## 目标\n完成 X' });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
    });

    const startPromise = rig.service.start({
      hostSessionId: 'host-session-1',
      mode: 'build_audit',
      launchRunId: 'async-ready',
    });
    expect(rig.createdReqs).toHaveLength(0);
    const { taskId } = await startPromise;
    await vi.waitFor(() => {
      expect(rig.events.some((e) => e.taskId === taskId && e.status === 'done')).toBe(true);
    });
    expect(rig.derivedUsageOf('host-session-1').map((u) => u.snapshotKey)).toEqual(['old-task:old-temp']);
  });

  it('异步初始化失败与损坏条目容错：非法 JSON 或 [null]/{k:null} 均安全恢复不抛错', async () => {
    const rigBadJson = createRig({
      stateFileContents: '{invalid json',
      onPrompt: (_sid, _text, emit) => {
        emit({ type: 'text.delta', turnId: 1, text: '## 目标\n完成 X' });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
    });
    const { taskId } = await rigBadJson.service.start({
      hostSessionId: 'host-session-1',
      mode: 'build_audit',
      launchRunId: 'async-ready-failure',
    });
    await vi.waitFor(() => {
      expect(rigBadJson.events.some((e) => e.taskId === taskId && e.status === 'done')).toBe(true);
    });

    const rigNullEntries = createRig({
      stateFileContents: JSON.stringify({
        version: 1,
        inflightScratch: [null, { bad: true }],
        usageRecords: { bad1: null, __proto__: { polluted: true } },
      }),
    });
    await expect(rigNullEntries.service.sweepStranded()).resolves.toEqual({
      removedDirs: 0,
      keptInvalid: 0,
      removedSessions: 0,
    });
    expect(rigNullEntries.derivedUsageOf('host-session-1')).toEqual([]);
  });

  it('JSON 字符串 contextRecipe 正确解包送入提示词，且带 [图 1] 编号而不发图片本体', async () => {
    const rig = createRig({
      hostMessages: [
        {
          kind: 'user',
          id: 'u1',
          turnId: 1,
          text: '请按截图调整登录弹窗间距',
          attachments: ['/tmp/shot-login.png', '/tmp/spec.pdf'],
          createdAt: 1,
        },
      ],
      getSupportedEfforts: async () => ['low', 'medium', 'high'],
      onPrompt: (_sid, _text, emit) => {
        emit({ type: 'text.delta', turnId: 1, text: '## 目标\n按 [图 1] 调整登录弹窗间距' });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
    });

    const { taskId } = await rig.service.start({
      hostSessionId: 'host-session-1',
      mode: 'build_audit',
      launchRunId: 'recipe-parse',
      contextRecipe: JSON.stringify({ version: 1, mode: 'conversation', includedIds: ['u1'] }),
    });

    await vi.waitFor(() => {
      expect(rig.events.some((e) => e.taskId === taskId && e.status === 'done')).toBe(true);
    });
    expect(rig.promptCalls).toHaveLength(1);
    expect(rig.promptCalls[0]!.text).toContain('请按截图调整登录弹窗间距');
    expect(rig.promptCalls[0]!.text).toContain('[图 1]');
    // 严禁把图片本体传给提炼会话
    expect(rig.promptCalls[0]!.attachments).toBeUndefined();
    // 思考档按有序目录从 high 降一档至 medium
    expect(rig.createdReqs[0]).toMatchObject({ effort: 'medium', modelId: 'claude-sonnet' });
    const doneEvent = rig.events.find((e) => e.taskId === taskId && e.status === 'done');
    expect(doneEvent?.snapshot.sourceTurnCount).toBe(1);
    expect(doneEvent?.snapshot.inheritedImageCount).toBe(1);
  });

  it('阻塞型适配器下 L2 污染经 queueMicrotask 主动 cancel 解除死锁并重试，复合键独立落账且携带 engine', async () => {
    let callNo = 0;
    const rig = createRig({
      blockPromptUntilSettled: true,
      usageBySession: {
        tempdistill_1_abcdef: { input: 100, output: 20, cached: 5, costUsd: 0.01 },
        tempdistill_2_abcdef: { input: 200, output: 80, cached: 10, costUsd: 0.03 },
      },
      onPrompt: (_sid, _text, emit) => {
        callNo += 1;
        if (callNo === 1) {
          emit({ type: 'permission.request', turnId: 1, requestId: 'p1', isQuestion: false, title: 'Read?', options: [] });
          return;
        }
        // compact tool 不应误判污染
        emit({ type: 'tool.upsert', turnId: 1, toolCallId: 'tc-compact', toolKind: 'compact', status: 'completed', title: 'Compact' });
        emit({ type: 'text.delta', turnId: 1, text: '## 目标\n完成 X' });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
    });

    const { taskId } = await rig.service.start({
      hostSessionId: 'host-session-1',
      mode: 'build_audit',
      launchRunId: '1',
      contextRecipe: JSON.stringify({ version: 1, mode: 'conversation', includedIds: ['u1'] }),
    });

    await vi.waitFor(() => {
      expect(rig.events.some((e) => e.taskId === taskId && e.status === 'done')).toBe(true);
    });

    expect(rig.cancelledIds).toContain('tempdistill_1_abcdef');
    expect(rig.promptCalls[0]!.text).toContain('Build feature X');
    expect(rig.createdReqs[0]).toMatchObject({
      cwd: '',
      derivedKind: 'specDistill',
      scheduleAntigravitySlot: true,
    });
    expect(rig.deletedIds).toEqual(['tempdistill_1_abcdef', 'tempdistill_2_abcdef']);

    const usage = rig.derivedUsageOf('host-session-1');
    expect(usage).toHaveLength(2);
    expect(usage.every((u) => u.engine === 'claude')).toBe(true);
    expect(usage.map((u) => u.snapshotKey).sort()).toEqual([
      `${taskId}:tempdistill_1_abcdef`,
      `${taskId}:tempdistill_2_abcdef`,
    ]);
    expect(usage.reduce((s, u) => s + u.input, 0)).toBe(300);

    // 宿主删除后清理用量账本且不会在途复活
    rig.emitHostDeleted('host-session-1');
    await vi.waitFor(() => {
      expect(rig.derivedUsageOf('host-session-1')).toHaveLength(0);
    });
  });

  it('连续二次污染终止为 contaminated；无标题/空输出终止为 error 而非 done', async () => {
    const rigContam = createRig({
      blockPromptUntilSettled: true,
      onPrompt: (_sid, _text, emit) => {
        emit({ type: 'tool.upsert', turnId: 1, toolCallId: 'tc1', toolKind: 'read', status: 'in_progress', title: 'Read' });
      },
    });
    const { taskId } = await rigContam.service.start({
      hostSessionId: 'host-session-1',
      mode: 'audit_repair',
      launchRunId: '2',
    });
    await vi.waitFor(() => {
      expect(rigContam.events.some((e) => e.taskId === taskId && e.status === 'contaminated')).toBe(true);
    });
    expect(rigContam.deletedIds).toHaveLength(2);

    const rigEmpty = createRig({
      onPrompt: (_sid, _text, emit) => {
        emit({ type: 'text.delta', turnId: 1, text: '只有闲聊没有二级标题' });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
    });
    const emptyRes = await rigEmpty.service.start({
      hostSessionId: 'host-session-1',
      mode: 'full',
      launchRunId: '3',
    });
    await vi.waitFor(() => {
      expect(rigEmpty.events.some((e) => e.taskId === emptyRes.taskId && e.status === 'error')).toBe(true);
    });
    expect(rigEmpty.events.find((e) => e.taskId === emptyRes.taskId && e.status === 'error')?.snapshot.error).toBe(
      'distill_empty_output',
    );
  });

  it('同宿主单飞替换发射旧 taskId cancelled；跨引擎覆盖不误继承宿主 modelId', async () => {
    const rig = createRig({
      blockPromptUntilSettled: true,
      onPrompt: (sid, _text, emit) => {
        if (sid === 'tempdistill_2_abcdef') {
          emit({ type: 'text.delta', turnId: 1, text: '## 目标\n新任务' });
          emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
        }
      },
    });
    const first = await rig.service.start({
      hostSessionId: 'host-session-1',
      mode: 'build_audit',
      launchRunId: '1',
    });
    const second = await rig.service.start({
      hostSessionId: 'host-session-1',
      mode: 'audit_repair',
      launchRunId: '2',
      engine: 'codex',
    });
    await vi.waitFor(() => {
      expect(rig.events.some((e) => e.taskId === second.taskId && e.status === 'done')).toBe(true);
    });
    expect(rig.events.some((e) => e.taskId === first.taskId && e.status === 'cancelled')).toBe(true);
    const secondCreate = rig.createdReqs.find((r) => r.engine === 'codex');
    expect(secondCreate?.modelId).toBeUndefined();
  });

  it('sweepStranded 与并发 start 串行隔离：不覆盖新任务账本、不误删刚启动的临时会话', async () => {
    const firstId = 'validstale_123456';
    let releaseFirstDelete = (): void => {};
    const firstDeleteGate = new Promise<void>((resolveGate) => {
      releaseFirstDelete = resolveGate;
    });
    const deleteAttempts: string[] = [];
    const rig = createRig({
      strandedScratchIds: [firstId],
      residualSessionIds: ['residual-spec-1'],
      stateFileContents: JSON.stringify({
        version: 1,
        inflightScratch: [{ taskId: 't-0', hostSessionId: 'host-session-1', tempSessionId: firstId, startedAt: 1 }],
        usageRecords: {},
      }),
      onDelete: async (id) => {
        deleteAttempts.push(id);
        if (id === 'residual-spec-1') await firstDeleteGate;
      },
      onPrompt: (_sid, _text, emit) => {
        emit({ type: 'text.delta', turnId: 1, text: '## 目标\n并发安全' });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
    });

    const sweepPromise = rig.service.sweepStranded();
    await vi.waitFor(() => {
      expect(deleteAttempts).toEqual(['residual-spec-1']);
    });
    // 清扫进行中发起 start：等待清扫门闩释放后才建会话
    const startPromise = rig.service.start({
      hostSessionId: 'host-session-1',
      mode: 'build_audit',
      launchRunId: 'during-sweep',
    });
    expect(rig.createdReqs).toHaveLength(0);

    releaseFirstDelete();
    await expect(sweepPromise).resolves.toEqual({ removedDirs: 1, keptInvalid: 0, removedSessions: 1 });
    const { taskId } = await startPromise;
    await vi.waitFor(() => {
      expect(rig.events.some((e) => e.taskId === taskId && e.status === 'done')).toBe(true);
    });
  });

  it('sweepStranded 四重防逃逸：拒绝非法 ID、遗留不一致路径与符号链接，清理合法残余目录与 sessions 残留', async () => {
    const userDataDir = makeTempRoot();
    const scratchRoot = join(userDataDir, 'scratch');
    const outsideDir = makeTempRoot();
    const validDir = join(scratchRoot, 'validstale_123456');
    const linkDir = join(scratchRoot, 'symlinked_123456');
    mkdirSync(validDir, { recursive: true });
    symlinkSync(outsideDir, linkDir);

    writeFileSync(
      join(userDataDir, 'spec-distill-state.json'),
      JSON.stringify({
        version: 1,
        inflightScratch: [
          { taskId: 't-bad-id', hostSessionId: 'h1', tempSessionId: '../escape', startedAt: 1 },
          { taskId: 't-mismatch', hostSessionId: 'h1', tempSessionId: 'mismatch_1234567', scratchDir: outsideDir, startedAt: 1 },
          { taskId: 't-symlink', hostSessionId: 'h1', tempSessionId: 'symlinked_123456', startedAt: 1 },
          { taskId: 't-valid', hostSessionId: 'h1', tempSessionId: 'validstale_123456', startedAt: 1 },
        ],
        usageRecords: {},
      }),
    );

    const metas = new Map<string, SessionMeta>();
    metas.set('residual-spec-1', {
      id: 'residual-spec-1',
      engine: 'claude',
      title: 'stale',
      cwd: '',
      chatMode: 'chat',
      modelId: '',
      effort: '',
      permissionMode: 'default',
      planMode: false,
      derivedKind: 'specDistill',
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      locked: false,
    });
    const deleted: string[] = [];
    const port: SpecDistillSessionPort = {
      list: () => [...metas.values()],
      metaOf: (id) => metas.get(id),
      hasSession: (id) => metas.has(id),
      isArchived: () => false,
      getMessages: () => [],
      scratchRoot: () => scratchRoot,
      scratchDirOf: (id) => join(scratchRoot, id),
      create: async () => { throw new Error('unused'); },
      prompt: async () => { throw new Error('unused'); },
      cancel: async () => ({ cancelled: false } as never),
      delete: async (id) => {
        deleted.push(id);
        metas.delete(id);
      },
      subscribe: () => () => {},
      snapshotSessionUsage: () => undefined,
      registerDerivedSessionsResolver: () => () => {},
      registerDerivedUsageResolver: () => () => {},
      domainEvents: {
        onSessionDeleted: () => () => {},
        onSessionArchived: () => () => {},
        onSessionClosed: () => () => {},
      },
    };
    const svc = new SpecDistillService({ sessions: port, userDataDir: () => userDataDir });
    const res = await svc.sweepStranded();
    expect(res).toEqual({ removedDirs: 1, keptInvalid: 3, removedSessions: 1 });
    expect(existsSync(validDir)).toBe(false);
    expect(existsSync(outsideDir)).toBe(true);
    expect(deleted).toEqual(['residual-spec-1']);
    const persisted = JSON.parse(readFileSync(join(userDataDir, 'spec-distill-state.json'), 'utf8')) as {
      inflightScratch: Array<{ taskId: string }>;
    };
    expect(persisted.inflightScratch.map((r) => r.taskId)).toEqual(['t-bad-id', 't-mismatch', 't-symlink']);
  });
});

describe('buildRaceDistillPrompt（4 模式侧重与红队规则）', () => {
  it('按 4 档模式注入差异化指导并包含核心红队安全纪律', () => {
    const auditZh = buildRaceDistillPrompt({
      mode: 'audit_repair',
      transcriptBlock: '<transcript-abcd1234>\n内容\n</transcript-abcd1234>',
      transcriptTagName: 'transcript-abcd1234',
      userPrefix: '重点检查权限绕过',
      lang: 'zh',
    });
    expect(auditZh).toContain('可证伪的验收判据');
    expect(auditZh).toContain('不对称采纳');
    expect(auditZh).toContain('local://');
    expect(auditZh).toContain('重点检查权限绕过');

    const fullEn = buildRaceDistillPrompt({
      mode: 'full',
      transcriptBlock: '<transcript-abcd1234>\nbody\n</transcript-abcd1234>',
      transcriptTagName: 'transcript-abcd1234',
      lang: 'en',
    });
    expect(fullEn).toContain('WITHOUT locking in an unapproved technical route');
    expect(fullEn).toContain('Asymmetric adoption');
  });
});

describe('SpecDistillService · 通道 A assistantPolicy 透传', () => {
  const HOST_MSGS = [
    { kind: 'user' as const, id: 'u1', turnId: 1, text: '第1轮要求', createdAt: 1 },
    { kind: 'text' as const, id: 'a1', turnId: 1, text: '第1轮实施汇报内容', streaming: false, createdAt: 2 },
    { kind: 'user' as const, id: 'u2', turnId: 2, text: '第2轮追加', createdAt: 3 },
    { kind: 'text' as const, id: 'a2', turnId: 2, text: '第2轮末轮助手回复', streaming: false, createdAt: 4 },
  ];

  async function runDistill(recipe: Record<string, unknown>, runId: string): Promise<string> {
    const rig = createRig({
      hostMessages: HOST_MSGS,
      onPrompt: (_sid, _text, emit) => {
        emit({ type: 'text.delta', turnId: 1, text: '## 目标\n完成任务' });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
    });
    const { taskId } = await rig.service.start({
      hostSessionId: 'host-session-1',
      mode: 'build_audit',
      launchRunId: runId,
      contextRecipe: JSON.stringify(recipe),
    });
    await vi.waitFor(() => {
      expect(rig.events.some((e) => e.taskId === taskId && e.status === 'done')).toBe(true);
    });
    return rig.promptCalls[0]!.text;
  }

  it('user-only → exclude-all，不泄露任何轮次助手正文或实施汇报回填', async () => {
    const text = await runDistill(
      { version: 1, mode: 'user-only', includedIds: ['u1', 'u2'], defaultStrippedIds: ['u1'] },
      'policy-uo',
    );
    expect(text).toContain('第1轮要求');
    expect(text).toContain('第2轮追加');
    expect(text).not.toContain('第1轮实施汇报内容');
    expect(text).not.toContain('第2轮末轮助手回复');
  });

  it('default-isolated → 通道 A 按 4 条件定向回填非末轮默认隔离汇报，不回填末轮', async () => {
    const text = await runDistill(
      {
        version: 1,
        mode: 'conversation',
        assistantPolicy: 'default-isolated',
        includedIds: ['u1', 'u2'],
        defaultStrippedIds: ['u1', 'u2'],
      },
      'policy-def',
    );
    expect(text).toContain('前任助手实施汇报');
    expect(text).toContain('第1轮实施汇报内容');
    expect(text).not.toContain('第2轮末轮助手回复');
  });

  it('include-all → 解除 defaultStrippedIds，但仍保留手动 stripAssistantIds', async () => {
    const text = await runDistill(
      {
        version: 1,
        mode: 'conversation',
        assistantPolicy: 'include-all',
        includedIds: ['u1', 'u2'],
        defaultStrippedIds: ['u1'],
        stripAssistantIds: ['u2'],
      },
      'policy-inc',
    );
    expect(text).toContain('第1轮实施汇报内容');
    expect(text).not.toContain('第2轮末轮助手回复');
  });
});
