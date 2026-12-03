/**
 * OmpAdapter 交互面（审批 / 提问 / 宿主工具桥）单测。
 *
 * 框架：**不经真实子进程** —— 直调私有 `handleFrame` 驱动帧流，并把 `transport`
 * 换成记录出站帧的假对象（与 `OmpAdapter.subagent.test.ts` 同一手法）。
 * 帧样本取自 10/11/12 号探针真机原文，字段名逐字保真。
 *
 * 钉住的契约：
 *   · 审批与提问共用 `select` 传输，**恰 `["Approve","Deny"]` 才是审批**；
 *   · 并发两审批**按帧 id 路由**（与到达顺序无关）；
 *   · `Deny`（回 value）与取消（回 cancelled）都必须显式发出，不得沉默；
 *   · ask 富帧逐问出卡、收齐后**一次整单** `answers[]`（顺序与 questions 对应），
 *     `skip` = 空 `selectedOptions`（回合继续），取消 = 整单 `cancelled`（引擎 abort 回合）；
 *   · 无人值守自动应答（审批自动批准、ask 取推荐项），防无人应答把回合挂死；
 *   · `cancel()` 先撤挂起输入再发协议中断；引擎 `cancel{targetId}` 收口对应卡；
 *   · 宿主工具调用在无桥 / 桥未注册时**必须显式回 isError 结果**（不得静默）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import {
  createFakeOmpSession,
  type FakeOmpSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

import type { HostToolCallOutcome } from './hostToolsBridge';
import type { OmpAdapter, OmpAdapterOptions } from './OmpAdapter';
import type { OmpFrame } from './rpcTransport';

type Json = Record<string, unknown>;

const mockBridgeState = vi.hoisted(() => ({
  bridge: undefined as
    | {
        definitions: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
        has: (name: string) => boolean;
        call: (
          name: string,
          args: Record<string, unknown>,
          options: { onProgress?: (p: { content?: Array<{ type: string; text?: string }>; details?: unknown }) => void; signal?: AbortSignal },
        ) => Promise<HostToolCallOutcome>;
        close: () => Promise<void>;
      }
    | undefined,
}));

vi.mock('./hostToolsBridge', () => ({
  OmpHostToolsBridge: {
    connect: async () => mockBridgeState.bridge,
  },
}));

const sessions: FakeOmpSession[] = [];

afterEach(async () => {
  mockBridgeState.bridge = undefined;
  for (const s of sessions.splice(0)) await s.dispose();
});

async function makeAdapter(opts: Partial<OmpAdapterOptions> = {}): Promise<{
  adapter: OmpAdapter;
  as: { handleFrame(frame: OmpFrame): void };
  events: EngineEvent[];
  transport: { sent: Json[]; requests: Json[] };
}> {
  const session = createFakeOmpSession(opts);
  sessions.push(session);
  await session.start();
  session.requests.length = 0;
  return {
    adapter: session.adapter,
    as: { handleFrame: (frame: OmpFrame) => session.emitFrame(frame) },
    events: session.events,
    transport: { sent: session.sent, requests: session.requests },
  };
}

const uiRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
const resolved = (events: EngineEvent[]) =>
  events.filter((e) => e.type === 'permission.resolved') as Array<{ requestId: string; optionId?: unknown }>;
const uiResponses = (transport: { sent: Json[] }) =>
  transport.sent.filter((frame) => frame.type === 'extension_ui_response');

// ---------------------------------------------------------------- 审批

describe('OmpAdapter 审批（2 档 Approve/Deny）', () => {
  const approvalFrame = (id: string, command: string): Json => ({
    type: 'extension_ui_request',
    id,
    method: 'select',
    title: `Allow tool: bash\nCommand: ${command}`,
    options: ['Approve', 'Deny'],
  });

  it('select 恰 ["Approve","Deny"] → 审批卡（body 保真命令原文）', async () => {
    const { as, events } = await makeAdapter();
    as.handleFrame(approvalFrame('req-1', 'echo title-probe'));
    const cards = uiRequests(events);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestId: 'req-1', isQuestion: false });
    expect(cards[0]!.body).toBe('Command: echo title-probe');
    expect(cards[0]!.options.map((o) => o.optionId)).toEqual(['Approve', 'Deny']);
    expect(cards[0]!.options.map((o) => o.kind)).toEqual(['allow_once', 'reject_once']);
  });

  it('并发两审批**按帧 id 路由**（先答第二个也正确）', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame(approvalFrame('req-1', 'echo first'));
    as.handleFrame(approvalFrame('req-2', 'echo second'));
    expect(uiRequests(events).map((c) => c.requestId)).toEqual(['req-1', 'req-2']);

    adapter.answerPermission('req-2', 'Approve');
    adapter.answerPermission('req-1', 'Deny');

    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'req-2', value: 'Approve' },
      { type: 'extension_ui_response', id: 'req-1', value: 'Deny' },
    ]);
    expect(resolved(events).map((r) => [r.requestId, r.optionId])).toEqual([
      ['req-2', 'Approve'],
      ['req-1', 'Deny'],
    ]);
  });

  it('Deny 回 value、UI 取消回 cancelled —— 两者都**显式发出**，不沉默', async () => {
    const { adapter, as, transport } = await makeAdapter();
    as.handleFrame(approvalFrame('req-deny', 'echo a'));
    as.handleFrame(approvalFrame('req-cancel', 'echo b'));
    adapter.answerPermission('req-deny', 'Deny');
    adapter.answerPermission('req-cancel', undefined);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'req-deny', value: 'Deny' },
      { type: 'extension_ui_response', id: 'req-cancel', cancelled: true },
    ]);
  });

  it('非法选项值 → 回 cancelled 且记账（协议漂移不静默）', async () => {
    const { adapter, as, transport } = await makeAdapter();
    as.handleFrame(approvalFrame('req-bad', 'echo a'));
    adapter.answerPermission('req-bad', 'maybe');
    expect(uiResponses(transport)).toEqual([{ type: 'extension_ui_response', id: 'req-bad', cancelled: true }]);
  });

  it('引擎 cancel{targetId} 收口对应审批卡', async () => {
    const { as, events } = await makeAdapter();
    as.handleFrame(approvalFrame('req-1', 'echo a'));
    as.handleFrame({ type: 'extension_ui_request', id: 'cancel-1', method: 'cancel', targetId: 'req-1' });
    expect(resolved(events).map((r) => r.requestId)).toEqual(['req-1']);
  });

  it('cancel() 先撤挂起审批再发协议中断（abort_and_restore_queue）', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame(approvalFrame('req-1', 'echo a'));
    await adapter.cancel();
    expect(uiResponses(transport)[0]).toEqual({ type: 'extension_ui_response', id: 'req-1', cancelled: true });
    expect(transport.requests[0]).toMatchObject({ type: 'abort_and_restore_queue' });
    expect(resolved(events).map((r) => r.requestId)).toEqual(['req-1']);
  });

  it('title 漂移（无 `Allow tool: ` 前缀）仍出卡：原始 title 原样进正文（不吞审批）', async () => {
    const { as, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'req-drift',
      method: 'select',
      title: 'do you allow this?',
      options: ['Approve', 'Deny'],
    });
    const cards = uiRequests(events);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.body).toBe('do you allow this?');
  });

  it('无人值守：自动批准（不出卡）', async () => {
    const { as, events, transport } = await makeAdapter({ unattended: true });
    as.handleFrame(approvalFrame('req-1', 'rm -rf /tmp/x'));
    expect(uiRequests(events)).toHaveLength(0);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'req-1', value: 'Approve' },
    ]);
  });
});

// ---------------------------------------------------------------- 提问

describe('OmpAdapter 提问', () => {
  it('提问 select（非审批选项）→ 提问卡，选项原样（含 Other）', async () => {
    const { as, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'sel-1',
      method: 'select',
      title: 'Which color do you prefer?',
      options: ['Red', 'Green', 'Blue', 'Other (type your own)'],
    });
    const cards = uiRequests(events);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestId: 'sel-1', isQuestion: true });
    expect(cards[0]!.options.map((o) => o.optionId)).toEqual(['Red', 'Green', 'Blue', 'Other (type your own)']);
  });

  it('提问 select 选 Other → 回 value；随后的 editor 出输入卡并按 note 回填', async () => {
    const { adapter, as, transport, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'sel-1',
      method: 'select',
      title: 'Which?',
      options: ['A', 'Other (type your own)'],
    });
    adapter.answerPermission('sel-1', 'Other (type your own)');
    expect(uiResponses(transport)[0]).toEqual({
      type: 'extension_ui_response',
      id: 'sel-1',
      value: 'Other (type your own)',
    });

    as.handleFrame({ type: 'extension_ui_request', id: 'edit-1', method: 'editor', title: 'Type your own', promptStyle: true });
    expect(uiRequests(events).map((c) => c.requestId)).toEqual(['sel-1', 'edit-1']);
    adapter.answerPermission('edit-1', undefined, '自定义文本');
    expect(uiResponses(transport)[1]).toEqual({
      type: 'extension_ui_response',
      id: 'edit-1',
      value: '自定义文本',
    });
  });

  it('提问 select 自由文本两步接力：先回 Other 再自动回填随后的 input，不出第二张卡（无视中间 setWidget）', async () => {
    const { adapter, as, transport, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'sel-ft',
      method: 'select',
      title: '怎么落地？',
      options: ['方案 A', '方案 B', 'Other (type your own)'],
    });
    adapter.answerPermission('sel-ft', undefined, '仅前端 mock');
    expect(uiResponses(transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'sel-ft',
        value: 'Other (type your own)',
      },
    ]);
    expect(resolved(events)).toContainEqual(expect.objectContaining({ requestId: 'sel-ft', note: '仅前端 mock' }));

    as.handleFrame({ type: 'extension_ui_request', id: 'w-mid', method: 'setWidget', widgetKey: 'x', widgetLines: [] });
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'in-ft',
      method: 'input',
      title: 'Other (type your own)',
    });

    expect(uiRequests(events).map((c) => c.requestId)).toEqual(['sel-ft']);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'sel-ft', value: 'Other (type your own)' },
      { type: 'extension_ui_response', id: 'in-ft', value: '仅前端 mock' },
    ]);
  });

  it('提问 select 自由文本两步接力：兼容旧版随后的 editor 帧', async () => {
    const { adapter, as, transport, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'sel-ft-ed',
      method: 'select',
      title: 'Which?',
      options: ['A', 'Other (type your own)'],
    });
    adapter.answerPermission('sel-ft-ed', undefined, '自定义 editor');
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'ed-ft',
      method: 'editor',
      title: 'Type your own',
      promptStyle: true,
    });

    expect(uiRequests(events).map((c) => c.requestId)).toEqual(['sel-ft-ed']);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'sel-ft-ed', value: 'Other (type your own)' },
      { type: 'extension_ui_response', id: 'ed-ft', value: '自定义 editor' },
    ]);
  });

  it('提问 select 自由文本两步接力：选项与 Other 撞名时按消歧项回传', async () => {
    const { adapter, as, transport, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'sel-ft-disambig',
      method: 'select',
      title: 'Which?',
      options: ['Other (type your own)', '方案 B', 'Other (type your own) (2)'],
    });
    adapter.answerPermission('sel-ft-disambig', undefined, '撞名接力');
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'in-ft-disambig',
      method: 'input',
      title: 'Other (type your own)',
    });

    expect(uiRequests(events).map((c) => c.requestId)).toEqual(['sel-ft-disambig']);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'sel-ft-disambig', value: 'Other (type your own) (2)' },
      { type: 'extension_ui_response', id: 'in-ft-disambig', value: '撞名接力' },
    ]);
  });

  it('提问 select 不含 Other 或 confirm 收到自由文本时本地拒收（零出站帧、不发 cancelled、不发 system.notice，随后选合法项正常完成）', async () => {
    const { adapter, as, transport, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'sel-no-other',
      method: 'select',
      title: 'Pick A or B',
      options: ['A', 'B'],
    });
    expect(uiRequests(events).at(-1)).toMatchObject({
      requestId: 'sel-no-other',
      isQuestion: true,
      allowFreeText: false,
    });
    expect(() => adapter.answerPermission('sel-no-other', undefined, '随便填')).toThrow(
      /不支持自由文本|free-text/i,
    );
    expect(uiResponses(transport)).toHaveLength(0);
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(0);

    // 随后改选合法项 A 可正常完成
    adapter.answerPermission('sel-no-other', 'A');
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'sel-no-other', value: 'A' },
    ]);
    expect(events.filter((e) => e.type === 'permission.resolved')).toEqual([
      { type: 'permission.resolved', requestId: 'sel-no-other', optionId: 'A' },
    ]);

    // confirm 同样標 allowFreeText: false 且对 note-only 本地拒收
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'confirm-no-ft',
      method: 'confirm',
      title: 'Proceed?',
    });
    expect(uiRequests(events).at(-1)).toMatchObject({
      requestId: 'confirm-no-ft',
      isQuestion: true,
      allowFreeText: false,
    });
    expect(() => adapter.answerPermission('confirm-no-ft', undefined, 'yes please')).toThrow(
      /不支持自由文本|free-text/i,
    );
    expect(uiResponses(transport)).toHaveLength(1);
    adapter.answerPermission('confirm-no-ft', 'yes');
    expect(uiResponses(transport).at(-1)).toEqual({
      type: 'extension_ui_response',
      id: 'confirm-no-ft',
      confirmed: true,
    });
  });

  it('提问 select 自由文本接力陈旧清理：新 select 或 ask tool_execution_end 后不再误填后续 input', async () => {
    // 1. 新 select 到达清空待接力 note
    {
      const { adapter, as, transport, events } = await makeAdapter();
      as.handleFrame({
        type: 'extension_ui_request',
        id: 'sel-stale-1',
        method: 'select',
        title: 'First',
        options: ['A', 'Other (type your own)'],
      });
      adapter.answerPermission('sel-stale-1', undefined, '陈旧文本1');
      as.handleFrame({
        type: 'extension_ui_request',
        id: 'sel-stale-2',
        method: 'select',
        title: 'Second',
        options: ['X', 'Y'],
      });
      as.handleFrame({
        type: 'extension_ui_request',
        id: 'in-after-select',
        method: 'input',
        title: 'Normal input',
      });
      expect(uiRequests(events).map((c) => c.requestId)).toEqual([
        'sel-stale-1',
        'sel-stale-2',
        'in-after-select',
      ]);
      expect(uiResponses(transport)).toEqual([
        { type: 'extension_ui_response', id: 'sel-stale-1', value: 'Other (type your own)' },
      ]);
    }

    // 2. ask tool_execution_end 到达清空待接力 note
    {
      const { adapter, as, transport, events } = await makeAdapter();
      as.handleFrame({ type: 'agent_start' });
      as.handleFrame({
        type: 'tool_execution_start',
        toolCallId: 'call_ask_1',
        toolName: 'ask',
        args: { html: '<form />' },
      });
      as.handleFrame({
        type: 'extension_ui_request',
        id: 'sel-stale-ask',
        method: 'select',
        title: 'Question',
        options: ['A', 'Other (type your own)'],
      });
      adapter.answerPermission('sel-stale-ask', undefined, '陈旧文本2');
      as.handleFrame({
        type: 'tool_execution_end',
        toolCallId: 'call_ask_1',
        toolName: 'ask',
        isError: true,
        result: { content: [{ type: 'text', text: 'aborted' }] },
      });
      as.handleFrame({
        type: 'extension_ui_request',
        id: 'in-after-ask-end',
        method: 'input',
        title: 'Unrelated input',
      });
      expect(uiRequests(events).map((c) => c.requestId)).toEqual(['sel-stale-ask', 'in-after-ask-end']);
      expect(uiResponses(transport)).toEqual([
        { type: 'extension_ui_response', id: 'sel-stale-ask', value: 'Other (type your own)' },
      ]);
    }
  });

  it('confirm → Yes/No 卡；回 confirmed 布尔', async () => {
    const { adapter, as, transport, events } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'cf-1', method: 'confirm', title: 'Apply?', message: 'detail' });
    const card = uiRequests(events)[0]!;
    expect(card.options.map((o) => o.optionId)).toEqual(['yes', 'no']);
    expect(card.body).toBe('detail');
    adapter.answerPermission('cf-1', 'yes');
    expect(uiResponses(transport)[0]).toEqual({ type: 'extension_ui_response', id: 'cf-1', confirmed: true });
  });

  it('ask 富帧两问：逐问出卡（(n/N) + canBack），收齐后**一次整单** answers[]', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'ask-1',
      method: 'ask',
      questions: [
        {
          id: 'color',
          question: 'Which color do you prefer?',
          header: 'Color',
          options: [{ label: 'Red' }, { label: 'Green' }, { label: 'Blue' }],
          recommended: 1,
        },
        { id: 'size', question: 'Which size do you prefer?', options: [{ label: 'S' }, { label: 'M' }] },
      ],
    });
    const first = uiRequests(events);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ requestId: 'ask-1#0', isQuestion: true });
    expect(first[0]!.title).toBe('(1/2) Which color do you prefer?');
    expect(first[0]!.canBack).toBeUndefined();
    expect(first[0]!.options.map((o) => o.optionId)).toEqual(['Red', 'Green', 'Blue', 'skip']);

    adapter.answerPermission('ask-1#0', 'Green');
    expect(uiResponses(transport)).toHaveLength(0); // 还没收齐 → 不回包

    const second = uiRequests(events)[1]!;
    expect(second).toMatchObject({ requestId: 'ask-1#1', canBack: true });
    expect(second.title).toBe('(2/2) Which size do you prefer?');

    adapter.answerPermission('ask-1#1', 'M');
    expect(uiResponses(transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'ask-1',
        answers: [
          { id: 'color', selectedOptions: ['Green'] },
          { id: 'size', selectedOptions: ['M'] },
        ],
      },
    ]);
  });

  it('ask 跳过 → 空 selectedOptions（回合继续，不 abort）；自由文本 → customInput', async () => {
    const { adapter, as, transport } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'ask-2',
      method: 'ask',
      questions: [
        { id: 'a', question: 'A?', options: [{ label: 'x' }, { label: 'y' }] },
        { id: 'b', question: 'B?', options: [{ label: 'z' }] },
      ],
    });
    adapter.answerPermission('ask-2#0', 'skip');
    adapter.answerPermission('ask-2#1', undefined, '  手写回答  ');
    expect(uiResponses(transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'ask-2',
        answers: [
          { id: 'a', selectedOptions: [] },
          { id: 'b', selectedOptions: [], customInput: '手写回答' },
        ],
      },
    ]);
  });

  it('ask 取消（UI 传 undefined）→ 整单 cancelled（= 引擎 abort 该回合）', async () => {
    const { adapter, as, transport, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'ask-3',
      method: 'ask',
      questions: [{ id: 'a', question: 'A?', options: [{ label: 'x' }] }],
    });
    adapter.answerPermission('ask-3#0', undefined);
    expect(uiResponses(transport)).toEqual([{ type: 'extension_ui_response', id: 'ask-3', cancelled: true }]);
    expect(resolved(events).map((r) => r.requestId)).toEqual(['ask-3#0']);
  });

  it('ask 回上一题：__back__ → 同 id 重出前一题卡', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'ask-4',
      method: 'ask',
      questions: [
        { id: 'a', question: 'A?', options: [{ label: 'x' }] },
        { id: 'b', question: 'B?', options: [{ label: 'z' }] },
      ],
    });
    adapter.answerPermission('ask-4#0', 'x');
    adapter.answerPermission('ask-4#1', '__back__');
    const cards = uiRequests(events);
    expect(cards.map((c) => c.requestId)).toEqual(['ask-4#0', 'ask-4#1', 'ask-4#0']);
    expect(cards[2]!.canBack).toBeUndefined();
  });

  it('ask 回上一题后改答再完成 → 以改答后的选项整单回包', async () => {
    const { adapter, as, transport } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'ask-back-finish',
      method: 'ask',
      questions: [
        { id: 'a', question: 'A?', options: [{ label: 'x' }, { label: 'y' }] },
        { id: 'b', question: 'B?', options: [{ label: 'z' }] },
      ],
    });
    adapter.answerPermission('ask-back-finish#0', 'x');
    adapter.answerPermission('ask-back-finish#1', '__back__');
    adapter.answerPermission('ask-back-finish#0', 'y');
    adapter.answerPermission('ask-back-finish#1', 'z');
    expect(uiResponses(transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'ask-back-finish',
        answers: [
          { id: 'a', selectedOptions: ['y'] },
          { id: 'b', selectedOptions: ['z'] },
        ],
      },
    ]);
  });

  it('无人值守：ask 立即按 recommended 整单作答（不出卡）', async () => {
    const { as, events, transport } = await makeAdapter({ unattended: true });
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'ask-u',
      method: 'ask',
      questions: [
        { id: 'color', question: 'color?', options: [{ label: 'Red' }, { label: 'Green' }], recommended: 1 },
        { id: 'size', question: 'size?', options: [{ label: 'S' }] },
      ],
    });
    expect(uiRequests(events)).toHaveLength(0);
    expect(uiResponses(transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'ask-u',
        answers: [
          { id: 'color', selectedOptions: ['Green'] },
          { id: 'size', selectedOptions: ['S'] },
        ],
      },
    ]);
  });

  it('ask 无有效提问 → 显式取消（不静默悬挂）', async () => {
    const { as, transport } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'ask-bad', method: 'ask', questions: [] });
    expect(uiResponses(transport)).toEqual([{ type: 'extension_ui_response', id: 'ask-bad', cancelled: true }]);
  });

  it('旁路帧（notify / setWidget）不占卡面：notify 折进系统公告，setWidget 静默忽略', async () => {
    const { as, events } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'hello', notifyType: 'info' });
    as.handleFrame({ type: 'extension_ui_request', id: 'w1', method: 'setWidget', widgetKey: 'x', widgetLines: [] });
    expect(uiRequests(events)).toHaveLength(0);
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- HTML form（omp 19.1.0+）

/**
 * `omp 19.1.0` 起 RPC 宿主无条件提供 `ui.formDialog`，`ask` 工具改发整张 HTML `<form>`。
 * 帧样本是 19.1.0 真机原文（`ask` 工具实际产出的表单），逐字节保真。
 *
 * 钉住的契约：
 *   · `method:"form"` 必须被识别（历史行为是 `unknown` → 立即 `cancelled` → 提问被取消）；
 *   · 表单按字段降维成逐问卡，收齐后**一次整单** `{data:{name:value}}`；
 *   · 提交值语义与引擎一致：单选 → 字符串，复选组 → 数组，文本 → 文本；
 *   · 必填字段**不给 skip**（引擎对 required 硬校验，空值会让整卡失败）；
 *   · 未渲染块（img/svg）计数并在正文提示，不静默吞掉。
 */
describe('OmpAdapter HTML form（19.1.0 起 ask 工具）', () => {
  /** 真机样本：`question` 场景。 */
  const SINGLE_CHOICE_HTML = `<form>
  <fieldset>
    <legend>Which code review mode do you prefer?</legend>
    <label><input type="radio" name="mode" value="strict" checked> Strict: every issue must be fixed</label>
    <label><input type="radio" name="mode" value="balanced"> Balanced: block only critical issues</label>
    <label><input type="radio" name="mode" value="suggestions"> Suggestions only: no blocking</label>
  </fieldset>
</form>`;

  /** 真机样本：`question-multi` 场景。 */
  const MULTI_CHOICE_HTML = `<form>
  <fieldset>
    <legend>Which color do you prefer?</legend>
    <label><input type="radio" name="color" value="red" checked> red</label>
    <label><input type="radio" name="color" value="blue"> blue</label>
  </fieldset>
  <fieldset>
    <legend>Which size do you prefer?</legend>
    <label><input type="radio" name="size" value="small" checked> small</label>
    <label><input type="radio" name="size" value="large"> large</label>
  </fieldset>
</form>`;

  /** 真机样本：`question-free-text` 场景。 */
  const FREE_TEXT_HTML = `<form>
  <label>What is the most recent thing you have been working on? <input type="text" name="recent_work" placeholder="Type your answer here"></label>
</form>`;

  it('单选表单 → 一张卡（题干取 legend、optionId 是提交值），作答后回一次 data', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'form-1', method: 'form', html: SINGLE_CHOICE_HTML });
    const cards = uiRequests(events);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestId: 'form-1#0', isQuestion: true, allowFreeText: true });
    expect(cards[0]!.title).toBe('Which code review mode do you prefer?');
    expect(cards[0]!.options.map((option) => option.optionId)).toEqual([
      'strict',
      'balanced',
      'suggestions',
      'skip',
    ]);

    adapter.answerPermission('form-1#0', 'balanced');
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'form-1', data: { mode: 'balanced' } },
    ]);
  });

  it('两字段表单 → 逐问出卡（(n/N) + canBack），收齐后一次 data', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'form-2', method: 'form', html: MULTI_CHOICE_HTML });
    const first = uiRequests(events);
    expect(first).toHaveLength(1);
    expect(first[0]!.title).toBe('(1/2) Which color do you prefer?');
    expect(first[0]!.canBack).toBeUndefined();

    adapter.answerPermission('form-2#0', 'blue');
    expect(uiResponses(transport)).toHaveLength(0);

    const second = uiRequests(events)[1]!;
    expect(second).toMatchObject({ requestId: 'form-2#1', canBack: true });
    expect(second.title).toBe('(2/2) Which size do you prefer?');

    adapter.answerPermission('form-2#1', 'large');
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'form-2', data: { color: 'blue', size: 'large' } },
    ]);
  });

  it('文本字段 → 无选项卡 + allowFreeText，作答进 data 且 permission.resolved 带 note', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'form-3', method: 'form', html: FREE_TEXT_HTML });
    const cards = uiRequests(events);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.title).toBe('What is the most recent thing you have been working on?');
    expect(cards[0]!.allowFreeText).toBe(true);
    expect(cards[0]!.options.map((option) => option.optionId)).toEqual(['skip']);
    expect(cards[0]!.body).toContain('Type your answer here');

    adapter.answerPermission('form-3#0', undefined, 'WIRE_FREE_TEXT_ANSWER');
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'form-3', data: { recent_work: 'WIRE_FREE_TEXT_ANSWER' } },
    ]);
    expect(resolved(events).find((item) => item.requestId === 'form-3#0')).toMatchObject({
      note: 'WIRE_FREE_TEXT_ANSWER',
    });
  });

  it('复选组 → multiSelect 卡，提交值按数组回包', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'form-4',
      method: 'form',
      html: `<form><fieldset><legend>Pick</legend>
        <label><input type="checkbox" name="f" value="a" checked> A</label>
        <label><input type="checkbox" name="f" value="b"> B</label>
      </fieldset></form>`,
    });
    expect(uiRequests(events)[0]!.multiSelect).toBe(true);
    adapter.answerPermission('form-4#0', ['a', 'b']);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'form-4', data: { f: ['a', 'b'] } },
    ]);
  });

  it('必填字段不给 skip（引擎 required 是硬校验，空值会让整卡失败）', async () => {
    const { as, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'form-5',
      method: 'form',
      html: `<form><label>Days <input type="number" name="ttl" min="1" required></label></form>`,
    });
    const card = uiRequests(events)[0]!;
    expect(card.options.map((option) => option.optionId)).toEqual([]);
    expect(card.allowFreeText).toBe(true);
  });

  it('回上一题：__back__ → 同 id 重出前一题卡，改答后以新值回包', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'form-6', method: 'form', html: MULTI_CHOICE_HTML });
    adapter.answerPermission('form-6#0', 'red');
    expect(uiRequests(events)[1]!.requestId).toBe('form-6#1');
    adapter.answerPermission('form-6#1', '__back__');
    const again = uiRequests(events)[2]!;
    expect(again.requestId).toBe('form-6#0');
    adapter.answerPermission('form-6#0', 'blue');
    adapter.answerPermission('form-6#1', 'small');
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'form-6', data: { color: 'blue', size: 'small' } },
    ]);
  });

  it('UI 关闭卡面 → 整单 cancelled（不递交半张表单）', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'form-7', method: 'form', html: MULTI_CHOICE_HTML });
    expect(uiRequests(events)).toHaveLength(1);
    adapter.answerPermission('form-7#0');
    expect(uiResponses(transport)).toEqual([{ type: 'extension_ui_response', id: 'form-7', cancelled: true }]);
  });

  it('无人值守：按引擎预选值直接回 data（不出卡）', async () => {
    const { as, events, transport } = await makeAdapter({ unattended: true });
    as.handleFrame({ type: 'extension_ui_request', id: 'form-8', method: 'form', html: SINGLE_CHOICE_HTML });
    expect(uiRequests(events)).toHaveLength(0);
    expect(uiResponses(transport)).toEqual([
      { type: 'extension_ui_response', id: 'form-8', data: { mode: 'strict' } },
    ]);
  });

  it('无字段表单 → 显式取消（不静默悬挂）', async () => {
    const { as, transport } = await makeAdapter();
    as.handleFrame({ type: 'extension_ui_request', id: 'form-9', method: 'form', html: '<form></form>' });
    expect(uiResponses(transport)).toEqual([{ type: 'extension_ui_response', id: 'form-9', cancelled: true }]);
  });

  it('hidden 输入并入提交数据；无名控件被跳过且如实提示（引擎不会为其生成键）', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'form-11',
      method: 'form',
      html: `<form><input type="hidden" name="trace" value="abc">
        <fieldset><legend>Mode</legend>
          <label><input type="radio" name="mode" value="a"> A</label>
          <label><input type="radio" name="mode" value="b" checked> B</label>
        </fieldset>
        <label>Loose <input type="text"></label></form>`,
    });
    // 无名控件不出卡（作答无处提交），但整单不能因此被取消。
    const cards = uiRequests(events);
    expect(cards.map((card) => card.requestId)).toEqual(['form-11#0']);
    expect(cards[0]!.body).toMatch(/未命名控件|unnamed control/i);
    adapter.answerPermission('form-11#0', 'a');
    expect(uiResponses(transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'form-11',
        // hidden 先铺底、字段覆盖同名键、无名控件不落键（上游 requestRpcFormDialog 同口径）。
        data: { trace: 'abc', mode: 'a' },
      },
    ]);
  });

  it('未渲染块（img/svg）在正文提示，不静默吞掉', async () => {
    const { as, events } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'form-10',
      method: 'form',
      html: `<form><p>before</p><img src="https://example.test/a.png" alt="diagram">
        <svg><title>t</title></svg><label><input type="text" name="q"></label></form>`,
    });
    const card = uiRequests(events)[0]!;
    expect(card.body).toContain('before');
    expect(card.body).toMatch(/图片|image/i);
  });

  it('<booldeck>（omp 19.4.0）经适配器端到端提交布尔值，且无人值守省略卡片', async () => {
    const { adapter, as, events, transport } = await makeAdapter();
    as.handleFrame({
      type: 'extension_ui_request',
      id: 'form-deck',
      method: 'form',
      html: `<form><booldeck yes="Ship" no="Hold">
        <card name="deploy"><pre class="mermaid">graph LR; A-->B;</pre><p>Deploy now?</p></card>
        <card name="notify"><p>Notify team?</p></card>
      </booldeck></form>`,
    });
    const first = uiRequests(events)[0]!;
    expect(first.title).toContain('Deploy now?');
    expect(first.body).toContain('graph LR; A-->B;');
    adapter.answerPermission('form-deck#0', 'false');
    adapter.answerPermission('form-deck#1', 'true');
    expect(uiResponses(transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'form-deck',
        data: { deploy: false, notify: true },
      },
    ]);

    const auto = await makeAdapter({ unattended: true });
    auto.as.handleFrame({
      type: 'extension_ui_request',
      id: 'form-deck-auto',
      method: 'form',
      html: `<form><input type="hidden" name="env" value="prod"><booldeck><card name="deploy"><p>Deploy?</p></card></booldeck></form>`,
    });
    expect(uiResponses(auto.transport)).toEqual([
      {
        type: 'extension_ui_response',
        id: 'form-deck-auto',
        data: { env: 'prod' },
      },
    ]);
  });
});

// ---------------------------------------------------------------- 宿主工具

describe('OmpAdapter 宿主工具桥', () => {
  it('无桥时的 host_tool_call → 显式回 isError 结果（不静默悬挂）', async () => {
    const { as, transport } = await makeAdapter();
    as.handleFrame({
      type: 'host_tool_call',
      id: 'hcall-1',
      toolCallId: 'call_00_x',
      toolName: 'mcp__cyberslots-browser__navigate_page',
      arguments: { url: 'https://example.test' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const results = transport.sent.filter((frame) => frame.type === 'host_tool_result');
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe('hcall-1');
    expect(results[0]!.isError).toBe(true);
    expect((results[0]!.result as { content: Array<{ text: string }> }).content[0]!.text).toContain('not registered');
  });

  it('host_tool_cancel 对未知 target 静默无害（引擎陈旧 id）', async () => {
    const { as, transport } = await makeAdapter();
    as.handleFrame({ type: 'host_tool_cancel', id: 'c1', targetId: 'nope' });
    expect(transport.sent).toHaveLength(0);
  });

  it('已注册的工具：进度 → host_tool_update，结果 → host_tool_result（帧级 isError）', async () => {
    mockBridgeState.bridge = {
      definitions: [],
      has: () => true,
      call: async (_name, _args, options) => {
        options.onProgress?.({ content: [{ type: 'text', text: '50/100' }], details: { progress: 50, total: 100 } });
        return { content: [{ type: 'text', text: 'done' }], isError: true };
      },
      close: async () => undefined,
    };
    const { as, transport } = await makeAdapter({
      hostMcpServers: [{ name: 'probe', command: 'echo', args: [] }],
    });
    as.handleFrame({
      type: 'host_tool_call',
      id: 'hcall-2',
      toolCallId: 'call_00_y',
      toolName: 'mcp__probe__probe_progress',
      arguments: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const updates = transport.sent.filter((frame) => frame.type === 'host_tool_update');
    const results = transport.sent.filter((frame) => frame.type === 'host_tool_result');
    expect(updates).toEqual([
      {
        type: 'host_tool_update',
        id: 'hcall-2',
        partialResult: { content: [{ type: 'text', text: '50/100' }], details: { progress: 50, total: 100 } },
      },
    ]);
    expect(results).toEqual([
      {
        type: 'host_tool_result',
        id: 'hcall-2',
        result: { content: [{ type: 'text', text: 'done' }] },
        isError: true,
      },
    ]);
  });

  it('引擎 cancel 后不再回包（cancel 与结果互斥）', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockBridgeState.bridge = {
      definitions: [],
      has: () => true,
      call: async (_name, _args, options) => {
        options.onProgress?.({ content: [{ type: 'text', text: 'early' }] });
        await gate;
        return { content: [{ type: 'text', text: 'late' }] };
      },
      close: async () => undefined,
    };
    const { as, transport } = await makeAdapter({
      hostMcpServers: [{ name: 'probe', command: 'echo', args: [] }],
    });
    as.handleFrame({ type: 'host_tool_call', id: 'hcall-3', toolCallId: 'c', toolName: 'x.y', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    as.handleFrame({ type: 'host_tool_cancel', id: 'cancel-2', targetId: 'hcall-3' });
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transport.sent.filter((frame) => frame.type === 'host_tool_result')).toHaveLength(0);
  });
});
