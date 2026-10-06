/**
 * OmpAdapter 子代理存活信号接线单测（端到端，直驱真实适配器 + 真实临时目录）。
 *
 * 回归锚点（2026-10-04 用户报障「omp 子代理卡死没响应」）：
 *  ① fan-out 子卡带上 `progress.activity`（phase/tool）、进度行（工具意图）、过程流条目与
 *     `subagent.stats` —— 此前整段静默只剩一行 `Running background task…`；
 *  ② 后续 `subagent` 整对象覆盖帧（模型徽标 / 终态）必须复挂 stats，否则统计被顶掉；
 *  ③ 采集器接管后，ACP 回执那句 `Running background task…` 不得再把进度行顶回去；
 *  ④ 槽位收终态 → 采集器摘除，之后文件再写也不出帧；
 *  ⑤ ★ 后台账目生命周期按**真实写入**顺延（旧口径派发后 15 分钟硬到点，子代理明明在写
 *     却被判已结算）；引擎声明了超时的作业是硬上界，**不得**被续命。
 *
 * 采集根注入为临时目录（目录定位本身由 `./subagentUsage.test.ts` 覆盖），轮询由测试直接
 * 调 `pollSubTails()` 驱动，不依赖真实定时器。
 */
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OmpAdapter } from './OmpAdapter';

type Json = Record<string, unknown>;

type AdapterInternals = {
  promptActive: boolean;
  turnId: number;
  sessionId: string;
  subTailRoot: string | undefined;
  subTailTimer: unknown;
  subTails: Map<string, unknown>;
  bgJobs: Map<string, { expiresAt: number; extendable: boolean }>;
  onSessionUpdate(n: { update: Json }): void;
  pollSubTails(): void;
};

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const j = (o: unknown): string => `${JSON.stringify(o)}\n`;
const session = j({ type: 'session', version: 3, id: 'a', timestamp: '2026-10-04T14:01:12.840Z' });
const userTask = j({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'review' }] } });
const assistantCall = (id: string, name: string, args: Record<string, unknown>): string =>
  j({
    type: 'message',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'let me look' },
        { type: 'toolCall', id, name, arguments: args },
      ],
      usage: { input: 60, output: 40, totalTokens: 100 },
    },
  });
const toolResult = (id: string, name: string, text: string): string =>
  j({ type: 'message', message: { role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false } });

async function setup(): Promise<{ adapter: OmpAdapter; as: AdapterInternals; events: EngineEvent[]; root: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'omp-adapter-tail-'));
  dirs.push(root);
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  const as = adapter as unknown as AdapterInternals;
  as.promptActive = true;
  as.turnId = 1;
  as.sessionId = 'test-session';
  as.subTailRoot = root;
  return { adapter, as, events, root };
}

const upserts = (events: EngineEvent[], id: string) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === id);

const fanoutStart = (id: string): { update: Json } => ({
  update: { sessionUpdate: 'tool_call', toolCallId: id, title: 'task', kind: 'other', status: 'in_progress', rawInput: { tasks: [{ task: '审计' }] } },
});

const spawned = (id: string, agent: string, extra: Json = {}): { update: Json } => ({
  update: {
    sessionUpdate: 'tool_call_update',
    toolCallId: id,
    status: 'in_progress',
    content: [{ type: 'content', content: { type: 'text', text: `Spawned 1 background agent.\n- \`${agent}\` (job \`${agent}\`)` } }],
    ...extra,
  },
});

describe('OmpAdapter 子代理存活信号接线', () => {
  it('★ fan-out 子卡带上 activity / 进度行 / 过程流 / stats', async () => {
    const { adapter, as, events, root } = await setup();
    await writeFile(path.join(root, 'Aaa.jsonl'), session + userTask + assistantCall('c1', 'bash', { command: 'git diff', i: 'Reading patch' }));
    as.onSessionUpdate(fanoutStart('tc-1'));
    as.onSessionUpdate(spawned('tc-1', 'Aaa'));
    const card = upserts(events, 'tc-1::0').at(-1)!;
    expect(card.content?.progress?.activity).toStrictEqual({ at: expect.any(Number) });
    expect(card.content?.progress?.line).toBe('bash: Reading patch');
    expect(card.content?.progress?.transcript?.map((e) => e.kind)).toEqual(['think', 'tool_call']);
    expect(card.content?.subagent?.stats).toMatchObject({ totalToolUseCount: 1, totalTokens: 100 });
    expect(card.content?.background).toBe(true);
    await adapter.dispose();
  });

  it('★ 轮询：新写入 → 新帧（带 tool_result 增量）；之后无写入不出帧', async () => {
    const { adapter, as, events, root } = await setup();
    const file = path.join(root, 'Aaa.jsonl');
    await writeFile(file, session + userTask + assistantCall('c1', 'bash', { command: 'ls' }));
    as.onSessionUpdate(fanoutStart('tc-2'));
    as.onSessionUpdate(spawned('tc-2', 'Aaa'));
    await appendFile(file, toolResult('c1', 'bash', 'out'));
    as.pollSubTails();
    expect(upserts(events, 'tc-2::0').at(-1)?.content?.progress?.transcript?.map((e) => e.kind)).toContain('tool_result');
    const before = upserts(events, 'tc-2::0').length;
    as.pollSubTails();
    as.pollSubTails();
    expect(upserts(events, 'tc-2::0').length).toBe(before);
    await adapter.dispose();
  });

  it('★ 模型徽标帧（整对象覆盖 subagent）不得顶掉 stats；ACP 回执不得顶回进度行', async () => {
    const { adapter, as, events, root } = await setup();
    await writeFile(path.join(root, 'Aaa.jsonl'), session + userTask + assistantCall('c1', 'bash', { command: 'ls', i: 'Listing' }));
    as.onSessionUpdate(fanoutStart('tc-3'));
    as.onSessionUpdate(
      spawned('tc-3', 'Aaa', { rawOutput: { details: { progress: [{ index: 0, id: 'Aaa', resolvedModel: 'wb/deepseek-v4.1-flash' }] } } }),
    );
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-3',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'Running background task Aaa...' } }],
      },
    });
    // 采集器首帧之后，模型徽标换新值（真实场景：引擎改写/升级实际模型）会发一个只带 model 的
    // 徽标帧 —— 整对象覆盖语义下，它必须复挂 stats，否则统计被顶掉。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-3',
        status: 'in_progress',
        rawOutput: { details: { progress: [{ index: 0, id: 'Aaa', resolvedModel: 'wb/other-model' }] } },
      },
    });
    const all = upserts(events, 'tc-3::0');
    const firstStats = all.findIndex((e) => e.content?.subagent?.stats);
    expect(firstStats).toBeGreaterThanOrEqual(0);
    const later = all.slice(firstStats).filter((e) => e.content?.subagent);
    expect(later.some((e) => e.content?.subagent?.model === 'wb/other-model')).toBe(true);
    for (const e of later) expect(e.content?.subagent?.stats).toMatchObject({ totalToolUseCount: 1 });
    // 回执文本从未作为进度行发出。
    expect(all.some((e) => e.content?.progress?.line?.startsWith('Running background task'))).toBe(false);
    expect(all.filter((e) => e.content?.progress?.line).at(-1)?.content?.progress?.line).toBe('bash: Listing');
    await adapter.dispose();
  });

  it('★ 槽位收终态 → 补采尾巴并摘采集器，之后文件再写不出帧', async () => {
    const { adapter, as, events, root } = await setup();
    const file = path.join(root, 'Aaa.jsonl');
    await writeFile(file, session + userTask + assistantCall('c1', 'bash', { command: 'ls' }));
    as.onSessionUpdate(fanoutStart('tc-4'));
    as.onSessionUpdate(spawned('tc-4', 'Aaa'));
    await appendFile(file, toolResult('c1', 'bash', 'final output'));
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-4',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'Background task Aaa complete.' } }],
      },
    });
    const all = upserts(events, 'tc-4::0');
    const final = all.at(-1)!;
    expect(final.status).toBe('completed');
    expect(final.content?.subagent?.stats).toMatchObject({ totalToolUseCount: 1 });
    // 尾巴被补采：最后一个 toolResult 条目在终态之前已下发。
    expect(all.some((e) => e.content?.progress?.transcript?.some((t) => t.kind === 'tool_result' && t.output === 'final output'))).toBe(true);
    expect(as.subTails.size).toBe(0);
    await appendFile(file, assistantCall('c9', 'bash', { command: 'late' }));
    const n = upserts(events, 'tc-4::0').length;
    as.pollSubTails();
    expect(upserts(events, 'tc-4::0').length).toBe(n);
    await adapter.dispose();
  });

  it('★ 后台账目按真实写入顺延（未声明超时）；引擎声明超时的作业不被续命', async () => {
    const { adapter, as, root } = await setup();
    const file = path.join(root, 'Aaa.jsonl');
    await writeFile(file, session + userTask + assistantCall('c1', 'bash', { command: 'ls' }));
    as.onSessionUpdate(fanoutStart('tc-5'));
    // 未声明超时的 task 作业（形同 2026-10-04 事故：jobId = agentId，到点前已被压到只剩 1s）。
    as.onSessionUpdate(spawned('tc-5', 'Aaa', { rawOutput: { details: { async: { state: 'running', jobId: 'Aaa', type: 'task' } } } }));
    const rec = as.bgJobs.get('Aaa')!;
    expect(rec.extendable).toBe(true);
    rec.expiresAt = Date.now() + 1_000;
    const declared = { expiresAt: Date.now() + 1_000, extendable: false };
    as.bgJobs.set('Declared', declared);

    await appendFile(file, toolResult('c1', 'bash', 'out')); // 真实写入
    as.pollSubTails();
    expect(rec.expiresAt).toBeGreaterThan(Date.now() + 10 * 60_000); // 顺延到「最后写入 + 15 分钟」附近
    expect(declared.expiresAt).toBeLessThan(Date.now() + 5_000); // 声明了超时：硬上界，不续命
    await adapter.dispose();
  });

  it('agentId 含路径分隔符时不采（防读出 artifacts 目录）', async () => {
    const { adapter, as, events, root } = await setup();
    await writeFile(path.join(root, 'x.jsonl'), session + userTask);
    as.onSessionUpdate(fanoutStart('tc-6'));
    as.onSessionUpdate(spawned('tc-6', '../x'));
    expect(as.subTails.size).toBe(0);
    expect(upserts(events, 'tc-6::0').some((e) => e.content?.progress?.activity)).toBe(false);
    await adapter.dispose();
  });

  it('dispose 停表清账且不广播', async () => {
    const { adapter, as, events, root } = await setup();
    await writeFile(path.join(root, 'Aaa.jsonl'), session + userTask + assistantCall('c1', 'bash', { command: 'ls' }));
    as.onSessionUpdate(fanoutStart('tc-7'));
    as.onSessionUpdate(spawned('tc-7', 'Aaa'));
    expect(as.subTailTimer).toBeDefined();
    const n = events.length;
    await adapter.dispose();
    expect(as.subTailTimer).toBeUndefined();
    expect(as.subTails.size).toBe(0);
    expect(events.length).toBe(n);
  });
});
