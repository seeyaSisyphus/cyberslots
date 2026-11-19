/**
 * omp 公开驱动 · 全管线回放（P0 技术验证）。
 *
 * 断言对象不是「adapter 发了什么事件」，而是真实下游管线：
 *   FakeOmpTransport（不 spawn，只回放/记录）→ 公开 `start/prompt/cancel/dispose`
 *   → 真实 `foldMessages` → 真实 `ChangeTracker` / `trackToolUpsertAttribution`
 *   → 真实 `toRemoteMessages`（手机端同源投影）。
 *
 * 场景：
 *   1. 普通回合：公开 prompt；prompt ack 与入站帧全经 fake；远程正文、单终态、
 *      ChangeTracker settle 无错误、finalize 无违例。
 *   2. cancel：公开 cancel → fake 回 `prompt_result{status:"aborted"}`；prompt
 *      promise 结算（resolve），回合 stopReason = cancelled。
 *   3. dispose：在途回合以 cancelled 结清（prompt resolve、单终态），dispose 后
 *      fake 回放的迟到帧被适配器丢弃（零新事件），消息不被污染。
 *
 * 帧来源见 `../helpers/engineCompatibility/ompDriver.ts` 文件头（recorded 夹具 +
 * 明确标注的合成短句）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

/** ChangeTracker / ShadowGit 构造时读 `app.getPath('userData')`。 */
const electronState = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));

import { ASK_BACK_OPTION_ID, type EngineEvent } from '@shared/types';

import { initLogger } from '../../src/main/log/logger';
import {
  asyncResultEnvelope,
  bashApprovalSelect,
  promptResultError,
  promptResultOk,
  subagentLifecycle,
  subagentProgress,
} from '../../src/main/engine/omp/fixtures/rpcSamples';
import {
  createOmpTestHarness,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';

const tempDirs: string[] = [];
const harnesses: OmpTestHarness[] = [];

function makeHarness(options: { autoCompletePrompts?: boolean } = {}): OmpTestHarness {
  const root = mkdtempSync(join(tmpdir(), 'omp-public-pipeline-'));
  tempDirs.push(root);
  const userData = join(root, 'user-data');
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'sessions');
  mkdirSync(userData, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  electronState.userData = userData;
  // logger 的 dirReady 是模块级缓存：每个用例换 userData 后重新初始化，
  // 否则日志会写到已被清理的上一个临时目录。
  initLogger();

  const harness = createOmpTestHarness({
    cwd,
    sessionDir,
    ...(options.autoCompletePrompts === undefined
      ? {}
      : { autoCompletePrompts: options.autoCompletePrompts }),
  });
  harnesses.push(harness);
  return harness;
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

function askRequests(harness: OmpTestHarness): Extract<EngineEvent, { type: 'permission.request' }>[] {
  return eventsOf(harness.driver.events, 'permission.request').filter((event) => event.isQuestion);
}

async function waitForAskRequest(
  harness: OmpTestHarness,
  count: number,
): Promise<Extract<EngineEvent, { type: 'permission.request' }>> {
  await vi.waitFor(() => expect(askRequests(harness).length).toBeGreaterThanOrEqual(count), {
    timeout: 15_000,
  });
  return askRequests(harness).at(-1)!;
}

function lastPromptRequestId(harness: OmpTestHarness): string {
  return String(harness.fake.requests.findLast((frame) => frame.type === 'prompt')!.id);
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    // 先让 ChangeTracker 串行链排空，避免临时目录删除后还有影子 git 子进程在跑。
    await harness.driver.settleChanges().catch(() => undefined);
    await harness.driver.dispose().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  electronState.userData = '';
});

describe('omp 公开驱动 · 全管线回放', () => {
  it('普通回合：公开 start/prompt 经 fake 传输回放 recorded 字段形态与合成正文，远程正文与单终态成立', async () => {
    const harness = makeHarness();
    const started = await harness.start();
    const fake = harness.fake;

    // get_state 的 sessionFile 是 engineSessionId 主锚；model 决定启动后的当前模型。
    expect(started.engineSessionId).toContain('omp-session.jsonl');
    expect(
      eventsOf(harness.driver.events, 'models.update').some(
        (event) => event.current === 'wb/deepseek-v4.1-flash',
      ),
    ).toBe(true);

    await harness.driver.prompt('请写一句雨景');

    // start 握手与 prompt 出站都真实经过 fake（不是直接喂事件）。
    for (const type of [
      'get_state',
      'get_session_stats',
      'set_subagent_subscription',
      'set_ask_dialog',
      'get_available_commands',
      'get_available_models',
      'prompt',
    ]) {
      expect(fake.requests.some((frame) => frame.type === type), `missing request: ${type}`).toBe(true);
    }
    const promptFrames = fake.requests.filter((frame) => frame.type === 'prompt');
    expect(promptFrames).toHaveLength(1);
    expect(typeof promptFrames[0]!.id).toBe('string');
    // 入站帧确实经 fake 的 onFrame 入口回放（不是测试直接断言 adapter emit）。
    expect(fake.inbound.filter((frame) => frame.type === 'message_update')).toHaveLength(2);
    expect(fake.inbound.some((frame) => frame.type === 'prompt_result')).toBe(true);

    // 单终态：一个回合恰好一条 turn.ended，且停在正常结束。
    const starts = eventsOf(harness.driver.events, 'turn.started');
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.turnId).toBe(starts[0]!.turnId);
    expect(ends[0]!.stopReason).toBe('end_turn');

    // 真实 foldMessages + toRemoteMessages：远程可读正文就是流式 delta 的拼接。
    const remoteTexts = harness.driver.remoteMessages
      .filter((message) => message.kind === 'text')
      .map((message) => message.text);
    expect(remoteTexts).toHaveLength(1);
    expect(remoteTexts[0]).toBe('Rain drapes the city in silver threads.');

    // 真实 ChangeTracker 串行链（turn 开始/结束快照）不得有异步错误。
    await expect(harness.driver.settleChanges()).resolves.toBeUndefined();
    expect(harness.driver.errors).toEqual([]);

    await harness.driver.dispose();
    expect(harness.driver.finalize()).toMatchObject({
      ok: true,
      violations: [],
      openTurns: [],
    });
  });

  it('cancel：公开 cancel 后 fake 回 prompt_result{aborted}，prompt 结算且 stopReason=cancelled', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;

    const pending = harness.driver.prompt('取消我');
    await vi.waitFor(() => {
      expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true);
    }, { timeout: 15_000 });
    await vi.waitFor(() => {
      expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true);
    }, { timeout: 15_000 });

    await harness.driver.cancel();
    await expect(pending).resolves.toBeUndefined();

    expect(fake.requests.some((frame) => frame.type === 'abort_and_restore_queue')).toBe(true);
    expect(fake.inbound.find((frame) => frame.type === 'prompt_result')).toMatchObject({ status: 'aborted' });
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('cancelled');

    await harness.driver.settleChanges();
    expect(harness.driver.errors).toEqual([]);

    await harness.driver.dispose();
    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('编辑终态保留 diff/locations，且真实变更进入 ChangeTracker', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const path = join(harness.cwd, 'src', 'edited.ts');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'before\n', 'utf8');

    const pending = harness.driver.prompt('edit src/edited.ts');
    await vi.waitFor(() => {
      expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true);
    }, { timeout: 15_000 });
    await vi.waitFor(() => {
      expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true);
    }, { timeout: 15_000 });
    await harness.driver.settleChanges();
    writeFileSync(path, 'after\n', 'utf8');

    fake.emitLate({
      type: 'tool_execution_start',
      toolCallId: 'edit-public-1',
      toolName: 'edit',
      args: { path, oldText: 'before', newText: 'after' },
    });
    fake.emitLate({
      type: 'tool_execution_end',
      toolCallId: 'edit-public-1',
      toolName: 'edit',
      result: {
        content: [{ type: 'text', text: 'updated' }],
        details: { path, diff: '-before\n+after', firstChangedLine: 1, op: 'update', snapshotsPruned: true },
      },
    });
    const promptId = String(fake.requests.findLast((frame) => frame.type === 'prompt')!.id);
    fake.emitLate(promptResultOk(promptId));
    await pending;
    await harness.driver.settleChanges();

    const cards = eventsOf(harness.driver.events, 'tool.upsert').filter((event) => event.toolCallId === 'edit-public-1');
    expect(cards.at(-1)?.locations).toEqual([path]);
    expect(cards.at(-1)?.content?.diff).toEqual({ path, oldText: 'before', newText: 'after' });
    expect(await harness.driver.changes()).toEqual([
      expect.objectContaining({ path, status: 'modified', confidence: 'confirmed' }),
    ]);
    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('ask 富帧：公开作答回带 Green，出站 answers 与双端卡片一致', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('ask me a question');
    await vi.waitFor(() => {
      expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true);
    }, { timeout: 15_000 });
    await vi.waitFor(() => {
      expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true);
    }, { timeout: 15_000 });

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'ask-public-1',
      method: 'ask',
      questions: [{ id: 'color', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Green' }] }],
    });
    const request = eventsOf(harness.driver.events, 'permission.request').at(-1)!;
    expect(request.requestId).toBe('ask-public-1#0');
    harness.driver.answerPermission(request.requestId, 'Green');

    const response = fake.outbound.find((frame) => frame.type === 'extension_ui_response' && frame.id === 'ask-public-1');
    expect(response).toBeDefined();
    expect(JSON.stringify(response)).toContain('Green');
    const resolved = eventsOf(harness.driver.events, 'permission.resolved').at(-1);
    expect(resolved).toMatchObject({ requestId: 'ask-public-1#0', optionId: 'Green' });
    expect(
      harness.driver.remoteMessages.some(
        (message) => message.kind === 'ask_user' && message.answeredOptionId === 'Green',
      ),
    ).toBe(true);

    const promptId = String(fake.requests.findLast((frame) => frame.type === 'prompt')!.id);
    fake.emitLate(promptResultOk(promptId));
    await pending;
    await harness.driver.settleChanges();
    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('审批 select：公开作答回 value=Approve，resolved 与出站帧同源', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('run a command after approval');
    await vi.waitFor(() => {
      expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true);
    }, { timeout: 15_000 });
    await vi.waitFor(() => {
      expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true);
    }, { timeout: 15_000 });

    fake.emitLate(bashApprovalSelect('approval-public-1', 'echo OMP_APPROVAL_OK'));
    const request = eventsOf(harness.driver.events, 'permission.request').at(-1)!;
    expect(request).toMatchObject({ requestId: 'approval-public-1', isQuestion: false });
    expect(request.options.map((option) => option.optionId)).toEqual(['Approve', 'Deny']);

    harness.driver.answerPermission('approval-public-1', 'Approve');
    const response = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === 'approval-public-1',
    );
    expect(response).toMatchObject({ id: 'approval-public-1', value: 'Approve' });
    expect(eventsOf(harness.driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'approval-public-1',
      optionId: 'Approve',
    });

    const promptId = String(fake.requests.findLast((frame) => frame.type === 'prompt')!.id);
    fake.emitLate(promptResultOk(promptId));
    await pending;
    await harness.driver.settleChanges();
    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
  });

  it('审批拒绝：Deny 显式回 value=Deny，resolved 与双端卡片保持 Deny', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('deny the command');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });

    fake.emitLate(bashApprovalSelect('approval-deny-1', 'echo DENY_ME'));
    const request = eventsOf(harness.driver.events, 'permission.request').at(-1)!;
    expect(request).toMatchObject({ requestId: 'approval-deny-1', isQuestion: false });
    expect(request.options.map((option) => option.optionId)).toEqual(['Approve', 'Deny']);

    harness.driver.answerPermission('approval-deny-1', 'Deny');
    expect(
      fake.outbound.find(
        (frame) => frame.type === 'extension_ui_response' && frame.id === 'approval-deny-1',
      ),
    ).toMatchObject({ id: 'approval-deny-1', value: 'Deny' });
    expect(eventsOf(harness.driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'approval-deny-1',
      optionId: 'Deny',
    });

    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    const card = harness.driver.messages.find(
      (message) => message.kind === 'permission' && message.requestId === 'approval-deny-1',
    );
    expect(card).toMatchObject({ kind: 'permission', answeredOptionId: 'Deny' });
    expect(card?.kind === 'permission' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');
    const remoteCard = harness.driver.remoteMessages.find(
      (message) => message.kind === 'permission' && message.requestId === 'approval-deny-1',
    );
    expect(remoteCard).toMatchObject({ kind: 'permission', answeredOptionId: 'Deny' });

    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
    expect(harness.driver.errors).toEqual([]);
  });

  it('ask skip：出站 selectedOptions 为空、resolved 回带 skip（不是取消）', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('ask me a question I will skip');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'ask-skip-1',
      method: 'ask',
      questions: [{ id: 'color', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Green' }] }],
    });
    const request = await waitForAskRequest(harness, 1);
    expect(request.requestId).toBe('ask-skip-1#0');
    expect(request.options.map((option) => option.optionId)).toEqual(['Red', 'Green', 'skip']);

    harness.driver.answerPermission(request.requestId, 'skip');

    const response = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === 'ask-skip-1',
    );
    expect(response).toEqual({
      type: 'extension_ui_response',
      id: 'ask-skip-1',
      answers: [{ id: 'color', selectedOptions: [] }],
    });
    expect(eventsOf(harness.driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: request.requestId,
      optionId: 'skip',
    });

    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    const card = harness.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === request.requestId,
    );
    // 用户显式点了「跳过」= 作答过；不得落成「未回答（已取消）」。
    expect(card).toMatchObject({ kind: 'ask_user', answeredOptionId: 'skip' });
    expect(card?.kind === 'ask_user' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');

    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().unsettledPermissions).toEqual([]);
  });

  it('ask customInput：自由文本走 customInput，卡片保留 __note__ 与原文', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('ask me a question I will answer in free text');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'ask-note-1',
      method: 'ask',
      questions: [{ id: 'color', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Green' }] }],
    });
    const request = await waitForAskRequest(harness, 1);

    harness.driver.answerPermission(request.requestId, undefined, 'my custom color');

    const response = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === 'ask-note-1',
    );
    expect(response).toEqual({
      type: 'extension_ui_response',
      id: 'ask-note-1',
      answers: [{ id: 'color', selectedOptions: [], customInput: 'my custom color' }],
    });
    expect(eventsOf(harness.driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: request.requestId,
      note: 'my custom color',
    });

    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    const card = harness.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === request.requestId,
    );
    expect(card).toMatchObject({
      kind: 'ask_user',
      answeredOptionId: '__note__',
      answeredNote: 'my custom color',
    });
    expect(card?.kind === 'ask_user' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');

    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('回退 select（Other）自由文本：两步接力回填 input，不出第二张卡且保留 __note__ 卡片', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('fallback select free text');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'sel-ft-pipe',
      method: 'select',
      title: '怎么落地？',
      options: ['方案 A', '方案 B', 'Other (type your own)'],
    });
    const request = await waitForAskRequest(harness, 1);
    expect(request.requestId).toBe('sel-ft-pipe');

    harness.driver.answerPermission(request.requestId, undefined, '仅前端 mock');

    const firstResponse = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === 'sel-ft-pipe',
    );
    expect(firstResponse).toEqual({
      type: 'extension_ui_response',
      id: 'sel-ft-pipe',
      value: 'Other (type your own)',
    });

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'in-ft-pipe',
      method: 'input',
      title: 'Other (type your own)',
    });
    const secondResponse = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === 'in-ft-pipe',
    );
    expect(secondResponse).toEqual({
      type: 'extension_ui_response',
      id: 'in-ft-pipe',
      value: '仅前端 mock',
    });

    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    expect(askRequests(harness)).toHaveLength(1);
    const desktopCards = harness.driver.messages.filter((message) => message.kind === 'ask_user');
    expect(desktopCards).toHaveLength(1);
    expect(desktopCards[0]).toMatchObject({
      kind: 'ask_user',
      requestId: 'sel-ft-pipe',
      answeredOptionId: '__note__',
      answeredNote: '仅前端 mock',
    });
    const remoteCards = harness.driver.remoteMessages.filter((message) => message.kind === 'ask_user');
    expect(remoteCards).toHaveLength(1);
    expect(remoteCards[0]).toMatchObject({
      kind: 'ask_user',
      requestId: 'sel-ft-pipe',
      answeredOptionId: '__note__',
      answeredNote: '仅前端 mock',
    });

    const summary = harness.driver.finalize();
    expect(summary.violations).toEqual([]);
    expect(summary.unsettledPermissions).toEqual([]);
  });

  it('ask 多选：数组作答原样进 selectedOptions，resolved/卡片保留 answeredOptionIds', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('ask me a multi-select question');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'ask-multi-1',
      method: 'ask',
      questions: [
        {
          id: 'color',
          question: 'Pick any colors',
          multi: true,
          options: [{ label: 'Red' }, { label: 'Green' }, { label: 'Blue' }],
        },
      ],
    });
    const request = await waitForAskRequest(harness, 1);
    expect(request.multiSelect).toBe(true);

    harness.driver.answerPermission(request.requestId, ['Red', 'Blue']);

    const response = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === 'ask-multi-1',
    );
    expect(response).toEqual({
      type: 'extension_ui_response',
      id: 'ask-multi-1',
      answers: [{ id: 'color', selectedOptions: ['Red', 'Blue'] }],
    });
    expect(eventsOf(harness.driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: request.requestId,
      optionId: ['Red', 'Blue'],
    });

    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    const card = harness.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === request.requestId,
    );
    expect(card).toMatchObject({
      kind: 'ask_user',
      answeredOptionIds: ['Red', 'Blue'],
      answeredOptionId: 'Red',
    });
    expect(card?.kind === 'ask_user' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');

    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('ask __back__：回到上一题并改答，最终一次整单 answers', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('ask two questions and go back');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'ask-back-1',
      method: 'ask',
      questions: [
        { id: 'color', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Green' }] },
        { id: 'size', question: 'Which size?', options: [{ label: 'S' }, { label: 'M' }] },
      ],
    });

    const first = await waitForAskRequest(harness, 1);
    expect(first.requestId).toBe('ask-back-1#0');
    // omp 只在 idx>0 时下发 canBack；首题缺省即为不可回退（不硬造 false）。
    expect(first.canBack).toBeUndefined();
    harness.driver.answerPermission(first.requestId, 'Red');

    const second = await waitForAskRequest(harness, 2);
    expect(second.requestId).toBe('ask-back-1#1');
    expect(second.canBack).toBe(true);

    harness.driver.answerPermission(second.requestId, ASK_BACK_OPTION_ID);
    const back = await waitForAskRequest(harness, 3);
    expect(back.requestId).toBe(first.requestId);
    expect(eventsOf(harness.driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: second.requestId,
    });

    harness.driver.answerPermission(back.requestId, 'Green');
    const secondAgain = await waitForAskRequest(harness, 4);
    expect(secondAgain.requestId).toBe(second.requestId);
    harness.driver.answerPermission(secondAgain.requestId, 'M');

    const responses = fake.outbound.filter((frame) => frame.type === 'extension_ui_response');
    expect(responses).toHaveLength(1);
    expect(responses[0]).toEqual({
      type: 'extension_ui_response',
      id: 'ask-back-1',
      answers: [
        { id: 'color', selectedOptions: ['Green'] },
        { id: 'size', selectedOptions: ['M'] },
      ],
    });

    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    const firstCard = harness.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === first.requestId,
    );
    expect(firstCard).toMatchObject({ kind: 'ask_user', answeredOptionId: 'Green' });
    const secondCard = harness.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === second.requestId,
    );
    expect(secondCard).toMatchObject({ kind: 'ask_user', answeredOptionId: 'M' });
    expect(
      harness.driver.messages.some(
        (message) => message.kind === 'ask_user' && message.answeredOptionId === '__cancelled__',
      ),
    ).toBe(false);

    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
    expect(harness.driver.finalize().unsettledPermissions).toEqual([]);
  });

  it('失败的 edit：isError 终态保留 diff/locations，ChangeTracker 不记成功变更', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const path = join(harness.cwd, 'src', 'failed-edit.ts');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'before\n', 'utf8');

    const pending = harness.driver.prompt('edit a file that cannot be written');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });
    await harness.driver.settleChanges();

    fake.emitLate({
      type: 'tool_execution_start',
      toolCallId: 'edit-failed-1',
      toolName: 'edit',
      args: { path, oldText: 'before', newText: 'after' },
    });
    await vi.waitFor(
      () => {
        expect(
          eventsOf(harness.driver.events, 'tool.upsert').some(
            (event) => event.toolCallId === 'edit-failed-1' && event.content?.diff?.path === path,
          ),
        ).toBe(true);
      },
      { timeout: 15_000 },
    );
    // 工具可能成功写入后才失败：盘上已变，终态仍是 isError。
    writeFileSync(path, 'after\n', 'utf8');
    fake.emitLate({
      type: 'tool_execution_end',
      toolCallId: 'edit-failed-1',
      toolName: 'edit',
      isError: true,
      result: { content: [{ type: 'text', text: 'EACCES: permission denied' }] },
    });
    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    const cards = eventsOf(harness.driver.events, 'tool.upsert').filter(
      (event) => event.toolCallId === 'edit-failed-1',
    );
    const terminal = cards.at(-1)!;
    expect(terminal.status).toBe('failed');
    expect(terminal.content?.text).toBe('EACCES: permission denied');
    expect(terminal.content?.diff).toEqual({ path, oldText: 'before', newText: 'after' });
    // omp RPC 的终止帧没有 paths 字段：locations 只能来自 result.details.path（本帧没给）。
    // 结构面以 diff.path 为准，不得从 args 臆造 locations。
    expect(terminal.locations).toBeUndefined();

    expect(await harness.driver.changes()).toEqual([]);
    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
    expect(harness.driver.errors).toEqual([]);
  });

  it('引擎重试 recovered：scheduled → recovered 先于 turn.ended，正文不重复', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('retry then recover');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });

    fake.emitLate({
      type: 'auto_retry_start',
      errorId: 101,
      attempt: 1,
      maxAttempts: 3,
      delayMs: 50,
      errorMessage: 'rate limited',
    });
    await vi.waitFor(
      () => expect(eventsOf(harness.driver.events, 'turn.retry.scheduled')).toHaveLength(1),
      { timeout: 15_000 },
    );
    fake.emitLate({ type: 'auto_retry_end', errorId: 101, success: true, attempt: 2 });
    await vi.waitFor(
      () => expect(eventsOf(harness.driver.events, 'turn.retry.recovered')).toHaveLength(1),
      { timeout: 15_000 },
    );
    // omp 引擎只发 auto_retry_start/end：没有 started 中间态，不得硬造。
    expect(eventsOf(harness.driver.events, 'turn.retry.started')).toEqual([]);

    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    const events = harness.driver.events;
    const recoveredIndex = events.findIndex((event) => event.type === 'turn.retry.recovered');
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    expect(recoveredIndex).toBeGreaterThanOrEqual(0);
    expect(recoveredIndex).toBeLessThan(endedIndex);
    expect(events[recoveredIndex]).toMatchObject({ attempts: 2, source: 'engine' });
    expect(eventsOf(events, 'turn.ended')[0]?.stopReason).toBe('end_turn');
    // 重试帧本身不得产出正文副本：只有 partialTurn 的那一条流式正文。
    expect(
      harness.driver.messages.filter((message) => message.kind === 'text').map((message) => message.text),
    ).toEqual(['partial answer']);
    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().activeRetries).toEqual([]);
    expect(harness.driver.errors).toEqual([]);
  });

  it('引擎重试 exhausted：先于 turn.ended 结清，随后新 prompt 正常成回合', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('retry until exhausted');
    await vi.waitFor(() => expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true), {
      timeout: 15_000,
    });
    await vi.waitFor(() => expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true), {
      timeout: 15_000,
    });

    fake.emitLate({
      type: 'auto_retry_start',
      errorId: 202,
      attempt: 2,
      maxAttempts: 2,
      delayMs: 10,
      errorMessage: 'upstream 529',
    });
    await vi.waitFor(
      () => expect(eventsOf(harness.driver.events, 'turn.retry.scheduled')).toHaveLength(1),
      { timeout: 15_000 },
    );
    fake.emitLate({
      type: 'auto_retry_end',
      errorId: 202,
      success: false,
      attempt: 2,
      finalError: 'upstream 529',
    });
    await vi.waitFor(
      () => expect(eventsOf(harness.driver.events, 'turn.retry.exhausted')).toHaveLength(1),
      { timeout: 15_000 },
    );

    fake.emitLate(promptResultError(lastPromptRequestId(harness)));
    await pending;
    await harness.driver.settleChanges();

    const events = harness.driver.events;
    const exhaustedIndex = events.findIndex((event) => event.type === 'turn.retry.exhausted');
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    expect(exhaustedIndex).toBeGreaterThanOrEqual(0);
    expect(exhaustedIndex).toBeLessThan(endedIndex);
    expect(eventsOf(events, 'turn.ended')[0]?.stopReason).toBe('error');
    expect(harness.driver.finalize().activeRetries).toEqual([]);
    expect(harness.driver.finalize().violations).toEqual([]);

    // 队列不被锁死：耗尽后第二次 prompt 仍能完整走完。
    const secondPrompt = harness.driver.prompt('prompt after retry exhaustion');
    await vi.waitFor(
      () =>
        expect(
          fake.requests.filter((frame) => frame.type === 'prompt').length,
        ).toBe(2),
      { timeout: 15_000 },
    );
    // fake 的 partialTurn 在下一 tick 才发 agent_start：先让第二回合真正开跑，
    // 否则迟到的 agent_start 会在 prompt_result 之后另起一个自发回合。
    await vi.waitFor(
      () => expect(fake.inbound.filter((frame) => frame.type === 'agent_start')).toHaveLength(2),
      { timeout: 15_000 },
    );
    fake.emitLate(promptResultOk(lastPromptRequestId(harness)));
    await secondPrompt;
    await harness.driver.settleChanges();

    expect(eventsOf(harness.driver.events, 'turn.started')).toHaveLength(2);
    expect(eventsOf(harness.driver.events, 'turn.ended')).toHaveLength(2);
    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
    expect(harness.driver.errors).toEqual([]);
  });

  it('子代理：lifecycle + progress + 异步结果 → 任务书/模型/统计/结果双端保留', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;
    const pending = harness.driver.prompt('delegate to a subagent');
    await vi.waitFor(() => {
      expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true);
    }, { timeout: 15_000 });
    await vi.waitFor(() => {
      expect(fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true);
    }, { timeout: 15_000 });

    fake.emitLate(subagentLifecycle({ detached: false }));
    fake.emitLate(subagentProgress({ detached: false }));
    await vi.waitFor(() => {
      expect(
        eventsOf(harness.driver.events, 'tool.upsert').some(
          (event) =>
            event.toolCallId === 'call_1' && event.content?.subagent?.stats?.totalTokens === 5384,
        ),
      ).toBe(true);
    }, { timeout: 15_000 });

    fake.emitLate(asyncResultEnvelope('SubOk', 'SUB_OK'));
    fake.emitLate(subagentLifecycle({ status: 'completed', detached: false }));
    const promptId = String(fake.requests.findLast((frame) => frame.type === 'prompt')!.id);
    fake.emitLate(promptResultOk(promptId));
    await pending;
    await harness.driver.settleChanges();

    const card = harness.driver.messages.find(
      (message) => message.kind === 'tool_call' && message.toolCallId === 'call_1',
    );
    expect(card).toBeDefined();
    expect(card?.kind === 'tool_call' ? card.status : undefined).toBe('completed');
    expect(card?.kind === 'tool_call' ? card.content?.taskPrompt : undefined).toBe('Reply with SUB_OK');
    expect(card?.kind === 'tool_call' ? card.content?.subagent?.model : undefined).toBe(
      'wb/deepseek-v4.1-flash:max',
    );
    expect(card?.kind === 'tool_call' ? card.content?.subagent?.stats?.totalTokens : undefined).toBe(5384);
    expect(card?.kind === 'tool_call' ? card.content?.text : undefined).toBe('SUB_OK');

    const remoteCard = harness.driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.task?.taskPrompt === 'Reply with SUB_OK',
    );
    expect(remoteCard?.kind === 'tool_call' ? remoteCard.task?.taskPrompt : undefined).toBe(
      'Reply with SUB_OK',
    );
    expect(remoteCard?.kind === 'tool_call' ? remoteCard.task?.subagent?.model : undefined).toBe(
      'wb/deepseek-v4.1-flash:max',
    );

    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
    expect(harness.driver.errors).toEqual([]);
  });

  it('dispose 以 cancelled 结清在途回合，迟到帧不得产生新事件', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;

    const pending = harness.driver.prompt('销毁我');
    const pendingOutcome = pending.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    );
    await vi.waitFor(() => {
      expect(harness.driver.messages.some((message) => message.kind === 'text')).toBe(true);
    }, { timeout: 15_000 });
    await harness.driver.settleChanges();
    expect(harness.driver.errors).toEqual([]);

    await harness.driver.dispose();
    await expect(pendingOutcome).resolves.toBe('resolved');
    const afterDispose = harness.driver.messages.slice();

    const eventsAfterDispose = harness.driver.events.length;
    fake.emitLate({
      type: 'message_update',
      messageId: 'msg-late',
      assistantMessageEvent: { type: 'text_delta', delta: 'LATE_FRAME_TEXT' },
    });
    fake.emitLate({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'LATE_FRAME_TEXT' }], stopReason: 'stop' },
    });
    fake.emitLate({ type: 'prompt_result', id: 'p-late', status: 'completed', sessionSettled: true });
    expect(harness.driver.events).toHaveLength(eventsAfterDispose);

    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('cancelled');
    expect(harness.driver.finalize().violations).toEqual([]);
    expect(harness.driver.finalize().openTurns).toEqual([]);
    expect(harness.driver.messages).toEqual(afterDispose);
    expect(harness.driver.messages.filter((message) => message.kind === 'text').map((message) => message.text)).toEqual([
      'partial answer',
    ]);
  });

  it('FakeOmpTransport 出站契约校验可失败性自检：非法 select.value 与非法 ask.answers 均被拦截记录', async () => {
    const harness = makeHarness({ autoCompletePrompts: false });
    await harness.start();
    const fake = harness.fake;

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'sel-check-1',
      method: 'select',
      title: 'Pick one',
      options: ['Alpha', 'Beta'],
    });
    fake.send({
      type: 'extension_ui_response',
      id: 'sel-check-1',
      value: 'NotInOptions',
    });
    expect(fake.contractViolations.some((v) => v.includes('select(sel-check-1)'))).toBe(true);

    fake.emitLate({
      type: 'extension_ui_request',
      id: 'ask-check-1',
      method: 'ask',
      questions: [
        {
          id: 'q1',
          question: 'Pick one',
          options: [{ label: 'Alpha' }, { label: 'Beta' }],
          multi: false,
        },
      ],
    });
    fake.send({
      type: 'extension_ui_response',
      id: 'ask-check-1',
      answers: [{ id: 'q1', selectedOptions: ['Alpha'], customInput: 'conflict' }],
    });
    expect(fake.contractViolations.some((v) => v.includes('single-choice'))).toBe(true);

    await harness.driver.dispose();
  });
});
