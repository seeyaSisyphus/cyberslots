/**
 * SessionManager × messageStore 集成测试 —— 权威迁移的核心接线：
 * 引擎事件在 forward() 折叠进主进程消息库（ops 随信封下发 + turn.ended 快照
 * 与 digest），渲染层只是视图；磁盘读不再依赖渲染层在不在场。
 *
 * 同 SessionManager.checkpoint.test.ts 的夹具（vi.mock('electron') + tmp userData）。
 */
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CodeSelection, EngineEvent, EngineEventEnvelope, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { serializeSelections } from '@shared/selectionChips';

import { SessionManager } from './SessionManager';
import { hasUnsettledToolCards } from './historyRecovery';
import { createTestSessionManager, sessionManagerSeam } from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
/** 本用例集建过的 SessionManager：收尾前必须先等它们各自的写链落地。
 *  原因（实测 A/B 撞车）：forward() 的 turn.ended 快照是 fire-and-forget，
 *  消息库的 dir 取值又是**写那一刻**才解析的；用例不等写链就进 afterEach
 *  换 state.dir / 删目录，迟到的那笔写会落到**下一个用例**的目录里，与它的
 *  快照抢同一个 messages/<id>.json.tmp —— 先到的 rename 吃掉 tmp，后到的
 *  ENOENT（「渲染层全程不在场」用例由此随机红）。 */
const managers: SessionManager[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const sm of managers.splice(0)) {
    await sm.flushMessageWrites().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-msgstore-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir, {
    // 全新安装默认语言已改为 en（df276b09e）；本套件锚定中文 Goal 公告，显式切 zh。
    language: 'zh',
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
    workspaces: [],
  });
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id, engine, title: id, cwd: '', chatMode: 'chat',
    modelId: 'deepseek-chat', permissionMode: 'default', planMode: false,
    status: 'idle', createdAt: 1, updatedAt: 1, pinned: false,
  } as SessionMeta;
}

/** 私有会话表（本文件唯一窄化口）：只在种会话/取活会话时用；其余一律走公开 API。 */
function sessionsOf(sm: SessionManager): Map<string, unknown> {
  return (sm as unknown as { sessions: Map<string, unknown> }).sessions;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId): void {
  sessionsOf(sm).set(id, {
    meta: metaOf(id, engine),
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

const fire = (sm: SessionManager, sessionId: string, event: EngineEvent): void => {
  (sm as unknown as { onEngineEvent: (s: string, e: EngineEvent) => void }).onEngineEvent(sessionId, event);
};

const snapFile = (id: string) => join(state.dir, 'messages', `${id}.json`);
const jrnlFile = (id: string) => join(state.dir, 'messages', `${id}.journal.jsonl`);

/** 捕获转发批（渲染层 target 桩）。 */
function attachTarget(sm: SessionManager): EngineEventEnvelope[][] {
  const batches: EngineEventEnvelope[][] = [];
  (sm as unknown as { attach: (t: unknown) => void }).attach({
    isDestroyed: () => false,
    send: (_ch: string, batch: EngineEventEnvelope[]) => batches.push(batch),
  });
  return batches;
}

/** 立即兑现 16ms 合批（不等定时器）。 */
function flushBatch(sm: SessionManager): void {
  (sm as unknown as { flushBatch: () => void }).flushBatch();
}

/** 取指定 toolCallId 的工具卡（消息库直读；窄化判别在 find 的谓词里完成，
 *  返回的联合收窄到 tool_call 一支）。 */
function cardOf(
  sm: SessionManager,
  sessionId: string,
  toolCallId: string,
): Extract<UnifiedMessage, { kind: 'tool_call' }> | undefined {
  return sm.getMessages(sessionId).find(
    (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
      m.kind === 'tool_call' && m.toolCallId === toolCallId,
  );
}

interface OrderingAdapter {
  prompt: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

function orderingAdapter(sm: SessionManager, id: string, onPrompt?: () => void): OrderingAdapter {
  return {
    prompt: vi.fn(async () => onPrompt?.()),
    steer: vi.fn(async () => true),
    cancel: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
  };
}

function injectOrderingSession(sm: SessionManager, id: string, engine: EngineId, adapter: OrderingAdapter): void {
  sessionsOf(sm).set(id, {
    meta: { ...metaOf(id, engine), status: 'running' },
    adapter,
    adapterEpoch: 0,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

function orderingLive(sm: SessionManager, id: string): { adapter?: OrderingAdapter; starting?: Promise<void> } {
  return sessionsOf(sm).get(id) as { adapter?: OrderingAdapter; starting?: Promise<void> };
}

const messageKinds = (messages: UnifiedMessage[]): string[] => messages.map((message) => message.kind);
const orderingTicks = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

describe('中断静默栅栏与已退场回合门控', () => {
  it('cancel 后紧邻 prompt 等旧 turn.ended；旧新帧被拦截而已有工具终态原位放行', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1', () => {
      fire(sm, 's1', { type: 'turn.started', turnId: 2 });
      fire(sm, 's1', { type: 'text.delta', turnId: 2, text: 'T2' });
      fire(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    });
    injectOrderingSession(sm, 's1', 'claude', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });

    await sm.cancel('s1');
    let earlyResolved = false;
    const delivery = sm.prompt('s1', '继续', undefined, undefined, 'u2', 'user', undefined, 'dispatch');
    void delivery.then(() => {
      earlyResolved = true;
    });
    await orderingTicks();
    const earlyPromptCalls = adapter.prompt.mock.calls.length;
    expect(earlyResolved).toBe(false);
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' });
    await delivery;
    await orderingTicks();

    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: 'OLD_LATE' });
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 'old-new-tool', status: 'in_progress' });
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });

    const messages = sm.getMessages('s1');
    expect(earlyPromptCalls).toBe(0);
    expect(messageKinds(messages)).toEqual(['tool_call', 'turn_end', 'user', 'text', 'turn_end']);
    expect(messages.map((m) => m.id)).not.toContain('old-new-tool');
    expect(messages.some((m) => m.kind === 'text' && m.text.includes('OLD_LATE'))).toBe(false);
    expect(messages[0]).toMatchObject({ kind: 'tool_call', toolCallId: 't1', status: 'completed' });
    expect(messages[2]).toMatchObject({ kind: 'user', id: 'u2', turnId: 2 });
  });

  it('starting 恢复完成也不能越过取消屏障提前落库或抢占 turn.started', async () => {
    const sm = makeSM();
    injectOrderingSession(sm, 's1', 'antigravity', orderingAdapter(sm, 's1'));
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    await sm.cancel('s1');

    const nextAdapter = orderingAdapter(sm, 's1', () => {
      fire(sm, 's1', { type: 'turn.started', turnId: 2 });
      fire(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    });
    const live = orderingLive(sm, 's1');
    live.adapter = nextAdapter;
    let finishStart!: () => void;
    live.starting = new Promise<void>((resolve) => {
      finishStart = resolve;
    });

    const delivery = sm.prompt('s1', '继续', undefined, undefined, 'u2', 'user', undefined, 'dispatch');
    finishStart();
    await orderingTicks();
    const earlyPromptCalls = nextAdapter.prompt.mock.calls.length;
    const earlyPersisted = sm.getMessages('s1').some((m) => m.id === 'u2');
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' });
    await delivery;
    await orderingTicks();

    expect(earlyPromptCalls).toBe(0);
    expect(earlyPersisted).toBe(false);
    expect(messageKinds(sm.getMessages('s1'))).toEqual(['turn_end', 'user', 'turn_end']);
    expect(sm.getMessages('s1')[1]).toMatchObject({ id: 'u2', turnId: 2 });
  });

  it('启动失败未落库时也通知撤下 pending，同时保留原始错误', async () => {
    const sm = makeSM();
    injectOrderingSession(sm, 's1', 'claude', orderingAdapter(sm, 's1'));
    orderingLive(sm, 's1').starting = Promise.reject(new Error('spawn failed'));
    const batches = attachTarget(sm);

    await expect(sm.prompt('s1', '继续', undefined, undefined, 'u2', 'user', undefined, 'dispatch')).rejects.toThrow('spawn failed');

    expect(sm.getMessages('s1').some((m) => m.id === 'u2')).toBe(false);
    flushBatch(sm);
    expect(batches.flat().map((envelope) => envelope.event).find((event) => event.type === 'session.dispatchAborted')).toMatchObject({
      type: 'session.dispatchAborted',
      messageId: 'u2',
      origin: 'user',
      persisted: false,
      phase: 'runtime',
    });
  });

  it('turn.ended 不到达时按有界超时退役旧适配器并放行下一次发送', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    const oldAdapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'claude', oldAdapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    await sm.cancel('s1');

    const nextAdapter = orderingAdapter(sm, 's1', () => {
      fire(sm, 's1', { type: 'turn.started', turnId: 2 });
      fire(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    });
    const live = orderingLive(sm, 's1');
    let finishStart!: () => void;
    live.starting = new Promise<void>((resolve) => {
      finishStart = resolve;
    });
    const delivery = sm.prompt('s1', '继续', undefined, undefined, 'u2', 'user', undefined, 'dispatch');
    await vi.advanceTimersByTimeAsync(3_999);
    expect(oldAdapter.prompt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    live.adapter = nextAdapter;
    finishStart();
    await delivery;

    expect(oldAdapter.dispose).toHaveBeenCalledTimes(1);
    expect(messageKinds(sm.getMessages('s1'))).toEqual(['turn_end', 'user', 'turn_end']);
    expect(sm.getMessages('s1')[1]).toMatchObject({ id: 'u2', turnId: 2 });
  });

  it('cancel 异步执行期间发起 prompt 必须等 cancel 完成与 turn.ended 收口后再落库', async () => {
    const sm = makeSM();
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const adapter = orderingAdapter(sm, 's1', () => {
      fire(sm, 's1', { type: 'turn.started', turnId: 2 });
      fire(sm, 's1', { type: 'text.delta', turnId: 2, text: 'T2' });
      fire(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    });
    adapter.cancel.mockImplementation(() => cancelGate);
    injectOrderingSession(sm, 's1', 'antigravity', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: 'OLD_PART' });

    const cancelling = sm.cancel('s1');
    const delivery = sm.prompt('s1', '继续', undefined, undefined, 'u2', 'user', undefined, 'dispatch');
    await orderingTicks();

    expect(adapter.prompt).not.toHaveBeenCalled();
    expect(sm.getMessages('s1').some((m) => m.id === 'u2')).toBe(false);

    releaseCancel();
    await cancelling;
    await orderingTicks();
    expect(adapter.prompt).not.toHaveBeenCalled();
    expect(sm.getMessages('s1').some((m) => m.id === 'u2')).toBe(false);

    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' });
    await delivery;
    await orderingTicks();

    expect(messageKinds(sm.getMessages('s1'))).toEqual(['text', 'turn_end', 'user', 'text', 'turn_end']);
    expect(sm.getMessages('s1')[2]).toMatchObject({ id: 'u2', turnId: 2 });
  });

  it('adapter.preparePrompt 期间出现的自起接续先收口于用户消息之前，不抢占 dispatchOwner', async () => {
    const sm = makeSM();
    const preparePrompt = vi.fn(async () => {
      fire(sm, 's1', { type: 'turn.started', turnId: 1 });
      fire(sm, 's1', { type: 'thinking.delta', turnId: 1, text: 'PRE_PROMPT_SELF_RESUME' });
      fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'background' });
    });
    const adapter = {
      ...orderingAdapter(sm, 's1', () => {
        fire(sm, 's1', { type: 'turn.started', turnId: 2 });
        fire(sm, 's1', { type: 'text.delta', turnId: 2, text: 'ANSWER_TO_U2' });
        fire(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
      }),
      preparePrompt,
    };
    sessionsOf(sm).set('s1', {
      meta: { ...metaOf('s1', 'antigravity'), status: 'idle' },
      adapter,
      adapterEpoch: 0,
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });

    await sm.prompt('s1', '我的新问题', undefined, undefined, 'u2', 'user', undefined, 'dispatch');
    const msgs = sm.getMessages('s1');
    expect(preparePrompt).toHaveBeenCalledTimes(1);
    expect(messageKinds(msgs)).toEqual(['thinking', 'user', 'text', 'turn_end']);
    expect(msgs[0]).toMatchObject({ kind: 'thinking', text: 'PRE_PROMPT_SELF_RESUME', turnId: 1 });
    expect(msgs[1]).toMatchObject({ kind: 'user', id: 'u2', turnId: 2 });
    expect(msgs[2]).toMatchObject({ kind: 'text', text: 'ANSWER_TO_U2', turnId: 2 });
  });

  it('并发 preparePrompt 中陈旧调用失败取消时带各自 token，不得误用无参 cancelPreparedPrompt 抹掉新调用持有', async () => {
    const sm = makeSM();
    let releasePrepA!: () => void;
    let releasePrepB!: () => void;
    const cancelCalls: Array<string | undefined> = [];
    const tokensSeen: Array<string | undefined> = [];
    const preparePrompt = vi.fn((_effort?: string, token?: string) => {
      tokensSeen.push(token);
      if (tokensSeen.length === 1) {
        return new Promise<void>((resolve) => {
          releasePrepA = resolve;
        });
      }
      return new Promise<void>((resolve) => {
        releasePrepB = resolve;
      });
    });
    const cancelPreparedPrompt = vi.fn((token?: string) => {
      cancelCalls.push(token);
    });
    let releasePromptB!: () => void;
    const adapter = {
      ...orderingAdapter(sm, 's1', () => new Promise<void>((resolve) => { releasePromptB = resolve; })),
      preparePrompt,
      cancelPreparedPrompt,
    };
    sessionsOf(sm).set('s1', {
      meta: { ...metaOf('s1', 'antigravity'), status: 'idle' },
      adapter,
      adapterEpoch: 0,
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });

    const pA = sm.prompt('s1', 'A', undefined, undefined, 'uA', 'user');
    await vi.waitFor(() => expect(tokensSeen).toHaveLength(1));
    // 让 A 在进入 prompt 内（adapter handoff 前）处于已持有 prepareToken 的窗口；期间 B 并发进入 preparePrompt
    const pB = sm.prompt('s1', 'B', undefined, undefined, 'uB', 'user');
    await vi.waitFor(() => expect(tokensSeen).toHaveLength(2));
    expect(tokensSeen[0]).toBeTruthy();
    expect(tokensSeen[1]).toBeTruthy();
    expect(tokensSeen[0]).not.toBe(tokensSeen[1]);

    // 取消全局/当前在途或让 A 先被 abort：验证 A 清理传入的是 tokenA，而非无参或 tokenB
    await sm.cancel('s1');
    releasePrepA();
    releasePrepB();
    releasePromptB?.();
    await Promise.allSettled([pA, pB]);
    expect(cancelCalls).toContain(tokensSeen[0]);
    expect(cancelCalls).toContain(tokensSeen[1]);
  });
});

describe('无逐条确认引擎的 steer 消费边界', () => {
  it('工具原位收尾后、下段新输出前回显；不在受理时插入工具组', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'kimi', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });

    await expect(sm.steer('s1', '换个方向', undefined, 'guide-1')).resolves.toBe(true);
    const echoedAtAccept = sm.getMessages('s1').some((m) => m.id === 'guide-1');
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    expect(sm.getMessages('s1')[0]).toMatchObject({ toolCallId: 't1', status: 'completed' });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '新输出' });

    const messages = sm.getMessages('s1');
    expect(echoedAtAccept).toBe(false);
    expect(messageKinds(messages)).toEqual(['tool_call', 'user', 'text']);
    expect(messages[1]).toMatchObject({ id: 'guide-1', turnId: 1, text: '换个方向' });
    expect(adapter.steer).toHaveBeenCalledTimes(1);
  });

  it('回合无新输出时在 turn_end 后兑现且不二次 prompt（旧回合统计行不挂在 steer 气泡下方）', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'pi', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });
    await expect(sm.steer('s1', '收尾后调整', undefined, 'guide-2')).resolves.toBe(true);
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    expect(messageKinds(sm.getMessages('s1'))).toEqual(['tool_call', 'turn_end', 'user']);
    expect(sm.getMessages('s1')[2]).toMatchObject({ id: 'guide-2', turnId: 0 });
    expect(adapter.steer).toHaveBeenCalledTimes(1);
    expect(adapter.prompt).not.toHaveBeenCalled();
  });

  it('turn.ended 与边界 user.echo 共用落盘提交单元：digest、磁盘快照与重启重水合一致', async () => {
    const sm = makeSM();
    const batches = attachTarget(sm);
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'pi', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });
    await expect(sm.steer('s1', '收尾后调整', undefined, 'guide-2')).resolves.toBe(true);
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.flushMessageWrites('s1');
    flushBatch(sm);

    const live = sm.getMessages('s1');
    expect(messageKinds(live)).toEqual(['tool_call', 'turn_end', 'user']);
    const endEnvelope = batches.flat().find((envelope) => envelope.event.type === 'turn.ended');
    const echoEnvelope = batches.flat().find((envelope) => envelope.event.type === 'user.echo');
    expect(endEnvelope?.digest).toBeUndefined();
    expect(echoEnvelope?.digest).toBe(sessionManagerSeam(sm).messageStore.digestOf('s1'));
    expect(JSON.parse(readFileSync(snapFile('s1'), 'utf8'))).toEqual(live);

    const restarted = makeSM();
    expect(restarted.getMessages('s1')).toEqual(live);
    expect(sessionManagerSeam(restarted).messageStore.digestOf('s1')).toBe(echoEnvelope?.digest);
  });

  it('steer 回显取显示文本：排队项引导进回合后气泡无信封', async () => {
    const codeSel: CodeSelection = {
      id: 'sel-1',
      path: 'D:/repo/src/tracer.js',
      fileName: 'tracer.js',
      ext: 'js',
      startLine: 116,
      endLine: 119,
      text: 'const a = 1;\nconst b = 2;',
    };
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const texts: string[] = [];
    const live = sessionsOf(sm).get('s1') as { adapter?: unknown };
    live.adapter = {
      prompt: async (text: string) => {
        texts.push(text);
      },
      steer: async (text: string) => {
        texts.push(text);
        return true;
      },
      cancel: async () => undefined,
      dispose: async () => undefined,
      snapshotInFlightUsage: () => null,
    };
    const typed = '改成先判空再初始化';
    await sm.steer('s1', serializeSelections([codeSel]) + typed, undefined, 'q-1', typed);

    expect(texts[0]!.startsWith('用户引用了以下代码选区')).toBe(true);
    fire(sm, 's1', { type: 'turn.ended', turnId: 0, stopReason: 'end_turn' });
    expect(sm.getMessages('s1').find((message) => message.id === 'q-1')).toMatchObject({ kind: 'user', text: typed });
  });

  it('无逐条确认引擎在正文流式输出中途 steer：不得劈开正在流式的同一句并插在句中，无后续新输出时落在 turn_end 后', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'pi', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '前半段输出' });

    await expect(sm.steer('s1', '新引导指令', undefined, 'guide-stream')).resolves.toBe(true);
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '继续原句' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    const messages = sm.getMessages('s1');
    expect(messageKinds(messages)).toEqual(['text', 'turn_end', 'user']);
    expect(messages[0]).toMatchObject({ kind: 'text', text: '前半段输出继续原句' });
    expect(messages[2]).toMatchObject({ kind: 'user', id: 'guide-stream', turnId: 0 });
  });

  it('Kimi 2.7.2 steer 切回合回归：旧回合 turn_end 落在 steer 气泡之前，新回合 turn.started 自动认领该气泡', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'kimi', adapter);
    attachTarget(sm);

    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '第一回合正文' });
    sm.outboxEnqueue({ sessionId: 's1', id: 'steer-kimi-split', text: '看看这个定位' });
    const steerRes = await sm.outboxSteer('s1', 'steer-kimi-split');
    expect(steerRes.outcome).toBe('steered');

    // Kimi 2.7.2 收到 prompts:steer 后中断旧 step、结束 turn 1，再开启 turn 2 承载 steer。
    fire(sm, 's1', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 1_440_956,
      usage: { inputTokens: 8_633_247, outputTokens: 32_086 },
      backgroundPending: true,
    });

    const afterTurn1 = sm.getMessages('s1');
    expect(messageKinds(afterTurn1)).toEqual(['text', 'turn_end', 'user']);
    expect(afterTurn1[1]).toMatchObject({ kind: 'turn_end', turnId: 1, durationMs: 1_440_956 });
    expect(afterTurn1[2]).toMatchObject({ kind: 'user', id: 'steer-kimi-split', turnId: 0, text: '看看这个定位' });
    expect(sm.outboxList('s1')).toEqual([]);

    fire(sm, 's1', { type: 'turn.started', turnId: 2 });
    fire(sm, 's1', { type: 'thinking.delta', turnId: 2, text: '核对新指令' });
    fire(sm, 's1', { type: 'text.delta', turnId: 2, text: '已按定位修复' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn', durationMs: 42_000 });

    const finalMsgs = sm.getMessages('s1');
    expect(messageKinds(finalMsgs)).toEqual(['text', 'turn_end', 'user', 'thinking', 'text', 'turn_end']);
    expect(finalMsgs[2]).toMatchObject({ kind: 'user', id: 'steer-kimi-split', turnId: 2 });
    expect(finalMsgs[5]).toMatchObject({ kind: 'turn_end', turnId: 2, durationMs: 42_000 });
  });

  it('原回合以 cancelled 收尾时：未产出新回复的 steer 直接撤销，不落残留气泡且不抢占后续无关回合', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'kimi', adapter);

    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '中止前输出' });
    await expect(sm.steer('s1', '被中止前的引导', undefined, 'guide-cancel')).resolves.toBe(true);
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'cancelled', userStopped: true });
    fire(sm, 's1', { type: 'turn.started', turnId: 2, origin: 'background' });

    const msgs = sm.getMessages('s1');
    expect(messageKinds(msgs)).toEqual(['text', 'turn_end']);
    expect(sm.outboxList('s1')).toEqual([]);
  });

  it('steer 在途期间原回合已 turn.ended 且 steer 受理成功：user.echo 仍落在该 turn_end 之后，新回合启动后自动认领', async () => {
    const sm = makeSM();
    let releaseSteer!: (v: boolean) => void;
    const adapter = orderingAdapter(sm, 's1');
    adapter.steer.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          releaseSteer = resolve;
        }),
    );
    injectOrderingSession(sm, 's1', 'kimi', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '原回合结尾' });

    const steerPromise = sm.steer('s1', '晚一拍的引导', undefined, 'guide-race');
    await orderingTicks();
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    releaseSteer(true);
    await expect(steerPromise).resolves.toBe(true);

    const messages = sm.getMessages('s1');
    expect(messageKinds(messages)).toEqual(['text', 'turn_end', 'user']);
    expect(messages[2]).toMatchObject({ kind: 'user', id: 'guide-race', turnId: 0 });

    fire(sm, 's1', { type: 'turn.started', turnId: 2 });
    expect(sm.getMessages('s1')[2]).toMatchObject({ kind: 'user', id: 'guide-race', turnId: 2 });
  });

  it('可确认引擎未显式传 messageId 调 steer（如 xagent 派发）时补全非空 id，不走 messageIds:[null] 盲兜底', async () => {
    const sm = makeSM();
    const adapter = {
      ...orderingAdapter(sm, 's1'),
      steerConfirmable: true,
    };
    injectOrderingSession(sm, 's1', 'claude', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '先说一半' });

    await expect(sm.steer('s1', '子代理引导')).resolves.toBe(true);
    const passedMessageId = adapter.steer.mock.calls[0]?.[2];
    expect(typeof passedMessageId).toBe('string');
    expect(passedMessageId).toBeTruthy();

    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '后一半' });
    // 未收到 steer.confirmed 前不应被当作无确认引擎在句中强插
    expect(sm.getMessages('s1').some((m) => m.kind === 'user')).toBe(false);

    fire(sm, 's1', { type: 'steer.confirmed', turnId: 1, messageId: passedMessageId as string });
    const steerBubble = sm.getMessages('s1').find((m) => m.kind === 'user');
    expect(steerBubble).toMatchObject({ id: passedMessageId, text: '子代理引导', turnId: 1 });
  });

  it('steer 在 turnOpen=false（如新回合 turn.started 尚未抵达）受理后不得绑死在旧回合号，新回合开始后必随新回合消费', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'kimi', adapter);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '首轮回答' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    // 此时 turnOpen 已关，maxSessionTurnId = 1；以未绑定项挂起，受理时仍不早 echo 也不绑死在 turn 1
    await expect(sm.steer('s1', '回合外补充', undefined, 'guide-pre-open')).resolves.toBe(true);
    expect(sm.getMessages('s1').some((m) => m.id === 'guide-pre-open')).toBe(false);

    fire(sm, 's1', { type: 'turn.started', turnId: 2 });
    fire(sm, 's1', { type: 'text.delta', turnId: 2, text: '次轮回答' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });

    const msgs = sm.getMessages('s1');
    expect(msgs.filter((m) => m.id === 'guide-pre-open')).toHaveLength(1);
    expect(messageKinds(msgs)).toEqual(['text', 'turn_end', 'user', 'text', 'turn_end']);
    expect(msgs[2]).toMatchObject({ kind: 'user', id: 'guide-pre-open', turnId: 2 });
  });

  it('steer + SteerBoundaryNotifying 真实边界通知链：句中续字不劈开，边界就绪后在下段输出前恰好落库一次', async () => {
    const sm = makeSM();
    let boundaryCb: (() => void) | undefined;
    const adapter = {
      ...orderingAdapter(sm, 's1'),
      setSteerBoundaryListener: (cb?: () => void) => {
        boundaryCb = cb;
      },
    };
    // 借 buildAdapter 相同语义直接测 turnOrdering + session 状态：把适配器装入 session 后触发 noteSteerBoundary
    const live = {
      meta: { ...metaOf('s1', 'pi'), status: 'idle' as const },
      adapter,
      adapterEpoch: 0,
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    };
    sessionsOf(sm).set('s1', live);
    adapter.setSteerBoundaryListener(() => {
      sessionManagerSeam(sm).turnOrdering.noteSteerBoundary('s1');
    });

    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '第一句前半', messageId: 'msg-1' });
    await expect(sm.steer('s1', '切段引导', undefined, 'guide-listener')).resolves.toBe(true);

    // 同句后续 delta（无论是否同 messageId）在 boundaryReady=false 时不得劈开原句
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '第一句后半', messageId: 'msg-1' });
    expect(sm.getMessages('s1').some((m) => m.id === 'guide-listener')).toBe(false);

    // 适配器通过 SteerBoundaryNotifying 发出干净边界通知后，新输出前立刻插入 steer 气泡
    boundaryCb?.();
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '第二段新回复', messageId: 'msg-1' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    const msgs = sm.getMessages('s1');
    expect(msgs.filter((m) => m.id === 'guide-listener')).toHaveLength(1);
    expect(messageKinds(msgs)).toEqual(['text', 'user', 'text', 'turn_end']);
    expect(msgs[0]).toMatchObject({ kind: 'text', text: '第一句前半第一句后半' });
    expect(msgs[1]).toMatchObject({ kind: 'user', id: 'guide-listener', text: '切段引导' });
    expect(msgs[2]).toMatchObject({ kind: 'text', text: '第二段新回复' });
  });

  it('同回合存在后台 in_progress 子代理卡（background:true）时，steer 仍在下一段新输出前即时回显并清掉队列引导态', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'omp', adapter);
    attachTarget(sm);

    fire(sm, 's1', { type: 'turn.started', turnId: 25 });
    for (const index of [0, 1, 2]) {
      fire(sm, 's1', {
        type: 'tool.upsert',
        turnId: 25,
        toolCallId: `subagent-card:call_370c56a9400d47bba0252847:${index}`,
        toolKind: 'task',
        toolName: 'task',
        status: 'in_progress',
        content: { background: true, progress: { line: 'Running…' } },
      });
    }

    sm.outboxEnqueue({
      sessionId: 's1',
      id: 'steer-bg-1',
      text: '授权你点击登录，你全权推进',
    });
    const steerRes = await sm.outboxSteer('s1', 'steer-bg-1');
    expect(steerRes.outcome).toBe('steered');
    expect(sm.outboxList('s1')).toMatchObject([{ id: 'steer-bg-1', steering: true, steerAcked: true }]);
    expect(sm.getMessages('s1').some((m) => m.id === 'steer-bg-1')).toBe(false);

    // 既有后台卡的增量更新不是新输出，不得提前触发回显
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 25,
      toolCallId: 'subagent-card:call_370c56a9400d47bba0252847:0',
      status: 'in_progress',
      content: { background: true, progress: { line: 'Step 2…' } },
    });
    expect(sm.getMessages('s1').some((m) => m.id === 'steer-bg-1')).toBe(false);

    // 主流收到针对 steer 的新输出时，必须在 turn_end 前立即回显 user.echo 并清出队列
    fire(sm, 's1', { type: 'text.delta', turnId: 25, text: '已点击登录，继续推进', messageId: 'msg-after-steer' });

    const beforeTurnEnd = sm.getMessages('s1');
    expect(messageKinds(beforeTurnEnd)).toEqual(['tool_call', 'tool_call', 'tool_call', 'user', 'text']);
    expect(beforeTurnEnd[3]).toMatchObject({ id: 'steer-bg-1', turnId: 25, text: '授权你点击登录，你全权推进' });
    expect(beforeTurnEnd[4]).toMatchObject({ kind: 'text', text: '已点击登录，继续推进' });
    expect(sm.outboxList('s1')).toEqual([]);

    fire(sm, 's1', { type: 'turn.ended', turnId: 25, stopReason: 'end_turn', backgroundPending: true });
    const afterTurnEnd = sm.getMessages('s1');
    expect(afterTurnEnd.filter((m) => m.id === 'steer-bg-1')).toHaveLength(1);
    expect(messageKinds(afterTurnEnd)).toEqual(['tool_call', 'tool_call', 'tool_call', 'user', 'text', 'turn_end']);
  });

  it('后台卡/兜底已结算卡与前台阻塞工具并存时：只等前台工具终态，不因后台卡无限扣留', async () => {
    const sm = makeSM();
    const adapter = orderingAdapter(sm, 's1');
    injectOrderingSession(sm, 's1', 'kimi', adapter);

    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bg-subagent',
      toolKind: 'task',
      status: 'in_progress',
      content: { background: true },
    });
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bg-fallback',
      toolKind: 'other',
      status: 'in_progress',
      content: { bgFallbackSettled: true },
    });
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'fg-wait',
      toolKind: 'other',
      status: 'in_progress',
      content: { bgWait: true },
    });

    await expect(sm.steer('s1', '前台完成后切入', undefined, 'guide-mixed')).resolves.toBe(true);
    // 前台工具仍未终态时，哪怕同行又新开了第二个前台工具，也不得打穿工具组中间
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'fg-2',
      toolKind: 'execute',
      status: 'in_progress',
    });
    expect(sm.getMessages('s1').some((m) => m.id === 'guide-mixed')).toBe(false);

    // 前台工具全部完成后，尽管两张后台/兜底卡仍为 in_progress，下段新输出前立刻回显
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 'fg-wait', status: 'completed' });
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 'fg-2', status: 'completed' });
    fire(sm, 's1', { type: 'thinking.delta', turnId: 1, text: '继续执行', messageId: 'm-next' });

    const msgs = sm.getMessages('s1');
    expect(messageKinds(msgs)).toEqual(['tool_call', 'tool_call', 'tool_call', 'tool_call', 'user', 'thinking']);
    expect(msgs[4]).toMatchObject({ id: 'guide-mixed', turnId: 1, text: '前台完成后切入' });
  });
});

describe('SessionManager × messageStore 接线', () => {
  it('引擎事件折叠进主进程消息库：磁盘真相不依赖渲染层', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const batches = attachTarget(sm);

    fire(sm, 's1', { type: 'user.echo', turnId: 0, text: '干活', messageId: 'u1' });
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '先看' });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '再说 `code`' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.flushMessageWrites('s1');

    // 无 dispatchOwner 的手工 echo 不得按末尾位置抢占回合；正文拼接 + turn_end 盖章
    const msgs = sm.getMessages('s1');
    expect(msgs.map((m) => m.kind)).toEqual(['user', 'text', 'turn_end']);
    expect(msgs[0]).toMatchObject({ kind: 'user', turnId: 0, text: '干活' });
    expect(msgs[1]).toMatchObject({ text: '先看再说 `code`', streaming: false });
    expect(msgs[2]).toMatchObject({ kind: 'turn_end', engine: 'claude', modelId: 'deepseek-chat' });

    // turn.ended 后：快照落盘、journal 已重置
    expect(existsSync(snapFile('s1'))).toBe(true);
    expect(existsSync(jrnlFile('s1'))).toBe(false);

    // ops 随信封下发（渲染层视图靠它增量更新）
    flushBatch(sm);
    const allEnvs = batches.flat();
    const withOps = allEnvs.filter((e) => e.ops?.length);
    expect(withOps.length).toBeGreaterThan(0);
    // turn.ended 信封带 digest
    const endEnv = allEnvs.find((e) => e.event.type === 'turn.ended');
    expect(endEnv?.digest).toBeTruthy();
  });

  it('journal 追加在流式期即落盘（不等回合结束），崩溃可恢复', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    attachTarget(sm);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '半截正文' });
    // 强刷（模拟 250ms 攒批到点）——但不 snapshot、不 turn.ended
    (sm as unknown as { messageStore: { flush: (s: string) => void } }).messageStore.flush('s1');
    await sm.flushMessageWrites('s1');

    // 「闪退」：弃置实例 + 同目录新实例重读（journal 重放）
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'claude');
    const msgs = sm2.getMessages('s1');
    expect(msgs.some((m) => m.kind === 'text' && m.text.includes('半截正文'))).toBe(true);
  });

  it('乐观用户气泡幂等：announceUser 与 prompt 落库同 id 不重复', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    attachTarget(sm);
    sm.announceUser('s1', '远程提问', undefined, 'm-1');
    // prompt 通道同 id 再落一次（含 selections/webDebugCard 全字段）——原位替换不翻倍
    (sm as unknown as {
      appendUserMessageFromPrompt: (s: string, o: Record<string, unknown>) => void;
    }).appendUserMessageFromPrompt('s1', { userMessageId: 'm-1', text: '远程提问' });
    const msgs = sm.getMessages('s1');
    expect(msgs.filter((m) => m.id === 'm-1')).toHaveLength(1);
  });

  it('系统公告：deliverSessionSystemNote 落库 + noteAppended 回声', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const batches = attachTarget(sm);
    const note: UnifiedMessage = { kind: 'system', id: 'note-1', turnId: -1, text: '公告', createdAt: 1 };
    (sm as unknown as { deliverSessionSystemNote: (s: string, n: UnifiedMessage) => void }).deliverSessionSystemNote('s1', note);
    expect(sm.getMessages('s1').some((m) => m.id === 'note-1')).toBe(true);
    flushBatch(sm);
    const echoed = batches.flat().some((e) => e.event.type === 'session.noteAppended' && e.event.message.id === 'note-1');
    expect(echoed).toBe(true);
  });

  it('Goal 完成公告：回合在跑暂存，turn.ended 补插在 turn_end 之后', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const batches = attachTarget(sm);
    // goal 激活 → 回合开跑 → 进行中收到 complete（暂存）
    fire(sm, 's1', { type: 'goal.update', goal: { objective: '目标A', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } });
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!.meta.status = 'running';
    fire(sm, 's1', { type: 'goal.update', goal: { objective: '目标A', status: 'complete', tokensUsed: 10, timeUsedSeconds: 61 } });
    expect(sm.getMessages('s1').some((m) => m.kind === 'system' && m.text.includes('目标A'))).toBe(false); // 还在暂存
    // 回合收尾 → 补插且排在 turn_end 之后
    (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!.meta.status = 'idle';
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    const msgs = sm.getMessages('s1');
    const kinds = msgs.map((m) => m.kind);
    expect(kinds).toEqual(['turn_end', 'system']);
    expect((msgs[1] as { text: string }).text).toContain('目标A');
    expect((msgs[1] as { text: string }).text).toContain('1 分 1 秒');
    // noteAppended 回声同批下发
    flushBatch(sm);
    expect(batches.flat().some((e) => e.event.type === 'session.noteAppended')).toBe(true);
  });

  it('★ dsh 完成公告用时取真实值（timeUsedSeconds 恒 0 → 用绝对时刻就地算）', async () => {
    // 用户实测「goal 完成后显示的小字用时 0 秒」：dsh 的 timeUsedSeconds 恒 0，
    // 公告若直取该字段就永远显示 0。dsh 给了 createdAt/updatedAt，用共享的
    // 暂停感知算法就地算，与 GoalBar 显示一致。
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    attachTarget(sm);
    const created = Date.now() - 125_000; // goal 创建于 2 分 5 秒前
    fire(sm, 's1', { type: 'goal.update', goal: { objective: '目标D', status: 'active', tokensUsed: 0, timeUsedSeconds: 0, createdAtMs: created, updatedAtMs: created } });
    (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!.meta.status = 'idle';
    // complete 的 mutation 把 updatedAt 顶到**完成时刻**（真实数据形态）
    fire(sm, 's1', {
      type: 'goal.update',
      goal: { objective: '目标D', status: 'complete', tokensUsed: 0, timeUsedSeconds: 0, createdAtMs: created, updatedAtMs: Date.now() },
    });
    const note = sm.getMessages('s1').find((m) => m.kind === 'system' && m.text.includes('目标D'));
    expect(note).toBeTruthy();
    // 约 2 分 5 秒（允许执行抖动）——**关键是不为 0 秒**
    expect((note as { text: string }).text).not.toContain('用时 0 秒');
    expect((note as { text: string }).text).toMatch(/用时 2 分 5 秒|用时 2 分 6 秒/);
  });

  it('引擎自报 timeUsedSeconds 优先（codex/kimi/claude 真值不被算法覆盖）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    attachTarget(sm);
    fire(sm, 's1', { type: 'goal.update', goal: { objective: '目标C', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } });
    (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!.meta.status = 'idle';
    fire(sm, 's1', { type: 'goal.update', goal: { objective: '目标C', status: 'complete', tokensUsed: 0, timeUsedSeconds: 90 } });
    const note = sm.getMessages('s1').find((m) => m.kind === 'system' && m.text.includes('目标C'));
    expect((note as { text: string }).text).toContain('1 分 30 秒');
  });

  it('后台任务完成公告：合并窗收拢 + notice 结构化载荷', async () => {
    vi.useFakeTimers();
    try {
      const sm = makeSM();
      injectSession(sm, 's1', 'claude');
      (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!.meta.status = 'running';
      fire(sm, 's1', { type: 'background.status', change: 'terminated', alive: 1, pending: 0, title: '任务甲' });
      fire(sm, 's1', { type: 'background.status', change: 'terminated', alive: 0, pending: 0, title: '任务乙' });
      await vi.advanceTimersByTimeAsync(1300);
      const msgs = sm.getMessages('s1').filter((m) => m.kind === 'system');
      expect(msgs).toHaveLength(1);
      expect((msgs[0] as { notice?: { count: number; names: string[] } }).notice).toMatchObject({ count: 2, names: ['任务甲', '任务乙'] });
      expect((msgs[0] as { text: string }).text).toContain('任务甲');
    } finally {
      vi.useRealTimers();
    }
  });

  it('后台任务完成公告：expectContinuation:false 不入队，且异常/取消结束回合撤销未落盘公告', async () => {
    vi.useFakeTimers();
    try {
      const sm = makeSM();
      injectSession(sm, 's1', 'antigravity');
      (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!.meta.status = 'running';
      fire(sm, 's1', {
        type: 'background.status',
        change: 'terminated',
        alive: 0,
        pending: 0,
        title: 'monitor',
        expectContinuation: false,
      });
      await vi.advanceTimersByTimeAsync(1300);
      expect(sm.getMessages('s1').filter((m) => m.kind === 'system')).toHaveLength(0);

      // 合法续跑公告入队后，若本轮在 1200ms 合并窗内以 error（非延迟完成）或 userStopped 收尾，应撤销定时器
      fire(sm, 's1', { type: 'turn.started', turnId: 1 });
      sessionManagerSeam(sm).sessions.get('s1')!.meta.status = 'running';
      fire(sm, 's1', { type: 'background.status', change: 'terminated', alive: 0, pending: 1, title: '任务丙' });
      fire(sm, 's1', { type: 'error', turnId: 1, source: 'provider', message: 'boom', code: 'antigravity-upstream-terminated' });
      fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
      await vi.advanceTimersByTimeAsync(1300);
      expect(sm.getMessages('s1').filter((m) => m.kind === 'system' && (m as { notice?: { type?: string } }).notice?.type === 'bgDone')).toHaveLength(0);

      fire(sm, 's1', { type: 'turn.started', turnId: 2 });
      sessionManagerSeam(sm).sessions.get('s1')!.meta.status = 'running';
      fire(sm, 's1', { type: 'background.status', change: 'terminated', alive: 0, pending: 1, title: '任务丁' });
      fire(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'cancelled', userStopped: true });
      await vi.advanceTimersByTimeAsync(1300);
      expect(sm.getMessages('s1').filter((m) => m.kind === 'system' && (m as { notice?: { type?: string } }).notice?.type === 'bgDone')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('渲染层全程不在场（窗口销毁/冻结）：磁盘仍完整记录整回合', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    // 渲染帧销毁态：批次全部被丢弃（渲染层啥也收不到），但消息库照常折叠落盘。
    (sm as unknown as { attach: (t: unknown) => void }).attach({ isDestroyed: () => true, send: () => undefined });
    fire(sm, 's1', { type: 'user.echo', turnId: 0, text: '任务', messageId: 'u1' });
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '前半 `code` ' });
    fire(sm, 's1', { type: 'text.delta', turnId: 1, text: '后半' });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.flushMessageWrites('s1');
    // 磁盘快照完整（渲染层在不在场与数据安全从此无关 —— 2026-09-20 事故的根治点）
    const disk = JSON.parse(readFileSync(snapFile('s1'), 'utf8')) as UnifiedMessage[];
    expect(disk.map((m) => m.kind)).toEqual(['user', 'text', 'turn_end']);
    expect(disk[1]).toMatchObject({ text: '前半 `code` 后半' });
  });

  it('会话删除清理三文件（快照/journal/undo-bak）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    attachTarget(sm);
    fire(sm, 's1', { type: 'user.echo', turnId: 0, text: 'x' });
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.flushMessageWrites('s1');
    writeFileSync(join(state.dir, 'messages', 's1.undo-bak.json'), '[]', 'utf8');
    expect(existsSync(snapFile('s1'))).toBe(true);
    await (sm as unknown as { messageStore: { delete: (s: string) => Promise<void> } }).messageStore.delete('s1');
    expect(existsSync(snapFile('s1'))).toBe(false);
    expect(existsSync(jrnlFile('s1'))).toBe(false);
    expect(existsSync(join(state.dir, 'messages', 's1.undo-bak.json'))).toBe(false);
  });

  it('会话关闭（引擎销毁）：消息库淘汰后重载跑加载期收敛，残留进行态打 bgFallbackSettled（不冒充取消/成功）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    attachTarget(sm);
    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    // 后台子卡（跨回合存续，fan-out 形态）：turn.ended 兜底显式豁免 background 卡 ——
    // 引擎驻留期它就该一直是 in_progress，真实终态由引擎后续事件驱动。
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc::0',
      toolName: 'task',
      toolKind: 'task',
      status: 'in_progress',
      content: { background: true },
    });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    const card = (msgs: UnifiedMessage[]): { status?: string } | undefined =>
      msgs.find((m) => m.kind === 'tool_call' && m.toolCallId === 'tc::0') as { status?: string } | undefined;
    expect(card(sm.getMessages('s1'))?.status).toBe('in_progress');
    await sm.flushMessageWrites('s1');

    // 引擎销毁（undo/close）：销毁路径刻意不 emit（各适配器 dispose 口径一致）——
    // 收卡由**加载期收敛**接手，故消息库必须淘汰，否则内存里那份永远不会重跑收敛。
    await sm.close('s1');
    const disk = () => JSON.parse(readFileSync(snapFile('s1'), 'utf8')) as UnifiedMessage[];
    expect(card(disk())?.status).toBe('in_progress');

    // 下次读取按磁盘重载 + 加载期收敛（终态收敛的唯一真源）：该回合**正常 end_turn** 收尾，
    // 未终态卡属于「后台任务跨回合存活 / 引擎漏发终态帧」形态 —— restart 语义保留原运行态
    // 并打 bgFallbackSettled（@shared 与 historyRecovery 的设计口径，2026-11-09 起），
    // 既不冒充成功也不冒充取消；真正的中止词汇 / 无 turn_end 才收 canceled。
    const reloaded = card(sm.getMessages('s1')) as
      | { status?: string; content?: { bgFallbackSettled?: boolean } }
      | undefined;
    expect(reloaded?.status).toBe('in_progress');
    expect(reloaded?.content?.bgFallbackSettled, '加载期收敛没有跑（消息库未淘汰？）').toBe(true);

    // 下次落盘把收敛结果一并带上（读路径不回写磁盘；快照写的是内存里已收敛的列表）
    await (sm as unknown as { messageStore: { snapshot: (s: string) => Promise<void> } }).messageStore.snapshot('s1');
    expect((card(disk()) as { content?: { bgFallbackSettled?: boolean } } | undefined)?.content?.bgFallbackSettled).toBe(true);
  });

  it('回合正常收尾后的残留普通工具卡不再钉住引擎忙闸（2026-11-10 kimi 升级永久排队事故）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    attachTarget(sm);
    // 有活 adapter 才会走到「能否挂起」这条判据（injectSession 默认 null）
    const live = sessionsOf(sm).get('s1') as { meta: SessionMeta; adapter?: unknown };
    live.adapter = { dispose: async () => undefined };

    fire(sm, 's1', { type: 'turn.started', turnId: 1 });
    // 事故形态：引擎只发 started、从无 result 帧的普通工具卡（TowerPlan）
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'call_00_iPg7',
      toolName: 'TowerPlan',
      toolKind: 'other',
      status: 'in_progress',
    });
    expect(cardOf(sm, 's1', 'call_00_iPg7')?.status).toBe('in_progress');
    // 回合在跑时它确实算「在途」—— 忙闸该有的保护，不得顺手削弱
    expect(hasUnsettledToolCards(sm.getMessages('s1'))).toBe(true);
    expect(sm.engineCliUpdateBlockers('kimi')).toBe(1);

    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    // 引擎随后报回 idle（真实路径由 session.status 事件推进 meta；崩在当前这一步的
    // 会话会永久卡 running，那是另一条攻击面）
    live.meta.status = 'idle';
    // 回合收尾后：卡保留原运行态（不冒充成功），但实时折叠必须与加载期收敛同口径留痕
    const settled = cardOf(sm, 's1', 'call_00_iPg7');
    expect(settled?.status).toBe('in_progress');
    expect(settled?.content?.bgFallbackSettled).toBe(true);
    expect(hasUnsettledToolCards(sm.getMessages('s1'))).toBe(false);
    // 用户可见症状的回归锚点：忙闸归零 —— 修复前这里是 1，升级队列永远收不了口
    expect(sm.engineCliUpdateBlockers('kimi')).toBe(0);

    // 迟到的真终态帧：兜底标作废、状态收卡，忙闸保持 0
    fire(sm, 's1', { type: 'tool.upsert', turnId: 1, toolCallId: 'call_00_iPg7', status: 'completed' });
    expect(cardOf(sm, 's1', 'call_00_iPg7')?.status).toBe('completed');
    expect(cardOf(sm, 's1', 'call_00_iPg7')?.content?.bgFallbackSettled).toBeUndefined();
    expect(sm.engineCliUpdateBlockers('kimi')).toBe(0);
  });

  it('会话关闭：后台任务计数归零并广播 reset（不踢派发队列）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    const batches = attachTarget(sm);
    const live = (sm as unknown as { sessions: Map<string, { bgAlive: number; bgPending: number }> }).sessions.get('s1')!;
    live.bgAlive = 2;
    live.bgPending = 1;
    await sm.close('s1');
    expect([live.bgAlive, live.bgPending]).toEqual([0, 0]);
    flushBatch(sm);
    const ev = batches
      .flat()
      .map((b) => b.event)
      .find((e) => e.type === 'background.status');
    // reset（而非 timeout）：渲染层对 reset 刻意不踢派发队列 —— 回退/关闭后不替
    // 用户自动发排队消息；但残留的「后台运行中」徽标必须清掉（adapter 已摘引用，
    // 不会再有任何 background.status）。
    expect(ev).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
  });

  it('老命令卡的历史回显走加载期收敛剥掉（新数据由适配器剥，已落盘行只有这条路）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    attachTarget(sm);
    const cmd = '$ cd D:/work/demo-app && echo "=== 升级前备份旧二进制 ===" && cp demo.exe demo.exe.bak-20260916-1218';
    const out = '=== 升级前备份旧二进制 ===\n-rwxrwxrwx 1 somebody somegroup 11335168';
    // 老形态（omp ACP 回显段 + 真实结果两段都进 text）：卡面 title / COMMAND 段 /
    // 输出头部同一命令行连排三次 —— 用户实测截图的那张卡。
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-echo',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'completed',
      title: cmd,
      content: { command: cmd, text: `${cmd}\n${out}` },
    });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.flushMessageWrites('s1');
    const card = cardOf(sm, 's1', 'tc-echo');
    expect(card?.content?.text).toBe(`${cmd}\n${out}`); // 内存里是引擎原样（未收敛前的当次写入）

    // 引擎销毁 → 淘汰 → 重载：加载期收敛剥回显，且原文仍可查（COMMAND 段）。
    await sm.close('s1');
    expect(cardOf(sm, 's1', 'tc-echo')?.content?.text).toBe(out);
    expect(cardOf(sm, 's1', 'tc-echo')?.content?.command).toBe(cmd);

    // 幂等：收敛结果再落盘/再加载不二次剥（真实输出里的重复命令行不被误删）。
    await (sm as unknown as { messageStore: { snapshot: (s: string) => Promise<void> } }).messageStore.snapshot('s1');
    await (sm as unknown as { messageStore: { evict: (s: string) => Promise<void> } }).messageStore.evict('s1');
    expect(cardOf(sm, 's1', 'tc-echo')?.content?.text).toBe(out);
  });

  it('老命令卡无 command 键时按 title 剥（老数据首帧未落该字段）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    attachTarget(sm);
    const cmd = '$ git log -n 3 -S "pl-[9px]" --oneline';
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-title',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'completed',
      title: cmd,
      content: { text: `${cmd}\n48d20a5 docs(features): 全量同步` },
    });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.flushMessageWrites('s1');
    await sm.close('s1');
    expect(cardOf(sm, 's1', 'tc-title')?.content?.text).toBe('48d20a5 docs(features): 全量同步');
  });

  it('回显剥离不误伤：输出首行恰等于命令（无换行边界）时原样保留', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    attachTarget(sm);
    const cmd = '$ opencode debug';
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-self',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'completed',
      title: cmd,
      content: { command: cmd, text: cmd }, // CLI 回打自己的命令行：无从判定，保留
    });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.flushMessageWrites('s1');
    await sm.close('s1');
    expect(cardOf(sm, 's1', 'tc-self')?.content?.text).toBe(cmd);
  });

  it('真实输出首行重复等于命令：只剥一次并标 commandEchoHealed，二次重载零二次裁剪且不反复标脏', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    attachTarget(sm);
    const cmd = 'echo 0123456789012345678901234';
    const realOut = `${cmd}\n${cmd}\nfinal-line`;
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-repeat',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'completed',
      title: cmd,
      content: { command: cmd, text: `${cmd}\n${realOut}` },
    });
    fire(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.flushMessageWrites('s1');
    await sm.close('s1');
    // 第一次重载：剥掉命令回显并打 commandEchoHealed 标
    expect(cardOf(sm, 's1', 'tc-repeat')?.content?.text).toBe(realOut);
    expect(cardOf(sm, 's1', 'tc-repeat')?.content?.commandEchoHealed).toBe(true);

    const store = sessionManagerSeam(sm).messageStore;
    await store.evict('s1');
    const snapsAfterFirstEvict = store.snapshotStats().count;
    // 第二次重载：不再继续吞掉真实输出中的同行，且保持干净（evict 不再重写快照）
    expect(cardOf(sm, 's1', 'tc-repeat')?.content?.text).toBe(realOut);
    await store.evict('s1');
    expect(store.snapshotStats().count).toBe(snapsAfterFirstEvict);
  });
});

describe('桌面当前焦点会话常驻淘汰保护（noteDesktopActiveSession）', () => {
  it('常驻超预算（evictCleanForBudget + enforceResidentCapFully）优先淘汰非焦点会话，保留桌面当前选中会话', async () => {
    const sm = makeSM();
    const store = sessionManagerSeam(sm).messageStore;
    injectSession(sm, 's-0', 'claude');
    store.append('s-0', {
      kind: 'text',
      id: 'm-0',
      turnId: 1,
      text: 'body-0',
      streaming: false,
      createdAt: 1,
    });
    await store.snapshot('s-0', { awaitFresh: true });
    // 用户把焦点停在最早打开的 s-0 上
    sm.noteDesktopActiveSession('s-0');

    // 随后再载入 17 个其他空闲会话（总数 18 > 上限 16），触发读路径预算与 sweep 全量收敛
    for (let i = 1; i < 18; i++) {
      const id = `s-${i}`;
      injectSession(sm, id, 'claude');
      store.append(id, {
        kind: 'text',
        id: `m-${i}`,
        turnId: 1,
        text: `body-${i}`,
        streaming: false,
        createdAt: 1,
      });
      await store.snapshot(id, { awaitFresh: true });
    }
    await store.enforceResidentCapFully();
    expect(store.isResident('s-0')).toBe(true);
    expect(store.residentStats().sessions).toBeLessThanOrEqual(16);

    // 焦点保护生效期间，evictIfIdle 必须跳过 s-0；归档后立即解除保护，evictIfIdle 立即释放
    store.evictIfIdle('s-0');
    expect(store.isResident('s-0')).toBe(true);
    sm.setArchived('s-0', true);
    store.evictIfIdle('s-0');
    expect(store.isResident('s-0')).toBe(false);
  });

  it('未登记/已删会话调用 getMessagesForDesktop 与 readMessageTranscript 直接返回空，不建驻留态', async () => {
    const sm = makeSM();
    const store = sessionManagerSeam(sm).messageStore;
    expect(await sm.getMessagesForDesktop('ghost-session')).toEqual([]);
    expect(await sm.readMessageTranscript('ghost-session', 'm-1')).toBeNull();
    expect(sm.readMessageTranscriptSync('ghost-session', 'm-1')).toBeUndefined();
    expect(store.isResident('ghost-session')).toBe(false);
  });
});

/**
 * ★ 公告耗时 = **活跃**耗时（用户口径：「不包含中断和暂停的时间」）。
 * 与两端 GoalBar/Pill 同源：SessionManager 全程维护 goalClocks 台账，
 * complete 时取 `tick.seconds`（而非 `updatedAt − createdAt` 的挂钟差）。
 *
 * 用真实 Date.now() 构造「跑了 2 秒 → 暂停 → 恢复后又过 8 秒」：
 *   挂钟差 ≈ 10 秒；活跃 = 2 秒 + 恢复后的增量。
 * 断言公告**远小于**挂钟差 → 证明暂停被排除（若直取 updatedAt−createdAt 会得 ~10 秒）。
 */
describe('dsh goal 完成公告：暂停/中断不计入（与显示同口径）', () => {
  it('★ 挂钟 10s / 活跃 2s：公告取活跃值，不取挂钟差', async () => {
    // 必须用假时钟：主进程用真实 Date.now()，无法「把 create 回填到 10 秒前」——
    // 只能让时间真的往前走（跑 2s → 暂停 8s → 恢复 → 完成），否则首帧就会被算成
    // 「已活跃 10 秒」（那是正确的，只是场景不对）。
    vi.useFakeTimers();
    try {
      const T0 = 1_790_000_000_000;
      vi.setSystemTime(T0);
      const sm = makeSM();
      injectSession(sm, 's1', 'dsh');
      attachTarget(sm);
      const goal = (status: string, updatedAtMs: number) => ({
        type: 'goal.update' as const,
        goal: { objective: '目标P', status: status as 'active', tokensUsed: 0, timeUsedSeconds: 0, createdAtMs: T0, updatedAtMs },
      });

      // ① 创建（T0，活跃 0s）
      fire(sm, 's1', goal('active', T0));
      // ② 跑 2 秒后暂停（updatedAt = 暂停时刻）
      vi.setSystemTime(T0 + 2_000);
      fire(sm, 's1', goal('paused', T0 + 2_000));
      // ③ 暂停 8 秒后恢复
      vi.setSystemTime(T0 + 10_000);
      fire(sm, 's1', goal('active', T0 + 10_000));
      sessionManagerSeam(sm).sessions.get('s1')!.meta.status = 'idle';
      // ④ 立刻完成
      fire(sm, 's1', goal('complete', T0 + 10_000));

      const note = sm.getMessages('s1').find((m) => m.kind === 'system' && m.text.includes('目标P'));
      expect(note).toBeTruthy();
      const text = (note as { text: string }).text;
      // 活跃 = 2s（暂停的 8s 不计入）；**不得**是挂钟的 10 秒，也不得是 0
      expect(text).toContain('用时 2 秒');
      expect(text).not.toContain('用时 10 秒');
      expect(text).not.toContain('用时 0 秒');
    } finally {
      vi.useRealTimers();
    }
  });

});
