/**
 * OmpAdapter ask 工具（AskUserQuestion 桥）提问卡回归锚点。
 *
 * 缺口实证（2026-09-23，用户报障「这个对话那条为何已停止，回合保活机制没生效吗」）：
 * 会话 `6ed3d4e2` 的回合跑了 130 分钟、消耗 39.2M 上行 token，最终以
 * `stopReason: 'cancelled'` 收尾，界面显示「已停止」；同刻 `compat-audit.jsonl`
 * 记下 `omp / parse-error / elicitation:missing-value-property`，`main` 日志
 * 全量无任何 watchdog 记录 —— 即**不是**保活机制失效，是适配器把整单提问
 * 静默判死、引擎据此 abort 了整个回合。
 *
 * 成因（omp 18.1.18 `dist/cli.js` 原文核实）：
 *  - ask 工具经 `ui.askDialog` → `BRo(...)` → `unstable_createElicitation` 下发，
 *    `requestedSchema.properties` 是 `{ q0, q0__other, q1, q1__other, … }`
 *    —— **没有 `value` 键**；
 *  - 适配器只认 `properties.value`，判空即 `compatAudit.record(parse-error)` +
 *    `{ action: 'cancel' }`；
 *  - 引擎把 cancel 当**用户取消提问**：`if(!E)throw o.abort(),
 *    new Ve("Ask tool was cancelled by the user")` → 整个回合中止。
 *
 * 契约：`q<N>` 形态必须分流到逐问出卡流程（本文件），`value` 形态维持 plan 审批
 * 单值语义（`OmpAdapter.test.ts` 的 elicitation 用例覆盖）。
 */
import { describe, expect, it } from 'vitest';

import type { CreateElicitationRequest } from '@agentclientprotocol/sdk';
import type { EngineEvent } from '@shared/types';
import { OmpAdapter } from './OmpAdapter';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：ACP 回调入口与 prompt 态。 */
type AdapterInternals = {
  promptActive: boolean;
  turnId: number;
  sessionId: string;
  client: unknown;
  askSteps: Map<string, { uiId: string; idx: number }>;
  pendingElicitations: Map<string, unknown>;
  buildClient(): { unstable_createElicitation?: (p: CreateElicitationRequest) => Promise<unknown> };
};

function makeAdapter(opts: { unattended?: boolean } = {}): { adapter: OmpAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.', ...opts }, (e) => events.push(e));
  const as = adapter as unknown as AdapterInternals;
  as.promptActive = true;
  as.turnId = 1;
  return { adapter, as, events };
}

/** 真实形态：单问，3 个 oneOf 选项 + `q0__other` 自由文本（store 采样逐字）。 */
function singleQuestion(message = '历史卡片（已落盘的 11623 行）里的重复回显要怎么处理？'): CreateElicitationRequest {
  return {
    mode: 'form',
    sessionId: 'sess-1',
    message,
    requestedSchema: {
      type: 'object',
      properties: {
        q0: {
          type: 'string',
          title: message,
          description: '历史行修复',
          default: '加载期收敛（推荐）',
          oneOf: [
            { const: '加载期收敛（推荐）', title: '加载期收敛（推荐）', description: '在 SessionManager 加载期一次性收敛旧行' },
            { const: '只修适配器', title: '只修适配器' },
            { const: '渲染层抑制', title: '渲染层抑制' },
          ],
        },
        q0__other: { type: 'string', title: 'Other (type your own)' },
      },
    },
  } as CreateElicitationRequest;
}

/** 真实形态：多选（`type:'array'` + `items.anyOf`），带引擎默认勾选。 */
function multiQuestion(withDefault = false): CreateElicitationRequest {
  return {
    mode: 'form',
    sessionId: 'sess-1',
    message: '选哪些？',
    requestedSchema: {
      type: 'object',
      properties: {
        q0: {
          type: 'array',
          title: '选哪些？',
          ...(withDefault ? { default: ['B'] } : {}),
          items: {
            anyOf: [
              { const: 'A', title: 'A' },
              { const: 'B', title: 'B' },
            ],
          },
        },
        q0__other: { type: 'string', title: 'Other (type your own)' },
      },
    },
  } as CreateElicitationRequest;
}

/** 多问（`q0`/`q1` 各带 `__other`）。 */
function twoQuestions(): CreateElicitationRequest {
  return {
    mode: 'form',
    sessionId: 'sess-1',
    message: 'Answer 2 questions',
    requestedSchema: {
      type: 'object',
      properties: {
        q0: {
          type: 'string',
          title: '第一问',
          oneOf: [
            { const: '1A', title: '1A' },
            { const: '1B', title: '1B' },
          ],
        },
        q0__other: { type: 'string', title: 'Other (type your own)' },
        q1: {
          type: 'string',
          title: '第二问',
          oneOf: [
            { const: '2A', title: '2A' },
            { const: '2B', title: '2B' },
          ],
        },
        q1__other: { type: 'string', title: 'Other (type your own)' },
      },
    },
  } as CreateElicitationRequest;
}

/** 让 onElicitation/answerAskStep 内的 await 微任务链跑完（不依赖真实计时器）。 */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};

const askCards = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

describe('OmpAdapter ask 工具提问卡（ACP elicitation q<N> 形态）', () => {
  it('q<N> 表单不再被判死：出提问卡而不是 cancel + parse-error 记账', async () => {
    const { adapter, as, events } = makeAdapter();
    const answerP = as.buildClient().unstable_createElicitation!(singleQuestion());
    await flush();

    const card = askCards(events)[0];
    expect(card).toMatchObject({
      isQuestion: true,
      title: '历史卡片（已落盘的 11623 行）里的重复回显要怎么处理？',
      options: [
        { optionId: '加载期收敛（推荐）', name: '加载期收敛（推荐）', kind: 'allow_once' },
        { optionId: '只修适配器', name: '只修适配器', kind: 'allow_once' },
        { optionId: '渲染层抑制', name: '渲染层抑制', kind: 'allow_once' },
        { optionId: 'skip', name: '跳过', kind: 'reject_once' },
      ],
    });
    // 选项说明进富正文区；等待态置 awaiting。
    expect(card?.body).toContain('历史行修复');
    expect(card?.body).toContain('在 SessionManager 加载期一次性收敛旧行');
    expect(events.some((e) => e.type === 'session.status' && e.status === 'awaiting')).toBe(true);

    adapter.answerPermission(card!.requestId, '只修适配器');
    await expect(answerP).resolves.toEqual({ action: 'accept', content: { q0: '只修适配器' } });
    await adapter.dispose();
  });

  it('自由文本（Other）走 q<N>__other 键，不被降级成取消提问', async () => {
    const { adapter, as, events } = makeAdapter();
    const answerP = as.buildClient().unstable_createElicitation!(singleQuestion());
    await flush();
    const card = askCards(events)[0]!;

    // 缺省 optionId 只提交 note = 该通道的原生自由文本答案。
    adapter.answerPermission(card.requestId, undefined, '我选渲染层抑制但要保留回放');
    await expect(answerP).resolves.toEqual({
      action: 'accept',
      content: { q0__other: '我选渲染层抑制但要保留回放' },
    });
    await adapter.dispose();
  });

  it('多选（type:array）回数组', async () => {
    const { adapter, as, events } = makeAdapter();
    const answerP = as.buildClient().unstable_createElicitation!(multiQuestion());
    await flush();
    const card = askCards(events)[0]!;
    expect(card.multiSelect).toBe(true);

    adapter.answerPermission(card.requestId, ['A', 'B']);
    await expect(answerP).resolves.toEqual({ action: 'accept', content: { q0: ['A', 'B'] } });
    await adapter.dispose();
  });

  it('多问逐题出卡：标题带 (n/N)、第 2 题起可回上一题，收齐后一次性 accept', async () => {
    const { adapter, as, events } = makeAdapter();
    const answerP = as.buildClient().unstable_createElicitation!(twoQuestions());
    await flush();

    const first = askCards(events)[0]!;
    expect(first.title).toBe('(1/2) 第一问');
    expect(first.canBack).toBe(false);

    adapter.answerPermission(first.requestId, '1B');
    await flush();
    const second = askCards(events)[1]!;
    expect(second.title).toBe('(2/2) 第二问');
    expect(second.canBack).toBe(true);

    // 回上一题：不出终态、重出第 1 题卡，改答后继续。
    adapter.answerPermission(second.requestId, '__back__');
    await flush();
    const back = askCards(events)[2]!;
    expect(back.title).toBe('(1/2) 第一问');

    adapter.answerPermission(back.requestId, '1A');
    await flush();
    const secondAgain = askCards(events)[3]!;
    adapter.answerPermission(secondAgain.requestId, '2B');
    await expect(answerP).resolves.toEqual({ action: 'accept', content: { q0: '1A', q1: '2B' } });
    await adapter.dispose();
  });

  it('跳过：该问留空（不伪造答案），多问流程其余题照常作答', async () => {
    const { adapter, as, events } = makeAdapter();
    const answerP = as.buildClient().unstable_createElicitation!(twoQuestions());
    await flush();
    adapter.answerPermission(askCards(events)[0]!.requestId, 'skip');
    await flush();
    adapter.answerPermission(askCards(events)[1]!.requestId, '2A');
    // 被跳过的那问**不进** content（引擎按未作答收口），绝不编造选项值。
    await expect(answerP).resolves.toEqual({ action: 'accept', content: { q1: '2A' } });
    await adapter.dispose();
  });

  it('无人值守（赛马角色会话）按推荐项自动作答，不挂卡也不 abort', async () => {
    const { adapter, as, events } = makeAdapter({ unattended: true });
    const res = await as.buildClient().unstable_createElicitation!(singleQuestion());
    expect(res).toEqual({ action: 'accept', content: { q0: '加载期收敛（推荐）' } });
    expect(askCards(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('无人值守多选：引擎默认勾选（default[]）优先于首项', async () => {
    const { adapter, as } = makeAdapter({ unattended: true });
    const res = await as.buildClient().unstable_createElicitation!(multiQuestion(true));
    expect(res).toEqual({ action: 'accept', content: { q0: ['B'] } });
    await adapter.dispose();
  });

  it('取消回合：收掉在途提问卡并 resolve(cancel)，不误出下一题', async () => {
    const { adapter, as, events } = makeAdapter();
    const answerP = as.buildClient().unstable_createElicitation!(twoQuestions());
    await flush();
    const first = askCards(events)[0]!;
    as.client = { cancel: async () => ({}) };

    await adapter.cancel();
    await expect(answerP).resolves.toEqual({ action: 'cancel' });
    // 第 1 题卡被收回，且**没有**出第 2 题卡（取消途中再挂起会让引擎永等）。
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === first.requestId)).toBe(true);
    expect(askCards(events)).toHaveLength(1);
    await adapter.dispose();
  });

  it('plan 审批（value 形态）不受影响：仍走单值审批卡', async () => {
    const { adapter, as, events } = makeAdapter();
    const answerP = as.buildClient().unstable_createElicitation!({
      mode: 'form',
      sessionId: 'sess-1',
      message: 'Approve plan "x" and start implementation?',
      requestedSchema: {
        type: 'object',
        properties: { value: { type: 'string', enum: ['Approve and execute', 'Refine plan'] } },
        required: ['value'],
      },
    } as CreateElicitationRequest);
    await flush();
    const card = askCards(events)[0]!;
    expect(card.isQuestion).toBe(false);
    expect(card.planReview).toBe(true);

    adapter.answerPermission(card.requestId, 'Approve and execute');
    await expect(answerP).resolves.toEqual({ action: 'accept', content: { value: 'Approve and execute' } });
    await adapter.dispose();
  });
});
