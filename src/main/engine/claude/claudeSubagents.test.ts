import { mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { foldMessages } from '@shared/messageFold';
import type { EngineEvent, UnifiedMessage } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { ClaudeOutputPoller, OUTPUT_POLL_CHUNK_BYTES, OUTPUT_POLL_MAX_LINE_CHARS } from './claudeOutputPoller';
import { ClaudeSubagents } from './claudeSubagents';

function setup(opts?: { supportsForwardSubagentText?: boolean }) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  const finishTurn = vi.fn();
  let lastActivityAt = 0;
  let disposed = false;
  const subagents = new ClaudeSubagents({
    toolCards: kernel.toolCards,
    getSessionId: () => 'sess-1',
    getTurnId: () => 2,
    isDisposed: () => disposed,
    isTurnActive: () => true,
    hasInFlightForegroundWork: () => false,
    getLastActivityAt: () => lastActivityAt,
    getLastUsage: () => undefined,
    tryHandleMonitorNotification: () => false,
    cancelOpenMonitorCards: () => {},
    countAliveMonitors: () => 0,
    emitBackgroundStatus: (status) => events.push({ type: 'background.status', ...status }),
    ...(opts?.supportsForwardSubagentText !== undefined
      ? { supportsForwardSubagentText: () => opts.supportsForwardSubagentText! }
      : {}),
    finishTurn,
  });
  return {
    subagents,
    events,
    finishTurn,
    setLastActivityAt: (t: number) => {
      lastActivityAt = t;
    },
    setDisposed: (v: boolean) => {
      disposed = v;
    },
  };
}

describe('ClaudeSubagents', () => {
  it('sniffs background tasks, merges held usage, and settles subagent card on task_notification', () => {
    const { subagents, events } = setup();
    subagents.subagentCard('tu-1');
    subagents.sniffBackgroundToolUse('tu-1', 'Agent', { run_in_background: true }, 'Audit logs');
    expect(subagents.hasBackgroundPending()).toBe(true);

    subagents.asyncTaskIds.add('tu-1');
    subagents.taskIdToToolUse.set('task-1', 'tu-1');
    subagents.accumulateHeldResult({ inputTokens: 100, outputTokens: 20, apiCalls: 1 }, 500);

    subagents.handleTaskNotification({
      subtype: 'task_notification',
      taskId: 'task-1',
      status: 'completed',
      summary: 'Found 2 issues',
      totalTokens: 120,
      toolUses: 3,
      durationMs: 450,
    });
    const settled = events.find((e) => e.type === 'tool.upsert' && e.toolCallId === 'tu-1' && e.status === 'completed');
    expect(settled).toBeDefined();
    expect(subagents.closedSubagentToolUses.get('tu-1')?.stats).toEqual({
      totalTokens: 120,
      totalToolUseCount: 3,
      totalDurationMs: 450,
    });
    expect(subagents.bg.pending).toBe(1);

    const merged = subagents.mergeHeldUsage({ inputTokens: 10, outputTokens: 5, apiCalls: 1 }, 200);
    expect(merged.durationMs).toBe(700);
    expect(merged.usage?.apiCalls).toBe(2);
  });

  it('triggers agent settle fallback after silent idle window when turnHeld', () => {
    vi.useFakeTimers();
    try {
      const { subagents, finishTurn, setLastActivityAt } = setup();
      setLastActivityAt(Date.now());
      subagents.turnHeld = true;
      subagents.armAgentSettleFallback();
      vi.advanceTimersByTime(15_000);
      expect(finishTurn).toHaveBeenCalledWith('end_turn', undefined, undefined, undefined);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ClaudeSubagents output polling & fallback isolation', () => {
  const dirs: string[] = [];
  const tempFile = (name: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-claude-poll-'));
    dirs.push(dir);
    return join(dir, name);
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('启用 --forward-subagent-text 时彻底跳过 .output 文件轮询', () => {
    const { subagents } = setup({ supportsForwardSubagentText: true });
    const file = tempFile('agent.output');
    writeFileSync(file, '{"type":"api-request"}\n');
    subagents.subagentCard('tu-fwd');
    subagents.startOutputPolling('tu-fwd', file);
    expect(subagents.isOutputPolling('tu-fwd')).toBe(false);
  });

  it('旧 CLI JSONL 白名单过滤 api-request/attachment/user/data-URI，仅提取 assistant 文本与工具名', async () => {
    const { subagents } = setup({ supportsForwardSubagentText: false });
    const file = tempFile('agent.jsonl');
    const hugeBase64 = `data:image/png;base64,${'A'.repeat(200)}`;
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'api-request-start', payload: 'x' }),
        JSON.stringify([{ type: 'user', message: { content: [{ type: 'text', text: 'array prompt secret' }] } }]),
        JSON.stringify('bare-json-primitive-secret'),
        'bare-non-brace-fragment-after-jsonl-lock',
        JSON.stringify({ type: 'attachment', content: hugeBase64 }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'raw prompt secret' }] } }),
        '{truncated-json-line',
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: hugeBase64 },
              { type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } },
              { type: 'text', text: 'Filtered clean text' },
            ],
          },
        }),
      ].join('\n') + '\n',
    );

    const card = subagents.subagentCard('tu-poll');
    subagents.startOutputPolling('tu-poll', file);
    await subagents.pollOutputFile('tu-poll');
    subagents.stopOutputPolling('tu-poll');

    expect(card.tail).toEqual(['↳ Read', 'Filtered clean text']);
    expect(card.fallbackChunks.join('').trim()).toBe('Filtered clean text');
    expect(card.tail.join('\n')).not.toContain('api-request');
    expect(card.tail.join('\n')).not.toContain('array prompt secret');
    expect(card.tail.join('\n')).not.toContain('bare-json-primitive-secret');
    expect(card.tail.join('\n')).not.toContain('bare-non-brace-fragment');
    expect(card.tail.join('\n')).not.toContain('raw prompt secret');
    expect(card.tail.join('\n')).not.toContain('truncated-json-line');
  });

  it('无 .jsonl 后缀文件遇到首行 JSON 数组即锁定 JSONL 模式并拒绝数组/原始值绕过', async () => {
    const { subagents } = setup({ supportsForwardSubagentText: false });
    const file = tempFile('agent.output');
    writeFileSync(
      file,
      [
        JSON.stringify([{ type: 'user', message: { content: [{ type: 'text', text: 'ARRAY_LEAK' }] } }]),
        JSON.stringify('STRING_LEAK'),
        'UNESCAPED_FRAGMENT_AFTER_LOCK',
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'SAFE_ASSISTANT' }] } }),
      ].join('\n') + '\n',
    );
    const card = subagents.subagentCard('tu-arr');
    subagents.startOutputPolling('tu-arr', file);
    await subagents.stopAndDrainOutputPolling('tu-arr');
    expect(card.tail).toEqual(['SAFE_ASSISTANT']);

    const primFile = tempFile('primitive-first.output');
    writeFileSync(
      primFile,
      [
        JSON.stringify('RAW_PRIMITIVE_LEAK'),
        'null',
        'true',
        '12345',
        'CORRUPT_FRAGMENT_AFTER_PRIMITIVE_LOCK',
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'SAFE_AFTER_PRIMITIVE' }] } }),
      ].join('\n') + '\n',
    );
    const primCard = subagents.subagentCard('tu-prim');
    subagents.startOutputPolling('tu-prim', primFile);
    await subagents.stopAndDrainOutputPolling('tu-prim');
    expect(primCard.tail).toEqual(['SAFE_AFTER_PRIMITIVE']);
  });

  it('跨 256KB 分块边界劈开的多字节 UTF-8 与无换行末尾由 stopAndDrain 完整恢复，支持截断回卷', async () => {
    const { subagents } = setup({ supportsForwardSubagentText: false });
    const file = tempFile('utf8-split.output');
    // 前置短行 + 新行让 3 字节汉字「中」恰好跨过 OUTPUT_POLL_CHUNK_BYTES (256KB) 读块边界，且单行保持在 MAX_LINE_CHARS 以内
    const line1 = `${'a'.repeat(150_000)}\n`;
    const pad2 = 'b'.repeat(OUTPUT_POLL_CHUNK_BYTES - line1.length - 1);
    writeFileSync(file, `${line1}${pad2}中文边界\n最后一行无换行`);

    const card = subagents.subagentCard('tu-utf8');
    subagents.startOutputPolling('tu-utf8', file);
    await subagents.stopAndDrainOutputPolling('tu-utf8');

    expect(card.tail.at(-2)?.endsWith('中文边界')).toBe(true);
    expect(card.tail.at(-2)).not.toContain('\uFFFD');
    expect(card.tail.at(-1)).toBe('最后一行无换行');

    // 文件截断重建后可从 offset 0 恢复读取
    subagents.startOutputPolling('tu-trunc', file);
    const card2 = subagents.subagentCard('tu-trunc');
    await subagents.pollOutputFile('tu-trunc');
    truncateSync(file, 0);
    appendFileSync(file, 'after truncate\n');
    await subagents.stopAndDrainOutputPolling('tu-trunc');
    expect(card2.tail.at(-1)).toBe('after truncate');

    // 同 inode 截断后重写至大于原 offset 的长度 → tailAnchor 校验失配自动回卷到 0
    subagents.startOutputPolling('tu-regrow', file);
    const card3 = subagents.subagentCard('tu-regrow');
    truncateSync(file, 0);
    writeFileSync(file, 'initial-alpha-line\n');
    await subagents.pollOutputFile('tu-regrow');
    expect(card3.tail).toEqual(['initial-alpha-line']);

    truncateSync(file, 0);
    writeFileSync(file, 'rewritten-header-that-is-much-longer-than-alpha\n');
    await subagents.stopAndDrainOutputPolling('tu-regrow');
    expect(card3.tail).toEqual(['rewritten-header-that-is-much-longer-than-alpha']);
    expect(card3.events.map((e) => e.title)).toEqual(['rewritten-header-that-is-much-longer-than-alpha']);
    expect(card3.fallbackChunks.join('').trim()).toBe('rewritten-header-that-is-much-longer-than-alpha');

    // 验证经 foldMessages 折叠后的持久状态同样被 tailReset 清掉旧值，且 inode 替换后 drain 读取完整新文件
    const { subagents: sbFold, events: evFold } = setup({ supportsForwardSubagentText: false });
    const foldFile = tempFile('fold-reset.output');
    writeFileSync(foldFile, 'OLD_STALE\n');
    sbFold.subagentCard('tu-fold');
    sbFold.startOutputPolling('tu-fold', foldFile);
    await sbFold.pollOutputFile('tu-fold');

    const altFile = tempFile('fold-reset-new.output');
    const bigNewBody = `${'N'.repeat(300_000)}\nNEW_END`;
    writeFileSync(altFile, `NEW_AUTHORITATIVE\n${bigNewBody}\n`);
    renameSync(altFile, foldFile);
    await sbFold.stopAndDrainOutputPolling('tu-fold');

    let msgs: UnifiedMessage[] = [];
    const ctx = { turnId: 2, newId: (() => { let n = 0; return () => `m-${++n}`; })(), now: () => 1 };
    for (const ev of evFold) msgs = foldMessages(msgs, ev, ctx);
    const taskMsg = msgs.find((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call');
    expect(taskMsg?.content?.progress?.tail).toEqual(['NEW_AUTHORITATIVE', 'NEW_END']);
    expect(taskMsg?.content?.progress?.events?.map((e) => e.title)).toEqual(['NEW_AUTHORITATIVE', 'NEW_END']);
    expect(taskMsg?.content?.progress?.line).toBe('NEW_END');

    // 回卷后新文件无有效记录（仅 JSONL 噪声/空文件）再终态结算：旧 tail/events/progress.line 须全部清零
    const { subagents: sbEmpty, events: evEmpty } = setup({ supportsForwardSubagentText: false });
    const emptyResetFile = tempFile('fold-reset-empty.jsonl');
    writeFileSync(
      emptyResetFile,
      `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OLD_STALE' }] } })}\n`,
    );
    sbEmpty.subagentCard('tu-fold-empty');
    sbEmpty.asyncTaskIds.add('tu-fold-empty');
    sbEmpty.taskIdToToolUse.set('t-fold-empty', 'tu-fold-empty');
    sbEmpty.bgTaskToolUses.add('tu-fold-empty');
    sbEmpty.startOutputPolling('tu-fold-empty', emptyResetFile);
    await sbEmpty.pollOutputFile('tu-fold-empty');

    writeFileSync(emptyResetFile, `${JSON.stringify({ type: 'api-request', payload: 'noise-only' })}\n`);
    sbEmpty.handleTaskNotification({
      subtype: 'task_notification',
      taskId: 't-fold-empty',
      status: 'completed',
    });

    await vi.waitFor(() => {
      const done = evEmpty.find(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolCallId === 'tu-fold-empty' && e.status === 'completed',
      );
      expect(done).toBeDefined();
    });
    let emptyMsgs: UnifiedMessage[] = [];
    for (const ev of evEmpty) emptyMsgs = foldMessages(emptyMsgs, ev, ctx);
    const settledEmpty = emptyMsgs.find((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call');
    expect(settledEmpty?.content?.progress?.tail).toEqual([]);
    expect(settledEmpty?.content?.progress?.events).toEqual([]);
    expect(settledEmpty?.content?.progress?.line).toBeUndefined();
    expect(settledEmpty?.content?.progress && 'line' in settledEmpty.content.progress).toBe(false);
    expect(settledEmpty?.content?.progress && 'tailReset' in settledEmpty.content.progress).toBe(false);
    expect(settledEmpty?.content?.progress && 'tailMode' in settledEmpty.content.progress).toBe(false);

    // 回卷后无新有效记录 → cancelOpenSubagentCards：cancel-all 不得把旧 line 复写回折叠态
    const { subagents: sbCancel, events: evCancel } = setup({ supportsForwardSubagentText: false });
    const cancelResetFile = tempFile('fold-reset-cancel.jsonl');
    writeFileSync(
      cancelResetFile,
      `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OLD_STALE' }] } })}\n`,
    );
    sbCancel.subagentCard('tu-fold-cancel');
    sbCancel.asyncTaskIds.add('tu-fold-cancel');
    sbCancel.taskIdToToolUse.set('t-fold-cancel', 'tu-fold-cancel');
    sbCancel.bgTaskToolUses.add('tu-fold-cancel');
    sbCancel.startOutputPolling('tu-fold-cancel', cancelResetFile);
    await sbCancel.pollOutputFile('tu-fold-cancel');

    writeFileSync(cancelResetFile, `${JSON.stringify({ type: 'api-request', payload: 'noise-only' })}\n`);
    await sbCancel.pollOutputFile('tu-fold-cancel');
    sbCancel.cancelOpenSubagentCards();

    let cancelMsgs: UnifiedMessage[] = [];
    for (const ev of evCancel) cancelMsgs = foldMessages(cancelMsgs, ev, ctx);
    const canceledEmpty = cancelMsgs.find((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call');
    expect(canceledEmpty?.status).toBe('canceled');
    expect(canceledEmpty?.content?.progress?.tail).toEqual([]);
    expect(canceledEmpty?.content?.progress?.events).toEqual([]);
    expect(canceledEmpty?.content?.progress?.line).toBeUndefined();
    expect(canceledEmpty?.content?.progress && 'line' in canceledEmpty.content.progress).toBe(false);
    expect(canceledEmpty?.content?.progress && 'tailReset' in canceledEmpty.content.progress).toBe(false);
    expect(canceledEmpty?.content?.progress && 'tailMode' in canceledEmpty.content.progress).toBe(false);
  });

  it('超长单行（> OUTPUT_POLL_MAX_LINE_CHARS）只丢弃非 assistant 噪声行，>256KiB 合法 assistant 结果全文保留', async () => {
    const file = tempFile('oversized.jsonl');
    const oversizedUser = `{"type":"user","huge":"${'x'.repeat(OUTPUT_POLL_MAX_LINE_CHARS + 1024)}"}\n`;
    const largeAssistantText = `ASST_HEAD_${'y'.repeat(OUTPUT_POLL_MAX_LINE_CHARS + 20_000)}_ASST_TAIL`;
    const validLargeAssistant = `${JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: largeAssistantText }] },
    })}\n`;
    const nextLine = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'recovered line' }] } })}\n`;
    writeFileSync(file, oversizedUser + validLargeAssistant + nextLine);

    const records: string[] = [];
    const poller = new ClaudeOutputPoller({
      isDisposed: () => false,
      onRecord: (_id, rec) => records.push(rec.text),
    });
    poller.start('tu-big', file);
    await poller.stopAndDrain('tu-big');
    expect(records).toEqual([largeAssistantText, 'recovered line']);
  });

  it('inFlight 单飞防重入与 stop 后 generation 作废（不重复读取、不回灌旧轮内容）', async () => {
    const file = tempFile('race.output');
    writeFileSync(file, 'line-1\n');
    const seen: string[] = [];
    const poller = new ClaudeOutputPoller({
      isDisposed: () => false,
      onRecord: (_id, rec) => seen.push(rec.text),
    });
    poller.start('tu-r', file);
    const p1 = poller.pollOnce('tu-r');
    const p2 = poller.pollOnce('tu-r');
    await Promise.all([p1, p2]);
    expect(seen).toEqual(['line-1']);

    poller.stop('tu-r', false);
    appendFileSync(file, 'line-after-stop\n');
    await poller.pollOnce('tu-r');
    expect(seen).toEqual(['line-1']);

    // 在途 read 尚未 resolve 时触发 stop + 同 id 重启 → 旧轮次必须彻底作废不串写
    const fileA = tempFile('inflight-a.output');
    const fileB = tempFile('inflight-b.output');
    const chunkA = Array.from({ length: 12 }, (_, i) => `FROM_A_${i}_${'x'.repeat(200_000)}`).join('\n') + '\n';
    writeFileSync(fileA, chunkA);
    writeFileSync(fileB, 'FROM_B_CLEAN\n');
    const raceSeen: string[] = [];
    const racePoller = new ClaudeOutputPoller({
      isDisposed: () => false,
      onRecord: (_id, rec) => raceSeen.push(rec.text),
    });
    racePoller.start('tu-race', fileA);
    const stalePoll = racePoller.pollOnce('tu-race');
    // 不等待 stalePoll 完成，立即 stop 并用同 toolUseId 启动 fileB
    racePoller.stop('tu-race', false);
    racePoller.start('tu-race', fileB);
    await stalePoll;
    await racePoller.stopAndDrain('tu-race');
    expect(raceSeen).toEqual(['FROM_B_CLEAN']);
  });

  it('契约 512：progress.line 单一写者粘滞，forward 到来后停轮询且后续 poll 不得覆盖', async () => {
    const { subagents } = setup({ supportsForwardSubagentText: false });
    const file = tempFile('plain.output');
    writeFileSync(file, 'poll step 1\n');

    const card = subagents.subagentCard('tu-sticky');
    subagents.startOutputPolling('tu-sticky', file);
    await subagents.pollOutputFile('tu-sticky');
    expect(card.tail).toEqual(['poll step 1']);
    expect(subagents.isOutputPolling('tu-sticky')).toBe(true);

    // 原生 forward 接管 → 立即停用轮询
    subagents.pushSubagentLine('tu-sticky', 'forward step 1\n', false, 'text', { kind: 'text', title: 'forward step 1', ts: 1 }, 'forward');
    expect(subagents.isOutputPolling('tu-sticky')).toBe(false);

    // 即便滞后回调试图用 poll 写入也必须被拒
    subagents.pushSubagentLine('tu-sticky', 'stale poll\n', false, 'text', { kind: 'text', title: 'stale poll', ts: 2 }, 'poll');
    expect(card.tail).toEqual(['poll step 1', 'forward step 1']);
    expect(card.fallbackChunks.join('')).not.toContain('stale poll');
  });

  it('card 已有 engineSummary 时直接释放 fallbackChunks 不多余拼接；无 summary 时完整回退', () => {
    const { subagents, events } = setup();
    const cardA = subagents.subagentCard('tu-a');
    subagents.asyncTaskIds.add('tu-a');
    subagents.taskIdToToolUse.set('ta', 'tu-a');
    subagents.pushSubagentLine('tu-a', 'chunk-1 ', false, 'text');
    subagents.pushSubagentLine('tu-a', 'chunk-2', false, 'text');
    subagents.handleTaskNotification({ subtype: 'task_notification', taskId: 'ta', status: 'completed', summary: 'authoritative' });
    expect(cardA.fallbackChunks).toEqual([]);
    const closedA = events.find(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === 'tu-a' && e.status === 'completed',
    );
    expect(closedA?.content?.text).toBe('authoritative');

    subagents.subagentCard('tu-b');
    subagents.asyncTaskIds.add('tu-b');
    subagents.taskIdToToolUse.set('tb', 'tu-b');
    subagents.pushSubagentLine('tu-b', 'fallback-part-1 ', false, 'text');
    subagents.pushSubagentLine('tu-b', 'fallback-part-2', false, 'text');
    subagents.handleTaskNotification({ subtype: 'task_notification', taskId: 'tb', status: 'completed' });
    const closedB = events.find(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === 'tu-b' && e.status === 'completed',
    );
    expect(closedB?.content?.text).toBe('fallback-part-1 fallback-part-2');
  });

  it('旧 CLI 终态 task_notification 不带 summary 时自动 drain 剩余 >1MiB .jsonl 尾部至 EOF', async () => {
    const { subagents, events } = setup({ supportsForwardSubagentText: false });
    const file = tempFile('drain-eof.jsonl');
    writeFileSync(file, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'PART_1\n' }] } })}\n`);

    subagents.subagentCard('tu-drain');
    subagents.asyncTaskIds.add('tu-drain');
    subagents.taskIdToToolUse.set('t-drain', 'tu-drain');
    subagents.bgTaskToolUses.add('tu-drain');
    subagents.startOutputPolling('tu-drain', file);
    await subagents.pollOutputFile('tu-drain');

    // 在下一拍轮询前写入 > 1.5 MiB api-request 噪声 + 无换行最终 assistant 句
    const bigNoise = Array.from({ length: 8 }, () =>
      JSON.stringify({ type: 'api-request', payload: 'Z'.repeat(200_000) }),
    ).join('\n');
    appendFileSync(
      file,
      `${bigNoise}\n${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'FINAL_EOF_RECOVERED' }] } })}`,
    );

    subagents.handleTaskNotification({
      subtype: 'task_notification',
      taskId: 't-drain',
      status: 'completed',
    });

    await vi.waitFor(() => {
      const closed = events.find(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolCallId === 'tu-drain' && e.status === 'completed',
      );
      expect(closed).toBeDefined();
      expect(closed?.content?.text).toContain('PART_1');
      expect(closed?.content?.text).toContain('FINAL_EOF_RECOVERED');
    });
  });
});
