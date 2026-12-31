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
 *  4. tight 档切得成、**不再有**「接近上限」公告（2026-10-01 用户裁定：无损交接不提示）；
 *     单飞键把 handover 纳入（不同选择不汇合）。
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', window: 0, maxWindow: undefined as number | undefined }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 窗口真源整模块替换：tier 的 four-way 判定全由 state.window 驱动。
// 其余导出（catalogEntryBySlug 等）保留真实实现 —— targetModelIssue 的目录匹配
// 与窗口解析共用同一口径，mock 掉会让「模型是否存在」的判定失真。
vi.mock('./modelContextWindow', async (importOriginal) => {
  const actual = await importOriginal<typeof ModelContextWindowModule>();
  return {
    ...actual,
    resolveModelContextWindow: async () => state.window,
    resolveMaxEngineContextWindow: async () => state.maxWindow,
  };
});

import type * as ModelContextWindowModule from './modelContextWindow';
import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { fullHandoverBlocked } from '@shared/engineSwitch';
import { SEED_ABSOLUTE_MAX_CHARS, handoverSeedBudget } from './historySeed';
import { contextSeedFilePath } from './session/contextSeedStore';
import { piSessionsDir } from './pi/resolvePi';
import { isContextOverflow } from '@shared/contextWindowNotice';
import { claudeProjectSlug } from './codec/claudeCodec';
import { dshNativeCodec } from './codec/dshCodec';
import { ompSessionFileName, ompSessionSlug, uuidv7At } from './codec/ompCodec';
import { worktreeService } from '../worktree/WorktreeService';
import { SessionManager } from './SessionManager';
import type { LiveSession } from './session/sessionTypes';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
/** worktree fork 的探针：本套件所有用例都在「不该 fork」的路径上（拒绝/纯测量），
 *  真被调用即视为失败（顺带把假 worktree 挡在真实 FS 操作之外）。 */
let forkSpy: { mockRestore: () => void } | undefined;
/** 本套件建过的全部管理器 —— 见 afterEach 的「必须停掉遗留异步写」。 */
const managers: SessionManager[] = [];

/** 停掉一个管理器里会**异步落到 userData** 的尾巴，并等它写完。
 *
 *  为什么必须有：`persistMetas()` 是 200ms 防抖（`sessions.json`），用例结束到
 *  防抖窗口到期之间没人管它 —— 定时器会在**后续用例**里触发，把上一个管理器的
 *  会话表写进**当前用例**的 `state.dir`（各用例共用一个可变的模块级 `state.dir`，
 *  这正是本套件 `vi.mock('electron')` 的切目录手法）。实测后果：
 *  ① 广播投影用例读到的是前序用例的会话列表 → `find(id)` 落空 → 断言拿到 undefined；
 *  ② 定时器在 afterEach 的 rmSync 之后触发 → rename 报 ENOENT 噪音。
 *  两者都是「用例之间经真实 FS 串味」，与被测逻辑无关。 */
async function quiesce(sm: SessionManager): Promise<void> {
  const seam = sessionManagerSeam(sm);
  seam.clearPersistTimers();
  // 已过防抖窗口、写链在途的也要排空：否则写盘落在 rmSync 之后（ENOENT 噪音）。
  await seam.metaWriteChain.catch(() => undefined);
  await seam.persistUsageCacheChain.catch(() => undefined);
}

afterEach(async () => {
  // 注意：不能用 vi.restoreAllMocks() —— 它会把 vi.mock('./modelContextWindow')
  // 工厂返回的函数实现一并重置，后续用例的窗口解析会全变 undefined（tier 恒
  // unknown），本套件的断言静默失效。
  forkSpy?.mockRestore();
  forkSpy = undefined;
  // 先停掉遗留异步写，再删目录（顺序不能反：反了就是 rename ENOENT）。
  await Promise.all(managers.splice(0).map(quiesce));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-engswitch-'));
  dirs.push(state.dir);
  state.window = 0;
  state.maxWindow = undefined;
  forkSpy = vi.spyOn(worktreeService, 'forkFrom').mockImplementation(async () => {
    throw new Error('worktreeService.forkFrom 不该被调用（拒绝必须发生在副作用之前）');
  });
});

function makeSM(
  engineDefaults: Record<string, { modelId?: string; effort?: string }> = {},
): SessionManager {
  const sm = createTestSessionManager(state.dir, { engineDefaults }).sm;
  managers.push(sm); // afterEach 负责停掉它的防抖写（见 quiesce）
  return sm;
}

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return makeTestSessionMeta(id, engine, {
    cwd: 'D:/repo',
    chatMode: 'work',
    modelId: 'base-model',
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  });
}

function injectSession(sm: SessionManager, meta: SessionMeta): LiveSession {
  const live = createTestLiveSession(meta, { adapterLastUsedAt: 0 });
  sessionManagerSeam(sm).sessions.set(meta.id, live);
  return live;
}

/** 历史直接写进 messageStore（不落盘、不跑 reconcile）。 */
function seedMessages(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  const store = sessionManagerSeam(sm).messageStore;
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

const liveSessions = (sm: SessionManager): Map<string, LiveSession> => sessionManagerSeam(sm).sessions;

/** 新建会话（fork 产物）的消息流：供分割线/公告断言。 */
const seedOf = (sm: SessionManager, id: string): string => {
  const meta = liveSessions(sm).get(id)?.meta;
  return meta?.contextSeed ?? '';
};

const dividerOf = (sm: SessionManager, id: string): string[] =>
  sessionManagerSeam(sm)
    .messageStore.get(id)
    .filter((m): m is Extract<UnifiedMessage, { kind: 'system' }> => m.kind === 'system')
    .map((m) => m.text);

/** 分割线消息的**明细正文**（`detail` 字段）。
 *
 *  2026-09-28 契约迁移：分割线的 `text` 收敛为**精炼单行标题**（模式短标），
 *  统计明细（轮数 / 工具输出取舍 / tokens / 截断）迁到 `detail` 字段，由双端
 *  渲染成 ⓘ 弹层（窄屏不再被长统计文本撑破）。故断言「明细里有 N 轮」必须读
 *  `detail`，读 `text` 只能看到模式短标 —— 见 `@shared/engineSwitch` 头注释。 */
const detailOf = (sm: SessionManager, id: string): string[] =>
  sessionManagerSeam(sm)
    .messageStore.get(id)
    .filter((m): m is Extract<UnifiedMessage, { kind: 'system' }> => m.kind === 'system')
    .map((m) => m.detail ?? '');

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
    expect(plan.estTokens).toBeGreaterThan(0);
    expect(plan.estTokens).toBeLessThanOrEqual(plan.seedChars); // 按内容密度校准的 token 估算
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
    const estTokens = (await sm.planEngineSwitch('s1', 'kimi')).estTokens;
    // tier 判的是**可用窗口**（窗口扣掉 SEED_RESERVE_RATIO 的引擎自身开销预留）：
    // 原始占比 0.6 → 可用窗口占比 0.6/0.75 = 0.8 → 落在 tight 带 (0.6, 1]。
    state.window = Math.ceil(estTokens / 0.6);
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
    const meta = metaOf('s1', 'codex', { worktree: { branch: 'cs/x', entries: [] }, engineSessionId: 'e1' });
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
    const meta = metaOf('s1', 'codex', { worktree: { branch: 'cs/x', entries: [] } });
    injectSession(sm, meta);
    seedMessages(sm, 's1', history(2, 4_000));
    state.window = 1_000;

    await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/装不下目标窗口/);
    await expect(sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } })).rejects.toThrow(/历史 2 轮/);
    // 拒绝发生在任何副作用之前：会话数不变、worktree 未 fork、消息流未动。
    expect(liveSessions(sm).size).toBe(1);
    expect(forkSpy).not.toHaveBeenCalled();
    expect(sessionManagerSeam(sm).messageStore.get('s1').length).toBe(4);
  });

  it('★ keep-prose 档可越过闸门：切成功且正文一条不丢（唯一有损档）', async () => {
    // 2026-09-27 用户口径：`{mode:'recent'}`（只带最近 N 轮）已删除 —— 它整轮丢弃正文，
    // 与「最大可能保留信息」冲突。装不下时的唯一出路是 keep-prose：正文与每条工具调用
    // 的标题行全留、子代理结论全留，只把**工具输出的原文**从新往旧裁到预算内。
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 1_000; // 全量必 over（`handoverSeedBudget(1000)` 落 40k 地板）

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    expect(created.id).not.toBe('s1');
    expect(created.engine).toBe('kimi');
    expect(created.parentId).toBe('s1');
    // **正文一条不丢**（这正是与已删 recent 档的分界：那里最早 3 轮会被整轮省略）。
    const seed = seedOf(sm, created.id);
    expect(seed).not.toContain('已省略');
    for (const n of [1, 2, 3, 4, 5]) expect(seed).toContain(`【助手】回答 ${n} 的内容`);
    // 分割线是诚实回执（契约：⇄ 开头 + 按该档自己的口径披露取舍）。
    // 迁移后 text = 精炼标题（模式短标），明细在 detail（双端 ⓘ 弹层）。
    const divider = dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '));
    expect(divider).toContain('正文全留');
    expect(divider).not.toContain('仅带最近'); // 该档已不存在
    const detail = detailOf(sm, created.id).find((d) => d.includes('正文全留'));
    expect(detail).toContain('全部 5 轮的提问与回答都在场');
  });

  it('切引擎分支继承标题：源仍是默认哨兵时沿祖先链取最近的非默认标题', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('root', 'codex', { title: '浅色模式侧栏配色' }));
    injectSession(sm, metaOf('s1', 'codex', { title: '新会话', parentId: 'root' }));
    seedMessages(sm, 's1', history(2));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.title).toBe('浅色模式侧栏配色');
    expect(created.parentId).toBe('s1');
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
    expect(divider).toContain('全量交接');
    const detail = detailOf(sm, created.id).find((d) => d.includes('全量交接'))!;
    expect(detail).toContain('完整交接 3 轮');
    // detail 里按内容密度披露估算 tokens 与字符数（均走千分位格式）。
    expect(detail).toMatch(/估算约 [\d,]+ tokens，[\d,]+ 字符/);
    // 无省略 → 不产生有损披露公告
    expect(dividerOf(sm, created.id).some((t) => t.includes('未随行'))).toBe(false);
  });

  it('★ tight 档（全量装得下 = 无损）：切得成，但不再发「接近上限 / 建议压缩」公告', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;
    const estTokens = (await sm.planEngineSwitch('s1', 'kimi')).estTokens;
    // 原始占比 0.6 → 可用窗口占比 0.6/0.75 = 0.8 → tight（判 tier 用可用窗口，见 planEngineSwitch）。
    // 注意窗口单位是 **token**：拿 seedChars 折算会把单位混掉（CJK 一字符≠一 token）。
    state.window = Math.ceil(estTokens / 0.6);
    expect((await sm.planEngineSwitch('s1', 'kimi')).tier).toBe('tight');

    const created = await sm.forkToEngine('s1', 'kimi');
    const notes = dividerOf(sm, created.id);
    // 分割线照旧（交接确实发生、轮数照报）
    expect(notes.some((t) => t.startsWith('⇄ '))).toBe(true);
    // 但**没有**告警（2026-10-01 用户裁定）：tight 的语义就是「全量装得下」= 无损交接，
    // 没有需要用户补救的损失；且该公告报的是**原始窗口**占比，而判 tier 用的是扣除引擎
    // 开销预留后的可用窗口（同一件事读起来比实际宽松一大截），是误导而非提示。
    expect(notes.some((t) => t.includes('接近目标引擎窗口上限'))).toBe(false);
    expect(notes.some((t) => t.includes('建议在目标引擎里压缩'))).toBe(false);
  });

  it('窗口未知但种子超绝对可投递上限 → 仍按 over 拒绝（full 拒、recent 可行）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    // 单轮 130 万字符正文 → 全量种子超过 SEED_ABSOLUTE_MAX_CHARS（1.2M）。
    seedMessages(sm, 's1', history(2, 1_300_000));
    state.window = 0; // 引擎未上报窗口：claude 未习得时即此态
    const before = liveSessions(sm).size;

    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan.tier).toBe('over'); // 与窗口无关的绝对闸门
    expect(plan.window).toBeUndefined();
    expect(plan.seedChars).toBeGreaterThan(1_200_000);
    // 窗口未知不再抽走 keep-prose：预算回落到 40k 声明地板，并如实带出该值。
    expect(plan.keepProseFit).toBeDefined();
    expect(plan.keepProseFit!.budgetChars).toBe(40_000);
    expect(plan.keepProseFit!.seedChars).toBeLessThanOrEqual(40_000);

    await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/无法整体交接|可投递上限/);
    expect(liveSessions(sm).size).toBe(before); // 拒绝仍在任何副作用之前
    expect(forkSpy).not.toHaveBeenCalled?.(); // 未建 worktree（探针即抛错）

    // 用户显式选有损档（keep-prose）→ 可切：不受「绝对可投递上限」那条全量档闸门影响。
    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    expect(created.id).not.toBe('s1');
    expect(seedOf(sm, created.id).length).toBeLessThanOrEqual(40_000);
  });

  it('原生交接可用时，超过文本绝对上限的全量档按 ok 放行（不产生文本种子）', async () => {
    const sm = makeSM({ codex: { modelId: 'gpt-native' } });
    injectSession(sm, metaOf('s1', 'kimi', { modelId: 'kimi-k2' }));
    seedMessages(sm, 's1', history(2, 1_300_000));
    state.window = 0;

    const plan = await sm.planEngineSwitch('s1', 'codex');
    expect(plan.nativeCapable).toBe(true);
    // 原生档不经过文本种子，1.2M 的文本上限不适用；tier 反映实际通道。
    expect(plan.tier).toBe('ok');
    // 不需要、也不应该再算文本档的出路。
    expect(plan.keepProseFit).toBeUndefined();
  });

  it('目录未声明窗口时回退同 engine+model 的已学窗口（取最近更新的一条）', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1', 'kimi', { modelId: 'kimi-k2' }));
    seedMessages(sm, 's1', history(2));
    injectSession(
      sm,
      metaOf('dsh-old', 'dsh', { modelId: 'deepseek-official/deepseek-flash', contextWindow: 500_000, updatedAt: 1 }),
    );
    injectSession(
      sm,
      metaOf('dsh-new', 'dsh', { modelId: 'deepseek-official/deepseek-flash', contextWindow: 1_000_000, updatedAt: 9 }),
    );
    state.window = 0; // 目录解析不到（dsh 目录本来就不带 contextWindow）

    const plan = await sm.planEngineSwitch('s1', 'dsh', { modelId: 'deepseek-official/deepseek-flash' });
    expect(plan.window).toBe(1_000_000);
    expect(plan.targetModelId).toBe('deepseek-official/deepseek-flash');
  });

  it('目录已就绪但明确没有目标模型 → targetModelIssue=not-in-catalog', async () => {
    const { sm, opencodeHost } = createTestSessionManager(state.dir);
    managers.push(sm); // 与 makeSM 同口径：afterEach 停掉防抖写
    // 测试缝：假 host 注入「目录已就绪」的目录快照（生产由构造器注入真实 host）。
    opencodeHost.setCatalog({
      models: [
        { slug: 'opencode/exists', providerID: 'opencode', providerName: 'Opencode', modelID: 'exists', contextWindow: 200_000 },
      ],
      defaults: {},
      settled: true,
    });
    injectSession(sm, metaOf('s1', 'kimi', { modelId: 'kimi-k2' }));
    seedMessages(sm, 's1', history(2));
    state.window = 0;

    const plan = await sm.planEngineSwitch('s1', 'opencode', { modelId: 'opencode/missing' });
    expect(plan.targetModelIssue).toBe('not-in-catalog');
  });

  it('单飞键把 handover 纳入：同档位并发汇合，不同档位各自成行', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 10_000_000;

    const [a, b] = await Promise.all([
      sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } }),
      sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } }),
    ]);
    expect(a.id).toBe(b.id); // 同一次决策的重复请求 → 汇合
    expect(liveSessions(sm).size).toBe(2); // s1 + 一个新分支

    const [c, d] = await Promise.all([
      sm.forkToEngine('s1', 'omp', { handover: { mode: 'keep-prose' } }),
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
    // 2026-09-27：「只带最近 N 轮」已删 → 被拒时指向的出路是「正文全留」（唯一有损档）。
    await expect(sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } })).rejects.toThrow(/改选「正文全留/);
    await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/改选「正文全留/);
  });
});

/** 给会话挂上假 adapter：驱动 promptInner 一路走到真正的投递点，用于验证
 *  「种子/回执在首条 prompt 成功投递后清」这个出口。 */
function attachAdapter(sm: SessionManager, id: string, promptImpl: () => Promise<void>): { texts: string[] } {
  const texts: string[] = [];
  liveSessions(sm).get(id)!.adapter = makeFakeEngineAdapter({
    prompt: async (text: string) => {
      texts.push(text);
      await promptImpl();
    },
    snapshotInFlightUsage: () => null,
  });
  return { texts };
}

describe('会话 meta 广播投影：只剥广播，不剥落盘', () => {
  it('★ 广播载荷不含 contextSeed，而 sessions.json 仍含（落盘是种子的持久化真源）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    // 前提：种子确实在场（否则「广播里没有」是假绿）。
    expect(seedOf(sm, created.id).length).toBeGreaterThan(0);

    const broadcast = sm.listForBroadcast().find((m) => m.id === created.id)!;
    expect('contextSeed' in broadcast).toBe(false); // 剥掉的是键本身，不是置 undefined
    expect(broadcast.title).toBe(created.title); // 其余字段原样保留
    expect(broadcast.parentId).toBe('s1');
    // 投影不改内部台账：list()（真源）拿到的 meta 仍有种子
    expect(sm.list().find((m) => m.id === created.id)!.contextSeed).toBe(created.contextSeed);

    // 落盘口径：大体积 contextSeed 外置至 context-seeds/<id>.txt，sessions.json 不再
    // 携带冗余大种子正文，同时重启后的新 SessionManager 可完整恢复 contextSeed。
    await sessionManagerSeam(sm).persistMetasNow();
    const onDisk = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    expect('contextSeed' in onDisk.find((m) => m.id === created.id)!).toBe(false);
    const seedFile = contextSeedFilePath(state.dir, created.id)!;
    expect(existsSync(seedFile)).toBe(true);
    expect(readFileSync(seedFile, 'utf8')).toBe(created.contextSeed);

    const smReloaded = makeSM({ kimi: { modelId: 'kimi-k2' } });
    await smReloaded.whenContextSeedsReady();
    expect(smReloaded.list().find((m) => m.id === created.id)?.contextSeed).toBe(created.contextSeed);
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

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    const receipt = sm.handoverReceipt(created.id)!;
    // 实测统计（serializeHistoryWithStats 的真值），不是按 plan 推算：
    expect(receipt.mode).toBe('keep-prose');
    // 窗口 10M ≫ 正文：该档正文一轮不丢（这正是它与已下线的「只带最近 N 轮」的分野 ——
    // 后者会把 5 轮砍到 2 轮，前者只在**装不下**时裁早期工具输出的原文）。
    expect(receipt.turns).toBe(5);
    expect(receipt.droppedTurns).toBe(0);
    expect(receipt.truncated).toBe(false);
    // 该档的真实取舍面（2026-09-27 补的回执字段）：夹具无工具调用 → 留 0 丢 0，
    // 但字段本身必须在场 —— cron 无人值守场景下它是「裁了几条」的唯一披露面。
    expect(receipt.keptToolOutputs).toBe(0);
    expect(receipt.droppedToolOutputs).toBe(0);
    expect(receipt.keptSubagentOutputs).toBe(0);
    expect(receipt.seedChars).toBe(seedOf(sm, created.id).length);
    // 回执是只读快照：改它不影响内部台账
    receipt.turns = 99;
    expect(sm.handoverReceipt(created.id)!.turns).toBe(5);

    const { texts } = attachAdapter(sm, created.id, async () => undefined);
    await sm.prompt(created.id, '接着干');
    // 种子作为前缀进了引擎（首条 prompt 带上下文），随后种子与回执一并清。
    // 正文全留 = **最早一轮也在场**（不是「只带最近 N 轮」那种砍头）。
    expect(texts[0]).toContain('【用户】提问 1 请继续处理这一段');
    expect(texts[0]).toContain('用户消息：接着干');
    expect(seedOf(sm, created.id)).toBe('');
    expect(sm.handoverReceipt(created.id)).toBeUndefined();
  });

  it('★ keep-prose 档下正文自身超预算 → 尾部硬截断如实披露（droppedTurns 可为 0）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    // 单轮里 8 条各 1 万字符的助手正文：keep-prose 不压单条（正文全留），合计 8 万字
    // 远超 40k 预算 —— 而**只有一轮**，省略阶梯无处可丢，只能轮内尾部硬截断。
    // （旧实现此处靠 `SEED_FULL_TEXT_CAP` 把单条压到 6k；keep-prose 刻意不压正文。）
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
    state.window = 1_000; // 预算落 40k 地板（< 8 万字正文）

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    const receipt = sm.handoverReceipt(created.id)!;
    expect(receipt.truncated).toBe(true);
    expect(receipt.droppedTurns).toBe(0); // 轮数没少 —— 只报轮数会看起来「一字未少」
    expect(receipt.turns).toBe(1); // 实带轮数照旧
    expect(receipt.seedChars).toBeLessThan(50_000);
    // 会话流的分割线同口径披露（台账与分割线不能说两套话）。
    expect(dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))).toContain('正文全留');
    expect(detailOf(sm, created.id).find((d) => d.includes('正文全留'))).toContain('尾部还有硬截断');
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
    expect(divider).toContain('原生交接');
    expect(detailOf(sm, created.id).find((d) => d.includes('原生会话'))!).toContain(
      '成功交接 2 轮（1 次工具调用、0 张图片）',
    );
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
    expect(dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('全量交接');
    expect(detailOf(sm, created.id).find((d) => d.includes('全量交接'))!).toContain('完整交接 3 轮');
    // 一个字节都没往 claude 目录写
    expect(existsSync(join(fakeHome, '.claude'))).toBe(false);
  });

  it('claude 目标但 keep-prose 档：仍走文本种子（有损档没有「保真结构」的诉求）', async () => {
    const { existsSync } = await import('node:fs');
    const sm = makeSM({ claude: { modelId: 'sonnet' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(5));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'claude', { handover: { mode: 'keep-prose' } });
    expect(created.engineSessionId).toBeUndefined();
    // 正文全留：窗口 10M 下一轮都不丢，最早已在（没有整轮省略行）
    expect(created.contextSeed).toContain('【用户】提问 1 请继续处理这一段');
    expect(created.contextSeed).toContain('【助手】回答 5 的内容');
    expect(created.contextSeed).not.toContain('最早');
    expect(dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('正文全留');
    expect(detailOf(sm, created.id).find((d) => d.includes('正文全留'))!).toContain('全部 5 轮的提问与回答都在场');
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
    expect(divider).toContain('全量交接'); // 文案如实回落到文本档口径
    expect(detailOf(sm, created.id).find((d) => d.includes('全量交接'))!).toContain('完整交接 3 轮');
    expect(auditSpy).toHaveBeenCalledWith('claude', 'parse-error', expect.stringContaining('native handover failed'));
  });
});

/**
 * 原生交接（codex 目标）—— 通用 `nativeHandover` 的**接线**回归（第二个引擎接入
 * 后必须与 claude 走同一条流程）。
 *
 * codec 自身的映射 / 夹取 / id 仲裁在 `codec/codexCodec.test.ts` 里定点验证；这里
 * 只锁「接线是否正确」：预置引擎侧 id、不注入 contextSeed、产物落到 CODEX_HOME 的
 * sessions 分区、失败回落文本种子且留痕。
 *
 * 安全：`CODEX_HOME` 被指向临时目录，且**重定向失败即当场抛错**
 *（绝不在用户真实 `~/.codex` 上做写盘测试）。
 */
describe('原生交接（codex 目标 + 全量档）', () => {
  let fakeCodexHome = '';
  let prevCodexHome: string | undefined;
  let auditSpy: { mockRestore: () => void } | undefined;

  beforeEach(async () => {
    fakeCodexHome = mkdtempSync(join(tmpdir(), 'sm-codex-home-'));
    dirs.push(fakeCodexHome);
    prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = fakeCodexHome;
    const { codexHomeDir } = await import('./codex/codexHome');
    if (codexHomeDir() !== fakeCodexHome) {
      throw new Error(`CODEX_HOME 未被指向临时目录（拿到 ${codexHomeDir()}）—— 拒绝在真实 home 上跑写盘测试`);
    }
    const { compatAudit } = await import('./compatAudit');
    auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
  });
  afterEach(() => {
    auditSpy?.mockRestore();
    auditSpy = undefined;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  /** 落进假 CODEX_HOME 的所有 rollout 文件（相对路径）。 */
  function rolloutFiles(root: string): string[] {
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
        else if (n.startsWith('rollout-')) out.push(p);
      }
    };
    walk(join(root, 'sessions'));
    return out;
  }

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

  it('★ codex 目标 + 全量档：预置引擎侧 id、不注入 contextSeed、产物落到 sessions 分区', async () => {
    const sm = makeSM({ codex: { modelId: 'gpt-5' } });
    injectSession(sm, metaOf('s1', 'claude')); // cwd = D:/repo
    seedMessages(sm, 's1', nativeHistory());
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'codex');
    // 引擎侧 id 由 codec 仲裁（codex 实测是 UUIDv7 形状），不是引擎回填的
    expect(created.engineSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // 原生档**不注入种子**（否则历史进两遍：rollout 一遍 + 种子一遍）
    expect(created.contextSeed).toBeUndefined();
    expect('contextSeed' in created).toBe(false);

    const files = rolloutFiles(fakeCodexHome);
    expect(files).toHaveLength(1);
    // 文件名必须含 rollout- 前缀 + 我们的 id（否则引擎报 no rollout found）
    expect(files[0]).toContain(`rollout-`);
    expect(files[0]).toContain(created.engineSessionId!);
    const lines = readFileSync(files[0]!, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    expect(lines[0]!.type).toBe('session_meta');
    expect(lines[0]!.payload.id).toBe(created.engineSessionId);
    expect(lines[0]!.payload.session_id).toBe(created.engineSessionId);
    expect(lines[0]!.payload.cwd).toBe('D:/repo');
    expect(lines[0]!.payload.model_provider).toBe('openai');
    // ★ 真 function_call/function_call_output 配对落地，且工具输出**全文**（25k 不截断）
    const call = lines.find((l) => l.payload?.type === 'function_call')!;
    const out = lines.find((l) => l.payload?.type === 'function_call_output')!;
    expect(call.payload.name).toBe('exec_command');
    expect(JSON.parse(call.payload.arguments)).toMatchObject({ cmd: 'cat "D:/repo/a.ts"', workdir: 'D:/repo' });
    expect(out.payload.call_id).toBe(call.payload.call_id);
    expect(out.payload.output).toBe(LONG_TOOL_OUT);

    // 分割线如实披露原生档（与文本档「全量交接 N 轮 ≈T tokens」可区分）
    const divider = dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!;
    expect(divider).toContain('原生交接');
    expect(detailOf(sm, created.id).find((d) => d.includes('原生会话'))!).toContain(
      '成功交接 2 轮（1 次工具调用、0 张图片）',
    );
    expect(sm.handoverReceipt(created.id)).toMatchObject({ mode: 'full', turns: 2, droppedTurns: 0, truncated: false, native: true });
    expect(sm.handoverReceipt(created.id)!.seedChars).toBeGreaterThan(25_000); // = 落盘产物字符数
    // 不做索引（codex 自己扫描 sessions 目录）：假 home 里不该冒出任何 state 库
    expect(rolloutFiles(fakeCodexHome)).toHaveLength(1);
  });

  it('codex 目标 + config.toml 指定 model_provider → rollout session_meta 同步写入该 provider', async () => {
    writeFileSync(join(fakeCodexHome, 'config.toml'), 'model_provider = "custom"\n', 'utf8');
    const sm = makeSM({ codex: { modelId: 'gpt-5' } });
    injectSession(sm, metaOf('s1', 'claude'));
    seedMessages(sm, 's1', nativeHistory());
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'codex');
    const files = rolloutFiles(fakeCodexHome);
    expect(files).toHaveLength(1);
    const first = JSON.parse(readFileSync(files[0]!, 'utf8').split('\n')[0]!) as Record<string, any>;
    expect(first.payload.model_provider).toBe('custom');
    expect(created.engineSessionId).toBe(first.payload.id);
  });

  it('codex 目标 + keep-prose 档：仍走文本种子（有损档没有「保真结构」的诉求）', async () => {
    const sm = makeSM({ codex: { modelId: 'gpt-5' } });
    injectSession(sm, metaOf('s1', 'claude'));
    seedMessages(sm, 's1', history(5));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'codex', { handover: { mode: 'keep-prose' } });
    expect(created.engineSessionId).toBeUndefined();
    // 正文全留：最早一轮也在场（文本种子），且没往 codex 的会话目录写任何原生结构
    expect(created.contextSeed).toContain('【用户】提问 1 请继续处理这一段');
    expect(created.contextSeed).not.toContain('最早');
    expect(rolloutFiles(fakeCodexHome)).toHaveLength(0);
  });

  it('★ 写盘失败 → 回落文本种子，且 compatAudit + log 留痕（回落路径可达，不静默降级）', async () => {
    const sm = makeSM({ codex: { modelId: 'gpt-5' } });
    injectSession(sm, metaOf('s1', 'claude'));
    seedMessages(sm, 's1', history(3));
    state.window = 10_000_000;
    // 让 materialize 必失败：把 <CODEX_HOME>/sessions 占成一个普通文件 → mkdir 抛错
    writeFileSync(join(fakeCodexHome, 'sessions'), 'blocked');

    const created = await sm.forkToEngine('s1', 'codex');
    expect(created.engineSessionId).toBeUndefined(); // 没预置 = 没走成原生档
    expect(created.contextSeed).toContain('【助手】回答 3 的内容'); // 回落：文本种子照旧注入
    expect(dividerOf(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('全量交接');
    expect(detailOf(sm, created.id).find((d) => d.includes('全量交接'))!).toContain('完整交接 3 轮');
    expect(auditSpy).toHaveBeenCalledWith('codex', 'parse-error', expect.stringContaining('native handover failed'));
  });
});
describe('keep-prose 档：正文全留、工具输出按预算从新往旧回填', () => {
  /** 工具卡：输出正文 15k 字，末位带轮号（断言哪几条的原文被裁）。 */
  const toolMsg = (n: number): UnifiedMessage => ({
    kind: 'tool_call',
    id: `t${n}`,
    turnId: n,
    toolCallId: `tc${n}`,
    title: `跑命令 ${n}`,
    toolKind: 'bash',
    status: 'completed',
    content: { text: `输出正文${n}${'出'.repeat(15_000)}` },
    createdAt: n,
  });
  /** 子代理卡：结论 20k 字（判据 toolKind='task'，五 codec 同一真源）。 */
  const subMsg = (n: number): UnifiedMessage => ({
    kind: 'tool_call',
    id: `s${n}`,
    turnId: n,
    toolCallId: `sc${n}`,
    title: `子代理 ${n}`,
    toolKind: 'task',
    status: 'completed',
    content: { text: `子代理结论${n}${'代'.repeat(20_000)}`, taskPrompt: '去查一件事' },
    createdAt: n,
  });
  /** 4 轮：每轮 1 问 1 答 + 一条 15k 字输出的工具卡；第 1 轮另有 20k 字的子代理结论。
   *  预算 = handoverSeedBudget(1000) = 40k（缺省地板）→ 必然要裁：60k 普通输出只能留最新那条。 */
  const historyWithTools = (): UnifiedMessage[] => {
    const out: UnifiedMessage[] = [];
    for (let i = 1; i <= 4; i++) {
      out.push(userMsg(i), textMsg(i));
      if (i === 1) out.push(subMsg(1));
      out.push(toolMsg(i));
    }
    return out;
  };

  it('预检 over 档同时给出该档的真实取舍（含子代理保底计数）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', historyWithTools());
    state.window = 1_000; // 全量 80k 字 → 必 over

    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan.tier).toBe('over');
    expect(plan.keepProseFit).toBeDefined();
    const fit = plan.keepProseFit!;
    expect(fit.droppedTurns).toBe(0); // 正文全留
    expect(fit.seedChars).toBeGreaterThan(0);
    // 子代理结论 20k 字恒保留 + 最新一条普通输出 15k 字，其余 3 条只剩标题行。
    expect(fit.keptSubagentOutputs).toBe(1);
    expect(fit.keptToolOutputs).toBe(2);
    expect(fit.droppedToolOutputs).toBe(3);
  });

  /** 含图历史：id 必须与 historyWithTools 里的 u1 区分开 —— messageStore 按 id 去重，
   *  重用一个没有附件的同 id 消息会把这张图静默顶掉（用例会假绿成「无图」）。 */
  const withImage = (): UnifiedMessage[] => [
    { kind: 'user', id: 'img1', turnId: 0, text: '看看这张图', attachments: ['D:/p/shot.png'], createdAt: 1 },
    ...historyWithTools(),
  ];

  it('含图历史：预检与 fork 用同一预算口径，不再有「数字只是上界」的披露字段', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', withImage());
    state.window = 1_000;

    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan.tier).toBe('over');
    const fit = plan.keepProseFit!;
    // 把「历史图片转写介入预算」的披露字段加回 → 红（视觉子系统已移除）。
    expect(Reflect.get(fit, 'historyImagesBridged')).toBeUndefined();
  });

  it('切成功且正文一条不丢：最早轮次的提问与回答在场、早期工具输出只剩标题行', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', historyWithTools());
    state.window = 1_000;

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    expect(created.id).not.toBe('s1');
    const seed = seedOf(sm, created.id);
    // 正文全留（与 recent 档的本质区别：最早那一问一答照样在）。
    expect(seed).toContain('【用户】提问 1');
    expect(seed).toContain('【助手】回答 1 的内容');
    expect(seed).not.toContain('已省略');
    // 工具输出从新往旧：最新那条的原文在场，更早的只剩标题行与标记。
    expect(seed).toContain(`输出正文4${'出'.repeat(15_000)}`);
    expect(seed).toContain('· [bash] 跑命令 1');
    expect(seed).not.toContain(`输出正文1${'出'.repeat(15_000)}`);
    expect(seed).not.toContain(`输出正文2${'出'.repeat(15_000)}`);
    // 子代理结论不受切点裁剪（用户口径：那一行是另一条会话的结论，最不可再生）。
    expect(seed).toContain(`子代理结论1${'代'.repeat(20_000)}`);
  });

  it('分割线与公告按该档如实披露（不得写成「全量交接」，也不得写成「仅带最近 N 轮」）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', historyWithTools());
    state.window = 1_000;

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    const notes = dividerOf(sm, created.id);
    const divider = notes.find((t) => t.startsWith('⇄ '))!;
    expect(divider).toContain('正文全留');
    const detail = detailOf(sm, created.id).find((d) => d.includes('正文全留'))!;
    expect(detail).toContain('全部 4 轮的提问与回答都在场');
    expect(detail).toContain('较早的 3 条工具输出只保留了标题行与改动标记');
    expect(detail).toContain('最近 2 条完整保留');
    expect(detail).toContain('子代理/任务卡结论 1 条全留');
    expect(divider).not.toContain('全量交接');
    expect(divider).not.toContain('仅带最近');
    // 取舍披露**只此一处**（迁移前是分割线 + 第二条系统小作文两处，后者已并入
    // detail —— 见 `@shared/engineSwitch` 头注释「消除重复刷屏的第二条小作文」）。
    // 断言 detail 必须说清「丢的是早期工具输出的原文、正文与标题行都在」，且可切回重切。
    expect(detail).toContain('较早的 3 条工具输出只保留了标题行与改动标记');
    expect(detail).toContain('原会话完整保留');
    // 不得再有第二条披露公告（回归锚点：防「并入 detail」被改回双份披露）。
    expect(notes.filter((t) => t.includes('「正文全留」交接'))).toHaveLength(0);
  });

  it('回执 mode 落 keep-prose（cron 台账按真实档位记账，不冒充全量）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', historyWithTools());
    state.window = 1_000;

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    const receipt = sm.handoverReceipt(created.id)!;
    expect(receipt.mode).toBe('keep-prose');
    expect(receipt.turns).toBe(4); // 正文全留 → 实带轮数 = 历史轮数
    expect(receipt.droppedTurns).toBe(0);
    expect(receipt.truncated).toBe(false);
    // 「预检数字 = 回执数字 = 真正注入的种子」这条契约在 fork 层面也钉一次：
    // 三者若各自漂移，框里说留 24 条、切完只留 12 条这类账就再也对不上。
    expect(receipt.seedChars).toBe(seedOf(sm, created.id).length);
    expect(receipt.seedChars).toBeLessThanOrEqual(handoverSeedBudget(1_000));
  });
});

describe('forkToEngine 分支会话的上下文窗口与占用种子（2026-10-02 报障修复）', () => {
  it('★ 新会话携带目标窗口（否则分支无上下文环）+ 交接量当首回合前占用', async () => {
    // 报障：「切引擎后切过去就没有上下文窗口了」。根因 = forkToEngineInner 的显式字段
    // 白名单没带 contextWindow → 新会话 size=0 → ContextRing 整条不渲染（Composer 的
    // `usage.size <= 0` 早退）。删掉 meta 里那行 contextWindow 此用例即红。
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(3));
    state.window = 200_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.contextWindow).toBe(200_000);
    // 占用种子 = 交接量（本次搬过去的 token 估算），不是父会话读数 ——
    // 分支消息库是父历史，尾扫会取到父的 contextUsed（旧引擎旧窗口读数）。
    expect(typeof created.branchSeedTokens).toBe('number');
    expect(created.branchSeedTokens).toBeGreaterThan(0);
  });

  it('★ 假超窗防护：父读数 > 新窗口时，分支种子不得报超窗（keep-prose 档）', async () => {
    // 核心回归锚点（Opus 评审 M1）：keep-prose 档把历史裁到 handoverSeedBudget(window)，
    // 而父会话最后一次 contextUsed 可能远大于新窗口。若种子取父读数（= 尾扫），补上
    // 窗口后 ContextOverflowRail 立即假报超窗。branchSeedTokens 必须让它取交接量。
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    // 父历史：末尾 turn_end 报 900k（旧引擎 1M 窗口下的读数）
    seedMessages(sm, 's1', [...history(3), { kind: 'turn_end', id: 'te-big', turnId: 4, stopReason: 'end_turn', usage: { contextUsed: 900_000 }, createdAt: 4 }]);
    state.window = 200_000; // 新引擎窗口只有 200k

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'keep-prose' } });
    expect(created.contextWindow).toBe(200_000);
    // 种子（主进程侧）：用交接量而非父的 900k
    const seed = sm.usageSnapshotFor(created.id);
    expect(seed).toBeDefined();
    expect(seed!.size).toBe(200_000);
    expect(seed!.used).toBeLessThanOrEqual(handoverSeedBudget(200_000)); // 交接量 ≤ 预算
    expect(seed!.used).toBe(created.branchSeedTokens);
    // 不得触发超窗（isContextOverflow = used > size）
    expect(seed!.used).toBeLessThanOrEqual(seed!.size);
  });

  it('窗口解析不到 → 分支不带 contextWindow（诚实未知，首回合引擎实报回填）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', history(2));
    state.window = 0; // 目录未就绪

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.contextWindow).toBeUndefined();
    // 窗口未知时种子 size=0（消费端折成 undefined → 环不显示，不猜值）
    expect(sm.usageSnapshotFor(created.id)?.size ?? 0).toBe(0);
  });

  it('★ 空会话原地换引擎：窗口随引擎更新（解析到写入 / 解析不到清除旧值）', async () => {
    // M2（Opus 评审）：原地换引擎分支既不更新 contextWindow 也不清 —— 旧引擎窗口
    // 残留会污染新引擎的种子预算（replaySeedBudgetFor / knownWindow）并显示错分母。
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    // 父会话（空历史）带着旧引擎窗口 500k
    const live = injectSession(sm, metaOf('s1', 'codex', { contextWindow: 500_000 }));
    expect(live.meta.contextWindow).toBe(500_000);
    state.window = 200_000; // 目标引擎窗口 200k

    const same = await sm.forkToEngine('s1', 'kimi');
    expect(same.id).toBe('s1'); // 原地换引擎，不产生分支
    expect(same.contextWindow).toBe(200_000); // 更新为目标窗口

    // 再切一次，窗口解析不到 → 必须清除（不能留 200k 的陈旧值）
    state.window = 0;
    const cleared = await sm.forkToEngine('s1', 'dsh');
    expect(cleared.contextWindow).toBeUndefined();
  });
});

describe('forkToEngine · 源会话进行中', () => {
  it('★ running 源切到 kimi（文本种子）：正文/Thinking/工具保留，分支收口、种子标被中断，源不变', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex', { status: 'running' }));
    const thinking: UnifiedMessage = {
      kind: 'thinking', id: 'th1', turnId: 1, text: '仍在推理的内容', streaming: true, createdAt: 2,
    };
    const tool: UnifiedMessage = {
      kind: 'tool_call', id: 'tc1', turnId: 1, toolCallId: 'call-1', title: '正在读取文件',
      toolKind: 'read', status: 'in_progress', content: { text: '已读取一半' }, createdAt: 3,
    };
    seedMessages(sm, 's1', [...history(1), thinking, tool]);
    state.window = 10_000_000; // 大窗口：避免 full 档 over，聚焦恢复语义

    const created = await sm.forkToEngine('s1', 'kimi');

    // 文本种子走的是恢复后的历史：工具有「被中断」标记，正文在种子内。
    const seed = seedOf(sm, created.id);
    expect(seed).toContain('提问 1 请继续处理这一段');
    expect(seed).toContain('被中断');

    // 分支消息：正文/Thinking/工具内容保留，进行中状态收口。
    const branch = sm.getMessages(created.id);
    expect(branch.some((m) => m.kind === 'text' && m.text === '回答 1 的内容')).toBe(true);
    expect(branch.find((m) => m.kind === 'thinking')).toMatchObject({ text: '仍在推理的内容', streaming: false });
    expect(branch.find((m) => m.kind === 'tool_call')).toMatchObject({
      status: 'canceled',
      content: { text: '已读取一半' },
    });
    expect(dividerOf(sm, created.id).some((t) => t.includes('切换时有任务执行'))).toBe(true);

    // 源会话原样保留，仍可继续执行。
    const source = sm.getMessages('s1');
    expect(source.find((m) => m.kind === 'thinking')).toMatchObject({ streaming: true });
    expect(source.find((m) => m.kind === 'tool_call')).toMatchObject({ status: 'in_progress' });
  });

  it('★ running + 空历史：不得原地 close 源会话，改为新建分支并公告', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    const live = injectSession(sm, metaOf('s1', 'codex', { status: 'running', engineSessionId: 'codex-native' }));
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');

    // 源会话必须原地保留：不是 in-place 换引擎，也不能被 close。
    expect(created.id).not.toBe('s1');
    expect(created.parentId).toBe('s1');
    const src = liveSessions(sm).get('s1')!;
    expect(src.meta).toBe(live.meta);
    expect(src.meta.engine).toBe('codex');
    expect(src.meta.status).toBe('running');
    expect(src.meta.engineSessionId).toBe('codex-native');
    // 空历史 + 忙源：分支照建，公告如实披露切换时有任务执行。
    expect(dividerOf(sm, created.id).some((t) => t.includes('切换时有任务执行'))).toBe(true);
  });

  it('★ 入口安静但 close 前出现新消息：拒绝原地切换且源会话不动', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    const live = injectSession(sm, metaOf('s1', 'codex', { status: 'idle' }));
    state.window = 10_000_000;
    // 第一次快照为空（入口安静）；随后源会话收到新消息（close 前复检命中）。
    let calls = 0;
    const spy = vi.spyOn(sm, 'getMessages').mockImplementation(() => {
      calls += 1;
      return calls === 1 ? [] : [{ kind: 'user', id: 'u-new', turnId: 1, text: '刚发出的提问', createdAt: 2 }];
    });
    try {
      await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/请等当前回合结束后重试/);
      expect(live.meta.engine).toBe('codex');
      expect(live.meta.status).toBe('idle');
      expect(liveSessions(sm).has('s1')).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(sm.getMessages('s1')).toEqual([]);
  });
});

describe('forkToEngine · 空待办快照不算交接历史', () => {
  const emptyPlan = (id: string): UnifiedMessage => ({ kind: 'plan', id, turnId: 0, entries: [], createdAt: 1 });

  it('★ 只有一个或多个空 plan：预检零历史，原地切换且无交接产物', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex', { engineSessionId: 'codex-native' }));
    seedMessages(sm, 's1', [emptyPlan('plan-empty-1'), emptyPlan('plan-empty-2')]);

    const plan = await sm.planEngineSwitch('s1', 'kimi');
    expect(plan).toMatchObject({ turns: 0, seedChars: 0, estTokens: 0 });
    expect(plan.nativeCapable).not.toBe(true);

    const same = await sm.forkToEngine('s1', 'kimi');
    expect(same).toMatchObject({ id: 's1', engine: 'kimi', engineSessionId: undefined });
    expect(same.parentId).toBeUndefined();
    expect(same.contextSeed).toBeUndefined();
    expect(same.contextSeedIsHandover).toBeUndefined();
    expect(same.branchSeedTokens).toBeUndefined();
    expect(liveSessions(sm).size).toBe(1);
    expect(sm.handoverReceipt('s1')).toBeUndefined();
    expect(sm.getMessages('s1')).toHaveLength(2);
    expect(dividerOf(sm, 's1')).toEqual([]);
  });

  it('★ 空 plan + 原生 codec 目标：预检不伪报原生能力，原地切换且不写原生转录', async () => {
    const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(state.dir, '.claude');
    try {
      const sm = makeSM({ claude: { modelId: 'sonnet' } });
      const cwd = join(state.dir, 'proj');
      mkdirSync(cwd, { recursive: true });
      injectSession(sm, metaOf('s1', 'codex', { cwd, engineSessionId: 'codex-native' }));
      seedMessages(sm, 's1', [emptyPlan('plan-empty')]);

      const plan = await sm.planEngineSwitch('s1', 'claude');
      expect(plan).toMatchObject({ turns: 0, seedChars: 0, estTokens: 0 });
      expect(plan.nativeCapable).not.toBe(true);

      const same = await sm.forkToEngine('s1', 'claude');
      expect(same).toMatchObject({ id: 's1', engine: 'claude', engineSessionId: undefined });
      expect(same.contextSeed).toBeUndefined();
      expect(liveSessions(sm).size).toBe(1);
      expect(sm.handoverReceipt('s1')).toBeUndefined();
      expect(dividerOf(sm, 's1')).toEqual([]);
      expect(existsSync(join(state.dir, '.claude', 'projects', claudeProjectSlug(cwd)))).toBe(false);
    } finally {
      if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
    }
  });

  it('★ 空 plan + 真实消息：仍创建交接分支，但不复制空 plan 或空计划种子', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', [emptyPlan('plan-empty'), ...history(1)]);
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.id).not.toBe('s1');
    expect(created.parentId).toBe('s1');
    expect(sm.getMessages(created.id).some((m) => m.kind === 'plan' && m.entries.length === 0)).toBe(false);
    expect(seedOf(sm, created.id)).toContain('提问 1');
    expect(seedOf(sm, created.id)).not.toContain('【计划】');
    expect(dividerOf(sm, created.id).some((t) => t.startsWith('⇄ '))).toBe(true);
  });

  it('★ 非空 plan 仍是真实交接历史', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', [{
      kind: 'plan',
      id: 'plan-real',
      turnId: 0,
      entries: [{ content: '真实待办', status: 'pending' }],
      createdAt: 1,
    }]);
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.id).not.toBe('s1');
    expect(created.parentId).toBe('s1');
    expect(seedOf(sm, created.id)).toContain('真实待办');
    expect(sm.getMessages(created.id).some((m) => m.kind === 'plan' && m.id === 'plan-real')).toBe(true);
  });

  it('★ 后续空 plan 是清空快照：不得复活已被清空的旧待办', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s1', 'codex'));
    seedMessages(sm, 's1', [{
      kind: 'plan',
      id: 'plan-old',
      turnId: 0,
      entries: [{ content: '已清空的旧待办', status: 'completed' }],
      createdAt: 1,
    }, emptyPlan('plan-clear')]);
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.id).not.toBe('s1');
    expect(created.parentId).toBe('s1');
    expect(liveSessions(sm).size).toBe(2);
    expect(dividerOf(sm, created.id).some((t) => t.startsWith('⇄ '))).toBe(true);
    const plans = sm.getMessages(created.id).filter((m) => m.kind === 'plan');
    expect(plans.map((m) => m.id)).toEqual(['plan-old', 'plan-clear']);
    expect(seedOf(sm, created.id)).not.toContain('已清空的旧待办');
  });

  it('★ running + 只有空 plan：保留源会话并建忙源分支，但不交接空 plan', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    const live = injectSession(sm, metaOf('s1', 'codex', { status: 'running', engineSessionId: 'codex-native' }));
    seedMessages(sm, 's1', [emptyPlan('plan-empty')]);
    state.window = 10_000_000;

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.id).not.toBe('s1');
    expect(created.parentId).toBe('s1');
    expect(live.meta).toMatchObject({ engine: 'codex', status: 'running', engineSessionId: 'codex-native' });
    expect(sm.getMessages(created.id).some((m) => m.kind === 'plan')).toBe(false);
    expect(seedOf(sm, created.id)).not.toContain('【计划】');
    expect(dividerOf(sm, created.id).some((t) => t.includes('切换时有任务执行'))).toBe(true);
  });

  it('★ 入口只有空 plan 但 close 前出现新消息：仍拒绝原地切换且源不变', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    const live = injectSession(sm, metaOf('s1', 'codex', { status: 'idle' }));
    seedMessages(sm, 's1', [emptyPlan('plan-empty')]);
    state.window = 10_000_000;
    let calls = 0;
    const spy = vi.spyOn(sm, 'getMessages').mockImplementation(() => {
      calls += 1;
      return calls === 1
        ? [emptyPlan('plan-empty')]
        : [emptyPlan('plan-empty'), { kind: 'user', id: 'u-new', turnId: 1, text: '刚发出的提问', createdAt: 2 }];
    });
    try {
      await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/请等当前回合结束后重试/);
      expect(live.meta).toMatchObject({ engine: 'codex', status: 'idle' });
      expect(liveSessions(sm).size).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(sm.getMessages('s1')).toHaveLength(1);
    expect(dividerOf(sm, 's1')).toEqual([]);
  });
});

describe('多轮已压缩会话 1M→1M 切引擎 / fork 与原生交接超窗门禁', () => {
  let fakeHome = '';
  let prevHome: string | undefined;
  let prevProfile: string | undefined;
  let prevAgentDir: string | undefined;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), 'sm-compact-1m-'));
    dirs.push(fakeHome);
    prevHome = process.env.HOME;
    prevProfile = process.env.USERPROFILE;
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.PI_CODING_AGENT_DIR = join(fakeHome, '.omp', 'agent');
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  });

  it('★ 原对话多次压缩（原始 IR 超 2.5M 字符，压缩后增量在窗内）→ 1M 切引擎走原生与文本双通道均不超窗，且 UI 完整保留全量消息', async () => {
    const cwd = join(fakeHome, 'proj');
    mkdirSync(cwd, { recursive: true });
    const claudeSid = 'claude-multi-compacted';
    const claudeDir = join(fakeHome, '.claude', 'projects', claudeProjectSlug(cwd));
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, `${claudeSid}.jsonl`),
      [
        JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: claudeSid, cwd }),
        JSON.stringify({
          type: 'user',
          isCompactSummary: true,
          message: { role: 'user', content: '多轮压缩后的精炼摘要：已完成阶段 1–4 架构迁移。' },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: '继续完成阶段 5' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const sm = makeSM({ omp: { modelId: 'wb/g:deepseek-flash' }, kimi: { modelId: 'kimi-k2' } });
    injectSession(sm, metaOf('s-src', 'claude', { cwd, engineSessionId: claudeSid, modelId: 'sonnet', contextWindow: 1_000_000 }));
    const preCompactDump = 'RAW_PRE_COMPACT_'.repeat(180_000); // ~2.88M 字符（若按原始全量必爆 1M 窗口）
    const fullMsgs: UnifiedMessage[] = [
      userMsg(1),
      {
        kind: 'tool_call',
        id: 'tc-old',
        turnId: 1,
        toolCallId: 'toolu_old',
        title: 'src/legacy.ts',
        toolKind: 'read',
        status: 'completed',
        content: { text: preCompactDump },
        createdAt: 1,
      },
      textMsg(1, '阶段 1–4 完成'),
      {
        kind: 'tool_call',
        id: 'cmp-ok',
        turnId: 2,
        toolCallId: 'compact-ok',
        title: '已压缩上下文：940k (94.0%) → 12k (1.2%) · 释放 928k',
        toolKind: 'compact',
        status: 'completed',
        createdAt: 2,
      },
      { kind: 'user', id: 'u-post', turnId: 3, text: '继续完成阶段 5', createdAt: 3 },
      textMsg(3, '阶段 5 已实施'),
    ];
    seedMessages(sm, 's-src', fullMsgs);
    state.window = 1_000_000;

    // 1) 切到 1M 原生 codec 引擎（omp）
    const nativePlan = await sm.planEngineSwitch('s-src', 'omp');
    expect(nativePlan.tier).toBe('ok');
    const switchedOmp = await sm.forkToEngine('s-src', 'omp');
    expect(switchedOmp.engineSessionId).toBeDefined();
    expect(switchedOmp.branchSeedTokens!).toBeLessThan(50_000);
    expect(switchedOmp.branchSeedTokens!).toBeLessThan(switchedOmp.contextWindow!);
    // UI 消息库仍保留全部原始消息 + 切换分割线，不删用户阅读历史
    expect(sm.getMessages(switchedOmp.id).length).toBe(fullMsgs.length + 1);

    // 2) 切到 1M 文本种子引擎（kimi）
    const textPlan = await sm.planEngineSwitch('s-src', 'kimi');
    expect(textPlan.tier).toBe('ok');
    const switchedKimi = await sm.forkToEngine('s-src', 'kimi');
    expect(switchedKimi.contextSeed).toContain('多轮压缩后的精炼摘要');
    expect(switchedKimi.contextSeed).toContain('继续完成阶段 5');
    expect(switchedKimi.contextSeed).not.toContain('RAW_PRE_COMPACT_');
  });

  it('★ 原生 codec 目标在压缩后增量自身仍超 1M 可用窗口时：不再盲放 ok，准确报 over + keepProseFit，选 keep-prose 可安全切过', async () => {
    const cwd = join(fakeHome, 'proj-over');
    mkdirSync(cwd, { recursive: true });
    const sm = makeSM({ claude: { modelId: 'sonnet' } });
    injectSession(sm, metaOf('s-over', 'omp', { cwd, modelId: 'wb/g:deepseek-flash', contextWindow: 1_000_000 }));
    const overMsgs: UnifiedMessage[] = [
      userMsg(1),
      textMsg(1, '开始排查'),
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: 'tool_call' as const,
        id: `huge-${i}`,
        turnId: 1,
        toolCallId: `call_huge_${i}`,
        title: `src/huge-${i}.ts`,
        toolKind: 'read',
        status: 'completed' as const,
        content: { text: `CHUNK_${i}_` + 'x'.repeat(500_000) }, // 合计 ~3M ASCII ≈ 937k tokens > 750k 可用窗口
        createdAt: i + 2,
      })),
      userMsg(2),
      textMsg(2, '总结结论保留'),
    ];
    seedMessages(sm, 's-over', overMsgs);
    state.window = 1_000_000;

    const plan = await sm.planEngineSwitch('s-over', 'claude');
    expect(plan.nativeCapable).toBe(true);
    expect(plan.tier).toBe('over');
    expect(plan.keepProseFit).toBeDefined();
    expect(plan.keepProseFit!.droppedToolOutputs).toBeGreaterThan(0);

    // 缺省 full 档在副作用前被硬闸拦截（不静默写出 >1M 的必死会话）
    const beforeCount = liveSessions(sm).size;
    await expect(sm.forkToEngine('s-over', 'claude')).rejects.toThrow(/正文全留/);
    expect(liveSessions(sm).size).toBe(beforeCount);

    // 改选 keep-prose → 裁剪早期工具大输出，保留全部正文并落在 1M 可用窗口 token 与物理上限内
    const rescued = await sm.forkToEngine('s-over', 'claude', { handover: { mode: 'keep-prose' } });
    expect(rescued.contextSeed).toBeDefined();
    expect(rescued.contextSeed!.length).toBeLessThanOrEqual(SEED_ABSOLUTE_MAX_CHARS);
    expect(rescued.contextSeed).toContain('总结结论保留');
    expect(rescued.branchSeedTokens!).toBeLessThanOrEqual(handoverSeedBudget(1_000_000));
  });

  it('★ 原生转录估算超过模型窗口本身：须目标引擎存在更大模型（或支持超窗压缩）才放行并由行条兜底，否则拦截进「正文全留」', async () => {
    const cwd = join(fakeHome, 'proj-over-model');
    mkdirSync(cwd, { recursive: true });
    const sm = makeSM({ claude: { modelId: 'sonnet' } });
    injectSession(sm, metaOf('s-over-w', 'omp', { cwd, modelId: 'wb/g:deepseek-flash', contextWindow: 1_000_000 }));
    const overMsgs: UnifiedMessage[] = [
      userMsg(1),
      textMsg(1, '开始排查'),
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: 'tool_call' as const,
        id: `huge-w-${i}`,
        turnId: 1,
        toolCallId: `call_huge_w_${i}`,
        title: `src/huge-${i}.ts`,
        toolKind: 'read',
        status: 'completed' as const,
        content: { text: `CHUNK_${i}_` + 'x'.repeat(500_000) },
        createdAt: i + 2,
      })),
      userMsg(2),
      textMsg(2, '总结结论保留'),
    ];
    seedMessages(sm, 's-over-w', overMsgs);
    // 目标窗口 200k：原生估算 ≈937k > 200k（真超窗，不是预留带）
    state.window = 200_000;

    // 1) 目标引擎无更大可用模型（maxWindow = 200k < 937k）且 claude 不支持超窗压缩 → 拦截
    // 即使历史旧会话中残留 1M contextWindow，只要权威目录已声明最大仅 200k，也不被旧会话虚抬。
    injectSession(sm, metaOf('s-stale-claude-1m', 'claude', { cwd, modelId: 'opus', contextWindow: 1_000_000 }));
    state.maxWindow = 200_000;
    const planBlocked = await sm.planEngineSwitch('s-over-w', 'claude');
    expect(planBlocked.nativeCapable).toBe(true);
    expect(planBlocked.tier).toBe('over');
    expect(planBlocked.estTokens).toBeGreaterThan(planBlocked.window!);
    expect(planBlocked.maxModelWindow).toBe(200_000);
    expect(fullHandoverBlocked(planBlocked)).toBe(true);
    await expect(sm.forkToEngine('s-over-w', 'claude')).rejects.toThrow(/正文全留|keep all prose/);

    // 2) 目标引擎存在 1M 模型（> ≈937k）：放行原生交接，新会话行条按 used>size 兜底提示换模型
    state.maxWindow = 1_000_000;
    const plan = await sm.planEngineSwitch('s-over-w', 'claude');
    expect(plan.nativeCapable).toBe(true);
    expect(plan.tier).toBe('over');
    expect(plan.estTokens).toBeGreaterThan(plan.window!);
    expect(plan.maxModelWindow).toBe(1_000_000);
    expect(fullHandoverBlocked(plan)).toBe(false);

    const created = await sm.forkToEngine('s-over-w', 'claude');
    expect(created.id).not.toBe('s-over-w');
    expect(created.contextWindow).toBe(200_000);
    expect(created.branchSeedTokens).toBe(plan.estTokens);
    // 行条数据面：首回合前 used = branchSeedTokens、size = contextWindow → 严格超窗。
    const usage = sm.usageSnapshotFor(created.id)!;
    expect(usage).toEqual({ used: plan.estTokens, size: 200_000 });
    expect(isContextOverflow(usage.used, usage.size)).toBe(true);
    // 原生档不写文本种子（否则历史进两遍）
    expect(created.contextSeed).toBeUndefined();
  });

  it('★ DSH 实测事故回归：1.8M 原生历史切 dsh（最大 1M 且不支持超窗压缩）→ 拦截进「正文全留」；选 omp（支持超窗分片压缩）→ 放行原生交接', async () => {
    const cwd = join(fakeHome, 'proj-dsh-1m8');
    mkdirSync(cwd, { recursive: true });
    const sm = makeSM({
      dsh: { modelId: 'wb/deepseek-flash' },
      omp: { modelId: 'wb/g:deepseek-flash' },
    });
    injectSession(sm, metaOf('s-src-1m8', 'antigravity', { cwd, modelId: 'gemini-pro', contextWindow: 1_000_000 }));
    // 先前 dsh 会话已习得 1M 窗口（目录本身无 contextWindow 声明）
    injectSession(sm, metaOf('s-dsh-1m', 'dsh', { cwd, modelId: 'wb/deepseek-flash', contextWindow: 1_000_000 }));
    seedMessages(sm, 's-src-1m8', [
      userMsg(1),
      textMsg(1, '开始深度排查'),
      ...Array.from({ length: 12 }, (_, i) => ({
        kind: 'tool_call' as const,
        id: `huge-dsh-${i}`,
        turnId: 1,
        toolCallId: `call_dsh_${i}`,
        title: `src/part-${i}.ts`,
        toolKind: 'read',
        status: 'completed' as const,
        content: { text: `PART_${i}_` + 'x'.repeat(500_000) },
        createdAt: i + 2,
      })),
      userMsg(2),
      textMsg(2, '总结保留'),
    ]);
    state.window = 1_000_000;

    // 1) 切 dsh：> 1M 且 maxModelWindow === 1M、overflowCompactable 假 → 必拦并给出 keep-prose 预算
    const dshAvailSpy = vi.spyOn(dshNativeCodec, 'available').mockReturnValue(true);
    try {
      const dshPlan = await sm.planEngineSwitch('s-src-1m8', 'dsh');
      expect(dshPlan.nativeCapable).toBe(true);
      expect(dshPlan.tier).toBe('over');
      expect(dshPlan.estTokens).toBeGreaterThan(1_000_000);
      expect(dshPlan.overflowCompactable).toBeUndefined();
      expect(dshPlan.maxModelWindow).toBe(1_000_000);
      expect(dshPlan.keepProseFit).toBeDefined();
      expect(dshPlan.keepProseFit!.budgetChars).toBeLessThanOrEqual(SEED_ABSOLUTE_MAX_CHARS);
      expect(dshPlan.keepProseFit!.estTokens).toBeLessThanOrEqual(750_000);
      expect(fullHandoverBlocked(dshPlan)).toBe(true);

      const beforeDsh = liveSessions(sm).size;
      await expect(sm.forkToEngine('s-src-1m8', 'dsh')).rejects.toThrow(/正文全留|keep all prose/);
      expect(liveSessions(sm).size).toBe(beforeDsh);

      // 用户在弹窗改选「正文全留」→ 成功按 1M 可用窗口 token 与物理上限裁早期工具输出后交接
      const keepProseDsh = await sm.forkToEngine('s-src-1m8', 'dsh', { handover: { mode: 'keep-prose' } });
      expect(keepProseDsh.engine).toBe('dsh');
      expect(keepProseDsh.contextSeed).toBeDefined();
      expect(keepProseDsh.contextSeed!.length).toBeLessThanOrEqual(SEED_ABSOLUTE_MAX_CHARS);
      expect(keepProseDsh.branchSeedTokens!).toBeLessThanOrEqual(750_000);
    } finally {
      dshAvailSpy.mockRestore();
    }

    // 2) 同等历史切 omp：manifest 声明支持超窗分片压缩 → 允许原生交接，切过去点压缩不 400
    const ompPlan = await sm.planEngineSwitch('s-src-1m8', 'omp');
    expect(ompPlan.nativeCapable).toBe(true);
    expect(ompPlan.tier).toBe('over');
    expect(ompPlan.overflowCompactable).toBe(true);
    expect(fullHandoverBlocked(ompPlan)).toBe(false);

    const createdOmp = await sm.forkToEngine('s-src-1m8', 'omp');
    expect(createdOmp.engine).toBe('omp');
    expect(createdOmp.contextSeed).toBeUndefined();
    expect(createdOmp.branchSeedTokens).toBe(ompPlan.estTokens);
  });

  it('★ 同引擎 fork：OMP 正常会话走文件级复制保留压缩条目；父会话已超窗时自动降级 fitted 种子自愈', async () => {
    const cwd = join(fakeHome, 'proj-fork');
    mkdirSync(cwd, { recursive: true });
    const ts = 1_760_000_200_000;
    const ompId = uuidv7At(ts);
    const slugDir = join(fakeHome, '.omp', 'agent', 'sessions', ompSessionSlug(cwd, fakeHome, tmpdir()));
    mkdirSync(slugDir, { recursive: true });
    const parentFile = join(slugDir, ompSessionFileName(ompId, ts));
    writeFileSync(
      parentFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: ompId, timestamp: new Date(ts).toISOString(), cwd }),
        JSON.stringify({ type: 'compaction', id: 'c1', parentId: null, summary: 'OMP 原生压缩摘要保留', firstKeptEntryId: 'm1' }),
        JSON.stringify({ type: 'message', id: 'm1', parentId: 'c1', message: { role: 'user', content: [{ type: 'text', text: '继续' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const sm = makeSM();
    const live = injectSession(
      sm,
      metaOf('omp-p', 'omp', { cwd, engineSessionId: parentFile, modelId: 'wb/g:deepseek-flash', contextWindow: 1_000_000 }),
    );
    // 挂空壳 adapter 跳过真实 spawn
    live.adapter = makeFakeEngineAdapter({ snapshotInFlightUsage: () => null });
    seedMessages(sm, 'omp-p', [
      userMsg(1),
      {
        kind: 'tool_call',
        id: 'tc-pre',
        turnId: 1,
        toolCallId: 'c-pre',
        title: 'big.ts',
        toolKind: 'read',
        status: 'completed',
        content: { text: 'z'.repeat(900_000) },
        createdAt: 1,
      },
      { kind: 'tool_call', id: 'cmp-1', turnId: 2, toolCallId: 'cmp-1', title: '已压缩上下文', toolKind: 'compact', status: 'completed', createdAt: 2 },
      userMsg(2),
      textMsg(2, '最新结论'),
    ]);
    state.window = 1_000_000;

    // 1) 父会话未超窗：直接复制原生 .jsonl，不生成 contextSeed，保留 compaction 行
    const forkedHealthy = await sm.fork('omp-p');
    expect(forkedHealthy.engineSessionId).toBeDefined();
    expect(forkedHealthy.engineSessionId).not.toBe(parentFile);
    expect(existsSync(forkedHealthy.engineSessionId!)).toBe(true);
    expect(forkedHealthy.contextSeed).toBeUndefined();
    expect(readFileSync(forkedHealthy.engineSessionId!, 'utf8')).toContain('OMP 原生压缩摘要保留');

    // 2) 父会话自身已超窗（1.02M > 1.00M）：跳过复制死锁文件，自动降级 fitted 种子把分支拉回窗内
    seedMessages(sm, 'omp-p', [
      ...sm.getMessages('omp-p'),
      { kind: 'turn_end', id: 'te-over', turnId: 3, stopReason: 'end_turn', usage: { contextUsed: 1_020_000, contextMax: 1_000_000 }, createdAt: 3 },
    ]);
    const forkedOverflow = await sm.fork('omp-p');
    expect(forkedOverflow.engineSessionId).toBeUndefined();
    expect(forkedOverflow.contextSeed).toBeDefined();
    expect(forkedOverflow.branchSeedTokens!).toBeLessThanOrEqual(1_000_000);
  });
});

describe('Antigravity 单条投递上限与当前消息优先', () => {
  it('大窗口也拒绝超限全量；keep-prose 实际种子受限且当前消息置前', async () => {
    const sm = makeSM({ antigravity: { modelId: 'gemini-3.8-flash-low' } });
    injectSession(sm, metaOf('s1', 'omp'));
    seedMessages(sm, 's1', history(200, 60_000));
    state.window = 1_000_000;

    const plan = await sm.planEngineSwitch('s1', 'antigravity');
    expect(plan.tier).toBe('over');
    expect(plan.keepProseFit?.budgetChars).toBe(57_600);
    expect(plan.keepProseFit?.seedChars).toBeLessThanOrEqual(57_600);
    await expect(sm.forkToEngine('s1', 'antigravity', { handover: { mode: 'full' } })).rejects.toThrow(/单次投递上限/);
    state.window = 0;
    await expect(sm.forkToEngine('s1', 'antigravity', { handover: { mode: 'full' } })).rejects.toThrow(/40,000/);

    const created = await sm.forkToEngine('s1', 'antigravity', { handover: { mode: 'keep-prose' } });
    const { texts } = attachAdapter(sm, created.id, async () => undefined);
    await sm.prompt(created.id, '接着处理最新截图');
    expect(texts[0]).toBeDefined();
    expect(texts[0]!.startsWith('用户消息：接着处理最新截图\n\n')).toBe(true);
    expect(texts[0]).toContain('提问 1 请继续处理这一段');
    expect(texts[0]!.length).toBeLessThanOrEqual(57_700);
    expect(seedOf(sm, created.id)).toBe('');
  });
});

describe('forkToEngine · error 父会话状态收口', () => {
  it('原会话处于 error 且非运行中，切引擎创建 chained 子会话后父会话 status 收口为 closed/idle 并广播', async () => {
    const sm = makeSM({ omp: { modelId: 'claude-sonnet-4-5' } });
    injectSession(sm, metaOf('err-src', 'dsh', { status: 'error' }));
    seedMessages(sm, 'err-src', [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 },
      { kind: 'error', id: 'e1', turnId: 1, message: 'dsh CLI not found', createdAt: 2 },
    ]);
    const events: string[] = [];
    const unsub = sm.domainEvents.onEnvelopeBatch((batch) => {
      for (const env of batch) {
        if (env.sessionId === 'err-src' && env.event.type === 'session.status') {
          events.push(env.event.status);
        }
      }
    });
    state.window = 1_000_000;

    const child = await sm.forkToEngine('err-src', 'omp');
    sm.flushBatchNow();
    unsub();
    expect(child.chained).toBe(true);
    expect(child.parentId).toBe('err-src');
    expect(liveSessions(sm).get('err-src')?.meta.status).toBe('closed');
    expect(events).toContain('closed');
  });

  it('原会话处于 error 且仍挂着 adapter 时，切引擎后父会话收口为 idle', async () => {
    const sm = makeSM({ omp: { modelId: 'claude-sonnet-4-5' } });
    injectSession(sm, metaOf('err-idle', 'dsh', { status: 'error' }));
    const live = liveSessions(sm).get('err-idle')!;
    live.adapter = makeFakeEngineAdapter();
    seedMessages(sm, 'err-idle', [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 },
      { kind: 'error', id: 'e1', turnId: 1, message: 'err', createdAt: 2 },
    ]);
    const events: string[] = [];
    const unsub = sm.domainEvents.onEnvelopeBatch((batch) => {
      for (const env of batch) {
        if (env.sessionId === 'err-idle' && env.event.type === 'session.status') {
          events.push(env.event.status);
        }
      }
    });
    state.window = 1_000_000;

    await sm.forkToEngine('err-idle', 'omp');
    sm.flushBatchNow();
    unsub();
    expect(liveSessions(sm).get('err-idle')?.meta.status).toBe('idle');
    expect(events).toContain('idle');
  });
});

describe('Antigravity → Pi 原生 JSONL 交接闭环', () => {
  it('★ 91 万字符 ASCII 代码历史从 antigravity 切到 pi：走 piNativeCodec，落盘至 pi-sessions 且不误报超窗', async () => {
    const cwd = join(state.dir, 'proj-agy-pi');
    mkdirSync(cwd, { recursive: true });
    const sm = makeSM({ pi: { modelId: 'wb/g:deepseek-flash' } });
    injectSession(sm, metaOf('s-agy', 'antigravity', { cwd, modelId: 'gemini-helium', contextWindow: 1_000_000 }));
    const codeChunk = 'export function handleRequest(id: string): boolean { return id.length > 0; }\n'.repeat(1_200);
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '排查 AGY 切 Pi 误报超窗问题', createdAt: 1 },
      ...Array.from({ length: 10 }, (_, i) => ({
        kind: 'tool_call' as const,
        id: `r${i}`,
        turnId: 1,
        toolCallId: `c${i}`,
        toolName: `File src/mod-${i}.ts`,
        title: `File src/mod-${i}.ts`,
        toolKind: 'read',
        locations: [`src/mod-${i}.ts`],
        status: 'completed' as const,
        content: { text: codeChunk },
        createdAt: i + 2,
      })),
      { kind: 'text', id: 'a1', turnId: 1, text: '已定位根因，可以继续处理。', streaming: false, createdAt: 20 },
    ];
    seedMessages(sm, 's-agy', msgs);
    state.window = 1_000_000;

    const plan = await sm.planEngineSwitch('s-agy', 'pi');
    expect(plan.nativeCapable).toBe(true);
    expect(plan.tier).toBe('ok');
    expect(plan.seedChars).toBeGreaterThan(900_000);
    expect(plan.estTokens).toBeLessThan(400_000);
    expect(plan.ratio!).toBeLessThan(0.4);

    const created = await sm.forkToEngine('s-agy', 'pi');
    expect(created.engine).toBe('pi');
    expect(created.contextSeed).toBeUndefined();
    expect(created.engineSessionId).toBeDefined();
    expect(created.engineSessionId!.startsWith(piSessionsDir(state.dir))).toBe(true);
    expect(existsSync(created.engineSessionId!)).toBe(true);
    const firstLine = JSON.parse(readFileSync(created.engineSessionId!, 'utf8').split('\n')[0]!) as Record<string, unknown>;
    expect(firstLine).toMatchObject({ type: 'session', version: 3, cwd });
  });
});
