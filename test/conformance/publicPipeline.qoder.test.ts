/**
 * Qoder 公开管线 — FakeQoderChannel（不 spawn）+ 真实 `QoderAdapter` + 真实下游管线。
 *
 * 覆盖：
 *   1. 普通回合：公开 initialize/session/new → prompt → `session/update` 正文 →
 *      `session/prompt` 应答收尾，正文/用量/单一 `turn.ended`；
 *   2. 编辑工具：ACP `tool_call` / `tool_call_update` 真实帧形 → 开卡/终态、
 *      ChangeTracker 归因、远程投影；
 *   3. 原生审批：`session/request_permission` 反向请求 → 公开 answerPermission →
 *      `permission.resolved` 回带同一 optionId，回合正常收尾。
 *
 * 下游断言全部来自共享 `EngineTestDriver`：真实 `foldMessages` → `ChangeTracker`
 * → `toRemoteMessages`。electron 指向临时 userData，cwd 为临时目录。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.userData } }));

import { QoderTestDriver, QODER_TEST_SESSION_ID } from '../helpers/engineCompatibility/qoderDriver';

const roots: string[] = [];
const drivers: QoderTestDriver[] = [];

let cwd = '';

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-qoder-public-pipeline-'));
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
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeDriver(): QoderTestDriver {
  const driver = new QoderTestDriver({ cwd });
  drivers.push(driver);
  return driver;
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

async function waitForTurnStarted(driver: QoderTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1);
  }, { timeout: 15_000 });
}

async function waitForPromptPending(driver: QoderTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(driver.promptPending).toBe(true);
  }, { timeout: 15_000 });
}

describe('qoder 公开管线', () => {
  it('普通回合：ACP 正文通知 → prompt 应答收尾，单一终态且无违例', async () => {
    const driver = makeDriver();
    const started = await driver.start();
    expect(started.engineSessionId).toBe(QODER_TEST_SESSION_ID);
    expect(driver.channel.calls.map((call) => call.method)).toEqual(['initialize', 'session/new']);

    const prompt = driver.prompt('你好');
    await waitForTurnStarted(driver);
    await waitForPromptPending(driver);

    driver.pushText('Qoder ACP reply');
    driver.completeTurn('end_turn', {
      inputTokens: 12,
      outputTokens: 5,
      cachedReadTokens: 2,
      totalTokens: 19,
    });
    await prompt;
    await driver.settleChanges();

    const textBodies = driver.messages
      .filter((message) => message.kind === 'text')
      .map((message) => (message.kind === 'text' ? message.text : ''));
    expect(textBodies).toEqual(['Qoder ACP reply']);
    expect(
      driver.remoteMessages.some(
        (message) => message.kind === 'text' && message.text.includes('Qoder ACP reply'),
      ),
    ).toBe(true);

    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ turnId: 1, stopReason: 'end_turn' });
    expect(ends[0]?.usage).toMatchObject({ inputTokens: 14, cachedInputTokens: 2, outputTokens: 5 });

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);
    await expect(driver.changes()).resolves.toEqual([]);
  });

  it('编辑工具：tool_call/tool_call_update → diff/locations 落到消息与远程卡，ChangeTracker 归因', async () => {
    const path = join(cwd, 'src', 'edited.ts');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'before\n', 'utf8');

    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('把 value 改成 2');
    await waitForTurnStarted(driver);
    await waitForPromptPending(driver);
    // turn.started → ChangeTracker.onTurnStart 的基线快照先落盘，再改文件。
    await driver.settleChanges();
    writeFileSync(path, 'after\n', 'utf8');

    const callId = 'edit-public-1';
    driver.pushToolCall({
      toolCallId: callId,
      kind: 'other',
      name: `Edit ${path}`,
      title: path,
      status: 'in_progress',
      rawInput: { file_path: path, old_string: 'before', new_string: 'after' },
      locations: [{ path }],
      content: [{ type: 'diff', path, oldText: 'before', newText: 'after' }],
    });
    driver.pushToolUpdate({
      toolCallId: callId,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'updated' } }],
    });
    driver.pushText('已完成编辑');
    driver.completeTurn('end_turn');
    await prompt;
    await driver.settleChanges();

    const textBodies = driver.messages
      .filter((message) => message.kind === 'text')
      .map((message) => (message.kind === 'text' ? message.text : ''));
    expect(textBodies).toEqual(['已完成编辑']);
    expect(
      driver.remoteMessages.some(
        (message) => message.kind === 'text' && message.text.includes('已完成编辑'),
      ),
    ).toBe(true);

    const toolEvents = eventsOf(driver.events, 'tool.upsert').filter(
      (event) => event.toolCallId === callId,
    );
    expect(toolEvents[0]).toMatchObject({ status: 'in_progress', toolKind: 'edit' });
    expect(toolEvents[0]?.locations).toEqual([path]);
    expect(toolEvents[0]?.content?.diff).toEqual({ path, oldText: 'before', newText: 'after' });
    expect(toolEvents.at(-1)).toMatchObject({ status: 'completed' });
    expect(toolEvents.at(-1)?.content?.text).toBe('updated');

    const card = driver.messages.find(
      (message) => message.kind === 'tool_call' && message.toolCallId === callId,
    );
    expect(card?.kind).toBe('tool_call');
    if (card?.kind !== 'tool_call') throw new Error('edit tool card missing');
    expect(card.status).toBe('completed');
    expect(card.locations).toEqual([path]);
    expect(card.content?.diff).toEqual({ path, oldText: 'before', newText: 'after' });
    expect(card.content?.text).toBe('updated');

    const remoteCard = driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.title === path,
    );
    expect(remoteCard).toMatchObject({
      kind: 'tool_call',
      status: 'completed',
      diff: { path, oldText: 'before', newText: 'after' },
    });

    const changes = await driver.changes();
    expect(changes).toEqual([
      expect.objectContaining({ path, status: 'modified', confidence: 'confirmed' }),
    ]);

    const editTurnEnds = eventsOf(driver.events, 'turn.ended');
    expect(editTurnEnds).toHaveLength(1);
    expect(editTurnEnds[0]).toMatchObject({ turnId: 1, stopReason: 'end_turn' });

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);
  });

  it('原生审批：request_permission → 公开作答 → resolved 回带同一 optionId，回合正常收尾', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('写入工作区外的文件');
    await waitForTurnStarted(driver);
    await waitForPromptPending(driver);

    driver.pushPermissionRequest(77, {
      toolCall: { toolCallId: 'call-approval-1', title: '运行 ls', rawInput: { command: 'ls' } },
      options: [
        { optionId: 'allow', name: '允许', kind: 'allow_once' },
        { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
      ],
    });

    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });
    const request = eventsOf(driver.events, 'permission.request')[0]!;
    expect(request).toMatchObject({
      requestId: '77',
      isQuestion: false,
      title: '运行 ls',
      body: 'ls',
    });
    expect(request.options.map((option) => option.optionId)).toEqual(['allow', 'deny']);

    driver.answerPermission(request.requestId, 'allow');
    expect(driver.channel.responses.at(-1)).toEqual({
      id: 77,
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
    expect(eventsOf(driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: '77',
      optionId: 'allow',
    });

    driver.pushText('已获授权');
    driver.completeTurn('end_turn');
    await prompt;
    await driver.settleChanges();

    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(report.unsettledPermissions).toEqual([]);
    expect(driver.errors).toEqual([]);
  });
});
