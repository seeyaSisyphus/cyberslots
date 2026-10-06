/**
 * dsh 提问流 requestId **唯一性**回归（真机缺陷：手机端第二次提问不弹窗）。
 *
 * 缺陷链：`surfaceQuestionFlow` 曾用 `dq-${turnId}-${questionFlows.size}` 造 uiId。
 * `questionFlows.size` 是**当前存活流数**，最后一步作答后 `answerQuestionStep`
 * 会 delete 该流 → size 归零。于是**同一回合内第二次 ask_user** 算出同一个
 * `dq-1-0`，requestId 也撞成 `dq-1-0#0`。
 *
 * 下游按 requestId 认卡，撞号即静默失效：
 *   - 手机端 `SessionPage` 的 `seenApprovalIdsRef` 去重集只增不减（组件实例内存活），
 *     第二个卡被判「已弹过」直接 return → 弹窗不出现（真机症状）；
 *   - 桌面 `messageFold` 的同 id 分支走「复位旧卡」，第二个问题会**覆盖**第一个的
 *     题面与作答痕迹。
 *
 * 真机证据（`notifications.json`，同一会话两条同 id 提问通知）：
 *   18:30:02  question  sid 0c9744d5  req dq-1-0#0
 *   18:38:45  question  sid 0c9744d5  req dq-1-0#0
 *
 * 本文件用**真实 wire 帧**（waterfall）喂 `normalizeEventsItem`，再投给真实
 * `DshAdapter`，走生产链路而非打桩事件面。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeEventsItem, questionCancelOutcome } from './protocol';

/** 原始 `$events` waterfall 帧（user-questions/request）。 */
function waterfall(eventId: string, questions: Array<Record<string, unknown>>): Record<string, unknown> {
  return { type: 'waterfall', event: 'user-questions/request', eventId, agentId: 'ses1', request: { questions } };
}

const QUESTION = [{ id: 'q1', header: '范围', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }];

const adapters: DshAdapter[] = [];

function makeAdapter(): { events: EngineEvent[]; feed: (frame: Record<string, unknown>) => void } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined, respondEvent: async () => ({ ok: true }) } as never,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  return {
    events,
    // **生产链路**：真帧 → normalizeEventsItem → adapter.onEvent（无打桩）。
    feed: (frame) => {
      const evt = normalizeEventsItem(frame);
      if (evt && !('kind' in evt && evt.kind === 'ready')) {
        (adapter as unknown as { onEvent: (e: unknown) => void }).onEvent(evt);
      }
    },
  };
}

afterEach(() => {
  for (const a of adapters.splice(0)) void a.dispose();
});

const asks = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request' && e.isQuestion);

describe('dsh 提问 · requestId 唯一性（同回合多次 ask_user 不得撞号）', () => {
  it('★ 同回合串行三轮 ask_user（每轮作答后下一轮）→ 三个 requestId 互不相同', () => {
    // 真机形态：同一回合内 18:30 与 18:38 各问一次，中间隔着用户作答。
    // 旧实现每轮作答后 size 归零 → 三轮全算成**同一个** uiId，三张卡同号。
    // （本测试不起回合，turnId 恒 0，故撞出来的字面量是 `dq-0-0`；真机首回合为 `dq-1-0`。）
    const { events, feed } = makeAdapter();
    const adapter = adapters.at(-1)!;
    for (let round = 0; round < 3; round += 1) {
      feed(waterfall(`evt-${round}`, QUESTION));
      adapter.answerPermission(asks(events).at(-1)!.requestId, 'A'); // 流内 delete → 旧实现的 size 回到 0
    }
    const ids = asks(events).map((c) => c.requestId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size, '撞号会让手机端去重集把后续卡吞掉').toBe(3);
  });

  it('★ 断连重投（eventsReset 清账 → 服务端重投）后 requestId 仍唯一', () => {
    // 同源场景：eventsReset 清空所有提问流（size 归零），服务端随后以**新 eventId**
    // 重投同一问题。旧实现重投会再算出同一个 `dq-0-0#0` → 手机端去重集再次吞卡
    //（组件实例级 Set，跨重连存活），即「重连后提问不弹」。
    // eventsReset 是 host 合成事件（不经 normalizeEventsItem），故直投。
    const { events, feed } = makeAdapter();
    const adapter = adapters.at(-1)!;
    const as = adapter as unknown as { onEvent: (e: unknown) => void };
    feed(waterfall('evt-1', QUESTION));
    as.onEvent({ kind: 'eventsReset', sessionId: 'ses1' });
    feed(waterfall('evt-2', QUESTION)); // 重投：服务端换 eventId（同流不重投）
    const ids = asks(events).map((c) => c.requestId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('★ 多问流内部仍用 `#idx` 区分各步（唯一性改造不得压平步进语义）', () => {
    const { events, feed } = makeAdapter();
    feed(waterfall('evt-1', [QUESTION[0]!, { id: 'q2', header: '范围', question: '第二题？', options: [{ label: 'A' }, { label: 'B' }] }]));
    const cards = asks(events);
    expect(cards).toHaveLength(1); // 逐问出卡：一次只出当前步
    expect(cards[0]!.requestId).toMatch(/#0$/);
    const adapter = adapters.at(-1)!;
    adapter.answerPermission(cards[0]!.requestId, 'A');
    const after = asks(events);
    expect(after).toHaveLength(2);
    expect(after[1]!.requestId).toMatch(/#1$/);
    // 同一流的两步：前缀（uiId）相同、序号不同。
    expect(after[1]!.requestId.split('#')[0]).toBe(after[0]!.requestId.split('#')[0]);
    // 作答后按新 requestId 反查成功（步进到 idx+1 即证 questionSteps.get 命中），
    // 且核销事件携**同一个** requestId（桌面 messageFold 靠它按 id 核销卡）。
    const resolved = events.filter(
      (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
    );
    expect(resolved.map((e) => e.requestId)).toEqual([cards[0]!.requestId]);
  });

  it('★ `__back__` 不被当作字面答案提交（收当前卡 → 重出前题，引擎侧不感知）', () => {
    // rpcHandler 对 `__back__` 显式放行（不走 optionId 白名单），缺分支时会落进
    // 作答支被记成 `selected: ['__back__']` 提交给引擎。dsh 不 emit canBack，UI 到不了，
    // 但手工构造 RPC 能到 —— 本用例钉住这条兜底。
    const { events, feed } = makeAdapter();
    const adapter = adapters.at(-1)!;
    const responded: unknown[] = [];
    (adapter as unknown as { host: { respondEvent: (id: string, o: unknown) => Promise<unknown> } }).host.respondEvent =
      async (eventId, outcome) => {
        responded.push({ eventId, outcome });
        return { ok: true };
      };
    feed(waterfall('evt-1', [QUESTION[0]!, { id: 'q2', header: '范围', question: '第二题？', options: [{ label: 'A' }, { label: 'B' }] }]));
    adapter.answerPermission(asks(events)[0]!.requestId, 'A'); // 步进到 idx 1
    const second = asks(events).at(-1)!;
    adapter.answerPermission(second.requestId, '__back__'); // 回切到 idx 0
    const cards = asks(events);
    // 重出前题：同 uiId、序号回退到 #0。
    expect(cards).toHaveLength(3);
    expect(cards[2]!.requestId).toMatch(/#0$/);
    expect(cards[2]!.requestId).toBe(cards[0]!.requestId);
    // 被回切的卡必须 emit `permission.resolved`（前端按 requestId 核销当前卡；
    // 缺这条会让 #1 卡在前端永不收口）。
    const resolved = events.filter(
      (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
    );
    expect(resolved.map((e) => e.requestId)).toEqual([cards[0]!.requestId, second.requestId]);
    // **关键**：全程没有把 `__back__` 当答案提交给引擎。
    expect(JSON.stringify(responded)).not.toContain('__back__');
  });

  it('★ 首题收到 `__back__` → 按取消兜底（整批 cancel，不提交空答案）', () => {
    // 新分支的另一半路径：idx===0 时无前题可回，兜底成取消（与 claude/codex 同）。
    // 若被改成记账/前进，`questionCancelOutcome()` 不会提交、流不删除 —— 本用例钉住。
    const { events, feed } = makeAdapter();
    const adapter = adapters.at(-1)!;
    const responded: Array<{ eventId: string; outcome: unknown }> = [];
    (adapter as unknown as { host: { respondEvent: (id: string, o: unknown) => Promise<unknown> } }).host.respondEvent =
      async (eventId, outcome) => {
        responded.push({ eventId, outcome });
        return { ok: true };
      };
    feed(waterfall('evt-1', QUESTION));
    adapter.answerPermission(asks(events)[0]!.requestId, '__back__');
    // 提交的是**取消** outcome（不是把 `__back__` 当答案）。
    expect(responded).toHaveLength(1);
    expect(responded[0]!.outcome).toEqual(questionCancelOutcome());
    // 流已清账：后续再作答找不到 step（幂等静默）。
    const before = asks(events).length;
    adapter.answerPermission(asks(events)[0]!.requestId, 'A');
    expect(asks(events)).toHaveLength(before);
    expect(JSON.stringify(responded)).not.toContain('__back__');
  });
});

/**
 * 计划评审的**呈现**（`exit_plan_mode` 的 `intent: {kind:'plan-review', approve}`）。
 *
 * 引擎（`deepseek-harness/packages/plan/plan-mode`）发的提问带呈现意图：问题
 * 「Approve this plan and leave plan mode?」、`detail` = 整份计划 markdown、
 * 选项 `Approve` / `Keep planning`。意图只改呈现、不改协议 —— 答案仍是选中的
 * option label，引擎按 `APPROVE_LABEL` 匹配。
 *
 * 若原样落进通用提问卡，用户看到的是「一张普通选项列表 + 混着 header/选项描述的
 * 正文」，看不出这是计划评审，也读不到完整的计划 markdown。本组钉住四条：
 *   ① 标题本地化为「计划评审」；
 *   ② body = 纯计划 markdown（`detail`），不含 header/选项描述拼接；
 *   ③ 选项按 `approve` 语义着色：批准项 allow_once，其余 reject_once；
 *   ④ optionId 仍是引擎的 option label（呈现改造不得动答案编码）。
 */
describe('dsh 计划评审（plan-review intent）呈现', () => {
  const PLAN_MD = '# 实施计划\n\n- 步骤 1\n- 步骤 2';
  const PLAN_QUESTION = [
    {
      id: 'plan-review',
      header: 'Plan review',
      question: 'Approve this plan and leave plan mode?',
      detail: PLAN_MD,
      options: [
        { label: 'Approve', description: 'Leave plan mode.' },
        { label: 'Keep planning', description: 'Stay in plan mode.' },
      ],
      intent: { kind: 'plan-review', approve: 'Approve' },
    },
  ];

  it('★ 标题本地化、正文只留计划 markdown、批准项 allow_once / 其余 reject_once', () => {
    const { events, feed } = makeAdapter();
    feed(waterfall('evt-plan', PLAN_QUESTION));
    const card = asks(events)[0]!;
    expect(card.title, '标题必须是本地化的「计划评审」，不是引擎的英文问句').toBe('计划评审');
    expect(card.body, 'body 只装计划 markdown（桌面大抽屉/手机大抽屉直接吃这段）').toBe(PLAN_MD);
    expect(card.body).not.toContain('Plan review');
    expect(card.body).not.toContain('• ');
    // 选项 kind 按 approve 语义分色：Approve → allow_once，Keep planning → reject_once。
    expect(card.options).toEqual([
      { optionId: 'Approve', name: 'Approve', kind: 'allow_once' },
      { optionId: 'Keep planning', name: 'Keep planning', kind: 'reject_once' },
    ]);
    // 不追加「跳过」：引擎只给了两个答案，塞第三个会把「继续规划」与「整批取消」混淆。
    expect(card.options.some((o) => o.optionId === 'skip')).toBe(false);
    // 显式呈现位（勿与 planReview 合并）：两端据此挂批注 UI / 升格大抽屉。
    // dsh 刻意不置 planReview（那会触发 planDoc 合成造出假实施按钮）。
    expect(card.planReviewIntent).toBe(true);
    expect(card.planReview).toBeUndefined();
  });

  it('★ 作答仍以引擎的 option label 提交（呈现改造不得动答案编码）', () => {
    const { events, feed } = makeAdapter();
    const adapter = adapters.at(-1)!;
    const responded: Array<{ eventId: string; outcome: unknown }> = [];
    (adapter as unknown as { host: { respondEvent: (id: string, o: unknown) => Promise<unknown> } }).host.respondEvent =
      async (eventId, outcome) => {
        responded.push({ eventId, outcome });
        return { ok: true };
      };
    feed(waterfall('evt-plan', PLAN_QUESTION));
    adapter.answerPermission(asks(events)[0]!.requestId, 'Approve');
    // 引擎按 `APPROVE_LABEL === 'Approve'` 匹配 `selected[0]`，故必须原样透传。
    expect(JSON.stringify(responded)).toContain('"Approve"');
    // 且**不得**出现「跳过」字样（那是通用提问的取消语义，引擎不认）。
    expect(JSON.stringify(responded)).not.toContain('skip');
  });

  it('无 intent 的普通提问不受影响（回归：通用提问仍是原形）', () => {
    const { events, feed } = makeAdapter();
    feed(waterfall('evt-plain', QUESTION));
    const card = asks(events)[0]!;
    expect(card.title).toBe('选哪个？');
    expect(card.planReviewIntent, '普通提问不得带计划评审呈现位').toBeUndefined();
    // 通用提问追加的「跳过」选项仍在。
    expect(card.options.some((o) => o.optionId === 'skip' && o.kind === 'reject_once')).toBe(true);
  });
});
