/**
 * opencodeCodec（**v2**）回归锚点 —— 协议级交接的两半：
 *   ① 编码（`encodeOpencodeImport`）：IR → `SessionTransfer.Data`（纯函数，逐字段钉死）；
 *   ② 传输编排（`injectOpencodeV2History` + **假 transport**）：删占位 → 导入 → 回读校验。
 *
 * 为什么必须有这一册：编码形状（v2 的 tool 名 / 入参键 / 内容块 / 消息 type）全部是
 * **真机实证**得来的，写错任何一处都会让「历史看起来来自一个不存在的工具」或直接
 * 400/500 —— 而这类错误在 UI 上只表现为「交接后模型不知道之前聊了什么」。
 *
 * 三条 v2 特有语义（都在这里钉死）：
 *   · 导入前**必须**先 DELETE 占位会话（否则 409）；
 *   · 消息 id 必须全局唯一（重复导入 500）；
 *   · 200 ≠ 生效 → 回读校验。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import type { NativeCodecContext } from './types';

import {
  encodeOpencodeImport,
  injectOpencodeV2History,
  ocIdentifier,
  ocMsgId,
  opencodeNativeCodec,
  opencodeV2ModelRef,
  opencodeV2SubagentCall,
  opencodeV2ToolCall,
  type OpencodeV2InjectTransport,
} from './opencodeCodec';

type UserMsg = Extract<UnifiedMessage, { kind: 'user' }>;
type TextMsg = Extract<UnifiedMessage, { kind: 'text' }>;
type ThinkMsg = Extract<UnifiedMessage, { kind: 'thinking' }>;
type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;
type TurnEndMsg = Extract<UnifiedMessage, { kind: 'turn_end' }>;

const user = (text: string, extra?: Partial<UserMsg>): UserMsg => ({
  kind: 'user',
  id: 'u1',
  turnId: 1,
  text,
  createdAt: 1000,
  ...extra,
});

const assistantText = (text: string): TextMsg => ({
  kind: 'text',
  id: 't1',
  turnId: 1,
  text,
  streaming: false,
  createdAt: 1001,
});

const thinking = (text: string): ThinkMsg => ({
  kind: 'thinking',
  id: 'k1',
  turnId: 1,
  text,
  streaming: false,
  createdAt: 1001,
});

const toolCall = (over?: Partial<ToolMsg>): ToolMsg => ({
  kind: 'tool_call',
  id: 'tc1',
  turnId: 1,
  toolCallId: 'src-call-1',
  title: 'read a.ts',
  toolKind: 'read',
  status: 'completed',
  content: { text: 'file body' },
  locations: ['a.ts'],
  createdAt: 1002,
  ...over,
});

const turnEnd = (stopReason = 'end_turn'): TurnEndMsg => ({
  kind: 'turn_end',
  id: 'te1',
  turnId: 1,
  stopReason,
  createdAt: 1003,
});

/** 编码上下文（固定 now 让断言稳定）。 */
const ctx = (over?: Record<string, unknown>): NativeCodecContext & { transport: unknown } => ({
  sessionId: 'ses_test_1',
  cwd: 'D:/proj',
  model: 'prov/m1',
  now: 1_700_000_000_000,
  transport: undefined,
  ...over,
});

/** 假 transport：记录调用顺序，便于断言「先删后导」。 */
function fakeTransport(opts?: {
  deleteOk?: boolean;
  importOk?: boolean;
  importStatus?: number;
  /** 回读返回的 id（缺省 = 全部物化）。 */
  readIds?: (sessionId: string) => string[];
}): { transport: OpencodeV2InjectTransport; calls: string[]; imported: unknown[] } {
  const calls: string[] = [];
  const imported: unknown[] = [];
  let stored: string[] = [];
  const transport: OpencodeV2InjectTransport = {
    async importSession(payload) {
      calls.push('import');
      imported.push(payload);
      const ok = opts?.importOk ?? true;
      if (ok) stored = payload.messages.map((m) => String(m.id));
      return { ok, status: opts?.importStatus ?? (ok ? 200 : 500) };
    },
    async deleteSession() {
      calls.push('delete');
      stored = [];
      return { ok: opts?.deleteOk ?? true, status: 204 };
    },
    async readMessageIds() {
      calls.push('read');
      return opts?.readIds ? opts.readIds('ses_test_1') : stored;
    },
  };
  return { transport, calls, imported };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ============================================================ ① 编码

describe('encodeOpencodeImport：IR → SessionTransfer.Data', () => {
  it('★ 信封形状：{info, messages, location}，info.id = ctx.sessionId（导入靠它建会话）', () => {
    const { payload } = encodeOpencodeImport([user('hi')], ctx());
    expect(payload.info.id).toBe('ses_test_1');
    expect(payload.location).toEqual({ directory: 'D:/proj' });
    expect(payload.info.location).toEqual({ directory: 'D:/proj' });
    expect(Array.isArray(payload.messages)).toBe(true);
  });

  it('user → type:"user" 且正文原文（不截断）', () => {
    const long = 'x'.repeat(50_000);
    const { payload, stats } = encodeOpencodeImport([user(long)], ctx());
    const m = payload.messages[0]!;
    expect(m.type).toBe('user');
    expect(m.text).toBe(long);
    expect(stats.turns).toBe(1);
  });

  it('★ 交接文档：调用方判定的原生文档 → 真 files 块（不再退化为路径文本）', () => {
    const pdfPath = '/work/resume.pdf';
    const { payload, stats } = encodeOpencodeImport(
      [user('看看这份简历', { attachments: [pdfPath] })],
      ctx({
        handoverDocuments: new Map([
          [pdfPath, { mime: 'application/pdf', data: 'JVBERi0xLjc=', name: 'resume.pdf' }],
        ]),
      }),
    );
    const m = payload.messages[0]!;
    expect(m.type).toBe('user');
    expect(m.text).toBe('看看这份简历');
    expect(m.files).toEqual([
      { data: 'JVBERi0xLjc=', mime: 'application/pdf', source: { type: 'inline' }, name: 'resume.pdf' },
    ]);
    expect(stats.extra?.documents).toBe(1);
  });

  it('★ 未命中原生文档的附件仍走路径文本（能力闸门在调用方，codec 不猜）', () => {
    const { payload } = encodeOpencodeImport([user('看这个', { attachments: ['/work/other.pdf'] })], ctx());
    const m = payload.messages[0]!;
    expect(m.files).toBeUndefined();
    expect(m.text).toBe('看这个\n（附件: /work/other.pdf）');
  });

  it('★ assistant 正文 → type:"assistant" + content[{type:"text"}]', () => {
    const { payload } = encodeOpencodeImport([assistantText('回答')], ctx());
    const m = payload.messages[0]!;
    expect(m.type).toBe('assistant');
    expect(m.agent).toBe('build');
    expect(m.model).toEqual({ providerID: 'prov', id: 'm1' });
    expect(m.content).toEqual([{ type: 'text', text: '回答' }]);
  });

  it('★ 推理链随行：thinking → content[{type:"reasoning"}]（v1 replay 没有这条通道）', () => {
    const { payload, stats } = encodeOpencodeImport([thinking('我在想')], ctx());
    const m = payload.messages[0]!;
    expect(m.type).toBe('assistant');
    expect(m.content).toEqual([{ type: 'reasoning', text: '我在想' }]);
    // 有正文的 thinking **不算跳过**（它被写进去了）。
    expect(stats.skipped.thinking).toBe(0);
  });

  it('空 thinking → 跳过并计数（不产生空块）', () => {
    const { payload, stats } = encodeOpencodeImport([thinking('   ')], ctx());
    expect(payload.messages).toHaveLength(0);
    expect(stats.skipped.thinking).toBe(1);
  });

  it('★ 工具调用：v2 工具名与入参键（read→path、execute→shell、search→grep）', () => {
    const read = opencodeV2ToolCall(toolCall());
    expect(read).toEqual({ name: 'read', input: { path: 'a.ts' } });

    // v2 的 shell（v1 是 bash）
    const exec = opencodeV2ToolCall(toolCall({ toolKind: 'execute', title: 'ls', content: { command: 'ls -la' } }));
    expect(exec).toEqual({ name: 'shell', input: { command: 'ls -la' } });

    const search = opencodeV2ToolCall(toolCall({ toolKind: 'search', title: 'foo', locations: ['src'] }));
    expect(search).toEqual({ name: 'grep', input: { pattern: 'foo', path: 'src' } });

    const fetch = opencodeV2ToolCall(toolCall({ toolKind: 'fetch', locations: ['https://x.dev'] }));
    expect(fetch).toEqual({ name: 'webfetch', input: { url: 'https://x.dev' } });

    // think 整条跳过（跨引擎重放内部推理无意义）
    expect(opencodeV2ToolCall(toolCall({ toolKind: 'think' }))).toBeUndefined();
  });

  it('★ 工具结果全文落 content（不截断）', () => {
    const long = 'y'.repeat(40_000);
    const { payload, stats } = encodeOpencodeImport([toolCall({ content: { text: long } })], ctx());
    const content = payload.messages[0]!.content as Array<Record<string, unknown>>;
    const state = content[0]!.state as Record<string, unknown>;
    expect(state.status).toBe('completed');
    expect((state.content as Array<{ text: string }>)[0]!.text).toBe(long);
    expect(stats.toolCalls).toBe(1);
  });

  it('★ 未完成的工具：正文带未完成标记，且如实计数 toolErrorsAsCompleted', () => {
    const { payload, stats } = encodeOpencodeImport([toolCall({ status: 'canceled' })], ctx());
    const content = payload.messages[0]!.content as Array<Record<string, unknown>>;
    const state = content[0]!.state as Record<string, unknown>;
    expect((state.content as Array<{ text: string }>)[0]!.text).toContain('（未完成/被中断）');
    expect(stats.extra?.toolErrorsAsCompleted).toBe(1);
  });

  it('★ 子代理卡走 v2 原生 subagent 工具（角色键 agent，v1 是 subagent_type）', () => {
    const card = toolCall({
      toolKind: 'task',
      title: '调研方案',
      content: { taskPrompt: '调研清楚', subagent: { agentType: 'explore' } },
    });
    const call = opencodeV2SubagentCall(card);
    expect(call.name).toBe('subagent');
    expect(call.input.agent).toBe('explore');
    expect(call.input.description).toBe('调研方案');
    expect(call.input.prompt).toBe('调研清楚');

    const { payload, stats } = encodeOpencodeImport([card], ctx());
    const content = payload.messages[0]!.content as Array<Record<string, unknown>>;
    expect(content[0]!.name).toBe('subagent');
    expect(stats.extra?.subagentCards).toBe(1);
  });

  it('★ 子代理任务书缺失：如实标注（不编造一本假任务书）', () => {
    const card = toolCall({ toolKind: 'task', title: 'T', content: { taskPromptMissing: true } });
    expect(String(opencodeV2SubagentCall(card).input.prompt)).toContain('任务书缺失');
  });

  it('★ turn_end → idle 消息（引擎据此划分 turn；丢了会让历史黏成一个巨型回合）', () => {
    const { payload } = encodeOpencodeImport([user('a'), assistantText('b'), turnEnd()], ctx());
    const last = payload.messages.at(-1)!;
    expect(last.type).toBe('idle');
    expect(last.outcome).toBe('succeeded');
  });

  it('失败的回合 → idle outcome=failed', () => {
    const { payload } = encodeOpencodeImport([turnEnd('error')], ctx());
    expect(payload.messages.at(-1)!.outcome).toBe('failed');
  });

  it('system 跳过并计数（本应用 UI chrome 不进引擎历史）', () => {
    const sys: UnifiedMessage = { kind: 'system', id: 's1', turnId: 1, text: '切换引擎', createdAt: 1 };
    const { payload, stats } = encodeOpencodeImport([sys], ctx());
    expect(payload.messages).toHaveLength(0);
    expect(stats.skipped.system).toBe(1);
  });

  it('机器注记（权限）走 user 侧，不伪装成助手发言', () => {
    const perm: UnifiedMessage = {
      kind: 'permission',
      id: 'p1',
      turnId: 1,
      requestId: 'r1',
      title: '写文件',
      options: [{ optionId: 'once', name: '允许一次', kind: 'allow_once' }],
      answeredOptionId: 'once',
      createdAt: 1,
    };
    const { payload } = encodeOpencodeImport([perm], ctx());
    expect(payload.messages[0]!.type).toBe('user');
    expect(String(payload.messages[0]!.text)).toContain('【权限】写文件 → 允许一次');
  });

  it('★ 只保留最后一版计划快照（中间态被取代）', () => {
    const plan = (id: string, content: string): UnifiedMessage => ({
      kind: 'plan',
      id,
      turnId: 1,
      entries: [{ content, status: 'pending' }],
      createdAt: 1,
    });
    const { payload } = encodeOpencodeImport([plan('p1', '旧'), plan('p2', '新')], ctx());
    const notes = payload.messages.filter((m) => String(m.text ?? '').includes('【计划】'));
    expect(notes).toHaveLength(1);
    expect(String(notes[0]!.text)).toContain('新');
  });

  it('★ 模型标签解析：slug 拆分；无 `/` 的旧引擎别名落到 fallback 并如实标注', () => {
    expect(opencodeV2ModelRef('prov/m1')).toEqual({ providerID: 'prov', id: 'm1' });
    expect(opencodeV2ModelRef('prov/m1', 'high')).toEqual({ providerID: 'prov', id: 'm1', variant: 'high' });
    expect(opencodeV2ModelRef('minimax-m3')).toBeUndefined();

    const bad = encodeOpencodeImport([assistantText('x')], ctx({ model: 'minimax-m3' }));
    expect(bad.payload.info.model).toEqual({ providerID: 'opencode', id: 'unknown' });
    expect(bad.stats.extra?.modelSource).toBe('fallback');
  });

  it('★ 消息 id 全局唯一且形状与引擎同构（26 字符前缀）', () => {
    const a = ocMsgId(1_700_000_000_000);
    const b = ocMsgId(1_700_000_000_000);
    expect(a).not.toBe(b); // 同毫秒内也不碰撞
    expect(a).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(ocIdentifier(1_700_000_000_000)).toHaveLength(26);
  });

  it('★ 两次编码产出不同 id（重复 import 同一批 id 实测 500）', () => {
    const one = encodeOpencodeImport([user('hi'), assistantText('yo')], ctx());
    const two = encodeOpencodeImport([user('hi'), assistantText('yo')], ctx());
    const ids1 = one.payload.messages.map((m) => m.id);
    const ids2 = two.payload.messages.map((m) => m.id);
    expect(ids1).not.toEqual(ids2);
  });
});

// ============================================================ ② 注入编排

describe('injectOpencodeV2History：删占位 → 导入 → 回读校验', () => {
  it('★ 顺序：先 DELETE 占位会话，再 import（颠倒必 409）', async () => {
    const { transport, calls } = fakeTransport();
    await injectOpencodeV2History(transport, [user('hi')], ctx());
    expect(calls[0]).toBe('delete');
    expect(calls[1]).toBe('import');
    expect(calls).toContain('read'); // 回读校验也跑了
  });

  it('★ 回读校验覆盖导入的每条消息 id', async () => {
    const { transport, imported } = fakeTransport();
    await injectOpencodeV2History(transport, [user('a'), assistantText('b')], ctx());
    const payload = imported[0] as { messages: Array<{ id: string }> };
    const expected = payload.messages.map((m) => m.id);
    const got = await transport.readMessageIds('ses_test_1');
    expect(new Set(expected)).toEqual(new Set(got));
  });

  it('★ 200 但未物化（回读缺条）→ 抛错（调用方回落文本种子，不静默）', async () => {
    const { transport } = fakeTransport({ readIds: () => [] });
    await expect(injectOpencodeV2History(transport, [user('hi')], ctx())).rejects.toThrow(/readback verification failed/);
  });

  it('清占位失败 → 抛错（不带着脏 id 硬导）', async () => {
    const { transport, calls } = fakeTransport({ deleteOk: false });
    await expect(injectOpencodeV2History(transport, [user('hi')], ctx())).rejects.toThrow(/failed to clear placeholder/);
    expect(calls).not.toContain('import');
  });

  it('导入失败 → 抛错并带服务端状态码', async () => {
    const { transport } = fakeTransport({ importOk: false, importStatus: 500 });
    await expect(injectOpencodeV2History(transport, [user('hi')], ctx())).rejects.toThrow(/import failed \(HTTP 500/);
  });

  it('★ 409（id 被占）→ 再删一次重试一次', async () => {
    const calls: string[] = [];
    let attempts = 0;
    const transport: OpencodeV2InjectTransport = {
      async importSession() {
        calls.push('import');
        attempts++;
        if (attempts === 1) return { ok: false, status: 409 };
        return { ok: true, status: 200 };
      },
      async deleteSession() {
        calls.push('delete');
        return { ok: true, status: 204 };
      },
      async readMessageIds() {
        calls.push('read');
        return [];
      },
    };
    // 回读恒空 → 最终仍会失败，但**重试路径**必须发生（delete→import→delete→import）。
    await expect(injectOpencodeV2History(transport, [user('hi')], ctx())).rejects.toThrow();
    expect(calls.filter((c) => c === 'import')).toHaveLength(2);
    expect(calls.filter((c) => c === 'delete')).toHaveLength(2);
  });

  it('★ 无消息可注入：不算失败，也不假装注入（不调 transport）', async () => {
    const { transport, calls } = fakeTransport();
    const stats = await injectOpencodeV2History(transport, [thinking('  ')], ctx());
    expect(stats.turns).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

// ============================================================ ③ 注册面

describe('opencodeNativeCodec：注册面与形状闸门', () => {
  it('协议级：有 inject，没有 encode/materialize', () => {
    expect(opencodeNativeCodec.engine).toBe('opencode');
    expect(typeof opencodeNativeCodec.inject).toBe('function');
    expect(opencodeNativeCodec.encode).toBeUndefined();
    expect(opencodeNativeCodec.materialize).toBeUndefined();
  });

  it('能力声明如实：images/toolTurns 皆 true，note 写明 v2 端点与三条特有语义', () => {
    expect(opencodeNativeCodec.capability.images).toBe(true);
    expect(opencodeNativeCodec.capability.toolTurns).toBe(true);
    expect(opencodeNativeCodec.capability.note).toContain('/api/experimental/session/import');
    expect(opencodeNativeCodec.capability.note).toContain('409');
    expect(opencodeNativeCodec.capability.note).toContain('推理链');
  });

  it('available() 恒 true（真闸门在调用方看 transport 有没有实现）', () => {
    expect(opencodeNativeCodec.available?.()).toBe(true);
  });

  it('★ 通道缺失/形状不符 → 抛可读错误（绝不静默降级）', async () => {
    await expect(opencodeNativeCodec.inject!([user('hi')], ctx())).rejects.toThrow(/注入通道缺失/);
    await expect(
      opencodeNativeCodec.inject!([user('hi')], ctx({ transport: { importSession: () => undefined } })),
    ).rejects.toThrow(/缺少 deleteSession/);
  });

  it('★ 形状齐备 → 正常注入并返回如实统计', async () => {
    const { transport } = fakeTransport();
    const stats = await opencodeNativeCodec.inject!(
      [user('hi'), assistantText('yo'), toolCall()],
      ctx({ transport }),
    );
    expect(stats.turns).toBe(1);
    expect(stats.toolCalls).toBe(1);
    expect(Number(stats.extra?.messages)).toBeGreaterThan(0);
  });
});
