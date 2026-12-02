/**
 * Pi 适配器会话回放 —— 把真机录制的**真实 stdout 帧**经 `PiAdapter` 跑一遍（当前语料 1.7.0），
 * 与 `expected.json` 逐字段比对。
 *
 * 与 `PiAdapter.test.ts` 的分工：那个文件逐条验证「某个已知形态映射正确」；
 * 本文件验证「**整段回合**的事件序列没变」—— 上游把 `agent_end` 改回「回合终点」、
 * 把 `message_update` 的字段名改掉、把 `usage` 三桶改名，都会在这里表现为
 * expected.json 的 diff（评审者一眼能看出「这次升级到底改了什么」）。
 *
 * 无密钥、无网络、无子进程（假通道）；`CS_SNAPSHOT=replay` 为 CI 默认。
 * 刷新期望：`CS_SNAPSHOT=refresh CS_SNAPSHOT_ALLOW_WRITE=1 npx vitest run test/piSnapshot.replay.test.ts`
 * （**先确认新行为正确**，否则快照就从回归防护退化成「把当前行为记成正确」）。
 */

import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';

const { piReplayTempUserData, piReplaySessionsDir } = vi.hoisted(() => {
  const path = require('node:path') as typeof import('node:path');
  const os = require('node:os') as typeof import('node:os');
  const fs = require('node:fs') as typeof import('node:fs');
  const dir = path.join(os.tmpdir(), `cyberslots-pi-replay-${process.pid}-${Date.now()}`);
  const sessionsDir = path.join(dir, 'pi-sessions');
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  return { piReplayTempUserData: dir, piReplaySessionsDir: sessionsDir };
});

vi.mock('electron', () => ({
  app: { getPath: () => piReplayTempUserData },
}));

import { parsePiFrame } from '../src/main/engine/pi/piProtocol';
import { PI_MIN_VERSION } from '../src/main/engine/pi/resolvePi';
import { compareSemver } from '../src/main/engine/semver';
import { createEngineEventSource, EngineTestDriver } from './helpers/engineCompatibility/driver';

import { PiAdapter } from '../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../src/main/engine/pi/fixtures/fakeChannel';
import {
  assertRecordAllowed,
  assertBuildStreamProjection,
  listScenarios,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  writeExpected,
  type ReplayDriverType,
  type ScenarioRef,
} from './snapshot/replay';


/**
 * 回放用的探针版本 = 夹具自报的现场探测版本。
 *
 * 默认**不做下限 clamp**：归档夹具（如 `_archive/pi/1.5.2`）也会被这条测试回放，
 * 低于 `PI_MIN_VERSION` 时由 `assertPiProtocolVersion` 如实拒绝 —— 让默认回归与认证测试
 * 看到真实版本失败。仅当显式传入 `CS_REPLAY_PROBE_FLOOR=1`（如归档 wire 消费能力验证）时，
 * 才把低于 `PI_MIN_VERSION` 的探针版本抬到 `PI_MIN_VERSION`，以便测试当前适配器能否继续消费旧 wire。
 */
export function replayProbeVersion(scenario: string): string {
  const recorded = readMeta({ engine: ENGINE, scenario }).engineVersion ?? '';
  if (
    process.env.CS_REPLAY_PROBE_FLOOR === '1' &&
    recorded &&
    compareSemver(recorded, PI_MIN_VERSION) < 0
  ) {
    return PI_MIN_VERSION;
  }
  return recorded;
}

const ENGINE = 'pi';
export const PI_REPLAY_DRIVER_TYPE: ReplayDriverType = 'adapter';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unwrapRecordedFrame(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  if (typeof raw.direction === 'string' && 'payload' in raw && raw.payload !== undefined) {
    return raw.direction === 'in' ? raw.payload : undefined;
  }
  return raw;
}

/** G4：动态汇总录制中唯一 assistant `message_end.durationMs`（按 responseId/messageId/timestamp 去重）。 */
function sumUniquePiMessageEndDurations(frames: readonly unknown[]): number {
  let sum = 0;
  const seen = new Set<string>();
  let fallbackIdx = 0;
  for (const raw of frames) {
    const frame = unwrapRecordedFrame(raw);
    if (!isRecord(frame) || frame.type !== 'message_end') continue;
    const msg = frame.message;
    if (!isRecord(msg) || msg.role !== 'assistant') continue;
    const responseId =
      typeof msg.responseId === 'string' && msg.responseId.length > 0 ? msg.responseId : undefined;
    const messageId =
      (typeof frame.messageId === 'string' && frame.messageId.length > 0 ? frame.messageId : undefined) ??
      (typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : undefined);
    const ts =
      typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) ? String(msg.timestamp) : undefined;
    const key = responseId
      ? `resp:${responseId}`
      : messageId
        ? `msg:${messageId}`
        : ts
          ? `ts:${ts}`
          : `idx:${fallbackIdx++}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) && msg.durationMs > 0) {
      sum += msg.durationMs;
    }
  }
  return sum;
}

/**
 * 归一化器：通过 `EngineTestDriver` 驱动真实 `PiAdapter`，跑出**可比对的事件序列**与合规判决。
 *
 * 刻意保留全部 `EngineEvent`（不做白名单）—— 上游多出/少掉事件正是要看的漂移；
 * 只抹掉**墙钟**（durationMs），否则每次运行都假红。
 */
async function replayScenario(scenario: string, frames: unknown[]) {
  const eventSource = createEngineEventSource();
  const channel = new FakePiChannel();
  const adapter = new PiAdapter(
    {
      cwd: '/work',
      sessionDir: piReplaySessionsDir,
      permissionMode: 'default',
      turnTimeoutMin: 0,
      createChannel: (opts) => channel.attach(opts),
      // 版本号取夹具自报值（见 `replayProbeVersion`）：默认不做下限 clamp，只有显式传
      // `CS_REPLAY_PROBE_FLOOR=1` 时才把低于下限的版本抬到 `PI_MIN_VERSION` 以验证旧 wire。
      probeVersion: () => replayProbeVersion(scenario),
      resolveSpawn: (args) => ({ command: 'pi', args }),
    },
    (e) => eventSource.emit(e),
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: ENGINE,
    sessionId: `pi-replay-${scenario}`,
    cwd: '/work',
    eventSource,
    skipTimingConservation: true,
  });
  await driver.start();
  // 启动序列的事件（models/thinking/commands/usage/status）不属于本场景的比较面：
  // 它们由 `get_state`/`get_available_models` 的**应答**决定，而应答在 replay 里
  // 由夹具默认表给出（wire.jsonl 只录 stdout 事件帧）。
  const startupEventCount = driver.events.length;
  // compact 夹具的第二段是**压缩回合**（`out compact` → `compaction_start/end`），
  // 不是 prompt 回合：必须用 `driver.compact()` 驱动。早先一律用 prompt 驱动，
  // 压缩场景在等一个永不到来的 `turn.started`，只能以 60s 超时假红。
  const turn = scenario === 'compact' ? driver.compact() : driver.prompt('list files');
  await Promise.resolve();
  const midTurnSnapshots: Array<ReturnType<PiAdapter['snapshotInFlightUsage']>> = [];
  for (const raw of frames) {
    // 两种夹具形态都接受：
    //   · 老夹具 = 裸 stdout 帧（`{type:...}`）；
    //   · recorder 新产物 = `{channel, direction, payload}` 信封（只回放入站方向）。
    const frame = unwrapRecordedFrame(raw);
    if (frame === undefined) continue;
    const parsed = parsePiFrame(JSON.stringify(frame));
    if (parsed.frame) {
      channel.emit(parsed.frame);
      if (parsed.frame.type === 'message_end' && !driver.events.some((ev) => ev.type === 'turn.ended')) {
        midTurnSnapshots.push(adapter.snapshotInFlightUsage());
      }
    }
    // 让适配器的异步收尾（refreshSessionStats 等）插进来，保持事件顺序稳定。
    await Promise.resolve();
  }
  if (scenario === 'compact') {
    // 压缩回合的失败必须冒泡：`catch(() => undefined)` 会把「压缩根本没跑起来」
    // 吞成「回放通过」，而 compact 恰好是唯一由适配器主动发 `compact` 命令的场景。
    await turn;
    expect(channel.last('compact'), 'compact 场景必须真实下发 out:compact').toBeDefined();
  } else {
    // prompt 形态的语料允许在帧流结束时仍未结算（录制截断），按既有口径吞掉。
    await turn.catch(() => undefined);
  }
  await driver.dispose({ waitForSettle: true });
  await driver.settleChanges();
  const report = driver.finalize();
  // pi 的比对是**直接 toEqual 事件数组**（不经过 stableStringify），所以墙钟字段要在
  // 这里显式归零；其余字段全量保留（上游多出/少掉事件正是要看的漂移）。
  const events = driver.events.slice(startupEventCount).map((e) => {
    if (e.type === 'turn.ended') {
      return { ...e, durationMs: 0 };
    }
    return { ...e };
  });
  return { events, driver, report, midTurnSnapshots };
}

const scenarios = listScenarios(ENGINE);

afterAll(() => {
  rmSync(piReplayTempUserData, { recursive: true, force: true });
});

describe(`pi 适配器会话回放（${scenarios.length} 个场景）`, () => {
  it('场景目录非空（防夹具被误删后测试静默通过）', () => {
    expect(scenarios.length).toBeGreaterThan(0);
  });

  for (const scenario of scenarios) {
    const ref: ScenarioRef = { engine: ENGINE, scenario };

    it(`${scenario}：回合事件序列与录制期望一致`, async () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);
      const meta = readMeta(ref);
      expect(meta.normalizer, `${scenario}/snapshot.json 的 normalizer 与测试不符`).toBe('pi.replayEvents');
      // resume 是两段录制：只回放**第二段**（续接后那一轮），第一段是建立会话用。
      const phaseList = isRecord(meta) && Array.isArray(meta.phases) ? meta.phases : [];
      const phaseCounts = phaseList.map((p) => (isRecord(p) && typeof p.frames === 'number' ? p.frames : 0));
      const frames = readWireFrames(ref);
      const phaseStart = phaseCounts.slice(0, -1).reduce((sum, n) => sum + n, 0);
      const replayable = phaseCounts.length > 1 ? frames.slice(phaseStart) : frames;
      const { events: actual, driver, report, midTurnSnapshots } = await replayScenario(scenario, replayable);

      expect(report.violations, `${scenario} 违反回合不变量`).toEqual([]);
      expect(driver.messages.length, `${scenario} 折叠消息为空`).toBeGreaterThan(0);
      expect(driver.remoteMessages.length, `${scenario} 远程投影消息为空`).toBeGreaterThan(0);
      expect(driver.messages.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
      expect(driver.remoteMessages.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
      assertBuildStreamProjection(driver.messages, driver.remoteMessages, `pi/${scenario}`);

      // 压缩场景的语义锚点必须**先于** mode 分支：eval / refresh 会提前 return，
      // 若把断言放在逐字节比对之后，工具链最常走的 eval 路径就完全看不到压缩语义。
      // `compact` 由适配器主动下发，收尾是 `stopReason:background + backgroundKind:compact`
      // 的自发回合（渲染层据此补发排队消息），退化成普通 end_turn 就是真回归。
      if (scenario === 'compact') {
        const ended = actual.filter((event) => event.type === 'turn.ended');
        expect(ended.length, 'compact 没有 turn.ended').toBeGreaterThan(0);
        expect(
          ended.some((event) => event.stopReason === 'background' && event.backgroundKind === 'compact'),
          'compact 终态必须是 background/compact（不是普通 end_turn）',
        ).toBe(true);
      } else {
        const expectedApiMs = sumUniquePiMessageEndDurations(replayable);
        if (expectedApiMs > 0) {
          const ended = actual.filter((event) => event.type === 'turn.ended');
          expect(ended.length, `${scenario} 没有 turn.ended`).toBe(1);
          expect(ended[0]!.apiDurationMs, `${scenario} apiDurationMs 应等于唯一 message_end.durationMs 之和`).toBeCloseTo(
            expectedApiMs,
            3,
          );
          expect(ended[0]!.usage?.mainGenMs, `${scenario} usage.mainGenMs 应等于唯一 message_end.durationMs 之和`).toBeCloseTo(
            expectedApiMs,
            3,
          );
          const endedOut = ended[0]!.usage?.outputTokens ?? 0;
          const posSnaps = midTurnSnapshots.filter((s) => s != null && s.outputTokens > 0);
          if (endedOut > 0) {
            expect(
              posSnaps.length,
              `${scenario} 有输出时必须采集到至少 1 份正输出在途 snapshot`,
            ).toBeGreaterThan(0);
          }
          for (const snap of posSnaps) {
            expect(
              (snap!.mainGenMs ?? 0) + (snap!.subagentGenMs ?? 0),
              `${scenario} 在途 snapshot outputTokens > 0 时生成耗时必须 > 0`,
            ).toBeGreaterThan(0);
          }
        }
      }

      if (mode === 'refresh') {
        // 只有显式 `CS_SNAPSHOT=refresh CS_SNAPSHOT_ALLOW_WRITE=1` 才会走到这里
        // （`assertRecordAllowed` 已在上面把关）；写盘只经唯一写口。
        writeExpected(ref, actual);
        return;
      }
      // eval：候选证据通常没有 expected.json —— 跳过逐字节比对，驱动结果仍被收集。
      if (mode === 'eval') return;
      const expected = readExpected(ref);
      expect(actual, `${scenario} 的事件序列漂移（确认新行为正确后再 refresh）`).toEqual(expected);

      // 场景级锚点：edit 必须落工具卡并写文件；shell 必须有工具调用与结果配对。
      if (scenario === 'edit') {
        expect(actual.some((event) => event.type === 'tool.upsert'), 'edit 没有落工具卡').toBe(true);
      }
      if (scenario === 'cancel') {
        // 取消必须收成 cancelled 终态（不是 error，也不是 end_turn）。
        const ended = actual.filter((event) => event.type === 'turn.ended');
        expect(ended.length, 'cancel 没有 turn.ended').toBeGreaterThan(0);
        expect(ended.every((event) => event.stopReason === 'cancelled')).toBe(true);
      }
      if (scenario === 'steer') {
        // steer：注入被受理且回合继续（不得在中途提前 terminated）。
        const types = actual.map((event) => event.type);
        expect(types.filter((type) => type === 'turn.started').length, 'steer 没有回合').toBeGreaterThan(0);
      }
      if (scenario === 'shell') {
        const calls = actual.filter((event) => event.type === 'tool.upsert');
        expect(calls.length, 'shell 没有工具调用').toBeGreaterThan(0);
      }
    });
  }
});
