/**
 * engine 兼容性 · compact 公开管线 conformance（pi / omp / kimi）。
 *
 * 断言对象是**真实下游管线**，不是「适配器发了什么事件」：
 *   fake 传输（不 spawn）→ 真实适配器公开 `start/compact/dispose`
 *   → 真实 `foldMessages` → 真实 `ChangeTracker` → 真实 `toRemoteMessages`。
 *
 * 覆盖面（契约 349 / BP-ENG-008 / BP-ENG-001）：
 *   · 压缩进度卡的 in_progress → 终态，压缩回合以 `background/compact` 收尾且终态唯一；
 *   · 连续压缩 / 同回合两次压缩各得一张新卡（合成 id 唯一，不并进上一张）；
 *   · 压缩后上下文水位只取引擎权威值（pi `estimatedTokensAfter` / kimi `tokensAfter`），
 *     字段缺失保留原值，绝不回落到摘要调用 usage 或压缩前值；
 *   · 失败/中止不留 in_progress：omp 无回执收 `failed` 卡，pi 回合收 `error` 终态，
 *     kimi 引擎端取消归一为「未执行」中性卡并结清回合（契约 349 的不冒认成功一族）。
 *
 * electron / logger 均打桩到临时目录；不起真 CLI、不联网（kimi 走本机 fake KAP）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

const state = vi.hoisted(() => ({ userData: '' }));
const logState = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: logState,
  logDir: () => state.userData,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));
vi.mock('../../src/main/engine/dsh/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/protocol')>();
  return { ...actual, dshRpc: vi.fn() };
});
vi.mock('../../src/main/engine/dsh/resolveDsh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/resolveDsh')>();
  return { ...actual, warmDshProbe: () => undefined };
});

import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { dshRpc, type DshRpcCall } from '../../src/main/engine/dsh/protocol';
import { readClaudeControlInbound } from '../helpers/engineCompatibility/claudeControlFakeCli';
import {
  writeClaudeCompactFakeCli,
  type ClaudeCompactFakeOptions,
} from '../helpers/engineCompatibility/claudeCompactFakeCli';
import {
  readCodexInbound,
  writeCodexFakeAppServer,
} from '../helpers/engineCompatibility/codexFakeAppServer';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';
import {
  createOmpTestHarness,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';
import {
  FAKE_KAP_SESSION_ID,
  FakeKapServer,
  startKimiPublicPipeline,
  waitUntil,
  type KimiPublicPipeline,
} from '../helpers/engineCompatibility/kimiDriver';
import { OpencodeTestDriver } from '../helpers/engineCompatibility/opencodeDriver';
import { PiTestDriver } from '../helpers/engineCompatibility/piDriver';
import type {
  TranscriptOp,
  TranscriptStep,
  TranscriptTurn,
} from '../../src/main/engine/kimi/kapTranscriptTypes';

const roots: string[] = [];
const disposables: { dispose(): Promise<void> }[] = [];

let cwd = '';

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-compact-public-'));
  roots.push(root);
  state.userData = join(root, 'userData');
  cwd = join(root, 'work');
  mkdirSync(join(state.userData, 'logs'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
});

afterEach(async () => {
  for (const disposable of disposables.splice(0)) {
    await disposable.dispose().catch(() => undefined);
  }
  vi.unstubAllGlobals();
  vi.mocked(dshRpc).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

function makePi(): PiTestDriver {
  const driver = new PiTestDriver({ cwd, sessionDir: join(cwd, '.pi-sessions') });
  disposables.push(driver);
  return driver;
}

function makeOmp(): OmpTestHarness {
  const sessionDir = join(cwd, '.omp-sessions');
  mkdirSync(sessionDir, { recursive: true });
  const harness = createOmpTestHarness({ cwd, sessionDir });
  disposables.push({
    dispose: async () => {
      await harness.driver.settleChanges().catch(() => undefined);
      await harness.driver.dispose().catch(() => undefined);
    },
  });
  return harness;
}

/** kimi：本机 Fake KAP；`:compact` 路由不在内置表里，按信封形状录制。 */
async function makeKimi(): Promise<KimiPublicPipeline> {
  const server = await FakeKapServer.start({
    recordedHttp: [
      {
        method: 'POST',
        path: `/api/v1/sessions/${FAKE_KAP_SESSION_ID}:compact`,
        status: 200,
        body: { code: 0, msg: 'ok', data: {}, request_id: 'fake-compact' },
      },
    ],
  });
  const rig = await startKimiPublicPipeline({ cwd, server });
  disposables.push({ dispose: () => rig.teardown() });
  await rig.start();
  await rig.server.waitForSubscription();
  return rig;
}

/** 一个活跃主回合（turn.started 由 prompt() 本地发出；这里只补 transcript 事实）。 */
function kimiTurn(state: 'running' | 'completed', promptId: string): TranscriptTurn {
  return {
    kind: 'turn',
    turnId: 'it1',
    triggerPromptId: promptId,
    ordinal: 1,
    state,
    origin: { kind: 'user' },
    steps: [],
    startedAt: new Date().toISOString(),
    ...(state === 'completed' ? { endedAt: new Date().toISOString() } : {}),
  };
}

function kimiStep(state: 'running' | 'completed'): TranscriptStep {
  return {
    kind: 'step',
    stepId: 'it1.0',
    turnId: 'it1',
    ordinal: 0,
    state,
    frames: [],
  };
}

/** 2.5 transcript 的 compaction marker（ingress 按 marker 的 phase 合成压缩回合）。 */
function compactionMarker(
  markerId: string,
  payload: { phase: string; result?: { tokensBefore: number; tokensAfter: number } },
): TranscriptOp {
  return {
    op: 'marker.upsert',
    item: { kind: 'marker', markerId, marker: 'compaction', payload },
  };
}

describe('compact 公开管线 · pi', () => {
  it('compact：单个 background/compact 终态，水位取 estimatedTokensAfter（不是摘要 usage）', async () => {
    const driver = makePi();
    let statsReads = 0;
    driver.channel.responder = (cmd) => {
      if (cmd.type === 'compact') {
        return {
          success: true,
          data: {
            tokensBefore: 150_000,
            estimatedTokensAfter: 1_492,
            usage: { input: 900, output: 12, totalTokens: 912, cost: { total: 0.01 } },
          },
        };
      }
      if (cmd.type === 'get_session_stats') {
        statsReads += 1;
        return {
          success: true,
          data: {
            // 压缩后真实引擎的 contextUsage.tokens 为 null（refresh 不能自愈）。
            contextUsage: { tokens: statsReads === 1 ? 5_000 : null, contextWindow: 200_000 },
            cost: 0.02,
          },
        };
      }
      return undefined;
    };
    await driver.start();
    await driver.compact();

    const starts = eventsOf(driver.events, 'turn.started');
    const ends = eventsOf(driver.events, 'turn.ended');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.turnId).toBe(starts[0]!.turnId);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });

    const usage = eventsOf(driver.events, 'usage.update');
    expect(usage.at(-1)?.used).toBe(1_492);
    expect(usage.at(-1)?.used).not.toBe(912);
    // 同一口径进回合账（turn.ended.usage.contextUsed 是跨端持久化的那份）。
    expect(ends[0]?.usage?.contextUsed).toBe(1_492);

    // 压缩后队列可继续：下一条 prompt 正常起落（不滞留排队消息）。
    const next = driver.prompt('压缩后继续');
    await vi.waitFor(
      () => expect(eventsOf(driver.events, 'turn.started')).toHaveLength(2),
      { timeout: 15_000 },
    );
    driver.emitAssistantText('继续完成');
    driver.settleTurn(false);
    await next;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(2);
    expect(eventsOf(driver.events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('compact 回执缺 estimatedTokensAfter：保留原水位，不把摘要 usage 或压缩前值当占用', async () => {
    const driver = makePi();
    driver.channel.responder = (cmd) => {
      if (cmd.type === 'compact') {
        // 旧版回执：只有摘要调用 usage（totalTokens 912）与 tokensBefore，没有压缩后水位。
        return {
          success: true,
          data: { tokensBefore: 150_000, usage: { input: 900, output: 12, totalTokens: 912 } },
        };
      }
      if (cmd.type === 'get_session_stats') {
        // 恒定返回压缩前水位：本用例要证明的是「compact 缺 estimatedTokensAfter 时
        // 保留原水位」，**不能依赖适配器读 stats 的次数/时机** —— 旧写法用
        // `statsReads === 1 ? 5000 : null`，并行负载下适配器多读一次就会让期望值变 null，
        // 造成偶发假红（2026-11-10 加固）。
        return {
          success: true,
          data: { contextUsage: { tokens: 5_000, contextWindow: 200_000 }, cost: 0.02 },
        };
      }
      return undefined;
    };
    await driver.start();
    await driver.compact();

    const usage = eventsOf(driver.events, 'usage.update');
    expect(usage.at(-1)?.used).toBe(5_000);
    expect(usage.at(-1)?.used).not.toBe(912);
    expect(usage.at(-1)?.used).not.toBe(150_000);

    // 回合照常以 background/compact 收尾；压缩调用自身 usage 仍入账。
    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });
    expect(ends[0]?.usage?.inputTokens).toBe(900);
    expect(ends[0]?.usage?.contextUsed).toBe(5_000);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('compact 失败：回合以 error 收尾（无 in_progress 卡残留）且错误显性化', async () => {
    const driver = makePi();
    driver.channel.responder = (cmd) =>
      cmd.type === 'compact' ? { success: false, error: 'compact backend unavailable' } : undefined;
    await driver.start();
    await expect(driver.compact()).rejects.toThrow(/compact backend unavailable/);

    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('error');
    expect(ends[0]?.backgroundKind).toBeUndefined();
    expect(eventsOf(driver.events, 'error').some((event) => event.code === 'pi-compact-failed')).toBe(true);
    // pi 的压缩没有进度卡：失败路径更不能凭空落一张停在进行中的卡。
    expect(
      eventsOf(driver.events, 'tool.upsert').filter(
        (event) => event.toolKind === 'compact' && event.status === 'in_progress',
      ),
    ).toEqual([]);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });
});

describe('compact 公开管线 · omp', () => {
  it('compact：命令回执 → 同一张卡 in_progress → completed，压缩回合 background/compact 收尾', async () => {
    const harness = makeOmp();
    await harness.start();
    await harness.driver.compact();

    expect(harness.fake.requests.some((frame) => frame.type === 'compact')).toBe(true);
    const cards = eventsOf(harness.driver.events, 'tool.upsert').filter(
      (event) => event.toolKind === 'compact',
    );
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed']);
    // 起跑/完成必须是同一张卡（不同 id = 正文里落两张）。
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);

    const starts = eventsOf(harness.driver.events, 'turn.started');
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.turnId).toBe(starts[0]!.turnId);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });

    // 压缩后水位由紧随回执的 contextUsage 补读（回执只带 tokensBefore）。
    expect(eventsOf(harness.driver.events, 'usage.update').at(-1)?.used).toBe(2_048);

    // 压缩后队列可继续：下一条 prompt 正常起落。
    await harness.driver.prompt('压缩后继续');
    expect(eventsOf(harness.driver.events, 'turn.started')).toHaveLength(2);
    expect(eventsOf(harness.driver.events, 'turn.ended')).toHaveLength(2);
    expect(eventsOf(harness.driver.events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');

    await harness.driver.settleChanges();
    expect(harness.driver.errors).toEqual([]);
    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
  });

  it('compact 失败（传输拒绝）：卡收 failed 不留 in_progress，回合仍以 background/compact 结清', async () => {
    const harness = makeOmp();
    await harness.start();
    // 公开传输面注入失败：传输已销毁 → 压缩请求被拒（无回执 = 无完成帧）。
    await harness.fake.dispose();
    await expect(harness.driver.compact()).rejects.toThrow(/disposed/);

    const cards = eventsOf(harness.driver.events, 'tool.upsert').filter(
      (event) => event.toolKind === 'compact',
    );
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'failed']);
    expect(cards.at(-1)?.status).not.toBe('in_progress');
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);

    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });

    await harness.driver.settleChanges();
    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
  });
});

describe('compact 公开管线 · kimi（真实 KAP wire 的 compaction 帧）', () => {
  it('compaction.started/completed → 同一张卡 in_progress → completed，水位取 tokensAfter', async () => {
    const rig = await makeKimi();
    await rig.driver.compact();
    await rig.server.waitForRequest(
      (request) => request.method === 'POST' && request.path.endsWith(':compact'),
      'POST /sessions/:id:compact',
    );
    rig.server.sendReset();
    rig.server.sendOps([compactionMarker('kc-1', { phase: 'started' })]);
    await waitUntil(
      () =>
        eventsOf(rig.driver.events, 'tool.upsert').filter((event) => event.toolKind === 'compact').length > 0,
      'kimi compact card (in_progress)',
    );
    rig.server.sendOps([
      compactionMarker('kc-2', {
        phase: 'completed',
        result: { tokensBefore: 180_000, tokensAfter: 12_345 },
      }),
    ]);
    await waitUntil(
      () => eventsOf(rig.driver.events, 'turn.ended').length === 1,
      'kimi compact turn.ended',
    );

    const cards = eventsOf(rig.driver.events, 'tool.upsert').filter(
      (event) => event.toolKind === 'compact',
    );
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed']);
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);

    const ends = eventsOf(rig.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });
    const starts = eventsOf(rig.driver.events, 'turn.started');
    expect(starts).toHaveLength(1);
    expect(ends[0]!.turnId).toBe(starts[0]!.turnId);

    // 压缩后水位只认 result.tokensAfter（不是 tokensBefore）。收卡后适配器还会
    // refreshStatus 再读一次引擎真值，故断言「压缩完成帧同步出去的水位」而不是
    // 事件流最后一条。
    const usage = eventsOf(rig.driver.events, 'usage.update');
    expect(usage.some((event) => event.used === 12_345)).toBe(true);
    expect(usage.every((event) => event.used !== 180_000)).toBe(true);

    await rig.driver.settleChanges();
    expect(rig.driver.errors).toEqual([]);
    await rig.driver.dispose();
    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
  });

  it('压缩被引擎取消（无完成帧）：同一张卡收「未执行」终态，不留 in_progress 且回合结清', async () => {
    const rig = await makeKimi();
    rig.server.sendReset();
    await rig.driver.compact();
    rig.server.sendOps([compactionMarker('kx-1', { phase: 'started' })]);
    await waitUntil(
      () => eventsOf(rig.driver.events, 'tool.upsert').some((event) => event.toolKind === 'compact'),
      'kimi compact card (in_progress)',
    );
    // 引擎侧中止：只有 cancelled，没有 completed（无完成帧）。
    rig.server.sendOps([compactionMarker('kx-2', { phase: 'cancelled' })]);
    await waitUntil(() => eventsOf(rig.driver.events, 'turn.ended').length === 1, 'kimi cancelled turn.ended');
    await rig.driver.settleChanges();

    // 同一张卡被终态收口：不得停在 in_progress；文案明确「未执行」，不冒认压缩成功。
    const card = rig.driver.messages.find(
      (message) => message.kind === 'tool_call' && message.toolCallId.startsWith('kap-compact-'),
    );
    expect(card?.kind === 'tool_call' ? card.status : undefined).toBe('completed');
    expect(card?.kind === 'tool_call' ? card.toolCallId : undefined).toBe(
      eventsOf(rig.driver.events, 'tool.upsert').find((event) => event.toolKind === 'compact')?.toolCallId,
    );
    expect(card?.kind === 'tool_call' ? card.title : undefined).toContain('未执行');
    expect(eventsOf(rig.driver.events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'compact',
    });

    await rig.driver.dispose();
    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
  });

  it('连续两次压缩：各得新卡（toolCallId 不同）且各自 background/compact 收尾', async () => {
    const rig = await makeKimi();
    rig.server.sendReset();
    await rig.driver.compact();
    rig.server.sendOps([compactionMarker('kc-1', { phase: 'started' })]);
    await waitUntil(() => eventsOf(rig.driver.events, 'turn.started').length === 1, 'first compact turn');
    rig.server.sendOps([
      compactionMarker('kc-2', { phase: 'completed', result: { tokensBefore: 100, tokensAfter: 50 } }),
    ]);
    await waitUntil(() => eventsOf(rig.driver.events, 'turn.ended').length === 1, 'first compact end');

    await rig.driver.compact();
    rig.server.sendOps([compactionMarker('kc-3', { phase: 'started' })]);
    await waitUntil(() => eventsOf(rig.driver.events, 'turn.started').length === 2, 'second compact turn');
    rig.server.sendOps([
      compactionMarker('kc-4', { phase: 'completed', result: { tokensBefore: 50, tokensAfter: 20 } }),
    ]);
    await waitUntil(() => eventsOf(rig.driver.events, 'turn.ended').length === 2, 'second compact end');

    const cards = eventsOf(rig.driver.events, 'tool.upsert').filter(
      (event) => event.toolKind === 'compact',
    );
    expect(cards.map((card) => card.status)).toEqual([
      'in_progress',
      'completed',
      'in_progress',
      'completed',
    ]);
    // 两次压缩各一张卡：id 必须不同（跨回合复用会并进历史卡，BP-ENG-001）。
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(2);
    const ends = eventsOf(rig.driver.events, 'turn.ended');
    expect(ends.map((end) => end.backgroundKind)).toEqual(['compact', 'compact']);

    await rig.driver.settleChanges();
    await rig.driver.dispose();
    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
  });
});

describe('compact 公开管线 · kimi（回合内压缩）', () => {
  it('同一回合两次压缩：各得不同 toolCallId，不另起回合、不打断主回合', async () => {
    const rig = await makeKimi();
    rig.server.sendReset();
    const prompt = rig.driver.prompt('在同一回合里压缩两次');
    await rig.server.waitForPrompt();
    const promptId = rig.server.promptId;
    rig.server.sendOps([
      { op: 'turn.upsert', turn: kimiTurn('running', promptId) },
      { op: 'step.upsert', turnId: 'it1', step: kimiStep('running') },
    ]);
    await waitUntil(() => eventsOf(rig.driver.events, 'turn.started').length === 1, 'kimi main turn');

    // 第一次压缩（引擎在活跃回合内自动压缩）：无合成压缩回合，只出完成卡。
    rig.server.sendOps([compactionMarker('ic-1', { phase: 'started' })]);
    rig.server.sendOps([
      compactionMarker('ic-2', { phase: 'completed', result: { tokensBefore: 900, tokensAfter: 400 } }),
    ]);
    await waitUntil(
      () =>
        eventsOf(rig.driver.events, 'tool.upsert').filter((event) => event.toolKind === 'compact')
          .length === 1,
      'kimi in-turn compact card #1',
    );
    // 同一回合第二次压缩。
    rig.server.sendOps([compactionMarker('ic-3', { phase: 'started' })]);
    rig.server.sendOps([
      compactionMarker('ic-4', { phase: 'completed', result: { tokensBefore: 400, tokensAfter: 120 } }),
    ]);
    await waitUntil(
      () =>
        eventsOf(rig.driver.events, 'tool.upsert').filter((event) => event.toolKind === 'compact')
          .length === 2,
      'kimi in-turn compact card #2',
    );

    const cards = eventsOf(rig.driver.events, 'tool.upsert').filter(
      (event) => event.toolKind === 'compact',
    );
    expect(cards.map((card) => card.status)).toEqual(['completed', 'completed']);
    // 两次压缩 = 两张卡（合成 id 唯一，BP-ENG-001）。
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(2);
    // 压缩没有另起回合：主回合仍是唯一那个，且尚未收尾。
    expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
    expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(0);

    rig.server.sendOps([
      { op: 'step.upsert', turnId: 'it1', step: kimiStep('completed') },
      { op: 'turn.upsert', turn: kimiTurn('completed', promptId) },
    ]);
    await prompt;

    const ends = eventsOf(rig.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('end_turn');
    await rig.driver.settleChanges();
    await rig.driver.dispose();
    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
  });
});

// ---------------------------------------------------------------- dsh

const dshCalls: Array<{ endpoint: string; args: Record<string, unknown> }> = [];

function installDshRpc(
  reply: { matched: boolean; ok?: boolean; text?: string } = { matched: true, ok: true, text: 'Compacted 42 history items (~120000 tokens).' },
  pressure: { projectedTokens: number; contextWindow: number } | null = {
    projectedTokens: 14_554,
    contextWindow: 1_000_000,
  },
): void {
  dshCalls.length = 0;
  vi.mocked(dshRpc).mockImplementation(async (_conn, endpoint, args): Promise<DshRpcCall> => {
    dshCalls.push({ endpoint, args });
    switch (endpoint) {
      case 'session/create':
        return { ok: true, value: { sessionId: 'dsh-compact-session' } };
      case 'session/modelCatalog':
        return { ok: true, value: { groups: [] } };
      case 'agentPresets/list':
        return { ok: true, value: { presets: [] } };
      case 'commands/list':
      case 'pluginManager/listBundles':
        return { ok: true, value: [] };
      case 'commands/execute':
        return reply.matched
          ? {
              ok: true,
              value: {
                commandId: 'cmd-compact',
                result: { kind: reply.ok === false ? 'error' : 'success', text: reply.text },
              },
            }
          : { ok: true, value: {} };
      case 'session/projections':
        return pressure
          ? { ok: true, value: { asOfSeq: 1, values: { contextPressure: pressure } } }
          : { ok: true, value: { values: {} } };
      default:
        return { ok: true, value: undefined };
    }
  });
}

function makeDsh(): DshTestDriver {
  const driver = new DshTestDriver({ sessionId: 'dsh-compact-session', cwd });
  disposables.push(driver);
  return driver;
}

async function feedDshUsage(driver: DshTestDriver, total: number): Promise<void> {
  driver.pushWire({
    type: 'assistant-stream',
    frame: {
      type: 'chunk',
      attemptId: 'dsh-usage-attempt',
      revision: 1,
      index: 0,
      time: 1,
      chunk: {
        type: 'usage',
        usage: {
          inputTokens: total,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
      },
    },
  });
}

function dshCompactCards(driver: DshTestDriver): Array<Extract<EngineEvent, { type: 'tool.upsert' }>> {
  return driver.events.filter(
    (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
      event.type === 'tool.upsert' && event.toolKind === 'compact',
  );
}

describe('compact 公开管线 · dsh（命令回执 + 投影水位）', () => {
  it('compact：同一张卡 in_progress → completed，水位取 session/projections 的压缩后占用', async () => {
    installDshRpc();
    const driver = makeDsh();
    await driver.start();
    await feedDshUsage(driver, 249_896);
    await driver.compact();

    const executedLines = dshCalls
      .filter((call) => call.endpoint === 'commands/execute')
      .map((call) => call.args.line);
    expect(executedLines).toContain('/compact');

    const cards = dshCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed']);
    // 合成 id 必须走 syntheticCardId（随机 UUID），两帧同号配对。
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);
    expect(cards[0]?.toolCallId).toMatch(/^compact-[0-9a-f-]{36}$/);
    expect(cards.at(-1)?.title).toContain('250k');
    expect(cards.at(-1)?.title).toContain('14.6k');

    expect(eventsOf(driver.events, 'usage.update').at(-1)?.used).toBe(14_554);
    // dsh 的手动压缩是阻塞式斜杠命令：没有 background 回合可收（不得硬造 turn 帧）。
    expect(eventsOf(driver.events, 'turn.started')).toEqual([]);
    expect(eventsOf(driver.events, 'turn.ended')).toEqual([]);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('投影读不到压缩后水位：completed 卡只报前值，usage 保留原占用（不伪造成 0）', async () => {
    installDshRpc(undefined, null);
    const driver = makeDsh();
    await driver.start();
    await feedDshUsage(driver, 249_896);
    await driver.compact();

    const cards = dshCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed']);
    // 压缩前值仍在，压缩后栏位如实未知（不写 0、不写释放量）。
    expect(cards.at(-1)?.title).toContain('250k');
    expect(cards.at(-1)?.title).not.toContain('→');
    const usage = eventsOf(driver.events, 'usage.update');
    expect(usage.at(-1)?.used).toBe(249_896);
    expect(usage.some((event) => event.used === 0)).toBe(false);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('引擎拒绝（busy/未挂载）：卡收 failed、原样上抛，不留 in_progress', async () => {
    installDshRpc({
      matched: true,
      ok: false,
      text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.',
    });
    const driver = makeDsh();
    await driver.start();
    await expect(driver.compact()).rejects.toThrow(/active compaction/);

    const cards = dshCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'failed']);
    // 进行态是合法的事件历史，但末帧必须是终态（不留转圈卡）。
    expect(cards.at(-1)?.status).toBe('failed');
    expect(cards.some((card) => card.status === 'completed')).toBe(false);
    expect(cards.at(-1)?.title).toContain('active compaction');

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('回合内自动压缩：卡成对收口，主回合只有一个 end_turn 终态，之后可继续发问', async () => {
    installDshRpc();
    const driver = makeDsh();
    await driver.start();

    const first = driver.prompt('先做一轮工作');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1), { timeout: 15_000 });
    await feedDshUsage(driver, 249_896);
    driver.pushWire({
      type: 'event',
      event: { type: 'compaction/start', seq: 1, time: 1, data: { compactionId: 'auto-1' } },
    });
    expect(dshCompactCards(driver).map((card) => card.status)).toEqual(['in_progress']);
    driver.pushWire({
      type: 'event',
      event: { type: 'compaction/end', seq: 2, time: 2, data: { compactionId: 'auto-1' } },
    });
    await vi.waitFor(
      () => expect(dshCompactCards(driver).map((card) => card.status)).toEqual(['in_progress', 'completed']),
      { timeout: 15_000 },
    );
    driver.pushTurnEnd('completed');
    await first;
    await driver.settleChanges();

    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('end_turn');
    const cards = dshCompactCards(driver);
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);
    expect(eventsOf(driver.events, 'usage.update').at(-1)?.used).toBe(14_554);

    // 压缩后引擎可继续发问：第二个回合正常起落。
    const second = driver.prompt('压缩后继续');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.started')).toHaveLength(2), { timeout: 15_000 });
    driver.pushTurnEnd('completed');
    await second;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(2);
    expect(eventsOf(driver.events, 'turn.ended').every((event) => event.stopReason === 'end_turn')).toBe(true);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });
});

// ---------------------------------------------------------------- opencode

function makeOpencode(): OpencodeTestDriver {
  const driver = new OpencodeTestDriver({ cwd });
  disposables.push(driver);
  return driver;
}

function opencodeCompactCards(driver: OpencodeTestDriver): Array<Extract<EngineEvent, { type: 'tool.upsert' }>> {
  return driver.events.filter(
    (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
      event.type === 'tool.upsert' && event.toolKind === 'compact',
  );
}

describe('compact 公开管线 · opencode（v2 compaction 事件族）', () => {
  it('compact() + compaction.started/ended：同一张卡成对收口，压缩后 contextUsed 不伪造（→ ?）', async () => {
    const driver = makeOpencode();
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();
    // 压缩前一步的真实占用（五桶）。
    driver.pushEvent('session.step.ended', {
      tokens: { input: 249_896, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });

    await driver.compact();
    expect(driver.http.calls.some((call) => call.path === `/api/session/${driver.sessionId}/compact`)).toBe(true);
    expect(opencodeCompactCards(driver).map((card) => card.status)).toEqual(['in_progress']);

    driver.pushEvent('session.compaction.started', { reason: 'manual' });
    expect(opencodeCompactCards(driver)).toHaveLength(1);
    driver.pushEvent('session.compaction.ended', {
      reason: 'manual',
      tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    await vi.waitFor(
      () => expect(opencodeCompactCards(driver).map((card) => card.status)).toEqual(['in_progress', 'completed']),
      { timeout: 15_000 },
    );

    const cards = opencodeCompactCards(driver);
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);
    expect(cards[0]?.toolCallId).toMatch(/^compact-[0-9a-f-]{36}$/);
    // engine 在 compaction.ended 里没有压缩后水位字段：卡面诚实显示未知，
    // 绝不回落压缩前值或摘要调用用量。
    // 详细水位在 content.text（卡面标题只是「已压缩上下文」）。
    const detail = cards.at(-1)?.content?.text ?? '';
    expect(detail).toContain('249896');
    expect(detail).toContain('→ ?');
    // 手动压缩是异步 Inbox 项：没有回合包络（不得硬造 turn）。
    expect(eventsOf(driver.events, 'turn.started')).toEqual([]);
    expect(eventsOf(driver.events, 'turn.ended')).toEqual([]);

    // 压缩后回合可继续；下一个 step 的逐步值才是新的权威水位。
    const prompt = driver.prompt('压缩后继续');
    await vi.waitFor(
      () => expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1),
      { timeout: 15_000 },
    );
    driver.pushText('继续完成');
    driver.pushEvent('session.step.ended', {
      tokens: { input: 10_000, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(driver.events, 'turn.ended')[0]?.stopReason).toBe('end_turn');
    expect(eventsOf(driver.events, 'usage.update').at(-1)?.used).toBe(10_020);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('引擎自发压缩：恰好一条 background/compact 终态，卡 in_progress → completed', async () => {
    const driver = makeOpencode();
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();

    driver.pushEvent('session.execution.started');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1), { timeout: 15_000 });
    driver.pushEvent('session.compaction.started', { reason: 'auto' });
    driver.pushEvent('session.compaction.ended', {
      reason: 'auto',
      tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1), { timeout: 15_000 });

    const cards = opencodeCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed']);
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);
    expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1);
    expect(eventsOf(driver.events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'compact',
    });

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('压缩失败（自发回合）：卡收 failed，回合仍以 background/compact 唯一终态结清', async () => {
    const driver = makeOpencode();
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();

    driver.pushEvent('session.execution.started');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1), { timeout: 15_000 });
    driver.pushEvent('session.compaction.started', { reason: 'auto' });
    driver.pushEvent('session.compaction.failed', { reason: 'auto', error: { message: 'no room' } });
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1), { timeout: 15_000 });

    const cards = opencodeCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'failed']);
    expect(cards.some((card) => card.status === 'completed')).toBe(false);
    expect(eventsOf(driver.events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'compact',
    });

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('连续两次手动压缩各得新卡（合成 id 唯一，不并进上一张）', async () => {
    const driver = makeOpencode();
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();

    for (let index = 0; index < 2; index += 1) {
      await driver.compact();
      driver.pushEvent('session.compaction.started', { reason: 'manual' });
      driver.pushEvent('session.compaction.ended', {
        reason: 'manual',
        tokens: { input: 10 + index, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      });
    }
    await vi.waitFor(
      () => expect(opencodeCompactCards(driver).filter((card) => card.status === 'completed')).toHaveLength(2),
      { timeout: 15_000 },
    );

    const cards = opencodeCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed', 'in_progress', 'completed']);
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(2);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- claude

function makeClaudeCompact(options: ClaudeCompactFakeOptions = {}): {
  fake: ReturnType<typeof writeClaudeCompactFakeCli>;
  driver: EngineTestDriver;
} {
  const fake = writeClaudeCompactFakeCli(cwd, options);
  const source = createEngineEventSource();
  const adapter = new ClaudeAdapter(
    { cwd, cliEntry: fake.cliEntry, permissionMode: 'default', turnTimeoutMin: 0 },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'claude',
    sessionId: 'claude-compact',
    cwd,
    eventSource: source,
  });
  disposables.push(driver);
  return { fake, driver };
}

function claudeCompactCards(driver: EngineTestDriver): Array<Extract<EngineEvent, { type: 'tool.upsert' }>> {
  return driver.events.filter(
    (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
      event.type === 'tool.upsert' && event.toolKind === 'compact',
  );
}

describe('compact 公开管线 · claude（生产 spawn 的真实假 CLI）', () => {
  it('compact：卡 in_progress → completed（同一合成 id），水位取 compact_metadata.post_tokens，background/compact 单一终态', async () => {
    const { fake, driver } = makeClaudeCompact({ mode: 'success', preTokens: 249_896, postTokens: 14_554 });
    await driver.start();
    await driver.compact();

    const sent = readClaudeControlInbound(fake.inboundPath).filter((frame) => frame.type === 'user');
    expect(sent).toHaveLength(1);
    const content = sent[0]?.message?.content;
    expect(content).toEqual([{ type: 'text', text: '/compact' }]);

    const cards = claudeCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed']);
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);
    expect(cards[0]?.toolCallId).toMatch(/^compact-[0-9a-f-]{36}$/);
    expect(cards.at(-1)?.title).toContain('250k');
    expect(cards.at(-1)?.title).toContain('14.6k');

    const starts = eventsOf(driver.events, 'turn.started');
    const ends = eventsOf(driver.events, 'turn.ended');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.turnId).toBe(starts[0]?.turnId);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });
    expect(eventsOf(driver.events, 'usage.update').at(-1)?.used).toBe(14_554);
    expect(eventsOf(driver.events, 'usage.update').some((event) => event.used === 249_896)).toBe(false);

    // 卡折叠后仍是同一张终态卡（不是停在 in_progress 的历史卡）。
    const folded = driver.messages.find(
      (message) => message.kind === 'tool_call' && message.toolCallId === cards[0]?.toolCallId,
    );
    expect(folded?.kind === 'tool_call' ? folded.status : undefined).toBe('completed');

    // 压缩回合后队列可继续：下一个普通 prompt 正常起落。
    const next = driver.prompt('压缩后继续');
    await next;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(2);
    expect(eventsOf(driver.events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('状态帧 compact_result:failed：卡收 failed、不留 in_progress，回合仍以 background/compact 唯一终态收尾', async () => {
    const { driver } = makeClaudeCompact({ mode: 'failed-status' });
    await driver.start();
    await driver.compact();

    const cards = claudeCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'failed']);
    expect(cards.at(-1)?.status).toBe('failed');
    expect(cards.some((card) => card.status === 'completed')).toBe(false);
    expect(cards.at(-1)?.title).toBe('上下文压缩失败');
    // 回合正常闭合（引擎失败后照发 success result）；不得额外造 error 事件。
    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });
    expect(eventsOf(driver.events, 'error')).toEqual([]);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('缺完成帧（只有 compacting + result）：回合收尾兜底成 canceled「未发生压缩」，不冒认成功', async () => {
    const { driver } = makeClaudeCompact({ mode: 'missing-boundary' });
    await driver.start();
    await driver.compact();

    const cards = claudeCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'canceled']);
    expect(cards.at(-1)?.title).toBe('未发生压缩');
    expect(cards.some((card) => card.status === 'completed')).toBe(false);
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(driver.events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'compact',
    });

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('连续两次压缩：各得新卡（合成 id 唯一，不并进历史卡）', async () => {
    const { driver } = makeClaudeCompact({ mode: 'success' });
    await driver.start();
    await driver.compact();
    await driver.compact();

    const cards = claudeCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual([
      'in_progress',
      'completed',
      'in_progress',
      'completed',
    ]);
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(2);
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(2);
    expect(eventsOf(driver.events, 'turn.ended').every((event) => event.backgroundKind === 'compact')).toBe(true);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- codex

function makeCodexCompact(): {
  fake: ReturnType<typeof writeCodexFakeAppServer>;
  driver: EngineTestDriver;
} {
  const fake = writeCodexFakeAppServer(cwd, {
    usage: { before: 900_000, task: 601, after: 10_500, window: 1_000_000 },
  });
  const source = createEngineEventSource();
  const adapter = new CodexAdapter(
    {
      cwd,
      cliEntry: fake.cliEntry,
      modelId: 'gpt-fake-a',
      permissionMode: 'default',
      turnTimeoutMin: 0,
    },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'codex',
    sessionId: 'codex-compact',
    cwd,
    eventSource: source,
    modelId: 'gpt-fake-a',
  });
  disposables.push(driver);
  return { fake, driver };
}

function codexCompactCards(driver: EngineTestDriver): Array<Extract<EngineEvent, { type: 'tool.upsert' }>> {
  return driver.events.filter(
    (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
      event.type === 'tool.upsert' && event.toolKind === 'compact',
  );
}

async function waitForCodexCompactCard(driver: EngineTestDriver): Promise<void> {
  await vi.waitFor(
    () => expect(codexCompactCards(driver).some((card) => card.status === 'in_progress')).toBe(true),
    { timeout: 15_000 },
  );
}

describe('compact 公开管线 · codex（契约 413：ContextCompaction item 生命周期）', () => {
  it('item/started → in_progress、item/completed → completed；回合唯一 background/compact，卡面 after 取下一个 tokenUsage 真值', async () => {
    const { fake, driver } = makeCodexCompact();
    await driver.start();
    await driver.compact();
    await waitForCodexCompactCard(driver);

    const inbound = readCodexInbound(fake.inboundPath);
    expect(inbound.some((frame) => frame.method === 'thread/compact/start')).toBe(true);

    writeFileSync(fake.compactionEndPath, 'completed', 'utf8');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1), { timeout: 15_000 });
    await vi.waitFor(
      () => expect(codexCompactCards(driver).at(-1)?.status).toBe('completed'),
      { timeout: 15_000 },
    );
    // 压缩后的 tokenUsage 帧（after）在 turn/completed 之后到达，卡面据此回填真实释放量。
    await vi.waitFor(
      () => expect(eventsOf(driver.events, 'usage.update').at(-1)?.used).toBe(10_500),
      { timeout: 15_000 },
    );

    const cards = codexCompactCards(driver);
    // 完成帧发简单完成卡；压缩后的 tokenUsage 帧再以同一 id 回填「X → Y · 释放」。
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed', 'completed']);
    // ContextCompaction 的 id 是引擎原生 item id（非合成），所有帧同号配对。
    expect(new Set(cards.map((card) => card.toolCallId)).size).toBe(1);
    expect(cards[0]?.toolCallId).toBe('compact-item-1');
    expect(cards.at(-1)?.title).toContain('900k');
    expect(cards.at(-1)?.title).toContain('10.5k');
    // 压缩任务自身的 601 绝不能当 before 或 after。
    expect(cards.at(-1)?.title).not.toContain('601');

    const starts = eventsOf(driver.events, 'turn.started');
    const ends = eventsOf(driver.events, 'turn.ended');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.turnId).toBe(starts[0]?.turnId);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });

    // 压缩回合自身的摘要调用用量不得写成持久化的 contextUsed：压缩后真值未知时
    // 保留压缩前水位（BP-ENG-008 的「缺失保留原值」口径）。
    expect(ends[0]?.usage?.contextUsed).not.toBe(601);
    expect(ends[0]?.usage?.contextUsed).toBe(900_000);

    // 压缩后队列可继续：下一条 prompt 正常起落。
    const next = driver.prompt('压缩后继续');
    await vi.waitFor(
      () => expect(readCodexInbound(fake.inboundPath).filter((frame) => frame.method === 'turn/start')).toHaveLength(1),
      { timeout: 15_000 },
    );
    writeFileSync(fake.finishPath, '1', 'utf8');
    await next;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(2);
    expect(eventsOf(driver.events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('压缩回合失败（无完成帧）：兜底 failed 卡，不留 in_progress，终态唯一', async () => {
    const { fake, driver } = makeCodexCompact();
    await driver.start();
    await driver.compact();
    await waitForCodexCompactCard(driver);

    writeFileSync(fake.compactionEndPath, 'failed', 'utf8');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1), { timeout: 15_000 });

    const cards = codexCompactCards(driver);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'failed']);
    expect(cards.at(-1)?.title).toContain('上下文压缩失败');
    expect(cards.some((card) => card.status === 'completed')).toBe(false);
    expect(eventsOf(driver.events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'compact',
    });

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('缺 item/completed 但有成功 turn/completed：回合收尾兜底 completed（卡不停在转圈）', async () => {
    const { fake, driver } = makeCodexCompact();
    await driver.start();
    await driver.compact();
    await waitForCodexCompactCard(driver);

    writeFileSync(fake.compactionEndPath, 'omit', 'utf8');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1), { timeout: 15_000 });
    await vi.waitFor(
      () => expect(codexCompactCards(driver).at(-1)?.status).toBe('completed'),
      { timeout: 15_000 },
    );

    const cards = codexCompactCards(driver);
    expect(cards.at(-1)?.title).toContain('已压缩上下文');
    expect(cards.at(-1)?.status).toBe('completed');
    expect(cards.some((card) => card.status === 'failed' || card.status === 'canceled')).toBe(false);
    expect(eventsOf(driver.events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'compact',
    });

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('连续两次压缩：引擎 item id 不同 → 两张卡、两条 background/compact 终态', async () => {
    const { fake, driver } = makeCodexCompact();
    await driver.start();

    await driver.compact();
    await waitForCodexCompactCard(driver);
    writeFileSync(fake.compactionEndPath, 'completed', 'utf8');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1), { timeout: 15_000 });

    await driver.compact();
    await vi.waitFor(
      () => expect(codexCompactCards(driver).filter((card) => card.status === 'in_progress')).toHaveLength(2),
      { timeout: 15_000 },
    );
    writeFileSync(fake.compactionEndPath, 'completed', 'utf8');
    await vi.waitFor(() => expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(2), { timeout: 15_000 });

    const cards = codexCompactCards(driver);
    const byCard = new Map<string, string[]>();
    for (const card of cards) {
      const statuses = byCard.get(card.toolCallId) ?? [];
      statuses.push(String(card.status));
      byCard.set(card.toolCallId, statuses);
    }
    // 两轮压缩 = 两张卡（原生 item id 不同）；每张都从 in_progress 收口到 completed。
    // 第二轮 before 已是第一轮压缩后的水位，after 相同 → 不产生「释放量」回填帧。
    expect(byCard.size).toBe(2);
    for (const statuses of byCard.values()) {
      expect(statuses[0]).toBe('in_progress');
      expect(statuses.at(-1)).toBe('completed');
      expect(statuses).not.toContain('failed');
    }
    expect(eventsOf(driver.events, 'turn.ended').every((event) => event.backgroundKind === 'compact')).toBe(true);

    await driver.dispose();
    expect(driver.finalize().violations).toEqual([]);
  });
});
