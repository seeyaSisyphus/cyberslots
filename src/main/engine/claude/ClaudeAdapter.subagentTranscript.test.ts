/**
 * ClaudeAdapter 子代理过程流（transcript）回归单测：
 *  ① 转录事件随行携带真实进度行 —— 空 line 会把卡内实时进度行冲成空白（渲染层
 *     progress 是浅合并覆盖语义，而转录事件频率远高于进度行 300ms 节流）；
 *  ② 流式 delta 与完整 assistant 块双通道并存时正文不翻倍（防展开区双显）；
 *  ③ 未见 delta 时完整块仍是唯一来源（2.1.x --forward-subagent-text 回归锚点）；
 *  ④ 正文续写走尾沿节流（防每 delta 重发全文的 O(n²) IPC/落盘放大）且**正文不截断**；
 *  ⑤ 收卡前兑现尾沿（终态不丢最后一段正文）。
 * 不落真实子进程：直调私有 handleLine 驱动事件流。
 */
import { dirname, join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ClaudeAdapter } from './ClaudeAdapter';
import { ClaudeOutputPoller } from './claudeOutputPoller';
import { resetClaudeProbeCache } from './resolveClaude';

/**
 * 旧刀口的**字面量**锚点（常量已在 2026-09-23 去截断时删除）：
 *   · `LEGACY_TEXT_MAX` = 旧的正文条目上限 8KB；
 *   · `LEGACY_TASK_PROMPT_MAX` = 旧的任务书上限 64KB。
 * 用例刻意用字面量跨过它们 —— 旧刀口复活即红，守卫力不依赖已删常量。
 */
const LEGACY_TEXT_MAX = 8 * 1024;
const LEGACY_TASK_PROMPT_MAX = 65536;

type Json = Record<string, unknown>;

type StreamHandle = { handleLine(line: string): void };

function makeAdapter(opts?: { cliEntry?: string }): { adapter: ClaudeAdapter; as: StreamHandle; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', ...(opts?.cliEntry ? { cliEntry: opts.cliEntry } : {}) }, (e) => events.push(e));
  return { adapter, as: { handleLine: (raw) => adapter.ingestStreamLine(raw) }, events };
}

type Upsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const line = (ev: Json) => JSON.stringify(ev);
const cardUpserts = (events: EngineEvent[], toolCallId = 'task-1'): Upsert[] =>
  events.filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === toolCallId);
/** 带转录增量的 upsert。 */
const transcriptEmits = (events: EngineEvent[]): Upsert[] =>
  cardUpserts(events).filter((e) => (e.content?.progress?.transcript?.length ?? 0) > 0);
/** 按 seq 合并正文条目（与渲染层 chatStore.mergeSubagentTranscript 同口径）。 */
const mergedTranscript = (events: EngineEvent[]): string => {
  const at = new Map<number, { kind: string; text: string }>();
  for (const e of transcriptEmits(events)) {
    for (const entry of e.content?.progress?.transcript ?? []) at.set(entry.seq, { kind: entry.kind, text: entry.text ?? '' });
  }
  return [...at.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => v.kind === 'text' || v.kind === 'think')
    .map(([, v]) => v.text)
    .join('');
};

/** 主线程 Task tool_use 开卡（后续 parent_tool_use_id 转发事件的聚卡锚点）。 */
const openCard = (as: StreamHandle) =>
  as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码' } }] } }));

/** 子代理流式正文 delta（stream_event 转发通道）。 */
const textDelta = (as: StreamHandle, text: string) =>
  as.handleLine(line({ type: 'stream_event', parent_tool_use_id: 'task-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }));

/** 子代理完整 assistant 正文块（--forward-subagent-text 转发通道）。 */
const completeText = (as: StreamHandle, text: string) =>
  as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'task-1', message: { role: 'assistant', content: [{ type: 'text', text }] } }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ClaudeAdapter 子代理转录：进度行随行 / 防双显 / 尾沿节流', () => {
  it('转录事件携带真实进度行（绝不把卡内实时进度行冲成空白）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    textDelta(as, '正在读取 SessionManager.ts');
    const emits = transcriptEmits(events);
    expect(emits.length).toBeGreaterThan(0);
    expect(emits.every((e) => e.content?.progress?.line === '正在读取 SessionManager.ts')).toBe(true);
    await adapter.dispose();
  });

  it('delta 与完整块双通道并存：展开区正文不翻倍', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    textDelta(as, 'HELLO ');
    textDelta(as, 'WORLD');
    // 双通道并存的 CLI 版本：同一份正文再以完整 assistant 块转发一次。
    completeText(as, 'HELLO WORLD');
    await sleep(400); // 尾沿节流窗口兑现
    expect(mergedTranscript(events)).toBe('HELLO WORLD');
    await adapter.dispose();
  });

  it('未见 delta 时完整块仍是唯一来源（--forward-subagent-text 回归锚点）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    completeText(as, '只有完整块');
    await sleep(400);
    expect(mergedTranscript(events)).toBe('只有完整块');
    await adapter.dispose();
  });

  it('正文续写尾沿节流 + 正文不截断（防 O(n²) 下发；12KB 正文逐字全量）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    for (let i = 0; i < 30; i += 1) textDelta(as, 'x'.repeat(400));
    // 逐 delta 直发 = 30 条；节流后只剩首帧 + 窗口尾沿。
    expect(transcriptEmits(events).length).toBeLessThan(8);
    await sleep(400);
    const merged = mergedTranscript(events);
    // 30 × 400 = 12000 字逐字全量 —— 跨过旧上限（8KB）且**不得**出现省略号。
    expect(merged.length).toBe(30 * 400);
    expect(merged.length).toBeGreaterThan(LEGACY_TEXT_MAX);
    expect(merged).not.toContain('…');
    expect(merged).toBe('x'.repeat(30 * 400));
    // 尾沿发的是卡内最新全文（绝非调度时抓的旧快照）。
    expect(transcriptEmits(events).at(-1)?.content?.progress?.transcript?.[0]?.text).toBe(merged);
    await adapter.dispose();
  });

  it('Task/Agent 派发入参 prompt → 卡内容任务书字段（description 之外的完整任务书）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(
      line({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码', prompt: '  审计 SessionManager 的重试链  ', subagent_type: 'Explore' } },
          ],
        },
      }),
    );
    const up = cardUpserts(events).find((e) => e.toolKind === 'task');
    expect(up?.content?.taskPrompt).toBe('审计 SessionManager 的重试链');
    expect(up?.content?.taskPromptTruncated).toBe(false);
    // 类别徽标数据源 = input.subagent_type（派发帧即落，不等收卡）。
    expect(up?.content?.subagent?.agentType).toBe('Explore');
    await adapter.dispose();
  });

  it('空 / 非字符串 prompt 不产任务书字段；>64KB 任务书全文随行且标记为假', async () => {
    const { adapter, as, events } = makeAdapter();
    // 空 prompt：任务书字段缺省（卡片展开区宁可缺字段也不要空一块）。
    as.handleLine(
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Agent', input: { description: '审计', prompt: '   ' } }] } }),
    );
    expect(cardUpserts(events).find((e) => e.toolKind === 'task')?.content).toBeUndefined();

    // 不计大小全文保留（2026-09-23 用户要求：任务书是下游 AI 的行动依据，截断即
    // 无据可依）—— 哨兵跨过旧上限（TASK_PROMPT_MAX = 64KB）落在头/中/尾，
    // 200KB+ 正文逐字对账，标记恒为 false（旧口径 truncateMiddle 已废）。
    const long = `HEAD哨兵${'x'.repeat(LEGACY_TASK_PROMPT_MAX)}MID哨兵${'y'.repeat(140 * 1024)}TAIL哨兵`;
    as.handleLine(
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-2', name: 'Task', input: { description: '长任务', prompt: long } }] } }),
    );
    const kept = events
      .filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === 'task-2')
      .find((e) => e.toolKind === 'task');
    expect(kept?.content?.taskPromptTruncated).toBe(false);
    expect(kept?.content?.taskPrompt).toBe(long);
    expect(kept!.content!.taskPrompt!.length).toBeGreaterThan(200 * 1024);
    expect(kept?.content?.taskPrompt).toContain('HEAD哨兵');
    expect(kept?.content?.taskPrompt).toContain('MID哨兵');
    expect(kept?.content?.taskPrompt).toContain('TAIL哨兵');
    expect(kept?.content?.taskPrompt).not.toContain('已截断');
    await adapter.dispose();
  });

  it('收卡前兑现尾沿：终态不丢最后一段正文', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    textDelta(as, 'A'.repeat(200)); // 结构路径立发
    textDelta(as, 'B'); // 领先沿立发（距上次兑现超窗）
    textDelta(as, 'TAILMARK'); // 落在节流窗口内 —— 只能靠 flush 兑现
    expect(mergedTranscript(events)).not.toContain('TAILMARK');
    // Task 的 tool_result：终态延迟兑现，但尾沿必须立即随 flush 出。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: 'DONE' }] } }));
    expect(mergedTranscript(events)).toContain('TAILMARK');
    await sleep(560); // SUBAGENT_CLOSE_DELAY_MS
    expect(cardUpserts(events).some((e) => e.status === 'completed')).toBe(true);
    await adapter.dispose();
  });
});

/**
 * 子代理**结果正文**（随切引擎交接带走的那一份）口径回归：
 * 旧口径把 content.text 硬截到 4000（后抬到 32KB 并加截断标记）—— 结论被拦腰砍掉。
 * 2026-09-23 用户明确要求：子代理结果是下游 AI 的行动依据，截断即无据可依 ——
 * **不计大小全文保留**。这里锚定三件事：① >200KB 全文逐字随行；② 跨过全部历史
 * 上限（4000 / 32KB）都**不再出现任何截断标记**（反向断言）；③ 短正文原样（防误伤）。
 */
describe('ClaudeAdapter 子代理结果正文口径（不计大小全文保留）', () => {
  /** 同步子代理收卡：tool_result 正文即结果（走 scheduleSubagentClose 延迟兑现）。 */
  const closeWith = async (as: StreamHandle, body: string): Promise<void> => {
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: body }] } }));
    await sleep(560); // SUBAGENT_CLOSE_DELAY_MS
  };

  it('>200KB 结果全文随行（头 / 中 / 尾哨兵都在，长度逐字对账，无截断标记）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    // 中段哨兵刻意越过旧上限（32KB）与更早的 4000，尾哨兵在 200KB 之后 ——
    // 任何一处旧截断复活都会掉哨兵或掉长度。
    const body = `HEAD哨兵${'x'.repeat(40 * 1024)}MID哨兵${'y'.repeat(160 * 1024)}TAIL哨兵`;
    await closeWith(as, body);
    const text = cardUpserts(events).find((e) => e.status === 'completed')?.content?.text ?? '';
    expect(text.length).toBe(body.length);
    expect(text).toBe(body); // 逐字对账：不截断、不改写、不加标记
    expect(text).toContain('HEAD哨兵');
    expect(text).toContain('MID哨兵');
    expect(text).toContain('TAIL哨兵');
    expect(text).not.toContain('结果已截断');
    expect(text).not.toContain('…');
    await adapter.dispose();
  });

  it('跨过全部历史上限（4000 / 32KB）仍不出现任何截断标记（反向断言）', async () => {
    // 两条都刻意取「旧上限 + 哨兵」的尺寸：旧实现在 4000 处**静默**截断、在 32KB 处
    // 截断并追加「…（结果已截断，原文 N 字）」。二者都不许再出现（防旧标记残留）。
    for (const cap of [4000, 32 * 1024]) {
      const { adapter, as, events } = makeAdapter();
      openCard(as);
      const body = `HEAD哨兵${'x'.repeat(cap)}TAIL哨兵`;
      await closeWith(as, body);
      const text = cardUpserts(events).find((e) => e.status === 'completed')?.content?.text ?? '';
      expect(text).toBe(body);
      expect(text).toContain('TAIL哨兵');
      expect(text).not.toContain('已截断');
      await adapter.dispose();
    }
  });

  it('引擎不给结果正文时回退卡内正文缓冲：>200KB 全文随行（缓冲已不设上限）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    // 只有流式正文、tool_result 不带正文 → 走 textBuf 兜底支路。旧口径该缓冲是
    // 32KB 尾窗（保尾弃头、头部静默丢失），现为不计大小全文累积。
    const body = `HEAD哨兵${'x'.repeat(40 * 1024)}MID哨兵${'y'.repeat(160 * 1024)}TAIL哨兵`;
    textDelta(as, body);
    await closeWith(as, '');
    const text = cardUpserts(events).find((e) => e.status === 'completed')?.content?.text ?? '';
    expect(text).toBe(body); // 兜底取 textBuf.trim()，正文两侧无空白 → 逐字相等
    expect(text.length).toBe(body.length);
    expect(text).toContain('HEAD哨兵');
    expect(text).toContain('MID哨兵');
    expect(text).toContain('TAIL哨兵');
    expect(text).not.toContain('已截断');
    await adapter.dispose();
  });

  it('未超上限的结果正文原样（防误伤）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    await closeWith(as, '审计结论：无重大问题');
    const text = cardUpserts(events).find((e) => e.status === 'completed')?.content?.text ?? '';
    expect(text).toBe('审计结论：无重大问题');
    expect(text).not.toContain('结果已截断');
    await adapter.dispose();
  });

  it('开启 --forward-subagent-text 时后台 async 回执携带 outputFile 也不启动盘轮询；旧版 CLI 走结构化轮询对照', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-no-poll-'));
    const writeStubCli = (subDir: string, ver: string): string => {
      const cli = join(dir, subDir, 'cli.js');
      mkdirSync(dirname(cli), { recursive: true });
      writeFileSync(
        cli,
        `if (process.argv.includes('--version')) { process.stdout.write(${JSON.stringify(ver + ' (Claude Code)\\n')}); process.exit(0); }\n`,
      );
      return cli;
    };
    const spyStart = vi.spyOn(ClaudeOutputPoller.prototype, 'start');
    try {
      const outputFile = join(dir, 'poison.jsonl');
      writeFileSync(
        outputFile,
        [
          JSON.stringify({ type: 'api-request', payload: 'SECRET_API_BLOB' }),
          JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'SECRET_USER_PROMPT' }] } }),
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'CLEAN_ASSISTANT_DISK' }] } }),
        ].join('\n') + '\n',
      );

      // 1) 现代 CLI (2.1.230 >= 2.1.220)：不触发 ClaudeOutputPoller.start，也不透传磁盘文件任何内容
      resetClaudeProbeCache();
      const modernCli = writeStubCli('v230', '2.1.230');
      const modern = makeAdapter({ cliEntry: modernCli });
      modern.as.handleLine(JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'task-bg', name: 'Agent', input: { description: '后台任务', prompt: 'run' } }] },
      }));
      modern.as.handleLine(JSON.stringify({
        type: 'user',
        tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a-bg', outputFile, canReadOutputFile: true },
        message: { content: [{ type: 'tool_result', tool_use_id: 'task-bg', content: 'Async agent launched successfully. Task ID: t-no-poll' }] },
      }));
      await new Promise((r) => setTimeout(r, 40));
      const modernFrames = cardUpserts(modern.events, 'task-bg');
      expect(modernFrames.some((e) => e.content?.background === true)).toBe(true);
      expect(spyStart).not.toHaveBeenCalled();
      expect(modernFrames.flatMap((e) => e.content?.progress?.tail ?? []).join('\n')).not.toContain('CLEAN_ASSISTANT_DISK');
      await modern.adapter.dispose();

      // 2) 旧版 CLI (2.1.197 < 2.1.220)：确实启动轮询并在终态 drain，仅放行 CLEAN_ASSISTANT_DISK
      resetClaudeProbeCache();
      const legacyCli = writeStubCli('v197', '2.1.197');
      const legacy = makeAdapter({ cliEntry: legacyCli });
      legacy.as.handleLine(JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'task-legacy', name: 'Agent', input: { description: '旧版后台', prompt: 'run' } }] },
      }));
      legacy.as.handleLine(JSON.stringify({
        type: 'user',
        tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a-old', outputFile, canReadOutputFile: true },
        message: { content: [{ type: 'tool_result', tool_use_id: 'task-legacy', content: 'Async agent launched successfully. Task ID: t-legacy' }] },
      }));
      expect(spyStart).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        const legacyFrames = cardUpserts(legacy.events, 'task-legacy');
        const allTail = legacyFrames.flatMap((e) => e.content?.progress?.tail ?? []).join('\n');
        expect(allTail).toContain('CLEAN_ASSISTANT_DISK');
        expect(allTail).not.toContain('SECRET_API_BLOB');
        expect(allTail).not.toContain('SECRET_USER_PROMPT');
      });
      await legacy.adapter.dispose();
    } finally {
      spyStart.mockRestore();
      resetClaudeProbeCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
