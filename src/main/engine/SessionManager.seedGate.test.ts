/**
 * 预投递闸门 + 补种竞态的回归锚点（2026-09-26 审核发现的阻断/主要项）。
 *
 * 三个真问题（都由本轮新增的 S6 闸门与 S3/S4 预算引入）：
 *  · **B1（阻断）**：闸门按「同步两源」预算判定，而**切引擎交接**的新会话此刻
 *    `contextWindow` 未写、内存快照为空 → 算出 40k 地板 → 把 100k 的交接种子静默砍成
 *    35k，分割线/回执/台账全部说谎。修法：闸门只对**降级补种**种子生效（判据 = 交接
 *    回执是否存在，其生命周期正好覆盖交接种子存活的那一段）。
 *  · **M1（主要）**：异步预算解析出的窗口**不回写**持久化 → 同步预算（闸门）永远看不到
 *    → 刚按 500k 生成的种子在投递前被砍回 40k。修法：解析成功即回写 meta（变更守卫）。
 *  · **M2（主要）**：反应式降级的补种是 fire-and-forget，窗口未知时最长 2.5s；用户看到
 *    错误卡后**立刻**重发会落在补种完成前 → 投出没有种子的裸消息。修法：seedInflight
 *    登记在途 promise，promptInner 拼种子前 await。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', window: 0, resolveDelayMs: 0 }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({
  resolveModelContextWindow: async () => {
    if (state.resolveDelayMs) await new Promise((r) => setTimeout(r, state.resolveDelayMs));
    return state.window;
  },
}));

import type { EngineAdapter } from './EngineAdapter';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { minimalPdf } from '../../../test/helpers/minimalPdf';
import { worktreeService } from '../worktree/WorktreeService';
import { planSwitchMeasurement } from './compactionHistory';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-gate-'));
  dirs.push(state.dir);
  state.window = 0;
  state.resolveDelayMs = 0;
});

function makeSM(engineDefaults: Record<string, { modelId?: string }> = {}): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaceAutoTrust: true, workspaces: [], engineDefaults, browserUse: { enabled: false }, computerUse: undefined, vision: { enabled: false, targets: [] }, mcpManager: false, mcpServers: [], errorRetry: { enabled: false }, notifications: { taskComplete: false, error: false } }) } as never,
    {} as never, {} as never, {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never, { entries: () => [], record: () => undefined } as never,
  );
}

type Internals = {
  sessions: Map<string, { meta: SessionMeta; adapter?: unknown }>;
  messageStore: { append: (s: string, m: UnifiedMessage) => void; get: (s: string) => UnifiedMessage[] };
  seedInflight: Map<string, unknown>;
  replaySeedBudgetFor: (id: string) => Promise<number>;
  onEngineEvent: (id: string, e: unknown) => void;
};

function inject(sm: SessionManager, meta: SessionMeta, msgs: UnifiedMessage[]): Internals {
  const it = sm as unknown as Internals;
  it.sessions.set(meta.id, { meta });
  for (const m of msgs) it.messageStore.append(meta.id, m);
  return it;
}

/** 20 轮 × 5k 助手正文 ≈ 100k 字符：超过 40k 地板、低于 200k 窗口。 */
function bigHistory(): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (let i = 1; i <= 20; i++) {
    out.push({ kind: 'user', id: `u${i}`, turnId: i, text: `提问 ${i}`, createdAt: i });
    out.push({ kind: 'text', id: `a${i}`, turnId: i, text: '答'.repeat(5_000), streaming: false, createdAt: i });
  }
  return out;
}

function attachFakeAdapter(it: Internals, id: string, texts: string[]): void {
  it.sessions.get(id)!.adapter = {
    prompt: async (t: string) => {
      texts.push(t);
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
    snapshotInFlightUsage: () => null,
  } as unknown as EngineAdapter;
}

const baseMeta = (id: string, partial: Partial<SessionMeta> = {}): SessionMeta =>
  ({
    id, engine: 'codex', title: 't', cwd: 'D:/x', chatMode: 'work', modelId: 'gpt-x',
    permissionMode: 'default', planMode: false, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false,
    ...partial,
  }) as SessionMeta;

describe('B1 预投递闸门不得砍「切引擎交接」种子', () => {
  it('★ fork（全量档）后首发 prompt：种子原样送达，不被 40k 地板砍', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 200_000;
    const it = inject(sm, baseMeta('s1'), bigHistory());
    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } });
    const seedBefore = created.contextSeed?.length ?? 0;
    expect(seedBefore).toBeGreaterThan(40_000); // 前提：交接种子确实大于地板

    const texts: string[] = [];
    attachFakeAdapter(it, created.id, texts);
    await sm.prompt(created.id, '接着干');
    // 投递文本 = 种子 + 用户消息；种子必须**没被砍**（旧实现会砍到 35k 左右）
    expect(texts[0]!.length).toBeGreaterThanOrEqual(seedBefore);
  });

  it('★ 重启残余：fork 后**首发前重启**（回执已丢），种子仍不得被砍', async () => {
    // 审核第二轮指出的残余：豁免原本只看内存回执，而回执不落盘 → 重启后豁免失效。
    // 修法 = 持久化标记 contextSeedIsHandover（与种子同生共死）。
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 200_000;
    const it = inject(sm, baseMeta('s1'), bigHistory());
    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } });
    const seedBefore = created.contextSeed?.length ?? 0;
    expect(created.contextSeedIsHandover).toBe(true); // 标记随种子一起落盘

    // 模拟重启：新 SessionManager，只把持久化的 meta 灌进去（不带任何内存回执）
    const sm2 = makeSM({ kimi: { modelId: 'kimi-k2' } });
    const it2 = sm2 as unknown as Internals;
    const revived: SessionMeta = { ...created };
    it2.sessions.set(created.id, { meta: revived });
    for (const m of it.messageStore.get('s1')) it2.messageStore.append(created.id, m);
    expect((sm2 as unknown as { handoverReceipts: Map<string, unknown> }).handoverReceipts.has(created.id)).toBe(false);

    const texts: string[] = [];
    attachFakeAdapter(it2, created.id, texts);
    await sm2.prompt(created.id, '接着干');
    expect(texts[0]!.length).toBeGreaterThanOrEqual(seedBefore); // 未被 40k 地板砍
  });

  it('★ 回落种子（非交接档）被闸门收窄：branchSeedTokens 必须同步，行条不按收窄前的量假超窗', async () => {
    // C9 的第二写者：注入失败回落种子后，首条 prompt 前切到更小窗口，闸门会按
    // replaySeedBudget 重生成更窄的种子；branchSeedTokens 若不跟着改，行条会继续
    // 按 100k 报超窗（假超窗），而实际只带了 ~50k。
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 100_000; // replaySeedBudget(100k) = 50k
    const it = inject(
      sm,
      baseMeta('s1', { contextSeed: 'x'.repeat(100_000), branchSeedTokens: 100_000, contextWindow: 100_000 }),
      bigHistory(),
    );
    let seen: { seed?: number; branch?: number } = {};
    it.sessions.get('s1')!.adapter = {
      prompt: async () => {
        const meta = it.sessions.get('s1')!.meta;
        seen = { seed: meta.contextSeed?.length, branch: meta.branchSeedTokens };
      },
      cancel: async () => undefined,
      dispose: async () => undefined,
      snapshotInFlightUsage: () => null,
    } as unknown as EngineAdapter;

    await sm.prompt('s1', '接着干');

    expect(seen.seed).toBeDefined();
    expect(seen.seed!).toBeLessThan(100_000); // 确实被收窄
    expect(seen.seed!).toBeLessThanOrEqual(50_000); // replaySeedBudget(100k)
    expect(seen.branch).toBe(seen.seed); // ★ 同步写者：删掉 C9 的赋值即红
  });

  it('★ imported-unverified 的 E+S 上界：闸门收窄只改文本部分，保留原生 E（不乐观下调）', async () => {
    // 注入回读失败 → branchSeedTokens=E+S（这里 E=20k、S=100k）→ 首条 prompt 前
    // 窗口切到 100k → 闸门把文本种子收窄到 ≤50k。原生 E 不能被一起抹掉，否则
    // 行条从「可能超窗」变「不超窗」，而目标引擎可能真的已收到那 20k 原生历史。
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 100_000;
    const it = inject(
      sm,
      baseMeta('s1', { contextSeed: 'x'.repeat(100_000), branchSeedTokens: 120_000, contextWindow: 100_000 }),
      bigHistory(),
    );
    let seen: { seed?: number; branch?: number } = {};
    const forward = vi
      .spyOn(sm as unknown as { forward: (id: string, ev: unknown) => void }, 'forward')
      .mockImplementation(() => undefined);
    const cacheDelete = vi.spyOn(
      (sm as unknown as { usageSeedCache: Map<string, unknown> }).usageSeedCache,
      'delete',
    );
    // 模拟注入失败后 seedUsageOnStart 已写过「收窄前」的种子派生快照；随后切到
    // 100k 窗口（C6 只改 size、不改 used）→ 快照 = {used: 120k, size: 100k}。
    (sm as unknown as { lastUsageSnapshot: Map<string, { used: number; size: number }> }).lastUsageSnapshot.set('s1', {
      used: 120_000,
      size: 100_000,
    });
    it.sessions.get('s1')!.adapter = {
      prompt: async () => {
        const meta = it.sessions.get('s1')!.meta;
        seen = { seed: meta.contextSeed?.length, branch: meta.branchSeedTokens };
      },
      cancel: async () => undefined,
      dispose: async () => undefined,
      snapshotInFlightUsage: () => null,
    } as unknown as EngineAdapter;

    await sm.prompt('s1', '接着干');

    expect(seen.seed).toBeLessThanOrEqual(50_000);
    expect(seen.branch).toBe(seen.seed! + 20_000); // E 保留，只改 S
    // 种子派生快照必须同批改成收窄后的 used（否则行条继续按旧 120k 报假超窗）。
    expect(
      (sm as unknown as { lastUsageSnapshot: Map<string, { used: number; size: number }> }).lastUsageSnapshot.get('s1'),
    ).toEqual({ used: seen.branch, size: 100_000 });
    expect(forward).toHaveBeenCalledWith('s1', {
      type: 'usage.update',
      used: seen.branch,
      size: 100_000,
      origin: 'resume-seed',
    });
    // 闸门的缓存失效必须有锚（seedUsageOnStart 会另写快照，单看返回值抓不到漏删）。
    expect(cacheDelete).toHaveBeenCalledWith('s1');
  });
});

describe('B1-b fork（分支）种子同属「窗口级预算」，首发时同样不得被静默收窄', () => {
  /** 24 轮 × 5k ≈ 120k 字符：**无损但大于半窗预算**（窗口 200k ⇒ keep-prose 预算 150k，
   *  闸门会按 replaySeedBudget 收窄）。正是「裁过东西才置标记」这条旧判据漏掉的形状。 */
  function mediumHistory(): UnifiedMessage[] {
    const out: UnifiedMessage[] = [];
    for (let i = 1; i <= 24; i++) {
      out.push({ kind: 'user', id: `u${i}`, turnId: i, text: `提问 ${i}`, createdAt: i });
      out.push({ kind: 'text', id: `a${i}`, turnId: i, text: '答'.repeat(5_000), streaming: false, createdAt: i });
    }
    return out;
  }

  it('★ 无损但超过半窗预算的 fork 种子：标记置位 + 首发原样送达（不被闸门重渲）', async () => {
    // fork 这条路**从不写回执**，闸门豁免只认「回执 ∪ 持久化标记」→ 标记漏置即静默收窄，
    // 而 fork 没有分割线、没有台账，用户与日志都看不到（与切引擎交接同类的静默有损）。
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 200_000;
    const it = inject(sm, baseMeta('s1', { cwd: state.dir }), mediumHistory());
    attachFakeAdapter(it, 's1', []); // 源会话挂假 adapter：fork 的 ensureRuntime 不真去 spawn
    const created = await sm.fork('s1');
    const seedBefore = created.contextSeed?.length ?? 0;
    // 前提：落在 (半窗, keep-prose 预算] 且**一条没裁**（dropped* 全 0）——旧判据在此不置位。
    expect(seedBefore).toBeGreaterThan(100_000);
    // 标记 + 行为双断言（可失败性自检：去掉修复后，标记先红；跳过标记则该断言报
    // 「35397 ≥ 120503」——种子被闸门按 40k 地板重渲，最早若干轮正文整轮丢失）。
    expect(created.contextSeedIsHandover).toBe(true);

    const texts: string[] = [];
    attachFakeAdapter(it, created.id, texts);
    await sm.prompt(created.id, '接着干');
    expect(texts[0]!.length).toBeGreaterThanOrEqual(seedBefore); // 种子未被收窄
    expect(texts[0]).toContain('提问 1'); // 最早一轮的正文也在场（被重渲就会被整轮丢掉）
  });
});

describe('M1 异步解析出的窗口要回写持久化（否则闸门看不到）', () => {
  it('★ 目录解析到窗口 → 回写 meta.contextWindow 且预算按它算', async () => {
    const sm = makeSM();
    const it = inject(sm, baseMeta('s1'), bigHistory());
    state.window = 1_000_000; // 目录能给 1M，但内存/持久化都没有
    const budget = await it.replaySeedBudgetFor('s1');
    expect(budget).toBe(500_000);
    // 回写后同步预算也能看到（这是闸门不砍种子的前提）
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(1_000_000);
  });
});

describe('M2 反应式补种与「用户立刻重发」的竞态', () => {
  it('★ resumeDowngraded 后立刻 prompt：必须等到种子就位再投递', async () => {
    const sm = makeSM();
    const it = inject(sm, baseMeta('s1', { engine: 'claude', modelId: 'sonnet' }), bigHistory());
    state.window = 0; // 窗口未知 → 补种要走目录解析（下面给它加延迟）
    state.resolveDelayMs = 60;
    // 触发反应式降级补种
    it.onEngineEvent('s1', { type: 'session.meta', patch: { engineSessionId: 'new-id', resumeDowngraded: true } });
    expect(it.seedInflight.has('s1')).toBe(true); // 在途已登记
    // 用户立刻重发
    const texts: string[] = [];
    attachFakeAdapter(it, 's1', texts);
    await sm.prompt('s1', '继续');
    // 投递文本必须带上种子（而不是裸消息）
    expect(texts[0]).toContain('【助手】');
    expect(texts[0]).toContain('继续');
  });
});

describe('交接种子里的文档附件（2026-10-29 缺口）', () => {
  it('★ fork 种子：PDF 附件本地提取 / 失败注记进正文，不再只剩路径', async () => {
    const sm = makeSM();
    state.window = 200_000;
    const pdf = join(state.dir, 'resume.pdf');
    // 内容不是合法 PDF：走后者的「提取失败 + 路径」注记 —— 同样证明文档被处理，
    // 而不是原样只剩一条 `（附件: path）`（真机事故的形态）。
    writeFileSync(pdf, 'not a pdf');
    const it = inject(sm, baseMeta('s1'), [
      { kind: 'user', id: 'u1', turnId: 1, text: '看简历', attachments: [pdf], createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '收到', streaming: false, createdAt: 2 },
    ]);
    attachFakeAdapter(it, 's1', []);

    const created = await sm.fork('s1');

    expect(created.contextSeed).toContain('resume.pdf');
    expect(created.contextSeed).toContain('【附件 1（resume.pdf，自动提取失败）】');
    expect(created.contextSeed).toContain(pdf);
  });

  it('★ 切引擎文本种子（kimi 目标）：PDF 同样提取进种子', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 200_000;
    const pdf = join(state.dir, 'resume-switch.pdf');
    writeFileSync(pdf, 'not a pdf');
    inject(sm, baseMeta('s1'), [
      { kind: 'user', id: 'u1', turnId: 1, text: '看简历', attachments: [pdf], createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '收到', streaming: false, createdAt: 2 },
    ]);

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } });

    expect(created.contextSeed).toContain('【附件 1（resume-switch.pdf，自动提取失败）】');
    expect(created.contextSeed).toContain(pdf);
  });
});

describe('压缩边界后的文档兑现（2026-10-30 缺陷：压缩前 PDF 永远补不回来）', () => {
  /** 两轮对话 + 压缩卡 + 压缩后增量；PDF 挂在**压缩前**那条 user 上。 */
  function compactedPdfHistory(pdf: string): UnifiedMessage[] {
    return [
      { kind: 'user', id: 'u1', turnId: 1, text: '看这份简历', attachments: [pdf], createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '看完了', streaming: false, createdAt: 2 },
      { kind: 'tool_call', id: 'c1', turnId: 2, toolCallId: 'k-cmp', title: '已压缩上下文：800k → 20k tokens', toolKind: 'compact', status: 'completed', createdAt: 3 },
      { kind: 'user', id: 'u2', turnId: 3, text: '继续第二阶段', createdAt: 4 },
      { kind: 'text', id: 'a2', turnId: 3, text: '好的', streaming: false, createdAt: 5 },
    ];
  }

  it('★ fork 种子：压缩前 PDF 正文进摘要，且只出现一次', async () => {
    const sm = makeSM();
    state.window = 200_000;
    const pdf = join(state.dir, 'pre-compact-fork.pdf');
    writeFileSync(pdf, minimalPdf('PRECOMPACT FORK PDF'));
    const it = inject(sm, baseMeta('s1', { contextWindow: 200_000 }), compactedPdfHistory(pdf));
    attachFakeAdapter(it, 's1', []);

    const created = await sm.fork('s1');

    expect(created.contextSeed).toContain('PRECOMPACT FORK PDF');
    expect(created.contextSeed).toContain('已自动提取文本');
    expect(created.contextSeed!.split('PRECOMPACT FORK PDF')).toHaveLength(2);
    expect(created.contextSeed).toContain('继续第二阶段');
  });

  it('★ 切引擎文本种子：压缩前 PDF 正文进摘要，且只出现一次', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 200_000;
    const pdf = join(state.dir, 'pre-compact-switch.pdf');
    writeFileSync(pdf, minimalPdf('PRECOMPACT SWITCH PDF'));
    inject(sm, baseMeta('s1', { contextWindow: 200_000 }), compactedPdfHistory(pdf));

    const created = await sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } });

    expect(created.contextSeed).toContain('PRECOMPACT SWITCH PDF');
    expect(created.contextSeed!.split('PRECOMPACT SWITCH PDF')).toHaveLength(2);
  });

  it('★ 压缩边界后的全量种子含 PDF 正文 → 建会话前按实际长度拒绝（预检只是下界）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 1_000; // 实际种子（含 PDF 正文）远超 750 字符上界，预检却只量到路径文本
    const pdf = join(state.dir, 'pre-compact-too-big.pdf');
    writeFileSync(pdf, minimalPdf('A'.repeat(3_000)));
    const source = baseMeta('s1', { contextWindow: 1_000 });
    const history = compactedPdfHistory(pdf);
    inject(sm, source, history);
    // 预检只看同步切片（不含 PDF 正文）→ 必须放行；拒绝只能来自「按实际种子长度补判」。
    const measured = planSwitchMeasurement({
      srcMeta: source,
      history,
      engine: 'kimi',
      targetModel: 'kimi-k2',
      window: 1_000,
      nativeCapable: false,
      targetModelIssue: undefined,
    });
    expect(measured.plan.tier).toBe('ok');

    await expect(sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } })).rejects.toThrow(/可投递上限/);
  });

  it('★ 窗口未知的 40k 地板：压缩摘要（含 PDF 附录）不得被外层 fitter 省略', async () => {
    const sm = makeSM();
    state.window = 0; // forkWindowFor 解析不到 → handoverSeedBudget 回落 40k 地板
    const pdf = join(state.dir, 'floor-summary.pdf');
    writeFileSync(pdf, minimalPdf('FLOOR SUMMARY PDF'));
    const history = compactedPdfHistory(pdf);
    // 压缩后再长 8 轮：摘要 + 增量必然超过 40k，旧实现会从最早轮次起把摘要整轮省掉。
    for (let i = 1; i <= 8; i++) {
      history.push({ kind: 'user', id: `post-u${i}`, turnId: 10 + i, text: `压缩后第 ${i} 问`, createdAt: 100 + i * 2 });
      history.push({
        kind: 'text',
        id: `post-a${i}`,
        turnId: 10 + i,
        text: 'P'.repeat(6_000),
        streaming: false,
        createdAt: 101 + i * 2,
      });
    }
    const it = inject(sm, baseMeta('s1'), history);
    attachFakeAdapter(it, 's1', []);

    const created = await sm.fork('s1');

    expect(created.contextSeed).toContain('FLOOR SUMMARY PDF');
    expect(created.contextSeed!.split('FLOOR SUMMARY PDF')).toHaveLength(2);
  });

  it('★ 全量超窗拒绝时回收刚 fork 的 worktree（不留孤儿检出）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 1_000;
    const pdf = join(state.dir, 'worktree-too-big.pdf');
    writeFileSync(pdf, minimalPdf('A'.repeat(3_000)));
    const forkSpy = vi.spyOn(worktreeService, 'forkFrom').mockResolvedValue({
      worktree: { branch: 'cs/fork', entries: [] },
      warnings: [],
      pathMap: [],
    });
    const ownSpy = vi.spyOn(worktreeService, 'markOwnership').mockResolvedValue(undefined);
    const cleanupSpy = vi.spyOn(worktreeService, 'cleanup').mockResolvedValue(undefined);
    try {
      const source = baseMeta('s1', { contextWindow: 1_000, worktree: { branch: 'main', entries: [] } });
      inject(sm, source, compactedPdfHistory(pdf));

      await expect(sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } })).rejects.toThrow(/可投递上限/);
      expect(forkSpy).toHaveBeenCalled();
      expect(cleanupSpy).toHaveBeenCalled();
    } finally {
      forkSpy.mockRestore();
      ownSpy.mockRestore();
      cleanupSpy.mockRestore();
    }
  });

  it('★ resume 降级补种（seedHistoryFor）：压缩前 PDF 正文进种子，且只出现一次', async () => {
    const sm = makeSM();
    state.window = 200_000;
    const pdf = join(state.dir, 'pre-compact-resume.pdf');
    writeFileSync(pdf, minimalPdf('PRECOMPACT RESUME PDF'));
    const it = inject(
      sm,
      baseMeta('s1', { engine: 'claude', modelId: 'sonnet', contextWindow: 200_000 }),
      compactedPdfHistory(pdf),
    );

    it.onEngineEvent('s1', { type: 'session.meta', patch: { engineSessionId: 'new-id', resumeDowngraded: true } });
    const texts: string[] = [];
    attachFakeAdapter(it, 's1', texts);
    await sm.prompt('s1', '继续');

    expect(texts[0]).toContain('PRECOMPACT RESUME PDF');
    expect(texts[0]!.split('PRECOMPACT RESUME PDF')).toHaveLength(2);
  });
});

describe('contextLost 种子的文档升级（后台 + 发送前等待）', () => {
  it('★ 错误卡后立刻重发：prompt 会等升级完成，投递文本含文档提取正文', async () => {
    const sm = makeSM();
    const pdf = join(state.dir, 'ctx-resume.pdf');
    writeFileSync(pdf, 'not a pdf');
    const it = inject(sm, baseMeta('s1', { contextWindow: 200_000 }), [
      { kind: 'user', id: 'u1', turnId: 1, text: '看简历', attachments: [pdf], createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '收到', streaming: false, createdAt: 2 },
    ]);

    // 同步事件先落「只有路径」的种子（旧口径），并把升级登记进 seedInflight。
    it.onEngineEvent('s1', { type: 'session.contextLost', reason: 'test' });
    expect(it.seedInflight.has('s1')).toBe(true);

    const texts: string[] = [];
    attachFakeAdapter(it, 's1', texts);
    await sm.prompt('s1', '继续');

    // 没有 seedInflight 等待时：旧种子先被用掉 → 升级自行放弃 → 文本里只剩路径。
    expect(texts[0]).toContain('【附件 1（ctx-resume.pdf，自动提取失败）】');
    expect(texts[0]).toContain(pdf);
  });
});

describe('交接文档的两个出口（全量超窗拒绝 / 收窄不丢正文）', () => {
  it('★ 全量档文本种子含文档后超窗 → 建会话前拒绝（不发必撞窗口的种子）', async () => {
    const sm = makeSM({ kimi: { modelId: 'kimi-k2' } });
    state.window = 1_000; // textSeedFits 上界 = 窗口 × 0.75 ≈ 750 字符
    const pdf = join(state.dir, 'big-resume.pdf');
    writeFileSync(pdf, minimalPdf('A'.repeat(2_000)));
    inject(sm, baseMeta('s1'), [
      { kind: 'user', id: 'u1', turnId: 1, text: '看简历', attachments: [pdf], createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '收到', streaming: false, createdAt: 2 },
    ]);

    // 预检只量原文（几十字符，tier=ok）→ 只有「按实际种子长度补判」才能拦住它。
    await expect(sm.forkToEngine('s1', 'kimi', { handover: { mode: 'full' } })).rejects.toThrow(/可投递上限/);
  });

  it('★ 预投递闸门收窄重生成：种子仍带文档正文，不退回只路径', async () => {
    const sm = makeSM();
    state.window = 200_000; // 同步预算 = 窗口一半 = 100k
    const pdf = join(state.dir, 'shrink.pdf');
    writeFileSync(pdf, minimalPdf('SHRINK PDF'));
    const it = inject(sm, baseMeta('s1', { contextWindow: 200_000 }), [
      { kind: 'user', id: 'u1', turnId: 1, text: '看简历', attachments: [pdf], createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '收到', streaming: false, createdAt: 2 },
    ]);
    // 模拟 resume 降级 / undo 留下的旧种子：超预算 → 触发「重生成收窄」路径。
    it.sessions.get('s1')!.meta.contextSeed = 'x'.repeat(150_000);

    const texts: string[] = [];
    attachFakeAdapter(it, 's1', texts);
    await sm.prompt('s1', '继续');

    expect(texts[0]).toContain('【附件 1（shrink.pdf，已自动提取文本）】');
    expect(texts[0]).toContain('SHRINK PDF');
  });
});
