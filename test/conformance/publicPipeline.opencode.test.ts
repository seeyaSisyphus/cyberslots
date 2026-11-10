/**
 * Opencode 公开管线 — FakeHost（不 spawn）+ **真实 `OpencodeEventHub`** + 真实
 * `OpencodeAdapter` + 真实下游管线。
 *
 * 接线：
 *   · 假 host 只提供 `url/headers/running/gen/ensure/getCatalog`；hub 自身仍走真实
 *     订阅/分发/SSE 解析循环；
 *   · `globalThis.fetch` 由本文件的受控实现接管：`/api/event` 返回进程内
 *     `ReadableStream`，控制面（建会话/选模型/prompt/命令目录）返回 JSON；
 *   · 事件按 v2 SSE 信封（`{type, data:{sessionID}}`）推入，经 hub 按会话键派发。
 *
 * 覆盖：
 *   1. 普通回合：正文 delta + step 用量 → `session.execution.succeeded`；
 *   2. 编辑工具：`session.tool.input.started/called/success` → 开卡/终态、
 *      ChangeTracker 归因、远程投影；
 *   3. 原生审批：`permission.asked` → 公开作答 → reply POST 与 resolved 同源。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.userData } }));

import {
  OpencodeTestDriver,
  OPENCODE_TEST_SESSION_ID,
} from '../helpers/engineCompatibility/opencodeDriver';

const roots: string[] = [];
const drivers: OpencodeTestDriver[] = [];

let cwd = '';

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-opencode-public-pipeline-'));
  roots.push(root);
  state.userData = join(root, 'userData');
  cwd = join(root, 'work');
  // logger 的 dirReady 是模块级单例；跨测试换 userData 后它不会再 mkdir。
  mkdirSync(join(state.userData, 'logs'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
});

afterEach(async () => {
  for (const driver of drivers.splice(0)) {
    try {
      await driver.dispose();
    } catch {
      // 清理失败不改变断言结论
    }
    try {
      await driver.settleChanges();
    } catch {
      // 同上
    }
  }
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeDriver(): OpencodeTestDriver {
  const driver = new OpencodeTestDriver({ cwd });
  vi.stubGlobal('fetch', driver.http.fetch);
  drivers.push(driver);
  return driver;
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

async function waitForTurnStarted(driver: OpencodeTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1);
  }, { timeout: 15_000 });
}

describe('opencode 公开管线', () => {
  it('普通回合：真实 hub 分发正文 delta → execution.succeeded，单一终态且无违例', async () => {
    const driver = makeDriver();
    const started = await driver.start();
    expect(started.engineSessionId).toBe(OPENCODE_TEST_SESSION_ID);
    expect(driver.http.eventConnections).toBe(1);

    const prompt = driver.prompt('你好');
    await waitForTurnStarted(driver);

    driver.pushText('opencode v2 reply');
    driver.pushEvent('session.step.ended', {
      tokens: { input: 12, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
    });
    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();

    const textBodies = driver.messages
      .filter((message) => message.kind === 'text')
      .map((message) => (message.kind === 'text' ? message.text : ''));
    expect(textBodies).toEqual(['opencode v2 reply']);
    expect(
      driver.remoteMessages.some(
        (message) => message.kind === 'text' && message.text.includes('opencode v2 reply'),
      ),
    ).toBe(true);

    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ turnId: 1, stopReason: 'end_turn' });
    expect(ends[0]?.usage).toMatchObject({ inputTokens: 12, outputTokens: 5 });

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);
    await expect(driver.changes()).resolves.toEqual([]);
  });

  it('编辑工具：input.started/called/success → 开卡/终态、远程卡与 ChangeTracker 归因', async () => {
    const relPath = 'src/edited.ts';
    const path = join(cwd, relPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'before\n', 'utf8');

    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('把 value 改成 2');
    await waitForTurnStarted(driver);
    // turn.started → ChangeTracker.onTurnStart 的基线快照先落盘，再改文件。
    await driver.settleChanges();
    writeFileSync(path, 'after\n', 'utf8');

    const callId = 'edit-public-1';
    driver.pushText('editing the file');
    driver.toolStarted(callId, 'Edit');
    driver.toolCalled(callId, 'Edit', { path: relPath });
    driver.toolSucceeded(callId, 'Edit', 'updated');
    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();

    const textBodies = driver.messages
      .filter((message) => message.kind === 'text')
      .map((message) => (message.kind === 'text' ? message.text : ''));
    expect(textBodies).toEqual(['editing the file']);
    expect(
      driver.remoteMessages.some(
        (message) => message.kind === 'text' && message.text.includes('editing the file'),
      ),
    ).toBe(true);

    const toolEvents = eventsOf(driver.events, 'tool.upsert').filter(
      (event) => event.toolCallId === callId,
    );
    expect(toolEvents[0]).toMatchObject({ status: 'in_progress', toolKind: 'edit' });
    expect(toolEvents.at(-1)).toMatchObject({ status: 'completed' });
    expect(toolEvents.at(-1)?.content?.text).toBe('updated');

    const card = driver.messages.find(
      (message) => message.kind === 'tool_call' && message.toolCallId === callId,
    );
    expect(card?.kind).toBe('tool_call');
    if (card?.kind !== 'tool_call') throw new Error('edit tool card missing');
    expect(card.status).toBe('completed');
    expect(card.locations).toEqual([relPath]);
    expect(card.content?.text).toBe('updated');

    const remoteCard = driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.toolName === 'Edit',
    );
    expect(remoteCard).toMatchObject({ kind: 'tool_call', status: 'completed', detail: 'updated' });

    const changes = await driver.changes();
    expect(changes).toEqual([
      expect.objectContaining({
        path: expect.stringMatching(/[/\\]src[/\\]edited\.ts$/),
        status: 'modified',
        confidence: 'confirmed',
      }),
    ]);

    const editTurnEnds = eventsOf(driver.events, 'turn.ended');
    expect(editTurnEnds).toHaveLength(1);
    expect(editTurnEnds[0]).toMatchObject({ turnId: 1, stopReason: 'end_turn' });

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);
  });

  it('原生审批：permission.asked → 公开作答 → reply POST 与 permission.resolved 同源', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('写入工作区外的文件');
    await waitForTurnStarted(driver);

    driver.permissionAsked('per_1', 'external_directory', ['/tmp/other/*']);
    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });
    const request = eventsOf(driver.events, 'permission.request')[0]!;
    expect(request).toMatchObject({
      requestId: 'per_1',
      isQuestion: false,
      title: 'external_directory',
      body: '/tmp/other/*',
    });
    expect(request.options.map((option) => option.optionId)).toEqual(['once', 'always', 'reject']);

    driver.answerPermission('per_1', 'once');
    const reply = driver.http.calls.find((call) => call.path.includes('/permission/'));
    expect(reply).toMatchObject({
      path: `/api/session/${OPENCODE_TEST_SESSION_ID}/permission/per_1/reply`,
      method: 'POST',
      body: { decision: 'once' },
    });
    expect(eventsOf(driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'per_1',
      optionId: 'once',
    });

    driver.pushText('已获授权');
    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();

    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(report.unsettledPermissions).toEqual([]);
    expect(driver.errors).toEqual([]);
  });

  it('同 id 重放：正文/工具成功只消费一次；不同 id 同内容两条都保留', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('去重验证');
    await waitForTurnStarted(driver);

    // 同一 id 的正文 delta 重放两次 → 只进一次。
    for (let i = 0; i < 2; i += 1) {
      driver.pushEventWithId('evt_replay_text', {
        type: 'session.text.delta',
        data: { assistantMessageID: 'msg_fake_1', ordinal: 0, delta: 'A' },
      });
    }

    const callId = 'call-replay-1';
    driver.toolStarted(callId, 'Edit');
    driver.toolCalled(callId, 'Edit', { path: 'a.ts' });
    // 同一 id 的工具成功重放两次 → 只落一次终态卡。
    for (let i = 0; i < 2; i += 1) {
      driver.pushEventWithId('evt_replay_tool_success', {
        type: 'session.tool.success',
        data: {
          assistantMessageID: 'msg_fake_1',
          id: callId,
          name: 'Edit',
          content: [{ type: 'text', text: 'done' }],
          metadata: {},
        },
      });
    }

    // 不同 id 的同内容正文 → 两条都保留（防止去重口径过宽）。
    driver.pushEventWithId('evt_same_a', {
      type: 'session.text.delta',
      data: { assistantMessageID: 'msg_fake_1', ordinal: 0, delta: 'B' },
    });
    driver.pushEventWithId('evt_same_b', {
      type: 'session.text.delta',
      data: { assistantMessageID: 'msg_fake_1', ordinal: 0, delta: 'C' },
    });

    // 同一 id 的终态重放两次 → 只结算一次。
    for (let i = 0; i < 2; i += 1) {
      driver.pushEventWithId('evt_replay_end', { type: 'session.execution.succeeded' });
    }

    await prompt;
    // 终态之后仍有重放帧在队列里：等 SSE reader 排空再断言。
    await new Promise((resolve) => setTimeout(resolve, 100));
    await driver.settleChanges();

    // 工具事件把正文折成前后两段：A 只出现一次（同 id 重放被丢），B+C 都在
    //（不同 id 的同内容未被去重）。
    const textBodies = driver.messages
      .filter((message) => message.kind === 'text')
      .map((message) => (message.kind === 'text' ? message.text : ''));
    expect(textBodies).toEqual(['A', 'BC']);

    const completed = eventsOf(driver.events, 'tool.upsert').filter(
      (event) => event.toolCallId === callId && event.status === 'completed',
    );
    expect(completed).toHaveLength(1);
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);
  });
});
