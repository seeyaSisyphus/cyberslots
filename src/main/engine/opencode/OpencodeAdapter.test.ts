/**
 * OpencodeAdapter question.asked 提问流单测：SSE question.asked → 逐问出提问卡 →
 * 收齐 POST /question/{id}/reply（answers 按问对齐 string[][]）；跳过/auto/回声
 * 路径分别走 reject / 不出卡 / 清账收卡。
 * 不经真实 server：stub fetch 捕获出站请求，直调私有 onSse 驱动事件流。
 *
 * 另含 task 子会话（子代理）过程流转录采集回归：hub stub 按 sessionID 捕获子会话
 * listener，驱动 message.updated / message.part.updated 验证转录下发（子会话事件不进
 * 父回合状态机）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OpencodeAdapter } from './OpencodeAdapter';

/**
 * 旧刀口**字面量**（`SUBAGENT_RESULT_MAX` / `resultTruncationMark` 已随 2026-09-23
 * 去截断一并删除，全仓零消费方）：用例刻意保留「32KB 上限 + 标记原文案」的字面量做
 * 反向锚点 —— 旧 32KB 刀口或截断标记一旦复活，下面的断言立刻变红；守卫力不依赖已删常量。
 */
const LEGACY_RESULT_MAX = 32 * 1024;
const legacyResultTruncationMark = (originalLength: number): string => `\n…（结果已截断，原文 ${originalLength} 字）`;
import type { OpencodeSseEvent } from './OpencodeEventHub';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：SSE 入口 + 回合通道 + 计划文档投递。 */
type AdapterInternals = {
  onSse(evt: OpencodeSseEvent): void;
  runTurn(path: string, body: unknown): Promise<void>;
  emitPlanDocument(questionText: string, requestId?: string): Promise<void>;
};

const hostStub = { url: 'http://127.0.0.1:9', headers: () => ({}) } as never;
const hubStub = {} as never;

/** plan_exit 测试的临时 cwd（计划文件要真读盘）。 */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeAdapter(opts?: {
  unattended?: boolean;
  permissionMode?: 'default' | 'auto' | 'yolo';
  planMode?: boolean;
  cwd?: string;
}): {
  adapter: OpencodeAdapter;
  as: AdapterInternals;
  events: EngineEvent[];
  calls: Array<{ path: string; body: unknown }>;
} {
  const events: EngineEvent[] = [];
  const calls: Array<{ path: string; body: unknown }> = [];
  vi.stubGlobal('fetch', (url: string, init?: { body?: string }) => {
    calls.push({ path: String(url).replace('http://127.0.0.1:9', ''), body: init?.body ? JSON.parse(init.body) : undefined });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(true) });
  });
  const adapter = new OpencodeAdapter(
    {
      cwd: opts?.cwd ?? '.',
      unattended: opts?.unattended,
      permissionMode: opts?.permissionMode,
      planMode: opts?.planMode,
    },
    hostStub,
    hubStub,
    (e) => events.push(e),
  );
  return { adapter, as: adapter as unknown as AdapterInternals, events, calls };
}

const ASK_PROPS = {
  id: 'q1',
  sessionID: 's1',
  tool: { messageID: 'm1', callID: 'c1' },
  questions: [
    {
      question: '是否需要命令面板？', header: '范围',
      options: [
        { label: '暂不做', description: '保持现状' },
        { label: '做', description: '加 Ctrl+K' },
      ],
    },
    {
      question: '取消回合用哪个键？', header: '快捷键',
      options: [
        { label: 'Esc', description: '中断生成' },
        { label: '不需要快捷键', description: '只点按钮' },
      ],
    },
  ],
};

const permRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

describe('OpencodeAdapter question.asked 提问流', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('逐问出卡：第一问带 (1/2) 前缀，选项 = label + 跳过，header/说明进 body', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(1);
    const card = reqs[0]!;
    expect(card.isQuestion).toBe(true);
    expect(card.title).toBe('(1/2) 是否需要命令面板？');
    expect(card.options.map((o) => o.optionId)).toEqual(['暂不做', '做', 'skip']);
    expect(card.body).toContain('范围');
    expect(card.body).toContain('• 暂不做 — 保持现状');
    expect(card.toolCallId).toBe('c1');
    await adapter.dispose();
  });

  it('选项作答推进下一问；note 原文作答收齐后 POST reply 按问对齐注入', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    adapter.answerPermission(permRequests(events)[0]!.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.title).toBe('(2/2) 取消回合用哪个键？');
    adapter.answerPermission(second.requestId, undefined, '这是什么');
    const reply = calls.find((c) => c.path === '/question/q1/reply');
    expect(reply?.body).toEqual({ answers: [['暂不做'], ['这是什么']] });
    await adapter.dispose();
  });

  it('跳过 = 整单驳回：POST reject，未出卡的子问题一并清账', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    adapter.answerPermission(permRequests(events)[0]!.requestId, 'skip');
    expect(permRequests(events)).toHaveLength(1);
    expect(calls.some((c) => c.path === '/question/q1/reject')).toBe(true);
    expect(calls.some((c) => c.path === '/question/q1/reply')).toBe(false);
    await adapter.dispose();
  });

  it('回上一题：Q2 回切 → Q1 同 requestId 重出，改答后 reply 是新值，全程不发 reject', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    const first = permRequests(events)[0]!;
    expect(first.canBack).toBe(false);
    adapter.answerPermission(first.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.canBack).toBe(true);
    adapter.answerPermission(second.requestId, '__back__');
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(3);
    expect(reqs[2]!.requestId).toBe(first.requestId);
    // 改答 Q1 → 推进 Q2（同一 requestId 再出）→ 收齐后 reply 是改后的值。
    adapter.answerPermission(reqs[2]!.requestId, '做');
    const q2Again = permRequests(events)[3]!;
    expect(q2Again.requestId).toBe(second.requestId);
    adapter.answerPermission(q2Again.requestId, 'Esc');
    const reply = calls.find((c) => c.path === '/question/q1/reply');
    expect(reply?.body).toEqual({ answers: [['做'], ['Esc']] });
    expect(calls.some((c) => c.path === '/question/q1/reject')).toBe(false);
    await adapter.dispose();
  });

  it('auto 档也出卡：提问不是权限门（对齐 claude 空答事故修复）', async () => {
    const { adapter, as, events, calls } = makeAdapter({ permissionMode: 'auto' });
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    expect(permRequests(events)).toHaveLength(1);
    expect(calls.some((c) => c.path.startsWith('/question/'))).toBe(false);
    await adapter.dispose();
  });

  it('无人值守：不出卡，立即 reject（防赛马死锁）', async () => {
    const { adapter, as, events, calls } = makeAdapter({ unattended: true });
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    expect(permRequests(events)).toHaveLength(0);
    expect(calls.some((c) => c.path === '/question/q1/reject')).toBe(true);
    await adapter.dispose();
  });

  /**
   * 赛马（无人值守）下 plan_exit 的计划全文必须照常投出 —— 交互路径的拦截在
   * `surfaceQuestionFlow` 内，而无人值守在更早的分支就整体 reject 掉了提问，
   * 计划永远读不到。2026-09-25 codex 同型事故（方案交卷了、赛马却报「未产出
   * 内容」）暴露的就是「plan.document 是计划模式下方案唯一通道」这条链路，
   * opencode 是同一缺口的另一入口：赛马只读角色默认 planMode:true。
   */
  it('无人值守 plan_exit：仍投 plan.document（计划全文不因 reject 丢失），且不带审批 requestId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-plan-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'plans'), { recursive: true });
    const planText = '# 移动端定位修复方案\n\n## 结论\n引入定位事务。';
    writeFileSync(join(dir, 'plans', '1718000000-abc.md'), planText, 'utf8');
    const { adapter, as, events, calls } = makeAdapter({ unattended: true, planMode: true, cwd: dir });
    as.onSse({
      type: 'question.asked',
      properties: {
        id: 'q9',
        sessionID: 's1',
        questions: [
          {
            question: 'Plan at plans/1718000000-abc.md is complete. Would you like to switch to build agent?',
            header: 'Build Agent',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        ],
      },
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === 'plan.document')).toBe(true));
    const doc = events.find((e): e is Extract<EngineEvent, { type: 'plan.document' }> => e.type === 'plan.document')!;
    expect(doc.text).toBe(planText);
    // 无人值守无审批可挂：带 requestId 会让手机端合成一张永不可答的评审卡。
    expect(doc.questionRequestId).toBeUndefined();
    // 提问仍被 reject（不造假答案、防死锁），且不出提问卡。
    expect(calls.some((c) => c.path === '/question/q9/reject')).toBe(true);
    expect(permRequests(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('交互 plan_exit：照常投 plan.document 且带 requestId（既有行为不回退）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-plan2-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'plans'), { recursive: true });
    const planText = '# 交互计划\n\n- 步骤一';
    writeFileSync(join(dir, 'plans', 'x.md'), planText, 'utf8');
    const { adapter, as, events } = makeAdapter({ planMode: true, cwd: dir });
    as.onSse({
      type: 'question.asked',
      properties: {
        id: 'q10',
        sessionID: 's1',
        questions: [
          {
            question: 'Plan at plans/x.md is complete. Switch to build agent?',
            header: 'Build Agent',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        ],
      },
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === 'plan.document')).toBe(true));
    const doc = events.find((e): e is Extract<EngineEvent, { type: 'plan.document' }> => e.type === 'plan.document')!;
    expect(doc.text).toBe(planText);
    expect(doc.questionRequestId).toBeTruthy();
    expect(permRequests(events)).toHaveLength(0);
    await adapter.dispose();
  });

  /**
   * 降级契约（无人值守新增的静默分支）：计划文件读不到时不得投半份 plan.document、
   * 不得出卡（无人值守本就无卡可补），但**提问必须照常 reject** —— 漏掉 reject 会
   * 让服务端一直等这单提问，赛马回合永久挂死（比丢计划更严重）。
   * 断言拆两条：SSE 路径只钉「reject 照发 + 不出卡」（二者同步可观测），
   * 「不投 plan.document」由下面直接 await 异步方法钉死（避免负断言先于 catch 落地）。
   */
  it('无人值守 plan_exit 但计划文件缺失：reject 照发、不出卡', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-plan3-'));
    dirs.push(dir);
    const { adapter, as, events, calls } = makeAdapter({ unattended: true, planMode: true, cwd: dir });
    as.onSse({
      type: 'question.asked',
      properties: {
        id: 'q11',
        sessionID: 's1',
        questions: [
          {
            // 路径形态合法、文件不存在 → 走 catch 降级（而非"path not found"分支）。
            question: 'Plan at plans/missing.md is complete. Switch to build agent?',
            header: 'Build Agent',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        ],
      },
    });
    await vi.waitFor(() => expect(calls.some((c) => c.path === '/question/q11/reject')).toBe(true));
    expect(permRequests(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('降级路径不投 plan.document（await 异步方法，确定性地钉住 catch 已落地）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-plan4-'));
    dirs.push(dir);
    const { adapter, as, events } = makeAdapter({ unattended: true, planMode: true, cwd: dir });
    // 直接 await：readFile 失败 → catch → 无 emit。负断言在异步方法结算之后，
    // 不存在「catch 还没跑完就先通过」的假绿窗口。
    await as.emitPlanDocument('Plan at plans/missing.md is complete. Switch to build agent?');
    expect(events.some((e) => e.type === 'plan.document')).toBe(false);
    // 无 requestId 的无人值守调用不得留下挂起流（否则后续无人应答 → 死锁）。
    expect((adapter as unknown as { pendingPlanExit?: unknown }).pendingPlanExit).toBeUndefined();
    await adapter.dispose();
  });

  it('question.rejected 回声：他端驳回后本端挂起卡清账收卡', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({ type: 'question.asked', properties: ASK_PROPS });
    const card = permRequests(events)[0]!;
    as.onSse({ type: 'question.rejected', properties: { sessionID: 's1', requestID: 'q1' } });
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === card.requestId)).toBe(true);
    // 本端不再对同单发任何应答
    expect(calls.some((c) => c.path.startsWith('/question/'))).toBe(false);
    await adapter.dispose();
  });

  it('多选题（multiple）：卡片带 multiSelect，数组作答按多值注入', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.onSse({
      type: 'question.asked',
      properties: {
        id: 'q2',
        sessionID: 's1',
        questions: [
          {
            question: '要哪些范围？', header: '范围', multiple: true,
            options: [
              { label: '前端', description: 'UI' },
              { label: '后端', description: 'API' },
            ],
          },
        ],
      },
    });
    const card = permRequests(events)[0]!;
    expect(card.multiSelect).toBe(true);
    adapter.answerPermission(card.requestId, ['前端', '后端']);
    const reply = calls.find((c) => c.path === '/question/q2/reply');
    expect(reply?.body).toEqual({ answers: [['前端', '后端']] });
    await adapter.dispose();
  });
});

describe('OpencodeAdapter POST message 通道失败：纯静默（SSE 拥有回合结束权）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** 让 message POST 通道按网络错误（ECONNRESET）方式 reject（真正原因藏在 cause）。 */
  function stubRejectingMessageFetch() {
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      const path = String(url).replace('http://127.0.0.1:9', '');
      if (path === '/session/s1/message' && init?.method === 'POST') {
        return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: new Error('connect ECONNRESET') }));
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(true) });
    });
  }

  const ended = (events: EngineEvent[], type: string) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended' && String(e.stopReason) === type).length;

  it('POST 通道 reject：不误报「发送失败」，SSE idle 正常收尾', async () => {
    const { adapter, as, events } = makeAdapter();
    stubRejectingMessageFetch(); // 须在 makeAdapter 之后：其内部 stubGlobal 会覆盖
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    as.onSse({ type: 'session.idle', properties: {} });
    await vi.advanceTimersByTimeAsync(0);
    await run;
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(ended(events, 'end_turn')).toBe(1);
    await adapter.dispose();
  });

  it('POST 通道 reject 且 SSE 停摆：也不提前报错收尾（交 turnWatchdog/host.onExit 兜底）', async () => {
    const { adapter, as, events } = makeAdapter();
    stubRejectingMessageFetch();
    void as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    // 远超旧「SSE 静默 10s」判定窗口：仍不 emit error、不 finishTurn
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'turn.ended')).toBe(false);
    await adapter.dispose();
  });
});

describe('OpencodeAdapter 用户中止：abort 尾巴不渲染', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const textDeltas = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta');
  const errors = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error');
  const turnEnded = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');

  it('abort 实测顺序 error → idle → 迟到 part 快照：不落 Aborted 错误卡，尾巴文本不渲染', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    (adapter as unknown as { sessionID: string }).sessionID = 's1';
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    // message.updated 先到，让 m1 有 assistant role —— 迟到 part 才可能被翻译。
    as.onSse({ type: 'message.updated', properties: { info: { id: 'm1', role: 'assistant' } } });

    const cancel = adapter.cancel();
    await vi.advanceTimersByTimeAsync(0);
    await cancel;

    // 用户中止后：opencode 仍可能把已生成的 part 快照排在 error 前后补发。
    as.onSse({ type: 'session.error', properties: { error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } } });
    as.onSse({
      type: 'message.part.updated',
      properties: { part: { id: 'p1', messageID: 'm1', type: 'text', text: '中止前的尾巴' } },
    });
    as.onSse({ type: 'session.idle', properties: {} });
    await vi.advanceTimersByTimeAsync(0);
    // 实测 1.18.16：最终全量 part 快照甚至排在 session.idle 之后。
    as.onSse({
      type: 'message.part.updated',
      properties: { part: { id: 'p1', messageID: 'm1', type: 'text', text: '中止后的尾巴' } },
    });
    await vi.advanceTimersByTimeAsync(0);
    await run;

    expect(errors(events)).toHaveLength(0);
    expect(textDeltas(events)).toHaveLength(0);
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.stopReason).toBe('cancelled');
    expect(calls.some((c) => c.path === '/session/s1/abort')).toBe(true);
    await adapter.dispose();
  });
});

describe('OpencodeAdapter 后台任务挂起账本（降级收账链路）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const bgEvents = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');
  const turnEnded = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
  const toolUpserts = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');
  const assistantMsg = (id: string, extra?: Json) => ({
    type: 'message.updated',
    properties: { info: { id, role: 'assistant', ...extra } },
  });
  /** task 工具 part（后台标记在 state.metadata，1.18.9 包源实证形态）。 */
  const bgTaskPart = (over?: { callID?: string; status?: string }) => ({
    id: `p-${over?.callID ?? 'c1'}`,
    messageID: 'm1',
    type: 'tool',
    tool: 'task',
    callID: over?.callID ?? 'c1',
    state: {
      status: over?.status ?? 'completed',
      title: '调研方案',
      input: { description: '调研方案', prompt: '…', background: true, subagent_type: 'explore' },
      metadata: { background: true, jobId: `job-${over?.callID ?? 'c1'}` },
      output: '<task id="job-c1" state="running">…</task>',
    },
  });
  /** 后台结果注入的 synthetic user 文本 part（injectBackgroundResult 实证格式）。 */
  const injectPart = (id: string, text?: string) => ({
    id,
    messageID: 'm2',
    type: 'text',
    synthetic: true,
    text:
      text ??
      '<task id="job-c1" state="completed">\n<summary>Background task completed: 调研方案</summary>\n<task_result>done</task_result>\n</task>',
  });

  it('task 工具 metadata.background=true → started 广播（含标题）；同 callID 重复快照去重', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart({ status: 'running' }) } });
    const bg = bgEvents(events);
    expect(bg).toHaveLength(1);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0, title: '调研方案' });
    await adapter.dispose();
  });

  it('后台 task 工具卡 upsert → receipt 标记 + 本地化回执文案（描述取 state.title，XML 回执不再当执行结果）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    const ups = toolUpserts(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.toolName).toBe('task');
    expect(ups[0]!.content).toMatchObject({ receipt: true, text: '已在后台运行，完成后自动汇报 — 调研方案' });
    // ⚠ 2026-09-21 行为变更：以前这里是 `background` **undefined**（旧设计「派发即终态」，
    // 卡立刻 completed，不需要后台徽标）。现在派发侧保持 in_progress、等子代理真跑完才收
    // （对齐 claude），故必须带 background 徽标与状态：见下条用例。
    expect(ups[0]!.content?.background).toBe(true);
    expect(ups[0]!.status).toBe('in_progress');
    // 回执文案只交代去向，任务书取真实派发入参 input.prompt。
    expect(ups[0]!.content).toMatchObject({ taskPrompt: '…', taskPromptTruncated: false });
    // 类别徽标数据源 = input.subagent_type。
    expect(ups[0]!.content?.subagent?.agentType).toBe('explore');
    await adapter.dispose();
  });

  it('后台 task 无 state.title / input.description → 回执文案省略破折号段', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse(assistantMsg('m1'));
    const part = bgTaskPart();
    part.state.title = undefined as never;
    part.state.input = { prompt: '…', background: true } as never;
    as.onSse({ type: 'message.part.updated', properties: { part } });
    expect(toolUpserts(events)[0]!.content).toMatchObject({ receipt: true, text: '已在后台运行，完成后自动汇报' });
    await adapter.dispose();
  });

  it('★ 后台 task 全生命周期：派发保持 in_progress → 注入结果才收卡（一张卡，且翻回 receipt/background）', async () => {
    // 2026-09-21 对齐 claude：派发侧不再「回执即终态」（否则卡立刻转灰，而子代理还在服务端
    // 跑、过程流与结果随后才落到同一张卡上 = 「灰卡却看不到过程」）。收卡点 = 注入回合。
    const { adapter, as, events } = makeAdapter();
    (adapter as unknown as { sessionID: string }).sessionID = 's1';
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    const first = toolUpserts(events)[0]!;
    expect(first.status).toBe('in_progress');
    // 注入回合：synthetic user part 携 <task id=…> + <summary>Background task completed: 描述</summary>
    const inject = '<task id="job-1" state="completed">\n<summary>Background task completed: 调研方案</summary>\n</task>';
    as.onSse({
      type: 'message.part.updated',
      properties: { part: { id: 'p-inject', sessionID: 's1', messageID: 'm2', type: 'text', synthetic: true, text: inject } },
    });
    const done = toolUpserts(events).at(-1)!;
    expect(done.toolCallId).toBe(first.toolCallId); // 同一张卡
    expect(done.status).toBe('completed');
    expect(done.content?.receipt).toBe(false); // 显式翻回（徽标不滞留）
    expect(done.content?.background).toBe(false);
    await adapter.dispose();
  });

  it('★ 注入迟到一个回合：新回合起跑**不得**收卡（后台任务可跨回合存活），注入到达才收', async () => {
    // 对抗评审 M1 实测的真缺陷：曾按「turn 起跑」收卡 —— 而后台任务跨回合存活是既定用法
    //（AGENTS.md:610「后台任务运行中（可继续输入）」），协议层没有「任务还活着」的信号，
    // 任何按回合起跑猜测的收卡都会误收活卡。现收卡只挂确有证据的三处（注入 / 子会话 idle /
    // server 更替），本条钉住「起跑误收」不再发生。
    const { adapter, as, events } = makeAdapter();
    (adapter as unknown as { sessionID: string }).sessionID = 's1';
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    const first = toolUpserts(events)[0]!;
    expect(first.status).toBe('in_progress');
    // 用户继续对话（任务仍在服务端跑）→ 新回合起跑，卡必须**还在跑**
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(toolUpserts(events).filter((e) => e.toolCallId === first.toolCallId).at(-1)?.status).toBe('in_progress');
    // 任务完成、注入到达 → 收卡（jobId 精确锚）
    as.onSse({ type: 'message.part.updated', properties: { part: injectPart('p-inj') } });
    const done = toolUpserts(events).filter((e) => e.toolCallId === first.toolCallId).at(-1)!;
    expect(done.status).toBe('completed');
    // 2026-09-23 行为变更：卡面 = 注入信封的 `<task_result>` **正文**（真结果），
    // 不再是 `<summary>` 的描述（旧断言 `toContain('调研方案')` 钉的正是「结果被丢、
    // 只剩描述」这个缺口）。夹具 injectPart 携 `<task_result>done</task_result>`。
    expect(done.content?.text).toBe('done');
    expect(done.content?.background).toBe(false);
    as.onSse({ type: 'session.idle', properties: {} });
    await vi.advanceTimersByTimeAsync(0);
    await run;
    await adapter.dispose();
  });

  it('普通 task 工具（无 metadata.background）→ 原样 XML 执行结果，不打 receipt', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse(assistantMsg('m1'));
    const part = bgTaskPart();
    part.state.metadata = { jobId: 'job-c1' } as never;
    as.onSse({ type: 'message.part.updated', properties: { part } });
    const ups = toolUpserts(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.content?.receipt).toBeUndefined();
    expect(ups[0]!.content?.text).toBe('<task id="job-c1" state="running">…</task>');
    // 前台 task 同样带任务书（与后台回执卡同口径）。
    expect(ups[0]!.content?.taskPrompt).toBe('…');
    await adapter.dispose();
  });

  it('仅 input.background=true（无 metadata 标记 = 实验门拦截报错路径）→ 不计数', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse(assistantMsg('m1'));
    as.onSse({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'p1', messageID: 'm1', type: 'tool', tool: 'task', callID: 'c1',
          state: {
            status: 'error',
            error: 'Background subagents require OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS',
            input: { description: 'x', background: true },
          },
        },
      },
    });
    expect(bgEvents(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('回合内启动后台子代理 → turn.ended 带 backgroundPending=true（完成语义延迟）', async () => {
    const { adapter, as, events } = makeAdapter();
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    const ends = turnEnded(events);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    await adapter.dispose();
  });

  it('接续回合全链路：busy 开络 → synthetic 注入收账 terminated → idle 收尾 background/task 无挂起', async () => {
    const { adapter, as, events } = makeAdapter();
    // 回合 1：启动后台子代理，收尾挂起。
    const run1 = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    as.onSse({ type: 'session.idle', properties: {} });
    await run1;
    // 接续回合：busy 开络（turnId 2）→ 注入收账 → 正文流入包络 → idle 收尾。
    as.onSse({ type: 'session.status', properties: { status: { type: 'busy' } } });
    expect(events.some((e) => e.type === 'turn.started' && e.turnId === 2)).toBe(true);
    as.onSse({ type: 'message.updated', properties: { info: { id: 'm2', role: 'user' } } });
    as.onSse({ type: 'message.part.updated', properties: { part: injectPart('p2') } });
    as.onSse({ type: 'message.part.updated', properties: { part: injectPart('p2') } }); // 重复快照只收账一次
    as.onSse(assistantMsg('m3'));
    as.onSse({ type: 'message.part.updated', properties: { part: { id: 'p3', messageID: 'm3', type: 'text', text: '结果已收到' } } });
    as.onSse({ type: 'session.idle', properties: {} });
    const bg = bgEvents(events);
    expect(bg.map((e) => e.change)).toEqual(['started', 'terminated']);
    expect(bg[1]).toMatchObject({ alive: 0, pending: 0, title: '调研方案' });
    const ends = turnEnded(events);
    expect(ends).toHaveLength(2);
    expect(ends[1]).toMatchObject({ stopReason: 'background', backgroundKind: 'task', backgroundPending: false, turnId: 2 });
    // 接续回合正文挂在包络回合号下；user 注入回声不外显。
    expect(events.some((e) => e.type === 'text.delta' && e.turnId === 2 && e.text === '结果已收到')).toBe(true);
    expect(events.filter((e) => e.type === 'text.delta')).toHaveLength(1);
    await adapter.dispose();
  });

  it('注入丢失（会话忙时被 server 丢弃）→ 下一回合起跑兜底收账：timeout 广播排在 turn.started 之后', async () => {
    const { adapter, as, events } = makeAdapter();
    const run1 = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    as.onSse({ type: 'session.idle', properties: {} });
    await run1;
    // 回合 2：无注入到达，起跑即兜底归零。
    const run2 = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'go' }] });
    await vi.advanceTimersByTimeAsync(0);
    const bg = bgEvents(events);
    expect(bg.map((e) => e.change)).toEqual(['started', 'timeout']);
    expect(bg[1]).toMatchObject({ alive: 0, pending: 0 });
    const startedIdx = events.findIndex((e) => e.type === 'turn.started' && e.turnId === 2);
    const timeoutIdx = events.findIndex((e) => e.type === 'background.status' && e.change === 'timeout');
    expect(timeoutIdx).toBeGreaterThan(startedIdx);
    as.onSse({ type: 'session.idle', properties: {} });
    await run2;
    expect(turnEnded(events)[1]).toMatchObject({ stopReason: 'end_turn', backgroundPending: false });
    await adapter.dispose();
  });

  it('压缩自发回合：busy 开络 + compaction 消息 → status idle 收尾 background/compact（收尾双通道）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse({ type: 'session.status', properties: { status: { type: 'busy' } } });
    as.onSse(assistantMsg('m1', { mode: 'compaction' }));
    // 压缩不走 prompt 循环，可能只发 status idle 不发 session.idle。
    as.onSse({ type: 'session.status', properties: { status: { type: 'idle' } } });
    const ends = turnEnded(events);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact', backgroundPending: false });
    // 收尾后状态条回 idle
    expect(events.filter((e) => e.type === 'session.status' && e.status === 'idle').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('账本已零时注入到达（如曾被兜底清零）→ 不再广播，但回合仍标 background/task', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse({ type: 'session.status', properties: { status: { type: 'busy' } } });
    as.onSse({ type: 'message.updated', properties: { info: { id: 'm2', role: 'user' } } });
    as.onSse({ type: 'message.part.updated', properties: { part: injectPart('p2') } });
    as.onSse({ type: 'session.idle', properties: {} });
    expect(bgEvents(events)).toHaveLength(0);
    expect(turnEnded(events)[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'task', backgroundPending: false });
    await adapter.dispose();
  });

  /** start() 可驱动桩：建会话 + 命令清单走 fetch stub，host/hub 全内存。 */
  function makeStartable(exitRef: { fn?: () => void }) {
    const events: EngineEvent[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      const path = String(url).replace('http://127.0.0.1:9', '');
      const json = path === '/session' ? { id: 's1' } : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(json) });
    });
    const host = {
      url: 'http://127.0.0.1:9',
      headers: () => ({}),
      gen: 0,
      ensure: () => Promise.resolve('http://127.0.0.1:9'),
      getCatalog: () => Promise.resolve({ models: [], defaults: {} }),
      onExit: (fn: () => void) => {
        exitRef.fn = fn;
        return () => undefined;
      },
      stop: () => undefined,
    } as never;
    const hub = { subscribe: () => () => undefined } as never;
    const adapter = new OpencodeAdapter({ cwd: '.' }, host, hub, (e) => events.push(e));
    return { adapter, as: adapter as unknown as AdapterInternals, events };
  }

  it('（重）启动归零：start() 广播 background.status reset 自愈渲染层', async () => {
    const { adapter, events } = makeStartable({});
    const p = adapter.start();
    await vi.advanceTimersByTimeAsync(0);
    await p;
    expect(bgEvents(events)[0]).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    await adapter.dispose();
  });

  it('server 进程退出且账本有存活任务 → 归零并广播 reset', async () => {
    const exitRef: { fn?: () => void } = {};
    const { adapter, as, events } = makeStartable(exitRef);
    const p = adapter.start();
    await vi.advanceTimersByTimeAsync(0);
    await p;
    as.onSse(assistantMsg('m1')); // 无 prompt 在途 → 自发回合包络
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    as.onSse({ type: 'session.idle', properties: {} }); // 包络收尾，backgroundPending=true
    expect(turnEnded(events)[0]).toMatchObject({ backgroundPending: true });
    exitRef.fn!();
    const bg = bgEvents(events);
    expect(bg.map((e) => e.change)).toEqual(['reset', 'started', 'reset']);
    expect(bg[2]).toMatchObject({ alive: 0, pending: 0 });
    // ★ 开着的后台 task 卡同样随进程全灭：此刻收 `canceled` 是**有证据的**
    //（job 是 server 进程内 fiber）—— 不谎报 completed，也不留下永远转圈的卡。
    const card = toolUpserts(events).at(-1)!;
    expect(card.toolCallId).toBe('c1');
    expect(card.status).toBe('canceled');
    expect(card.content?.text).toContain('进程停止');
    expect(card.content?.background).toBe(false);
    await adapter.dispose();
  });

  it('★ 已完成的卡不得被 host exit 翻成 canceled（settled 条目滞留到这一刻；对抗评审主1）', async () => {
    const exitRef: { fn?: () => void } = {};
    const { adapter, as, events } = makeStartable(exitRef);
    const p = adapter.start();
    await vi.advanceTimersByTimeAsync(0);
    await p;
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    // 注入到达 → 卡收 completed（settled=true，条目保留以便补摘要）
    as.onSse({ type: 'message.part.updated', properties: { part: injectPart('p-inj') } });
    const done = toolUpserts(events).at(-1)!;
    expect(done.status).toBe('completed');
    // server 进程更替：**不得**再对这张已完成的卡发终态帧（谎报"被中断"）
    exitRef.fn!();
    const after = toolUpserts(events).filter((e) => e.toolCallId === done.toolCallId);
    expect(after.at(-1)!.status).toBe('completed');
    await adapter.dispose();
  });

  it('★ 已收终态的卡再来重复 part 快照：**整帧不发**，终态文案与徽标不得被盖回派发态（对抗评审次1 + 三轮主-1）', async () => {
    const { adapter, as, events } = makeAdapter();
    (adapter as unknown as { sessionID: string }).sessionID = 's1';
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    as.onSse({ type: 'message.part.updated', properties: { part: injectPart('p-inj') } });
    expect(toolUpserts(events).at(-1)?.status).toBe('completed');
    // 同一 part 的快照重复到达（引擎会反复推 part 快照 —— 见 openedChildCards 注释）
    const before = toolUpserts(events).length;
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart() } });
    // ① 整帧不发。只保护 status 是不够的：content 是**浅合并**，本帧的派发态
    //    （receipt/background/「已在后台运行」）会把终态显式翻回的 false 与摘要文本盖掉，
    //    而渲染层两个徽标与「回执/结果摘要」标签都**不看 status**（三轮评审主-1 实测链路）。
    expect(toolUpserts(events).length).toBe(before);
    const last = toolUpserts(events).at(-1)!;
    expect(last.status).toBe('completed');
    expect(last.content?.receipt).toBe(false);
    expect(last.content?.background).toBe(false);
    // 终态文案 = 注入信封的 `<task_result>` 正文（真结果），见上条用例的行为变更说明。
    expect(last.content?.text).toBe('done');
    expect(toolUpserts(events).filter((e) => e.toolCallId === 'c1' && e.status === 'in_progress').length).toBe(1); // 只有最初那一帧
    await adapter.dispose();
  });

  it('★ 台账上限 32：超限**优先逐出已收终态的条目**，在跑的活卡一个不丢', async () => {
    // 取舍理由见 bgTaskCards 注释：活卡丢了就再没有收敛点（host exit 只扫台账）→ 永远转圈。
    const { adapter, as } = makeAdapter();
    const ledger = (as as unknown as { bgTaskCards: Map<string, unknown> }).bgTaskCards;
    // ⚠ 已收终态的那张**故意放最后**（非最旧）：否则「丢最旧」也能碰巧丢对，用例失去判别力。
    for (let i = 0; i < 31; i++) ledger.set(`c-live-${i}`, { desc: 'd', jobId: `job-${i}`, turnId: 1, settled: false });
    ledger.set('c-done', { desc: 'd', jobId: 'job-done', turnId: 1, settled: true, settledStatus: 'completed' });
    expect(ledger.size).toBe(32);
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart({ callID: 'c-new' }) } });
    expect(ledger.has('c-done')).toBe(false); // 已收终态的那张先走
    expect(ledger.has('c-live-0')).toBe(true); // 活卡留下（哪怕它最旧）
    expect(ledger.size).toBe(32);
    await adapter.dispose();
  });

  it('★ 台账上限 32：全是活卡时才丢最旧的（丢活卡 = 再没有收敛点，故必须留告警）', async () => {
    const { adapter, as } = makeAdapter();
    const ledger = (as as unknown as { bgTaskCards: Map<string, unknown> }).bgTaskCards;
    for (let i = 0; i < 32; i++) ledger.set(`c-live-${i}`, { desc: 'd', jobId: `job-${i}`, turnId: 1, settled: false });
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bgTaskPart({ callID: 'c-new' }) } });
    expect(ledger.has('c-live-0')).toBe(false); // 最旧的活卡被丢
    expect(ledger.has('c-new')).toBe(true);
    expect(ledger.size).toBe(32);
    await adapter.dispose();
  });

});


describe('OpencodeAdapter 回合 token 逐步累计（1.18.x 消息级快照每步覆盖）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const stepMsg = (tokens: Json, cost: number): OpencodeSseEvent => ({
    type: 'message.updated',
    properties: { info: { id: 'm1', role: 'assistant', tokens, cost } },
  });
  const stepFinish = (id: string, tokens: Json): OpencodeSseEvent => ({
    type: 'message.part.updated',
    properties: { part: { id, messageID: 'm1', type: 'step-finish', tokens } },
  });

  it('工具循环两步回合：统计 = 两步之和，contextUsed = 最后一步全量', async () => {
    const { adapter, as, events } = makeAdapter();
    (adapter as unknown as { sessionID: string }).sessionID = 's1';
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    // 第 1 步（含一次工具调用后接第 2 步）：消息快照 + step-finish。
    const t1 = { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 0 } };
    as.onSse(stepMsg(t1, 0.01));
    as.onSse(stepFinish('f1', t1));
    // 第 2 步：消息级 tokens 被覆盖成第 2 步的值（1.18.x 语义），快照口径只剩本步。
    const t2 = { input: 150, output: 30, reasoning: 10, cache: { read: 40, write: 5 } };
    as.onSse(stepMsg(t2, 0.03));
    as.onSse(stepFinish('f2', t2));
    as.onSse({ type: 'session.idle', properties: {} });
    await vi.advanceTimersByTimeAsync(0);
    await run;

    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]!.usage).toMatchObject({
      inputTokens: 315, // (100+20+0) + (150+40+5)
      outputTokens: 55, // (10+5) + (30+10)
      totalTokens: 370,
      cachedInputTokens: 60,
      apiCalls: 2,
      contextUsed: 235, // 最后一步全量 150+30+10+40+5（非两步总和）
    });
    await adapter.dispose();
  });

  it('无 step-finish 的异常回合：退回消息级快照兜底', async () => {
    const { adapter, as, events } = makeAdapter();
    (adapter as unknown as { sessionID: string }).sessionID = 's1';
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    as.onSse(stepMsg({ input: 80, output: 12, reasoning: 3, cache: { read: 10, write: 0 } }, 0.01));
    as.onSse({ type: 'session.idle', properties: {} });
    await vi.advanceTimersByTimeAsync(0);
    await run;

    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]!.usage).toMatchObject({
      inputTokens: 90,
      outputTokens: 15,
      cachedInputTokens: 10,
      contextUsed: 105,
    });
    expect(ended[0]!.usage?.apiCalls).toBeUndefined();
    await adapter.dispose();
  });
});
describe('OpencodeAdapter 待办回填与 todo.updated（plan.update 口径）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('resume 回填：plan.update 带 sessionLevel（会话级，不落内联卡）', async () => {
    const { adapter, events } = makeAdapter();
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve([
            { content: '任务A', status: 'completed', priority: 'high' },
            { content: '任务B', status: 'in_progress' },
            { content: '任务C', status: 'cancelled' },
          ]),
      }),
    );
    const as = adapter as unknown as { sessionID: string; backfillTodos(): Promise<void> };
    as.sessionID = 's1';
    await as.backfillTodos();
    const plan = events.find((e): e is Extract<EngineEvent, { type: 'plan.update' }> => e.type === 'plan.update');
    expect(plan).toMatchObject({
      turnId: 0,
      sessionLevel: true,
      // cancelled 过滤 + status 映射 + priority 透传。
      entries: [
        { content: '任务A', status: 'completed', priority: 'high' },
        { content: '任务B', status: 'in_progress' },
      ],
    });
    await adapter.dispose();
  });

  it('回合内 todo.updated：plan.update 不带 sessionLevel（正常内联卡通道）', () => {
    const { adapter, as, events } = makeAdapter();
    as.onSse({
      type: 'todo.updated',
      properties: { sessionID: 's1', todos: [{ content: '任务A', status: 'completed', priority: 'high' }] },
    });
    const plan = events.find((e): e is Extract<EngineEvent, { type: 'plan.update' }> => e.type === 'plan.update');
    expect(plan).toMatchObject({ turnId: 0, entries: [{ content: '任务A', status: 'completed' }] });
    expect(plan).not.toHaveProperty('sessionLevel');
    void adapter.dispose();
  });
});

describe('OpencodeAdapter 子代理过程流（子会话转录）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const toolUpserts = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');
  /** 带转录增量的 tool.upsert（父 task 卡的过程流通道）。 */
  const transcriptUpserts = (events: EngineEvent[], callId: string) =>
    toolUpserts(events).filter((e) => e.toolCallId === callId && !!e.content?.progress?.transcript?.length);

  /**
   * 建适配器并把父会话推进到「task 工具已派生子会话 child-1」的状态：hub stub 按
   * sessionID 捕获订阅回调（真实 hub 就是按 properties.sessionID 分发 —— 子会话的
   * 事件只到子会话 listener，父会话 listener 永远收不到）。
   */
  async function setupChild(opts?: { background?: boolean; status?: string }): Promise<{
    adapter: OpencodeAdapter;
    as: AdapterInternals;
    events: EngineEvent[];
    listeners: Map<string, (evt: OpencodeSseEvent) => void>;
    /** 子会话退订函数调用次数（断言「恰好释放一次」）。 */
    unsubCount: Map<string, number>;
    run: Promise<void>;
  }> {
    const events: EngineEvent[] = [];
    const listeners = new Map<string, (evt: OpencodeSseEvent) => void>();
    const unsubCount = new Map<string, number>();
    const hub = {
      subscribe: (_dir: string, sessionID: string, fn: (evt: OpencodeSseEvent) => void) => {
        listeners.set(sessionID, fn);
        return () => {
          unsubCount.set(sessionID, (unsubCount.get(sessionID) ?? 0) + 1);
          listeners.delete(sessionID);
        };
      },
    } as never;
    vi.stubGlobal('fetch', () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(true) }));
    const adapter = new OpencodeAdapter({ cwd: '.' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = 's1';
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    as.onSse({ type: 'message.updated', properties: { info: { id: 'm1', role: 'assistant', sessionID: 's1' } } });
    as.onSse({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'p1',
          messageID: 'm1',
          sessionID: 's1',
          type: 'tool',
          tool: 'task',
          callID: 'c1',
          state: {
            status: opts?.status ?? 'running',
            input: { description: '调研方案' },
            metadata: opts?.background ? { background: true, sessionId: 'child-1' } : { sessionId: 'child-1' },
          },
        },
      },
    });
    return { adapter, as, events, listeners, unsubCount, run };
  }

  /** 以真实 hub 的分发路径（子会话 listener）投递一条子会话事件。 */
  const childSse = (listeners: Map<string, (evt: OpencodeSseEvent) => void>, evt: OpencodeSseEvent): void => {
    const fn = listeners.get('child-1');
    if (!fn) throw new Error('child-1 listener missing');
    fn(evt);
  };

  it('子会话 message.updated 登记角色 → text part 还原成转录条目下发到父卡（P1 回归）', async () => {
    const { adapter, as, events, listeners, run } = await setupChild();
    childSse(listeners, {
      type: 'message.updated',
      properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } },
    });
    childSse(listeners, {
      type: 'message.part.updated',
      properties: {
        sessionID: 'child-1',
        part: { id: 'cp1', messageID: 'cm1', sessionID: 'child-1', type: 'text', text: 'hello' },
      },
    });
    const ups = transcriptUpserts(events, 'c1');
    expect(ups).toHaveLength(1);
    expect(ups[0]!.content!.progress!.transcript![0]).toMatchObject({ kind: 'text', text: 'hello' });
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('子代理文本以闭栏 ``` 收尾 → 子会话收摊时 splitter 的 hold 尾巴必须吐出', async () => {
    // 回归：`releaseChild` 原先只冲刷 coalescer、不冲子会话自持的 ThinkSplitter，
    // 行尾反引号 run 被 hold 后整段丢字（转录缺闭栏 → 渲染层误判未闭合围栏）。
    const { adapter, as, events, listeners, run } = await setupChild();
    childSse(listeners, {
      type: 'message.updated',
      properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } },
    });
    const code = '结论：\n```ts\nconst a = 1;\n```';
    childSse(listeners, {
      type: 'message.part.updated',
      properties: {
        sessionID: 'child-1',
        part: { id: 'cp1', messageID: 'cm1', sessionID: 'child-1', type: 'text', text: code },
      },
    });
    childSse(listeners, { type: 'session.idle', properties: { sessionID: 'child-1' } });
    const ups = transcriptUpserts(events, 'c1');
    expect(ups[ups.length - 1]!.content!.progress!.transcript![0]!.text).toBe(code);
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('慢订阅：子会话首个工具快照即终态时，同一调用内回填输出', async () => {
    const { adapter, as, events, listeners, run } = await setupChild();
    childSse(listeners, {
      type: 'message.updated',
      properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } },
    });
    childSse(listeners, {
      type: 'message.part.updated',
      properties: {
        sessionID: 'child-1',
        part: {
          id: 'cp1',
          messageID: 'cm1',
          sessionID: 'child-1',
          type: 'tool',
          tool: 'bash',
          callID: 'ct1',
          state: { status: 'completed', input: { command: 'ls' }, output: 'OUT' },
        },
      },
    });
    const ups = transcriptUpserts(events, 'c1');
    expect(ups.length).toBeGreaterThan(0);
    expect(ups[ups.length - 1]!.content!.progress!.transcript![0]).toMatchObject({
      kind: 'tool_call',
      toolCallId: 'ct1',
      output: 'OUT',
      ok: true,
    });
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('后台派发回执（metadata.background）：父卡收尾不退订子会话，过程流继续可达', async () => {
    const { adapter, as, events, listeners, run } = await setupChild({ background: true, status: 'completed' });
    expect(listeners.has('child-1')).toBe(true);
    childSse(listeners, {
      type: 'message.updated',
      properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } },
    });
    childSse(listeners, {
      type: 'message.part.updated',
      properties: {
        sessionID: 'child-1',
        part: { id: 'cp1', messageID: 'cm1', sessionID: 'child-1', type: 'text', text: 'bg' },
      },
    });
    expect(transcriptUpserts(events, 'c1')).toHaveLength(1);
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('正文续写走尾沿节流：窗口内多次 delta 合并，冲出的仍是当前累积全文', async () => {
    const { adapter, as, events, listeners, run } = await setupChild();
    childSse(listeners, {
      type: 'message.updated',
      properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } },
    });
    const textPart = (text: string) => ({
      type: 'message.part.updated' as const,
      properties: {
        sessionID: 'child-1',
        part: { id: 'cp1', messageID: 'cm1', sessionID: 'child-1', type: 'text', text },
      },
    });
    // 首帧 = 新条目（结构事件）：立即出卡。
    childSse(listeners, textPart('hello'));
    expect(transcriptUpserts(events, 'c1')).toHaveLength(1);
    // 续写在节流窗口内：只标记脏，不逐条下发。
    childSse(listeners, textPart('hello world'));
    expect(transcriptUpserts(events, 'c1')).toHaveLength(1);
    // 窗口到点冲刷：带的是**当前**累积全文（不是 schedule 时刻的快照）。
    await vi.advanceTimersByTimeAsync(300);
    const ups = transcriptUpserts(events, 'c1');
    expect(ups).toHaveLength(2);
    expect(ups[1]!.content!.progress!.transcript![0]).toMatchObject({ kind: 'text', text: 'hello world' });
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('子会话 session.idle：退订恰好一次且可重入，释放后不再下发任何事件', async () => {
    const { adapter, as, events, listeners, unsubCount, run } = await setupChild();
    const fn = listeners.get('child-1')!;
    // busy 不是终态：不释放。
    fn({ type: 'session.status', properties: { sessionID: 'child-1', status: { type: 'busy' } } });
    expect(unsubCount.get('child-1') ?? 0).toBe(0);
    expect(listeners.has('child-1')).toBe(true);
    // 先建立转录基线（角色 + 一段正文）。
    fn({ type: 'message.updated', properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } } });
    fn({
      type: 'message.part.updated',
      properties: { sessionID: 'child-1', part: { id: 'cp1', messageID: 'cm1', sessionID: 'child-1', type: 'text', text: 'hello' } },
    });
    const before = transcriptUpserts(events, 'c1').length;
    expect(before).toBeGreaterThan(0);
    // 子会话终态：释放订阅。
    fn({ type: 'session.idle', properties: { sessionID: 'child-1' } });
    expect(unsubCount.get('child-1')).toBe(1);
    expect(listeners.has('child-1')).toBe(false);
    // 幂等：释放后同一 listener 再收一条 idle（hub 已派发在手 / 重复投递）不重复退订、不抛。
    expect(() => fn({ type: 'session.idle', properties: { sessionID: 'child-1' } })).not.toThrow();
    expect(unsubCount.get('child-1')).toBe(1);
    // 释放后绝不 emit：迟到的 part 快照不产生新转录条目。
    fn({
      type: 'message.part.updated',
      properties: { sessionID: 'child-1', part: { id: 'cp2', messageID: 'cm1', sessionID: 'child-1', type: 'text', text: 'late' } },
    });
    expect(transcriptUpserts(events, 'c1')).toHaveLength(before);
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('子会话终态先冲刷挂起的尾段正文再释放：session.idle 与 session.status(idle) 同口径', async () => {
    const textPart = (text: string) => ({
      type: 'message.part.updated' as const,
      properties: { sessionID: 'child-1', part: { id: 'cp1', messageID: 'cm1', sessionID: 'child-1', type: 'text', text } },
    });
    // 形态一：session.idle
    const a = await setupChild();
    const fnA = a.listeners.get('child-1')!;
    fnA({ type: 'message.updated', properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } } });
    fnA(textPart('hello')); // 首帧 = 新条目：立即出卡
    fnA(textPart('hello world')); // 续写：进节流窗口，尚未下发
    expect(transcriptUpserts(a.events, 'c1')).toHaveLength(1);
    fnA({ type: 'session.idle', properties: { sessionID: 'child-1' } });
    const upsA = transcriptUpserts(a.events, 'c1');
    expect(upsA).toHaveLength(2);
    expect(upsA[1]!.content!.progress!.transcript![0]).toMatchObject({ kind: 'text', text: 'hello world' });
    expect(a.unsubCount.get('child-1')).toBe(1);
    a.as.onSse({ type: 'session.idle', properties: {} });
    await a.run;
    await a.adapter.dispose();
    // 形态二：session.status{status.type=idle} 走同一出口。
    const b = await setupChild();
    const fnB = b.listeners.get('child-1')!;
    fnB({ type: 'message.updated', properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } } });
    fnB(textPart('a'));
    fnB(textPart('ab'));
    expect(transcriptUpserts(b.events, 'c1')).toHaveLength(1);
    fnB({ type: 'session.status', properties: { sessionID: 'child-1', status: { type: 'idle' } } });
    const upsB = transcriptUpserts(b.events, 'c1');
    expect(upsB).toHaveLength(2);
    expect(upsB[1]!.content!.progress!.transcript![0]).toMatchObject({ kind: 'text', text: 'ab' });
    expect(b.unsubCount.get('child-1')).toBe(1);
    b.as.onSse({ type: 'session.idle', properties: {} });
    await b.run;
    await b.adapter.dispose();
  });

  it('★ 两个同描述、双缺 jobId 的后台任务：idle 收卡按 callId 精确锚，不因歧义拒收（对抗评审次3）', async () => {
    const { adapter, as, events, listeners, run } = await setupChild({ background: true });
    // 台账里塞第二条**同描述**条目（模拟两个同描述任务、且都没有 jobId）
    (as as unknown as { bgTaskCards: Map<string, unknown> }).bgTaskCards.set('c-other', {
      desc: '调研方案',
      jobId: undefined,
      turnId: 1,
      settled: false,
    });
    const fn = listeners.get('child-1')!;
    fn({ type: 'session.idle', properties: { sessionID: 'child-1' } });
    const card = toolUpserts(events).filter((e) => e.toolCallId === 'c1' && e.status !== undefined).at(-1)!;
    // 身份已确知（releaseChild 手里就是 callId）→ 必须收到，不能被 hits=2 拒掉
    expect(card.status).toBe('completed');
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('★ 后台 task 卡：子会话 idle（引擎自证子代理已停）即收卡；迟到注入只补摘要、不改终态', async () => {
    // 收卡点之二（对抗评审 M1 定下的三处证据挂点之一）：`session.idle` = 「该会话无在途回合」
    // 的引擎自证语义 —— 此刻收 completed 是有证据的，不需要靠回合起跑猜。
    const { adapter, as, events, listeners, run } = await setupChild({ background: true });
    const fn = listeners.get('child-1')!;
    fn({ type: 'message.updated', properties: { sessionID: 'child-1', info: { id: 'cm1', role: 'assistant' } } });
    fn({ type: 'message.part.updated', properties: { sessionID: 'child-1', part: { id: 'cp1', messageID: 'cm1', sessionID: 'child-1', type: 'text', text: '干活中' } } });
    const ups = () => toolUpserts(events).filter((e) => e.toolCallId === 'c1');
    // 过程流帧只带 content.progress（无 status），故终态断言只看**带 status 的帧**。
    const lastWithStatus = () => ups().filter((e) => e.status !== undefined).at(-1);
    expect(lastWithStatus()?.status).toBe('in_progress');
    fn({ type: 'session.idle', properties: { sessionID: 'child-1' } });
    const closed = lastWithStatus()!;
    expect(closed.status).toBe('completed');
    expect(closed.content?.background).toBe(false);
    // 迟到的注入回合：只把摘要补上去，**不得**再改终态（settled 分支）
    as.onSse({
      type: 'message.part.updated',
      properties: { part: { id: 'p-inj', sessionID: 's1', messageID: 'm2', type: 'text', synthetic: true, text: '<task id="job-c1" state="completed">\n<summary>Background task completed: 调研方案</summary>\n</task>' } },
    });
    const after = ups().at(-1)!;
    expect(after.status).toBeUndefined(); // 未再写 status（已完成就是已完成）
    expect(after.content?.text).toContain('调研方案');
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('★ 子会话 idle 收卡后，重复 part 快照同样整帧不发（终态文案/徽标不被盖回派发态）', async () => {
    const { adapter, as, events, listeners, run } = await setupChild({ background: true });
    const fn = listeners.get('child-1')!;
    fn({ type: 'session.idle', properties: { sessionID: 'child-1' } });
    const ups = () => toolUpserts(events).filter((e) => e.toolCallId === 'c1');
    expect(ups().filter((e) => e.status !== undefined).at(-1)?.status).toBe('completed');
    const before = ups().length;
    // 同一派发 part 的重复快照（引擎常态）——注入收卡与 idle 收卡两条次序都要挡住
    as.onSse({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'p1', messageID: 'm1', sessionID: 's1', type: 'tool', tool: 'task', callID: 'c1',
          state: {
            status: 'completed',
            title: '调研方案',
            input: { description: '调研方案', background: true },
            metadata: { background: true, jobId: 'job-c1' },
            output: '<task id="job-c1" state="running">…</task>',
          },
        },
      },
    });
    expect(ups().length).toBe(before); // 整帧不发
    const last = ups().filter((e) => e.status !== undefined).at(-1)!;
    expect(last.status).toBe('completed');
    expect(last.content?.receipt).toBe(false); // 未被派发态盖回
    expect(last.content?.background).toBe(false);
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('★ idle 先收 completed，迟到注入报 failed → 单向降级为 failed（不得谎报成功；对抗评审次-2）', async () => {
    const { adapter, as, events, listeners, run } = await setupChild({ background: true });
    const fn = listeners.get('child-1')!;
    fn({ type: 'session.idle', properties: { sessionID: 'child-1' } });
    const lastWithStatus = () => toolUpserts(events).filter((e) => e.toolCallId === 'c1' && e.status !== undefined).at(-1);
    expect(lastWithStatus()?.status).toBe('completed'); // idle 只证明「停了」，不证明「成了」
    const inject = (id: string, text: string) =>
      as.onSse({ type: 'message.part.updated', properties: { part: { id, sessionID: 's1', messageID: 'm2', type: 'text', synthetic: true, text } } });
    // 注入带的是真终态文本 → 允许把乐观的 completed 降级
    inject('p-inj', '<task id="job-c1" state="error">\n<summary>Background task failed: 调研方案</summary>\n</task>');
    expect(lastWithStatus()?.status).toBe('failed');
    // 反向**不允许**：后来的 completed 注入不得把它洗回成功（单向闸）
    const framesWithStatus = () => toolUpserts(events).filter((e) => e.toolCallId === 'c1' && e.status !== undefined);
    const before = framesWithStatus().length;
    inject('p-inj2', '<task id="job-c1" state="completed">\n<summary>Background task completed: 调研方案</summary>\n</task>');
    expect(framesWithStatus().length).toBe(before); // 未再写 status
    expect(framesWithStatus().at(-1)?.status).toBe('failed'); // 仍是 failed
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  /**
   * ★ 后台（异步）子代理的**结果全文**要落到卡上（2026-09-23 真机探针缺口）。
   *
   * 事故：后台 task 派发侧刻意保持 in_progress、只挂派发回执；注入回合到达时旧实现
   * 只从注入文本里抽 `<summary>`（描述），卡面最终停在「子代理已结束（结果随后自动
   * 汇报）」——**真结果正文被整段丢掉**，切引擎交接时用户看得到「完成了」却拿不到结果。
   *
   * 真机证据（1.18.31，.dev/_oc-bg-result-probe.mjs 三判据实测）：
   *   P1 派发 part 的 state.metadata.background===true；
   *   P2 父会话收到 synthetic user 文本 part，含 `<task_result>` 信封；
   *   P3 信封正文与子会话最后一条 assistant text **逐字相等**。
   * 故结果全文在父侧**可得**，字段就是这条 part 的 text —— 这里钉死「落卡的是正文」。
   */
  it('★ 后台注入携 <task_result> → 卡面 text 是真结果正文（不是派发回执、不是摘要描述）', async () => {
    const { adapter, as, events, listeners, run } = await setupChild({ background: true });
    const ups = () => toolUpserts(events).filter((e) => e.toolCallId === 'c1');
    // 状态只看**带 status 的帧**（已 settled 的补文本帧刻意不带 status，见 settled 分支）
    const lastWithStatus = () => ups().filter((e) => e.status !== undefined).at(-1);
    // 派发侧：卡上是**派发回执**（receipt=true），不得被当成结果。
    const dispatched = lastWithStatus()!;
    expect(dispatched.content?.receipt).toBe(true);
    expect(dispatched.content?.text).toBe('已在后台运行，完成后自动汇报 — 调研方案');
    // 子会话 idle 先收一轮（只证明「停了」）—— 占位文案
    const fn = listeners.get('child-1')!;
    fn({ type: 'session.idle', properties: { sessionID: 'child-1' } });
    expect(lastWithStatus()!.status).toBe('completed');
    expect(lastWithStatus()!.content?.text).toBe('子代理已结束（结果随后自动汇报）');
    // 注入回合：真结果到达（探针实测格式原文）
    const body = '## 调研结论\n\n推荐方案 A：因为 X、Y、Z。\n（正文结束）';
    as.onSse({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'p-inj-result',
          sessionID: 's1',
          messageID: 'm2',
          type: 'text',
          synthetic: true,
          text: `<task id="job-c1" state="completed">\n<summary>Background task completed: 调研方案</summary>\n<task_result>\n${body}\n</task_result>\n</task>`,
        },
      },
    });
    const settled = ups().at(-1)!;
    // settled 分支只补文本、不再写 status（idle 已收过 completed）
    expect(settled.status).toBeUndefined();
    expect(lastWithStatus()!.status).toBe('completed');
    // 真结果正文**逐字**落卡（含换行；信封两侧空白按引擎读法 trim）
    expect(settled.content?.text).toBe(body);
    // 正名：回执/后台徽标必须翻回，否则 UI 仍按「派发回执」渲染
    expect(settled.content?.receipt).toBe(false);
    expect(settled.content?.background).toBe(false);
    // 反面：不得拿回执文案或摘要描述冒充结果
    expect(settled.content?.text).not.toBe('已在后台运行，完成后自动汇报 — 调研方案');
    expect(settled.content?.text).not.toBe('调研方案');
    expect(settled.content?.text).not.toContain('<task_result>'); // 信封不入卡面
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('★ 注入只带 summary（无 <task_result> 的降级形态）→ 回退摘要描述，卡面不留空', async () => {
    const { adapter, as, events, run } = await setupChild({ background: true });
    as.onSse({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'p-inj-nobody',
          sessionID: 's1',
          messageID: 'm2',
          type: 'text',
          synthetic: true,
          text: '<task id="job-c1" state="completed">\n<summary>Background task completed: 调研方案</summary>\n</task>',
        },
      },
    });
    const settled = toolUpserts(events).filter((e) => e.toolCallId === 'c1').at(-1)!;
    expect(settled.status).toBe('completed');
    expect(settled.content?.text).toBe('调研方案');
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('★ 结果正文超旧上限（32KB） → 仍全文落卡（数据层不截断，用户 2026-09-23 明确要求）', async () => {
    const { adapter, as, events, run } = await setupChild({ background: true });
    const body = 'x'.repeat(LEGACY_RESULT_MAX + 1234);
    as.onSse({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'p-inj-big',
          sessionID: 's1',
          messageID: 'm2',
          type: 'text',
          synthetic: true,
          text: `<task id="job-c1" state="completed">\n<summary>Background task completed: 调研方案</summary>\n<task_result>\n${body}\n</task_result>\n</task>`,
        },
      },
    });
    const settled = toolUpserts(events).filter((e) => e.toolCallId === 'c1').at(-1)!;
    // 子代理结果是下游 AI 的行动依据：**不计大小全文入 IR**（截断即无据可依）。
    // 反向断言守住「旧 32KB 刀口与截断标记都不得复活」——显示层折叠不在此列。
    expect(settled.content?.text).toBe(body);
    expect(settled.content?.text).not.toContain('原文');
    expect(settled.content?.text).not.toContain(legacyResultTruncationMark(body.length));
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  it('★ failed 注入的 <task_error> 正文同样落卡（失败原因不是摘要描述）', async () => {
    const { adapter, as, events, run } = await setupChild({ background: true });
    as.onSse({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'p-inj-err',
          sessionID: 's1',
          messageID: 'm2',
          type: 'text',
          synthetic: true,
          text: '<task id="job-c1" state="error">\n<summary>Background task failed: 调研方案</summary>\n<task_error>\nSubagent failed: upstream 529\n</task_error>\n</task>',
        },
      },
    });
    const settled = toolUpserts(events).filter((e) => e.toolCallId === 'c1').at(-1)!;
    expect(settled.status).toBe('failed');
    expect(settled.content?.text).toBe('Subagent failed: upstream 529');
    expect(settled.content?.receipt).toBe(false);
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    await adapter.dispose();
  });

  /**
   * ★ 子代理用量并入父回合（2026-09-21 真机实测带出的账目缺口）。
   *
   * 事故：opencode 的子代理跑在**独立子会话**里，旧实现的 `onChildPart` 只处理
   * text/reasoning/tool，子会话的 `step-finish`（唯一带 tokens 的 part）落进
   * `default: return`；代码注释写「子代理有自己的回合与 token 账」，而那本账
   * 全仓不存在 —— 子代理烧掉的 token 在会话累计与全局统计里整笔消失。
   *
   * 真机证据（scripts/probe-opencode-subagent-usage.mjs，1.18.x + deepseek-flash）：
   * 一次 task 子代理 3 次调用 = in 1699 / out 94 / reasoning 15 / cacheRead 19072
   * （共 20880 token），且子会话 assistant info 自报 `providerID/modelID`。
   */
  const childMsg = (info: Json) => ({ type: 'message.updated' as const, properties: { sessionID: 'child-1', info } });
  const childStep = (id: string, tokens: Json) => ({
    type: 'message.part.updated' as const,
    properties: { sessionID: 'child-1', part: { id, messageID: 'cm1', sessionID: 'child-1', type: 'step-finish', tokens } },
  });
  const endedUsage = (events: EngineEvent[]) => {
    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    return ended[0]?.usage;
  };

  it('★ 子会话 step-finish 并入父回合账，并按子代理自报模型分账', async () => {
    const { adapter, as, events, listeners, run } = await setupChild();
    const fn = listeners.get('child-1')!;
    fn(childMsg({ id: 'cm1', role: 'assistant', modelID: 'k3-256k', providerID: 'moonshot' }));
    // 两笔（真机：input 不含缓存、output 不含 reasoning，两者单列）
    fn(childStep('cs1', { input: 1363, output: 37, reasoning: 0, cache: { read: 5504, write: 0 } }));
    fn(childStep('cs2', { input: 134, output: 39, reasoning: 15, cache: { read: 6784, write: 0 } }));
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    const u = endedUsage(events)!;
    // 父回合自身无 step-finish（本用例只喂子会话）→ 回合账就是这两笔
    expect(u.inputTokens).toBe(1363 + 5504 + 134 + 6784);
    expect(u.outputTokens).toBe(37 + 39 + 15);
    expect(u.cachedInputTokens).toBe(5504 + 6784);
    expect(u.apiCalls).toBe(2);
    expect(u.byModel).toEqual([
      { model: 'moonshot/k3-256k', inputTokens: 13785, outputTokens: 91, cachedInputTokens: 12288, calls: 2 },
    ]);
    await adapter.dispose();
  });

  it('★ 父回合收尾后到达的子代理 step-finish 被丢弃（宁可少计，不误记下一回合）', async () => {
    const { adapter, as, events, listeners, run } = await setupChild();
    as.onSse({ type: 'session.idle', properties: {} });
    await run; // 回合已收尾（turnStartedAt 清零）
    const endedBefore = endedUsage(events);
    const fn = listeners.get('child-1')!;
    fn(childMsg({ id: 'cm1', role: 'assistant', modelID: 'k3-256k', providerID: 'moonshot' }));
    fn(childStep('cs-late', { input: 999, output: 99, reasoning: 0, cache: { read: 0, write: 0 } }));
    // 不入账、不残留：既没改写已收尾的回合行，也不会漏进下一回合（账本契约 = 只向少计容错）
    expect(adapter.snapshotInFlightUsage()).toBeNull();
    expect(endedUsage(events)).toEqual(endedBefore);
    await adapter.dispose();
  });

  it('子会话未自报模型：token 照常并入总量，只是不成段（统计侧残差归行模型，绝不丢账）', async () => {
    const { adapter, as, events, listeners, run } = await setupChild();
    const fn = listeners.get('child-1')!;
    fn(childMsg({ id: 'cm1', role: 'assistant' }));
    fn(childStep('cs1', { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 0 } }));
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    const u = endedUsage(events)!;
    expect(u.inputTokens).toBe(120);
    expect(u.outputTokens).toBe(15);
    expect(u.apiCalls).toBe(1);
    expect('byModel' in u).toBe(false);
    await adapter.dispose();
  });

  it('子代理与主线程同模型：分成两条同名段，落账后由统计侧按归一模型名合桶', async () => {
    const { adapter, as, events, listeners, run } = await setupChild();
    // 主线程一步
    as.onSse({
      type: 'message.part.updated',
      properties: { part: { id: 'p1', messageID: 'm1', sessionID: 's1', type: 'step-finish', tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } } },
    });
    const fn = listeners.get('child-1')!;
    fn(childMsg({ id: 'cm1', role: 'assistant', modelID: 'deepseek-flash', providerID: 'deepseek' }));
    fn(childStep('cs1', { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }));
    as.onSse({ type: 'session.idle', properties: {} });
    await run;
    const u = endedUsage(events)!;
    expect(u.inputTokens).toBe(150);
    expect(u.outputTokens).toBe(15);
    expect(u.apiCalls).toBe(2);
    // 子代理段带模型名；主线程那笔无模型名 → 不在段里（由行模型承接，见 rowSegments 残差规则）
    expect(u.byModel).toEqual([{ model: 'deepseek/deepseek-flash', inputTokens: 100, outputTokens: 10, calls: 1 }]);
    await adapter.dispose();
  });
});
/**
 * ★ 周期检查点不得改变回合账（2026-09-20 对抗评审）。
 *
 * `snapshotInFlightUsage` 此前经 `prepareUsage` → `feedFallbackUsage` 把消息级快照
 * **落账**并置 `hasStepUsage`；而 `SessionManager` 每 30s 的 sweep 会在**回合中途**调它。
 * 协议次序是「消息级 tokens 先于 step-finish」（见上文工具循环用例），sweep 正好落进
 * 那个间隙时，该步 token 会被算两遍并永久污染该回合用量行（检查点账 + turn_end 行双放大）。
 */
describe('OpencodeAdapter 快照只读性', () => {
  const stepMsg = (tokens: Json, cost: number): OpencodeSseEvent => ({
    type: 'message.updated',
    properties: { info: { id: 'm1', sessionID: 's1', role: 'assistant', cost, tokens } },
  });
  const stepFinish = (id: string, tokens: Json): OpencodeSseEvent => ({
    type: 'message.part.updated',
    properties: { part: { id, messageID: 'm1', type: 'step-finish', tokens } },
  });

  it('sweep 落在消息快照与 step-finish 之间时该步不双计', async () => {
    vi.useFakeTimers();
    const { adapter, as, events } = makeAdapter();
    (adapter as unknown as { sessionID: string }).sessionID = 's1';
    const run = as.runTurn('/session/s1/message', { parts: [{ type: 'text', text: 'hi' }] });
    await vi.advanceTimersByTimeAsync(0);
    const t1 = { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 0 } };
    as.onSse(stepMsg(t1, 0.01));
    // 模拟 30s 周期检查点落进间隙：必须是纯只读的
    const mid = adapter.snapshotInFlightUsage();
    expect(mid?.inputTokens).toBe(120); // 快照视图里能看到兜底量（120 / 15）
    expect(mid?.outputTokens).toBe(15);
    as.onSse(stepFinish('f1', t1));
    as.onSse({ type: 'session.idle', properties: {} });
    await vi.advanceTimersByTimeAsync(0);
    await run;
    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    // 只算一次（旧实现会得到 240 / 30）
    expect(ended[0]!.usage).toMatchObject({ inputTokens: 120, outputTokens: 15, apiCalls: 1 });
    await adapter.dispose();
    vi.useRealTimers();
  });
});

/**
 * ★ 通用工具卡输出**全文**落卡（去 20_000 头截刀口，2026-09-23）。
 *
 * `buildToolContentFromPart` 服务的是**所有**工具（不止 task）：旧实现写的是
 * `c.text = output.slice(0, 20_000)` —— **静默**头截，20k 之后的正文凭空消失，
 * 卡上没有任何「已截断」痕迹，下游 AI 拿到的是半截输出却看不出半截。
 * 本档此前**没有任何锚点**（既有的长正文用例都走子代理/后台注入路径），故补这一条：
 * 构造一个**非 task** 的通用工具（`bash`），输出 >20_000 字符，断言全文 + 无标记。
 */
describe('OpencodeAdapter 通用工具卡输出全文（无 20_000 头截）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const toolUpserts = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');

  /** assistant 消息登记：part 的 role 必须先登记，否则整帧被丢（引擎次序实证）。 */
  const assistantMsg = (id: string): OpencodeSseEvent => ({
    type: 'message.updated',
    properties: { info: { id, role: 'assistant' } },
  });

  /** 通用（非 task）工具 part：`bash` 的 `state.output` 就是我们要验的正文。 */
  const bashPart = (output: string) => ({
    id: 'p-bash',
    messageID: 'm1',
    type: 'tool',
    tool: 'bash',
    callID: 'c-bash',
    state: { status: 'completed', title: 'ls', input: { command: 'ls' }, output },
  });

  /** 编辑类工具 part：`state.metadata.filediff.patch` 是我们要验的正文。 */
  const editPart = (patch: string) => ({
    id: 'p-edit',
    messageID: 'm1',
    type: 'tool',
    tool: 'edit',
    callID: 'c-edit',
    state: {
      status: 'completed',
      title: 'a.ts',
      input: { filePath: 'a.ts' },
      output: '',
      metadata: { filediff: { patch, additions: 1, deletions: 1 } },
    },
  });

  it('★ >40_000 字符的 patch 全文落卡（编辑类工具的真改动不得静默截断）', async () => {
    const HEAD = 'PATCH-HEAD-SENTINEL';
    const TAIL = 'PATCH-TAIL-SENTINEL';
    const patch = `${HEAD}\n${'x'.repeat(45_000)}\n${TAIL}`;
    expect(patch.length).toBeGreaterThan(40_000); // 用例前提：确实越过旧刀口
    const { adapter, as, events } = makeAdapter();
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: editPart(patch) } });
    const ups = toolUpserts(events).filter((e) => e.toolCallId === 'c-edit');
    expect(ups).toHaveLength(1);
    expect(ups[0]!.content?.patch).toBe(patch); // 逐字相等（旧实现只留前 40_000 字）
    expect(ups[0]!.content?.patch).toContain(TAIL);
  });

  it('★ >20_000 字符的**通用工具**输出全文落卡（头/中/尾哨兵全在，且无截断标记）', async () => {
    const HEAD = 'SENTINEL-HEAD-20k';
    const MID = 'SENTINEL-MID-20k';
    const TAIL = 'SENTINEL-TAIL-20k';
    const output = `${HEAD}\n${'x'.repeat(25_000)}\n${MID}\n${'y'.repeat(25_000)}\n${TAIL}`;
    expect(output.length).toBeGreaterThan(20_000); // 用例前提：确实越过旧刀口
    const { adapter, as, events } = makeAdapter();
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bashPart(output) } });
    const ups = toolUpserts(events).filter((e) => e.toolCallId === 'c-bash');
    expect(ups).toHaveLength(1);
    expect(ups[0]!.content?.text).toBe(output); // ★ 逐字相等 = 零截断（旧实现只留前 20_000 字）
    expect(ups[0]!.content?.text).toHaveLength(output.length);
    expect(ups[0]!.content?.text).toContain(HEAD);
    expect(ups[0]!.content?.text).toContain(MID);
    expect(ups[0]!.content?.text).toContain(TAIL);
    expect(ups[0]!.content?.text).not.toContain('原文'); // 静默头截之外，也不得改走「显式标注」那条
    await adapter.dispose();
  });

  it('★ 反向：这不是 task 分支的副作用 —— 该卡是**普通工具卡**（无 receipt / background 标记），全文来自通用路径', async () => {
    const output = `P${'z'.repeat(30_000)}Q`;
    const { adapter, as, events } = makeAdapter();
    as.onSse(assistantMsg('m1'));
    as.onSse({ type: 'message.part.updated', properties: { part: bashPart(output) } });
    const card = toolUpserts(events).filter((e) => e.toolCallId === 'c-bash')[0]!;
    // 卡面形态证明它**没**走 task/后台分支（那两个分支才会写 receipt / background）。
    expect(card.toolName).toBe('bash');
    expect(card.content?.receipt).toBeUndefined();
    expect(card.content?.background).toBeUndefined();
    expect(card.status).toBe('completed');
    // 同一形状的 task 卡若被后台分支接管，会显式带 receipt —— 此处必须是「没有」。
    expect(card.content?.text).toBe(output);
    await adapter.dispose();
  });
});

describe('OpencodeAdapter resume 上下文水位补推（usage.update）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** resume 可驱动桩：按路径分流 fetch 响应；host 带含 contextWindow 的目录。 */
  function makeResumable(
    messages: Json[] | null,
    opts?: { resume?: boolean },
  ): { adapter: OpencodeAdapter; events: EngineEvent[]; paths: string[] } {
    const events: EngineEvent[] = [];
    const paths: string[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      const path = String(url).replace('http://127.0.0.1:9', '');
      paths.push(path);
      let json: unknown = [];
      if (path === '/session') json = { id: 's1' }; // POST 建会
      else if (path === '/session/s1') json = { id: 's1' }; // GET 恢复验证
      else if (path.startsWith('/session/s1/message')) {
        if (messages === null) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve(undefined) });
        json = messages;
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(json) });
    });
    const host = {
      url: 'http://127.0.0.1:9',
      headers: () => ({}),
      gen: 0,
      ensure: () => Promise.resolve('http://127.0.0.1:9'),
      getCatalog: () =>
        Promise.resolve({
          models: [{ slug: 'opencode/free', providerID: 'opencode', providerName: 'OC', modelID: 'free', contextWindow: 200_000 }],
          defaults: {},
        }),
      onExit: () => () => undefined,
      stop: () => undefined,
    } as never;
    const hub = { subscribe: () => () => undefined } as never;
    const adapter = new OpencodeAdapter(
      { cwd: '.', modelId: 'opencode/free', ...(opts?.resume === false ? {} : { resumeSessionId: 's1' }) },
      host,
      hub,
      (e) => events.push(e),
    );
    return { adapter, events, paths };
  }

  const usageUpdates = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'usage.update' }> => e.type === 'usage.update');

  it('resume 后补拉消息列表：倒序锚到最后一条有效 assistant 消息，emit 一帧真实水位', async () => {
    // 升序数组（服务端 MessageV2.page 形态）；尾部是 user 与 compaction 摘要，
    // 锚点必须倒序跳过它们命中 m2。compaction 的 tokens 故意巨大：被锚中即满窗假值。
    const { adapter, events, paths } = makeResumable([
      { info: { id: 'm1', role: 'user' }, parts: [] },
      {
        info: { id: 'm2', role: 'assistant', tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 7 } } },
        parts: [],
      },
      {
        info: { id: 'm3', role: 'assistant', mode: 'compaction', tokens: { input: 90_000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } },
        parts: [],
      },
      { info: { id: 'm4', role: 'user' }, parts: [] },
    ]);
    const p = adapter.start();
    await vi.advanceTimersByTimeAsync(0);
    await p;
    // fire-and-forget 补拉在 start 收尾后落账：再冲一轮微任务。
    await vi.advanceTimersByTimeAsync(0);
    expect(paths.some((p2) => p2.startsWith('/session/s1/message'))).toBe(true);
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    // used = 100 + 10 + 5 + 20 + 7（TUI 同口径）；size = 目录静态窗口。
    expect(ups[0]).toMatchObject({ used: 142, size: 200_000 });
    expect(ups[0]).not.toHaveProperty('origin');
    await adapter.dispose();
  });

  it('全新会话不补拉：resumeSessionId 缺席时不发 /message 请求、无 usage.update', async () => {
    const { adapter, events, paths } = makeResumable(
      [{ info: { id: 'm2', role: 'assistant', tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 7 } } }, parts: [] }],
      { resume: false },
    );
    const p = adapter.start();
    await vi.advanceTimersByTimeAsync(0);
    await p;
    await vi.advanceTimersByTimeAsync(0);
    expect(paths.some((p2) => p2.startsWith('/session/s1/message'))).toBe(false);
    expect(usageUpdates(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('补拉失败静默降级：HTTP 500 不抛错、无 usage.update、start 照常完成', async () => {
    const { adapter, events } = makeResumable(null);
    const p = adapter.start();
    await vi.advanceTimersByTimeAsync(0);
    await p; // start 主流程不受补拉失败影响
    await vi.advanceTimersByTimeAsync(0);
    expect(usageUpdates(events)).toHaveLength(0);
    expect(events.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(true);
    await adapter.dispose();
  });
});
