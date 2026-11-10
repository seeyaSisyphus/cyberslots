import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildReport,
  buildStructure,
  parseArgs,
  readWireFrames,
  summarize,
} from './engine-wire-diff.mjs';

const dirs: string[] = [];

function dir(): string {
  const path = mkdtempSync(join(tmpdir(), 'wire-diff-'));
  dirs.push(path);
  return path;
}

function wire(path: string, records: unknown[]): string {
  const file = join(path, 'wire.jsonl');
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return file;
}

function frame(payload: unknown, direction = 'in', channel = 'ws') {
  return { direction, channel, payload };
}

afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('engine-wire-diff 结构差异', () => {
  it('相同结构零差异；新增/删除/类型变化都逐路径列出', () => {
    const base = frame({ type: 'turn.started', turnId: 1, text: 'A' });
    const changed = frame({ type: 'turn.started', turnId: '1', extra: true });
    const report = buildReport(wire(dir(), [base]), wire(dir(), [changed]));

    expect(report.summary).toMatchObject({ added: 1, removed: 1, 'type-changed': 1 });
    const paths = report.frames[0]!.changes.map((change) => [change.change, change.path]);
    expect(paths).toEqual(
      expect.arrayContaining([
        ['removed', '$.text'],
        ['added', '$.extra'],
        ['type-changed', '$.turnId'],
      ]),
    );
  });

  it('字段搬家：一侧删除、另一侧新增同叶子名时标注 movedFrom', () => {
    const before = frame({ type: 'subagent.spawned', model: 'k3' });
    const after = frame({ type: 'subagent.spawned', agent: { model: 'k3' } });
    const report = buildReport(wire(dir(), [before]), wire(dir(), [after]));

    const added = report.frames[0]!.changes.find(
      (change) => change.change === 'added' && change.path === '$.agent.model',
    );
    expect(added).toMatchObject({ path: '$.agent.model', movedFrom: '$.model' });
    expect(report.summary.moved).toBe(1);
  });

  it('数组元素形状合并：同 label 多帧取并集，新增元素字段只报一次', () => {
    const records = [
      frame({ type: 'transcript.ops', payload: { ops: [{ op: 'a' }, { op: 'b', toolCallId: 't1' }] } }),
    ];
    const wireFile = wire(dir(), records);
    const { frames, skipped } = readWireFrames(wireFile);
    expect(skipped).toBe(0);
    const structure = buildStructure(frames);
    const paths = [...structure.get('in:ws:transcript.ops')!.keys()];
    expect(paths).toContain('$.payload.ops[]');
    expect(paths.some((path) => path.endsWith('op'))).toBe(true);
    expect(paths.some((path) => path.endsWith('toolCallId'))).toBe(true);
  });

  it('坏行/注释被跳过且计数，不阻断报告', () => {
    const path = dir();
    const file = join(path, 'wire.jsonl');
    writeFileSync(
      file,
      `// header\n${JSON.stringify(frame({ type: 'a' }))}\nnot-json\n\n${JSON.stringify(frame({ type: 'b' }))}\n`,
    );
    const parsed = readWireFrames(file);
    expect(parsed.frames).toHaveLength(2);
    expect(parsed.skipped).toBe(1);
  });

  it('CLI：无差异退出 0，有差异 --fail-on-change 退出 1', () => {
    const oldDir = dir();
    const newDir = dir();
    const oldFile = wire(oldDir, [frame({ type: 'a', value: 1 })]);
    const sameFile = wire(newDir, [frame({ type: 'a', value: 2 })]);
    const changedFile = wire(dir(), [frame({ type: 'a', value: 1, extra: true })]);
    const script = join(process.cwd(), 'scripts', 'engine-wire-diff.mjs');

    const same = execFileSync(process.execPath, [script, '--old', oldFile, '--new', sameFile, '--json'], {
      encoding: 'utf8',
    });
    expect(JSON.parse(same).frames).toEqual([]);

    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [script, '--old', oldFile, '--new', changedFile, '--fail-on-change', '--json'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      exitCode = (err as { status?: number }).status ?? 0;
    }
    expect(exitCode).toBe(1);
  });

  it('参数解析：--old/--new/--json/--fail-on-change，缺值与未知参数报错', () => {
    expect(parseArgs(['--old', 'a', '--new', 'b', '--json', '--fail-on-change'])).toMatchObject({
      old: 'a',
      new: 'b',
      json: true,
      failOnChange: true,
    });
    expect(() => parseArgs(['--old'])).toThrow(/缺少路径/);
    expect(() => parseArgs(['--wat'])).toThrow(/未知参数/);
  });

  it('summarize 统计各变化类型', () => {
    const summary = summarize([
      {
        label: 'x',
        changes: [
          { change: 'added', path: '$.a', before: '', after: 'string' },
          { change: 'removed', path: '$.b', before: 'number', after: '' },
          { change: 'type-changed', path: '$.c', before: 'string', after: 'number' },
        ],
      },
    ]);
    expect(summary).toMatchObject({ added: 1, removed: 1, 'type-changed': 1, frames: 1 });
  });
});
