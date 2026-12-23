import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  computeDoctorExitCode,
  deriveStage,
  formatCapabilityAuditMarkdown,
  formatStatusMarkdown,
  formatUnsupportedCapabilityRecheckMarkdown,
  getUpgradeStatus,
  parseArgs,
  probeWatchedFeatureFlags,
} from '../scripts/engine-doctor.mjs';
import {
  assessUnsupportedCapabilityRecheck,
  buildUnsupportedCapabilityAudit,
  checkSettingSwitchAuditConsistency,
  evaluateFeatureFlagWatches,
  parseCodexFeaturesListOutput,
} from '../scripts/engine-scenario-coverage.mjs';

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'cs-doctor-status-test-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function writeManifest(
  path: string,
  certified: Record<string, string[]>,
  probation: Record<string, string[]> = {},
): void {
  const fmt = (obj: Record<string, string[]>) =>
    Object.entries(obj)
      .map(([k, v]) => `  ${k}: [${v.map((x) => `'${x}'`).join(', ')}],`)
      .join('\n');
  writeFileSync(
    path,
    `export const ENGINE_CERTIFIED_VERSIONS = {\n${fmt(certified)}\n};\n` +
      `export const ENGINE_PROBATION_VERSIONS = {\n${fmt(probation)}\n};\n`,
    'utf8',
  );
}

function writeLedger(
  path: string,
  entries: Array<{
    engine: string;
    version: string;
    scenarios?: string[];
    evidenceSha256?: string;
    engineVersionSource?: string;
    evidenceStatus?: string;
    certificationState?: string;
  }>,
): void {
  writeFileSync(
    path,
    JSON.stringify(
      {
        version: 1,
        entries: entries.map((e) => ({
          scenarios: ['basic-turn'],
          evidenceSha256: '0'.repeat(64),
          engineVersionSource: 'probe',
          evidenceStatus: 'live',
          ...e,
        })),
      },
      null,
      2,
    ),
    'utf8',
  );
}

describe('engine-doctor --status 台账真源状态机', () => {
  it('反例 a) doctorDirRoot 为空 + live 1.6.0 + probation 清单 → PROMOTED_PROBATION（不得 IDLE）', () => {
    const emptyDoctors = join(tempDir, 'empty-doctor-dir');
    mkdirSync(emptyDoctors, { recursive: true });
    const ledgerPath = join(tempDir, 'ledger.json');
    const certPath = join(tempDir, 'cert.ts');
    writeLedger(ledgerPath, [
      { engine: 'pi', version: '1.6.0', certificationState: 'probation' },
    ]);
    writeManifest(certPath, { pi: [] }, { pi: ['1.6.0'] });

    const res = getUpgradeStatus({
      engine: 'pi',
      doctorDirRoot: emptyDoctors,
      ledgerPath,
      certificationPath: certPath,
    });
    expect(res.engines).toHaveLength(1);
    const row = res.engines[0]!;
    expect(row.stage).toBe('PROMOTED_PROBATION');
    expect(row.stage).not.toBe('IDLE');
    expect(row.latestDoctor).toBeNull();
    expect(row.nextCommand).toContain('node ');
    expect(row.nextCommand).toContain('--graduate');
  });

  it('反例 b) doctorDirRoot 为空 + live 1.6.0 + certified 清单 → CERTIFIED', () => {
    const emptyDoctors = join(tempDir, 'empty-doctor-dir-b');
    mkdirSync(emptyDoctors, { recursive: true });
    const ledgerPath = join(tempDir, 'ledger.json');
    const certPath = join(tempDir, 'cert.ts');
    writeLedger(ledgerPath, [
      { engine: 'pi', version: '1.6.0', certificationState: 'certified' },
    ]);
    writeManifest(certPath, { pi: ['1.6.0'] }, {});

    const res = getUpgradeStatus({
      engine: 'pi',
      doctorDirRoot: emptyDoctors,
      ledgerPath,
      certificationPath: certPath,
    });
    const row = res.engines[0]!;
    expect(row.stage).toBe('CERTIFIED');
    expect(row.nextCommand).toContain('node ');
  });

  it('反例 c) 显式候选 9.9.9 (≠ live 9.9.8) 且 eval=PASS → EVALUATED_READY_FOR_PROMOTE（不得 PROMOTED/CERTIFIED）', () => {
    const doctors = join(tempDir, 'doctors-c');
    const candDir = join(doctors, 'antigravity-cand');
    mkdirSync(candDir, { recursive: true });
    writeFileSync(
      join(candDir, 'report.json'),
      JSON.stringify({
        generatedAt: '2026-11-22T05:00:00.000Z',
        ok: true,
        verdict: 'CLEAN',
        scenarios: [{ scenario: 'basic-turn', status: 'recorded', engineVersion: '9.9.9' }],
        evaluation: { verdict: 'PASS', candidateMeta: { engineVersions: ['9.9.9'] } },
      }),
    );
    const ledgerPath = join(tempDir, 'ledger.json');
    const certPath = join(tempDir, 'cert.ts');
    writeLedger(ledgerPath, [
      { engine: 'antigravity', version: '9.9.8', certificationState: 'certified' },
    ]);
    writeManifest(certPath, { antigravity: ['9.9.8'] }, {});

    const res = getUpgradeStatus({
      engine: 'antigravity',
      doctorDirRoot: doctors,
      ledgerPath,
      certificationPath: certPath,
    });
    const row = res.engines[0]!;
    expect(row.stage).toBe('EVALUATED_READY_FOR_PROMOTE');
    expect(row.stage).not.toBe('PROMOTED');
    expect(row.stage).not.toBe('CERTIFIED');
    expect(row.pendingCandidateVersions).toEqual(['9.9.9']);
  });

  it('scenarios[].engineVersion 混入旧版辅助探针时，不得误判为新候选（omp 19.0.1+18.22.0 / agy 1.5.14+1.5.12）', () => {
    const doctors = join(tempDir, 'doctors-aux');
    const reportDir = join(doctors, 'omp-recheck');
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(
      join(reportDir, 'report.json'),
      JSON.stringify({
        generatedAt: '2026-11-22T05:00:00.000Z',
        ok: true,
        verdict: 'CLEAN',
        scenarios: [
          { scenario: 'basic-turn', status: 'recorded', engineVersion: '19.0.1' },
          { scenario: 'capability-probe', status: 'recorded', engineVersion: '18.22.0' },
        ],
        evaluation: { verdict: 'PASS', candidateMeta: { engineVersions: ['19.0.1'] } },
      }),
    );
    const ledgerPath = join(tempDir, 'ledger.json');
    const certPath = join(tempDir, 'cert.ts');
    writeLedger(ledgerPath, [{ engine: 'omp', version: '19.0.1', certificationState: 'certified' }]);
    writeManifest(certPath, { omp: ['19.0.1'] }, {});

    const res = getUpgradeStatus({
      engine: 'omp',
      doctorDirRoot: doctors,
      ledgerPath,
      certificationPath: certPath,
    });
    expect(res.engines[0]!.stage).toBe('CERTIFIED');
    expect(res.engines[0]!.pendingCandidateVersions).toEqual([]);

    // 无 candidateMeta、仅 scenarios[] 含 1.5.12 辅助版本时同样不得误判 pending
    expect(
      deriveStage({
        liveEntry: {
          engine: 'antigravity',
          version: '1.5.14',
          engineVersionSource: 'probe',
          evidenceStatus: 'live',
          certificationState: 'probation',
        },
        certifiedVersions: [],
        probationVersions: ['1.5.14'],
        pendingReport: {
          ok: true,
          verdict: 'CLEAN',
          scenarios: [
            { scenario: 'basic-turn', engineVersion: '1.5.14' },
            { scenario: 'capability-probe', engineVersion: '1.5.12' },
          ],
        },
      }),
    ).toBe('PROMOTED_PROBATION');
  });

  it('反例 d) live 版本的复验报告 ok:false（以及 inconclusive / diffBlocking / eval:BLOCKED）→ 不得报 PROMOTED/CERTIFIED', () => {
    const doctors = join(tempDir, 'doctors-d');
    const promoDir = join(doctors, 'kimi-promo');
    const failedDir = join(doctors, 'kimi-recheck-fail');
    mkdirSync(promoDir, { recursive: true });
    mkdirSync(failedDir, { recursive: true });
    writeFileSync(
      join(promoDir, 'report.json'),
      JSON.stringify({
        generatedAt: '2026-11-22T01:00:00.000Z',
        ok: true,
        verdict: 'CLEAN',
        promotion: { written: true, version: '2.7.2' },
      }),
    );
    writeFileSync(
      join(failedDir, 'report.json'),
      JSON.stringify({
        generatedAt: '2026-11-22T02:00:00.000Z',
        ok: false,
        verdict: 'FAILED',
        evaluation: { verdict: 'REVIEW', candidateMeta: { engineVersions: ['2.7.2'] } },
      }),
    );
    const ledgerPath = join(tempDir, 'ledger.json');
    const certPath = join(tempDir, 'cert.ts');
    writeLedger(ledgerPath, [{ engine: 'kimi', version: '2.7.2', certificationState: 'certified' }]);
    writeManifest(certPath, { kimi: ['2.7.2'] }, {});

    const res = getUpgradeStatus({
      engine: 'kimi',
      doctorDirRoot: doctors,
      ledgerPath,
      certificationPath: certPath,
    });
    const row = res.engines[0]!;
    expect(row.stage).toBe('RECORD_FAILED');
    expect(row.stage).not.toBe('PROMOTED');
    expect(row.stage).not.toBe('CERTIFIED');
    expect(row.recheckAbnormal).toBe(true);

    // 对比：dsh/omp 形态「当次已写入晋级且接受了结构变化（promotion.written=true, diffBlocking=true）」不得误报 BLOCKED
    expect(
      deriveStage({
        liveEntry: {
          engine: 'omp',
          version: '19.1.0',
          engineVersionSource: 'probe',
          evidenceStatus: 'live',
          certificationState: 'certified',
        },
        certifiedVersions: ['19.1.0'],
        probationVersions: [],
        pendingReport: {
          ok: true,
          verdict: 'BLOCKING',
          diffBlocking: true,
          inconclusive: false,
          evaluation: { verdict: 'REVIEW', candidateMeta: { engineVersions: ['19.1.0'] } },
          promotion: { written: true, version: '19.1.0' },
        },
      }),
    ).toBe('CERTIFIED');
  });

  it('反例 e) live 条目 engineVersionSource=legacy-unknown 或 evidenceStatus≠live → PROMOTED_UNVERIFIED；无 live → NOT_RECORDED', () => {
    const emptyDoctors = join(tempDir, 'empty-e');
    mkdirSync(emptyDoctors, { recursive: true });
    const ledgerPath = join(tempDir, 'ledger.json');
    const certPath = join(tempDir, 'cert.ts');
    writeLedger(ledgerPath, [
      { engine: 'dsh', version: '0.1.7-rc.2', engineVersionSource: 'legacy-unknown', evidenceStatus: 'live' },
    ]);
    writeManifest(certPath, { dsh: ['0.1.7-rc.2'] }, {});

    const unverified = getUpgradeStatus({
      engine: 'dsh',
      doctorDirRoot: emptyDoctors,
      ledgerPath,
      certificationPath: certPath,
    });
    expect(unverified.engines[0]!.stage).toBe('PROMOTED_UNVERIFIED');
    expect(unverified.engines[0]!.nextCommand).toContain('node ');
    expect(unverified.engines[0]!.missingEvidence.some((m) => m.includes('legacy-unknown'))).toBe(true);

    expect(
      deriveStage({
        liveEntry: {
          engine: 'dsh',
          version: '0.2.2-rc.5',
          engineVersionSource: 'probe',
          evidenceStatus: 'superseded',
        },
        certifiedVersions: ['0.2.2-rc.5'],
        probationVersions: [],
      }),
    ).toBe('PROMOTED_UNVERIFIED');

    const notRecorded = getUpgradeStatus({
      engine: 'claude',
      doctorDirRoot: emptyDoctors,
      ledgerPath,
      certificationPath: certPath,
    });
    expect(notRecorded.engines[0]!.stage).toBe('NOT_RECORDED');
    expect(notRecorded.engines[0]!.nextCommand).toBe('node scripts/engine-doctor.mjs --engine claude');
  });

  it('反例 f) 删除 .dev 目录后 --status 对全 8 引擎给出正确阶段与可执行命令', () => {
    const nonexistentDoctorRoot = join(tempDir, 'deleted-dot-dev', 'engine-doctor');
    const res = getUpgradeStatus({ doctorDirRoot: nonexistentDoctorRoot });
    expect(res.engines).toHaveLength(8);

    const md = formatStatusMarkdown(res);
    expect(md).toContain('| 引擎 | 档位 | 清单版本 | 台账来源 | 阶段 | 最近体检 | 下一步建议命令 |');

    for (const row of res.engines) {
      expect(row.latestDoctor).toBeNull();
      expect(row.stage).not.toBe('IDLE');
      expect(['CERTIFIED', 'PROMOTED_PROBATION', 'PROMOTED_UNVERIFIED', 'NOT_RECORDED']).toContain(row.stage);
      expect(row.nextCommand).not.toContain('.dev');
      const tokens = row.nextCommand.split(/\s+/);
      expect(tokens[0]).toBe('node');
      expect(existsSync(resolve(process.cwd(), tokens[1]!))).toBe(true);
      if (tokens[1] === 'scripts/engine-doctor.mjs') {
        expect(() => parseArgs(tokens.slice(2))).not.toThrow();
      }
    }
  });
});

describe('S1b 运行期设置切换审计与特性开关漂移检测', () => {
  it('真实仓库 setting-switch 审计表通过反垃圾校验且 codex 清单展示实验开关观测项', () => {
    const consistency = checkSettingSwitchAuditConsistency();
    expect(consistency.ok, consistency.errors.join('；')).toBe(true);
    expect(consistency.errors).toEqual([]);

    const codexAudit = buildUnsupportedCapabilityAudit('codex');
    expect(codexAudit.nonHotSettingSwitches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          axis: 'model',
          declared: 'next-turn',
          cause: 'experimental-disabled',
          actionable: true,
        }),
      ]),
    );
    expect(codexAudit.featureFlagWatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'step_model_switching',
          experimentalRpc: 'turn/settings/update',
          expectedEnabled: false,
        }),
      ]),
    );

    const md = formatCapabilityAuditMarkdown(codexAudit, { standalone: true }).join('\n');
    expect(md).toContain('### 6. `settingSwitchEffects`');
    expect(md).toContain('step_model_switching');
    expect(md).toContain('turn/settings/update');
  });

  it('反垃圾反例：manifest 已升格 hot 而审计表残留旧条目必须报错', () => {
    const res = checkSettingSwitchAuditConsistency({
      knownEngines: ['codex'],
      declaredByEngine: { codex: { model: 'hot', effort: 'next-turn', permission: 'next-turn' } },
      settingSwitchEffectSource: "export const EFFORT_SWITCH_EFFECT = 'next-turn';",
      settingSwitchAudit: {
        entries: {
          codex: {
            model: {
              cause: 'experimental-disabled',
              reason: '旧的非热切说明（manifest 已升格 hot 应被反垃圾拦截）',
            },
          },
        },
      },
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e: string) => e.includes('反垃圾'))).toBe(true);
  });

  it('probeWatchedFeatureFlags + parseCodexFeaturesListOutput 检出 step_model_switching 翻转并拉升 S1b 为 required', () => {
    const parsed = parseCodexFeaturesListOutput(
      'step_model_switching                     under development  false\n' +
        'some_other_flag                          stable             true\n',
    );
    expect(parsed.get('step_model_switching')).toEqual({
      key: 'step_model_switching',
      stage: 'under-development',
      enabled: false,
    });

    const codexAudit = buildUnsupportedCapabilityAudit('codex');
    expect(evaluateFeatureFlagWatches(codexAudit.featureFlagWatches, parsed).drifts).toEqual([]);

    const probe = probeWatchedFeatureFlags(codexAudit, {
      spawnSyncImpl: () => ({
        status: 0,
        stdout: 'step_model_switching                     beta               true\n',
        stderr: '',
      }),
    });
    expect(probe.probed).toBe(true);
    expect(probe.drifts.length).toBeGreaterThan(0);
    expect(probe.drifts[0]).toMatchObject({
      key: 'step_model_switching',
      observedStage: 'beta',
      observedEnabled: true,
    });

    const recheck = assessUnsupportedCapabilityRecheck({
      engine: 'codex',
      fromVersion: '0.179.0',
      toVersion: '0.179.1',
      audit: codexAudit,
      featureFlagDiff: probe,
    });
    expect(recheck.level).toBe('required');
    expect(recheck.surfaceSignals.some((s: string) => s.includes('step_model_switching'))).toBe(true);

    // 特性开关从 CLI 消失（可能已毕业删除）也必须拉升 S1b 为 required
    const missingProbe = probeWatchedFeatureFlags(codexAudit, {
      spawnSyncImpl: () => ({ status: 0, stdout: 'other_flag  stable  true\n', stderr: '' }),
    });
    expect(missingProbe.missing.length).toBeGreaterThan(0);
    const missingRecheck = assessUnsupportedCapabilityRecheck({
      engine: 'codex',
      fromVersion: '0.179.0',
      toVersion: '0.179.1',
      audit: codexAudit,
      featureFlagDiff: missingProbe,
    });
    expect(missingRecheck.level).toBe('required');
    expect(missingRecheck.surfaceSignals.some((s: string) => s.includes('缺失'))).toBe(true);

    // 特性探针非白名单错误时（probed=false, errors 非空）也必须渲染 6b 并在 --fail-on-verdict 阻断
    const nonAllowlistedErrProbe = {
      probed: false,
      checked: 0,
      drifts: [],
      missing: [],
      errors: ['未在只读白名单中的特性探针命令：evil-cmd'],
      commands: [],
    };
    const errMd = formatUnsupportedCapabilityRecheckMarkdown(recheck, {
      featureFlagProbe: nonAllowlistedErrProbe,
    }).join('\n');
    expect(errMd).toContain('### 6b.');
    expect(errMd).toContain('evil-cmd');
    expect(
      computeDoctorExitCode(
        { ok: true, diffBlocking: false, featureFlagProbe: nonAllowlistedErrProbe },
        { probeFeatures: true, failOnVerdict: true },
      ),
    ).toBe(1);
  });

  it('checkSettingSwitchAuditConsistency 对无法解析的 manifest 执行 fail-closed 拦截', () => {
    const res = checkSettingSwitchAuditConsistency({
      knownEngines: ['codex'],
      manifestSource: 'export const CODEX_MANIFEST = makeDynamicManifest();',
      settingSwitchEffectSource: "export const EFFORT_SWITCH_EFFECT = 'next-turn';",
      settingSwitchAudit: { entries: {} },
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e: string) => e.includes('fail-closed'))).toBe(true);
  });
});
