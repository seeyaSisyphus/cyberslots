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
  diffExpectedJson,
  evaluateCandidate,
  parseArgs,
  resolveReplayTest,
  resolveVitest,
  validateAcceptReason,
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
    expect(() => acceptStructuralChanges(rows, '已核对场景 a 新增 in:ws:usage 帧与 $.params.usage')).not.toThrow();
    const rowsFresh = [
      { scenario: 'a', drive: 'ok', structural: { skipped: false, verdict: 'BLOCKING', summary: {} } },
      { scenario: 'b', drive: 'ok', structural: { skipped: false, verdict: 'CLEAN', summary: {} } },
      { scenario: 'c', drive: 'ok', structural: { skipped: true, reason: 'missing baseline' } },
      { scenario: 'd', drive: 'ok', structural: { skipped: false, verdict: 'INCONCLUSIVE', summary: {} } },
      { scenario: 'e', drive: 'failed', structural: { skipped: false, verdict: 'BLOCKING', summary: {} } },
      { scenario: 'f', drive: 'ok', structural: { skipped: false, verdict: 'BLOCKING', error: 'parse error' } },
    ];
    expect(acceptStructuralChanges(rowsFresh, '   ')).toEqual([]);
    expect(rowsFresh.every((row) => row.structural.accepted === undefined)).toBe(true);

    expect(acceptStructuralChanges(rowsFresh, '已核对场景 a 新增 in:ws:usage 帧与 wire diff')).toEqual(['a']);
    expect(rowsFresh[0].structural.accepted?.reason).toBe('已核对场景 a 新增 in:ws:usage 帧与 wire diff');
    // 证据不足 / 驱动失败 / 解析失败一律不接受（不许把 fail-closed 换成 fail-open）。
    expect(rowsFresh[2].structural.accepted).toBeUndefined();
    expect(rowsFresh[3].structural.accepted).toBeUndefined();
    expect(rowsFresh[4].structural.accepted).toBeUndefined();
    expect(rowsFresh[5].structural.accepted).toBeUndefined();
  });

  it('--accept-structural-change 必须带理由（空值/下一个开关都算缺理由）', () => {
    expect(() => parseArgs(['--engine', 'kimi', '--from', '/x', '--accept-structural-change'])).toThrow(
      /缺少理由/,
    );
    expect(() =>
      parseArgs(['--engine', 'kimi', '--from', '/x', '--accept-structural-change', '--json']),
    ).toThrow(/缺少理由/);
    expect(() =>
      parseArgs(['--engine', 'kimi', '--from', '/x', '--accept-structural-change', ' 已审阅 ']),
    ).toThrow(/过短或为空洞套话/);
    expect(() =>
      parseArgs(['--engine', 'kimi', '--from', '/x', '--accept-structural-change', 'ok']),
    ).toThrow(/过短或为空洞套话/);
    expect(() =>
      parseArgs(['--engine', 'kimi', '--from', '/x', '--accept-structural-change', '已核对全部场景确认没问题']),
    ).toThrow(/缺少具体审阅依据/);
    expect(
      parseArgs([
        '--engine',
        'kimi',
        '--from',
        '/x',
        '--accept-structural-change',
        '  basic-turn 新增 in:ws:usage 帧，属上游统计扩展  ',
      ]).acceptStructuralChange,
    ).toBe('basic-turn 新增 in:ws:usage 帧，属上游统计扩展');
  });

  it('acceptStructuralChanges 必须覆盖受影响的场景、帧或字段', () => {
    const rows = [
      {
        scenario: 'basic-turn',
        drive: 'ok',
        structural: {
          skipped: false,
          verdict: 'BLOCKING',
          summary: {},
          affectedFrames: ['in:ws:usage'],
          affectedPaths: ['$.params.usage'],
        },
      },
      { scenario: 'edit', drive: 'ok', structural: { skipped: false, verdict: 'CLEAN', summary: {} } },
      { scenario: 'shell', drive: 'ok', structural: { skipped: true, reason: 'missing baseline' } },
      { scenario: 'abort', drive: 'ok', structural: { skipped: false, verdict: 'INCONCLUSIVE', summary: {} } },
      { scenario: 'question', drive: 'failed', structural: { skipped: false, verdict: 'BLOCKING', summary: {} } },
      { scenario: 'resume', drive: 'ok', structural: { skipped: false, verdict: 'BLOCKING', error: 'parse error' } },
    ];
    expect(acceptStructuralChanges(rows, '   ')).toEqual([]);
    expect(rows.every((row) => row.structural.accepted === undefined)).toBe(true);

    expect(() => acceptStructuralChanges(rows, '已核对 edit 场景 in:ws:file.patch 变化')).toThrow(
      /未覆盖实际受影响的场景（缺失：basic-turn）/,
    );
    expect(acceptStructuralChanges(rows, '已核对 basic-turn 新增 in:ws:usage 帧与 $.params.usage')).toEqual([
      'basic-turn',
    ]);
    expect(rows[0].structural.accepted?.reason).toBe('已核对 basic-turn 新增 in:ws:usage 帧与 $.params.usage');
    // 证据不足 / 驱动失败 / 解析失败一律不接受（不许把 fail-closed 换成 fail-open）。
    expect(rows[2].structural.accepted).toBeUndefined();
    expect(rows[3].structural.accepted).toBeUndefined();
    expect(rows[4].structural.accepted).toBeUndefined();
    expect(rows[5].structural.accepted).toBeUndefined();
  });
});

describe('validateCandidateRoot 平铺布局与 diffExpectedJson / --stage-expected-diff', () => {
  it('同时兼容 <root>/<scenario> 平铺目录（如 engine-doctor 输出目录）', () => {
    const flatRoot = dir();
    writeScenario(flatRoot, '.', 'basic-turn');
    writeScenario(flatRoot, '.', 'edit');
    mkdirSync(join(flatRoot, 'repeat-1', 'basic-turn'), { recursive: true });
    const parsed = validateCandidateRoot({ from: flatRoot, engine: 'kimi' });
    expect(parsed.layout).toBe('flat');
    expect(parsed.scenarios).toEqual(['basic-turn', 'edit']);
  });

  it('validateAcceptReason 拒绝无具体锚点与错误场景的审阅说明', () => {
    expect(() => validateAcceptReason('review', 'looks good')).toThrow(/空洞套话/);
    expect(() =>
      validateAcceptReason('review', '已核对 basic-turn 的文本长度与用量变化', {
        byScenario: [{ scenario: 'edit', frames: ['in:proc:patch'], paths: ['$.patch'] }],
      }),
    ).toThrow(/edit/);
    expect(
      validateAcceptReason('review', '已核对 basic-turn 仅 <text:length> 与 usage 波动', {
        byScenario: [{ scenario: 'basic-turn' }],
      }),
    ).toContain('basic-turn');
  });

  it('diffExpectedJson 对三种 expected 形态正确区分 CLEAN / VALUE_ONLY / SEMANTIC_CHANGED / NO_BASELINE', () => {
    expect(diffExpectedJson(undefined, { events: [] }).verdict).toBe('NO_BASELINE');
    expect(diffExpectedJson([{ type: 'turn.started' }], [{ type: 'turn.started' }]).verdict).toBe('CLEAN');

    // 标准对象形态（kimi/codex/claude/dsh/antigravity）
    const stdValueOnly = diffExpectedJson(
      {
        eventTypes: ['turn.started', 'text.delta', 'commands.update', 'usage'],
        events: [
          { type: 'text.delta', turnId: 't1', delta: '<text:length=5>' },
          { type: 'commands.update', count: 14 },
          { type: 'usage', inputTokens: 100, outputTokens: 20 },
        ],
        messages: [{ kind: 'assistant', status: 'completed', text: '<text:length=5>', stopReason: 'end_turn' }],
        wire: { in_ws_delta: 4 },
      },
      {
        eventTypes: ['turn.started', 'text.delta', 'commands.update', 'usage'],
        events: [
          { type: 'text.delta', turnId: 't1', delta: '<text:length=3>' },
          { type: 'text.delta', turnId: 't1', delta: '<text:length=9>' },
          { type: 'commands.update', count: 16 },
          { type: 'usage', inputTokens: 135, outputTokens: 31 },
        ],
        messages: [{ kind: 'assistant', status: 'completed', text: '<text:length=12>', stopReason: 'end_turn' }],
        wire: { in_ws_delta: 7 },
      },
    );
    expect(stdValueOnly.verdict).toBe('VALUE_ONLY');

    // omp 对象形态：lengths/placeholders/text.delta 波动允许，residualChars 或非 delta 计数变更阻断
    const ompValueOnly = diffExpectedJson(
      {
        events: { counts: { 'turn.started': 1, 'text.delta': 8 } },
        messages: { finalizedCount: 1, items: [{ kind: 'assistant', status: 'completed', text: { lengths: [10, 5], placeholders: 2, residualChars: 0 } }] },
        remote: { eventCount: 9 },
      },
      {
        events: { counts: { 'turn.started': 1, 'text.delta': 14 } },
        messages: { finalizedCount: 1, items: [{ kind: 'assistant', status: 'completed', text: { lengths: [22], placeholders: 1, residualChars: 0 } }] },
        remote: { eventCount: 15 },
      },
    );
    expect(ompValueOnly.verdict).toBe('VALUE_ONLY');

    const ompResidualDrift = diffExpectedJson(
      { messages: { items: [{ text: { lengths: [10], placeholders: 1, residualChars: 0 } }] } },
      { messages: { items: [{ text: { lengths: [10], placeholders: 1, residualChars: 4 } }] } },
    );
    expect(ompResidualDrift.verdict).toBe('SEMANTIC_CHANGED');

    // top-level array 形态（opencode / pi）
    const piArrayValueOnly = diffExpectedJson(
      [
        { type: 'turn.started', turnId: 't1' },
        { type: 'text.delta', turnId: 't1', delta: 'hello' },
        { type: 'usage', inputTokens: 50, outputTokens: 10 },
      ],
      [
        { type: 'turn.started', turnId: 't1' },
        { type: 'text.delta', turnId: 't1', delta: 'hel' },
        { type: 'text.delta', turnId: 't1', delta: 'lo!' },
        { type: 'usage', inputTokens: 55, outputTokens: 12 },
      ],
    );
    expect(piArrayValueOnly.verdict).toBe('VALUE_ONLY');

    // models.update.available / wire 键变化 / 0->1 翻转均判为 SEMANTIC_CHANGED
    expect(
      diffExpectedJson(
        [{ type: 'models.update', available: ['m1'] }],
        [{ type: 'models.update', available: ['m1', 'm2'] }],
      ).verdict,
    ).toBe('SEMANTIC_CHANGED');
    expect(
      diffExpectedJson(
        { wire: { a: 1 } },
        { wire: { a: 1, b: 2 } },
      ).verdict,
    ).toBe('SEMANTIC_CHANGED');
    expect(
      diffExpectedJson(
        { messages: [{ kind: 'assistant', stopReason: 'end_turn' }] },
        { messages: [{ kind: 'assistant', stopReason: 'tool_use' }] },
      ).verdict,
    ).toBe('SEMANTIC_CHANGED');
  });

  it('evaluateCandidate 支持 --stage-expected-diff 与 flat 候选根且不改基线 expected.json', () => {
    const candidate = dir();
    const baseline = dir();
    writeScenario(candidate, '.', 'basic-turn');
    writeScenario(baseline, 'kimi', 'basic-turn');
    const baseExpectedPath = join(baseline, 'kimi', 'basic-turn', 'expected.json');
    const baselineBytes = `${JSON.stringify({ eventTypes: ['turn.started'], usage: { inputTokens: 10 } })}\n`;
    writeFileSync(baseExpectedPath, baselineBytes);

    const fakeTest = join(dir(), 'kimi.replay.test.ts');
    writeFileSync(fakeTest, '// fake\n');
    const fakeVitest = join(dir(), 'vitest.mjs');
    writeFileSync(fakeVitest, '// fake\n');

    const report = evaluateCandidate(
      {
        engine: 'kimi',
        from: candidate,
        out: join(dir(), 'out-stage-diff'),
        stageExpectedDiff: true,
        timeoutSec: 5,
      },
      {
        baselineRoot: baseline,
        testFiles: { kimi: fakeTest },
        vitestEntry: fakeVitest,
        spawnSync: (_cmd, argv, opts) => {
          const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
          writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
          if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
            writeFileSync(
              join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', 'basic-turn', 'expected.json'),
              `${JSON.stringify({ eventTypes: ['turn.started', 'error'], usage: { inputTokens: 10 } })}\n`,
            );
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        log: () => {},
      },
    );
    expect(report.candidateLayout).toBe('flat');
    expect(report.expectedRecomputed).toBe(false);
    expect(report.expectedDiff?.overallVerdict).toBe('SEMANTIC_CHANGED');
    expect(readFileSync(baseExpectedPath, 'utf8')).toBe(baselineBytes);
    expect(readFileSync(join(report.outDir, 'report.md'), 'utf8')).toContain('## Staging Expected Diff');
  });

  it('validateAcceptReason(capability-audit) 拒绝空洞套话、泛化点号与漏点名触发信号，点名 S1b/能力项与信号则放行', async () => {
    const { validateAcceptReason } = await import('./engine-candidate-eval.mjs');
    expect(() => validateAcceptReason('capability-audit', '')).toThrow(/缺少理由/);
    expect(() => validateAcceptReason('capability-audit', '已核对')).toThrow(/过短或为空洞套话/);
    expect(() => validateAcceptReason('capability-audit', '已仔细复查全部能力清单确认没有问题啦')).toThrow(/缺少具体审阅依据/);
    expect(() => validateAcceptReason('capability-audit', '已核查 node.js 与相关逻辑一切正常请放行')).toThrow(/缺少具体审阅依据/);
    expect(() =>
      validateAcceptReason('capability-audit', '已核对 S1b-Delta 无新能力解锁，暂不改表', {
        requiredItems: ['codex.totalDurationMs', 'codex.totalToolUseCount'],
      }),
    ).toThrow(/未点名/);
    expect(() =>
      validateAcceptReason(
        'capability-audit',
        'S1b-Delta 与 S1b-Reality 已核查：codex.totalDurationMs 暂缓接入',
        {
          requiredItems: ['codex.totalDurationMs'],
          requiredSignals: ['in:ws:new_stats_event'],
        },
      ),
    ).toThrow(/新增触发信号/);
    expect(
      validateAcceptReason(
        'capability-audit',
        'S1b-Delta 与 S1b-Reality 已核查：codex.totalDurationMs 与 totalToolUseCount 本期仍留 client-not-connected，暂缓接入',
        { requiredItems: ['codex.totalDurationMs', 'codex.totalToolUseCount'] },
      ),
    ).toContain('totalDurationMs');

    // 跨引擎借叶子名（kimi.totalDurationMs 冒充 codex.totalDurationMs / other.binding:input_tokens 冒充 antigravity）必红
    expect(() =>
      validateAcceptReason(
        'capability-audit',
        'S1b-Delta 与 S1b-Reality 已核查：kimi.totalDurationMs 保持 deferred，暂缓接入',
        { requiredItems: ['codex.totalDurationMs'] },
      ),
    ).toThrow(/未点名/);
    expect(() =>
      validateAcceptReason(
        'capability-audit',
        'S1b-Delta 与 S1b-Reality 已核查：other.binding:input_tokens 字段暂无需变动',
        { requiredItems: ['antigravity.subagent.brain:input_tokens'] },
      ),
    ).toThrow(/未点名/);

    // requiredSignals 与 requiredItems 独立分组校验：只提信号不提能力项必抛；两者都提才过
    expect(() =>
      validateAcceptReason(
        'capability-audit',
        'S1b-Delta 与 S1b-Reality 已核查：观测到 in:ws:new_stats_event 增量帧，但未改变能力状态',
        {
          requiredItems: ['codex.totalDurationMs'],
          requiredSignals: ['in:ws:new_stats_event'],
        },
      ),
    ).toThrow(/待复查的能力项/);
    expect(
      validateAcceptReason(
        'capability-audit',
        'S1b-Delta 与 S1b-Reality 已核查：已确认 in:ws:new_stats_event 新增信号，且 codex.totalDurationMs 仍保持 deferred',
        {
          requiredItems: ['codex.totalDurationMs'],
          requiredSignals: ['in:ws:new_stats_event'],
        },
      ),
    ).toContain('codex.totalDurationMs');
  });

  it('evaluateCandidate 无 expected.json 候选不误报，staging 重算后丢 stats 必报 NATIVE_MAPPING_REGRESSION', () => {
    const claudeAgentWire = [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Agent' }] } },
      { type: 'user', tool_use_result: { agentId: 'a-1', totalTokens: 100, totalDurationMs: 500, totalToolUseCount: 1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1' }] } },
    ];
    const writeClaudeSubagent = (root: string, expectedObj?: unknown) => {
      const d = join(root, 'claude', 'subagent');
      mkdirSync(d, { recursive: true });
      writeFileSync(
        join(d, 'wire.jsonl'),
        `${claudeAgentWire.map((p) => JSON.stringify({ channel: 'proc', direction: 'in', payload: p })).join('\n')}\n`,
      );
      writeFileSync(join(d, 'snapshot.json'), JSON.stringify({ engineVersion: '1.0.0', source: 'recorded' }));
      if (expectedObj !== undefined) writeFileSync(join(d, 'expected.json'), JSON.stringify(expectedObj));
    };

    const baseline = dir();
    const rawCandidate = dir();
    writeClaudeSubagent(baseline, {
      events: [{ type: 'tool.upsert', toolKind: 'task', content: { subagent: { stats: { totalTokens: 100, totalDurationMs: 500, totalToolUseCount: 1 } } } }],
    });
    // 1. 真实无 expected.json 的候选目录：不误报 NATIVE_MAPPING_REGRESSION
    writeClaudeSubagent(rawCandidate, undefined);
    const rawReport = evaluateCandidate(
      {
        engine: 'claude',
        from: rawCandidate,
        out: join(dir(), 'out-raw-no-expected'),
        dryRun: true,
        timeoutSec: 1,
      },
      { baselineRoot: baseline, log: () => {} },
    );
    expect(rawReport.capabilityEvidence?.regressions).toEqual([]);
    expect(rawReport.overall.capabilityEvidenceBlocking).toBe(false);
    expect(rawReport.overall.verdict).toBe('PASS');

    // 2. 开启 stageExpectedDiff 后，staging 重算的 expected.json 丢失 stats → 拦截 NATIVE_MAPPING_REGRESSION
    const fakeVitest = join(dir(), 'vitest.mjs');
    const fakeTest = join(dir(), 'replay.test.ts');
    writeFileSync(fakeVitest, 'export {};\n');
    writeFileSync(fakeTest, 'export {};\n');
    const stagedReport = evaluateCandidate(
      {
        engine: 'claude',
        from: rawCandidate,
        out: join(dir(), 'out-staged-regression'),
        dryRun: true,
        stageExpectedDiff: true,
        timeoutSec: 5,
      },
      {
        baselineRoot: baseline,
        vitestEntry: fakeVitest,
        testFiles: { claude: fakeTest },
        spawnSync: (_cmd, argv, opts) => {
          const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
          if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
          if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
            writeFileSync(
              join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'claude', 'subagent', 'expected.json'),
              JSON.stringify({ events: [{ type: 'tool.upsert', toolKind: 'task', content: { subagent: {} } }] }),
            );
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        log: () => {},
      },
    );
    expect(stagedReport.overall.verdict).toBe('BLOCKED');
    expect(stagedReport.overall.capabilityEvidenceBlocking).toBe(true);
    expect(stagedReport.capabilityEvidence?.evaluatedOnStagedExpected).toBe(true);
    expect(
      stagedReport.capabilityEvidence?.regressions?.some((r: { code: string }) => r.code === 'NATIVE_MAPPING_REGRESSION'),
    ).toBe(true);

    // 3. 空 baseline 目录不抛 EVIDENCE_SCHEMA: 快照目录为空，且可正常产出报告
    const emptyBaseline = dir();
    const emptyBaseReport = evaluateCandidate(
      {
        engine: 'claude',
        from: rawCandidate,
        out: join(dir(), 'out-empty-baseline'),
        dryRun: true,
        timeoutSec: 1,
      },
      { baselineRoot: emptyBaseline, log: () => {} },
    );
    expect(emptyBaseReport.overall.capabilityEvidenceBlocking).toBe(false);
    expect(emptyBaseReport.capabilityEvidence?.regressions).toEqual([]);

    // 4. candidate snapshot 带 sideChannelError 时全链路 fail-closed 硬阻断（BLOCKED）
    const corruptedCand = dir();
    writeClaudeSubagent(corruptedCand, undefined);
    writeFileSync(
      join(corruptedCand, 'claude', 'subagent', 'snapshot.json'),
      JSON.stringify({
        engineVersion: '1.0.0',
        source: 'recorded',
        sideChannelError: {
          binding: 'antigravity.subagent.brain',
          code: 'SIDE_CHANNEL_PARTIAL_CORRUPT',
          malformedLines: 1,
          readErrors: 0,
          parsedRecords: 1,
        },
      }),
    );
    const corruptedReport = evaluateCandidate(
      {
        engine: 'claude',
        from: corruptedCand,
        out: join(dir(), 'out-side-channel-error'),
        dryRun: true,
        timeoutSec: 1,
      },
      { baselineRoot: baseline, log: () => {} },
    );
    expect(corruptedReport.overall.verdict).toBe('BLOCKED');
    expect(corruptedReport.overall.capabilityEvidenceBlocking).toBe(true);
    expect(corruptedReport.capabilityEvidence?.sideChannelErrors?.length).toBeGreaterThan(0);
  });

  it('--stage-expected-diff 下 T1 常规升级（live 含 subagent+subagent-stats + 收紧基线 + cand 仅 subagent）PASS，cand 丢字段则 BLOCKED', () => {
    const kimiSubWire = [
      { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'a-sub' } },
      { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'a-sub', turn: { turn_id: 't-sub', usage: { input_other: 90, output: 10 } } } },
    ];
    const kimiStatsWire = [
      { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'a-stats' } },
      { channel: 'ws', direction: 'in', payload: { type: 'item.started', agent_id: 'a-stats', item: { type: 'tool_call', name: 'ReadFile' } } },
      { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'a-stats', turn: { turn_id: 't-stats', usage: { input_other: 80, output: 20 } } } },
    ];
    const writeKimi = (root: string, scen: string, wire: unknown[], expected?: unknown) => {
      const d = join(root, 'kimi', scen);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'wire.jsonl'), `${wire.map((p) => JSON.stringify(p)).join('\n')}\n`);
      writeFileSync(join(d, 'snapshot.json'), JSON.stringify({ engineVersion: '1.0.0', source: 'recorded' }));
      if (expected !== undefined) writeFileSync(join(d, 'expected.json'), JSON.stringify(expected));
    };

    const baseline = dir();
    writeKimi(baseline, 'subagent', kimiSubWire, { messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] });
    writeKimi(baseline, 'subagent-stats', kimiStatsWire, { messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100, totalToolUseCount: 1 } } }] });

    const tightCapBaseline = join(dir(), 'tight-cap-baseline.json');
    writeFileSync(tightCapBaseline, JSON.stringify({ version: 1, unproven: [] }));

    const fakeVitest = join(dir(), 'vitest.mjs');
    const fakeTest = join(dir(), 'kimi.replay.test.ts');
    writeFileSync(fakeVitest, 'export {};\n');
    writeFileSync(fakeTest, 'export {};\n');

    // ① cand 仅 subagent（且保持 totalTokens）→ 叠加保留 live/subagent-stats 后通过 PASS
    const candOk = dir();
    writeKimi(candOk, 'subagent', kimiSubWire);
    const passReport = evaluateCandidate(
      {
        engine: 'kimi',
        from: candOk,
        out: join(dir(), 'out-t1-pass'),
        dryRun: true,
        stageExpectedDiff: true,
        timeoutSec: 5,
      },
      {
        baselineRoot: baseline,
        capBaselinePath: tightCapBaseline,
        vitestEntry: fakeVitest,
        testFiles: { kimi: fakeTest },
        spawnSync: (_cmd, argv, opts) => {
          const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
          if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
          if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
            writeFileSync(
              join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', 'subagent', 'expected.json'),
              JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] }),
            );
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        log: () => {},
      },
    );
    expect(passReport.overall.verdict).toBe('PASS');
    expect(passReport.overall.capabilityEvidenceBlocking).toBe(false);
    expect(passReport.capabilityEvidence?.sourceDropped).toEqual([]);
    expect(passReport.capabilityEvidence?.preservedLiveScenarios).toEqual(['subagent-stats']);

    // ② cand subagent 丢掉 totalTokens（即使 live/subagent-stats 也有 totalTokens）→ 同口径 diff 仍阻断为 BLOCKED
    const candLostTok = dir();
    writeKimi(candLostTok, 'subagent', [{ channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'a-sub' } }]);
    const blockedReport = evaluateCandidate(
      {
        engine: 'kimi',
        from: candLostTok,
        out: join(dir(), 'out-t1-blocked'),
        dryRun: true,
        stageExpectedDiff: true,
        timeoutSec: 5,
      },
      {
        baselineRoot: baseline,
        capBaselinePath: tightCapBaseline,
        vitestEntry: fakeVitest,
        testFiles: { kimi: fakeTest },
        spawnSync: (_cmd, argv, opts) => {
          const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
          if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
          if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
            writeFileSync(
              join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', 'subagent', 'expected.json'),
              JSON.stringify({ messages: [{ kind: 'tool_call', subagent: {} }] }),
            );
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        log: () => {},
      },
    );
    expect(blockedReport.overall.verdict).toBe('BLOCKED');
    expect(blockedReport.overall.capabilityEvidenceBlocking).toBe(true);
    expect(
      blockedReport.capabilityEvidence?.regressions?.some(
        (r: { code: string; key: string }) => r.code === 'SOURCE_DROPPED_REGRESSION' && r.key === 'kimi.totalTokens',
      ),
    ).toBe(true);
    expect(blockedReport.capabilityEvidence?.baselineErrors).toEqual([]);
    const md = readFileSync(join(blockedReport.outDir, 'report.md'), 'utf8');
    expect(md).toContain('[HARD] SOURCE_DROPPED_REGRESSION kimi.totalTokens');

    // ③ 无 subagent-stats 留存的基线下丢 totalTokens → 同时命中 SOURCE_DROPPED_REGRESSION 与 UNPROVEN_REGRESSION
    const singleBaseline = dir();
    writeKimi(singleBaseline, 'subagent', kimiSubWire, { messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] });
    const singleBlockedReport = evaluateCandidate(
      {
        engine: 'kimi',
        from: candLostTok,
        out: join(dir(), 'out-single-base-blocked'),
        dryRun: true,
        stageExpectedDiff: true,
        timeoutSec: 5,
      },
      {
        baselineRoot: singleBaseline,
        capBaselinePath: tightCapBaseline,
        vitestEntry: fakeVitest,
        testFiles: { kimi: fakeTest },
        spawnSync: (_cmd, argv, opts) => {
          const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
          if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
          if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
            writeFileSync(
              join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', 'subagent', 'expected.json'),
              JSON.stringify({ messages: [{ kind: 'tool_call', subagent: {} }] }),
            );
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        log: () => {},
      },
    );
    expect(singleBlockedReport.overall.verdict).toBe('BLOCKED');
    const singleMd = readFileSync(join(singleBlockedReport.outDir, 'report.md'), 'utf8');
    expect(singleMd).toContain('[HARD] SOURCE_DROPPED_REGRESSION kimi.totalTokens');
    expect(singleMd).toContain('[HARD] UNPROVEN_REGRESSION kimi.totalTokens');
  });
});
