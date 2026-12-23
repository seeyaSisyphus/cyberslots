/**
 * DSH 子代理转录构建回归锚点（契约 = `.dev/_dsh-wf-spec.md` 第 1 节的映射规则）。
 *
 * 判据（本用例钉住的契约）：
 *  ① 首条「人说的话」（`sourceKind` 缺省或 `'user'`）且正文非空 → `taskPrompt`，且
 *    **不产条目**（任务书由卡面「任务」段承载）；后续用户消息不覆写它，goal 续跑轮次与
 *    宿主注入的上下文块也不得顶掉它；
 *  ② `assistantSettled` 的 thinking 先于 text 出条目（渲染层据此把思考归思考段、正文归气泡）；
 *  ③ `toolCall` → `tool_call` 条目：text=工具名、input=参数原文、toolCallId=callId、toolKind=映射值；
 *  ④ `toolResult` → `tool_result` 条目：toolCallId 与 ③ **逐字相同**（工具卡靠它对账配对），
 *    ok = !isError；
 *  ⑤ 空 text / thinking 不产条目；`toolResult` 的 output 为空时：已配对 → 保留终态信号，
 *    孤儿 → 剔除（无名空卡没有可显示内容）；
 *  ⑥ seq 自 0 连续递增（渲染层 foldMessage 按 seq 合并去重），ts 恒 0（归一化事件不带时间，
 *    编出来的时序会在卡面显示并不存在的耗时与先后）；
 *  ⑦ **两代 wire 形态**在协议边界各走一遍真实归一化（`normalizeFollowItem`，即
 *    DshServerHost 喂事件用的那条路径）：v3 包装消息（ToolResultBlock 承载 callId/isError、
 *    正文嵌在它的 content[] 里）与 v4 一等工具消息（callId/正文/isError 挂 message）。
 *    两者归一后必须给出同一个 toolResult 形状 —— 只兼容一代，另一代的 callId 会取空，
 *    调用卡永远停在 in_progress、结果卡另起一张孤儿卡。
 *
 * 「能红」自检：把 `mapDshToolKind` 的精确查表那行（`const exact = DSH_TOOL_KINDS[n]`）删掉，
 * 「todo_write 不得被子串兜底判成 edit」必红（`write` 兜底会命中它）；把 `assistantSettled`
 * 分支里 think/text 两次 push 对调，「thinking 先于 text」必红；把 `ok: !evt.isError` 写死
 * 成 `ok: true`，「isError:true → ok:false」必红。
 */
import { describe, expect, it } from 'vitest';

import { extractStructuredOutputResult } from '@shared/subagentTranscript';
import type { DshNormalizedEvent } from './protocol';

import { buildDshTranscript, mapDshToolKind } from './dshTranscript';
import { normalizeFollowItem } from './protocol';

/** 子会话 id（归一化事件的 sessionId 位；转录不读它，构造合法事件用）。 */
const CHILD = 'child-1';

/** 用户消息。`text` 传 undefined = 协议层没给正文（与空串同效，但形状不同 —— 两者都要不认）。 */
function userMsg(text: string | undefined, sourceKind?: string, seq = 0): Extract<DshNormalizedEvent, { kind: 'userMessage' }> {
  return {
    kind: 'userMessage',
    sessionId: CHILD,
    messageId: 'm-1',
    seq,
    ...(text === undefined ? {} : { text }),
    ...(sourceKind === undefined ? {} : { sourceKind }),
  };
}

/** 一次 step 结算（正文/思考全文；空串 = 该块缺席）。`seq` 是事件的持久序号（转录的号源）。 */
function settled(text: string, thinking: string, seq = 0): Extract<DshNormalizedEvent, { kind: 'assistantSettled' }> {
  return { kind: 'assistantSettled', sessionId: CHILD, turn: 1, step: 1, text, thinking, seq };
}

/** 模型发起的一次工具调用（argumentsText = 已拼装的完整 JSON 串）。 */
function call(callId: string, name: string, argumentsText: string, seq = 0): Extract<DshNormalizedEvent, { kind: 'toolCall' }> {
  return { kind: 'toolCall', sessionId: CHILD, callId, name, argumentsText, seq };
}

/** 工具结果（isError = 引擎自报的失败标记）。 */
function result(callId: string, text: string, isError: boolean, seq = 0): Extract<DshNormalizedEvent, { kind: 'toolResult' }> {
  return { kind: 'toolResult', sessionId: CHILD, callId, isError, text, seq };
}

/** follow 流的一帧原始事件（`{type:'event', event:{type, seq, time, data}}`）。 */
function wireEvent(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

describe('buildDshTranscript · taskPrompt 抽取', () => {
  it('★ 首条用户消息 → taskPrompt，且不产条目（任务书由卡面「任务」段承载）', () => {
    const { taskPrompt, entries } = buildDshTranscript([userMsg('把 dsh 适配器的子代理转录补上', undefined)]);
    expect(taskPrompt).toBe('把 dsh 适配器的子代理转录补上');
    expect(entries).toEqual([]);
  });

  it("sourceKind 缺省、'user' 与 'agent-message' 都认；其余归因一律不认", () => {
    expect(buildDshTranscript([userMsg('缺省归因', undefined)]).taskPrompt).toBe('缺省归因');
    expect(buildDshTranscript([userMsg('显式 user', 'user')]).taskPrompt).toBe('显式 user');
    // DSH subagent 实录（0.2.2-rc.1 归档与 0.3.0-rc.4 现行快照）：派发任务书以 agent-message 投递。
    const agentMsg: Extract<DshNormalizedEvent, { kind: 'userMessage' }> = {
      ...userMsg('父会话派发任务书', 'agent-message', 9),
      senderSessionId: 'parent-1',
    };
    const rAgent = buildDshTranscript([agentMsg, userMsg('后续消息', 'agent-message', 10)], {
      parentSessionId: 'parent-1',
    });
    expect(rAgent.taskPrompt).toBe('父会话派发任务书');
    expect(rAgent.entries).toEqual([]);
    // 传入 parentSessionId 时，非父会话或缺失 senderSessionId 的 agent-message 都不得冒充任务书。
    const peerMsg: Extract<DshNormalizedEvent, { kind: 'userMessage' }> = {
      ...userMsg('peer 消息', 'agent-message', 9),
      senderSessionId: 'other-peer',
    };
    const noSenderMsg = userMsg('无 sender 消息', 'agent-message', 9);
    expect(buildDshTranscript([peerMsg, agentMsg], { parentSessionId: 'parent-1' }).taskPrompt).toBe('父会话派发任务书');
    expect(buildDshTranscript([peerMsg], { parentSessionId: 'parent-1' }).taskPrompt).toBeUndefined();
    expect(buildDshTranscript([noSenderMsg], { parentSessionId: 'parent-1' }).taskPrompt).toBeUndefined();
    // 未传 opts（缺省降级）：仍兼容合成/无 parentSessionId 上下文的 agent-message。
    expect(buildDshTranscript([noSenderMsg]).taskPrompt).toBe('无 sender 消息');
    // 快照被截断（truncated: true）时：即使同父会话发来 agent-message，也不得冒充初始任务书。
    expect(
      buildDshTranscript([agentMsg], { parentSessionId: 'parent-1', truncated: true }).taskPrompt,
    ).toBeUndefined();
    // 跨模块回归：Wave 1 structured_output → turnEnd → Wave 2 父会话续跑，不得把 Wave 1 旧结论泄漏到 Wave 2。
    const multiWave = buildDshTranscript(
      [
        agentMsg,
        call('so-w1', 'structured_output', JSON.stringify({ summary: 'WAVE1_OLD' }), 11),
        result('so-w1', 'Structured output recorded.', false, 12),
        { kind: 'turnEnd', sessionId: CHILD, turn: 1, reason: 'completed', seq: 13 },
        { ...userMsg('继续第 2 波', 'agent-message', 14), senderSessionId: 'parent-1' },
        settled('第 2 波正文回复', '', 15),
      ],
      { parentSessionId: 'parent-1' },
    );
    expect(multiWave.taskPrompt).toBe('父会话派发任务书');
    expect(multiWave.entries.some((e) => e.kind === 'user' && e.text === '继续第 2 波')).toBe(true);
    expect(extractStructuredOutputResult(multiWave.entries.slice(0, 2))).toContain('WAVE1_OLD');
    expect(extractStructuredOutputResult(multiWave.entries)).toBeUndefined();
    // 截断窗口中遇到 turnEnd 后的第 2 波续跑仍保留 kind:'user' 边界，但不冒充 taskPrompt。
    const truncatedWave = buildDshTranscript(
      [
        { kind: 'turnEnd', sessionId: CHILD, turn: 1, reason: 'completed', seq: 13 },
        { ...userMsg('继续第 2 波', 'agent-message', 14), senderSessionId: 'parent-1' },
      ],
      { parentSessionId: 'parent-1', truncated: true },
    );
    expect(truncatedWave.taskPrompt).toBeUndefined();
    expect(truncatedWave.entries).toEqual([
      { seq: 28, kind: 'user', text: '继续第 2 波', ts: 0 },
    ]);
    // 先到 user 不被后到 agent-message 覆盖；空正文 agent-message 跳过。
    expect(buildDshTranscript([userMsg('先到 user', 'user', 1), agentMsg]).taskPrompt).toBe('先到 user');
    expect(
      buildDshTranscript([
        userMsg(undefined, 'agent-message', 1),
        userMsg('', 'agent-message', 2),
        userMsg('真实派发', 'agent-message', 3),
      ]).taskPrompt,
    ).toBe('真实派发');
    // goal 续跑轮次 / plugin 追加 / 宿主注入的上下文块 / 子代理结算通知都不是「人说的话」：
    // 认了它们，任务书会被顶掉、或换成一段系统提示当任务书。
    for (const kind of ['goal', 'plugin', 'agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'subagent-settled']) {
      const r = buildDshTranscript([userMsg(`${kind} 注入的文本`, kind)]);
      expect(r.taskPrompt, `${kind} 不得充当任务书`).toBeUndefined();
      expect(r.entries).toEqual([]);
    }
  });

  it('★ 后续用户消息不覆写 taskPrompt（也不产条目）', () => {
    const { taskPrompt, entries } = buildDshTranscript([
      userMsg('派发任务书原文', undefined),
      userMsg('steer：换个方向', 'user'),
      userMsg('第二轮续跑指令', 'goal'),
      userMsg('再补一句', 'user'),
    ]);
    expect(taskPrompt).toBe('派发任务书原文');
    expect(entries).toEqual([]);
  });

  it('★ 空正文不算任务书（无 text 键与空串两种形态都跳过，不占位）', () => {
    // 「记一个空任务书」会让真正的任务书到达时槽位已被占掉 —— 跳过而非记空串。
    expect(buildDshTranscript([userMsg(undefined, 'user'), userMsg('', 'user')]).taskPrompt).toBeUndefined();
    expect(buildDshTranscript([userMsg('', 'user'), userMsg('真正的任务书', 'user')]).taskPrompt).toBe('真正的任务书');
  });
});

describe('buildDshTranscript · assistantSettled', () => {
  it('★ thinking 先于 text 出条目（渲染层据此把思考归段、正文归气泡）', () => {
    const { entries } = buildDshTranscript([settled('正文B', '思考A')]);
    expect(entries.map((e) => e.kind)).toEqual(['think', 'text']);
    expect(entries.map((e) => e.text)).toEqual(['思考A', '正文B']);
    expect(entries.map((e) => e.ts)).toEqual([0, 0]);
  });

  it('★ 同一事件的两条条目共用基准号、低位分槽（渲染层 React key 据此稳定）', () => {
    // 事件 seq=7 → 思考 14、正文 15。**不能逐条自增**：那样同一事件的两条会落在
    // 不同基准上，且窗口平移时整片 key 错位（运行中的卡每 3s 轮询就重挂载一次）。
    const evt = { ...settled('正文B', '思考A'), seq: 7 };
    const { entries } = buildDshTranscript([evt]);
    expect(entries.map((e) => e.seq)).toEqual([14, 15]);
  });

  it('★ 事件带 time 时两条条目共用该 time（折叠耗时与思考「for Ns」的时间源）', () => {
    // time 在归一化层被丢弃的旧缺陷下这条恒 0 —— 转录折叠耗时与思考耗时全部消失。
    const { entries } = buildDshTranscript([{ ...settled('正文B', '思考A'), time: 1_700_000_000_000 }]);
    expect(entries.map((e) => e.ts)).toEqual([1_700_000_000_000, 1_700_000_000_000]);
  });

  it('★ seq 由**事件的持久 seq** 派生，不随窗口平移而整体错位', () => {
    // 同一事件在两次快照里的窗口位置不同（前面少了一批事件），seq 必须不变。
    const first = buildDshTranscript([
      { ...settled('早先的正文', ''), seq: 100 },
      { ...settled('后来的正文', ''), seq: 200 },
    ]);
    const second = buildDshTranscript([{ ...settled('后来的正文', ''), seq: 200 }]);
    expect(first.entries[1]!.seq).toBe(second.entries[0]!.seq);
  });

  it('只有一块时只出一条（实测单条消息 text 块 ≤1）', () => {
    expect(buildDshTranscript([settled('只有正文', '')]).entries).toEqual([
      { seq: 1, kind: 'text', text: '只有正文', ts: 0 },
    ]);
    expect(buildDshTranscript([settled('', '只有思考')]).entries).toEqual([
      { seq: 0, kind: 'think', text: '只有思考', ts: 0 },
    ]);
  });

  it('★ 两块皆空不产条目（也不吃号）', () => {
    expect(buildDshTranscript([settled('', '')]).entries).toEqual([]);
  });
});

describe('buildDshTranscript · 工具调用与结果', () => {
  it('★ toolCall → tool_call 条目（名字/入参/callId/toolKind 四件套）', () => {
    const { entries } = buildDshTranscript([call('call-1', 'pwsh', '{"command":"npm run test"}')]);
    expect(entries).toEqual([
      {
        seq: 0,
        kind: 'tool_call',
        text: 'pwsh',
        input: '{"command":"npm run test"}',
        toolCallId: 'call-1',
        toolKind: 'execute',
        ts: 0,
      },
    ]);
  });

  it('★ toolResult 与调用同 callId 配对、ok = !isError', () => {
    const { entries } = buildDshTranscript([
      call('call-7', 'read', '{"file_path":"src/main/engine/dsh/protocol.ts"}', 5),
      result('call-7', 'protocol.ts 正文', false, 6),
    ]);
    expect(entries.map((e) => e.kind)).toEqual(['tool_call', 'tool_result']);
    // 配对键必须逐字相同：不同 = 结果卡另起一张、调用卡永远停在 in_progress。
    expect(entries[1]!.toolCallId).toBe(entries[0]!.toolCallId);
    expect(entries[1]).toEqual({
      seq: 12,
      kind: 'tool_result',
      output: 'protocol.ts 正文',
      toolCallId: 'call-7',
      ok: true,
      ts: 0,
    });
  });

  it('isError:true → ok:false（失败的工具卡不得显示成成功）', () => {
    const { entries } = buildDshTranscript([
      call('call-9', 'pwsh', '{}', 3),
      result('call-9', 'command not found', true, 4),
    ]);
    expect(entries[1]).toEqual({
      seq: 8, kind: 'tool_result', output: 'command not found', toolCallId: 'call-9', ok: false, ts: 0,
    });
  });

  it('★ 孤儿结果剔除（无对应调用时不得凭空造一张标题为 tool 的卡）', () => {
    // 真实成因有二：① 压缩器写的 surface 替换副本（原事件在窗口外）；② 窗口切在
    // 调用与结果之间。两者都没有工具名可显示，落到渲染层就是一张 `tool` 幽灵卡
    //（实测某成员一次轮询里出现 27 张）。
    expect(buildDshTranscript([result('call-orphan', '孤立结果', false)]).entries).toEqual([]);
  });

  it('★ 已配对的空 output 结果保留终态信号；孤儿空结果仍剔除', () => {
    // 成功但无输出：保留 tool_result（output 空串、ok:true），否则工具卡永远 in_progress。
    const paired = buildDshTranscript([call('call-3', 'pwsh', '{}'), result('call-3', '', false)]);
    expect(paired.entries.map((e) => e.kind)).toEqual(['tool_call', 'tool_result']);
    expect(paired.entries[1]).toMatchObject({ toolCallId: 'call-3', output: '', ok: true });
    // 失败且无输出：同样保留，且 ok:false 让卡面收口成 failed。
    const failed = buildDshTranscript([call('call-4', 'pwsh', '{}'), result('call-4', '', true)]);
    expect(failed.entries[1]).toMatchObject({ toolCallId: 'call-4', output: '', ok: false });
    // 孤儿空结果：窗口里没有调用可显示，保留只会多一张无名空卡。
    expect(buildDshTranscript([result('call-orphan-empty', '', false)]).entries).toEqual([]);
  });
});

describe('buildDshTranscript · 混合流的序号与忽略面', () => {
  it('★ ts 恒 0、无关事件不产条目也不吃号', () => {
    const { taskPrompt, entries } = buildDshTranscript([
      userMsg('任务书', undefined, 1), // 抽走 taskPrompt，不产条目
      { kind: 'turnStart', sessionId: CHILD, turn: 1, seq: 2 },
      settled('我先读文件', '用户要的是转录', 3), // → 6,7
      call('c1', 'read', '{"file_path":"a.ts"}', 4), // → 8
      { ...result('c1', 'file a', false), seq: 5 }, // → 10
      { kind: 'usage', sessionId: CHILD, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, seq: 6 },
      call('c2', 'pwsh', '{"command":"ls"}', 7), // → 14
      { ...result('c2', 'boom', true), seq: 8 }, // → 16
      settled('', '', 9), // 空块：不产条目、不吃号
      { kind: 'unknown', sessionId: CHILD, frameType: 'event:future/thing', raw: {} },
    ]);
    expect(taskPrompt).toBe('任务书');
    expect(entries.map((e) => e.kind)).toEqual([
      'think', 'text', 'tool_call', 'tool_result', 'tool_call', 'tool_result',
    ]);
    expect(entries.map((e) => e.seq)).toEqual([6, 7, 8, 10, 14, 16]);
    expect(entries.every((e) => e.ts === 0)).toBe(true);
    // 两对调用/结果各自同 id（交错与多轮都不串号）
    expect(entries.map((e) => e.toolCallId)).toEqual([undefined, undefined, 'c1', 'c1', 'c2', 'c2']);
  });

  it('★ 嵌套快照事件不被展开（数据源已由 host 展平，再展平会把历史灌两遍）', () => {
    const nested: DshNormalizedEvent = {
      kind: 'followSnapshot',
      sessionId: CHILD,
      cursor: 12,
      events: [settled('内层正文', '内层思考')],
    };
    const { entries } = buildDshTranscript([nested, settled('外层正文', '')]);
    expect(entries.map((e) => e.text)).toEqual(['外层正文']);
  });

  it('空事件数组 → 空转录（快照只截到尾部时调用方据此降级，不抛）', () => {
    expect(buildDshTranscript([])).toEqual({ taskPrompt: undefined, entries: [] });
  });
});

describe('mapDshToolKind · 工具名 → toolKind', () => {
  it('★ 精确表优先：todo_write 不得被子串兜底判成 edit（否则「写待办」画成文件改动）', () => {
    // 兜底链里 `write` 排在 other 之前 —— 少了精确查表这一档，todo_write 必落 edit。
    expect(mapDshToolKind('todo_write')).toBe('other');
    // 同理 web_search 会落 search 兜底，但取网页在词表里是 fetch。
    expect(mapDshToolKind('web_search')).toBe('fetch');
    expect(mapDshToolKind('job_output')).toBe('other');
    expect(mapDshToolKind('workflow')).toBe('other');
    expect(mapDshToolKind('subagent')).toBe('other');
  });

  it('常见工具名逐档对号', () => {
    expect(mapDshToolKind('read')).toBe('read');
    expect(mapDshToolKind('grep')).toBe('search');
    expect(mapDshToolKind('glob')).toBe('search');
    expect(mapDshToolKind('bash')).toBe('execute');
    expect(mapDshToolKind('pwsh')).toBe('execute');
    expect(mapDshToolKind('edit')).toBe('edit');
    expect(mapDshToolKind('write')).toBe('edit');
    expect(mapDshToolKind('web_fetch')).toBe('fetch');
  });

  it('大小写不敏感（引擎报 Bash / READ 同档）', () => {
    expect(mapDshToolKind('Bash')).toBe('execute');
    expect(mapDshToolKind('READ')).toBe('read');
    expect(mapDshToolKind('Todo_Write')).toBe('other');
  });

  it('表外名字（引擎新增 / MCP 工具）走子串族兜底，兜不住才 other', () => {
    expect(mapDshToolKind('mcp__filesystem_read_file')).toBe('read');
    expect(mapDshToolKind('custom_command_runner')).toBe('execute');
    expect(mapDshToolKind('NotebookEdit')).toBe('edit');
    expect(mapDshToolKind('find_in_files')).toBe('search');
    expect(mapDshToolKind('mystery_tool')).toBe('other');
  });
});

/**
 * 一例 wire 形态 → 归一化 → 转录，两跳都断言。
 *
 * 只测归一化不够：转录那跳若丢了 `toolCallId`，调用卡与结果卡照样配不上 —— 而这条链
 * 正是「子代理过程」大窗的数据源（host 读快照 → buildDshTranscript → 卡面）。
 */
function expectGeneration(frame: Record<string, unknown>, callId: string, text: string, isError: boolean): void {
  const evt = normalizeFollowItem(CHILD, frame);
  expect(evt).toMatchObject({ kind: 'toolResult', callId, text, isError });
  if (evt?.kind !== 'toolResult') throw new Error('归一化未产出 toolResult —— 断言已在上行失败');
  const { entries } = buildDshTranscript([call(callId, 'read', '{}'), evt]);
  expect(entries.map((e) => e.kind)).toEqual(['tool_call', 'tool_result']);
  expect(entries[1]).toMatchObject({ toolCallId: callId, output: text, ok: !isError });
}

describe('协议边界 · 两代 tool/result wire 形态（normalizeFollowItem 真实路径）', () => {
  it('★ v4 一等工具消息：callId/正文/isError 全挂 message', () => {
    // 帧形取自 0.1.7-rc.2 真实会话抓取（session-format v4）。
    expectGeneration(
      wireEvent('tool/result', 881, {
        turn: 3,
        step: 16,
        message: {
          id: '4527fc18',
          role: 'tool',
          source: { kind: 'tool', callId: 'call-v4' },
          toolCallId: 'call-v4',
          content: [{ type: 'text', text: 'started background job pwsh-68' }],
          isError: false,
        },
      }),
      'call-v4',
      'started background job pwsh-68',
      false,
    );
  });

  it('★ v3 包装消息：ToolResultBlock 承载 callId/isError，正文嵌在它的 content[] 里', () => {
    expectGeneration(
      wireEvent('tool/result', 6, {
        turn: 1,
        step: 3,
        message: {
          role: 'user',
          content: [
            { type: 'tool-result', toolCallId: 'call-v3', isError: true, content: [{ type: 'text', text: 'legacy failed' }] },
          ],
        },
      }),
      'call-v3',
      'legacy failed',
      true,
    );
  });

  it('两代归一后同形（键集一致 = 消费端不必按代分支）', () => {
    const v4 = normalizeFollowItem(CHILD, wireEvent('tool/result', 881, {
      message: { role: 'tool', toolCallId: 'c-v4', content: [{ type: 'text', text: 'x' }], isError: false },
    }));
    const v3 = normalizeFollowItem(CHILD, wireEvent('tool/result', 6, {
      message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c-v3', content: [{ type: 'text', text: 'x' }] }] },
    }));
    expect(Object.keys(v3 ?? {}).sort()).toEqual(Object.keys(v4 ?? {}).sort());
  });

  it('str_replace_editor view 按只读 read 归类，str_replace 按 edit 归类', () => {
    expect(mapDshToolKind('str_replace_editor', '{"command":"view","path":"src/a.ts"}')).toBe('read');
    expect(mapDshToolKind('str_replace_editor', '{"command":"str_replace","path":"src/a.ts","old_str":"a","new_str":"b"}')).toBe('edit');
    const { entries } = buildDshTranscript([
      call('call-view', 'str_replace_editor', '{"command":"view","path":"src/a.ts"}', 1),
      result('call-view', 'contents', false, 2),
    ]);
    expect(entries[0]).toMatchObject({ kind: 'tool_call', toolKind: 'read', locations: ['src/a.ts'], toolCallId: 'call-view' });
  });

  it('toolResult.meta 上的 patch_diff / locations 在 buildDshTranscript 透传给 tool_result', () => {
    const { entries } = buildDshTranscript([
      call('call-patch', 'apply_patch', '*** Begin Patch\n*** Update File: src/app.ts\n@@ -1 +1 @@\n-a\n+b\n*** End Patch', 1),
      {
        ...result('call-patch', 'Applied', false, 2),
        meta: {
          diffs: [{ path: 'src/app.ts', oldText: 'a\n', newText: 'b\n' }],
        },
      } as Extract<DshNormalizedEvent, { kind: 'toolResult' }>,
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: 'tool_call', toolKind: 'edit', toolCallId: 'call-patch' });
    expect(entries[1]).toMatchObject({
      kind: 'tool_result',
      toolCallId: 'call-patch',
      locations: ['src/app.ts'],
      diff: { path: 'src/app.ts', oldText: 'a\n', newText: 'b\n' },
    });
  });
});
