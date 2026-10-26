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

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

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
  scenarioDir,
  snapshotMode,
  stableStringify,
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
  for (const frame of frames) {
    channel.emit(frame as never);
    // 让适配器的异步收尾（refreshSessionStats 等）插进来，保持事件顺序稳定。
    await Promise.resolve();
  }
  await turn.catch(() => undefined);
  await adapter.dispose();
  // 去掉墙钟字段（durationMs 是 Date.now 差值），其余字段全量保留。
  return events.map((e) => {
    const copy = { ...e } as Record<string, unknown>;
    delete copy.durationMs;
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
      const actual = await replayEvents(readWireFrames(ref));
      if (mode === 'refresh') {
        // 只有显式 `CS_SNAPSHOT=refresh CS_SNAPSHOT_ALLOW_WRITE=1` 才会走到这里
        // （`assertRecordAllowed` 已在上面把关）。
        writeFileSync(join(scenarioDir(ref), 'expected.json'), `${stableStringify(actual)}\n`, 'utf8');
        return;
      }
      const expected = readExpected(ref);
      expect(actual, `${scenario} 的事件序列漂移（确认新行为正确后再 refresh）`).toEqual(expected);
    });
  }
});
