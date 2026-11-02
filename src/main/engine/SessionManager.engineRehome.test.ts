/**
 * SessionManager cwd 绑死引擎（dsh）rehome 兜底回归测试 —— worktree 合流
 * 回源/迁移把会话 cwd 换到新目录后：
 *  1. buildAdapter 接线：engineSessionCwd 锚点与 cwd 失配 → dsh 分支拿到的
 *     resumeSessionId 被抹掉（resume 必败：dsh session/conflict 永久卡死）；
 *     锚点一致 → resume 照常下传。
 *  2. startRuntimeInner：降级成全新 engineSessionId 时，本地历史序列化前置进
 *     contextSeed（合流一句话注记保留在尾部），模型不失忆；已是全量历史种子
 *     不重复灌；cwd 锚点随成功建链刷新（仅 cwd 绑死引擎）。
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { serializeHistory } from './historySeed';
import { existsSync, readFileSync } from 'node:fs';
import { worktreeService } from '../worktree/WorktreeService';
import { ompSessionStorage } from './ompShared/ompHome';
import { resolveOmpResumeTarget } from './omp/resumeTarget';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-rehome-'));
  dirs.push(state.dir);
});

/** 测试序号种子：各用例独占假 cwd，防 trustService 单例跨用例记忆信任。 */
let seq = 0;
/** 真实存在的源目录（spawn 前置预检要求 cwd 存在）+ 不存在的检出锚点。 */
const SRC = (): string => {
  const p = join(state.dir, `rehome-src-${++seq}`);
  mkdirSync(p, { recursive: true });
  return p;
};
const WT = () => `C:\\rehome-wt-${seq}`;

function makeSM(settingsExtra: Record<string, unknown> = {}): SessionManager {
  // workspaces 必须存在：构造函数会跑 sweepWorktreeWorkspaceEntities（读其长度）。
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
    mcpManager: false,
    mcpServers: [],
    set: (patch: Record<string, unknown>) => ({ ...settings, ...patch }),
    ...settingsExtra,
  };
  return new SessionManager(
    { get: () => settings, set: settings.set } as never,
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
    cwd: '',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'closed',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

const userMsg = (id: string, turnId: number): UnifiedMessage => ({ kind: 'user', id, turnId, text: `text of ${id}`, createdAt: turnId * 100 });
const textMsg = (id: string, turnId: number): UnifiedMessage => ({ kind: 'text', id, turnId, text: `text of ${id}`, streaming: false, createdAt: turnId * 100 + 1 });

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

function writeMessages(id: string, messages: UnifiedMessage[]): void {
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
  writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify(messages), 'utf8');
}

/** mock buildAdapter：捕获入参并返回只实现 start/dispose 的假 adapter。 */
function stubBuildAdapter(sm: SessionManager, nextId: string): { spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(async () => ({
    start: vi.fn(async () => ({ engineSessionId: nextId })),
    dispose: vi.fn(async () => undefined),
  }));
  (sm as unknown as { buildAdapter: unknown }).buildAdapter = spy;
  return { spy };
}

describe('buildAdapter 接线：cwd 绑死引擎锚点失配抹掉 resumeSessionId', () => {
  async function buildResumePass(sm: SessionManager, meta: SessionMeta, resumeId: string): Promise<unknown> {
    const adapter = await (sm as unknown as {
      buildAdapter: (m: SessionMeta, r?: string) => Promise<{ opts?: { resumeSessionId?: string } }>;
    }).buildAdapter(meta, resumeId);
    return (adapter as unknown as { opts?: { resumeSessionId?: string } }).opts?.resumeSessionId;
  }

  it('dsh：锚点 ≠ cwd → resumeSessionId 被抹掉；锚点 = cwd → 原样下传', async () => {
    const sm = makeSM();
    const src = SRC();
    const mismatch = metaOf('w1', 'dsh', { cwd: src, engineSessionId: 'old', engineSessionCwd: WT() });
    await expect(buildResumePass(sm, mismatch, 'old')).resolves.toBeUndefined();

    const match = metaOf('w2', 'dsh', { cwd: src, engineSessionId: 'old', engineSessionCwd: src });
    await expect(buildResumePass(sm, match, 'old')).resolves.toBe('old');
  });

  it('真实 buildAdapter 的 quietResumeFallback 不触发整份消息加载', async () => {
    const sm = makeSM();
    const getMessages = vi.spyOn(sm, 'getMessages');
    const src = SRC();
    const meta = metaOf('w3', 'dsh', { cwd: src, engineSessionId: 'old', engineSessionCwd: src });
    await expect(buildResumePass(sm, meta, 'old')).resolves.toBe('old');
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('opencode：锚点 ≠ cwd → resumeSessionId 同样被抹掉（directory 级会话存储）', async () => {
    const sm = makeSM();
    const meta = metaOf('w4', 'opencode', { cwd: SRC(), engineSessionId: 'old', engineSessionCwd: WT() });
    await expect(buildResumePass(sm, meta, 'old')).resolves.toBeUndefined();
  });
});

describe('startRuntimeInner：cwd 绑死引擎降级重播与锚点刷新', () => {
  it('note-only 种子（合流注记）→ 前置全量历史重播，锚点刷新为新 cwd', async () => {
    const sm = makeSM();
    const src = SRC();
    const meta = metaOf('s1', 'dsh', {
      cwd: src,
      engineSessionId: 'old-dsh-id',
      engineSessionCwd: WT(),
      contextSeed: '隔离区的改动已合并回源仓库，本会话已回到源目录继续工作。',
    });
    const msgs = [userMsg('u1', 1), textMsg('a1', 1)];
    writeMessages('s1', msgs);
    const live = injectSession(sm, meta);
    stubBuildAdapter(sm, 'fresh-dsh-id');

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    const seed = serializeHistory(msgs);
    expect(meta.engineSessionId).toBe('fresh-dsh-id');
    expect(meta.engineSessionCwd).toBe(src);
    expect(meta.contextSeed).toBe(`${seed}\n\n隔离区的改动已合并回源仓库，本会话已回到源目录继续工作。`);
    expect(meta.status).toBe('idle');
  });

  it('已是全量历史种子（前次重播）→ 不重复灌', async () => {
    const sm = makeSM();
    const src = SRC();
    const msgs = [userMsg('u1', 1), textMsg('a1', 1)];
    const existing = `${serializeHistory(msgs)}\n\n隔离注记`;
    const meta = metaOf('s2', 'omp', {
      cwd: src,
      engineSessionId: 'old-omp-id',
      engineSessionCwd: WT(),
      contextSeed: existing,
    });
    writeMessages('s2', msgs);
    const live = injectSession(sm, meta);
    stubBuildAdapter(sm, 'fresh-omp-id');

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(meta.contextSeed).toBe(existing);
    expect(meta.engineSessionCwd).toBe(src);
  });

  it('chained 分支且无待注入种子（原生 transcript 交接后被静默降级）→ 补种，不再无声失忆', async () => {
    // 原生 codec 交接：历史写进引擎原生会话文件，meta 里**没有** contextSeed。
    // 若引擎侧 resume 静默降级成新会话，旧判定（!parentId && !chained）会挡掉补种
    // ——引擎白纸、本地却有全量历史，用户看到分割线宣称「原生交接 N 轮」却失忆。
    const sm = makeSM();
    const msgs = [userMsg('u1', 1), textMsg('a1', 1)];
    const meta = metaOf('s4', 'claude', {
      cwd: SRC(),
      engineSessionId: 'old-claude-id',
      engineSessionCwd: SRC(),
      parentId: 'p1',
      chained: true,
    });
    writeMessages('s4', msgs);
    const live = injectSession(sm, meta);
    stubBuildAdapter(sm, 'fresh-claude-id');

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(meta.engineSessionId).toBe('fresh-claude-id');
    expect(meta.contextSeed).toBe(serializeHistory(msgs)); // 补种生效
  });

  it('chained 分支但已有待注入种子 → 保持既有语义（不双份灌）', async () => {
    const sm = makeSM();
    const msgs = [userMsg('u1', 1)];
    const meta = metaOf('s5', 'claude', {
      cwd: SRC(),
      engineSessionId: 'old-claude-id2',
      parentId: 'p1',
      chained: true,
      contextSeed: '分支自带的注记',
    });
    writeMessages('s5', msgs);
    const live = injectSession(sm, meta);
    stubBuildAdapter(sm, 'fresh-claude-id2');

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(meta.contextSeed).toBe('分支自带的注记'); // 不被覆盖
  });

  it('非 cwd 绑死引擎（kimi）：经典降级重播不变，且不写 cwd 锚点', async () => {
    const sm = makeSM();
    const msgs = [userMsg('u1', 1)];
    const meta = metaOf('s3', 'kimi', { cwd: SRC(), engineSessionId: 'old-kimi-id' });
    writeMessages('s3', msgs);
    const live = injectSession(sm, meta);
    stubBuildAdapter(sm, 'fresh-kimi-id');

    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    expect(meta.contextSeed).toBe(serializeHistory(msgs));
    expect(meta.engineSessionCwd).toBeUndefined();
  });
  it('遗留失配（wasCwdRehome=true）与同目录意外丢会话（wasCwdRehome=false）公告严格分流', async () => {
    const sm = makeSM();
    const src = SRC();
    const msgs = [userMsg('u1', 1), textMsg('a1', 1)];

    // 1. 计划内换目录遗留失配：出中性 ℹ 单行 + detail，绝不出「⚠ 未能恢复自己的会话记录」
    const rehomeMeta = metaOf('s-rehome', 'pi', {
      cwd: src,
      engineSessionId: 'old-pi-id',
      engineSessionCwd: WT(),
    });
    writeMessages('s-rehome', msgs);
    const rehomeLive = injectSession(sm, rehomeMeta);
    stubBuildAdapter(sm, 'fresh-pi-id');
    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(rehomeLive);
    const rehomeNotes = sm.getMessages('s-rehome').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(rehomeNotes).toHaveLength(1);
    expect(rehomeNotes[0]!.text).toMatch(/^ℹ 工作目录已切换/);
    expect(rehomeNotes[0]!.text).not.toContain('未能恢复自己的会话记录');
    expect(rehomeNotes[0]!.detail).toContain('1/1 轮');

    // 2. 同目录意外丢会话：保留单行 ⚠ 警示前缀，明细进 detail
    const crashMeta = metaOf('s-crash', 'omp', {
      cwd: src,
      engineSessionId: 'missing-omp-id',
      engineSessionCwd: src,
    });
    writeMessages('s-crash', msgs);
    const crashLive = injectSession(sm, crashMeta);
    stubBuildAdapter(sm, 'fresh-omp-id');
    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(crashLive);
    const crashNotes = sm.getMessages('s-crash').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(crashNotes).toHaveLength(1);
    expect(crashNotes[0]!.text).toContain('⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续（1/1 轮历史已重播）');
    expect(crashNotes[0]!.detail).toContain('1/1 轮完整带上');
  });
});

describe('worktreeMergeFinalize 跨目录原生接续与单条合并公告（契约 310 同族）', () => {
  let prevAgentDir: string | undefined;
  let fakeAgentDir: string;

  beforeEach(() => {
    fakeAgentDir = mkdtempSync(join(tmpdir(), 'omp-rehome-agent-'));
    dirs.push(fakeAgentDir);
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
    if (ompSessionStorage().agentDir !== fakeAgentDir) {
      throw new Error('PI_CODING_AGENT_DIR 隔离失败，拒绝在真实 ~/.omp 上执行测试');
    }
    vi.spyOn(worktreeService, 'ensureAlive').mockResolvedValue(undefined as never);
    vi.spyOn(worktreeService, 'markOwnership').mockResolvedValue(undefined);
    vi.spyOn(worktreeService, 'mergeFinalizeEntry').mockResolvedValue({ tip: '39df1d38abcdef00' });
    vi.spyOn(worktreeService, 'mergeCleanupEntry').mockResolvedValue('removed');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  });

  const toolCallMsg = (id: string, turnId: number, out: string): UnifiedMessage => ({
    kind: 'tool_call',
    id,
    turnId,
    toolCallId: `tc-${id}`,
    title: 'git status',
    toolKind: 'bash',
    status: 'completed',
    content: { text: out },
    createdAt: turnId * 100 + 2,
  });

  it('★ OMP 合流回源：在新 cwd 合成原生会话文件、热重启同源恢复、正文流仅留 1 条 ✅ 公告 + ⓘ detail', async () => {
    const sm = makeSM();
    const src = SRC();
    const wtPath = join(state.dir, `wt-omp-${++seq}`);
    mkdirSync(wtPath, { recursive: true });
    const wt = {
      branch: 'cs/1102-redg',
      entries: [{ repoRoot: src, sourceRepo: src, path: wtPath, branch: 'cs/1102-redg', baseBranch: 'main' }],
    };
    const meta = metaOf('s-omp-merge', 'omp', {
      cwd: wtPath,
      engineSessionId: join(fakeAgentDir, 'old-wt.jsonl'),
      engineSessionCwd: wtPath,
      modelId: 'google-antigravity/gemini-3.8-flash',
      worktree: wt as never,
    });
    const msgs = [
      userMsg('u1', 1),
      toolCallMsg('t1', 1, 'working tree clean'),
      textMsg('a1', 1),
      userMsg('u2', 2),
      textMsg('a2', 2),
    ];
    writeMessages('s-omp-merge', msgs);
    const oldDispose = vi.fn(async () => undefined);
    const live = injectSession(sm, meta);
    live.adapter = { dispose: oldDispose };

    // 热重启时适配器收到新合成的 UUIDv7，按真实 OmpAdapter 行为回报解析出的会话文件绝对路径
    let capturedResumePath: string | undefined;
    (sm as unknown as { buildAdapter: unknown }).buildAdapter = vi.fn(async (m: SessionMeta, resumeId?: string) => {
      capturedResumePath = resolveOmpResumeTarget(m.cwd, resumeId);
      return {
        start: vi.fn(async () => ({ engineSessionId: capturedResumePath ?? 'unexpected-fresh' })),
        dispose: vi.fn(async () => undefined),
      };
    });

    const res = await sm.worktreeMergeFinalize({ sessionId: 's-omp-merge', cleanup: true, returnToSource: true });
    await (live as unknown as { starting?: Promise<void> }).starting;

    expect(res.ok).toBe(true);
    expect(res.returned).toBe(true);
    expect(oldDispose).toHaveBeenCalledTimes(1);
    expect(meta.cwd).toBe(src);
    expect(meta.engineSessionCwd).toBe(src);
    // 新目录下的原生会话文件已真实落盘并被热重启精确命中
    expect(capturedResumePath).toBeTruthy();
    expect(existsSync(capturedResumePath!)).toBe(true);
    expect(readFileSync(capturedResumePath!, 'utf8')).toContain('working tree clean');
    expect(meta.engineSessionId).toBe(capturedResumePath);
    // contextSeed 仅带一句回源注记，绝不把整份聊天历史重复塞入种子
    expect(meta.contextSeed).toContain('已合并回源仓库');
    expect(meta.contextSeed).not.toContain('<history>');

    // 正文流只留 1 条合流系统公告，无任何第 2 条 ⚠ 灰字，且 detail 携带原生迁移真账
    const sysNotes = sm.getMessages('s-omp-merge').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(sysNotes).toHaveLength(1);
    expect(sysNotes[0]!.text).toBe('✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理。');
    expect(sysNotes[0]!.detail).toContain('Oh My Pi 会话已在新目录原生接续');
    expect(sysNotes[0]!.detail).toContain('完整迁移 2 轮（1 次工具调用、0 张图片）');
  });

  it('无 NativeCodec 引擎（pi）合流回源：历史进种子，结果原位合并进同一条 ✅ 公告 + ⓘ detail；超预算时 precheck 提前标记 returnTrimsContext', async () => {
    const sm = makeSM();
    const src = SRC();
    const wtPath = join(state.dir, `wt-pi-${++seq}`);
    mkdirSync(wtPath, { recursive: true });
    const wt = {
      branch: 'cs/1102-pi',
      entries: [{ repoRoot: src, sourceRepo: src, path: wtPath, branch: 'cs/1102-pi', baseBranch: 'main' }],
    };
    vi.spyOn(worktreeService, 'mergePrecheck').mockResolvedValue({
      entries: [],
      dirty: false,
      mergeable: true,
      nothingToMerge: false,
    });

    const meta = metaOf('s-pi-merge', 'pi', {
      cwd: wtPath,
      engineSessionId: '/tmp/pi-old.jsonl',
      engineSessionCwd: wtPath,
      worktree: wt as never,
    });
    const bigMsgs = [
      userMsg('u1', 1),
      toolCallMsg('t1', 1, 'X'.repeat(30_000)),
      textMsg('a1', 1),
      userMsg('u2', 2),
      toolCallMsg('t2', 2, 'Y'.repeat(30_000)),
      textMsg('a2', 2),
    ];
    writeMessages('s-pi-merge', bigMsgs);
    const live = injectSession(sm, meta);
    stubBuildAdapter(sm, '/tmp/pi-fresh.jsonl');

    // 合流前预检：pi 无 codec 且 60k 工具输出超出 40k 默认重播预算 → returnTrimsContext = true
    const pre = await sm.worktreeMergePrecheck('s-pi-merge');
    expect(pre?.returnTrimsContext).toBe(true);

    await sm.worktreeMergeFinalize({ sessionId: 's-pi-merge', cleanup: true, returnToSource: true });
    // 即使随后懒唤醒，也不会再追发第二条系统消息
    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);

    const sysNotes = sm.getMessages('s-pi-merge').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(sysNotes).toHaveLength(1);
    expect(sysNotes[0]!.text).toContain('· 早期工具输出已精简。');
    expect(sysNotes[0]!.text).not.toContain('未能恢复自己的会话记录');
    expect(sysNotes[0]!.detail).toContain('保留标题行');
  });
  it('协议级 NativeCodec（opencode）合流回源：合流时先标待导入 detail，唤醒注入结算或回落后原位更新同一条 ✅ 公告', async () => {
    const sm = makeSM();
    const src = SRC();
    const wtPath = join(state.dir, `wt-oc-${++seq}`);
    mkdirSync(wtPath, { recursive: true });
    const wt = {
      branch: 'cs/1102-oc',
      entries: [{ repoRoot: src, sourceRepo: src, path: wtPath, branch: 'cs/1102-oc', baseBranch: 'main' }],
    };
    const meta = metaOf('s-oc-merge', 'opencode', {
      cwd: wtPath,
      engineSessionId: 'oc-old-id',
      engineSessionCwd: wtPath,
      worktree: wt as never,
    });
    const msgs = [userMsg('u1', 1), textMsg('a1', 1)];
    writeMessages('s-oc-merge', msgs);
    const live = injectSession(sm, meta);

    // 1. 休眠态合流：置 nativeHandoverPending，单条 ✅ 公告先带「待唤醒导入」detail
    await sm.worktreeMergeFinalize({ sessionId: 's-oc-merge', cleanup: true, returnToSource: true });
    expect(meta.nativeHandoverPending).toBe('opencode');
    const beforeWake = sm.getMessages('s-oc-merge').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(beforeWake).toHaveLength(1);
    expect(beforeWake[0]!.detail).toContain('待 opencode 会话唤醒后原位导入');

    // 2. 唤醒时若适配器无 transport 触发回落：原位更新同一条公告为「上下文已完整同步」，不追加第 2 条错误长文
    stubBuildAdapter(sm, 'oc-fresh-id');
    await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);
    const afterWake = sm.getMessages('s-oc-merge').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(afterWake).toHaveLength(1);
    expect(afterWake[0]!.text).toContain('· 上下文已完整同步。');
    expect(afterWake[0]!.detail).toContain('全部 1/1 轮');
  });

  it('★ 协议级合流锚点跨重启：持久化 noteId 恢复后注入成功仍原位结算同一条 ✅ 公告', async () => {
    const sm = makeSM();
    const src = SRC();
    const wtPath = join(state.dir, `wt-oc-restart-${++seq}`);
    mkdirSync(wtPath, { recursive: true });
    const wt = {
      branch: 'cs/1102-oc-restart',
      entries: [{ repoRoot: src, sourceRepo: src, path: wtPath, branch: 'cs/1102-oc-restart', baseBranch: 'main' }],
    };
    const meta = metaOf('s-oc-restart', 'opencode', {
      cwd: wtPath,
      engineSessionId: 'oc-old-restart',
      engineSessionCwd: wtPath,
      worktree: wt as never,
    });
    writeMessages('s-oc-restart', [userMsg('u1', 1), textMsg('a1', 1)]);
    injectSession(sm, meta);
    await sm.worktreeMergeFinalize({ sessionId: 's-oc-restart', cleanup: true, returnToSource: true });
    await (sm as unknown as { persistMetasNow: () => Promise<void> }).persistMetasNow();

    // 新 SessionManager 只从 sessions.json/messages 恢复，LiveSession 内存锚点不存在。
    const sm2 = makeSM();
    const reloaded = (sm2 as unknown as { sessions: Map<string, Live> }).sessions.get('s-oc-restart')!;
    expect(reloaded.meta.nativeHandoverPending).toBe('opencode');
    expect(reloaded.meta.nativeRehomePending?.noteId).toBeTruthy();
    const importedIds: string[] = [];
    const transport = {
      deleteSession: vi.fn(async () => ({ ok: true, status: 200 })),
      importSession: vi.fn(async (payload: { messages: Array<{ id: string }> }) => {
        importedIds.push(...payload.messages.map((m) => m.id));
        return { ok: true, status: 200 };
      }),
      readMessageIds: vi.fn(async () => importedIds),
    };
    (sm2 as unknown as { buildAdapter: unknown }).buildAdapter = vi.fn(async () => ({
      start: vi.fn(async () => ({ engineSessionId: 'oc-restarted' })),
      dispose: vi.fn(async () => undefined),
      nativeInjectTransport: () => transport,
    }));
    await (sm2 as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(reloaded);

    const notes = sm2.getMessages('s-oc-restart').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(notes).toHaveLength(1);
    expect(notes[0]!.detail).toContain('会话已在新目录原生接续');
    expect(notes[0]!.detail).toContain('完整迁移 1 轮');
    expect(notes[0]!.detail).not.toContain('待 opencode 会话唤醒后');
    expect(reloaded.meta.nativeHandoverPending).toBeUndefined();
    expect(reloaded.meta.nativeRehomePending).toBeUndefined();
  });

  it('独立目录迁移的协议级注入：不得覆盖历史 ⇄ 分割线，也不追加 ✓ 完成公告', async () => {
    const sm = makeSM();
    const src = SRC();
    const other = SRC();
    const divider: UnifiedMessage = {
      kind: 'system',
      id: 'old-switch',
      turnId: -1,
      text: '⇄ 已切换引擎 Codex → opencode · 原生交接',
      detail: '原始引擎切换明细，必须保持不变',
      createdAt: 1,
    };
    const meta = metaOf('s-oc-standalone', 'opencode', {
      cwd: src,
      workspaceRoots: [src],
      engineSessionId: 'oc-old-standalone',
      engineSessionCwd: src,
    });
    writeMessages('s-oc-standalone', [divider, userMsg('u1', 1), textMsg('a1', 1)]);
    const oldDispose = vi.fn(async () => undefined);
    const live = injectSession(sm, meta);
    live.adapter = { dispose: oldDispose };
    await sm.sessionWorkspaceUpdate({ sessionId: 's-oc-standalone', members: [src, other], activeCwd: other });
    expect(meta.nativeRehomePending).toEqual({});

    const importedIds: string[] = [];
    const transport = {
      deleteSession: vi.fn(async () => ({ ok: true, status: 200 })),
      importSession: vi.fn(async (payload: { messages: Array<{ id: string }> }) => {
        importedIds.push(...payload.messages.map((m) => m.id));
        return { ok: true, status: 200 };
      }),
      readMessageIds: vi.fn(async () => importedIds),
    };
    (sm as unknown as { buildAdapter: unknown }).buildAdapter = vi.fn(async () => ({
      start: vi.fn(async () => ({ engineSessionId: 'oc-standalone-new' })),
      dispose: vi.fn(async () => undefined),
      nativeInjectTransport: () => transport,
    }));
    await (live as unknown as { starting?: Promise<void> }).starting;
    const notes = sm.getMessages('s-oc-standalone').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(notes).toHaveLength(1);
    expect(notes[0]!.id).toBe('old-switch');
    expect(notes[0]!.detail).toBe('原始引擎切换明细，必须保持不变');
    expect(notes[0]!.text).not.toContain('✓ 原生注入完成');
  });

  it('工作区切换有历史时：OMP 走原生种子无 <history>，Pi 仅补一条中性 ℹ 公告', async () => {
    const sm = makeSM();
    const src = SRC();
    const other = SRC();
    const msgs = [userMsg('u1', 1), textMsg('a1', 1)];
    const ompMeta = metaOf('s-workspace-omp', 'omp', {
      cwd: src,
      workspaceRoots: [src],
      engineSessionId: join(fakeAgentDir, 'old-workspace.jsonl'),
      engineSessionCwd: src,
    });
    writeMessages('s-workspace-omp', msgs);
    const ompLive = injectSession(sm, ompMeta);
    ompLive.adapter = undefined;
    await sm.sessionWorkspaceUpdate({ sessionId: 's-workspace-omp', members: [src, other], activeCwd: other });
    expect(ompMeta.contextSeed).not.toContain('<history>');
    expect(ompMeta.engineSessionCwd).toBe(other);
    expect(ompMeta.engineSessionId).toBeTruthy();

    const piMeta = metaOf('s-workspace-pi', 'pi', {
      cwd: src,
      workspaceRoots: [src],
      engineSessionId: '/tmp/workspace-pi-old.jsonl',
      engineSessionCwd: src,
    });
    writeMessages('s-workspace-pi', msgs);
    const piLive = injectSession(sm, piMeta);
    piLive.adapter = undefined;
    await sm.sessionWorkspaceUpdate({ sessionId: 's-workspace-pi', members: [src, other], activeCwd: other });
    const notes = sm.getMessages('s-workspace-pi').filter((m) => m.kind === 'system') as Array<Extract<UnifiedMessage, { kind: 'system' }>>;
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toMatch(/^ℹ 工作目录已切换/);
    expect(notes[0]!.detail).toContain('1/1 轮');
  });
});
