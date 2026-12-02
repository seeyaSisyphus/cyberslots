/**
 * 场景测试骨架（scenario harness）— 真 SessionManager + 脚本化假引擎 + 临时 userData。
 *
 * 彻底使用 `SessionManager` 与 `RaceManager` 的正式构造注入接缝（`adapterFactory` /
 * `clock` / `idGenerator` / 计时窗参数），不再覆写私有 `buildAdapter`，也不受真实 2s/5s/45s
 * 墙钟等待拖慢，保持毫秒级确定性执行。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EngineAdapter, FacetedEngineAdapter } from '../../src/main/engine/EngineAdapter';
import { SessionManager, type AdapterFactoryContext, type SessionManagerClock } from '../../src/main/engine/SessionManager';
import { RaceManager, type RaceClock } from '../../src/main/race/RaceManager';
import type { EngineEvent, SessionMeta, UsageInfo } from '@shared/types';

/** 脚本返回 HANG：回合开跑但永不收尾（模拟「引擎正在干活时应用被关掉」）。 */
export const HANG = Symbol('scenario.hang');

/** 脚本声明的一次「真实落盘 + 工具直报」写文件（路径相对会话 cwd）。 */
export interface ScriptedWrite {
  path: string;
  content: string;
}

export interface ScriptedTurnObject {
  text?: string;
  writes?: ScriptedWrite[];
  usage?: UsageInfo;
  resolvedModel?: string;
  /** Async handler taking full control over emitting events via `ctx.sink`. Returns `'handled'` to skip auto emit. */
  custom?: (ctx: ScriptedTurnContext) => Promise<'handled' | void> | 'handled' | void;
}

export interface ScriptedTurnContext {
  prompt: string;
  sessionId: string;
  meta: SessionMeta;
  turn: number;
  nextTurnId: () => number;
  cwd: string;
  sink: (event: EngineEvent) => void;
  clock: ScenarioClock;
}

export type EngineScript = (
  ctx: ScriptedTurnContext,
) => string | ScriptedTurnObject | null | typeof HANG;

export interface ScenarioClock extends SessionManagerClock, RaceClock {
  now(): number;
  advance(ms: number): number;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

export function createScenarioClock(initialMs = 1_700_000_000_000): ScenarioClock {
  let offsetMs = 0;
  const startWall = Date.now();
  return {
    now: () => initialMs + offsetMs + (Date.now() - startWall),
    advance: (ms: number) => {
      offsetMs += ms;
      return initialMs + offsetMs + (Date.now() - startWall);
    },
    setTimeout: ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      globalThis.setTimeout(fn, delay, ...args)) as typeof setTimeout,
    clearTimeout: ((id: NodeJS.Timeout) => globalThis.clearTimeout(id)) as typeof clearTimeout,
  };
}

export interface WorldOptions {
  clock?: ScenarioClock;
  idPrefix?: string;
  settleMsOverride?: number;
  verifyMsOverride?: number;
  bgDrainMaxWaitMs?: number;
  emptyTextRetryDelayMs?: number;
  auditEmptyDiffRecheckMs?: number;
  retryBackoffBaseMs?: number;
  userPricing?: Record<string, { input: number; output: number; cacheRead?: number }>;
}

export interface World {
  userData: string;
  sessions: SessionManager;
  races: RaceManager;
  clock: ScenarioClock;
  /** 脚本没认出来的 prompt（取前 80 字），用于超时诊断。 */
  unmatched: string[];
  /** 每个会话收到的 prompt 全量记录（断言「谁收到了什么」）。 */
  prompts: Map<string, string[]>;
  /** 每个会话被调用 `adapter.cancel()` 的次数（校验空闲 bgDrain 绝不误发 cancel）。 */
  cancelCalls: Map<string, number>;
  /** 每个会话被调用 `setModel()` 的记录。 */
  modelChanges: Map<string, string[]>;
  /** 关停并落盘（重启前调用）。 */
  shutdown(): Promise<void>;
}

export function createUserDataDir(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-scenario-')));
}

export function removeUserDataDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export function makeScenarioSettings(extra?: { userPricing?: WorldOptions['userPricing'] }) {
  return {
    get: () => ({
      cnyRate: 7.2,
      workspaces: [],
      engineDefaults: {},
      notifications: {},
      browserUse: { enabled: false },
      computerUse: undefined,
      mcpManager: false,
      mcpServers: [],
      workspaceAutoTrust: true,
      errorRetry: { enabled: false },
      ...(extra?.userPricing ? { userPricing: extra.userPricing } : {}),
      shadowGit: {
        maxFiles: 200_000,
        maxBytes: 4 * 1024 ** 3,
        minFreeBytes: 0,
        maxRepoBytes: 2 * 1024 ** 3,
        allowDriveRoot: false,
      },
    }),
  } as never;
}

export const scenarioSettings = makeScenarioSettings();

interface SnapshotInternals {
  changes?: { pendingTurns?: Map<string, unknown> };
}

function makeFakeAdapter(
  sm: SessionManager,
  ctx: AdapterFactoryContext,
  script: EngineScript,
  world: Pick<World, 'unmatched' | 'prompts' | 'cancelCalls' | 'modelChanges' | 'clock'>,
): FacetedEngineAdapter {
  const { meta, sink } = ctx;
  const awaitTurnSnapshot = async (before: unknown): Promise<void> => {
    const pendingTurns = (sm as unknown as SnapshotInternals).changes?.pendingTurns;
    if (!pendingTurns) {
      await sleep(50);
      return;
    }
    for (let i = 0; i < 500; i++) {
      const now = pendingTurns.get(meta.id);
      if (before === undefined ? now !== undefined : now !== before) return;
      await sleep(10);
    }
  };

  let turn = 0;
  return {
    start: async () => ({ engineSessionId: `fake-${meta.engine}-${meta.id}` }),
    prompt: async (text: string) => {
      const currentTurn = ++turn;
      const log = world.prompts.get(meta.id) ?? [];
      log.push(text);
      world.prompts.set(meta.id, log);
      const turnCtx: ScriptedTurnContext = {
        prompt: text,
        sessionId: meta.id,
        meta,
        turn: currentTurn,
        nextTurnId: () => ++turn,
        cwd: meta.cwd,
        sink,
        clock: world.clock,
      };
      const scripted = script(turnCtx);
      if (scripted === HANG) {
        sink({ type: 'turn.started', turnId: currentTurn });
        sink({ type: 'session.status', status: 'running' } as EngineEvent);
        return;
      }
      if (typeof scripted === 'object' && scripted !== null && scripted.custom) {
        const res = await scripted.custom(turnCtx);
        if (res === 'handled') return;
      }
      const obj = typeof scripted === 'object' && scripted !== null ? scripted : undefined;
      const writes = obj?.writes ?? [];
      let reply: string;
      if (scripted === null) {
        world.unmatched.push(text.replace(/\s+/g, ' ').slice(0, 300));
        reply = '（脚本未识别该 prompt）';
      } else if (typeof scripted === 'string') {
        reply = scripted;
      } else {
        reply = scripted.text ?? '';
      }
      const pendingBefore = (sm as unknown as SnapshotInternals).changes?.pendingTurns?.get(meta.id);
      sink({ type: 'turn.started', turnId: currentTurn });
      if (writes.length > 0) await awaitTurnSnapshot(pendingBefore);
      for (const w of writes) {
        if (!meta.cwd) continue;
        const abs = join(meta.cwd, w.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, w.content, 'utf8');
        sink({
          type: 'tool.upsert',
          turnId: currentTurn,
          toolCallId: `scripted-${meta.id}-${currentTurn}-${w.path}`,
          toolName: 'write',
          toolKind: 'write',
          status: 'completed',
          title: `写入 ${w.path}`,
          locations: [w.path],
          content: { diff: { path: w.path, newText: w.content } },
        } as EngineEvent);
      }
      if (reply) sink({ type: 'text.delta', turnId: currentTurn, text: reply });
      sink({
        type: 'turn.ended',
        turnId: currentTurn,
        stopReason: 'end_turn',
        usage: obj?.usage ?? { inputTokens: 10, outputTokens: 5 },
        ...(obj?.resolvedModel ? { resolvedModel: obj.resolvedModel } : {}),
      } as EngineEvent);
      sink({ type: 'session.status', status: 'idle' } as EngineEvent);
    },
    cancel: async () => {
      world.cancelCalls.set(meta.id, (world.cancelCalls.get(meta.id) ?? 0) + 1);
    },
    setModel: async (modelId: string) => {
      const list = world.modelChanges.get(meta.id) ?? [];
      list.push(modelId);
      world.modelChanges.set(meta.id, list);
    },
    setMode: async () => undefined,
    setPlanMode: async () => undefined,
    answerPermission: () => undefined,
    dispose: async () => undefined,
  } as unknown as EngineAdapter;
}

/** 在 `userData` 上构造通过正式构造参数注入接缝的真实 SessionManager + RaceManager。 */
export function createWorld(userData: string, script: EngineScript, opts: WorldOptions = {}): World {
  const clock = opts.clock ?? createScenarioClock();
  const prefix = opts.idPrefix ?? 'sc';
  let seq = 0;
  const nextId = () => `${prefix}-${++seq}`;
  const settings = opts.userPricing ? makeScenarioSettings({ userPricing: opts.userPricing }) : scenarioSettings;

  const unmatched: string[] = [];
  const prompts = new Map<string, string[]>();
  const cancelCalls = new Map<string, number>();
  const modelChanges = new Map<string, string[]>();

  const sessions = new SessionManager(
    settings,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
    {
      clock,
      idGenerator: nextId,
      adapterFactory: (_engine, _sid, ctx) =>
        makeFakeAdapter(sessions, ctx, script, { unmatched, prompts, cancelCalls, modelChanges, clock }),
    },
  );
  const races = new RaceManager(sessions, settings, {
    clock,
    idGenerator: nextId,
    settleMsOverride: opts.settleMsOverride ?? 10,
    verifyMsOverride: opts.verifyMsOverride ?? 30,
    bgDrainMaxWaitMs: opts.bgDrainMaxWaitMs ?? 500,
    emptyTextRetryDelayMs: opts.emptyTextRetryDelayMs ?? 10,
    auditEmptyDiffRecheckMs: opts.auditEmptyDiffRecheckMs ?? 10,
    retryBackoffBaseMs: opts.retryBackoffBaseMs ?? 10,
  });
  return {
    userData,
    sessions,
    races,
    clock,
    unmatched,
    prompts,
    cancelCalls,
    modelChanges,
    shutdown: async () => {
      races.dispose();
      await sessions.flushMessageWrites().catch(() => undefined);
      await sessions.disposeAll();
      await sessions.flushMessageWrites().catch(() => undefined);
    },
  };
}

/** 轮询等待条件成立；超时时把脚本未识别的 prompt 一并报出。 */
export async function until(world: Pick<World, 'unmatched'>, what: string, fn: () => boolean, ms = 45_000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) {
      throw new Error(`等待超时：${what}${world.unmatched.length ? `\n脚本未识别的 prompt：\n  ${world.unmatched.join('\n  ')}` : ''}`);
    }
    await sleep(10);
  }
}
