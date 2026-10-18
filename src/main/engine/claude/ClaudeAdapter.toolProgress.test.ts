/**
 * ClaudeAdapter 工具进度 / 工具摘要回归锚点（`tool_progress` / `tool_use_summary`）。
 *
 * 上游 schema（2.1.296 二进制）：
 *   tool_progress     { tool_use_id, tool_name, parent_tool_use_id|null,
 *                       elapsed_time_seconds:int, heartbeat?, subagent_retry?{...} }
 *   tool_use_summary  { summary, preceding_tool_use_ids[] }
 *
 * 纪律：删掉对应实现必须让本文件转红；断言钉**数量与精确字段**。
 * 直调 handleLine，不 spawn 子进程。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './ClaudeAdapter';

type Json = Record<string, unknown>;

type AdapterInternals = {
  handleLine(line: string): void;
  dispose(): Promise<void>;
  child: unknown;
  promptActive: boolean;
  turnId: number;
  turnDone: (() => void) | undefined;
  toolCallSeen: Set<string>;
  emittedToolIds: Set<string>;
  toolProgressSeen: Map<string, number>;
  toolSummarySeen: Set<string>;
};

const adapters: ClaudeAdapter[] = [];

function makeAdapter(opts: Partial<ClaudeAdapterOptions> = {}): {
  as: AdapterInternals;
  events: EngineEvent[];
} {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', ...opts }, (e) => events.push(e));
  adapters.push(adapter);
  return { as: adapter as unknown as AdapterInternals, events };
}

const line = (ev: Json): string => JSON.stringify(ev);

/** 手动 arm 回合（不经 prompt() 的真实 spawn）。 */
function armTurn(as: AdapterInternals): void {
  as.promptActive = true;
  if (as.turnId < 1) as.turnId = 1;
  as.turnDone = () => {
    as.turnDone = undefined;
    as.promptActive = false;
  };
}

/** 发一条主线程 tool_use（进入在途账 + 已发卡台账）。 */
function toolUse(as: AdapterInternals, id: string, name = 'Bash', input: Json = { command: 'npm test' }): void {
  as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }));
}

function toolResult(as: AdapterInternals, id: string): void {
  as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }));
}

const upserts = (events: EngineEvent[]): Array<Extract<EngineEvent, { type: 'tool.upsert' }>> =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    const as = adapter as unknown as AdapterInternals;
    as.child = undefined;
    await adapter.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('ClaudeAdapter tool_progress', () => {
  it('在途工具：elapsed_time_seconds → content.elapsedMs，且不改 status/title', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'tool-1');
    events.length = 0;

    as.handleLine(line({ type: 'tool_progress', tool_use_id: 'tool-1', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 12 }));

    const frames = upserts(events);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ toolCallId: 'tool-1', content: { elapsedMs: 12_000 } });
    expect(frames[0]!.status).toBeUndefined();
    expect(frames[0]!.title).toBeUndefined();
  });

  it('heartbeat / 同值重复帧不重绘（同秒只发一帧）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'tool-1');
    events.length = 0;

    const frame = { type: 'tool_progress', tool_use_id: 'tool-1', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 5 };
    as.handleLine(line({ ...frame, heartbeat: true }));
    as.handleLine(line(frame));
    as.handleLine(line(frame));

    expect(upserts(events)).toHaveLength(1);
    // 秒数继续增长 → 再发一帧（阈值 1s）。
    as.handleLine(line({ ...frame, elapsed_time_seconds: 6 }));
    expect(upserts(events)).toHaveLength(2);
  });

  it('未知 tool_use_id 一律丢弃（绝不凭空建 pending 卡）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    events.length = 0;

    as.handleLine(line({ type: 'tool_progress', tool_use_id: 'never-seen', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 9 }));

    expect(upserts(events)).toHaveLength(0);
  });

  it('已结束的工具（tool_result 已到）迟到进度被丢弃', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'tool-1');
    toolResult(as, 'tool-1');
    events.length = 0;

    as.handleLine(line({ type: 'tool_progress', tool_use_id: 'tool-1', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 30 }));

    expect(upserts(events)).toHaveLength(0);
  });

  it('后台任务跨回合仍更新耗时（prompt 起点清空 toolCallSeen 后靠 bgTaskToolUses 放行）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'bg-1', 'Bash', { command: 'sleep 60', run_in_background: true });
    // 模拟下一回合 prompt() 起点：在途前台账被清空，但后台任务仍在跑。
    as.toolCallSeen.clear();
    events.length = 0;

    as.handleLine(line({ type: 'tool_progress', tool_use_id: 'bg-1', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 20 }));

    const frames = upserts(events);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ toolCallId: 'bg-1', content: { elapsedMs: 20_000 } });
  });

  it('子代理内部工具的重试按 parent_tool_use_id 投到父卡（id 本身未发过卡）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'task-1', 'Task', { description: '审计', prompt: '审一审' });
    events.length = 0;

    as.handleLine(line({
      type: 'tool_progress',
      tool_use_id: 'inner-2',
      tool_name: 'Read',
      parent_tool_use_id: 'task-1',
      elapsed_time_seconds: 3,
      subagent_retry: { agent_id: 'a1', attempt: 3, max_retries: 5, retry_delay_ms: 8000 },
    }));

    const frames = upserts(events);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      toolCallId: 'task-1',
      content: { retry: { attempt: 3, maxRetries: 5, delayMs: 8000 } },
    });
    // 内部工具的 elapsed 绝不上父卡。
    expect(frames[0]!.content?.elapsedMs).toBeUndefined();
  });

  it('子代理内部工具：elapsed 不上父卡；subagent_retry 投到父卡（中性字段）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'task-1', 'Task', { description: '审计', prompt: '审一审' });
    events.length = 0;

    // 让内部工具 id 也在在途账里：否则删掉 parentId 路由块后，未知 id 守卫也会
    // 丢弃该帧，测试变成假绿（本用例要钉的是「路由」而不是「未知 id 丢弃」）。
    as.toolCallSeen.add('inner-1');
    // 内部工具进度（带 parent）→ 不产生顶层 elapsed 帧。
    as.handleLine(line({
      type: 'tool_progress',
      tool_use_id: 'inner-1',
      tool_name: 'Bash',
      parent_tool_use_id: 'task-1',
      elapsed_time_seconds: 40,
    }));
    expect(upserts(events)).toHaveLength(0);

    // 子代理模型调用重试 → 投到父卡，只带 retry。
    as.handleLine(line({
      type: 'tool_progress',
      tool_use_id: 'task-1',
      tool_name: 'Task',
      parent_tool_use_id: null,
      elapsed_time_seconds: 41,
      subagent_retry: { agent_id: 'a1', attempt: 2, max_retries: 5, retry_delay_ms: 4000, error_status: 529, error_category: 'overloaded' },
    }));

    const frames = upserts(events);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      toolCallId: 'task-1',
      content: { retry: { attempt: 2, maxRetries: 5, delayMs: 4000 } },
    });
  });

  it('★ 重试恢复：后续不带 subagent_retry 的帧显式清键（徽标不永久滞留）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'task-1', 'Task', { description: '审计', prompt: '审一审' });
    events.length = 0;

    as.handleLine(line({
      type: 'tool_progress',
      tool_use_id: 'task-1',
      tool_name: 'Task',
      parent_tool_use_id: null,
      elapsed_time_seconds: 10,
      subagent_retry: { attempt: 2, max_retries: 5, retry_delay_ms: 8000 },
    }));
    expect(upserts(events).at(-1)?.content?.retry).toMatchObject({ attempt: 2 });

    // 恢复后的下一帧（无 retry）：必须发一条带 `retry: undefined` 的清键帧。
    as.handleLine(line({
      type: 'tool_progress',
      tool_use_id: 'task-1',
      tool_name: 'Task',
      parent_tool_use_id: null,
      elapsed_time_seconds: 11,
    }));
    const cleared = upserts(events).at(-1)!;
    expect(cleared).toHaveProperty('content.retry', undefined);
    expect(cleared.content?.elapsedMs).toBe(11_000);

    // 已清过：同值重复帧不再重绘。
    const count = upserts(events).length;
    as.handleLine(line({
      type: 'tool_progress',
      tool_use_id: 'task-1',
      tool_name: 'Task',
      parent_tool_use_id: null,
      elapsed_time_seconds: 11,
    }));
    expect(upserts(events)).toHaveLength(count);
  });
});

describe('ClaudeAdapter tool_use_summary', () => {
  it('挂到 preceding_tool_use_ids 命中的最后一条卡上（content.groupSummary）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'tool-a', 'Read', { file_path: 'a.ts' });
    toolUse(as, 'tool-b', 'Read', { file_path: 'b.ts' });
    events.length = 0;

    as.handleLine(line({
      type: 'tool_use_summary',
      summary: '已定位登录态问题并补了两个回归用例',
      preceding_tool_use_ids: ['tool-a', 'tool-b', 'unknown-id'],
    }));

    const frames = upserts(events);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      toolCallId: 'tool-b',
      content: { groupSummary: '已定位登录态问题并补了两个回归用例' },
    });
    // 摘要绝不覆盖结果正文（content.text 不建键）。
    expect(frames[0]!.content?.text).toBeUndefined();
    expect(frames[0]!.status).toBeUndefined();
  });

  it('全部 id 都未发过卡 → 丢弃（不造卡）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    events.length = 0;

    as.handleLine(line({ type: 'tool_use_summary', summary: 'x', preceding_tool_use_ids: ['ghost-1', 'ghost-2'] }));

    expect(upserts(events)).toHaveLength(0);
  });

  it('同一摘要重发只消费一次', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'tool-a');
    events.length = 0;

    const frame = line({ type: 'tool_use_summary', summary: '同一句', preceding_tool_use_ids: ['tool-a'] });
    as.handleLine(frame);
    as.handleLine(frame);

    expect(upserts(events)).toHaveLength(1);
  });

  it('空摘要视为缺席（不发帧）', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    toolUse(as, 'tool-a');
    events.length = 0;

    as.handleLine(line({ type: 'tool_use_summary', summary: '   ', preceding_tool_use_ids: ['tool-a'] }));

    expect(upserts(events)).toHaveLength(0);
  });
});
