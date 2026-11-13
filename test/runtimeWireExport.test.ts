/**
 * 运行期采集 → 回放读取器的**闭环**用例（不是又一份 exporter 单测）。
 *
 * 为什么单独放在 `test/`：`src/main/engine/runtimeWire/exporter.test.ts` 属于 src 测试面，
 * 不该反向依赖 `test/snapshot/replay.ts`（测试基建）。闭环断言放在这里，
 * 两边都是测试件，依赖方向干净。
 *
 * 这条用例守住的是导出器那句承诺：「产物与脚本录制器同形，**能被回放读取器解析**」。
 * 2026-11-12 之前它是**假的** —— `readMeta()` 的来源枚举里没有 `runtime-capture`，
 * 真去读会直接抛错；单测只手工 `JSON.parse` 行，所以一直没发现。
 *
 * 同时钉死另一半：**可解析 ≠ 可认证**。现场采集永远不是认证证据
 * （`isCertifiableSource` 只认 recorded，`engine-evidence` 也只认 recorded+probe）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { RuntimeWireRecorder } from '../src/main/engine/runtimeWire/recorder';
import { writeRuntimeWireFixture } from '../src/main/engine/runtimeWire/exporter';
import { isCertifiableSource, readMeta, readWireFrames } from './snapshot/replay';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-runtime-wire-loop-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('运行期采集产物 → 回放读取器', () => {
  it('导出后能被 readWireFrames / readMeta 读取，且永不成为认证证据', () => {
    const recorder = new RuntimeWireRecorder({ engine: 'omp', maxFrames: 10, now: () => 0 });
    recorder.record('rpc', 'out', { type: 'prompt', message: 'SECRET_PROMPT' });
    recorder.record('rpc', 'in', { type: 'ready', protocolVersion: 2 });

    // 与脚本录制器同布局：<root>/<engine>/<scenario>/{wire.jsonl,snapshot.json}
    const root = tempDir();
    const ref = { engine: 'omp', scenario: 'captured-turn' };
    writeRuntimeWireFixture({
      dir: join(root, ref.engine, ref.scenario),
      recorder,
      scenario: ref.scenario,
      engineVersion: '18.18.6',
      protocolGen: 'omp.rpc.v2',
      normalizer: 'omp.rpc.frame',
    });

    const frames = readWireFrames(ref, root) as Array<{ channel?: string; direction?: string }>;
    expect(frames).toHaveLength(2);
    expect(frames.every((frame) => typeof frame.channel === 'string')).toBe(true);

    const meta = readMeta(ref, root);
    expect(meta.source).toBe('runtime-capture');
    expect(meta.normalizer).toBe('omp.rpc.frame');
    expect(meta.protocolGen).toBe('omp.rpc.v2');
    expect(meta.engineVersion).toBe('18.18.6');
    // 关键红线：可解析 ≠ 可认证（现场采集只用于排障导出，不进认证台账）。
    expect(isCertifiableSource(meta.source)).toBe(false);
  });
});
