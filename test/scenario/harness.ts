/**
 * 场景测试骨架（scenario harness）— 真 SessionManager + 脚本化假引擎 + 临时 userData。
 *
 * 为什么存在：仓库 1000 多个测试几乎都在 mock 掉接缝的前提下跑（`SessionManager` 测试里协作者是
 * `{} as never`，赛马 12 个测试文件各自手搓一个假宿主），所以「赛马改了、SessionManager 的某条分支
 * 被改坏」「桌面 selector 与手机投影不一致」「重启后状态不对」这类跨层事故，单元测试一个都抓不到
 * （见 git 历史里 76f06e89→da9faa45、49d423ed→10-22 成员状态修复等）。
 *
 * 本骨架只替换**引擎进程**这一个外部边界，其余全部走真实代码：
 *   SessionManager（真，真实 messages/sessions.json 落盘）
 *     → RaceManager / RaceOrchestrator（真，races.json 落盘）
 *     → toRemoteRaceGroup（真，手机端投影）
 *   「重启」= 对同一 userData 目录重新构造一套（旧实例 disposeAll 落盘）。
 *
 * 纪律：
 *   - 禁止在场景里 mock SessionManager / RaceManager / 投影函数；只允许改引擎脚本（Script）。
 *   - `vi.mock('electron')` 必须写在**测试文件顶部**（vi.mock 只对声明它的文件提升）：
 *       const state = vi.hoisted(() => ({ dir: '' }));
 *       vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
 *     然后 `state.dir = createUserDataDir()` 再 `createWorld(...)`。
 *   - 引擎脚本对「不认识的 prompt」直接记入 unmatched 并回一句占位文本，`until()` 超时时会把
 *     unmatched 一并报出来 —— 提示词措辞漂移（racePrompts 被改）时失败信息直指原因，而不是干等超时。
 *
 * 已知的生产侧缝隙（刻意不改生产代码，用最小手段绕过，列在这里是为了评审时可见）：
 *   1. SessionManager 没有 adapter 注入口 —— 这里覆盖私有 `buildAdapter`（SessionManager.modelHeal.test.ts 先例）。
 *   2. RaceManager 的回合结算窗 `settleMs` 是局部常量（约 2s）—— 场景按真实时钟跑，用例超时给足。
 *   3. 元数据只有 `disposeAll()` 会同步落盘 —— 重启前显式 `await world.shutdown()`。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EngineAdapter } from '../../src/main/engine/EngineAdapter';
import { SessionManager } from '../../src/main/engine/SessionManager';
import { RaceManager } from '../../src/main/race/RaceManager';
import type { EngineEvent, SessionMeta } from '@shared/types';

/** 脚本返回 HANG：回合开跑但永不收尾（模拟「引擎正在干活时应用被关掉」）。 */
export const HANG = Symbol('scenario.hang');

/** 脚本声明的一次「真实落盘 + 工具直报」写文件（路径相对会话 cwd）。 */
export interface ScriptedWrite {
  path: string;
  content: string;
}

/**
 * 脚本化引擎：给定 prompt 返回本回合要「说」的正文；null = 不认识；HANG = 开跑不收尾。
 *
 * 返回 `{ text, writes }` 时，harness 会先把 writes 真正写进会话 cwd，并补发一条
 * `tool.upsert`（toolKind=write，带 diff 回执）—— 让 ChangeTracker 拿到 E2 归属。
 * 契约 483 起「审计 PASS + 改动摘要为空」一律驳回，Builder 场景必须走这条真实改动
 * 通路，否则零改动会被判 undelivered。
 */
export type EngineScript = (ctx: { prompt: string; sessionId: string; turn: number; cwd: string }) =>
  | string
  | { text: string; writes?: ScriptedWrite[] }
  | null
  | typeof HANG;

export interface World {
  userData: string;
  sessions: SessionManager;
  races: RaceManager;
  /** 脚本没认出来的 prompt（取前 80 字），用于超时诊断。 */
  unmatched: string[];
  /** 每个会话收到的 prompt 全量记录（断言「谁收到了什么」）。 */
  prompts: Map<string, string[]>;
  /** 关停并落盘（重启前调用）。 */
  shutdown(): Promise<void>;
}

export function createUserDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'cs-scenario-'));
}

export function removeUserDataDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** 与既有 SessionManager 单测同口径的最小 settings 桩（只含构造与赛马路径读到的字段）。 */
export const scenarioSettings = {
  get: () => ({
    cnyRate: 7.2,
    workspaces: [],
    engineDefaults: {},
    notifications: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
    mcpManager: false,
    mcpServers: [],
    workspaceAutoTrust: true,
    errorRetry: { enabled: false },
    // 影子 git 设置是 ChangeTracker 用到但此前漏在场景桩里的字段：缺省会读成
    // undefined，`minFreeBytes <= 0` 为假 → snapshot 被当成「磁盘不足」静默跳过，
    // 于是 Builder 的改动摘要恒为空（契约 483 直接判零改动）。minFreeBytes 置 0
    // = 场景不启用磁盘水位闸门。
    shadowGit: {
      maxFiles: 200_000,
      maxBytes: 4 * 1024 ** 3,
      minFreeBytes: 0,
      maxRepoBytes: 2 * 1024 ** 3,
      allowDriveRoot: false,
    },
  }),
} as never;

/** SessionManager 的私有测试接缝（无 adapter 注入口；理由见文件头「已知缝隙」1）。 */
interface SessionManagerSeams {
  onEngineEvent(id: string, e: EngineEvent): void;
  buildAdapter: (m: SessionMeta) => Promise<EngineAdapter>;
  /** ChangeTracker：只读它的「回合 pending 是否已安装」做快照完成信号（见 awaitTurnSnapshot）。 */
  changes?: { pendingTurns?: Map<string, unknown> };
}

function makeFakeAdapter(sm: SessionManager, meta: SessionMeta, script: EngineScript, world: Pick<World, 'unmatched' | 'prompts'>): EngineAdapter {
  // 私有接缝：引擎事件入口，真实适配器走的是同一条路径。
  const seams = sm as unknown as SessionManagerSeams;
  const sink = (e: EngineEvent) => seams.onEngineEvent(meta.id, e);

  /**
   * 等「本回合的回合前快照」落地：`onTurnStart` 是 fire-and-forget 的异步快照，
   * 完成后才把新 pending 装进 ChangeTracker。脚本引擎在同 tick 就写盘会抢在快照
   * 之前 → 回合 diff 恒为空（契约 483 判「零改动」）。判据用 pending 对象身份
   * 变化（新回合必装新对象），比固定 sleep 更稳；拿不到内部台账时退回一拍。
   */
  const awaitTurnSnapshot = async (before: unknown): Promise<void> => {
    const pendingTurns = seams.changes?.pendingTurns;
    if (!pendingTurns) {
      await sleep(250);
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
    start: async () => ({ engineSessionId: `fake-${meta.id}` }),
    prompt: async (text: string) => {
      turn += 1;
      const log = world.prompts.get(meta.id) ?? [];
      log.push(text);
      world.prompts.set(meta.id, log);
      const scripted = script({ prompt: text, sessionId: meta.id, turn, cwd: meta.cwd });
      if (scripted === HANG) {
        sink({ type: 'turn.started', turnId: turn });
        sink({ type: 'session.status', status: 'running' } as EngineEvent);
        return;
      }
      const writes = typeof scripted === 'object' && scripted !== null ? (scripted.writes ?? []) : [];
      let reply: string;
      if (scripted === null) {
        world.unmatched.push(text.replace(/\s+/g, ' ').slice(0, 300));
        reply = '（脚本未识别该 prompt）';
      } else if (typeof scripted === 'string') reply = scripted;
      else reply = scripted.text;
      // 先记旧 pending 身份，再发 turn.started —— 快照完成后会装一个新对象。
      const pendingBefore = seams.changes?.pendingTurns?.get(meta.id);
      sink({ type: 'turn.started', turnId: turn });
      if (writes.length > 0) await awaitTurnSnapshot(pendingBefore);
      // 真实落盘 + 工具直报：ChangeTracker 的 E2 归属与审计摘要都靠它。
      for (const w of writes) {
        if (!meta.cwd) continue;
        const abs = join(meta.cwd, w.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, w.content, 'utf8');
        sink({
          type: 'tool.upsert',
          turnId: turn,
          toolCallId: `scripted-${meta.id}-${turn}-${w.path}`,
          toolName: 'write',
          toolKind: 'write',
          status: 'completed',
          title: `写入 ${w.path}`,
          locations: [w.path],
          content: { diff: { path: w.path, newText: w.content } },
        } as EngineEvent);
      }
      sink({ type: 'text.delta', turnId: turn, text: reply });
      sink({ type: 'turn.ended', turnId: turn, stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } as EngineEvent);
      // 结算门要求会话处于非忙态
      sink({ type: 'session.status', status: 'idle' } as EngineEvent);
    },
    cancel: async () => undefined,
    setModel: async () => undefined,
    setMode: async () => undefined,
    setPlanMode: async () => undefined,
    answerPermission: () => undefined,
    dispose: async () => undefined,
  } as unknown as EngineAdapter;
}

/** 在 `userData`（须已让 electron mock 指向它）上构造一整套真实服务。 */
export function createWorld(userData: string, script: EngineScript): World {
  const sessions = new SessionManager(
    scenarioSettings,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  const unmatched: string[] = [];
  const prompts = new Map<string, string[]>();
  // 私有接缝：覆盖 adapter 工厂（SessionManager.modelHeal.test.ts 先例）。
  const seams = sessions as unknown as SessionManagerSeams;
  seams.buildAdapter = async (meta) => makeFakeAdapter(sessions, meta, script, { unmatched, prompts });
  const races = new RaceManager(sessions, scenarioSettings);
  return {
    userData,
    sessions,
    races,
    unmatched,
    prompts,
    shutdown: async () => {
      await sessions.disposeAll();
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
    await sleep(25);
  }
}
