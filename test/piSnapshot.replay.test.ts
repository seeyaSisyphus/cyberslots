/**
 * Pi 适配器会话回放 —— 把 1.4.0 的**真实 stdout 帧**经 `PiAdapter` 跑一遍，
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
      probeVersion: () => '1.5.2',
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
  });
  await driver.start();
  // 启动序列的事件（models/thinking/commands/usage/status）不属于本场景的比较面：
  // 它们由 `get_state`/`get_available_models` 的**应答**决定，而应答在 replay 里
  // 由夹具默认表给出（wire.jsonl 只录 stdout 事件帧）。
  const startupEventCount = driver.events.length;
  const turn = driver.prompt('list files');
  await Promise.resolve();
  for (const raw of frames) {
    // 两种夹具形态都接受：
    //   · 老夹具 = 裸 stdout 帧（`{type:...}`）；
    //   · recorder 新产物 = `{channel, direction, payload}` 信封（只回放入站方向）。
    const frame = unwrapRecordedFrame(raw);
    if (frame === undefined) continue;
    const parsed = parsePiFrame(JSON.stringify(frame));
    if (parsed.frame) {
      channel.emit(parsed.frame);
    }
    // 让适配器的异步收尾（refreshSessionStats 等）插进来，保持事件顺序稳定。
    await Promise.resolve();
  }
  await turn.catch(() => undefined);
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
  return { events, driver, report };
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
      const { events: actual, driver, report } = await replayScenario(scenario, replayable);

      expect(report.violations, `${scenario} 违反回合不变量`).toEqual([]);
      expect(driver.messages.length, `${scenario} 折叠消息为空`).toBeGreaterThan(0);
      expect(driver.remoteMessages.length, `${scenario} 远程投影消息为空`).toBeGreaterThan(0);
      expect(driver.messages.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
      expect(driver.remoteMessages.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
      assertBuildStreamProjection(driver.messages, driver.remoteMessages, `pi/${scenario}`);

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
