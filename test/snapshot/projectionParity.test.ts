// @vitest-environment jsdom
/**
 * P1.6 三端运行时投影一致性测试：
 * 复用现有回放夹具（`test/snapshots/<engine>/<scenario>/expected.json` 及真实事件流），
 * 经过 `JSON.parse(JSON.stringify(envelope))` 往返后，分别驱动：
 *   1. 主进程 `foldMessages` + `foldSessionRuntime`
 *   2. 桌面端 `applyDesktopEnvelope`
 *   3. 移动端 `RemoteService` + `foldMobileRuntimePush` / `foldMobileUsagePush`
 * 断言三端在消息、回合状态、用量上完全一致。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

const electronState = vi.hoisted(() => {
  const fs = require('node:fs') as { mkdtempSync: (prefix: string) => string; mkdirSync: (path: string, opts?: { recursive?: boolean }) => void };
  const os = require('node:os') as { tmpdir: () => string };
  const p = require('node:path') as { join: (...parts: string[]) => string };
  const dir = fs.mkdtempSync(p.join(os.tmpdir(), 'cs-3end-parity-'));
  fs.mkdirSync(p.join(dir, 'logs'), { recursive: true });
  return { dir };
});

vi.mock('electron', () => ({
  app: {
    getName: () => 'CyberSlots',
    getVersion: () => '0.1.0',
    isPackaged: false,
    getPath: (name: string) => (name === 'userData' ? electronState.dir : '/tmp'),
  },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDir: () => electronState.dir,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));

import { BASELINE_SNAPSHOTS_ROOT, listScenarios } from './replay';
import { assertThreeEndProjectionParity } from './projectionParity';
import { useChatStore } from '../../src/renderer/src/store/chatStore';

afterAll(() => {
  rmSync(electronState.dir, { recursive: true, force: true });
});

function isEngineEventArray(raw: unknown): raw is EngineEvent[] {
  return (
    Array.isArray(raw) &&
    raw.every((item) => item !== null && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string')
  );
}

describe('P1.6 三端运行时投影 JSON 往返一致性（主进程 ≡ 桌面 ≡ 移动）', () => {
  // 对所有直接以 EngineEvent[] 落盘 expected.json 的回放夹具（opencode / pi）全量遍历
  for (const engine of ['opencode', 'pi'] as const satisfies readonly EngineId[]) {
    const scenarios = listScenarios(engine, BASELINE_SNAPSHOTS_ROOT);
    for (const scenario of scenarios) {
      const expPath = join(BASELINE_SNAPSHOTS_ROOT, engine, scenario, 'expected.json');
      if (!existsSync(expPath)) continue;
      const raw = JSON.parse(readFileSync(expPath, 'utf8')) as unknown;
      if (!isEngineEventArray(raw)) continue;

      it(`${engine}/${scenario}：JSON 往返后主进程/桌面/移动消息、回合状态与用量一致`, () => {
        const res = assertThreeEndProjectionParity(engine, scenario, raw);
        expect(res.desktopStatus).toBe(res.mainStatus);
        expect(res.mobileStatus).toBe(res.mainStatus);
        expect(res.desktopUsage).toEqual(res.mainUsage);
        expect(res.mobileUsage).toEqual(res.mainUsage);
        expect(res.desktopRemoteCount).toBe(res.mainRemoteCount);
        // 权威重水合必须**显式**发生：只在 `applyOpsTolerant` 落不了位时（pi 的提问卡先于
        // 助手正文 = 非空视图头部插入）。任何其它场景突然需要重水合 → 立刻红，逼人审新增
        // 的 op 形态，而不是让恢复静默兜底。反过来，这里也把「本该恢复却永不自愈」的
        // 缺口钉住：名单内场景若不再需要恢复（说明折叠/op 语义变了）同样会红。
        expect(res.desktopResynced, `${engine}/${scenario} 的权威重水合期望与实际不符`).toBe(
          engine === 'pi' && (scenario === 'question' || scenario === 'question-free-text'),
        );
      });
    }
  }

  // 其余 6 家引擎（antigravity / claude / codex / dsh / kimi / omp）的真实录屏消息折叠校验见各自
  // `*.replay.test.ts`；此处覆盖 6 家标准多步回合（含 stream / status / usage / turn.ended）三端投影一致性
  for (const engine of ['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp'] as const satisfies readonly EngineId[]) {
    it(`${engine}：标准多步回合（status + tool + text + usage + turn.ended）三端投影全一致`, () => {
      const sample: EngineEvent[] = [
        { type: 'session.status', status: 'running' },
        { type: 'turn.started', turnId: 1 },
        { type: 'thinking.delta', turnId: 1, text: 'pondering' },
        {
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'tc-1',
          toolName: 'bash',
          toolKind: 'execute',
          status: 'in_progress',
          title: 'echo ok',
        },
        {
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'tc-1',
          toolName: 'bash',
          toolKind: 'execute',
          status: 'completed',
          title: 'echo ok',
          content: { text: 'ok' },
        },
        { type: 'text.delta', turnId: 1, text: 'done' },
        { type: 'usage.update', used: 1400, size: 200_000 },
        { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
        { type: 'session.status', status: 'idle' },
      ];
      const res = assertThreeEndProjectionParity(engine, 'parity-sample', sample);
      expect(res.mainStatus).toBe('idle');
      expect(res.desktopStatus).toBe('idle');
      expect(res.mobileStatus).toBe('idle');
      expect(res.mainUsage).toEqual({ used: 1400, size: 200_000 });
      expect(res.desktopUsage).toEqual({ used: 1400, size: 200_000 });
      expect(res.mobileUsage).toEqual({ used: 1400, size: 200_000 });
      expect(res.desktopRemoteCount).toBe(res.mainRemoteCount);
      expect(res.mobileRemoteCount).toBe(res.mainRemoteCount);
    });
  }

  it('JSON 往返后运行态字段清零（towerSnapshot / shadowRefusal / retry / goal / thinking）三端一致', () => {
    const transitionEvents: EngineEvent[] = [
      { type: 'models.update', current: 'm1', available: ['m1', 'm2'] },
      { type: 'thinking.update', current: 'high', available: ['low', 'high'], model: 'm1' },
      { type: 'tower.update', active: true },
      {
        type: 'tower.snapshot',
        snapshot: { status: 'ok', missions: [], roster: [], reviewGate: [], inboxCount: 1, findingsCount: 0, readAt: 10 },
      },
      {
        type: 'session.shadowRefusal',
        refusal: { at: 10, dir: '/tmp/w', kind: 'dirty', code: 'x', message: 'blocked' },
      },
      { type: 'turn.retry.scheduled', retryId: 'r1', turnId: 1, attempt: 1, maxAttempts: 3, nextAt: 5000, message: 'retry' },
      { type: 'goal.update', goal: { objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 } },
      // 显式逐项清零
      { type: 'tower.update', active: false },
      { type: 'session.shadowRefusal', refusal: null },
      { type: 'turn.retry.cancelled', turnId: 1, retryId: 'r1' },
      { type: 'goal.update', goal: { objective: 'ship', status: 'complete', tokensUsed: 20, timeUsedSeconds: 9 } },
      { type: 'session.meta', patch: { antigravityAccountSlot: 'slot-2' } },
    ];

    for (const omitRuntimePatch of [false, true]) {
      const res = assertThreeEndProjectionParity('antigravity', 'clear-transitions', transitionEvents, {
        modelId: 'm1',
        omitRuntimePatch,
      });
      const sid = 'parity-antigravity-clear-transitions';
      const desktopStore = useChatStore.getState();

      expect(res.mainFoldedRuntime.towerSnapshot).toBeUndefined();
      expect(res.desktopUi?.towerSnapshot).toBeUndefined();
      expect(res.mobileRuntime?.towerSnapshot).toBeUndefined();

      expect(res.mainFoldedRuntime.shadowRefusal).toBeUndefined();
      expect(res.desktopUi?.shadowRefusal).toBeUndefined();
      expect(res.mobileRuntime?.shadowRefusal).toBeUndefined();

      expect(res.mainFoldedRuntime.retry).toBeUndefined();
      expect(desktopStore.turnRetry[sid]).toBeUndefined();
      expect(res.mobileRuntime?.retry).toBeUndefined();

      expect(res.mainFoldedRuntime.goal).toBeNull();
      expect(desktopStore.goals[sid]).toBeUndefined();
      expect(res.mobileRuntime?.goal).toBeNull();

      expect(res.mainFoldedRuntime.thinking).toBeUndefined();
      expect(res.desktopUi?.thinking).toBeUndefined();
      expect(res.mobileRuntime?.thinking).toBeUndefined();
    }
  });
});
