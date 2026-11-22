import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  appendLedger,
  computeCodeRevision,
  effectiveWireCompatible,
  evidenceSha256,
  generateLedgerFromFixtures,
  graduateProbation,
  listArchivedEvidence,
  listEvidenceScenarios,
  promote,
  readLedger,
  runSelftest,
  verifyArchiveRollbackCompatibility,
  writeLedger,
} from './engine-evidence.mjs';
import { candidateInputSha256 } from './engine-candidate-eval.mjs';

let temp: string;

function fixture(
  root: string,
  engine: string,
  scenario: string,
  options: {
    version?: string;
    provenance?: string;
    source?: string;
    expected?: string;
    wire?: string;
    recordedAt?: string | null;
    modelId?: string;
    configProfile?: string;
  } = {},
): string {
  const dir = join(root, engine, scenario);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'wire.jsonl'), options.wire ?? `{"frame":"${scenario}"}\n`);
  writeFileSync(join(dir, 'expected.json'), options.expected ?? '{"ok":true}\n');
  const recordedAt = options.recordedAt === undefined ? '2026-11-12T00:00:00.000Z' : options.recordedAt;
  writeFileSync(
    join(dir, 'snapshot.json'),
    `${JSON.stringify(
      {
        description: 'evidence test fixture',
        engineVersion: options.version ?? '1.0.0',
        ...(options.provenance === undefined ? {} : { engineVersionSource: options.provenance }),
        protocolGen: 'demo.v1',
        source: options.source ?? 'recorded',
        normalizer: 'demo',
        ...(recordedAt === null ? {} : { recordedAt }),
        ...(options.modelId === undefined ? {} : { modelId: options.modelId }),
        ...(options.configProfile === undefined ? {} : { configProfile: options.configProfile }),
      },
      null,
      2,
    )}\n`,
  );
  return dir;
}

function makePassEvaluation(root: string, engine: string, scenarios: string[], verdict: 'PASS' | 'REVIEW' = 'PASS') {
  const metas = scenarios.map((s) => JSON.parse(readFileSync(join(root, engine, s, 'snapshot.json'), 'utf8')) as {
    engineVersion?: string;
    engineVersionSource?: string;
    modelId?: string;
    configProfile?: string;
  });
  const sorted = [...scenarios].sort();
  return {
    verdict,
    candidateMeta: {
      engineVersions: [...new Set(metas.map((m) => m.engineVersion).filter(Boolean))].sort(),
      engineVersionSources: [...new Set(metas.map((m) => m.engineVersionSource).filter(Boolean))].sort(),
      modelIds: [...new Set(metas.map((m) => m.modelId).filter(Boolean))].sort(),
      configProfiles: [...new Set(metas.map((m) => (typeof m.configProfile === 'string' ? m.configProfile : '')))].sort(),
      scenarios: sorted,
      wireSha256: candidateInputSha256(engine, sorted, root),
    },
    scenarios: sorted.map((s) => ({
      scenario: s,
      drive: 'ok',
      structural: { skipped: false, verdict: verdict === 'REVIEW' ? 'REVIEW' : 'CLEAN' },
    })),
  };
}

function stageStub(expected = '{"ok":true}\n') {
  return ({ engine, scenarios, stagedRoot }: { engine: string; scenarios: string[]; stagedRoot: string }) => {
    for (const s of scenarios) {
      writeFileSync(join(stagedRoot, engine, s, 'expected.json'), expected);
    }
    return { stagedRoot, scenarios: scenarios.map((s) => ({ scenario: s, passed: 1 })) };
  };
}

function ledgerFile(): string {
  const path = join(temp, 'ledger.json');
  writeLedger({ version: 1, entries: [] }, path);
  return path;
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'engine-evidence-test-'));
});

afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

describe('evidenceSha256 三件套身份', () => {
  it('覆盖 wire / expected / snapshot：改任一字节都变', () => {
    const root = join(temp, 'root');
    fixture(root, 'demo', 'turn');
    const base = evidenceSha256('demo', ['turn'], root);

    writeFileSync(join(root, 'demo', 'turn', 'wire.jsonl'), '{"frame":"changed"}\n');
    expect(evidenceSha256('demo', ['turn'], root)).not.toBe(base);

    fixture(root, 'demo', 'turn', { expected: '{"ok":false}\n' });
    const afterExpected = evidenceSha256('demo', ['turn'], root);
    expect(afterExpected).not.toBe(base);

    fixture(root, 'demo', 'turn', { expected: '{"ok":false}\n' });
    const metaPath = join(root, 'demo', 'turn', 'snapshot.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    writeFileSync(metaPath, `${JSON.stringify({ ...meta, description: 'tampered' }, null, 2)}\n`);
    expect(evidenceSha256('demo', ['turn'], root)).not.toBe(afterExpected);
  });

  it('场景名升序：顺序不同但集合相同 → sha 相同（与场景枚举顺序解耦）', () => {
    const root = join(temp, 'root');
    fixture(root, 'demo', 'a');
    fixture(root, 'demo', 'b');
    expect(evidenceSha256('demo', ['b', 'a'], root)).toBe(evidenceSha256('demo', ['a', 'b'], root));
  });
});

describe('promote 唯一合法路径', () => {
  it('校验 evaluation/sha/probe/staging 重算 → 归档旧 live → 写新 live → 台账 live 条目', () => {
    const candidateRoot = join(temp, 'candidate');
    const liveRoot = join(temp, 'live');
    const archiveRoot = join(temp, 'archive');
    const ledgerPath = ledgerFile();
    fixture(liveRoot, 'demo', 'turn', { version: '1.0.0', provenance: 'probe' });
    fixture(candidateRoot, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      expected: '{"stale":true}\n',
      recordedAt: '2026-11-12T05:00:00.000Z',
    });

    const result = promote({
      candidateRoot,
      liveRoot,
      archiveRoot,
      engine: 'demo',
      verdict: {
        blocking: [],
        anomalies: [],
        evaluation: makePassEvaluation(candidateRoot, 'demo', ['turn']),
      },
      stageExpected: stageStub('{"staged":true}\n'),
      ledgerPath,
    });
    expect(result.archived).toEqual([
      expect.objectContaining({ scenario: 'turn', version: '1.0.0' }),
    ]);
    expect(readFileSync(join(liveRoot, 'demo', 'turn', 'wire.jsonl'), 'utf8')).toContain('turn');
    expect(readFileSync(join(liveRoot, 'demo', 'turn', 'expected.json'), 'utf8')).toBe('{"staged":true}\n');
    expect(readLedger(ledgerPath).entries).toHaveLength(1);
    expect(readLedger(ledgerPath).entries[0]).toMatchObject({
      engine: 'demo',
      version: '2.0.0',
      evidenceSha256: evidenceSha256('demo', ['turn'], liveRoot),
      recordedAt: '2026-11-12T05:00:00.000Z',
      engineVersionSource: 'probe',
      evidenceStatus: 'live',
    });
    expect(result.manifestLine).toContain("demo: ['2.0.0']");

    // 归档层级独立：live 场景枚举看不到归档（归档不在 <engine>/ 下）。
    expect(listEvidenceScenarios(liveRoot, 'demo')).toEqual(['turn']);
    const archived = listArchivedEvidence(archiveRoot);
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({ engine: 'demo', version: '1.0.0', scenario: 'turn' });
  });

  it('跨版本晋级：已归档的旧 live 台账自动转 superseded，REVIEW 须带审阅理由写入 anomalies', () => {
    const candidateRoot = join(temp, 'candidate');
    const liveRoot = join(temp, 'live');
    const archiveRoot = join(temp, 'archive');
    const ledgerPath = ledgerFile();
    fixture(liveRoot, 'demo', 'turn', { version: '1.0.0', provenance: 'probe' });
    fixture(candidateRoot, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      modelId: 'model-a',
      configProfile: 'probe-default',
    });
    appendLedger({
      engine: 'demo',
      version: '1.0.0',
      scenarios: ['turn'],
      evidenceSha256: evidenceSha256('demo', ['turn'], liveRoot),
      engineVersionSource: 'probe',
    }, ledgerPath);

    const result = promote({
      candidateRoot,
      liveRoot,
      archiveRoot,
      engine: 'demo',
      verdict: {
        blocking: [],
        reviewReason: '已逐条核对时间字段抖动，语义输出无退化',
        evaluation: makePassEvaluation(candidateRoot, 'demo', ['turn'], 'REVIEW'),
      },
      stageExpected: stageStub(),
      ledgerPath,
    });
    const entries = readLedger(ledgerPath).entries;
    expect(entries).toHaveLength(2);
    expect(entries.find((item: { version: string }) => item.version === '1.0.0')).toMatchObject({ evidenceStatus: 'superseded' });
    const v2 = entries.find((item: { version: string }) => item.version === '2.0.0');
    expect(v2).toMatchObject({ evidenceStatus: 'live' });
    expect((v2 as { anomalies?: string[] }).anomalies).toContain('accepted-review: 已逐条核对时间字段抖动，语义输出无退化');
    expect(result.ledger.entries).toEqual(entries);
  });

  it('probation 晋级：superseded 旧版本必须从 certified 清单移除；转正后只保留新版本', () => {
    const candidateRoot = join(temp, 'candidate');
    const liveRoot = join(temp, 'live');
    const archiveRoot = join(temp, 'archive');
    const ledgerPath = ledgerFile();
    const certPath = join(temp, 'engineCertification.ts');
    writeFileSync(
      certPath,
      [
        "export const ENGINE_CERTIFIED_VERSIONS: Partial<Record<string, readonly string[]>> = {",
        "  demo: ['1.0.0'],",
        "  other: ['0.9.0'],",
        "};",
        '',
        "export const ENGINE_PROBATION_VERSIONS: Partial<Record<string, readonly string[]>> = {};",
        '',
      ].join('\n'),
    );

    fixture(liveRoot, 'demo', 'turn', { version: '1.0.0', provenance: 'probe' });
    fixture(candidateRoot, 'demo', 'turn', { version: '2.0.0', provenance: 'probe' });
    appendLedger(
      {
        engine: 'demo',
        version: '1.0.0',
        scenarios: ['turn'],
        evidenceSha256: evidenceSha256('demo', ['turn'], liveRoot),
        engineVersionSource: 'probe',
      },
      ledgerPath,
    );

    const promoted = promote({
      candidateRoot,
      liveRoot,
      archiveRoot,
      engine: 'demo',
      probation: true,
      verdict: { blocking: [], evaluation: makePassEvaluation(candidateRoot, 'demo', ['turn']) },
      stageExpected: stageStub('{"staged":true}\n'),
      ledgerPath,
      certificationPath: certPath,
    });
    expect(promoted.entry.certificationState).toBe('probation');
    expect(readLedger(ledgerPath).entries.find((item: { version: string }) => item.version === '1.0.0')).toMatchObject({
      evidenceStatus: 'superseded',
    });

    const afterProbation = readFileSync(certPath, 'utf8');
    expect(afterProbation).toMatch(/ENGINE_CERTIFIED_VERSIONS[\s\S]*\n\s*demo: \[\],/);
    expect(afterProbation).toMatch(/ENGINE_PROBATION_VERSIONS[\s\S]*\n\s*demo: \['2\.0\.0'\],/);
    expect(afterProbation).not.toMatch(/ENGINE_CERTIFIED_VERSIONS[\s\S]*1\.0\.0/);
    expect(afterProbation).toMatch(/other: \['0\.9\.0'\]/);

    const graduated = graduateProbation({
      engine: 'demo',
      version: '2.0.0',
      ledgerPath,
      certificationPath: certPath,
      snapshotsRoot: liveRoot,
    });
    expect(graduated.certificationState).toBe('certified');
    const afterGraduate = readFileSync(certPath, 'utf8');
    expect(afterGraduate).toMatch(/ENGINE_CERTIFIED_VERSIONS[\s\S]*\n\s*demo: \['2\.0\.0'\],/);
    expect(afterGraduate).not.toMatch(/ENGINE_PROBATION_VERSIONS[\s\S]*2\.0\.0/);
    expect(afterGraduate).toMatch(/other: \['0\.9\.0'\]/);
  });

  it('结构 BLOCKING 只有「已人工审阅接受」才放行；INCONCLUSIVE 即便被接受也拒绝', () => {
    const candidateRoot = join(temp, 'candidate');
    const liveRoot = join(temp, 'live');
    const archiveRoot = join(temp, 'archive');
    const ledgerPathFor = ledgerFile();
    fixture(liveRoot, 'demo', 'turn', { version: '1.0.0', provenance: 'probe' });
    fixture(candidateRoot, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      modelId: 'model-a',
      configProfile: 'probe-default',
    });
    const withStructural = (verdict: 'BLOCKING' | 'INCONCLUSIVE', accepted: boolean) => {
      const evaluation = makePassEvaluation(candidateRoot, 'demo', ['turn'], 'REVIEW');
      evaluation.scenarios = evaluation.scenarios.map((row) => ({
        ...row,
        structural: {
          skipped: false,
          verdict,
          summary: { structural: 2, added: 2, removed: 0 },
          ...(accepted
            ? { accepted: { kind: 'structural-change', reason: '上游新增 attachedToThreadId（null）' } }
            : {}),
        },
      }));
      return evaluation;
    };
    const baseVerdict = {
      blocking: [],
      evidenceSha256: evidenceSha256('demo', ['turn'], candidateRoot),
      engineVersionSource: 'probe',
    };

    // 已接受 → 放行（理由进 anomalies，且台账保留 accepted-structural-change）。
    const accepted = promote({
      candidateRoot,
      liveRoot,
      archiveRoot,
      engine: 'demo',
      verdict: {
        ...baseVerdict,
        reviewReason: '已逐条核对新增字段，均为可选/null',
        evaluation: withStructural('BLOCKING', true),
      },
      stageExpected: stageStub(),
      ledgerPath: ledgerPathFor,
    });
    expect(accepted.entry.version).toBe('2.0.0');

    // 未标 accepted（审阅理由没进评估行）→ 拒绝。
    const fresh = (): string => {
      const path = join(temp, `ledger-${Math.random().toString(36).slice(2)}.json`);
      writeLedger({ version: 1, entries: [] }, path);
      return path;
    };
    expect(() =>
      promote({
        candidateRoot,
        liveRoot,
        archiveRoot: join(temp, 'archive2'),
        engine: 'demo',
        verdict: {
          ...baseVerdict,
          reviewReason: '只有理由，行上没 accepted',
          evaluation: withStructural('BLOCKING', false),
        },
        stageExpected: stageStub(),
        ledgerPath: fresh(),
      }),
    ).toThrow(/结构判定阻断/);

    // INCONCLUSIVE（方差吃掉信号）即便标了 accepted 也拒绝。
    expect(() =>
      promote({
        candidateRoot,
        liveRoot,
        archiveRoot: join(temp, 'archive3'),
        engine: 'demo',
        verdict: {
          ...baseVerdict,
          reviewReason: '想直接接受方差',
          evaluation: withStructural('INCONCLUSIVE', true),
        },
        stageExpected: stageStub(),
        ledgerPath: fresh(),
      }),
    ).toThrow(/结构判定阻断/);
  });

  it('拒绝：无 evaluation / REVIEW 无理由 / wireSha 失配 / 缺 recordedAt / 无 verdict / blocking 非空 / sha 不一致 / flag 来源 / 非 recorded', () => {
    const candidateRoot = join(temp, 'candidate');
    const liveRoot = join(temp, 'live');
    fixture(candidateRoot, 'demo', 'turn', {
      provenance: 'probe',
      modelId: 'model-a',
      configProfile: 'probe-default',
    });
    const ledgerPath = ledgerFile();
    const base = { candidateRoot, liveRoot, engine: 'demo', ledgerPath, stageExpected: stageStub() };
    const validEval = makePassEvaluation(candidateRoot, 'demo', ['turn']);

    expect(() => promote({ ...base, verdict: undefined as never })).toThrow(/需要 verdict/);
    expect(() => promote({ ...base, verdict: { blocking: ['x'], evaluation: validEval } })).toThrow(/blocking 非空/);
    expect(() => promote({ ...base, verdict: { blocking: [] } })).toThrow(/evaluation/);
    expect(() =>
      promote({
        ...base,
        verdict: { blocking: [], evaluation: makePassEvaluation(candidateRoot, 'demo', ['turn'], 'REVIEW') },
      }),
    ).toThrow(/REVIEW 需要显式审阅理由/);
    expect(() =>
      promote({
        ...base,
        verdict: {
          blocking: [],
          evaluation: {
            ...validEval,
            candidateMeta: { ...validEval.candidateMeta, wireSha256: 'f'.repeat(64) },
          },
        },
      }),
    ).toThrow(/wireSha256/);
    expect(() =>
      promote({
        ...base,
        verdict: {
          blocking: [],
          evaluation: {
            ...validEval,
            candidateMeta: { ...validEval.candidateMeta, configProfiles: ['other'] },
          },
        },
      }),
    ).toThrow(/配置指纹/);
    expect(() =>
      promote({ ...base, verdict: { blocking: [], evidenceSha256: '0'.repeat(64), evaluation: validEval } }),
    ).toThrow(/evidenceSha256/);

    const noTimeRoot = join(temp, 'no-time');
    fixture(noTimeRoot, 'demo', 'turn', { provenance: 'probe', recordedAt: null });
    expect(() =>
      promote({
        ...base,
        candidateRoot: noTimeRoot,
        verdict: { blocking: [], evaluation: makePassEvaluation(noTimeRoot, 'demo', ['turn']) },
      }),
    ).toThrow(/recordedAt/);

    const flagRoot = join(temp, 'flag');
    fixture(flagRoot, 'demo', 'turn', { provenance: 'flag' });
    expect(() =>
      promote({
        ...base,
        candidateRoot: flagRoot,
        verdict: { blocking: [], evaluation: makePassEvaluation(flagRoot, 'demo', ['turn']) },
      }),
    ).toThrow(/只有 probe/);

    const legacyRoot = join(temp, 'legacy');
    fixture(legacyRoot, 'demo', 'turn', { provenance: undefined });
    expect(() =>
      promote({
        ...base,
        candidateRoot: legacyRoot,
        verdict: { blocking: [], evaluation: makePassEvaluation(legacyRoot, 'demo', ['turn']) },
      }),
    ).toThrow(/只有 probe/);

    const syntheticRoot = join(temp, 'synthetic');
    fixture(syntheticRoot, 'demo', 'turn', { provenance: 'probe', source: 'synthetic' });
    expect(() =>
      promote({
        ...base,
        candidateRoot: syntheticRoot,
        verdict: { blocking: [], evaluation: makePassEvaluation(syntheticRoot, 'demo', ['turn']) },
      }),
    ).toThrow(/只有 recorded/);
  });

  it('computeCodeRevision 覆盖 scripts/engine-recorders/* 等共享录制子模块', () => {
    const fakeRepo = join(temp, 'rev-repo');
    mkdirSync(join(fakeRepo, 'src', 'main', 'engine', 'kimi'), { recursive: true });
    mkdirSync(join(fakeRepo, 'scripts', 'engine-recorders'), { recursive: true });
    writeFileSync(join(fakeRepo, 'src', 'main', 'engine', 'kimi', 'index.ts'), 'export {};\n');
    writeFileSync(join(fakeRepo, 'scripts', 'engine-wire-recorder.mjs'), '// entry\n');
    writeFileSync(join(fakeRepo, 'scripts', 'engine-recorders', 'sanitizer.mjs'), '// v1\n');
    const rev1 = computeCodeRevision('kimi', fakeRepo);
    writeFileSync(join(fakeRepo, 'scripts', 'engine-recorders', 'sanitizer.mjs'), '// v2\n');
    const rev2 = computeCodeRevision('kimi', fakeRepo);
    expect(rev1.filesSha256).toBeTruthy();
    expect(rev2.filesSha256).not.toBe(rev1.filesSha256);
  });

  it('拒绝：候选根不存在 / 无场景', () => {
    const ledgerPath = ledgerFile();
    expect(() =>
      promote({
        candidateRoot: join(temp, 'nope'),
        liveRoot: join(temp, 'live'),
        engine: 'demo',
        verdict: { blocking: [] },
        ledgerPath,
      }),
    ).toThrow(/候选根不存在/);
    const empty = join(temp, 'empty');
    mkdirSync(join(empty, 'demo'), { recursive: true });
    expect(() =>
      promote({
        candidateRoot: empty,
        liveRoot: join(temp, 'live'),
        engine: 'demo',
        verdict: { blocking: [] },
        ledgerPath,
      }),
    ).toThrow(/没有 demo 的录制场景/);
  });

  it('台账按 (engine, version) 幂等；重复 append 不新增，变更则旧条目转 superseded', () => {
    const ledgerPath = ledgerFile();
    const entry = {
      engine: 'demo',
      version: '1.0.0',
      scenarios: ['turn'],
      evidenceSha256: 'a'.repeat(64),
      engineVersionSource: 'probe',
      evidenceStatus: 'live',
    };
    appendLedger(entry, ledgerPath);
    appendLedger(entry, ledgerPath);
    expect(readLedger(ledgerPath).entries).toHaveLength(1);

    appendLedger({ ...entry, evidenceSha256: 'b'.repeat(64) }, ledgerPath);
    const entries = readLedger(ledgerPath).entries;
    expect(entries).toHaveLength(2);
    expect(entries.filter((item: { evidenceStatus?: string }) => item.evidenceStatus === 'live')).toHaveLength(1);
    expect(entries.find((item: { evidenceStatus?: string }) => item.evidenceStatus === 'superseded')?.evidenceSha256).toBe(
      'a'.repeat(64),
    );
  });
});

describe('台账与派生', () => {
  it('readLedger：缺文件 / 非法 version / 缺 sha / 空 scenarios 都抛错', () => {
    expect(() => readLedger(join(temp, 'missing.json'))).toThrow(/缺少认证台账/);
    const path = join(temp, 'bad.json');
    writeFileSync(path, JSON.stringify({ version: 2, entries: [] }));
    expect(() => readLedger(path)).toThrow(/version 必须是 1/);
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        entries: [
          { engine: 'demo', version: '1', scenarios: ['turn'], engineVersionSource: 'probe' },
        ],
      }),
    );
    expect(() => readLedger(path)).toThrow(/缺 evidenceSha256/);
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        entries: [
          { engine: 'demo', version: '1', scenarios: [], evidenceSha256: 'a'.repeat(64) },
        ],
      }),
    );
    expect(() => readLedger(path)).toThrow(/scenarios/);
  });

  it('由夹具派生台账：legacy 旧夹具如实标 legacy-unknown，omp 18.14.0 显式 anomaly', () => {
    const root = join(temp, 'fixtures');
    fixture(root, 'demo', 'a', { version: '1.0.0' });
    fixture(root, 'demo', 'b', { version: '1.0.0' });
    fixture(root, 'omp', 'basic-turn', { version: '18.14.0', provenance: undefined });
    const generated = generateLedgerFromFixtures(root);
    const demo = generated.entries.find((entry) => entry.engine === 'demo');
    expect(demo).toMatchObject({
      version: '1.0.0',
      scenarios: ['a', 'b'],
      engineVersionSource: 'legacy-unknown',
      evidenceStatus: 'live',
    });
    expect(demo!.evidenceSha256).toBe(evidenceSha256('demo', ['a', 'b'], root));
    expect(
      generated.entries.find((entry) => entry.engine === 'omp')?.anomalies,
    ).toEqual(['approval-options-tokenized']);
  });

  it('rollbackCompatible / wireCompatible 合法性校验 & verifyArchiveRollbackCompatibility 四组合矩阵与无归档', () => {
    const ledgerPath = ledgerFile();
    const badRollback: Parameters<typeof appendLedger>[0] = JSON.parse(
      JSON.stringify({
        engine: 'demo',
        version: '1.0.0',
        scenarios: ['turn'],
        evidenceSha256: 'a'.repeat(64),
        rollbackCompatible: 'maybe',
      }),
    ) as Parameters<typeof appendLedger>[0];
    expect(() => appendLedger(badRollback, ledgerPath)).toThrow(/rollbackCompatible/);

    const badWire: Parameters<typeof appendLedger>[0] = JSON.parse(
      JSON.stringify({
        engine: 'demo',
        version: '1.0.0',
        scenarios: ['turn'],
        evidenceSha256: 'a'.repeat(64),
        wireCompatible: 'maybe',
      }),
    ) as Parameters<typeof appendLedger>[0];
    expect(() => appendLedger(badWire, ledgerPath)).toThrow(/wireCompatible/);

    // 历史条目缺少 wireCompatible 时不重写磁盘，读侧按 'unknown' 解释。
    appendLedger(
      {
        engine: 'demo',
        version: '1.0.0',
        scenarios: ['turn'],
        evidenceSha256: 'a'.repeat(64),
      },
      ledgerPath,
    );
    const legacyLoaded = readLedger(ledgerPath).entries[0];
    expect(legacyLoaded.wireCompatible).toBeUndefined();
    expect(effectiveWireCompatible(legacyLoaded)).toBe('unknown');

    // c) 无归档 → 两者 'unknown'，status:'no-archive'
    const emptyCheck = verifyArchiveRollbackCompatibility({
      archiveRoot: join(temp, 'no-arch'),
      engine: 'kimi',
    });
    expect(emptyCheck.status).toBe('no-archive');
    expect(emptyCheck.rollbackCompatible).toBe('unknown');
    expect(emptyCheck.wireCompatible).toBe('unknown');

    const vitestStub = join(temp, 'vitest.mjs');
    const replayTestStub = join(temp, 'replay.test.ts');
    writeFileSync(vitestStub, '// stub');
    writeFileSync(replayTestStub, '// stub');

    const makeArchive = (engine: string, version: string) => {
      const srcRoot = join(temp, `src-${engine}-${version}`);
      fixture(srcRoot, engine, 'basic-turn', { version, provenance: 'probe' });
      const archRoot = join(temp, `arch-${engine}-${version}`);
      const archVerDir = join(archRoot, engine, version, 'basic-turn');
      mkdirSync(archVerDir, { recursive: true });
      for (const file of ['wire.jsonl', 'snapshot.json']) {
        writeFileSync(join(archVerDir, file), readFileSync(join(srcRoot, engine, 'basic-turn', file)));
      }
      return archRoot;
    };

    const okSpawn = () => (_cmd: string, argv: string[]) => {
      const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
      if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
      return { status: 0, stdout: '', stderr: '' };
    };
    const failSpawn = () => (_cmd: string, argv: string[]) => {
      const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
      if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 0, numFailedTests: 1 }));
      return { status: 1, stdout: '', stderr: 'wire decode error' };
    };

    // 组合 1：version >= minSupported 且 wire 回放成功 → (true, true), status:'compatible'
    const kimi272Arch = makeArchive('kimi', '2.7.2');
    const kimiSeenEnvs: Array<Record<string, string | undefined> | undefined> = [];
    const okCheck = verifyArchiveRollbackCompatibility({
      archiveRoot: kimi272Arch,
      engine: 'kimi',
      vitestEntry: vitestStub,
      testFiles: { kimi: replayTestStub },
      evalSpawnSync: (cmd: string, argv: string[], opts?: { env?: Record<string, string | undefined> }) => {
        kimiSeenEnvs.push(opts?.env);
        return okSpawn()(cmd, argv);
      },
    });
    expect(okCheck.status).toBe('compatible');
    expect(okCheck.rollbackCompatible).toBe(true);
    expect(okCheck.wireCompatible).toBe(true);
    expect(okCheck.versions[0]).toMatchObject({ version: '2.7.2', runnable: true, wireCompatible: true });
    expect(kimiSeenEnvs[0]?.CS_REPLAY_PROBE_FLOOR).toBeUndefined();

    // 组合 2：version >= minSupported 但 wire 回放失败 → (true, false), status:'wire-incompatible'
    const wireFailCheck = verifyArchiveRollbackCompatibility({
      archiveRoot: kimi272Arch,
      engine: 'kimi',
      vitestEntry: vitestStub,
      testFiles: { kimi: replayTestStub },
      evalSpawnSync: failSpawn(),
    });
    expect(wireFailCheck.status).toBe('wire-incompatible');
    expect(wireFailCheck.rollbackCompatible).toBe(true);
    expect(wireFailCheck.wireCompatible).toBe(false);
    expect(wireFailCheck.versions[0]).toMatchObject({ version: '2.7.2', runnable: true, wireCompatible: false });
    expect(wireFailCheck.versions[0].failedScenarios[0].scenario).toBe('basic-turn');

    // 组合 3（a）：归档 1.5.2 + pi 最低 1.6.0 + 回放成功 → (false, true), status:'unsupported-version'
    const pi152Arch = makeArchive('pi', '1.5.2');
    const piSeenEnvs: Array<Record<string, string | undefined> | undefined> = [];
    const unsupportedCheck = verifyArchiveRollbackCompatibility({
      archiveRoot: pi152Arch,
      engine: 'pi',
      vitestEntry: vitestStub,
      testFiles: { pi: replayTestStub },
      evalSpawnSync: (cmd: string, argv: string[], opts?: { env?: Record<string, string | undefined> }) => {
        piSeenEnvs.push(opts?.env);
        return okSpawn()(cmd, argv);
      },
    });
    expect(unsupportedCheck.status).toBe('unsupported-version');
    expect(unsupportedCheck.rollbackCompatible).toBe(false);
    expect(unsupportedCheck.wireCompatible).toBe(true);
    expect(unsupportedCheck.versions[0]).toMatchObject({
      version: '1.5.2',
      runnable: false,
      wireCompatible: true,
    });
    expect(piSeenEnvs[0]?.CS_REPLAY_PROBE_FLOOR).toBe('1');

    // 组合 4（b）：同版本区间但 wire 回放失败 → (false, false), status:'incompatible'
    const bothFailCheck = verifyArchiveRollbackCompatibility({
      archiveRoot: pi152Arch,
      engine: 'pi',
      vitestEntry: vitestStub,
      testFiles: { pi: replayTestStub },
      evalSpawnSync: failSpawn(),
    });
    expect(bothFailCheck.status).toBe('incompatible');
    expect(bothFailCheck.rollbackCompatible).toBe(false);
    expect(bothFailCheck.wireCompatible).toBe(false);
    expect(bothFailCheck.versions[0]).toMatchObject({
      version: '1.5.2',
      runnable: false,
      wireCompatible: false,
    });
    expect(bothFailCheck.versions[0].failedScenarios[0].scenario).toBe('basic-turn');

    // promote() 同批写入 rollbackCompatible=false 与 wireCompatible=true 到台账条目
    const piLive = join(temp, 'pi-live');
    const piCand = join(temp, 'pi-cand');
    const piArch = join(temp, 'pi-arch');
    const piLedger = ledgerFile();
    fixture(piLive, 'pi', 'basic-turn', { version: '1.5.2', provenance: 'probe' });
    fixture(piCand, 'pi', 'basic-turn', { version: '1.6.0', provenance: 'probe' });
    const piPromoted = promote({
      candidateRoot: piCand,
      liveRoot: piLive,
      archiveRoot: piArch,
      engine: 'pi',
      verdict: {
        blocking: [],
        evaluation: makePassEvaluation(piCand, 'pi', ['basic-turn']),
      },
      stageExpected: stageStub(),
      ledgerPath: piLedger,
      testFiles: { pi: replayTestStub },
      vitestEntry: vitestStub,
      evalSpawnSync: okSpawn(),
    });
    expect(piPromoted.rollbackCompatible).toBe(false);
    expect(piPromoted.wireCompatible).toBe(true);
    expect(piPromoted.entry).toMatchObject({
      rollbackCompatible: false,
      wireCompatible: true,
    });
    expect(readLedger(piLedger).entries[0]).toMatchObject({
      engine: 'pi',
      version: '1.6.0',
      rollbackCompatible: false,
      wireCompatible: true,
    });
  });

  it('rejectSemanticExpectedChange 阻断 SEMANTIC_CHANGED 与 NO_BASELINE（零副作用）并放行 VALUE_ONLY', () => {
    const live = join(temp, 'ed-live');
    const cand = join(temp, 'ed-cand');
    const arch = join(temp, 'ed-arch');
    const ledgerPath = ledgerFile();
    const certPath = join(temp, 'engineCertification.ts');
    writeFileSync(
      certPath,
      "export const ENGINE_CERTIFIED_VERSIONS: Partial<Record<string, readonly string[]>> = {\n  kimi: ['1.0.0'],\n};\nexport const ENGINE_PROBATION_VERSIONS: Partial<Record<string, readonly string[]>> = {};\n",
    );
    fixture(live, 'kimi', 'turn', { version: '1.0.0', provenance: 'probe' });
    const baseExpected = `${JSON.stringify({
      eventTypes: ['turn.started', 'text.delta'],
      usage: { inputTokens: 10 },
      messages: [{ kind: 'assistant', stopReason: 'end_turn', text: '<text:length=5>' }],
    })}\n`;
    writeFileSync(join(live, 'kimi', 'turn', 'expected.json'), baseExpected);

    fixture(cand, 'kimi', 'turn', { version: '1.0.1', provenance: 'probe' });
    const evaluation = makePassEvaluation(cand, 'kimi', ['turn']);

    expect(() =>
      promote({
        candidateRoot: cand,
        liveRoot: live,
        archiveRoot: arch,
        engine: 'kimi',
        verdict: {
          blocking: [],
          rejectSemanticExpectedChange: true,
          requireExpectedBaseline: true,
          evaluation,
        },
        stageExpected: stageStub(
          `${JSON.stringify({
            eventTypes: ['turn.started', 'text.delta'],
            usage: { inputTokens: 10 },
            messages: [{ kind: 'assistant', stopReason: 'end_turn', text: '<text:length=5>' }],
          })}\n`.replace('"end_turn"', '"max_tokens"'),
        ),
        ledgerPath,
        certificationPath: certPath,
        probation: true,
        verifyRollback: 'skip',
      }),
    ).toThrow(/SEMANTIC_CHANGED/);

    // live/arch/ledger/cert 均未被触碰
    expect(readFileSync(join(live, 'kimi', 'turn', 'expected.json'), 'utf8')).toBe(baseExpected);
    expect(readLedger(ledgerPath).entries).toEqual([]);
    expect(existsSync(join(arch, 'kimi'))).toBe(false);
    expect(readFileSync(certPath, 'utf8')).toContain("kimi: ['1.0.0']");

    // NO_BASELINE（live 缺少 expected.json）在 requireExpectedBaseline=true 下同样阻断
    const noBaseLive = join(temp, 'no-base-live');
    fixture(noBaseLive, 'kimi', 'turn', { version: '1.0.0', provenance: 'probe' });
    rmSync(join(noBaseLive, 'kimi', 'turn', 'expected.json'));
    expect(() =>
      promote({
        candidateRoot: cand,
        liveRoot: noBaseLive,
        archiveRoot: arch,
        engine: 'kimi',
        verdict: {
          blocking: [],
          rejectSemanticExpectedChange: true,
          requireExpectedBaseline: true,
          evaluation,
        },
        stageExpected: stageStub(
          `${JSON.stringify({ eventTypes: ['turn.started'], usage: { inputTokens: 10 } })}\n`,
        ),
        ledgerPath,
        certificationPath: certPath,
        probation: true,
        verifyRollback: 'skip',
      }),
    ).toThrow(/NO_BASELINE/);
    expect(readLedger(ledgerPath).entries).toEqual([]);

    const okResult = promote({
      candidateRoot: cand,
      liveRoot: live,
      archiveRoot: arch,
      engine: 'kimi',
      verdict: {
        blocking: [],
        rejectSemanticExpectedChange: true,
        requireExpectedBaseline: true,
        evaluation,
      },
      stageExpected: stageStub(
        `${JSON.stringify({
          eventTypes: ['turn.started', 'text.delta'],
          usage: { inputTokens: 48 },
          messages: [{ kind: 'assistant', stopReason: 'end_turn', text: '<text:length=19>' }],
        })}\n`,
      ),
      ledgerPath,
      certificationPath: certPath,
      probation: true,
      verifyRollback: 'skip',
    });
    expect(okResult.expectedDiff.overallVerdict).toBe('VALUE_ONLY');
    expect(okResult.certificationState).toBe('probation');
  });

  it('--selftest 通过（mkdtemp 内，不触碰 test/snapshots）', () => {
    expect(runSelftest()).toBe(true);
  });
});
