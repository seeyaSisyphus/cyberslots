/**
 * 原生交接「回落文本种子」的可投递性闸门（C4 / I7 / I8）回归锚点。
 *
 * 背景：2026-10-23 起原生超窗（**超过模型窗口本身**）不再在切换前拒绝（切后由
 * 行条兜底），于是 `forkToEngineInner` 的「原生 encode/materialize 失败 → 回落
 * 文本种子」路径第一次在真实场景可达。回落的是**一条消息**，装不下就必然发不出去：
 *   - 早闸用 `plan.seedChars`（不含图片转写的下界）先挡明显装不下的；
 *   - 含图历史在**实际**种子生成后再按 `seedText.length` 补判一次（转写描述
 *     会占同一预算）。
 *
 * W3 裁决后 band `(0.75W,W]` 仍拒绝，所以「native over 且回落成功」在真实链路
 * 不可达（>W 的原生估算必然伴随 ≥W 的文本量或大量图片）；本套件覆盖：
 *   T4a  native ok + 2 图 → 实际种子装得下 → 回落成功且 contextSeed ≤ 可用窗口；
 *   T4b  native over + 8 图（文本很小）→ 早闸过、实际种子超限 → 抛「含图历史…」；
 *   T4c  native over + 8 图 + 大文本 → 早闸直接拒绝（不白跑转写）。
 * 变异：删掉实际种子补判 → T4b 红；早闸改回 plan.estTokens → T4b 先抛早闸文案而红
 *（T4c 两条都会抛同一文案，故 T4c 只锁「早闸存在」；删掉早闸 → T4c 红）。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', window: 0 }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./modelContextWindow')>();
  return { ...actual, resolveModelContextWindow: async () => state.window };
});
// 文件级假 codec 挂在 kimi 名下（真注册表没有 kimi codec）：available=true、
// encode 必抛 → 走「原生失败回落文本种子」支路。
vi.mock('./codec', async (importOriginal) => {
  const real = await importOriginal<typeof import('./codec')>();
  const fake = {
    engine: 'kimi' as const,
    capability: { images: false, toolTurns: true, note: '测试用文件级 codec（encode 必失败）' },
    available: () => true,
    encode: () => {
      throw new Error('encode boom');
    },
    materialize: () => '',
  };
  return { ...real, codecFor: (engine: string) => (engine === 'kimi' ? fake : real.codecFor(engine as never)) };
});

import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-native-over-'));
  dirs.push(state.dir);
  // logger/compatAudit 会往 <userData>/logs 写；不建目录会在收尾打 ENOENT 噪音。
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  state.window = 10_000; // 可用窗口 = 7,500
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: { kimi: { modelId: 'kimi-k2' } },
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
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
  } as SessionMeta;
}

function seedMessages(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  const store = (sm as unknown as { messageStore: { append: (s: string, m: UnifiedMessage) => void } }).messageStore;
  for (const m of messages) store.append(id, m);
}

/** n 张图 + 指定长度的 ASCII 正文（正文决定下界，转写描述决定实际种子）。 */
function historyWithImages(chars: number, images: number): UnifiedMessage[] {
  const attachments = Array.from({ length: images }, (_, i) => `/tmp/native-over-${i}.png`);
  return [
    { kind: 'user', id: 'u1', turnId: 1, text: '看这些图', attachments, createdAt: 1 },
    { kind: 'text', id: 'a1', turnId: 1, text: 'x'.repeat(chars), streaming: false, createdAt: 2 },
  ];
}

/** 每张图 1,200 字描述（与 SEED_IMAGE_DESC_CAP 同量级）。 */
function spyTranscribe(sm: SessionManager, images: number): void {
  const out = new Map<string, { ok: boolean; text: string }>();
  for (let i = 0; i < images; i++) out.set(`/tmp/native-over-${i}.png`, { ok: true, text: '图'.repeat(1_200) });
  vi.spyOn(
    sm as unknown as {
      transcribeHistoryImagesFor: (...a: unknown[]) => Promise<Map<string, { ok: boolean; text: string }>>;
    },
    'transcribeHistoryImagesFor',
  ).mockResolvedValue(out);
}

function injectSource(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, 'claude'),
    adapter: undefined,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  });
  seedMessages(sm, id, messages);
}

describe('原生交接失败回落文本种子：实际种子可投递性（C4）', () => {
  it('T4a native ok + 2 图：实际种子（含转写描述）装得下 → 回落成功且 contextSeed ≤ 可用窗口', async () => {
    const sm = makeSM();
    injectSource(sm, 's1', historyWithImages(4_500, 2));
    spyTranscribe(sm, 2);

    const created = await sm.forkToEngine('s1', 'kimi');
    expect(created.id).not.toBe('s1');
    expect(created.contextSeed).toBeDefined();
    // 可用窗口 = 10k * 0.75 = 7,500；4.5k 正文 + 2*1.2k 描述仍在窗内。
    expect(created.contextSeed!.length).toBeLessThanOrEqual(7_500);
    expect(created.contextSeed).toContain('图'.repeat(1_200));
    // 回落的是文本种子：占用种子必须按实际种子量，而不是原生估算。
    expect(created.branchSeedTokens).toBe(created.contextSeed!.length);
  });

  it('T4b native over + 8 图（文本很小）：早闸过、实际种子超限 → 抛「含图历史」且不建会话', async () => {
    const sm = makeSM();
    // 8 图 × 1600 = 12.8k tokens > 10k 窗口（真 native over，放行）；
    // 文本下界只有 100 字符 → 早闸过；8 × 1,200 描述 → 实际种子 > 7,500。
    injectSource(sm, 's1', historyWithImages(100, 8));
    spyTranscribe(sm, 8);
    const before = (sm as unknown as { sessions: Map<string, unknown> }).sessions.size;

    await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/含图历史/);
    expect((sm as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(before);
  });

  it('T4c native over + 8 图 + 大文本：早闸按文本下界直接拒绝（不白跑图片转写）', async () => {
    const sm = makeSM();
    // 文本 8,000 字符 > 7,500 可用窗口 → 早闸拒绝；转写甚至不该开始。
    injectSource(sm, 's1', historyWithImages(8_000, 8));
    spyTranscribe(sm, 8);
    const before = (sm as unknown as { sessions: Map<string, unknown> }).sessions.size;

    await expect(sm.forkToEngine('s1', 'kimi')).rejects.toThrow(/全量文本种子超过可投递上限/);
    expect((sm as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(before);
  });
});
