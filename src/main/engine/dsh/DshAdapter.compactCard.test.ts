/**
 * DshAdapter 压缩卡回归 —— 2026-11-05 用户报障「dsh 引擎点压缩时，对话里不显示压缩卡」。
 *
 * 根因：`/compact` 是**阻塞式**斜杠命令（RPC 返回即压缩结束），`compaction/*` 事件是
 * log-only（服务端明确 no surfaceOp），适配器此前的 `compact()` 只发命令 + 补读水位，
 * **一帧卡都不出** —— 用户在对话流里看不到任何压缩记录（只有输入框浮层的转圈）。
 *
 * 本文件按 wire 面打桩（`commands/execute` / `session/projections`），覆盖四条出口：
 *   · 成功 → in_progress → completed（before/after 取上下文水位，标题与其它引擎同构）；
 *   · noop（`No compactable history yet.`）→ canceled「未发生压缩」，绝不冒认成功；
 *   · 引擎侧取消（`Compaction cancelled.`）→ canceled，且**不上抛**（不是故障）；
 *   · 失败 → failed（引擎原文进 title）+ 原样上抛（UI 仍要有可见错误）。
 * 另加一条「压缩后水位读不到」：completed 卡只报前值、绝不编造释放量（契约 349）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// compatAudit / logger 顶层 import electron 的 `app`（审计与日志的落盘根）。本文件不验落盘，
// 给个指向临时目录的最小桩即可（同 DshAdapter.command.test.ts）。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

beforeAll(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'dsh-compact-card-'));
});
afterAll(() => {
  if (state.dir) rmSync(state.dir, { recursive: true, force: true });
});

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import type { DshNormalizedEvent } from './protocol';

type ToolUpsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const cardsOf = (events: EngineEvent[]): ToolUpsert[] =>
  events.filter(
    (e): e is ToolUpsert => e.type === 'tool.upsert' && (e as { toolKind?: string }).toolKind === 'compact',
  );

interface Harness {
  adapter: DshAdapter;
  events: EngineEvent[];
  lines: string[];
  /** 直灌归一化事件（follow 流/重连补档的真实入口；自动压缩的卡只能由事件驱动）。 */
  feed(evt: DshNormalizedEvent): void;
}

/**
 * @param reply `commands/execute` 的回执形态：
 *   matched=false → 未注册（`ok:true` 且无 result）；ok=false → 引擎拒绝（kind:'error'）。
 * @param pressure `/compact` 之后 `session/projections` 应答的 contextPressure
 *   （wire 原形：`projectedTokens` / `contextWindow`）。
 */
function makeDsh(
  reply: { matched: boolean; ok?: boolean; text?: string },
  pressure: { projectedTokens?: number; pressureTokens?: number; contextWindow?: number } = {},
): Harness {
  const lines: string[] = [];
  const events: EngineEvent[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body ?? '{}')) as {
      rpcId?: string;
      method?: string;
      payload?: { args?: { line?: string } };
    };
    const envelope = (result: unknown): Response =>
      new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId ?? 'x', result }), { status: 200 });
    switch (req.method) {
      case 'commands/execute': {
        if (typeof req.payload?.args?.line === 'string') lines.push(req.payload.args.line);
        const result = reply.matched
          ? {
              ok: true,
              value: {
                commandId: 'c1',
                result: { kind: reply.ok === false ? 'error' : 'success', text: reply.text },
              },
            }
          : { ok: true };
        return envelope(result);
      }
      // 压缩后的权威水位（压缩卡「压缩后」读数的唯一来源）。
      case 'session/projections':
        return envelope({ ok: true, value: { asOfSeq: 9, values: { contextPressure: pressure } } });
      case 'commands/list':
        return envelope({ ok: true, value: [] });
      default:
        return envelope({ ok: true, value: {} });
    }
  });
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    {
      conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
      onCatalogSignal: () => () => {},
      subscribeSubagent: () => () => undefined,
    } as never,
    (e) => events.push(e),
  );
  // 压缩前水位：一次真实调用的计量（`lastCallTotal` 即 Ring 上的占用读数）。
  const onEvent = (adapter as unknown as { onEvent(e: DshNormalizedEvent): void }).onEvent.bind(adapter);
  onEvent({
    kind: 'usage',
    sessionId: 'ses1',
    usage: { input: 249_896, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  });
  return { adapter, events, lines, feed: onEvent };
}

afterEach(() => vi.unstubAllGlobals());

describe('DshAdapter · 手动压缩卡（/compact 的进度与结果）', () => {
  it('★ 成功：先出 in_progress、收 completed（同 id 配对；before → after 取真实水位）', async () => {
    const h = makeDsh(
      { matched: true, ok: true, text: 'Compacted 42 history items (~120000 tokens).' },
      { projectedTokens: 14_554, contextWindow: 1_000_000 },
    );
    await expect(h.adapter.compact()).resolves.toBeUndefined();
    expect(h.lines).toEqual(['/compact']);

    const cards = cardsOf(h.events);
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'completed']);
    // 同一张卡：两帧必须是同一个 toolCallId（不同 id = 正文里落两张卡）。
    expect(new Set(cards.map((c) => c.toolCallId)).size).toBe(1);
    // 标题与 claude / omp / opencode 同一 `formatCompactionTitle` 形态。
    expect(cards.at(-1)?.title).toBe('已压缩上下文：250k (25.0%) → 14.6k (1.5%) · 释放 235k (23.5%)');
    // 水位回流：压缩后 usage.update 必须发（环不能停在压缩前读数）。
    const usage = h.events.filter((e) => e.type === 'usage.update');
    expect(usage.at(-1)).toMatchObject({ used: 14_554, size: 1_000_000 });
  });

  it('★ noop：无可压缩历史 → canceled「未发生压缩」，不冒认成功', async () => {
    const h = makeDsh({ matched: true, ok: true, text: 'No compactable history yet.' });
    await expect(h.adapter.compact()).resolves.toBeUndefined();
    const cards = cardsOf(h.events);
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'canceled']);
    expect(cards.at(-1)?.title).toBe('未发生压缩');
    expect(cards.some((c) => c.status === 'completed')).toBe(false);
  });

  it('★ 引擎侧取消（Compaction cancelled.）→ canceled 且不上抛（不是故障）', async () => {
    const h = makeDsh({ matched: true, ok: false, text: 'Compaction cancelled.' });
    await expect(h.adapter.compact()).resolves.toBeUndefined();
    const cards = cardsOf(h.events);
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'canceled']);
    expect(cards.at(-1)?.title).toBe('已中止压缩上下文');
  });

  it('★ 失败（busy / 未注册）：failed 卡原文进 title，并原样上抛', async () => {
    const busyText =
      'Compaction is unavailable because this process has an active compaction, or the agent is not idle.';
    const h = makeDsh({ matched: true, ok: false, text: busyText });
    await expect(h.adapter.compact()).rejects.toThrow(/active compaction/);
    const cards = cardsOf(h.events);
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'failed']);
    expect(cards.at(-1)?.title).toBe(busyText);

    // 未注册（minimal preset 未挂载 command-compact）同样收失败卡，不是静默。
    const miss = makeDsh({ matched: false });
    await expect(miss.adapter.compact()).rejects.toThrow(/未挂载 \/compact|no \/compact/);
    expect(cardsOf(miss.events).map((c) => c.status)).toEqual(['in_progress', 'failed']);
  });

  it('★ 压缩后水位读不到：completed 只报前值，绝不编造释放量', async () => {
    const h = makeDsh({ matched: true, ok: true, text: 'Compacted 3 history items (~900 tokens).' }, {});
    await expect(h.adapter.compact()).resolves.toBeUndefined();
    const cards = cardsOf(h.events);
    expect(cards.at(-1)?.status).toBe('completed');
    expect(cards.at(-1)?.title).toBe('已压缩上下文（压缩前 250k tokens）');
    expect(cards.at(-1)?.title).not.toContain('释放');
  });
});

describe('DshAdapter · 自动压缩卡（compaction/start|end，无 RPC 回执面）', () => {
  it('★ 自动压缩：start 出「正在自动压缩…」、end 收 completed（isAuto 前缀）', async () => {
    const h = makeDsh({ matched: true }, { projectedTokens: 14_554, contextWindow: 1_000_000 });
    h.feed({ kind: 'compactionStart', sessionId: 'ses1', compactionId: 'automatic-1' });
    expect(cardsOf(h.events).map((c) => c.status)).toEqual(['in_progress']);
    expect(cardsOf(h.events)[0]!.title).toBe('正在自动压缩上下文…');

    h.feed({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'automatic-1' });
    await vi.waitFor(() => expect(cardsOf(h.events).map((c) => c.status)).toEqual(['in_progress', 'completed']));
    const cards = cardsOf(h.events);
    // 同一张卡：两帧必须同 id（不同 id = 正文里落两张）。
    expect(new Set(cards.map((c) => c.toolCallId)).size).toBe(1);
    expect(cards.at(-1)!.title).toBe('已自动压缩上下文：250k (25.0%) → 14.6k (1.5%) · 释放 235k (23.5%)');
  });

  it('★ 手动 /compact 的事件（带 sourceCommandId）不建卡 —— 卡由命令回执路径收，避免双卡', () => {
    const h = makeDsh({ matched: true });
    h.feed({ kind: 'compactionStart', sessionId: 'ses1', compactionId: 'compact-1', sourceCommandId: 'cmd-7' });
    h.feed({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'compact-1', sourceCommandId: 'cmd-7' });
    expect(cardsOf(h.events)).toHaveLength(0);
  });

  it('★ end 带 error → failed 卡，引擎原文进 title（不冒认成功）', () => {
    const h = makeDsh({ matched: true });
    h.feed({ kind: 'compactionStart', sessionId: 'ses1', compactionId: 'c9' });
    h.feed({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'c9', error: 'This operation was aborted' });
    const cards = cardsOf(h.events);
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'failed']);
    expect(cards.at(-1)!.title).toBe('This operation was aborted');
  });

  it('★ 重连补档重复投递同一条 end：不再补第二张卡', async () => {
    const h = makeDsh({ matched: true }, { projectedTokens: 1_000, contextWindow: 1_000_000 });
    h.feed({ kind: 'compactionStart', sessionId: 'ses1', compactionId: 'c1' });
    h.feed({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'c1' });
    await vi.waitFor(() => expect(cardsOf(h.events).filter((c) => c.status === 'completed')).toHaveLength(1));
    h.feed({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'c1' });
    expect(cardsOf(h.events)).toHaveLength(2);
  });

  it('★ 缺 start（流从压缩中途开始）也补一张终态卡，不静默', async () => {
    const h = makeDsh({ matched: true }, { projectedTokens: 1_000, contextWindow: 1_000_000 });
    h.feed({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'c2' });
    await vi.waitFor(() => expect(cardsOf(h.events).map((c) => c.status)).toEqual(['completed']));
  });

  it('★ 斜杠菜单/手输 /compact 与按钮同卡面（不是只有一条回执公告）', async () => {
    const h = makeDsh(
      { matched: true, ok: true, text: 'Compacted 2 history items (~10 tokens).' },
      { projectedTokens: 1_000, contextWindow: 1_000_000 },
    );
    await h.adapter.command('compact', '');
    expect(h.lines).toEqual(['/compact']);
    expect(cardsOf(h.events).map((c) => c.status)).toEqual(['in_progress', 'completed']);
    // 卡面就是结果面：不再额外投一条 system.notice 重复播报。
    expect(h.events.filter((e) => e.type === 'system.notice')).toHaveLength(0);
  });
});
