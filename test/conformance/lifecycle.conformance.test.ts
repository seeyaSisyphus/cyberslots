/**
 * Adapter lifecycle conformance — 引擎适配器必须遵守的生命周期不变量。
 *
 * 用 `PiAdapter` + `FakePiChannel` 走与生产同一条事件路径（零 spawn / 零凭据），
 * 把此前「只有 `expect(true)` 占位符、且构造参数缺 `sessionDir` 根本起不来」的
 * 骨架换成真正可失败的回归锚点（契约 203：测试必须能红）。
 *
 * 钉住四条生命期事实：
 *   1. 一个 `prompt()` 恰好产生一个 `turn.ended`（不重不漏）；
 *   2. 终态不能早于 `turn.started`（顺序不可倒置）；
 *   3. `cancel()` 必须兑现所有 pending（在途回合以 cancelled 收尾，不悬挂）；
 *   4. `dispose()` 必须清算在途回合，且静默后的迟到帧不得再改判状态。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { PiAdapter, type PiAdapterOptions } from '../../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../../src/main/engine/pi/fixtures/fakeChannel';

interface Harness {
  adapter: PiAdapter;
  channel: FakePiChannel;
  events: EngineEvent[];
  sessionDir: string;
}

const dirs: string[] = [];

function makeHarness(overrides: Partial<PiAdapterOptions> = {}, channel = new FakePiChannel()): Harness {
  const sessionDir = mkdtempSync(join(tmpdir(), 'pi-lifecycle-'));
  dirs.push(sessionDir);
  const events: EngineEvent[] = [];
  const options: PiAdapterOptions = {
    cwd: '/work',
    sessionDir,
    permissionMode: 'default',
    turnTimeoutMin: 0,
    createChannel: (opts) => channel.attach(opts),
    probeVersion: () => '1.6.0',
    resolveSpawn: (args) => ({ command: 'pi', args }),
    ...overrides,
  };
  const adapter = new PiAdapter(options, (e) => events.push(e));
  return { adapter, channel, events, sessionDir };
}

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T): Extract<EngineEvent, { type: T }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

/** 一条 assistant 消息帧（形状取自 Pi `json.md`）。 */
function assistantMessage(text: string): Record<string, unknown> {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    usage: {
      input: 3,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 4,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不改变断言结论
    }
  }
});

describe('adapter lifecycle conformance', () => {
  describe('prompt() lifecycle', () => {
    it('一个 prompt() 恰好产生一个终态', async () => {
      const h = makeHarness();
      await h.adapter.start();
      h.events.length = 0;

      const done = h.adapter.prompt('hello');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      h.channel.emit({ type: 'message_end', message: assistantMessage('hi') });
      h.channel.emit({ type: 'agent_settled', aborted: false });
      await done;

      const ended = of(h.events, 'turn.ended');
      expect(ended).toHaveLength(1);
      expect(ended[0]?.stopReason).toBe('end_turn');
    });

    it('终态不能早于 turn.started', async () => {
      const h = makeHarness();
      await h.adapter.start();
      h.events.length = 0;

      const done = h.adapter.prompt('hello');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      h.channel.emit({ type: 'agent_settled', aborted: false });
      await done;

      const types = h.events.map((e) => e.type);
      const startedAt = types.indexOf('turn.started');
      const endedAt = types.indexOf('turn.ended');
      expect(startedAt).toBeGreaterThanOrEqual(0);
      expect(endedAt).toBeGreaterThan(startedAt);
    });

    it('cancel 必须兑现所有 pending 调用', async () => {
      const h = makeHarness();
      await h.adapter.start();
      h.events.length = 0;

      const done = h.adapter.prompt('hi');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      await h.adapter.cancel();
      h.channel.emit({ type: 'agent_settled', aborted: true });
      await done;

      const ended = of(h.events, 'turn.ended');
      expect(ended).toHaveLength(1);
      expect(ended[0]?.stopReason).toBe('cancelled');
    });

    it('dispose 必须清算所有 in-flight 事件', async () => {
      const h = makeHarness();
      await h.adapter.start();
      h.events.length = 0;

      const done = h.adapter.prompt('hi');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      await h.adapter.dispose();
      await done;

      expect(of(h.events, 'turn.ended')).toHaveLength(1);
      expect(h.channel.exited).toBe(true);
    });

    it('迟到旧代帧不得改判新代次状态', async () => {
      const h = makeHarness();
      await h.adapter.start();
      h.events.length = 0;

      const done = h.adapter.prompt('hi');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      await h.adapter.dispose();
      await done;
      const settled = h.events.length;

      // dispose 之后的迟到帧属于旧代：不得再产生任何事件（更不得改判终态）。
      h.channel.emit({ type: 'agent_settled', aborted: false });
      await Promise.resolve();
      expect(h.events).toHaveLength(settled);
    });
  });
});
