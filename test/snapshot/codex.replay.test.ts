/**
 * codex 适配器会话回放 —— 把录制的 app-server 通知经**真实** `CodexAdapter.onNotification`
 * 跑一遍，把产生的引擎事件与 `expected.json` 逐字段比对。
 *
 * 为什么经适配器实例而不是抽纯函数：codex 的归一化**内联在状态机里**（父子线程分流、
 * 回合结算、usage 口径都依赖实例字段）。抽函数会改变被测对象，回放就失去意义。
 * 这里用与 `CodexAdapter.test.ts` 相同的手法：直调私有 `onNotification`，不 spawn 子进程。
 *
 * 无密钥、无网络、无子进程：CI 可跑（CS_SNAPSHOT=replay）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import {
  assertRecordAllowed,
  inferDriverType,
  isAdapterEquivalentDriver,
  listScenarios,
  normalizeTokens,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  stableStringify,
  writeExpected,
  type ScenarioRef,
} from './replay';

/** 弃用窗口声明：本文件仅兜底 3 份 legacy-unverified 裸帧（私有 onNotification 直调，
 *  driverType='normalize-only'，排除出适配器等价断言）；真机等价回放见 `codex.appServer.replay.test.ts`。 */
export const LEGACY_DEPRECATION_WINDOW = Object.freeze({
  status: 'deprecated-legacy-window',
  driverType: 'normalize-only' as const,
  replacement: 'test/snapshot/codex.appServer.replay.test.ts',
});

const ENGINE = 'codex';
/** 与录制夹具里的父线程 id 一致（分流判据依赖它）。 */
const PARENT_THREAD = 'thread-parent';

type Json = Record<string, unknown>;

/** 录制帧 = 一条 app-server 通知。 */
interface WireNotification {
  method: string;
  params: Json;
}

/**
 * 归一化：逐帧驱动真实适配器，收集产生的引擎事件。
 *
 * 时间/会话 id/绝对路径由夹具层统一令牌化 —— 令牌化在 `replayScenario` 内完成，
 * 这里只负责产出原始事件（见 test/snapshot/replay.ts）。
 */
function normalizeFrames(frames: unknown[]): unknown {
  const events: EngineEvent[] = [];
  const adapter = new CodexAdapter({ cwd: '.' }, (e) => events.push(e));
  // 与 CodexAdapter.test.ts 同款：直调私有入口，绕开进程与握手。
  const internals = adapter as unknown as {
    threadId: string;
    turnId: number;
    onNotification(method: string, params: Json): void;
  };
  internals.threadId = PARENT_THREAD;
  internals.turnId = 1;

  for (const raw of frames) {
    const notif = raw as WireNotification;
    if (!notif?.method) throw new Error(`录制帧缺少 method：${JSON.stringify(raw).slice(0, 120)}`);
    internals.onNotification(notif.method, notif.params ?? {});
  }
  return events;
}

/**
 * 本用例只覆盖 **legacy 协议**夹具（裸通知帧 + `normalizer: 'codex.onNotification'`）。
 * 目录里后来新增的 proc 信封夹具（`codex.appServer`，6 个场景）由
 * `test/snapshot/codex.appServer.replay.test.ts` 覆盖；若这里继续用
 * `listScenarios()` 全量遍历，一次新录制就会把 legacy 断言打红（2026-11-11 实测
 * 6 failed）。故场景集合钉死为三个 legacy 目录，并断言它们没有被误删。
 */
const LEGACY_SCENARIOS = ['agent-message-delta', 'command-execution', 'parent-child-thread-split'] as const;
const scenarios = listScenarios(ENGINE).filter((name) =>
  (LEGACY_SCENARIOS as readonly string[]).includes(name),
);

describe(`codex 适配器会话回放（${scenarios.length} 个场景）`, () => {
  it('三个 legacy 场景目录都在（防夹具被误删后测试静默通过）', () => {
    expect(scenarios.sort()).toEqual([...LEGACY_SCENARIOS].sort());
  });

  for (const scenario of scenarios) {
    const ref: ScenarioRef = { engine: ENGINE, scenario };

    it(`${scenario}：适配器产出的引擎事件与录制期望一致`, () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);
      const meta = readMeta(ref);
      expect(meta.normalizer, `${scenario}/snapshot.json 的 normalizer 与测试不符`).toBe(
        'codex.onNotification',
      );
      expect(inferDriverType(meta)).toBe('normalize-only');
      expect(isAdapterEquivalentDriver(inferDriverType(meta))).toBe(false);
      // codex 尚无 recorder 通道：仓内这些帧来源不可复核，必须诚实标注为
      // legacy-unverified（可回放、不得认证）。若将来补真机录制，一并改这里与 fixture。
      expect(meta.source, `${scenario}/snapshot.json 必须标注 source:'legacy-unverified'`).toBe(
        'legacy-unverified',
      );
      expect(meta.protocolGen, `${scenario}/snapshot.json 缺少 protocolGen`).toBe(
        'codex.app-server.v2',
      );

      const frames = readWireFrames(ref);
      const actual = normalizeTokens(normalizeFrames(frames));
      if (mode === 'refresh') {
        writeExpected(ref, actual);
        return;
      }
      // eval：候选证据通常没有 expected.json —— 跳过逐字节比对。
      if (mode === 'eval') return;
      const expected = readExpected(ref);

      expect(stableStringify(actual), `${scenario} 产出与期望不符`).toBe(stableStringify(expected));
    });
  }
});
