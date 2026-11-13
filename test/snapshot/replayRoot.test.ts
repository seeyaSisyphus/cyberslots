/**
 * 夹具根守卫（Q1）：显式 root / eval 候选根 / 非 eval 环境变量残留 / 写口唯一。
 *
 * 这些用例直接钉住「根解析」本身，而不是某一份夹具的回放结果：根一旦被 env
 * 悄悄改写，回放会对着错误证据判绿（D9）。全部自包含（mkdtemp），不依赖真实引擎。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BASELINE_SNAPSHOTS_ROOT,
  SNAPSHOT_ROOT_ENV,
  SNAPSHOT_ROOT_ENV_ALIAS,
  SNAPSHOT_STAGE_FLAG_ENV,
  SNAPSHOT_STAGE_ROOT_ENV,
  assertAdapterEquivalent,
  assertRecordAllowed,
  inferDriverType,
  isAdapterEquivalentDriver,
  isCandidateRoot,
  listScenarios,
  readExpected,
  readMeta,
  readWireFrames,
  replayScenario,
  scenarioDir,
  snapshotRoot,
  validateScenarioMeta,
  writeExpected,
  type ScenarioRef,
} from './replay';

const ENV_KEYS = [
  'CS_SNAPSHOT',
  'CS_SNAPSHOT_ALLOW_WRITE',
  SNAPSHOT_ROOT_ENV,
  SNAPSHOT_ROOT_ENV_ALIAS,
  SNAPSHOT_STAGE_ROOT_ENV,
  SNAPSHOT_STAGE_FLAG_ENV,
  'CS_SNAPSHOT_EVAL_SANDBOX',
] as const;

const REF: ScenarioRef = { engine: 'demo', scenario: 'turn' };
const dirs: string[] = [];
const saved: Partial<Record<string, string>> = {};

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'replay-root-'));
  dirs.push(dir);
  return dir;
}

function writeFixture(
  root: string,
  options: { withExpected?: boolean; scenario?: string } = {},
): ScenarioRef {
  const ref = { ...REF, scenario: options.scenario ?? REF.scenario };
  const dir = join(root, ref.engine, ref.scenario);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'wire.jsonl'), '{"channel":"ws","direction":"in","payload":{"type":"x"}}\n');
  writeFileSync(
    join(dir, 'snapshot.json'),
    `${JSON.stringify(
      {
        description: 'root guard fixture',
        engineVersion: '1.0.0',
        protocolGen: 'demo.v1',
        source: 'recorded',
        normalizer: 'demo',
        driverType: 'adapter',
      },
      null,
      2,
    )}\n`,
  );
  if (options.withExpected !== false) {
    writeFileSync(join(dir, 'expected.json'), '{"ok":true}\n');
  }
  return ref;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('显式 root', () => {
  it('显式 root 优先于环境变量，读写都指向它', () => {
    const root = tempDir();
    const ref = writeFixture(root);
    expect(readWireFrames(ref, root)).toHaveLength(1);
    expect(readMeta(ref, root).engineVersion).toBe('1.0.0');
    expect(readExpected(ref, root)).toEqual({ ok: true });
    expect(listScenarios('demo', root)).toEqual(['turn']);
    expect(scenarioDir(ref, root)).toBe(join(root, 'demo', 'turn'));
  });

  it('无 env 时默认根就是基线根（逐字节行为不变）', () => {
    expect(snapshotRoot()).toBe(BASELINE_SNAPSHOTS_ROOT);
    expect(isCandidateRoot()).toBe(false);
    // 基线夹具仍按原样可读。
    const frames = readWireFrames({ engine: 'dsh', scenario: 'basic-turn' });
    expect(frames.length).toBeGreaterThan(0);
    expect(readMeta({ engine: 'dsh', scenario: 'basic-turn' }).source).toBe('recorded');
  });
});

describe('环境变量只在 eval 被解释', () => {
  it('replay 模式见到候选根 env 直接抛（不允许静默改读候选夹具）', () => {
    const root = tempDir();
    writeFixture(root);
    process.env.CS_SNAPSHOT = 'replay';
    process.env[SNAPSHOT_ROOT_ENV] = root;
    expect(() => snapshotRoot()).toThrow(/只在 CS_SNAPSHOT=eval/);
    expect(() => readWireFrames(REF)).toThrow(/只在 CS_SNAPSHOT=eval/);
    expect(() => listScenarios('demo')).toThrow(/只在 CS_SNAPSHOT=eval/);
  });

  it('复数拼写 CS_SNAPSHOTS_ROOT 残留同样在非 eval 抛错', () => {
    const root = tempDir();
    process.env.CS_SNAPSHOT = 'refresh';
    process.env.CS_SNAPSHOT_ALLOW_WRITE = '1';
    process.env[SNAPSHOT_ROOT_ENV_ALIAS] = root;
    expect(() => snapshotRoot()).toThrow(/只在 CS_SNAPSHOT=eval/);
  });

  it('eval 模式接受候选根，并枚举候选场景（listScenarios 同源）', () => {
    const root = tempDir();
    writeFixture(root, { scenario: 'candidate-only' });
    process.env.CS_SNAPSHOT = 'eval';
    process.env[SNAPSHOT_ROOT_ENV] = root;
    expect(snapshotRoot()).toBe(root);
    expect(isCandidateRoot()).toBe(true);
    expect(listScenarios('demo')).toEqual(['candidate-only']);
  });

  it('相对路径 env、指向基线根的 env、指向基线根的 symlink 全部拒绝', () => {
    process.env.CS_SNAPSHOT = 'eval';
    process.env[SNAPSHOT_ROOT_ENV] = 'relative-candidate';
    expect(() => snapshotRoot()).toThrow(/必须是绝对路径/);

    process.env[SNAPSHOT_ROOT_ENV] = BASELINE_SNAPSHOTS_ROOT;
    expect(() => snapshotRoot()).toThrow(/不得指向基线根/);

    const linkParent = tempDir();
    const link = join(linkParent, 'baseline-link');
    symlinkSync(BASELINE_SNAPSHOTS_ROOT, link, 'dir');
    process.env[SNAPSHOT_ROOT_ENV] = link;
    expect(() => snapshotRoot()).toThrow(/不得指向基线根/);
  });
});

describe('写口：候选根只读', () => {
  it('候选根下 record / refresh 一律拒绝，沙箱 env 不再是逃逸口', () => {
    const root = tempDir();
    writeFixture(root);
    process.env.CS_SNAPSHOT_ALLOW_WRITE = '1';
    process.env.CS_SNAPSHOT_EVAL_SANDBOX = root;
    expect(() => assertRecordAllowed('refresh', root)).toThrow(/候选夹具根只读/);
    expect(() => assertRecordAllowed('record', root)).toThrow(/候选夹具根只读/);
  });

  it('replay / eval 永不写盘，直接放行', () => {
    expect(() => assertRecordAllowed('replay')).not.toThrow();
    const root = tempDir();
    process.env.CS_SNAPSHOT = 'eval';
    process.env[SNAPSHOT_ROOT_ENV] = root;
    expect(() => assertRecordAllowed('eval')).not.toThrow();
  });
});

describe('eval 回放语义', () => {
  it('候选证据缺 expected.json 仍能回放：eval 不读期望做逐字节比对', () => {
    const root = tempDir();
    const ref = writeFixture(root, { withExpected: false });
    process.env.CS_SNAPSHOT = 'eval';
    process.env[SNAPSHOT_ROOT_ENV] = root;
    const result = replayScenario(ref, (frames) => ({ count: frames.length }));
    expect(result.ok).toBe(true);
    expect(result.diff).toBe('');
    expect(result.actual).toEqual({ count: 1 });
    expect(result.expected).toBeUndefined();
  });

  it('staging 通道仅在 refresh + allowWrite + stage=1 下写 staging 根，且永不改基线与 record', () => {
    const stageRoot = tempDir();
    const ref = writeFixture(stageRoot, { withExpected: false });
    process.env.CS_SNAPSHOT = 'refresh';
    process.env.CS_SNAPSHOT_ALLOW_WRITE = '1';
    process.env[SNAPSHOT_STAGE_ROOT_ENV] = stageRoot;
    expect(() => snapshotRoot()).toThrow(/成对设置/);

    process.env[SNAPSHOT_STAGE_FLAG_ENV] = '1';
    expect(snapshotRoot()).toBe(stageRoot);
    expect(() => assertRecordAllowed('refresh', stageRoot)).not.toThrow();
    expect(() => assertRecordAllowed('record', stageRoot)).toThrow(/只允许在 CS_SNAPSHOT=refresh/);
    expect(() => assertRecordAllowed('refresh', tempDir())).toThrow(/候选夹具根只读/);

    writeExpected(ref, { staged: true });
    expect(readExpected(ref, stageRoot)).toEqual({ staged: true });

    process.env[SNAPSHOT_STAGE_ROOT_ENV] = BASELINE_SNAPSHOTS_ROOT;
    expect(() => snapshotRoot()).toThrow(/不得指向基线根/);

    process.env.CS_SNAPSHOT = 'replay';
    process.env[SNAPSHOT_STAGE_ROOT_ENV] = stageRoot;
    expect(() => snapshotRoot()).toThrow(/只允许在 CS_SNAPSHOT=refresh/);
  });

  it('replay 模式仍逐字节比对（eval 分支没有把回归防护关掉）', () => {
    process.env.CS_SNAPSHOT = 'replay';
    const result = replayScenario({ engine: 'dsh', scenario: 'basic-turn' }, () => ({ ok: false }));
    expect(result.ok).toBe(false);
    expect(result.diff).not.toBe('');
  });

  it('driverType 元数据校验与适配器等价排除语义（禁止缺省默认推断）', () => {
    const missingDriverType = JSON.parse('{"normalizer":"kimi.kap.wire"}') as Parameters<
      typeof inferDriverType
    >[0];
    expect(() => inferDriverType(missingDriverType)).toThrow(/缺少显式 driverType/);
    expect(inferDriverType({ normalizer: 'codex.onNotification', driverType: 'normalize-only' })).toBe(
      'normalize-only',
    );
    expect(inferDriverType({ normalizer: 'kimi.kap.wire', driverType: 'adapter' })).toBe('adapter');
    expect(
      inferDriverType({ normalizer: 'custom', driverType: 'production-composition' }),
    ).toBe('production-composition');

    expect(isAdapterEquivalentDriver('adapter')).toBe(true);
    expect(isAdapterEquivalentDriver('production-composition')).toBe(true);
    expect(isAdapterEquivalentDriver('normalize-only')).toBe(false);
    expect(() =>
      assertAdapterEquivalent(
        { normalizer: 'codex.onNotification', driverType: 'normalize-only' },
        'codex-legacy',
      ),
    ).toThrow(/normalize-only 已排除出适配器等价断言/);
    expect(() =>
      validateScenarioMeta(
        {
          description: 'bad driverType',
          protocolGen: 'demo.v1',
          source: 'recorded',
          normalizer: 'demo',
          driverType: 'invalid-driver',
        },
        'bad.json',
      ),
    ).toThrow(/driverType 非法/);
  });
});
