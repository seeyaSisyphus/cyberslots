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
    ...settingsExtra,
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
});
