import { describe, expect, it } from 'vitest';
import {
  KNOWN_CLAUDE_CAPABILITIES,
  KNOWN_CLAUDE_TOOLS,
  KNOWN_TERMINAL_REASONS,
} from './claudeWire';
import { decodeClaudeWireResult } from './claudeWireDecoder';
import {
  CLAUDE_CAPABILITY_CATALOG,
  CLAUDE_CONTROL_REQUEST_CATALOG,
  CLAUDE_SYSTEM_SUBTYPE_CATALOG,
  CLAUDE_TERMINAL_REASON_CATALOG,
  CLAUDE_TOOL_CATALOG,
  CLAUDE_TOP_LEVEL_CATALOG,
  CLAUDE_USER_DIALOG_CATALOG,
} from './dialect';

describe('claude dialect catalogs and wire classification', () => {
  it('derives KNOWN_CLAUDE_* sets directly from dialect catalogs', () => {
    expect(KNOWN_CLAUDE_TOOLS).toEqual(new Set(CLAUDE_TOOL_CATALOG.listKnownTypes().handled));
    expect(KNOWN_CLAUDE_CAPABILITIES).toEqual(new Set(CLAUDE_CAPABILITY_CATALOG.listKnownTypes().handled));
    expect(KNOWN_TERMINAL_REASONS).toEqual(new Set(CLAUDE_TERMINAL_REASON_CATALOG.listKnownTypes().handled));
    expect(CLAUDE_CONTROL_REQUEST_CATALOG.isHandled('can_use_tool')).toBe(true);
    expect(CLAUDE_USER_DIALOG_CATALOG.isHandled('goal_proposal')).toBe(true);
    expect(CLAUDE_TOP_LEVEL_CATALOG.isHandled('result')).toBe(true);
    expect(CLAUDE_SYSTEM_SUBTYPE_CATALOG.isIgnored('thinking_tokens')).toBe(true);
  });

  it('surfaces safe-ignore, unknown, and parse-fail issues from decodeClaudeWireResult', () => {
    const ignoredSys = decodeClaudeWireResult(
      { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 10 },
      { turnId: 1 },
    );
    expect(ignoredSys.intents).toEqual([]);
    expect(ignoredSys.issues).toMatchObject([
      { kind: 'safe-ignore', engine: 'claude', detail: 'system:thinking_tokens', severity: 'info' },
    ]);

    const unknownTop = decodeClaudeWireResult({ type: 'brand_new_claude_frame' }, { turnId: 1 });
    expect(unknownTop.intents).toEqual([]);
    expect(unknownTop.issues).toMatchObject([
      { kind: 'unknown', engine: 'claude', detail: 'type:brand_new_claude_frame' },
    ]);

    const unknownSys = decodeClaudeWireResult({ type: 'system', subtype: 'brand_new_sub' }, { turnId: 1 });
    expect(unknownSys.issues).toMatchObject([
      { kind: 'unknown', engine: 'claude', detail: 'system:brand_new_sub' },
    ]);

    const parseFail = decodeClaudeWireResult('not-an-object', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([
      { kind: 'parse-fail', engine: 'claude', detail: 'invalid-claude-wire-record' },
    ]);
  });

  it('recognizes official Claude Code telemetry frames, system subtypes, and built-in tools without unknown drift', () => {
    for (const frameType of [
      'rate_limit_event',
      'auth_status',
      'keep_alive',
      'prompt_suggestion',
      'streamlined_text',
      'streamlined_tool_use_summary',
    ] as const) {
      expect(CLAUDE_TOP_LEVEL_CATALOG.isIgnored(frameType), frameType).toBe(true);
      const res = decodeClaudeWireResult({ type: frameType }, { turnId: 1 });
      expect(res.intents).toEqual([]);
      expect(res.issues).toMatchObject([
        { kind: 'safe-ignore', engine: 'claude', detail: `type:${frameType}`, severity: 'info' },
      ]);
    }

    for (const subtype of ['post_turn_summary', 'local_command_output', 'elicitation_complete', 'bridge_state'] as const) {
      expect(CLAUDE_SYSTEM_SUBTYPE_CATALOG.isIgnored(subtype), subtype).toBe(true);
      const res = decodeClaudeWireResult({ type: 'system', subtype }, { turnId: 1 });
      expect(res.issues).toMatchObject([
        { kind: 'safe-ignore', engine: 'claude', detail: `system:${subtype}`, severity: 'info' },
      ]);
    }

    for (const tool of ['Config', 'LSP', 'Sleep', 'TaskOutput', 'StructuredOutput'] as const) {
      expect(KNOWN_CLAUDE_TOOLS.has(tool), tool).toBe(true);
    }
  });
});
