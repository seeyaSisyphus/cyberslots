/**
 * SessionManager 投递期中止（幽灵提问 / 假成功）回归测试 —— 2026-10-01 用户实拍报障：
 * 「为何有时候回退时报找不到消息」（`回退失败：Error invoking remote method
 * 'session:undo': Error: 未找到该提问`）。
 *
 * 事故机制（本机日志 + 磁盘三库交叉取证）：
 *  - 用户发消息后、引擎冷启完成前（实测 8.35s）点了停止；
 *  - `promptInner` 的落库点 `appendUser()` 在 `await runtime` **之后**，
 *    中止发生在它之前 ⟹ 消息从未落库；
 *  - `prompt()` 的取消分支静默 `return` ⟹ IPC 正常 resolve，渲染层收不到任何
 *    失败信号，乐观气泡（`turnId: -1`）永驻成幽灵，用户点它的回退入口即报
 *    「未找到该提问」（库里根本没有该 id）。
 *
 * 本文件钉死修复后的契约：
 *  1. 投递期中止**如实回报** `{ delivered: false }`（程序化来源据此不再假报成功）；
 *  2. 已落库却被中止的消息**必须回滚出库**（否则留下「发了没人理」的提问）；
 *  3. 必须广播 `session.dispatchAborted`（渲染层撤气泡 + 回填输入框的唯一信号）；
 *  4. 中止日志必须带 `userMessageId` / `persisted` / `phase`（判别三要素：
 *     旧日志只有 sessionId，两种子形态完全同形，只能靠 changes 台账反推）。
 *
 * 不启动 Electron，直接实例化 SessionManager（tmp userData），同 undo 测试基建。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';
import type { EngineEvent, EngineEventEnvelope, EngineId, SessionMeta } from '@shared/types';
import {
  createTestLiveSession,
  createTestSessionManager,
  installMethodSpy,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { flushLogsAsync } from '../log/logger';
import { SessionManager } from './SessionManager';
import type { LiveSession } from './session/sessionTypes';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const sm of managers.splice(0)) {
    await sm.flushMessageWrites().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-abort-'));
  dirs.push(state.dir);
  // logger 的 `dirReady` 是模块级一次性标志：首个用例建过目录后，后续用例换
  // tmp 目录时它不会再 mkdir，append 会 ENOENT 并被静默吞掉。这里预建 logs/
  // 让「日志带判别三要素」用例能真正读到落盘内容。
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return makeTestSessionMeta(id, engine, { modelId: 'deepseek-chat' });
}

/** 注入一个「永不 resolve 的引擎启动」——投递会停在这一步，直到被 abort。
 *  这正是事故形态：`await runtime` 未完成时用户点了停止。 */
function injectSlowSession(
  sm: SessionManager,
  id: string,
  engine: EngineId,
): { live: LiveSession; release: () => void } {
  const gate = Promise.withResolvers<void>();
  // ensureRuntime 先看 adapter（有则直接返回），再看 starting（汇合）。
  // 用 starting 挂住投递，等价于「引擎正在冷启」。
  const live = createTestLiveSession(metaOf(id, engine), { starting: gate.promise });
  sessionManagerSeam(sm).sessions.set(id, live);
  return { live, release: () => gate.resolve() };
}

function attachTarget(sm: SessionManager): EngineEventEnvelope[][] {
  const batches: EngineEventEnvelope[][] = [];
  sessionManagerSeam(sm).attachFakeWebContents((channel, payload) => {
    if (channel === IPC.engineEvent && Array.isArray(payload)) {
      batches.push(payload as EngineEventEnvelope[]);
    }
  });
  return batches;
}

/** 立即冲刷合批（不等 16ms 窗口），返回已下发的全部事件。 */
function drainEvents(sm: SessionManager, batches: EngineEventEnvelope[][]): EngineEvent[] {
  sessionManagerSeam(sm).flushBatchNow();
  return batches.flat().map((e) => e.event);
}

describe('SessionManager.prompt 投递期中止（幽灵提问根治）', () => {
  it('中止在落库前：如实回报 delivered:false，库中无该条，且广播 dispatchAborted', async () => {
    const sm = makeSM();
    const { release } = injectSlowSession(sm, 's1', 'kimi');
    const batches = attachTarget(sm);

    const messageId = 'ghost-1';
    const pending = sm.prompt('s1', '一片黄啊', undefined, undefined, messageId, 'user');

    // 等投递真正进入在途（dispatchingBegin 已置位），再点停止。
    await vi.waitFor(() => expect(sm.isDispatching('s1')).toBe(true));
    await sm.cancel('s1');

    const result = await pending;
    release();

    // ① 如实回报：引擎必然没收到（adapter.prompt 未被调用）。
    expect(result.delivered).toBe(false);
    expect(result.reason).toBe('aborted');
    // ② 落库点未执行 ⟹ 库里没有这条（这正是「未找到该提问」的直接成因）。
    expect(result.persisted).toBe(false);
    expect(sm.getMessages('s1').some((m) => m.id === messageId)).toBe(false);

    // ③ 渲染层收到收敛信号（撤气泡 + 回填输入框）。
    const aborts = drainEvents(sm, batches).filter((e) => e.type === 'session.dispatchAborted');
    expect(aborts).toHaveLength(1);
    expect(aborts[0]).toMatchObject({
      type: 'session.dispatchAborted',
      messageId,
      origin: 'user',
      persisted: false,
    });
  });

  it('已落库却被中止：必须回滚出库，不留「发了没人理」的提问', async () => {
    const sm = makeSM();
    // 第二种形态：runtime 已完成（落库点已越过），但投递在「marking 等待段」被中止。
    // 用一个可控的 markPromptBestEffort 把该等待段挂住（`await abortable(signal,
    // marking)` 正是落库之后的第一处可中止点）。
    const { live: entry, release } = injectSlowSession(sm, 's1', 'kimi');
    release();
    entry.starting = undefined;
    entry.adapter = makeFakeEngineAdapter({ prompt: vi.fn(async () => undefined) });
    // cwd 非空才会启动 mark（否则 marking === undefined，等待段消失）。
    entry.meta.cwd = state.dir;
    const batches = attachTarget(sm);

    const messageId = 'appended-1';
    const markGate = Promise.withResolvers<void>();
    installMethodSpy(
      sm,
      'markPromptBestEffort',
      (
        _orig: (
          sessionId: string,
          root: string,
          messageId: string,
          signal: AbortSignal,
          shareRunningTurn?: boolean,
        ) => Promise<void>,
      ) => (): Promise<void> => markGate.promise,
    );

    const pending = sm.prompt('s1', '第二条', undefined, undefined, messageId, 'user');
    // 等落库真正发生（appendUser 在 mark 等待段之前）。
    await vi.waitFor(() => expect(sm.getMessages('s1').some((m) => m.id === messageId)).toBe(true));

    await sm.cancel('s1');
    const result = await pending;
    markGate.resolve();

    // 引擎没收到 ⟹ 那条提问必须回滚，否则用户在界面上看到一条永远不跑的提问。
    expect(result.delivered).toBe(false);
    expect(result.persisted).toBe(true);
    expect(sm.getMessages('s1').some((m) => m.id === messageId)).toBe(false);
    const aborts = drainEvents(sm, batches).filter((e) => e.type === 'session.dispatchAborted');
    expect(aborts).toHaveLength(1);
  });

  it('正常投递不受影响：delivered:true 且不广播 dispatchAborted', async () => {
    const sm = makeSM();
    // 让 ensureRuntime 立即返回（adapter 已在位 ⟹ 直接可用）。
    const { live: entry } = injectSlowSession(sm, 's1', 'kimi');
    const batches = attachTarget(sm);
    entry.starting = undefined;
    entry.adapter = makeFakeEngineAdapter({ prompt: vi.fn(async () => undefined) });

    const result = await sm.prompt('s1', '正常一条', undefined, undefined, 'ok-1', 'user');

    expect(result.delivered).toBe(true);
    expect(sm.getMessages('s1').some((m) => m.id === 'ok-1')).toBe(true);
    const aborts = drainEvents(sm, batches).filter((e) => e.type === 'session.dispatchAborted');
    expect(aborts).toHaveLength(0);
  });

  it('中止日志带判别三要素（userMessageId / persisted / phase）', async () => {
    const sm = makeSM();
    const { release } = injectSlowSession(sm, 's1', 'kimi');
    attachTarget(sm);

    const pending = sm.prompt('s1', 'x', undefined, undefined, 'logged-1', 'user');
    await vi.waitFor(() => expect(sm.isDispatching('s1')).toBe(true));
    await sm.cancel('s1');
    await pending;
    release();

    // 日志经 logger 落盘；这里只断言「不再只有 sessionId」——
    // 直接读当日 jsonl（tmp userData）。日键用**本地时区**（与 logger 的 dayKey 同口径）。
    // 该条是 `log.info`（主进程 info 走异步微批缓冲），断言前必须先排空待写批。
    await flushLogsAsync();
    const { readFileSync, existsSync } = await import('node:fs');
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    const logFile = join(state.dir, 'logs', `main-${day}.jsonl`);
    expect(existsSync(logFile)).toBe(true);
    const line = readFileSync(logFile, 'utf8')
      .split('\n')
      .find((l) => l.includes('prompt dispatch cancelled before reaching engine'));
    expect(line).toBeTruthy();
    expect(line).toContain('logged-1');
    expect(line).toContain('"persisted":false');
  });
});
