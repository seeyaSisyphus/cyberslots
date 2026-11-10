/**
 * codex 事件级全管线：真实 CodexAdapter + 共享 EngineTestDriver。
 *
 * 边界：不 spawn codex。用公开 `bindThread` + `ingestEngineFrame` 把**已解析的
 * app-server 帧**（JSON-RPC method/params）喂进真实路由，再走真实 `foldMessages`
 * / `ChangeTracker` / `toRemoteMessages`。覆盖父线程正文 delta、fileChange 工具卡
 * 开卡与终态、恰好一条 turn.ended。
 *
 * electron 指向临时 userData（ChangeTracker/ShadowGit 构造时读 app.getPath）。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));

import type { EngineEvent } from '@shared/types';

import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';

const roots: string[] = [];
const adapters: CodexAdapter[] = [];

const PARENT_THREAD = 'thread-codex-conformance';
const CHILD_THREAD = 'thread-codex-conformance-child';
const CODEX_TURN = 'turn-codex-conformance-1';
const CHILD_TURN = 'turn-codex-conformance-child-1';
const MESSAGE_ITEM = 'item-codex-message-1';
const EDIT_ITEM = 'item-codex-file-change-1';
const EDIT_PATH = 'src/compat/codex.ts';
const REPLY = 'codex compatibility reply';
const EDIT_DIFF = '@@ -1 +1 @@\n-const value = 1;\n+const value = 2;\n';

function makePipeline(): { adapter: CodexAdapter; driver: EngineTestDriver } {
  const root = mkdtempSync(join(tmpdir(), 'codex-conformance-'));
  roots.push(root);
  electronState.userData = join(root, 'user-data');
  mkdirSync(join(root, 'src', 'compat'), { recursive: true });
  const source = createEngineEventSource();
  const adapter = new CodexAdapter({ cwd: root }, source.emit);
  adapters.push(adapter);
  const driver = new EngineTestDriver({
    adapter,
    engine: 'codex',
    sessionId: 'codex-conformance',
    cwd: root,
    eventSource: source,
  });
  return { adapter, driver };
}

/** 一帧通知：公开接缝只收已解析帧（NDJSON 解析仍归传输层）。 */
function feed(adapter: CodexAdapter, method: string, params: Record<string, unknown>): void {
  void adapter.ingestEngineFrame({ method, params });
}

/** codex app-server 的 FileChangeThreadItem（kind 为 serde tag）。 */
function fileChangeItem(status: 'inProgress' | 'completed'): Record<string, unknown> {
  return {
    type: 'fileChange',
    id: EDIT_ITEM,
    status,
    changes: [{ path: EDIT_PATH, kind: { type: 'update' }, diff: EDIT_DIFF }],
  };
}

function textMessages(messages: readonly { kind: string; text?: string }[]): string[] {
  return messages.flatMap((message) => (message.kind === 'text' ? [message.text ?? ''] : []));
}

function toolEvents(events: readonly EngineEvent[], toolCallId: string): Array<Extract<EngineEvent, { type: 'tool.upsert' }>> {
  return events.filter(
    (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
      event.type === 'tool.upsert' && event.toolCallId === toolCallId,
  );
}

beforeEach(() => {
  electronState.userData = '';
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('codex 事件级全管线', () => {
  it('父线程绑定 + 正文 delta + fileChange 终态：折叠与远程投影同源，恰好一条 turn.ended', async () => {
    const { adapter, driver } = makePipeline();
    adapter.bindThread(PARENT_THREAD);

    // 引擎自发回合（goal 续跑 / 后台结果接续走同一条 app-server 通知路径）：
    // 公开接缝无法伪造 prompt() 的 RPC 回包，这里用真实 turn/started 起跑。
    feed(adapter, 'turn/started', { threadId: PARENT_THREAD, turn: { id: CODEX_TURN } });
    feed(adapter, 'item/agentMessage/delta', { threadId: PARENT_THREAD, itemId: MESSAGE_ITEM, delta: 'codex ' });
    feed(adapter, 'item/agentMessage/delta', { threadId: PARENT_THREAD, itemId: MESSAGE_ITEM, delta: 'compatibility reply' });
    feed(adapter, 'item/started', { threadId: PARENT_THREAD, item: fileChangeItem('inProgress') });
    feed(adapter, 'item/completed', { threadId: PARENT_THREAD, item: fileChangeItem('completed') });
    // 负向锚点：绑定父线程后，子代理线程的正文必须分流到子代理卡，绝不并入父正文。
    feed(adapter, 'turn/started', { threadId: CHILD_THREAD, turn: { id: CHILD_TURN } });
    feed(adapter, 'item/agentMessage/delta', { threadId: CHILD_THREAD, itemId: 'item-codex-child-1', delta: 'child-only text' });
    feed(adapter, 'turn/completed', { threadId: CHILD_THREAD, turn: { id: CHILD_TURN, status: 'completed' } });
    feed(adapter, 'turn/completed', { threadId: PARENT_THREAD, turn: { id: CODEX_TURN, status: 'completed' } });

    // 变更串行链先排空（含回合初始基线快照），再做事件/折叠断言。
    await expect(driver.settleChanges()).resolves.toBeUndefined();
    expect(driver.errors).toEqual([]);

    // 正文：只有绑定的父线程 delta 进对话流；子线程正文留在子代理卡（上一段负向锚点）。
    expect(textMessages(driver.messages)).toEqual([REPLY]);
    const foldedText = driver.messages.find((message) => message.kind === 'text');
    expect(foldedText?.kind === 'text' ? foldedText.streaming : undefined).toBe(false);
    expect(textMessages(driver.remoteMessages)).toEqual([REPLY]);
    const childCards = toolEvents(driver.events, `subagent:${CHILD_THREAD}`);
    expect(childCards.length).toBeGreaterThan(0);
    expect(childCards.at(-1)?.status).toBe('completed');

    // 工具卡：开卡与终态共用 item.id，终态在适配器出口仍带 locations（不是只靠
    // fold 的 `{...prev,...next}` 兜住），折叠与手机投影都能拿到路径。
    const editUpserts = toolEvents(driver.events, EDIT_ITEM);
    expect(editUpserts.map((event) => event.status)).toEqual(['in_progress', 'completed']);
    const terminalUpsert = editUpserts.at(-1);
    expect(terminalUpsert?.toolKind).toBe('edit');
    expect(terminalUpsert?.locations).toContain(EDIT_PATH);
    expect(terminalUpsert?.title).toContain('codex.ts');

    const foldedCard = driver.messages.find(
      (message) => message.kind === 'tool_call' && message.toolCallId === EDIT_ITEM,
    );
    if (foldedCard?.kind !== 'tool_call') throw new Error('folded fileChange card missing');
    expect(foldedCard.status).toBe('completed');
    expect(foldedCard.toolKind).toBe('edit');
    expect(foldedCard.locations).toContain(EDIT_PATH);

    const remoteCard = driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.title.includes('codex.ts'),
    );
    if (remoteCard?.kind !== 'tool_call') throw new Error('remote fileChange card missing');
    expect(remoteCard.status).toBe('completed');
    expect(remoteCard.locations).toContain(EDIT_PATH);

    const starts = driver.events.filter((event) => event.type === 'turn.started');
    const ends = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
    );
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ turnId: 1, stopReason: 'background' });

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
  });
});
