/**
 * opencode 适配器会话回放 —— 把录制的 2.2.2 真帧经**真实** `OpencodeAdapter.onSse`
 * 跑一遍，与 `expected.json` 逐字段比对。
 *
 * 为什么必须经适配器而不是纯函数：`todowrite` → `plan.update` 的发射条件是
 * 「`toolNames` 缓存里该 callId 是 todowrite」+ 活跃回合 + 同会话，全在实例状态机里。
 * 真帧里 **`name` 只出现在 `session.tool.input.started`**，called/success 都没有 name ——
 * 若把实现改成依赖 success 自带 name，这条回放会直接变成 0 条事件（线上零待办），
 * 而合成单测（手工给 success 塞 name）仍会全绿。这正是本夹具要钉的漂移。
 *
 * 无密钥、无网络、无子进程：CI 可跑（CS_SNAPSHOT=replay）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OpencodeAdapter } from '../../src/main/engine/opencode/OpencodeAdapter';
import {
  assertRecordAllowed,
  listScenarios,
  readMeta,
  readWireFrames,
  replayScenario,
  snapshotMode,
  writeExpected,
  type ScenarioRef,
} from './replay';

const ENGINE = 'opencode';
/** 与录制夹具里的会话 id 一致（同会话守卫依赖它）。 */
const SESSION_ID = 'ses_replay_todo';

type Json = Record<string, unknown>;

/** 录制帧 = 一条 v2 SSE 事件（只保留协议形状）。 */
interface WireFrame {
  type: string;
  data: Json;
}

const hostStub = {
  url: 'http://127.0.0.1:9',
  headers: () => ({}),
  gen: 1,
  ensure: () => Promise.resolve(''),
  onExit: () => () => undefined,
  getCatalog: () => Promise.resolve({ models: [], defaults: {} }),
} as never;
const hubStub = { subscribe: () => () => undefined, subscribeDirectory: () => () => undefined } as never;

/**
 * 归一化：逐帧驱动真实适配器，收集产生的引擎事件。
 *
 * 活跃回合与回合号必须显式设置 —— 无回合的 todo 帧按契约（I6）会被丢弃并审计，
 * 那是另一条负锚点，不该混进本场景。
 */
function normalizeFrames(frames: unknown[], sessionId?: string): unknown {
  const events: EngineEvent[] = [];
  const adapter = new OpencodeAdapter({ cwd: '/tmp/proj' }, hostStub, hubStub, (e) => events.push(e));
  const internals = adapter as unknown as {
    sessionID: string;
    turnId: number;
    turnDone?: () => void;
    onSse(evt: { type: string; data: Json }): void;
  };
  internals.sessionID = sessionId ?? SESSION_ID;
  internals.turnId = 1;
  internals.turnDone = () => undefined;

  for (const frame of wireEvents(frames)) {
    internals.onSse({ type: frame.type, data: frame.data ?? {} });
  }
  // 墙钟字段（durationMs）由 `replay.ts` 的 stableStringify 统一归零，这里不再重复处理。
  return events;
}

/** 夹具里的 SSE 事件：老夹具是裸帧，recorder 产物是 `{channel:'ws',direction:'in',payload}` 信封。 */
function wireEvents(frames: unknown[]): WireFrame[] {
  const out: WireFrame[] = [];
  for (const raw of frames) {
    const rec = raw as { channel?: unknown; direction?: unknown; payload?: unknown };
    if (typeof rec?.channel === 'string') {
      if (rec.channel === 'ws' && rec.direction === 'in' && rec.payload !== undefined) {
        out.push(rec.payload as WireFrame);
      }
      continue;
    }
    out.push(raw as WireFrame);
  }
  return out;
}

function sessionIdOf(frames: WireFrame[]): string | undefined {
  for (const frame of frames) {
    const data = frame.data as { sessionID?: unknown } | undefined;
    if (typeof data?.sessionID === 'string') return data.sessionID;
  }
  return undefined;
}

const scenarios = listScenarios(ENGINE);

describe(`opencode 适配器会话回放（${scenarios.length} 个场景）`, () => {
  it('场景目录非空（防夹具被误删后测试静默通过）', () => {
    expect(scenarios.length).toBeGreaterThan(0);
  });

  for (const scenario of scenarios) {
    const ref: ScenarioRef = { engine: ENGINE, scenario };

    it(`${scenario}：适配器产出的引擎事件与录制期望一致`, () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);

      const meta = readMeta(ref);
      // 归一化器标识必须与本测试实际调用的一致 —— 防止「场景声明用 A、测试却跑 B」。
      expect(meta.normalizer, `${scenario}/snapshot.json 的 normalizer 与测试不符`).toBe('opencode.onSse');
      expect(meta.description.length, `${scenario} 缺少 description`).toBeGreaterThan(0);
      // todowrite 是仓外 mock provider 产出的历史夹具（可回放、不得认证）；
      // basic-turn 起是 recorder 真机录制（probe 证据，可认证）。
      if (scenario === 'todowrite') {
        expect(meta.source, 'todowrite 必须标注 source:legacy-unverified').toBe('legacy-unverified');
      } else {
        expect(meta.source, `${scenario} 为真机录制，必须标注 source:'recorded'`).toBe('recorded');
        expect(meta.engineVersionSource, `${scenario} 的版本必须是 probe 证据`).toBe('probe');
      }
      expect(meta.protocolGen, `${scenario}/snapshot.json 缺少 protocolGen`).toBe('opencode.sse.v2');

      // 两段式录制（resume/compact）按 phase 2 切片取最终会话 id；replayScenario 按完整夹具归一化。
      const metaWithPhases = meta as { phases?: Array<{ frames: number }> };
      const allFrames = readWireFrames(ref);
      const phaseStart = (metaWithPhases.phases ?? [])
        .slice(0, -1)
        .reduce((sum, phase) => sum + phase.frames, 0);
      const frames = wireEvents(
        (metaWithPhases.phases ?? []).length > 1 ? allFrames.slice(phaseStart) : allFrames,
      );
      if (scenario === 'todowrite') {
        // 夹具事实校验：真帧的 name 只在 started；success 没有 name。
        const started = frames.find((f) => f.type === 'session.tool.input.started');
        const success = frames.find((f) => f.type === 'session.tool.success');
        expect(started?.data.name).toBe('todowrite');
        expect(success).toBeDefined();
        expect(success!.data.name, 'success 帧若带 name，这条回放就不覆盖 toolNames 缓存路径').toBeUndefined();
      } else {
        expect(frames.length, `${scenario} 真机帧为空`).toBeGreaterThan(0);
        expect(frames.some((f) => f.type.startsWith('session.')), `${scenario} 没有会话事件帧`).toBe(true);
      }

      const sessionId = sessionIdOf(frames);
      const result = replayScenario(ref, (raw) => normalizeFrames(raw, sessionId));
      if (mode === 'refresh') {
        writeExpected(ref, result.actual);
        return;
      }
      // eval：replayScenario 已跳过 expected 比对，只保留驱动产物与按 method 断言。
      if (mode !== 'eval') {
        expect(result.diff, `${scenario} 产出与期望不符：\n${result.diff}`).toBe('');
        expect(result.ok).toBe(true);
      }

      const events = result.actual as EngineEvent[];
      if (scenario === 'todowrite') {
        // 明确断言「只有 plan.update」：不得落工具卡，也不得混入其它事件。
        expect(events.map((e) => e.type)).toEqual(['plan.update']);
        expect(events.filter((e) => e.type === 'tool.upsert')).toHaveLength(0);
        return;
      }
      // 真机场景的通用锚点：必须有回合收尾（不能是空回放）。
      const ended = events.filter((event) => event.type === 'turn.ended') as Array<{ stopReason?: string }>;
      expect(ended.length, `${scenario} 没有回合收尾`).toBeGreaterThan(0);
      if (scenario === 'cancel') {
        // 取消场景的终态必须是 cancelled（不是 end_turn / error），且不要求正文。
        expect(
          ended.some((event) => event.stopReason === 'cancelled'),
          'cancel 的终态必须是 cancelled',
        ).toBe(true);
      } else {
        expect(
          events.some((event) => event.type === 'text.delta'),
          `${scenario} 没有正文增量`,
        ).toBe(true);
      }
      if (scenario === 'compact') {
        // 压缩卡必须**成对**：in_progress 开卡 → completed 收卡（引擎侧 `session.compaction.*`
        // 驱动）。只开不收 = 卡片永久停在「正在压缩上下文」。
        const cards = events.filter(
          (event) => event.type === 'tool.upsert' && (event as { toolKind?: string }).toolKind === 'compact',
        ) as Array<{ status?: string }>;
        expect(cards.length, `${scenario} 没有压缩卡`).toBeGreaterThan(0);
        expect(cards.at(-1)?.status, `${scenario} 压缩卡未收口`).toBe('completed');
      }
      if (scenario === 'approval') {
        // 审批面：必须解析出**非提问**的 permission.request（问答走 question 场景）。
        // 注：回放不代替用户作答，所以这里不要求 permission.resolved —— 应答链路
        // （`permission/reply` → `permission.replied`）由 OpencodeAdapter 单测覆盖；
        // 本场景的夹具是在 `configProfile=permission-ask` 下真机录的（见 snapshot.json）。
        const asks = events.filter(
          (event) => event.type === 'permission.request' && (event as { isQuestion?: boolean }).isQuestion === false,
        );
        expect(asks.length, `${scenario} 没有解析出审批请求`).toBeGreaterThan(0);
        expect(meta.configProfile, 'approval 夹具必须标注 permission-ask 配置档').toBe('permission-ask');
      }
      if (scenario === 'background') {
        // 适配器直连录制看不到 SessionManager 合成的 `background.tasks` 全量快照，
        // 看到的是引擎侧增量：`background.status{alive}` / `background.task.upsert`。
        // 这条断言防「录了但后台通道没被点亮」的空转夹具。
        const bg = events.filter(
          (event) => event.type === 'background.status' || event.type === 'background.task.upsert',
        );
        expect(bg.length, `${scenario} 没有后台任务事件（后台通道未被点亮）`).toBeGreaterThan(0);
      }
    });
  }
});
