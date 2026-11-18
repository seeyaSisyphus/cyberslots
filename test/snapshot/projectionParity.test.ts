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
        expect(res.desktopRemoteCount).toBe(res.mainRemoteCount);
      });
    }
  }

  // 其余 6 家引擎（antigravity / claude / codex / dsh / kimi / omp）在各自 `.replay.test.ts` 中
  // 通过 `assertThreeEndProjectionParity` 覆盖全量夹具；此处补充 6 家标准回合与用量边界校验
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
});
