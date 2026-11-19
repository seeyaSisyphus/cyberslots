/**
 * dsh protocol 单测 —— 0.1.3-alpha.1 起的 wire 面：
 *  - follow 开流带 assistantStream:true（实时增量开关）；
 *  - assistant-stream 帧归一化：text/reasoning 携 attemptId、usage 复用计量面、
 *    block 边界与 start/end 静默；
 *  - 快照 assistantStream 基线展开（紧凑 text-chunks/reasoning-chunks/raw chunk）；
 *  - assistant/message settlement 归一化（正文/思考全文 + usage）、attempt 静默；
 *  - tool/result 归一化两代形态同取：v4 一等工具消息（callId/正文/isError 挂 message）
 *    与 v3 包装消息（ToolResultBlock）—— callId 是调用卡收终态的唯一对账键；
 *  - commands/execute 第三参 = submittedAttachments（旧名 images 已被取代）。
 * 纯函数直测，不起进程、不打桩。
 */

import { describe, expect, it } from 'vitest';

import { assistantChunkKeyOf, commandsExecuteArgs, followOpenPayload, followStreamId, normalizeEventsItem, normalizeFollowItem, normalizeSubagentMode, parseSessionProjections, parseSubagentDetail, sessionProjectionsArgs, subagentFollowOpenPayload, subagentFollowStreamId } from './protocol';

/** 构造一帧 assistant-stream（默认 chunk 形）。 */
function chunkFrame(chunk: unknown): Record<string, unknown> {
  return { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 2, index: 0, time: 1, chunk } };
}

describe('dsh protocol（0.1.3+ wire 面）', () => {
  it('权限目录变更静默：固定权限选项不消费宿主目录', () => {
    expect(normalizeEventsItem({ type: 'emit', event: 'permission-presets/catalog-changed', args: [] })).toBeNull();
  });

  it('模型目录信号仍触发刷新，未知权限事件仍记账', () => {
    for (const event of ['llm/adapters-updated', 'settings/document-updated']) {
      expect(normalizeEventsItem({ type: 'emit', event, args: [] })).toEqual({ kind: 'catalogSignal', event });
    }
    const frame = { type: 'emit', event: 'permission-presets/future-event', args: [] };
    expect(normalizeEventsItem(frame)).toEqual({ kind: 'unknown', frameType: `emit:${frame.event}`, raw: frame });
  });

  it('★ 0.1.7 插件管理族：changed 归一为 pluginsChange，安装日志/进度仍静默', () => {
    // 这三条是 0.1.7 起新增进转发白名单的（packages/api/remotes/src/remote-events.ts）。
    // `plugin-manager/changed` 是 profile 插件拓扑变了的信号（管理器每次包/组合操作
    // 收尾都发）→ **必须归一**：消费方据此提示「新建会话才生效」并复读加载状态；
    // 静默它 = 用户配了插件却没生效，界面上没有任何解释（U3 前的实际行为）。
    expect(normalizeEventsItem({ type: 'emit', event: 'plugin-manager/changed', args: [{ reason: 'bundle' }] }))
      .toEqual({ kind: 'pluginsChange', reason: 'bundle' });
    // reason 缺失/未知**仍是变更**（白名单语义不看取值）：落到 'unknown' 而非 null。
    expect(normalizeEventsItem({ type: 'emit', event: 'plugin-manager/changed', args: [] }))
      .toEqual({ kind: 'pluginsChange', reason: 'unknown' });
    // 安装日志/安装进度是**安装过程**的流式诊断（本程序不发起安装）→ 仍静默，否则
    // compatAudit 会被噪音灌满，真正的协议漂移反而看不见。
    for (const event of ['plugin-manager/install-log', 'plugin-manager/install-state']) {
      expect(normalizeEventsItem({ type: 'emit', event, args: [] })).toBeNull();
    }
    // 反向：**未知**的 plugin-manager 子事件仍必须记账（静默表是白名单不是前缀匹配）。
    const frame = { type: 'emit', event: 'plugin-manager/future-event', args: [] };
    expect(normalizeEventsItem(frame)).toEqual({ kind: 'unknown', frameType: `emit:${frame.event}`, raw: frame });
  });

  it('follow 开流带 assistantStream:true', () => {
    expect(followOpenPayload('ses1')).toEqual({
      args: { request: { address: { kind: 'session', sessionId: 'ses1' }, assistantStream: true } },
    });
  });

  it('子代理 follow：address.kind=subagent（parent/child/mode 三件套，官方 openChild 同款）', () => {
    expect(subagentFollowOpenPayload('parent-1', 'child-1', 'continuable')).toEqual({
      args: {
        request: {
          address: { kind: 'subagent', parentSessionId: 'parent-1', childSessionId: 'child-1', mode: 'continuable' },
          assistantStream: true,
        },
      },
    });
  });

  it('子代理 follow 的 streamId 与会话流分域（同一 WS 多路复用不碰撞）', () => {
    expect(subagentFollowStreamId('child-1')).toBe('subfollow:child-1');
    expect(followStreamId('child-1')).toBe('follow:child-1');
    expect(subagentFollowStreamId('child-1')).not.toBe(followStreamId('child-1'));
  });

  it('catalog 的 mode → 地址值域：未知/缺省/垃圾值一律收敛 unknown（绝不猜）', () => {
    expect(normalizeSubagentMode('continuable')).toBe('continuable');
    expect(normalizeSubagentMode('one-shot')).toBe('one-shot');
    expect(normalizeSubagentMode(undefined)).toBe('unknown');
    expect(normalizeSubagentMode('future-mode')).toBe('unknown');
  });

  it('commands/execute 第三参 = submittedAttachments（旧名 images 会被 exact-keys 拒绝）', () => {
    expect(commandsExecuteArgs('ses1', '/permission workspace-write')).toEqual({
      agentId: 'ses1',
      line: '/permission workspace-write',
      submittedAttachments: [],
    });
  });

  it('assistant-stream chunk：text/reasoning 携 attemptId + 旁路去重键，usage 走计量面', () => {
    const text = normalizeFollowItem('ses1', chunkFrame({ type: 'text-delta', index: 0, text: 'hi' }));
    expect(text).toEqual({ kind: 'textDelta', sessionId: 'ses1', text: 'hi', attemptId: 'a1' });
    expect(assistantChunkKeyOf(text!)).toBe('a1\u00002\u00000\u00001');

    const thinking = normalizeFollowItem('ses1', chunkFrame({ type: 'reasoning-delta', index: 0, text: 'why' }));
    expect(thinking).toEqual({ kind: 'thinkingDelta', sessionId: 'ses1', text: 'why', attemptId: 'a1' });
    expect(assistantChunkKeyOf(thinking!)).toBe('a1\u00002\u00000\u00001');

    const usage = normalizeFollowItem('ses1', chunkFrame({ type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 } }));
    expect(usage).toEqual({ kind: 'usage', sessionId: 'ses1', usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 0, reasoning: 0 } });
    expect(assistantChunkKeyOf(usage!)).toBe('a1\u00002\u00000\u00001');

    // 旧版/畸形帧缺 revision/index/time：不去重（宁可重复也不吞合法新内容）。
    const unkeyed = normalizeFollowItem('ses1', {
      type: 'assistant-stream',
      frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: 'hi' } },
    });
    expect(unkeyed).toEqual({ kind: 'textDelta', sessionId: 'ses1', text: 'hi', attemptId: 'a1' });
    expect(assistantChunkKeyOf(unkeyed!)).toBeUndefined();
    expect(normalizeFollowItem('ses1', chunkFrame({ type: 'block-start', index: 0, blockType: 'text' }))).toBeNull();
  });

  it('assistant-stream start/end 静默（台账由首帧增量与 settlement 自愈）', () => {
    for (const type of ['start', 'end']) {
      expect(normalizeFollowItem('ses1', { type: 'assistant-stream', frame: { type, attemptId: 'a1', revision: 1, index: 0 } })).toBeNull();
    }
  });

  it('快照 assistantStream 基线展开为累积全文', () => {
    const value = {
      type: 'snapshot',
      cursor: 7,
      records: [],
      projections: { values: {} },
      assistantStream: {
        revision: 4,
        activeAttempt: {
          attemptId: 'a1',
          startedAfterSeq: 3,
          turn: 1,
          step: 1,
          nextIndex: 3,
          stream: [
            { type: 'text-chunks', time0: 1, index: 0, dt: [1], texts: ['He', 'llo'] },
            { type: 'chunk', time: 3, chunk: { type: 'text-delta', index: 0, text: '!' } },
            { type: 'reasoning-chunks', time0: 4, index: 1, dt: [], texts: ['think'] },
            { type: 'tool-call-chunks', time0: 5, index: 2, dt: [], id: 'c1', args: ['{}'] },
          ],
        },
      },
    };
    const evt = normalizeFollowItem('ses1', value);
    expect(evt).toMatchObject({ kind: 'followSnapshot', cursor: 7 });
    expect((evt as { events: unknown[] }).events).toContainEqual({
      kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', text: 'Hello!', thinking: 'think',
    });
  });

  it('快照无 assistantStream = 无基线事件', () => {
    const evt = normalizeFollowItem('ses1', { type: 'snapshot', cursor: 1, records: [], projections: { values: {} } });
    expect((evt as { events: unknown[] }).events).toEqual([]);
  });

  it('assistant/message settlement：正文/思考全文 + usage；attempt 静默', () => {
    const settled = normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 9,
        time: 1,
        data: {
          turn: 1,
          step: 2,
          message: { role: 'assistant', content: [{ type: 'text', text: 'done' }, { type: 'reasoning', text: 'r' }] },
          usage: { inputTokens: 5, outputTokens: 1 },
        },
      },
    });
    expect(settled).toEqual({
      kind: 'assistantSettled',
      sessionId: 'ses1',
      turn: 1,
      step: 2,
      text: 'done',
      thinking: 'r',
      usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      seq: 9,
      time: 1,
    });
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'assistant/attempt', seq: 10, time: 2, data: { turn: 1, step: 2, stream: [] } },
    })).toBeNull();
  });

  it('★ llm/retry → retryScheduled（失败原因/次数/上限全量归一；链首事件是唯一可见信号）', () => {
    // 帧形取自 2026-10-18 真机会话（session-format v4）：直连上游 h2 流卡死，
    // 首轮 300s idle timeout 后落这一条。此前它被当「无 UI 面」静默 → 用户只看到
    // Working…；必须完整透传 retry/maxRetries/failure 才能公告「第几次、为什么」。
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'llm/retry',
        seq: 23,
        time: 1792326999634,
        data: {
          retryId: '7d3c67ed-8bbd-46ab-89ce-6c7a791ab0eb',
          turn: 1,
          step: 1,
          provider: 'deepseek-official',
          mode: 'normal',
          policyKey: '["normal",5,["EMPTY_RESPONSE","RATE_LIMIT","SERVER","TIMEOUT","TRANSPORT"],500,10000,0.1]',
          retry: 1,
          maxRetries: 5,
          delayMs: 468.35367182089163,
          failure: { message: 'DeepSeek Messages stream idle timeout', code: 'TIMEOUT' },
        },
      },
    })).toEqual({
      kind: 'retryScheduled',
      sessionId: 'ses1',
      retryId: '7d3c67ed-8bbd-46ab-89ce-6c7a791ab0eb',
      turn: 1,
      step: 1,
      provider: 'deepseek-official',
      mode: 'normal',
      retry: 1,
      maxRetries: 5,
      delayMs: 468.35367182089163,
      failureMessage: 'DeepSeek Messages stream idle timeout',
      failureCode: 'TIMEOUT',
      seq: 23,
      time: 1792326999634,
    });
  });

  it('★ llm/retry 缺 retryId/retry = 协议漂移 → unknown 记账（不猜链号、不静默）', () => {
    for (const data of [
      { turn: 1, step: 1, retry: 1, failure: { message: 'x' } },
      { retryId: 'r1', turn: 1, step: 1, failure: { message: 'x' } },
    ]) {
      expect(normalizeFollowItem('ses1', { type: 'event', event: { type: 'llm/retry', seq: 2, time: 1, data } }))
        .toMatchObject({ kind: 'unknown', frameType: 'event:llm/retry:bad-payload' });
    }
  });

  it('llm/retry-started 仍静默（只标记退避结束，无新增可行动信息）', () => {
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'llm/retry-started', seq: 24, time: 1, data: { retryId: 'r1', turn: 1, step: 1, retry: 1 } },
    })).toBeNull();
  });

  it('★ tool/result（v4 一等工具消息）：callId/正文/isError 全取自 message', () => {
    // 帧形取自 0.1.7-rc.2 真实会话抓取（session-format v4）：callId 在 message 上
    // 而非 content[0] 的 ToolResultBlock 里 —— 取不到就等于结果卡与调用卡对不上号，
    // 调用卡永远停在 in_progress（卡面「Generating…」不落、工具组永不折叠）。
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 881,
        time: 7,
        data: {
          turn: 3,
          step: 16,
          message: {
            id: '4527fc18',
            role: 'tool',
            source: { kind: 'tool', callId: 'call_00_uexZ' },
            toolCallId: 'call_00_uexZ',
            content: [{ type: 'text', text: 'started background job pwsh-68' }],
            isError: false,
          },
        },
      },
    })).toEqual({
      kind: 'toolResult',
      sessionId: 'ses1',
      callId: 'call_00_uexZ',
      isError: false,
      text: 'started background job pwsh-68',
      seq: 881,
      time: 7,
    });
  });

  it('tool/result：callId 只落在 source.callId 上也算数，多 text 块按行拼', () => {
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 5,
        time: 2,
        data: {
          turn: 1,
          step: 2,
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call-src' },
            content: [{ type: 'text', text: 'line1' }, { type: 'reasoning', text: 'ignored' }, { type: 'text', text: 'line2' }],
          },
        },
      },
    })).toMatchObject({ kind: 'toolResult', callId: 'call-src', text: 'line1\nline2', isError: false });
  });

  it('tool/result：v3 包装形态（ToolResultBlock 承载 callId 与正文）仍照旧解析', () => {
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 6,
        time: 3,
        data: {
          turn: 1,
          step: 3,
          message: {
            role: 'user',
            content: [{ type: 'tool-result', toolCallId: 'call-v3', isError: false, content: [{ type: 'text', text: 'legacy ok' }] }],
          },
        },
      },
    })).toMatchObject({ kind: 'toolResult', callId: 'call-v3', text: 'legacy ok', isError: false });
  });

  it('tool/result：中断补偿（data.error + isError）判 failed', () => {
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 7,
        time: 4,
        data: {
          turn: 1,
          step: 4,
          error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call-x' },
            toolCallId: 'call-x',
            content: [{ type: 'text', text: 'interrupted' }],
            isError: true,
          },
        },
      },
    })).toMatchObject({ kind: 'toolResult', callId: 'call-x', isError: true, text: 'interrupted' });
  });

  // ── 图片块（read_image / 插件工具 / 返回截图的 MCP 工具）──────────────────────
  // 形状口径 = dsh 源码 payload-validation.ts 的 imageAttachmentValue（键集恰好
  // {type,attachment}；attachment = 五必填 + 可选 name；mediaType 四型白名单）。
  // 旧实现只拼 type==='text' 的块 → 图片引用被整块丢弃，卡上只剩文字。
  const IMAGE_SHA = 'a'.repeat(64);
  const imageBlock = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: 'image',
    attachment: {
      attachmentId: `sha256:${IMAGE_SHA}`,
      mediaType: 'image/png',
      bytes: 1058,
      width: 462,
      height: 154,
      name: 'shot.png',
      ...over,
    },
  });

  it('★ tool/result（v4）：content 里的 image 块连同完整引用一起归一化（不再只剩文字）', () => {
    const evt = normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 20,
        time: 9,
        data: {
          turn: 2,
          step: 5,
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call-img' },
            toolCallId: 'call-img',
            content: [{ type: 'text', text: '<path>/tmp/shot.png</path>' }, imageBlock()],
            isError: false,
          },
        },
      },
    });
    expect(evt).toMatchObject({
      kind: 'toolResult',
      callId: 'call-img',
      text: '<path>/tmp/shot.png</path>',
      images: [{
        attachmentId: `sha256:${IMAGE_SHA}`,
        mediaType: 'image/png',
        bytes: 1058,
        width: 462,
        height: 154,
        name: 'shot.png',
      }],
    });
    // 有图时不留畸形台账（两个字段互斥，消费端据此判「这条结果有没有图」）。
    expect((evt as { droppedImages?: unknown }).droppedImages).toBeUndefined();
  });

  it('tool/result（v3 包装形态）：图片块嵌在 ToolResultBlock 的 content[] 里同样取到', () => {
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 21,
        time: 10,
        data: {
          turn: 2,
          step: 6,
          message: {
            role: 'user',
            content: [{
              type: 'tool-result',
              toolCallId: 'call-v3-img',
              isError: false,
              content: [{ type: 'text', text: 'legacy image' }, imageBlock({ name: undefined })],
            }],
          },
        },
      },
    })).toMatchObject({
      kind: 'toolResult',
      callId: 'call-v3-img',
      text: 'legacy image',
      // name 缺省时**不塞键**（而非塞 undefined）：键集可判。
      images: [{ attachmentId: `sha256:${IMAGE_SHA}`, mediaType: 'image/png', bytes: 1058, width: 462, height: 154 }],
    });
  });

  it('tool/result：纯文本结果**不建** images / droppedImages 键（旧行为逐字不变）', () => {
    const evt = normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 22,
        time: 11,
        data: {
          turn: 2,
          step: 7,
          message: { role: 'tool', toolCallId: 'call-txt', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    });
    expect(evt).toEqual({ kind: 'toolResult', sessionId: 'ses1', callId: 'call-txt', isError: false, text: 'ok', meta: undefined, seq: 22, time: 11 });
  });

  it('★ tool/result：畸形图片引用如实丢弃 + 留审计，绝不抛错也不冒充有图', () => {
    // 六种与 dsh 校验器不符的形态（各对应源码里一条 assert），**全是真实的
    // `{type:'image',attachment}` 块**（裸 attachment 对象不是合法块，压根不进计数）：
    //   · attachment 不是对象；· attachmentId 为空串；
    //   · mediaType 不在四型白名单；· bytes 为负（countValue）；
    //   · width 为 0（positiveIntegerValue）；· height 缺失。
    const bad: unknown[] = [
      { type: 'image', attachment: null },
      { type: 'image', attachment: { attachmentId: '', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      imageBlock({ mediaType: 'image/svg+xml' }),
      imageBlock({ bytes: -1 }),
      imageBlock({ width: 0 }),
      {
        type: 'image',
        attachment: { attachmentId: `sha256:${IMAGE_SHA}`, mediaType: 'image/png', bytes: 1, width: 1 },
      },
    ];
    const evt = normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 23,
        time: 12,
        data: {
          turn: 2,
          step: 8,
          message: {
            role: 'tool',
            toolCallId: 'call-bad-img',
            // 混一条**合法**引用：坏块只丢自己，好图照常留下（不是整条结果报废）。
            content: [{ type: 'text', text: 'partial' }, ...bad, imageBlock()],
          },
        },
      },
    });
    expect(evt).toMatchObject({ kind: 'toolResult', callId: 'call-bad-img', text: 'partial' });
    const withImages = evt as { images?: unknown[]; droppedImages?: unknown[] };
    expect(withImages.images).toHaveLength(1);
    expect(withImages.droppedImages).toEqual(bad.map(() => ({ reason: 'malformed' })));
  });

  it('未知事件仍走 unknown 记账', () => {
    expect(normalizeFollowItem('ses1', { type: 'event', event: { type: 'future/thing', seq: 11, time: 3, data: {} } }))
      .toMatchObject({ kind: 'unknown', frameType: 'event:future/thing' });
  });

  // 动态工作流四事件（运行树唯一载体）：实测载荷逐字（会话 session-a9e6949b）。
  it('★ tool-workflow/* 四事件归一化（含成员序号与外层日志 seq 不撞键）', () => {
    const at = (event: unknown) => normalizeFollowItem('ses1', { type: 'event', event });
    expect(at({ type: 'tool-workflow/run-start', seq: 1074, time: 1, data: { runId: 'r1', name: 'audit' } }))
      .toMatchObject({ kind: 'workflowRunStart', sessionId: 'ses1', runId: 'r1', name: 'audit', seq: 1074 });
    // 载荷 seq=2 是**成员序号**，必须落到 memberSeq；外层日志 seq=1082 落到 seq（不互相覆写）。
    expect(at({ type: 'tool-workflow/agent-start', seq: 1082, time: 2, data: { runId: 'r1', seq: 2, label: 'audit 35', phase: 'Per-version audit', childId: 'c1' } }))
      .toMatchObject({ kind: 'workflowAgentStart', sessionId: 'ses1', runId: 'r1', memberSeq: 2, label: 'audit 35', phase: 'Per-version audit', childId: 'c1', seq: 1082 });
    expect(at({ type: 'tool-workflow/agent-end', seq: 1093, time: 3, data: { runId: 'r1', seq: 2, outcome: 'failed' } }))
      .toMatchObject({ kind: 'workflowAgentEnd', sessionId: 'ses1', runId: 'r1', memberSeq: 2, outcome: 'failed', seq: 1093 });
    expect(at({ type: 'tool-workflow/run-end', seq: 1144, time: 4, data: { runId: 'r1', stopReason: 'error' } }))
      .toMatchObject({ kind: 'workflowRunEnd', sessionId: 'ses1', runId: 'r1', stopReason: 'error', seq: 1144 });
  });

  it('★ tool-workflow/* 缺关键字段降级 unknown（不静默）', () => {
    const at = (event: unknown) => normalizeFollowItem('ses1', { type: 'event', event });
    expect(at({ type: 'tool-workflow/run-start', seq: 1, time: 1, data: { name: 'no-run-id' } }))
      .toMatchObject({ kind: 'unknown', frameType: 'event:tool-workflow/run-start:no-runId' });
    expect(at({ type: 'tool-workflow/agent-start', seq: 2, time: 2, data: { runId: 'r1', label: 'x' } }))
      .toMatchObject({ kind: 'unknown', frameType: 'event:tool-workflow/agent-start:bad-payload' });
    expect(at({ type: 'tool-workflow/agent-end', seq: 3, time: 3, data: { runId: 'r1' } }))
      .toMatchObject({ kind: 'unknown', frameType: 'event:tool-workflow/agent-end:bad-payload' });
    expect(at({ type: 'tool-workflow/run-end', seq: 4, time: 4, data: { stopReason: 'completed' } }))
      .toMatchObject({ kind: 'unknown', frameType: 'event:tool-workflow/run-end:no-runId' });
  });

  it('agent-start 无 phase：不塞 phaseTitle 键（缺失与空串可判）', () => {
    const evt = normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'tool-workflow/agent-start', seq: 9, time: 1, data: { runId: 'r1', seq: 1, label: 'solo', childId: 'c9' } },
    });
    expect(evt).toMatchObject({ kind: 'workflowAgentStart', memberSeq: 1, childId: 'c9' });
    expect((evt as { phase?: string }).phase).toBeUndefined();
  });

  // dsh goal（长任务模式）：`goal/change` 全量快照 → goal.update。
  it('goal/change create：归一为 goal 快照（phase → status 直传）', () => {
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'goal/change', seq: 12, time: 4,
        data: {
          kind: 'goal/change', version: 1, operation: 'create',
          goal: { id: 'goal-1', revision: 1, objective: '做两个 turn', phase: 'active', maxGoalRounds: 256 },
          roundsStarted: 0, createdAt: 1, updatedAt: 1,
        },
      },
    })).toMatchObject({
      kind: 'goalChange', sessionId: 'ses1', operation: 'create',
      goal: { objective: '做两个 turn', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 },
    });
  });

  it('goal/change pause/complete：phase 映射到 status', () => {
    const at = (phase: string) => normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'goal/change', seq: 13, time: 5, data: { operation: 'pause', goal: { objective: 'x', phase } } },
    });
    expect(at('paused')).toMatchObject({ goal: { status: 'paused' } });
    expect(at('complete')).toMatchObject({ goal: { status: 'complete' } });
    expect(at('blocked')).toMatchObject({ goal: { status: 'blocked' } });
  });

  it('★ goal/change 携 createdAt → createdAtMs（重载后锚定耗时的唯一绝对时刻）', () => {
    // dsh 不给 timeUsedSeconds（恒 0），渲染层只能自走表；而走表基线在重挂载
    //（手机重进会话 / 桌面切回）时会归零 → 耗时「重新从 0 计」。createdAt 是
    // 绝对创建时刻，据此算 now − createdAt 即可跨重载稳定。
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'goal/change', seq: 4, time: 1,
        data: {
          kind: 'goal/change', version: 1, operation: 'create',
          goal: { id: 'goal-1', revision: 1, objective: 'x', phase: 'active', maxGoalRounds: 40 },
          roundsStarted: 0, createdAt: 1790653860722, updatedAt: 1790653860722,
        },
      },
    })).toMatchObject({ goal: { createdAtMs: 1790653860722 } });
  });

  it('goal/change 无 createdAt（旧形态）：不塞 undefined 键', () => {
    const evt = normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'goal/change', seq: 5, time: 2, data: { operation: 'create', goal: { objective: 'x', phase: 'active' } } },
    });
    expect((evt as { goal: Record<string, unknown> }).goal).not.toHaveProperty('createdAtMs');
  });

  it('goal/change clear：tombstone（无 goal）归一为 goal: null', () => {
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'goal/change', seq: 14, time: 6, data: { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'goal-1' }, clearedAt: 2 } },
    })).toMatchObject({ kind: 'goalChange', sessionId: 'ses1', operation: 'clear', goal: null });
  });

  // ★ 轮次（roundsStarted/maxGoalRounds）—— 帧形取自实测 4 轮 goal 会话
  //（seq4 create{roundsStarted:0} / seq11,25,35,45 user/message{source.round:1..4}
  //  / seq56 complete{roundsStarted:4}）。
  it('★ goal/change 携轮次：roundsStarted 取自事件顶层的 data.roundsStarted', () => {
    // 陷阱：roundsStarted 不在 goal 里，而在**事件 data 顶层**（goal 里只有 maxGoalRounds）。
    // 取错层级 → 恒 undefined → 轮次永不显示（且不报错）。
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'goal/change', seq: 56, time: 9,
        data: {
          kind: 'goal/change', version: 1, operation: 'complete',
          goal: { id: 'goal-1', revision: 2, objective: '做四轮', phase: 'complete', maxGoalRounds: 256 },
          roundsStarted: 4, createdAt: 1, updatedAt: 9,
        },
      },
    })).toMatchObject({
      kind: 'goalChange', operation: 'complete',
      goal: { status: 'complete', roundsStarted: 4, maxGoalRounds: 256 },
    });
  });

  it('★ user/message 携 source.round = 实时轮次信号（goal/change 不随轮次提交）', () => {
    // 这是续跑轮**唯一**的实时信号：实测 4 轮 goal 只有 create/complete 两个
    // goal/change，中间轮次推进全在这条上。丢了它 → 计数停在 create 时的 0。
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'user/message', seq: 11, time: 2,
        data: {
          id: 'msg-1', role: 'user', content: [{ type: 'text', text: 'continue' }],
          source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 3 },
        },
      },
    })).toMatchObject({ kind: 'userMessage', messageId: 'msg-1', goalRound: 3 });
  });

  it('user/message 非 goal 来源（user/plugin/宿主注入）不带轮次', () => {
    const at = (source: unknown) => normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'user/message', seq: 12, time: 3, data: { id: 'm', source } },
    });
    // 用户真实提问（有 rpcId）
    expect(at({ kind: 'user', rpcId: 'r1' })).toMatchObject({ kind: 'userMessage', rpcId: 'r1' });
    expect(at({ kind: 'user', rpcId: 'r1' })).not.toHaveProperty('goalRound');
    // 宿主注入的上下文块（agent-instructions / runtime-context / skill-catalog）与 plugin
    for (const kind of ['plugin', 'agent-instructions', 'runtime-context', 'skill-catalog']) {
      expect(at({ kind })).not.toHaveProperty('goalRound');
    }
  });

  it('goal/change 无 roundsStarted（旧形态/裁剪载荷）：不塞 undefined 键', () => {
    const evt = normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'goal/change', seq: 15, time: 7, data: { operation: 'create', goal: { objective: 'x', phase: 'active' } } },
    });
    expect((evt as { goal: Record<string, unknown> }).goal).not.toHaveProperty('roundsStarted');
    expect((evt as { goal: Record<string, unknown> }).goal).not.toHaveProperty('maxGoalRounds');
  });

  it('★ goal.phase 缺失时按 operation 反推相位（不得一律回退 active）', () => {
    // 防御纵深：zod 保证线上恒有 phase，但若缺失而一律回退 'active'，
    // pause/complete 会被错报成「进行中」→ 完成公告与 cancel 连带暂停全走错分支。
    const at = (operation: string) => normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'goal/change', seq: 16, time: 8, data: { operation, goal: { objective: 'x' } } },
    });
    expect(at('pause')).toMatchObject({ goal: { status: 'paused' } });
    expect(at('complete')).toMatchObject({ goal: { status: 'complete' } });
    expect(at('block')).toMatchObject({ goal: { status: 'blocked' } });
    // 真正不确定时（create/edit/resume）才回退 active
    for (const op of ['create', 'edit', 'resume']) {
      expect(at(op)).toMatchObject({ goal: { status: 'active' } });
    }
  });

  it('快照 contextPressure 投影归一：used = projectedTokens ?? pressureTokens，size = contextWindow', () => {
    // wire schema 见 deepseek-harness packages/llm/token-meter/src/usage-projection.ts
    // （pressureSchema：三键全部可选；projectedTokens 面向下一次请求回答占用）。
    const snap = (contextPressure: unknown) => normalizeFollowItem('ses1', {
      type: 'snapshot', cursor: 1, records: [], projections: { values: { contextPressure } },
    });
    expect(snap({ pressureTokens: 40_000, projectedTokens: 45_000, contextWindow: 128_000 }))
      .toMatchObject({ kind: 'followSnapshot', contextPressure: { used: 45_000, size: 128_000 } });
    // 只有 pressureTokens（采样后 surface 未动的形态）：回落 pressureTokens。
    expect(snap({ pressureTokens: 40_000, contextWindow: 128_000 }))
      .toMatchObject({ contextPressure: { used: 40_000, size: 128_000 } });
    // 全新会话无计量（空投影值）：contextPressure = null（适配器据此不补帧）。
    expect(snap({})).toMatchObject({ contextPressure: null });
    // 快照没有该投影键：undefined（与 modelSelection 同口径的「无键 = undefined」）。
    expect(normalizeFollowItem('ses1', { type: 'snapshot', cursor: 1, records: [], projections: { values: {} } }))
      .toMatchObject({ contextPressure: undefined });
  });
});
// ★ goal 投影（`projections.values.goal`）—— 跨「程序退出」恢复 goal 的**权威**来源。
// 实测帧形（probe：session-projprobe-8386 真实 follow 快照）：
//   keys: title, goal, tokenUsage, contextPressure, ...
//   goal = {goal:{id,revision,objective,phase,maxGoalRounds}, roundsStarted, createdAt, updatedAt}
describe('dsh protocol · goal 投影解析', () => {
  const snap = (goalVal: unknown) => ({
    type: 'snapshot', cursor: 42, records: [],
    projections: { asOfSeq: 42, values: { goal: goalVal } },
  });

  it('★ 携活跃 goal 投影 → 解析出目标/相位/轮次/绝对时刻（不依赖 records）', () => {
    const evt = normalizeFollowItem('ses1', snap({
      goal: { id: 'g1', revision: 2, objective: '长跑目标', phase: 'active', maxGoalRounds: 40 },
      roundsStarted: 7, createdAt: 1790761353563, updatedAt: 1790764953563,
    }));
    expect(evt).toMatchObject({
      kind: 'followSnapshot',
      goalProjection: {
        objective: '长跑目标', status: 'active',
        roundsStarted: 7, maxGoalRounds: 40,
        createdAtMs: 1790761353563, updatedAtMs: 1790764953563,
      },
    });
  });

  it('投影为 null（无活跃 goal）→ goalProjection: null（与「缺键」区分开）', () => {
    expect(normalizeFollowItem('ses1', snap(null))).toMatchObject({ goalProjection: null });
  });

  it('无 goal 键（服务端未给该投影）→ 值为 undefined（调用方据此回退 records 回放）', () => {
    const evt = normalizeFollowItem('ses1', {
      type: 'snapshot', cursor: 1, records: [], projections: { values: { title: 'x' } },
    });
    // 关键是**值**为 undefined（适配器据此走 records 回退路径）；
    // 不代表「无活跃 goal」（那是显式 null）。
    expect((evt as { goalProjection?: unknown }).goalProjection).toBeUndefined();
  });

  it('投影里 goal 缺 objective（异常形态）→ 视同无 goal（不造空条）', () => {
    expect(normalizeFollowItem('ses1', snap({ goal: { id: 'g1', phase: 'active' }, roundsStarted: 3 })))
      .toMatchObject({ goalProjection: null });
  });

  it('投影 phase=complete → status complete（终态不误报 active）', () => {
    expect(normalizeFollowItem('ses1', snap({
      goal: { id: 'g1', revision: 3, objective: '跑完了', phase: 'complete', maxGoalRounds: 40 },
      roundsStarted: 12, createdAt: 1, updatedAt: 2,
    }))).toMatchObject({ goalProjection: { status: 'complete', roundsStarted: 12 } });
  });
});

// ★ `session/projections` 回执 → 上下文占用（**压缩后水位回流**的数据源）。
// 线上形取自 dsh 自身：`projection.d.ts` 的 `{pressureTokens?, projectedTokens?,
// contextWindow?}`，官方 UI 同口径 `projectedTokens ?? pressureTokens`
//（`ui-conversation/context-occupancy.ts`）。**不是** `{used,size}`（那是本程序
// 解析后的内部形）—— 混淆两者会让测试假绿而线上取不到值。
describe('dsh protocol · session/projections 投影读取', () => {
  it('★ wire 原形（projectedTokens/contextWindow）→ {used,size}', () => {
    expect(parseSessionProjections({
      asOfSeq: 42,
      values: { contextPressure: { pressureTokens: 900, projectedTokens: 14554, contextWindow: 1_000_000 } },
    })).toEqual({ used: 14_554, size: 1_000_000 });
  });

  it('无 projectedTokens → 回落 pressureTokens（与官方 UI 同优先级）', () => {
    expect(parseSessionProjections({ values: { contextPressure: { pressureTokens: 777, contextWindow: 1000 } } }))
      .toEqual({ used: 777, size: 1000 });
  });

  it('★ 全新会话的空投影（实测线上即 `{}`）→ null（无计量不发数，调用方据此跳过）', () => {
    // 真机实测：新建会话的 `contextPressure` 就是 `{}`。两个字段都缺 = 还没有计量，
    // 归一为 null（不产事件）—— 与 follow 快照分支的 used>0 && size>0 守卫同效。
    expect(parseSessionProjections({ values: { contextPressure: {} } })).toBeNull();
  });

  it('缺 contextPressure 键 / 形状异常 → null（不臆造）', () => {
    expect(parseSessionProjections({ values: {} })).toBeNull();
    expect(parseSessionProjections({ values: { contextPressure: null } })).toBeNull();
    expect(parseSessionProjections(null)).toBeNull();
    expect(parseSessionProjections('nope')).toBeNull();
  });

  it('args 形 = {request:{sessionId}}（session/* 恒单 request 参数）', () => {
    expect(sessionProjectionsArgs('ses1')).toEqual({ request: { sessionId: 'ses1' } });
  });
});

// ★ 子代理**子会话**明细（`session/projections(childId)`）—— 父流拿不到的模型与过程。
// 帧形取自真机探针（真派发一个子代理后读其子会话）：
//   modelSelection = {lastUsed:{provider:'deepseek-official',model:'deepseek-flash',
//                     reasoningEffort:'high'}, next:{...同值}}
//   turnOutline    = [{turn:1, seq:4, prompt:'只回复 OK', response:'OK'}]
describe('dsh protocol · 子代理子会话明细', () => {
  const childProj = (over: Record<string, unknown> = {}) => ({
    asOfSeq: 9,
    values: {
      modelSelection: {
        lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
        next: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
      },
      turnOutline: [{ turn: 1, seq: 4, prompt: '只回复 OK', response: 'OK' }],
      ...over,
    },
  });

  it('★ 真机帧形 → 模型取 lastUsed（`provider/model`）+ 逐回合过程', () => {
    // `lastUsed.reasoningEffort` 与回合的 `prompt` 刻意**不入详情**：卡面没有它们的
    // 消费方（无思考档徽标位；任务书已在 taskPrompt、续跑指令无展示位），按本仓
    // 「无消费方的字段删除而非保留」纪律不解析（wire 帧里带着，证明「被忽略」）。
    expect(parseSubagentDetail(childProj())).toEqual({
      model: 'deepseek-official/deepseek-flash',
      turns: [{ turn: 1, response: 'OK' }],
    });
  });

  it('★ 模型取 lastUsed 而非 next（语义：它**实际用了**哪个，不是下一个用哪个）', () => {
    const v = parseSubagentDetail({
      values: {
        modelSelection: {
          lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' },
          next: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
        },
      },
    });
    expect(v).toEqual({ model: 'deepseek-official/deepseek-flash' });
  });

  it('子代理还没发过请求（无 lastUsed）→ 不报模型（不拿 next 冒充实测）', () => {
    const v = parseSubagentDetail({ values: { modelSelection: { next: { provider: 'p', model: 'm' } } } });
    expect(v).toBeNull();
  });

  it('无 turnOutline / 回合缺 response → 不产过程（不造空回合）', () => {
    expect(parseSubagentDetail({ values: { modelSelection: { lastUsed: { provider: 'p', model: 'm' } }, turnOutline: [] } }))
      .toEqual({ model: 'p/m' });
    expect(parseSubagentDetail({ values: { turnOutline: [{ turn: 1, prompt: 'x' }] } })).toBeNull();
  });

  it('★ tokenUsage 四桶求和 → totalTokens（wire 形态 = 引擎对**本会话**用量样本的折叠）', () => {
    const v = parseSubagentDetail(childProj({
      tokenUsage: { uncachedInputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 23 },
    }));
    expect(v?.totalTokens).toBe(623);
  });

  it('★ tokenUsage 四桶原值同出 usage（DshAdapter 携带池分账真源，不再只剩折叠后的 totalTokens）', () => {
    const v = parseSubagentDetail(childProj({
      tokenUsage: { uncachedInputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 7, outputTokens: 23 },
    }));
    expect(v?.usage).toEqual({ input: 500, cacheRead: 100, cacheWrite: 7, output: 23 });
  });

  it('★ sessionStats.steps/toolCalls → calls/toolCalls（真实逐调用信号，不按 1 次/成员估算）', () => {
    // 反例锚点：23 个 workflow 成员 1538 次真实调用曾被记成 19 次 —— `steps` 是
    // 已收口 step 数（一次 step = 一次模型请求），与子会话日志逐条可验。
    const v = parseSubagentDetail(childProj({
      sessionStats: {
        turns: 1, steps: 71, toolCalls: 109, llmMs: 1, toolMs: 1, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0,
      },
    }));
    expect(v?.calls).toBe(71);
    expect(v?.toolCalls).toBe(109);
    // 畸形（负数 / 非整数）→ 不产，绝不填 0 冒充「测到了」。
    const bad = parseSubagentDetail(childProj({ sessionStats: { steps: -1, toolCalls: 1.5 } }));
    expect(bad?.calls).toBeUndefined();
    expect(bad?.toolCalls).toBeUndefined();
  });

  it('tokenUsage 四桶全零 → 不产 totalTokens（无样本 ≠ 消耗 0，绝不填 0 冒充测到）', () => {
    const v = parseSubagentDetail(childProj({
      tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    }));
    expect(v).not.toBeNull(); // 模型/过程仍在（三样各自独立）
    expect(v?.totalTokens).toBeUndefined();
  });

  it('tokenUsage 畸形（非对象 / 桶非数字 / 部分桶缺失）→ 按 0 计且不抛', () => {
    expect(parseSubagentDetail(childProj({ tokenUsage: 'nope' }))?.totalTokens).toBeUndefined();
    const v = parseSubagentDetail(childProj({ tokenUsage: { uncachedInputTokens: 'x', outputTokens: 7 } }));
    expect(v?.totalTokens).toBe(7);
  });

  it('形状异常一律 null（不臆造）', () => {
    expect(parseSubagentDetail(null)).toBeNull();
    expect(parseSubagentDetail('nope')).toBeNull();
    expect(parseSubagentDetail({ values: {} })).toBeNull();
  });
});

/**
 * `todo/write` → `todoWrite` 归一化（2026-10-02 接线）。
 *
 * 该事件此前在 `KNOWN_IGNORED_SESSION_EVENTS` 里被**静默**（旧判断「dsh 无原生
 * 计划通道」），但 `tool-todo` 插件（standard/ptc/cordis 挂载）确实发这条全量快照，
 * 载荷 `{ todos: TodoItem[] }` 与 CyberSlots 的 `PlanEntry` 几乎同形 —— 静默会让
 * dsh 会话的「待办」行条永不出现（其余 5 家引擎都有）。
 */
describe('dsh todo/write 归一化', () => {
  const frame = (data: unknown): Record<string, unknown> => ({
    type: 'event',
    event: { type: 'todo/write', seq: 7, time: 3, data },
  });

  // ⚠ 本组守的是「`case 'todo/write'` 显式分支存在」——**不是**「不在 KNOWN_IGNORED」。
  // 显式 case 早于 `default` 里的静默表检查，故把该事件加回 KNOWN_IGNORED 是 **no-op**
  //（对抗评审实测：6 条仍全绿）。真正会让本组转红的变异是**删除 `case 'todo/write'`**
  //（删后落 default → unknown）。从 KNOWN_IGNORED 移除它仍是**必要**的（该表语义是
  //「刻意忽略」，留着自相矛盾），但它不是本组测试的守护对象。
  it('★ 帧归一为 todoWrite 事件（显式 case 分支，不再落 default 被吞）', () => {
    const evt = normalizeFollowItem('ses1', frame({ todos: [{ content: '接线', status: 'in_progress' }] }));
    // seq/time 由 normalizeWireEvent 从帧上附加（event.seq = 7、event.time = 3）。
    expect(evt).toEqual({
      kind: 'todoWrite',
      sessionId: 'ses1',
      todos: [{ content: '接线', status: 'in_progress' }],
      seq: 7,
      time: 3,
    });
  });

  it('status 三态直传（与 PlanEntry 值域逐字相同，不做映射）', () => {
    const evt = normalizeFollowItem('ses1', frame({
      todos: [
        { content: 'a', status: 'pending' },
        { content: 'b', status: 'in_progress' },
        { content: 'c', status: 'completed' },
      ],
    }));
    expect(evt).toMatchObject({ kind: 'todoWrite' });
    expect((evt as { todos: Array<{ status: string }> }).todos.map((t) => t.status)).toEqual([
      'pending', 'in_progress', 'completed',
    ]);
  });

  it('★ 未知 status 收敛为 pending（保守侧：不把未知态谎报成「进行中/已完成」）', () => {
    const evt = normalizeFollowItem('ses1', frame({ todos: [{ content: 'x', status: 'blocked' }] }));
    expect((evt as { todos: Array<{ status: string }> }).todos).toEqual([{ content: 'x', status: 'pending' }]);
  });

  it('★ 缺 content 的条目丢弃（渲染层按 content 显示，空条目会变成一行空白）', () => {
    const evt = normalizeFollowItem('ses1', frame({
      todos: [{ content: '', status: 'pending' }, { status: 'pending' }, { content: '留下我', status: 'pending' }, null, 'nope'],
    }));
    expect((evt as { todos: Array<{ content: string }> }).todos).toEqual([{ content: '留下我', status: 'pending' }]);
  });

  it('★ 空数组 = 清空清单（不是 null、不是 unknown —— 消费端据此收起行条）', () => {
    expect(normalizeFollowItem('ses1', frame({ todos: [] }))).toEqual({ kind: 'todoWrite', sessionId: 'ses1', todos: [], seq: 7, time: 3 });
  });

  it('★ 畸形载荷（todos 缺键/非数组）= 协议漂移 → 落 unknown 记账，**不**谎报成「清空」', () => {
    // 若把畸形一律收敛成 `todos: []`，一次上游改名会被下游读成「用户清空了待办」
    // 而静默收起行条 —— 正是「静默失效」最难查的形态（对照 normalizeSubagentCatalog
    // 对缺 childId 的处理：return null → compatAudit）。
    for (const bad of [{}, { todos: 'nope' }, { todos: null }, { todos: 42 }]) {
      const evt = normalizeFollowItem('ses1', frame(bad));
      expect(evt).toMatchObject({ kind: 'unknown', frameType: 'event:todo/write:bad-payload' });
    }
  });

  it('★ 合法空数组仍产出 todoWrite（清空清单，与畸形载荷区分）', () => {
    expect(normalizeFollowItem('ses1', frame({ todos: [] }))).toEqual({ kind: 'todoWrite', sessionId: 'ses1', todos: [], seq: 7, time: 3 });
  });

  it('★ 纯空白 content 一并丢弃（与上游 toTodoList 的 trim() 口径一致）', () => {
    const evt = normalizeFollowItem('ses1', frame({ todos: [{ content: '   ', status: 'pending' }, { content: ' 留下 ', status: 'pending' }] }));
    expect((evt as { todos: Array<{ content: string }> }).todos).toEqual([{ content: '留下', status: 'pending' }]);
  });
});

/**
 * `compaction/start|end` → `compactionStart` / `compactionEnd` 归一化（2026-11-05 接线）。
 *
 * 这两条此前与 `compaction/summary|prune` 一起整族登记静默：手动 `/compact` 的卡由
 * `compact()` 按命令回执收，看起来没问题；但**引擎自动压缩**（阈值触发，没有 RPC
 * 回执面）因此对用户完全不可见 —— 上下文占用凭空下降、对话流没有任何记录。
 *
 * 归属靠 `sourceCommandId`：有值 = 手动 `/compact`（卡按命令回执收，事件侧跳过），
 * 无值 = 自动压缩（卡只能由事件驱动）。缺 compactionId = 协议漂移 → unknown 记账。
 */
describe('dsh compaction 事件归一化', () => {
  const frame = (type: 'compaction/start' | 'compaction/end', seq: number, data: unknown): Record<string, unknown> => ({
    type: 'event',
    event: { type, seq, time: seq + 1, data },
  });

  it('★ 自动压缩（无 sourceCommandId）：start/end 归一且不带该键', () => {
    const start = normalizeFollowItem('ses1', frame('compaction/start', 21, { compactionId: 'automatic-1', turn: null }));
    expect(start).toEqual({ kind: 'compactionStart', sessionId: 'ses1', compactionId: 'automatic-1', seq: 21, time: 22 });
    expect(start).not.toHaveProperty('sourceCommandId');
    const end = normalizeFollowItem('ses1', frame('compaction/end', 23, { compactionId: 'automatic-1', turn: null }));
    expect(end).toEqual({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'automatic-1', seq: 23, time: 24 });
  });

  it('★ 手动 /compact 的事件带 sourceCommandId（卡由命令回执收，事件侧据此跳过）', () => {
    expect(normalizeFollowItem('ses1', frame('compaction/start', 9, { compactionId: 'compact-1', sourceCommandId: 'cmd-7', turn: null })))
      .toEqual({ kind: 'compactionStart', sessionId: 'ses1', compactionId: 'compact-1', sourceCommandId: 'cmd-7', seq: 9, time: 10 });
  });

  it('★ 失败帧的 error 原样透传（卡面原因，契约 349）', () => {
    expect(normalizeFollowItem('ses1', frame('compaction/end', 24, { compactionId: 'c1', turn: null, error: 'This operation was aborted' })))
      .toEqual({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'c1', error: 'This operation was aborted', seq: 24, time: 25 });
  });

  it('★ 缺 compactionId = 协议漂移 → unknown 记账，不静默吞', () => {
    for (const type of ['compaction/start', 'compaction/end'] as const) {
      expect(normalizeFollowItem('ses1', frame(type, 5, { turn: null }))).toMatchObject({
        kind: 'unknown',
        frameType: `event:${type}:no-compactionId`,
      });
    }
  });

  it('summary / prune 仍静默（无用户面：整段摘要正文 + 剪枝审计）', () => {
    expect(normalizeFollowItem('ses1', frame('compaction/start', 6, { compactionId: 'c2' }))).toMatchObject({ kind: 'compactionStart' });
    for (const type of ['compaction/summary', 'compaction/prune'] as const) {
      expect(normalizeFollowItem('ses1', { type: 'event', event: { type, seq: 7, time: 8, data: {} } })).toBeNull();
    }
  });
});

describe('dsh 0.2.2-rc.3 起新增事件静默白名单（rc.5 沿用）', () => {
  it('team/mode 会话事件与 web/providers-changed 广播静默（不记 compatAudit unknown）', () => {
    expect(normalizeFollowItem('ses1', { type: 'event', event: { type: 'team/mode', seq: 1, time: 2, data: { enabled: true } } })).toBeNull();
    expect(normalizeEventsItem({ type: 'emit', event: 'web/providers-changed', args: [] })).toBeNull();
  });
});
