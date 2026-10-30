/**
 * ClaudeAdapter 2.1.311 init 运行时面 + ToolSearch/tool_reference 回归。
 *
 * 覆盖：
 *  ① `init.tools` 出现 ToolSearch/DeferredToolPlaceholder、`init.capabilities` 出现
 *     2.1.311 新增能力位时**不得**再打 `surface:` 漂移审计；
 *  ② ToolSearch 的 `tool_reference` 结果块必须被归一成可读文本（工具名），
 *     否则通用卡只剩文字前缀、用户看不到加载了哪些工具。
 *
 * 纪律：删掉已知集补齐 / extractResultText 的 tool_reference 分支，本文件转红。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './ClaudeAdapter';
import { compatAudit } from '../compatAudit';

type Json = Record<string, unknown>;

type AdapterInternals = {
  handleLine(line: string): void;
  turnId: number;
};

const adapters: ClaudeAdapter[] = [];

function makeAdapter(opts: Partial<ClaudeAdapterOptions> = {}): {
  adapter: ClaudeAdapter;
  as: AdapterInternals;
  events: EngineEvent[];
} {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', ...opts }, (e) => events.push(e));
  adapters.push(adapter);
  return { adapter, as: adapter as unknown as AdapterInternals, events };
}

const line = (ev: Json): string => JSON.stringify(ev);

beforeEach(() => {
  vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    const as = adapter as unknown as { child?: unknown };
    as.child = undefined;
    await adapter.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('ClaudeAdapter 2.1.311 init 运行时面', () => {
  it('ToolSearch / DeferredToolPlaceholder 与 2.1.311 新能力位不再触发 surface 漂移', () => {
    const { as } = makeAdapter();
    as.turnId = 1;
    as.handleLine(line({
      type: 'system',
      subtype: 'init',
      session_id: 's-init',
      cwd: '.',
      permissionMode: 'default',
      tools: ['Bash', 'ToolSearch', 'DeferredToolPlaceholder', 'mcp__cyberslots-browser__click'],
      capabilities: [
        'msg_lifecycle_v1',
        'interrupt_requeue_taken_v1',
        'lifecycle_wakeup_source_v1',
        'mcp_call_result_not_for_model_v1',
      ],
      slash_commands: ['goal'],
    }));
    const details = vi.mocked(compatAudit.record).mock.calls.map((c) => String(c[2]));
    expect(details.filter((d) => d.startsWith('surface:'))).toEqual([]);
  });

  it('tool_reference 结果块归一成可读工具名（ToolSearch 卡不再只剩前缀）', () => {
    const { as, events } = makeAdapter();
    as.turnId = 1;
    as.handleLine(line({
      type: 'assistant',
      message: {
        id: 'm-tools',
        content: [{ type: 'tool_use', id: 't-search', name: 'ToolSearch', input: { query: 'browser' } }],
      },
    }));
    as.handleLine(line({
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 't-search',
          content: [
            { type: 'text', text: 'Found 1 tool' },
            { type: 'tool_reference', tool_name: 'mcp__cyberslots-browser__click' },
          ],
        }],
      },
    }));

    const done = events.find(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === 't-search' && e.status === 'completed',
    );
    expect(done).toBeDefined();
    expect(done!.content?.text).toContain('Found 1 tool');
    expect(done!.content?.text).toContain('mcp__cyberslots-browser__click');
  });

  it('反向对照：真正未知的工具仍会留下 surface 审计（证明上一用例不是假绿）', () => {
    const { as } = makeAdapter();
    as.turnId = 1;
    as.handleLine(line({
      type: 'system',
      subtype: 'init',
      session_id: 's-init-unknown',
      cwd: '.',
      permissionMode: 'default',
      tools: ['Bash', 'FutureToolX'],
      capabilities: ['msg_lifecycle_v1'],
    }));
    const details = vi.mocked(compatAudit.record).mock.calls.map((c) => String(c[2]));
    expect(details).toContain('surface:init.tools:+FutureToolX');
  });
});
