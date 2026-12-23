/**
 * OpencodeAdapter 单测（**v2 协议**）。
 *
 * 2026-09-30 v1→v2 替换后整册重写：v1 的事件族（`message.updated` /
 * `message.part.updated` 全量快照）在 v2 已不在客户端实际收到的事件清单里，
 * 故原有用例的**驱动方式**全部失效 —— 但其中编码的**契约**（回合收尾唯一真源、
 * POST 通道静默、认领式收卡、逐步用量累计、子代理转录、压缩卡成对）一条不丢，
 * 逐条改用 v2 事件族重述。
 *
 * 经 `test/helpers/engineCompatibility/adapterTestSeams` 的零旁路假 host/hub
 * 启动真实 OpencodeAdapter（不 spawn server），通过公共 API 与 SSE 订阅注入帧流。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, McpServerEntry, OpencodeCatalog, UnifiedMessage } from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import { foldMessages } from '@shared/messageFold';
import { resolveVisiblePlan } from '@shared/planVisibility';
import { SessionMcpRouter } from '../mcp/SessionMcpRouter';
import { OpencodeAdapter, type OpencodeEventHubLike } from './OpencodeAdapter';
import { buildOpencodeReadOnlyRules, type OpencodePermissionRule } from './subagentConfig';
import { resolveNativeDocumentExtensions } from '../documentPolicy';
import type { OpencodeSseEvent } from './OpencodeEventHub';
import {
  createFakeOpencodeSession,
  type FakeOpencodeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

const S = 'ses_1';
const withSid = (data: Json = {}): Json => ({ sessionID: S, ...data });

/** v2 事件构造：信封是 `{type, data}`（会话键在 `data.sessionID`）。 */
const sse = (type: string, data: Json = {}): OpencodeSseEvent =>
  ({ id: 'evt_x', created: Date.now(), type, data } as OpencodeSseEvent);

const flushMicrotasks = async (rounds = 20): Promise<void> => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

type ParsedHttpCall = { path: string; method: string; body: unknown };

interface TestOpencodeAdapter {
  adapter: OpencodeAdapter;
  session: FakeOpencodeSession;
  events: EngineEvent[];
  calls: ParsedHttpCall[];
  headerDirs: Array<string | undefined>;
  ensureDirs: Array<string | undefined>;
  onSse: (evt: OpencodeSseEvent) => void;
  onDirEvent: (evt: OpencodeSseEvent) => void;
}

/**
 * 构造并启动 OpencodeAdapter + 捕获出站 HTTP 请求（默认已完成 `start()`）。
 *
 * ⚠ 缺省仅在 `start()` 完成后才把响应路由给 `opts.respond`，避免全路径 500 / 409
 * 的用例把启动期 `POST /api/session` 一并打挂（需要测试 `start()` 本身时设
 * `deferredStart: true` 或 `respondDuringStart: true`）。
 */
async function makeAdapter(opts?: {
  unattended?: boolean;
  permissionMode?: 'default' | 'auto' | 'yolo';
  planMode?: boolean;
  cwd?: string;
  modelId?: string;
  turnTimeoutMin?: number;
  extraDirs?: string[];
  resumeSessionId?: string;
  quietResumeFallback?: boolean;
  catalog?: OpencodeCatalog;
  onSseTap?: (event: { type: string; data: Json }) => void;
  deferredStart?: boolean;
  respondDuringStart?: boolean;
  respond?: (
    path: string,
    body?: Json,
  ) =>
    | { ok?: boolean; status?: number; body?: string }
    | Promise<{ ok?: boolean; status?: number; body?: string } | undefined>
    | undefined;
  onFetch?: (path: string, init?: RequestInit) => Promise<Response> | undefined;
}): Promise<TestOpencodeAdapter> {
  let started = Boolean(opts?.respondDuringStart);
  const session = createFakeOpencodeSession({
    sessionID: S,
    cwd: opts?.cwd ?? '.',
    modelId: opts?.modelId ?? '',
    unattended: opts?.unattended,
    permissionMode: opts?.permissionMode,
    planMode: opts?.planMode,
    turnTimeoutMin: opts?.turnTimeoutMin ?? 0,
    extraDirs: opts?.extraDirs,
    resumeSessionId: opts?.resumeSessionId,
    quietResumeFallback: opts?.quietResumeFallback,
    catalog: opts?.catalog,
    onSseTap: opts?.onSseTap,
    respond: opts?.respond
      ? (path, body) => (started ? opts.respond!(path, body) : undefined)
      : undefined,
    onFetch: opts?.onFetch ? (path, init) => (started ? opts.onFetch!(path, init) : undefined) : undefined,
  });
  if (!opts?.deferredStart) {
    await session.start();
    started = true;
    session.events.length = 0;
    session.calls.length = 0;
    session.headerDirs.length = 0;
    session.ensureDirs.length = 0;
  }
  const routeSse = (evt: OpencodeSseEvent): void => {
    const d = evt.data;
    const form = d.form as Json | undefined;
    const targetSid =
      typeof d.sessionID === 'string'
        ? d.sessionID
        : typeof form?.sessionID === 'string'
          ? form.sessionID
          : S;
    session.pushSse(evt.type, d, targetSid);
  };
  return {
    adapter: session.adapter,
    session,
    events: session.events,
    get calls(): ParsedHttpCall[] {
      return session.calls.map((c) => ({
        path: c.path,
        method: c.method,
        body: c.body ? (JSON.parse(c.body) as unknown) : undefined,
      }));
    },
    headerDirs: session.headerDirs,
    ensureDirs: session.ensureDirs,
    onSse: routeSse,
    onDirEvent: (evt) => session.pushDirSse(evt.type, evt.data),
  };
}

/** 经公共 `adapter.prompt()` 启动一轮在途回合，并返回可等待收尾的句柄。 */
async function startTurn(
  a: TestOpencodeAdapter,
  text = 'hi',
  attachments?: string[],
  effort?: string,
): Promise<{ done: Promise<void> }> {
  const before = a.events.filter((e) => e.type === 'turn.started').length;
  const done = a.adapter.prompt(text, attachments, effort);
  for (let i = 0; i < 40; i++) {
    if (a.events.filter((e) => e.type === 'turn.started').length > before) break;
    await Promise.resolve();
  }
  return { done };
}

const of = <T extends EngineEvent['type']>(events: EngineEvent[], t: T) =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === t);

const perms = (events: EngineEvent[]) => of(events, 'permission.request');
const upserts = (events: EngineEvent[]) => of(events, 'tool.upsert');
const bgStatus = (events: EngineEvent[]) => of(events, 'background.status');
const turnEnded = (events: EngineEvent[]) => of(events, 'turn.ended');

describe('OpencodeAdapter v2 信封与事件路由', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('回合收尾唯一真源 = session.execution.succeeded（v2 无 session.idle）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.text.delta', withSid({ assistantMessageID: 'm1', ordinal: 0, delta: 'hello' })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    expect(of(a.events, 'text.delta').map((e) => e.text)).toEqual(['hello']);
    const end = turnEnded(a.events);
    expect(end).toHaveLength(1);
    expect(end[0]!.stopReason).toBe('end_turn');
    await a.adapter.dispose();
  });

  it('★ 废弃的 session.idle 不驱动收尾，只落兼容审计（v2 全仓无发布点）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.idle', withSid()));
    // 回合**未**收尾（没有 turn.ended）：idle 不再拥有收尾权。
    expect(turnEnded(a.events)).toHaveLength(0);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    expect(turnEnded(a.events)).toHaveLength(1);
    await a.adapter.dispose();
  });

  it('execution.failed → error 事件 + 回合以 error 收尾', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.execution.failed', withSid({ error: { type: 'provider.quota', message: '余额不足', status: 402 } })));
    await done;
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
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(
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
    await done;
    const errs = of(a.events, 'error');
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({
      source: 'provider',
      code: 'invalid_request_error',
      status: 400,
    });
    const rawText = typeof errs[0]!.raw === 'string' ? errs[0]!.raw : errs[0]!.raw?.text;
    expect(rawText).toContain('temperature must be <= 2');
    // 脱敏：URL query 里的 key 不得原样出现（红线）
    expect(rawText).not.toContain('sk-live-secret');
    await a.adapter.dispose();
  });

  it('execution.failed：无 response.body 时不带 raw（绝大多数错误没有响应体）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.execution.failed', withSid({ error: { type: 'provider.error', message: 'boom' } })));
    await done;
    const errs = of(a.events, 'error');
    expect(errs).toHaveLength(1);
    expect(errs[0]!.raw).toBeUndefined();
    // status 缺失时也不带该字段（卡面不出现「HTTP undefined」）
    expect(errs[0]!.status).toBeUndefined();
    await a.adapter.dispose();
  });

  it('★ 主动中止后 execution.failed 不落供应商错误卡（stop 提示由 turn.ended 统一呈现）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    await a.adapter.cancel();
    a.onSse(sse('session.execution.failed', withSid({ error: { type: 'aborted', message: 'Aborted' } })));
    await done;
    expect(of(a.events, 'error')).toHaveLength(0);
    expect(turnEnded(a.events)[0]!.stopReason).toBe('cancelled');
    await a.adapter.dispose();
  });

  /**
   * 引擎内重试（`session.retry.scheduled`）**不是回合失败**：投影成 turn.retry.*
   * 状态，绝不产错误卡。
   *
   * 回归背景（2026-10-25 实测）：qoder 代理在 10605 门控关闭时每 600s 回一次
   * 429，opencode 每轮重试都发这个事件 —— 旧实现每轮 emit 一张红卡，长排队时
   * 消息流每 10 分钟多一张「上游重试中」。omp 的同类事件走 turn.retry.scheduled
   * （状态条），dsh/claude 只发一条公告，故本用例锁住「OC 不再产错误卡」。
   */
  it('★ session.retry.scheduled → turn.retry.scheduled（零错误卡），step.started 结算 recovered', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    const at = Date.now() + 30_000;
    a.onSse(
      sse(
        'session.retry.scheduled',
        withSid({
          assistantMessageID: 'm1',
          attempt: 2,
          at,
          error: {
            type: 'provider.rate-limit',
            message: 'upstream queue wait exceeded hard budget; ticket preserved for 300s',
          },
        }),
      ),
    );
    // 关键断言：**零错误卡**（旧实现这里会是 1 条 error）
    expect(of(a.events, 'error')).toHaveLength(0);
    const scheduled = of(a.events, 'turn.retry.scheduled');
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({
      attempt: 2,
      nextAt: at,
      message: 'upstream queue wait exceeded hard budget; ticket preserved for 300s',
    });
    expect(scheduled[0]!.maxAttempts).toBeGreaterThanOrEqual(2);
    // 引擎重新产出步骤 = 重试成功
    a.onSse(sse('session.step.started', withSid({ assistantMessageID: 'm1' })));
    expect(of(a.events, 'turn.retry.recovered')).toHaveLength(1);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    // 恢复事件只发一次（execution.succeeded 的结算幂等）
    expect(of(a.events, 'turn.retry.recovered')).toHaveLength(1);
    expect(turnEnded(a.events)[0]!.stopReason).toBe('end_turn');
    await a.adapter.dispose();
  });

  it('★ 重试耗尽：execution.failed 落一张错误卡 + exhausted 脚注（顺序：卡先、脚注后）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(
      sse(
        'session.retry.scheduled',
        withSid({
          assistantMessageID: 'm1',
          attempt: 5,
          at: Date.now() + 10_000,
          error: { type: 'provider.rate-limit', message: 'still queued' },
        }),
      ),
    );
    a.onSse(
      sse(
        'session.execution.failed',
        withSid({ error: { type: 'provider.rate-limit', message: 'queue wait exceeded hard budget' } }),
      ),
    );
    await done;
    expect(of(a.events, 'error')).toHaveLength(1);
    const exhausted = of(a.events, 'turn.retry.exhausted');
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toMatchObject({ attempts: 5 });
    const types = a.events.map((e) => e.type);
    expect(types.lastIndexOf('error')).toBeLessThan(types.lastIndexOf('turn.retry.exhausted'));
    expect(turnEnded(a.events)[0]!.stopReason).toBe('error');
    await a.adapter.dispose();
  });

  it('★ 增量式正文：v2 的 delta 直接转发，不再需要按 partID 自算', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    for (const d of ['A', 'B', 'C']) {
      a.onSse(sse('session.text.delta', withSid({ assistantMessageID: 'm1', ordinal: 0, delta: d })));
    }
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    expect(of(a.events, 'text.delta').map((e) => e.text)).toEqual(['A', 'B', 'C']);
    await a.adapter.dispose();
  });

  it('推理 delta → thinking.delta', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.reasoning.delta', withSid({ assistantMessageID: 'm1', ordinal: 0, delta: '想一下' })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    expect(of(a.events, 'thinking.delta').map((e) => e.text)).toEqual(['想一下']);
    await a.adapter.dispose();
  });

  it('未知事件进兼容审计（版本漂移防御）；已知目录事件静默', async () => {
    const a = await makeAdapter();
    a.onSse(sse('model.updated', {})); // 已知 → 静默
    a.onSse(sse('some.brand.new.event', {})); // 未知 → 审计
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter 会话目录漂移（session.moved）', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function makeMoveAdapter(cwd: string, respond?: (path: string) => { body?: string } | undefined) {
    return makeAdapter({ cwd, respond });
  }

  it('★ session.moved → currentDirectory/meta.cwd/engineSessionCwd 同步，后续位置级请求带新目录头', async () => {
    const a = await makeMoveAdapter('/tmp/old');
    a.onSse(sse('session.moved', withSid({ location: { directory: '/tmp/new' }, projectID: 'p' })));

    const meta = of(a.events, 'session.meta').at(-1);
    expect(meta?.patch).toMatchObject({ cwd: '/tmp/new', engineSessionCwd: '/tmp/new' });

    // 位置级端点（命令清单）必须改用新目录头；会话级端点由服务端按 session 路由。
    a.onDirEvent(sse('command.updated'));
    await flushMicrotasks();
    expect(a.headerDirs.at(-1)).toBe('/tmp/new');
    await a.adapter.dispose();
  });

  it('★ 同目录（尾斜杠/./ 差异）不误报移动', async () => {
    const a = await makeMoveAdapter('/tmp/repo');
    a.onSse(sse('session.moved', withSid({ location: { directory: '/tmp/./repo/' }, projectID: 'p' })));

    expect(of(a.events, 'session.meta')).toHaveLength(0);
    a.onDirEvent(sse('command.updated'));
    await flushMicrotasks();
    expect(a.headerDirs.at(-1)).toBe('/tmp/repo');
    await a.adapter.dispose();
  });

  it('★ ensureLive 换代对账：GET session 的 location 与本地不同 → 同步目录', async () => {
    const a = await makeMoveAdapter('/tmp/old', (path) =>
      path === '/api/session/ses_1'
        ? { body: JSON.stringify({ data: { id: 'ses_1', location: { directory: '/tmp/new' } } }) }
        : undefined,
    );
    // 抬高 host.gen（boundGen=1, host.gen=2）→ 走换代对账分支（真实场景：serve 崩溃重启）。
    a.session.setGen(2);

    const { done } = await startTurn(a);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;

    const meta = of(a.events, 'session.meta').at(-1);
    expect(meta?.patch).toMatchObject({ cwd: '/tmp/new', engineSessionCwd: '/tmp/new' });
    a.onDirEvent(sse('command.updated'));
    await flushMicrotasks();
    expect(a.headerDirs.at(-1)).toBe('/tmp/new');
    await a.adapter.dispose();
  });

  it('★ ensureLive 同代次也对账（防 SSE 断线窗口丢 session.moved）', async () => {
    const a = await makeMoveAdapter('/tmp/old', (path) =>
      path === '/api/session/ses_1'
        ? { body: JSON.stringify({ data: { id: 'ses_1', location: { directory: '/tmp/new' } } }) }
        : undefined,
    );

    const { done } = await startTurn(a);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;

    a.onDirEvent(sse('command.updated'));
    await flushMicrotasks();
    expect(a.headerDirs.at(-1)).toBe('/tmp/new');
    await a.adapter.dispose();
  });
});

/**
 * B 案（`experimental.todo` 读回）的 `/api/config` 目录路由必须由适配器接线：
 * `host.ensure(config?, directory?)` 的第二实参就是 `x-opencode-directory`。
 * 不传时 host 永远读 server cwd（userData）的 effective —— 项目级
 * `opencode.json` 的显式 `todo:false` 会被当成 unset 并注入 true 覆盖。
 */
describe('OpencodeAdapter B 案目录路由（host.ensure 第二实参 = 当前会话目录）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 启动与 ensureLive 都传 currentDirectory（项目级 config 才读得到）', async () => {
    const a = await makeAdapter({ cwd: '/tmp/ws-a' });
    expect(a.session.ensureDirs).toHaveLength(0);
    await a.adapter.dispose();

    // 重新建一个 deferredStart 实例以精准观察启动期 + prompt 期两次 host.ensure 传参。
    const b = await makeAdapter({ cwd: '/tmp/ws-a', deferredStart: true });
    await b.adapter.start();
    expect(b.ensureDirs).toEqual(['/tmp/ws-a']);

    // 引擎把会话搬到 worktree（session.moved）后，prompt 前的 ensureLive 必须传新目录。
    b.onSse(sse('session.moved', withSid({ location: { directory: '/tmp/ws-b' }, projectID: 'p' })));
    const { done } = await startTurn(b);
    b.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    expect(b.ensureDirs).toEqual(['/tmp/ws-a', '/tmp/ws-b']);
    await b.adapter.dispose();
  });
});

describe('OpencodeAdapter v2 权限面', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('permission.asked（v2 形状）→ 卡片；action 作标题、resources 列正文', async () => {
    const a = await makeAdapter();
    a.onSse(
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
    const a = await makeAdapter();
    a.onSse(sse('permission.asked', withSid({ id: 'per_1', action: 'write', resources: ['a.ts'] })));
    void a.adapter.answerPermission('per_1', 'always');
    const reply = a.calls.find((c) => c.path.includes('/permission/'));
    expect(reply?.path).toBe('/api/session/ses_1/permission/per_1/reply');
    expect(reply?.method).toBe('POST');
    expect(reply?.body).toEqual({ decision: 'always' });
    expect(of(a.events, 'permission.resolved')).toHaveLength(1);
    await a.adapter.dispose();
  });

  it('auto 档自动应答（once）；yolo 档 always', async () => {
    const auto = await makeAdapter({ permissionMode: 'auto' });
    auto.onSse(sse('permission.asked', withSid({ id: 'per_a', action: 'write', resources: [] })));
    expect(auto.calls.find((c) => c.path.includes('/permission/'))?.body).toEqual({ decision: 'once' });
    expect(perms(auto.events)).toHaveLength(0); // 不出卡
    await auto.adapter.dispose();

    const yolo = await makeAdapter({ permissionMode: 'yolo' });
    yolo.onSse(sse('permission.asked', withSid({ id: 'per_b', action: 'write', resources: [] })));
    expect(yolo.calls.find((c) => c.path.includes('/permission/'))?.body).toEqual({ decision: 'always' });
    await yolo.adapter.dispose();
  });
});

/**
 * v2 表单面（替代 v1 `/question`）—— **帧形状全部取自真机**。
 *
 * 为什么整块重写：旧夹具用的是**编造的假形状**（字段带 `label`、无 `type`、
 * `form.created` 不带 `sessionID`），而真机 `Form.Info` 里根本没有 `label` ——
 * 题干在 `description`、`title` 是 header、选项 id 是 `value`。假夹具正是
 * 「`answerForm` 硬编码保留键 `value` 提交」这个 P0 缺陷能在单测里全绿的根源：
 * 服务端 `validateAnswer` 对未知键回 400 `Unknown form field: value`，
 * 而单测只看「有没有发出 POST」。
 *
 * 真机依据（opencode v2.0.22，探针 `scripts/probe-opencode-form.mjs`）：
 *   · `POST …/form/{id}/reply` body `{answer:{q0:"方案 A"}}` → 204
 *   · 同一表单 body `{answer:{value:"方案 A"}}` → 400 `Unknown form field: value`
 *   · `DELETE …/form/{id}` → 204 且发 `form.cancelled`
 *   · question 工具建的表单：`key:"q"+i`、`title:header`、`description:question`、
 *     `type: multiple?"multiselect":"string"`、`custom:true`
 */
describe('OpencodeAdapter v2 表单面（真机 Form 形状）', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** question 工具建的字段（`tool/plugin/question.ts` 的 `toField`）。 */
  const qField = (
    i: number,
    question: string,
    opts: Array<{ value: string; label: string; description?: string }>,
    extra?: { header?: string; multiple?: boolean },
  ): Json => ({
    key: `q${i}`,
    title: extra?.header ?? `Q${i + 1}`,
    description: question,
    type: extra?.multiple ? 'multiselect' : 'string',
    options: opts,
    custom: true,
  });

  const created = (formId: string, fields: Json[], title = 'Questions'): OpencodeSseEvent =>
    sse('form.created', { form: { id: formId, sessionID: S, title, fields } });

  /** 提交是异步的（`await api()` 含 fetch + text 两跳），排空微任务队列后再断言。
   *  轮数取足：台账缺失兜底那条路要**串行**走完 GET 与 POST 两次 `api()`。 */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  };

  it('★ form.created → 题干取 description、title 是 header 进正文、选项 optionId 用 value', async () => {
    const a = await makeAdapter();
    a.onSse(
      created('frm_1', [
        qField(0, '是否需要命令面板？', [{ value: 'no', label: '暂不做', description: '保持现状' }], { header: '范围' }),
      ]),
    );
    const cards = perms(a.events);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      requestId: 'frm_1#0',
      isQuestion: true,
      // 真机题干在 description（question.question），title 只是 header 短标签。
      // 旧实现读 `f.label ?? f.title`（label 真机不存在）→ 卡面显示 "Questions"。
      title: '是否需要命令面板？',
      canBack: false,
    });
    expect(cards[0]!.body).toContain('范围');
    expect(cards[0]!.body).toContain('暂不做 — 保持现状');
    // optionId 必须是 value（服务端 validateField 的白名单）；name 才是 label。
    expect(cards[0]!.options.map((o) => o.optionId)).toEqual(['no', 'skip']);
    expect(cards[0]!.options.map((o) => o.name)).toEqual(['暂不做', '跳过']);
    // 跳过项必须是 reject 类（渲染层据此移出列表、渲染成右下角 Skip 按钮）。
    expect(cards[0]!.options.at(-1)!.kind).toBe('reject_once');
    expect(of(a.events, 'session.status').some((e) => e.status === 'awaiting')).toBe(true);
    await a.adapter.dispose();
  });

  it('★ 单选作答按服务端字段 key 提交（q0），**绝不用保留键 value**', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_1', [qField(0, '选哪个？', [{ value: '方案 A', label: '方案 A' }])]));
    await a.adapter.answerPermission('frm_1#0', '方案 A');
    await settle();
    const reply = a.calls.find((c) => c.path.includes('/form/frm_1/reply'));
    expect(reply?.path).toBe('/api/session/ses_1/form/frm_1/reply');
    // 真机 400 的原始形态是 `{"answer":{"value":"方案 A"}}` → `Unknown form field: value`。
    expect(reply?.body).toEqual({ answer: { q0: '方案 A' } });
    expect(of(a.events, 'permission.resolved')).toHaveLength(1);
    await a.adapter.dispose();
  });

  it('★ 多问逐问推进：q0 作答后出 q1 卡（canBack），收齐后**一次性**提交两份答案', async () => {
    const a = await makeAdapter();
    a.onSse(
      created('frm_m', [
        qField(0, '第一问', [{ value: 'a', label: 'A' }]),
        qField(1, '第二问', [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }]),
      ]),
    );
    // 逐问出卡：多问表单只出第 1 张（旧实现把两问选项拍平进同一张卡 = 语义丢失）。
    let cards = perms(a.events);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.requestId).toBe('frm_m#0');
    expect(cards[0]!.title).toBe('(1/2) 第一问');
    expect(cards[0]!.options.map((o) => o.optionId)).toEqual(['a', 'skip']);

    await a.adapter.answerPermission('frm_m#0', 'a');
    await settle();
    // 第 2 问出卡：**新 requestId**、可回上一题、选项只含本问自己的。
    cards = perms(a.events);
    expect(cards).toHaveLength(2);
    expect(cards[1]!.requestId).toBe('frm_m#1');
    expect(cards[1]!.title).toBe('(2/2) 第二问');
    expect(cards[1]!.canBack).toBe(true);
    expect(cards[1]!.options.map((o) => o.optionId)).toEqual(['x', 'y', 'skip']);
    // 中途不发提交（收齐才提交）。
    expect(a.calls.some((c) => c.path.includes('/reply'))).toBe(false);

    await a.adapter.answerPermission('frm_m#1', 'y');
    await settle();
    const reply = a.calls.find((c) => c.path.includes('/form/frm_m/reply'));
    // 一次性提交完整 answer 记录（键 = 各问的服务端字段 key）。
    expect(reply?.body).toEqual({ answer: { q0: 'a', q1: 'y' } });
    expect(of(a.events, 'permission.resolved').map((e) => e.requestId)).toEqual(['frm_m#0', 'frm_m#1']);
    await a.adapter.dispose();
  });

  it('★ `__back__` 回切上一题：收当前卡 + 重出前题，**绝不把 __back__ 当答案提交**', async () => {
    const a = await makeAdapter();
    a.onSse(
      created('frm_b', [
        qField(0, '第一问', [{ value: 'a', label: 'A' }]),
        qField(1, '第二问', [{ value: 'x', label: 'X' }]),
      ]),
    );
    await a.adapter.answerPermission('frm_b#0', 'a');
    await settle();
    await a.adapter.answerPermission('frm_b#1', ASK_BACK_OPTION_ID);
    await settle();
    // 回切：当前卡被收掉（不带 optionId → 前端按取消收卡），前题**同 requestId** 重出。
    const cards = perms(a.events);
    expect(cards.at(-1)!.requestId).toBe('frm_b#0');
    expect(cards.at(-1)!.title).toBe('(1/2) 第一问');
    expect(of(a.events, 'permission.resolved').map((e) => e.requestId)).toEqual(['frm_b#0', 'frm_b#1']);
    // 关键：`__back__` 绝不能进 answer（它会命中 `Unknown form field: __back__` 或
    // 被当字面答案写进字段）。
    expect(JSON.stringify(a.calls.map((c) => c.body))).not.toContain('__back__');
    // 改答后重新收齐 → 用**改后**的值提交。
    await a.adapter.answerPermission('frm_b#0', 'a2');
    await settle();
    await a.adapter.answerPermission('frm_b#1', 'x');
    await settle();
    expect(a.calls.find((c) => c.path.includes('/form/frm_b/reply'))?.body).toEqual({ answer: { q0: 'a2', q1: 'x' } });
    await a.adapter.dispose();
  });

  it('★ 多选（type=multiselect）提交字符串数组，且卡带 multiSelect', async () => {
    const a = await makeAdapter();
    a.onSse(
      created('frm_ms', [
        qField(0, '选哪些？', [{ value: 'X', label: 'X' }, { value: 'Y', label: 'Y' }], { multiple: true }),
      ]),
    );
    const card = perms(a.events)[0]!;
    expect(card.multiSelect).toBe(true);
    await a.adapter.answerPermission('frm_ms#0', ['X', 'Y']);
    await settle();
    // 服务端 `validateField` 对 multiselect 要求字符串数组（标量报 `Expected string array`）。
    expect(a.calls.find((c) => c.path.includes('/form/frm_ms/reply'))?.body).toEqual({ answer: { q0: ['X', 'Y'] } });
    await a.adapter.dispose();
  });

  it('★ 纯自由文本作答（只给 note）走 reply 而非 DELETE —— 取消判据只认「两者皆无」', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_note', [qField(0, '选哪个？', [{ value: 'a', label: 'A' }])]));
    await a.adapter.answerPermission('frm_note#0', undefined, '我的自定义回答');
    await settle();
    // 事故形态（2026-10-01）：旧实现按 `optionId === undefined` 判取消 → 这里会发出
    // DELETE，用户敲的自由文本被静默丢弃、引擎收到「用户取消」。
    expect(a.calls.some((c) => c.method === 'DELETE')).toBe(false);
    // question 工具的字段是 `custom:true` → 任意字符串合法，直接作 string 提交。
    expect(a.calls.find((c) => c.path.includes('/form/frm_note/reply'))?.body).toEqual({
      answer: { q0: '我的自定义回答' },
    });
    // resolved 必须带 note（前端据此定格为 `Other: 原文`）。
    expect(of(a.events, 'permission.resolved')[0]).toMatchObject({ requestId: 'frm_note#0', note: '我的自定义回答' });
    await a.adapter.dispose();
  });

  it('★ note 独占答案：note 与 optionId 同时非空时以 note 为准（跨引擎统一契约）', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_both', [qField(0, '选哪个？', [{ value: 'a', label: 'A' }])]));
    await a.adapter.answerPermission('frm_both#0', 'a', '我自己写的');
    await settle();
    expect(a.calls.find((c) => c.path.includes('/form/frm_both/reply'))?.body).toEqual({ answer: { q0: '我自己写的' } });
    await a.adapter.dispose();
  });

  it('★ 跳过 = 提交空 answer {}（模型侧 Unanswered，步骤不终止），**不编造选项值**', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_skip', [qField(0, '选哪个？', [{ value: 'a', label: 'A' }])]));
    await a.adapter.answerPermission('frm_skip#0', 'skip');
    await settle();
    // 服务端 `validateAnswer` 对 undefined 放行 → `{answer:{}}` 合法（question 工具
    // 从不设 required）。绝不把 'skip' 当字面答案提交。
    expect(a.calls.find((c) => c.path.includes('/form/frm_skip/reply'))?.body).toEqual({ answer: {} });
    expect(a.calls.some((c) => c.method === 'DELETE')).toBe(false);
    await a.adapter.dispose();
  });

  it('★ 含 required 字段时跳过降级为带 message 的 DELETE（省一次注定 400 的往返）', async () => {
    const a = await makeAdapter();
    // required 由 MCP elicitation / websearch 表单设置（question 工具从不设）。
    a.onSse(created('frm_req', [{ ...qField(0, '必答', [{ value: 'a', label: 'A' }]), required: true }]));
    await a.adapter.answerPermission('frm_req#0', 'skip');
    await settle();
    expect(a.calls.some((c) => c.path.includes('/form/frm_req/reply'))).toBe(false);
    const del = a.calls.find((c) => c.method === 'DELETE');
    // **必须带 message**：无 message 的 dismissal 会让 question 工具
    // `Effect.die(CancelledError)` 终结整个步骤；带 message 才退化成 ToolFailure。
    expect(del?.path).toContain('/form/frm_req?message=');
    expect(del?.path).not.toContain('undefined');
    expect(of(a.events, 'permission.resolved')).toHaveLength(1);
    await a.adapter.dispose();
  });

  it('★ X（无 optionId 无 note）= 取消整单，走**带 message** 的 DELETE', async () => {
    const a = await makeAdapter();
    a.onSse(
      created('frm_x', [qField(0, '第一问', [{ value: 'a', label: 'A' }]), qField(1, '第二问', [{ value: 'x', label: 'X' }])]),
    );
    await a.adapter.answerPermission('frm_x#0');
    await settle();
    const del = a.calls.find((c) => c.method === 'DELETE');
    expect(del?.path).toContain('/api/session/ses_1/form/frm_x?message=');
    // 卡片必须被定格（旧实现只发 DELETE 不发 resolved → 前端卡片永久停在等待态）。
    expect(of(a.events, 'permission.resolved').map((e) => e.requestId)).toEqual(['frm_x#0']);
    expect(of(a.events, 'session.status').some((e) => e.status === 'idle')).toBe(true);
    await a.adapter.dispose();
  });

  it('★ form.cancelled（引擎侧权威结算）→ 清账 + 定格卡片（此前被 KNOWN_IGNORED_SSE 吞掉）', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_c', [qField(0, '第一问', [{ value: 'a', label: 'A' }]), qField(1, '第二问', [{ value: 'x', label: 'X' }])]));
    a.onSse(sse('form.cancelled', { id: 'frm_c', sessionID: S }));
    expect(of(a.events, 'permission.resolved').map((e) => e.requestId)).toEqual(['frm_c#0']);
    // 台账已清：再点不会误发（旧实现在这里静默无动作）。
    await a.adapter.answerPermission('frm_c#0', 'a');
    await settle();
    expect(a.calls.some((c) => c.path.includes('/form/frm_c/reply'))).toBe(false);
    await a.adapter.dispose();
  });

  it('★ form.replied（他端作答）→ 按帧里的 answer 回填 optionId 后定格', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_r', [qField(0, '选哪个？', [{ value: 'a', label: 'A' }])]));
    // 真帧形状：顶层 `{id, sessionID, answer}`（不是 `data.form.id`）。
    a.onSse(sse('form.replied', { id: 'frm_r', sessionID: S, answer: { q0: 'a' } }));
    expect(of(a.events, 'permission.resolved')[0]).toMatchObject({ requestId: 'frm_r#0', optionId: 'a' });
    await a.adapter.dispose();
  });

  it('★ cancel() 清掉挂起表单：逐卡定格 + 向引擎发带 message 的取消', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_cancel', [qField(0, '第一问', [{ value: 'a', label: 'A' }])]));
    await a.adapter.cancel();
    await settle();
    // 中断后提问卡必须收掉（症状 4：旧实现只遍历 pendingPermissions，表单 id
    // 从未登记 → 卡永远挂着等回答）。
    expect(of(a.events, 'permission.resolved').map((e) => e.requestId)).toEqual(['frm_cancel#0']);
    const del = a.calls.find((c) => c.method === 'DELETE');
    expect(del?.path).toContain('/form/frm_cancel?message=');
    // 中断信号照常发出。
    expect(a.calls.some((c) => c.path.includes('/interrupt'))).toBe(true);
    await a.adapter.dispose();
  });

  it('★ dispose() 清空表单台账（不向引擎发取消 —— 拆会话不等于取消提问）', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_d', [qField(0, '第一问', [{ value: 'a', label: 'A' }])]));
    await a.adapter.dispose();
    expect(a.calls).toHaveLength(0);
    // 表单台账已清空：即便再触发 cancel，也不会发出 DELETE /form/...。
    await a.adapter.cancel();
    expect(a.calls.some((c) => c.path.includes('/form/'))).toBe(false);
  });

  it('★ 提交被拒（400 Unknown form field）→ 显性报错 + **不发 resolved**（卡片留待重试）', async () => {
    // 这正是本 bug 的原始形态：服务端响应体里明写判据，却被 `.catch(() => undefined)`
    // 吞掉 → 「点选项没反应」在现场没有任何可查信号。
    const a = await makeAdapter({
      respond: () => ({
        ok: false,
        status: 400,
        body: JSON.stringify({ _tag: 'FormInvalidAnswerError', message: 'Unknown form field: value' }),
      }),
    });
    a.onSse(created('frm_bad', [qField(0, '选哪个？', [{ value: 'a', label: 'A' }])]));
    await a.adapter.answerPermission('frm_bad#0', 'a');
    await settle();
    const errs = of(a.events, 'error');
    expect(errs).toHaveLength(1);
    expect(errs[0]!.message).toContain('Unknown form field: value');
    expect(errs[0]).toMatchObject({ source: 'engine', code: 'form-channel-failed', status: 400 });
    // **绝不发 resolved**：发了就是「假装答了」，用户以为成功、引擎侧永远 pending。
    expect(of(a.events, 'permission.resolved')).toHaveLength(0);
    await a.adapter.dispose();
  });

  it('★ 409 FormAlreadySettledError 视为幂等成功（他端已答），照常定格卡片', async () => {
    const a = await makeAdapter({
      respond: () => ({ ok: false, status: 409, body: JSON.stringify({ _tag: 'FormAlreadySettledError' }) }),
    });
    a.onSse(created('frm_409', [qField(0, '选哪个？', [{ value: 'a', label: 'A' }])]));
    await a.adapter.answerPermission('frm_409#0', 'a');
    await settle();
    expect(of(a.events, 'error')).toHaveLength(0);
    expect(of(a.events, 'permission.resolved')).toHaveLength(1);
    await a.adapter.dispose();
  });

  it('★ 无人值守：表单直接取消（带 message、不造假答案、防赛马死锁），不出卡', async () => {
    const a = await makeAdapter({ unattended: true });
    a.onSse(created('frm_9', [qField(0, '选哪个？', [{ value: 'a', label: 'A' }])]));
    expect(perms(a.events)).toHaveLength(0);
    await settle();
    // 带 message：让 question 工具返回 ToolFailure（模型可见反馈、继续），
    // 而不是无 message 的 `Effect.die(CancelledError)`（整个步骤失败）。
    expect(a.calls.find((c) => c.method === 'DELETE')?.path).toContain('/form/frm_9?message=');
    await a.adapter.dispose();
  });

  it('★ 台账缺失（进程重启后引擎侧表单仍 pending）→ 读回字段清单再按 key 提交', async () => {
    // 服务端 pending 态 Cache 的 `timeToLive = infinity`（`core/form.ts`），故
    // 「本端没有台账」是真实可达的状态。旧实现按前缀直接 DELETE，会把用户刚点的
    // 那个答案丢掉（「点了没反应」的另一种形态）。
    const a = await makeAdapter({
      respond: (path) =>
        path.includes('/form/frm_lost') && !path.includes('/reply')
          ? {
              ok: true,
              body: JSON.stringify({
                data: {
                  id: 'frm_lost',
                  sessionID: S,
                  title: 'Questions',
                  fields: [qField(0, '选哪个？', [{ value: 'a', label: 'A' }])],
                  state: { status: 'pending' },
                },
              }),
            }
          : {},
    });
    await a.adapter.answerPermission('frm_lost#0', 'a');
    await settle();
    expect(a.calls.some((c) => c.method === 'GET' && c.path.endsWith('/form/frm_lost'))).toBe(true);
    expect(a.calls.find((c) => c.path.includes('/form/frm_lost/reply'))?.body).toEqual({ answer: { q0: 'a' } });
    expect(of(a.events, 'permission.resolved')).toHaveLength(1);
    await a.adapter.dispose();
  });

  it('★ 台账缺失且引擎侧早已结算 → 直接定格，不误报错', async () => {
    const a = await makeAdapter({
      respond: (path) =>
        path.includes('/form/frm_done')
          ? {
              ok: true,
              body: JSON.stringify({
                data: { id: 'frm_done', sessionID: S, title: 'Questions', fields: [], state: { status: 'cancelled' } },
              }),
            }
          : {},
    });
    await a.adapter.answerPermission('frm_done#0', 'a');
    await settle();
    expect(of(a.events, 'error')).toHaveLength(0);
    expect(of(a.events, 'permission.resolved')).toHaveLength(1);
    await a.adapter.dispose();
  });

  // ------------------------------------------------ 2026-10-04 审核补丁的回归锚点
  // 以下 5 条钉的是**独立审核**（真机 + 引擎源码对照）抓出的、原修复未覆盖的缺陷。
  // 每条都对应一条「缺陷存在时必红」的判据 —— 不是装饰性断言。

  it('★ 多选字段上的自定义回答必须提交**字符串数组**（裸字符串会被服务端 400 Expected string array）', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_ms_note', [qField(0, '要多选吗？', [{ value: 'X', label: 'X' }], { multiple: true })]));
    // 用户在 multiSelect 卡上只敲自由文本（不选任何预设项）。
    await a.adapter.answerPermission('frm_ms_note#0', undefined, '我自己写的回答');
    await settle();
    const reply = a.calls.find((c) => c.path.includes('/form/frm_ms_note/reply'));
    // 引擎 `validateField` 对 multiselect 走 `isStringArray`：标量直接 400。
    // `custom:true` 只跳过选项白名单、**不跳过数组类型**（官方客户端同形包数组）。
    expect(reply?.body).toEqual({ answer: { q0: ['我自己写的回答'] } });
    await a.adapter.dispose();
  });

  it('★ 回切后 Skip 必须清掉旧答案（否则模型收到用户已明确跳过的旧值）', async () => {
    const a = await makeAdapter();
    a.onSse(
      created('frm_bs', [
        qField(0, '第一问', [{ value: 'a', label: 'A' }]),
        qField(1, '第二问', [{ value: 'x', label: 'X' }]),
      ]),
    );
    await a.adapter.answerPermission('frm_bs#0', 'a'); // q0 = a
    await settle();
    await a.adapter.answerPermission('frm_bs#1', ASK_BACK_OPTION_ID); // 回切到 q0（q0 的旧值仍在）
    await settle();
    await a.adapter.answerPermission('frm_bs#0', 'skip'); // 改主意：跳过 q0
    await settle();
    await a.adapter.answerPermission('frm_bs#1', 'x');
    await settle();
    const reply = a.calls.find((c) => c.path.includes('/form/frm_bs/reply'));
    // 旧实现 skip 是空操作 → 这里会带 `q0:'a'`（模型看到旧答案而非 Unanswered）。
    expect(reply?.body).toEqual({ answer: { q1: 'x' } });
    await a.adapter.dispose();
  });

  it('★ 已收卡旧题的迟到作答幂等丢弃：不覆盖已定格答案、不重开下一问', async () => {
    // 网页端/手机端在卡收起后仍可能提交上一张卡的答案（回切、双击、慢网）。
    // 迁移前：`formSteps` 已删 → 走「台账缺失」兜底读回表单 → 旧答案被覆盖、
    // 下一问被重出一张卡，最终提交的是用户没在界面上确认过的值。
    const a = await makeAdapter({
      respond: (path) =>
        path.includes('/form/frm_late') && !path.includes('/reply')
          ? {
              ok: true,
              body: JSON.stringify({
                data: {
                  id: 'frm_late',
                  sessionID: S,
                  title: 'Questions',
                  fields: [
                    qField(0, '第一问', [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]),
                    qField(1, '第二问', [{ value: 'x', label: 'X' }]),
                  ],
                  state: { status: 'pending' },
                },
              }),
            }
          : {},
    });
    a.onSse(
      created('frm_late', [
        qField(0, '第一问', [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]),
        qField(1, '第二问', [{ value: 'x', label: 'X' }]),
      ]),
    );
    await a.adapter.answerPermission('frm_late#0', 'a'); // q0 已收卡 → q1 出卡
    await settle();
    const cards = perms(a.events).length;
    await a.adapter.answerPermission('frm_late#0', 'b'); // 已收卡旧题的迟到点击
    await settle();
    expect(perms(a.events)).toHaveLength(cards); // 不重出 q1、不多发 resolved
    expect(of(a.events, 'permission.resolved').map((e) => e.requestId)).toEqual(['frm_late#0']);
    await a.adapter.answerPermission('frm_late#1', 'x');
    await settle();
    expect(a.calls.find((c) => c.path.includes('/form/frm_late/reply'))?.body).toEqual({
      answer: { q0: 'a', q1: 'x' },
    });
    await a.adapter.dispose();
  });

  it('★ 提交在途时再点（不同选项）必须被忽略：不得并发第二条 reply', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_gate', [qField(0, '选哪个', [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }])]));
    // 第一次点击：submitForm 同步置 `submitting=true` 后才 await；卡片此时仍在待答态
    //（resolved 要等响应回来才发）—— 与真机「RTT 窗口内卡片仍可点」同形。
    // 故意不 await：await 会把第一次提交跑完，第二击就落不到「提交在途」窗口，闸门等于没测。
    void a.adapter.answerPermission('frm_gate#0', 'a');
    void a.adapter.answerPermission('frm_gate#0', 'b'); // 双击第二个选项
    await settle();
    const replies = a.calls.filter((c) => c.path.includes('/form/frm_gate/reply'));
    // 无互斥闸时这里会是 2 条：服务端只认第一条，第二条拿 409 却按**本地**选项
    // 收卡 → 界面/历史显示 b、引擎实际记 a（本 bug 的最终形态）。
    expect(replies).toHaveLength(1);
    expect(replies[0]!.body).toEqual({ answer: { q0: 'a' } });
    await a.adapter.dispose();
  });

  it('★ 提交在途时点 X 必须被忽略：不得 reply 与 DELETE 并发', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_gate2', [qField(0, '选哪个', [{ value: 'a', label: 'A' }])]));
    // 故意不 await：第二击必须落在第一条 reply 的在途窗口内，否则测不到互斥闸。
    void a.adapter.answerPermission('frm_gate2#0', 'a'); // 提交在途
    void a.adapter.answerPermission('frm_gate2#0'); // 紧接着点 X
    await settle();
    expect(a.calls.filter((c) => c.path.includes('/form/frm_gate2/reply'))).toHaveLength(1);
    // 并发 DELETE 会让「引擎记了答案 / 界面显示已取消」两头对不上。
    expect(a.calls.some((c) => c.method === 'DELETE' && c.path.includes('frm_gate2'))).toBe(false);
    await a.adapter.dispose();
  });

  it('★ cancel() 清提问卡后必须 resume 看门狗（否则 interrupt 无效时 onFire/onKill 永不触发）', async () => {
    vi.useFakeTimers();
    try {
      const a = await makeAdapter({ turnTimeoutMin: 0.001 });
      const { done } = await startTurn(a);
      a.onSse(created('frm_wd', [qField(0, '问', [{ value: 'a', label: 'A' }])]));
      // 出卡即挂起：越过静默阈值也不触发看门狗超时。
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error')).toHaveLength(0);
      await a.adapter.cancel();
      await settle();
      // cancel() 刻意绕开 answerPermission（避免 surface 下一问）→ 也跳过了它的 resume；
      // 不显式补 resume 时这里看门狗永久暂停，不会再报 idle timeout。
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').some((e) => e.code === 'watchdog-idle-timeout')).toBe(true);
      a.onSse(sse('session.execution.succeeded', withSid()));
      await done;
      await a.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 提交失败保留卡片时看门狗必须回到挂起态（防用户思考期被误判僵死 interrupt）', async () => {
    vi.useFakeTimers();
    try {
      const a = await makeAdapter({
        turnTimeoutMin: 0.001,
        respond: (path) =>
          path.includes('/form/frm_fail/reply')
            ? { ok: false, status: 500, body: JSON.stringify({ _tag: 'X', message: 'boom' }) }
            : {},
      });
      const { done } = await startTurn(a);
      a.onSse(created('frm_fail', [qField(0, '问', [{ value: 'a', label: 'A' }])]));
      await a.adapter.answerPermission('frm_fail#0', 'a'); // resume → 提交 → 500
      await settle();
      expect(of(a.events, 'permission.resolved')).toHaveLength(0); // 不定格（卡片保留可重试）
      // 引擎仍在等这次作答 → 看门狗回挂起：越过静默阈值不触发 watchdog timeout。
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').some((e) => e.code === 'watchdog-idle-timeout')).toBe(false);
      a.onSse(sse('session.execution.succeeded', withSid()));
      await done;
      await a.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 回合收尾结算挂起表单：execution.succeeded → K6 收卡 + resolved，不留永久 awaiting', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(created('frm_end', [qField(0, '收尾？', [{ value: 'a', label: 'A' }])]));
    expect(perms(a.events)).toHaveLength(1);

    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    expect(of(a.events, 'permission.resolved').map((e) => e.requestId)).toEqual(['frm_end#0']);

    // 已收口：迟到作答不得再发 reply / DELETE。
    await a.adapter.answerPermission('frm_end#0', 'a');
    await settle();
    expect(a.calls.some((c) => c.path.includes('/form/frm_end'))).toBe(false);
    await a.adapter.dispose();
  });

  it('★ dispose 统一结算挂起表单：pipeline.dispose 先结算、本地再清账（顺序反了会变空操作）', async () => {
    const a = await makeAdapter();
    a.onSse(created('frm_dispose', [qField(0, '还答吗？', [{ value: 'a', label: 'A' }])]));
    expect(perms(a.events)).toHaveLength(1);

    await a.adapter.dispose();
    expect(of(a.events, 'permission.resolved').map((e) => e.requestId)).toContain('frm_dispose#0');
  });

  it('★ 已答表单的服务端重放不再出卡、不切 awaiting（K6 duplicateIgnored）', async () => {
    const a = await makeAdapter();
    const form = created('frm_replay', [qField(0, '答过了？', [{ value: 'a', label: 'A' }])]);
    a.onSse(form);
    await a.adapter.answerPermission('frm_replay#0', 'a');
    await settle();
    const cards = perms(a.events).length;
    const awaiting = of(a.events, 'session.status').filter((e) => e.status === 'awaiting').length;
    expect(cards).toBe(1);

    a.onSse(form);
    expect(perms(a.events)).toHaveLength(cards);
    expect(of(a.events, 'session.status').filter((e) => e.status === 'awaiting')).toHaveLength(awaiting);
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter POST 通道静默（回合终态归 session.execution.*）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('POST 通道非 2xx：不误报「发送失败」，execution.succeeded 正常收尾', async () => {
    const a = await makeAdapter({ respond: () => ({ ok: false, status: 500 }) });
    const { done: p } = await startTurn(a);
    await Promise.resolve();
    expect(of(a.events, 'error')).toHaveLength(0);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    expect(turnEnded(a.events)[0]!.stopReason).toBe('end_turn');
    await a.adapter.dispose();
  });

  it('POST 通道 reject 且事件停摆：也不提前报错收尾（交看门狗/host.onExit 兜底）', async () => {
    const a = await makeAdapter({
      onFetch: (path) => (path.includes('/prompt') ? Promise.reject(new Error('boom')) : undefined),
    });
    const { done: p } = await startTurn(a);
    await flushMicrotasks();
    expect(of(a.events, 'error')).toHaveLength(0);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter 用量口径（v2 逐步 vs 累计）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 逐步：session.step.ended 逐条入账 → 回合统计 = 各步之和', async () => {
    const a = await makeAdapter();
    const { done: p } = await startTurn(a);
    a.onSse(sse('session.step.ended', withSid({ tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 1000, write: 0 } } })));
    a.onSse(sse('session.step.ended', withSid({ tokens: { input: 200, output: 20, reasoning: 7, cache: { read: 2000, write: 10 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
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
    const a = await makeAdapter();
    const { done: p } = await startTurn(a);
    // 三帧累计（真机 101783 → 205393 → 205653 的同形缩样）。
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 200, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 260, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    const usage = turnEnded(a.events)[0]!.usage;
    // 累计未差分 → 只能是最后一帧的量级，绝不是 100+200+260=560。
    expect(usage?.inputTokens ?? 0).toBeLessThan(560);
    await a.adapter.dispose();
  });

  it('★ 上下文水位：逐步存在时不被累计帧覆盖（避免压缩刚结束瞬显满窗）', async () => {
    const a = await makeAdapter();
    const { done: p } = await startTurn(a);
    a.onSse(sse('session.step.ended', withSid({ tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
    const usageFrames = () => of(a.events, 'usage.update');
    expect(usageFrames()).toHaveLength(1);
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 999999, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })));
    // 已有逐步数据 → 累计帧不再推水位（否则环形指示器会跳满窗）。
    expect(usageFrames()).toHaveLength(1);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('★ 回归（2026-10-03「45.15M 已超出 1M 窗口」）：无逐步数据时，会话累计帧也**绝不**当水位发出', async () => {
    // 生产场景：resume 后首回合尚未走完一步，引擎推来一条会话累计帧
    // （本会话实测 45,154,230 = 全程所有调用的 prompt 之和）。旧实现在
    // `!hasStepUsage` 时把它当上下文水位发出 → 环显示 45.15M、假超窗。
    const a = await makeAdapter();
    const { done: p } = await startTurn(a);
    a.onSse(
      sse(
        'session.usage.updated',
        withSid({
          tokens: { input: 4_562_605, output: 35_069, reasoning: 652_684, cache: { read: 39_903_872, write: 0 } },
        }),
      ),
    );
    // **一帧水位都不许发**（累计值 45,154,230 绝不能进环）。
    expect(of(a.events, 'usage.update')).toHaveLength(0);
    // 水位真源不被累计值污染：随后触发压缩卡不得把 45.15M 写进 before。
    a.onSse(sse('session.compaction.started', withSid({ reason: 'manual' })));
    a.onSse(sse('session.compaction.ended', withSid({ reason: 'manual' })));
    const compactText = upserts(a.events).filter((e) => e.toolKind === 'compact').at(-1)?.content?.text ?? '';
    expect(compactText).not.toContain('45');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('★ 异常回合兜底走**累计差分**（不再把全量累计当本回合），无基准时跳过', async () => {
    // M4：feedFallbackUsage 的差分基此前恒 undefined（turnBaseCumulative 从无赋值）
    // → 把会话全量累计原样记成单回合。现改为起跑时捕获基准 + 无基准跳过。
    const a = await makeAdapter();
    // 第一回合：建立会话累计基线（末值 100）。
    const { done: p1 } = await startTurn(a);
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 100, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p1;
    // 第二回合：无 step.ended（异常），只有累计帧 100 → 300 → 本回合应记 **200**（差分）。
    const { done: p2 } = await startTurn(a);
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 300, output: 8, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p2;
    const last = turnEnded(a.events).at(-1)!.usage!;
    // 差分 = 300 − 100 = 200（**不是**全量 300，更不是 100+300）。
    expect(last.inputTokens).toBe(200);
    await a.adapter.dispose();
  });

  it('★ 在途快照同样走累计差分（无基准不并入），绝不把会话全量累计记进检查点行', async () => {
    // snapshotInFlightUsage 与 feedFallbackUsage 同源同病：旧实现把 turnTokens
    // （会话累计）原样折进检查点行 → 中断回合的台账行虚高（45.15M 同源）。
    const a = await makeAdapter();
    // 第一回合建立基线（末值 100）。
    const { done: p1 } = await startTurn(a);
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 100, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p1;
    // 第二回合（异常，无 step）累计帧 100 → 300 → 在途快照应记差分 200。
    const { done: p2 } = await startTurn(a);
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 300, output: 8, reasoning: 0, cache: { read: 0, write: 0 } } })));
    const snap = a.adapter.snapshotInFlightUsage();
    expect(snap?.inputTokens).toBe(200); // 差分，非全量 300
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p2;
    await a.adapter.dispose();
  });

  it('★ 无基准不跨回合累加：中间回合缺 usage.updated 时，后续异常回合记 0（少计）而非多计', async () => {
    // 差分基准 `lastCumulative` 在每回合起跑「捕获后即清」——故某回合没收到
    // usage.updated 时，下一回合的 base 为 undefined → 兜底跳过（少计方向，契约 213）。
    // 这条锁定「绝不把跨回合残留累加成本回合量」（契约 251 精神）。
    const a = await makeAdapter();
    // 回合 A：step + usage.updated(100) → lastCumulative=100。
    const { done: pA } = await startTurn(a);
    a.onSse(sse('session.step.ended', withSid({ tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await pA;
    // 回合 B：只有 step（**无** usage.updated）→ lastCumulative 被清空且不重填。
    const { done: pB } = await startTurn(a);
    a.onSse(sse('session.step.ended', withSid({ tokens: { input: 500, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await pB;
    // 回合 C：无 step、只有 usage.updated(300)。base 缺失 → 记 0（**不得**记 300−100=200 或 300）。
    const { done: pC } = await startTurn(a);
    a.onSse(sse('session.usage.updated', withSid({ tokens: { input: 300, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await pC;
    expect(turnEnded(a.events).at(-1)!.usage?.inputTokens ?? 0).toBe(0);
    await a.adapter.dispose();
  });
});


describe('OpencodeAdapter 压缩卡（v2 事件族）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ compaction.started → in_progress 起跑帧；compaction.ended → completed 收尾帧（成对）', async () => {
    const a = await makeAdapter();
    a.onSse(sse('session.compaction.started', withSid({ reason: 'manual' })));
    const started = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(started).toHaveLength(1);
    expect(started[0]!.status).toBe('in_progress');

    a.onSse(sse('session.compaction.ended', withSid({ reason: 'manual', tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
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
      const a = await makeAdapter();
      a.onSse(sse('session.compaction.started', withSid({ reason: 'manual' })));
      a.onSse(sse('session.compaction.ended', withSid({ reason: 'manual', tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
      a.onSse(sse('session.compaction.started', withSid({ reason: 'auto' })));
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
    const a = await makeAdapter();
    a.onSse(sse('session.compaction.started', withSid({ reason: 'auto' })));
    a.onSse(sse('session.compaction.failed', withSid({ reason: 'auto', error: { type: 'x', message: 'no room' } })));
    const all = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(all.at(-1)!.status).toBe('failed');
    await a.adapter.dispose();
  });

  it('★ 压缩卡 before 有真值（空闲态手动压缩：step 后 finishTurn 已过，水位仍会话级存活）', async () => {
    // M2 回归：旧设计把水位按回合清空 → 空闲态手动压缩时 before 恒 `?`。
    const a = await makeAdapter();
    // 跑一个回合产生真实水位（lastStepTokens = 1000+100）。
    const { done: p } = await startTurn(a);
    a.onSse(sse('session.step.ended', withSid({ tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    // 回合已收尾（finishTurn 跑过），水位不得被清。
    a.onSse(sse('session.compaction.started', withSid({ reason: 'manual' })));
    a.onSse(sse('session.compaction.ended', withSid({ reason: 'manual', tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
    const card = upserts(a.events).filter((e) => e.toolKind === 'compact').at(-1)!;
    const text = String((card.content as { text?: string } | undefined)?.text ?? '');
    expect(text).toContain('1100'); // before = 1000+100，绝非 `?`
  });

  it('★ 压缩卡 after 诚实为 `?`（压缩后无新 step，绝不显示「释放 0」谎话）', async () => {
    // M3 回归：引擎压缩期间不发 step.ended，若不清水位则 after === before
    // → 卡面「400k → 400k · 释放 0」是干净谎话。
    const a = await makeAdapter();
    const { done: p } = await startTurn(a);
    a.onSse(sse('session.step.ended', withSid({ tokens: { input: 400, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    a.onSse(sse('session.compaction.started', withSid({ reason: 'manual' })));
    a.onSse(sse('session.compaction.ended', withSid({ reason: 'manual', tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })));
    const card = upserts(a.events).filter((e) => e.toolKind === 'compact').at(-1)!;
    const text = String((card.content as { text?: string } | undefined)?.text ?? '');
    expect(text).toContain('→ ?'); // after 诚实未知
    expect(text).not.toContain('释放 0'); // 绝不谎报「释放 0」
  });


  it('★ 自起接续回合全链路：execution.started 开络 → 正文/思考落库 → 收尾 background/task 无挂起', async () => {
    // 2026-11-09 真机事故回归（v2 版，替代 2026-10-01 v1 删除的那条）：后台子代理结束
    // 后引擎自起接续回合。修复前 openSpontaneousTurn 无调用点 → 不开络、不发 running，
    // 且 text/reasoning 守卫按 `!turnDone` 判定把正文与思考整段静默丢弃（实测 97 张
    // 工具卡、0 行正文）。这条用例同时钉住「开络」「正文落库」「背景收尾」三件事。
    const a = await makeAdapter();
    const { done: p } = await startTurn(a);
    // 回合 1：派发后台子代理（工具卡带 background 徽标）后收尾，挂起未结。
    // 先 announce 子会话（parentID 是权威父子锚点，后台卡靠它认领 synthetic 收账）。
    const childId = 'ses_child_1';
    a.onDirEvent(sse('session.created', { sessionID: childId, parentID: S, agent: 'explore' }));
    a.onSse(
      sse(
        'session.tool.called',
        withSid({
          assistantMessageID: 'm1',
          id: 'call_bg1',
          name: 'subagent',
          input: { description: '调研方案', prompt: '…', background: true, agent: 'explore' },
        }),
      ),
    );
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    const firstEnd = a.events.filter((e) => e.type === 'turn.ended').at(-1)!;
    expect(firstEnd).toMatchObject({ backgroundPending: true });

    // 接续回合：**只有** execution.started 这一帧（没有 prompt 在途）。
    a.onSse(sse('session.execution.started', withSid()));
    const started = a.events.filter((e) => e.type === 'turn.started').at(-1)!;
    const resumeTurnId = started.turnId;
    expect(a.events.some((e) => e.type === 'session.status' && e.status === 'running')).toBe(true);

    // 正文与思考必须落在接续回合号下 —— 修复前这里 0 行。
    a.onSse(sse('session.text.delta', withSid({ delta: '结果已收到' })));
    a.onSse(sse('session.reasoning.delta', withSid({ delta: '先核对一下' })));
    expect(
      a.events.some((e) => e.type === 'text.delta' && e.turnId === resumeTurnId && e.text === '结果已收到'),
    ).toBe(true);
    expect(a.events.some((e) => e.type === 'thinking.delta' && e.turnId === resumeTurnId)).toBe(true);

    // 子代理终态经 synthetic 注入回父会话 → 账本收账（terminated）。
    a.onSse(
      sse(
        'session.synthetic',
        withSid({ text: `<subagent sessionID="${childId}" state="completed">调研完成</subagent>` }),
      ),
    );

    // 收尾：背景回合、无挂起、backgroundKind 非压缩。
    a.onSse(sse('session.execution.succeeded', withSid()));
    const ends = a.events.filter((e) => e.type === 'turn.ended');
    expect(ends.at(-1)).toMatchObject({ stopReason: 'background', backgroundPending: false, backgroundKind: 'task' });
    await a.adapter.dispose();
  });

  it('★ 压缩自发回合：compaction.started + execution.started 开络 → 收尾 backgroundKind=compact', async () => {
    // 覆盖 `envelopeKind` 这条此前零赋值点的通路：压缩类自发回合的收尾必须打
    // backgroundKind='compact'（否则「压缩」与「任务接续」在收尾语义上不可区分）。
    const a = await makeAdapter();
    // 压缩帧先到（开络帧还没来）→ 必须靠 envelopeKindPending 认领。
    a.onSse(sse('session.compaction.started', withSid({ reason: 'auto' })));
    a.onSse(sse('session.execution.started', withSid()));
    expect(a.events.some((e) => e.type === 'turn.started')).toBe(true);
    expect(upserts(a.events).filter((e) => e.toolKind === 'compact').at(-1)!.status).toBe('in_progress');

    a.onSse(sse('session.compaction.ended', withSid({ reason: 'auto' })));
    const end = a.events.filter((e) => e.type === 'turn.ended').at(-1)!;
    expect(end).toMatchObject({ stopReason: 'background', backgroundKind: 'compact', backgroundPending: false });
    await a.adapter.dispose();
  });

  it('compact() 走 v2 端点 …/compact（无参，v1 是 /summarize 且必填模型）', async () => {
    const a = await makeAdapter();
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

  /** 建一个把子会话 listener 暴露出来的适配器（驱动 onChildSse / onDirEvent）。 */
  async function makeChildAdapter(opts?: { modelId?: string }): Promise<
    TestOpencodeAdapter & { child: (evt: OpencodeSseEvent) => void }
  > {
    const a = await makeAdapter({ modelId: opts?.modelId ?? 'p1/m' });
    return {
      ...a,
      get calls() {
        return a.calls;
      },
      child: (evt) => {
        if (!a.session.hasListener(CHILD)) {
          throw new Error('child listener not established — openChild did not subscribe');
        }
        a.onSse(evt);
      },
    };
  }

  it('★ 三件套之一：subagent called → 出任务卡 + 捕获任务书（input.prompt）+ 类别徽标（input.agent）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(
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
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ 三件套之二：session.created 的 parentID 是权威父子锚点 + 子会话过程流可达', async () => {
    const a = await makeAdapter();
    // 父卡建立（progress 带子会话 id）
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'find name' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    expect(a.session.hasListener(CHILD)).toBe(true);

    // 子会话自己的增量事件 → 落到父卡转录
    a.onSse(sse('session.text.delta', { sessionID: CHILD, assistantMessageID: 'mc1', ordinal: 0, delta: '子代理输出' }));
    const card = a.events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === CAll)
      .at(-1)!;
    const transcript = card.content?.progress?.transcript ?? [];
    expect(JSON.stringify(transcript)).toContain('子代理输出');

    // 子会话终态 → 退订（过程流收敛）
    a.onSse(sse('session.execution.succeeded', { sessionID: CHILD }));
    expect(a.session.hasListener(CHILD)).toBe(false);
    await a.adapter.dispose();
  });

  it('★ 三件套之三：tool.success 的 metadata.status + <subagent> 信封 → 结果正文剥壳落卡', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'find name' } })));
    a.onSse(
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
    // 终态帧不得把子代理标题打回裸工具名（called 的 description 是唯一主体来源）。
    expect(last.title).toBe('find name');
    // 信封被剥掉，只剩结果正文。
    expect(last.content?.text).toBe('cyberslots');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ 后台派发（input.background=true）→ 账本 started + 回执卡（receipt+background, in_progress）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(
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
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ 后台终态：tool.success metadata.status=completed → 收卡并减记账本', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', background: true } })));
    a.onSse(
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
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ 已收终态的后台卡：重复 success 帧整帧不发（防把 completed 卡复位成派发态）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', background: true } })));
    const success = sse('session.tool.success', withSid({
      assistantMessageID: 'm1',
      id: CAll,
      content: [{ type: 'text', text: `<subagent sessionID="${CHILD}" state="completed">\nok\n</subagent>` }],
      metadata: { sessionID: CHILD, status: 'completed' },
    }));
    a.onSse(success);
    const afterFirst = upserts(a.events).length;
    a.onSse(success); // 重复帧
    expect(upserts(a.events)).toHaveLength(afterFirst);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ 子会话 step.ended 用量并入父回合账，并按子代理自报模型分账', async () => {
    const a = await makeChildAdapter();
    const { done } = await startTurn(a);

    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    // 子代理自报模型 + 逐步用量。
    a.child(sse('session.model.selected', { sessionID: CHILD, model: { id: 'gpt-x', providerID: 'p1' } }));
    a.child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));

    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    const usage = turnEnded(a.events)[0]!.usage!;
    // 子代理一步：input 500 + cacheRead 100 = 600 总上行（含缓存口径）。
    expect(usage.inputTokens).toBe(600);
    expect(usage.outputTokens).toBe(23);
    expect(usage.byModel?.some((m) => m.model === 'p1/gpt-x')).toBe(true);
    await a.adapter.dispose();
  });

  it('★ 父回合收尾后到达的子代理用量被**携带**：不进本回合账、不清算、取走即消费', async () => {
    const a = await makeChildAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done; // 回合已收尾
    // 迟到的子代理用量（真机实测：后台子代理在父回合收尾后 20+ 秒才产出）：
    // ① 不能进本回合账（会被下回合 reset 清掉或错记进下一回合）；
    // ② 更**不能丢**（旧实现只发一行 log.warn，十万级 token 直接蒸发）——
    //    改为携带，由 SessionManager 冲进兜底台账（无 turnId 行，见该处注释）。
    a.child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 9999, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }));
    // 本回合**一个 token 都没记**（父会话自己也没发逐步值）：这笔量必须完全不进本回合账，
    // 否则会被下回合 reset 清掉或错记进下一回合。（不用 `toBeLessThan` 之类的弱断言 ——
    // 那样「整笔也算进了本回合」的退化实现照样能过。）
    expect(turnEnded(a.events)[0]!.usage).toBeUndefined();
    const carried = a.adapter.takeBackgroundUsage();
    expect(carried?.inputTokens).toBe(9999);
    expect(carried?.apiCalls).toBe(1);
    // 取出即清空（幂等）：同一批量绝不能被冲两遍。
    expect(a.adapter.takeBackgroundUsage()).toBeUndefined();
    await a.adapter.dispose();
  });

  it('★ 携带池随 dispose 消失时如实记账：compatAudit 记 usage-dropped（不静默）', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = await makeChildAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    a.child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 4242, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }));
    // 未取走就 dispose（说明调用方的冲账路没接上）→ 必须留痕，用户能在诊断面板看到。
    await a.adapter.dispose();
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'usage-dropped', expect.stringContaining('in=4242'), expect.anything());
    auditSpy.mockRestore();
  });

  it('★ 子代理同一批量不双计：step.ended 之后等值的 usage.updated 差分不再入账', async () => {
    const a = await makeChildAdapter({ modelId: 'p1/m' });
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    // 真机实测形态：每步 step.ended 之后紧跟一条**等值**的 usage.updated（会话累计）。
    a.child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));
    a.child(sse('session.usage.updated', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));
    a.child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 700, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }));
    // 累计帧 = 两步之和（1200）；其差分 700 与第 2 步逐步值**完全重叠** —— 无闸门则计两遍。
    a.child(sse('session.usage.updated', { sessionID: CHILD, tokens: { input: 1200, output: 30, reasoning: 3, cache: { read: 100, write: 0 } } }));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    const usage = turnEnded(a.events)[0]!.usage!;
    // 逐步值唯一正源：600（500+100）+ 700 = 1300；差分若也入账会是 2000。
    expect(usage.inputTokens).toBe(1300);
    expect(usage.apiCalls).toBe(2);
    await a.adapter.dispose();
  });

  it('★ 子代理只发累计帧（从不发 step.ended）时，差分兜底仍然入账', async () => {
    const a = await makeChildAdapter({ modelId: 'p1/m' });
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    a.child(sse('session.usage.updated', { sessionID: CHILD, tokens: { input: 400, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }));
    a.child(sse('session.usage.updated', { sessionID: CHILD, tokens: { input: 900, output: 25, reasoning: 0, cache: { read: 0, write: 0 } } }));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    // 首帧只作基准；第二帧差分 500 入账（该子代理无逐步值，兜底必须生效）。
    expect(turnEnded(a.events)[0]!.usage?.inputTokens).toBe(500);
    await a.adapter.dispose();
  });

  it('★ 卡面 stats：子代理自身消耗写进 content.subagent.stats.totalTokens', async () => {
    const a = await makeChildAdapter({ modelId: 'p1/m' });
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', agent: 'explore' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    a.child(sse('session.model.selected', { sessionID: CHILD, model: { id: 'gpt-x', providerID: 'p1' } }));
    a.child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));
    a.onSse(
      sse('session.tool.success', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'completed' }, content: [{ type: 'text', text: 'done' }] })),
    );
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    // 走**渲染层真实归约管线**取末卡：`subagent` 是整对象浅合并，agentType 的保活
    // 发生在 `mergeToolContent`（fold 期）—— 直接读原始事件会看不到它。
    let msgs: UnifiedMessage[] = [];
    for (const e of a.events) msgs = foldMessages(msgs, e);
    const card = msgs
      .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolKind === 'task')
      .at(-1)!;
    const sub = card.content?.subagent;
    // 卡面自身消耗 = 总上行 600（含缓存）+ 输出 23；agentType 由浅合并保活（不被本帧顶掉）。
    expect(sub?.stats?.totalTokens).toBe(623);
    expect(sub?.model).toBe('p1/gpt-x');
    expect(sub?.agentType).toBe('explore');
    // 刻意不写 totalToolUseCount：那是**工具调用**次数，本适配器只有 API 调用（step）数。
    expect(sub?.stats && 'totalToolUseCount' in sub.stats ? sub.stats : undefined).toBeUndefined();
    await a.adapter.dispose();
  });

  it('★ 子会话 SSE 事件经 onChildSse 透传给 onSseTap，且 onSseTap 抛错不阻断正文与用量归约', async () => {
    const tapped: Array<{ type: string; data: Json }> = [];
    let shouldThrow = true;
    const a = await makeAdapter({
      modelId: 'p1/m',
      onSseTap: (evt) => {
        tapped.push(evt);
        if (shouldThrow && evt.type === 'session.step.ended') {
          throw new Error('tap boom');
        }
      },
    });
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'TapTest' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    // 子会话逐步用量与正文（首次 step.ended 故意让 onSseTap 抛错，验证旁路异常不破坏真实状态）
    a.session.pushSse('session.text.delta', { sessionID: CHILD, assistantMessageID: 'mc1', ordinal: 0, delta: '子会话输出' }, CHILD);
    a.session.pushSse('session.step.ended', {
      sessionID: CHILD,
      tokens: { input: 300, output: 15, reasoning: 5, cache: { read: 50, write: 0 } },
    }, CHILD);
    shouldThrow = false;
    a.onSse(sse('session.tool.success', withSid({
      assistantMessageID: 'm1',
      id: CAll,
      metadata: { sessionID: CHILD, status: 'completed' },
      content: [{ type: 'text', text: 'done' }],
    })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;

    const childSteps = tapped.filter((e) => e.type === 'session.step.ended' && e.data.sessionID === CHILD);
    expect(childSteps).toHaveLength(1);
    expect(tapped.some((e) => e.type === 'session.text.delta' && e.data.sessionID === CHILD)).toBe(true);

    let msgs: UnifiedMessage[] = [];
    for (const e of a.events) msgs = foldMessages(msgs, e);
    const card = msgs
      .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolKind === 'task')
      .at(-1)!;
    expect(card.content?.subagent?.stats?.totalTokens).toBe(370);
    expect(JSON.stringify(card.content?.progress?.transcript ?? [])).toContain('子会话输出');
    await a.adapter.dispose();
  });

  it('★ 后台子代理走**子会话终态收卡**（真机路径）时同样带 stats 与 model', async () => {
    const a = await makeChildAdapter({ modelId: 'p1/m' });
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', background: true, agent: 'explore' } })),
    );
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    a.child(sse('session.model.selected', { sessionID: CHILD, model: { id: 'gpt-x', providerID: 'p1' } }));
    // 父回合先收尾，子代理用量随后到达（真机实测：晚 20+ 秒）——携带，不进本回合。
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    a.child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } }));
    // 子会话终态 = 引擎自证子代理真的停了 → 后台卡在此收（真机走的就是这条路）。
    a.child(sse('session.execution.succeeded', { sessionID: CHILD }));

    let msgs: UnifiedMessage[] = [];
    for (const e of a.events) msgs = foldMessages(msgs, e);
    const card = msgs
      .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolKind === 'task')
      .at(-1)!;
    const sub = card.content?.subagent;
    expect(card.status).toBe('completed');
    expect(sub?.stats?.totalTokens).toBe(623); // 600 总上行（含缓存）+ 23 输出
    expect(sub?.model).toBe('p1/gpt-x');
    // 携带池同时拿到这笔（卡面与账单互不影响）。
    expect(a.adapter.takeBackgroundUsage()?.inputTokens).toBe(600);
    await a.adapter.dispose();
  });

  it('★ 运行中即有模型：子会话 session.created 的 model 在 tool.success 之前落卡', async () => {
    const t = await makeChildAdapter();
    t.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    t.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', agent: 'explore', prompt: 'P' } })),
    );
    // 真实 wire 形状：session.created 的 model 用 `id`（不是 modelID），且先于 progress。
    t.onDirEvent(
      sse('session.created', { sessionID: CHILD, parentID: S, agent: 'explore', model: { providerID: 'p1', id: 'm1' } }),
    );
    t.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));

    // **终态之前**取快照：只断言终态卡会被「终态本来就有 model」骗过。
    let msgs: UnifiedMessage[] = [];
    for (const e of t.events) msgs = foldMessages(msgs, e);
    const running = msgs
      .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolKind === 'task')
      .at(-1)!;
    expect(running.status).toBe('in_progress');
    expect(running.content?.subagent?.model).toBe('p1/m1');
    expect(running.content?.subagent?.agentType).toBe('explore');
    expect(running.content?.subagent?.stats).toBeUndefined();

    // 终态仍带 model + stats（提前帧不得把后到的 stats 顶掉，agentType 由折叠层保活）。
    t.child(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 10, output: 2 } }));
    t.onSse(
      sse('session.tool.success', withSid({
        assistantMessageID: 'm1',
        id: CAll,
        metadata: { sessionID: CHILD, status: 'completed' },
        content: [{ type: 'text', text: 'done' }],
      })),
    );
    msgs = [];
    for (const e of t.events) msgs = foldMessages(msgs, e);
    const done = msgs
      .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolKind === 'task')
      .at(-1)!;
    expect(done.status).toBe('completed');
    expect(done.content?.subagent?.model).toBe('p1/m1');
    expect(done.content?.subagent?.agentType).toBe('explore');
    expect(done.content?.subagent?.stats?.totalTokens).toBe(12);
    await t.adapter.dispose();
  });

  it('★ 顺序兜底：progress 先到、session.created 后到，模型仍能补上（此前不造空帧）', async () => {
    const t = await makeChildAdapter();
    t.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    t.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', agent: 'explore' } })));
    t.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    // 模型未到 → 不发空 subagent 帧。
    expect(upserts(t.events).some((e) => e.toolCallId === CAll && e.content?.subagent?.model)).toBe(false);

    t.onDirEvent(
      sse('session.created', { sessionID: CHILD, parentID: S, agent: 'explore', model: { providerID: 'p1', id: 'm1' } }),
    );
    const last = upserts(t.events).filter((e) => e.toolCallId === CAll).at(-1)!;
    expect(last.content?.subagent?.model).toBe('p1/m1');
    await t.adapter.dispose();
  });

  it('★ 后台回执卡：session.created → progress 后运行中即带 model，回执标不被顶掉', async () => {
    const t = await makeChildAdapter();
    t.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    t.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', agent: 'explore', background: true } })),
    );
    t.onDirEvent(
      sse('session.created', { sessionID: CHILD, parentID: S, agent: 'explore', model: { providerID: 'p1', id: 'm1' } }),
    );
    t.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));

    let msgs: UnifiedMessage[] = [];
    for (const e of t.events) msgs = foldMessages(msgs, e);
    const card = msgs
      .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolKind === 'task')
      .at(-1)!;
    expect(card.status).toBe('in_progress');
    expect(card.content?.receipt).toBe(true);
    expect(card.content?.background).toBe(true);
    expect(card.content?.subagent?.model).toBe('p1/m1');
    await t.adapter.dispose();
  });

  it('★ 守卫：没有开卡帧时 meta 不得新建孤儿卡', async () => {
    const t = await makeChildAdapter();
    // 只有 session.created（无 subagent 工具卡），绝不新建孤儿卡。
    t.onDirEvent(
      sse('session.created', { sessionID: CHILD, parentID: S, model: { providerID: 'p1', id: 'm1' } }),
    );
    expect(upserts(t.events)).toHaveLength(0);
    await t.adapter.dispose();
  });

  it('★ 迟到 meta 帧沿用**开卡回合**，不被新回合 turnId 污染', async () => {
    const t = await makeChildAdapter();
    const { done: done1 } = await startTurn(t);
    t.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    t.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'D', agent: 'explore' } })));
    t.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })));
    const openedTurnId = upserts(t.events).find((e) => e.toolCallId === CAll)!.turnId;
    t.onSse(sse('session.execution.succeeded', withSid()));
    await done1;

    // 用户已开新回合，旧子会话的 created 迟到：meta 必须仍记在开卡回合上。
    const { done: done2 } = await startTurn(t);
    t.onDirEvent(
      sse('session.created', { sessionID: CHILD, parentID: S, agent: 'explore', model: { providerID: 'p1', id: 'm1' } }),
    );
    const last = upserts(t.events).filter((e) => e.toolCallId === CAll).at(-1)!;
    expect(last.turnId).toBe(openedTurnId);
    expect(last.content?.subagent?.model).toBe('p1/m1');
    t.onSse(sse('session.execution.succeeded', withSid()));
    await done2;
    await t.adapter.dispose();
  });

  it('★ v2.3.0：step.first-token / experimental.mcp.event 进已知忽略；无 input.background 时 tool.success(running) + inbox.enqueued(synthetic) 闭环', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = await makeChildAdapter();
    const { done } = await startTurn(a);

    a.onSse(sse('session.step.first-token', withSid({ assistantMessageID: 'm1' })));
    a.onSse(sse('experimental.mcp.event', { id: 'sub_1', server: 's', name: 'done', eventId: 'e1', timestamp: 't', data: {}, cursor: null }));
    expect(auditSpy).not.toHaveBeenCalled();

    // Case 1: 同回合内快子代理完成（session.inbox.enqueued 先于 turn1 execution.succeeded），dispose 不误 sweep 为 canceled
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call_fast', name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_fast', input: { description: 'fast job', prompt: 'run', agent: 'general' } })));
    a.onDirEvent(sse('session.created', { sessionID: 'ses_fast', parentID: S, agent: 'general', model: { providerID: 'p1', id: 'm1' } }));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: 'call_fast', metadata: { sessionID: 'ses_fast', status: 'running' } })));
    a.onSse(sse('session.tool.success', withSid({
      assistantMessageID: 'm1',
      id: 'call_fast',
      content: [{ type: 'text', text: 'working in background' }],
      metadata: { sessionID: 'ses_fast', status: 'running', truncated: false },
    })));
    expect(bgStatus(a.events).at(-1)).toMatchObject({ change: 'started', alive: 1 });

    // v2.3.0 子代理完成经 InboxEnqueued(synthetic) 递送
    a.onSse(sse('session.inbox.enqueued', withSid({
      inboxID: 'msg_syn_fast',
      item: {
        type: 'synthetic',
        payload: {
          text: '<subagent sessionID="ses_fast" state="completed">\nFAST_DONE\n</subagent>',
          description: 'fast job',
          metadata: { source: 'subagent', childID: 'ses_fast', agent: 'General', state: 'completed' },
        },
        delivery: 'steer',
      },
    })));
    expect(bgStatus(a.events).at(-1)).toMatchObject({ change: 'terminated', alive: 0 });
    const fastSettled = upserts(a.events).filter((e) => e.toolCallId === 'call_fast').at(-1)!;
    expect(fastSettled.status).toBe('completed');
    expect(fastSettled.content).toMatchObject({ text: 'FAST_DONE', receipt: false, background: false });
    expect(fastSettled.content?.subagent).toMatchObject({ agentType: 'general', model: 'p1/m1' });

    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    expect(turnEnded(a.events).at(-1)).toMatchObject({ backgroundPending: false });

    const beforeDisposeCount = upserts(a.events).filter((e) => e.toolCallId === 'call_fast').length;
    await a.adapter.dispose();
    const afterDispose = upserts(a.events).filter((e) => e.toolCallId === 'call_fast');
    expect(afterDispose).toHaveLength(beforeDisposeCount);
    auditSpy.mockRestore();
  });
});

describe('OpencodeAdapter resume 上下文水位补推（v2 /message 端点 · TUI 同口径）', () => {
  afterEach(() => vi.unstubAllGlobals());

  const resumeSessionPayload = () => ({ body: JSON.stringify({ data: { id: S } }) });

  it('★ resume 后从 GET /api/session/{id}/message 取最后一条 assistant 五桶和（不再读会话累计）', async () => {
    const a = await makeAdapter({
      resumeSessionId: S,
      deferredStart: true,
      respondDuringStart: true,
      // desc 序：最新在前。首条即最新 assistant。
      respond: (path) => {
        if (path === `/api/session/${S}`) return resumeSessionPayload();
        if (path.startsWith(`/api/session/${S}/message`)) {
          return {
            body: JSON.stringify({
              data: [
                { type: 'assistant', tokens: { input: 500, output: 10, reasoning: 5, cache: { read: 100, write: 0 } } },
                { type: 'assistant', tokens: { input: 999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } } },
              ],
            }),
          };
        }
        return {};
      },
    });
    await a.adapter.start();
    await flushMicrotasks();
    const frames = of(a.events, 'usage.update');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.used).toBe(615); // 500+10+5+100+0（**取最新那条**，非 1998）
    expect(a.calls.some((c) => c.path.startsWith(`/api/session/${S}/message`))).toBe(true);
    // 水位真源被播种（重启后压缩卡 before 有数），回合账不被污染。
    a.onSse(sse('session.compaction.started', withSid({ reason: 'manual' })));
    a.onSse(sse('session.compaction.ended', withSid({ reason: 'manual' })));
    const cardText = String(upserts(a.events).filter((e) => e.toolKind === 'compact').at(-1)?.content?.text ?? '');
    expect(cardText).toContain('615');
    const { done } = await startTurn(a);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    expect(turnEnded(a.events).at(-1)!.usage).toBeUndefined();
    await a.adapter.dispose();
  });

  it('★ 方向断言：desc 序下必须取**最新**一条（从索引 0 正序扫）', async () => {
    const a = await makeAdapter({
      resumeSessionId: S,
      respondDuringStart: true,
      respond: (path) => {
        if (path === `/api/session/${S}`) return resumeSessionPayload();
        if (path.startsWith(`/api/session/${S}/message`)) {
          return {
            body: JSON.stringify({
              data: [
                { type: 'assistant', tokens: { input: 100, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } },
                { type: 'assistant', tokens: { input: 900000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
              ],
            }),
          };
        }
        return {};
      },
    });
    await flushMicrotasks();
    const frames = of(a.events, 'usage.update');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.used).toBe(105); // 首条（最新）= 105，不是尾条（最旧）= 900001
    await a.adapter.dispose();
  });

  it('★ 压缩边界：压缩刚完成、其后无新 assistant → 不发帧（绝不贴回压缩前旧水位）', async () => {
    const a = await makeAdapter({
      resumeSessionId: S,
      respondDuringStart: true,
      respond: (path) => {
        if (path === `/api/session/${S}`) return resumeSessionPayload();
        if (path.startsWith(`/api/session/${S}/message`)) {
          return {
            body: JSON.stringify({
              data: [
                { type: 'compaction', status: 'completed' },
                { type: 'assistant', tokens: { input: 900000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
              ],
            }),
          };
        }
        return {};
      },
    });
    await flushMicrotasks();
    expect(of(a.events, 'usage.update')).toHaveLength(0);
    await a.adapter.dispose();
  });

  it('★ 压缩边界：压缩后已有新 assistant → 取压缩后那条（不取压缩前）', async () => {
    const a = await makeAdapter({
      resumeSessionId: S,
      respondDuringStart: true,
      respond: (path) => {
        if (path === `/api/session/${S}`) return resumeSessionPayload();
        if (path.startsWith(`/api/session/${S}/message`)) {
          return {
            body: JSON.stringify({
              data: [
                { type: 'assistant', tokens: { input: 200, output: 7, reasoning: 0, cache: { read: 0, write: 0 } } },
                { type: 'compaction', status: 'completed' },
                { type: 'assistant', tokens: { input: 900000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
              ],
            }),
          };
        }
        return {};
      },
    });
    await flushMicrotasks();
    const frames = of(a.events, 'usage.update');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.used).toBe(207); // 压缩后那条，非压缩前的 900001
    await a.adapter.dispose();
  });

  it('★ 跳过 output===0 的夭折 assistant', async () => {
    const a = await makeAdapter({
      resumeSessionId: S,
      respondDuringStart: true,
      respond: (path) => {
        if (path === `/api/session/${S}`) return resumeSessionPayload();
        if (path.startsWith(`/api/session/${S}/message`)) {
          return {
            body: JSON.stringify({
              data: [
                { type: 'assistant', tokens: { input: 50, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
                { type: 'assistant', tokens: { input: 300, output: 4, reasoning: 0, cache: { read: 0, write: 0 } } },
              ],
            }),
          };
        }
        return {};
      },
    });
    await flushMicrotasks();
    const frames = of(a.events, 'usage.update');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.used).toBe(304); // 跳过零输出那条
    await a.adapter.dispose();
  });

  it('★ 补拉失败静默降级：非 2xx 不抛错、无 usage.update', async () => {
    const a = await makeAdapter({
      resumeSessionId: S,
      respondDuringStart: true,
      respond: (path) => {
        if (path === `/api/session/${S}`) return resumeSessionPayload();
        if (path.startsWith(`/api/session/${S}/message`)) return { ok: false, status: 500 };
        return {};
      },
    });
    await flushMicrotasks();
    expect(of(a.events, 'usage.update')).toHaveLength(0);
    await a.adapter.dispose();
  });

  it('★ 代次守卫：补拉在途期间已有新 step.ended → 旧快照不回盖、不发降级帧', async () => {
    // resume 补拉是 fire-and-forget，慢 HTTP 可能在新回合推进后才返回。
    let release!: (body: string) => void;
    const gate = new Promise<string>((r) => (release = r));
    const a = await makeAdapter({
      resumeSessionId: S,
      respondDuringStart: true,
      respond: async (path) => {
        if (path === `/api/session/${S}`) return resumeSessionPayload();
        if (path.startsWith(`/api/session/${S}/message`)) {
          return { body: await gate };
        }
        return {};
      },
    });
    const { done } = await startTurn(a);
    // 补拉在途：插入一帧更新鲜的 step 水位（1000+100 = 1100）。
    a.onSse(sse('session.step.ended', withSid({ tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } })));
    // 放行补拉：其旧快照值（6）**不得**回盖 1100。
    release(JSON.stringify({ data: [{ type: 'assistant', tokens: { input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }] }));
    await flushMicrotasks();
    const frames = of(a.events, 'usage.update');
    expect(frames).toHaveLength(1); // 只有 step 那帧，补拉被代次守卫丢弃
    expect(frames[0]!.used).toBe(1100);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter v2 原生 steer（delivery:"steer" + inbox.delivered 回执）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 409 = 该 id 此前已投递过 → 按已投递处理（返 true，绝不当拒绝去重发）', async () => {
    // 真机实证（v2.0.20）：同 id 重投必 409 `ConflictError: Prompt message ID conflicts
    // with an existing durable record`；id 命名空间**按项目(cwd)持久**（换会话复用同 id
    // 也 409），且与 id 格式无关、只与「是否用过」有关。
    // 最典型来路 = 上一次 steer 超时（`api()` 超时只断客户端 socket、服务端其实已入队）
    // 后的重试。若把 409 当「被拒绝」→ 调用方降级排队 → 同一段文本被再发一次。
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = await makeAdapter({ respond: (path) => (path.includes('/prompt') ? { ok: false, status: 409 } : {}) });
    const { done: p } = await startTurn(a);
    await expect(a.adapter.steer('补一句', undefined, 'q-dup')).resolves.toBe(true);
    // 已投递 ⇒ 不得记成「被拒绝」（否则诊断面板会把它当协议异常，掩盖真实拒绝）。
    expect(auditSpy).not.toHaveBeenCalledWith('opencode', 'rejected-method', expect.anything(), expect.stringContaining('409'));
    // 登记仍在：真正的确认照旧由 delivered 给出。
    a.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_q-dup' })));
    const confirms = of(a.events, 'steer.confirmed');
    expect(confirms).toHaveLength(1);
    expect(confirms[0]!.messageId).toBe('q-dup');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });

  it('★ 无 id 的 409（异常冲突）仍如实记审计并返 false', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = await makeAdapter({ respond: (path) => (path.includes('/prompt') ? { ok: false, status: 409 } : {}) });
    const { done: p } = await startTurn(a);
    await expect(a.adapter.steer('补一句')).resolves.toBe(false);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'rejected-method', expect.stringContaining('delivery=steer'), expect.stringContaining('409'));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });

  it('★ 锚点前置：`delivered` **早于** POST 响应到达也能当场确认（无需早到兜底容器）', async () => {
    let releaseSteer: (body: string) => void = () => undefined;
    const gate = new Promise<string>((r) => (releaseSteer = r));
    let promptCount = 0;
    const a = await makeAdapter({
      modelId: 'p1/m',
      onFetch: (path) => {
        if (!path.includes('/prompt')) return undefined;
        promptCount += 1;
        if (promptCount === 2) {
          return gate.then((body) => new Response(body, { status: 200 }));
        }
        return undefined;
      },
    });
    const { done: p } = await startTurn(a);

    const steering = a.adapter.steer('补一句', undefined, 'q-early');
    await Promise.resolve();
    // 引擎的 delivered 先到 —— 此时 POST 响应**还没回来**。锚点前置的意义就在这：
    // inboxID 在发请求前就已知（`msg_` + 队列项 id），故此刻已能确认。
    a.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_q-early' })));
    const confirms = of(a.events, 'steer.confirmed');
    expect(confirms, '锚点已前置：无需等响应').toHaveLength(1);
    expect(confirms[0]!.messageId).toBe('q-early');

    releaseSteer(JSON.stringify({ data: { id: 'msg_q-early' } }));
    await expect(steering).resolves.toBe(true);
    // 确认只发一次（响应落地不得重复补发）。
    expect(of(a.events, 'steer.confirmed')).toHaveLength(1);

    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('★ 回合收尾**不**清登记：引擎在收尾同批/下一回合起始才消费时，确认不丢', async () => {
    const a = await makeAdapter({ respond: () => ({ body: JSON.stringify({ data: { id: 'msg_late' } }) }) });
    const { done: p } = await startTurn(a);
    await a.adapter.steer('补一句', undefined, 'q-late');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    // 收尾之后引擎才报「消费了」：`delivery:"steer"` 只在**下一个步边界** promote，
    // 收尾边缘投的那条会被留到下一轮 —— 若在 finishTurn 清登记，这次确认就永久丢失，
    // 回显只能退化成 60s 超时兜底（且 turnId 错记）。
    a.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_late' })));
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
    const bad = await makeAdapter({ respond: (path) => (path.includes('/prompt') ? { ok: false, status: 500 } : {}) });
    let { done: bp } = await startTurn(bad);
    await expect(bad.adapter.steer('x', undefined, 'q1')).resolves.toBe(false);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'rejected-method', expect.stringContaining('delivery=steer'), expect.stringContaining('500'));
    bad.onSse(sse('session.execution.succeeded', withSid()));
    await bp;
    await bad.adapter.dispose();

    // ② HTTP 200 但正文是 SPA HTML（v2 对未注册路径的假成功）→ 绝不能当真注入。
    const html = await makeAdapter({ respond: (path) => (path.includes('/prompt') ? { body: '<!doctype html><html></html>' } : {}) });
    ({ done: bp } = await startTurn(html));
    await expect(html.adapter.steer('x', undefined, 'q2')).resolves.toBe(false);
    // 该路径由 `api()` 统一记 protocol-mismatch（不重复记 rejected-method）。
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'protocol-mismatch', expect.stringContaining('/prompt'), expect.stringContaining('text/html'));
    html.onSse(sse('session.execution.succeeded', withSid()));
    await bp;
    await html.adapter.dispose();

    // ③ 引擎把 steer **降级成 queue**（回执 delivery 说了算）→ false，让调用方走队首降级。
    const downgraded = await makeAdapter({ respond: () => ({ body: JSON.stringify({ data: { id: 'msg_q', delivery: 'queue' } }) }) });
    ({ done: bp } = await startTurn(downgraded));
    await expect(downgraded.adapter.steer('x', undefined, 'q3')).resolves.toBe(false);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'protocol-mismatch', expect.stringContaining('delivery=steer'), expect.stringContaining('delivery=queue'));
    downgraded.onSse(sse('session.execution.succeeded', withSid()));
    await bp;
    await downgraded.adapter.dispose();

    // ④ **未给 id** 时（移动端本机项等）才可能协议漂移：200 但无 inbox id → 注入已成功
    //    （返 true），但确认会退化为 60s 超时，故必须留痕。
    const noId = await makeAdapter({ respond: (path) => (path.includes('/prompt') ? { body: JSON.stringify({ data: {} }) } : {}) });
    ({ done: bp } = await startTurn(noId));
    await expect(noId.adapter.steer('x')).resolves.toBe(true);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'protocol-mismatch', expect.stringContaining('delivery=steer'), expect.stringContaining('no inbox id'));
    noId.onSse(sse('session.execution.succeeded', withSid()));
    await bp;
    await noId.adapter.dispose();

    auditSpy.mockRestore();
  });

  it('★ 引擎**取消**该输入 → 消掉待确认并记审计（绝不冒充「已消费」）', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = await makeAdapter({ respond: () => ({ body: JSON.stringify({ data: { id: 'msg_c' } }) }) });
    const { done: p } = await startTurn(a);
    await a.adapter.steer('补一句', undefined, 'q-cancel');
    a.onSse(sse('session.inbox.cancelled', withSid({ inboxID: 'msg_c' })));
    // 取消后即便再来 delivered 也不再确认（登记已消）。
    a.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_c' })));
    expect(of(a.events, 'steer.confirmed')).toHaveLength(0);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'rejected-method', expect.stringContaining('delivery=steer'), expect.stringContaining('未进入模型'));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });

  it('★ 不是我们投的 inbox 取消 → 正常流量，不记账', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = await makeAdapter();
    const { done: p } = await startTurn(a);
    a.onSse(sse('session.inbox.cancelled', withSid({ inboxID: 'someone-else' })));
    expect(auditSpy).not.toHaveBeenCalled();
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });

  it('cancelSteer：DELETE inbox 后由 session.inbox.cancelled 确认', async () => {
    // 引擎回执精确回显我们自带的 id（与 steer() 的锚点前置契约一致）。
    const a = await makeAdapter({
      respond: (path, body) =>
        path.includes('/prompt') ? { body: JSON.stringify({ data: { id: String(body?.id ?? 'msg_run') } }) } : {},
    });
    const { done: p } = await startTurn(a);

    // ① 撤销成功路径：DELETE 精确指向该 inbox 条目；2xx（尤其 204）本身**不作数**
    //    —— 服务端删除 handler 会吞 InboxConflictError，必须等 cancelled 事件裁决。
    await expect(a.adapter.steer('补一句', undefined, 'q-cancel')).resolves.toBe(true);
    const cancelling = a.adapter.cancelSteer('q-cancel');
    // **204 不作数**：DELETE 已发出并返回（空 200/204），事件未到前绝不能判成功。
    let settled = false;
    void cancelling.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(settled, '事件到达前不得判撤销成功').toBe(false);
    const del = a.calls.find((c) => c.method === 'DELETE');
    expect(del?.path).toBe('/api/session/ses_1/inbox/msg_q-cancel');
    a.onSse(sse('session.inbox.cancelled', withSid({ inboxID: 'msg_q-cancel' })));
    await expect(cancelling).resolves.toBe('cancelled');
    // 引擎事件照常下发；撤回 waiter 在途 = 用户主动撤回，reason 如实标 'user'
    //（引擎自行丢弃才是 'engine'）。SessionManager 侧按 messageId 去重。
    const cancelled = of(a.events, 'steer.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.messageId).toBe('q-cancel');
    expect(cancelled[0]!.reason).toBe('user');

    // ② delivered 事件：DELETE 之后引擎仍消费了该输入 → 'consumed'（绝不假报撤销），
    //    且确认照旧（steer.confirmed 由 SessionManager 收口回显）。
    await expect(a.adapter.steer('再补一句', undefined, 'q-delivered')).resolves.toBe(true);
    const consumed = a.adapter.cancelSteer('q-delivered');
    a.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_q-delivered' })));
    await expect(consumed).resolves.toBe('consumed');
    expect(of(a.events, 'steer.confirmed').map((e) => e.messageId)).toEqual(['q-delivered']);

    // ③ 无待确认登记（已 delivered 消账 / 从未投过）→ 'consumed'，且不再发 DELETE。
    const before = a.calls.length;
    await expect(a.adapter.cancelSteer('q-never')).resolves.toBe('consumed');
    expect(a.calls.slice(before).some((c) => c.method === 'DELETE')).toBe(false);
    // 没有任何一条 steer 被误报成撤销。
    expect(of(a.events, 'steer.cancelled')).toHaveLength(1);

    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('cancelSteer：并发两次撤回复用同一在途裁决，只发一次 DELETE', async () => {
    const a = await makeAdapter({
      respond: (path, body) =>
        path.includes('/prompt') ? { body: JSON.stringify({ data: { id: String(body?.id ?? 'msg_run') } }) } : {},
    });
    const { done: p } = await startTurn(a);
    await expect(a.adapter.steer('补一句', undefined, 'q-dup')).resolves.toBe(true);

    // 双击/双端并发：第二次调用直接复用第一次的 waiter，绝不把先到的调用方
    // 以假 'unknown' 结算（旧实现正是这样制造「一败一成」两条相反回执）。
    const first = a.adapter.cancelSteer('q-dup');
    const second = a.adapter.cancelSteer('q-dup');
    await new Promise((r) => setTimeout(r, 0));
    expect(a.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);

    a.onSse(sse('session.inbox.cancelled', withSid({ inboxID: 'msg_q-dup' })));
    await expect(first).resolves.toBe('cancelled');
    await expect(second).resolves.toBe('cancelled');

    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('cancelSteer：撤回后同 id 再引导，409 不得当成已投递', async () => {
    let promptCalls = 0;
    const a = await makeAdapter({
      respond: (path, body) => {
        if (!path.includes('/prompt')) return {};
        promptCalls += 1;
        // 引擎 prompt id 按项目持久：撤回后同 id 重投必 409。
        if (promptCalls >= 2) return { ok: false, status: 409, body: JSON.stringify({ _tag: 'ConflictError' }) };
        return { body: JSON.stringify({ data: { id: String(body?.id ?? 'msg_run'), delivery: 'steer' } }) };
      },
    });
    const { done: p } = await startTurn(a);

    await expect(a.adapter.steer('补一句', undefined, 'q-resteer')).resolves.toBe(true);
    a.onSse(sse('session.inbox.cancelled', withSid({ inboxID: 'msg_q-resteer' })));

    // 同 id 重投：必须如实返 false（调用方降级队首排队），不能按「超时重试已入队」
    // 返 true —— 否则这次引导从未进入引擎，60s 兜底却会假回显成已送达。
    await expect(a.adapter.steer('补一句', undefined, 'q-resteer')).resolves.toBe(false);
    // pendingSteerAck 不得保留残留：就算迟来 delivered 也不得误确认。
    a.onSse(sse('session.inbox.delivered', withSid({ inboxID: 'msg_q-resteer' })));
    expect(of(a.events, 'steer.confirmed')).toHaveLength(0);

    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter v2 端点接线', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 中断走 …/interrupt（v1 是 /abort）', async () => {
    const a = await makeAdapter();
    await a.adapter.cancel();
    const call = a.calls.find((c) => c.path.includes('/interrupt'));
    expect(call?.path).toBe('/api/session/ses_1/interrupt');
    expect(call?.method).toBe('POST');
    await a.adapter.dispose();
  });

  it('★ fork 读 v2 信封 {data:{id}}（v1 是裸 {id}）', async () => {
    const a = await makeAdapter({
      respond: (path) => (path.includes('/fork') ? { body: JSON.stringify({ data: { id: 'ses_forked' } }) } : {}),
    });
    const r = await a.adapter.fork!();
    expect(r).toEqual({ engineSessionId: 'ses_forked' });
    expect(a.calls.find((c) => c.path.includes('/fork'))?.path).toBe('/api/session/ses_1/fork');
    await a.adapter.dispose();
  });

  it('★ 发送前同步会话级模型与 agent（v2 把它们移出 prompt body）', async () => {
    const a = await makeAdapter({ modelId: 'prov/m1' });
    const { done: p } = await startTurn(a, 'x', undefined, 'high');
    const model = a.calls.find((c) => c.path.endsWith('/model'));
    expect(model?.path).toBe('/api/session/ses_1/model');
    expect(model?.body).toEqual({ model: { id: 'm1', providerID: 'prov', variant: 'high' } });
    const agent = a.calls.find((c) => c.path.endsWith('/agent'));
    expect(agent?.body).toEqual({ agent: 'build' });
    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('★ setModel 已建会话时立即切换，不等下一条 prompt', async () => {
    const a = await makeAdapter({ modelId: 'prov/m1' });

    await a.adapter.setModel('prov/m2');

    const model = a.calls.findLast((c) => c.path.endsWith('/model'));
    expect(model?.path).toBe('/api/session/ses_1/model');
    expect(model?.body).toEqual({ model: { id: 'm2', providerID: 'prov' } });
    expect(a.calls.some((c) => c.path.endsWith('/prompt'))).toBe(false);
    expect(of(a.events, 'models.update').at(-1)).toMatchObject({ current: 'prov/m2' });
    await a.adapter.dispose();
  });

  it('★ setModel 保留当前回合实际使用的 thinking variant', async () => {
    const a = await makeAdapter({ modelId: 'prov/m1' });
    const { done } = await startTurn(a, 'x', undefined, 'high');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    a.session.calls.length = 0;

    await a.adapter.setModel('prov/m2');

    expect(a.calls.findLast((c) => c.path.endsWith('/model'))?.body).toEqual({
      model: { id: 'm2', providerID: 'prov', variant: 'high' },
    });
    await a.adapter.dispose();
  });

  it('★ setModel 被引擎拒绝时上抛且不广播新模型', async () => {
    const a = await makeAdapter({
      modelId: 'prov/m1',
      respond: (path) => (path.endsWith('/model') ? { ok: false, status: 500, body: '{}' } : undefined),
    });

    await expect(a.adapter.setModel('prov/m2')).rejects.toThrow(/500/);

    expect(of(a.events, 'models.update').some((e) => e.current === 'prov/m2')).toBe(false);
    await a.adapter.dispose();
  });

  it('plan 模式 → 会话 agent = plan', async () => {
    const a = await makeAdapter({ planMode: true });
    const { done } = await startTurn(a, 'x');
    expect(a.calls.find((c) => c.path.endsWith('/agent'))?.body).toEqual({ agent: 'plan' });
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ HTML 假成功防御：200 + text/html 时 ok=false（不当空数据吞掉）', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const a = await makeAdapter({
      respond: (path) => (path.includes('/fork') ? { body: '<!doctype html>\n<html>…' } : undefined),
    });
    await expect(a.adapter.fork!()).resolves.toBeNull();
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'protocol-mismatch', '/api/session/ses_1/fork', expect.stringContaining('text/html'));
    auditSpy.mockRestore();
    await a.adapter.dispose();
  });

  it('★ 额外目录预放行用 v2 的 permission 规则形状 {action,resource,effect}', async () => {
    const a = await makeAdapter({ cwd: '.', extraDirs: ['D:\\other'], deferredStart: true });
    await a.adapter.start();
    const createCall = a.calls.find((c) => c.method === 'POST' && c.path === '/api/session');
    const rules = (createCall?.body as { permissions?: Json[] } | undefined)?.permissions ?? [];
    // v2.0.26 起引擎默认不再对 cwd 外访问弹卡；这里显式加回 `ask *`，
    // 额外根与引擎内部目录的 allow 必须排在其后（权限规则后匹配覆盖前匹配）。
    expect(rules[0]).toMatchObject({ action: 'external_directory', resource: '*', effect: 'ask' });
    expect(rules[1]).toMatchObject({ action: 'external_directory', effect: 'allow' });
    expect(String(rules[1]!.resource)).toContain('D:/other');
    // 引擎内部目录（tool-output / tmp / config / shell 输出）必须放行，否则模型
    // 按系统提示访问它们时会弹卡。
    const internal = rules.slice(2);
    expect(internal).toHaveLength(4);
    for (const rule of internal) expect(rule).toMatchObject({ action: 'external_directory', effect: 'allow' });
    const resources = internal.map((r) => String(r.resource));
    expect(resources.some((r) => r.endsWith('/opencode/shell/*/*'))).toBe(true);
    expect(resources.some((r) => r.endsWith('/opencode/tool-output/*'))).toBe(true);
    await a.adapter.dispose();
  });

  it('★ 无额外目录时仍带 `ask *` + 引擎内部目录 allow（恢复 v2.0.26 前的权限语义）', async () => {
    const a = await makeAdapter({ cwd: '.', deferredStart: true });
    await a.adapter.start();
    const createCall = a.calls.find((c) => c.method === 'POST' && c.path === '/api/session');
    const rules = (createCall?.body as { permissions?: Json[] } | undefined)?.permissions ?? [];
    expect(rules[0]).toEqual({ action: 'external_directory', resource: '*', effect: 'ask' });
    expect(rules).toHaveLength(5);
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter 工具卡（v2 事件族）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('input.started 出 in_progress 卡；success 收 completed 并落结果全文', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    const long = 'x'.repeat(40_000);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call_r1', name: 'read' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_r1', input: { path: 'a.ts' } })));
    a.onSse(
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
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ 终态帧不覆盖 called 主体：glob/grep/shell 保留 pattern/command（真机 `Grepped grep` 回归）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    const feed = (id: string, name: string, input: Json, failed = false): void => {
      a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id, name })));
      a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id, input })));
      a.onSse(
        sse(failed ? 'session.tool.failed' : 'session.tool.success', withSid({
          assistantMessageID: 'm1',
          id,
          ...(failed ? { error: { message: 'boom' } } : { content: [{ type: 'text', text: 'ok' }] }),
          metadata: {},
        })),
      );
    };
    feed('call_g1', 'glob', { pattern: '**/*.ts' });
    feed('call_g2', 'grep', { pattern: 'omp update' });
    feed('call_g3', 'shell', { command: 'npm prefix -g' });
    feed('call_g4', 'grep', { pattern: 'failed pattern' }, true);
    const lastOf = (id: string): { title?: string; status?: string } | undefined =>
      upserts(a.events).filter((e) => e.toolCallId === id).at(-1);
    // 断言**终态帧**（只断言最后一帧标题会被「终态帧整帧丢失」骗过）。
    expect(lastOf('call_g1')).toMatchObject({ title: '**/*.ts', status: 'completed' });
    expect(lastOf('call_g2')).toMatchObject({ title: 'omp update', status: 'completed' });
    expect(lastOf('call_g3')).toMatchObject({ title: 'npm prefix -g', status: 'completed' });
    expect(lastOf('call_g4')).toMatchObject({ title: 'failed pattern', status: 'failed' });

    // called 先于 input.started（乱序）：started 回读缓存，不得把标题打回工具名。
    // v2 真帧的 called 自带 name（终态帧才可能缺）；不带 name 的乱序帧按未知名守卫丢弃。
    a.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_g5', name: 'grep', input: { pattern: 'late start' } })),
    );
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call_g5', name: 'grep' })));
    expect(lastOf('call_g5')?.title).toBe('late start');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ 内核契约：终态帧必须 merge 开卡 content（matches），不得整卡替换', async () => {
    // 内核件 `lifecycle/toolCardRegistry` 的结构性保证：终态只做逐键 merge，开卡时
    // 写入、终态帧未声明的 content 键必须原样保留。v2 的 success/failed 帧只带结果
    // 正文，若适配器按「整卡替换」重建，开卡结构（这里是引擎自报的 matches）会静默
    // 消失 —— 事件层与渲染层都看不出来。真红锚点：把 registry 的 mergeContent 退化
    // 成 `return patch`，本用例必红；还原后必绿。
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call_m1', name: 'grep' })));
    // 开卡带 input.matches（toolInputContent → content.matches）；终态只带结果正文 text。
    a.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_m1', input: { pattern: 'x', matches: 3 } })),
    );
    a.onSse(
      sse('session.tool.success', withSid({
        assistantMessageID: 'm1',
        id: 'call_m1',
        content: [{ type: 'text', text: 'ok' }],
        metadata: {},
      })),
    );
    const last = upserts(a.events).filter((e) => e.toolCallId === 'call_m1').at(-1)!;
    // 终态帧是 struct 整卡重建：text 被结果覆盖，但开卡的 matches 必须仍在。
    expect(last.content).toMatchObject({ text: 'ok', matches: 3 });
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
    await a.adapter.dispose();
  });

  it('★ 回合收尾清空主体缓存（防跨回合 callId 复用串标题）', async () => {
    const a = await makeAdapter();
    const { done: done1 } = await startTurn(a);
    a.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_c1', name: 'glob', input: { pattern: '**/*.ts' } })),
    );
    expect(upserts(a.events).filter((e) => e.toolCallId === 'call_c1').at(-1)!.title).toBe('**/*.ts');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done1;

    // 下一回合复用同 callId 但不带 pattern：标题绝不得串用上一回合的 '**/*.ts'。
    const { done: done2 } = await startTurn(a);
    a.onSse(
      sse('session.tool.input.started', withSid({ assistantMessageID: 'm2', id: 'call_c1', name: 'glob' })),
    );
    expect(upserts(a.events).filter((e) => e.toolCallId === 'call_c1').at(-1)!.title).not.toBe('**/*.ts');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done2;
    await a.adapter.dispose();
  });

  it('tool.failed → failed 卡 + error 正文', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call_f1', name: 'shell' })));
    a.onSse(
      sse('session.tool.failed', withSid({
        assistantMessageID: 'm1',
        id: 'call_f1',
        error: { type: 'exit', message: '命令失败' },
      })),
    );
    const last = upserts(a.events).filter((e) => e.toolCallId === 'call_f1').at(-1)!;
    expect(last.status).toBe('failed');
    expect(last.content?.text).toBe('命令失败');
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done;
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
    const a = await makeAdapter();
    const { done: p } = await startTurn(a);

    a.onSse(
      sse('form.created', {
        form: {
          id: 'frm-1',
          sessionID: S,
          title: '选一个',
          // 真机字段形状（question 工具的 `toField`）：题干在 description、
          // title 是 header、选项 id 是 value —— 没有 `label` 这个字段。
          fields: [
            {
              key: 'q0',
              title: '偏好',
              description: '你更喜欢？',
              type: 'string',
              options: [{ value: 'cat', label: '猫' }],
              custom: true,
            },
          ],
        },
      }),
    );

    const q = of(a.events, 'permission.request');
    expect(q).toHaveLength(1);
    expect(q[0]!.isQuestion).toBe(true);
    expect(q[0]!.requestId).toBe('frm-1#0');
    expect(q[0]!.title).toBe('你更喜欢？');
    expect(q[0]!.body).toContain('偏好');
    expect(q[0]!.options?.map((o) => o.optionId)).toEqual(['cat', 'skip']);
    expect(of(a.events, 'session.status').some((e) => e.status === 'awaiting')).toBe(true);

    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('★ 子会话 `session.created` 经目录通道到达 → 卡面 model 徽标有源（不再恒空）', async () => {
    // 真机实测：子会话模型**只出现在 `session.created`**（`session.model.selected` 只对父
    // 会话发过），而该帧 `data.sessionID` 是**子会话 id** → hub 按会话键派发，父 adapter
    // 只订阅父 id ⇒ 父侧收不到 → `childModels` 填不上 → 卡面 `model` 恒空。
    // 修法：目录通道上补收 `parentID === 本会话` 的 announce。
    const a = await makeAdapter();

    a.onDirEvent(
      sse('session.created', {
        sessionID: 'child-1',
        parentID: S,
        agent: 'explore',
        model: { providerID: 'p1', modelID: 'm1' },
      }),
    );
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call-c1', name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call-c1', input: { description: 'sub' } })));
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: 'call-c1', metadata: { sessionID: 'child-1', status: 'running' } })));
    expect(upserts(a.events).filter((e) => e.toolCallId === 'call-c1').at(-1)?.content?.subagent?.model).toBe('p1/m1');

    // 别会话的子会话 announce 不得串进本适配器（目录级通道是广播的）。
    a.onDirEvent(
      sse('session.created', { sessionID: 'child-x', parentID: 'other', model: { providerID: 'p1', modelID: 'm1' } }),
    );
    // 确认父子路由没误接 child-x 后再开第二张卡验证不会串model。
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: 'call-cx', name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call-cx', input: { description: 'subx' } })));
    expect(upserts(a.events).filter((e) => e.toolCallId === 'call-cx').at(-1)?.content?.subagent?.model).toBeUndefined();

    await a.adapter.dispose();
  });

  it('★ `compact()` + 引擎 `compaction.started` → 只建一张卡，收尾闭合同一张（无孤儿）', async () => {
    // 真机实测：`compact()` 先发 `compact-<t1>`，引擎 `started` 又建 `compact-<t2>` 并覆盖
    // `compactionCardId`，收尾只认 t2 → **t1 永久 in_progress**（连做两次压缩孤儿 2 张）。
    const a = await makeAdapter({ respond: (path) => (path.includes('/compact') ? { ok: true, body: '{}' } : {}) });
    const { done: p } = await startTurn(a);

    await a.adapter.compact();
    const started = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(started).toHaveLength(1);
    const cardId = started[0]!.toolCallId;

    // 引擎的 started 到达：复用本端卡，不另建。
    a.onSse(sse('session.compaction.started', withSid()));
    expect(upserts(a.events).filter((e) => e.toolKind === 'compact')).toHaveLength(1);

    a.onSse(sse('session.compaction.ended', withSid()));
    const cards = upserts(a.events).filter((e) => e.toolKind === 'compact');
    const done = cards.at(-1)!;
    expect(done.toolCallId).toBe(cardId); // 收尾闭合的就是起跑那张 → 无孤儿
    expect(done.status).toBe('completed');

    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });

  it('★ 压缩收尾即清态：引擎**自发**压缩（未经 `compact()`）仍会建卡', async () => {
    // 修孤儿卡不能把自发压缩的卡一起修没：若 `compactionCardId` 收尾后不清，下一次
    // 引擎自发压缩会命中「已有在跑卡」守卫而永不建卡（自动压缩全程无提示）。
    const a = await makeAdapter({ respond: (path) => (path.includes('/compact') ? { ok: true, body: '{}' } : {}) });
    const { done: p } = await startTurn(a);

    await a.adapter.compact();
    a.onSse(sse('session.compaction.ended', withSid()));
    const afterFirst = upserts(a.events).filter((e) => e.toolKind === 'compact').length;

    // 引擎自发压缩（没有本端 compact() 起跑帧）。
    a.onSse(sse('session.compaction.started', withSid()));
    const cards = upserts(a.events).filter((e) => e.toolKind === 'compact');
    expect(cards.length).toBe(afterFirst + 1);
    expect(cards.at(-1)!.status).toBe('in_progress');

    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    await a.adapter.dispose();
  });
});

/**
 * 2026-10-03 真机事故回归：opencode 会话在 yolo 下派**前台** general 子代理，
 * 子代理读仓库文件触发 `external_directory` 权限；该 `permission.asked` 的会话键是
 * **子会话 id**，父适配器只订阅父会话、`onChildSse` 又没有 `permission.asked` 分支
 * → 事件被 default 静默丢弃 → 引擎侧 `Deferred.await` 永不解 → 工具挂死 30 分钟 →
 * 父回合零 SSE 事件 → 看门狗开火中断，4 张卡全 Canceled。
 *
 * 修法三条（缺一不可）：
 *   1. `createSession` 显式带 `location.directory`（会话不再被注册到 userData → 仓库
 *      读不再算「外部目录」，从源头消掉这一类 ask）；
 *   2. `onChildSse` 补 `permission.asked` / `form.created` 分支 + 子会话路由；
 *   3. `onToolEvent` 接 `turnWatchdog.holdTool/releaseTool`（契约 247）。
 * 注意：③ 必须与 ② 同批 —— 只有 ③ 会把「30 分钟失败」放大成「6 小时挂死」。
 */
describe('OpencodeAdapter 子代理权限/表单路由与看门狗让位（2026-10-03 事故回归）', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** 建一个把子会话 listener 暴露出来的适配器（驱动 onChildSse）。 */
  async function makeChildAdapter(opts?: {
    permissionMode?: 'default' | 'auto' | 'yolo';
    unattended?: boolean;
    respond?: (path: string) => { ok?: boolean; status?: number; body?: string };
  }): Promise<TestOpencodeAdapter & { child: (evt: OpencodeSseEvent) => void }> {
    const a = await makeAdapter({
      permissionMode: opts?.permissionMode,
      unattended: opts?.unattended,
      respond: opts?.respond,
    });
    return {
      ...a,
      get calls() {
        return a.calls;
      },
      // 显式判空：夹具失效（openChild 未建立订阅）要与真实缺陷区分开，别让裸 `!` 抛
      // 成 `undefined is not a function` 那种无意义假红。
      child: (evt) => {
        if (!a.session.hasListener(CHILD)) {
          throw new Error('child listener not established — openChild did not subscribe');
        }
        a.onSse(evt);
      },
    };
  }

  const CAll = 'call_sub1';
  const CHILD = 'ses_child1';

  /** 驱动父卡 → 建立子会话订阅（progress 带子会话 id）。 */
  function openChild(a: TestOpencodeAdapter): void {
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CAll, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CAll, input: { description: 'find name' } })));
    a.onSse(
      sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CAll, metadata: { sessionID: CHILD, status: 'running' } })),
    );
  }

  it('★ 子会话 permission.asked 在 yolo 下自动放行，且 reply 打到**子会话**路由（不是父会话）', async () => {
    const t = await makeChildAdapter({ permissionMode: 'yolo' });
    openChild(t);
    t.child(sse('permission.asked', { sessionID: CHILD, id: 'per_kid1', action: 'external_directory', resources: ['D:\\other\\*'] }));
    await Promise.resolve();
    const reply = t.calls.find((c) => c.path.includes('/permission/'));
    // 用父会话 id 回子请求 → 服务端 requireOwnedRequest 404 → 子代理永久挂起。
    expect(reply?.path).toBe(`/api/session/${CHILD}/permission/per_kid1/reply`);
    expect(reply?.body).toEqual({ decision: 'always' }); // yolo → always
    expect(perms(t.events)).toHaveLength(0); // 自动档不出卡
    await t.adapter.dispose();
  });

  it('★ 子会话 permission.asked 在 default 档出卡，应答经记账路由回子会话', async () => {
    const t = await makeChildAdapter({ permissionMode: 'default' });
    openChild(t);
    t.child(sse('permission.asked', { sessionID: CHILD, id: 'per_kid2', action: 'external_directory', resources: ['D:\\other\\*'] }));
    const cards = perms(t.events);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.requestId).toBe('per_kid2');
    void t.adapter.answerPermission('per_kid2', 'once');
    await Promise.resolve();
    const replies = t.calls.filter((c) => c.path.includes('/permission/per_kid2/reply'));
    expect(replies).toHaveLength(1);
    expect(replies[0]!.path).toBe(`/api/session/${CHILD}/permission/per_kid2/reply`);
    // 已出账：再次应答不得再路由回子会话（已从 childSessionByPermission 移除）。
    void t.adapter.answerPermission('per_kid2', 'once');
    await Promise.resolve();
    expect(t.calls.filter((c) => c.path.includes(`/api/session/${CHILD}/permission/per_kid2/reply`))).toHaveLength(1);
    await t.adapter.dispose();
  });

  it('★ 子会话 form.created（子代理调 question 工具）出卡，reply 打到子会话路由', async () => {
    const t = await makeChildAdapter({ permissionMode: 'default' });
    openChild(t);
    t.child(
      sse('form.created', {
        form: {
          id: 'frm_kid',
          sessionID: CHILD,
          title: 'Q',
          fields: [{ key: 'q0', title: 'Q1', description: '要不要继续？', type: 'string', options: [{ value: 'yes', label: '是' }], custom: true }],
        },
      }),
    );
    const cards = perms(t.events);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.requestId).toBe('frm_kid#0');
    await t.adapter.answerPermission('frm_kid#0', 'yes');
    await flushMicrotasks(60);
    const reply = t.calls.find((c) => c.path.includes('/form/frm_kid/reply'));
    expect(reply?.path).toBe(`/api/session/${CHILD}/form/frm_kid/reply`);
    expect(reply?.body).toEqual({ answer: { q0: 'yes' } });
    await t.adapter.dispose();
  });

  it('★ 子会话 form.replied（他端作答）→ 定格子代理卡（与父分支同构，不得漏）', async () => {
    const t = await makeChildAdapter({ permissionMode: 'default' });
    openChild(t);
    t.child(
      sse('form.created', {
        form: { id: 'frm_kid', sessionID: CHILD, title: 'Q', fields: [{ key: 'q0', title: 'Q1', description: '继续？', type: 'string', options: [{ value: 'yes', label: '是' }], custom: true }] },
      }),
    );
    expect(perms(t.events)).toHaveLength(1);
    // 他端（TUI/官方 Web）答了子代理表单 → 本端卡必须定格（否则永久挂在等待态）。
    t.child(sse('form.replied', { id: 'frm_kid', sessionID: CHILD, answer: { q0: 'yes' } }));
    const resolved = of(t.events, 'permission.resolved');
    expect(resolved.some((e) => e.requestId === 'frm_kid#0')).toBe(true);
    await t.adapter.dispose();
  });

  it('★ 子会话 form.cancelled（引擎权威结算）→ 定格子代理卡', async () => {
    const t = await makeChildAdapter({ permissionMode: 'default' });
    openChild(t);
    t.child(
      sse('form.created', {
        form: { id: 'frm_kid', sessionID: CHILD, title: 'Q', fields: [{ key: 'q0', title: 'Q1', description: '继续？', type: 'string', options: [{ value: 'yes', label: '是' }], custom: true }] },
      }),
    );
    t.child(sse('form.cancelled', { id: 'frm_kid', sessionID: CHILD }));
    const resolved = of(t.events, 'permission.resolved');
    expect(resolved.some((e) => e.requestId === 'frm_kid#0')).toBe(true);
    await t.adapter.dispose();
  });

  it('★ cancel() 对子会话表单发 DELETE 打**子会话**路由（打父路由 → 服务端 TTL=infinity 永不回收）', async () => {
    const t = await makeChildAdapter({ permissionMode: 'default' });
    openChild(t);
    t.child(
      sse('form.created', {
        form: { id: 'frm_kid', sessionID: CHILD, title: 'Q', fields: [{ key: 'q0', title: 'Q1', description: '继续？', type: 'string', options: [{ value: 'yes', label: '是' }], custom: true }] },
      }),
    );
    await t.adapter.cancel();
    await flushMicrotasks(60);
    const del = t.calls.find((c) => c.method === 'DELETE' && c.path.includes('/form/frm_kid'));
    expect(del?.path.startsWith(`/api/session/${CHILD}/form/frm_kid`)).toBe(true);
    await t.adapter.dispose();
  });

  it('★ 台账缺失的子会话表单：经全局表单清单反查 sessionID，reply 打子会话路由（非父会话）', async () => {
    // 会话恢复/进程重启后引擎侧表单仍 pending（TTL=infinity），本端无台账 —— 必须靠
    // GET /api/form 的 Form.Info.sessionID 反查归属，否则打到父会话 → 404「点了没反应」。
    const t = await makeChildAdapter({
      permissionMode: 'default',
      respond: (path) => {
        if (path === '/api/form') return { body: JSON.stringify({ data: [{ id: 'frm_kid', sessionID: CHILD, title: 'Q' }] }) };
        if (path.includes(`/api/session/${CHILD}/form/frm_kid`)) {
          return { body: JSON.stringify({ data: { id: 'frm_kid', sessionID: CHILD, title: 'Q', state: { status: 'pending' }, fields: [{ key: 'q0', title: 'Q1', description: '继续？', type: 'string', options: [{ value: 'yes', label: '是' }], custom: true }] } }) };
        }
        return {};
      },
    });
    openChild(t);
    // 直接走「台账缺失」作答路径（卡 requestId 形如 frm_…）——不先建台账。
    await t.adapter.answerPermission('frm_kid#0', 'yes');
    await flushMicrotasks(120);
    const reply = t.calls.find((c) => c.path.includes('/form/frm_kid/reply'));
    expect(reply?.path).toBe(`/api/session/${CHILD}/form/frm_kid/reply`);
    await t.adapter.dispose();
  });

  it('★ dispose() 清空子会话权限路由表', async () => {
    const t = await makeChildAdapter({ permissionMode: 'default' });
    openChild(t);
    t.child(sse('permission.asked', { sessionID: CHILD, id: 'per_kid9', action: 'external_directory', resources: ['D:\\x\\*'] }));
    await t.adapter.dispose();
    void t.adapter.answerPermission('per_kid9', 'once');
    await Promise.resolve();
    expect(t.calls.some((c) => c.path.startsWith(`/api/session/${CHILD}/permission/per_kid9/reply`))).toBe(false);
  });

  it('★ 在途工具账：called 入账、success/failed 出账（绕过早退分支）', async () => {
    vi.useFakeTimers();
    try {
      const a = await makeAdapter({ turnTimeoutMin: 0.001 });
      const { done: p } = await startTurn(a);
      // 1) called 入账（在途工具让位：越过 60ms 阈值也不报错）。
      a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_t1', name: 'bash', input: { command: 'sleep 999' } })));
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').some((e) => e.code === 'watchdog-idle-timeout')).toBe(false);
      // success 出账：恢复正常超时（再过 120ms 触发一次 watchdog-idle-timeout）。
      a.onSse(sse('session.tool.success', withSid({ assistantMessageID: 'm1', id: 'call_t1', content: [{ type: 'text', text: 'done' }] })));
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').filter((e) => e.code === 'watchdog-idle-timeout')).toHaveLength(1);

      // 2) failed 同样出账（feed 重排后若未出账不会报第二次，出账后会报第二次）。
      a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_t2', name: 'bash' })));
      a.onSse(sse('session.tool.failed', withSid({ assistantMessageID: 'm1', id: 'call_t2', error: { message: 'boom' } })));
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').filter((e) => e.code === 'watchdog-idle-timeout')).toHaveLength(2);

      // 3) **绕过早退分支**：后台子代理卡先收终态（settled）→ 重复终态帧会命中
      // `if (bgMeta?.settled) return;` 早退。release 若误挪进该分支之后就会漏账。
      a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_bg', name: 'subagent', input: { description: 'D', background: true } })));
      a.onSse(
        sse('session.tool.success', withSid({ assistantMessageID: 'm1', id: 'call_bg', metadata: { sessionID: 'ses_x', status: 'completed' }, content: [{ type: 'text', text: 'ok' }] })),
      );
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').filter((e) => e.code === 'watchdog-idle-timeout')).toHaveLength(3);

      // 已 settled 的卡再收一次终态：整帧不发（早退），但 release 仍须执行（幂等出账）。
      a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: 'call_bg', name: 'subagent' })));
      a.onSse(sse('session.tool.success', withSid({ assistantMessageID: 'm1', id: 'call_bg', metadata: { sessionID: 'ses_x', status: 'completed' } })));
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').filter((e) => e.code === 'watchdog-idle-timeout')).toHaveLength(4);

      a.onSse(sse('session.execution.succeeded', withSid()));
      await p;
      await a.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ createSession 显式带 location.directory（不带 → 会话注册到 userData，仓库成外部目录）', async () => {
    const a = await makeAdapter({
      cwd: 'D:\\ai-agent\\cyberslots',
      deferredStart: true,
      respondDuringStart: true,
      respond: (path) => (path === '/api/session' ? { body: JSON.stringify({ data: { id: 'ses_new' } }) } : {}),
    });
    const { engineSessionId: sid } = await a.adapter.start();
    const call = a.calls.find((c) => c.path === '/api/session');
    expect(call?.method).toBe('POST');
    expect((call?.body as Json | undefined)?.location).toEqual({ directory: 'D:\\ai-agent\\cyberslots' });
    expect(sid).toBe('ses_new');
    await a.adapter.dispose();
  });

  it('★ createSession 5xx 不重发（防服务端已建会话留下孤儿）', async () => {
    let posts = 0;
    const a = await makeAdapter({
      deferredStart: true,
      respondDuringStart: true,
      respond: (path) => {
        if (path !== '/api/session') return {};
        posts++;
        return posts === 1 ? { ok: false, status: 500, body: '' } : { body: JSON.stringify({ data: { id: 'ses_new' } }) };
      },
    });
    await expect(a.adapter.start()).rejects.toThrow();
    expect(posts).toBe(1);
    await a.adapter.dispose();
  });

  it('★ createSession 400（permissions 被拒）→ 无权限重发', async () => {
    let posts = 0;
    const a = await makeAdapter({
      deferredStart: true,
      respondDuringStart: true,
      respond: (path) => {
        if (path !== '/api/session') return {};
        posts++;
        return posts === 1 ? { ok: false, status: 400, body: '' } : { body: JSON.stringify({ data: { id: 'ses_new' } }) };
      },
    });
    const { engineSessionId: sid } = await a.adapter.start();
    expect(sid).toBe('ses_new');
    expect(posts).toBe(2);
    const postCalls = a.calls.filter((c) => c.path === '/api/session');
    expect((postCalls[1]!.body as Json | undefined)?.permissions).toBeUndefined();
    await a.adapter.dispose();
  });

  it('★ grantExtraDirs 已是同一份规则 → 不重复 PATCH（setPermissions 是整表替换）', async () => {
    // 先取真实 createSession 发出的规范 permissions 数组。
    const probe = await makeAdapter({ cwd: '/tmp/repo', deferredStart: true });
    await probe.adapter.start();
    const expectedRules = (probe.calls.find((c) => c.path === '/api/session')?.body as { permissions?: Json[] } | undefined)?.permissions ?? [];
    await probe.adapter.dispose();

    const same = await makeAdapter({
      cwd: '/tmp/repo',
      resumeSessionId: S,
      deferredStart: true,
      respondDuringStart: true,
      respond: (path) => (path === `/api/session/${S}` ? { body: JSON.stringify({ data: { id: S, permissions: expectedRules } }) } : {}),
    });
    await same.adapter.start();
    expect(same.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    await same.adapter.dispose();

    const empty = await makeAdapter({
      cwd: '/tmp/repo',
      resumeSessionId: S,
      deferredStart: true,
      respondDuringStart: true,
      respond: (path) => (path === `/api/session/${S}` ? { body: JSON.stringify({ data: { id: S, permissions: [] } }) } : {}),
    });
    await empty.adapter.start();
    expect(empty.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    await empty.adapter.dispose();
  });
});

/**
 * 模型合法性兜底 vs **残缺目录**（2026-10-07 用户报障「opencode 自加模型选不了思考深度」）。
 *
 * opencode v2 的 provider 注册分两阶段（内置 models.dev 在 `pre`、用户配置的 provider 在
 * `post`），故 `/api/model` 会先给**只有内置 provider 的残缺集**。旧实现在这种目录里
 * 「查不到用户模型」→ 判 `modelValid=false` → **静默重置**成内置免费模型
 * （真机日志实证：会话建出来就是 `opencode/fledge-alpha-free`）。
 * 残缺目录里的「查不到」**不等于**模型非法 —— 必须保留用户选择。
 */
describe('OpencodeAdapter 残缺目录不得重置用户模型', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ settled:false（残缺目录）里查不到 → **保留**用户模型，不重置成内置免费模型', async () => {
    const { adapter, events } = await makeAdapter({
      modelId: 'wb/global:deepseek-flash',
      deferredStart: true,
      catalog: {
        models: [{ slug: 'opencode/fledge-alpha-free', providerID: 'opencode', providerName: 'OpenCode', modelID: 'fledge-alpha-free', costInput: 0 }],
        defaults: {},
        settled: false,
      },
    });
    await adapter.start();
    const models = of(events, 'models.update');
    expect(models.at(-1)?.current).toBe('wb/global:deepseek-flash');
    await adapter.dispose();
  });

  it('★ settled:true（完整目录）里确实查不到 → 照旧重置（真非法 slug 的既有语义不回退）', async () => {
    const { adapter, events } = await makeAdapter({
      modelId: 'wb/global:deepseek-flash',
      deferredStart: true,
      catalog: {
        models: [{ slug: 'opencode/fledge-alpha-free', providerID: 'opencode', providerName: 'OpenCode', modelID: 'fledge-alpha-free', costInput: 0 }],
        defaults: {},
        settled: true,
      },
    });
    await adapter.start();
    const models = of(events, 'models.update');
    expect(models.at(-1)?.current).toBe('opencode/fledge-alpha-free');
    await adapter.dispose();
  });

  it('★ 跨引擎 fork 的旧别名（无 `/`）在残缺目录下**仍**重置（合法性判据不回退）', async () => {
    const { adapter, events } = await makeAdapter({
      modelId: 'kimi-k3',
      deferredStart: true,
      catalog: {
        models: [{ slug: 'opencode/free', providerID: 'opencode', providerName: 'OpenCode', modelID: 'free', costInput: 0 }],
        defaults: {},
        settled: false,
      },
    });
    await adapter.start();
    expect(of(events, 'models.update').at(-1)?.current).toBe('opencode/free');
    await adapter.dispose();
  });

  it('C1 回归：会话初始 modelId 为空时采纳 catalog.defaultModel（先于 free 与 models[0]）', async () => {
    const { adapter, events } = await makeAdapter({
      modelId: '',
      deferredStart: true,
      catalog: {
        models: [
          { slug: 'openrouter/stepfun/step-5', providerID: 'openrouter', providerName: 'OpenRouter', modelID: 'stepfun/step-5' },
          { slug: 'opencode/free', providerID: 'opencode', providerName: 'OpenCode', modelID: 'free', costInput: 0 },
          { slug: 'deepseek/deepseek-flash', providerID: 'deepseek', providerName: 'DeepSeek', modelID: 'deepseek-flash' },
        ],
        defaults: { deepseek: 'deepseek-flash' },
        defaultModel: 'deepseek/deepseek-flash',
        settled: true,
      },
    });
    await adapter.start();
    expect(of(events, 'models.update').at(-1)?.current).toBe('deepseek/deepseek-flash');
    await adapter.dispose();
  });

  it('C1 回归：catalog.settled=false 且默认模型尚未进残缺目录时仍保留 catalog.defaultModel', async () => {
    const { adapter, events } = await makeAdapter({
      modelId: '',
      deferredStart: true,
      catalog: {
        models: [
          { slug: 'openrouter/stepfun/step-5', providerID: 'openrouter', providerName: 'OpenRouter', modelID: 'stepfun/step-5' },
        ],
        defaults: { deepseek: 'deepseek-flash' },
        defaultModel: 'deepseek/deepseek-flash',
        settled: false,
      },
    });
    await adapter.start();
    expect(of(events, 'models.update').at(-1)?.current).toBe('deepseek/deepseek-flash');
    await adapter.dispose();
  });
});

/**
 * 文档能力判定（契约 465 / `documentPolicy` 的输入）。
 *
 * 2026-10-29 用户报障实证：`qoder/Sonus 400K` 被原生发 PDF → opencode 侧
 * `model-request.unsupportedMedia` 按模型 `capabilities.input` 不含 `pdf` 把媒体
 * 换成「Cannot read ... does not support pdf input」错误文本，模型只能回「读不了 PDF」。
 * 根因是旧判据把 `attachment:true`（= 有非文本模态，图片也算）当成了「支持 PDF」。
 */
describe('OpencodeAdapter 文档能力判定', () => {
  async function adapterWith(entry: Partial<OpencodeCatalog['models'][number]> | undefined): Promise<OpencodeAdapter> {
    const modelId = 'qoder/Sonus 400K';
    const { adapter } = await makeAdapter({
      modelId,
      catalog: {
        models: entry
          ? [{ slug: modelId, providerID: 'qoder', providerName: 'qoder', modelID: 'Sonus 400K', ...entry }]
          : [],
        defaults: {},
        settled: true,
      },
    });
    return adapter;
  }

  it('★ 模态只有 text/image（支持图片 ≠ 支持 PDF）→ 空集合（走本地提取）', async () => {
    const adapter = await adapterWith({ attachment: true, inputModalities: ['text', 'image'] });
    expect(adapter.modelDocumentExtensions()).toEqual(new Set());
    await adapter.dispose();
  });

  it('模态显式含 pdf → {.pdf}（原生通道保留）', async () => {
    const adapter = await adapterWith({ attachment: true, inputModalities: ['text', 'image', 'pdf'] });
    expect(adapter.modelDocumentExtensions()).toEqual(new Set(['.pdf']));
    await adapter.dispose();
  });

  it('★ 词表逐字对齐引擎：document / file / attachment 不算 pdf（引擎只认 pdf 前缀）', async () => {
    for (const modality of ['document', 'file', 'attachment']) {
      const adapter = await adapterWith({ attachment: true, inputModalities: ['text', modality] });
      expect(adapter.modelDocumentExtensions()).toEqual(new Set());
      await adapter.dispose();
    }
  });

  it('★ 大小写对齐引擎：PDF 不算（引擎的 startsWith 区分大小写）', async () => {
    const adapter = await adapterWith({ attachment: true, inputModalities: ['text', 'PDF'] });
    expect(adapter.modelDocumentExtensions()).toEqual(new Set());
    await adapter.dispose();
  });

  it('★ 组合锚点：text/image 模型经 documentPolicy 后仍判「本地提取」；声明 pdf 才原生', async () => {
    const settings = { kimiKap: 'auto' as const, opencodePdf: 'auto' as const, overrides: [] };
    const noPdf = await adapterWith({ attachment: true, inputModalities: ['text', 'image'] });
    expect(
      resolveNativeDocumentExtensions({
        engine: 'opencode',
        modelId: 'qoder/Sonus 400K',
        engineNativeExtensions: noPdf.nativeDocumentExtensions!,
        modelDocumentExtensions: noPdf.modelDocumentExtensions(),
        settings,
      }).has('.pdf'),
    ).toBe(false);
    await noPdf.dispose();

    const withPdf = await adapterWith({ attachment: true, inputModalities: ['text', 'pdf'] });
    expect(
      resolveNativeDocumentExtensions({
        engine: 'opencode',
        modelId: 'qoder/Sonus 400K',
        engineNativeExtensions: withPdf.nativeDocumentExtensions!,
        modelDocumentExtensions: withPdf.modelDocumentExtensions(),
        settings,
      }).has('.pdf'),
    ).toBe(true);
    await withPdf.dispose();
  });

  it('attachment:false（纯文本）→ 空集合', async () => {
    const adapter = await adapterWith({ attachment: false, inputModalities: ['text'] });
    expect(adapter.modelDocumentExtensions()).toEqual(new Set());
    await adapter.dispose();
  });

  it('★ 模态未知（残缺目录 / 老条目）→ 空集合（不赌原生；引擎拒收是 in-band 文本，不会抛错自愈）', async () => {
    const adapter = await adapterWith({ attachment: true });
    expect(adapter.modelDocumentExtensions()).toEqual(new Set());
    await adapter.dispose();
  });

  it('★ 目录里没有该模型 → 空集合（无可靠元数据不赌原生）', async () => {
    const adapter = await adapterWith(undefined);
    expect(adapter.modelDocumentExtensions()).toEqual(new Set());
    await adapter.dispose();
  });
});

/**
 * 待办真源：opencode 2.1.0+ 的 `experimental.todo` 开启后，模型调用 `todowrite`；
 * 本端把 `session.tool.success` 的 `metadata.todos` 归一为 `plan.update`
 * （spec §2.3 发射点/守卫、§2.6 工具卡抑制、§2.7 去重与回合归属、§9.2 T1-T9/T7b/T16）。
 *
 * 真帧序列：`session.tool.input.started(name)` → `session.tool.called(input.todos)`
 * → `session.tool.success(metadata.todos)`。权威快照**只**认 success.metadata.todos
 * —— called.input.todos 不缓存、不回落。
 */
describe('待办 · todowrite → plan.update', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const TODO_CALL = 'call_todo_1';
  const TODOS3 = [
    { content: '读 spec', status: 'completed' },
    { content: '改适配器', status: 'in_progress' },
    { content: '补单测', status: 'pending' },
  ];

  const plans = (events: EngineEvent[]) => of(events, 'plan.update');
  const upsertsOf = (events: EngineEvent[], callId: string) => upserts(events).filter((e) => e.toolCallId === callId);

  /** v2 工具帧：`data.sessionID` 是会话键，`id` 是 callID。 */
  const frame = (type: string, d: Json = {}, callId = TODO_CALL) =>
    sse(type, withSid({ assistantMessageID: 'm1', id: callId, ...d }));

  /** 活跃回合 + 已路由会话（成功帧才能发射）。 */
  async function activeTodoAdapter(): Promise<TestOpencodeAdapter & { finish: () => Promise<void> }> {
    const a = await makeAdapter();
    let { done } = await startTurn(a);
    return {
      ...a,
      get calls() {
        return a.calls;
      },
      finish: async () => {
        a.onSse(sse('session.execution.succeeded', withSid()));
        await done;
      },
    };
  }

  function foldAll(events: EngineEvent[]): UnifiedMessage[] {
    let msgs: UnifiedMessage[] = [];
    for (const e of events) msgs = foldMessages(msgs, e);
    return msgs;
  }

  async function spyAudit() {
    const { compatAudit } = await import('../compatAudit');
    return vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
  }

  it('★ T1 todowrite 真帧序列 → 恰好一条 plan.update，且不落工具卡', async () => {
    const a = await activeTodoAdapter();
    a.onSse(frame('session.tool.input.started', { name: 'todowrite' }));
    expect(plans(a.events)).toHaveLength(0);
    a.onSse(frame('session.tool.called', { name: 'todowrite', input: { todos: TODOS3 } }));
    expect(plans(a.events)).toHaveLength(0); // called 不发射、不建卡
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }));
    const p = plans(a.events);
    expect(p).toHaveLength(1);
    expect(p[0]!.entries).toHaveLength(3);
    expect(p[0]!.turnId).toBe(1);
    expect(upsertsOf(a.events, TODO_CALL)).toHaveLength(0);
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T1b success 不带 name（真帧形态）→ 靠 started 写入的 toolNames 缓存仍发射', async () => {
    const a = await activeTodoAdapter();
    a.onSse(frame('session.tool.input.started', { name: 'todowrite' }));
    // 真帧（spec §1.4）：ended / called / success 都**不带** name。
    // 变异：若把发射条件改成依赖 success 自带 name，本用例会 0 条（线上零待办）。
    a.onSse(frame('session.tool.input.ended', { text: '{"todos":[]}' }));
    a.onSse(frame('session.tool.called', { input: { todos: TODOS3 } }));
    a.onSse(frame('session.tool.success', { metadata: { todos: TODOS3 } }));
    const p = plans(a.events);
    expect(p).toHaveLength(1);
    expect(p[0]!.entries).toEqual(TODOS3.map((t) => ({ content: t.content, status: t.status })));
    expect(upsertsOf(a.events, TODO_CALL)).toHaveLength(0);
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T2 todos: [] → entries: []（清空），fold 后 resolveVisiblePlan 为 null', async () => {
    const a = await activeTodoAdapter();
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }));
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: [] } }, 'call_todo_2'));
    const p = plans(a.events);
    expect(p).toHaveLength(2);
    expect(p[1]!.entries).toEqual([]);
    const msgs = foldAll(a.events);
    expect(msgs.filter((m) => m.kind === 'plan')).toHaveLength(1);
    expect(resolveVisiblePlan(msgs, false, undefined)).toBeNull();
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T3 cancelled → completed', async () => {
    const a = await activeTodoAdapter();
    a.onSse(
      frame('session.tool.success', {
        name: 'todowrite',
        metadata: {
          todos: [
            { content: '取消项', status: 'cancelled' },
            { content: '待办项', status: 'pending' },
          ],
        },
      }),
    );
    const p = plans(a.events);
    expect(p).toHaveLength(1);
    expect(p[0]!.entries[0]!.status).toBe('completed');
    expect(p[0]!.entries[1]!.status).toBe('pending');
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T4 失败帧不改清单', async () => {
    const a = await activeTodoAdapter();
    a.onSse(
      frame('session.tool.success', {
        name: 'todowrite',
        metadata: { todos: TODOS3.slice(0, 2) },
      }),
    );
    expect(plans(a.events)).toHaveLength(1);
    // failed 帧即使携带 metadata.todos 也不得 absorb / 清空（权威快照只在 success）。
    a.onSse(frame('session.tool.failed', { name: 'todowrite', metadata: { todos: [] } }));
    const p = plans(a.events);
    expect(p).toHaveLength(1);
    expect(p[0]!.entries).toHaveLength(2);
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T5 同回合重复 success：fold 仍一张卡；不同内容整表覆盖', async () => {
    const a = await activeTodoAdapter();
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }));
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }, 'call_todo_2'));
    // 不去重：同回合允许两条 emit（fold 后就地替换）。
    expect(plans(a.events)).toHaveLength(2);
    expect(foldAll(a.events).filter((m) => m.kind === 'plan')).toHaveLength(1);
    const next = [{ content: '新表', status: 'in_progress' }];
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: next } }, 'call_todo_3'));
    const p = plans(a.events);
    expect(p).toHaveLength(3);
    expect(p[2]!.entries).toEqual(next);
    const msgs = foldAll(a.events);
    const cards = msgs.filter((m): m is Extract<UnifiedMessage, { kind: 'plan' }> => m.kind === 'plan');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.entries).toEqual(next);
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T5b 同内容跨回合必须再发', async () => {
    const a = await activeTodoAdapter();
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }));
    expect(plans(a.events)).toHaveLength(1);
    await a.finish();
    // 新回合：同内容不得被跨回合抑制。
    const { done: done2 } = await startTurn(a);
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }, 'call_todo_2'));
    const p = plans(a.events);
    expect(p).toHaveLength(2);
    expect(p.map((e) => e.turnId)).toEqual([1, 2]);
    expect(foldAll(a.events).filter((m) => m.kind === 'plan')).toHaveLength(2);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done2;
    await a.adapter.dispose();
  });

  it('★ T6 子会话 todowrite 不产父 plan；直接喂子 sessionID 到 onSse 也 0', async () => {
    const CHILD = 'ses_child_todo';
    const SUB_CALL = 'call_sub_todo';
    const a = await activeTodoAdapter();
    const auditSpy = await spyAudit();

    // 打开子会话订阅（真实 subagent 锚点：progress.metadata.sessionID）。
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: SUB_CALL, name: 'subagent' })));
    a.onSse(sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: SUB_CALL, name: 'subagent', input: { description: 'x' } })));
    a.onSse(
      sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: SUB_CALL, metadata: { sessionID: CHILD, status: 'running' } })),
    );
    expect(a.session.hasListener(CHILD)).toBe(true);

    // 子会话内的 todowrite 全序列 → 只进子转录，绝不产父 plan。
    a.onSse(sse('session.tool.input.started', { sessionID: CHILD, id: 'call_child_todo', name: 'todowrite' }));
    a.onSse(sse('session.tool.called', { sessionID: CHILD, id: 'call_child_todo', name: 'todowrite', input: { todos: TODOS3 } }));
    a.onSse(sse('session.tool.success', { sessionID: CHILD, id: 'call_child_todo', name: 'todowrite', metadata: { todos: TODOS3 } }));
    expect(plans(a.events)).toHaveLength(0);

    // hub 路由异常/目录通道把子会话帧送进父 onSse：sessionID 守卫丢弃 + 审计。
    a.session.pushSse('session.tool.input.started', { sessionID: CHILD, id: 'call_child_leak', name: 'todowrite' }, S);
    a.session.pushSse('session.tool.success', { sessionID: CHILD, id: 'call_child_leak', name: 'todowrite', metadata: { todos: TODOS3 } }, S);
    expect(plans(a.events)).toHaveLength(0);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:foreign-session');
    expect(upsertsOf(a.events, 'call_child_leak')).toHaveLength(0);
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T7 迟到 success 不挂下一回合、不建裸卡', async () => {
    const a = await activeTodoAdapter();
    const auditSpy = await spyAudit();
    a.onSse(frame('session.tool.input.started', { name: 'todowrite' }));
    await a.finish(); // 清 toolNames → 迟到帧 name 退化为 'tool'
    a.onSse(frame('session.tool.success', { metadata: { todos: TODOS3 } }));
    expect(plans(a.events)).toHaveLength(0);
    expect(upsertsOf(a.events, TODO_CALL)).toHaveLength(0);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'tool:unknown-name');

    // 新回合的正常序列仍能发射（守卫不误杀）。
    const { done: done2 } = await startTurn(a);
    a.onSse(frame('session.tool.input.started', { name: 'todowrite' }, 'call_todo_2'));
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }, 'call_todo_2'));
    const p = plans(a.events);
    expect(p).toHaveLength(1);
    expect(p[0]!.turnId).toBe(2);
    a.onSse(sse('session.execution.succeeded', withSid()));
    await done2;
    await a.adapter.dispose();
  });

  it('★ T7b 无活跃回合的 todowrite success → 0 plan + 审计', async () => {
    const a = await makeAdapter();
    // 刻意不开启任何回合（无 turnDone / spontaneous）。
    const auditSpy = await spyAudit();
    a.onSse(frame('session.tool.input.started', { name: 'todowrite' }));
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }));
    expect(plans(a.events)).toHaveLength(0);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:no-active-turn');
    await a.adapter.dispose();
  });

  it('★ T8 畸形不清空 + 混合数组 + 空白 content', async () => {
    const a = await activeTodoAdapter();
    const auditSpy = await spyAudit();
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3.slice(0, 2) } }));
    expect(plans(a.events)).toHaveLength(1);

    // 非数组 → 不发射、不清空。
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: 'x' } }, 'call_todo_2'));
    expect(plans(a.events)).toHaveLength(1);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:not-array');

    // 空白 content 是合法内容（只判空串，原文保留，不 trim）。
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: [{ content: '  ', status: 'pending' }] } }, 'call_todo_3'));
    expect(plans(a.events)).toHaveLength(2);
    expect(plans(a.events)[1]!.entries[0]!.content).toBe('  ');

    // 混合数组：发射过滤后的有效条目 + 审计 dropped。
    a.onSse(
      frame('session.tool.success', { name: 'todowrite', metadata: { todos: [{ content: 'a', status: 'pending' }, { content: '' }] } }, 'call_todo_4'),
    );
    expect(plans(a.events)).toHaveLength(3);
    expect(plans(a.events)[2]!.entries).toEqual([{ content: 'a', status: 'pending' }]);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:partial-invalid');

    // 未知 status → 归一 pending + 审计（词表漂移可见，不静默）。
    a.onSse(
      frame('session.tool.success', { name: 'todowrite', metadata: { todos: [{ content: 'b', status: 'weird' }] } }, 'call_todo_4b'),
    );
    expect(plans(a.events)).toHaveLength(4);
    expect(plans(a.events)[3]!.entries).toEqual([{ content: 'b', status: 'pending' }]);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:unknown-status');

    // 非空数组但全非法 → 不发射、不清空。
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: [{ content: '' }] } }, 'call_todo_5'));
    expect(plans(a.events)).toHaveLength(4);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:all-invalid');

    // metadata 缺失 → 不发射、不回落 called.input.todos。
    a.onSse(frame('session.tool.success', { name: 'todowrite' }, 'call_todo_6'));
    expect(plans(a.events)).toHaveLength(4);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:not-array');
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T9 无 metadata 时不得回落 called.input.todos', async () => {
    const a = await activeTodoAdapter();
    const auditSpy = await spyAudit();
    a.onSse(frame('session.tool.input.started', { name: 'todowrite' }));
    a.onSse(frame('session.tool.called', { name: 'todowrite', input: { todos: TODOS3 } }));
    expect(plans(a.events)).toHaveLength(0);
    a.onSse(frame('session.tool.success', { name: 'todowrite' }));
    expect(plans(a.events)).toHaveLength(0);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:not-array');
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ T16 ask 权限：todowrite 作答后仍发 plan，且无工具卡', async () => {
    const a = await activeTodoAdapter();
    a.onSse(frame('session.tool.input.started', { name: 'todowrite' }));
    a.onSse(sse('permission.asked', withSid({ id: 'per_todo1', action: 'todowrite', resources: [] })));
    expect(perms(a.events)).toHaveLength(1);
    void a.adapter.answerPermission('per_todo1', 'once');
    a.onSse(frame('session.tool.success', { name: 'todowrite', metadata: { todos: TODOS3 } }));
    expect(plans(a.events)).toHaveLength(1);
    expect(upsertsOf(a.events, TODO_CALL)).toHaveLength(0);
    await a.finish();
    await a.adapter.dispose();
  });

  it('★ 非标准 todo 工具名只审计、不猜成 todo', async () => {
    const a = await activeTodoAdapter();
    const auditSpy = await spyAudit();
    a.onSse(frame('session.tool.input.started', { name: 'todoread' }));
    a.onSse(frame('session.tool.success', { name: 'todoread', metadata: { todos: TODOS3 } }));
    expect(plans(a.events)).toHaveLength(0);
    expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', 'todo:unknown-tool');
    await a.finish();
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter 自发接续回合收尾与 turnActive 一致性', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('自发回合收尾（succeeded/failed/interrupted/compact）后回落 session.status=idle', async () => {
    const cases: Array<{ label: string; pre?: [string, Record<string, unknown>]; frame: [string, Record<string, unknown>]; expectedKind: string }> = [
      { label: 'succeeded', frame: ['session.execution.succeeded', withSid()], expectedKind: 'task' },
      { label: 'failed', frame: ['session.execution.failed', withSid({ error: { message: 'boom' } })], expectedKind: 'task' },
      { label: 'interrupted', frame: ['session.execution.interrupted', withSid({ reason: 'server' })], expectedKind: 'task' },
      {
        label: 'compaction.ended',
        pre: ['session.compaction.started', withSid()],
        frame: ['session.compaction.ended', withSid()],
        expectedKind: 'compact',
      },
      {
        label: 'compaction.failed',
        pre: ['session.compaction.started', withSid()],
        frame: ['session.compaction.failed', withSid({ message: 'compact err' })],
        expectedKind: 'compact',
      },
    ];
    for (const c of cases) {
      const a = await makeAdapter();
      a.onSse(sse('session.execution.started', withSid()));
      expect(of(a.events, 'session.status').map((e) => (e as { status: string }).status), c.label).toEqual(['running']);
      if (c.pre) a.onSse(sse(c.pre[0], c.pre[1]));
      a.onSse(sse(c.frame[0], c.frame[1]));

      const ends = of(a.events, 'turn.ended') as Array<{ stopReason: string; backgroundKind?: string }>;
      expect(ends, c.label).toHaveLength(1);
      expect(ends[0], c.label).toMatchObject({ stopReason: 'background', backgroundKind: c.expectedKind });
      expect(of(a.events, 'session.status').map((e) => (e as { status: string }).status), c.label).toEqual(['running', 'idle']);
      await a.adapter.dispose();
    }
  });

  it('runTurn 抢跑代收自发回合时不额外插 idle 抖动', async () => {
    const a = await makeAdapter();
    a.onSse(sse('session.execution.started', withSid()));
    const before = a.events.length;

    const { done: p } = await startTurn(a);

    const midStatuses = of(a.events.slice(before), 'session.status').map((e) => (e as { status: string }).status);
    expect(midStatuses).toEqual(['running']);
    expect(of(a.events.slice(before), 'turn.ended')).toHaveLength(1);

    a.onSse(sse('session.execution.succeeded', withSid()));
    await p;
    expect(of(a.events.slice(before), 'session.status').map((e) => (e as { status: string }).status)).toEqual(['running', 'idle']);
    await a.adapter.dispose();
  });

  it('自发回合进行中（turnDone 为空）steer 走通并按引导投递', async () => {
    const a = await makeAdapter({
      respond: (path, body) =>
        path.includes('/prompt')
          ? { body: JSON.stringify({ data: { id: String(body?.id ?? 'msg_spont'), delivery: 'steer' } }) }
          : {},
    });
    a.onSse(sse('session.execution.started', withSid()));

    await expect(a.adapter.steer('补一句', undefined, 'q-spont')).resolves.toBe(true);
    const call = a.calls.find((c) => c.path.includes('/prompt'));
    expect(call?.path).toBe('/api/session/ses_1/prompt');

    a.onSse(sse('session.execution.succeeded', withSid()));
    expect(of(a.events, 'session.status').map((e) => (e as { status: string }).status)).toEqual(['running', 'idle']);
    await a.adapter.dispose();
  });

  it('自发回合期间权限作答恢复 running；host 退出闭合 turn.ended 且停在 error', async () => {
    const a = await makeAdapter();
    a.onSse(sse('session.execution.started', withSid()));
    a.onSse(sse('permission.asked', withSid({ id: 'per_spont', action: 'bash', resources: [] })));
    void a.adapter.answerPermission('per_spont', 'once');
    expect(of(a.events, 'session.status').map((e) => (e as { status: string }).status)).toEqual([
      'running',
      'awaiting',
      'running',
    ]);

    a.session.triggerHostExit();
    expect(of(a.events, 'turn.ended')).toHaveLength(1);
    expect((of(a.events, 'turn.ended')[0] as { stopReason: string }).stopReason).toBe('error');
    expect(of(a.events, 'session.status').map((e) => (e as { status: string }).status)).toEqual([
      'running',
      'awaiting',
      'running',
      'error',
    ]);
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter 多回合收尾 / 累计基线 / 跨回合子代理归属与 2-turn background 回归', () => {
  it('★ prompt 在飞时 hostExit：runTurn finally 不得用 idle 覆盖 error', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.session.triggerHostExit();
    await done;

    const ends = turnEnded(a.events);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('error');
    const statuses = of(a.events, 'session.status').map((e) => e.status);
    expect(statuses.at(-1)).toBe('error');
    await a.adapter.dispose();
  });

  it('★ 自发 task 回合内 compaction.ended 不得误杀正在执行的 task 回合', async () => {
    const a = await makeAdapter();
    a.onSse(sse('session.execution.started', withSid()));
    a.onSse(sse('session.compaction.ended', withSid()));
    expect(turnEnded(a.events)).toHaveLength(0);
    a.onSse(sse('session.execution.succeeded', withSid()));
    expect(turnEnded(a.events)).toHaveLength(1);
    expect(turnEnded(a.events)[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'task' });
    await a.adapter.dispose();
  });

  it('★ T1 后台子代理跨越到 T2 产步骤与进度：卡保留 T1 turnId，用量进 takeBackgroundUsage 不混入 T2', async () => {
    const a = await makeAdapter({ modelId: 'p1/m' });
    const CHILD = 'ses_child_late_t1';
    const CALL_ID = 'call_bg_t1';

    const t1 = await startTurn(a);
    a.onDirEvent(sse('session.created', { sessionID: CHILD, parentID: S, agent: 'explore' }));
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CALL_ID, name: 'subagent' })));
    a.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CALL_ID, input: { description: '跨回合调研', background: true, agent: 'explore' } })),
    );
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CALL_ID, metadata: { sessionID: CHILD, status: 'running' } })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await t1.done;
    const t1Id = of(a.events, 'turn.started')[0]!.turnId;

    const t2 = await startTurn(a);
    a.onSse(sse('session.text.delta', { sessionID: CHILD, delta: '第二回合期间的子代理输出' }));
    a.onSse(sse('session.step.ended', { sessionID: CHILD, tokens: { input: 400, output: 30, reasoning: 5, cache: { read: 50, write: 0 } } }));
    a.onSse(sse('session.execution.succeeded', { sessionID: CHILD }));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await t2.done;

    const cardFrames = upserts(a.events).filter((e) => e.toolCallId === CALL_ID);
    expect(cardFrames.length).toBeGreaterThanOrEqual(2);
    expect(cardFrames.every((e) => e.turnId === t1Id)).toBe(true);
    expect(cardFrames.at(-1)?.status).toBe('completed');

    const t2End = turnEnded(a.events).at(-1)!;
    expect(t2End.usage).toBeUndefined();
    expect(a.adapter.takeBackgroundUsage()).toMatchObject({
      inputTokens: 450,
      cachedInputTokens: 50,
      outputTokens: 35,
      apiCalls: 1,
    });
    await a.adapter.dispose();
  });

  it('★ 完整 2-turn 自发接续（background 派发 → synthetic + execution 续跑；compaction.ended 不误杀 task）', async () => {
    const a = await makeAdapter();
    const CHILD = 'ses_bg_2turn';
    const CALL_ID = 'call_bg_2turn';

    const t1 = await startTurn(a);
    a.onDirEvent(sse('session.created', { sessionID: CHILD, parentID: S, agent: 'explore' }));
    a.onSse(sse('session.tool.input.started', withSid({ assistantMessageID: 'm1', id: CALL_ID, name: 'subagent' })));
    a.onSse(
      sse('session.tool.called', withSid({ assistantMessageID: 'm1', id: CALL_ID, input: { description: '后台探测', background: true, agent: 'explore' } })),
    );
    a.onSse(sse('session.tool.progress', withSid({ assistantMessageID: 'm1', id: CALL_ID, metadata: { sessionID: CHILD, status: 'running' } })));
    a.onSse(sse('session.text.delta', withSid({ assistantMessageID: 'm1', ordinal: 0, delta: '已派发后台任务' })));
    a.onSse(sse('session.execution.succeeded', withSid()));
    await t1.done;

    a.onSse(sse('session.execution.started', withSid()));
    // task 自发回合期间若收到误发的 compaction.ended，不得提前抢收 task 回合。
    a.onSse(sse('session.compaction.ended', withSid()));
    expect(turnEnded(a.events)).toHaveLength(1);

    a.onSse(sse('session.synthetic', withSid({ text: `<subagent sessionID="${CHILD}" state="completed">探测结果就绪</subagent>` })));
    a.onSse(sse('session.text.delta', withSid({ assistantMessageID: 'm2', ordinal: 0, delta: '综合后台结果完成答复' })));
    a.onSse(sse('session.execution.succeeded', withSid()));

    const ends = turnEnded(a.events);
    expect(ends).toHaveLength(2);
    expect(ends[0]!.backgroundPending).toBe(true);
    expect(ends[1]).toMatchObject({ stopReason: 'background', backgroundKind: 'task' });
    expect(ends[1]!.backgroundPending).not.toBe(true);
    expect(of(a.events, 'session.status').at(-1)?.status).toBe('idle');
    await a.adapter.dispose();
  });
});

describe('OpencodeAdapter OAuth 兼容（免费模型兜底 / 目录传递 / global 表单路由）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('无默认模型时优先选用 opencode 免费模型（costInput:0，其次双未定价 costInput/costOutput=undefined）', async () => {
    const a1 = await makeAdapter({
      deferredStart: true,
      modelId: '',
      catalog: {
        models: [
          { slug: 'openai/gpt-5', providerID: 'openai', providerName: 'OpenAI', modelID: 'gpt-5', costInput: 1.25, costOutput: 10 },
          { slug: 'opencode/free-zero', providerID: 'opencode', providerName: 'OpenCode', modelID: 'free-zero', costInput: 0, costOutput: 0 },
        ],
        defaults: {},
        settled: true,
      },
    });
    await a1.session.start();
    expect(of(a1.events, 'models.update').at(-1)?.current).toBe('opencode/free-zero');
    await a1.adapter.dispose();

    const a2 = await makeAdapter({
      deferredStart: true,
      modelId: '',
      catalog: {
        models: [
          { slug: 'openai/gpt-5', providerID: 'openai', providerName: 'OpenAI', modelID: 'gpt-5', costInput: 1.25, costOutput: 10 },
          { slug: 'opencode/unpriced-free', providerID: 'opencode', providerName: 'OpenCode', modelID: 'unpriced-free' },
        ],
        defaults: {},
        settled: true,
      },
    });
    await a2.session.start();
    expect(of(a2.events, 'models.update').at(-1)?.current).toBe('opencode/unpriced-free');
    await a2.adapter.dispose();
  });

  it('启动期与 model.updated 异步刷新均向 host.getCatalog 传入 this.currentDirectory', async () => {
    const a = await makeAdapter({
      deferredStart: true,
      cwd: '/workspace/proj-a',
      modelId: 'openai/gpt-5',
      catalog: {
        models: [{ slug: 'openai/gpt-5', providerID: 'openai', providerName: 'OpenAI', modelID: 'gpt-5' }],
        defaults: {},
        settled: true,
      },
    });
    const spy = vi.spyOn(a.session.host, 'getCatalog');

    await a.session.start();
    expect(spy).toHaveBeenCalledWith(false, false, '/workspace/proj-a');

    spy.mockClear();
    a.onDirEvent(sse('model.updated', {}));
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledWith(false, true, '/workspace/proj-a');

    await a.adapter.dispose();
  });

  it('onDirEvent 仅向正在运行且目录匹配的适配器路由 sessionID="global" 表单，匹配后响应 form.replied 收卡', async () => {
    const base = await makeAdapter({
      deferredStart: true,
      cwd: '/workspace/proj-a',
      modelId: 'openai/gpt-5',
      catalog: {
        models: [{ slug: 'openai/gpt-5', providerID: 'openai', providerName: 'OpenAI', modelID: 'gpt-5' }],
        defaults: {},
        settled: true,
      },
    });
    const events: EngineEvent[] = [];
    let dirListener: ((evt: OpencodeSseEvent) => void) | undefined;
    const wrappedHub: OpencodeEventHubLike = {
      subscribe: (dir, sid, fn) => base.session.hub.subscribe(dir, sid, fn),
      subscribeDirectory: (dir, fn) => {
        dirListener = fn;
        return base.session.hub.subscribeDirectory(dir, fn);
      },
    };
    const adapter = new OpencodeAdapter(
      { cwd: '/workspace/proj-a', modelId: 'openai/gpt-5', turnTimeoutMin: 0 },
      base.session.host,
      wrappedHub,
      (e) => events.push(e),
    );
    await adapter.start();
    events.length = 0;
    expect(dirListener).toBeDefined();

    // 1. 空闲态不得误收全局 MCP 表单
    dirListener!({
      id: 'evt_g_idle',
      created: Date.now(),
      type: 'form.created',
      location: { directory: '/workspace/proj-a' },
      data: {
        form: {
          id: 'frm_g_idle',
          sessionID: 'global',
          fields: [{ key: 'oauth', type: 'external', url: 'https://mcp.example.com/auth' }],
        },
      },
    });
    expect(perms(events)).toHaveLength(0);

    // 2. 启动回合
    const turnDone = adapter.prompt('connect mcp');
    for (let i = 0; i < 40; i++) {
      if (of(events, 'turn.started').length > 0) break;
      await Promise.resolve();
    }
    expect(of(events, 'turn.started').length).toBeGreaterThan(0);

    // 3. 目录不匹配的 global 表单不得路由到本适配器
    dirListener!({
      id: 'evt_g_other',
      created: Date.now(),
      type: 'form.created',
      location: { directory: '/other/dir' },
      data: {
        form: {
          id: 'frm_g_other',
          sessionID: 'global',
          fields: [{ key: 'oauth', type: 'external', url: 'https://mcp.example.com/other' }],
        },
      },
    });
    expect(perms(events)).toHaveLength(0);

    // 4. 目录匹配且在途的 global 表单正常出卡，并在 form.replied 后收卡
    dirListener!({
      id: 'evt_g_match',
      created: Date.now(),
      type: 'form.created',
      location: { directory: '/workspace/proj-a' },
      data: {
        form: {
          id: 'frm_g_match',
          sessionID: 'global',
          title: 'MCP Login',
          fields: [{ key: 'oauth', type: 'external', url: 'https://mcp.example.com/auth' }],
        },
      },
    });
    expect(perms(events)).toHaveLength(1);
    expect(perms(events)[0]).toMatchObject({ requestId: 'frm_g_match#0' });

    dirListener!({
      id: 'evt_g_replied',
      created: Date.now(),
      type: 'form.replied',
      location: { directory: '/workspace/proj-a' },
      data: { id: 'frm_g_match', sessionID: 'global', answer: { oauth: true } },
    });
    expect(of(events, 'permission.resolved').find((e) => e.requestId === 'frm_g_match#0')).toMatchObject({
      optionId: '__external_ack__',
    });

    // 5. form.cancelled on global form settles pending card
    dirListener!({
      id: 'evt_g_cancel_2',
      created: Date.now(),
      type: 'form.created',
      location: { directory: '/workspace/proj-a' },
      data: {
        form: {
          id: 'frm_g_cancel',
          sessionID: 'global',
          fields: [{ key: 'oauth', type: 'external', url: 'https://mcp.example.com/auth2' }],
        },
      },
    });
    expect(perms(events).some((e) => e.requestId === 'frm_g_cancel#0')).toBe(true);
    dirListener!({
      id: 'evt_g_cancelled_evt',
      created: Date.now(),
      type: 'form.cancelled',
      location: { directory: '/workspace/proj-a' },
      data: { id: 'frm_g_cancel', sessionID: 'global' },
    });
    expect(of(events, 'permission.resolved').some((e) => e.requestId === 'frm_g_cancel#0')).toBe(true);

    base.session.pushSse('session.execution.succeeded', {}, S);
    await turnDone;
    await adapter.dispose();
  });

  it('同目录多适配器对 sessionID="global" 表单仲裁：无人值守先监听不误删交互式会话、非属主取消不跨会话 DELETE', async () => {
    const base = await makeAdapter({
      deferredStart: true,
      cwd: '/workspace/shared-dir',
      modelId: 'openai/gpt-5',
      catalog: {
        models: [{ slug: 'openai/gpt-5', providerID: 'openai', providerName: 'OpenAI', modelID: 'gpt-5' }],
        defaults: {},
        settled: true,
      },
    });
    const dirListeners: Array<(evt: OpencodeSseEvent) => void> = [];
    const sharedHub: OpencodeEventHubLike = {
      subscribe: (dir, sid, fn) => base.session.hub.subscribe(dir, sid, fn),
      subscribeDirectory: (dir, fn) => {
        dirListeners.push(fn);
        return base.session.hub.subscribeDirectory(dir, fn);
      },
    };
    const eventsB: EngineEvent[] = [];
    const eventsA: EngineEvent[] = [];
    const eventsC: EngineEvent[] = [];

    // 故意先建 unattended B（先挂 dirListener），再建交互式 A、交互式 C
    const unattendedB = new OpencodeAdapter(
      { cwd: '/workspace/shared-dir', modelId: 'openai/gpt-5', unattended: true, turnTimeoutMin: 0 },
      base.session.host,
      sharedHub,
      (e) => eventsB.push(e),
    );
    const interactiveA = new OpencodeAdapter(
      { cwd: '/workspace/shared-dir', modelId: 'openai/gpt-5', turnTimeoutMin: 0 },
      base.session.host,
      sharedHub,
      (e) => eventsA.push(e),
    );
    const interactiveC = new OpencodeAdapter(
      { cwd: '/workspace/shared-dir', modelId: 'openai/gpt-5', turnTimeoutMin: 0 },
      base.session.host,
      sharedHub,
      (e) => eventsC.push(e),
    );

    await unattendedB.start();
    await interactiveA.start();
    await interactiveC.start();

    const pB = unattendedB.prompt('bg job');
    const pA = interactiveA.prompt('mcp call');
    const pC = interactiveC.prompt('other task');
    await flushMicrotasks(40);
    base.session.calls.length = 0;

    const globalCreated: OpencodeSseEvent = {
      id: 'evt_shared_global',
      created: Date.now(),
      type: 'form.created',
      location: { directory: '/workspace/shared-dir' },
      data: {
        form: {
          id: 'frm_shared_1',
          sessionID: 'global',
          fields: [{ key: 'oauth', type: 'external', url: 'https://mcp.example.com/shared' }],
        },
      },
    };
    for (const fn of dirListeners) fn(globalCreated);
    await flushMicrotasks(10);

    // 交互式 A 先抢到所有权；B 不得 DELETE，C 不得重复出卡
    expect(perms(eventsA).map((e) => e.requestId)).toEqual(['frm_shared_1#0']);
    expect(perms(eventsC)).toHaveLength(0);
    expect(base.session.calls.some((c) => c.method === 'DELETE' && c.path.includes('frm_shared_1'))).toBe(false);

    // 非属主 C 点取消不得误删 A 的 global 表单
    await interactiveC.cancel();
    await flushMicrotasks(10);
    expect(base.session.calls.some((c) => c.method === 'DELETE' && c.path.includes('frm_shared_1'))).toBe(false);

    // 属主 A 点取消才执行 DELETE
    await interactiveA.cancel();
    await flushMicrotasks(10);
    expect(base.session.calls.some((c) => c.method === 'DELETE' && c.path.includes('frm_shared_1'))).toBe(true);

    // 仅无人值守 B 独自在跑时（交互式 A/C 已结束/释放），无人值守兜底微任务认领并自动 DELETE
    await interactiveA.dispose();
    await interactiveC.dispose();
    base.session.calls.length = 0;
    const soleGlobal: OpencodeSseEvent = {
      id: 'evt_sole_unattended',
      created: Date.now(),
      type: 'form.created',
      location: { directory: '/workspace/shared-dir' },
      data: {
        form: {
          id: 'frm_sole_unattended',
          sessionID: 'global',
          fields: [{ key: 'oauth', type: 'external', url: 'https://mcp.example.com/sole' }],
        },
      },
    };
    for (const fn of dirListeners) fn(soleGlobal);
    await flushMicrotasks(10);
    expect(base.session.calls.some((c) => c.method === 'DELETE' && c.path.includes('frm_sole_unattended'))).toBe(true);

    base.session.pushSse('session.execution.succeeded', {}, S);
    await Promise.all([pB, pA, pC]);
    await unattendedB.dispose();
  });

  it('★ 无台账恢复路径（frm_orphan#0）：异步拉取后校验失败与 GET 500 均不抛未捕获 rejection，且看门狗回到暂停态', async () => {
    vi.useFakeTimers();
    try {
      let mode: 'invalid-int' | 'get-500' = 'invalid-int';
      const a = await makeAdapter({
        turnTimeoutMin: 0.001,
        respond: (path) => {
          if (path.includes('/form/frm_orphan')) {
            if (mode === 'get-500') {
              return { ok: false, status: 500, body: JSON.stringify({ message: 'db down' }) };
            }
            return {
              ok: true,
              status: 200,
              body: JSON.stringify({
                id: 'frm_orphan',
                sessionID: S,
                state: { status: 'pending' },
                fields: [{ key: 'count', type: 'integer', description: 'Count' }],
              }),
            };
          }
          return {};
        },
      });
      const { done } = await startTurn(a);

      // 1) 无台账卡片提交非整数 '3.5'：GET 后本地校验拒收，resolve { ok: false } 且看门狗必须保持暂停
      const resValidation = await a.adapter.answerPermission('frm_orphan#0', undefined, '3.5');
      expect(resValidation).toMatchObject({ ok: false });
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').some((e) => e.code === 'watchdog-idle-timeout')).toBe(false);

      // 2) GET /form 返回 HTTP 500：上报 form-channel-failed、不抛未捕获 rejection 且看门狗保持暂停
      mode = 'get-500';
      const resHttpErr = await a.adapter.answerPermission('frm_orphan#0', undefined, '42');
      expect(resHttpErr).toMatchObject({ ok: false });
      await vi.advanceTimersByTimeAsync(120);
      expect(of(a.events, 'error').some((e) => e.code === 'watchdog-idle-timeout')).toBe(false);
      expect(of(a.events, 'error').some((e) => e.code === 'form-channel-failed')).toBe(true);

      a.onSse(sse('session.execution.succeeded', withSid()));
      await done;
      await a.adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('execution.failed 带 provider.unknown 错误码时如实透传（供 turnRetry 识别为可重试）', async () => {
    const a = await makeAdapter();
    const { done } = await startTurn(a);
    a.onSse(sse('session.execution.failed', withSid({ error: { type: 'provider.unknown', message: 'Unknown provider' } })));
    await done;
    const errs = of(a.events, 'error');
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ source: 'provider', code: 'provider.unknown', message: 'Unknown provider' });
    await a.adapter.dispose();
  });

  it('P0-1/P1-1: abortBlockedRetry 中断失败时先以 error 结清本地 turn 再停共享 host（不补发 server-exited）；旧回合延迟失败不误杀新回合', async () => {
    // 1. P0-1: interrupt 返回 500 → 强停共享 host 并以 error 结清本地 turn；随后 host 退出不产生重复 server-exited 错误
    const a1 = await makeAdapter({
      respond: (path) => {
        if (path.endsWith('/interrupt')) return { ok: false, status: 500, body: JSON.stringify({ message: 'interrupt down' }) };
        return undefined;
      },
    });
    const stopSpy1 = vi.spyOn(a1.session.host, 'stop').mockImplementation(() => {
      a1.session.triggerHostExit();
    });
    const { done: done1 } = await startTurn(a1, 'oc-blocked');
    await a1.adapter.abortBlockedRetry(1);
    await done1;
    expect(stopSpy1).toHaveBeenCalledTimes(1);
    expect(of(a1.events, 'turn.ended')).toEqual([expect.objectContaining({ turnId: 1, stopReason: 'error' })]);
    expect(of(a1.events, 'error').some((e) => e.code === 'server-exited')).toBe(false);
    await a1.adapter.dispose();

    // 2. P1-1: 旧回合 1 的 interrupt 延迟失败时若已进入新回合 2，绝不调 host.stop() 误杀新回合
    let resolveStaleInterrupt!: (res: Response) => void;
    const a2 = await makeAdapter({
      onFetch: (path) => {
        if (path.endsWith('/interrupt')) {
          return new Promise<Response>((r) => {
            resolveStaleInterrupt = r;
          });
        }
        return undefined;
      },
    });
    const stopSpy2 = vi.spyOn(a2.session.host, 'stop');
    const { done: t1Done } = await startTurn(a2, 'oc-t1');
    const abortP = a2.adapter.abortBlockedRetry(1);
    await vi.waitFor(() => expect(resolveStaleInterrupt).toBeDefined());
    // 旧回合 1 结束并开始新回合 2
    a2.onSse(sse('session.execution.succeeded', withSid()));
    await t1Done;
    const { done: t2Done } = await startTurn(a2, 'oc-t2');
    // 旧回合 1 的 interrupt 迟到返回 500 → 不得强停 host，也不得结束新回合 2
    resolveStaleInterrupt(new Response(JSON.stringify({ message: 'late 500' }), { status: 500 }));
    await abortP;
    expect(stopSpy2).not.toHaveBeenCalled();
    a2.onSse(sse('session.execution.succeeded', withSid()));
    await t2Done;
    expect(of(a2.events, 'turn.ended').at(-1)).toMatchObject({ turnId: 2, stopReason: 'end_turn' });
    await a2.adapter.dispose();
  });
});

describe('OpencodeAdapter 会话级 MCP 路由、权限与热对账', () => {
  afterEach(() => vi.unstubAllGlobals());

  const makeExternalEntry = (name: string, disabledTools?: string[]): McpServerEntry => ({
    id: `ext-${name}`,
    name,
    transport: { type: 'stdio', command: `${name}-mcp`, args: [], env: {} },
    engines: { opencode: true },
    ...(disabledTools ? { disabledTools } : {}),
  });

  it('★ start() 登记 Router 绑定并向 POST /api/session 注入受管 MCP 权限（冲突内置不 allow，外部仅 deny disabledTools）', async () => {
    const router = new SessionMcpRouter();
    const hostToken = router.issueHostToken('opencode', 1);
    const session = createFakeOpencodeSession({
      sessionID: S,
      mcpSession: {
        cyberslotsSessionId: 'cs-root',
        adapterEpoch: 1,
        router,
        hostMcpInventory: () => ({
          builtinServerNames: ['cyberslots-browser', 'cyberslots-computer', 'cyberslots-agents'],
          externalServerNames: ['github', 'blocked-ext'],
          conflictedBuiltinServers: new Set(['cyberslots-browser']),
        }),
        resolveAccess: () => ({
          role: 'root',
          readOnly: false,
          allowedBuiltinIds: new Set(['browser', 'agents']),
          allowedBuiltinServers: new Set(['cyberslots-browser', 'cyberslots-agents']),
          externalEntries: [makeExternalEntry('github', ['delete_repo'])],
          revision: 'rev-1',
        }),
      },
    });
    await session.start();

    const createCall = session.calls.find((c) => c.method === 'POST' && c.path === '/api/session');
    const permsList = (JSON.parse(createCall!.body!) as { permissions: OpencodePermissionRule[] }).permissions;
    // 冲突内置绝不生成 allow（P0-3）
    expect(permsList.some((r) => r.action === 'cyberslots-browser_*' && r.effect === 'allow')).toBe(false);
    // 已授权内置生成 allow；未授权内置生成 deny
    expect(permsList).toContainEqual({ action: 'cyberslots-agents_*', resource: '*', effect: 'allow' });
    expect(permsList).toContainEqual({ action: 'cyberslots-computer_*', resource: '*', effect: 'deny' });
    // 允许的外部 MCP 不写 allow（保留原生审批），仅对 disabledTools 写 deny；未授权外部写 deny
    expect(permsList.some((r) => r.action === 'github_*' && r.effect === 'allow')).toBe(false);
    expect(permsList).toContainEqual({ action: 'github_delete_repo', resource: '*', effect: 'deny' });
    expect(permsList).toContainEqual({ action: 'blocked-ext_*', resource: '*', effect: 'deny' });

    // Router 授权同步：允许 agents，拒绝未授权 computer
    const okCall = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-agents',
    });
    expect(okCall.ok).toBe(true);
    if (okCall.ok) okCall.release();

    const deniedCall = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-computer',
    });
    expect(deniedCall).toMatchObject({ ok: false, code: 'server_denied' });

    await session.adapter.dispose();
  });

  it('★ readOnly sidechat 保持只读 ruleset 零污染且 Router 拒绝所有内置 MCP 调用', async () => {
    const router = new SessionMcpRouter();
    const hostToken = router.issueHostToken('opencode', 1);
    const session = createFakeOpencodeSession({
      sessionID: S,
      readOnly: true,
      mcpSession: {
        cyberslotsSessionId: 'cs-sidechat',
        adapterEpoch: 1,
        router,
        hostMcpInventory: () => ({
          builtinServerNames: ['cyberslots-browser', 'cyberslots-agents'],
          externalServerNames: ['github'],
          conflictedBuiltinServers: new Set(),
        }),
        resolveAccess: () => ({
          role: 'sidechat',
          readOnly: true,
          allowedBuiltinIds: new Set(),
          allowedBuiltinServers: new Set(),
          externalEntries: [],
          revision: 'rev-ro',
        }),
      },
    });
    await session.start();

    const createCall = session.calls.find((c) => c.method === 'POST' && c.path === '/api/session');
    const permsList = (JSON.parse(createCall!.body!) as { permissions: OpencodePermissionRule[] }).permissions;
    // 只读规则首条为 `*` deny，绝不混入任何受管 MCP allow/deny（保持 attestation 指纹不变）
    expect(permsList[0]).toEqual(buildOpencodeReadOnlyRules()[0]);
    expect(permsList.some((r) => r.action.startsWith('cyberslots-'))).toBe(false);

    const denied = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-browser',
    });
    expect(denied).toMatchObject({ ok: false, code: 'server_denied' });

    await session.adapter.dispose();
  });

  it('★ session.created 子会话登记为 engine-child（零权限）；syncMcpAccess 即时 abort 被撤在途调用并串行 PATCH 保留第三方规则；dispose 退役绑定', async () => {
    const router = new SessionMcpRouter();
    const hostToken = router.issueHostToken('opencode', 1);
    let allowAgents = true;
    let ghDisabled: string[] = [];

    const session = createFakeOpencodeSession({
      sessionID: S,
      mcpSession: {
        cyberslotsSessionId: 'cs-live',
        adapterEpoch: 1,
        router,
        hostMcpInventory: () => ({
          builtinServerNames: ['cyberslots-browser', 'cyberslots-agents'],
          externalServerNames: ['github'],
          conflictedBuiltinServers: new Set(),
        }),
        resolveAccess: () => ({
          role: 'root',
          readOnly: false,
          allowedBuiltinIds: new Set(allowAgents ? ['browser', 'agents'] : ['browser']),
          allowedBuiltinServers: new Set(
            allowAgents ? ['cyberslots-browser', 'cyberslots-agents'] : ['cyberslots-browser'],
          ),
          externalEntries: [makeExternalEntry('github', ghDisabled)],
          revision: `rev-${allowAgents}-${ghDisabled.join(',')}`,
        }),
      },
    });
    await session.start();

    // 1) OpenCode 内部子会话（session.created.parentID === S）登记为 engine-child，零内置 MCP 权限
    session.pushSse('session.created', { sessionID: 'ses_child_1', parentID: S }, S);
    const childCall = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: 'ses_child_1',
      serverName: 'cyberslots-browser',
    });
    expect(childCall).toMatchObject({ ok: false, code: 'server_denied' });

    // 2) 发起在途 agents 调用 + 注入第三方规则，随后热撤销 agents 并新增 github.disabledTools
    const agentsInFlight = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-agents',
    });
    expect(agentsInFlight.ok).toBe(true);
    const createCall = session.calls.find((c) => c.method === 'POST' && c.path === '/api/session');
    const createdPerms = (JSON.parse(createCall!.body!) as { permissions: Json[] }).permissions;
    session.setSessionPermissions([
      ...createdPerms,
      { action: 'custom_plugin', resource: '*', effect: 'allow' },
    ]);
    session.calls.length = 0;

    allowAgents = false;
    ghDisabled = ['force_push'];
    await session.adapter.syncMcpAccess();

    // 撤销立即 abort 该 server 的在途调用
    expect(agentsInFlight.ok && agentsInFlight.controller.signal.aborted).toBe(true);
    if (agentsInFlight.ok) agentsInFlight.release();

    // GET → merge → PATCH 保留第三方规则并更新受管 MCP 规则
    const patchCall = session.calls.find((c) => c.method === 'PATCH' && c.path === `/api/session/${S}`);
    expect(patchCall).toBeDefined();
    const patchedPerms = (JSON.parse(patchCall!.body!) as { permissions: OpencodePermissionRule[] }).permissions;
    expect(patchedPerms).toContainEqual({ action: 'custom_plugin', resource: '*', effect: 'allow' });
    expect(patchedPerms).toContainEqual({ action: 'cyberslots-agents_*', resource: '*', effect: 'deny' });
    expect(patchedPerms).toContainEqual({ action: 'cyberslots-browser_*', resource: '*', effect: 'allow' });
    expect(patchedPerms).toContainEqual({ action: 'github_force_push', resource: '*', effect: 'deny' });

    // 3) dispose 退役绑定并 abort 剩余在途调用
    const browserInFlight = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-browser',
    });
    expect(browserInFlight.ok).toBe(true);
    await session.adapter.dispose();
    expect(browserInFlight.ok && browserInFlight.controller.signal.aborted).toBe(true);
    if (browserInFlight.ok) browserInFlight.release();

    const afterDispose = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-browser',
    });
    expect(afterDispose).toMatchObject({ ok: false, code: 'session_not_registered' });
  });

  it('★ 真机回归：cancel() 与普通回合 end_turn 收尾均立即 abort 在途 MCP 调用，同时保留会话绑定供下一回合继续使用', async () => {
    const router = new SessionMcpRouter();
    const hostToken = router.issueHostToken('opencode', 1);
    const session = createFakeOpencodeSession({
      sessionID: S,
      mcpSession: {
        cyberslotsSessionId: 'cs-cancel-wait',
        adapterEpoch: 1,
        router,
        hostMcpInventory: () => ({
          builtinServerNames: ['cyberslots-agents'],
          externalServerNames: [],
          conflictedBuiltinServers: new Set(),
        }),
        resolveAccess: () => ({
          role: 'root',
          readOnly: false,
          allowedBuiltinIds: new Set(['agents']),
          allowedBuiltinServers: new Set(['cyberslots-agents']),
          externalEntries: [],
          revision: 'rev-1',
        }),
      },
    });
    await session.start();

    const startSessionTurn = async (
      sess: ReturnType<typeof createFakeOpencodeSession>,
      text: string,
    ): Promise<{ done: Promise<void> }> => {
      const before = sess.events.filter((e) => e.type === 'turn.started').length;
      const done = sess.adapter.prompt(text);
      for (let i = 0; i < 60; i++) {
        if (sess.events.filter((e) => e.type === 'turn.started').length > before) break;
        await Promise.resolve();
      }
      return { done };
    };

    // 1) 用户主动 cancel()：立即 abort 孤儿调用
    const { done: turn1 } = await startSessionTurn(session, 'spawn and wait');
    const inFlightCancel = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-agents',
    });
    expect(inFlightCancel.ok).toBe(true);

    await session.adapter.cancel();
    expect(inFlightCancel.ok && inFlightCancel.controller.signal.aborted).toBe(true);
    if (inFlightCancel.ok) inFlightCancel.release();
    session.pushSse('session.execution.interrupted', { reason: 'user' }, S);
    await turn1;

    // 2) 普通回合正常 end_turn（不调用 cancel、也不手动 release）：settleCurrentTurn() 必须真实 abort 残留在途调用
    const { done: turn2 } = await startSessionTurn(session, 'normal turn with trailing orphan call');
    const inFlightNormal = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-agents',
    });
    expect(inFlightNormal.ok).toBe(true);
    expect(inFlightNormal.ok && inFlightNormal.controller.signal.aborted).toBe(false);

    session.pushSse('session.execution.succeeded', {}, S);
    await turn2;
    expect(inFlightNormal.ok && inFlightNormal.controller.signal.aborted).toBe(true);
    if (inFlightNormal.ok) inFlightNormal.release();

    // 3) 下一回合仍可正常发起 MCP 调用（会话绑定未被退役）
    const nextTurnCall = router.beginCall({
      engine: 'opencode',
      token: hostToken,
      claimedEngineSessionId: S,
      serverName: 'cyberslots-agents',
    });
    expect(nextTurnCall.ok).toBe(true);
    if (nextTurnCall.ok) nextTurnCall.release();

    await session.adapter.dispose();
  });

  it('★ 审查 P1-1 / P1-2：syncMcpAccess 在 GET 500/HTML/畸形 JSON 时绝不发 PATCH；PATCH 500 后下次 prompt 自动重试', async () => {
    const router = new SessionMcpRouter();
    router.issueHostToken('opencode', 1);
    const session = createFakeOpencodeSession({
      sessionID: S,
      mcpSession: {
        cyberslotsSessionId: 'cs-sync-failclosed',
        adapterEpoch: 1,
        router,
        hostMcpInventory: () => ({
          builtinServerNames: ['cyberslots-browser'],
          externalServerNames: ['gh'],
          conflictedBuiltinServers: new Set(),
        }),
        resolveAccess: () => ({
          role: 'root',
          readOnly: false,
          allowedBuiltinIds: new Set(['browser']),
          allowedBuiltinServers: new Set(['cyberslots-browser']),
          externalEntries: [
            {
              id: 'e1',
              name: 'gh',
              transport: { type: 'stdio', command: 'gh-mcp', args: [], env: {} },
              engines: { opencode: true },
              disabledTools: ['delete_repo'],
            },
          ],
          revision: 'rev-1',
        }),
      },
    });
    await session.start();

    let getMode: 'http500' | 'html200' | 'badShape' | 'ok' = 'http500';
    let patchFailOnce = true;
    let patchAttempts = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith(`/api/session/${S}`) && method === 'GET') {
        if (getMode === 'http500') return new Response('Internal Error', { status: 500 });
        if (getMode === 'html200') return new Response('<html>proxy login</html>', { status: 200, headers: { 'content-type': 'text/html' } });
        if (getMode === 'badShape') return new Response(JSON.stringify({ data: { permissions: 'not-an-array' } }), { status: 200 });
        return new Response(
          JSON.stringify({
            data: { id: S, permissions: [{ action: 'third_party_*', resource: '*', effect: 'deny' }] },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/api/session/${S}`) && method === 'PATCH') {
        patchAttempts++;
        if (patchFailOnce) {
          patchFailOnce = false;
          return new Response('busy', { status: 500 });
        }
        return new Response(JSON.stringify({ data: { id: S } }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      // GET 500 / 200 HTML / 畸形 permissions 一律抛错且零 PATCH
      getMode = 'http500';
      await expect(session.adapter.syncMcpAccess()).rejects.toThrow(/HTTP 500/);
      getMode = 'html200';
      await expect(session.adapter.syncMcpAccess()).rejects.toThrow(/HTTP 200|invalid session payload/i);
      getMode = 'badShape';
      await expect(session.adapter.syncMcpAccess()).rejects.toThrow(/invalid permissions shape/i);
      expect(patchAttempts).toBe(0);

      // GET 恢复正常但首次 PATCH 500：syncMcpAccess 抛错并保留待重试脏标记
      getMode = 'ok';
      await expect(session.adapter.syncMcpAccess()).rejects.toThrow(/PATCH .*HTTP 500/);
      expect(patchAttempts).toBe(1);

      // 下一次 prompt 发送前自动重试 PATCH 并成功应用
      const beforeStarts = session.events.filter((e) => e.type === 'turn.started').length;
      const p = session.adapter.prompt('retry sync');
      for (let i = 0; i < 60; i++) {
        if (session.events.filter((e) => e.type === 'turn.started').length > beforeStarts) break;
        await Promise.resolve();
      }
      expect(patchAttempts).toBe(2);
      session.pushSse('session.execution.succeeded', {}, S);
      await p;
    } finally {
      globalThis.fetch = origFetch;
      await session.adapter.dispose();
    }
  });

  it('★ 日志审计回归：取消回合带用量的 session.step.failed 完整入账不漏第 3 次调用，且 MCP 工具入参持久化至终态', async () => {
    const session = createFakeOpencodeSession({ sessionID: S });
    await session.start();

    const startSessionTurn = async (text: string): Promise<{ done: Promise<void> }> => {
      const before = session.events.filter((e) => e.type === 'turn.started').length;
      const done = session.adapter.prompt(text);
      for (let i = 0; i < 60; i++) {
        if (session.events.filter((e) => e.type === 'turn.started').length > before) break;
        await Promise.resolve();
      }
      return { done };
    };

    // 回合 1 建立会话累计基线
    const { done: p1 } = await startSessionTurn('warmup');
    session.pushSse(
      'session.usage.updated',
      { tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 10_000, write: 0 } } },
      S,
    );
    session.pushSse('session.execution.succeeded', {}, S);
    await p1;

    // 回合 2：2 步正常 step.ended + MCP 工具调用（含结构化入参）+ 第 3 步被取消发 session.step.failed(tokens)
    const { done: p2 } = await startSessionTurn('bing and xagent');
    session.pushSse(
      'session.step.ended',
      { tokens: { input: 34, output: 28, reasoning: 90, cache: { read: 36_224, write: 0 } }, cost: 0.00018 },
      S,
    );
    session.pushSse(
      'session.tool.called',
      {
        id: 'call_mcp_verify_1',
        name: 'cyberslots-browser_verify_page',
        input: { checks: [{ type: 'url_matches', pattern: '/bing\\.com/' }], timeoutMs: 10_000 },
      },
      S,
    );
    session.pushSse(
      'session.tool.success',
      {
        id: 'call_mcp_verify_1',
        name: 'cyberslots-browser_verify_page',
        content: [{ type: 'text', text: '{"passed":true}' }],
      },
      S,
    );
    session.pushSse(
      'session.step.ended',
      { tokens: { input: 6_458, output: 81, reasoning: 24, cache: { read: 36_352, write: 0 } }, cost: 0.00114 },
      S,
    );
    session.pushSse(
      'session.step.failed',
      {
        error: { type: 'aborted', message: 'Aborted' },
        tokens: { input: 115, output: 73, reasoning: 0, cache: { read: 42_880, write: 0 } },
        cost: 0.00019,
      },
      S,
    );
    session.pushSse(
      'session.usage.updated',
      {
        tokens: {
          input: 1000 + 34 + 6_458 + 115,
          output: 200 + 28 + 81 + 73,
          reasoning: 90 + 24,
          cache: { read: 10_000 + 36_224 + 36_352 + 42_880, write: 0 },
        },
      },
      S,
    );
    session.pushSse('session.execution.interrupted', { reason: 'user' }, S);
    await p2;

    const lastTurn = turnEnded(session.events).at(-1)!;
    expect(lastTurn.usage).toMatchObject({
      inputTokens: 122_063,
      cachedInputTokens: 115_456,
      outputTokens: 296,
      apiCalls: 3,
      contextUsed: 43_068,
    });

    const settledTool = session.events
      .filter(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolCallId === 'call_mcp_verify_1' && e.status === 'completed',
      )
      .at(-1);
    expect(settledTool?.content?.text).toBe('{"passed":true}');
    expect(settledTool?.content?.input).toBe(
      JSON.stringify({ checks: [{ type: 'url_matches', pattern: '/bing\\.com/' }], timeoutMs: 10_000 }),
    );

    await session.adapter.dispose();
  });
});

