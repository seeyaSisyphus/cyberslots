/**
 * engine-candidate-eval 单测：只钉「装配 / 判定 / 反例」，不 spawn 真实引擎。
 *
 * 全部夹具都在 mkdtemp 内合成；不读写 `test/snapshots/**`，不启动 vitest。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  ENGINE_REPLAY_TESTS,
  acceptStructuralChanges,
  aggregateVerdict,
  evaluateCandidate,
  parseArgs,
  resolveReplayTest,
  resolveVitest,
  validateCandidateRoot,
} from './engine-candidate-eval.mjs';

const dirs: string[] = [];

function dir(): string {
  const path = mkdtempSync(join(tmpdir(), 'candidate-eval-test-'));
  dirs.push(path);
  return path;
}

function writeScenario(
  root: string,
  engine: string,
  scenario: string,
  payload: Record<string, unknown> = { type: 'demo', n: 1 },
  options: { wire?: boolean; snapshot?: boolean } = {},
): void {
  const target = join(root, engine, scenario);
  mkdirSync(target, { recursive: true });
  if (options.wire !== false) {
    writeFileSync(
      join(target, 'wire.jsonl'),
      `${JSON.stringify({ channel: 'ws', direction: 'in', payload })}\n`,
    );
  }
  if (options.snapshot !== false) {
    writeFileSync(
      join(target, 'snapshot.json'),
      `${JSON.stringify({
        description: 'candidate-eval test fixture',
        engineVersion: '9.9.9',
        engineVersionSource: 'probe',
        protocolGen: 'demo.v1',
        source: 'recorded',
        normalizer: 'demo',
        driverType: 'adapter',
      })}\n`,
    );
  }
}

afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('parseArgs', () => {
  it('解析 engine/from/out/timeout/json/dry-run', () => {
    const args = parseArgs([
      '--engine',
      'kimi',
      '--from',
      '/tmp/candidate',
      '--out',
      '/tmp/report',
      '--timeout',
      '120',
      '--json',
      '--dry-run',
    ]);
    expect(args.engine).toBe('kimi');
    expect(args.from).toBe('/tmp/candidate');
    expect(args.out).toBe('/tmp/report');
    expect(args.timeoutSec).toBe(120);
    expect(args.json).toBe(true);
    expect(args.dryRun).toBe(true);
  });

  it('拒绝未知引擎、缺少 --from、非法 timeout 与未知参数', () => {
    expect(() => parseArgs(['--engine', 'nope', '--from', '/tmp/x'])).toThrow(/--engine/);
    expect(() => parseArgs(['--engine', 'kimi'])).toThrow(/--from/);
    expect(() => parseArgs(['--engine', 'kimi', '--from', '/tmp/x', '--timeout', '0'])).toThrow(
      /--timeout/,
    );
    expect(() => parseArgs(['--engine', 'kimi', '--from', '/tmp/x', '--bogus'])).toThrow(
      /未知参数/,
    );
  });
});

describe('validateCandidateRoot', () => {
  it('缺 wire.jsonl 直接报错（不能把「没录到」当空评估）', () => {
    const root = dir();
    writeScenario(root, 'kimi', 'basic-turn', {}, { wire: false });
    expect(() => validateCandidateRoot({ from: root, engine: 'kimi' })).toThrow(/wire\.jsonl/);
  });

  it('缺 snapshot.json 直接报错', () => {
    const root = dir();
    writeScenario(root, 'kimi', 'basic-turn', {}, { snapshot: false });
    expect(() => validateCandidateRoot({ from: root, engine: 'kimi' })).toThrow(/snapshot\.json/);
  });

  it('缺少 <root>/<engine> 层时给出形状提示', () => {
    const root = dir();
    expect(() => validateCandidateRoot({ from: root, engine: 'kimi' })).toThrow(
      /<root>\/<engine>\/<scenario>/,
    );
  });

  it('返回排序后的场景列表', () => {
    const root = dir();
    writeScenario(root, 'kimi', 'edit');
    writeScenario(root, 'kimi', 'basic-turn');
    const result = validateCandidateRoot({ from: root, engine: 'kimi' });
    expect(result.scenarios).toEqual(['basic-turn', 'edit']);
  });
});

describe('replay 测试文件解析', () => {
  it('已登记引擎解析到存在的文件', () => {
    expect(resolveReplayTest('kimi')).toBe(ENGINE_REPLAY_TESTS.kimi);
    expect(resolveVitest()).toMatch(/vitest\.mjs$/);
  });

  it('不存在的测试文件必须报错而不是静默成功', () => {
    expect(() => resolveReplayTest('kimi', { kimi: '/no/such/file.test.ts' })).toThrow(
      /缺少 replay 测试文件/,
    );
    expect(() => resolveReplayTest('kimi', {})).toThrow(/没有为引擎/);
  });
});

describe('evaluateCandidate', () => {
  it('dry-run 走通装配与判定，报告写明 expected 未重算', () => {
    const candidate = dir();
    const baseline = dir();
    writeScenario(candidate, 'kimi', 'basic-turn');
    writeScenario(candidate, 'kimi', 'edit');
    writeScenario(baseline, 'kimi', 'basic-turn');
    writeScenario(baseline, 'kimi', 'edit');
    const out = join(dir(), 'report');

    const report = evaluateCandidate(
      { engine: 'kimi', from: candidate, out, dryRun: true, timeoutSec: 1 },
      { baselineRoot: baseline, log: () => {} },
    );

    expect(report.scenarios).toHaveLength(2);
    expect(report.scenarios.every((row) => row.drive === 'ok' && row.dryRun === true)).toBe(true);
    expect(report.overall.verdict).toBe('PASS');
    expect(report.verdict).toBe('PASS');
    expect(report.driveMode).toBe('eval');
    expect(report.expectedRecomputed).toBe(false);
    expect(existsSync(join(out, 'report.md'))).toBe(true);
    expect(existsSync(join(out, 'report.json'))).toBe(true);
    const markdown = readFileSync(join(out, 'report.md'), 'utf8');
    expect(markdown).toContain('expected：**未重算**');
    expect(markdown).toContain('总判定：**PASS**');
  });

  it('候选结构新增 → 结构 BLOCKING → 总判定 BLOCKED', () => {
    const candidate = dir();
    const baseline = dir();
    writeScenario(candidate, 'kimi', 'basic-turn', { type: 'demo', n: 1, extra: true });
    writeScenario(baseline, 'kimi', 'basic-turn', { type: 'demo', n: 1 });

    const report = evaluateCandidate(
      {
        engine: 'kimi',
        from: candidate,
        out: join(dir(), 'report'),
        dryRun: true,
        timeoutSec: 1,
      },
      { baselineRoot: baseline, log: () => {} },
    );
    expect(report.overall.structuralBlocking).toBe(true);
    expect(report.overall.verdict).toBe('BLOCKED');
    expect(report.scenarios[0].structural.verdict).toBe('BLOCKING');
  });

  it('带 --accept-structural-change 时结构 BLOCKING 降级为 REVIEW 并记录审阅理由（差异事实不变）', () => {
    const candidate = dir();
    const baseline = dir();
    writeScenario(candidate, 'kimi', 'basic-turn', { type: 'demo', n: 1, extra: true });
    writeScenario(baseline, 'kimi', 'basic-turn', { type: 'demo', n: 1 });
    const reason = '上游新增 extra 字段，已按 wire diff 逐条确认可接受';

    const report = evaluateCandidate(
      {
        engine: 'kimi',
        from: candidate,
        out: join(dir(), 'report'),
        dryRun: true,
        timeoutSec: 1,
        acceptStructuralChange: reason,
      },
      { baselineRoot: baseline, log: () => {} },
    );
    expect(report.overall.verdict).toBe('REVIEW');
    expect(report.overall.structuralAccepted).toBe(true);
    expect(report.acceptStructuralChange?.reason).toBe(reason);
    expect(report.acceptStructuralChange?.scenarios).toEqual(['basic-turn']);
    // 事实口径不变：结构差异计数与 BLOCKING 判定仍在，只是被显式接受。
    expect(report.scenarios[0].structural.verdict).toBe('BLOCKING');
    expect(report.scenarios[0].structural.summary.structural).toBe(1);
    expect(report.scenarios[0].structural.accepted?.reason).toBe(reason);
    expect(readFileSync(join(report.outDir, 'report.md'), 'utf8')).toContain(
      '结构变化已按人工审阅接受',
    );
  });

  it('基线缺失时证据不完整 → 总判定 BLOCKED（不能误放行 PASS）', () => {
    const candidate = dir();
    const baseline = dir();
    writeScenario(candidate, 'kimi', 'basic-turn');

    const report = evaluateCandidate(
      {
        engine: 'kimi',
        from: candidate,
        out: join(dir(), 'report'),
        dryRun: true,
        timeoutSec: 1,
      },
      { baselineRoot: baseline, log: () => {} },
    );
    expect(report.scenarios[0].structural.skipped).toBe(true);
    expect(report.overall.missingBaseline).toBe(true);
    expect(report.overall.verdict).toBe('BLOCKED');
  });

  it('不存在的 replay 测试文件在装配阶段就报错（dry-run 也不放过）', () => {
    const candidate = dir();
    writeScenario(candidate, 'kimi', 'basic-turn');
    expect(() =>
      evaluateCandidate(
        {
          engine: 'kimi',
          from: candidate,
          out: join(dir(), 'report'),
          dryRun: true,
          timeoutSec: 1,
        },
        { testFiles: { kimi: '/no/such/file.test.ts' }, log: () => {} },
      ),
    ).toThrow(/缺少 replay 测试文件/);
  });
});

describe('aggregateVerdict', () => {
  it('驱动失败优先于结构判定', () => {
    expect(
      aggregateVerdict([{ drive: 'failed', structural: { skipped: true } }]),
    ).toBe('BLOCKED');
  });

  it('仅值差异映射为 REVIEW，全 CLEAN 映射为 PASS', () => {
    expect(
      aggregateVerdict([
        { drive: 'ok', structural: { skipped: false, verdict: 'REVIEW', summary: {} } },
      ]),
    ).toBe('REVIEW');
    expect(
      aggregateVerdict([
        { drive: 'ok', structural: { skipped: false, verdict: 'CLEAN', summary: {} } },
      ]),
    ).toBe('PASS');
  });

  it('INCONCLUSIVE 与基线缺失（skipped）都不能被当成绿', () => {
    expect(
      aggregateVerdict([
        { drive: 'ok', structural: { skipped: false, verdict: 'INCONCLUSIVE', summary: {} } },
      ]),
    ).toBe('BLOCKED');
    expect(
      aggregateVerdict([
        { drive: 'ok', structural: { skipped: true, reason: 'missing baseline' } },
      ]),
    ).toBe('BLOCKED');
  });

  it('已人工审阅接受的结构 BLOCKING 降级为 REVIEW；INCONCLUSIVE 即使被接受也仍然 BLOCKED', () => {
    const accepted = { kind: 'structural-change', reason: '上游新增字段已逐条确认' };
    expect(
      aggregateVerdict([
        { drive: 'ok', structural: { skipped: false, verdict: 'BLOCKING', summary: {}, accepted } },
      ]),
    ).toBe('REVIEW');
    // 方差没有被消除 → 归因不成立，接受理由不能把它洗成绿。
    expect(
      aggregateVerdict([
        { drive: 'ok', structural: { skipped: false, verdict: 'INCONCLUSIVE', summary: {}, accepted } },
      ]),
    ).toBe('BLOCKED');
  });
});

describe('acceptStructuralChanges', () => {
  it('只接受可审阅的结构 BLOCKING，且理由必填', () => {
    const rows = [
      { scenario: 'a', drive: 'ok', structural: { skipped: false, verdict: 'BLOCKING', summary: {} } },
      { scenario: 'b', drive: 'ok', structural: { skipped: false, verdict: 'CLEAN', summary: {} } },
      { scenario: 'c', drive: 'ok', structural: { skipped: true, reason: 'missing baseline' } },
      { scenario: 'd', drive: 'ok', structural: { skipped: false, verdict: 'INCONCLUSIVE', summary: {} } },
      { scenario: 'e', drive: 'failed', structural: { skipped: false, verdict: 'BLOCKING', summary: {} } },
      { scenario: 'f', drive: 'ok', structural: { skipped: false, verdict: 'BLOCKING', error: 'parse error' } },
    ];
    expect(acceptStructuralChanges(rows, '   ')).toEqual([]);
    expect(rows.every((row) => row.structural.accepted === undefined)).toBe(true);

    expect(acceptStructuralChanges(rows, '上游新增 usage 帧，已按 diff 逐条确认')).toEqual(['a']);
    expect(rows[0].structural.accepted?.reason).toBe('上游新增 usage 帧，已按 diff 逐条确认');
    // 证据不足 / 驱动失败 / 解析失败一律不接受（不许把 fail-closed 换成 fail-open）。
    expect(rows[2].structural.accepted).toBeUndefined();
    expect(rows[3].structural.accepted).toBeUndefined();
    expect(rows[4].structural.accepted).toBeUndefined();
    expect(rows[5].structural.accepted).toBeUndefined();
  });

  it('--accept-structural-change 必须带理由（空值/下一个开关都算缺理由）', () => {
    expect(() => parseArgs(['--engine', 'kimi', '--from', '/x', '--accept-structural-change'])).toThrow(
      /缺少理由/,
    );
    expect(() =>
      parseArgs(['--engine', 'kimi', '--from', '/x', '--accept-structural-change', '--json']),
    ).toThrow(/缺少理由/);
    expect(
      parseArgs(['--engine', 'kimi', '--from', '/x', '--accept-structural-change', ' 已审阅 '])
        .acceptStructuralChange,
    ).toBe('已审阅');
  });
});
