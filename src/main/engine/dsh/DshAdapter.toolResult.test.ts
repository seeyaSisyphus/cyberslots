/**
 * dsh 工具卡对账回归（session-format v4 wire）—— 真实链路：原始 wire 帧经
 * `normalizeFollowItem` 归一化后直灌适配器，不打桩协议面。
 *
 * 事故：v4 把 tool/result 变成**一等工具消息**（callId 在 `message.toolCallId` /
 * `source.callId`，正文平铺在 `message.content[]`），旧解析只认 content[0] 的
 * ToolResultBlock → callId 恒空 → 适配器退回 `result-<turnId>` 建孤儿卡，调用卡
 * 永远停在 in_progress：卡面「Generating…」流光不落、工具组永不折叠成摘要、
 * 回合结束后成组挂在流里空转计时（实测一个回合 100+ 张卡全挂死）。
 *
 * 帧形取自 0.1.7-rc.2 真实会话抓取（`~/.dsh/sessions/<id>/session.v4.jsonl.zstd`）。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';
import type { ToolUpsertEvent } from '../toolCard';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
/** 原始 SessionWireEvent 帧（{type, seq, time, data}）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

interface Harness {
  events: EngineEvent[];
  feed: (frame: Record<string, unknown>) => void;
  setTurnId: (turnId: number) => void;
}

const adapters: DshAdapter[] = [];

function makeAdapter(): Harness {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new FakeDshHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    events,
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) seam.onEvent(evt);
    },
    setTurnId: (turnId) => seam.setTurnId(turnId),
  };
}

function upserts(events: EngineEvent[]): ToolUpsertEvent[] {
  return events.filter((e): e is ToolUpsertEvent => e.type === 'tool.upsert');
}

/** v4 结果帧（callId 只挂 message，content 是平铺 text 块）。 */
function resultFrame(seq: number, callId: string, text: string, isError = false, error?: Record<string, unknown>): Record<string, unknown> {
  return wire('tool/result', seq, {
    turn: 1,
    step: 1,
    ...(error ? { error } : {}),
    message: {
      id: `res-${seq}`,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text }],
      isError,
    },
  });
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
});

describe('dsh 兜底工具卡 id 唯一性（跨适配器代撞号回归）', () => {
  /** 无 callId 的 tool/call 帧（v4 之前的旧形态 / 异常缺字段）。 */
  function bareCall(seq: number, name: string): Record<string, unknown> {
    return wire('tool/call', seq, { turn: 1, step: 1, name, arguments: '{}' });
  }

  it('★ 两代适配器（局部 turnId 都从 1 起）的兜底卡 id 必须互异 —— 2026-10-02 事故同族', () => {
    // 旧实现 `call-<turnId>-<name>` / `result-<turnId>` 在代重建后逐字重号，
    // 而消息折叠只按 toolCallId 认卡 → 新卡被并进旧卡（正文看不到新卡）。
    const collect = (): string[] => {
      const h = makeAdapter();
      h.setTurnId(1); // 两代都从 1 起
      h.feed(wire('turn/start', 1, { turn: 1 }));
      h.feed(bareCall(2, 'pwsh'));
      h.feed(wire('tool/result', 3, { turn: 1, step: 1, message: { id: 'r-3', role: 'tool', content: [{ type: 'text', text: 'out' }] } }));
      return upserts(h.events).map((c) => c.toolCallId);
    };
    const a = collect();
    const b = collect();
    expect(a.length).toBeGreaterThan(0);
    expect(a.every((id) => /^(call|result)-/.test(id))).toBe(true);
    for (const id of a) expect(b).not.toContain(id); // 跨代不得重号
  });

  it('兜底 id 不与旧形态同名（call-<数字>-<name> / result-<数字> 不再出现）', () => {
    const h = makeAdapter();
    h.setTurnId(7);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(bareCall(2, 'pwsh'));
    h.feed(wire('tool/result', 3, { turn: 1, step: 1, message: { id: 'r-3', role: 'tool', content: [{ type: 'text', text: 'out' }] } }));
    const ids = upserts(h.events).map((c) => c.toolCallId);
    for (const id of ids) {
      expect(id).not.toMatch(/^call-\d+-/);
      expect(id).not.toMatch(/^result-\d+$/);
    }
  });
});
describe('dsh 工具卡对账（session-format v4）', () => {
  const callId = 'call_00_ET_fYz3C4EUqLQzvSKFAHjl2282';

  it('★ tool/result 与 tool/call 同 id 收卡：一张卡、终态 completed，无 result-<turnId> 孤儿卡', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, { turn: 1, step: 1, callId, name: 'edit', arguments: '{"file_path":"src/renderer/src/components/Sidebar.tsx"}' }));
    h.feed(resultFrame(3, callId, 'The file has been updated.'));

    const cards = upserts(h.events);
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'completed']);
    // 单一身份 = 调用卡被结果帧就地收掉；身份分裂即孤儿卡（旧事故的指纹）。
    expect(new Set(cards.map((c) => c.toolCallId))).toEqual(new Set([callId]));
    expect(cards.every((c) => !c.toolCallId.startsWith('result-'))).toBe(true);
    expect(cards[1]?.content?.text).toBe('The file has been updated.');
    expect(cards[0]?.toolKind).toBe('edit');
  });

  it('多张卡各自按 callId 收卡（同回合不再退化成一张 result-<turnId>）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, { turn: 1, step: 1, callId: 'call-a', name: 'pwsh', arguments: '{"command":"echo a"}' }));
    h.feed(wire('tool/call', 3, { turn: 1, step: 2, callId: 'call-b', name: 'read', arguments: '{"file_path":"a.ts"}' }));
    h.feed(resultFrame(4, 'call-a', 'a'));
    h.feed(resultFrame(5, 'call-b', 'b'));

    const settled = upserts(h.events).filter((c) => c.status === 'completed');
    expect(settled.map((c) => c.toolCallId)).toEqual(['call-a', 'call-b']);
    expect(new Set(upserts(h.events).map((c) => c.toolCallId))).toEqual(new Set(['call-a', 'call-b']));
  });

  it('失败结果判 failed（message.isError），中断补偿同样落失败终态', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, { turn: 1, step: 1, callId: 'call-x', name: 'pwsh', arguments: '{}' }));
    h.feed(resultFrame(3, 'call-x', 'boom', true));
    h.feed(wire('tool/call', 4, { turn: 1, step: 2, callId: 'call-y', name: 'pwsh', arguments: '{}' }));
    h.feed(resultFrame(5, 'call-y', 'Error: tool call aborted before dispatch', true, { name: 'AbortError', code: 'TOOL_ABORTED_BEFORE_DISPATCH' }));

    const failed = upserts(h.events).filter((c) => c.status === 'failed');
    expect(failed.map((c) => c.toolCallId)).toEqual(['call-x', 'call-y']);
  });

  it('★ 终态纯文本结果合并开卡 diff/locations（PendingToolCards）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(
      wire('tool/call', 2, {
        turn: 1,
        step: 1,
        callId: 'call-edit-merge',
        name: 'edit',
        arguments: JSON.stringify({
          file_path: 'src/a.ts',
          old_string: 'old',
          new_string: 'new',
        }),
      }),
    );
    // 结果帧只有纯文本：开卡的结构化 diff/locations 必须由台账合并进终态卡。
    h.feed(resultFrame(3, 'call-edit-merge', 'updated'));

    const cards = upserts(h.events).filter((c) => c.toolCallId === 'call-edit-merge');
    expect(cards.map((c) => c.status)).toEqual(['in_progress', 'completed']);
    expect(cards[1]?.content?.text).toBe('updated');
    expect(cards[1]?.content?.diff).toEqual({ path: 'src/a.ts', oldText: 'old', newText: 'new' });
    expect(cards[1]?.locations).toEqual(['src/a.ts']);
  });

  it('★ apply_patch 的 presentationMeta.diffs → content.diff（首份）+ locations（全部路径）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(
      wire('tool/call', 2, {
        turn: 1,
        step: 1,
        callId: 'call-p',
        name: 'apply_patch',
        arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: a.ts\n*** End Patch' }),
      }),
    );
    h.feed(
      wire('tool/result', 3, {
        turn: 1,
        step: 1,
        meta: {
          diffs: [
            { path: 'a.ts', oldText: 'old', newText: 'new' },
            { path: 'b.ts', oldText: 'x', newText: 'y' },
          ],
          stopped: false,
        },
        message: {
          id: 'res-3',
          role: 'tool',
          source: { kind: 'tool', callId: 'call-p' },
          toolCallId: 'call-p',
          content: [{ type: 'text', text: 'applied' }],
        },
      }),
    );
    const settled = upserts(h.events).find((c) => c.toolCallId === 'call-p' && c.status === 'completed');
    expect(settled?.content?.diff).toEqual({ path: 'a.ts', oldText: 'old', newText: 'new' });
    // 全部路径进 locations → 变更归因（fileMutationRisk 的 mutationPathsForEvent）能逐文件认领。
    expect(settled?.locations).toEqual(['a.ts', 'b.ts']);
  });

  it('实时 tool/result 正文超过 20,000 字符且边界含代理对 emoji 时全文保真不截断', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, { turn: 1, step: 1, callId: 'call-long', name: 'bash', arguments: '{"command":"cat big"}' }));
    const longOut = `${'x'.repeat(19_999)}🚀${'y'.repeat(500)}`;
    h.feed(resultFrame(3, 'call-long', longOut));
    const settled = upserts(h.events).find((c) => c.toolCallId === 'call-long' && c.status === 'completed');
    expect(settled?.content?.text).toBe(longOut);
    expect(settled?.content?.text?.length).toBe(longOut.length);
  });
});
