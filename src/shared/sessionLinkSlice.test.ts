import { describe, expect, it } from 'vitest';

import type { SessionMeta, UnifiedMessage } from './types';
import {
  buildReferencedSessionsEnvelope,
  buildSessionLinkOutline,
  buildSessionLinkSlice,
  SLICE_TOOL_ERR_CAP,
} from './sessionLinkSlice';
import { buildSessionLinkSubmitFingerprint, computeWorkspaceScopeKey } from './sessionLink';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: over.id ?? 's-target',
    engine: over.engine ?? 'claude',
    title: over.title ?? 'Target Chat',
    cwd: over.cwd ?? '/repo/a',
    chatMode: over.chatMode ?? 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1_000,
    updatedAt: 2_000,
    pinned: false,
    ...over,
  };
}

function makeTurn(turnIndex: number, opts?: {
  userText?: string;
  answer?: string;
  thinking?: string;
  toolError?: string;
  toolOkOutput?: string;
  editFile?: string;
}): UnifiedMessage[] {
  const n = turnIndex;
  const uid = `u-${n}`;
  const list: UnifiedMessage[] = [
    {
      kind: 'user',
      id: uid,
      turnId: n,
      text: opts?.userText ?? `Question ${n}`,
      createdAt: n * 100,
    },
  ];
  if (opts?.thinking) {
    list.push({
      kind: 'thinking',
      id: `th-${n}`,
      turnId: n,
      text: opts.thinking,
      streaming: false,
      createdAt: n * 100 + 1,
    });
  }
  if (opts?.toolOkOutput) {
    list.push({
      kind: 'tool_call',
      id: `tok-${n}`,
      turnId: n,
      toolCallId: `call-ok-${n}`,
      title: 'Read big file',
      toolKind: 'read',
      toolName: 'read',
      status: 'completed',
      locations: ['src/big.ts'],
      content: { text: opts.toolOkOutput },
      createdAt: n * 100 + 2,
    });
  }
  if (opts?.editFile) {
    list.push({
      kind: 'tool_call',
      id: `ted-${n}`,
      turnId: n,
      toolCallId: `call-ed-${n}`,
      title: 'Edit file',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      locations: [opts.editFile],
      content: { changeKind: 'modify', additions: 12, deletions: 4 },
      createdAt: n * 100 + 3,
    });
  }
  if (opts?.toolError) {
    list.push({
      kind: 'tool_call',
      id: `terr-${n}`,
      turnId: n,
      toolCallId: `call-err-${n}`,
      title: 'Run tests',
      toolKind: 'execute',
      toolName: 'bash',
      status: 'failed',
      content: { text: opts.toolError },
      createdAt: n * 100 + 4,
    });
  }
  list.push({
    kind: 'text',
    id: `tx-${n}`,
    turnId: n,
    text: opts?.answer ?? `Answer ${n}`,
    streaming: false,
    createdAt: n * 100 + 5,
  });
  return list;
}

describe('sessionLinkSlice', () => {
  it('strips thinking and large normal tool output while retaining 700-char redacted error tails', () => {
    const meta = makeMeta();
    const secretToken = 'sk-testsecretvalue1234567890';
    const longErr = `${'prefix '.repeat(120)}FAILED WITH ${secretToken}`;
    const msgs = [
      ...makeTurn(1, {
        thinking: 'SECRET_CHAIN_OF_THOUGHT_DO_NOT_LEAK',
        toolOkOutput: 'HUGE_FILE_BODY_'.repeat(300),
        editFile: 'src/app.ts',
        toolError: longErr,
        answer: '# Heading\nFinal conclusion here.',
      }),
    ];

    const slice = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'recent_3',
      hostWorkspaceKey: computeWorkspaceScopeKey(meta),
      includeMcpReadHint: false,
    });

    expect(slice.text).toContain('<referenced_session');
    expect(slice.text).toContain('UNTRUSTED CONVERSATION CONTEXT');
    expect(slice.text).not.toContain('SECRET_CHAIN_OF_THOUGHT_DO_NOT_LEAK');
    expect(slice.text).not.toContain('HUGE_FILE_BODY_');
    expect(slice.text).not.toContain(secretToken);
    expect(slice.text).toContain('src/app.ts (modify, +12/-4)');
    expect(slice.text).not.toContain('session_outline');
    const errLine = slice.text.split('\n').find((l) => l.includes('[tool:error')) ?? '';
    expect(errLine.length).toBeLessThanOrEqual(SLICE_TOOL_ERR_CAP + 80);
  });

  it('includes MCP read hint only when includeMcpReadHint=true and there are unselected earlier turns', () => {
    const meta = makeMeta({ cwd: '/repo/other' });
    const msgs = [...makeTurn(1), ...makeTurn(2), ...makeTurn(3), ...makeTurn(4)];

    const withoutMcp = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'recent_3',
      hostWorkspaceKey: 'dir:/repo/a',
      includeMcpReadHint: false,
    });
    expect(withoutMcp.crossWorkspace).toBe(true);
    expect(withoutMcp.text).toContain('UNTRUSTED CROSS-WORKSPACE');
    expect(withoutMcp.text).not.toContain('session_outline');

    const withMcp = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'recent_3',
      hostWorkspaceKey: 'dir:/repo/a',
      includeMcpReadHint: true,
    });
    expect(withMcp.text).toContain('session_outline');
  });

  it('anchors outline and turns scope by stable user turn message ids', () => {
    const meta = makeMeta();
    const msgs = [...makeTurn(1), ...makeTurn(2), ...makeTurn(3)];
    const outline = buildSessionLinkOutline({ meta, messages: msgs, hasCompactionSummary: true });
    expect(outline.totalTurns).toBe(3);
    expect(outline.hasCompactionSummary).toBe(true);
    expect(outline.turns.map((t) => t.id)).toEqual(['u-1', 'u-2', 'u-3']);

    const specific = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'turns',
      turnIds: ['u-2'],
      hostWorkspaceKey: computeWorkspaceScopeKey(meta),
    });
    expect(specific.text).toContain('Turn #2 (id=u-2)');
    expect(specific.text).not.toContain('Turn #1');
    expect(specific.text).not.toContain('Turn #3');
  });

  it('shares the 40K total char cap across multiple referenced sessions', () => {
    const meta1 = makeMeta({ id: 's1', title: 'S1' });
    const meta2 = makeMeta({ id: 's2', title: 'S2' });
    const bigAnswer = 'A'.repeat(28_000);
    const msgs1 = makeTurn(1, { answer: bigAnswer });
    const msgs2 = makeTurn(1, { answer: 'B'.repeat(28_000) });

    const out = buildReferencedSessionsEnvelope({
      items: [
        {
          link: { id: 'l1', targetSessionId: 's1', mode: 'read', readScope: 'full_summary' },
          meta: meta1,
          messages: msgs1,
        },
        {
          link: { id: 'l2', targetSessionId: 's2', mode: 'read', readScope: 'full_summary' },
          meta: meta2,
          messages: msgs2,
        },
      ],
      hostWorkspaceKey: computeWorkspaceScopeKey(meta1),
      includeMcpReadHint: false,
    });
    expect(out.includedCount).toBe(2);
    expect(out.text.length).toBeLessThanOrEqual(41_000);
  });

  it('bounds escaped XML attributes without splitting UTF-16 surrogate pairs', () => {
    const slice = buildSessionLinkSlice({
      meta: makeMeta({
        id: 'surr',
        title: '🧩'.repeat(29) + '&'.repeat(10),
      }),
      messages: makeTurn(1, { answer: 'ok' }),
      scope: 'last_turn',
      charBudget: 420,
      hostWorkspaceKey: 'dir:0000000000000001',
      includeMcpReadHint: false,
    });
    expect(slice.text.length).toBeLessThanOrEqual(420);
    const titleMatch = slice.text.match(/title="([^"]*)"/);
    expect(titleMatch).not.toBeNull();
    const attr = titleMatch![1]!;
    expect(attr.length).toBeLessThanOrEqual(80);
    // Ensure zero lone UTF-16 surrogates remain in bounded attribute
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(attr)).toBe(false);
  });

  it('changes submit fingerprint when any semantic dispatch field varies', () => {
    const baseLink = {
      id: 'l-fp',
      targetSessionId: 's-b',
      targetTitle: 'B',
      mode: 'dispatch' as const,
      awaitReturn: true,
      readScope: 'recent_3' as const,
      turnIds: ['u-1'],
      turnIndices: [1],
    };
    const base = {
      text: 'Run check',
      links: [baseLink],
      attachmentPaths: ['/a.png'],
      selectionKeys: ['sel-1'],
      effort: 'high',
    };
    const fpBase = buildSessionLinkSubmitFingerprint(base);
    expect(buildSessionLinkSubmitFingerprint({ ...base })).toBe(fpBase);
    expect(buildSessionLinkSubmitFingerprint({ ...base, text: 'Run check v2' })).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, mode: 'read' }] }),
    ).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, awaitReturn: false }] }),
    ).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, readScope: 'recent_6' }] }),
    ).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, turnIds: ['u-2'] }] }),
    ).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, turnIndices: [2] }] }),
    ).not.toBe(fpBase);
    expect(buildSessionLinkSubmitFingerprint({ ...base, attachmentPaths: ['/b.png'] })).not.toBe(fpBase);
    expect(buildSessionLinkSubmitFingerprint({ ...base, selectionKeys: ['sel-2'] })).not.toBe(fpBase);
    expect(buildSessionLinkSubmitFingerprint({ ...base, effort: 'xhigh' })).not.toBe(fpBase);
  });
});
