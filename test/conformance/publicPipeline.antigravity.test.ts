/**
 * antigravity 公开管线（P1）：真实 ACP 子进程 + 真实 fold/ChangeTracker/远程投影。
 *
 * 引擎侧是本项目共享的 fake ACP agent（真实 `AntigravityAcpProcess` stdio），
 * 事件从适配器公开 sink 进入 `EngineTestDriver`，不碰私有字段。
 *
 * 覆盖：普通回合（正文/用量/单一终态）、审批（request_permission → 公开作答 →
 * resolved → 回合收尾）、dispose 在途回合结算。
 */
import { mkdtempSync, rmSync } from 'node:fs';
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

import {
  createAntigravityHarness,
  type AntigravityHarness,
  type AntigravityHarnessOptions,
} from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import {
  createEngineEventSource,
  EngineTestDriver,
} from '../helpers/engineCompatibility/driver';

const roots: string[] = [];
const harnesses: AntigravityHarness[] = [];

interface Pipeline {
  harness: AntigravityHarness;
  driver: EngineTestDriver;
}

function makePipeline(options: AntigravityHarnessOptions): Pipeline {
  const root = mkdtempSync(join(tmpdir(), 'agy-public-pipeline-'));
  roots.push(root);
  electronState.userData = join(root, 'user-data');
  const source = createEngineEventSource();
  const harness = createAntigravityHarness({ ...options, eventSink: source.emit });
  harnesses.push(harness);
  const driver = new EngineTestDriver({
    adapter: harness.adapter,
    engine: 'antigravity',
    sessionId: 'agy-public-pipeline',
    cwd: harness.dir,
    eventSource: source,
    modelId: 'gemini-4-argon-medium',
  });
  return { harness, driver };
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

beforeEach(() => {
  electronState.userData = '';
});

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('antigravity 公开管线', () => {
  it('普通回合：正文/用量折叠到消息与远程投影，单一终态、无违例', async () => {
    const { driver } = makePipeline({
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_PIPE_OK' } });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 } });
      `,
    });
    await driver.start();
    await driver.prompt('hello');
    await driver.settleChanges();

    const text = driver.messages
      .filter((message) => message.kind === 'text')
      .map((message) => (message.kind === 'text' ? message.text : ''))
      .join('');
    expect(text).toContain('AGY_PIPE_OK');
    expect(
      driver.remoteMessages.some((message) => message.kind === 'text' && message.text.includes('AGY_PIPE_OK')),
    ).toBe(true);
    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('end_turn');
    expect(ends[0]?.usage?.inputTokens).toBe(10);

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    await driver.dispose();
  });

  it('审批：request_permission → 公开作答 → resolved 回带 optionId，回合正常收尾', async () => {
    const { driver } = makePipeline({
      promptHandler: `
        send({ jsonrpc: '2.0', id: 88, method: 'session/request_permission', params: {
          sessionId: state.sessionId,
          toolCall: { toolCallId: 'call-approval', kind: 'edit', title: 'edit a.ts', status: 'pending' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        } });
      `,
      responseHandler: `
        if (message.id === 88 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    await driver.start();
    const prompt = driver.prompt('approve the edit');
    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });

    const request = eventsOf(driver.events, 'permission.request')[0]!;
    expect(request).toMatchObject({ requestId: 'call-approval', isQuestion: false });
    driver.answerPermission(request.requestId, 'allow');
    await prompt;
    await driver.settleChanges();

    expect(eventsOf(driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'call-approval',
      optionId: 'allow',
    });
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().violations).toEqual([]);
    await driver.dispose();
  });

  it('dispose：在途回合以 cancelled 结清，迟到帧无新事件', async () => {
    const { driver } = makePipeline({
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } });
      `,
    });
    await driver.start();
    const prompt = driver.prompt('hang');
    await vi.waitFor(() => {
      expect(
        driver.events.some((event) => event.type === 'text.delta' && event.text.includes('partial')),
      ).toBe(true);
    }, { timeout: 15_000 });

    await driver.dispose();
    await prompt;
    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('cancelled');
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });
});
