import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  return `${raw}/cs-omp-changes-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import type { EngineEvent, UnifiedMessage } from '@shared/types';
import { foldMessages } from '@shared/messageFold';

import { ChangeTracker } from '../changeTracker';
import { editReceiptFor } from '../fileMutationRisk';
import type { ToolUpsertEvent } from '../toolCard';
import {
  createFakeOmpSession,
  type FakeOmpSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { OmpFrame } from './rpcTransport';

const sessions: FakeOmpSession[] = [];

async function makeAdapter(cwd: string) {
  const session = createFakeOmpSession({ cwd });
  sessions.push(session);
  await session.start();
  return {
    events: session.events,
    feed: (frame: OmpFrame) => {
      session.emitFrame(frame);
    },
  };
}

function upserts(events: EngineEvent[], toolCallId: string): ToolUpsertEvent[] {
  return events.filter((event): event is ToolUpsertEvent => event.type === 'tool.upsert' && event.toolCallId === toolCallId);
}

function trackCard(tracker: ChangeTracker, sessionId: string, root: string, card: ToolUpsertEvent): void {
  if (card.toolKind !== 'edit') return;
  const paths = new Set(card.locations ?? []);
  if (card.content?.diff?.path) paths.add(card.content.diff.path);
  if (paths.size === 0 && card.status !== 'failed' && card.status !== 'canceled') {
    tracker.noteOpaqueWrite(sessionId);
  }
  const receipt = editReceiptFor(card);
  for (const path of paths) {
    tracker.noteEdit(sessionId, path, root, {
      toolCallId: card.toolCallId,
      status: card.status,
      ...(receipt ? { receipt } : {}),
    });
  }
  if (card.status === 'completed' || card.status === 'failed' || card.status === 'canceled') {
    tracker.noteToolTerminal(sessionId, card.toolCallId, card.status);
  }
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function mutationResult(path: string, text?: string): Record<string, unknown> {
  return {
    content: text === undefined ? [] : [{ type: 'text', text }],
    details: {
      path,
      diff: '-old\n+new',
      firstChangedLine: 1,
      op: 'update',
      snapshotsPruned: true,
    },
  };
}

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
});

afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

describe('OMP 文件变更归因', () => {
  it('真实帧形：start 无 args、end 带 details.path，编辑进入 ChangeTracker 清单', async () => {
    const sessionId = 'omp-result-path';
    const root = join(userData, 'result-path-root');
    const path = join(root, 'mobile/src/i18n/zh.ts');
    write(path, "towerTeardown: '收尾…',\n");
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sessionId, root);
    const h = await makeAdapter(root);
    const callId = 'call_1645996';

    h.feed({
      type: 'tool_execution_start',
      toolCallId: callId,
      toolName: 'edit',
      intent: 'Remove ellipsis from towerTeardown in mobile zh.ts',
    });
    trackCard(tracker, sessionId, root, upserts(h.events, callId)[0]!);
    write(path, "towerTeardown: '收尾',\n");
    h.feed({
      type: 'tool_execution_end',
      toolCallId: callId,
      toolName: 'edit',
      result: mutationResult(path, "[mobile/src/i18n/zh.ts#05A8]\ntowerTeardown: '收尾',"),
    });

    const cards = upserts(h.events, callId);
    expect(cards.map((card) => card.status)).toEqual(['in_progress', 'completed']);
    expect(cards[1]?.locations).toEqual([path]);
    expect(cards[1]?.content?.text).toContain("towerTeardown: '收尾'");
    expect(cards[1]?.content?.diff).toBeUndefined();
    expect(editReceiptFor(cards[1]!)).toBeUndefined();
    trackCard(tracker, sessionId, root, cards[1]!);
    await tracker.scanTurnEnd(sessionId, root);

    const entries = await tracker.list(sessionId, root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      path,
      status: 'modified',
      adds: 1,
      dels: 1,
      confidence: 'confirmed',
      verified: false,
    });
  }, 60_000);

  it('终态补 locations 不覆盖 start 的完整编辑回执', async () => {
    const sessionId = 'omp-rich-receipt';
    const root = join(userData, 'rich-receipt-root');
    const path = join(root, 'answer.ts');
    const oldText = 'export const answer = 1;';
    const newText = 'export const answer = 2;';
    write(path, `${oldText}\n`);
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sessionId, root);
    const h = await makeAdapter(root);
    const callId = 'call-rich-edit';

    h.feed({
      type: 'tool_execution_start',
      toolCallId: callId,
      toolName: 'edit',
      args: { path, oldText, newText },
    });
    trackCard(tracker, sessionId, root, upserts(h.events, callId)[0]!);
    write(path, `${newText}\n`);
    h.feed({
      type: 'tool_execution_end',
      toolCallId: callId,
      toolName: 'edit',
      result: mutationResult(path, 'updated'),
    });

    const cards = upserts(h.events, callId);
    expect(cards[0]?.content?.diff).toEqual({ path, oldText, newText });
    expect(cards[1]?.locations).toEqual([path]);
    // 终态帧自己也携带开卡回执（pendingToolCards 合并），绝不从零重建。
    expect(cards[1]?.content?.diff).toEqual({ path, oldText, newText });
    const merged = cards.reduce<UnifiedMessage[]>((messages, card) => foldMessages(messages, card), []);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      locations: [path],
      content: { diff: { path, oldText, newText } },
    });
    trackCard(tracker, sessionId, root, cards[1]!);
    await tracker.scanTurnEnd(sessionId, root);

    const entries = await tracker.list(sessionId, root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path, confidence: 'confirmed', verified: true });
  }, 60_000);

  it('write 支持 file_path；read 与虚拟协议路径不进归因 locations', async () => {
    const root = join(userData, 'location-guard-root');
    const h = await makeAdapter(root);
    const writePath = join(root, 'created.txt');

    h.feed({
      type: 'tool_execution_end',
      toolCallId: 'call-write',
      toolName: 'write',
      result: { content: [], details: { file_path: writePath, op: 'create' } },
    });
    h.feed({
      type: 'tool_execution_end',
      toolCallId: 'call-read',
      toolName: 'read',
      result: mutationResult(join(root, 'read-only.txt'), 'read only'),
    });
    h.feed({
      type: 'tool_execution_end',
      toolCallId: 'call-virtual',
      toolName: 'edit',
      result: mutationResult('agent://child/transcript', 'virtual'),
    });

    expect(upserts(h.events, 'call-write')[0]).toMatchObject({
      toolKind: 'edit',
      status: 'completed',
      locations: [writePath],
    });
    expect(upserts(h.events, 'call-write')[0]?.content).toBeUndefined();
    expect(upserts(h.events, 'call-read')[0]?.locations).toBeUndefined();
    expect(upserts(h.events, 'call-virtual')[0]?.locations).toBeUndefined();
  });
});
