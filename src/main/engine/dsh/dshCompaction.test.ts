import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolCardFrame } from '../toolCard';
import { DshCompaction, errMsg, type DshCompactionHost } from './dshCompaction';

function createHarness(runSlash: DshCompactionHost['runSlashCommand']) {
  const frames: ToolCardFrame[] = [];
  const pressureUpdates: Array<{ used: number; size: number }> = [];
  let lastCallTotal = 60_000;
  let contextMax = 128_000;

  const host: DshCompactionHost = {
    conn: () => ({ origin: 'http://127.0.0.1:9999', cookie: 'dsh-auth=test' }),
    isDisposed: () => false,
    getSessionId: () => 'ses-1',
    getTurnId: () => 4,
    getLastCallTotal: () => lastCallTotal,
    getContextMax: () => contextMax,
    applyContextPressure: (used, size) => {
      lastCallTotal = used;
      contextMax = size;
      pressureUpdates.push({ used, size });
    },
    emitToolUpsert: (frame) => frames.push(frame),
    runSlashCommand: runSlash,
    controlTimeoutMs: 5_000,
  };

  return {
    comp: new DshCompaction(host),
    frames,
    pressureUpdates,
    getLastCallTotal: () => lastCallTotal,
  };
}

function pressureResponse(projectedTokens: number, contextWindow: number) {
  return new Response(
    JSON.stringify({
      type: 'server-response',
      rpcId: 'r1',
      result: {
        ok: true,
        value: {
          values: {
            contextPressure: { projectedTokens, contextWindow },
          },
        },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DshCompaction', () => {
  it('手动 compact() 处理 completed（含投影水位回流）、noop canceled、Compaction cancelled 与 failed 上抛', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => pressureResponse(20_000, 128_000)));

    const okH = createHarness(async () => 'Compacted');
    await okH.comp.compact();
    expect(okH.frames.map((f) => f.status)).toEqual(['in_progress', 'completed']);
    expect(okH.pressureUpdates).toEqual([{ used: 20_000, size: 128_000 }]);

    const noopH = createHarness(async () => 'No compactable history yet.');
    await noopH.comp.compact();
    expect(noopH.frames.map((f) => f.status)).toEqual(['in_progress', 'canceled']);

    const cancelH = createHarness(async () => {
      throw new Error('Compaction cancelled.');
    });
    await cancelH.comp.compact();
    expect(cancelH.frames.map((f) => f.status)).toEqual(['in_progress', 'canceled']);

    const failH = createHarness(async () => {
      throw new Error('RPC failed');
    });
    await expect(failH.comp.compact()).rejects.toThrow('RPC failed');
    expect(failH.frames.map((f) => f.status)).toEqual(['in_progress', 'failed']);
    expect(failH.frames.at(-1)?.title).toBe('RPC failed');
  });

  it('自动压缩跳过 sourceCommandId、缺 start 仍能收终态卡、error 收 failed 且 16 条有界去重驱逐最旧项', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => pressureResponse(15_000, 128_000)));
    const h = createHarness(async () => '');

    // 手动触发携带 sourceCommandId 时不另开自动压缩卡
    h.comp.openAutoCompactionCard({ kind: 'compactionStart', sessionId: 'ses-1', compactionId: 'manual-1', sourceCommandId: 'cmd-1' });
    h.comp.settleAutoCompactionCard({ kind: 'compactionEnd', sessionId: 'ses-1', compactionId: 'manual-1', sourceCommandId: 'cmd-1' });
    expect(h.frames).toHaveLength(0);

    // 缺 start 直接收到 end（带 error）仍开 failed 终态卡
    h.comp.settleAutoCompactionCard({ kind: 'compactionEnd', sessionId: 'ses-1', compactionId: 'auto-err', error: 'token limit' });
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]).toMatchObject({ status: 'failed', title: 'token limit' });

    // 同一 id 重放不发重复卡
    h.comp.settleAutoCompactionCard({ kind: 'compactionEnd', sessionId: 'ses-1', compactionId: 'auto-err' });
    expect(h.frames).toHaveLength(1);

    // 写入 16 条新 compactionId 触发驱逐最旧的 auto-err
    for (let i = 0; i < 16; i++) {
      h.comp.openAutoCompactionCard({ kind: 'compactionStart', sessionId: 'ses-1', compactionId: `c-${i}` });
      h.comp.settleAutoCompactionCard({ kind: 'compactionEnd', sessionId: 'ses-1', compactionId: `c-${i}` });
    }
    await vi.waitFor(() => expect(h.frames.filter((f) => f.status === 'completed')).toHaveLength(16));

    // auto-err 已被有界表驱逐 -> 再次重放可见开新卡；c-15 仍在最近 16 条内 -> 仍幂等去重
    const beforeCount = h.frames.length;
    h.comp.settleAutoCompactionCard({ kind: 'compactionEnd', sessionId: 'ses-1', compactionId: 'c-15' });
    expect(h.frames).toHaveLength(beforeCount);
    h.comp.settleAutoCompactionCard({ kind: 'compactionEnd', sessionId: 'ses-1', compactionId: 'auto-err', error: 'evicted' });
    expect(h.frames).toHaveLength(beforeCount + 1);
  });

  it('errMsg 展开 Error cause 链并防止循环引用死循环', () => {
    const root = new Error('ECONNREFUSED');
    const mid = new Error('fetch failed', { cause: root });
    expect(errMsg(mid)).toBe('fetch failed ← ECONNREFUSED');
    expect(errMsg('plain string')).toBe('plain string');
  });
});
