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

import type { EngineEvent } from '@shared/types';
import { CodexAdapter } from './CodexAdapter';

type Json = Record<string, unknown>;
type Upsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const CARD = 'subagent:sub-1';

interface Harness {
  adapter: CodexAdapter;
  events: EngineEvent[];
  /** 记录发出的 rpc 请求；返回预设结果。 */
  calls: { method: string; params: Json | undefined }[];
  internals: {
    threadId: string;
    turnId: number;
    rpc: unknown;
    onNotification(method: string, params: Json): void;
    ensureSubagentMeta(thread: string): void;
  };
}

function makeHarness(
  respond: (method: string, params: Json | undefined) => unknown,
  opts: { modelId?: string; roleModels?: Record<string, string> } = {},
): Harness {
  const events: EngineEvent[] = [];
  const calls: { method: string; params: Json | undefined }[] = [];
  const adapter = new CodexAdapter(
    { cwd: '.', modelId: opts.modelId ?? 'deepseek-flash', subagentRoleModels: opts.roleModels },
    (e) => events.push(e),
  );
  const internals = adapter as unknown as Harness['internals'];
  internals.threadId = 'thread-parent';
  internals.turnId = 1;
  internals.rpc = {
    // 返回值可为 Promise（模拟「请求在途」）—— 同步值走原路径。
    request: (method: string, params?: Json) => {
      calls.push({ method, params });
      try {
        return Promise.resolve(respond(method, params));
      } catch (err) {
        return Promise.reject(err);
      }
    },
    close: () => undefined,
    notify: () => undefined,
  };
  return { adapter, events, calls, internals };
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
const activityStarted = (h: Harness, path = '/root/review_x'): void =>
  h.internals.onNotification('item/completed', {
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
    const h = makeHarness(() => ({ data: [threadRow()] }));
    activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('wb/g:deepseek-flash'));
    await h.adapter.dispose();
    expect(lastSubagent(h.events)).toMatchObject({ model: 'wb/g:deepseek-flash', modelSource: 'engine' });
  });

  it('★ 只发一条 thread/list（N 个子代理不放大成 N 次请求）', async () => {
    const h = makeHarness(() => ({ data: [threadRow()] }));
    activityStarted(h);
    activityStarted(h);
    activityStarted(h);
    await vi.waitFor(() => expect(h.calls.length).toBeGreaterThan(0));
    await h.adapter.dispose();
    expect(h.calls.filter((c) => c.method === 'thread/list')).toHaveLength(1);
    expect(h.calls[0]?.params).toMatchObject({ parentThreadId: 'thread-parent' });
  });

  it('角色随元数据帧下发（agentType），且与模型整组下发（渲染层整对象覆盖语义）', async () => {
    const h = makeHarness(() => ({ data: [threadRow({ agentRole: 'explorer' })] }));
    activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.agentType).toBe('explorer'));
    await h.adapter.dispose();
    expect(lastSubagent(h.events)).toMatchObject({ agentType: 'explorer', modelSource: 'engine' });
  });

  it('★ `default` 是「未指定角色」哨兵，不上面（不下发 agentType 键）', async () => {
    // 实测 404 条子线程里 90 条是 default 哨兵；恒亮 `◇ Default` 是纯噪声
    // （契约 29 去冗余标签 / 契约 236 移动端元数据行空间）。
    const h = makeHarness(() => ({ data: [threadRow({ agentRole: 'default' })] }));
    activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('wb/g:deepseek-flash'));
    await h.adapter.dispose();
    // 模型照常上（engine 权威），但**不得**出现 agentType 键。
    expect(lastSubagent(h.events)).toMatchObject({ modelSource: 'engine' });
    expect(lastSubagent(h.events)?.agentType).toBeUndefined();
  });

  it('★ fork 型派发不标 engine 权威档（父 TurnContext 重放会让 model 是父模型）', async () => {
    const h = makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    mkdirSync(join(file, '..'), { recursive: true });
    // fork 型 rollout 首行：`forked_from_id` 指向父会话（实测形状）。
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
    activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('wb/g:deepseek-flash'));
    await h.adapter.dispose();
    // 宁可少标权威，不可多标权威：fork 型降为 inherited（卡面以 ≈ 区分推断）。
    expect(lastSubagent(h.events)?.modelSource).toBe('inherited');
    // 任务书照常取证（它认的是信封 Task name，不受 fork 影响）。
    expect(lastTaskPrompt(h.events)).toBe('fork 派发书');
  });

  it('★ followup 复用同一线程：再次 started 时清账并重新取证', async () => {
    let model = 'first-model';
    const h = makeHarness(() => ({ data: [threadRow({ model })] }));
    activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('first-model'));
    // 第二轮 followup：同一 threadId，引擎侧模型已变。
    model = 'second-model';
    activityStarted(h);
    await vi.waitFor(() => expect(lastSubagent(h.events)?.model).toBe('second-model'));
    await h.adapter.dispose();
    expect(h.calls.filter((c) => c.method === 'thread/list').length).toBe(2);
  });

  it('★ 在途期间到达的第二批必须补跑（否则第二批永久拿不到元数据）', async () => {
    // 复审用真实适配器实测过的形态：fetch#1 在途时 B 才 started，服务端快照里没有 B。
    // 关键：欠账必须**按 id 记**、补跑时重放 B 本身 —— 若重放「发起 fetch#1 的 A」，
    // A 成功时已进 done → 补跑第一行早退，B 永远拿不到（实测 listCalls:1, bGot:false）。
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => { release = r; });
    let calls0 = 0;
    const h = makeHarness((_m, params) => {
      void params;
      calls0 += 1;
      if (calls0 === 1) {
        // 第一次请求**保持挂起**（模拟在途），直到测试放行；返回快照里只有 A。
        return gate.then(() => ({
          data: [threadRow({ id: 'sub-1', source: { subAgent: { thread_spawn: { agent_path: '/root/a' } } } })],
        })) as unknown as Record<string, unknown>;
      }
      return { data: [threadRow({ id: 'sub-2', source: { subAgent: { thread_spawn: { agent_path: '/root/b' } } } })] };
    });
    const started = (id: string, p: string): void =>
      h.internals.onNotification('item/completed', {
        threadId: 'thread-parent',
        turnId: 't1',
        item: { type: 'subAgentActivity', id: `sa-${id}`, kind: 'started', agentThreadId: id, agentPath: p },
      });
    started('sub-1', '/root/a');
    // 让 fetch#1 在途：等它发出请求后，再让 B 到达。
    await vi.waitFor(() => expect(h.calls.length).toBe(1));
    started('sub-2', '/root/b');
    release?.();
    await vi.waitFor(() => expect(h.calls.filter((c) => c.method === 'thread/list').length).toBe(2), { timeout: 5000 });
    await h.adapter.dispose();
    // B 的卡必须被回填（模型来自第二页响应）。
    const bFrames = h.events.filter(
      (e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === 'subagent:sub-2',
    );
    expect(bFrames.some((f) => f.content?.subagent !== undefined)).toBe(true);
  });

  it('★ 分页：响应带 nextCursor 时逐页拉全（子代理累积超过单页不漏）', async () => {
    let page = 0;
    const h = makeHarness(() => {
      page += 1;
      return page === 1
        ? { data: [threadRow({ id: 'sub-1' })], nextCursor: 'cur-2' }
        : { data: [threadRow({ id: 'sub-2' })], nextCursor: null };
    });
    // 两张卡都在册（第二页的 sub-2 也必须被回填）。
    h.internals.onNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/a' },
    });
    h.internals.onNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'sa-2', kind: 'started', agentThreadId: 'sub-2', agentPath: '/root/b' },
    });
    await vi.waitFor(() => expect(h.calls.filter((c) => c.method === 'thread/list').length).toBe(2));
    await h.adapter.dispose();
    // 第二页请求必须带上游标。
    expect(h.calls[1]?.params).toMatchObject({ cursor: 'cur-2' });
  });

  it('★ 游标不推进时不死循环（病态分页兜底）', async () => {
    const h = makeHarness(() => ({ data: [threadRow()], nextCursor: 'same' }));
    activityStarted(h);
    await vi.waitFor(() => expect(h.calls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 80));
    await h.adapter.dispose();
    // 第二次请求带回同一个游标 → 立即停止（不是拉满 MAX_PAGES）。
    expect(h.calls.filter((c) => c.method === 'thread/list').length).toBeLessThanOrEqual(2);
  });

  it('★ 已收卡不回填（不复活、不改分账键）', async () => {
    const h = makeHarness(() => ({ data: [threadRow()] }));
    activityStarted(h);
    // 收卡（子线程 turn/completed）后再放响应。
    h.internals.onNotification('turn/completed', { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } });
    const before = cardUpserts(h.events).length;
    await new Promise((r) => setTimeout(r, 50));
    await h.adapter.dispose();
    expect(cardUpserts(h.events).length).toBe(before);
  });

  it('★ 降级：thread/list 被拒（旧版 codex / -32601）→ 静默，不 emit error、不抛', async () => {
    const err = Object.assign(new Error('Method not found'), { code: -32601 });
    const h = makeHarness(() => {
      throw err;
    });
    activityStarted(h);
    await new Promise((r) => setTimeout(r, 50));
    await h.adapter.dispose();
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    // 卡片仍在（取证失败不影响既有形态）。
    expect(cardUpserts(h.events).length).toBeGreaterThan(0);
  });

  it('★ 无 parentThreadId 的条目被丢弃（旧版忽略未知参数会把全部线程倒回来）', async () => {
    const h = makeHarness(() => ({ data: [threadRow({ parentThreadId: undefined })] }));
    activityStarted(h);
    await new Promise((r) => setTimeout(r, 50));
    await h.adapter.dispose();
    // 模型仍是父模型继承推断（未被「主线程自己」的模型污染成 engine）。
    expect(lastSubagent(h.events)).toBeUndefined();
  });
});

describe('CodexAdapter 子代理任务书取证：rollout 头部信封', () => {
  it('★ 从 rollout 取回派发任务书全文，并抹掉 taskPromptMissing 占位', async () => {
    const h = makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    writeRollout(file, '/root/review_x', '仓库：D:\\repo\n只读评审，禁止修改。');
    activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBeTruthy());
    await h.adapter.dispose();
    const c = lastTaskPromptFrame(h.events);
    expect(c?.taskPrompt).toBe('仓库：D:\\repo\n只读评审，禁止修改。');
    expect(c?.taskPromptTruncated).toBe(false);
    expect(c?.taskPromptMissing).toBe(false);
  });

  it('★ 越界路径拒读（引擎回报 home 之外的 path 不读）', async () => {
    const outside = join(tmpdir(), 'cs-not-codex-home', 'rollout.jsonl');
    writeRollout(outside, '/root/review_x', '不该被读到');
    const h = makeHarness(() => ({ data: [threadRow({ path: outside })] }));
    activityStarted(h);
    await new Promise((r) => setTimeout(r, 60));
    await h.adapter.dispose();
    expect(lastTaskPrompt(h.events)).toBeUndefined();
    rmSync(join(tmpdir(), 'cs-not-codex-home'), { recursive: true, force: true });
  });

  it('★ Task name 与 agent_path 不匹配时不认领（fork 父历史重放的旧派发书不得冒充）', async () => {
    const h = makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    // 文件里的信封是**别的** agent_path（父历史重放形态）。
    writeRollout(file, '/root/parent_task', '父会话里的旧派发');
    activityStarted(h, '/root/review_x');
    await new Promise((r) => setTimeout(r, 60));
    await h.adapter.dispose();
    expect(lastTaskPrompt(h.events)).toBeUndefined();
  });

  it('★ 权威任务书可覆盖开工前到达的 preview 兜底（真值补正，非 user 消息改写）', async () => {
    const h = makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    writeRollout(file, '/root/review_x', '真正的派发书');
    // 先开卡（thread/started 的 preview 兜底挂在**已存在的卡**上），再走取证。
    activityStarted(h);
    h.internals.onNotification('thread/started', { threadId: 'sub-1', thread: { preview: '被截断的摘要…' } });
    expect(lastTaskPromptFrame(h.events)?.taskPromptTruncated).toBe(true);
    // 取证是异步的，重放一次启动信号确保已触发（幂等）。
    activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('真正的派发书'));
    await h.adapter.dispose();
    expect(lastTaskPromptFrame(h.events)?.taskPromptTruncated).toBe(false);
  });

  it('★ 早退不被 decoy 骗过：真任务书在 developer 模板之后的分片里仍能取到', async () => {
    // 复审实测的真实形态：子线程 developer 指令模板里写着
    // `Message Type: NEW_TASK | MESSAGE | FINAL_ANSWER`（裸子串早退会在这里停下），
    // 真 NEW_TASK 落在**后面**的分片 —— 修复前 3/403 份 rollout 因此丢任务书。
    const h = makeHarness(() => ({ data: [threadRow()] }));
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
    // 把 decoy 推到第 2 片（>256KiB），真任务书推到第 3 片。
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
    activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('真任务书在 decoy 之后'), { timeout: 5000 });
    await h.adapter.dispose();
  });

  it('★ 开工后的 user 消息仍不得改写任务书（taskPromptFrozen 守卫原样保留）', async () => {
    const h = makeHarness(() => ({ data: [threadRow()] }));
    const file = join(home!, 'sessions', '2026', '10', '04', 'rollout-x.jsonl');
    writeRollout(file, '/root/review_x', '权威派发书');
    activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('权威派发书'));
    // 子线程正文 delta 会冻结任务书；随后的 user 消息不得覆盖。
    h.internals.onNotification('item/agentMessage/delta', { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: '干活中' });
    h.internals.onNotification('item/completed', {
      threadId: 'sub-1',
      turnId: 't1',
      item: { type: 'userMessage', id: 'u-1', text: '开工后塞进来的消息' },
    });
    await h.adapter.dispose();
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
    const h = makeHarness(() => ({ data: [threadRow({ path: zstPath })] }));
    writeRolloutZstd(zstPath, '/root/review_x', '压缩后派发书');
    activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('压缩后派发书'));
    await h.adapter.dispose();
    expect(lastTaskPromptFrame(h.events)?.taskPromptMissing).toBe(false);
  });

  it('★ 压缩竞态：thread/list 回报 plain 路径但文件已被改名 → 补读 .jsonl.zst 兄弟', async () => {
    const plainPath = join(home!, 'sessions', '2026', '10', '04', 'rollout-w.jsonl');
    const h = makeHarness(() => ({ data: [threadRow({ path: plainPath })] }));
    // 只写压缩兄弟（plain 不存在 —— 模拟 thread/list 与读取之间被启动期压缩任务改名）。
    writeRolloutZstd(`${plainPath}.zst`, '/root/review_x', '竞态补读派发书');
    activityStarted(h);
    await vi.waitFor(() => expect(lastTaskPrompt(h.events)).toBe('竞态补读派发书'));
    await h.adapter.dispose();
  });

  it('★ 坏帧（非法 zstd）→ 静默降级：不抛、不 emit error，任务书回缺失、模型回填不受影响', async () => {
    const badPath = join(home!, 'sessions', '2026', '10', '04', 'rollout-bad.jsonl.zst');
    mkdirSync(join(badPath, '..'), { recursive: true });
    writeFileSync(badPath, Buffer.from('not a zstd frame'));
    const h = makeHarness(() => ({ data: [threadRow({ path: badPath })] }));
    activityStarted(h);
    await new Promise((r) => setTimeout(r, 80));
    await h.adapter.dispose();
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(lastTaskPrompt(h.events)).toBeUndefined();
    // 模型回填来自 thread/list 响应本身，不依赖读盘成败。
    expect(lastSubagent(h.events)?.model).toBe('wb/g:deepseek-flash');
  });
});
