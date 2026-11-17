/**
 * OpencodeEventHub 路由契约 + 子代理转录**真实链路**端到端采集（**v2 信封**）。
 *
 * 2026-09-30 v1→v2 替换后重述：v2 的信封从 `{type, properties}` 改为
 * `{id, created, type, data, …}`，**会话键迁到 `data.sessionID`**。原用例用
 * `properties.sessionID` 发帧，在 v2 下 hub 取不到会话键 → 全部事件被当作
 * 全局事件，端到端链一条都跑不通（正是「信封换了、分发全静默」的真实现象）。
 *
 * 本文件用**真实 hub + 真实 SSE 帧**把「信封解析 → 按会话分发 → 子会话订阅 →
 * 子代理转录还原 → 子会话终态释放订阅」整条链钉死，并把订阅释放锁在 hub 台账层面。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { FakeOpencodeHost } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

import { OpencodeAdapter } from './OpencodeAdapter';
import {
  MAX_DEDUP_DURABLE_KEYS,
  MAX_DEDUP_EVENT_IDS,
  OpencodeEventHub,
  sessionIdOf,
  type OpencodeSseEvent,
} from './OpencodeEventHub';
import type { OpencodeServerHost } from './OpencodeServerHost';

type Json = Record<string, unknown>;
/** v2 帧：会话键在 `data.sessionID`；`id`/`durable` 是去重坐标。 */
type SseFrame = {
  id?: string;
  created?: number;
  type: string;
  data: Json;
  durable?: { aggregateID: string; seq: number; version: number };
};

const CWD = 'D:/proj/oc-hub-test';
const DIR = CWD.replace(/\\/g, '/');

const hostStub = (): OpencodeServerHost => {
  const host = new FakeOpencodeHost();
  void host.ensure();
  return host;
};

/** SSE 响应：首帧一次性灌入，随后保持连接（abort 时关流，避免 hub 重连抖动）。 */
function sseResponse(frames: SseFrame[], signal?: AbortSignal | null): Response {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (body) controller.enqueue(new TextEncoder().encode(body));
      const close = (): void => {
        try {
          controller.close();
        } catch {
          /* 已关 */
        }
      };
      if (signal?.aborted) close();
      else signal?.addEventListener('abort', close);
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** 首次 fetch 返回帧流，后续（重连）保持空挂——不发重复帧。 */
function stubFetch(frames: SseFrame[]): void {
  let calls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      return sseResponse(calls === 1 ? frames : [], init?.signal ?? null);
    }),
  );
}

/** 帧灌入后立刻关流：制造一次「断线」，让 hub 走真实重连循环。 */
function closingSseResponse(frames: SseFrame[]): Response {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (body) controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const waitFor = async (pred: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor 超时：期望事件未到达');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/**
 * 父会话的 subagent 派发序列（v2 事件族）。
 * 子会话 id 由 `session.tool.progress` 的 `metadata.sessionID` 给出（v1 要翻工具入参）。
 */
const parentSubagentFrames = (childId: string): SseFrame[] => [
  { type: 'session.tool.input.started', data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', id: 'call-1', name: 'subagent' } },
  {
    type: 'session.tool.called',
    data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', id: 'call-1', input: { description: '审计代码' }, executed: false },
  },
  {
    type: 'session.tool.progress',
    data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', id: 'call-1', metadata: { sessionID: childId, status: 'running' } },
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpencodeEventHub v2 信封与分发契约', () => {
  it('★ 会话键取 data.sessionID；父 listener 收不到子会话事件', async () => {
    stubFetch([
      { type: 'session.text.delta', data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', ordinal: 0, delta: 'p' } },
      { type: 'session.text.delta', data: { sessionID: 'child-1', assistantMessageID: 'cm-1', ordinal: 0, delta: 'c' } },
      { type: 'session.tool.success', data: { sessionID: 'child-1', assistantMessageID: 'cm-1', id: 'call-c' } },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const parentSeen: string[] = [];
    const childSeen: string[] = [];
    const unsubParent = hub.subscribe(DIR, 'parent-1', (e) => parentSeen.push(e.type));
    const unsubChild = hub.subscribe(DIR, 'child-1', (e) => childSeen.push(e.type));

    await waitFor(() => childSeen.length >= 2);

    expect(parentSeen).toEqual(['session.text.delta']);
    expect(childSeen).toEqual(['session.text.delta', 'session.tool.success']);
    unsubParent();
    unsubChild();
  });

  it('★ `form.created` 的会话键嵌在 `data.form` 里 → 仍按会话分发（不再当全局事件丢弃）', async () => {
    // 真机实证（2026-10-01）：v2 的 `form.created` 帧 `data` 顶层**只有 form**
    //（`Object.keys(data) === ['form']`、`data.sessionID === undefined`），
    // sessionID 在 `data.form.sessionID`。旧 `sessionIdOf` 只读顶层 → 判为「全局事件」
    // → 只投目录订阅者 → 适配器 `case 'form.created'`（弹模型提问卡 / 无人值守自动取消）
    // **永不执行**：模型提问永不弹窗，回合一直挂到 30 分钟看门狗才收尾。
    stubFetch([{ type: 'form.created', data: { form: { id: 'frm-1', sessionID: 'parent-1', title: '选一个' } } }]);
    const hub = new OpencodeEventHub(hostStub());
    const dirSeen: string[] = [];
    const sessionSeen: string[] = [];
    const unsubDir = hub.subscribeDirectory(DIR, (e) => dirSeen.push(e.type));
    const unsubSess = hub.subscribe(DIR, 'parent-1', (e) => sessionSeen.push(e.type));

    await waitFor(() => sessionSeen.length >= 1);

    expect(sessionSeen).toEqual(['form.created']);
    // 目录级订阅者照旧能收到 —— 这是**补一条**路由，不是改道。
    expect(dirSeen).toContain('form.created');
    unsubDir();
    unsubSess();
  });

  it('★ `sessionIdOf` 口径：顶层优先、回落 `data.form`、都没有才算全局事件', () => {
    const frame = (data: Json): OpencodeSseEvent => ({ id: 'e', created: 1, type: 'x', data }) as OpencodeSseEvent;
    expect(sessionIdOf(frame({ sessionID: 'ses_top' }))).toBe('ses_top');
    expect(sessionIdOf(frame({ form: { sessionID: 'ses_form' } }))).toBe('ses_form');
    expect(sessionIdOf(frame({ sessionID: 'ses_top', form: { sessionID: 'ses_form' } }))).toBe('ses_top');
    expect(sessionIdOf(frame({}))).toBeUndefined();
    expect(sessionIdOf(frame({ form: {} }))).toBeUndefined();
  });

  it('★ 全局事件（无 data.sessionID）不丢：交给目录级订阅者', async () => {
    stubFetch([
      { type: 'server.connected', data: {} },
      { type: 'command.updated', data: {} },
      { type: 'session.text.delta', data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', ordinal: 0, delta: 'x' } },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const dirSeen: string[] = [];
    const sessionSeen: string[] = [];
    const unsubDir = hub.subscribeDirectory(DIR, (e) => dirSeen.push(e.type));
    const unsubSess = hub.subscribe(DIR, 'parent-1', (e) => sessionSeen.push(e.type));

    await waitFor(() => sessionSeen.length >= 1);
    await waitFor(() => dirSeen.length >= 3);

    // 目录级订阅者收**全部**事件（含会话事件）；会话级只收自己的。
    expect(dirSeen).toEqual(['server.connected', 'command.updated', 'session.text.delta']);
    expect(sessionSeen).toEqual(['session.text.delta']);
    unsubDir();
    unsubSess();
  });

  it('sessionIdOf 只认 data.sessionID（v1 的 properties 位置不再被读取）', () => {
    expect(sessionIdOf({ type: 'x', data: { sessionID: 'ses_1' } })).toBe('ses_1');
    expect(sessionIdOf({ type: 'x', data: {} })).toBeUndefined();
    const legacy: OpencodeSseEvent & { properties: { sessionID: string } } = {
      type: 'x',
      properties: { sessionID: 'ses_old' },
      data: {},
    };
    expect(sessionIdOf(legacy)).toBeUndefined();
  });

  it('心跳注释帧（无 data 行）不解析、不审计', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`),
        );
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));
    const hub = new OpencodeEventHub(hostStub());
    const seen: string[] = [];
    const unsub = hub.subscribeDirectory(DIR, (e) => seen.push(e.type));
    await waitFor(() => seen.length >= 1);
    expect(seen).toEqual(['server.connected']);
    unsub();
  });
});

describe('OpencodeEventHub dispatch 入口去重（P0-3）', () => {
  const SID = 'ses_dedup';

  const deltaFrame = (
    id: string | undefined,
    sid: string,
    text: string,
    durable?: SseFrame['durable'],
  ): SseFrame => ({
    ...(id ? { id } : {}),
    type: 'session.text.delta',
    data: { sessionID: sid, assistantMessageID: 'm-1', ordinal: 0, delta: text },
    ...(durable ? { durable } : {}),
  });

  const durableFrame = (
    aggregateID: string,
    seq: number,
    version: number,
    text: string,
  ): SseFrame => ({
    // 每帧 id 都不同：判重必须来自 durable 坐标，而不是 id。
    id: `evt_${aggregateID}_${version}_${seq}_${text}`,
    type: 'session.text.delta',
    data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: text },
    durable: { aggregateID, seq, version },
  });

  it('★ 同一 id 重放：正文/工具成功/终态各只消费一次，dir 与 session 各收一次首投', async () => {
    const global: SseFrame = { id: 'evt_dup_global', type: 'server.connected', data: {} };
    const tool: SseFrame = {
      id: 'evt_dup_tool',
      type: 'session.tool.success',
      data: { sessionID: SID, assistantMessageID: 'm-1', id: 'call-1' },
    };
    const end: SseFrame = {
      id: 'evt_dup_end',
      type: 'session.execution.succeeded',
      data: { sessionID: SID },
    };
    stubFetch([
      global,
      global,
      deltaFrame('evt_dup_text', SID, '只一次'),
      deltaFrame('evt_dup_text', SID, '只一次'),
      tool,
      tool,
      end,
      end,
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const dirSeen: string[] = [];
    const sessionSeen: string[] = [];
    const unsubDir = hub.subscribeDirectory(DIR, (e) => dirSeen.push(e.type));
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionSeen.push(e.type));

    await waitFor(() => sessionSeen.length >= 3);
    await new Promise((r) => setTimeout(r, 60));

    expect(sessionSeen).toEqual([
      'session.text.delta',
      'session.tool.success',
      'session.execution.succeeded',
    ]);
    // 全局事件只投 dir，但同样只投一次。
    expect(dirSeen).toEqual([
      'server.connected',
      'session.text.delta',
      'session.tool.success',
      'session.execution.succeeded',
    ]);
    unsubDir();
    unsubSess();
  });

  it('不同 id 的同内容帧：两条都保留', async () => {
    stubFetch([deltaFrame('evt_same_1', SID, 'same'), deltaFrame('evt_same_2', SID, 'same')]);
    const hub = new OpencodeEventHub(hostStub());
    const dirDeltas: string[] = [];
    const sessionDeltas: string[] = [];
    const unsubDir = hub.subscribeDirectory(DIR, (e) => dirDeltas.push(String((e.data as Json).delta)));
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 2);
    await new Promise((r) => setTimeout(r, 40));

    expect(sessionDeltas).toEqual(['same', 'same']);
    expect(dirDeltas).toEqual(['same', 'same']);
    unsubDir();
    unsubSess();
  });

  it('无 id / id 为空串的重复帧：不参与去重，保持现状全部投递', async () => {
    const noId: SseFrame = {
      type: 'session.text.delta',
      data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: 'no-id' },
    };
    const emptyId: SseFrame = {
      id: '',
      type: 'session.text.delta',
      data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: 'empty-id' },
    };
    stubFetch([noId, noId, emptyId, emptyId]);
    const hub = new OpencodeEventHub(hostStub());
    const sessionDeltas: string[] = [];
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 4);
    await new Promise((r) => setTimeout(r, 40));

    expect(sessionDeltas).toEqual(['no-id', 'no-id', 'empty-id', 'empty-id']);
    unsubSess();
  });

  it('durable 精确元组：同坐标重放丢弃；未见过的 seq/version/aggregate 放行', async () => {
    stubFetch([
      durableFrame('agg-1', 1, 1, 'a'),
      durableFrame('agg-1', 1, 1, 'a-replay'),
      durableFrame('agg-1', 3, 1, 'c'),
      durableFrame('agg-1', 2, 1, 'b-unseen'), // 精确元组：没见过的 seq 不倒序丢弃
      durableFrame('agg-2', 1, 1, 'other-agg'),
      durableFrame('agg-1', 1, 2, 'v2'),
      durableFrame('agg-1', 1, 2, 'v2-replay'),
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const sessionDeltas: string[] = [];
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 5);
    await new Promise((r) => setTimeout(r, 40));

    expect(sessionDeltas).toEqual(['a', 'c', 'b-unseen', 'other-agg', 'v2']);
    unsubSess();
  });

  it('★ V2→V1→V2 重放：V2 原帧仍判重，旧 version 不反写新代际', async () => {
    stubFetch([
      durableFrame('agg-gen', 10, 2, 'v2-seq10'),
      durableFrame('agg-gen', 1, 1, 'v1-seq1'), // 旧代际重放：该元组未见过 → 放行
      durableFrame('agg-gen', 10, 2, 'v2-seq10-replay'), // 高水位实现会在这里放行
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const sessionDeltas: string[] = [];
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 2);
    await new Promise((r) => setTimeout(r, 40));

    expect(sessionDeltas).toEqual(['v2-seq10', 'v1-seq1']);
    unsubSess();
  });

  it('同 seq 不同 version：两个坐标各自放行，重放各自判重', async () => {
    stubFetch([
      durableFrame('agg-v', 7, 1, 'v1'),
      durableFrame('agg-v', 7, 2, 'v2'),
      durableFrame('agg-v', 7, 1, 'v1-replay'),
      durableFrame('agg-v', 7, 2, 'v2-replay'),
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const sessionDeltas: string[] = [];
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 2);
    await new Promise((r) => setTimeout(r, 40));

    expect(sessionDeltas).toEqual(['v1', 'v2']);
    unsubSess();
  });

  it('同 version 不同 aggregate：坐标互不干扰，重放各自判重', async () => {
    stubFetch([
      durableFrame('agg-a', 7, 1, 'a7'),
      durableFrame('agg-b', 7, 1, 'b7'),
      durableFrame('agg-a', 7, 1, 'a7-replay'),
      durableFrame('agg-b', 7, 1, 'b7-replay'),
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const sessionDeltas: string[] = [];
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 2);
    await new Promise((r) => setTimeout(r, 40));

    expect(sessionDeltas).toEqual(['a7', 'b7']);
    unsubSess();
  });

  it('durable 坐标非法或缺字段：回落 id 判重；无锚点帧原样放行', async () => {
    const bad = (id: string, text: string, durable: unknown): SseFrame => ({
      id,
      type: 'session.text.delta',
      data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: text },
      durable: durable as SseFrame['durable'],
    });
    const noAnchor = (text: string): SseFrame => ({
      type: 'session.text.delta',
      data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: text },
      durable: { aggregateID: '', seq: 1, version: 1 },
    });
    stubFetch([
      // aggregateID 空串 → 回落 id；同 id 重放丢弃
      bad('evt_bad_agg', 'bad-agg', { aggregateID: '', seq: 1, version: 1 }),
      bad('evt_bad_agg', 'bad-agg-replay', { aggregateID: '', seq: 1, version: 1 }),
      // seq/version 非有限数（JSON 把 NaN/Infinity 序列化成 null）→ 回落 id
      bad('evt_bad_seq', 'bad-seq', { aggregateID: 'agg', seq: Number.NaN, version: 1 }),
      bad('evt_bad_seq', 'bad-seq-replay', { aggregateID: 'agg', seq: Number.NaN, version: 1 }),
      bad('evt_bad_ver', 'bad-ver', { aggregateID: 'agg', seq: 1, version: Number.POSITIVE_INFINITY }),
      bad('evt_bad_ver', 'bad-ver-replay', { aggregateID: 'agg', seq: 1, version: Number.POSITIVE_INFINITY }),
      // 非整数 / 负数坐标 → 非法，回落 id
      bad('evt_frac', 'frac', { aggregateID: 'agg', seq: 1.5, version: 1 }),
      bad('evt_frac', 'frac-replay', { aggregateID: 'agg', seq: 1.5, version: 1 }),
      bad('evt_neg', 'neg', { aggregateID: 'agg', seq: 1, version: -1 }),
      bad('evt_neg', 'neg-replay', { aggregateID: 'agg', seq: 1, version: -1 }),
      // 缺 version → 回落 id
      bad('evt_missing_ver', 'missing-ver', { aggregateID: 'agg', seq: 1 }),
      bad('evt_missing_ver', 'missing-ver-replay', { aggregateID: 'agg', seq: 1 }),
      // 只有非法 durable、没有 id 锚点 → 不参与去重，两条都投递
      noAnchor('no-anchor'),
      noAnchor('no-anchor'),
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const sessionDeltas: string[] = [];
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 8);
    await new Promise((r) => setTimeout(r, 40));

    expect(sessionDeltas).toEqual([
      'bad-agg',
      'bad-seq',
      'bad-ver',
      'frac',
      'neg',
      'missing-ver',
      'no-anchor',
      'no-anchor',
    ]);
    unsubSess();
  });

  it('durable 与 id 并存：判重以 durable 为准，首投后 durable 与 id 都记账', async () => {
    const first: SseFrame = { ...durableFrame('agg-combo', 1, 1, 'first'), id: 'evt_combo_shared' };
    stubFetch([
      first,
      // 同 durable、不同 id → 持久坐标命中，丢弃
      { ...durableFrame('agg-combo', 1, 1, 'same-durable-other-id'), id: 'evt_combo_other' },
      // 同 id、不同 durable → durable 未命中即放行（不因 id 已记账而误杀）
      { ...durableFrame('agg-combo', 2, 1, 'same-id-other-durable'), id: 'evt_combo_shared' },
      // 首投后 id 也记了账：同 id 且无 durable 的重放仍被兜住
      {
        id: 'evt_combo_shared',
        type: 'session.text.delta',
        data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: 'same-id-no-durable' },
      },
    ]);
    const hub = new OpencodeEventHub(hostStub());
    const sessionDeltas: string[] = [];
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 2);
    await new Promise((r) => setTimeout(r, 40));

    expect(sessionDeltas).toEqual(['first', 'same-id-other-durable']);
    unsubSess();
  });

  it('事件 id LRU 有界：最老 id 被淘汰后重放放行，最近 id 重放仍丢弃', async () => {
    const total = MAX_DEDUP_EVENT_IDS + 1;
    const frames: SseFrame[] = [];
    for (let i = 0; i < total; i += 1) frames.push(deltaFrame(`evt_lru_${i}`, SID, String(i)));
    frames.push(deltaFrame('evt_lru_0', SID, 'replay-oldest'));
    frames.push(deltaFrame(`evt_lru_${total - 1}`, SID, 'replay-newest'));
    stubFetch(frames);
    const hub = new OpencodeEventHub(hostStub());
    const deltas: string[] = [];
    const unsub = hub.subscribe(DIR, SID, (e) => deltas.push(String((e.data as Json).delta)));

    await waitFor(() => deltas.length >= total + 1);
    await new Promise((r) => setTimeout(r, 80));

    expect(deltas).toHaveLength(total + 1);
    expect(deltas.at(-1)).toBe('replay-oldest');
    unsub();
  });

  it('id LRU 命中刷新：重放热点 id 不会被后续新 id 过早淘汰', async () => {
    const capacity = MAX_DEDUP_EVENT_IDS;
    const frames: SseFrame[] = [];
    for (let i = 0; i < capacity; i += 1) frames.push(deltaFrame(`evt_hit_${i}`, SID, `base-${i}`));
    frames.push(deltaFrame('evt_hit_0', SID, 'hit-0-first')); // 命中 → 刷新到队尾
    frames.push(deltaFrame('evt_hit_new', SID, 'new-id')); // 挤掉当前最老的 evt_hit_1
    frames.push(deltaFrame('evt_hit_0', SID, 'hit-0-again')); // 仍命中 → 丢弃
    frames.push(deltaFrame('evt_hit_1', SID, 'evicted-1')); // 已被淘汰 → 放行
    stubFetch(frames);
    const hub = new OpencodeEventHub(hostStub());
    const deltas: string[] = [];
    const unsub = hub.subscribe(DIR, SID, (e) => deltas.push(String((e.data as Json).delta)));

    await waitFor(() => deltas.length >= capacity + 2);
    await new Promise((r) => setTimeout(r, 80));

    expect(deltas).toHaveLength(capacity + 2);
    expect(deltas).not.toContain('hit-0-first');
    expect(deltas).not.toContain('hit-0-again');
    expect(deltas.at(-1)).toBe('evicted-1');
    unsub();
  });

  it('durable 元组 LRU 有界：超过上限后最老坐标被淘汰，最近坐标仍判重', async () => {
    const total = MAX_DEDUP_DURABLE_KEYS + 1;
    const frames: SseFrame[] = [];
    for (let i = 0; i < total; i += 1) {
      frames.push({
        id: `evt_agg_${i}`,
        type: 'session.text.delta',
        data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: String(i) },
        durable: { aggregateID: `agg-${i}`, seq: 1, version: 1 },
      });
    }
    frames.push({
      id: 'evt_agg_replay_oldest',
      type: 'session.text.delta',
      data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: 'replay-oldest' },
      durable: { aggregateID: 'agg-0', seq: 1, version: 1 },
    });
    frames.push({
      id: 'evt_agg_replay_newest',
      type: 'session.text.delta',
      data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: 'replay-newest' },
      durable: { aggregateID: `agg-${total - 1}`, seq: 1, version: 1 },
    });
    stubFetch(frames);
    const hub = new OpencodeEventHub(hostStub());
    const deltas: string[] = [];
    const unsub = hub.subscribe(DIR, SID, (e) => deltas.push(String((e.data as Json).delta)));

    await waitFor(() => deltas.length >= total + 1);
    await new Promise((r) => setTimeout(r, 80));

    expect(deltas).toHaveLength(total + 1);
    expect(deltas.at(-1)).toBe('replay-oldest');
    unsub();
  });

  it('★ 断线重连：跨连接按 id 去重，重连后的新 id 事件不被误丢', async () => {
    const first: SseFrame = {
      id: 'evt_reconnect_1',
      type: 'session.text.delta',
      data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 0, delta: 'one' },
    };
    const second: SseFrame = {
      id: 'evt_reconnect_2',
      type: 'session.text.delta',
      data: { sessionID: SID, assistantMessageID: 'm-1', ordinal: 1, delta: 'two' },
    };
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls += 1;
        if (calls === 1) return closingSseResponse([first]);
        if (calls === 2) return closingSseResponse([first, second]);
        return sseResponse([], init?.signal ?? null);
      }),
    );
    const hub = new OpencodeEventHub(hostStub());
    const dirDeltas: string[] = [];
    const sessionDeltas: string[] = [];
    const unsubDir = hub.subscribeDirectory(DIR, (e) => dirDeltas.push(String((e.data as Json).delta)));
    const unsubSess = hub.subscribe(DIR, SID, (e) => sessionDeltas.push(String((e.data as Json).delta)));

    await waitFor(() => sessionDeltas.length >= 2 && calls >= 3);
    await new Promise((r) => setTimeout(r, 60));

    expect(sessionDeltas).toEqual(['one', 'two']);
    expect(dirDeltas).toEqual(['one', 'two']);
    unsubDir();
    unsubSess();
  });
});

describe('OpenCode 子代理转录：真实 hub 端到端采集（v2 回归）', () => {
  function setupAdapterHarness(host: OpencodeServerHost) {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const enc = new TextEncoder();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string, init?: RequestInit) => {
        const path = new URL(String(rawUrl), host.url).pathname;
        if (path.includes('/event')) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              controller = c;
              init?.signal?.addEventListener('abort', () => {
                try {
                  c.close();
                } catch {
                  /* already closed */
                }
              });
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (path === '/api/session' && (init?.method ?? 'GET') === 'POST') {
          return new Response(JSON.stringify({ data: { id: 'parent-1' } }), { status: 200 });
        }
        if (path.endsWith('/prompt')) {
          return new Response(JSON.stringify({ data: { id: 'msg-1' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }),
    );
    return {
      push: async (frames: SseFrame[]) => {
        await waitFor(() => !!controller);
        const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');
        controller!.enqueue(enc.encode(body));
      },
    };
  }

  function transcriptOf(events: EngineEvent[]): Array<{ kind: string; text?: string }> | undefined {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e?.type === 'tool.upsert' && e.toolCallId === 'call-1' && e.content?.progress?.transcript?.length) {
        return e.content.progress.transcript;
      }
    }
    return undefined;
  }

  it('★ subagent progress → 订阅子会话 → 子会话增量还原成父卡转录条目', async () => {
    const events: EngineEvent[] = [];
    const host = hostStub();
    const { push } = setupAdapterHarness(host);
    const hub = new OpencodeEventHub(host);
    const adapter = new OpencodeAdapter({ cwd: CWD, modelId: '' }, host, hub, (e) => events.push(e));
    await adapter.start();
    const turn = adapter.prompt('hi');
    await waitFor(() => events.some((e) => e.type === 'turn.started'));

    await push([
      ...parentSubagentFrames('child-1'),
      // 子会话自己的增量事件（v2 是真 delta）
      { type: 'session.text.delta', data: { sessionID: 'child-1', assistantMessageID: 'cm-1', ordinal: 0, delta: '审计完成：无阻塞问题' } },
    ]);
    await waitFor(() => !!transcriptOf(events));

    const transcript = transcriptOf(events)!;
    expect(transcript[0]!.kind).toBe('text');
    expect(transcript[0]!.text).toBe('审计完成：无阻塞问题');
    // 父卡先开（同一 callID），转录挂同一锚点。
    expect(events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'call-1' && e.title === '审计代码')).toBe(true);
    await push([{ type: 'session.execution.succeeded', data: { sessionID: 'parent-1' } }]);
    await turn;
    await adapter.dispose();
  });

  it('★ 子会话 execution.succeeded 在 hub 台账层面真实释放订阅（长会话不再累积监听）', async () => {
    const events: EngineEvent[] = [];
    const host = hostStub();
    const { push } = setupAdapterHarness(host);
    const hub = new OpencodeEventHub(host);
    const unsubSpy = vi.fn();
    const origSubscribe = hub.subscribe.bind(hub);
    vi.spyOn(hub, 'subscribe').mockImplementation((dir, sid, fn) => {
      const unsub = origSubscribe(dir, sid, fn);
      if (sid === 'child-2') {
        return () => {
          unsubSpy();
          unsub();
        };
      }
      return unsub;
    });
    const adapter = new OpencodeAdapter({ cwd: CWD, modelId: '' }, host, hub, (e) => events.push(e));
    await adapter.start();
    const turn = adapter.prompt('hi');
    await waitFor(() => events.some((e) => e.type === 'turn.started'));

    await push([
      ...parentSubagentFrames('child-2'),
      { type: 'session.text.delta', data: { sessionID: 'child-2', assistantMessageID: 'cm-2', ordinal: 0, delta: '先到的正文' } },
      // v2 的子会话终态（v1 用的是 session.idle —— 在 v2 是死事件）
      { type: 'session.execution.succeeded', data: { sessionID: 'child-2' } },
      // 终态后遗留的 child-2 帧不得再被吸收，同时 parent-1 订阅仍存活。
      { type: 'session.text.delta', data: { sessionID: 'child-2', assistantMessageID: 'cm-2', ordinal: 1, delta: '退订后不应进入转录' } },
      { type: 'session.text.delta', data: { sessionID: 'parent-1', assistantMessageID: 'pm-1', ordinal: 0, delta: '父流存活' } },
    ]);

    await waitFor(() => events.some((e) => e.type === 'text.delta' && e.text === '父流存活'));

    // 尾段正文在释放前已冲刷（releaseChild 先 flush 再退订），之后退订生效不再收后续帧。
    expect(transcriptOf(events)!.at(-1)!.text).toBe('先到的正文');
    expect(unsubSpy).toHaveBeenCalledTimes(1);
    await push([{ type: 'session.execution.succeeded', data: { sessionID: 'parent-1' } }]);
    await turn;
    await adapter.dispose();
  });
});
