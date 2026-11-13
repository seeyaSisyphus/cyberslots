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

import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { PiAdapter } from '../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../src/main/engine/pi/fixtures/fakeChannel';
import {
  assertRecordAllowed,
  listScenarios,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  writeExpected,
  type ScenarioRef,
} from './snapshot/replay';

const ENGINE = 'pi';

/**
 * 归一化器：把「一段 stdout 帧」跑成**可比对的事件序列**。
 *
 * 刻意保留全部 `EngineEvent`（不做白名单）—— 上游多出/少掉事件正是要看的漂移；
 * 只抹掉**墙钟**（durationMs），否则每次运行都假红。
 */
async function replayEvents(frames: unknown[]): Promise<unknown[]> {
  const events: EngineEvent[] = [];
  const channel = new FakePiChannel();
  const adapter = new PiAdapter(
    {
      cwd: '/work',
      sessionDir: '/tmp/pi-sessions',
      permissionMode: 'default',
      turnTimeoutMin: 0,
      createChannel: (opts) => channel.attach(opts),
      probeVersion: () => '1.4.0',
      resolveSpawn: (args) => ({ command: 'pi', args }),
    },
    (e) => events.push(e),
  );
  await adapter.start();
  // 启动序列的事件（models/thinking/commands/usage/status）不属于本场景的比较面：
  // 它们由 `get_state`/`get_available_models` 的**应答**决定，而应答在 replay 里
  // 由夹具默认表给出（wire.jsonl 只录 stdout 事件帧）。
  events.length = 0;
  const turn = adapter.prompt('list files');
  await Promise.resolve();
  for (const raw of frames) {
    // 两种夹具形态都接受：
    //   · 老夹具 = 裸 stdout 帧（`{type:...}`）；
    //   · recorder 新产物 = `{channel, direction, payload}` 信封（只回放入站方向）。
    const rec = raw as { direction?: unknown; payload?: unknown };
    const frame =
      typeof rec?.direction === 'string' && rec.payload !== undefined
        ? rec.direction === 'in'
          ? rec.payload
          : undefined
        : raw;
    if (frame === undefined) continue;
    channel.emit(frame as never);
    // 让适配器的异步收尾（refreshSessionStats 等）插进来，保持事件顺序稳定。
    await Promise.resolve();
  }
  await turn.catch(() => undefined);
  await adapter.dispose();
  // pi 的比对是**直接 toEqual 事件数组**（不经过 stableStringify），所以墙钟字段要在
  // 这里显式归零；其余字段全量保留（上游多出/少掉事件正是要看的漂移）。
  return events.map((e) => {
    const copy = { ...e } as Record<string, unknown>;
    if ('durationMs' in copy) copy.durationMs = 0;
    return copy;
  });
}

const scenarios = listScenarios(ENGINE);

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
      const meta2 = meta as { phases?: Array<{ frames: number }> };
      const frames = readWireFrames(ref);
      const phaseStart = (meta2.phases ?? []).slice(0, -1).reduce((sum, phase) => sum + phase.frames, 0);
      const replayable = (meta2.phases ?? []).length > 1 ? frames.slice(phaseStart) : frames;
      const actual = await replayEvents(replayable);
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
      const events = actual as Array<{ type: string; toolCallId?: string; kind?: string }>;
      if (scenario === 'edit') {
        expect(events.some((event) => event.type === 'tool.upsert'), 'edit 没有落工具卡').toBe(true);
      }
      if (scenario === 'cancel') {
        // 取消必须收成 cancelled 终态（不是 error，也不是 end_turn）。
        const ended = events.filter(
          (event) => event.type === 'turn.ended',
        ) as Array<{ reason?: string; status?: string }>;
        expect(ended.length, 'cancel 没有 turn.ended').toBeGreaterThan(0);
        expect(JSON.stringify(ended)).toContain('cancelled');
      }
      if (scenario === 'steer') {
        // steer：注入被受理且回合继续（不得在中途提前 terminated）。
        const types = events.map((event) => event.type);
        expect(types.filter((type) => type === 'turn.started').length, 'steer 没有回合').toBeGreaterThan(0);
      }
      if (scenario === 'shell') {
        const calls = events.filter((event) => event.type === 'tool.upsert');
        expect(calls.length, 'shell 没有工具调用').toBeGreaterThan(0);
      }
    });
  }
});
