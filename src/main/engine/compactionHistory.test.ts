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
  estimateNativeTranscriptTokens,
  forkClaudeTranscript,
  forkOmpTranscript,
  DIGEST_DOCUMENTS_TOTAL_CHARS,
  DIGEST_DOCUMENT_MAX_CHARS,
  planSwitchMeasurement,
  prepareFileLevelFork,
  resolveCompactedHistory,
  resolveCompactedHistorySync,
  serializeHandoverHistory,
} from './compactionHistory';
import { SEED_MAX_CHARS, serializeHistoryWithStats } from './historySeed';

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
});
