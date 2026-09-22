/**
 * 切引擎上下文交接（planEngineSwitch 预检闸门 + forkToEngine 交接口径）回归锚点。
 *
 * 背景：切引擎过去把历史塞进一份**静默的有损种子**（40k 预算 / 只保最近 6 轮
 * 全保真）。现在的策略是「全量交接为缺省（信息无损）；全量装不下目标窗口时
 * 不静默裁剪、也不替用户做有损选择，而是拒绝并让用户自己决策」。
 *
 * 本文件锁四件事：
 *  1. planEngineSwitch 是**纯测量**：四档（ok/tight/over/unknown）+ 零副作用；
 *  2. full + over → 抛错，且此刻没有任何副作用（不建会话、不建 worktree）；
 *  3. recent 档能切成功，分割线/公告如实披露省略轮数；
 *  4. tight 档切得成但有「接近上限」公告；单飞键把 handover 纳入（不同选择不汇合）。
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', window: 0 }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 窗口真源整模块替换：tier 的 four-way 判定全由 state.window 驱动。
vi.mock('./modelContextWindow', () => ({
  resolveModelContextWindow: async () => state.window,
}));

import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { worktreeService } from '../worktree/WorktreeService';
import type { EngineAdapter } from './EngineAdapter';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
/** worktree fork 的探针：本套件所有用例都在「不该 fork」的路径上（拒绝/纯测量），
 *  真被调用即视为失败（顺带把假 worktree 挡在真实 FS 操作之外）。 */
let forkSpy: { mockRestore: () => void } | undefined;
afterEach(() => {
  // 注意：不能用 vi.restoreAllMocks() —— 它会把 vi.mock('./modelContextWindow')
  // 工厂返回的函数实现一并重置，后续用例的窗口解析会全变 undefined（tier 恒
  // unknown），本套件的断言静默失效。
  forkSpy?.mockRestore();
  forkSpy = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-engswitch-'));
  dirs.push(state.dir);
  state.window = 0;
  forkSpy = vi.spyOn(worktreeService, 'forkFrom').mockImplementation(async () => {
    throw new Error('worktreeService.forkFrom 不该被调用（拒绝必须发生在副作用之前）');
  });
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

/** 历史直接写进 messageStore（不落盘、不跑 reconcile）。 */
function seedMessages(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  const store = (sm as unknown as { messageStore: { append: (s: string, m: UnifiedMessage) => void } }).messageStore;
  for (const m of messages) store.append(id, m);
}

const userMsg = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n} 请继续处理这一段`, createdAt: n });
const textMsg = (n: number, text = `回答 ${n} 的内容`): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text, streaming: false, createdAt: n });

/** n 轮历史；第 2 轮带超长正文（用于制造 over / tight）。 */
function history(n: number, longChars = 0): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (let i = 1; i <= n; i++) out.push(userMsg(i), textMsg(i, longChars && i === 2 ? '长'.repeat(longChars) : `回答 ${i} 的内容`));
  return out;
}

const liveSessions = (sm: SessionManager): Map<string, Live> => (sm as unknown as { sessions: Map<string, Live> }).sessions;

/** 新建会话（fork 产物）的消息流：供分割线/公告断言。 */
const seedOf = (sm: SessionManager, id: string): string => {
  const meta = liveSessions(sm).get(id)?.meta;
  return meta?.contextSeed ?? '';
};

const dividerOf = (sm: SessionManager, id: string): string[] =>
  (sm as unknown as { messageStore: { get: (s: string) => UnifiedMessage[] } }).messageStore
    .get(id)
    .filter((m) => m.kind === 'system')
    .map((m) => (m as Extract<UnifiedMessage, { kind: 'system' }>).text);

describe('planEngineSwitch：纯测量 + 四档判定', () => {
  it('全量装得下 → ok；同时给出轮数/tokens/窗口/目标模型', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex', { modelId: 'gpt-x' }));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;

    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan.tier).toBe('ok');
    expect(plan.turns).toBe(3);
    expect(plan.seedChars).toBeGreaterThan(0);
    expect(plan.estTokens).toBe(plan.seedChars); // 上界口径 = 1 token/字符
    expect(plan.window).toBe(10_000_000);
    expect(plan.ratio).toBeCloseTo(plan.estTokens / 10_000_000);
    // 目标模型走与真切同一条链：引擎默认（未显式传 modelId）
    expect(plan.targetModelId).toBe('kimi-k2');
  });

  it('目标模型链与 forkToEngineInner 同源：opts.modelId 优先于引擎默认', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex', { modelId: 'gpt-x' }));
    seedMessages(sm, 's1', history(1));
    state.window = 1_000_000;
    expect((await sm.planEngineSwitch('s1', 'kimi', { modelId: 'kimi-k3' })).targetModelId).toBe('kimi-k3');
    // 同引擎（不换引擎）→ 沿用当前模型
    expect((await sm.planEngineSwitch('s1', 'codex')).targetModelId).toBe('gpt-x');
  });

  it('占比 (0.6, 1] → tight', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;
    const seedChars = (await sm.planEngineSwitch('s1', 'kimi')).seedChars;
    // tier 判的是**可用窗口**（窗口扣掉 SEED_RESERVE_RATIO 的引擎自身开销预留）：
    // 原始占比 0.6 → 可用窗口占比 0.6/0.75 = 0.8 → 落在 tight 带 (0.6, 1]。
    state.window = Math.ceil(seedChars / 0.6);
    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan.tier).toBe('tight');
    expect(plan.ratio).toBeCloseTo(0.6, 2);
    // 仍在可用窗口内（tight = 切得成但要提示压缩），不越界到 over。
    expect(plan.estTokens).toBeLessThanOrEqual(plan.window! * 0.75);
  });

  it('占比 > 1 → over', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(2, 4_000));
    state.window = 1_000;
    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan.tier).toBe('over');
    expect(plan.estTokens).toBeGreaterThan(plan.window!);
  });

  it('窗口解析不到 → unknown（不猜值），且不带 window/ratio', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(2, 4_000));
    state.window = 0;
    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan.tier).toBe('unknown');
    expect(plan.window).toBeUndefined();
    expect(plan.ratio).toBeUndefined();
    expect(plan.seedChars).toBeGreaterThan(0);
  });

  it('空历史 → ok / seedChars 0 / turns 0（无上下文可迁）', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1', 'codex'));
    state.window = 0; // 即便窗口未知，也没有可迁的上下文
    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan).toMatchObject({ tier: 'ok', seedChars: 0, estTokens: 0, turns: 0 });
  });

  it('★ 纯测量：不建会话、不建 worktree、不改 meta', async () => {
    // 探针见 beforeEach（真被调用即抛错）
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    const meta = metaOf('s1', 'codex', { worktree: { branch: 'cs/x', entries: [] } as never, engineSessionId: 'e1' });
    injectSession(sm, meta);
    seedMessages(sm, 's1', history(2, 4_000));
    state.window = 1_000;

    await sm.planEngineSwitch('s1', 'kimi');
    expect(liveSessions(sm).size).toBe(1);
    expect(forkSpy).not.toHaveBeenCalled();
    expect(meta.engine).toBe('codex');
    expect(meta.engineSessionId).toBe('e1');
    expect(meta.contextSeed).toBeUndefined();
  });
});

describe('forkToEngine 闸门：full 装不下即拒绝（副作用为零）', () => {
  it('★ full + over → 抛错（含轮数/tokens/窗口/模型），且未创建任何会话 / 未 fork worktree', async () => {
    // 探针见 beforeEach（真被调用即抛错）
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    const meta = metaOf('s1', 'codex', { worktree: { branch: 'cs/x', entries: [] } as never });
    injectSession(sm, meta);
    seedMessages(sm, 's1', history(2, 4_000));
    state.window = 1_000;

    await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/装不下目标窗口/);
    await expect(sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } })).rejects.toThrow(/历史 2 轮/);
    // 拒绝发生在任何副作用之前：会话数不变、worktree 未 fork、消息流未动。
    expect(liveSessions(sm).size).toBe(1);
    expect(forkSpy).not.toHaveBeenCalled();
    expect(
      (sm as unknown as { messageStore: { get: (s: string) => UnifiedMessage[] } }).messageStore.get('s1').length,
    ).toBe(4);
  });

  it('显式 recent 档可越过闸门：切成功且只带最近 N 轮', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 1_000; // 全量必 over

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'recent', turns: 2 } });
    expect(created.id).not.toBe('s1');
    expect(created.engine).toBe('kimi');
    expect(created.parentId).toBe('s1');
    // 只带最近 2 轮：最早 3 轮整轮省略（留提问摘要行），最近 2 轮正文在场。
    const seed = seedOf(sm, created.id);
    expect(seed).toContain('最早 3 轮已省略');
    expect(seed).toContain('【助手】回答 5 的内容');
    expect(seed).toContain('【助手】回答 4 的内容');
    expect(seed).not.toContain('【助手】回答 3 的内容');
    // 分割线是诚实回执（契约：⇄ 开头 + 省略轮数披露）。
    const divider = dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '));
    expect(divider).toContain('仅带最近 2 轮（省略 3 轮）');
    // 有损披露公告：原会话完整保留、可重切。
    expect(dividerOf(sm, created.id).some((t) => t.includes('更早 3 轮未随行'))).toBe(true);
  });

  it('full 档切成功：分割线报告全量轮数与 ≈tokens', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3, 9_000)); // 超长正文，缺省档会被截断
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    const seed = seedOf(sm, created.id);
    // 全量档：不截断单条正文（超长正文原样入种子）
    expect(seed).toContain('长'.repeat(9_000));
    expect(seed).not.toContain('（截断');
    const divider = dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!;
    expect(divider).toContain('全量交接 3 轮');
    expect(divider).toMatch(/≈\d+ tokens/);
    // 无省略 → 不产生有损披露公告
    expect(dividerOf(sm, created.id).some((t) => t.includes('未随行'))).toBe(false);
  });

  it('tight 档：切得成 + 一条「接近上限，建议压缩」公告（含窗口与占比）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;
    const seedChars = (await sm.planEngineSwitch('s1', 'kimi')).seedChars;
    // 原始占比 0.6 → 可用窗口占比 0.8 → tight（判 tier 用可用窗口，见 planEngineSwitch）。
    state.window = Math.ceil(seedChars / 0.6);
    expect((await sm.planEngineSwitch('s1', 'kimi')).tier).toBe('tight');

    const created = await sm.forkToEngine('s1', 'kimi');
    const notes = dividerOf(sm, created.id);
    expect(notes.some((t) => t.includes('接近目标引擎窗口上限') && t.includes(`≈${state.window} tokens`))).toBe(true);
  });

  it('窗口未知但种子超绝对可投递上限 → 仍按 over 拒绝（full 拒、recent 可行）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    // 单轮 130 万字符正文 → 全量种子超过 SEED_ABSOLUTE_MAX_CHARS（1.2M）。
    seedMessages(sm, 's1', history(2, 1_300_000));
    state.window = 0; // 引擎未上报窗口：antigravity 恒此态、claude 未习得亦同
    const before = liveSessions(sm).size;

    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan.tier).toBe('over'); // 与窗口无关的绝对闸门
    expect(plan.window).toBeUndefined();
    expect(plan.seedChars).toBeGreaterThan(1_200_000);

    await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/无法整体交接|可投递上限/);
    expect(liveSessions(sm).size).toBe(before); // 拒绝仍在任何副作用之前
    expect(forkSpy).not.toHaveBeenCalled?.(); // 未建 worktree（探针即抛错）

    // 用户显式选有损档 → 可切（recent 档带自己的预算，不受该上限影响）。
    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'recent', turns: 1 } });
    expect(created.id).not.toBe('s1');
    expect(seedOf(sm, created.id).length).toBeLessThanOrEqual(40_000);
  });

  it('单飞键把 handover 纳入：同档位并发汇合，不同档位各自成行', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 10_000_000;

    const [a, b] = await Promise.all([
      sm.forkToEngine('s1', 'kimi', { handover: { mode: 'recent', turns: 2 } }),
      sm.forkToEngine('s1', 'kimi', { handover: { mode: 'recent', turns: 2 } }),
    ]);
    expect(a.id).toBe(b.id); // 同一次决策的重复请求 → 汇合
    expect(liveSessions(sm).size).toBe(2); // s1 + 一个新分支

    const [c, d] = await Promise.all([
      sm.forkToEngine('s1', 'omp', { handover: { mode: 'recent', turns: 2 } }),
      sm.forkToEngine('s1', 'omp', { handover: { mode: 'full' } }),
    ]);
    expect(c.id).not.toBe(d.id); // 不同档位是两次不同的用户决策，不互相吞结果
    expect(liveSessions(sm).size).toBe(4);
  });

  it('显式 full 档与缺省档在 over 时同样被拒（不是「传了才拦」）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(2, 4_000));
    state.window = 1_000;
    expect((await sm.planEngineSwitch('s1', 'kimi')).tier).toBe('over');
    await expect(sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } })).rejects.toThrow(/只带最近 N 轮/);
    await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/只带最近 N 轮/);
  });
});

/** 给会话挂上假 adapter：驱动 promptInner 一路走到真正的投递点，用于验证
 *  「种子/回执在首条 prompt 成功投递后清」这个出口。 */
function attachAdapter(sm: SessionManager, id: string, promptImpl: () => Promise<void>): { texts: string[] } {
  const texts: string[] = [];
  liveSessions(sm).get(id)!.adapter = {
    prompt: async (text: string) => {
      texts.push(text);
      await promptImpl();
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
    snapshotInFlightUsage: () => null,
  } as unknown as EngineAdapter;
  return { texts };
}

describe('会话 meta 广播投影：只剥广播，不剥落盘', () => {
  it('★ 广播载荷不含 contextSeed，而 sessions.json 仍含（落盘是种子的持久化真源）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'recent', turns: 2 } });
    // 前提：种子确实在场（否则「广播里没有」是假绿）。
    expect(seedOf(sm, created.id).length).toBeGreaterThan(0);

    const broadcast = sm.listForBroadcast().find((m) => m.id === created.id)!;
    expect('contextSeed' in broadcast).toBe(false); // 剥掉的是键本身，不是置 undefined
    expect(broadcast.title).toBe(created.title); // 其余字段原样保留
    expect(broadcast.parentId).toBe('s1');
    // 投影不改内部台账：list()（真源）拿到的 meta 仍有种子
    expect(sm.list().find((m) => m.id === created.id)!.contextSeed).toBe(created.contextSeed);

    // 落盘口径：sessions.json 仍含 contextSeed —— 剥了它重启后首条 prompt 的
    // 上下文重播就丢了（种子是「投递成功才清」的一次性前缀）。
    await (sm as unknown as { persistMetasNow: () => Promise<void> }).persistMetasNow();
    const onDisk = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    expect(onDisk.find((m) => m.id === created.id)?.contextSeed).toBe(created.contextSeed);
  });

  it('无种子的会话按原引用直出（投影不复制、也不残留 undefined 键）', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1', 'codex'));
    const [only] = sm.listForBroadcast();
    expect(only).toBe(sm.list()[0]); // 同一引用：绝大多数会话零拷贝
    expect(only!.contextSeed).toBeUndefined();
  });
});

describe('切引擎交接的瞬时回执（cron 台账真源）', () => {
  it('★ fork 后回执带实测统计；首条 prompt 成功投递 → 种子与回执一起清', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'recent', turns: 2 } });
    const receipt = sm.handoverReceipt(created.id)!;
    // 实测统计（serializeHistoryWithStats 的真值），不是按 plan 推算：
    expect(receipt.mode).toBe('recent');
    expect(receipt.turns).toBe(2);
    expect(receipt.droppedTurns).toBe(3);
    expect(receipt.truncated).toBe(false);
    expect(receipt.seedChars).toBe(seedOf(sm, created.id).length);
    // 回执是只读快照：改它不影响内部台账
    receipt.turns = 99;
    expect(sm.handoverReceipt(created.id)!.turns).toBe(2);

    const { texts } = attachAdapter(sm, created.id, async () => undefined);
    await sm.prompt(created.id, '接着干');
    // 种子作为前缀进了引擎（首条 prompt 带上下文），随后种子与回执一并清。
    expect(texts[0]).toContain('最早 3 轮已省略');
    expect(texts[0]).toContain('用户消息：接着干');
    expect(seedOf(sm, created.id)).toBe('');
    expect(sm.handoverReceipt(created.id)).toBeUndefined();
  });

  it('轮内硬截断时会话回执 truncated 为真（保底轮次仍超预算：droppedTurns 可为 0）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    // 单轮里 8 条各 1 万字符的助手正文：单条虽被 SEED_FULL_TEXT_CAP(6k) 压缩，
    // 合计仍超 recent 档预算(40k) —— 轮数一轮没少，只能轮内硬截断。
    const longTurn: UnifiedMessage[] = [
      userMsg(1),
      ...Array.from({ length: 8 }, (_, i) => ({
        kind: 'text' as const,
        id: `a1-${i}`,
        turnId: 1,
        text: '长'.repeat(10_000),
        streaming: false,
        createdAt: 1,
      })),
    ];
    seedMessages(sm, 's1', longTurn);
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'recent', turns: 2 } });
    const receipt = sm.handoverReceipt(created.id)!;
    expect(receipt.truncated).toBe(true);
    expect(receipt.droppedTurns).toBe(0); // 轮数没少 —— 只报轮数会看起来「一字未少」
    expect(receipt.turns).toBe(1); // 实带轮数照旧
    expect(receipt.seedChars).toBeLessThan(50_000);
    // 会话流的分割线同口径披露（台账与分割线不能说两套话）。
    expect(dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))).toContain('尾部另有截断');
  });

  it('投递失败（adapter 抛错）→ 种子与回执都留着，等重试时统计仍有效', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    attachAdapter(sm, created.id, async () => {
      throw new Error('rpc closed');
    });
    await expect(sm.prompt(created.id, '接着干')).rejects.toThrow(/rpc closed/);
    expect(sm.handoverReceipt(created.id)!.turns).toBe(3);
    expect(seedOf(sm, created.id).length).toBeGreaterThan(0);
  });

  it('会话删除 / disposeAll 两个出口都清回执（不落盘、不随进程泄漏）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;
    const a = await sm.forkToEngine('s1', 'kimi');
    const b = await sm.forkToEngine('s1', 'omp');
    expect(sm.handoverReceipt(a.id)).toBeDefined();
    expect(sm.handoverReceipt(b.id)).toBeDefined();

    await sm.delete(a.id);
    expect(sm.handoverReceipt(a.id)).toBeUndefined(); // 删除出口
    expect(sm.handoverReceipt(b.id)).toBeDefined(); // 不误伤别的会话

    await sm.disposeAll();
    expect(sm.handoverReceipt(b.id)).toBeUndefined(); // 进程出口
  });
});

/**
 * 原生 transcript 交接（claude 目标 + 全量档）—— codec 的**接线**回归。
 *
 * codec 自身的映射/夹取在 `codec/claudeCodec.test.ts` 里定点验证；这里只锁
 * 「接线是否正确」：预置 engineSessionId、不注入 contextSeed、文件落到
 * `~/.claude/projects/<slug>/<sid>.jsonl`、失败回落文本种子且留痕。
 *
 * 安全：homedir 被重定向到临时目录（Windows 上 `os.homedir()` 读 USERPROFILE），
 * 且**重定向失败即当场抛错**（绝不在用户真实 `~/.claude` 上做写盘测试）。
 */
describe('原生 transcript 交接（claude 目标 + 全量档）', () => {
  let fakeHome = '';
  let prevProfile: string | undefined;
  let prevHome: string | undefined;
  let auditSpy: { mockRestore: () => void } | undefined;

  beforeEach(async () => {
    fakeHome = mkdtempSync(join(tmpdir(), 'sm-native-home-'));
    dirs.push(fakeHome);
    prevProfile = process.env.USERPROFILE;
    prevHome = process.env.HOME;
    process.env.USERPROFILE = fakeHome;
    process.env.HOME = fakeHome;
    const { homedir } = await import('node:os');
    if (homedir() !== fakeHome) {
      throw new Error(`homedir 未被重定向到临时目录（拿到 ${homedir()}）—— 拒绝在真实 home 上跑写盘测试`);
    }
    const { compatAudit } = await import('./compatAudit');
    auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
  });
  afterEach(() => {
    auditSpy?.mockRestore();
    auditSpy = undefined;
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });

  /** 一条含 tool_call 的历史（turn 1 带 1 次工具调用，turn 2 收尾）。 */
  const LONG_TOOL_OUT = `HEAD${'x'.repeat(25_000)}TAIL`;
  const nativeHistory = (): UnifiedMessage[] => [
    userMsg(1),
    textMsg(1, '先读一下文件'),
    {
      kind: 'tool_call',
      id: 't1',
      turnId: 1,
      toolCallId: 'toolu_x',
      title: 'D:/repo/a.ts',
      toolKind: 'read',
      status: 'completed',
      locations: ['D:/repo/a.ts'],
      content: { text: LONG_TOOL_OUT },
      createdAt: 1,
    },
    textMsg(2, '文件里是 hello'),
    userMsg(2),
    textMsg(3, '好的'),
  ];

  const transcriptPath = (engineSessionId: string): string =>
    join(fakeHome, '.claude', 'projects', 'D--repo', `${engineSessionId}.jsonl`);

  it('★ claude 目标 + 全量档：预置 engineSessionId、不注入 contextSeed、文件真落到 projects 目录', async () => {
    const { existsSync } = await import('node:fs');
    const sm = makeSM({ claude: { modelId: 'sonnet' } });
    injectSession(sm, metaOf('s1', 'codex')); // cwd = D:/repo → slug D--repo
    seedMessages(sm, 's1', nativeHistory());
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'claude');
    // 引擎侧 id 是我们预生成的（= 文件名 = `--resume` 目标），不是引擎回填的
    expect(created.engineSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    // 原生档**不注入种子**（否则历史进两遍：transcript 一遍 + 种子一遍）
    expect(created.contextSeed).toBeUndefined();
    expect('contextSeed' in created).toBe(false);

    const file = transcriptPath(created.engineSessionId!);
    expect(existsSync(file)).toBe(true);
    const lines = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    // 首行 parentUuid 为 null 且逐行串联（CLI 的续写从末行 uuid 接上）
    expect(lines[0]!.parentUuid).toBeNull();
    for (let i = 1; i < lines.length; i++) expect(lines[i]!.parentUuid).toBe(lines[i - 1]!.uuid);
    expect(lines[0]!.sessionId).toBe(created.engineSessionId);
    expect(lines[0]!.cwd).toBe('D:/repo');
    // ★ 真 tool_use/tool_result 配对落地，且工具输出**全文**（25k 字符不截断）
    const use = lines.find((l) => l.message?.content?.[0]?.type === 'tool_use')!;
    const result = lines.find((l) => l.message?.content?.[0]?.type === 'tool_result')!;
    expect(use.message.content[0]).toMatchObject({ type: 'tool_use', id: 'toolu_x', name: 'Read', input: { file_path: 'D:/repo/a.ts' } });
    expect(result.message.content[0]).toEqual({ type: 'tool_result', tool_use_id: 'toolu_x', content: LONG_TOOL_OUT });

    // 分割线如实披露原生档（与文本档「全量交接 N 轮 ≈T tokens」可区分）
    const divider = dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!;
    expect(divider).toContain('原生交接 2 轮（1 次工具调用、0 张图片）');
    // 回执：轮数取编码统计；原生档无省略/截断概念
    expect(sm.handoverReceipt(created.id)).toMatchObject({ mode: 'full', turns: 2, droppedTurns: 0, truncated: false });
    expect(sm.handoverReceipt(created.id)!.seedChars).toBeGreaterThan(25_000); // = 落盘字节
    // 原生档不产生「有损披露」公告（没有省略这回事）
    expect(dividerOf(sm, created.id).some((t) => t.includes('未随行'))).toBe(false);
  });

  it('★ 原生档首条 prompt 投递成功 → 回执被清（清理不挂在 seedAttached 上）', async () => {
    // 回归：回执清理原先只挂在「种子已附加」的分支里，而原生档**不注入 contextSeed**
    // （seedAttached 恒 false）→ 回执会永久滞留实例，cron 台账一直读到过期统计。
    const sm = makeSM({ claude: { modelId: 'sonnet' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', nativeHistory());
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'claude');
    expect(sm.handoverReceipt(created.id)).toMatchObject({ mode: 'full', turns: 2, native: true });

    const { texts } = attachAdapter(sm, created.id, async () => undefined);
    await sm.prompt(created.id, '接着干');
    // 原生档不带种子前缀：首条 prompt 就是用户原文（历史走 transcript 文件，不进文本）
    expect(texts[0]).toContain('接着干');
    expect(texts[0]).not.toContain('最早');
    expect(sm.handoverReceipt(created.id)).toBeUndefined();
  });

  it('非 claude 目标仍走文本种子（原生 codec 只管 claude 的原生格式）', async () => {
    const { existsSync } = await import('node:fs');
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.engineSessionId).toBeUndefined();
    expect(created.contextSeed).toContain('【助手】回答 3 的内容');
    expect(dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('全量交接 3 轮');
    // 一个字节都没往 claude 目录写
    expect(existsSync(join(fakeHome, '.claude'))).toBe(false);
  });

  it('claude 目标但 recent 档：仍走文本种子（有损档没有「保真结构」的诉求）', async () => {
    const { existsSync } = await import('node:fs');
    const sm = makeSM({ claude: { modelId: 'sonnet' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'claude', { handover: { mode: 'recent', turns: 2 } });
    expect(created.engineSessionId).toBeUndefined();
    expect(created.contextSeed).toContain('最早 3 轮已省略');
    expect(dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('仅带最近 2 轮');
    expect(existsSync(join(fakeHome, '.claude'))).toBe(false);
  });

  it('视觉桥名单命中的 claude 目标：不用原生档（声明「看不了图」时不能内联真图片块）', async () => {
    const { existsSync } = await import('node:fs');
    const sm = makeSM({ claude: { modelId: 'sonnet' } });
    // 把 settings.vision 换成「claude 的 sonnet **实际下发的模型**需要视觉转写」。
    // 名单匹配的是**实际模型 id**（claude 的 modelId 是别名，须先过
    // resolveClaudeActualModelId —— 与真实转写链路传的是同一个值），故这里也按
    // 同一条链算出名单项，而不是写死 'sonnet'。
    const { resolveClaudeActualModelId } = await import('./claude/resolveClaude');
    const actualModel = resolveClaudeActualModelId('sonnet');
    expect(actualModel).toBeTruthy();
    const priv = sm as unknown as { settings: { get: () => Record<string, unknown> } };
    const base = priv.settings.get();
    priv.settings = {
      get: () => ({ ...base, vision: { enabled: true, targets: [{ engine: 'claude', models: [actualModel] }] } }),
    } as never;
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'claude');
    expect(created.engineSessionId).toBeUndefined();
    expect(created.contextSeed).toBeTruthy();
    expect(dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('全量交接 3 轮');
    expect(existsSync(join(fakeHome, '.claude'))).toBe(false);
  });

  it('★ 写盘失败 → 回落文本种子，且 compatAudit + log 留痕（回落路径可达，不静默降级）', async () => {
    const sm = makeSM({ claude: { modelId: 'sonnet' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;
    // 让 writeClaudeTranscript 必失败：把 ~/.claude 占成一个普通文件 → mkdir 抛错
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(fakeHome, '.claude'), 'blocked');

    const created = await sm.forkToEngine('s1', 'claude');
    expect(created.engineSessionId).toBeUndefined(); // 没预置 = 没走成原生档
    expect(created.contextSeed).toContain('【助手】回答 3 的内容'); // 回落：文本种子照旧注入
    const divider = dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!;
    expect(divider).toContain('全量交接 3 轮'); // 文案如实回落到文本档口径
    expect(auditSpy).toHaveBeenCalledWith('claude', 'parse-error', expect.stringContaining('native handover failed'));
  });
});
