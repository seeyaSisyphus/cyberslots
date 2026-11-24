/**
 * ClaudeAdapter 2.1.311 / 2.1.329 / 2.1.331 init 运行时面 + ToolSearch/tool_reference 回归。
 *
 * 覆盖：
 *  ① `init.tools` 出现 ToolSearch/DeferredToolPlaceholder、`init.capabilities` 出现
 *     2.1.311 / 2.1.329 / 2.1.331 新增能力位时**不得**再打 `surface:` 漂移审计；
 *  ② ToolSearch 的 `tool_reference` 结果块必须被归一成可读文本（工具名），
 *     否则通用卡只剩文字前缀、用户看不到加载了哪些工具。
 *
 * 纪律：删掉已知集补齐 / extractResultText 的 tool_reference 分支，本文件转红。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './ClaudeAdapter';
import { compatAudit } from '../compatAudit';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

interface Harness {
  session: FakeClaudeSession;
  adapter: ClaudeAdapter;
  events: EngineEvent[];
  handleLine(line: string): void;
  startTurn(): Promise<void>;
}

const sessions: FakeClaudeSession[] = [];

function makeAdapter(opts: Partial<ClaudeAdapterOptions> = {}): Harness {
  const session = createFakeClaudeSession(opts);
  sessions.push(session);
  return {
    session,
    adapter: session.adapter,
    events: session.events,
    handleLine: (raw) => session.adapter.ingestStreamLine(raw),
    startTurn: async () => {
      void session.adapter.prompt('go');
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

const line = (ev: Json): string => JSON.stringify(ev);

/** Claude Code 2.1.329 `system/init.capabilities` 相比 2.1.311 新增的 8 个能力位。 */
const CLAUDE_2_1_329_NEW_CAPABILITIES = [
  'ask_user_question_unanswered_v1',
  'mcp_call_check_permissions_v1',
  'voice_call_talk_line_v1',
  'withdrawn_files_note_v2',
  'ui_pane_widget_v1',
  'reload_plugins_refuse_if_busy_v1',
  'get_usage_detached_v1',
  'silent_resend_files_v1',
] as const;

/**
 * Claude Code 2.1.331 `system/init.capabilities` 相比 2.1.329 再新增的 2 个能力位
 * （2.1.331 真机 init 实测；2.1.329 已有 8 位见上一组）。
 */
const CLAUDE_2_1_331_NEW_CAPABILITIES = [
  'mcp_call_soft_error_result_v1',
  'withdrawn_tools_v1',
] as const;

const recordedDetails = (): string[] =>
  vi.mocked(compatAudit.record).mock.calls.map((c) => String(c[2]));

beforeEach(() => {
  vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('ClaudeAdapter 2.1.311 / 2.1.329 / 2.1.331 init 运行时面', () => {
  it('ToolSearch / DeferredToolPlaceholder 与 2.1.311 新能力位不再触发 surface 漂移', async () => {
    const as = makeAdapter();
    await as.startTurn();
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
    const details = recordedDetails();
    expect(details.filter((d) => d.startsWith('surface:'))).toEqual([]);
  });

  it('2.1.329 真实 init 的新增能力位已登记，8 条 surface 漂移全部消失', async () => {
    const as = makeAdapter();
    await as.startTurn();
    as.handleLine(line({
      type: 'system',
      subtype: 'init',
      session_id: 's-init-2-1-329',
      cwd: '.',
      permissionMode: 'default',
      tools: ['Bash', 'ToolSearch', 'DeferredToolPlaceholder'],
      capabilities: [
        'msg_lifecycle_v1',
        'interrupt_requeue_taken_v1',
        'lifecycle_wakeup_source_v1',
        'mcp_call_result_not_for_model_v1',
        'ui_surface_v1',
        ...CLAUDE_2_1_329_NEW_CAPABILITIES,
      ],
    }));
    const details = recordedDetails();
    for (const cap of CLAUDE_2_1_329_NEW_CAPABILITIES) {
      expect(details).not.toContain(`surface:init.capabilities:+${cap}`);
    }
    expect(details.filter((d) => d.startsWith('surface:'))).toEqual([]);
  });

  it('2.1.331 真实 init 的 2 个新增能力位已登记，不再产生 surface 漂移', async () => {
    const as = makeAdapter();
    await as.startTurn();
    as.handleLine(line({
      type: 'system',
      subtype: 'init',
      session_id: 's-init-2-1-331',
      cwd: '.',
      permissionMode: 'default',
      tools: ['Bash', 'ToolSearch', 'DeferredToolPlaceholder'],
      capabilities: [
        'msg_lifecycle_v1',
        'ui_surface_v1',
        ...CLAUDE_2_1_329_NEW_CAPABILITIES,
        ...CLAUDE_2_1_331_NEW_CAPABILITIES,
      ],
    }));
    const details = recordedDetails();
    for (const cap of CLAUDE_2_1_331_NEW_CAPABILITIES) {
      expect(details).not.toContain(`surface:init.capabilities:+${cap}`);
    }
    expect(details.filter((d) => d.startsWith('surface:'))).toEqual([]);
  });

  it('tool_reference 结果块归一成可读工具名（ToolSearch 卡不再只剩前缀）', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn();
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

  it('反向对照：真正未知的工具仍会留下 surface 审计（证明上一用例不是假绿）', async () => {
    const as = makeAdapter();
    await as.startTurn();
    as.handleLine(line({
      type: 'system',
      subtype: 'init',
      session_id: 's-init-unknown',
      cwd: '.',
      permissionMode: 'default',
      tools: ['Bash', 'FutureToolX'],
      capabilities: ['msg_lifecycle_v1'],
    }));
    const details = recordedDetails();
    expect(details).toContain('surface:init.tools:+FutureToolX');
  });

  it('反向对照：真正未知的能力位仍会留下 surface 审计', async () => {
    const as = makeAdapter();
    await as.startTurn();
    as.handleLine(line({
      type: 'system',
      subtype: 'init',
      session_id: 's-init-unknown-cap',
      cwd: '.',
      permissionMode: 'default',
      tools: ['Bash'],
      capabilities: ['msg_lifecycle_v1', 'future_capability_v9'],
    }));
    const details = recordedDetails();
    expect(details).toContain('surface:init.capabilities:+future_capability_v9');
  });
});
