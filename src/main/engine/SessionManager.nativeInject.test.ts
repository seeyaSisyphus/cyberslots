/**
 * 原生交接的**接线**回归（SessionManager 侧）：
 *   1. omp（文件级 codec，第三个接入引擎）—— 预置引擎侧 id、不注入 contextSeed、
 *      产物落**临时 agentdir** 的 sessions 分区、失败回落文本种子且留痕；
 *   2. **协议级 codec 的延迟注入骨架**（只有 `inject` 没有 `encode`）—— 这里用
 *      `vi.mock('./codec')` 注入一个假协议级 codec（挂在 `opencode` 名下；真注册表里
 *      该引擎已是**真**协议级 codec，本文件仍用假实现是为了让流程骨架不依赖任何
 *      真 codec）把流程锁住：fork 落持久化标记 + **区间正确的预置回执**、引擎会话
 *      建好后注入、成功清标记并覆盖回执、失败/闸门关/陈旧标记都回落文本种子并留痕、
 *      标记持久化且重启后仍生效、engineSessionId 由 adapter 提供而非预置。
 *
 * 安全：`PI_CODING_AGENT_DIR` 指向临时目录，且**重定向失败即当场抛错**
 *（绝不在用户真实 `~/.omp` 上做写盘测试）。
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dir: '',
  window: 0,
  /** 假协议级 codec 的行为开关（用例按需改）：成功返回的统计 / 是否抛错。 */
  injectThrows: false,
  /** 注入结果里「未内联图片数」（capability.images=false → 分割线须如实披露，用例验它）。 */
  injectImagesSkipped: 0,
  /** codec 的可用性闸门（`available()`）：false = 本环境下这条路不可用。 */
  codecUnavailable: false,
  /** 注入失败阶段（NativeInjectFailure.phase）；null = 不按阶段抛错。 */
  injectPhase: null as null | 'pre-import' | 'imported-unverified' | 'session-destroyed',
  injectCalls: [] as { messages: unknown[]; ctx: Record<string, unknown> }[],
}));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => state.window }));
/**
 * 注册表桩：真 codec 原样保留（claude/codex/omp 的接线用例照跑），只给
 * `opencode` 挂一个**假协议级 codec**（没有 encode / materialize ⇒ 协议级）。
 * 这是本文件存在的理由 —— 真注册表里刻意没有协议级 codec。
 */
vi.mock('./codec', async (importOriginal) => {
  const real = await importOriginal<typeof import('./codec')>();
  const fake = {
    engine: 'opencode' as const,
    capability: { images: false, toolTurns: true, note: '测试用假协议级 codec（无产物，只有 inject）' },
    // 可用性闸门：调用方必须问它（协议级 codec 的闸门同样不能由调用方替判）。
    available: () => !state.codecUnavailable,
    inject: async (messages: unknown[], ctx: Record<string, unknown>) => {
      state.injectCalls.push({ messages, ctx });
      if (state.injectPhase) throw new NativeInjectFailure(state.injectPhase, 'inject phase boom');
      if (state.injectThrows) throw new Error('inject boom');
      return {
        turns: 2,
        toolCalls: 3,
        images: 0,
        imagesSkipped: state.injectImagesSkipped,
        skipped: { thinking: 1, turnEnd: 1, system: 1 },
      };
    },
  };
  return {
    ...real,
    codecFor: (engine: string) => (engine === 'opencode' ? fake : real.codecFor(engine as never)),
  };
});

import type { EngineEventEnvelope, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import type { RaceContextSnapshot } from '@shared/raceContext';
import { worktreeService } from '../worktree/WorktreeService';
import { NativeInjectFailure } from './codec';
import { log } from '../log/logger';
import { estimateSeedTokens } from './historySeed';
import { minimalPdf } from '../../../test/helpers/minimalPdf';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
let forkSpy: { mockRestore: () => void } | undefined;
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-nativeinject-'));
  dirs.push(state.dir);
  state.window = 10_000_000;
  state.injectThrows = false;
  state.injectPhase = null;
  state.injectImagesSkipped = 0;
  state.codecUnavailable = false;
  state.injectCalls.length = 0;
  forkSpy = vi.spyOn(worktreeService, 'forkFrom').mockImplementation(async () => {
    throw new Error('worktreeService.forkFrom 不该被调用（本套件用例都不带 worktree）');
  });
});
afterEach(() => {
  forkSpy?.mockRestore();
  forkSpy = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(engineDefaults: Record<string, { modelId?: string; effort?: string }> = {}): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults,
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
    // 文档附件策略：协议级注入会走 `documentPlan`（引擎能力 × 用户策略 × 模型模态），
    // 缺这组默认值时会在 `channelDefaultMode` 读到 undefined —— 与真实设置同形。
    documentAttachments: { kimiKap: 'auto', opencodePdf: 'auto', overrides: [] },
    mcpManager: false,
    mcpServers: [],
  };
  return new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: 'D:/repo',
    chatMode: 'work',
    modelId: 'base-model',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

function injectSession(sm: SessionManager, meta: SessionMeta): Live {
  const live: Live = { meta, adapter: undefined, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  (sm as unknown as { sessions: Map<string, Live> }).sessions.set(meta.id, live);
  return live;
}

const liveSessions = (sm: SessionManager): Map<string, Live> => (sm as unknown as { sessions: Map<string, Live> }).sessions;

/** 历史直接写进 messageStore（不落盘、不跑 reconcile）。 */
function seedMessages(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  const store = (sm as unknown as { messageStore: { append: (s: string, m: UnifiedMessage) => void } }).messageStore;
  for (const m of messages) store.append(id, m);
}

const userMsg = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n}`, createdAt: n });
const textMsg = (n: number, text = `回答 ${n} 的内容`): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text, streaming: false, createdAt: n });

/** n 轮历史；第 1 轮带一次工具调用（验证工具回合进产物）。 */
function history(n: number, longToolOut = 0): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(userMsg(i));
    if (i === 1) {
      out.push({
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        toolCallId: 'toolu_x',
        title: 'D:/repo/a.ts',
        toolKind: 'read',
        status: 'completed',
        locations: ['D:/repo/a.ts'],
        content: { text: longToolOut ? `HEAD${'x'.repeat(longToolOut)}TAIL` : '文件内容' },
        createdAt: 1,
      });
    }
    out.push(textMsg(i));
  }
  return out;
}

/** 新建会话（fork 产物）的系统消息（分割线/公告）。messageStore 是
 *  SessionManager 的内部实现，测试经这一个具名探针读它（不在各处内联断言）。 */
const systemMsgs = (sm: SessionManager, id: string): Extract<UnifiedMessage, { kind: 'system' }>[] => {
  const store = sm as unknown as { messageStore: { get: (s: string) => UnifiedMessage[] } };
  return store.messageStore
    .get(id)
    .filter((m): m is Extract<UnifiedMessage, { kind: 'system' }> => m.kind === 'system');
};

const systemTexts = (sm: SessionManager, id: string): string[] => systemMsgs(sm, id).map((m) => m.text);

/** 测试探针：立即冲刷 16ms 合批窗口（断言信封内容用，不等墙钟）。 */
const flushBatch = (sm: SessionManager): void => {
  const priv = sm as unknown as { flushBatchNow: () => void };
  priv.flushBatchNow();
};

/** 系统消息的**明细字段**（`detail`）。2026-09-28 契约迁移：分割线的统计明细
 *  （轮数 / 工具调用 / 图片 / 未内联数）从 `text` 迁到 `detail`，双端渲染成 ⓘ
 *  弹层 —— 窄屏不再被长统计文本撑破。断言明细必须读这里。 */
const systemDetails = (sm: SessionManager, id: string): string[] => systemMsgs(sm, id).map((m) => m.detail ?? '');

/** 假 omp agentdir 下所有会话文件（相对路径）。 */
function sessionFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith('.jsonl')) out.push(p);
    }
  };
  walk(join(root, 'sessions'));
  return out;
}

/** mock buildAdapter：返回只实现 start/dispose（可选注入通道 / 文档能力）的假 adapter。 */
function stubBuildAdapter(
  sm: SessionManager,
  nextId: string,
  transport?: unknown,
  extras?: Record<string, unknown>,
): { spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(async () => ({
    start: vi.fn(async () => ({ engineSessionId: nextId })),
    dispose: vi.fn(async () => undefined),
    ...(transport === undefined ? {} : { nativeInjectTransport: () => transport }),
    ...(extras ?? {}),
  }));
  (sm as unknown as { buildAdapter: unknown }).buildAdapter = spy;
  return { spy };
}

// ─────────────────────────── omp（文件级）接线 ───────────────────────────

describe('原生交接（omp 目标 + 全量档）：产物落临时 agentdir', () => {
  let fakeAgentDir = '';
  let prevAgentDir: string | undefined;
  let auditSpy: { mockRestore: () => void } | undefined;

  beforeEach(async () => {
    fakeAgentDir = mkdtempSync(join(tmpdir(), 'sm-omp-agent-'));
    dirs.push(fakeAgentDir);
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
    const { ompSessionStorage } = await import('./ompShared/ompHome');
    if (ompSessionStorage().agentDir !== fakeAgentDir) {
      throw new Error(`PI_CODING_AGENT_DIR 未被指向临时目录（拿到 ${ompSessionStorage().agentDir}）—— 拒绝在真实 ~/.omp 上跑写盘测试`);
    }
    const { compatAudit } = await import('./compatAudit');
    auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
  });
  afterEach(() => {
    auditSpy?.mockRestore();
    auditSpy = undefined;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  });

  it('★ omp 目标 + 全量档：预置引擎侧 id（UUIDv7）、不注入 contextSeed、无待注入标记', async () => {
    const sm = makeSM({ 'omp': { modelId: 'openrouter/google/gemini-2.5-flash-lite' } });
    injectSession(sm, metaOf('s1', 'claude'));
    seedMessages(sm, 's1', history(2, 25_000));

    const created = await sm.forkToEngine('s1', 'omp');
    // 引擎侧 id 由 codec 仲裁（omp 实测是 UUIDv7 形状 —— 文件级档在这里就定死）
    expect(created.engineSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(created.contextSeed).toBeUndefined();
    expect('contextSeed' in created).toBe(false);
    expect(created.nativeHandoverPending).toBeUndefined(); // 协议级才用这个标记

    const files = sessionFiles(fakeAgentDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toContain(created.engineSessionId!);
    const lines = readFileSync(files[0]!, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    // 表头首行 + id 与预置值同源
    expect(lines[0]!.type).toBe('session');
    expect(lines[0]!.id).toBe(created.engineSessionId);
    expect(lines[0]!.cwd).toBe('D:/repo');
    // 工具回合配对落地（工具名走 omp 内置清单：read）
    const call = lines.find((l) => l.message?.content?.[0]?.type === 'toolCall')!;
    const out = lines.find((l) => l.message?.role === 'toolResult')!;
    expect(call.message.content[0].name).toBe('read');
    expect(out.message.toolCallId).toBe(call.message.content[0].id);

    // 分割线如实披露原生档（与文本档「全量交接 N 轮 ≈T tokens」可区分）
    const divider = systemTexts(sm, created.id).find((t) => t.startsWith('⇄ '))!;
    // omp 的 capability.images 已是 true（图片走 blob 实体，探针实证）→ 与 claude/codex
    // 同款：报「N 张图片」（本用例无图 → 0 张）。统计明细在 detail（迁移后）。
    expect(divider).toContain('原生交接');
    expect(systemDetails(sm, created.id).find((d) => d.includes('原生会话'))!).toContain(
      '成功交接 2 轮（1 次工具调用、0 张图片）',
    );
    expect(sm.handoverReceipt(created.id)).toMatchObject({ mode: 'full', turns: 2, droppedTurns: 0, truncated: false, native: true });
    expect(sm.handoverReceipt(created.id)!.nativeStats).toMatchObject({ toolCalls: 1, images: 0 });
  });

  it('★ 压缩边界后的文件级原生交接：压缩前/后 PDF 正文各出现一次', async () => {
    const sm = makeSM({ omp: { modelId: 'target-model' } });
    const prePdf = join(state.dir, 'omp-pre-compact.pdf');
    const postPdf = join(state.dir, 'omp-post-compact.pdf');
    writeFileSync(prePdf, minimalPdf('OMP COMPACTED PDF'));
    writeFileSync(postPdf, minimalPdf('OMP POST PDF'));
    injectSession(sm, metaOf('s1', 'claude'));
    const messages = history(3);
    (messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).attachments = [prePdf];
    messages.splice(3, 0, {
      kind: 'tool_call',
      id: 'c-compact',
      turnId: 2,
      toolCallId: 'k-cmp',
      title: '已压缩上下文：800k → 20k tokens',
      toolKind: 'compact',
      status: 'completed',
      createdAt: 99,
    });
    // 压缩后的增量也带一份文档：走普通 prepareHandoverDocuments 提取，
    // 与压缩前摘要附录互不重复。
    (messages[6] as Extract<UnifiedMessage, { kind: 'user' }>).attachments = [postPdf];
    seedMessages(sm, 's1', messages);

    await sm.forkToEngine('s1', 'omp');

    const artifact = readFileSync(sessionFiles(fakeAgentDir)[0]!, 'utf8');
    expect(artifact).toContain('OMP COMPACTED PDF');
    expect(artifact.split('OMP COMPACTED PDF')).toHaveLength(2);
    expect(artifact).toContain('OMP POST PDF');
    expect(artifact.split('OMP POST PDF')).toHaveLength(2);
  });

  it('★ 真实 prepareRaceContextHandover 把最终 cwd/model 传进原生产物', async () => {
    const sm = makeSM();
    const messages = history(2);
    const snapshot: RaceContextSnapshot = { version: 1, raceId: 'race-prepare', mode: 'conversation', messages, seedCount: messages.length, turns: 2, createdAt: 1 };
    const plan = await sm.prepareRaceContextHandover(snapshot, 'omp', 'target-model', 'D:/repo');
    expect(plan.handover.channel).toBe('native-file');
    expect(plan.messages).toBe(snapshot.messages);
    expect(plan.receipt.turns).toBe(2);
    expect(plan.seedTokens).toBeGreaterThan(0);
    const files = sessionFiles(fakeAgentDir);
    expect(files).toHaveLength(1);
    const artifact = readFileSync(files[0]!, 'utf8');
    const header = artifact.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)[0]!;
    expect(header).toMatchObject({ type: 'session', cwd: 'D:/repo' });
    expect(artifact).toContain('target-model');
    expect(artifact).toContain('提问 1');
    expect(artifact).toContain('回答 2 的内容');
    expect(artifact).toContain('toolCall');
    expect(artifact).toContain('toolResult');
  });

  it('★ 赛马上下文交接：宿主历史里的 PDF 也本地提取进产物（不留路径）', async () => {
    const sm = makeSM();
    const pdf = join(state.dir, 'race-resume.pdf');
    writeFileSync(pdf, 'not a pdf');
    const messages = history(2);
    (messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).attachments = [pdf];
    const snapshot: RaceContextSnapshot = {
      version: 1,
      raceId: 'race-docs',
      mode: 'conversation',
      messages,
      seedCount: messages.length,
      turns: 2,
      createdAt: 1,
    };

    const plan = await sm.prepareRaceContextHandover(snapshot, 'omp', 'target-model', 'D:/repo');

    expect(plan.handover.channel).toBe('native-file');
    const artifact = readFileSync(sessionFiles(fakeAgentDir)[0]!, 'utf8');
    expect(artifact).toContain('【附件 1（race-resume.pdf，自动提取失败）】');
    expect(artifact).toContain(pdf);
    // 落库/UI 必须用**原始**消息（createInner 直接 saveMessages(plan.messages)）：
    // 提取正文只进 seed/产物，否则角色气泡被污染，且协议级注入会再提取一次。
    expect(plan.messages).toBe(snapshot.messages);
  });

  it('★ 赛马 → opencode（协议级）：提取只发生在注入期，交接计划不得改写落库消息', async () => {
    const sm = makeSM();
    const pdf = join(state.dir, 'race-opencode.pdf');
    writeFileSync(pdf, minimalPdf('RACE OPENCODE 5'));
    const messages = history(2);
    (messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).attachments = [pdf];
    const snapshot: RaceContextSnapshot = {
      version: 1,
      raceId: 'race-opencode',
      mode: 'conversation',
      messages,
      seedCount: messages.length,
      turns: 2,
      createdAt: 1,
    };

    const plan = await sm.prepareRaceContextHandover(snapshot, 'opencode', 'oc-model', 'D:/repo');

    expect(plan.handover.channel).toBe('native-pending');
    expect(plan.messages).toBe(snapshot.messages);
    const firstUser = plan.messages.find((m) => m.kind === 'user') as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(firstUser.text).toBe('提问 1'); // 未被追加提取正文 → 注入期只提取一次
  });

  it('★ images:true 的引擎（omp）在分割线上同时披露「N 张图片」与「M 张未内联」', async () => {
    // 附件是个**不存在的路径**（D:/repo/shot.png）：读盘失败 ⇒ 走「该内联却没内联」一档
    // —— 图片退化为路径文本进历史（信息不丢），但分割线必须如实报出这一张没进来。
    // images:true 的引擎两个数字都要出现（N 张图片 [+ M 张未内联]），不能只报一个。
    const sm = makeSM({ 'omp': { modelId: 'm' } });
    injectSession(sm, metaOf('s1', 'claude'));
    seedMessages(sm, 's1', [
      { kind: 'user', id: 'u1', turnId: 1, text: '看这张图', attachments: ['D:/repo/shot.png'], createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '看到了', streaming: false, createdAt: 2 },
    ] as never);

    const created = await sm.forkToEngine('s1', 'omp');
    const divider = systemTexts(sm, created.id).find((t) => t.startsWith('⇄ '))!;
    expect(divider).toContain('原生交接');
    const detail = systemDetails(sm, created.id).find((d) => d.includes('原生会话'))!;
    expect(detail).toContain('成功交接 1 轮（0 次工具调用、0 张图片、1 张未内联）');
    // **不得**出现 images:false 那一支的「K 张图片未内联（退化为路径）」（那会被读成
    // 「这个格式装不下图」，与事实不符：omp 的格式装得下，只是这一张读不到）。
    expect(detail).not.toContain('张图片未内联（退化为路径）');
    expect(sm.handoverReceipt(created.id)!.nativeStats).toMatchObject({ images: 0, imagesSkipped: 1 });
  });

  it('★ K=0 时不拼「未内联」子句（没丢东西就别吓人）', async () => {
    const sm = makeSM({ 'omp': { modelId: 'm' } });
    injectSession(sm, metaOf('s1', 'claude'));
    seedMessages(sm, 's1', [userMsg(1), textMsg(1)] as never); // 无附件、无工具
    const created = await sm.forkToEngine('s1', 'omp');
    const divider = systemTexts(sm, created.id).find((t) => t.startsWith('⇄ '))!;
    expect(divider).toContain('原生交接');
    const detail = systemDetails(sm, created.id).find((d) => d.includes('原生会话'))!;
    expect(detail).toContain('成功交接 1 轮（0 次工具调用、0 张图片）');
    expect(detail).not.toContain('未内联');
  });

  it('写盘失败 → 回落文本种子，且 compatAudit + log 留痕（不静默降级）', async () => {
    const sm = makeSM({ 'omp': { modelId: 'm' } });
    injectSession(sm, metaOf('s2', 'claude'));
    seedMessages(sm, 's2', history(3));
    // 让 materialize 必失败：把 <agentdir>/sessions 占成一个普通文件 → mkdir 抛错
    writeFileSync(join(fakeAgentDir, 'sessions'), 'blocked');

    const created = await sm.forkToEngine('s2', 'omp');
    expect(created.engineSessionId).toBeUndefined(); // 没预置 = 没走成原生档
    expect(created.contextSeed).toContain('【助手】回答 3 的内容'); // 回落：文本种子照旧注入
    expect(systemTexts(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('全量交接');
    expect(systemDetails(sm, created.id).find((d) => d.includes('全量交接'))!).toContain('完整交接 3 轮');
    expect(auditSpy).toHaveBeenCalledWith('omp', 'parse-error', expect.stringContaining('native handover failed'));
  });
});

// ─────────────────── 协议级 codec 的延迟注入骨架（假 codec） ───────────────────

describe('协议级原生交接：延迟注入骨架（假 codec，真注册表里刻意没有）', () => {
  /** 真实存在的临时工作区（startRuntime 前置会校验 cwd 存在 —— 不能像
   *  文件级用例那样用假路径 'D:/repo'）。 */
  function WS(): string {
    const p = join(state.dir, `ws-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(p, { recursive: true });
    return p;
  }

  /** 造一个已 fork 到协议级引擎（假 opencode）的分支。 */
  async function forkToProtocol(sm: SessionManager, n = 2): Promise<SessionMeta> {
    injectSession(sm, metaOf('s1', 'claude', { cwd: WS() }));
    seedMessages(sm, 's1', history(n));
    return sm.forkToEngine('s1', 'opencode');
  }

  /** 带一份 PDF 附件的两轮历史（fork 前的源会话）。 */
  function seedPdfHistory(sm: SessionManager, pdfPath: string): void {
    const messages = history(2);
    (messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).attachments = [pdfPath];
    seedMessages(sm, 's1', messages);
  }

  it('★ 交接期文档兑现（目标不收 PDF）→ 本地提取文本进注入历史，不再只剩路径', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const pdf = join(state.dir, 'resume.pdf');
    writeFileSync(pdf, minimalPdf('RESUME HANDOVER 9'));
    injectSession(sm, metaOf('s1', 'claude', { cwd: WS() }));
    seedPdfHistory(sm, pdf);
    const created = await sm.forkToEngine('s1', 'opencode');
    const live = liveSessions(sm).get(created.id)!;
    // 引擎**声明**了 .pdf 原生能力，但目录里查不到该模型的文档元数据（残缺目录 /
    // 模型未注册）→ 不得赌原生（否则会重演「模型读不了 PDF」），一律本地提取。
    stubBuildAdapter(sm, 'eng-extract', { kind: 'fake-http' }, {
      nativeDocumentExtensions: new Set(['.pdf']),
    });

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(state.injectCalls).toHaveLength(1);
    expect((state.injectCalls[0]!.ctx.handoverDocuments as Map<unknown, unknown>).size).toBe(0);
    const injected = state.injectCalls[0]!.messages as UnifiedMessage[];
    const firstUser = injected.find((m) => m.kind === 'user') as Extract<UnifiedMessage, { kind: 'user' }>;
    // 真机事故口径：模型必须能读到 PDF 正文（而不是只有 `（附件: path）`）。
    expect(firstUser.text).toContain('RESUME HANDOVER 9');
    expect(firstUser.text).toContain('已自动提取文本');
  });

  it('★ 压缩边界后的协议级注入：压缩前 PDF 正文进摘要，且切引擎时不白解析', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const pdf = join(state.dir, 'pre-compact.pdf');
    writeFileSync(pdf, minimalPdf('COMPACTED PROTOCOL PDF'));
    injectSession(sm, metaOf('s1', 'claude', { cwd: WS() }));
    // 历史：第一轮（带 PDF）→ 压缩卡 → 压缩后两轮。
    const messages = history(3);
    (messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).attachments = [pdf];
    messages.splice(3, 0, {
      kind: 'tool_call',
      id: 'c-compact',
      turnId: 2,
      toolCallId: 'k-cmp',
      title: '已压缩上下文：800k → 20k tokens',
      toolKind: 'compact',
      status: 'completed',
      createdAt: 99,
    });
    seedMessages(sm, 's1', messages);
    const info = vi.spyOn(log, 'info');
    const digestPrepared = (): number =>
      info.mock.calls.filter(([, msg]) => msg === 'pre-compaction digest documents prepared').length;
    try {
      const created = await sm.forkToEngine('s1', 'opencode');
      // 协议级延迟注入：切引擎那一刻只做同步估算，不得为 PDF 白付一次 pdfjs。
      expect(digestPrepared()).toBe(0);
      const live = liveSessions(sm).get(created.id)!;
      stubBuildAdapter(sm, 'eng-compact', { kind: 'fake-http' }, {
        nativeDocumentExtensions: new Set(['.pdf']),
        modelDocumentExtensions: () => new Set(['.pdf']),
      });

      await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

      // 真正注入时才解析一次。
      expect(digestPrepared()).toBe(1);
      expect(state.injectCalls).toHaveLength(1);
      const injected = state.injectCalls[0]!.messages as UnifiedMessage[];
      // 断言**所有**注入的 user 消息，而不只是第一条：重复被拆成另一条消息也能抓到。
      const userTexts = injected
        .filter((m): m is Extract<UnifiedMessage, { kind: 'user' }> => m.kind === 'user')
        .map((m) => m.text)
        .join('\n');
      expect(userTexts.split('COMPACTED PROTOCOL PDF')).toHaveLength(2);
      // 压缩前原附件已被摘要替换；压缩后没有文档 → 没有文件块需要内联。
      expect((state.injectCalls[0]!.ctx.handoverDocuments as Map<unknown, unknown>).size).toBe(0);
    } finally {
      info.mockRestore();
    }
  });

  it('★ 交接期文档兑现（目标模型声明 pdf）→ 交 base64 给 codec 内联，正文不重复提取', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const pdf = join(state.dir, 'resume-native.pdf');
    writeFileSync(pdf, minimalPdf('RESUME NATIVE'));
    injectSession(sm, metaOf('s1', 'claude', { cwd: WS() }));
    seedPdfHistory(sm, pdf);
    const created = await sm.forkToEngine('s1', 'opencode');
    const live = liveSessions(sm).get(created.id)!;
    stubBuildAdapter(sm, 'eng-native', { kind: 'fake-http' }, {
      nativeDocumentExtensions: new Set(['.pdf']),
      modelDocumentExtensions: () => new Set(['.pdf']),
    });

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(state.injectCalls).toHaveLength(1);
    const inline = state.injectCalls[0]!.ctx.handoverDocuments as Map<
      string,
      { mime: string; data: string; name: string }
    >;
    expect(inline.get(pdf)?.mime).toBe('application/pdf');
    expect(Buffer.from(inline.get(pdf)!.data, 'base64').subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const injected = state.injectCalls[0]!.messages as UnifiedMessage[];
    const firstUser = injected.find((m) => m.kind === 'user') as Extract<UnifiedMessage, { kind: 'user' }>;
    // 原生档不重复提取（内容由文件块承载）。
    expect(firstUser.text).toBe('提问 1');
  });

  it('★ fork：不预置 engineSessionId、不写种子，写**区间正确**的预置回执 + 持久化待注入标记', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm);

    expect(created.engineSessionId).toBeUndefined(); // 引擎会话还不存在（id 由 adapter 给）
    expect(created.contextSeed).toBeUndefined();
    expect(created.nativeHandoverPending).toBe('opencode');
    // ★ 预置回执（cron 台账在 forkToEngine 返回后**立刻**取它）：轮数取预检真值、
    // native:true ⇒ 台账**不写 estTokens**（旧行为：回执缺席 → 台账落 plan 推算分支
    // → estTokens = estimateSeedTokens(0) = 0 → 「全量交接 2 轮 ≈0 tokens」半真账）、
    // seedChars 恒 0（协议级没有产物字符数可言）、件数留给注入结果覆盖。
    expect(sm.handoverReceipt(created.id)).toEqual({
      mode: 'full',
      turns: 2,
      droppedTurns: 0,
      truncated: false,
      seedChars: 0,
      native: true,
    });
    // 分割线不猜数字：标题报模式短标，detail 写清「待注入」。
    const divider = systemTexts(sm, created.id).find((t) => t.startsWith('⇄ '))!;
    expect(divider).toContain('原生注入');
    expect(systemDetails(sm, created.id).find((d) => d.includes('原生待注入'))!).toContain(
      '待目标引擎会话建立后执行原生注入接续',
    );
    expect(created.title).toBe('s1'); // 视觉连续性不受影响
  });

  it('★ 引擎会话建好后注入：清标记 + 写回执（native:true + 统计）+ 真账回填分割线 detail；engineSessionId 由 adapter 给', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm);
    const live = liveSessions(sm).get(created.id)!;
    live.meta.raceHandoverReceipt = { channel: 'native', turns: 2, seedCount: 4, chars: 0, pending: true };
    const transport = { kind: 'fake-http', base: 'http://127.0.0.1:9' };
    stubBuildAdapter(sm, 'eng-42', transport);
    // 该 codec 声明 images:false（omp / opencode / dsh 一族）且这次有 2 张图没内联 ——
    // 公告必须把这件事说出来，不能只报工具数（用户据此判断这次交接丢没丢东西）。
    state.injectImagesSkipped = 2;

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    // engineSessionId 由 adapter 提供（不是预置），且注入拿到了它 + transport
    expect(live.meta.engineSessionId).toBe('eng-42');
    expect(state.injectCalls).toHaveLength(1);
    expect(state.injectCalls[0]!.ctx).toMatchObject({ sessionId: 'eng-42', cwd: created.cwd, model: 'oc-1', transport });
    // 注入的是**本分支自己的历史**（用户回合都在）
    const injected = state.injectCalls[0]!.messages as { kind: string; text?: string }[];
    expect(injected.filter((m) => m.kind === 'user')).toHaveLength(2);
    // 标记已清（一次性待办，重启也不会再注入一次）
    expect(live.meta.nativeHandoverPending).toBeUndefined();
    // 回执（cron 台账据此如实披露；native:true ⇒ seedChars 不可当 token 用）
    expect(sm.handoverReceipt(created.id)).toMatchObject({ mode: 'full', turns: 2, native: true, seedChars: 0 });
    expect(sm.handoverReceipt(created.id)!.nativeStats).toMatchObject({ toolCalls: 3, images: 0, imagesSkipped: 2 });
    // 真账**回填到切换分割线的 detail**（契约 310：明细只进 ⓘ 弹层，正文流不再
    // 追加「✓ 原生注入完成」小作文）——images:false 也要披露未内联的图片数，且
    // **不得**出现「N 张图片」那种会被读成「引擎装了图」的子句。
    expect(systemTexts(sm, created.id).some((t) => t.includes('原生注入完成'))).toBe(false);
    const dividerDetail = systemDetails(sm, created.id).find((d) => d.includes('原生注入'))!;
    expect(dividerDetail).toContain('已完成原生注入：成功交接 2 轮（3 次工具调用、2 张图片未内联（退化为路径））');
    expect(dividerDetail).not.toContain('待注入');
    expect(dividerDetail).not.toContain('张图片、');
    // 分割线本身（标题/位置）不变：仍是一条切换断点
    expect(systemTexts(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('原生注入');
    expect(live.meta.contextSeed).toBeUndefined(); // 成功 = 不回落
    expect(live.meta.raceHandoverReceipt).toEqual({ channel: 'native', turns: 2, seedCount: 4, chars: 0, droppedTurns: 0, truncated: false, pending: undefined });
  });

  it('★ 真账回填同步渲染层：信封带 put op（同 id 原位替换，视图不会停在「待注入」）', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm);
    const live = liveSessions(sm).get(created.id)!;
    stubBuildAdapter(sm, 'eng-ops', { kind: 'fake-http' });
    const envelopes: EngineEventEnvelope[] = [];
    sm.setEngineEventTap((batch) => envelopes.push(...batch));

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);
    flushBatch(sm); // 冲刷 16ms 合批窗口（不等墙钟）

    const divider = systemMsgs(sm, created.id).find((m) => m.text.startsWith('⇄ '))!;
    const put = envelopes.flatMap((e) => e.ops ?? []).find((op) => op.op === 'put' && op.id === divider.id);
    // 没有 ops 就只有「同 id 忽略」的 noteAppended —— 视图永远停在「待原生注入」。
    expect(put?.op).toBe('put');
    if (put?.op !== 'put') throw new Error('unreachable');
    expect(put.msg.kind).toBe('system');
    if (put.msg.kind === 'system') expect(put.msg.detail).toContain('已完成原生注入');
    expect(put.afterId).not.toBe(divider.id); // 锚点 = 它的前一条（已水合视图按 id 原位替换，不看锚点）
  });

  it('★ 注入失败 → 清标记 + 回落文本种子 + compatAudit + 公告（不静默）', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToProtocol(sm, 3);
      const live = liveSessions(sm).get(created.id)!;
      live.meta.raceHandoverReceipt = { channel: 'native', turns: 3, seedCount: 6, chars: 0, pending: true };
      stubBuildAdapter(sm, 'eng-7', { kind: 'fake-http' });
      state.injectThrows = true;

      await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

      expect(live.meta.nativeHandoverPending).toBeUndefined(); // 失败也不留标记（不重试）
      expect(live.meta.contextSeed).toContain('【助手】回答 3 的内容'); // 有损种子兜底，信息不丢
      expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', expect.stringContaining('native injection failed'));
      // 公告文案按实证改准：客户端**区分不了**「真失败」与「写进去了但读不到」，
      // 故不能断言「注入失败」，只能说「未能核实」并提示可能的重复上下文。
      expect(systemTexts(sm, created.id).some((t) => t.includes('⚠ 原生注入未能核实'))).toBe(true);
      // 预置回执撤掉：留着 native:true 的回执会说「走了原生档」，与事实（文本种子）相反
      expect(sm.handoverReceipt(created.id)).toBeUndefined();
      expect(live.meta.raceHandoverReceipt).toMatchObject({ channel: 'text', turns: 3, seedCount: 6, droppedTurns: 0, pending: true });
      expect(live.meta.raceHandoverReceipt?.chars).toBe(live.meta.contextSeed?.length);
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('★ 失败阶段 pre-import：branchSeedTokens 替换为实际种子量（不沿用原生估算）、会话保留', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm, 3);
    const live = liveSessions(sm).get(created.id)!;
    const nativeSeed = live.meta.branchSeedTokens!;
    // 预置一个 existing 前缀：seedHistoryFor 写的是 `新种子\n\n旧前缀`，branchSeedTokens
    // 必须量**实际写入的 contextSeed**（含前缀），而不是新生成的 seed 片段。
    live.meta.contextSeed = 'PRE_EXISTING_NOTE';
    // 先填一次 usageSeedCache（旧种子）—— 失败后必须命中新值。
    expect(sm.usageSnapshotFor(created.id)!.used).toBe(nativeSeed);
    const cacheDelete = vi.spyOn(
      (sm as unknown as { usageSeedCache: Map<string, unknown> }).usageSeedCache,
      'delete',
    );
    stubBuildAdapter(sm, 'eng-pre', {});
    state.injectPhase = 'pre-import';

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(live.meta.engineSessionId).toBe('eng-pre'); // 会话仍可用
    expect(live.meta.status).not.toBe('closed');
    expect(live.meta.branchSeedTokens).toBe(estimateSeedTokens(live.meta.contextSeed!.length));
    // 缓存失效必须真的发生（seedUsageOnStart 会另写 lastUsageSnapshot，单看
    // usageSnapshotFor 返回值抓不到漏删）。
    expect(cacheDelete).toHaveBeenCalledWith(created.id);
    expect(sm.usageSnapshotFor(created.id)!.used).toBe(live.meta.branchSeedTokens);
  });

  it('★ 失败阶段 imported-unverified：branchSeedTokens 取上界（E+S），会话保留', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm, 3);
    const live = liveSessions(sm).get(created.id)!;
    const nativeSeed = live.meta.branchSeedTokens!;
    stubBuildAdapter(sm, 'eng-iu', {});
    state.injectPhase = 'imported-unverified';

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(live.meta.engineSessionId).toBe('eng-iu');
    expect(live.meta.status).not.toBe('closed');
    expect(live.meta.branchSeedTokens).toBe(nativeSeed + estimateSeedTokens(live.meta.contextSeed!.length));
    expect(live.meta.branchSeedTokens).toBeGreaterThan(nativeSeed);
  });

  it('★ 失败阶段 session-destroyed：清 engineSessionId + 关闭会话（下次 prompt 重建）', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm, 3);
    const live = liveSessions(sm).get(created.id)!;
    stubBuildAdapter(sm, 'eng-sd', {});
    state.injectPhase = 'session-destroyed';

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(live.meta.engineSessionId).toBeUndefined();
    expect(live.meta.status).toBe('closed');
    expect(live.meta.branchSeedTokens).toBe(estimateSeedTokens(live.meta.contextSeed!.length));
  });

  it('★ 注入时已无历史（fork 后 undo 到空）：清 branchSeedTokens，不凭空显示超窗行条', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm, 2);
    const live = liveSessions(sm).get(created.id)!;
    live.meta.raceHandoverReceipt = { channel: 'native', turns: 2, seedCount: 2, chars: 0, pending: true };
    expect(live.meta.branchSeedTokens).toBeGreaterThan(0);
    await sm.saveMessages(created.id, []);
    stubBuildAdapter(sm, 'eng-empty', {});

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(live.meta.branchSeedTokens).toBeUndefined();
    expect(live.meta.forkSeedCount).toBeUndefined();
    expect(live.meta.raceHandoverReceipt).toBeUndefined();
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('adapter 没有注入通道 → 按失败处理（回落种子 + rejected-method 记账）', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToProtocol(sm);
      const live = liveSessions(sm).get(created.id)!;
      stubBuildAdapter(sm, 'eng-8'); // 不提供 transport

      await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

      expect(state.injectCalls).toHaveLength(0);
      expect(live.meta.nativeHandoverPending).toBeUndefined();
      expect(live.meta.contextSeed).toContain('提问 1');
      expect(auditSpy).toHaveBeenCalledWith('opencode', 'rejected-method', expect.stringContaining('no native inject transport'));
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('★ codec 可用性闸门关闭 → 不碰注入通道、记账 rejected-method、回落文本种子、撤掉预置回执', async () => {
    // 协议级 codec 也有自己的可用性闸门（本地环境/版本未实证时收口）；调用方
    // **必须**问它 —— 只看「适配器有没有 transport」会漏掉闸门里的判断。
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToProtocol(sm, 2);
      const live = liveSessions(sm).get(created.id)!;
      stubBuildAdapter(sm, 'eng-gated', { kind: 'fake-http' }); // 通道齐全
      state.codecUnavailable = true; // 但闸门关着

      await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

      expect(state.injectCalls).toHaveLength(0); // 闸门关就不注入（旧实现照注不误）
      expect(live.meta.contextSeed).toContain('提问 1'); // 有损种子兜底，信息不丢
      expect(auditSpy).toHaveBeenCalledWith(
        'opencode',
        'rejected-method',
        expect.stringContaining('not supported in this environment'),
      );
      expect(sm.handoverReceipt(created.id)).toBeUndefined(); // 预置回执撤掉（没走成原生档）
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('★ 标记持久化：落 sessions.json，重启（新 SessionManager）后仍生效且会注入', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm);
    await (sm as unknown as { persistMetasNow: () => Promise<void> }).persistMetasNow();

    const onDisk = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    expect(onDisk.find((m) => m.id === created.id)?.nativeHandoverPending).toBe('opencode');

    // 重启：新实例从 sessions.json 载入 → 标记仍在（否则历史静默丢失）
    const sm2 = makeSM({ opencode: { modelId: 'oc-1' } });
    const reloaded = liveSessions(sm2).get(created.id)!;
    expect(reloaded.meta.nativeHandoverPending).toBe('opencode');
    const transport = { kind: 'fake-http' };
    stubBuildAdapter(sm2, 'eng-restart', transport);

    await (sm2 as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(reloaded);

    expect(reloaded.meta.engineSessionId).toBe('eng-restart');
    expect(state.injectCalls).toHaveLength(1);
    expect(reloaded.meta.nativeHandoverPending).toBeUndefined();
  });

  it('★ 陈旧标记（引擎已被换掉）→ 不注入，但**补种 + 记账**（不留空白会话）', async () => {
    // 标记是给 opencode 的，而会话当前引擎是 kimi → 只能丢。但丢掉之后必须补种：
    // 旧实现只 log.warn，用户拿到的是一个没有任何历史、也没有任何解释的空白会话
    //（静默的有损交接正是这一波要根除的问题）。
    const sm = makeSM();
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const meta = metaOf('s9', 'kimi', { cwd: WS(), nativeHandoverPending: 'opencode' });
      const live = injectSession(sm, meta);
      seedMessages(sm, 's9', history(1));
      stubBuildAdapter(sm, 'kimi-eng', { kind: 'fake-http' });

      await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

      expect(state.injectCalls).toHaveLength(0);
      expect(live.meta.nativeHandoverPending).toBeUndefined();
      expect(live.meta.contextSeed).toContain('提问 1'); // ★ 补种（旧实现这里是 undefined）
      expect(auditSpy).toHaveBeenCalledWith(
        'opencode',
        'rejected-method',
        expect.stringContaining('stale native handover marker'),
      );
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('★ 协议级（原生）档不报 token 数：既不写「≈0 tokens」，也不再有 tight 公告', async () => {
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const src = metaOf('s1', 'claude', { cwd: WS() });
    injectSession(sm, src);
    seedMessages(sm, 's1', history(2));
    const plan = await sm.planEngineSwitch('s1', 'opencode');
    expect(plan.seedChars).toBeGreaterThan(0);
    // 窗口调到「装得下但偏高」：usable = 0.75W，tight 需要 0.45W < estTokens ≤ 0.75W
    state.window = Math.round(plan.seedChars * 1.8) + 1;

    const created = await sm.forkToEngine('s1', 'opencode');
    expect(created.nativeHandoverPending).toBe('opencode');
    const texts = systemTexts(sm, created.id);
    // 前提：预检**确实**算出了 token 估算 —— 不是「没得报」，而是这一档**不该报**
    //（无种子 ⇒ 取 0 会写出「本次交接 ≈0 tokens」这种与事实相反的句子；产物真值只有
    // 字节数，换算成 token 只是估算）。断言整个系统文本面零 token 数。
    expect(plan.estTokens).toBeGreaterThan(0);
    expect(texts.some((t) => t.includes('tokens'))).toBe(false);
    // tight 公告已于 2026-10-01 按用户裁定删除（无损交接不提示「接近上限」）
    expect(texts.some((t) => t.includes('接近目标引擎窗口上限'))).toBe(false);
  });

  it('广播投影剥掉待注入标记（明确排除，不下发给渲染层/手机端）', async () => {
    // 原生档需要目标模型（nativeCapable 的判据之一）；无默认模型的会话按设计
    // 不再用空模型 encode（HEAD 会构造 codec 再在 nativeHandover 里失败）。
    const sm = makeSM({ opencode: { modelId: 'oc-1' } });
    const created = await forkToProtocol(sm);
    const broadcast = sm.listForBroadcast().find((m) => m.id === created.id)!;
    expect('nativeHandoverPending' in broadcast).toBe(false);
    expect('contextSeed' in broadcast).toBe(false);
    // 落盘口径不受影响（重启还要靠它）
    expect(liveSessions(sm).get(created.id)!.meta.nativeHandoverPending).toBe('opencode');
  });
});
