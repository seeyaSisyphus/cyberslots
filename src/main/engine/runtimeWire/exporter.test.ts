import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { RuntimeWireRecorder } from './recorder';
import { writeRuntimeWireFixture } from './exporter';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-runtime-wire-'));
  dirs.push(dir);
  return dir;
}

function recorder(): RuntimeWireRecorder {
  const rec = new RuntimeWireRecorder({ engine: 'omp', maxFrames: 10, now: () => 0 });
  rec.record('rpc', 'out', { type: 'prompt', message: 'SECRET_PROMPT' });
  rec.record('rpc', 'in', { type: 'ready', protocolVersion: 2 });
  return rec;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('writeRuntimeWireFixture', () => {
  it('落盘 wire.jsonl + snapshot.json，帧可逐行解析且不含正文', () => {
    const dir = join(tempDir(), 'fixture');
    const result = writeRuntimeWireFixture({ dir, recorder: recorder(), scenario: 'basic-turn' });
    expect(result.frames).toBe(2);
    const wire = readFileSync(result.wirePath, 'utf8');
    expect(wire.startsWith('//')).toBe(true);
    const frames = wire
      .trimEnd()
      .split('\n')
      .slice(1)
      .map((line) => JSON.parse(line) as { channel: string; direction: string });
    expect(frames).toHaveLength(2);
    expect(frames.every((frame) => frame.channel === 'rpc')).toBe(true);
    expect(wire).not.toContain('SECRET_PROMPT');
    const snapshot = JSON.parse(readFileSync(result.snapshotPath, 'utf8')) as Record<string, unknown>;
    expect(snapshot.source).toBe('runtime-capture');
    expect(snapshot.engineVersion).toBe('unknown');
  });

  it('默认不覆盖既有夹具（候选证据不许被静默重写）', () => {
    const dir = join(tempDir(), 'fixture');
    writeRuntimeWireFixture({ dir, recorder: recorder(), scenario: 'basic-turn' });
    expect(() => writeRuntimeWireFixture({ dir, recorder: recorder(), scenario: 'basic-turn' })).toThrow(
      /已存在/,
    );
    // 显式 force 才覆盖
    expect(() =>
      writeRuntimeWireFixture({ dir, recorder: recorder(), scenario: 'basic-turn', force: true }),
    ).not.toThrow();
  });

  it('没有帧时不落盘（不产出空夹具）', () => {
    const dir = join(tempDir(), 'empty');
    const empty = new RuntimeWireRecorder({ engine: 'omp' });
    expect(() => writeRuntimeWireFixture({ dir, recorder: empty, scenario: 'x' })).toThrow(
      /没有可导出的帧/,
    );
  });
});
