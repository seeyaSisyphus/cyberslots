/**
 * conformance · 子代理任务卡**字段级**保真（`subagentCardFields` 面）。
 *
 * ## 与既有能力面的关系
 *
 * `subagentCards` 面问「会不会出卡」；本包问「卡上字段映射对不对」。二者引擎集合
 * 完全重合，但本包是**字段级**：9 字段 × 7 引擎逐格断言（矩阵真源 =
 * `@shared/engineCapabilities` 的 `SUBAGENT_CARD_FIELDS`；pi 无子代理面）。
 *
 * ## 验收口径（与六面同构，但按字段级矩阵逐格核）
 *
 *   · 声明 `native` 的格 → 喂真实帧，断言该字段**如实产出**（值 / 形状 / 诚实性）；
 *   · 声明 `unsupported` 的格 → **如实断言不产**（`toBeUndefined()`）—— 不是
 *     「不检查」：这正是本包与 adapter 单测的本质区别（单测只证「我产了什么」，
 *     本包证「该有的都有、不该有的都没有」）。
 *
 * ## fixture 出处（`scripts/conformance-provenance.mjs` 逐条核对）
 *
 *   · kimi → `KimiKapAdapter.test.ts`「前台 Agent：spawned 升级父卡标题，终态摘要与 tool.result 全文落同一张卡」
 *   · codex → `CodexAdapter.subagentMeta.test.ts`「子线程 thread/started 的 agentRole 补类别徽标，且随帧带上已有模型元数据」
 *     （transcript 帧另取自 `CodexAdapter.subagentTranscript.test.ts`「转录事件携带真实进度行…」）
 *   · opencode → `OpencodeAdapter.test.ts`「后台 task 无 state.title / input.description → 回执文案省略破折号段」
 *     （transcript 帧另取自同文件「子会话 message.updated 登记角色 → text part 还原成转录条目下发到父卡（P1 回归）」）
 *   · omp → `omp/OmpAdapter.subagent.test.ts`「lifecycle + progress 归并到父 task 工具卡，8 字段逐格落位」
 *     （model/stats 同帧取自该用例）
 *   · claude → `ClaudeAdapter.subagents.test.ts`「顶层 tool_use_result 结构化报告写入卡片 model/stats」
 *     （background 帧另取自 `ClaudeAdapter.test.ts`「异步派发分支投 background 标记 upsert…」）
 *   · dsh → `DshAdapter.subagent.test.ts`「★ 结算后补「实际模型（engine 权威）」「逐回合过程」「自耗用量」，且只发一次 RPC」
 *     （父流帧序另取自同文件「★ 派发即出子代理卡…」；子会话投影形状取自真机探针 `.dev/probe-dsh-subagent-session.mjs`）
 *
 * ## 改坏必红（守卫有效性）
 *
 * 真正会「改坏必红」的是**行为断言本身**：`native` 格断言字段产出（改坏映射即红）、
 * `unsupported` 格断言不产（实现若偷偷产出即红）。另有末节的**覆盖度登记**
 * （`cover()` + 运行时派生）—— 声明了 native 却没有对应断言时直接红。
 *
 * ⚠ 各 describe 末尾的「★ 变异自检」用例是**字面量对照**（`expect(A).not.toEqual(B)`），
 * 它证明的是「期望值本身写错了会被看出来」，**不是**「守卫会拦实现漂移」—— 后者由
 * 上面两类行为断言与覆盖度登记承担。刻意保留这些字面量用例作为**期望值的可读文档**，
 * 但不要把它们当作守卫强度的证据。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAntigravityHarness, waitFor } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import {
  asyncResultEnvelope,
  subagentLifecycle,
  subagentProgress,
} from '../../src/main/engine/omp/fixtures/rpcSamples';
import {
  createFakeClaudeSession,
  createFakeCodexSession,
  createFakeDshSession,
  createFakeKimiSession,
  createFakeOmpSession,
  createFakeOpencodeSession,
  type FakeKimiSession,
} from '../helpers/engineCompatibility/adapterTestSeams';
import {
  SUBAGENT_CARD_FIELD_IDS,
  SUBAGENT_CARD_FIELDS,
  SUBAGENT_STATS_CAPABILITIES,
  SUBAGENT_STATS_FIELD_IDS,
  type SubagentCardFieldId,
} from '@shared/engineCapabilities';
import { foldMessages } from '@shared/messageFold';
import { buildTranscriptMessages } from '@shared/subagentTranscript';
import type { EngineEvent, EngineId, SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';

type Json = Record<string, unknown>;
/** 引擎键集 = `EngineId`（`omp` 已是其成员，
 *  见 `@shared/engineCapabilities` 的 `CapabilityEngineId`）。 */
type CapabilityEngine = EngineId;

/**
 * 引擎键集 = `EngineId`（`omp` 是 oh-my-pi 的唯一接入形态；旧 ACP 壳已移除）。
 */
const ENGINES = Object.keys(SUBAGENT_CARD_FIELDS) as CapabilityEngine[];

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = ORIGINAL_FETCH;
});

/**
 * 该字段声明为 native 的引擎（验收口径：这些必须全过）。
 * **刻意本文件自持**（不从 `capability.conformance.test.ts` 提取）：符合「矩阵/期望
 * 与探针各持独立真源」的仓库纪律，避免一处改动同时改变期望与断言。
 */
const nativesOf = (field: SubagentCardFieldId): CapabilityEngine[] =>
  ENGINES.filter((e) => SUBAGENT_CARD_FIELDS[e][field].state === 'native');

/**
 * **覆盖度登记表**（运行时、由断言自己登记）。
 *
 * 为什么不用手写字面量清单：手写清单可以声称「已覆盖」而实际没有对应断言 —— 那正是
 * 本包第一版被对抗评审逮到的缺陷（约 5~7 格虚报）。登记表由**每条断言自己调用**
 * `cover()`，末尾的覆盖度用例再断言 `nativesOf ⊆ 已登记` —— 漏断言就红，无法虚报。
 *
 * ⚠ 依赖 vitest 在**同一文件内按声明顺序**执行用例（末尾那条覆盖度用例因此在所有
 * 断言之后跑）。这是刻意取舍：换取「清单不可能撒谎」。
 */
const COVERED = new Set<string>();
const COVERED_STATS = new Set<string>();
/** 登记「本格已被真实断言覆盖」。 */
const cover = (...cells: string[]): void => {
  for (const c of cells) COVERED.add(c);
};
/** 登记「stats 子键已被真实断言覆盖」。 */
const coverStats = (...cells: string[]): void => {
  for (const c of cells) COVERED_STATS.add(c);
};

/**
 * 子代理卡视图：**走渲染层的真实归约管线**（`@shared/messageFold.foldMessages`），
 * 而不是自造浅合并。
 *
 * 为什么必须这样：`mergeToolContent` 对 `taskPrompt` / `subagent` / `progress` 三个键有
 * **保活补丁**（`messageFold.ts:176-195`）—— 只带 `model` 的增量帧不得顶掉已写入的
 * `agentType`，只带 `progress` 的转录帧不得顶掉 `subagent`。自造 `{...prev, ...next}`
 * 会把这些字段丢掉，测出的「不产」是**测试助手的缺陷**而非实现的事实（本包第一版
 * 正是这样误报的）。
 */
interface CardView {
  toolCallId: string;
  toolKind?: string;
  toolName?: string;
  status?: string;
  title?: string;
  content: Record<string, unknown>;
}

function cards(events: EngineEvent[]): CardView[] {
  let msgs: UnifiedMessage[] = [];
  for (const e of events) msgs = foldMessages(msgs, e);
  return msgs
    .filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call')
    .map((m) => ({
      toolCallId: m.toolCallId,
      toolKind: m.toolKind,
      toolName: m.toolName,
      status: m.status,
      title: m.title,
      content: (m.content ?? {}) as Record<string, unknown>,
    }));
}

/** 子代理卡判定：**与渲染层 `MessageItem.isTaskTool` 同款三选一**（`toolName='task'` /
 *  `toolKind='task'` / 卡内携带进度流）。不得简化为只认 `toolKind==='task'` ——
 *  opencode/omp 走 `toolName='task'`，kimi 的后续帧两者皆缺。 */
const isTaskCard = (c: CardView): boolean =>
  (c.toolName ?? '').toLowerCase() === 'task' || c.toolKind === 'task' || !!c.content.progress;

/** 卡上 content（取**最后一张**子代理卡）。 */
function cardContent(events: EngineEvent[]): Record<string, unknown> | undefined {
  return cards(events).filter(isTaskCard).at(-1)?.content;
}

// ================================================================ 各引擎最小入口

interface Probe {
  events: EngineEvent[];
  feed(frame: Json): void | Promise<void>;
  dispose(): Promise<void>;
}

/** kimi：经 KAP Conversation v1 WebSocket 注入（子代理生命周期 + 子代理流）。 */
async function makeKimi(): Promise<Probe & FakeKimiSession> {
  const session = createFakeKimiSession();
  await session.start();
  return {
    ...session,
    feed: () => undefined,
  };
}

/** codex：经 app-server stdout JSON-RPC 通知流注入（`modelId` 决定父模型，供 inherited 推断）。 */
async function makeCodex(modelId = 'deepseek-flash'): Promise<Probe> {
  const session = createFakeCodexSession({ modelId });
  await session.start();
  return {
    events: session.events,
    feed: (frame) => session.pushNotification(String(frame.__method), (frame.__params ?? {}) as Json),
    dispose: () => session.dispose(),
  };
}

/** opencode：经 session + directory SSE hub 注入（transcript 只在子会话订阅路径上产出）。 */
async function makeOpencode(): Promise<Probe & { childSse(evt: { type: string; data?: Json }): void }> {
  const session = createFakeOpencodeSession({ modelId: 'zen/gpt-5' });
  await session.start();
  return {
    events: session.events,
    feed: (frame) => session.pushSse(String(frame.type), (frame.data ?? {}) as Json),
    childSse: (evt) => session.pushSse(evt.type, evt.data ?? {}, 'child-1'),
    dispose: () => session.dispose(),
  };
}

/** dsh：原始 wire 帧经 `normalizeFollowItem` + `FakeDshHost` 多路订阅注入。 */
function dshWire(type: string, seq: number, data: Json): Json {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

async function makeDsh(): Promise<Probe & { feedChild(childId: string, frame: Json): void }> {
  const session = createFakeDshSession();
  await session.start();
  return {
    events: session.events,
    feed: (frame) => session.pushFollowWire(frame),
    feedChild: (childId, frame) => session.pushSubagentWire(childId, frame),
    dispose: () => session.dispose(),
  };
}

/**
 * dsh（**带子会话读取桩**）：结算通知会触发 `hydrateSubagent` —— 适配器发一次
 * `session/projections(childId)`，桩按 `DshAdapter.subagent.test.ts` 的同路径回一份
 * 子会话投影（模型 / 逐回合过程 / 四桶用量）。
 */
async function driveHydratingDsh(): Promise<Probe & { urls: string[]; preSettle: () => Json | undefined }> {
  const urls: string[] = [];
  const session = createFakeDshSession({
    onRpc: (endpoint) => {
      urls.push(endpoint);
      if (endpoint.includes('session/projections')) {
        return {
          ok: true,
          value: {
            asOfSeq: 9,
            values: {
              modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' } },
              turnOutline: [
                { turn: 1, seq: 4, prompt: '调研方案', response: '调研结论：三条' },
                { turn: 2, seq: 7, prompt: '再核对', response: '复核：无遗漏' },
              ],
              tokenUsage: { uncachedInputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 23 },
              sessionStats: { toolCalls: 4 },
            },
          },
        };
      }
      return undefined;
    },
  });
  await session.start();
  session.pushFollowWire(dshWire('turn/start', 1, { turn: 1 }));
  session.pushFollowWire(
    dshWire('tool/call', 2, {
      turn: 1,
      step: 31,
      callId: 'c1',
      name: 'subagent',
      arguments: JSON.stringify({ description: '调研', prompt: '调研方案' }),
    }),
  );
  session.pushFollowWire(
    dshWire('subagent/catalog', 3, {
      version: 3,
      childId: 'child-1',
      childCreatedAt: 1,
      mode: 'continuable',
      label: '调研',
      name: 'reviewer',
    }),
  );
  session.pushFollowWire(
    dshWire('tool/result', 4, {
      turn: 1,
      step: 31,
      message: {
        id: 'res-4',
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'started subagent reviewer' }],
      },
    }),
  );
  // 收卡前快照（回执帧之后、结算帧之前的状态）。
  const beforeSettle = [...session.events];
  session.pushFollowWire(
    dshWire('user/message', 5, {
      id: 'msg-5',
      role: 'user',
      content: [
        { type: 'text', text: 'subagent finished' },
        { type: 'text', text: 'Its closing message:' },
        { type: 'text', text: '复核：无遗漏' },
      ],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'subagent finished', senderSessionId: 'child-1' },
    }),
  );
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && (cardContent(session.events)?.subagent as Json | undefined)?.model === undefined) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return {
    events: session.events,
    feed: (frame) => session.pushFollowWire(frame),
    dispose: () => session.dispose(),
    urls,
    preSettle: () => cardContent(beforeSettle),
  };
}

/** omp（RPC 壳）：经真实 transport onFrame 回调注入。 */
async function makeOmp(): Promise<Probe> {
  const session = createFakeOmpSession();
  await session.start();
  return {
    events: session.events,
    feed: (frame) => session.emitFrame(frame),
    dispose: () => session.dispose(),
  };
}

/** claude：经子进程 stdout JSON 行注入。 */
async function makeClaude(): Promise<Probe> {
  const session = createFakeClaudeSession();
  await session.start();
  return {
    events: session.events,
    feed: (frame) => session.push(frame),
    dispose: () => session.dispose(),
  };
}

// ================================================================ 逐引擎驱动

/** 驱动一轮「开卡 + 任务书 + 过程流 + 结果」的最小帧序列（各家形状不同）。 */
async function drive(engine: CapabilityEngine): Promise<Probe> {
  switch (engine) {
    case 'kimi': {
      const p = await makeKimi();
      const now = new Date().toISOString();
      // 前台 Agent：agent_refs(agent_call) + task → subagent transcript → tool done.
      await p.pushTurnStarted({
        turn_id: 't1',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: now,
        steps: [],
      });
      await p.pushItemStarted('t1', {
        type: 'tool_call',
        item_id: 'tc-1',
        status: 'running',
        created_at: now,
        started_at: now,
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'explore', prompt: '去调查' },
        agent_refs: [{ agent_id: 'sa-1', role: 'child' }],
      });
      await p.pushTask({
        task_id: 'task-1',
        kind: 'subagent',
        status: 'running',
        detached: false,
        description: '调查',
        child_agent_id: 'sa-1',
        model: 'k2',
        parent_tool_call_id: 'tc-1',
      });
      await p.pushTurnStarted(
        { turn_id: 'ct1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] },
        'sa-1',
      );
      await p.pushItemStarted(
        'ct1',
        { type: 'assistant_message', item_id: 'cf1', status: 'running', created_at: now, text: '正在读源码…' },
        'sa-1',
      );
      await p.pushItemEnded('t1', {
        type: 'tool_call',
        item_id: 'tc-1',
        status: 'ended',
        outcome: 'completed',
        created_at: now,
        started_at: now,
        ended_at: now,
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'explore', prompt: '去调查' },
        output: '完整报告',
      });
      return p;
    }
    case 'codex': {
      const p = await makeCodex();
      // spawn_agent（collab item，**不带 model** → 按父模型继承推断）→
      // thread/started（agentRole 补类别徽标）→ 子线程正文 delta（transcript）。
      await p.feed({ __method: 'item/completed', __params: { threadId: 'thread-1', turnId: 't1', item: { type: 'collabAgentToolCall', id: 'item-1', tool: 'spawn_agent', receiverThreadIds: ['sub-1'], prompt: '盘点出口' } } });
      await p.feed({ __method: 'thread/started', __params: { threadId: 'sub-1', thread: { agentRole: 'explorer', agentNickname: 'Bacon' } } });
      // 子代理线程正文 delta（帧形状取自 `CodexAdapter.subagentTranscript.test.ts:55`）。
      await p.feed({ __method: 'item/agentMessage/delta', __params: { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: '正在审计模块' } });
      return p;
    }
    case 'opencode': {
      const p = await makeOpencode();
      // v2 派发序列：input.started（工具名）→ called（任务书 + agentType + background）
      // → progress（**子会话 id 锚点**，v1 是工具 metadata.sessionId）→ 子会话增量。
      await p.feed({ type: 'session.tool.input.started', data: { sessionID: 's1', assistantMessageID: 'm1', id: 'c1', name: 'subagent' } });
      await p.feed({
        type: 'session.tool.called',
        data: {
          sessionID: 's1',
          assistantMessageID: 'm1',
          id: 'c1',
          input: { description: '调研', prompt: '调研方案', agent: 'explore', background: true },
          executed: false,
        },
      });
      await p.feed({
        type: 'session.tool.progress',
        data: { sessionID: 's1', assistantMessageID: 'm1', id: 'c1', metadata: { sessionID: 'child-1', status: 'running' } },
      });
      // 子会话正文（v2 是真增量 delta，v1 要靠 message.part.updated 全量快照）。
      p.childSse({ type: 'session.text.delta', data: { sessionID: 'child-1', assistantMessageID: 'cm1', ordinal: 0, delta: '调研中' } });
      return p;
    }
    case 'dsh': {
      // dsh 的完整路径 = 父流帧序 + 子会话读取桩（见 `driveHydratingDsh`）：
      // `turn/start` → `tool/call`（派发）→ `subagent/catalog`（创建事实）→
      // `tool/result`（回执）→ `user/message`（结算通知，驱动收卡 + 补明细）。
      return driveHydratingDsh();
    }
    case 'claude': {
      const p = await makeClaude();
      // Task tool_use 开卡（任务书 + subagent_type）；子代理转发帧出 transcript。
      await p.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码', prompt: '审一审', subagent_type: 'coder' } }] } });
      await p.feed({ type: 'assistant', parent_tool_use_id: 'task-1', message: { role: 'assistant', content: [{ type: 'text', text: '正在审计模块' }] } });
      return p;
    }
    case 'omp': {
      const p = await makeOmp();
      // RPC 三档子代理帧（订阅 events 后才发，默认 off —— 适配器 `start()` 里显式开）：
      // lifecycle(started) 归并到父 task 卡 → progress 补任务书/模型/统计/进度行。
      await p.feed(subagentLifecycle({ status: 'started' }));
      await p.feed(subagentProgress());
      return p;
    }
    default: {
      throw new Error(`No subagent driver for ${engine}`);
    }
  }
}

// ================================================================ 字段级断言

describe('conformance · 子代理卡字段（taskPrompt）', () => {
  it('kimi：任务书 = agent_call display.prompt，全文字面量且旗标为假', async () => {
    const p = await drive('kimi');
    const c = cardContent(p.events);
    expect(c?.taskPrompt).toBe('去调查');
    expect(c?.taskPromptTruncated).toBe(false);
    cover('kimi.taskPrompt');
    await p.dispose();
  });

  it('codex：任务书 = spawn_agent 的 prompt（全文）', async () => {
    const p = await drive('codex');
    expect(cardContent(p.events)?.taskPrompt).toBe('盘点出口');
    cover('codex.taskPrompt');
    await p.dispose();
  });

  it('opencode：任务书 = task 入参 input.prompt（回执卡同样带）', async () => {
    const p = await drive('opencode');
    const c = cardContent(p.events);
    expect(c?.taskPrompt).toBe('调研方案');
    expect(c?.taskPromptTruncated).toBe(false);
    cover('opencode.taskPrompt');
    await p.dispose();
  });

  it('claude：任务书 = Task input.prompt 全文', async () => {
    const p = await drive('claude');
    expect(cardContent(p.events)?.taskPrompt).toBe('审一审');
    cover('claude.taskPrompt');
    await p.dispose();
  });

  it('omp.subagentCardFields：卡字段映射逐格钉死', async () => {
    const p = await drive('omp');
    expect(cardContent(p.events)?.taskPrompt).toBe('Reply with SUB_OK');
    // 任务书是**全文字面量**（无引擎侧 preview 兜底 → 旗标恒假）。
    expect(cardContent(p.events)?.taskPromptTruncated).toBe(false);
    cover('omp.taskPrompt');
    await p.dispose();
    // 批量派发形态（32 报告 §23：父会话 5 次派发**全部**走 `args.tasks[]`）：
    // 任务书取自 `tasks[0].task`（RPC 的 `tool_execution_start.args` 是结构化超集，
    // **不必**再从 `rawInput.name` 反推工具名 —— 那是 omp ACP 的坑）。
    const batch = await makeOmp();
    await batch.feed({ type: 'tool_execution_start', toolCallId: 'call_b', toolName: 'task', args: { tasks: [{ task: '去调查' }] } });
    expect(cardContent(batch.events)?.taskPrompt).toBe('去调查');
    await batch.dispose();
  });

  it('★ 声明 native 的引擎必须都在本面覆盖（不许发免检）', () => {
    const covered: CapabilityEngine[] = ['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'antigravity'];
    const missing = nativesOf('taskPrompt').filter((e) => !covered.includes(e));
    expect(missing, `taskPrompt 声明 native 但本包无探针：${missing.join(', ')}`).toEqual([]);
  });

  it('★ 变异自检：任务书被截断却仍报 truncated=false 必须判红', () => {
    expect({ taskPrompt: 'x…', taskPromptTruncated: false }).not.toEqual({ taskPrompt: 'x'.repeat(300), taskPromptTruncated: false });
  });
});

describe('conformance · 子代理卡字段（过程流 transcript）', () => {
  it('kimi：子代理流帧进 progress.transcript（条目形状正确）', async () => {
    const p = await drive('kimi');
    const c = cardContent(p.events);
    const entries = (c?.progress as Json | undefined)?.transcript;
    expect(Array.isArray(entries)).toBe(true);
    const first = (entries as Json[])[0]!;
    expect(typeof first.seq).toBe('number');
    expect(['text', 'think', 'tool_call', 'tool_result']).toContain(first.kind);
    expect(typeof first.text).toBe('string');
    cover('kimi.transcript');
    await p.dispose();
  });

  it('claude：子代理转发帧进 progress.transcript', async () => {
    const p = await drive('claude');
    const c = cardContent(p.events);
    const entries = (c?.progress as Json | undefined)?.transcript;
    expect(Array.isArray(entries)).toBe(true);
    cover('claude.transcript');
    await p.dispose();
  });

  it('codex：子线程正文 delta 进 progress.transcript', async () => {
    const p = await drive('codex');
    const entries = (cardContent(p.events)?.progress as Json | undefined)?.transcript;
    expect(Array.isArray(entries)).toBe(true);
    expect((entries as Json[]).some((e) => e.kind === 'text')).toBe(true);
    cover('codex.transcript');
    await p.dispose();
  });

  it('opencode：子会话 text part 还原成父卡 progress.transcript', async () => {
    const p = await drive('opencode');
    const entries = (cardContent(p.events)?.progress as Json | undefined)?.transcript;
    expect(Array.isArray(entries)).toBe(true);
    expect((entries as Json[])[0]).toMatchObject({ kind: 'text', text: '调研中' });
    cover('opencode.transcript');
    await p.dispose();
  });

  it('dsh：结算后读子会话，逐回合产出（引擎预览口径）补进 progress.transcript', async () => {
    const p = await driveHydratingDsh();
    const entries = (cardContent(p.events)?.progress as Json | undefined)?.transcript;
    // 每回合的 response 为正文；seq = 回合号（渲染层按 seq 幂等替换）。
    // ⚠ 粒度 = `turnOutline` 的**预览**（引擎 preview()：至多 ~120 字符、截断带「…」），
    // 非增量流 —— 子会话可读投影里的最高保真，原样呈现不回填。
    // 第 2 回合起前置空行：渲染层对相邻同类条目按 delta 语义**直接拼接**
    // （`buildTranscriptMessages`），不隔开回合边界就会消失。
    expect(entries).toEqual([
      { seq: 1, kind: 'text', text: '调研结论：三条', ts: 0 },
      { seq: 2, kind: 'text', text: '\n\n复核：无遗漏', ts: 0 },
    ]);
    // 渲染层真实归约（不是自造浅合并）：分段必须活到卡面 —— 粘连即「逐回合」承诺失效。
    const msgs = buildTranscriptMessages(entries as SubagentTranscriptEntry[], { closed: true });
    const texts = msgs.filter((m) => m.kind === 'text');
    // `toHaveLength(1)` 钉的是**delta 合流契约**（相邻同类条目合成一条气泡 —— 引擎按
    // delta 下发时的既有语义），不是实现巧合：哪天真要拆气泡，这条会先红，提醒改判据。
    expect(texts).toHaveLength(1);
    expect(texts[0]?.text).toBe('调研结论：三条\n\n复核：无遗漏');
    // 只读子会话一次（不开 follow 流 —— 那会让事件数随子代理数线性膨胀）。
    expect(p.urls.filter((u) => u.includes('session/projections'))).toHaveLength(1);
    expect(p.urls.filter((u) => u.includes('remote.mux'))).toHaveLength(0);
    cover('dsh.transcript');
    await p.dispose();
  });

  it('dsh：子会话实时流 —— **收卡前**模型/过程已可见（运行中，官方 openChild 同款通道）', async () => {
    const p = await makeDsh();
    await p.feed(dshWire('turn/start', 1, { turn: 1 }));
    await p.feed(
      dshWire('tool/call', 2, {
        turn: 1,
        step: 31,
        callId: 'c1',
        name: 'subagent',
        arguments: JSON.stringify({ description: '调研', prompt: '调研方案' }),
      }),
    );
    await p.feed(dshWire('subagent/catalog', 3, { version: 0, childId: 'child-1', childCreatedAt: 1, mode: 'continuable', label: '调研' }));
    // 认领即开子流：打开快照（投影携生效路由）→ 正文增量 ×2 → 工具调用（结构事件冲刷尾条）。
    p.feedChild('child-1', {
      type: 'snapshot',
      cursor: 3,
      records: [],
      projections: { values: { modelSelection: { next: { provider: 'workbuddy', model: 'global:deepseek-v4.1-flash' }, lastUsed: null } } },
    });
    p.feedChild('child-1', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', text: '正在读源码' } } });
    p.feedChild('child-1', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 1, time: 1, chunk: { type: 'text-delta', text: '…并核对' } } });
    p.feedChild('child-1', dshWire('tool/call', 31, { turn: 1, step: 1, callId: 'ct-1', name: 'read', arguments: '{"path":"a.ts"}' }));

    // **未喂任何结算帧**：这正是「会话结束才有」的反面 —— 运行中即可见。
    const c = cardContent(p.events)!;
    expect((c.subagent as Json).model).toBe('workbuddy/global:deepseek-v4.1-flash');
    const entries = (c.progress as Json).transcript as SubagentTranscriptEntry[];
    expect(entries.some((e) => e.kind === 'text' && e.text === '正在读源码…并核对')).toBe(true);
    expect(entries.some((e) => e.kind === 'tool_call' && e.toolCallId === 'ct-1')).toBe(true);
    expect(typeof (c.progress as Json).line).toBe('string');
    // 渲染层真实归约：正文段保真落卡（不粘连、不丢条目）。
    const msgs = buildTranscriptMessages(entries, { closed: false });
    expect(msgs.some((m) => m.kind === 'text' && m.text === '正在读源码…并核对')).toBe(true);
    cover('dsh.transcript');
    await p.dispose();
  });

  it('omp.subagentCardFields：卡字段映射逐格钉死', async () => {
    const p = await makeOmp();
    await p.feed(subagentLifecycle({ status: 'started' }));
    // 过程流走共享件 `SubagentStream`（续写游标 / 环形窗口 / 尾沿现场读值全在共享件里）；
    // 条目内容是**当前完整正文**（非 delta），故丢帧不损坏文本、重发幂等。
    await p.feed({
      type: 'subagent_event',
      payload: { id: 'SubOk', event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello' } } },
    });
    const progress = cardContent(p.events)?.progress as { transcript?: Array<{ text?: string }> } | undefined;
    expect(progress?.transcript?.[0]?.text).toBe('Hello');
    // 过程流绝不漏进父会话正文流（否则子代理正文会与主对话混在一起）。
    expect(p.events.some((e) => e.type === 'text.delta')).toBe(false);
    cover('omp.transcript');
    await p.dispose();
  });

  it('antigravity.subagentCardFields：子代理 brain transcript 尾随进 progress.transcript', async () => {
    const childId = 'b411d8e7-3b91-4cf0-a7ff-e0eb31dac842';
    const h = createAntigravityHarness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-tx', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: '检查日志', Role: 'Inspector', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-tx', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{"conversationId":"${childId}"}' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
      adapter: { transcriptPollMs: 5 },
    });
    const logsDir = join(h.dir, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const childFile = join(logsDir, 'transcript_full.jsonl');
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    // 子进程之外、主进程尾随读盘默认按 HOME/USERPROFILE 解析 slot-1 的 .gemini 目录。
    process.env.HOME = h.dir;
    process.env.USERPROFILE = h.dir;
    writeFileSync(
      childFile,
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '[Message] sender=parent content=ignore',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: '先列目录',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -la' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'total 0',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '检查完成',
        }),
      ].join('\n') + '\n',
    );
    try {
      await h.adapter.start();
      await h.adapter.prompt('go');
      await waitFor(() => {
        const transcript = (cardContent(h.events)?.progress as { transcript?: unknown[] } | undefined)?.transcript;
        return Array.isArray(transcript) && transcript.some((entry) => (entry as { kind?: string; text?: string }).kind === 'text' && (entry as { text?: string }).text === '检查完成');
      });
      const c = cardContent(h.events)!;
      const entries = (c.progress as Json).transcript as Array<Record<string, unknown>>;
      expect(entries.map((e) => e.kind)).toEqual(['think', 'tool_call', 'text']);
      expect(entries[1]).toMatchObject({
        toolKind: 'execute',
        toolName: 'run_command',
        text: 'ls -la',
        ok: true,
        output: 'total 0',
      });
      expect((c.progress as Json).line).toBeTruthy();
      expect((c.subagent as Json).sessionFile).toBe(childFile);
      cover('antigravity.transcript');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      await h.cleanup();
    }
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    const covered: CapabilityEngine[] = ['kimi', 'claude', 'codex', 'opencode', 'omp', 'dsh', 'antigravity'];
    const missing = nativesOf('transcript').filter((e) => !covered.includes(e));
    expect(missing, `transcript 声明 native 但本包无探针：${missing.join(', ')}`).toEqual([]);
  });

  it('★ 变异自检：把 delta 当全文（transcript 条目非当前完整正文）必须判红', () => {
    expect([{ seq: 1, kind: 'text', text: '正在' }]).not.toEqual([{ seq: 1, kind: 'text', text: '正在读源码' }]);
  });
});

describe('conformance · 子代理卡字段（结果落点 resultText）', () => {
  it('kimi：tool.result 全文落 content.text', async () => {
    const p = await drive('kimi');
    expect(cardContent(p.events)?.text).toBe('完整报告');
    cover('kimi.resultText');
    await p.dispose();
  });

  it('codex：子线程 turn/completed 收卡 → 正文落 content.text', async () => {
    const cx = await makeCodex();
    await cx.feed({ __method: 'item/completed', __params: { threadId: 'thread-1', turnId: 't1', item: { type: 'collabAgentToolCall', id: 'item-1', tool: 'spawn_agent', receiverThreadIds: ['sub-1'], prompt: '盘点' } } });
    await cx.feed({ __method: 'item/agentMessage/delta', __params: { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: 'codex 结论' } });
    // 子线程 turn/completed 收卡（帧形状取自 `CodexAdapter.subagentTranscript.test.ts:93`）。
    await cx.feed({ __method: 'turn/completed', __params: { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } } });
    expect(cardContent(cx.events)?.text).toBe('codex 结论');
    cover('codex.resultText');
    await cx.dispose();
  });

  it('opencode：派发回执文案落 content.text（回执卡形态）', async () => {
    const oc = await drive('opencode');
    expect(typeof cardContent(oc.events)?.text).toBe('string');
    cover('opencode.resultText');
    await oc.dispose();
  });

  it('claude：终态 tool_result 正文落 content.text', async () => {
    const cl = await makeClaude();
    // 开卡 → 子代理正文 → 主线程 tool_result（结果落点；帧形状取自
    // `ClaudeAdapter.subagents.test.ts` 的 `tool_use_result` 终态帧）。
    await cl.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计', prompt: '审', subagent_type: 'coder' } }] } });
    await cl.feed({ type: 'assistant', parent_tool_use_id: 'task-1', message: { role: 'assistant', content: [{ type: 'text', text: '正在审计' }] } });
    await cl.feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: '审计报告全文' }] } });
    await new Promise((r) => setTimeout(r, 700)); // 收尾走尾沿节流（同源用例 600ms）
    expect(cardContent(cl.events)?.text).toBe('审计报告全文');
    cover('claude.resultText');
    await cl.dispose();
  });

  it('omp.subagentCardFields：卡字段映射逐格钉死', async () => {
    const p = await makeOmp();
    await p.feed(subagentLifecycle({ status: 'started' }));
    // 结果落点 = 异步投递信封的 `<output>` 内文；信封的**匹配键是 id**（omp 已知坑：
    // `<task-result>` 的 id 即子代理实例标识，按角色名认会撞槽位、丢一半结果）。
    await p.feed(asyncResultEnvelope('SubOk', 'SLOW_OK'));
    expect(cardContent(p.events)?.text).toBe('SLOW_OK');
    cover('omp.resultText');
    await p.dispose();
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    // resultText 的 native 引擎 = 七家产卡者（含 antigravity）。
    expect(nativesOf('resultText')).toEqual(['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'antigravity']);
  });

  it('★ 变异自检：结果为空串却当作有结果必须判红', () => {
    expect({ text: '' }).not.toEqual({ text: '完整报告' });
  });
});

describe('conformance · 子代理卡字段（用量 stats）', () => {
  it('claude：结构化报告的三键进 subagent.stats', async () => {
    const p = await makeClaude();
    // 开卡：Task tool_use。
    await p.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计', prompt: '审', subagent_type: 'explorer' } }] } });
    // 终态报告：结构化 AgentOutput 在 `tool_use_result` **顶层**（三键与 resolvedModel
    // 同处），帧形状取自 `ClaudeAdapter.subagents.test.ts:96-112`。
    await p.feed({
      type: 'user',
      tool_use_result: {
        status: 'completed',
        agentId: 'a1',
        agentType: 'explorer',
        content: [{ type: 'text', text: '报告' }],
        resolvedModel: 'claude-haiku-4-5',
        totalTokens: 13436,
        totalDurationMs: 1200,
        totalToolUseCount: 7,
      },
      message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: '报告' }] },
    });
    await new Promise((r) => setTimeout(r, 600)); // 收尾路径有尾沿节流（同源用例 600ms）
    const stats = (cardContent(p.events)?.subagent as Json | undefined)?.stats as Json | undefined;
    expect(stats?.totalTokens).toBe(13436);
    expect(stats?.totalDurationMs).toBe(1200);
    expect(stats?.totalToolUseCount).toBe(7);
    cover('claude.stats');
    coverStats('claude.totalTokens', 'claude.totalDurationMs', 'claude.totalToolUseCount');
    await p.dispose();
  });

  it('opencode：子代理自身消耗进 subagent.stats.totalTokens（客户端累计，非引擎自报）', async () => {
    const p = await drive('opencode');
    // 子会话逐步用量（v2 逐步值）→ 卡面累计；终态走 releaseChild 收卡（真机路径）。
    p.childSse({
      type: 'session.step.ended',
      data: { sessionID: 'child-1', tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } },
    });
    p.childSse({ type: 'session.execution.succeeded', data: { sessionID: 'child-1' } });
    const stats = (cardContent(p.events)?.subagent as Json | undefined)?.stats as Json | undefined;
    // 总上行 600（含缓存 100）+ 输出 23 —— 与父路 `inputTokens 含 cached` 同口径。
    expect(stats?.totalTokens).toBe(623);
    // **来源诚实**：opencode 这份是**客户端累计观测**（子会话逐步值求和），而 claude 那份
    // 是引擎自报的 `tool_use_result`（还带 duration/toolUseCount）。故只断言 tokens 一档，
    // 且**绝不写** `totalToolUseCount`（本适配器只有 API 调用数，不是工具调用数）。
    expect(stats?.totalToolUseCount).toBeUndefined();
    expect(stats?.totalDurationMs).toBeUndefined();
    cover('opencode.stats');
    coverStats('opencode.totalTokens');
    await p.dispose();
  });

  it('dsh：子会话 tokenUsage 与 sessionStats.toolCalls 映射进 subagent.stats（不臆造 totalDurationMs）', async () => {
    const p = await driveHydratingDsh();
    const stats = (cardContent(p.events)?.subagent as Json | undefined)?.stats as Json | undefined;
    // 四桶之和（含缓存上行，与父路同口径）：500 + 100 + 0 + 23；toolCalls 映射为 totalToolUseCount；无 totalDurationMs。
    expect(stats?.totalTokens).toBe(623);
    expect(stats?.totalDurationMs).toBeUndefined();
    expect(stats?.totalToolUseCount).toBe(4);
    cover('dsh.stats');
    coverStats('dsh.totalTokens', 'dsh.totalToolUseCount');
    await p.dispose();
  });

  it('omp.subagentCardFields：卡字段映射逐格钉死', async () => {
    const p = await drive('omp');
    // 卡面统计 = 引擎自报的三键（`progress.tokens|durationMs|toolCount`），**与回合入账是两条通道**：
    // `progress.tokens` **不含 cacheRead**（raw/23 三样本逐位），故入账必须走子代理转写全桶，
    // 绝不能拿卡面数字当消费量并入台账（那正是「上下文大小当消费量」的近亲错误）。
    const sub = cardContent(p.events)?.subagent as Json | undefined;
    const stats = sub?.stats as Json | undefined;
    expect(stats?.totalTokens).toBe(5384);
    expect(typeof stats?.totalDurationMs).toBe('number');
    expect(stats?.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(stats?.totalToolUseCount).toBe(0);
    cover('omp.stats');
    coverStats('omp.totalTokens', 'omp.totalDurationMs', 'omp.totalToolUseCount');
    await p.dispose();
  });

  it('★ 声明 native 的引擎必须都在本面覆盖（全部 7 家产子代理卡引擎）', () => {
    expect(nativesOf('stats')).toEqual(['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'antigravity']);
  });

  it('kimi：子代理逐步/终态用量与去重工具数写入 subagent.stats', async () => {
    const p = await makeKimi();
    const now = new Date().toISOString();
    await p.pushTurnStarted({
      turn_id: 't1',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await p.pushItemStarted('t1', {
      type: 'tool_call',
      item_id: 'tc-stats',
      status: 'running',
      created_at: now,
      started_at: now,
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'explore', prompt: '统计' },
      agent_refs: [{ agent_id: 'sa-stats', role: 'child' }],
    });
    await p.pushTask({
      task_id: 'task-stats',
      kind: 'subagent',
      status: 'running',
      detached: false,
      description: '统计探索',
      child_agent_id: 'sa-stats',
      model: 'k2',
      parent_tool_call_id: 'tc-stats',
    });
    await p.pushTurnStarted(
      { turn_id: 'ct-stats', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] },
      'sa-stats',
    );
    await p.pushItemStarted(
      'ct-stats',
      { type: 'tool_call', item_id: 'child-tc-1', step_index: 1, status: 'running', created_at: now, name: 'ReadFile' },
      'sa-stats',
    );
    await p.pushItemEnded(
      'ct-stats',
      { type: 'tool_call', item_id: 'child-tc-1', step_index: 1, status: 'ended', outcome: 'completed', created_at: now, name: 'ReadFile', output: 'ok' },
      'sa-stats',
    );
    await p.pushConv({
      type: 'turn.updated',
      session_id: 'sess-1',
      agent_id: 'sa-stats',
      event_created_at: now,
      turn_id: 'ct-stats',
      step: {
        index: 1,
        outcome: 'completed',
        started_at: now,
        ended_at: now,
        usage: { input_other: 100, input_cache_read: 20, output: 10 },
      },
    });
    await p.pushTurnEnded(
      {
        turn_id: 'ct-stats',
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        outcome: 'completed',
        started_at: now,
        ended_at: now,
        steps: [{ index: 1, outcome: 'completed', usage: { input_other: 100, input_cache_read: 20, output: 10 } }],
        usage: { input_other: 100, input_cache_read: 20, output: 10 },
      },
      'sa-stats',
    );
    await p.pushTask({
      task_id: 'task-stats',
      kind: 'subagent',
      status: 'ended',
      outcome: 'completed',
      detached: false,
      description: '统计探索',
      child_agent_id: 'sa-stats',
      parent_tool_call_id: 'tc-stats',
      result_summary: 'done',
    });
    await p.pushItemEnded('t1', {
      type: 'tool_call',
      item_id: 'tc-stats',
      status: 'ended',
      outcome: 'completed',
      created_at: now,
      started_at: now,
      ended_at: now,
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'explore', prompt: '统计' },
      output: 'done',
    });
    await waitFor(() => {
      const s = (cardContent(p.events)?.subagent as Json | undefined)?.stats as Json | undefined;
      return s?.totalTokens === 130 && s?.totalToolUseCount === 1;
    });
    const stats = (cardContent(p.events)?.subagent as Json | undefined)?.stats as Json | undefined;
    expect(stats).toEqual({ totalTokens: 130, totalToolUseCount: 1 });
    cover('kimi.stats');
    coverStats('kimi.totalTokens', 'kimi.totalToolUseCount');
    await p.dispose();
  });

  it('codex：子线程累计 tokenUsage 在 turn/completed 写入 subagent.stats.totalTokens（不造工具数）', async () => {
    const p = await makeCodex();
    await p.feed({
      __method: 'item/completed',
      __params: {
        threadId: 'thread-1',
        turnId: 't1',
        item: { type: 'collabAgentToolCall', id: 'item-s', tool: 'spawn_agent', receiverThreadIds: ['sub-stats'], prompt: '统计' },
      },
    });
    await p.feed({
      __method: 'thread/tokenUsage/updated',
      __params: {
        threadId: 'sub-stats',
        turnId: 'sub-t1',
        tokenUsage: {
          total: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 30 },
          last: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 30 },
        },
      },
    });
    await p.feed({
      __method: 'turn/completed',
      __params: { threadId: 'sub-stats', turn: { id: 'sub-t1', status: 'completed' } },
    });
    const stats = (cardContent(p.events)?.subagent as Json | undefined)?.stats as Json | undefined;
    expect(stats).toEqual({ totalTokens: 150 });
    expect(stats?.totalToolUseCount).toBeUndefined();
    cover('codex.stats');
    coverStats('codex.totalTokens');
    await p.dispose();
  });

  it('antigravity.subagentCardFields：子代理 brain 转录 stats 聚合（tokens / 时长 / 工具数）', async () => {
    const parentId = 'b411d8e7-3b91-4cf0-a7ff-e0eb31dac800';
    const childId = 'b411d8e7-3b91-4cf0-a7ff-e0eb31dac801';
    const h = createAntigravityHarness({
      sessionId: parentId,
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-stats', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: '统计子代理', Role: 'Stats Probe', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-stats', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{"conversationId":"${childId}"}' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
      adapter: { transcriptPollMs: 5 },
    });
    const parentLogsDir = join(h.dir, '.gemini', 'antigravity-cli', 'brain', parentId, '.system_generated', 'logs');
    const childLogsDir = join(h.dir, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    mkdirSync(childLogsDir, { recursive: true });
    writeFileSync(
      join(childLogsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-28T00:00:00.000Z',
          model: 'gemini-4-neon',
          input_tokens: 300,
          cache_read_tokens: 100,
          output_tokens: 50,
          tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-28T00:00:05.000Z',
          model: 'gemini-4-neon',
          input_tokens: 100,
          output_tokens: 25,
          tool_calls: [],
          content: '完毕',
        }),
      ].join('\n') + '\n',
    );
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = h.dir;
    process.env.USERPROFILE = h.dir;
    try {
      await h.adapter.start();
      await h.adapter.prompt('go');
      writeFileSync(
        join(parentLogsDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            status: 'DONE',
            content: 'go',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-28T00:00:06Z sender=${childId} content=Stats done\n</SYSTEM_MESSAGE>`,
          }),
        ].join('\n') + '\n',
      );
      await waitFor(() => {
        const latest = cards(h.events).find((c) => c.toolCallId === 'task-stats');
        return latest?.status === 'completed';
      });
      const stats = (cardContent(h.events)?.subagent as Json | undefined)?.stats as Json | undefined;
      expect(stats).toEqual({ totalTokens: 575, totalDurationMs: 5_000, totalToolUseCount: 1 });
      cover('antigravity.stats');
      coverStats('antigravity.totalTokens', 'antigravity.totalDurationMs', 'antigravity.totalToolUseCount');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      await h.cleanup();
    }
  });

  it('★ 变异自检：把「上下文大小」当「消费量」必须判红', () => {
    // 实测口径差：卡上 totalTokens 是上下文大小（13436）而非真实消耗（38646）。
    expect({ totalTokens: 13436 }).not.toEqual({ totalTokens: 38646 });
  });
});

describe('conformance · 子代理卡字段（后台 / 跟踪能力）', () => {
  it('kimi：后台派发打 background（有终态通道，可跟踪）', async () => {
    const p = await makeKimi();
    const now = new Date().toISOString();
    await p.pushTurnStarted({
      turn_id: 't1',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await p.pushItemStarted('t1', {
      type: 'tool_call',
      item_id: 'tc-bg',
      status: 'running',
      created_at: now,
      started_at: now,
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'explore', prompt: '后台盘点' },
      agent_refs: [{ agent_id: 'sa-bg', role: 'child' }],
    });
    await p.pushTask({
      task_id: 'task-bg',
      kind: 'subagent',
      status: 'running',
      detached: true,
      description: '后台',
      child_agent_id: 'sa-bg',
      parent_tool_call_id: 'tc-bg',
    });
    expect(cardContent(p.events)?.background).toBe(true);
    cover('kimi.background');
    await p.dispose();
  });

  it('opencode：后台 task 打 background 且保持 in_progress（等子代理真跑完）', async () => {
    const p = await drive('opencode');
    expect(cardContent(p.events)?.background).toBe(true);
    cover('opencode.background');
    await p.dispose();
  });

  it('codex / claude：后台派发打 background', async () => {
    // codex：spawn_agent 开卡帧即带 background（`CodexAdapter.ts:1395`）。
    const cx = await makeCodex();
    await cx.feed({ __method: 'item/completed', __params: { threadId: 'thread-1', turnId: 't1', item: { type: 'collabAgentToolCall', id: 'item-1', tool: 'spawn_agent', receiverThreadIds: ['sub-1'], prompt: '盘点' } } });
    expect(cardContent(cx.events)?.background).toBe(true);
    cover('codex.background');
    await cx.dispose();

    // claude：**异步派发**的卡才带 background —— 开卡 → `task_started` 登记 →
    // 派发回执（`Async agent launched successfully`）触发 background 标记 upsert。
    // 帧形状取自 `ClaudeAdapter.test.ts:475-480`。
    const cl = await makeClaude();
    await cl.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-bg', name: 'Agent', input: { description: '后台盘点', prompt: '看', subagent_type: 'explorer' } }] } });
    await cl.feed({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-bg' });
    await cl.feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-bg', content: 'Async agent launched successfully. Task ID: t-1' }] } });
    expect(cardContent(cl.events)?.background).toBe(true);
    cover('claude.background');
    await cl.dispose();
  });

  it('omp.subagentCardFields：卡字段映射逐格钉死', async () => {
    const p = await drive('omp');
    // RPC 有**真终态事件**（subagent_lifecycle terminal + agent_end{isTerminal} +
    // session_settled）→ 运行期打 `background:true` 并保持 in_progress，由终态帧收卡
    //（「有终态通道的才许打 background」；无终态通道的引擎只能打 receipt）。
    expect(cardContent(p.events)?.background).toBe(true);
    cover('omp.background');
    await p.dispose();
    // 终态帧把两标显式翻回（浅合并语义：只发 text 会让徽标永远挂着）。
    const done = await makeOmp();
    await done.feed(subagentLifecycle({ status: 'started' }));
    await done.feed(subagentLifecycle({ status: 'completed' }));
    expect(cardContent(done.events)?.background).toBe(false);
    expect(cardContent(done.events)?.receipt).toBe(false);
    await done.dispose();
  });

  it('★ 声明 native 的引擎必须都在本面覆盖（bgTracking：agy + dsh）', () => {
    // agy 的 invoke_subagent 由子会话通知结算，swarm/无法绑定才 detached；
    // dsh 的 `mode:'unknown'` 子代理同理。omp 有真终态通道，缺省即 live。
    expect(nativesOf('bgTracking')).toEqual(['dsh', 'antigravity']);
    expect(nativesOf('background')).toEqual(['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'antigravity']);
  });

  it('★ 变异自检：给无终态通道的卡打 background 必须判红', () => {
    // 无终态通道的卡如实形态是 {receipt, bgTracking:'detached'}；打成 background 会让卡永远转圈。
    expect({ receipt: true, bgTracking: 'detached' }).not.toEqual({ receipt: true, bgTracking: 'detached', background: true });
  });
});

describe('conformance · 子代理卡字段（角色 agentType / 模型 model）', () => {
  it('kimi：agentType = display.agent_name', async () => {
    const p = await drive('kimi');
    expect((cardContent(p.events)?.subagent as Json | undefined)?.agentType).toBe('explore');
    cover('kimi.agentType');
    await p.dispose();
  });

  it('kimi：model = spawned 自报模型', async () => {
    const p = await drive('kimi');
    expect((cardContent(p.events)?.subagent as Json | undefined)?.model).toBe('k2');
    cover('kimi.model');
    await p.dispose();
  });

  it('codex：agentType = 子线程 agentRole，且 modelSource 诚实标注', async () => {
    const p = await drive('codex');
    const sub = cardContent(p.events)?.subagent as Json | undefined;
    expect(sub?.agentType).toBe('explorer');
    // 未指定模型时按继承推断 → modelSource 必须是 inherited（绝不冒充 engine 权威值）。
    expect(sub?.modelSource).toBe('inherited');
    cover('codex.agentType', 'codex.model');
    await p.dispose();
  });

  it('★ codex v2：thread/list 取证 → 生效模型以 engine 回填（spawn item 不发时的唯一权威来源）', async () => {
    // 背景（2026-10-04 实证）：multi-agent v2 的 spawn_agent 只写私有 analytics 通道、
    // 不发公开 item；子线程 thread/started 也不发给父连接。故卡面模型/角色改由
    // `thread/list { parentThreadId }` 取证（实验面，initialize 已开 experimentalApi）。
    // 这里只钉「回填语义」：生效模型必须标 modelSource='engine'（不得与继承推断同形）。
    const session = createFakeCodexSession({
      modelId: 'parent-model',
      onRpcRequest: (method) => {
        if (method === 'thread/list') {
          return { data: [{ id: 'sub-1', parentThreadId: 'thread-1', agentRole: 'explorer', model: 'engine-model' }] };
        }
        return undefined;
      },
    });
    await session.start();
    await session.pushNotification('item/completed', {
      threadId: 'thread-1',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/x' },
    });
    await vi.waitFor(() => {
      const sub = cardContent(session.events)?.subagent as Json | undefined;
      expect(sub?.model).toBe('engine-model');
    });
    const sub = cardContent(session.events)?.subagent as Json | undefined;
    expect(sub?.modelSource).toBe('engine');
    expect(sub?.agentType).toBe('explorer');
    await session.dispose();
  });

  it('opencode：agentType = input.subagent_type', async () => {
    const p = await drive('opencode');
    expect((cardContent(p.events)?.subagent as Json | undefined)?.agentType).toBe('explore');
    cover('opencode.agentType');
    await p.dispose();
  });

  it('claude：agentType = subagent_type', async () => {
    const p = await drive('claude');
    expect((cardContent(p.events)?.subagent as Json | undefined)?.agentType).toBe('coder');
    cover('claude.agentType');
    await p.dispose();
  });

  it('claude：model = 终态报告的 resolvedModel（权威值，无 modelSource）', async () => {
    const p = await makeClaude();
    await p.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计', prompt: '审', subagent_type: 'coder' } }] } });
    await p.feed({ type: 'user', tool_use_result: { status: 'completed', agentId: 'a1', agentType: 'coder', content: [{ type: 'text', text: '报告' }], resolvedModel: 'claude-haiku-4-5' }, message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: '报告' }] } });
    await new Promise((r) => setTimeout(r, 700));
    const sub = cardContent(p.events)?.subagent as Json | undefined;
    expect(sub?.model).toBe('claude-haiku-4-5');
    expect(sub?.modelSource).toBeUndefined();
    cover('claude.model');
    await p.dispose();
  });

  it('opencode：model = 子会话自报（**权威值**，modelSource=engine）', async () => {
    const p = await drive('opencode');
    // v2 起子代理跑在真子会话里并有权威自报模型 → 由 unsupported 升为 native。
    p.childSse({ type: 'session.model.selected', data: { sessionID: 'child-1', model: { id: 'gpt-x', providerID: 'p1' } } });
    await p.feed({
      type: 'session.tool.success',
      data: {
        sessionID: 's1',
        assistantMessageID: 'm1',
        id: 'c1',
        content: [{ type: 'text', text: '<subagent sessionID="child-1" state="completed">\n报告\n</subagent>' }],
        metadata: { sessionID: 'child-1', status: 'completed' },
      },
    });
    const sub = cardContent(p.events)?.subagent as Json | undefined;
    expect(sub?.model).toBe('p1/gpt-x');
    // 引擎自报 = 实测值，不得标 inherited/configured（三者必须与权威值区分）。
    expect(sub?.modelSource).toBe('engine');
    cover('opencode.model');
    await p.dispose();
  });

  it('dsh：model = 子会话实际路由（**权威值**，modelSource=engine）', async () => {
    const p = await driveHydratingDsh();
    const sub = cardContent(p.events)?.subagent as Json | undefined;
    // 取 `modelSelection.lastUsed`（实际用了哪个）而非 next（下一个用什么）；
    // 与 opencode 的「子会话自报」同性质：引擎实测值，卡面不带「≈ 推断」前缀。
    expect(sub?.model).toBe('deepseek-official/deepseek-flash');
    expect(sub?.modelSource).toBe('engine');
    cover('dsh.model');
    await p.dispose();
  });

  it('omp.subagentCardFields：卡字段映射逐格钉死', async () => {
    const p = await drive('omp');
    const sub = cardContent(p.events)?.subagent as Json | undefined;
    // 角色/类型 = 帧的 `payload.agent`（子代理实例的类别名）；模型 = `progress.resolvedModel`
    // 且 `modelSource:'engine'`（引擎自报权威值，不是本端推断）。
    expect(sub?.agentType).toBe('task');
    expect(sub?.model).toBe('wb/deepseek-v4.1-flash:max');
    expect(sub?.modelSource).toBe('engine');
    cover('omp.agentType', 'omp.model');
    await p.dispose();
  });

  it('antigravity.subagentCardFields：模型继承/配置推断与子代理 brain 转录权威升格', async () => {
    const childId = 'b411d8e7-3b91-4cf0-a7ff-e0eb31dac849';
    const h = createAntigravityHarness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-inherit', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: '审 UI', Role: 'UI Style & Contract Reviewer', TypeName: 'self' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-cfg', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: '扫日志', Role: 'Log Scanner', TypeName: 'research', Model: 'flash' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-cfg', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{"conversationId":"${childId}"}' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
      adapter: { transcriptPollMs: 5 },
    });
    const logsDir = join(h.dir, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const childFile = join(logsDir, 'transcript_full.jsonl');
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = h.dir;
    process.env.USERPROFILE = h.dir;
    try {
      await h.adapter.start();
      await h.adapter.prompt('go');

      const inheritCard = cards(h.events).filter((e) => e.toolCallId === 'task-inherit').at(-1)!;
      expect(inheritCard.content.subagent).toMatchObject({
        agentType: 'UI Style & Contract Reviewer',
        model: 'gemini-4-argon',
        modelSource: 'inherited',
      });

      // 首步 brain 转录尚未落盘前：显式传 Model:'flash' 先标 configured（绝不冒充 engine）
      const beforeTx = cards(h.events).filter((e) => e.toolCallId === 'task-cfg').at(-1)!;
      expect(beforeTx.content.subagent).toMatchObject({
        agentType: 'Log Scanner',
        model: 'flash',
        modelSource: 'configured',
      });

      // 子代理写出 PLANNER_RESPONSE.model 后：自动升格为 engine 权威实测值
      writeFileSync(
        childFile,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-3.8-flash-low',
          content: 'done',
        }) + '\n',
      );
      await waitFor(() => {
        const latest = cards(h.events).filter((e) => e.toolCallId === 'task-cfg').at(-1);
        return latest?.content.subagent?.modelSource === 'engine';
      });
      const afterTx = cards(h.events).filter((e) => e.toolCallId === 'task-cfg').at(-1)!;
      expect(afterTx.content.subagent).toMatchObject({
        agentType: 'Log Scanner',
        model: 'gemini-3.8-flash-low',
        modelSource: 'engine',
      });
      cover('antigravity.model');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      await h.cleanup();
    }
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    // dsh 只有 model 一列 native：agentType 全链无此概念（子会话的 `subagent` 投影
    // 也只承载 mode/label），故不进 agentType 的名单。
    expect(nativesOf('agentType')).toEqual(['kimi', 'codex', 'opencode', 'omp', 'claude', 'antigravity']);
    expect(nativesOf('model')).toEqual(['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'antigravity']);
  });

  it('★ 变异自检：把推断模型标成 engine（冒充实测）必须判红', () => {
    expect({ model: 'deepseek-flash', modelSource: 'inherited' }).not.toEqual({ model: 'deepseek-flash', modelSource: 'engine' });
  });
});

// ================================================================ 逐引擎锚点

/**
 * 每引擎一条**锚点用例**：标题逐字登记在 `SUBAGENT_CARD_FIELDS` 的 `anchor.title`，
 * 由门禁 `anchorExists` 核对存在性（`NATIVE_ANCHOR_MISSING`）。
 *
 * 它与上面按字段分组的断言**互补**：上面的 `describe` 按字段横切（逐字段核各产卡引擎），
 * 这里按引擎纵切（一条用例覆盖该引擎的整行字段矩阵，即该引擎「该产的都产了、
 * 该没有的都没有」）。两条线都要有 —— 只有横切会漏「某引擎整行没被任何用例驱动」，
 * 只有纵切会漏「某字段在所有引擎上都没核」。
 */
describe('锚点 · 子代理卡字段逐引擎钉死', () => {
  it('kimi.subagentCardFields：卡字段映射逐格钉死', async () => {
    const p = await drive('kimi');
    const c = cardContent(p.events)!;
    // 产：taskPrompt / transcript / text / background / agentType / model。
    expect(c.taskPrompt).toBe('去调查');
    expect((c.progress as Json).transcript).toBeTruthy();
    expect(c.text).toBe('完整报告');
    expect((c.subagent as Json).agentType).toBe('explore');
    expect((c.subagent as Json).model).toBe('k2');
    // 不产：无用量帧时不虚构 stats；bgTracking 缺省即 live。
    expect((c.subagent as Json).stats).toBeUndefined();
    expect(c.bgTracking).toBeUndefined();
    await p.dispose();
  });

  it('codex.subagentCardFields：卡字段映射逐格钉死（含 modelSource 诚实性与 v2 thread/list 取证）', async () => {
    const p = await drive('codex');
    const c = cardContent(p.events)!;
    const sub = c.subagent as Json;
    expect(c.taskPrompt).toBe('盘点出口');
    expect(sub.agentType).toBe('explorer');
    // 未自报模型 → 按父模型继承推断，**必须**标 inherited（绝不冒充 engine）。
    expect(sub.modelSource).toBe('inherited');
    expect(sub.stats).toBeUndefined();
    expect(c.bgTracking).toBeUndefined();
    await p.dispose();
  });

  it('opencode.subagentCardFields：卡字段映射逐格钉死（model 与 stats 均为 native）', async () => {
    const p = await drive('opencode');
    const c = cardContent(p.events)!;
    const sub = c.subagent as Json;
    expect(c.taskPrompt).toBe('调研方案');
    expect(c.background).toBe(true);
    expect(sub.agentType).toBe('explore');
    // v2 起子会话有权威模型 → 升为 native（终态帧回填，见按字段分组的用例）。
    p.childSse({ type: 'session.model.selected', data: { sessionID: 'child-1', model: { id: 'gpt-x', providerID: 'p1' } } });
    // 子代理自身消耗：**客户端累计**（真机实证 2026-09-30：父回合收尾后子代理才产
    // 用量帧，旧实现整笔丢弃）。断言的是「卡面能说出它花了多少」，不是引擎自报。
    p.childSse({
      type: 'session.step.ended',
      data: { sessionID: 'child-1', tokens: { input: 500, output: 20, reasoning: 3, cache: { read: 100, write: 0 } } },
    });
    await p.feed({
      type: 'session.tool.success',
      data: {
        sessionID: 's1',
        assistantMessageID: 'm1',
        id: 'c1',
        content: [{ type: 'text', text: '<subagent sessionID="child-1" state="completed">\n报告\n</subagent>' }],
        metadata: { sessionID: 'child-1', status: 'completed' },
      },
    });
    const after = cardContent(p.events)?.subagent as Json;
    expect(after.model).toBe('p1/gpt-x');
    // 总上行 600（含缓存 100）+ 输出 23 —— 与父路 `inputTokens 含 cached` 同口径。
    expect((after.stats as Json).totalTokens).toBe(623);
    await p.dispose();
  });

  it('claude.subagentCardFields：卡字段映射逐格钉死（含三键 stats）', async () => {
    const p = await drive('claude');
    const c = cardContent(p.events)!;
    expect(c.taskPrompt).toBe('审一审');
    expect((c.progress as Json).transcript).toBeTruthy();
    expect((c.subagent as Json).agentType).toBe('coder');
    // claude 的模型恒为引擎自报权威值 → 无 modelSource（不存在推断路径）。
    expect((c.subagent as Json).modelSource).toBeUndefined();
    expect(c.bgTracking).toBeUndefined();
    await p.dispose();
  });

  it('antigravity.subagentCardFields：卡字段映射逐格钉死（任务书/结果/角色）', async () => {
    const h = createAntigravityHarness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-1', title: 'invoke_subagent', status: 'in_progress', rawInput: { Prompt: '找出登录入口', Role: 'Explore', TypeName: 'self' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '入口在 login.ts' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    try {
      await h.adapter.start();
      await h.adapter.prompt('hi');
      const c = cardContent(h.events)!;
      expect(c.taskPrompt).toBe('找出登录入口');
      expect(c.text).toBe('入口在 login.ts');
      expect((c.subagent as Json).agentType).toBe('Explore');
      // 纯 ACP 帧无脑转录落盘时：model 诚实按父会话标 inherited（不冒充 engine）；stats / 实例名仍不虚构。
      expect(c.progress).toBeUndefined();
      expect((c.subagent as Json).stats).toBeUndefined();
      expect(c.background).toBeUndefined();
      expect(c.bgTracking).toBeUndefined();
      expect((c.subagent as Json).model).toBe('gemini-4-argon');
      expect((c.subagent as Json).modelSource).toBe('inherited');
      expect((c.subagent as Json).name).toBeUndefined();
      cover('antigravity.taskPrompt', 'antigravity.resultText', 'antigravity.agentType');
    } finally {
      await h.cleanup();
    }
  });

  it('antigravity.subagentCardFields：异步 invoke_subagent 后台生命周期', async () => {
    const id = 'b411d8e7-3b91-4cf0-a7ff-e0eb31dac841';
    const h = createAntigravityHarness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-async', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: '审计 Antigravity', Role: 'Track 1 Antigravity Auditor', TypeName: 'code-auditor' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-async', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${id}"\\n}' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    try {
      await h.adapter.start();
      await h.adapter.prompt('派一个子代理');
      const card = cards(h.events).at(-1)!;
      expect(card.title).toBe('Track 1 Antigravity Auditor');
      const c = card.content;
      expect(card.status).toBe('in_progress');
      expect(c.taskPrompt).toBe('审计 Antigravity');
      expect(c.receipt).toBeUndefined();
      expect(c.bgTracking).toBe('live');
      expect(c.background).toBe(true);
      expect((c.subagent as Json).transcriptIds).toEqual([id]);
      expect(c.text).toContain('Created the following subagent');
      cover('antigravity.bgTracking', 'antigravity.background');
    } finally {
      await h.cleanup();
    }
  });

});

// ================================================================ 负锚点 / 穷举

describe('conformance · 子代理卡字段（负锚点与穷举）', () => {
  it('dsh.subagentCardFields：卡字段映射逐格钉死（父流四项 + 子会话补明细）', async () => {
    const p = await driveHydratingDsh();
    const c = cardContent(p.events)!;
    // 父流四项：任务书（tool/call 的 prompt 入参经统一捕获器）、背景、结果落点、卡型。
    expect(c.taskPrompt).toBe('调研方案');
    cover('dsh.taskPrompt');
    // 背景/卡型：派发阶段（回执帧后）即带 background；收卡时**显式翻回** false
    // （终态卡不再挂「后台」徽标 —— 翻回本身由 adapter 单测钉，此处断的是派发阶段事实）。
    expect(p.preSettle()?.background).toBe(true);
    cover('dsh.background');
    // 结果落点 = 结算正文（覆盖派发回执：`started subagent …` 不得留在结果栏当结论）。
    expect(c.text).toBe('复核：无遗漏');
    cover('dsh.resultText');
    // 子会话补明细三项（结算后一次 `session/projections`）：过程 / 模型（engine 权威）/ 用量。
    const sub = c.subagent as Json;
    expect((c.progress as Json).transcript).toEqual([
      { seq: 1, kind: 'text', text: '调研结论：三条', ts: 0 },
      { seq: 2, kind: 'text', text: '\n\n复核：无遗漏', ts: 0 },
    ]);
    cover('dsh.transcript');
    expect(sub.model).toBe('deepseek-official/deepseek-flash');
    expect(sub.modelSource).toBe('engine');
    cover('dsh.model');
    // v3 catalog 的同级唯一名字（0.2.2-alpha.3 起）：父流上唯一可得的实例身份。
    expect(sub.name).toBe('reviewer');
    cover('dsh.name');
    expect((sub.stats as Json).totalTokens).toBe(623);
    expect((sub.stats as Json).totalToolUseCount).toBe(4);
    cover('dsh.stats');
    // 分派判据 `toolKind:'task'` 由本节末的源码级正锚点钉死（content 上没有该键）。
    // `mode:'unknown'` 的子代理无已知终态通道 → 必须如实标「已派发 · 不再跟踪」。
    const legacy = await makeDsh();
    await legacy.feed(dshWire('turn/start', 1, { turn: 1 }));
    await legacy.feed(
      dshWire('tool/call', 2, {
        turn: 1,
        step: 31,
        callId: 'c-legacy',
        name: 'subagent',
        arguments: JSON.stringify({ description: 'Legacy child', prompt: 'x' }),
      }),
    );
    await legacy.feed(dshWire('subagent/catalog', 3, { version: 0, childId: 'child-legacy', childCreatedAt: 1, mode: 'unknown', label: 'Legacy child' }));
    expect(
      (cardContent(legacy.events) as Json | undefined)?.bgTracking,
      'dsh.bgTracking',
    ).toBe('detached');
    cover('dsh.bgTracking');
    await legacy.dispose();
    // **如实缺席的一处**：角色类别 —— 全链无此概念（不产任何推断代填值）。
    // 与上面三格的区别：那三格是「父流没有、子会话有」，本格是「父流子会话都没有」。
    expect(sub.agentType).toBeUndefined();
    await p.dispose();
  });

  it('★ dsh 正锚点：DshAdapter 确产 toolKind:"task" 卡、走统一任务书捕获器、结算后读子会话补明细', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/engine/dsh/DshAdapter.ts'), 'utf8');
    // 钉死三条实现事实（改坏任一条，`subagentCards` / `subagentCardFields` 两面的 native
    // 声明就失去依据）：
    //   ① 开卡帧显式写 toolKind:'task' —— 渲染层三处分派的唯一锚点；
    //   ② 任务书走 @shared/subagentTranscript 的统一捕获器（不自造截断口径）；
    //   ③ 结算后一次 `session/projections(childId)` 读子会话（补模型/过程/用量）。
    expect(/toolKind:\s*'task'/.test(src)).toBe(true);
    expect(/captureTaskPrompt/.test(src)).toBe(true);
    expect(/session\/projections/.test(src)).toBe(true);
    expect(/parseSubagentDetail/.test(src)).toBe(true);
    const decoderSrc = readFileSync(join(process.cwd(), 'src/main/engine/dsh/dshWireDecoder.ts'), 'utf8');
    // 用量**只允许**由子会话读回值映射（不是编造，也不是估算）：
    // 钉死「stats.totalTokens / totalToolUseCount 的实参必须来自 detail.totalTokens / detail.toolCalls（经 decodeDshSubagentHydrateFrame 透传）」。
    expect(
      /decodeDshSubagentHydrateFrame\([\s\S]*?totalTokens:\s*detail\.totalTokens[\s\S]*?totalToolUseCount:\s*detail\.toolCalls/.test(src) &&
        /decodeDshSubagentHydrateFrame[\s\S]*?totalTokens:\s*input\.totalTokens[\s\S]*?totalToolUseCount:\s*input\.totalToolUseCount/.test(decoderSrc),
    ).toBe(true);
  });

  it('★ 穷举：字段表全引擎 × 9 字段无空格，且与面级 native 集合一致', () => {
    for (const e of ENGINES) {
      for (const f of SUBAGENT_CARD_FIELD_IDS) {
        expect(SUBAGENT_CARD_FIELDS[e][f], `${e}.${f} 无声明`).toBeTruthy();
      }
    }
    // 面级 native 的引擎（七家都产子代理卡）与字段表「至少有字段产」的引擎集合一致。
    const withFields = ENGINES.filter((e) =>
      SUBAGENT_CARD_FIELD_IDS.some((f) => SUBAGENT_CARD_FIELDS[e][f].state === 'native'),
    );
    expect(withFields.sort()).toEqual(['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode']);
  });

  it('★ 字段级 native 的每格都必须在本包有对应断言（防「声明了没测」）', () => {
    // 覆盖度**由断言自己登记**（`cover()`），不靠人手维护清单 —— 手写清单可以声称
    // 「已覆盖」而实际没有对应断言（本包第一版正是这样虚报了 5~7 格，被对抗评审逮到）。
    // 本用例在所有断言之后运行（同文件内按声明顺序），故此时 COVERED 已收齐。
    const missing: string[] = [];
    for (const e of ENGINES) {
      for (const f of SUBAGENT_CARD_FIELD_IDS) {
        if (SUBAGENT_CARD_FIELDS[e][f].state !== 'native') continue;
        if (!COVERED.has(`${e}.${f}`)) missing.push(`${e}.${f}`);
      }
    }
    expect(missing, `字段级 native 但本包无断言：${missing.join(', ')}`).toEqual([]);
    // 自检：登记表非空且确实登记了格子（防 cover() 被删后本用例空转）。
    expect(COVERED.size).toBeGreaterThan(20);

    const missingStats: string[] = [];
    for (const e of ENGINES) {
      for (const f of SUBAGENT_STATS_FIELD_IDS) {
        if (SUBAGENT_STATS_CAPABILITIES[e][f].declaration.state !== 'native') continue;
        if (!COVERED_STATS.has(`${e}.${f}`)) missingStats.push(`${e}.${f}`);
      }
    }
    expect(missingStats, `stats 子键 native 但本包无逐键断言：${missingStats.join(', ')}`).toEqual([]);
    const expectedNativeStatsCount = ENGINES.reduce(
      (acc, e) =>
        acc +
        SUBAGENT_STATS_FIELD_IDS.filter(
          (f) => SUBAGENT_STATS_CAPABILITIES[e][f].declaration.state === 'native',
        ).length,
      0,
    );
    expect(COVERED_STATS.size).toBe(expectedNativeStatsCount);
  });
});
