// 契约 503：压缩摘要轮（compact-summary-*）不参与种子预算裁剪，摘要全文保留。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';

import { minimalPdf } from '../../../test/helpers/minimalPdf';
import { log } from '../log/logger';
import { claudeNativeCodec, claudeProjectSlug } from './codec/claudeCodec';
import { codexNativeCodec } from './codec/codexCodec';
import { dshProjectKey, dshSessionDir } from './codec/dshCodec';
import { ompNativeCodec, ompSessionFileName, ompSessionSlug, uuidv7At, uuidv7Timestamp } from './codec/ompCodec';
import { opencodeV2ToolCall } from './codec/opencodeCodec';
import { zstdCompressFrame } from './codec/zstdFrames';
import {
  clipSeedToJsonBytes,
  estimateNativeTranscriptTokens,
  fitHandoverHistoryForWindow,
  forkClaudeTranscript,
  forkOmpTranscript,
  isValidOmpSessionFile,
  DIGEST_DOCUMENTS_TOTAL_CHARS,
  DIGEST_DOCUMENT_MAX_CHARS,
  planSwitchMeasurement,
  prepareFileLevelFork,
  resolveCompactedHistory,
  resolveCompactedHistorySync,
  serializeHandoverHistory,
} from './compactionHistory';
import {
  SEED_MAX_CHARS,
  handoverSeedByteBudget,
  handoverSinglePromptByteLimit,
  jsonStringPayloadBytes,
  serializeHistoryWithStats,
  textSeedFits,
} from './historySeed';
import { stripPriorHistorySeed } from './sessionRehome';

describe('compactionHistory — 多轮压缩会话上下文切片、文件级分叉与窗口测算', () => {
  let fakeHome = '';
  let prevHome: string | undefined;
  let prevProfile: string | undefined;
  let prevCodexHome: string | undefined;
  let prevDshHome: string | undefined;
  let prevAgentDir: string | undefined;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), 'cs-compact-hist-'));
    prevHome = process.env.HOME;
    prevProfile = process.env.USERPROFILE;
    prevCodexHome = process.env.CODEX_HOME;
    prevDshHome = process.env.DSH_HOME;
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.CODEX_HOME = join(fakeHome, '.codex');
    process.env.DSH_HOME = join(fakeHome, '.dsh');
    process.env.PI_CODING_AGENT_DIR = join(fakeHome, '.omp', 'agent');
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(fakeHome, { recursive: true, force: true });
  });

  const makeMeta = (partial: Partial<SessionMeta>): SessionMeta =>
    ({
      id: 's1',
      engine: 'claude',
      title: '测试会话',
      cwd: join(fakeHome, 'repo'),
      chatMode: 'work',
      modelId: 'sonnet',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      ...partial,
    }) as SessionMeta;

  it('Claude 多次压缩后：提取最新一次 isCompactSummary，丢弃压缩前巨量工具输出并保留压缩后增量轮次与改动文件清单', async () => {
    const cwd = join(fakeHome, 'repo');
    const sid = 'claude-sess-1';
    const projDir = join(fakeHome, '.claude', 'projects', claudeProjectSlug(cwd));
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, `${sid}.jsonl`),
      [
        JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: sid, cwd }),
        JSON.stringify({
          type: 'user',
          isCompactSummary: true,
          message: { role: 'user', content: '早期第一次旧摘要（应被第二次覆盖）' },
        }),
        JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: sid, cwd }),
        JSON.stringify({
          type: 'user',
          isCompactSummary: true,
          message: { role: 'user', content: [{ type: 'text', text: '第二次权威压缩摘要：已完成模块 A 与接口 B。' }] },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: '继续做模块 C' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '做模块 A', createdAt: 1 },
      {
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        toolCallId: 'call-1',
        title: 'src/a.ts',
        toolKind: 'edit',
        status: 'completed',
        locations: ['src/a.ts'],
        content: { changeKind: 'modify', text: 'OLD_GIANT_OUTPUT_'.repeat(10_000) },
        createdAt: 2,
      },
      {
        kind: 'tool_call',
        id: 'c1',
        turnId: 2,
        toolCallId: 'cmp-1',
        title: '已压缩上下文：500k → 12k tokens · 释放 488k',
        toolKind: 'compact',
        status: 'completed',
        createdAt: 3,
      },
      { kind: 'user', id: 'u2', turnId: 3, text: '做接口 B', createdAt: 4 },
      { kind: 'text', id: 'a2', turnId: 3, text: '接口 B 完成', streaming: false, createdAt: 5 },
      {
        kind: 'tool_call',
        id: 'c2',
        turnId: 4,
        toolCallId: 'cmp-2',
        title: '已压缩上下文：880k → 15k tokens · 释放 865k',
        toolKind: 'compact',
        status: 'completed',
        createdAt: 6,
      },
      { kind: 'user', id: 'u3', turnId: 5, text: '继续做模块 C', createdAt: 7 },
      { kind: 'text', id: 'a3', turnId: 5, text: '模块 C 正在推进', streaming: false, createdAt: 8 },
      // 末尾失败的压缩卡（契约 349）：绝不能被当成压缩边界吞掉 u3/a3！
      {
        kind: 'tool_call',
        id: 'c-fail',
        turnId: 6,
        toolCallId: 'cmp-fail',
        title: '上下文压缩失败',
        toolKind: 'compact',
        status: 'failed',
        createdAt: 9,
      },
    ];

    const res = await resolveCompactedHistory(makeMeta({ engine: 'claude', cwd, engineSessionId: sid }), history);
    expect(res.compacted).toBe(true);
    expect(res.summarySource).toBe('native');
    expect(res.droppedMessages).toBe(5);

    const serialized = serializeHistoryWithStats(res.messages, { budget: 'full' }).text;
    expect(serialized).toContain('第二次权威压缩摘要：已完成模块 A 与接口 B。');
    expect(serialized).not.toContain('早期第一次旧摘要');
    expect(serialized).not.toContain('OLD_GIANT_OUTPUT_');
    expect(serialized).toContain('src/a.ts');
    expect(serialized).toContain('继续做模块 C');
    expect(serialized).toContain('模块 C 正在推进');
    expect(serialized).not.toContain('上下文压缩失败');
  });

  it('OMP 回合中途自动压缩 + 多跳父链继承：不补多余确认消息，且五引擎 codec 均跳过 compact 状态卡', async () => {
    const cwd = join(fakeHome, 'repo');
    mkdirSync(cwd, { recursive: true });
    const now = 1_760_000_000_000;
    const ompId = uuidv7At(now);
    const slugDir = join(fakeHome, '.omp', 'agent', 'sessions', ompSessionSlug(cwd, fakeHome, tmpdir()));
    mkdirSync(slugDir, { recursive: true });
    const ompFile = join(slugDir, ompSessionFileName(ompId, now));
    writeFileSync(
      ompFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: ompId, timestamp: new Date(now).toISOString(), cwd }),
        JSON.stringify({ type: 'compaction', id: 'cmp00001', parentId: null, summary: 'OMP 自动压缩摘要：阶段一已收口', firstKeptEntryId: 'msg00002' }),
        JSON.stringify({ type: 'message', id: 'msg00002', parentId: 'cmp00001', message: { role: 'assistant', content: [{ type: 'text', text: '继续执行剩余步骤' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '阶段一长任务', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'PRE_COMPACT_BODY_'.repeat(2_000), streaming: false, createdAt: 2 },
      {
        kind: 'tool_call',
        id: 'c-auto',
        turnId: 1,
        toolCallId: 'omp-auto-1',
        title: '已自动压缩上下文（压缩前 850282 tokens）',
        toolKind: 'compact',
        status: 'completed',
        content: { text: 'threshold' }, // 适配器曾写入触发原因短串，绝不能误作摘要正文
        createdAt: 3,
      },
      // 自动压缩发生在回合中途：紧接着是同回合的 tool_call 与最终回答
      {
        kind: 'tool_call',
        id: 't-post',
        turnId: 1,
        toolCallId: 'call-post',
        title: 'npm run typecheck',
        toolKind: 'execute',
        status: 'completed',
        content: { command: 'npm run typecheck', text: 'ok' },
        createdAt: 4,
      },
      { kind: 'text', id: 'a-post', turnId: 1, text: '收尾完成', streaming: false, createdAt: 5 },
    ];

    const ompMeta = makeMeta({ id: 'omp-parent', engine: 'omp', cwd, engineSessionId: ompFile });
    const midTurn = await resolveCompactedHistory(ompMeta, history);
    expect(midTurn.compacted).toBe(true);
    expect(midTurn.summarySource).toBe('native');
    // 回合中途紧接 tool_call → 首条为 summary user，第 2 条直接是 t-post（不插 ack）
    expect(midTurn.messages[0]!.kind).toBe('user');
    expect((midTurn.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text).toContain('OMP 自动压缩摘要：阶段一已收口');
    expect(midTurn.messages[1]!.id).toBe('t-post');

    // 多跳继承：子会话切到了 kimi（自身无本地文件），通过 lookupSession 沿 parentId 找回父 OMP 的摘要
    const childMeta = makeMeta({ id: 'kimi-child', engine: 'kimi', cwd, parentId: 'omp-parent', engineSessionId: undefined });
    const viaAncestor = await resolveCompactedHistory(childMeta, history, (id) => (id === 'omp-parent' ? ompMeta : undefined));
    expect(viaAncestor.compacted).toBe(true);
    expect(viaAncestor.summarySource).toBe('native');
    expect((viaAncestor.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text).toContain('OMP 自动压缩摘要：阶段一已收口');

    // 五引擎 codec 对 compact 状态卡一律跳过，绝不伪造 shell/Bash 命令
    const residualCompact: UnifiedMessage = {
      kind: 'tool_call',
      id: 'c-only',
      turnId: 2,
      toolCallId: 'cmp-x',
      title: '上下文压缩失败',
      toolKind: 'compact',
      status: 'failed',
      createdAt: 10,
    };
    const codecInput: UnifiedMessage[] = [{ kind: 'user', id: 'u', turnId: 2, text: 'hi', createdAt: 9 }, residualCompact];
    expect(claudeNativeCodec.encode!(codecInput, { sessionId: 'c1', cwd, model: 'sonnet', now }).stats.toolCalls).toBe(0);
    expect(codexNativeCodec.encode!(codecInput, { sessionId: uuidv7At(now + 1), cwd, model: 'gpt-5', now }).stats.toolCalls).toBe(0);
    expect(ompNativeCodec.encode!(codecInput, { sessionId: uuidv7At(now + 2), cwd, model: 'wb/m', now }).stats.toolCalls).toBe(0);
    expect(opencodeV2ToolCall(residualCompact)).toBeUndefined();
  });

  it('Codex 原生 compacted 与 DSH 无 IR 卡的 session.v4.jsonl.zstd 均能精确提取压缩边界', async () => {
    const cwd = join(fakeHome, 'repo');
    mkdirSync(cwd, { recursive: true });

    // 1. Codex rollout compacted
    const threadId = '01a12b22-b6c1-77c1-b3ed-b0282c0745b2';
    const codexDir = join(fakeHome, '.codex', 'sessions', '2026', '10', '23');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, `rollout-2026-10-23T10-00-00-${threadId}.jsonl`),
      [
        JSON.stringify({ timestamp: '2026-10-23T10:00:00Z', type: 'session_meta', payload: { id: threadId, session_id: threadId, cwd } }),
        JSON.stringify({ timestamp: '2026-10-23T10:05:00Z', type: 'compacted', payload: { message: 'Codex 原生压缩摘要正文' } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const codexHistory: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '旧问题', createdAt: 1 },
      { kind: 'tool_call', id: 'c1', turnId: 1, toolCallId: 'cc-1', title: '已压缩上下文', toolKind: 'compact', status: 'completed', createdAt: 2 },
      { kind: 'user', id: 'u2', turnId: 2, text: '新问题', createdAt: 3 },
    ];
    const codexRes = await resolveCompactedHistory(makeMeta({ engine: 'codex', cwd, engineSessionId: threadId }), codexHistory);
    expect(codexRes.compacted).toBe(true);
    expect(codexRes.summarySource).toBe('native');
    expect((codexRes.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text).toContain('Codex 原生压缩摘要正文');

    // 2. DSH session.v4.jsonl.zstd（IR 中无 compact 卡，靠 postUserTurns=1 保留最后一轮用户对话）
    const dshSid = 'dsh-sess-42';
    const dshDir = dshSessionDir(join(fakeHome, '.dsh'), cwd, dshSid);
    mkdirSync(dshDir, { recursive: true });
    const headerFrame = zstdCompressFrame(
      Buffer.from(`${JSON.stringify({ type: 'session', version: 4, id: dshSid, createdAt: 1, isSeeded: false, delegationDepth: 0, cwd })}\n`),
    );
    const eventsFrame = zstdCompressFrame(
      Buffer.from(
        [
          JSON.stringify({ type: 'compaction/summary', seq: 4, time: 2, data: { compactionId: 'c1', summary: [{ type: 'text', text: 'DSH 原生 zstd 压缩摘要' }] } }),
          JSON.stringify({
            type: 'user/message',
            seq: 5,
            time: 3,
            surfaceOp: 'append',
            data: { id: 'um-last', role: 'user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'DSH 压缩后的最后一问' }] },
          }),
        ].join('\n') + '\n',
      ),
    );
    writeFileSync(join(dshDir, 'session.v4.jsonl.zstd'), Buffer.concat([headerFrame, eventsFrame]));

    const dshIrWithoutCard: UnifiedMessage[] = [
      { kind: 'user', id: 'du1', turnId: 1, text: 'DSH 早期第一问', createdAt: 1 },
      {
        kind: 'tool_call',
        id: 'dt1',
        turnId: 1,
        toolCallId: 'dc-1',
        title: 'cat huge.log',
        toolKind: 'execute',
        status: 'completed',
        content: { text: 'HUGE_DSH_LOG_'.repeat(8_000) },
        createdAt: 2,
      },
      { kind: 'user', id: 'du2', turnId: 2, text: 'DSH 压缩后的最后一问', createdAt: 3 },
      { kind: 'text', id: 'da2', turnId: 2, text: 'DSH 最新回答', streaming: false, createdAt: 4 },
    ];
    expect(dshProjectKey(cwd).length).toBeGreaterThan(0);
    const dshRes = await resolveCompactedHistory(makeMeta({ engine: 'dsh', cwd, engineSessionId: dshSid }), dshIrWithoutCard);
    expect(dshRes.compacted).toBe(true);
    expect(dshRes.summarySource).toBe('native');
    const dshText = serializeHistoryWithStats(dshRes.messages, { budget: 'full' }).text;
    expect(dshText).toContain('DSH 原生 zstd 压缩摘要');
    expect(dshText).not.toContain('HUGE_DSH_LOG_');
    expect(dshText).toContain('DSH 压缩后的最后一问');
  });

  it('无本地原生摘要时（如远端引擎 Kimi）：回退有界正文摘要兜底，剥离压缩前巨量工具输出', async () => {
    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一阶段需求说明', createdAt: 1 },
      {
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        toolCallId: 'k-1',
        title: 'read big.txt',
        toolKind: 'read',
        status: 'completed',
        content: { text: 'RAW_TOOL_DUMP_'.repeat(20_000) },
        createdAt: 2,
      },
      { kind: 'text', id: 'a1', turnId: 1, text: '第一阶段结论已定', streaming: false, createdAt: 3 },
      { kind: 'tool_call', id: 'c1', turnId: 2, toolCallId: 'k-cmp', title: '已压缩上下文：800k → 20k tokens', toolKind: 'compact', status: 'completed', createdAt: 4 },
      { kind: 'user', id: 'u2', turnId: 3, text: '第二阶段继续', createdAt: 5 },
      {
        kind: 'tool_call',
        id: 't2',
        turnId: 3,
        toolCallId: 'k-2',
        title: 'read recent.txt',
        toolKind: 'read',
        status: 'completed',
        content: { text: 'RECENT_POST_COMPACT_OUTPUT' },
        createdAt: 6,
      },
    ];

    const res = await resolveCompactedHistory(makeMeta({ engine: 'kimi', engineSessionId: 'remote-1' }), history);
    expect(res.compacted).toBe(true);
    expect(res.summarySource).toBe('digest');
    const full = serializeHistoryWithStats(res.messages, { budget: 'full' }).text;
    expect(full.length).toBeLessThan(SEED_MAX_CHARS + 5_000);
    expect(full).toContain('第一阶段需求说明');
    expect(full).toContain('第一阶段结论已定');
    expect(full).not.toContain('RAW_TOOL_DUMP_');
    expect(full).toContain('RECENT_POST_COMPACT_OUTPUT');
  });

  it('★ 压缩边界后的摘要必须兑现压缩前 PDF 正文（2026-10-30 缺陷：只剩路径）', async () => {
    const pdf = join(fakeHome, 'pre-compact-resume.pdf');
    writeFileSync(pdf, minimalPdf('PRECOMPACT PDF BODY 42'));
    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '看看这份简历', attachments: [pdf], createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '已读完', streaming: false, createdAt: 2 },
      { kind: 'tool_call', id: 'c1', turnId: 2, toolCallId: 'k-cmp', title: '已压缩上下文：800k → 20k tokens', toolKind: 'compact', status: 'completed', createdAt: 3 },
      { kind: 'user', id: 'u2', turnId: 3, text: '第二阶段继续', createdAt: 4 },
    ];

    const res = await resolveCompactedHistory(makeMeta({ engine: 'kimi', engineSessionId: 'remote-docs' }), history);
    expect(res.compacted).toBe(true);
    expect(res.summarySource).toBe('digest');
    const summary = (res.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text;
    expect(summary).toContain('PRECOMPACT PDF BODY 42');
    expect(summary).toContain('已自动提取文本');
    // 正文只出现一次：压缩前原消息必须已被摘要替换，而不是又带一份出来。
    expect(summary.split('PRECOMPACT PDF BODY 42')).toHaveLength(2);
    expect(res.messages.some((m) => m.kind === 'user' && m.attachments?.includes(pdf))).toBe(false);
  });

  it('★ 外层种子 fitter：压缩摘要轮不随 40k 预算被整轮省略', () => {
    const pinned: UnifiedMessage = {
      kind: 'user',
      id: 'compact-summary-x',
      turnId: 1,
      // 尾部标记必须落在摘要正文深处：省略行只保留提问前 60 字，浅层标记会被误判成「摘要还在」。
      text: `PINNED_SUMMARY_MARKER ${'S'.repeat(5_000)}SUMMARY_END_MARKER`,
      createdAt: 1,
    };
    const ack: UnifiedMessage = { kind: 'text', id: 'compact-ack-x', turnId: 1, text: 'ok', streaming: false, createdAt: 2 };
    const rest: UnifiedMessage[] = [];
    for (let i = 1; i <= 8; i++) {
      rest.push({ kind: 'user', id: `q${i}`, turnId: i + 1, text: `第 ${i} 问`, createdAt: i * 2 });
      rest.push({ kind: 'text', id: `r${i}`, turnId: i + 1, text: 'A'.repeat(6_000), streaming: false, createdAt: i * 2 + 1 });
    }

    const stats = serializeHandoverHistory([pinned, ack, ...rest], 40_000);
    expect(stats.text).toContain('SUMMARY_END_MARKER');
    expect(stats.turns).toBe(9);
    // 前置事实：增量确实被预算省略/截断，摘要仍然活着。
    expect(stats.droppedTurns + (stats.truncated ? 1 : 0)).toBeGreaterThan(0);
  });

  it('★ 多跳继承：前任 summary 的文档正文不被本轮 digest fitter 省略', async () => {
    const history: UnifiedMessage[] = [
      {
        kind: 'user',
        id: 'compact-summary-prior',
        turnId: 0,
        // 标记放在正文深处：省略行只保留提问前 60 字，浅层标记会被误判成「摘要还在」。
        text: `上一跳摘要说明\n<compaction_summary>\n${'C'.repeat(200)}CHAINED_DOC_END_MARKER\n</compaction_summary>`,
        createdAt: 0,
      },
    ];
    for (let i = 1; i <= 8; i++) {
      history.push({ kind: 'user', id: `u${i}`, turnId: i, text: `第 ${i} 问`, createdAt: i * 2 });
      history.push({ kind: 'text', id: `a${i}`, turnId: i, text: 'X'.repeat(6_000), streaming: false, createdAt: i * 2 + 1 });
    }
    history.push(
      { kind: 'tool_call', id: 'c1', turnId: 9, toolCallId: 'k-cmp', title: '已压缩上下文', toolKind: 'compact', status: 'completed', createdAt: 18 },
      { kind: 'user', id: 'u9', turnId: 9, text: '继续', createdAt: 19 },
    );

    const res = await resolveCompactedHistory(makeMeta({ engine: 'kimi', engineSessionId: 'chain-1' }), history);
    const summary = (res.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text;
    expect(summary).toContain('CHAINED_DOC_END_MARKER');
    expect(summary.split('CHAINED_DOC_END_MARKER')).toHaveLength(2);
  });

  it('★ 压缩前 PDF 在最早一轮、被 40k fitter 整轮省略时，正文仍作为独立附录送达', async () => {
    const pdf = join(fakeHome, 'early-turn.pdf');
    writeFileSync(pdf, minimalPdf('EARLY TURN PDF BODY'));
    const history: UnifiedMessage[] = [];
    for (let i = 1; i <= 8; i++) {
      history.push({
        kind: 'user',
        id: `u${i}`,
        turnId: i,
        text: i === 1 ? '看简历' : `第 ${i} 问`,
        ...(i === 1 ? { attachments: [pdf] } : {}),
        createdAt: i * 2,
      });
      history.push({
        kind: 'text',
        id: `a${i}`,
        turnId: i,
        text: i === 1 ? `TURN1_GIANT_${'Z'.repeat(6_000)}` : '答'.repeat(6_000),
        streaming: false,
        createdAt: i * 2 + 1,
      });
    }
    history.push(
      { kind: 'tool_call', id: 'c1', turnId: 9, toolCallId: 'k-cmp', title: '已压缩上下文', toolKind: 'compact', status: 'completed', createdAt: 18 },
      { kind: 'user', id: 'u9', turnId: 9, text: '继续', createdAt: 19 },
    );

    const res = await resolveCompactedHistory(makeMeta({ engine: 'kimi', engineSessionId: 'remote-early' }), history);
    const summary = (res.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text;
    expect(res.summarySource).toBe('digest');
    // 前置事实：最早一轮确实被 fitter 整轮省略（其正文不在摘要里）。
    expect(summary).not.toContain('TURN1_GIANT_');
    // 文档正文独立于 fitter → 即使携带它的轮次被省略，附录仍在。
    expect(summary).toContain('EARLY TURN PDF BODY');
    // 但摘要整体仍压在 40k 地板内（否则 fork/重播种子自己的 fitter 会把摘要丢掉）。
    expect(summary.length).toBeLessThanOrEqual(SEED_MAX_CHARS + 1_000);
  });

  it('★ 压缩前文档提取失败也不静默：附录带失败原因与路径（契约 465）', async () => {
    const pdf = join(fakeHome, 'broken-pre.pdf');
    writeFileSync(pdf, 'not a pdf');
    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '看简历', attachments: [pdf], createdAt: 1 },
      { kind: 'tool_call', id: 'c1', turnId: 2, toolCallId: 'k-cmp', title: '已压缩上下文', toolKind: 'compact', status: 'completed', createdAt: 2 },
      { kind: 'user', id: 'u2', turnId: 3, text: '继续', createdAt: 3 },
    ];

    const res = await resolveCompactedHistory(makeMeta({ engine: 'kimi', engineSessionId: 'remote-broken' }), history);
    const summary = (res.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text;
    expect(summary).toContain('【附件 1（broken-pre.pdf，自动提取失败）】');
    expect(summary).toContain(pdf);
  });

  it('★ 无文档时异步解析与同步测量逐字一致（负例：不给既有摘要加噪声）', async () => {
    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一阶段需求说明', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '第一阶段结论已定', streaming: false, createdAt: 2 },
      { kind: 'tool_call', id: 'c1', turnId: 2, toolCallId: 'k-cmp', title: '已压缩上下文：800k → 20k tokens', toolKind: 'compact', status: 'completed', createdAt: 3 },
      { kind: 'user', id: 'u2', turnId: 3, text: '第二阶段继续', createdAt: 4 },
    ];
    const meta = makeMeta({ engine: 'kimi', engineSessionId: 'remote-nodocs' });

    const asyncRes = await resolveCompactedHistory(meta, history);
    const syncRes = resolveCompactedHistorySync(meta, history);
    expect(asyncRes.summarySource).toBe('digest');
    expect(serializeHistoryWithStats(asyncRes.messages, { budget: 'full' }).text).toBe(
      serializeHistoryWithStats(syncRes.messages, { budget: 'full' }).text,
    );
  });

  it('★ 原生摘要可用时仍优先原生、不解析压缩前文档', async () => {
    const cwd = join(fakeHome, 'repo-native-docs');
    const sid = 'claude-docs-1';
    const projDir = join(fakeHome, '.claude', 'projects', claudeProjectSlug(cwd));
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, `${sid}.jsonl`),
      [
        JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: sid, cwd }),
        JSON.stringify({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'CLAUDE NATIVE SUMMARY' } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const pdf = join(fakeHome, 'native-summary.pdf');
    writeFileSync(pdf, minimalPdf('SHOULD NOT BE EXTRACTED'));
    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '看简历', attachments: [pdf], createdAt: 1 },
      { kind: 'tool_call', id: 'c1', turnId: 2, toolCallId: 'k-cmp', title: '已压缩上下文', toolKind: 'compact', status: 'completed', createdAt: 2 },
      { kind: 'user', id: 'u2', turnId: 3, text: '继续', createdAt: 3 },
    ];

    const info = vi.spyOn(log, 'info');
    try {
      const res = await resolveCompactedHistory(makeMeta({ engine: 'claude', cwd, engineSessionId: sid }), history);
      expect(res.summarySource).toBe('native');
      const summary = (res.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text;
      expect(summary).toContain('CLAUDE NATIVE SUMMARY');
      expect(summary).not.toContain('SHOULD NOT BE EXTRACTED');
      // 原生摘要命中时不得白付一次 pdfjs 解析（不是「摘要里没这段」就算过）。
      expect(info.mock.calls.some(([, msg]) => msg === 'document text extracted')).toBe(false);
      expect(info.mock.calls.some(([, msg]) => msg === 'pre-compaction digest documents prepared')).toBe(false);
    } finally {
      info.mockRestore();
    }
  });

  it('★ 文档预算裁剪：摘要只带约定预算内的正文，并如实披露截断/未提取', async () => {
    // 20 份 × 请求正文 3k：无论 pdfjs 单页实际抽出多少（当前 ≈1.9k），总量都必然
    // 越过 8k 总预算 —— 避免把「恰好 5 份装得下」写死成对某一版 pdfjs 的依赖。
    const pdfs = Array.from({ length: 20 }, (_, i) => {
      const n = i + 1;
      const p = join(fakeHome, `long-resume-${n}.pdf`);
      writeFileSync(p, minimalPdf(`DOC${n}_${'A'.repeat(3_000)}${n === 20 ? 'END_MARKER' : ''}`));
      return p;
    });
    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '总结这批规格书', attachments: pdfs, createdAt: 1 },
      { kind: 'tool_call', id: 'c1', turnId: 2, toolCallId: 'k-cmp', title: '已压缩上下文', toolKind: 'compact', status: 'completed', createdAt: 2 },
      { kind: 'user', id: 'u2', turnId: 3, text: '继续', createdAt: 3 },
    ];

    const res = await resolveCompactedHistory(makeMeta({ engine: 'kimi', engineSessionId: 'remote-long' }), history);
    const summary = (res.messages[0] as Extract<UnifiedMessage, { kind: 'user' }>).text;
    expect(summary).toContain('仅内联前 ');
    expect(summary).toMatch(/另有 \d+ 份文档因本次文档预算用尽未提取正文/);
    // 未提取的文档必须点名路径（摘要消费方没有 attachments 可回查）。
    expect(summary).toContain('long-resume-20.pdf');
    expect(summary).not.toContain('END_MARKER');
    // 摘要总预算仍留给对话正文：8k 文档 + 引导文案 + 未提取文件路径清单（路径长度随平台 tmpdir 变化）远小于 40k。
    expect(summary).toContain('总结这批规格书');
    expect(summary.length).toBeGreaterThan(DIGEST_DOCUMENT_MAX_CHARS);
    const omittedPathsChars = pdfs.reduce((sum, p) => sum + p.length + 4, 0);
    expect(summary.length).toBeLessThan(DIGEST_DOCUMENTS_TOTAL_CHARS + omittedPathsChars + 1_500);
  });

  it('★ planSwitchMeasurement 保持同步测量（文档提取不阻塞预检，量的是下界）', () => {
    const pdf = join(fakeHome, 'sync-measure.pdf');
    writeFileSync(pdf, minimalPdf('SYNC MEASURE PDF'));
    const history: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '看简历', attachments: [pdf], createdAt: 1 },
      { kind: 'tool_call', id: 'c1', turnId: 2, toolCallId: 'k-cmp', title: '已压缩上下文', toolKind: 'compact', status: 'completed', createdAt: 2 },
      { kind: 'user', id: 'u2', turnId: 3, text: '继续', createdAt: 3 },
    ];
    const measured = planSwitchMeasurement({
      srcMeta: makeMeta({ engine: 'kimi', engineSessionId: 'sync-1' }),
      history,
      engine: 'claude',
      targetModel: 'sonnet',
      window: 1_000_000,
      nativeCapable: false,
      targetModelIssue: undefined,
    });
    // 同步函数：不是 Promise，且 effectiveHistory 里没有文档提取正文。
    expect('then' in measured).toBe(false);
    expect(serializeHistoryWithStats(measured.effectiveHistory, { budget: 'full' }).text).not.toContain(
      'SYNC MEASURE PDF',
    );
    expect(measured.plan.tier).toBe('ok');
  });

  it('forkOmpTranscript 与 forkClaudeTranscript：保留压缩记录、重写目标 worktree cwd、剥除半截尾行；父超窗时 prepareFileLevelFork 主动让位', () => {
    const parentCwd = join(fakeHome, 'repo-main');
    const branchCwd = join(fakeHome, 'repo-wt');
    mkdirSync(parentCwd, { recursive: true });
    mkdirSync(branchCwd, { recursive: true });

    // OMP 文件级分叉（含末尾未换行半截行防护）
    const ts = 1_760_000_100_000;
    const parentOmpId = uuidv7At(ts);
    const parentOmpDir = join(fakeHome, '.omp', 'agent', 'sessions', ompSessionSlug(parentCwd, fakeHome, tmpdir()));
    mkdirSync(parentOmpDir, { recursive: true });
    const parentOmpFile = join(parentOmpDir, ompSessionFileName(parentOmpId, ts));
    writeFileSync(
      parentOmpFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: parentOmpId, timestamp: new Date(ts).toISOString(), cwd: parentCwd }),
        JSON.stringify({ type: 'compaction', id: 'c1', parentId: null, summary: 'OMP 分叉保留的压缩摘要', firstKeptEntryId: 'm1' }),
        JSON.stringify({ type: 'message', id: 'm1', parentId: 'c1', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
      ].join('\n') + '\n{"type":"torn_half_line',
      'utf8',
    );

    const forkedOmp = forkOmpTranscript(parentCwd, branchCwd, parentOmpFile);
    expect(forkedOmp).toBeDefined();
    expect(forkedOmp).toContain(ompSessionSlug(branchCwd, fakeHome, tmpdir()));
    const ompLines = readFileSync(forkedOmp!, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(ompLines).toHaveLength(3); // 半截尾行已被安全剥除
    expect(ompLines[0]!.cwd).toBe(branchCwd);
    expect(ompLines[0]!.id).not.toBe(parentOmpId);
    expect(uuidv7Timestamp(String(ompLines[0]!.id))).toBeDefined();
    expect(basename(forkedOmp!)).toContain(String(ompLines[0]!.id));
    expect(ompLines[1]).toMatchObject({ type: 'compaction', summary: 'OMP 分叉保留的压缩摘要' });

    // Claude worktree 跨目录分叉
    const claudeParentId = 'claude-parent-wt';
    const claudeParentDir = join(fakeHome, '.claude', 'projects', claudeProjectSlug(parentCwd));
    mkdirSync(claudeParentDir, { recursive: true });
    writeFileSync(
      join(claudeParentDir, `${claudeParentId}.jsonl`),
      JSON.stringify({ type: 'user', cwd: parentCwd, sessionId: claudeParentId, isCompactSummary: true, message: { role: 'user', content: 'claude 摘要' } }) + '\n',
      'utf8',
    );
    const forkedClaudeId = forkClaudeTranscript(claudeParentId, branchCwd);
    expect(forkedClaudeId).toBeDefined();
    const forkedClaudeFile = join(fakeHome, '.claude', 'projects', claudeProjectSlug(branchCwd), `${forkedClaudeId}.jsonl`);
    const claudeRow = JSON.parse(readFileSync(forkedClaudeFile, 'utf8').trim()) as Record<string, unknown>;
    expect(claudeRow.cwd).toBe(branchCwd);

    // 父会话已超窗（1.02M > 1.00M）→ 让位给 fitted 种子自愈，绝不原样克隆超窗死锁会话
    const overflowPrep = prepareFileLevelFork(
      makeMeta({ engine: 'omp', cwd: parentCwd, engineSessionId: parentOmpFile }),
      parentCwd,
      { used: 1_020_000, size: 1_000_000 },
    );
    expect(overflowPrep).toEqual({ parentOverflowing: true, claudeForkKind: false, ompForkFile: false });
  });

  it('estimateNativeTranscriptTokens 与 planSwitchMeasurement：区分正常代码会话与真实 >1M 超窗原生交接', () => {
    const normalCode: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '检查代码', createdAt: 1 },
      {
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        toolCallId: 'r1',
        title: 'src/a.ts',
        toolKind: 'read',
        status: 'completed',
        content: { text: 'x'.repeat(900_000) }, // 900k ASCII 字符 ≈ 281k tokens << 750k 可用窗口
        createdAt: 2,
      },
    ];
    const normalTokens = estimateNativeTranscriptTokens(normalCode, 'claude');
    expect(normalTokens).toBeLessThan(350_000);
    const okPlan = planSwitchMeasurement({
      srcMeta: makeMeta({ engine: 'dsh' }),
      history: normalCode,
      engine: 'claude',
      targetModel: 'sonnet',
      window: 1_000_000,
      nativeCapable: true,
      targetModelIssue: undefined,
    });
    expect(okPlan.plan.tier).toBe('ok');

    // 真实超 1M 可用窗口（3M ASCII 字符 ≈ 937k tokens > 750k 可用窗口）→ nativeCapable 也必须报 over！
    const hugeUncompacted: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '巨型上下文', createdAt: 1 },
      {
        kind: 'tool_call',
        id: 't-huge',
        turnId: 1,
        toolCallId: 'r-huge',
        title: 'src/huge.ts',
        toolKind: 'read',
        status: 'completed',
        content: { text: 'a'.repeat(3_000_000) },
        createdAt: 2,
      },
    ];
    const overPlan = planSwitchMeasurement({
      srcMeta: makeMeta({ engine: 'claude' }),
      history: hugeUncompacted,
      engine: 'omp',
      targetModel: 'wb/g:deepseek-flash',
      window: 1_000_000,
      nativeCapable: true,
      targetModelIssue: undefined,
    });
    expect(overPlan.plan.tier).toBe('over');
    expect(overPlan.plan.estTokens).toBeGreaterThan(750_000);
  });

  it('★ 非原生文本种子按内容密度估算：1M 窗口下 ~95 万字符 ASCII 代码判 ok，不再按 1:1 误判 over', () => {
    const codeChunk = 'export function parseFrame(buf: string): number { return buf.length; }\n'.repeat(1_400);
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '核查源码', createdAt: 1 },
      ...Array.from({ length: 10 }, (_, i) => ({
        kind: 'tool_call' as const,
        id: `t${i}`,
        turnId: 1,
        toolCallId: `c${i}`,
        title: `src/file-${i}.ts`,
        toolKind: 'read',
        status: 'completed' as const,
        content: { text: codeChunk },
        createdAt: i + 2,
      })),
    ];
    const res = planSwitchMeasurement({
      srcMeta: makeMeta({ engine: 'antigravity' }),
      history: msgs,
      engine: 'kimi',
      targetModel: 'kimi-k2',
      window: 1_000_000,
      nativeCapable: false,
      targetModelIssue: undefined,
    });
    expect(res.plan.seedChars).toBeGreaterThan(900_000);
    expect(res.plan.estTokens).toBeLessThan(400_000);
    expect(res.plan.tier).toBe('ok');
  });

  it('★ fitHandoverHistoryForWindow：裁掉早期 ASCII 工具输出后剩余中文密度升高时，渲染后复核自动收紧至 token 预算内', () => {
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一轮查代码', createdAt: 1 },
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: 'tool_call' as const,
        id: `ascii-${i}`,
        turnId: 1,
        toolCallId: `ca-${i}`,
        title: `src/a-${i}.ts`,
        toolKind: 'read',
        status: 'completed' as const,
        content: { text: 'const alpha = 12345;\n'.repeat(10_000) },
        createdAt: i + 2,
      })),
      { kind: 'user', id: 'u2', turnId: 2, text: '第二轮中文长总结', createdAt: 20 },
      { kind: 'text', id: 'a2', turnId: 2, text: '这是一段非常密集的中文总结正文内容。'.repeat(15_000), streaming: false, createdAt: 21 },
    ];
    const fitted = fitHandoverHistoryForWindow(msgs, 200_000, 'kimi');
    // 200k 窗口可用预算 = 150k tokens：即便全量平均密度被早期 ASCII 拉低，渲染后复核必须收紧到 ≤150k tokens
    expect(fitted.estTokens).toBeLessThanOrEqual(150_000);
  });

  it('★ serializeHandoverHistory & fitHandoverHistoryForWindow：超大钉住摘要不得突破协议字符硬限（如 Antigravity 57.6k）与 token 预算', () => {
    const hugePinned: UnifiedMessage = {
      kind: 'user',
      id: 'compact-summary-huge',
      turnId: 1,
      text: `以下为之前压缩后的对话摘要：\n${'摘'.repeat(80_000)}`,
      createdAt: 1,
    };
    const ack: UnifiedMessage = { kind: 'text', id: 'compact-ack-huge', turnId: 1, text: 'ok', streaming: false, createdAt: 2 };
    const tail: UnifiedMessage = { kind: 'user', id: 'u2', turnId: 2, text: '继续', createdAt: 3 };

    const capped = serializeHandoverHistory([hugePinned, ack, tail], 57_600);
    expect(capped.text.length).toBeLessThanOrEqual(57_600);
    expect(capped.truncated).toBe(true);
    expect(capped.droppedTurns).toBe(1);

    // Antigravity 1M 窗口但单条字符硬限 57,600：钉住摘要必须被严格夹在 57,600 字符内
    const agyFitted = fitHandoverHistoryForWindow([hugePinned, ack, tail], 1_000_000, 'antigravity');
    expect(agyFitted.stats.text.length).toBeLessThanOrEqual(57_600);
    expect(agyFitted.estTokens).toBeLessThanOrEqual(750_000);
  });

  it('★ serializeHandoverHistory：钉住摘要后余量极小（不足以装下空 <history> 信封）时不得突破 budgetChars', () => {
    const pinnedCloseToCap: UnifiedMessage = {
      kind: 'user',
      id: 'compact-summary-tight',
      turnId: 1,
      text: `以下为之前压缩后的对话摘要：\n${'摘'.repeat(57_460)}`,
      createdAt: 1,
    };
    const ack: UnifiedMessage = { kind: 'text', id: 'compact-ack-tight', turnId: 1, text: 'ok', streaming: false, createdAt: 2 };
    const tail: UnifiedMessage = { kind: 'user', id: 'u2', turnId: 2, text: '继续处理', createdAt: 3 };
    const capped = serializeHandoverHistory([pinnedCloseToCap, ack, tail], 57_600);
    expect(capped.text.length).toBeLessThanOrEqual(57_600);
    expect(capped.droppedTurns).toBe(1);
  });

  it('★ fitHandoverHistoryForWindow：早期大块 ASCII 被裁后基于实测长度收敛（不跌落 0.9 过度砍正文），并预留 extraText', () => {
    // 早期 1M ASCII 工具输出 + 第 2 轮中英混合正文（密度 ~0.606 tok/char → 略超 150k token 预算）
    const mixedChunk = '中文总结与 English code note 1234567890 '; // ~40 chars, mixed density
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'read huge log', createdAt: 1 },
      {
        kind: 'tool_call',
        id: 'tc-big',
        turnId: 1,
        toolCallId: 'c-big',
        title: 'huge.log',
        toolKind: 'read',
        status: 'completed',
        content: { text: 'const line = "ascii payload";\n'.repeat(35_000) },
        createdAt: 2,
      },
      { kind: 'user', id: 'u2', turnId: 2, text: '继续', createdAt: 3 },
      { kind: 'text', id: 'a2', turnId: 2, text: mixedChunk.repeat(7_500), streaming: false, createdAt: 4 },
    ];
    const fitted = fitHandoverHistoryForWindow(msgs, 200_000, 'kimi');
    expect(fitted.estTokens).toBeLessThanOrEqual(150_000);
    // 若错误退回最坏中文 0.9 兜底，字符会被猛砍到 ≤166,666；按实测长度收敛应保留 >200,000 字符的混合正文
    expect(fitted.stats.text.length).toBeGreaterThan(200_000);

    // extraText 预留：Antigravity 57.6k 协议硬限下，拼接附注后总长仍严格 ≤ 57,600
    const note = `Worktree isolation note: ${'n'.repeat(800)}`;
    const withExtra = fitHandoverHistoryForWindow(msgs, 1_000_000, 'antigravity', { extraText: note });
    expect(withExtra.stats.text.length + 2 + note.length).toBeLessThanOrEqual(57_600);
  });

  it('★ estimateNativeTranscriptTokens（Pi 方言）：补计子代理双写任务书与 text+patch 双留量，且不重复计入 diff.oldText/newText', () => {
    const subagentMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'sub1',
      turnId: 1,
      toolCallId: 's1',
      title: '调研模块',
      toolKind: 'task',
      status: 'completed',
      content: {
        taskPrompt: 'Inspect every edge case in module A. '.repeat(200),
        text: 'done',
      },
      createdAt: 1,
    };
    const editMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'ed1',
      turnId: 1,
      toolCallId: 'e1',
      title: 'a.ts',
      toolKind: 'edit',
      status: 'completed',
      locations: ['a.ts'],
      content: {
        diff: {
          path: 'a.ts',
          oldText: 'old line content;\n'.repeat(300),
          newText: 'new line content;\n'.repeat(300),
        },
        text: 'Edit applied summary line.\n'.repeat(100),
        patch: '@@ -1,2 +1,2 @@\n-old\n+new\n'.repeat(100),
      },
      createdAt: 2,
    };
    // Pi 仅保留子代理双写任务书增量（≈2,300 tokens），editMsg 不再叠加整份 diff.oldText/newText（≈3,375 tokens）
    const piTokens = estimateNativeTranscriptTokens([subagentMsg, editMsg], 'pi');
    const genericTokens = estimateNativeTranscriptTokens([subagentMsg, editMsg], 'claude');
    expect(piTokens).toBeGreaterThan(genericTokens + 2_000);
    expect(piTokens).toBeLessThan(genericTokens + 3_000);
    expect(estimateNativeTranscriptTokens([editMsg], 'pi')).toBe(
      estimateNativeTranscriptTokens([editMsg], 'claude'),
    );

    // 子代理结果同时携带不同 text 与 patch 时（subagentResultText -> toolResultBody），Pi 估算必须计入 patch
    const subWithPatch: UnifiedMessage = {
      ...subagentMsg,
      content: {
        ...subagentMsg.content,
        patch: '@@ -1,5 +1,5 @@\n-old line\n+new line\n'.repeat(150),
      },
    };
    expect(estimateNativeTranscriptTokens([subWithPatch], 'pi')).toBeGreaterThan(
      estimateNativeTranscriptTokens([subagentMsg], 'pi') + 1_000,
    );
  });

  it('★ 小余量边界（extraText 几乎占满硬限）：不输出超限空信封；超预算钉住摘要截断后保留 closer 供剥离', () => {
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hello world', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'reply text', streaming: false, createdAt: 2 },
    ];
    // 剩余字符预算仅 20（小于 <history> 信封 ~141 开销）
    const tinyNote = 'N'.repeat(57_600 - 22);
    const tinyFit = fitHandoverHistoryForWindow(msgs, 1_000_000, 'antigravity', { extraText: tinyNote });
    expect(tinyFit.stats.text).toBe('');
    expect(tinyFit.estTokens).toBe(0);

    const directTiny = serializeHandoverHistory(msgs, 20);
    expect(directTiny.text).toBe('');
    expect(directTiny.droppedTurns).toBe(1);

    // 超预算钉住摘要被硬截断时仍保留末尾 closer，确保 stripPriorHistorySeed 可剥离整段旧种子
    const hugePinned: UnifiedMessage = {
      kind: 'user',
      id: 'compact-summary-huge-closer',
      turnId: 1,
      text: '摘'.repeat(80_000),
      createdAt: 1,
    };
    const capped = serializeHandoverHistory([hugePinned], 57_600);
    expect(capped.text.length).toBeLessThanOrEqual(57_600);
    expect(capped.truncated).toBe(true);
    expect(capped.text.endsWith('请基于以上上下文回答用户接下来的消息。') || capped.text.endsWith("Please answer the user's next message based on the above context.")).toBe(true);
    expect(stripPriorHistorySeed(capped.text)).toBeUndefined();

    // 极小预算（不足以容纳 <history> + closer）必须返回空串；凡非空结果都必须含 <history> 且可被 stripPriorHistorySeed 剥离
    for (const budget of [10, 30, 50, 70, 90, 100]) {
      const tinyPinned = serializeHandoverHistory([hugePinned], budget);
      expect(tinyPinned.text.length).toBeLessThanOrEqual(budget);
      if (tinyPinned.text) {
        expect(tinyPinned.text).toContain('<history>');
        expect(stripPriorHistorySeed(tinyPinned.text)).toBeUndefined();
      }
    }
    expect(serializeHandoverHistory([hugePinned], 10).text).toBe('');
    expect(serializeHandoverHistory([hugePinned], 30).text).toBe('');
    expect(serializeHandoverHistory([hugePinned], 50).text).toBe('');
    expect(serializeHandoverHistory([hugePinned], 10).droppedTurns).toBe(1);

    // UTF-16 代理对安全：截断边界落在 emoji 上不得产出孤立高代理项
    const emojiPinned: UnifiedMessage = {
      kind: 'user',
      id: 'compact-summary-emoji',
      turnId: 1,
      text: '😀'.repeat(35_000),
      createdAt: 1,
    };
    for (const budget of [500, 501, 502, 503]) {
      const eCapped = serializeHandoverHistory([emojiPinned], budget);
      expect(eCapped.text.length).toBeLessThanOrEqual(budget);
      expect(eCapped.text).toMatch(/^(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/);
      expect(stripPriorHistorySeed(eCapped.text)).toBeUndefined();
    }
  });

  it('★ estimateNativeTranscriptTokens（全六家原生方言）：text+patch 双留量、大选区信封、omp/dsh 双写与 opencode reasoning', () => {
    // 1. text + patch 双留量对所有共用 toolResultBody 的原生 codec 生效；patch:"" 不得吞掉 text
    const dualTool: UnifiedMessage = {
      kind: 'tool_call',
      id: 'dual-1',
      turnId: 1,
      toolCallId: 'c-dual-1',
      title: 'edit a.ts',
      toolKind: 'read',
      status: 'completed',
      content: {
        text: 'Summary stdout payload line.\n'.repeat(120),
        patch: '@@ -1,3 +1,3 @@\n-old\n+new\n'.repeat(120),
      },
      createdAt: 1,
    };
    const textOnlyTool: UnifiedMessage = {
      ...dualTool,
      content: { text: dualTool.content!.text },
    };
    const emptyPatchTool: UnifiedMessage = {
      ...dualTool,
      content: { text: dualTool.content!.text, patch: '' },
    };
    for (const eng of ['claude', 'codex', 'opencode', 'omp', 'dsh', 'pi'] as const) {
      expect(estimateNativeTranscriptTokens([dualTool], eng)).toBeGreaterThan(
        estimateNativeTranscriptTokens([textOnlyTool], eng) + 500,
      );
      expect(estimateNativeTranscriptTokens([emptyPatchTool], eng)).toBe(
        estimateNativeTranscriptTokens([textOnlyTool], eng),
      );
    }

    // 2. omp / dsh 的 edit 命令侧重复写入 patch/text
    const editTool: UnifiedMessage = {
      ...dualTool,
      toolKind: 'edit',
      content: { patch: '@@ -1,5 +1,5 @@\n-before\n+after\n'.repeat(150) },
    };
    const claudeEdit = estimateNativeTranscriptTokens([editTool], 'claude');
    expect(estimateNativeTranscriptTokens([editTool], 'omp')).toBeGreaterThan(claudeEdit + 1_000);
    expect(estimateNativeTranscriptTokens([editTool], 'dsh')).toBeGreaterThan(claudeEdit + 1_000);

    // 3. 整文件 diff 快照单点修改：六家原生 codec（含 Pi）统一只计紧凑 unified diff（不计整文件 oldText/newText，且 omp/dsh 不误双计）
    const bigLines = Array.from({ length: 1_500 }, (_, i) => `export const row_${i} = ${i};\n`);
    const nextBigLines = [...bigLines];
    nextBigLines[750] = 'export const row_750 = 42;\n';
    const fullFileDiffEdit: UnifiedMessage = {
      ...dualTool,
      toolKind: 'edit',
      content: {
        diff: { path: 'src/big.ts', oldText: bigLines.join(''), newText: nextBigLines.join('') },
      },
    };
    const emptyEdit: UnifiedMessage = { ...dualTool, toolKind: 'edit', content: {} };
    const compactDelta = estimateNativeTranscriptTokens([fullFileDiffEdit], 'pi') - estimateNativeTranscriptTokens([emptyEdit], 'pi');
    expect(compactDelta).toBeGreaterThan(50);
    expect(compactDelta).toBeLessThan(600);
    for (const eng of ['claude', 'codex', 'opencode', 'omp', 'dsh', 'pi'] as const) {
      expect(estimateNativeTranscriptTokens([fullFileDiffEdit], eng)).toBe(
        estimateNativeTranscriptTokens([fullFileDiffEdit], 'claude'),
      );
    }
    // diff + text（无原始 patch）两段均计入
    const diffAndTextEdit: UnifiedMessage = {
      ...dualTool,
      toolKind: 'edit',
      content: {
        text: 'Edited src/big.ts successfully.\n'.repeat(40),
        diff: { path: 'src/big.ts', oldText: 'const x = 1;\n', newText: 'const x = 2;\n' },
      },
    };
    expect(estimateNativeTranscriptTokens([diffAndTextEdit], 'claude')).toBeGreaterThan(
      estimateNativeTranscriptTokens([{ ...diffAndTextEdit, content: { text: diffAndTextEdit.content!.text } }], 'claude') + 20,
    );

    // 4. dsh 子代理任务书双写
    const subMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'dsh-sub',
      turnId: 1,
      toolCallId: 's-dsh',
      title: '调研',
      toolKind: 'task',
      status: 'completed',
      content: { taskPrompt: 'Check every invariant carefully. '.repeat(200), text: 'done' },
      createdAt: 2,
    };
    expect(estimateNativeTranscriptTokens([subMsg], 'dsh')).toBeGreaterThan(
      estimateNativeTranscriptTokens([subMsg], 'claude') + 1_500,
    );

    // 5. 大选区信封（m.text 为空、正文存于 selections）必须计入所有原生 codec
    const bigSelUser: UnifiedMessage = {
      kind: 'user',
      id: 'u-sel',
      turnId: 2,
      text: '',
      selections: [1, 2, 3].map((i) => ({
        id: `sel-${i}`,
        path: `/repo/src/big-${i}.ts`,
        fileName: `big-${i}.ts`,
        ext: 'ts',
        startLine: 1,
        endLine: 200,
        text: 'export const x = "selection body line";\n'.repeat(100),
      })),
      createdAt: 3,
    };
    const emptyUser: UnifiedMessage = { kind: 'user', id: 'u-empty', turnId: 2, text: '', createdAt: 3 };
    for (const eng of ['claude', 'codex', 'opencode', 'omp', 'dsh', 'pi'] as const) {
      expect(estimateNativeTranscriptTokens([bigSelUser], eng)).toBeGreaterThan(
        estimateNativeTranscriptTokens([emptyUser], eng) + 1_500,
      );
    }

    // 6. opencode 计入非空 thinking（reasoning 块），其余 codec 跳过
    const thinkMsg: UnifiedMessage = {
      kind: 'thinking',
      id: 'th-1',
      turnId: 3,
      text: 'Detailed internal reasoning step. '.repeat(200),
      streaming: false,
      createdAt: 4,
    };
    expect(estimateNativeTranscriptTokens([thinkMsg], 'opencode')).toBeGreaterThan(1_500);
    expect(estimateNativeTranscriptTokens([thinkMsg], 'claude')).toBe(0);
    expect(estimateNativeTranscriptTokens([thinkMsg], 'pi')).toBe(0);
  });

  it('★ OMP 1MiB UTF-8 出站单帧字节闸：中文与转义超长历史均钳制在单帧预算内，且超限 pinned 摘要与 clipSeedToJsonBytes 可安全收窄', () => {
    const rawLimit = handoverSinglePromptByteLimit('omp');
    const byteBudget = handoverSeedByteBudget('omp');
    expect(rawLimit).toBe(1_048_576);
    expect(byteBudget).toBeDefined();
    expect(byteBudget!).toBeLessThan(rawLimit!);

    // 450k 中文字符 ≈ 405k tokens（装得进 1M 窗口）且远小于 1.2M 字符上限，但 UTF-8 序列化 > 1.35MB，旧逻辑必然爆单帧。
    const hugeCjk: UnifiedMessage[] = [
      { kind: 'user', id: 'u-cjk-1', turnId: 1, text: '中文超长上下文测试'.repeat(50_000), createdAt: 1 },
      { kind: 'text', id: 'a-cjk-1', turnId: 1, text: '回复\n"转义"\\内容'.repeat(10_000), streaming: false, createdAt: 2 },
    ];
    const fullText = serializeHistoryWithStats(hugeCjk, { budget: 'full' }).text;
    expect(jsonStringPayloadBytes(fullText)).toBeGreaterThan(rawLimit!);
    expect(textSeedFits(1_000_000, fullText, 'omp')).toBe(false);

    const fitted = fitHandoverHistoryForWindow(hugeCjk, 1_000_000, 'omp');
    expect(fitted.stats.text.length).toBeGreaterThan(0);
    expect(jsonStringPayloadBytes(fitted.stats.text)).toBeLessThanOrEqual(byteBudget!);
    const frameBytes = Buffer.byteLength(
      `${JSON.stringify({ type: 'prompt', id: 'p1', message: `${fitted.stats.text}\n\n请总结` })}\n`,
      'utf8',
    );
    expect(frameBytes).toBeLessThanOrEqual(rawLimit!);

    // 钉住压缩摘要自身超 UTF-8 字节预算时必须硬截断并保留 <history> 与结束锚点。
    const hugePinned: UnifiedMessage = {
      kind: 'user',
      id: 'compact-summary-omp-bytes',
      turnId: 1,
      text: '摘'.repeat(400_000),
      createdAt: 1,
    };
    const pinnedCapped = serializeHandoverHistory([hugePinned], 1_200_000, { maxJsonBytes: byteBudget });
    expect(jsonStringPayloadBytes(pinnedCapped.text)).toBeLessThanOrEqual(byteBudget!);
    expect(pinnedCapped.truncated).toBe(true);
    expect(pinnedCapped.text).toContain('<history>');
    expect(stripPriorHistorySeed(pinnedCapped.text)).toBeUndefined();

    // clipSeedToJsonBytes 对存量卡死种子同样严守 UTF-8 字节上限。
    const clipped = clipSeedToJsonBytes(fullText, 300_000);
    expect(jsonStringPayloadBytes(clipped)).toBeLessThanOrEqual(300_000);
    expect(clipped).toContain('<history>');
    expect(stripPriorHistorySeed(clipped)).toBeUndefined();

    // planSwitchMeasurement 在中文文本超 omp 字节上限时标记 over / single-prompt-limit。
    const measured = planSwitchMeasurement({
      srcMeta: makeMeta({ engine: 'claude' }),
      history: hugeCjk,
      engine: 'omp',
      targetModel: 'm-1m',
      window: 1_000_000,
      nativeCapable: false,
      targetModelIssue: undefined,
    });
    expect(measured.plan.tier).toBe('over');
    expect(measured.plan.overReason).toBe('single-prompt-limit');
  });

  it('★ forkOmpTranscript(trimToClosedTurn) 与 isValidOmpSessionFile：忙态副本回退至最后闭合回合，零闭合回合返回 undefined', () => {
    const cwd = join(fakeHome, 'repo-busy');
    mkdirSync(cwd, { recursive: true });
    const ts = 1_760_000_200_000;
    const parentId = uuidv7At(ts);
    const dir = join(fakeHome, '.omp', 'agent', 'sessions', ompSessionSlug(cwd, fakeHome, tmpdir()));
    mkdirSync(dir, { recursive: true });
    const srcFile = join(dir, ompSessionFileName(parentId, ts));

    const header = { type: 'session', version: 3, id: parentId, timestamp: new Date(ts).toISOString(), cwd };
    const entries = [
      { type: 'title', title: '超长对话' },
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: 'first' }] } },
      { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done 1' }] } },
      { type: 'message', id: 'u2', parentId: 'a1', message: { role: 'user', content: [{ type: 'text', text: 'in flight' }] } },
      { type: 'message', id: 'a2', parentId: 'u2', message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'call_open', name: 'bash', arguments: { command: 'sleep 10' } }] } },
    ];
    writeFileSync(srcFile, `${[header, ...entries].map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    const forked = forkOmpTranscript(cwd, cwd, srcFile, { trimToClosedTurn: true });
    expect(forked).toBeDefined();
    expect(isValidOmpSessionFile(forked)).toBe(true);
    const outLines = readFileSync(forked!, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(outLines.map((l) => l.id ?? l.type)).toEqual([
      outLines[0]!.id, // 新 session header
      'title',
      'u1',
      'a1',
    ]);
    // 源会话文件不得被修改
    const srcLines = readFileSync(srcFile, 'utf8').trim().split('\n');
    expect(srcLines).toHaveLength(6);

    // 仅含首轮进行中悬空 toolCall（零闭合回合）→ 返回 undefined 交由字节安全种子回落
    const onlyOpenId = uuidv7At(ts + 1000);
    const onlyOpenFile = join(dir, ompSessionFileName(onlyOpenId, ts + 1000));
    writeFileSync(
      onlyOpenFile,
      `${[
        { ...header, id: onlyOpenId },
        { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: 'only open' }] } },
        { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c_open', name: 'read', arguments: {} }] } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n')}\n`,
      'utf8',
    );
    expect(forkOmpTranscript(cwd, cwd, onlyOpenFile, { trimToClosedTurn: true })).toBeUndefined();

    // 文件完整性校验
    const badHeader = join(dir, 'bad-header.jsonl');
    writeFileSync(badHeader, '{"type":"other"}\n', 'utf8');
    const emptyFile = join(dir, 'empty.jsonl');
    writeFileSync(emptyFile, '', 'utf8');
    expect(isValidOmpSessionFile(badHeader)).toBe(false);
    expect(isValidOmpSessionFile(emptyFile)).toBe(false);
    expect(isValidOmpSessionFile(join(dir, 'nope.jsonl'))).toBe(false);
  });
});
