/**
 * CodexAdapter 子代理元数据取证（multi-agent v2）回归单测。
 *
 * 背景（2026-10-04 实证）：v2 下 `spawn_agent` 不发公开 item、子线程 `thread/started`
 * 不发给父连接、任务书走 `InterAgentCommunication` 且被 history 投影排除 —— 三项卡面
 * 元数据在通知面上全不可得。本路径改用 `thread/list { parentThreadId }`（生效模型 /
 * 角色 / rollout 路径）+ rollout 头部取证（派发任务书）。
 *
 * 不经真实子进程：注入 rpc 桩 + 临时 CODEX_HOME（`CODEX_HOME` 环境变量是 codexHomeDir
 * 的唯一真源，探针与实现共用）。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureZstdReady, zstdCompressFrame } from '../codec/zstdFrames';

const audit = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('../compatAudit', () => ({
  compatAudit: { record: audit.record, snapshot: () => ({ engines: {}, logFile: '' }) },
}));

import type { EngineEvent, UnifiedMessage } from '@shared/types';
import { foldMessages } from '@shared/messageFold';
import { createFakeCodexSession, type FakeCodexSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;
type Upsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const CARD = 'subagent:sub-1';

interface Harness {
  session: FakeCodexSession;
  events: EngineEvent[];
  calls: Array<{ id?: number | string; method: string; params?: Json }>;
}

async function makeHarness(
  respond: (method: string, params: Json | undefined) => unknown,
  opts: { modelId?: string; roleModels?: Record<string, string> } = {},
): Promise<Harness> {
  const calls: Array<{ id?: number | string; method: string; params?: Json }> = [];
  const session = createFakeCodexSession({
    threadId: 'thread-parent',
    modelId: opts.modelId ?? 'deepseek-flash',
    subagentRoleModels: opts.roleModels,
    onRpcRequest: (method, params) => {
      if (method !== 'thread/list') return undefined;
      calls.push({ method, params });
      return respond(method, params);
    },
  });
  await session.start();
  return { session, events: session.events, calls };
}

const cardUpserts = (events: EngineEvent[]): Upsert[] =>
  events.filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === CARD);
const lastContent = (events: EngineEvent[]): Upsert['content'] | undefined => cardUpserts(events).at(-1)?.content;
/** `subagent` 也是**键保活**语义（标题帧 / 进度帧不带该键）—— 取最后一帧**带该键**的。 */
const lastSubagent = (events: EngineEvent[]): Json | undefined =>
  cardUpserts(events)
    .filter((e) => e.content?.subagent !== undefined)
    .at(-1)?.content?.subagent as Json | undefined;
/** 任务书是**键保活**语义（进度帧不带该键，渲染层合并保留）—— 断言须取「最后一帧
 *  **带 taskPrompt 键**的 upsert」，而不是字面上的最后一帧。 */
const lastTaskPrompt = (events: EngineEvent[]): string | undefined =>
  cardUpserts(events)
    .filter((e) => e.content?.taskPrompt !== undefined)
    .at(-1)?.content?.taskPrompt;
const lastTaskPromptFrame = (events: EngineEvent[]): Upsert['content'] | undefined =>
  cardUpserts(events)
    .filter((e) => e.content?.taskPrompt !== undefined)
    .at(-1)?.content;

/** 子代理开工信号（v2 下唯一必然到达的开卡信号；实测走 `item/completed`）。 */
const activityStarted = (h: Harness, path = '/root/review_x'): Promise<void> =>
  h.session.pushNotification('item/completed', {
    threadId: 'thread-parent',
    turnId: 't1',
    item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'sub-1', agentPath: path },
  });

/** `thread/list` 的单条子线程（字段形状取自 0.160.0 真机响应）。 */
function threadRow(over: Json = {}): Json {
  return {
    id: 'sub-1',
    parentThreadId: 'thread-parent',
    agentRole: 'default',
    model: 'wb/g:deepseek-flash',
    path: join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl'),
    source: { subAgent: { thread_spawn: { agent_path: '/root/review_x', agent_role: 'default' } } },
    ...over,
  };
}

function writeRollout(file: string, agentPath: string, body: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  const line = JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'agent_message',
      author: '/root',
      recipient: agentPath,
      content: [
        {
          type: 'input_text',
          text: `Message Type: NEW_TASK\nTask name: ${agentPath}\nSender: /root\nPayload:\n${body}`,
        },
      ],
    },
  });
  writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { id: 'sub-1' } })}\n${line}\n`, 'utf8');
}

let home: string | undefined;
const prevHome = process.env.CODEX_HOME;

beforeEach(() => {
  audit.record.mockClear();
  home = mkdtempSync(join(tmpdir(), 'cs-codex-meta-'));
  process.env.CODEX_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevHome;
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

describe('CodexAdapter 子代理元数据取证：thread/list 回填模型与角色', () => {
  it('★ 生效模型以 modelSource=engine 回填（v2 下 spawn item 不发，这是唯一权威来源）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    await activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('wb/g:deepseek-flash'));
    await h.session.dispose();
    expect(lastSubagent(h.events)).toMatchObject({ model: 'wb/g:deepseek-flash', modelSource: 'engine' });
  });

  it('★ 只发一条 thread/list（N 个子代理不放大成 N 次请求）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    await Promise.all([activityStarted(h), activityStarted(h), activityStarted(h)]);
    await vi.waitFor(() => expect(h.calls.length).toBeGreaterThan(0));
    await h.session.dispose();
    expect(h.calls.filter((c) => c.method === 'thread/list')).toHaveLength(1);
    expect(h.calls[0]?.params).toMatchObject({ parentThreadId: 'thread-parent' });
  });

  it('角色随元数据帧下发（agentType），且与模型整组下发（渲染层整对象覆盖语义）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow({ agentRole: 'explorer' })] }));
    await activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.agentType).toBe('explorer'));
    await h.session.dispose();
    expect(lastSubagent(h.events)).toMatchObject({ agentType: 'explorer', modelSource: 'engine' });
  });

  it('★ `default` 是「未指定角色」哨兵，不上面（不下发 agentType 键）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow({ agentRole: 'default' })] }));
    await activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('wb/g:deepseek-flash'));
    await h.session.dispose();
    expect(lastSubagent(h.events)).toMatchObject({ modelSource: 'engine' });
    expect(lastSubagent(h.events)?.agentType).toBeUndefined();
  });

  it('★ fork 型派发不标 engine 权威档（父 TurnContext 重放会让 model 是父模型）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    mkdirSync(join(file, '..'), { recursive: true });
    const forkedHead = JSON.stringify({
      type: 'session_meta',
      payload: { id: 'sub-1', session_id: 'parent-session', forked_from_id: 'parent-session', parent_thread_id: 'thread-parent' },
    });
    const parentReplay = JSON.stringify({ type: 'session_meta', payload: { id: 'parent-session' } });
    const real = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'agent_message',
        author: '/root',
        recipient: '/root/review_x',
        content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/review_x\nSender: /root\nPayload:\nfork 派发书' }],
      },
    });
    writeFileSync(file, [forkedHead, parentReplay, real].join('\n') + '\n', 'utf8');
    await activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('wb/g:deepseek-flash'));
    await h.session.dispose();
    expect(lastSubagent(h.events)?.modelSource).toBe('inherited');
    expect(lastTaskPrompt(h.events)).toBe('fork 派发书');
  });

  it('★ followup 复用同一线程：再次 started 时清账并重新取证', async () => {
    let model = 'first-model';
    const h = await makeHarness(() => ({ data: [threadRow({ model })] }));
    await activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('first-model'));
    model = 'second-model';
    await activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('second-model'));
    await h.session.dispose();
    expect(h.calls.filter((c) => c.method === 'thread/list').length).toBe(2);
  });

  it('★ 在途期间到达的第二批必须补跑（否则第二批永久拿不到元数据）', async () => {
    const gate = Promise.withResolvers<void>();
    let calls0 = 0;
    const h = await makeHarness(() => {
      calls0 += 1;
      if (calls0 === 1) {
        return gate.promise.then(() => ({
          data: [threadRow({ id: 'sub-1', source: { subAgent: { thread_spawn: { agent_path: '/root/a' } } } })],
        }));
      }
      return { data: [threadRow({ id: 'sub-2', source: { subAgent: { thread_spawn: { agent_path: '/root/b' } } } })] };
    });
    const started = (id: string, p: string): Promise<void> =>
      h.session.pushNotification('item/completed', {
        threadId: 'thread-parent',
        turnId: 't1',
        item: { type: 'subAgentActivity', id: `sa-${id}`, kind: 'started', agentThreadId: id, agentPath: p },
      });
    await started('sub-1', '/root/a');
    await vi.waitFor(() => expect(h.calls.length).toBe(1));
    await started('sub-2', '/root/b');
    gate.resolve();
    await vi.waitFor(() => expect(h.calls.filter((c) => c.method === 'thread/list').length).toBe(2), { timeout: 5000 });
    await h.session.dispose();
    const bFrames = h.events.filter(
      (e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === 'subagent:sub-2',
    );
    expect(bFrames.some((f) => f.content?.subagent !== undefined)).toBe(true);
  });

  it('★ 分页：响应带 nextCursor 时逐页拉全（子代理累积超过单页不漏）', async () => {
    let page = 0;
    const h = await makeHarness(() => {
      page += 1;
      return page === 1
        ? { data: [threadRow({ id: 'sub-1' })], nextCursor: 'cur-2' }
        : { data: [threadRow({ id: 'sub-2' })], nextCursor: null };
    });
    await h.session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/a' },
    });
    await h.session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'sa-2', kind: 'started', agentThreadId: 'sub-2', agentPath: '/root/b' },
    });
    await vi.waitFor(() => expect(h.calls.filter((c) => c.method === 'thread/list').length).toBe(2));
    await h.session.dispose();
    expect(h.calls[1]?.params).toMatchObject({ cursor: 'cur-2' });
  });

  it('★ 游标不推进时不死循环（病态分页兜底）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()], nextCursor: 'same' }));
    await activityStarted(h);
    await vi.waitFor(() => expect(h.calls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 80));
    await h.session.dispose();
    expect(h.calls.filter((c) => c.method === 'thread/list').length).toBeLessThanOrEqual(2);
  });

  it('★ 已收卡不回填（不复活、不改分账键）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    await activityStarted(h);
    await h.session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } });
    const before = cardUpserts(h.events).length;
    await new Promise((r) => setTimeout(r, 50));
    await h.session.dispose();
    expect(cardUpserts(h.events).length).toBe(before);
  });

  it('★ 降级：thread/list 被拒（旧版 codex / -32601）→ 静默，不 emit error、不抛', async () => {
    const err = Object.assign(new Error('Method not found'), { code: -32601 });
    const h = await makeHarness(() => {
      throw err;
    });
    await activityStarted(h);
    await new Promise((r) => setTimeout(r, 50));
    await h.session.dispose();
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(cardUpserts(h.events).length).toBeGreaterThan(0);
  });

  it('★ 无 parentThreadId 的条目被丢弃（旧版忽略未知参数会把全部线程倒回来）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow({ parentThreadId: undefined })] }));
    await activityStarted(h);
    await new Promise((r) => setTimeout(r, 50));
    await h.session.dispose();
    expect(lastSubagent(h.events)).toBeUndefined();
  });
});

describe('CodexAdapter 子代理任务书取证：rollout 头部信封', () => {
  it('★ 从 rollout 取回派发任务书全文，并抹掉 taskPromptMissing 占位', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    writeRollout(file, '/root/review_x', '仓库：D:\\repo\n只读评审，禁止修改。');
    await activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBeTruthy());
    await h.session.dispose();
    const c = lastTaskPromptFrame(h.events);
    expect(c?.taskPrompt).toBe('仓库：D:\\repo\n只读评审，禁止修改。');
    expect(c?.taskPromptTruncated).toBe(false);
    expect(c?.taskPromptMissing).toBe(false);
  });

  it('★ 越界路径拒读（引擎回报 home 之外的 path 不读）', async () => {
    const outside = join(tmpdir(), 'cs-not-codex-home', 'rollout.jsonl');
    writeRollout(outside, '/root/review_x', '不该被读到');
    const h = await makeHarness(() => ({ data: [threadRow({ path: outside })] }));
    await activityStarted(h);
    await new Promise((r) => setTimeout(r, 60));
    await h.session.dispose();
    expect(lastTaskPrompt(h.events)).toBeUndefined();
    rmSync(join(tmpdir(), 'cs-not-codex-home'), { recursive: true, force: true });
  });

  it('★ Task name 与 agent_path 不匹配时不认领（fork 父历史重放的旧派发书不得冒充）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    writeRollout(file, '/root/parent_task', '父会话里的旧派发');
    await activityStarted(h, '/root/review_x');
    await new Promise((r) => setTimeout(r, 60));
    await h.session.dispose();
    expect(lastTaskPrompt(h.events)).toBeUndefined();
  });

  it('★ 权威任务书可覆盖开工前到达的 preview 兜底（真值补正，非 user 消息改写）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    writeRollout(file, '/root/review_x', '真正的派发书');
    await activityStarted(h);
    await h.session.pushNotification('thread/started', { threadId: 'sub-1', thread: { preview: '被截断的摘要…' } });
    expect(lastTaskPromptFrame(h.events)?.taskPromptTruncated).toBe(true);
    await activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('真正的派发书'));
    await h.session.dispose();
    expect(lastTaskPromptFrame(h.events)?.taskPromptTruncated).toBe(false);
  });

  it('★ 早退不被 decoy 骗过：真任务书在 developer 模板之后的分片里仍能取到', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    mkdirSync(join(file, '..'), { recursive: true });
    const decoy = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'You will receive messages in the form:\nMessage Type: NEW_TASK | MESSAGE | FINAL_ANSWER\nTask name: <recipient>\nPayload:\n<payload text>' }],
      },
    });
    const filler = `{"type":"response_item","payload":{"type":"reasoning","id":"r","summary":["${'x'.repeat(400 * 1024)}"]}}`;
    const real = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'agent_message',
        author: '/root',
        recipient: '/root/review_x',
        content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/review_x\nSender: /root\nPayload:\n真任务书在 decoy 之后' }],
      },
    });
    writeFileSync(file, [JSON.stringify({ type: 'session_meta', payload: { id: 'sub-1' } }), decoy, filler, real].join('\n') + '\n', 'utf8');
    await activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('真任务书在 decoy 之后'), { timeout: 5000 });
    await h.session.dispose();
  });

  it('★ 开工后的 user 消息仍不得改写任务书（taskPromptFrozen 守卫原样保留）', async () => {
    const h = await makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    writeRollout(file, '/root/review_x', '权威派发书');
    await activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('权威派发书'));
    await h.session.pushNotification('item/agentMessage/delta', { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: '干活中' });
    await h.session.pushNotification('item/completed', {
      threadId: 'sub-1',
      turnId: 't1',
      item: { type: 'userMessage', id: 'u-1', text: '开工后塞进来的消息' },
    });
    await h.session.dispose();
    expect(lastTaskPrompt(h.events)).toBe('权威派发书');
  });
});

describe('CodexAdapter 子代理任务书取证：压缩 rollout（.jsonl.zst，codex ≥0.163 冷压缩）', () => {
  beforeAll(async () => {
    // 前置：zstd 后端可用（原生优先 / wasm 兜底；两者皆无时本 describe 无意义，如实失败）。
    await ensureZstdReady();
  });

  function writeRolloutZstd(file: string, agentPath: string, body: string): void {
    mkdirSync(join(file, '..'), { recursive: true });
    const line = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'agent_message',
        author: '/root',
        recipient: agentPath,
        content: [
          {
            type: 'input_text',
            text: `Message Type: NEW_TASK\nTask name: ${agentPath}\nSender: /root\nPayload:\n${body}`,
          },
        ],
      },
    });
    const plain = `${JSON.stringify({ type: 'session_meta', payload: { id: 'sub-1' } })}\n${line}\n`;
    writeFileSync(file, zstdCompressFrame(Buffer.from(plain, 'utf8')));
  }

  it('★ thread/list 回报 .jsonl.zst（压缩后 existing_rollout_path）→ 解压取证任务书', async () => {
    const zstPath = join(home!, 'sessions', '2026', '10', '04', 'rollout-z.jsonl.zst');
    const h = await makeHarness(() => ({ data: [threadRow({ path: zstPath })] }));
    writeRolloutZstd(zstPath, '/root/review_x', '压缩后派发书');
    await activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('压缩后派发书'));
    await h.session.dispose();
    expect(lastTaskPromptFrame(h.events)?.taskPromptMissing).toBe(false);
  });

  it('★ 压缩竞态：thread/list 回报 plain 路径但文件已被改名 → 补读 .jsonl.zst 兄弟', async () => {
    const plainPath = join(home!, 'sessions', '2026', '10', '04', 'rollout-w.jsonl');
    const h = await makeHarness(() => ({ data: [threadRow({ path: plainPath })] }));
    writeRolloutZstd(`${plainPath}.zst`, '/root/review_x', '竞态补读派发书');
    await activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('竞态补读派发书'));
    await h.session.dispose();
  });

  it('★ 坏帧（非法 zstd）→ 静默降级：不抛、不 emit error，任务书回缺失、模型回填不受影响', async () => {
    const badPath = join(home!, 'sessions', '2026', '10', '04', 'rollout-bad.jsonl.zst');
    mkdirSync(join(badPath, '..'), { recursive: true });
    writeFileSync(badPath, Buffer.from('not a zstd frame'));
    const h = await makeHarness(() => ({ data: [threadRow({ path: badPath })] }));
    await activityStarted(h);
    await new Promise((r) => setTimeout(r, 80));
    await h.session.dispose();
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(lastTaskPrompt(h.events)).toBeUndefined();
    expect(lastSubagent(h.events)?.model).toBe('wb/g:deepseek-flash');
  });
});

describe('CodexAdapter 0.173+ 子代理落盘滞后补拉与 activity.model 兜底', () => {
  it('★ subAgentActivity 时 thread/list 返回空 → 子线程 turn/started 触发补拉并回填模型/角色/任务书', async () => {
    let calls = 0;
    const file = join(home!, 'sessions', '2026', '12', '03', 'rollout-sub.jsonl');
    writeRollout(file, '/root/review_x', '0.173 滞后落盘的派发任务书');
    const h = await makeHarness(() => {
      calls += 1;
      return calls === 1 ? { data: [] } : { data: [threadRow({ path: file, agentRole: 'explorer' })] };
    });
    await h.session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: {
        type: 'subAgentActivity',
        id: 'sa-1',
        kind: 'started',
        agentThreadId: 'sub-1',
        agentPath: '/root/review_x',
        model: 'wb/g:deepseek-flash',
      },
    });
    await vi.waitFor(() => expect(calls).toBe(1));
    expect(lastSubagent(h.events)).toBeUndefined();
    await h.session.pushNotification('turn/started', { threadId: 'sub-1', turn: { id: 'sub-t1' } });
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('0.173 滞后落盘的派发任务书'));
    await h.session.dispose();
    expect(calls).toBe(2);
    expect(lastSubagent(h.events)).toMatchObject({
      model: 'wb/g:deepseek-flash',
      modelSource: 'engine',
      agentType: 'explorer',
    });
  });

  it('★ thread/list 失败且 subAgentActivity 带 model → 收卡兜底回填模型并按模型入账 byModel', async () => {
    const h = await makeHarness(() => {
      throw Object.assign(new Error('Method not found'), { code: -32601 });
    });
    const { done } = await h.session.startTurn();
    await h.session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: {
        type: 'subAgentActivity',
        id: 'sa-1',
        kind: 'started',
        agentThreadId: 'sub-1',
        agentPath: '/root/review_x',
        model: 'wb/g:deepseek-flash',
      },
    });
    await vi.waitFor(() => expect(h.calls.length).toBeGreaterThanOrEqual(1));
    await h.session.pushNotification('turn/started', { threadId: 'sub-1', turn: { id: 'sub-t1' } });
    await vi.waitFor(() => expect(h.calls.length).toBeLessThanOrEqual(2));
    await h.session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'sub-1',
      tokenUsage: {
        last: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 25 },
        total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 25 },
      },
    });
    await h.session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 'sub-t1', status: 'completed' } });
    await h.session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;
    await h.session.dispose();

    let folded: UnifiedMessage[] = [];
    for (const ev of h.events) folded = foldMessages(folded, ev);
    const card = folded.find((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolCallId === CARD);
    expect(card?.content?.subagent).toMatchObject({
      model: 'wb/g:deepseek-flash',
      modelSource: 'engine',
      stats: { totalTokens: 125 },
    });
    const turnEnd = h.events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(turnEnd?.usage?.byModel).toEqual([
      expect.objectContaining({
        model: 'wb/g:deepseek-flash',
        inputTokens: 100,
        outputTokens: 25,
      }),
    ]);
  });
});
