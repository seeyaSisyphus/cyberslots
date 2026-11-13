/**
 * runtimeWire/exporter — 把运行期采集落成**候选夹具目录**（wire.jsonl + snapshot.json）。
 *
 * 与脚本录制器的产物同形，但 `source` 固定为 `runtime-capture`：
 *   · 它能被 `test/snapshot/replay.ts` 的读取器解析（帧形状一致），
 *   · 但**永远不会**被认证体系当成 `recorded` 证据（`engine-evidence` 只认 recorded + probe）。
 *
 * 原子写：先写 `.tmp-<pid>` 再 rename。写到一半崩溃不会留下半截夹具目录里的半截 JSON。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RuntimeWireRecorder } from './recorder';

export interface WriteRuntimeWireFixtureInput {
  /** 目标目录（通常 `<userData>/engine-wire/<sessionId>-<stamp>`）。 */
  dir: string;
  recorder: RuntimeWireRecorder;
  scenario: string;
  engineVersion?: string;
  protocolGen?: string;
  normalizer?: string;
  driverType?: 'adapter' | 'normalize-only' | 'production-composition';
  description?: string;
  /** 已存在时是否覆盖（默认 false：绝不静默覆盖既有夹具）。 */
  force?: boolean;
}

export interface WriteRuntimeWireFixtureResult {
  dir: string;
  wirePath: string;
  snapshotPath: string;
  frames: number;
  dropped: number;
}

function writeAtomic(target: string, content: string): void {
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理尽力而为：原错才是要抛的那个 */
    }
    throw err;
  }
}

export function writeRuntimeWireFixture(
  input: WriteRuntimeWireFixtureInput,
): WriteRuntimeWireFixtureResult {
  const wirePath = join(input.dir, 'wire.jsonl');
  const snapshotPath = join(input.dir, 'snapshot.json');
  if (!input.force && (existsSync(wirePath) || existsSync(snapshotPath))) {
    throw new Error(`运行期夹具已存在：${input.dir}（确认要覆盖请传 force）`);
  }
  const exported = input.recorder.exportFixture({
    scenario: input.scenario,
    ...(input.engineVersion === undefined ? {} : { engineVersion: input.engineVersion }),
    ...(input.protocolGen === undefined ? {} : { protocolGen: input.protocolGen }),
    ...(input.normalizer === undefined ? {} : { normalizer: input.normalizer }),
    ...(input.driverType === undefined ? {} : { driverType: input.driverType }),
    ...(input.description === undefined ? {} : { description: input.description }),
  });
  mkdirSync(input.dir, { recursive: true });
  writeAtomic(wirePath, exported.wire);
  writeAtomic(snapshotPath, `${JSON.stringify(exported.snapshot, null, 2)}\n`);
  return {
    dir: input.dir,
    wirePath,
    snapshotPath,
    frames: Number(exported.snapshot.frames ?? 0),
    dropped: Number(exported.snapshot.dropped ?? 0),
  };
}
