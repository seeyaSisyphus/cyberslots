import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildClassification,
  buildReport,
  buildStructure,
  buildWireCensusDiff,
  census,
  classify,
  diffCensus,
  parseArgs,
  readWireFrames,
  runSelftest,
  summarize,
} from './engine-wire-diff.mjs';
import { diffOptionsFor } from './engine-candidate-eval.mjs';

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

  it('动态位归一：本地端口 / 会话 id / UUID 不计入结构差异', () => {
    const base = frame(
      { method: 'GET', url: 'http://127.0.0.1:46665/api/session/ses_AAAABBBB/model' },
      'out',
      'http',
    );
    const changed = frame(
      { method: 'GET', url: 'http://127.0.0.1:52183/api/session/ses_CCCCDDDD/model' },
      'out',
      'http',
    );
    const sameStructure = buildReport(wire(dir(), [base]), wire(dir(), [changed]));
    expect(sameStructure.summary.structural).toBe(0);

    // 归一化后**真的变了**的路径仍要报出来（别把归一化写成「一律相等」）。
    const realChange = frame(
      { method: 'GET', url: 'http://127.0.0.1:52183/api/models' },
      'out',
      'http',
    );
    const realReport = buildReport(wire(dir(), [base]), wire(dir(), [realChange]));
    expect(realReport.summary.structural).toBeGreaterThan(0);
  });

  it('ignoreChannels：忽略传输层（http）后只比协议帧', () => {
    const http = frame({ method: 'GET', url: 'http://127.0.0.1:1/api/models' }, 'out', 'http');
    const wsA = frame({ type: 'turn.started', turnId: 1 });
    const wsB = frame({ type: 'turn.started', turnId: 1 });
    const report = buildReport(wire(dir(), [http, wsA]), wire(dir(), [wsB]), {
      ignoreChannels: ['http'],
    });
    expect(report.summary.structural).toBe(0);
    expect(report.oldFrames).toBe(1);
    expect(report.newFrames).toBe(1);
  });

  it('noiseLabels：模型行为可选帧（推理/改名）不计入结构差异', () => {
    const base = wire(dir(), [
      frame({ type: 'session.reasoning.delta', delta: 'x' }),
      frame({ type: 'turn.started', turnId: 1 }),
    ]);
    const changed = wire(dir(), [frame({ type: 'turn.started', turnId: 1 })]);
    const noisy = buildReport(base, changed, { noiseLabels: [/^in:ws:session\.reasoning\./] });
    expect(noisy.summary.structural).toBe(0);
    // 不配噪声表时必须报出来（否则「事件消失」这条真信号被吞掉）。
    const strict = buildReport(base, changed);
    expect(strict.summary.structural).toBeGreaterThan(0);
  });

  it('kimi 模型可选 description：存在性翻转不计入结构，类型退化照常阻断', () => {
    const withDescription = frame({
      type: 'item.ended',
      item: {
        type: 'tool_call',
        input: { command: 'ls /nope', description: 'list missing dir' },
        display: { kind: 'command', description: 'list missing dir' },
      },
    });
    const withoutDescription = frame({
      type: 'item.ended',
      item: {
        type: 'tool_call',
        input: { command: 'ls /nope' },
        display: { kind: 'command' },
      },
    });
    const options = diffOptionsFor('kimi');
    // 同一版本连录两遍，模型是否写 description 会翻转：配了 kimi 豁免后不算结构差异。
    expect(
      buildReport(wire(dir(), [withDescription]), wire(dir(), [withoutDescription]), options).summary
        .structural,
    ).toBe(0);
    // 不配豁免时必须报出来（否则「字段消失」这条真信号被吞掉）。
    expect(
      buildReport(wire(dir(), [withDescription]), wire(dir(), [withoutDescription])).summary
        .structural,
    ).toBeGreaterThan(0);
    // 存在性豁免不能让类型退化一起过关：string → object 仍计入结构。
    const degraded = frame({
      type: 'item.ended',
      item: {
        type: 'tool_call',
        input: { command: 'ls /nope', description: { text: 'list missing dir' } },
        display: { kind: 'command', description: 'list missing dir' },
      },
    });
    expect(
      buildReport(wire(dir(), [withDescription]), wire(dir(), [degraded]), options).summary.structural,
    ).toBeGreaterThan(0);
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

  it('CLI：一致退出 0；BLOCKING/INCONCLUSIVE 在 --fail-on-verdict 下退出 1；REVIEW 退出 0', () => {
    const oldFile = wire(dir(), [frame({ type: 'a', value: 1, text: 'x' })]);
    const sameFile = wire(dir(), [frame({ type: 'a', value: 1, text: 'x' })]);
    const reviewFile = wire(dir(), [frame({ type: 'a', value: 2, text: 'y' })]);
    const blockingFile = wire(dir(), [frame({ type: 'a', value: 1, text: 'x', extra: true })]);
    const badFile = join(dir(), 'wire.jsonl');
    writeFileSync(badFile, `${JSON.stringify(frame({ type: 'a' }))}\nnot-json\n`);
    const script = join(process.cwd(), 'scripts', 'engine-wire-diff.mjs');

    const run = (args: string[]) => {
      try {
        execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' });
        return 0;
      } catch (err) {
        return (err as { status?: number }).status ?? 0;
      }
    };

    expect(run(['--old', oldFile, '--new', sameFile, '--fail-on-verdict', '--json'])).toBe(0);
    expect(run(['--old', oldFile, '--new', reviewFile, '--fail-on-verdict', '--json'])).toBe(0);
    expect(run(['--old', oldFile, '--new', blockingFile, '--fail-on-verdict', '--json'])).toBe(1);
    expect(run(['--old', oldFile, '--new', badFile, '--fail-on-verdict', '--json'])).toBe(1);
    // 旧粗粒度开关已删除：未知参数必须显式失败，而不是继续被当别名接受。
    expect(run(['--old', oldFile, '--new', blockingFile, '--fail-on-diff'])).toBe(2);
  });

  it('CLI：--classify 不需要 --json 也能输出（分栏报告没有 summary，不能走 markdown 格式）', () => {
    const oldFile = wire(dir(), [frame({ type: 'a', value: 1, text: 'x' })]);
    const blockingFile = wire(dir(), [frame({ type: 'a', value: 1, text: 'x', extra: true })]);
    const script = join(process.cwd(), 'scripts', 'engine-wire-diff.mjs');
    const run = (args: string[]) => {
      try {
        return {
          status: 0,
          stdout: execFileSync(process.execPath, [script, ...args], {
            encoding: 'utf8',
            stdio: 'pipe',
          }),
        };
      } catch (err) {
        const spawnErr = err as { status?: number; stdout?: string };
        return { status: spawnErr.status ?? 0, stdout: spawnErr.stdout ?? '' };
      }
    };

    // 无 --json 时也必须输出分栏 JSON（否则 formatMarkdown 读 report.summary 直接崩）。
    const plain = run(['--old', oldFile, '--new', blockingFile, '--classify']);
    expect(plain.status).toBe(0);
    expect(plain.stdout).toContain('"global"');
    // 分栏报告同样带 verdict，--fail-on-verdict 必须对 BLOCKING 退出 1。
    expect(run(['--old', oldFile, '--new', blockingFile, '--classify', '--fail-on-verdict']).status).toBe(1);
  });

  it('参数解析：--old/--new/--json/--classify/--selftest/--fail-on-verdict', () => {
    expect(
      parseArgs(['--old', 'a', '--new', 'b', '--json', '--classify', '--selftest', '--fail-on-verdict']),
    ).toMatchObject({
      old: 'a',
      new: 'b',
      json: true,
      classify: true,
      selftest: true,
      failOnVerdict: true,
    });
    expect(() => parseArgs(['--old'])).toThrow(/缺少路径/);
    expect(() => parseArgs(['--wat'])).toThrow(/未知参数/);
  });

  it('--selftest 通过（反例会红，不是恒真）', () => {
    expect(runSelftest()).toBe(true);
    const script = join(process.cwd(), 'scripts', 'engine-wire-diff.mjs');
    expect(
      execFileSync(process.execPath, [script, '--selftest'], { encoding: 'utf8', stdio: 'pipe' }),
    ).toContain('selftest 通过');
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

describe('engine-wire-diff 判定层负例（spec S2）', () => {
  const selectFrame = (options: string[], method = 'select') =>
    frame({ type: 'extension_ui_request', method, title: 'pick', options });

  it('ask→select 恰 1 条 label 差；method 不进 label 时这条差会消失', () => {
    const report = buildReport(
      wire(dir(), [selectFrame(['A'], 'ask')]),
      wire(dir(), [selectFrame(['A'], 'select')]),
    );
    expect(report.summary['label-changed']).toBe(1);
    expect(report.frames).toHaveLength(1);
    expect(report.frames[0]!.label).toBe('in:ws:extension_ui_request#select');
    expect(report.frames[0]!.labelFrom).toBe('in:ws:extension_ui_request#ask');
    expect(report.summary.structural).toBe(1);
    expect(report.verdict).toBe('BLOCKING');
  });

  it('只改文本/usage 数字 → structural=0，verdict 不是 BLOCKING', () => {
    const report = buildReport(
      wire(dir(), [frame({ type: 'usage', text: 'a', total: 10 })]),
      wire(dir(), [frame({ type: 'usage', text: 'b', total: 11 })]),
    );
    expect(report.summary.structural).toBe(0);
    expect(report.summary['value-only']).toBeGreaterThanOrEqual(2);
    expect(report.verdict).toBe('REVIEW');
  });

  it('数组顺序/重复/删除都计入仅值（Set 比较会漏）', () => {
    const cases: Array<[string[], string[]]> = [
      [['A', 'B'], ['B', 'A']],
      [['A', 'B'], ['A', 'A', 'B']],
      [['A', 'B'], ['A']],
    ];
    for (const [before, after] of cases) {
      const report = buildReport(wire(dir(), [selectFrame(before)]), wire(dir(), [selectFrame(after)]));
      expect(report.summary['value-only'], `${before} → ${after}`).toBeGreaterThan(0);
      expect(report.summary.structural, `${before} → ${after}`).toBe(0);
      expect(report.verdict).not.toBe('CLEAN');
    }
  });

  it('疑似搬家不得抵扣真实结构删除（payload.id 删除 + meta.id 新增）', () => {
    const report = buildReport(
      wire(dir(), [frame({ type: 'x', payload: { id: 'a', keep: 1 } })]),
      wire(dir(), [frame({ type: 'x', payload: { keep: 1 }, meta: { id: 'b' } })]),
    );
    expect(report.summary.moved).toBeGreaterThan(0);
    expect(report.summary.structural).toBeGreaterThan(0);
    expect(report.verdict).toBe('BLOCKING');
  });

  it('同一叶子搬到多个位置：未抵扣分支仍计入结构（多对一抵扣会假绿）', () => {
    const report = buildReport(
      wire(dir(), [frame({ type: 't', x: { model: 'k3' } })]),
      wire(dir(), [frame({ type: 't', a: { model: 'k3' }, b: { model: 'k3' } })]),
    );
    expect(report.summary.structural).toBeGreaterThan(0);
    expect(report.verdict).toBe('BLOCKING');
  });

  it('CLEAN 只允许逐字节一致；解析后值相同但字节不同仍 REVIEW', () => {
    const canonical = wire(dir(), [selectFrame(['A'])]);
    const same = wire(dir(), [selectFrame(['A'])]);
    expect(buildReport(canonical, same).verdict).toBe('CLEAN');

    const path = dir();
    const reordered = join(path, 'wire.jsonl');
    // 同一行内只换键顺序：解析后值完全相同，但字节不同 → 不得判 CLEAN。
    writeFileSync(
      reordered,
      `${JSON.stringify({
        channel: 'ws',
        direction: 'in',
        payload: { options: ['A'], title: 'pick', method: 'select', type: 'extension_ui_request' },
      })}\n`,
    );
    expect(buildReport(canonical, reordered).verdict).toBe('REVIEW');
  });

  it('坏行 → classify INCONCLUSIVE（不是 CLEAN/REVIEW）', () => {
    const before = wire(dir(), [selectFrame(['A'])]);
    const after = join(dir(), 'wire.jsonl');
    writeFileSync(after, `${JSON.stringify(selectFrame(['A']))}\nnot-json\n`);
    expect(buildReport(before, after).verdict).toBe('INCONCLUSIVE');
    expect(classify({ skipped: 1, oldFrames: 1, newFrames: 1, summary: {} })).toBe('INCONCLUSIVE');
  });

  it('census/diffCensus：同工具的 dumpTools 变化只计 1 次（全局面去重）', () => {
    const tool = (paramKeys: string[]) => ({
      type: 'dumpTools',
      dumpTools: [
        {
          name: 'write',
          description: 'blah',
          parameters: {
            type: 'object',
            properties: Object.fromEntries(paramKeys.map((key) => [key, { type: 'string' }])),
          },
        },
      ],
    });
    const before = census(readWireFrames(wire(dir(), [tool(['path', 'content']), tool(['path', 'content'])])).frames);
    const after = census(readWireFrames(wire(dir(), [tool(['path']), tool(['path'])])).frames);
    expect(before.tools.write.paramKeys).toEqual(['content', 'path']);
    const diff = diffCensus(before, after);
    expect(diff.tools.changed).toHaveLength(1);
    expect(diff.tools.changed[0]).toMatchObject({ name: 'write' });
    expect(diff.changed).toBe(true);
  });

  it('--classify 分栏：global/scenario/bySource/censusDiff/variance 齐全', () => {
    const before = wire(dir(), [selectFrame(['A'])]);
    const after = wire(dir(), [selectFrame(['B'])]);
    const classified = buildClassification(before, after);
    expect(Object.keys(classified).sort()).toEqual(
      ['bySource', 'censusDiff', 'global', 'scenario', 'variance', 'verdict'].sort(),
    );
    expect(classified.global['value-only']).toBeGreaterThan(0);
    expect(classified.censusDiff.framesTotalChanged).toBe(false);
    expect(classified.variance.note).toContain('单次录制');
  });

  it('census 丢内容值：文本长度变化不改变 census', () => {
    const framesOf = (text: string) =>
      readWireFrames(wire(dir(), [frame({ type: 'usage', text, total: 1 })])).frames;
    expect(census(framesOf('short'))).toEqual(census(framesOf('a much longer text')));
  });

  it('census 有界深层递归检出 params.turn.durationMs / DSH HTTP projections 与 WS projections.values 并跳过超大字典', () => {
    const bigDict = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, i]));
    const codexDiff = buildWireCensusDiff({
      engine: 'codex',
      baselineFrames: [
        { direction: 'in', channel: 'proc', value: { method: 'turn/completed', params: { turn: { status: 'completed' } } } },
      ],
      candidateFrames: [
        { direction: 'in', channel: 'proc', value: { method: 'turn/completed', params: { turn: { status: 'completed', durationMs: 2500 } } } },
      ],
      knownTypes: { handled: new Set(['turn/completed']), ignored: new Set(), all: new Set(['turn/completed']) },
    });
    const codexFieldDiffs = codexDiff.fieldDiffs as Record<
      string,
      { addedFields?: string[]; removedFields?: string[] }
    >;
    expect(codexFieldDiffs['turn/completed']?.addedFields).toContain('params.turn.durationMs');

    const dshHttpDiff = buildWireCensusDiff({
      engine: 'dsh',
      baselineFrames: [
        {
          direction: 'in',
          channel: 'http',
          value: {
            status: 200,
            url: 'http://127.0.0.1:9/api/session/projections',
            body: { type: 'server-response', result: { ok: true, value: { values: { sessionStats: { turns: 1 }, usage: { ...bigDict } } } } },
          },
        },
      ],
      candidateFrames: [
        {
          direction: 'in',
          channel: 'http',
          value: {
            status: 200,
            url: 'http://127.0.0.1:9/api/session/projections',
            body: {
              type: 'server-response',
              result: { ok: true, value: { values: { sessionStats: { turns: 1, toolCalls: 3 }, usage: { ...bigDict, extraKey: 1 } } } },
            },
          },
        },
      ],
    });
    const dshHttpFieldDiffs = dshHttpDiff.fieldDiffs as Record<
      string,
      { addedFields?: string[]; removedFields?: string[] }
    >;
    expect(dshHttpFieldDiffs['http:session/projections']?.addedFields).toContain('body.result.value.values.sessionStats.toolCalls');
    expect(dshHttpFieldDiffs['http:session/projections']?.addedFields?.some((f) => f.includes('extraKey'))).toBe(false);
    expect(dshHttpDiff.unclassifiedFrames).toEqual([]);

    const dshWsDiff = buildWireCensusDiff({
      engine: 'dsh',
      baselineFrames: [
        {
          direction: 'in',
          channel: 'ws',
          value: {
            type: 'item',
            streamId: 'follow:p1',
            value: { type: 'snapshot', projections: { asOfSeq: 1, values: { sessionStats: { turns: 1 } } } },
          },
        },
      ],
      candidateFrames: [
        {
          direction: 'in',
          channel: 'ws',
          value: {
            type: 'item',
            streamId: 'follow:p1',
            value: { type: 'snapshot', projections: { asOfSeq: 2, values: { sessionStats: { turns: 1, toolCalls: 5 } } } },
          },
        },
      ],
    });
    const dshWsFieldDiffs = dshWsDiff.fieldDiffs as Record<
      string,
      { addedFields?: string[]; removedFields?: string[] }
    >;
    expect(dshWsFieldDiffs['snapshot']?.addedFields).toContain('value.projections.values.sessionStats.toolCalls');
    expect(dshWsDiff.unclassifiedFrames).toEqual([]);
  });
});
