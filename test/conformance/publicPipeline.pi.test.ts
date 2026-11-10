/**
 * Pi 公开管线 — FakePiChannel（不 spawn）+ 真实 `PiAdapter` + 真实下游管线。
 *
 * 覆盖：
 *   1. 普通回合：公开 start/prompt → `message_update{text_delta}` → `agent_settled`，
 *      正文、用量、单一 `turn.ended`；
 *   2. 编辑工具：`tool_execution_start/end` 的真实帧形 → 工具卡开卡/终态、
 *      ChangeTracker 归因、远程投影；
 *   3. dispose 在途回合以 error 终态收尾（真实适配器语义），且无违例。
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

import { PiTestDriver } from '../helpers/engineCompatibility/piDriver';

const roots: string[] = [];
const drivers: PiTestDriver[] = [];

let cwd = '';

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-pi-public-pipeline-'));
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

function makeDriver(): PiTestDriver {
  const driver = new PiTestDriver({ cwd, sessionDir: join(cwd, '.pi-sessions') });
  drivers.push(driver);
  return driver;
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

async function waitForTurnStarted(driver: PiTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1);
  }, { timeout: 15_000 });
}

describe('pi 公开管线', () => {
  it('普通回合：公开 prompt → 正文 delta → agent_settled，单一终态且无违例', async () => {
    const driver = makeDriver();
    const started = await driver.start();
    expect(started.engineSessionId).not.toBe('');

    const prompt = driver.prompt('请描述天气');
    await waitForTurnStarted(driver);

    const reply = 'Rain drapes the city in silver threads.';
    driver.emitAssistantText(reply, {
      deltas: ['Rain drapes ', 'the city in silver threads.'],
      usage: { input: 12, output: 5 },
    });
    driver.settleTurn(false);
    await prompt;
    await driver.settleChanges();

    const textBodies = driver.messages
      .filter((message) => message.kind === 'text')
      .map((message) => (message.kind === 'text' ? message.text : ''));
    expect(textBodies).toEqual([reply]);
    expect(
      driver.remoteMessages.some((message) => message.kind === 'text' && message.text.includes(reply)),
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

  it('编辑工具：开卡/终态 + diff/locations 落到消息与远程卡，ChangeTracker 归因', async () => {
    const path = join(cwd, 'src', 'edited.ts');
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
    driver.emitToolStart(callId, 'edit', {
      path,
      edits: [{ oldText: 'before', newText: 'after' }],
    });
    driver.emitToolEnd(callId, 'edit', { content: [{ type: 'text', text: 'updated' }] });
    driver.emitAssistantText('已完成编辑', { deltas: ['已完成', '编辑'] });
    driver.settleTurn(false);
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
      (message) => message.kind === 'tool_call' && message.toolName === 'edit',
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

  it('dispose 在途回合：恰好一条终态收口，之后迟到 EngineEvent 只命中 after-seal', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('这一回合会被中止');
    await waitForTurnStarted(driver);

    await driver.dispose();
    await prompt;

    const before = driver.events.length;
    driver.emitLate({ type: 'text.delta', turnId: 1, text: '迟到正文' });
    expect(driver.events).toHaveLength(before + 1);
    expect(driver.finalize().violations).toContainEqual(
      expect.objectContaining({ code: 'event.after-seal' }),
    );
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().openTurns).toEqual([]);
    expect(driver.messages.some((message) => message.kind === 'text' && message.text.includes('迟到正文'))).toBe(false);
  });
});
