/**
 * OpencodeAdapter 单测（**v2 协议**）。
 *
 * 2026-09-30 v1→v2 替换后整册重写：v1 的事件族（`message.updated` /
 * `message.part.updated` 全量快照）在 v2 已不在客户端实际收到的事件清单里，
 * 故原有用例的**驱动方式**全部失效 —— 但其中编码的**契约**（回合收尾唯一真源、
 * POST 通道静默、认领式收卡、逐步用量累计、子代理转录、压缩卡成对）一条不丢，
 * 逐条改用 v2 事件族重述。
 *
 * 不经真实 server：stub fetch 捕获出站请求，直调私有 onSse 驱动事件流。
 * 事件形状全部取自真机原始帧（`.dev/ocv2-probe/events-*.json`）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';
import { foldMessages } from '@shared/messageFold';
import { OpencodeAdapter } from './OpencodeAdapter';
import type { OpencodeSseEvent } from './OpencodeEventHub';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：SSE 入口 + 回合通道 + 子会话模型台账 + 目录通道。 */
type AdapterInternals = {
  onSse(evt: OpencodeSseEvent): void;
  onDirEvent(evt: OpencodeSseEvent): void;
  runTurn(path: string, body: Json): Promise<void>;
  childModels: Map<string, string>;
};

const hostStub = {
  url: 'http://127.0.0.1:9',
  headers: () => ({}),
  gen: 1,
  ensure: () => Promise.resolve(''),
  getCatalog: () => Promise.resolve({ models: [], defaults: {} }),
} as never;
/** hub stub：订阅返回退订句柄（不真连 SSE）。 */
const hubStub = { subscribe: () => () => undefined, subscribeDirectory: () => () => undefined } as never;

/**
 * 构造适配器 + 捕获出站请求。
 *
 * ⚠ stub 必须提供 `text()`（v2 的 `api()` 走 text + 首字节判 HTML 假成功），
 * 只给 `json()` 会让所有响应被解析成 undefined —— 这正是「夹具不覆盖新字段 =
 * 漏接线永远不报错」那类假绿的形态，故这里显式给全。
 */
function makeAdapter(opts?: {
  unattended?: boolean;
  permissionMode?: 'default' | 'auto' | 'yolo';
  planMode?: boolean;
  cwd?: string;
  /** 响应体（默认空 200）。 */
  respond?: (path: string) => { ok?: boolean; status?: number; body?: string };
}): {
  adapter: OpencodeAdapter;
  as: AdapterInternals;
  events: EngineEvent[];
  calls: Array<{ path: string; method: string; body: unknown }>;
} {
  const events: EngineEvent[] = [];
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  vi.stubGlobal('fetch', (url: string, init?: { method?: string; body?: string }) => {
    const path = String(url).replace('http://127.0.0.1:9', '');
    calls.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
    const r = opts?.respond?.(path) ?? {};
    const body = r.body ?? '';
    return Promise.resolve({
      ok: r.ok ?? true,
      status: r.status ?? 200,
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(body ? JSON.parse(body) : undefined),
    });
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

/** v2 事件构造：信封是 `{type, data}`（会话键在 `data.sessionID`）。 */
const sse = (type: string, data: Json = {}): OpencodeSseEvent =>
  ({ id: 'evt_x', created: Date.now(), type, data } as OpencodeSseEvent);

/** 会话级数据（v2 的 `...Base` 展开带 sessionID）。 */
const S = 'ses_1';
const withSid = (data: Json = {}): Json => ({ sessionID: S, ...data });

const of = <T extends EngineEvent['type']>(events: EngineEvent[], t: T) =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === t);

const perms = (events: EngineEvent[]) => of(events, 'permission.request');
const upserts = (events: EngineEvent[]) => of(events, 'tool.upsert');
const bgStatus = (events: EngineEvent[]) => of(events, 'background.status');
const turnEnded = (events: EngineEvent[]) => of(events, 'turn.ended');

/** 起跑一个正常回合（turnDone 置位，投影器才会处理内容事件）。 */
async function beginTurn(a: { adapter: OpencodeAdapter; as: AdapterInternals }): Promise<void> {
  (a.adapter as unknown as { sessionID: string }).sessionID = S;
  const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
  await Promise.resolve();
  await Promise.resolve();
  return void p.catch(() => undefined);
}

describe('OpencodeAdapter v2 信封与事件路由', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('回合收尾唯一真源 = session.execution.succeeded（v2 无 session.idle）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(sse('session.text.delta', withSid({ assistantMessageID: 'm1', ordinal: 0, delta: 'hello' })));
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    expect(of(a.events, 'text.delta').map((e) => e.text)).toEqual(['hello']);
    const end = turnEnded(a.events);
    expect(end).toHaveLength(1);
    expect(end[0]!.stopReason).toBe('end_turn');
    await a.adapter.dispose();
  });

  it('★ 废弃的 session.idle 不驱动收尾，只落兼容审计（v2 全仓无发布点）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(sse('session.idle', withSid()));
    // 回合**未**收尾（没有 turn.ended）：idle 不再拥有收尾权。
    expect(turnEnded(a.events)).toHaveLength(0);
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    expect(turnEnded(a.events)).toHaveLength(1);
    await a.adapter.dispose();
  });

  it('execution.failed → error 事件 + 回合以 error 收尾', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(sse('session.execution.failed', withSid({ error: { type: 'provider.quota', message: '余额不足', status: 402 } })));
    await p;
    const errs = of(a.events, 'error');
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ source: 'provider', message: '余额不足', code: 'provider.quota' });
    expect(turnEnded(a.events)[0]!.stopReason).toBe('error');
    await a.adapter.dispose();
  });

  /**
   * 报错卡分层信息：`response.body` 透传 —— 回归锚点。
   *
   * opencode v2.0.22 起 `SessionError` 新增可选 `response: { body }`（上游原始响应体，
   * 见 opencode `c14a1f5acf`）。适配层透出它，让「400 参数错」从一句话变成可见原文。
   *
   * **安全断言是本用例的重点**：错误体可能回显 prompt / URL 令牌，而消息随后会落盘
   * 并进 RPC —— 适配层出口必须已完成脱敏（契约 36「凭据永不进 RPC」）。
   */
  it('★ execution.failed：透传 response.body 与 status，且在适配层出口完成脱敏', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(
      sse(
        'session.execution.failed',
        withSid({
          error: {
            type: 'invalid_request_error',
            message: 'bad temperature',
            status: 400,
            response: {
              body: 'POST https://api.example.com/v1/chat?api_key=sk-live-secret failed: temperature must be <= 2',
            },
          },
        }),
      ),
    );
    await p;
    const errs = of(a.events, 'error');
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({
      source: 'provider',
      code: 'invalid_request_error',
      status: 400,
    });
    const raw = (errs[0] as unknown as { raw?: { text: string; chars: number; truncated: boolean } }).raw;
    expect(raw?.text).toContain('temperature must be <= 2');
    // 脱敏：URL query 里的 key 不得原样出现（红线）
    expect(raw?.text).not.toContain('sk-live-secret');
    await a.adapter.dispose();
  });

  it('execution.failed：无 response.body 时不带 raw（绝大多数错误没有响应体）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(sse('session.execution.failed', withSid({ error: { type: 'provider.error', message: 'boom' } })));
    await p;
    const errs = of(a.events, 'error');
    expect(errs).toHaveLength(1);
    expect((errs[0] as unknown as { raw?: unknown }).raw).toBeUndefined();
    // status 缺失时也不带该字段（卡面不出现「HTTP undefined」）
    expect((errs[0] as unknown as { status?: unknown }).status).toBeUndefined();
    await a.adapter.dispose();
  });

  it('★ 主动中止后 execution.failed 不落供应商错误卡（stop 提示由 turn.ended 统一呈现）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    (a.adapter as unknown as { cancelRequested: boolean }).cancelRequested = true;
    a.as.onSse(sse('session.execution.failed', withSid({ error: { type: 'aborted', message: 'Aborted' } })));
    await p;
    expect(of(a.events, 'error')).toHaveLength(0);
    expect(turnEnded(a.events)[0]!.stopReason).toBe('cancelled');
    await a.adapter.dispose();
  });

  it('★ 增量式正文：v2 的 delta 直接转发，不再需要按 partID 自算', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    for (const d of ['A', 'B', 'C']) {
      a.as.onSse(sse('session.text.delta', withSid({ assistantMessageID: 'm1', ordinal: 0, delta: d })));
    }
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    expect(of(a.events, 'text.delta').map((e) => e.text)).toEqual(['A', 'B', 'C']);
    await a.adapter.dispose();
  });

  it('推理 delta → thinking.delta', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(sse('session.reasoning.delta', withSid({ assistantMessageID: 'm1', ordinal: 0, delta: '想一下' })));
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    expect(of(a.events, 'thinking.delta').map((e) => e.text)).toEqual(['想一下']);
    await a.adapter.dispose();
  });

  it('未知事件进兼容审计（版本漂移防御）；已知目录事件静默', async () => {
    const a = makeAdapter();
    a.as.onSse(sse('model.updated', {})); // 已知 → 静默
    a.as.onSse(sse('some.brand.new.event', {})); // 未知 → 审计
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter v2 权限面', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('permission.asked（v2 形状）→ 卡片；action 作标题、resources 列正文', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    a.as.onSse(
      sse(
        'permission.asked',
        withSid({ id: 'per_1', action: 'external_directory', resources: ['D:\\other\\*'], save: [], message: 'need access' }),
      ),
    );
    const cards = perms(a.events);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestId: 'per_1', isQuestion: false, title: 'external_directory' });
    expect(cards[0]!.body).toBe('D:\\other\\*');
    expect(cards[0]!.options.map((o) => o.optionId)).toEqual(['once', 'always', 'reject']);
    await a.adapter.dispose();
  });

  it('★ 应答走 v2 端点与 body：POST …/permission/{id}/reply + {decision}', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    a.as.onSse(sse('permission.asked', withSid({ id: 'per_1', action: 'write', resources: ['a.ts'] })));
    a.adapter.answerPermission('per_1', 'always');
    const reply = a.calls.find((c) => c.path.includes('/permission/'));
    expect(reply?.path).toBe('/api/session/ses_1/permission/per_1/reply');
    expect(reply?.method).toBe('POST');
    expect(reply?.body).toEqual({ decision: 'always' });
    expect(of(a.events, 'permission.resolved')).toHaveLength(1);
    await a.adapter.dispose();
  });

  it('auto 档自动应答（once）；yolo 档 always', async () => {
    const auto = makeAdapter({ permissionMode: 'auto' });
    (auto.adapter as unknown as { sessionID: string }).sessionID = S;
    auto.as.onSse(sse('permission.asked', withSid({ id: 'per_a', action: 'write', resources: [] })));
    expect(auto.calls.find((c) => c.path.includes('/permission/'))?.body).toEqual({ decision: 'once' });
    expect(perms(auto.events)).toHaveLength(0); // 不出卡
    await auto.adapter.dispose();

    const yolo = makeAdapter({ permissionMode: 'yolo' });
    (yolo.adapter as unknown as { sessionID: string }).sessionID = S;
    yolo.as.onSse(sse('permission.asked', withSid({ id: 'per_b', action: 'write', resources: [] })));
    expect(yolo.calls.find((c) => c.path.includes('/permission/'))?.body).toEqual({ decision: 'always' });
    await yolo.adapter.dispose();
  });
});

describe('OpencodeAdapter v2 表单面（替代 v1 /question）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('form.created → 提问卡（isQuestion），字段选项进 options', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    a.as.onSse(
      sse('form.created', {
        form: {
          id: 'frm_1',
          title: '选择方案',
          fields: [
            { key: 'plan', label: '方案', options: [{ value: 'a', label: '方案 A' }, { value: 'b', label: '方案 B' }] },
          ],
        },
      }),
    );
    const cards = perms(a.events);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestId: 'frm_1', isQuestion: true, title: '选择方案' });
    expect(cards[0]!.options.map((o) => o.optionId)).toEqual(['a', 'b']);
    await a.adapter.dispose();
  });

  it('表单应答走 …/form/{id}/reply + {answer}；无选项 = DELETE 取消整单', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    a.as.onSse(sse('form.created', { form: { id: 'frm_1', title: 'T', fields: [] } }));
    a.adapter.answerPermission('frm_1', 'a');
    const reply = a.calls.find((c) => c.path.includes('/form/'));
    expect(reply?.path).toBe('/api/session/ses_1/form/frm_1/reply');
    expect(reply?.body).toEqual({ answer: { value: 'a' } });

    a.adapter.answerPermission('frm_1'); // 无 optionId 无 note = 拒绝
    const del = a.calls.find((c) => c.method === 'DELETE' && c.path.includes('/form/'));
    expect(del?.path).toBe('/api/session/ses_1/form/frm_1');
    await a.adapter.dispose();
  });

  it('★ 纯自由文本作答（只给 note、不选任何选项）必须 reply 而非 DELETE —— 取消判据只认「两者皆无」', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    a.as.onSse(sse('form.created', { form: { id: 'frm_note', title: 'T', fields: [{ key: 'k', label: '选哪个？', options: [{ value: 'a', label: 'A' }] }] } }));
    a.adapter.answerPermission('frm_note', undefined, '我的自定义回答');
    // 事故形态（2026-10-01）：旧实现按 `optionId === undefined` 判取消 → 这里会
    // 发出 DELETE，用户在提问卡上敲的自由文本被静默丢弃、引擎收到「用户取消」。
    expect(a.calls.some((c) => c.method === 'DELETE')).toBe(false);
    const reply = a.calls.find((c) => c.path.includes('/form/frm_note/reply'));
    expect(reply?.body).toEqual({ answer: { value: '我的自定义回答' } });
    await a.adapter.dispose();
  });

  it('★ 无人值守：表单直接取消（不造假答案、防赛马死锁），不出卡', async () => {
    const a = makeAdapter({ unattended: true });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    a.as.onSse(sse('form.created', { form: { id: 'frm_9', title: 'T', fields: [] } }));
    expect(perms(a.events)).toHaveLength(0);
    expect(a.calls.find((c) => c.method === 'DELETE')?.path).toBe('/api/session/ses_1/form/frm_9');
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter POST 通道静默（回合终态归 session.execution.*）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('POST 通道非 2xx：不误报「发送失败」，execution.succeeded 正常收尾', async () => {
    const a = makeAdapter({ respond: () => ({ ok: false, status: 500 }) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await Promise.resolve();
    expect(of(a.events, 'error')).toHaveLength(0);
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    expect(turnEnded(a.events)[0]!.stopReason).toBe('end_turn');
    await a.adapter.dispose();
  });

  it('POST 通道 reject 且事件停摆：也不提前报错收尾（交看门狗/host.onExit 兜底）', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('boom')));
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.' }, hostStub, hubStub, (e) => events.push(e));
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const as = adapter as unknown as AdapterInternals;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await adapter.dispose();
  });
});

describe('OpencodeAdapter 用量口径（v2 逐步 vs 累计）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 逐步：session.step.ended 逐条入账 → 回合统计 = 各步之和', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(sse('session.step.ended', withSid({ tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 1000, write: 0 } } })));
    a.as.onSse(sse('session.step.ended', withSid({ tokens: { input: 200, output: 20, reasoning: 7, cache: { read: 2000, write: 10 } } })));
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    const usage = turnEnded(a.events)[0]!.usage!;
    // 口径（共享件 turnUsage）：三桶互斥 → **总上行 = input + cacheRead + cacheWrite**，
    // 而 `UsageInfo.inputTokens` 是**含缓存**的总上行（`cachedInputTokens` 是其子集）。
    // step1: 100+1000+0 = 1100；step2: 200+2000+10 = 2210 → 合计 3310。
    expect(usage.inputTokens).toBe(3310);
    // `cachedInputTokens` 只含 **cacheRead**（cacheWrite 计入总上行但不属「缓存命中」子集）。
    expect(usage.cachedInputTokens).toBe(3000);
    // output 折进 reasoning（本引擎口径：outputTokens = output + reasoning）。
    expect(usage.outputTokens).toBe(15 + 27);
    expect(usage.apiCalls).toBe(2);
    await a.adapter.dispose();
  });

  it('★ 累计：session.usage.updated 是会话累计，**不得**直接当回合值累加', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    // 三帧累计（真机 101783 → 205393 → 205653 的同形缩样）。
    a.as.onSse(sse('session.usage.updated', withSid({ tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.as.onSse(sse('session.usage.updated', withSid({ tokens: { input: 200, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.as.onSse(sse('session.usage.updated', withSid({ tokens: { input: 260, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    const usage = turnEnded(a.events)[0]!.usage;
    // 累计未差分 → 只能是最后一帧的量级，绝不是 100+200+260=560。
    expect(usage?.inputTokens ?? 0).toBeLessThan(560);
    await a.adapter.dispose();
  });

  it('★ 上下文水位：逐步存在时不被累计帧覆盖（避免压缩刚结束瞬显满窗）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(sse('session.step.ended', withSid({ tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
    const usageFrames = () => of(a.events, 'usage.update');
    expect(usageFrames()).toHaveLength(1);
    a.as.onSse(sse('session.usage.updated', withSid({ tokens: { input: 999999, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })));
    // 已有逐步数据 → 累计帧不再推水位（否则环形指示器会跳满窗）。
    expect(usageFrames()).toHaveLength(1);
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter 压缩卡（v2 事件族）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ compaction.started → in_progress 起跑帧；compaction.ended → completed 收尾帧（成对）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    a.as.onSse(sse('session.compaction.started', withSid({ reason: 'manual' })));
    const started = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(started).toHaveLength(1);
    expect(started[0]!.status).toBe('in_progress');

    a.as.onSse(sse('session.compaction.ended', withSid({ reason: 'manual', tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
    const all = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(all).toHaveLength(2);
    expect(all[1]!.status).toBe('completed');
    // 同一张卡（toolCallId 复用），且文案是「已压缩上下文」。
    expect(all[1]!.toolCallId).toBe(all[0]!.toolCallId);
    await a.adapter.dispose();
  });

  it('★ 两次压缩（含同毫秒）绝不共用同一卡 id —— 墙钟 id 撞号回归', async () => {
    // 旧实现 `'compact-' + Date.now()`：同一毫秒内的两次压缩（收尾清态后紧接引擎自发
    // 压缩）会取到同一 id，被 messageFold 并成一张卡（正文看不到第二张）。
    // 用假时钟把两次压缩压进**同一毫秒**，随机 id 下仍必须互异。
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-02T10:41:00.000Z'));
      const a = makeAdapter();
      (a.adapter as unknown as { sessionID: string }).sessionID = S;
      a.as.onSse(sse('session.compaction.started', withSid({ reason: 'manual' })));
      a.as.onSse(sse('session.compaction.ended', withSid({ reason: 'manual', tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
      a.as.onSse(sse('session.compaction.started', withSid({ reason: 'auto' })));
      const cards = upserts(a.events).filter((e) => e.toolKind === 'compact');
      const ids = [...new Set(cards.map((e) => e.toolCallId))];
      expect(ids).toHaveLength(2); // 两次压缩两张卡（不并卡）
      for (const id of ids) expect(id).toMatch(/^compact-[0-9a-f-]{36}$/);
      await a.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it('compaction.failed → failed 收尾帧', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    a.as.onSse(sse('session.compaction.started', withSid({ reason: 'auto' })));
    a.as.onSse(sse('session.compaction.failed', withSid({ reason: 'auto', error: { type: 'x', message: 'no room' } })));
    const all = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(all.at(-1)!.status).toBe('failed');
    await a.adapter.dispose();
  });

  it('compact() 走 v2 端点 …/compact（无参，v1 是 /summarize 且必填模型）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    await a.adapter.compact();
    const call = a.calls.find((c) => c.path.includes('/compact'));
    expect(call?.path).toBe('/api/session/ses_1/compact');
    expect(call?.method).toBe('POST');
    expect(call?.body).toEqual({});
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter v2 子代理（subagent 工具 + 真子会话）', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** v2 的 subagent 派发序列：input.started → called → progress（带子会话 id）。 */
  const CAll = 'call_sub1';
  const CHILD = 'ses_child1';

  it('★ 三件套之一：subagent called → 出任务卡 + 捕获任务书（input.prompt）+ 类别徽标（input.agent）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    (a.adapter as unknown as { turnDone: unknown }).turnDone = () => undefined;
    a.as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.as.onSse(
      sse('session.tool.called', withSid({
        assistantMessageID: 'm1',
        id: CAll,
        input: { agent: 'explore', description: 'find name', prompt: 'Read package.json' },
        executed: false,
      })),
    );
    const cards = upserts(a.events).filter((e) => e.toolName === 'subagent');
    expect(cards.length).toBeGreaterThanOrEqual(1);
    const last = cards.at(-1)!;
    expect(last.toolKind).toBe('task');
    expect(last.content?.taskPrompt).toBe('Read package.json');
    expect(last.content?.subagent?.agentType).toBe('explore');
    await a.adapter.dispose();
  });

  it('★ 三件套之二：session.created 的 parentID 是权威父子锚点 + 子会话过程流可达', async () => {
    const listeners = new Map<string, (e: OpencodeSseEvent) => void>();
    const hub = {
      subscribe: (_dir: string, sid: string, fn: (e: OpencodeSseEvent) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    } as never;
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;

    // 父卡建立（progress 带子会话 id）
    as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'find name' } })));
    as.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    expect(listeners.has(CHILD)).toBe(true);

    // 子会话自己的增量事件 → 落到父卡转录
    listeners.get(CHILD)!(sse('session.text.delta', { sessionID: CHILD, assistantMessageID: 'mc1', ordinal: 0, delta: '子代理输出' }));
    const card = events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === CAll)
      .at(-1)!;
    const transcript = card.content?.progress?.transcript ?? [];
    expect(JSON.stringify(transcript)).toContain('子代理输出');

    // 子会话终态 → 退订（过程流收敛）
    listeners.get(CHILD)!(sse('session.execution.succeeded', { sessionID: CHILD }));
    expect(listeners.has(CHILD)).toBe(false);
    await adapter.dispose();
  });

  it('★ 三件套之三：tool.success 的 metadata.status + <subagent> 信封 → 结果正文剥壳落卡', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    (a.adapter as unknown as { turnDone: unknown }).turnDone = () => undefined;
    a.as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'find name' } })));
    a.as.onSse(
      sse('session.tool.success', withSid({
        assistantMessageID: 'm1',
        id: CAll,
        content: [{ type: 'text', text: `<subagent sessionID="${CHILD}" state="completed">\ncyberslots\n</subagent>` }],
        metadata: { sessionID: CHILD, status: 'completed', truncated: false },
        executed: false,
      })),
    );
    const last = upserts(a.events).filter((e) => e.toolCallId === CAll).at(-1)!;
    expect(last.status).toBe('completed');
    // 信封被剥掉，只剩结果正文。
    expect(last.content?.text).toBe('cyberslots');
    await a.adapter.dispose();
  });

  it('★ 后台派发（input.background=true）→ 账本 started + 回执卡（receipt+background, in_progress）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    (a.adapter as unknown as { turnDone: unknown }).turnDone = () => undefined;
    a.as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.as.onSse(
      sse('session.tool.called', withSid({
        assistantMessageID: 'm1',
        id: CAll,
        input: { description: '调研方案', prompt: '…', background: true, agent: 'explore' },
      })),
    );
    const bg = bgStatus(a.events);
    expect(bg).toHaveLength(1);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, title: '调研方案' });
    const card = upserts(a.events).filter((e) => e.toolCallId === CAll).at(-1)!;
    expect(card.status).toBe('in_progress');
    expect(card.content).toMatchObject({ receipt: true, background: true });
    await a.adapter.dispose();
  });

  it('★ 后台终态：tool.success metadata.status=completed → 收卡并减记账本', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    (a.adapter as unknown as { turnDone: unknown }).turnDone = () => undefined;
    a.as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', background: true } })));
    a.as.onSse(
      sse('session.tool.success', withSid({
        assistantMessageID: 'm1',
        id: CAll,
        content: [{ type: 'text', text: `<subagent sessionID="${CHILD}" state="completed">\nok\n</subagent>` }],
        metadata: { sessionID: CHILD, status: 'completed' },
      })),
    );
    const card = upserts(a.events).filter((e) => e.toolCallId === CAll).at(-1)!;
    expect(card.status).toBe('completed');
    // 账本减记（terminated）。
    expect(bgStatus(a.events).some((s) => s.change === 'terminated')).toBe(true);
    await a.adapter.dispose();
  });

  it('★ 已收终态的后台卡：重复 success 帧整帧不发（防把 completed 卡复位成派发态）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    (a.adapter as unknown as { turnDone: unknown }).turnDone = () => undefined;
    a.as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', background: true } })));
    const success = sse('session.tool.success', withSid({
      assistantMessageID: 'm1',
      id: CAll,
      content: [{ type: 'text', text: `<subagent sessionID="${CHILD}" state="completed">\nok\n</subagent>` }],
      metadata: { sessionID: CHILD, status: 'completed' },
    }));
    a.as.onSse(success);
    const afterFirst = upserts(a.events).length;
    a.as.onSse(success); // 重复帧
    expect(upserts(a.events)).toHaveLength(afterFirst);
    await a.adapter.dispose();
  });

  it('★ 子会话 step.ended 用量并入父回合账，并按子代理自报模型分账', async () => {
    const listeners = new Map<string, (e: OpencodeSseEvent) => void>();
    const hub = {
      subscribe: (_d: string, sid: string, fn: (e: OpencodeSseEvent) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    } as never;
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();

    as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    as.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    // 子代理自报模型 + 逐步用量。
    listeners.get(CHILD)!(sse('session.model.selected', { sessionID: CHILD, model: { id: 'gpt-x', providerID: 'p1' } }));
    listeners.get(CHILD)!(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));

    as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    const usage = turnEnded(events)[0]!.usage!;
    // 子代理一步：input 500 + cacheRead 100 = 600 总上行（含缓存口径）。
    expect(usage.inputTokens).toBe(600);
    expect(usage.outputTokens).toBe(23);
    expect(usage.byModel?.some((m) => m.model === 'p1/gpt-x')).toBe(true);
    await adapter.dispose();
  });

  it('★ 父回合收尾后到达的子代理用量被**携带**：不进本回合账、不清算、取走即消费', async () => {
    const listeners = new Map<string, (e: OpencodeSseEvent) => void>();
    const hub = {
      subscribe: (_d: string, sid: string, fn: (e: OpencodeSseEvent) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    } as never;
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    as.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    as.onSse(sse('session.execution.succeeded', withSid()));
    await p; // 回合已收尾
    // 迟到的子代理用量（真机实测：后台子代理在父回合收尾后 20+ 秒才产出）：
    // ① 不能进本回合账（会被下回合 reset 清掉或错记进下一回合）；
    // ② 更**不能丢**（旧实现只发一行 log.warn，十万级 token 直接蒸发）——
    //    改为携带，由 SessionManager 冲进兜底台账（无 turnId 行，见该处注释）。
    listeners.get(CHILD)?.(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 9999, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }));
    // 本回合**一个 token 都没记**（父会话自己也没发逐步值）：这笔量必须完全不进本回合账，
    // 否则会被下回合 reset 清掉或错记进下一回合。（不用 `toBeLessThan` 之类的弱断言 ——
    // 那样「整笔也算进了本回合」的退化实现照样能过。）
    expect(turnEnded(events)[0]!.usage).toBeUndefined();
    const carried = adapter.takeBackgroundUsage();
    expect(carried?.inputTokens).toBe(9999);
    expect(carried?.apiCalls).toBe(1);
    // 取出即清空（幂等）：同一批量绝不能被冲两遍。
    expect(adapter.takeBackgroundUsage()).toBeUndefined();
    await adapter.dispose();
  });

  it('★ 携带池随 dispose 消失时如实记账：compatAudit 记 usage-dropped（不静默）', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const listeners = new Map<string, (e: OpencodeSseEvent) => void>();
    const hub = {
      subscribe: (_d: string, sid: string, fn: (e: OpencodeSseEvent) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    } as never;
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    as.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    listeners.get(CHILD)?.(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 4242, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }));
    // 未取走就 dispose（说明调用方的冲账路没接上）→ 必须留痕，用户能在诊断面板看到。
    await adapter.dispose();
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'usage-dropped', expect.stringContaining('in=4242'), expect.anything());
    auditSpy.mockRestore();
  });

  it('★ 子代理同一批量不双计：step.ended 之后等值的 usage.updated 差分不再入账', async () => {
    const listeners = new Map<string, (e: OpencodeSseEvent) => void>();
    const hub = {
      subscribe: (_d: string, sid: string, fn: (e: OpencodeSseEvent) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    } as never;
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'p1/m' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    as.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    const child = listeners.get(CHILD)!;
    // 真机实测形态：每步 step.ended 之后紧跟一条**等值**的 usage.updated（会话累计）。
    child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));
    child(sse('session.usage.updated', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));
    child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 700, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }));
    // 累计帧 = 两步之和（1200）；其差分 700 与第 2 步逐步值**完全重叠** —— 无闸门则计两遍。
    child(sse('session.usage.updated', { sessionID: CHILD, tokens: { input: 1200, output: 30, reasoning: 3, cache: { read: 100, write: 0 } } }));
    as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    const usage = turnEnded(events)[0]!.usage!;
    // 逐步值唯一正源：600（500+100）+ 700 = 1300；差分若也入账会是 2000。
    expect(usage.inputTokens).toBe(1300);
    expect(usage.apiCalls).toBe(2);
    await adapter.dispose();
  });

  it('★ 子代理只发累计帧（从不发 step.ended）时，差分兜底仍然入账', async () => {
    const listeners = new Map<string, (e: OpencodeSseEvent) => void>();
    const hub = {
      subscribe: (_d: string, sid: string, fn: (e: OpencodeSseEvent) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    } as never;
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'p1/m' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    as.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    const child = listeners.get(CHILD)!;
    child(sse('session.usage.updated', { sessionID: CHILD, tokens: { input: 400, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }));
    child(sse('session.usage.updated', { sessionID: CHILD, tokens: { input: 900, output: 25, reasoning: 0, cache: { read: 0, write: 0 } } }));
    as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    // 首帧只作基准；第二帧差分 500 入账（该子代理无逐步值，兜底必须生效）。
    expect(turnEnded(events)[0]!.usage?.inputTokens).toBe(500);
    await adapter.dispose();
  });

  it('★ 卡面 stats：子代理自身消耗写进 content.subagent.stats.totalTokens', async () => {
    const listeners = new Map<string, (e: OpencodeSseEvent) => void>();
    const hub = {
      subscribe: (_d: string, sid: string, fn: (e: OpencodeSseEvent) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    } as never;
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'p1/m' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', agent: 'explore' } })));
    as.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    const child = listeners.get(CHILD)!;
    child(sse('session.model.selected', { sessionID: CHILD, model: { id: 'gpt-x', providerID: 'p1' } }));
    child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));
    as.onSse(
      sse('session.tool.success', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'completed' }, content: [{ type: 'text', text: 'done' }] })),
    );
    as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    // 走**渲染层真实归约管线**取末卡：`subagent` 是整对象浅合并，agentType 的保活
    // 发生在 `mergeToolContent`（fold 期）—— 直接读原始事件会看不到它。
    let msgs: UnifiedMessage[] = [];
    for (const e of events) msgs = foldMessages(msgs, e);
    const card = msgs
      .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolKind === 'task')
      .at(-1)!;
    const sub = (card.content ?? {}).subagent as { model?: string; agentType?: string; stats?: { totalTokens?: number } } | undefined;
    // 卡面自身消耗 = 总上行 600（含缓存）+ 输出 23；agentType 由浅合并保活（不被本帧顶掉）。
    expect(sub?.stats?.totalTokens).toBe(623);
    expect(sub?.model).toBe('p1/gpt-x');
    expect(sub?.agentType).toBe('explore');
    // 刻意不写 totalToolUseCount：那是**工具调用**次数，本适配器只有 API 调用（step）数。
    expect((sub?.stats as Json | undefined)?.totalToolUseCount).toBeUndefined();
    await adapter.dispose();
  });

  it('★ 后台子代理走**子会话终态收卡**（真机路径）时同样带 stats 与 model', async () => {
    const listeners = new Map<string, (e: OpencodeSseEvent) => void>();
    const hub = {
      subscribe: (_d: string, sid: string, fn: (e: OpencodeSseEvent) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    } as never;
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'p1/m' }, hostStub, hub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    as.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', background: true, agent: 'explore' } })),
    );
    as.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    const child = listeners.get(CHILD)!;
    child(sse('session.model.selected', { sessionID: CHILD, model: { id: 'gpt-x', providerID: 'p1' } }));
    // 父回合先收尾，子代理用量随后到达（真机实测：晚 20+ 秒）——携带，不进本回合。
    as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));
    // 子会话终态 = 引擎自证子代理真的停了 → 后台卡在此收（真机走的就是这条路）。
    child(sse('session.execution.succeeded', { sessionID: CHILD }));

    let msgs: UnifiedMessage[] = [];
    for (const e of events) msgs = foldMessages(msgs, e);
    const card = msgs
      .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolKind === 'task')
      .at(-1)!;
    const sub = (card.content ?? {}).subagent as { model?: string; agentType?: string; stats?: { totalTokens?: number } } | undefined;
    expect(card.status).toBe('completed');
    expect(sub?.stats?.totalTokens).toBe(623); // 600 总上行（含缓存）+ 23 输出
    expect(sub?.model).toBe('p1/gpt-x');
    // 携带池同时拿到这笔（卡面与账单互不影响）。
    expect(adapter.takeBackgroundUsage()?.inputTokens).toBe(600);
    await adapter.dispose();
  });
});

describe('OpencodeAdapter resume 上下文水位补推（v2 端点）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ resume 后从 GET /api/session/{id} 的会话累计 tokens 补推一帧真实水位', async () => {
    const a = makeAdapter({
      // 路径必须与适配器实际持有的 sessionID 一致（此处 = S = 'ses_1'）。
      respond: (path) =>
        path === `/api/session/${S}`
          ? {
              body: JSON.stringify({
                data: { id: S, tokens: { input: 500, output: 10, reasoning: 5, cache: { read: 100, write: 0 } } },
              }),
            }
          : {},
    });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    await (a.adapter as unknown as { backfillContextUsage: () => Promise<void> }).backfillContextUsage();
    const frames = of(a.events, 'usage.update');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.used).toBe(615); // 500+10+5+100+0
    expect(a.calls.some((c) => c.path === `/api/session/${S}`)).toBe(true);
    await a.adapter.dispose();
  });

  it('★ 补拉失败静默降级：非 2xx 不抛错、无 usage.update', async () => {
    const a = makeAdapter({ respond: () => ({ ok: false, status: 500 }) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    await expect(
      (a.adapter as unknown as { backfillContextUsage: () => Promise<void> }).backfillContextUsage(),
    ).resolves.toBeUndefined();
    expect(of(a.events, 'usage.update')).toHaveLength(0);
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter v2 原生 steer（delivery:"steer" + inbox.delivered 回执）', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** 可控 fetch：返回一个手动 resolve 的响应，用来复刻「回执早于 POST 响应到达」。 */
  function deferredFetch(): { resolve: (body: string) => void; paths: string[] } {
    const paths: string[] = [];
    let release: (body: string) => void = () => undefined;
    const gate = new Promise<string>((r) => (release = r));
    vi.stubGlobal('fetch', (url: string) => {
      paths.push(String(url));
      return gate.then((body) => ({
        ok: true,
        status: 200,
        text: () => Promise.resolve(body),
        json: () => Promise.resolve(body ? JSON.parse(body) : undefined),
      }));
    });
    return { resolve: (body: string) => release(body), paths };
  }

  it('★ 409 = 该 id 此前已投递过 → 按已投递处理（返 true，绝不当拒绝去重发）', async () => {
    // 真机实证（v2.0.20）：同 id 重投必 409 `ConflictError: Prompt message ID conflicts
    // with an existing durable record`；id 命名空间**按项目(cwd)持久**（换会话复用同 id
    // 也 409），且与 id 格式无关、只与「是否用过」有关。
    // 最典型来路 = 上一次 steer 超时（`api()` 超时只断客户端 socket、服务端其实已入队）
    // 后的重试。若把 409 当「被拒绝」→ 调用方降级排队 → 同一段文本被再发一次。
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = makeAdapter({ respond: (path) => (path.includes('/prompt') ? { ok: false, status: 409 } : {}) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await expect(a.adapter.steer('补一句', undefined, 'q-dup')).resolves.toBe(true);
    // 已投递 ⇒ 不得记成「被拒绝」（否则诊断面板会把它当协议异常，掩盖真实拒绝）。
    expect(auditSpy).not.toHaveBeenCalledWith('opencode', 'rejected-method', expect.anything(), expect.stringContaining('409'));
    // 登记仍在：真正的确认照旧由 delivered 给出。
    a.as.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_q-dup' })));
    const confirms = of(a.events, 'steer.confirmed');
    expect(confirms).toHaveLength(1);
    expect(confirms[0]!.messageId).toBe('q-dup');
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });

  it('★ 无 id 的 409（异常冲突）仍如实记审计并返 false', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = makeAdapter({ respond: (path) => (path.includes('/prompt') ? { ok: false, status: 409 } : {}) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await expect(a.adapter.steer('补一句')).resolves.toBe(false);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'rejected-method', expect.stringContaining('delivery=steer'), expect.stringContaining('409'));
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });

  it('★ 锚点前置：`delivered` **早于** POST 响应到达也能当场确认（无需早到兜底容器）', async () => {
    const f = deferredFetch();
    const events: EngineEvent[] = [];
    const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'p1/m' }, hostStub, hubStub, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    (adapter as unknown as { sessionID: string }).sessionID = S;
    const p = as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();

    const steering = adapter.steer('补一句', undefined, 'q-early');
    await Promise.resolve();
    // 引擎的 delivered 先到 —— 此时 POST 响应**还没回来**。锚点前置的意义就在这：
    // inboxID 在发请求前就已知（`msg_` + 队列项 id），故此刻已能确认。
    as.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_q-early' })));
    const confirms = of(events, 'steer.confirmed');
    expect(confirms, '锚点已前置：无需等响应').toHaveLength(1);
    expect(confirms[0]!.messageId).toBe('q-early');

    f.resolve(JSON.stringify({ data: { id: 'msg_q-early' } }));
    await expect(steering).resolves.toBe(true);
    // 确认只发一次（响应落地不得重复补发）。
    expect(of(events, 'steer.confirmed')).toHaveLength(1);

    as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await adapter.dispose();
  });

  it('★ 回合收尾**不**清登记：引擎在收尾同批/下一回合起始才消费时，确认不丢', async () => {
    const a = makeAdapter({ respond: () => ({ body: JSON.stringify({ data: { id: 'msg_late' } }) }) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await a.adapter.steer('补一句', undefined, 'q-late');
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    // 收尾之后引擎才报「消费了」：`delivery:"steer"` 只在**下一个步边界** promote，
    // 收尾边缘投的那条会被留到下一轮 —— 若在 finishTurn 清登记，这次确认就永久丢失，
    // 回显只能退化成 60s 超时兜底（且 turnId 错记）。
    a.as.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_late' })));
    const confirms = of(a.events, 'steer.confirmed');
    expect(confirms).toHaveLength(1);
    expect(confirms[0]!.messageId).toBe('q-late');
    await a.adapter.dispose();
  });

  it('★ 失败分支如实落地：非 2xx / HTML 假 200 / 引擎降级 delivery 都返 false，缺 id 记审计', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    // ① 非 2xx（非 404）→ false + rejected-method 审计。注意只让 **prompt 路径**失败：
    //    全路径失败会让 ensureLive() 先炸，测的就不是这条分支了。
    const bad = makeAdapter({ respond: (path) => (path.includes('/prompt') ? { ok: false, status: 500 } : {}) });
    (bad.adapter as unknown as { sessionID: string }).sessionID = S;
    let bp = bad.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await expect(bad.adapter.steer('x', undefined, 'q1')).resolves.toBe(false);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'rejected-method', expect.stringContaining('delivery=steer'), expect.stringContaining('500'));
    bad.as.onSse(sse('session.execution.succeeded', withSid()));
    await bp;
    await bad.adapter.dispose();

    // ② HTTP 200 但正文是 SPA HTML（v2 对未注册路径的假成功）→ 绝不能当真注入。
    const html = makeAdapter({ respond: (path) => (path.includes('/prompt') ? { body: '<!doctype html><html></html>' } : {}) });
    (html.adapter as unknown as { sessionID: string }).sessionID = S;
    bp = html.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await expect(html.adapter.steer('x', undefined, 'q2')).resolves.toBe(false);
    // 该路径由 `api()` 统一记 protocol-mismatch（不重复记 rejected-method）。
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'protocol-mismatch', expect.stringContaining('/prompt'), expect.stringContaining('text/html'));
    html.as.onSse(sse('session.execution.succeeded', withSid()));
    await bp;
    await html.adapter.dispose();

    // ③ 引擎把 steer **降级成 queue**（回执 delivery 说了算）→ false，让调用方走队首降级。
    const downgraded = makeAdapter({ respond: () => ({ body: JSON.stringify({ data: { id: 'msg_q', delivery: 'queue' } }) }) });
    (downgraded.adapter as unknown as { sessionID: string }).sessionID = S;
    bp = downgraded.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await expect(downgraded.adapter.steer('x', undefined, 'q3')).resolves.toBe(false);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'protocol-mismatch', expect.stringContaining('delivery=steer'), expect.stringContaining('delivery=queue'));
    downgraded.as.onSse(sse('session.execution.succeeded', withSid()));
    await bp;
    await downgraded.adapter.dispose();

    // ④ **未给 id** 时（移动端本机项等）才可能协议漂移：200 但无 inbox id → 注入已成功
    //    （返 true），但确认会退化为 60s 超时，故必须留痕。
    const noId = makeAdapter({ respond: (path) => (path.includes('/prompt') ? { body: JSON.stringify({ data: {} }) } : {}) });
    (noId.adapter as unknown as { sessionID: string }).sessionID = S;
    bp = noId.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await expect(noId.adapter.steer('x')).resolves.toBe(true);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'protocol-mismatch', expect.stringContaining('delivery=steer'), expect.stringContaining('no inbox id'));
    noId.as.onSse(sse('session.execution.succeeded', withSid()));
    await bp;
    await noId.adapter.dispose();

    auditSpy.mockRestore();
  });

  it('★ 引擎**取消**该输入 → 消掉待确认并记审计（绝不冒充「已消费」）', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = makeAdapter({ respond: () => ({ body: JSON.stringify({ data: { id: 'msg_c' } }) }) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    await a.adapter.steer('补一句', undefined, 'q-cancel');
    a.as.onSse(sse('session.inbox.cancelled', withSid({ inboxID: 'msg_c' })));
    // 取消后即便再来 delivered 也不再确认（登记已消）。
    a.as.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_c' })));
    expect(of(a.events, 'steer.confirmed')).toHaveLength(0);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'rejected-method', expect.stringContaining('delivery=steer'), expect.stringContaining('未进入模型'));
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });

  it('★ 不是我们投的 inbox 取消 → 正常流量，不记账', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();
    a.as.onSse(sse('session.inbox.cancelled', withSid({ inboxID: 'someone-else' })));
    expect(auditSpy).not.toHaveBeenCalled();
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter v2 端点接线', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 中断走 …/interrupt（v1 是 /abort）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    await a.adapter.cancel();
    const call = a.calls.find((c) => c.path.includes('/interrupt'));
    expect(call?.path).toBe('/api/session/ses_1/interrupt');
    expect(call?.method).toBe('POST');
    await a.adapter.dispose();
  });

  it('★ fork 读 v2 信封 {data:{id}}（v1 是裸 {id}）', async () => {
    const a = makeAdapter({
      respond: (path) => (path.includes('/fork') ? { body: JSON.stringify({ data: { id: 'ses_forked' } }) } : {}),
    });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const r = await a.adapter.fork!();
    expect(r).toEqual({ engineSessionId: 'ses_forked' });
    expect(a.calls.find((c) => c.path.includes('/fork'))?.path).toBe('/api/session/ses_1/fork');
    await a.adapter.dispose();
  });

  it('★ 发送前同步会话级模型与 agent（v2 把它们移出 prompt body）', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    (a.adapter as unknown as { modelId: string }).modelId = 'prov/m1';
    (a.adapter as unknown as { boundGen: number }).boundGen = 1; // 跳过 ensureLive 重订阅
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'x' });
    await Promise.resolve();
    const sel = a.adapter as unknown as { syncSessionSelection: (e?: string) => Promise<void> };
    await sel.syncSessionSelection('high');
    const model = a.calls.find((c) => c.path.endsWith('/model'));
    expect(model?.path).toBe('/api/session/ses_1/model');
    expect(model?.body).toEqual({ model: { id: 'm1', providerID: 'prov', variant: 'high' } });
    const agent = a.calls.find((c) => c.path.endsWith('/agent'));
    expect(agent?.body).toEqual({ agent: 'build' });
    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('plan 模式 → 会话 agent = plan', async () => {
    const a = makeAdapter({ planMode: true });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const sel = a.adapter as unknown as { syncSessionSelection: (e?: string) => Promise<void> };
    await sel.syncSessionSelection();
    expect(a.calls.find((c) => c.path.endsWith('/agent'))?.body).toEqual({ agent: 'plan' });
    await a.adapter.dispose();
  });

  it('★ HTML 假成功防御：200 + text/html 时 ok=false（不当空数据吞掉）', async () => {
    const a = makeAdapter({ respond: () => ({ body: '<!doctype html>\n<html>…' }) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const api = a.adapter as unknown as { api: (p: string) => Promise<{ ok: boolean }> };
    const r = await api.api('/api/session');
    expect(r.ok).toBe(false);
    await a.adapter.dispose();
  });

  it('★ 额外目录预放行用 v2 的 permission 规则形状 {action,resource,effect}', async () => {
    const a = makeAdapter();
    const rules = (a.adapter as unknown as { extraDirRules: () => Json[] }).extraDirRules.call(
      Object.assign(a.adapter, { opts: { cwd: '.', extraDirs: ['D:\\other'] } }),
    );
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ action: 'external_directory', effect: 'allow' });
    expect(String(rules[0]!.resource)).toContain('D:/other');
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter 工具卡（v2 事件族）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('input.started 出 in_progress 卡；success 收 completed 并落结果全文', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    (a.adapter as unknown as { turnDone: unknown }).turnDone = () => undefined;
    const long = 'x'.repeat(40_000);
    a.as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call_r1', name: 'read' })));
    a.as.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_r1', input: { path: 'a.ts' } })));
    a.as.onSse(
      sse('session.tool.success', withSid({
        assistantMessageID: 'm1',
        id: 'call_r1',
        content: [{ type: 'text', text: long }],
        metadata: {},
      })),
    );
    const cards = upserts(a.events).filter((e) => e.toolCallId === 'call_r1');
    expect(cards[0]!.status).toBe('in_progress');
    expect(cards.at(-1)!.status).toBe('completed');
    // 数据层不截断（用户 2026-09-23 明确要求）：全文落卡。
    expect(cards.at(-1)!.content?.text).toHaveLength(40_000);
    await a.adapter.dispose();
  });

  it('tool.failed → failed 卡 + error 正文', async () => {
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    (a.adapter as unknown as { turnDone: unknown }).turnDone = () => undefined;
    a.as.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call_f1', name: 'shell' })));
    a.as.onSse(
      sse('session.tool.failed', withSid({
        assistantMessageID: 'm1',
        id: 'call_f1',
        error: { type: 'exit', message: '命令失败' },
      })),
    );
    const last = upserts(a.events).filter((e) => e.toolCallId === 'call_f1').at(-1)!;
    expect(last.status).toBe('failed');
    expect(last.content?.text).toBe('命令失败');
    await a.adapter.dispose();
  });
});

/**
 * 2026-10-01 真机实测审核揪出的三条「静默失效」回归锚点。
 *
 * 三者的共同形态：**代码看起来完全正确，但永不执行 / 留脏态 / 填不上值** ——
 * 单看实现读不出问题，只有把「事件真的长这样」钉进测试才防得住复发。
 */
describe('OpencodeAdapter v2 路由与压缩卡回归（真机实测形态）', () => {
  it('★ `form.created`（会话键嵌在 `data.form`）→ 弹模型提问卡 + awaiting（曾是死代码）', async () => {
    // 真机抓帧：`data` 顶层**只有 form**（`Object.keys(data) === ['form']`），
    // sessionID 在 `data.form.sessionID`。hub 的 sessionIdOf 只读顶层时该帧被判为
    // 「全局事件」→ 只投目录订阅者 → 本 case 永不执行 → **模型提问永不弹窗**、
    // 回合挂到 30 分钟看门狗（审核实测确认，本会话已修 sessionIdOf）。
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();

    a.as.onSse(
      sse('form.created', {
        form: {
          id: 'frm-1',
          sessionID: S,
          title: '选一个',
          fields: [{ label: '你更喜欢？', options: [{ value: 'cat', label: '猫' }] }],
        },
      }),
    );

    const q = of(a.events, 'permission.request');
    expect(q).toHaveLength(1);
    expect(q[0]!.isQuestion).toBe(true);
    expect(q[0]!.requestId).toBe('frm-1');
    expect(q[0]!.body).toContain('你更喜欢？');
    expect(q[0]!.options?.map((o) => o.optionId)).toEqual(['cat']);
    expect(of(a.events, 'session.status').some((e) => e.status === 'awaiting')).toBe(true);

    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('★ 子会话 `session.created` 经目录通道到达 → 卡面 model 徽标有源（不再恒空）', async () => {
    // 真机实测：子会话模型**只出现在 `session.created`**（`session.model.selected` 只对父
    // 会话发过），而该帧 `data.sessionID` 是**子会话 id** → hub 按会话键派发，父 adapter
    // 只订阅父 id ⇒ 父侧收不到 → `childModels` 填不上 → 卡面 `model` 恒空。
    // 修法：目录通道上补收 `parentID === 本会话` 的 announce。
    const a = makeAdapter();
    (a.adapter as unknown as { sessionID: string }).sessionID = S;

    a.as.onDirEvent(
      sse('session.created', {
        sessionID: 'child-1',
        parentID: S,
        agent: 'explore',
        model: { providerID: 'p1', modelID: 'm1' },
      }),
    );
    expect(a.as.childModels.get('child-1')).toBe('p1/m1');

    // 别会话的子会话 announce 不得串进本适配器（目录级通道是广播的）。
    a.as.onDirEvent(
      sse('session.created', { sessionID: 'child-x', parentID: 'other', model: { providerID: 'p1', modelID: 'm1' } }),
    );
    expect(a.as.childModels.has('child-x')).toBe(false);

    await a.adapter.dispose();
  });

  it('★ `compact()` + 引擎 `compaction.started` → 只建一张卡，收尾闭合同一张（无孤儿）', async () => {
    // 真机实测：`compact()` 先发 `compact-<t1>`，引擎 `started` 又建 `compact-<t2>` 并覆盖
    // `compactionCardId`，收尾只认 t2 → **t1 永久 in_progress**（连做两次压缩孤儿 2 张）。
    const a = makeAdapter({ respond: (path) => (path.includes('/compact') ? { ok: true, body: '{}' } : {}) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();

    await a.adapter.compact();
    const started = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(started).toHaveLength(1);
    const cardId = started[0]!.toolCallId;

    // 引擎的 started 到达：复用本端卡，不另建。
    a.as.onSse(sse('session.compaction.started', withSid()));
    expect(upserts(a.events).filter((e) => e.toolKind === 'compact')).toHaveLength(1);

    a.as.onSse(sse('session.compaction.ended', withSid()));
    const cards = upserts(a.events).filter((e) => e.toolKind === 'compact');
    const done = cards.at(-1)!;
    expect(done.toolCallId).toBe(cardId); // 收尾闭合的就是起跑那张 → 无孤儿
    expect(done.status).toBe('completed');

    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('★ 压缩收尾即清态：引擎**自发**压缩（未经 `compact()`）仍会建卡', async () => {
    // 修孤儿卡不能把自发压缩的卡一起修没：若 `compactionCardId` 收尾后不清，下一次
    // 引擎自发压缩会命中「已有在跑卡」守卫而永不建卡（自动压缩全程无提示）。
    const a = makeAdapter({ respond: (path) => (path.includes('/compact') ? { ok: true, body: '{}' } : {}) });
    (a.adapter as unknown as { sessionID: string }).sessionID = S;
    const p = a.as.runTurn('/api/session/ses_1/prompt', { text: 'hi' });
    await Promise.resolve();

    await a.adapter.compact();
    a.as.onSse(sse('session.compaction.ended', withSid()));
    const afterFirst = upserts(a.events).filter((e) => e.toolKind === 'compact').length;

    // 引擎自发压缩（没有本端 compact() 起跑帧）。
    a.as.onSse(sse('session.compaction.started', withSid()));
    const cards = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(cards.length).toBe(afterFirst + 1);
    expect(cards.at(-1)!.status).toBe('in_progress');

    a.as.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });
});
