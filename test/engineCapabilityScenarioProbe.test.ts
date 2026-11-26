/**
 * 能力探针夹具守恒：`capability-probe` / `question-free-text` / `steer-ack` /
 * `steer-cancel` 是能力面缺口收口用的**真机录制**场景（不在 G2 基础矩阵里）。
 *
 * 这里只做「证据确实落在磁盘上」的结构断言：snapshot 必须是 recorded、
 * wire 非空、探针声明与实际能力面一致。语义正确性由 `engine-scenario-coverage`
 * 的能力面映射与录制器 `assertScenarioOutcome` 回答。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = join(process.cwd(), 'test', 'snapshots');

const EXPECTED: Record<string, string[]> = {
  'capability-probe': ['kimi', 'codex', 'omp', 'claude', 'opencode', 'pi', 'antigravity'],
  'question-free-text': ['kimi', 'codex', 'opencode', 'omp', 'claude', 'pi'],
  'question-choice-free-text': ['omp'],
  'steer-ack': ['codex', 'opencode', 'claude', 'kimi'],
  'steer-cancel': ['opencode', 'claude'],
  'skill-prompt': ['codex', 'pi'],
};

interface SnapshotMeta {
  source?: string;
  engineVersion?: string;
  capabilityProbe?: {
    goal?: boolean;
    swarm?: boolean;
    tower?: boolean;
    thinking?: boolean;
    contextWindow?: boolean;
    forked?: boolean;
    inFlightUsage?: boolean;
  };
}

function readMeta(engine: string, scenario: string): SnapshotMeta | undefined {
  const file = join(ROOT, engine, scenario, 'snapshot.json');
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as SnapshotMeta;
  } catch {
    return undefined;
  }
}

function wireSize(engine: string, scenario: string): number {
  const file = join(ROOT, engine, scenario, 'wire.jsonl');
  if (!existsSync(file)) return 0;
  return readFileSync(file, 'utf8').length;
}

describe('能力探针场景夹具', () => {
  for (const [scenario, engines] of Object.entries(EXPECTED)) {
    for (const engine of engines) {
      it(`${engine}/${scenario}：recorded 夹具与探针声明齐全`, () => {
        const meta = readMeta(engine, scenario);
        expect(meta, `${engine}/${scenario} 缺少 snapshot.json`).toBeDefined();
        expect(meta?.source).toBe('recorded');
        expect(typeof meta?.engineVersion).toBe('string');
        expect(wireSize(engine, scenario)).toBeGreaterThan(0);
        if (scenario === 'capability-probe') {
          const probe = meta?.capabilityProbe;
          expect(probe, `${engine}/capability-probe 缺少 capabilityProbe 证据块`).toBeDefined();
          const anyEvidence = Object.entries(probe ?? {}).some(
            ([key, value]) => key !== 'errors' && value === true,
          );
          expect(anyEvidence, `${engine}/capability-probe 没有任何 true 的控制面证据`).toBe(true);
        }
        if (scenario === 'question-choice-free-text' && engine === 'omp') {
          const wireRaw = readFileSync(join(ROOT, engine, scenario, 'wire.jsonl'), 'utf8');
          const frames = wireRaw
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('//'))
            .map((line) => JSON.parse(line) as { direction?: string; payload?: Record<string, unknown> });
          const formIn = frames.find(
            (f) =>
              f.direction === 'in' &&
              f.payload?.type === 'extension_ui_request' &&
              f.payload?.method === 'form' &&
              typeof f.payload?.html === 'string' &&
              f.payload.html.includes('<form>'),
          );
          const uiOut = frames.filter(
            (f) => f.direction === 'out' && f.payload?.type === 'extension_ui_response',
          );
          if (formIn) {
            expect(uiOut.length, 'omp/question-choice-free-text(form) 应包含 1 条出站 extension_ui_response').toBe(1);
            const data = uiOut[0]?.payload?.data as { choice?: unknown } | undefined;
            expect(typeof data?.choice === 'string' && data.choice.length > 0, 'omp/question-choice-free-text(form) 出站应带 choice 自由文本').toBe(true);
          } else {
            const selectIn = frames.find(
              (f) =>
                f.direction === 'in' &&
                f.payload?.type === 'extension_ui_request' &&
                f.payload?.method === 'select' &&
                Array.isArray(f.payload?.options) &&
                (f.payload?.options as unknown[]).includes('Other (type your own)'),
            );
            const followupIn = frames.find(
              (f) =>
                f.direction === 'in' &&
                f.payload?.type === 'extension_ui_request' &&
                (f.payload?.method === 'input' || f.payload?.method === 'editor'),
            );
            expect(selectIn, 'omp/question-choice-free-text 缺少含 Other (type your own) 的入站 select 帧').toBeDefined();
            expect(followupIn, 'omp/question-choice-free-text 缺少后续入站 input/editor 帧').toBeDefined();
            expect(uiOut.length, 'omp/question-choice-free-text 应包含 2 条出站 extension_ui_response').toBe(2);
            expect(uiOut[0]?.payload?.value).toBe('Other (type your own)');
          }
        }
      });
    }
  }
});
