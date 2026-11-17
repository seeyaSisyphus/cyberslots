import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  return `${raw}/cs-dsh-changes-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import type { EngineEvent, PermissionMode } from '@shared/types';

import { ChangeTracker } from '../changeTracker';
import { editReceiptFor } from '../fileMutationRisk';
import type { ToolUpsertEvent } from '../toolCard';
import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
const adapters: DshAdapter[] = [];

function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

function resultFrame(seq: number, callId: string): Record<string, unknown> {
  return wire('tool/result', seq, {
    turn: 1,
    step: 1,
    message: {
      id: `res-${seq}`,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    },
  });
}

function makeAdapter(cwd: string, sessionId: string) {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId, cwd, modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new FakeDshHost(),
    (event) => events.push(event),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    events,
    feed: (frame: Record<string, unknown>) => {
      const event = normalizeFollowItem(sessionId, frame);
      if (event) seam.onEvent(event);
    },
  };
}

function upserts(events: EngineEvent[]): ToolUpsertEvent[] {
  return events.filter((event): event is ToolUpsertEvent => event.type === 'tool.upsert');
}

function trackEdit(tracker: ChangeTracker, sessionId: string, root: string, card: ToolUpsertEvent): void {
  const paths = new Set(card.locations ?? []);
  if (card.content?.diff?.path) paths.add(card.content.diff.path);
  const receipt = editReceiptFor(card);
  for (const path of paths) {
    tracker.noteEdit(sessionId, path, root, {
      toolCallId: card.toolCallId,
      status: card.status,
      ...(receipt ? { receipt } : {}),
    });
  }
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
});

afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

describe('DSH 文件变更归因', () => {
  it('edit wire 恢复 E2 路径与内容回执，实际写入进入 ShadowGit 清单', async () => {
    const sessionId = 'dsh-edit';
    const root = join(userData, 'edit-root');
    const path = join(root, 'intro.md');
    write(path, '# before\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sessionId, root);
    const h = makeAdapter(root, sessionId);
    const callId = 'call-edit';
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, {
      turn: 1,
      step: 1,
      callId,
      name: 'edit',
      arguments: JSON.stringify({ file_path: 'intro.md', old_string: '# before', new_string: '# after' }),
    }));

    const card = upserts(h.events)[0]!;
    expect(card.toolKind).toBe('edit');
    expect(card.locations).toEqual(['intro.md']);
    expect(card.content?.diff).toMatchObject({ path: 'intro.md', oldText: '# before', newText: '# after' });
    expect(editReceiptFor(card)).toMatchObject({ kind: 'replace', path: 'intro.md' });
    trackEdit(tracker, sessionId, root, card);
    write(path, '# after\n');
    h.feed(resultFrame(3, callId));
    tracker.noteToolTerminal(sessionId, callId, 'completed');
    await tracker.scanTurnEnd(sessionId, root);

    const entries = await tracker.list(sessionId, root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path, status: 'modified', adds: 1, dels: 1, confidence: 'confirmed', verified: true });
  });

  it('write wire 的整文件回执覆盖新建文件', async () => {
    const sessionId = 'dsh-write';
    const root = join(userData, 'write-root');
    mkdirSync(root, { recursive: true });
    const path = join(root, 'src', 'answer.ts');
    const content = 'export const answer = 42;\n';
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sessionId, root);
    const h = makeAdapter(root, sessionId);
    const callId = 'call-write';
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, {
      turn: 1,
      step: 1,
      callId,
      name: 'write',
      arguments: JSON.stringify({ file_path: 'src/answer.ts', content }),
    }));

    const card = upserts(h.events)[0]!;
    expect(card.locations).toEqual(['src/answer.ts']);
    expect(card.content?.diff).toMatchObject({ path: 'src/answer.ts', newText: content });
    expect(editReceiptFor(card)).toMatchObject({ kind: 'full', newText: content });
    trackEdit(tracker, sessionId, root, card);
    write(path, content);
    h.feed(resultFrame(3, callId));
    tracker.noteToolTerminal(sessionId, callId, 'completed');
    await tracker.scanTurnEnd(sessionId, root);

    const entries = await tracker.list(sessionId, root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path, status: 'added', adds: 1, dels: 0, confidence: 'confirmed', verified: true });
  });

  it('write 空内容仍保留空串回执', () => {
    const root = join(userData, 'write-empty-root');
    const h = makeAdapter(root, 'dsh-write-empty');
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, {
      turn: 1,
      step: 1,
      callId: 'call-write-empty',
      name: 'write',
      arguments: JSON.stringify({ file_path: 'empty.txt', content: '' }),
    }));

    const card = upserts(h.events)[0]!;
    expect(card.content?.diff?.newText).toBe('');
    expect(editReceiptFor(card)).toMatchObject({ kind: 'full', newText: '' });
  });

  it('replace_all 只直报路径，不伪造单点替换回执', () => {
    const root = join(userData, 'replace-all-root');
    const h = makeAdapter(root, 'dsh-replace-all');
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, {
      turn: 1,
      step: 1,
      callId: 'call-replace-all',
      name: 'edit',
      arguments: JSON.stringify({ file_path: 'a.txt', old_string: 'x', new_string: 'y', replace_all: true }),
    }));

    const card = upserts(h.events)[0]!;
    expect(card.locations).toEqual(['a.txt']);
    expect(card.content?.diff).toEqual({ path: 'a.txt' });
    expect(editReceiptFor(card)).toBeUndefined();
  });

  it('str_replace_editor 区分 create、str_replace、insert 与只读 view', () => {
    const root = join(userData, 'editor-root');
    const h = makeAdapter(root, 'dsh-editor');
    h.feed(wire('turn/start', 1, { turn: 1 }));
    const calls = [
      { callId: 'create', command: 'create', file_text: 'new\n' },
      { callId: 'replace', command: 'str_replace', old_str: 'old', new_str: 'new' },
      { callId: 'insert', command: 'insert', insert_line: 1, new_str: 'next' },
      { callId: 'view', command: 'view' },
    ];
    for (const [index, call] of calls.entries()) {
      h.feed(wire('tool/call', index + 2, {
        turn: 1,
        step: 1,
        callId: call.callId,
        name: 'str_replace_editor',
        arguments: JSON.stringify({ ...call, path: `${root}/a.txt` }),
      }));
    }

    const cards = upserts(h.events);
    expect(cards).toHaveLength(4);
    expect(cards[0]).toMatchObject({ toolKind: 'edit', locations: [`${root}/a.txt`], content: { diff: { path: `${root}/a.txt`, newText: 'new\n' } } });
    expect(cards[1]).toMatchObject({ toolKind: 'edit', locations: [`${root}/a.txt`], content: { diff: { path: `${root}/a.txt`, oldText: 'old', newText: 'new' } } });
    expect(cards[2]).toMatchObject({ toolKind: 'edit', locations: [`${root}/a.txt`] });
    expect(cards[2]?.content?.diff).toBeUndefined();
    expect(cards[3]?.toolKind).toBe('read');
    expect(cards[3]?.locations).toEqual([`${root}/a.txt`]);
    expect(cards[3]?.content?.diff).toBeUndefined();
    expect(editReceiptFor(cards[0]!)).toBeUndefined();
    expect(editReceiptFor(cards[1]!)).toMatchObject({ kind: 'replace', oldText: 'old', newText: 'new' });
    expect(editReceiptFor(cards[2]!)).toBeUndefined();
  });

  it('read 与畸形 edit 参数不把路径猜成写盘证据', () => {
    const root = join(userData, 'readonly-root');
    const h = makeAdapter(root, 'dsh-readonly');
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('tool/call', 2, {
      turn: 1,
      step: 1,
      callId: 'call-read',
      name: 'read',
      arguments: JSON.stringify({ file_path: 'a.txt' }),
    }));
    h.feed(wire('tool/call', 3, {
      turn: 1,
      step: 1,
      callId: 'call-malformed',
      name: 'edit',
      arguments: '{',
    }));

    const cards = upserts(h.events);
    expect(cards[0]?.toolKind).toBe('read');
    expect(cards[0]?.locations).toBeUndefined();
    expect(cards[0]?.content?.diff).toBeUndefined();
    expect(cards[1]?.toolKind).toBe('edit');
    expect(cards[1]?.locations).toBeUndefined();
    expect(cards[1]?.content?.diff).toBeUndefined();
  });
});
