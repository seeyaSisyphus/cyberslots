/**
 * SessionManager × 工作区事实（Workspace Facts）集成锚点 —— 权威方案 §8.2 C（S1-S32）。
 *
 * 钉死的因果（不是「跑通」而是「改坏必红」）：
 *  · **每发可见**：事实块在 `promptInner` 的**视觉转写/历史补注之后**前置，所有落到
 *    `promptInner` 的投递形态（普通文本 / 文本路由 / 懒唤醒 / 热重启 / 同引擎 fork /
 *    跨引擎 fork / undo→0 / undo→N / resume 预检降级 / 反应式降级 / 合流回源 /
 *    队列与远程）都带；原生斜杠轮（claude/kimi/omp）是**登记 gap**（§7.3），
 *    本文件只钉「不破」（`/` 在行首、seed/回执/tokens 保留）；
 *  · **单份**：一条载荷里根清单最多一份（旧会话升级首条由旧 seed 承担，事实抑制）；
 *  · **不落盘（I12）**：事实只进 `engineText`，不进 `contextSeed` / 消息库 / 广播；
 *  · **技能真展开**：多根/待投递 seed 时技能内联**全文**（断言正文 marker，不是路径）；
 *  · **原生斜杠不破**：claude/kimi/omp 的 `/命令` 逐字透传、seed/回执/branchSeedTokens
 *    全部保留；POSIX 绝对路径消息不得被误判成命令（否则丢事实/seed）；
 *  · **冻结逐字**：antigravity 的初始多根 seed / seed 优先 / 文本路由 / 公告根清单不变；
 *  · **单根/chat 逐字不变**：`engineText === text`（保护 displayText / slashRoute 断言）。
 *
 * harness 同既有 SessionManager 单测：vi.mock electron + tmp userData + 直接注入 sessions
 * + fake adapter 捕获 prompt/command/promptSkill + 临时 `.agents/skills/probe-skill/SKILL.md`。
 * 不新增共享替身（契约 204）。
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 目录解析不可用（本文件不考窗口目录）：恒 0 = 走持久化/地板预算，无网络与 2.5s 等待。
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => 0 }));
// S31：`prompt dispatched` 是唯一能证明「折叠技能记 slashCommand:true + chars 含事实」的观测面。
const logState = vi.hoisted(() => ({ info: [] as Array<{ scope: string; msg: string; data?: Record<string, unknown> }> }));
vi.mock('../log/logger', () => ({
  log: {
    debug: () => undefined,
    info: (scope: string, msg: string, data?: Record<string, unknown>) => {
      logState.info.push({ scope, msg, data });
    },
    warn: () => undefined,
    error: () => undefined,
  },
}));

import type { EngineEvent, SessionMeta, UnifiedMessage } from '@shared/types';
import { estimateSeedTokens } from './historySeed';
import { SessionManager } from './SessionManager';
import { skillReadInstruction } from '../slash/slashService';
import { WORKSPACE_FACTS_MAX_CHARS, workspaceFactsText } from './workspaceFacts';

const PROBE_SKILL_NAME = 'probe-skill';
/** 技能正文 marker：断言「全文进 prompt」而不是只发「读文件」指针（BP-WSF-003）。 */
const PROBE_SKILL_BODY_MARKER = 'PROBE_SKILL_BODY_MARKER_技能正文';
/** 本地模板命令正文 marker（S8：有 path 的命令也走客户端全文展开）。 */
const TEMPLATE_BODY_MARKER = 'PROBE_TEMPLATE_BODY_MARKER_模板正文';
const LEGACY_MULTI_ROOT_MARKER = '本会话绑定多根工作区';
const FACTS_HEADER = '【会话工作区事实】';

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-wsfacts-'));
  dirs.push(state.dir);
  logState.info.length = 0;
});

afterEach(async () => {
  for (const sm of managers.splice(0)) {
    // 200ms 防抖落盘定时器：目录删掉后迟到写盘会刷 ENOENT 噪音（与断言无关）。
    const timer = (sm as unknown as { persistMetasTimer: ReturnType<typeof setTimeout> | null }).persistMetasTimer;
    if (timer) clearTimeout(timer);
    await sm.flushMessageWrites().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// ------------------------------------------------------------------ harness

interface SettingsShape {
  get: () => Record<string, unknown>;
  set: (patch: Record<string, unknown>) => Record<string, unknown>;
}

/** settings 用可变对象 + 同步 set（sessionWorkspaceUpdate 会创建/复用工作区实体）。 */
function makeSM(extra: Record<string, unknown> = {}): SessionManager {
  const values: Record<string, unknown> = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [], deadlineMs: 90_000, timeoutMs: 45_000 },
    mcpManager: false,
    mcpServers: [],
    errorRetry: { enabled: false },
    notifications: { taskComplete: false, error: false },
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    ...extra,
  };
  const settings: SettingsShape = {
    get: () => values,
    set: (patch) => {
      Object.assign(values, patch);
      return values;
    },
  };
  const sm = new SessionManager(
    settings as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'opencode',
    title: id,
    cwd: '',
    chatMode: 'work',
    modelId: 'test-model',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface LiveSessionLike {
  meta: SessionMeta;
  adapter?: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
  starting?: Promise<void>;
}

interface Internals {
  sessions: Map<string, LiveSessionLike>;
  messageStore: { append: (id: string, m: UnifiedMessage) => void };
  handoverReceipts: Map<string, unknown>;
  onEngineEvent: (id: string, e: EngineEvent) => void;
  buildAdapter: unknown;
  startRuntime: (s: LiveSessionLike) => Promise<void>;
}

const internals = (sm: SessionManager): Internals => sm as unknown as Internals;

function injectSession(
  sm: SessionManager,
  meta: SessionMeta,
  adapter?: unknown,
  messages: UnifiedMessage[] = [],
): LiveSessionLike {
  const live: LiveSessionLike = { meta, adapter, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0 };
  const it = internals(sm);
  it.sessions.set(meta.id, live);
  for (const m of messages) it.messageStore.append(meta.id, m);
  return live;
}

interface FakeAdapterCalls {
  prompt: string[];
  command: unknown[][];
  promptSkill: unknown[][];
}

function fakeAdapter(startEngineSessionId = 'engine-session-1'): {
  adapter: Record<string, unknown>;
  calls: FakeAdapterCalls;
} {
  const calls: FakeAdapterCalls = { prompt: [], command: [], promptSkill: [] };
  const adapter: Record<string, unknown> = {
    prompt: async (text: string) => {
      calls.prompt.push(text);
    },
    command: async (...args: unknown[]) => {
      calls.command.push(args);
    },
    promptSkill: async (...args: unknown[]) => {
      calls.promptSkill.push(args);
    },
    start: async () => ({ engineSessionId: startEngineSessionId }),
    dispose: async () => undefined,
    cancel: async () => undefined,
    snapshotInFlightUsage: () => null,
  };
  return { adapter, calls };
}

/** 建一个存在的目录（work 会话的 cwd / 根目录都要真实存在，spawn 前置会校验）。 */
function mkDir(...segments: string[]): string {
  const p = join(state.dir, ...segments);
  mkdirSync(p, { recursive: true });
  return p;
}

/** 在 root 下写通用技能（codex/kimi/opencode/omp/dsh/antigravity 都可见 generic）。 */
function writeProbeSkill(root: string): string {
  const dir = join(root, '.agents', 'skills', PROBE_SKILL_NAME);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  writeFileSync(
    file,
    [
      '---',
      `name: ${PROBE_SKILL_NAME}`,
      'description: workspace facts integration probe',
      '---',
      '',
      PROBE_SKILL_BODY_MARKER,
      '按技能默认流程执行。',
      '',
    ].join('\n'),
    'utf8',
  );
  return file;
}

function countOf(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

const userMsg = (id: string, turnId: number, text = `text of ${id}`): UnifiedMessage => ({
  kind: 'user',
  id,
  turnId,
  text,
  createdAt: turnId * 100,
});

const textMsg = (id: string, turnId: number, text = `text of ${id}`): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId,
  text,
  streaming: false,
  createdAt: turnId * 100 + 1,
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

/** 真实临时 git 仓库（worktree 迁移用例；口径同 src/main/worktree/*.test.ts）。 */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sm-wsfacts-repo-'));
  dirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  writeFileSync(join(dir, 'a.txt'), 'hello');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

// ------------------------------------------------------------------ S1-S4 技能全文展开

describe('S1-S4：技能路由在「多根/待投递 seed」时客户端全文展开', () => {
  it('S1 opencode 多根 + seed + /probe-skill：command 0 次；prompt 含正文/路径/额外根(1 次)/seed；seed 消费', async () => {
    const sm = makeSM();
    const a = mkDir('s1-a');
    const b = mkDir('s1-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-历史摘要';
    const live = injectSession(sm, metaOf('s1', { engine: 'opencode', cwd: a, workspaceRoots: [a, b], contextSeed: seed }), adapter);

    await expect(sm.prompt('s1', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.command).toHaveLength(0);
    expect(calls.prompt).toHaveLength(1);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(text).toContain(join(a, '.agents', 'skills', PROBE_SKILL_NAME, 'SKILL.md'));
    expect(countOf(text, b), '额外根在一条载荷里只出现一次').toBe(1);
    expect(countOf(text, seed)).toBe(1);
    // seed 折进同一载荷 = 本条消费；投递成功即清（一次性语义）。
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S2 dsh 多根 + seed + /probe-skill：正文全文 + 额外根 + seed 折进同一载荷', async () => {
    const sm = makeSM();
    const a = mkDir('s2-a');
    const b = mkDir('s2-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-dsh';
    const live = injectSession(sm, metaOf('s2', { engine: 'dsh', cwd: a, workspaceRoots: [a, b], contextSeed: seed }), adapter);

    await expect(sm.prompt('s2', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(countOf(text, b)).toBe(1);
    expect(countOf(text, seed)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S3 codex 多根 + seed + /probe-skill：promptSkill 0 次；prompt 含正文 + 额外根', async () => {
    const sm = makeSM();
    const a = mkDir('s3-a');
    const b = mkDir('s3-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(sm, metaOf('s3', { engine: 'codex', cwd: a, workspaceRoots: [a, b], contextSeed: 'SEED-codex' }), adapter);

    await expect(sm.prompt('s3', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.promptSkill).toHaveLength(0);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(countOf(text, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S4 codex 单根无 seed + /probe-skill：原生 promptSkill 1 次（单根不变）', async () => {
    const sm = makeSM();
    const a = mkDir('s4-a');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    injectSession(sm, metaOf('s4', { engine: 'codex', cwd: a, workspaceRoots: [a] }), adapter);

    await expect(sm.prompt('s4', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toHaveLength(0);
    expect(calls.promptSkill).toHaveLength(1);
    const [name, path, args] = calls.promptSkill[0]!;
    expect(name).toBe(PROBE_SKILL_NAME);
    expect(path).toBe(join(a, '.agents', 'skills', PROBE_SKILL_NAME, 'SKILL.md'));
    expect(args).toBe('hi');
  });

  // ---- expandForFacts 两半各自独立锚点（§7.2 #3「多根**或** pending seed」）----
  // 行为变更 #1 已把非冻结引擎的多根初始 seed 移出：**新会话首条 `/技能` 正是 facts-only
  // 驱动展开**。以下三例只留 facts 半边（contextSeed 缺省）；若表达式退化成只认 seed，
  // 技能会落回原生 command/promptSkill 通道、该轮无事实 —— 三例必红。

  it('S1b opencode 多根 + 无 seed + /probe-skill：facts 单独驱动全文展开（command 0 次）', async () => {
    const sm = makeSM();
    const a = mkDir('s1b-a');
    const b = mkDir('s1b-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(sm, metaOf('s1b', { engine: 'opencode', cwd: a, workspaceRoots: [a, b] }), adapter);

    await expect(sm.prompt('s1b', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.command, '无 seed 也必须由 facts 触发客户端展开').toHaveLength(0);
    expect(calls.prompt).toHaveLength(1);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(countOf(text, b), '额外根在一条载荷里只出现一次').toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S2b dsh 多根 + 无 seed + /probe-skill：facts 单独驱动全文展开', async () => {
    const sm = makeSM();
    const a = mkDir('s2b-a');
    const b = mkDir('s2b-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    injectSession(sm, metaOf('s2b', { engine: 'dsh', cwd: a, workspaceRoots: [a, b] }), adapter);

    await expect(sm.prompt('s2b', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toHaveLength(1);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(countOf(text, b)).toBe(1);
  });

  it('S3b codex 多根 + 无 seed + /probe-skill：facts 单独驱动全文展开（promptSkill 0 次）', async () => {
    const sm = makeSM();
    const a = mkDir('s3b-a');
    const b = mkDir('s3b-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    injectSession(sm, metaOf('s3b', { engine: 'codex', cwd: a, workspaceRoots: [a, b] }), adapter);

    await expect(sm.prompt('s3b', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.promptSkill, '有 facts 时不得再走原生 promptSkill（该轮无事实）').toHaveLength(0);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(countOf(text, b)).toBe(1);
  });

  // 只留 seed 半边：单根（无事实）+ pending seed 仍须全文展开并折叠消费。若表达式退化成
  // 只认 facts，该轮会走原生 command、seed 延后 —— 本用例必红。
  it('S4b opencode 单根 + pending seed + /probe-skill：seed 单独驱动全文展开（无事实头）', async () => {
    const sm = makeSM();
    const a = mkDir('s4b-a');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-single-root';
    const live = injectSession(sm, metaOf('s4b', { engine: 'opencode', cwd: a, workspaceRoots: [a], contextSeed: seed }), adapter);

    await expect(sm.prompt('s4b', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.command, '有 pending seed 也不得走原生 command').toHaveLength(0);
    const text = calls.prompt[0]!;
    expect(text.includes(FACTS_HEADER), '单根无事实').toBe(false);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(text.startsWith(seed), 'seed 折进同一载荷').toBe(true);
    expect(countOf(text, seed)).toBe(1);
    expect(live.meta.contextSeed, '折进即消费').toBeUndefined();
  });
});

// ------------------------------------------------------------------ S1w 暖目录（注册表先到）

/**
 * S1w 组：**暖目录**（引擎命令注册表在发送前已到）下「技能全文 + 事实」的出口。
 *
 * spec §4.4 行 8 要求 opencode 的 `/skill` 在「多根/seed」时 T + P；但 opencode 把技能
 * 聚合进服务端命令清单（`commands.update`），`routeSlashPrompt` 的 `registryHit` 分支会
 * 先于技能展开返回 `{type:'command'}`（无 path/skill）→ `promptInner` 的 command 分支
 * `adapter.command` 提前 return，该轮既无【会话工作区事实】也无技能正文。
 *
 * 交付用例此前只覆盖**冷目录**（注册表为空），暖目录零覆盖，故这里补：
 *  · S1w / S1w-b：注册表先到（seed 驱动 / facts 单独驱动）→ 必须仍走全文文本；
 *  · S1w-c：冷目录 + 注册表**晚到**（SessionManager 的 U1T-1 复核窗口）→ 复核不得把
 *    已展开成 text 的轮改回原生 command；
 *  · S1w-d：单根无 seed 的反例 —— U1「注册表命令压过同名通用技能」逐字不变
 *    （防止为了修暖目录把抢占整个删掉，导致 dsh 的 `/feedback` 又进不了 commands/execute）。
 */
describe('S1w：暖目录（commands.update 先到）下注册表同名项不得吞掉技能全文 + 事实', () => {
  /** **前向兼容帧**（不是 v2.1.3 实测形态）：注册表条目自带 `source:'skill'` —— 此时该条目
   *  就是本地技能本身，发送侧让技能全文优先（原生 args 承载不了上下文）。 */
  const registryEntry = (): { name: string; description: string; source: string }[] => [
    { name: PROBE_SKILL_NAME, description: 'registry entry marked as a skill', source: 'skill' },
  ];
  /** 常规命令项（opencode v2.1.3 真实形态：只有 name/description，没有 source）。 */
  const regularRegistryEntry = (): { name: string; description: string }[] => [
    { name: PROBE_SKILL_NAME, description: 'a regular opencode command' },
  ];

  it('S1w opencode 多根 + seed + 暖注册表：command 0 次；prompt 以事实头开头且含正文/seed', async () => {
    const sm = makeSM();
    const a = mkDir('s1w-a');
    const b = mkDir('s1w-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-warm-registry';
    const live = injectSession(sm, metaOf('s1w', { engine: 'opencode', cwd: a, workspaceRoots: [a, b], contextSeed: seed }), adapter);
    // 暖目录：注册表在发送前已到（冷启动/首条场景的补拉也可能更早完成）。
    internals(sm).onEngineEvent('s1w', { type: 'commands.update', commands: registryEntry() });

    await expect(sm.prompt('s1w', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.command, '同名注册表项不得把这一轮吞成原生 command').toHaveLength(0);
    expect(calls.prompt).toHaveLength(1);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER), '该轮必须仍带工作区事实').toBe(true);
    expect(text, '该轮必须仍带技能正文（不是读文件指针）').toContain(PROBE_SKILL_BODY_MARKER);
    expect(text).toContain(join(a, '.agents', 'skills', PROBE_SKILL_NAME, 'SKILL.md'));
    expect(countOf(text, b), '额外根在一条载荷里只出现一次').toBe(1);
    expect(countOf(text, seed)).toBe(1);
    expect(live.meta.contextSeed, 'seed 折进同一载荷 = 本条消费').toBeUndefined();
  });

  it('S1w-b opencode 多根 + 无 seed + 暖注册表：facts 单独驱动全文展开（command 0 次）', async () => {
    const sm = makeSM();
    const a = mkDir('s1w-b-a');
    const b = mkDir('s1w-b-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(sm, metaOf('s1w-b', { engine: 'opencode', cwd: a, workspaceRoots: [a, b] }), adapter);
    internals(sm).onEngineEvent('s1w-b', { type: 'commands.update', commands: registryEntry() });

    await expect(sm.prompt('s1w-b', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.command, 'facts 单独驱动时也不得走原生 command').toHaveLength(0);
    expect(calls.prompt).toHaveLength(1);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(countOf(text, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S1w-c 冷目录 + 注册表晚到（复核窗口）：复核仍按技能全文 + 事实投递（command 0 次）', async () => {
    const sm = makeSM();
    const a = mkDir('s1w-c-a');
    const b = mkDir('s1w-c-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    // 首轮 routeSlashPrompt 的实参在调用前同步取快照（此刻注册表为空）→ 复核窗口
    // 才会读到这条 commands.update；commandsReady 在复核等待点兑现，时序确定。
    adapter.commandsReady = Promise.resolve().then(() => {
      internals(sm).onEngineEvent('s1w-c', { type: 'commands.update', commands: registryEntry() });
    });
    injectSession(sm, metaOf('s1w-c', { engine: 'opencode', cwd: a, workspaceRoots: [a, b] }), adapter);

    await expect(sm.prompt('s1w-c', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.command, '复核不得把已展开成 text 的轮改回原生 command').toHaveLength(0);
    expect(calls.prompt).toHaveLength(1);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(countOf(text, b)).toBe(1);
  });

  it('S1w-d 单根无 seed + 暖注册表：U1 注册表抢占逐字不变（command 1 次、prompt 0 次）', async () => {
    const sm = makeSM();
    const a = mkDir('s1w-d-a');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(sm, metaOf('s1w-d', { engine: 'opencode', cwd: a, workspaceRoots: [a] }), adapter);
    internals(sm).onEngineEvent('s1w-d', { type: 'commands.update', commands: registryEntry() });

    await expect(sm.prompt('s1w-d', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    // 无事实/seed（expandForFacts=false）→ U1 语义：注册表命令压过同名通用技能。
    expect(calls.prompt).toHaveLength(0);
    expect(calls.command).toHaveLength(1);
    const [name, args] = calls.command[0]!;
    expect(name).toBe(PROBE_SKILL_NAME);
    expect(args, '原生 args 不得被事实/seed 污染').toBe('hi');
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S1w-f opencode 多根 + seed + 暖注册表**常规命令**：常规命令仍抢占（command 1 次、prompt 0 次、seed 保留）', async () => {
    // 红队 blocking 的集成锚点：条目级判据缺失时，同名本地技能会把**常规命令**替换成
    // 技能全文，该命令永远进不了 POST /command（opencode 版 U1 抢占回归）。
    const sm = makeSM();
    const a = mkDir('s1w-f-a');
    const b = mkDir('s1w-f-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-warm-regular';
    const live = injectSession(
      sm,
      metaOf('s1w-f', { engine: 'opencode', cwd: a, workspaceRoots: [a, b], contextSeed: seed }),
      adapter,
    );
    internals(sm).onEngineEvent('s1w-f', { type: 'commands.update', commands: regularRegistryEntry() });

    await expect(sm.prompt('s1w-f', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.prompt, '常规命令不得被同名本地技能降级成文本').toHaveLength(0);
    expect(calls.command).toHaveLength(1);
    const [name, args] = calls.command[0]!;
    expect(name).toBe(PROBE_SKILL_NAME);
    expect(args, '原生 args 不得被事实/seed 污染').toBe('hi');
    expect(live.meta.contextSeed, '命令轮 seed 未投递 → 保留到下一条').toBe(seed);
  });

  it('S1w-g 真实暖目录（注册表只有无关命令）+ 本地技能：技能全文 + 事实照常展开（command 0 次）', async () => {
    // v2.1.3 的真实暖会话形态：`GET /api/command` 里有 review/init 等常规命令，但**没有**
    // 本地技能同名项。此前的 S1w 组全用合成 source:'skill' 帧，这条钉住真实 wire 下技能
    // 仍能被展开（而不是靠条目级例外）。
    const sm = makeSM();
    const a = mkDir('s1w-g-a');
    const b = mkDir('s1w-g-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(sm, metaOf('s1w-g', { engine: 'opencode', cwd: a, workspaceRoots: [a, b] }), adapter);
    internals(sm).onEngineEvent('s1w-g', {
      type: 'commands.update',
      commands: [
        { name: 'review', description: 'review changes' },
        { name: 'init', description: 'init project' },
      ],
    });

    await expect(sm.prompt('s1w-g', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.command, '无关注册表命令不得吞掉本地技能').toHaveLength(0);
    expect(calls.prompt).toHaveLength(1);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(PROBE_SKILL_BODY_MARKER);
    expect(countOf(text, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S1w-e dsh 多根（有事实）+ 同名本地技能 + 暖注册表：真实命令仍抢占（command 1 次、prompt 0 次）', async () => {
    // 反例：dsh 的 `commands/list` 是**引擎内置命令**（真实 wire 只有 name/description，无
    // `source`），`~/.agents/skills/<name>` 与注册表同名项是两件事。若「有事实就让本地技能
    // 优先」无差别生效，多根会话（每发都有事实）的 `/feedback` 类真实命令会永远进不了
    // commands/execute。
    const sm = makeSM();
    const a = mkDir('s1w-e-a');
    const b = mkDir('s1w-e-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    injectSession(sm, metaOf('s1w-e', { engine: 'dsh', cwd: a, workspaceRoots: [a, b] }), adapter);
    internals(sm).onEngineEvent('s1w-e', { type: 'commands.update', commands: regularRegistryEntry() });

    await expect(sm.prompt('s1w-e', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.prompt, 'dsh 注册表命令不得被同名通用技能降级成文本').toHaveLength(0);
    expect(calls.command).toHaveLength(1);
    const [name, args] = calls.command[0]!;
    expect(name).toBe(PROBE_SKILL_NAME);
    expect(args, '原生 args 不得被事实/seed 污染').toBe('hi');
  });
});

// ------------------------------------------------------------------ S5-S7 原生斜杠 / 路径 / 普通文本

describe('S5-S8：原生斜杠保留 seed、POSIX 路径不误判、普通文本顺序、本地模板命令展开', () => {
  it('S5 claude 多根 + seed + /compact：逐字透传；seed/交接回执/branchSeedTokens 全保留', async () => {
    const sm = makeSM();
    const a = mkDir('s5-a');
    const b = mkDir('s5-b');
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-claude';
    const live = injectSession(
      sm,
      metaOf('s5', { engine: 'claude', cwd: a, workspaceRoots: [a, b], contextSeed: seed, branchSeedTokens: 123 }),
      adapter,
    );
    internals(sm).handoverReceipts.set('s5', { engine: 'claude', mode: 'seed', rows: 1, seedChars: 10, nativeInjected: 0 });

    await expect(sm.prompt('s5', '/compact')).resolves.toEqual({ delivered: true });

    // `/` 必须留在行首：任何前缀都会让引擎不再把它当命令。
    expect(calls.prompt).toEqual(['/compact']);
    expect(live.meta.contextSeed).toBe(seed);
    expect(sm.handoverReceipt('s5'), 'seed 未投递 → 回执不得清（UI 有历史/引擎空）').toBeDefined();

    // 引擎实报真实占用帧到达：本条未投递 seed → branchSeedTokens 不得退役。
    internals(sm).onEngineEvent('s5', { type: 'usage.update', used: 500, size: 200_000 });
    expect(live.meta.branchSeedTokens).toBe(123);
  });

  it('S6 claude 多根 + /home/... 路径消息：不误判命令，仍带事实与额外根', async () => {
    const sm = makeSM();
    const a = mkDir('s6-a');
    const b = mkDir('s6-b');
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(sm, metaOf('s6', { engine: 'claude', cwd: a, workspaceRoots: [a, b] }), adapter);
    const text = '/home/user/ai-agent/ws-a 看看这个同类项目';

    await expect(sm.prompt('s6', text)).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER), 'POSIX 路径不是斜杠命令 → 事实照发').toBe(true);
    expect(sent).toContain(text);
    expect(countOf(sent, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S6b claude 多根 + pending seed + `/tmp …`：单段根目录不是命令，seed 本条投递并消费', async () => {
    // 红队 blocking：`startsWith('/')` 把 `/tmp` 判成原生命令 → nativeSlash 分支
    // `seedAttached:false`，seed 不投递且留到下一条（HEAD 是拼进同一载荷正常投递）。
    const sm = makeSM();
    const a = mkDir('s6b-a');
    const b = mkDir('s6b-b');
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-tmp';
    const live = injectSession(
      sm,
      metaOf('s6b', { engine: 'claude', cwd: a, workspaceRoots: [a, b], contextSeed: seed }),
      adapter,
    );
    const text = '/tmp 里有什么';

    await expect(sm.prompt('s6b', text)).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER), '单段根目录是路径 → 事实照发').toBe(true);
    expect(sent).toContain(seed);
    expect(sent).toContain(`用户消息：${text}`);
    expect(countOf(sent, b)).toBe(1);
    expect(live.meta.contextSeed, 'seed 已随本条投递 → 一次性语义消费').toBeUndefined();
  });

  it('S6c claude 多根 + `/技能`：非 ASCII 原生命令仍原样透传，facts 不前置', async () => {
    // ASCII-only 命令名类会把 `/技能` 判成普通文本 → 事实块前置，`/` 不再在行首。
    const sm = makeSM();
    const a = mkDir('s6c-a');
    const b = mkDir('s6c-b');
    const { adapter, calls } = fakeAdapter();
    injectSession(sm, metaOf('s6c', { engine: 'claude', cwd: a, workspaceRoots: [a, b] }), adapter);

    await expect(sm.prompt('s6c', '/技能')).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toEqual(['/技能']);
    expect(countOf(calls.prompt[0]!, b)).toBe(0);
  });

  it('S7 普通文本 + seed + 多根：事实 → seed → 用户消息；根清单 1 份；成功后 seed 清', async () => {
    const sm = makeSM();
    const a = mkDir('s7-a');
    const b = mkDir('s7-b');
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-order';
    const live = injectSession(sm, metaOf('s7', { cwd: a, workspaceRoots: [a, b], contextSeed: seed }), adapter);
    const facts = workspaceFactsText(live.meta, [a, b]);

    await expect(sm.prompt('s7', '继续')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[0]!;
    expect(facts).toBeDefined();
    expect(sent.startsWith(facts!)).toBe(true);
    const factsIdx = sent.indexOf(facts!);
    const seedIdx = sent.indexOf(seed);
    const userIdx = sent.indexOf('用户消息：继续');
    expect(factsIdx).toBe(0);
    expect(seedIdx).toBeGreaterThan(factsIdx);
    expect(userIdx).toBeGreaterThan(seedIdx);
    expect(countOf(sent, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S8 本地模板命令（有 path）+ seed：客户端全文展开 + 事实 + seed 折叠；command 0 次', async () => {
    const sm = makeSM();
    const a = mkDir('s8-a');
    const b = mkDir('s8-b');
    // 项目级命令文件（opencode 扫描根 `<cwd>/.opencode/commands/*.md`，带 path）。
    const cmdDir = join(a, '.opencode', 'commands');
    mkdirSync(cmdDir, { recursive: true });
    const cmdPath = join(cmdDir, 'probe-cmd.md');
    writeFileSync(
      cmdPath,
      ['---', 'description: template probe', '---', '', TEMPLATE_BODY_MARKER, '参数：$ARGUMENTS', ''].join('\n'),
      'utf8',
    );
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-template';
    const live = injectSession(
      sm,
      metaOf('s8', { engine: 'opencode', cwd: a, workspaceRoots: [a, b], contextSeed: seed }),
      adapter,
    );

    await expect(sm.prompt('s8', '/probe-cmd hi')).resolves.toEqual({ delivered: true });

    // 原生 args 承载不了上下文 → 有事实/seed 时改客户端全文展开，不得走 adapter.command。
    expect(calls.command).toHaveLength(0);
    const text = calls.prompt[0]!;
    expect(text.startsWith(FACTS_HEADER)).toBe(true);
    expect(text).toContain(TEMPLATE_BODY_MARKER);
    expect(text).toContain('参数：hi'); // $ARGUMENTS 代入
    expect(countOf(text, b)).toBe(1);
    expect(countOf(text, seed)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });
});

// ------------------------------------------------------------------ S9-S11 注册表命令 / undo 重发

describe('S9-S11：注册表命令保留 seed；undo→0 / undo→N 重发仍带事实', () => {
  it('S9 dsh 注册表命令 + seed：command 1 次；args 不含事实；seed/回执保留', async () => {
    const sm = makeSM();
    const a = mkDir('s9-a');
    const b = mkDir('s9-b');
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-registry';
    const live = injectSession(sm, metaOf('s9', { engine: 'dsh', cwd: a, workspaceRoots: [a, b], contextSeed: seed }), adapter);
    internals(sm).handoverReceipts.set('s9', { engine: 'dsh', mode: 'seed', rows: 1, seedChars: 10, nativeInjected: 0 });
    internals(sm).onEngineEvent('s9', {
      type: 'commands.update',
      commands: [{ name: 'feedback', description: 'Send feedback' }],
    });

    await expect(sm.prompt('s9', '/feedback hi')).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toHaveLength(0);
    expect(calls.command).toHaveLength(1);
    const [name, args] = calls.command[0]!;
    expect(name).toBe('feedback');
    // 原生 args 不能承载上下文：不得把事实/seed 塞进 args（防 $ARGUMENTS 污染）。
    expect(args).toBe('hi');
    expect(live.meta.contextSeed).toBe(seed);
    expect(sm.handoverReceipt('s9')).toBeDefined();
  });

  it('S10 undo→0 + 重发：事实不依赖 seed（重发仍带额外根且只 1 份）', async () => {
    const sm = makeSM();
    const a = mkDir('s10-a');
    const b = mkDir('s10-b');
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(sm, metaOf('s10', { cwd: a, workspaceRoots: [a, b] }), adapter);

    // 首条：带 seed 投递 → 消费清空。
    live.meta.contextSeed = 'SEED-undo';
    await expect(sm.prompt('s10', '首条', undefined, undefined, 'u1')).resolves.toEqual({ delivered: true });
    expect(live.meta.contextSeed).toBeUndefined();

    // 回退到该提问之前（0 条）→ contextSeed 被清成 undefined（replay 空历史）。
    const undone = await sm.undoToMessage('s10', 'u1');
    expect(undone.text).toBe('首条');
    expect(live.meta.contextSeed).toBeUndefined();

    // 重发：适配器已被 close 摘掉，重新挂上（模拟懒唤醒/重开）。
    live.adapter = adapter;
    await expect(sm.prompt('s10', '继续')).resolves.toEqual({ delivered: true });

    const resent = calls.prompt.at(-1)!;
    expect(resent.startsWith(FACTS_HEADER)).toBe(true);
    expect(countOf(resent, b)).toBe(1);
  });

  it('S11 undo→N + 重发：截断后历史种子 + 事实同发（额外根只 1 份）', async () => {
    const sm = makeSM();
    const a = mkDir('s11-a');
    const b = mkDir('s11-b');
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(
      sm,
      metaOf('s11', { cwd: a, workspaceRoots: [a, b], contextWindow: 200_000 }),
      adapter,
      [
        userMsg('u1', 1, '第一条提问'),
        textMsg('t1', 1, '第一条答复'),
        userMsg('u2', 2, '第二条提问'),
        textMsg('t2', 2, '第二条答复'),
      ],
    );

    // 回退到 u2：截断 [u2,t2] → 保留 [u1,t1] 并序列化成 contextSeed（undo→N）。
    const undone = await sm.undoToMessage('s11', 'u2');
    expect(undone.text).toBe('第二条提问');
    expect(live.meta.contextSeed, 'undo→N 必须带截断后的历史种子').toContain('第一条提问');

    // undo 的 close() 已摘掉适配器：重新挂上（懒唤醒/重开同形态）。
    live.adapter = adapter;
    await expect(sm.prompt('s11', '继续')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt.at(-1)!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(sent, '历史种子与事实块同发（不是二选一）').toContain('第一条提问');
    expect(countOf(sent, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });
});

// ------------------------------------------------------------------ S12-S17 降级 / 懒唤醒 / 热重启 / fork

describe('S12-S17：预检降级 / 反应式降级 / 懒唤醒 / 热重启 / 同引擎与跨引擎 fork 都重算事实', () => {
  it('S12 resume 预检静默降级 + 下一发：历史种子 + 事实同发（引擎白纸不再失忆）', async () => {
    const sm = makeSM();
    const a = mkDir('s12-a');
    const b = mkDir('s12-b');
    // 预检降级：adapter 自降级成全新会话（新 id），主进程把本地历史序列化进 contextSeed。
    const { adapter, calls } = fakeAdapter('new-engine-session');
    internals(sm).buildAdapter = async () => adapter;
    const live = injectSession(
      sm,
      metaOf('s12', {
        engine: 'opencode',
        cwd: a,
        workspaceRoots: [a, b],
        contextWindow: 200_000,
        engineSessionId: 'stale-engine-session',
        status: 'closed',
      }),
      undefined,
      [userMsg('u1', 1, '降级前的提问'), textMsg('t1', 1, '降级前的答复')],
    );

    await expect(sm.prompt('s12', '触发降级')).resolves.toEqual({ delivered: true });

    expect(live.meta.engineSessionId, 'resume 目标缺失 → 换新会话').toBe('new-engine-session');
    // 补种发生在 `ensureRuntime` 期间（本条的 plan 已算完）→ 种子留给**下一发**消费。
    expect(live.meta.contextSeed, '预检降级补种的历史必须在场').toContain('降级前的提问');

    await expect(sm.prompt('s12', '继续')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[1]!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(sent, '降级补种的历史随下一发重播').toContain('降级前的提问');
    expect(countOf(sent, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S13 反应式 resumeDowngraded + 下一发：seedInflight 等待后事实仍在前置', async () => {
    const sm = makeSM();
    const a = mkDir('s13-a');
    const b = mkDir('s13-b');
    const live = injectSession(
      sm,
      metaOf('s13', {
        engine: 'claude',
        cwd: a,
        workspaceRoots: [a, b],
        contextWindow: 200_000,
        engineSessionId: 'old-engine-session',
      }),
      undefined,
      [userMsg('u1', 1, '反应式降级前的提问'), textMsg('t1', 1, '反应式降级前的答复')],
    );
    // adapter 发现 resume 目标缺失、已换新会话 id → 主进程补种（与预检降级同一实现）。
    internals(sm).onEngineEvent('s13', {
      type: 'session.meta',
      patch: { engineSessionId: 'new-engine-session', resumeDowngraded: true },
    });
    expect(
      (sm as unknown as { seedInflight: Map<string, unknown> }).seedInflight.has('s13'),
      '补种在途已登记：用户立刻重发必须等它就位',
    ).toBe(true);

    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s13', '继续')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(sent, '反应式补种的历史必须在场').toContain('反应式降级前的提问');
    expect(countOf(sent, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S14 懒唤醒（adapter 已回收）resume 成功后首条：事实仍在前置', async () => {
    const sm = makeSM();
    const a = mkDir('s14-a');
    const b = mkDir('s14-b');
    const { adapter, calls } = fakeAdapter('ses-old');
    internals(sm).buildAdapter = async () => adapter;
    const live = injectSession(
      sm,
      metaOf('s14', { cwd: a, workspaceRoots: [a, b], engineSessionId: 'ses-old', status: 'closed' }),
    );

    await expect(sm.prompt('s14', '本会话有哪些工作区根目录？')).resolves.toEqual({ delivered: true });

    expect(live.meta.engineSessionId).toBe('ses-old'); // resume 成功
    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(countOf(sent, b)).toBe(1);
  });

  it('S15 热重启（rehome）+ 下一发：换 active cwd 后事实按新 cwd 与全量根重算', async () => {
    const sm = makeSM();
    const a = mkDir('s15-a');
    const b = mkDir('s15-b');
    const { adapter, calls } = fakeAdapter('ses-15');
    const build = vi.fn(async () => adapter);
    internals(sm).buildAdapter = build;
    const live = injectSession(sm, metaOf('s15', { cwd: a, workspaceRoots: [a, b], engineSessionId: 'ses-15' }), adapter);

    // 有运行中 adapter + active 变化 → 热重启（dispose 旧进程 + 原生续接）。
    await sm.sessionWorkspaceUpdate({ sessionId: 's15', activeCwd: b });
    await live.starting; // 热重启在途：等它落定再发下一条
    expect(build, 'active 变化 + 运行中 adapter 必须真的热重启（不是只写公告）').toHaveBeenCalledTimes(1);

    await expect(sm.prompt('s15', '现在在哪？')).resolves.toEqual({ delivered: true });

    const facts = workspaceFactsText(live.meta, [a, b])!;
    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(sent.startsWith(facts)).toBe(true);
    // cwd 已切到 b：header 的「当前工作目录」+ 根清单各出现一次 = 2。
    expect(countOf(facts, b)).toBe(2);
    expect(countOf(sent, `本会话当前工作目录已切换为：${b}`)).toBe(1);
  });

  it('S16 同引擎 fork：分支继承 roots、首条带事实；父会话不受影响', async () => {
    const sm = makeSM();
    const a = mkDir('s16-a');
    const b = mkDir('s16-b');
    const { adapter, calls } = fakeAdapter();
    const src = injectSession(
      sm,
      metaOf('s16', { cwd: a, workspaceRoots: [a, b], contextWindow: 200_000 }),
      adapter,
      [userMsg('u1', 1, '第一条'), textMsg('t1', 1, '答复')],
    );

    const child = await sm.fork('s16');
    expect(child.workspaceRoots).toEqual([a, b]);
    expect(src.meta.contextSeed).toBeUndefined();

    const childLive = internals(sm).sessions.get(child.id)!;
    childLive.adapter = adapter;
    await expect(sm.prompt(child.id, '分支首条')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt.at(-1)!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(countOf(sent, b)).toBe(1);
  });

  it('S17 跨引擎 fork：目标会话映射 roots、首条带事实（源会话不受影响）', async () => {
    const sm = makeSM();
    const a = mkDir('s17-a');
    const b = mkDir('s17-b');
    const { adapter, calls } = fakeAdapter();
    injectSession(
      sm,
      metaOf('s17', { engine: 'codex', cwd: a, workspaceRoots: [a, b] }),
      adapter,
      [userMsg('u1', 1, '换引擎前的提问'), textMsg('t1', 1, '换引擎前的答复')],
    );

    const child = await sm.forkToEngine('s17', 'kimi');
    expect(child.engine).toBe('kimi');
    expect(child.workspaceRoots, '跨引擎 fork 必须映射 roots（否则目标首条失忆）').toEqual([a, b]);

    const childLive = internals(sm).sessions.get(child.id)!;
    childLive.adapter = adapter;
    await expect(sm.prompt(child.id, '本会话有哪些根？')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt.at(-1)!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(countOf(sent, b)).toBe(1);
    // 源会话 meta 不被目标分支改写（roots 继承而非共享引用）。
    expect(internals(sm).sessions.get('s17')!.meta.workspaceRoots).toEqual([a, b]);
  });
});

// ------------------------------------------------------------------ S18-S22 工作区变更公告 / 合流回源

describe('S18-S22：中途增删根 / 切 active / worktree 迁移与合流回源的公告下沉', () => {
  it('S18 中途增根：公告不含新根（非冻结）；下一发事实含新根且只 1 次', async () => {
    const sm = makeSM();
    const a = mkDir('s18-a');
    const b = mkDir('s18-b');
    const c = mkDir('s18-c');
    const live = injectSession(sm, metaOf('s18', { cwd: a, workspaceRoots: [a, b] }));

    await sm.sessionWorkspaceUpdate({ sessionId: 's18', members: [a, b, c] });

    const note = live.meta.contextSeed ?? '';
    expect(note).toContain('本会话工作区已更新为');
    expect(note).not.toContain('当前根目录列表');
    expect(note.includes(c), '新增路径由事实块承载，公告不列').toBe(false);

    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s18', '现在有哪些根？')).resolves.toEqual({ delivered: true });
    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(countOf(sent, c)).toBe(1);
  });

  it('S19 中途删根：公告列被删路径一次且不含当前清单；下一发事实不含被删根', async () => {
    const sm = makeSM();
    const a = mkDir('s19-a');
    const b = mkDir('s19-b');
    const c = mkDir('s19-c');
    const live = injectSession(sm, metaOf('s19', { cwd: a, workspaceRoots: [a, b, c] }));

    await sm.sessionWorkspaceUpdate({ sessionId: 's19', members: [a, b] });

    const note = live.meta.contextSeed ?? '';
    expect(note).toContain(`已从本会话移除：${c}`);
    expect(countOf(note, c)).toBe(1);
    expect(note).not.toContain('当前根目录列表');

    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s19', '继续')).resolves.toEqual({ delivered: true });
    const sent = calls.prompt[0]!;
    const facts = workspaceFactsText(live.meta, [a, b])!;
    expect(sent.startsWith(facts)).toBe(true);
    expect(facts.includes(c), '事实块不得再声称可访问被删根').toBe(false);
    expect(countOf(sent, c), '被删路径只在公告里出现一次').toBe(1);
  });

  it('S20 仅切 active：公告只写 cwd（不含「其余根仍可访问」）；事实列全部根', async () => {
    const sm = makeSM();
    const a = mkDir('s20-a');
    const b = mkDir('s20-b');
    const live = injectSession(sm, metaOf('s20', { cwd: a, workspaceRoots: [a, b] }));

    await sm.sessionWorkspaceUpdate({ sessionId: 's20', activeCwd: b });

    const note = live.meta.contextSeed ?? '';
    expect(note).toContain(`本会话当前工作目录已切换为：${b}`);
    expect(note).not.toContain('其余根目录仍可用绝对路径访问');

    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s20', '继续')).resolves.toEqual({ delivered: true });
    const sent = calls.prompt[0]!;
    const facts = workspaceFactsText(live.meta, [a, b])!;
    expect(sent.startsWith(facts)).toBe(true);
    // cwd 已切到 b：header 的「当前工作目录」+ 根清单各出现一次 = 2。
    expect(countOf(facts, b)).toBe(2);
    expect(countOf(facts, a)).toBe(1);
    expect(countOf(sent, `本会话当前工作目录已切换为：${b}`)).toBe(1);
  });

  it('S21 worktree 迁移：事实只含映射后路径；源路径不出现；公告（非冻结）不含根清单', async () => {
    const sm = makeSM();
    const repo = makeRepo();
    const plain = mkDir('s21-plain');
    const live = injectSession(sm, metaOf('s21', { cwd: repo, workspaceRoots: [repo, plain] }));

    const result = await sm.worktreeMigrate({ sessionId: 's21', carryChanges: false });
    const migrated = result.meta.worktree;
    expect(migrated).toBeDefined();
    const mappedCwd = result.meta.cwd;
    expect(mappedCwd).not.toBe(repo);

    const note = live.meta.contextSeed ?? '';
    expect(note).toContain('本会话已迁移到隔离 worktree（分支 ');
    expect(note).not.toContain('当前根目录列表');

    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s21', '现在在哪？')).resolves.toEqual({ delivered: true });
    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(sent).toContain(mappedCwd);
    expect(sent.includes(repo), '源目录路径绝不得泄露给隔离会话').toBe(false);
  });

  it('S22 合流回源：事实反映射回源路径；隔离检出路径不再出现', async () => {
    const sm = makeSM();
    const repo = makeRepo();
    const plain = mkDir('s22-plain');
    const live = injectSession(sm, metaOf('s22', { cwd: repo, workspaceRoots: [repo, plain] }));

    const migrated = await sm.worktreeMigrate({ sessionId: 's22', carryChanges: false });
    const checkout = migrated.meta.cwd;
    expect(checkout, '迁移后 cwd = 隔离检出').not.toBe(repo);

    const result = await sm.worktreeMergeFinalize({ sessionId: 's22', cleanup: true, returnToSource: true });
    expect(result.returned).toBe(true);
    expect(live.meta.worktree).toBeUndefined();
    expect(live.meta.cwd, '合流回源：反映射回源仓库').toBe(repo);

    const note = live.meta.contextSeed ?? '';
    expect(note).toContain('已合并回源仓库');
    expect(note).not.toContain('当前根目录列表');

    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s22', '回到源目录了吗？')).resolves.toEqual({ delivered: true });

    const facts = workspaceFactsText(live.meta, [repo, plain])!;
    const sent = calls.prompt[0]!;
    expect(sent.startsWith(facts)).toBe(true);
    expect(facts, '事实反映射：源路径重新可见').toContain(repo);
    expect(facts.includes(checkout), '事实块不得再列隔离检出路径').toBe(false);
    expect(countOf(facts, plain)).toBe(1);
    // 迁移公告（含检出路径）是一次性历史注记，随 seed 出现一次后即消费 —— 不在事实块里。
    expect(countOf(sent, checkout), '检出路径只允许出现在一次性迁移公告里').toBe(1);
  });
});

// ------------------------------------------------------------------ S23-S25 门控与逐字不变

describe('S23-S25：旧 worktree 门控 / 旧 seed 去重 / 单根与 chat 逐字不变', () => {
  it('S23 旧 worktree 无 roots：不注入事实（防源路径泄露）', async () => {
    const sm = makeSM();
    // **两个源目录**（不是单个）：`workspaceFactsText` 的「<2 根」门控本身就会返回
    // undefined，单目录 fixture 会让本用例变成假绿（删掉 worktree gate 也照样通过）。
    // 真正的泄露形态 = 「多根工作区 + 旧 worktree 会话无 roots 快照」：此时
    // `effectiveWorkspaceRoots` 会回退出多个源目录并写进 prompt。
    const source = mkDir('s23-src-a');
    const source2 = mkDir('s23-src-b');
    const checkout = mkDir('s23-checkout');
    const live = injectSession(
      sm,
      metaOf('s23', {
        cwd: checkout,
        workspaceId: 'ws-src',
        workspaceRoots: undefined,
        worktree: { branch: 'task/x', entries: [] },
      }),
    );
    // settings 里的工作区实体 = `effectiveWorkspaceRoots` 的旧数据回退源（源目录）。
    const store = (sm as unknown as { settings: SettingsShape }).settings;
    const values = store.get() as { workspaces: unknown[] };
    values.workspaces.push({ id: 'ws-src', name: 'src', folders: [source, source2], createdAt: 1 });
    // **反假绿前提**：同一 fixture 摘掉 worktree 身份后事实块确实会生成（两根）。
    // 若这里是 undefined，说明「不注入」并非 worktree 门控的功劳 —— 断言将失去意义。
    expect(workspaceFactsText({ ...live.meta, worktree: undefined }, [source, source2])).toBeDefined();

    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s23', 'hello')).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toEqual(['hello']);
    expect(calls.prompt[0]!.includes(FACTS_HEADER)).toBe(false);
    expect(calls.prompt[0]!.includes(source)).toBe(false);
    expect(calls.prompt[0]!.includes(source2)).toBe(false);
  });

  it('S23b 旧 worktree 会话经 hydration 装载：回填维持既有行为，但事实块无法映射故不注入（prompt 无源路径）', async () => {
    const source = mkDir('s23b-src-a');
    const source2 = mkDir('s23b-src-b');
    const checkout = mkDir('s23b-checkout');
    // 真实升级路径：磁盘上的旧会话只有 workspaceId（无 roots 快照）+ worktree 身份；
    // 工作区实体永远按用户侧**源目录**建账（SessionManager sessionWorkspaceUpdate 注释）。
    // 注意：entries 为空 = 无法映射（畸形/极旧数据），本用例钉「宁可这条不注入」。
    const persisted = metaOf('s23b', {
      cwd: checkout,
      workspaceId: 'ws-src',
      workspaceRoots: undefined,
      worktree: { branch: 'task/x', entries: [] },
    });
    writeFileSync(join(state.dir, 'sessions.json'), JSON.stringify([persisted]), 'utf8');

    const sm = makeSM({ workspaces: [{ id: 'ws-src', name: 'src', folders: [source, source2], createdAt: 1 }] });
    const live = internals(sm).sessions.get('s23b')!;
    expect(live, 'hydration 必须装载该会话').toBeDefined();
    // ① 加载期回填是**既有行为**（本方案不动适配器注入面 / 旧数据回填语义）：源目录进快照。
    expect(live.meta.workspaceRoots).toEqual([source, source2]);
    // ② 同一回填的 spawn 侧出口也维持既有行为（--add-dir 等放行面不改，登记为既有面）：
    // cwd 是检出路径、不在回填的源目录集合里，故两根都算「额外根」。
    expect(sm.extraRootsOf('s23b')).toEqual([source, source2]);
    // 反假绿：同一 meta 摘掉 worktree 身份后事实块确实生成（两根）——「不注入」是门控的功劳。
    expect(workspaceFactsText({ ...live.meta, worktree: undefined }, [source, source2])).toBeDefined();

    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s23b', 'hello')).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toEqual(['hello']);
    expect(calls.prompt[0]!.includes(FACTS_HEADER)).toBe(false);
    expect(calls.prompt[0]!.includes(source)).toBe(false);
    expect(calls.prompt[0]!.includes(source2)).toBe(false);
  });

  it('S23d 旧 worktree 会话持久化了源目录快照 + 真实 entries：事实只投映射后的检出路径', async () => {
    const source = mkDir('s23d-src-a');
    const source2 = mkDir('s23d-src-b');
    const checkoutA = mkDir('s23d-wt-a');
    const checkoutB = mkDir('s23d-wt-b');
    const entry = (sourceRepo: string, path: string) => ({
      sourceRepo,
      repoRoot: sourceRepo,
      branch: 'task/x',
      path,
      managed: true,
      baseCommit: 'deadbeef',
    });
    const sm = makeSM();
    const live = injectSession(
      sm,
      metaOf('s23d', {
        cwd: checkoutA,
        workspaceRoots: [source, source2],
        worktree: { branch: 'task/x', entries: [entry(source, checkoutA), entry(source2, checkoutB)] },
      }),
    );
    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    await expect(sm.prompt('s23d', 'hello')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(sent).toContain(checkoutA);
    expect(sent).toContain(checkoutB);
    // 源路径一个都不许出现（契约 369/47：隔离会话不得看到源目录）。
    expect(sent.includes(source)).toBe(false);
    expect(sent.includes(source2)).toBe(false);
  });

  it('S23c 非 worktree 旧会话 hydration：仍从工作区实体回填 roots（worktree 守卫不误伤）', async () => {
    const source = mkDir('s23c-src-a');
    const source2 = mkDir('s23c-src-b');
    // 同一升级路径的**非隔离**会话：无 roots 快照，但必须继续回填（否则多根事实永久丢失）。
    const persisted = metaOf('s23c', { cwd: source, workspaceId: 'ws-src', workspaceRoots: undefined });
    writeFileSync(join(state.dir, 'sessions.json'), JSON.stringify([persisted]), 'utf8');

    const sm = makeSM({ workspaces: [{ id: 'ws-src', name: 'src', folders: [source, source2], createdAt: 1 }] });
    const live = internals(sm).sessions.get('s23c')!;
    expect(live.meta.workspaceRoots).toEqual([source, source2]);
    expect(sm.extraRootsOf('s23c')).toEqual([source2]);
  });

  it('S24 旧会话升级首条（旧 seed 含多根）：根清单只 1 份；第二条恢复事实', async () => {
    const sm = makeSM();
    const a = mkDir('s24-a');
    const b = mkDir('s24-b');
    const legacySeed = `${LEGACY_MULTI_ROOT_MARKER}「旧工作区」，包含以下根目录（当前工作目录是第一个，其余目录也属于本项目范围，可用绝对路径访问）：\n${a}\n${b}`;
    const live = injectSession(sm, metaOf('s24', { cwd: a, workspaceRoots: [a, b], contextSeed: legacySeed }));
    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;

    await expect(sm.prompt('s24', '第一条')).resolves.toEqual({ delivered: true });
    const first = calls.prompt[0]!;
    expect(first.includes(FACTS_HEADER), '旧 seed 已列根 → 本条抑制事实（一次性去重）').toBe(false);
    expect(countOf(first, b)).toBe(1);
    expect(live.meta.contextSeed).toBeUndefined();

    await expect(sm.prompt('s24', '第二条')).resolves.toEqual({ delivered: true });
    const second = calls.prompt[1]!;
    expect(second.startsWith(FACTS_HEADER)).toBe(true);
    expect(countOf(second, b)).toBe(1);
  });

  it('S25 单根 work / 纯聊天普通文本：engineText 逐字等于原文（不注入事实）', async () => {
    const sm = makeSM();
    const a = mkDir('s25-a');
    const { adapter, calls } = fakeAdapter();
    injectSession(sm, metaOf('s25-work', { cwd: a, workspaceRoots: [a] }), adapter);
    const chatDir = mkDir('s25-chat');
    injectSession(sm, metaOf('s25-chat', { cwd: chatDir, chatMode: 'chat', workspaceRoots: undefined }), adapter);

    await expect(sm.prompt('s25-work', '单根消息')).resolves.toEqual({ delivered: true });
    await expect(sm.prompt('s25-chat', '聊天消息')).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toEqual(['单根消息', '聊天消息']);
  });
});

// ------------------------------------------------------------------ S26-S29 antigravity 冻结逐字

describe('S26-S29：antigravity 冻结（文本路由 / seed 优先 / 初始 seed / 公告根清单逐字）', () => {
  it('S26 antigravity 无 seed + /probe-skill：逐字旧「请读取技能文件」文本，无事实', async () => {
    const sm = makeSM();
    const a = mkDir('s26-a');
    const b = mkDir('s26-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    injectSession(sm, metaOf('s26', { engine: 'antigravity', cwd: a, workspaceRoots: [a, b] }), adapter);
    const path = join(a, '.agents', 'skills', PROBE_SKILL_NAME, 'SKILL.md');

    await expect(sm.prompt('s26', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toEqual([skillReadInstruction(path, 'hi')]);
    expect(calls.prompt[0]!.includes(FACTS_HEADER)).toBe(false);
    expect(calls.prompt[0]!.includes(PROBE_SKILL_BODY_MARKER)).toBe(false);
  });

  it('S27 antigravity 有 seed + /probe-skill：逐字 seed 优先（route 丢弃）', async () => {
    const sm = makeSM();
    const a = mkDir('s27-a');
    const b = mkDir('s27-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    const seed = 'SEED-antigravity';
    const live = injectSession(sm, metaOf('s27', { engine: 'antigravity', cwd: a, workspaceRoots: [a, b], contextSeed: seed }), adapter);

    await expect(sm.prompt('s27', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    expect(calls.prompt).toEqual([`${seed}\n\n用户消息：/${PROBE_SKILL_NAME} hi`]);
    expect(live.meta.contextSeed).toBeUndefined();
  });

  it('S28 antigravity create 多根：初始 seed 逐字旧多根文案（含映射 roots）', async () => {
    const a = mkDir('s28-a');
    const b = mkDir('s28-b');
    const sm = makeSM({
      workspaces: [{ id: 'ws28', name: '双根工作区', folders: [a, b], createdAt: 1 }],
    });
    // create 会在后台起引擎：本用例只考 seed 组装，stub 掉 startRuntime 防真 spawn。
    internals(sm).startRuntime = async () => undefined;

    const meta = await sm.create({ engine: 'antigravity', cwd: '', workspaceId: 'ws28' });

    expect(meta.workspaceRoots).toEqual([a, b]);
    expect(meta.contextSeed).toBe(
      `本会话绑定多根工作区「双根工作区」，包含以下根目录（当前工作目录是第一个，其余目录也属于本项目范围，可用绝对路径访问）：\n${a}\n${b}`,
    );
  });

  it('S29 antigravity 中途增根：公告保留旧根清单逐字（含全部 roots）', async () => {
    const sm = makeSM();
    const a = mkDir('s29-a');
    const b = mkDir('s29-b');
    const live = injectSession(sm, metaOf('s29', { engine: 'antigravity', cwd: a, workspaceRoots: [a] }));

    await sm.sessionWorkspaceUpdate({ sessionId: 's29', members: [a, b] });

    const note = live.meta.contextSeed ?? '';
    expect(note).toContain(`当前根目录列表（按 slot 顺序，均可用绝对路径访问）：\n${a}\n${b}`);
    expect(countOf(note, a)).toBeGreaterThanOrEqual(2); // active cwd + 根清单
  });

  it('S29b antigravity worktreeMigrate：公告保留旧根清单逐字（含映射后 roots；源路径不出现）', async () => {
    const sm = makeSM();
    const repo = makeRepo();
    const plain = mkDir('s29b-plain');
    const live = injectSession(
      sm,
      metaOf('s29b', { engine: 'antigravity', cwd: repo, workspaceRoots: [repo, plain] }),
    );

    const result = await sm.worktreeMigrate({ sessionId: 's29b', carryChanges: false });
    const mappedCwd = result.meta.cwd;
    const mappedRoots = result.meta.workspaceRoots ?? [];
    expect(result.meta.worktree).toBeDefined();
    expect(mappedCwd, '迁移后 cwd = 隔离检出').not.toBe(repo);
    expect(mappedRoots).toHaveLength(2);

    const note = live.meta.contextSeed ?? '';
    // 冻结引擎（antigravity）逐字保留旧公告的根清单（includeRoots=true）：
    // 调用点把 isFrozenEngine(...) 写死 false 时，这两条断言必红（BP-WSF-002）。
    expect(note).toContain('当前根目录列表：');
    expect(note).toContain(mappedCwd);
    for (const root of mappedRoots) expect(note).toContain(root);
    expect(note.includes(repo), '源路径不得出现（清单是映射后路径）').toBe(false);
  });
});

// ------------------------------------------------------------------ S30 预投递 shrink

describe('S30：预投递 shrink 只收窄 seed，事实独立（≤400）且 branchSeedTokens 同步', () => {
  it('S30 ★ seed 超当前窗口预算 → 收窄后投递；事实仍在最前；branchSeedTokens 按收窄后重算', async () => {
    const sm = makeSM();
    const a = mkDir('s30-a');
    const b = mkDir('s30-b');
    const bigSeed = 'S'.repeat(60_000);
    const history: UnifiedMessage[] = [];
    for (let i = 1; i <= 10; i++) history.push(textMsg(`h${i}`, i, `HISTORY_${i}_` + 'x'.repeat(12_000)));
    const live = injectSession(
      sm,
      metaOf('s30', { cwd: a, workspaceRoots: [a, b], contextSeed: bigSeed, contextWindow: 100_000, branchSeedTokens: bigSeed.length }),
      fakeAdapter().adapter,
      history,
    );
    const { adapter, calls } = fakeAdapter();
    live.adapter = adapter;
    const facts = workspaceFactsText(live.meta, [a, b])!;

    await expect(sm.prompt('s30', '继续')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[0]!;
    expect(sent.startsWith(facts), '事实在视觉/历史之后前置，且不参与 seed 预算').toBe(true);
    expect(facts.length).toBeLessThanOrEqual(WORKSPACE_FACTS_MAX_CHARS);

    const rest = sent.slice(facts.length + 2);
    const suffix = '\n\n用户消息：继续';
    expect(rest.endsWith(suffix)).toBe(true);
    const shrunkSeed = rest.slice(0, -suffix.length);
    expect(shrunkSeed.length).toBeLessThan(bigSeed.length);
    expect(live.meta.contextSeed).toBeUndefined();
    expect(live.meta.branchSeedTokens).toBe(estimateSeedTokens(shrunkSeed.length));
  });
});

// ------------------------------------------------------------------ S31/S32 日志与远程队列 / I12 不落盘

describe('S31-S32：日志语义与远程/队列同路径；I12 事实不落盘', () => {
  it('S31 prompt dispatched：折叠技能记 slashCommand:true，chars 含事实块', async () => {
    const sm = makeSM();
    const a = mkDir('s31-a');
    const b = mkDir('s31-b');
    writeProbeSkill(a);
    const { adapter, calls } = fakeAdapter();
    injectSession(
      sm,
      metaOf('s31', { engine: 'opencode', cwd: a, workspaceRoots: [a, b], contextSeed: 'SEED-log' }),
      adapter,
    );

    await expect(sm.prompt('s31', `/${PROBE_SKILL_NAME} hi`)).resolves.toEqual({ delivered: true });

    const dispatched = logState.info.filter((e) => e.msg === 'prompt dispatched' && e.data?.sessionId === 's31');
    expect(dispatched).toHaveLength(1);
    const data = dispatched[0]!.data!;
    const sent = calls.prompt[0]!;
    // 折叠技能/模板命令此前只有 text 路由记 true；语义收口到 plan.expanded。
    expect(data.slashCommand, '折叠技能也记 true（plan.expanded）').toBe(true);
    expect(data.chars).toBe(sent.length);
    expect(sent.startsWith(FACTS_HEADER)).toBe(true);
    expect(data.chars as number, 'chars 含事实块（日志可观测到根清单已随发）').toBeGreaterThan(FACTS_HEADER.length);
  });

  it('S32 队列/远程（sessions.prompt 同一路径）：远程形态与主进程自动来源都带事实', async () => {
    const sm = makeSM();
    const a = mkDir('s32-a');
    const b = mkDir('s32-b');
    const { adapter, calls } = fakeAdapter();
    injectSession(sm, metaOf('s32', { cwd: a, workspaceRoots: [a, b] }), adapter);

    // 远程形态 = rpcHandler.sessionSend 的实参形状（userMessageId + displayText）。
    await expect(
      sm.prompt('s32', '手机发来的', undefined, undefined, 'remote-msg-1', 'user', { displayText: '手机发来的' }),
    ).resolves.toEqual({ delivered: true });
    expect(calls.prompt[0]!.startsWith(FACTS_HEADER)).toBe(true);
    expect(countOf(calls.prompt[0]!, b)).toBe(1);

    // 主进程自动来源（cron / 队列重放走 origin='auto'）：同一条 promptInner 路径。
    await expect(sm.prompt('s32', '定时任务重放', undefined, undefined, undefined, 'auto')).resolves.toEqual({
      delivered: true,
    });
    expect(calls.prompt[1]!.startsWith(FACTS_HEADER)).toBe(true);
    expect(countOf(calls.prompt[1]!, b)).toBe(1);
  });

  it('I12 事实不落盘：不进 contextSeed / 消息库 / 广播，只影响 engineText', async () => {
    const sm = makeSM();
    const a = mkDir('i12-a');
    const b = mkDir('i12-b');
    const sent: unknown[] = [];
    sm.attach({
      isDestroyed: () => false,
      send: (_channel: string, payload: unknown) => {
        sent.push(payload);
      },
    } as never);
    const { adapter, calls } = fakeAdapter();
    const live = injectSession(sm, metaOf('i12', { cwd: a, workspaceRoots: [a, b] }), adapter);

    await expect(sm.prompt('i12', '普通消息', undefined, undefined, 'msg-i12')).resolves.toEqual({ delivered: true });
    (sm as unknown as { flushBatchNow: () => void }).flushBatchNow();

    // 对照组：事实确实进了 engineText（否则下面「没泄露」是空断言）。
    expect(calls.prompt[0]!.startsWith(FACTS_HEADER)).toBe(true);
    expect(live.meta.contextSeed).toBeUndefined();
    const messages = sm.getMessages('i12');
    const user = messages.find((m) => m.kind === 'user') as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(user.text).toBe('普通消息');
    expect(JSON.stringify(messages), '消息库不得写入事实块').not.toContain(FACTS_HEADER);
    expect(JSON.stringify(sent), '广播（含 ops）不得携带事实块').not.toContain(FACTS_HEADER);
  });
});

// ------------------------------------------------------------------ S35 视觉 base 不含事实

/**
 * S35（spec §7.1 / §8.1 I1 后半句）：事实块必须在**视觉转写 / 历史补注之后**前置。
 *
 * 为什么单列：makeSM 默认 `vision.enabled=false` 且从不 setVisionTools，historyNote
 * 永远 undefined —— 把 `withWorkspaceFacts` 移到视觉之前，其余 46 例照样全绿。本用例
 * 同时钉两条独立的因果：
 *  1. 最终载荷以事实块开头，且 historyNote 出现在事实块**之后**（顺序固定）；
 *  2. 视觉转写的 base（问题感知 prompt 的 `【用户问题】`）不含事实块与额外根路径
 *     —— 根清单绝不发给视觉模型。
 */
describe('S35：视觉转写/历史补注之后才前置事实（视觉 base 不含根清单）', () => {
  it('★ S35 视觉启用 + 历史图片 + 本轮图片：prompt 以事实开头、historyNote 在事实之后；视觉 prompt 不含事实/额外根', async () => {
    const sm = makeSM({
      vision: {
        enabled: true,
        targets: [{ engine: 'opencode', models: ['test-model'], onError: 'note' }],
        prompt: '请描述这张图片。',
        queryConditioned: true,
        deadlineMs: 90_000,
        timeoutMs: 45_000,
      },
    });
    const a = mkDir('s35-a');
    const b = mkDir('s35-b');
    const currentImage = join(a, 'current.png');
    const historyImage = join(a, 'history.png');
    const visionCalls: Array<{ path: string; prompt?: string }> = [];
    sm.setVisionTools({
      describeImagePath: async (path: string, opts?: { prompt?: string }) => {
        visionCalls.push({ path, prompt: opts?.prompt });
        return path === historyImage ? 'HISTORY_IMAGE_DESC' : 'CURRENT_IMAGE_DESC';
      },
    } as never);
    const { adapter, calls } = fakeAdapter();
    const historyMessage: UnifiedMessage = {
      kind: 'user',
      id: 's35-h1',
      turnId: 1,
      text: '历史带图',
      attachments: [historyImage],
      createdAt: 100,
    };
    injectSession(
      sm,
      metaOf('s35', { engine: 'opencode', cwd: a, workspaceRoots: [a, b] }),
      adapter,
      [historyMessage],
    );

    // 命中视觉关键词（「颜色」）→ transcribeForModel 生成问题感知 prompt，可取证 base。
    const userText = '这个截图的按钮颜色是什么？';
    await expect(sm.prompt('s35', userText, [currentImage])).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[0]!;
    expect(sent.startsWith(FACTS_HEADER), '事实在视觉/历史之后前置 → 载荷以事实块开头').toBe(true);
    expect(sent).toContain('【历史图片转写】');
    expect(sent).toContain('HISTORY_IMAGE_DESC');
    expect(sent).toContain('CURRENT_IMAGE_DESC');
    const factsIdx = sent.indexOf(FACTS_HEADER);
    const historyIdx = sent.indexOf('【历史图片转写】');
    expect(factsIdx).toBe(0);
    expect(historyIdx, 'historyNote 必须在事实块之后（顺序固定）').toBeGreaterThan(factsIdx);

    // 视觉 base 取证：问题感知 prompt 里的用户问题 = 事实前置前的 engineText。
    const currentCall = visionCalls.find((c) => c.path === currentImage);
    expect(currentCall, '本轮图片必须被转写（否则上面 CURRENT_IMAGE_DESC 是假绿）').toBeDefined();
    expect(currentCall!.prompt, '命中视觉关键词 → 应有问题感知 prompt').toBeDefined();
    expect(currentCall!.prompt, '根清单不得发给视觉模型').not.toContain(FACTS_HEADER);
    expect(currentCall!.prompt, '额外根不得发给视觉模型').not.toContain(b);
    expect(currentCall!.prompt).toContain(userText);
    expect(visionCalls.some((c) => c.path === historyImage), '历史图片也必须被转写').toBe(true);
  });
});

// ------------------------------------------------------------------ S36 native 斜杠的 historyNote 后置

/**
 * S36（R4 P2-3）：native 斜杠轮的 `historyNote` 必须**追加在命令之后**。
 *
 * 引擎要求命令在首行（Pi/claude/kimi/omp 都如此）：把历史图片补注前置会让 `/` 不再
 * 在行首，引擎不再展开命令。修复前形态 = `${historyNote}\n\n${engineText}`；本用例
 * 断言最终载荷以命令原文开头且 note 在其后，把顺序改回前置即红。
 */
describe('S36：native 斜杠 + 历史图片 → historyNote 追加在命令之后（行首保留 /）', () => {
  it('★ pi 原生斜杠 + 历史图片：载荷 = /命令 在前、historyNote 在后', async () => {
    const sm = makeSM({
      vision: {
        enabled: true,
        targets: [{ engine: 'pi', models: ['test-model'], onError: 'note' }],
        prompt: '请描述这张图片。',
        queryConditioned: true,
        deadlineMs: 90_000,
        timeoutMs: 45_000,
      },
    });
    const a = mkDir('s36-a');
    const historyImage = join(a, 'history.png');
    sm.setVisionTools({
      describeImagePath: async () => 'S36_HISTORY_DESC',
    } as never);
    const { adapter, calls } = fakeAdapter();
    const historyMessage: UnifiedMessage = {
      kind: 'user',
      id: 's36-h1',
      turnId: 1,
      text: '历史带图',
      attachments: [historyImage],
      createdAt: 100,
    };
    // 单根 + 无 seed：expandForFacts=false，路由未命中 → 原生命令透传（本用例要测的形态）。
    injectSession(sm, metaOf('s36', { engine: 'pi', cwd: a }), adapter, [historyMessage]);

    await expect(sm.prompt('s36', '/engine-only hi')).resolves.toEqual({ delivered: true });

    const sent = calls.prompt[0]!;
    expect(sent.startsWith('/engine-only hi'), '命令必须在行首（前置 note 会让引擎不再展开）').toBe(true);
    expect(sent).toContain('【历史图片转写】');
    expect(sent).toContain('S36_HISTORY_DESC');
    expect(sent.indexOf('【历史图片转写】')).toBeGreaterThan(sent.indexOf('/engine-only hi'));
    // 反证：修复前的「note 前置」形态不得出现。
    expect(sent.startsWith('【历史图片转写】')).toBe(false);
  });
});
