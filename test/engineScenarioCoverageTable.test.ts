/**
 * 覆盖总表的**新鲜度**门禁：`scripts/engine-scenario-coverage.json` 必须与磁盘一致。
 *
 * 为什么不让测试自己重算再比：真正要守住的是「人/CI 跑 `npm run engine:coverage --check`
 * 得到的结论」与仓库里那份表一致。所以这里**真的去跑那个 CLI**（`--check`），
 * 而不是在测试里复刻一遍生成逻辑 —— 复刻会让两边各自演化。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { strictFailuresFor } from '../scripts/engine-scenario-coverage.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'scripts', 'engine-scenario-coverage.mjs');
const TABLE = join(process.cwd(), 'scripts', 'engine-scenario-coverage.json');
const GAPS = join(process.cwd(), 'scripts', 'engine-scenario-gaps.json');

describe('引擎×场景 覆盖总表', () => {
  it('`--check` 通过：表与磁盘一致（变了就跑 npm run engine:coverage --write 并评审 diff）', () => {
    const output = execFileSync(process.execPath, [SCRIPT, '--check'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(output).toContain('OK');
  });

  it('版本漂移必须被登记解释（drift 引擎要有 note，非 drift 引擎不许留陈旧 note）', () => {
    const table = JSON.parse(readFileSync(TABLE, 'utf8')) as {
      summary?: { driftEngines?: number };
      versionDrift?: Array<{
        engine: string;
        registered?: boolean;
        versions: Array<{ engineVersion: string; scenarios: string[] }>;
      }>;
    };
    const gaps = JSON.parse(readFileSync(GAPS, 'utf8')) as {
      versionDrift?: Array<{ engine: string; reason: string }>;
    };
    const drift = table.versionDrift ?? [];
    expect(table.summary?.driftEngines).toBe(drift.length);
    for (const entry of drift) {
      expect(entry.registered, `${entry.engine} 漂移必须有登记解释`).toBe(true);
      expect(entry.versions.length, `${entry.engine} 漂移条目必须有 ≥2 个版本`).toBeGreaterThan(1);
      for (const version of entry.versions) {
        expect(version.engineVersion.length, `${entry.engine} 版本号不得为空`).toBeGreaterThan(0);
        expect(version.scenarios.length, `${entry.engine}@${version.engineVersion} 必须有归属场景`).toBeGreaterThan(0);
      }
    }
    const notes = new Map((gaps.versionDrift ?? []).map((note) => [note.engine, note.reason]));
    for (const entry of drift) {
      const reason = notes.get(entry.engine);
      expect(reason, `${entry.engine} 有版本漂移但没有登记解释`).toBeDefined();
      expect((reason ?? '').length, `${entry.engine} 漂移理由太短`).toBeGreaterThanOrEqual(30);
    }
    const driftedEngines = new Set(drift.map((entry) => entry.engine));
    for (const engine of notes.keys()) {
      expect(driftedEngines.has(engine), `${engine} 没有版本漂移，却留着陈旧 note`).toBe(true);
    }
  });

  it('n/a 与 blocked 行必须自带解释（读表即可知道为什么录不了）', () => {
    const table = JSON.parse(readFileSync(TABLE, 'utf8')) as {
      rows?: Array<{ engine: string; scenario: string; status: string; reason?: string }>;
    };
    const explained = (table.rows ?? []).filter(
      (row) => row.status === 'n/a' || row.status === 'blocked',
    );
    expect(explained.length, '当前应存在 n/a / blocked 行').toBeGreaterThan(0);
    for (const row of explained) {
      expect(
        (row.reason ?? '').length,
        `${row.engine}/${row.scenario} 的 ${row.status} 行缺少解释`,
      ).toBeGreaterThanOrEqual(30);
    }
    // 环境阻塞必须带「怎么解」：可照抄的命令（n/a 无解，不该有 unblock）。
    for (const row of explained) {
      const unblock = (row as { unblock?: string }).unblock;
      if (row.status === 'blocked') {
        expect((unblock ?? '').length, `${row.engine} 的 blocked 行缺少解锁检查单`).toBeGreaterThanOrEqual(20);
        expect(unblock ?? '', `${row.engine} 的解锁检查单里没有可执行命令`).toContain('node scripts/');
      } else {
        expect(unblock, `${row.engine}/${row.scenario} 是 n/a（机制不可录），不该有解锁检查单`).toBeUndefined();
      }
    }
  });

  it('planned / notRecordable 都是全局场景列表（不逐引擎铺行）', () => {
    const table = JSON.parse(readFileSync(TABLE, 'utf8')) as {
      summary?: { plannedScenarios?: number; notRecordableScenarios?: number };
      planned?: unknown[];
      notRecordable?: Array<{ scenario: string; reason: string }>;
    };
    expect(table.summary?.plannedScenarios).toBe(table.planned?.length ?? 0);
    const notRecordable = table.notRecordable ?? [];
    expect(table.summary?.notRecordableScenarios).toBe(notRecordable.length);
    for (const item of notRecordable) {
      expect(item.scenario.length).toBeGreaterThan(0);
      expect(item.reason.length, `${item.scenario} 不可录制理由太短`).toBeGreaterThanOrEqual(30);
    }
  });

  it('每引擎小计自洽：byEngine 覆盖全部引擎，total 等于各状态之和', () => {
    const table = JSON.parse(readFileSync(TABLE, 'utf8')) as {
      engines?: string[];
      summary?: { byEngine?: Record<string, Record<string, number>> };
    };
    const byEngine = table.summary?.byEngine ?? {};
    expect(Object.keys(byEngine).sort()).toEqual([...(table.engines ?? [])].sort());
    for (const [engine, bucket] of Object.entries(byEngine)) {
      const statuses = Object.entries(bucket).filter(([key]) => key !== 'total');
      const sum = statuses.reduce((acc, [, value]) => acc + value, 0);
      expect(bucket.total, `${engine} 的 total 与分状态之和不一致`).toBe(sum);
    }
    // T2 引擎（pi / opencode）不进 G2 基线要求，因此 covered 恒为 0，
    // 但各自都有真机录制记入 extra —— 防止退回零录制或错计入 covered。
    expect(byEngine.opencode?.covered ?? 0).toBe(0);
    expect(byEngine.opencode?.extra ?? 0).toBeGreaterThan(0);
    expect(byEngine.pi?.covered ?? 0).toBe(0);
    // pi 已重录 11 个场景（basic-turn / cancel / capability-probe / compact / edit / question /
    // question-free-text / resume / shell / skill-prompt / steer），全部记 extra（T2 不进基线要求）。
    expect(byEngine.pi?.extra ?? 0).toBe(11);
    expect(byEngine.pi?.legacy ?? 0).toBe(0);
  });

  it('legacy 集合精确为 kimi/question-background（合成回归夹具，非认证证据）', () => {
    const table = JSON.parse(readFileSync(TABLE, 'utf8')) as {
      rows?: Array<{
        engine: string;
        scenario: string;
        status: string;
        source?: string;
        engineVersion?: string;
      }>;
    };
    const legacyRows = (table.rows ?? []).filter((row) => row.status === 'legacy');
    expect(legacyRows.map((row) => `${row.engine}/${row.scenario}`).sort()).toEqual([
      'kimi/question-background',
    ]);
    const row = legacyRows[0];
    expect(row?.source).toBe('synthetic');
    // 有效 prerelease 且**不等于**已认证的 2.7.2：合成夹具不得借用真机版本的认证身份。
    expect(row?.engineVersion).toBe('2.7.2-synthetic');
    const legacy = spawnSync(process.execPath, [SCRIPT, '--check', '--fail-on-legacy'], {
      encoding: 'utf8',
    });
    expect(legacy.status, `legacy 集合非空时 --fail-on-legacy 必须退出 1：${legacy.stderr}`).toBe(1);
  });

  it('严格档：有 legacy / drift 时对应开关必须退出 1，无该类问题时必须 0', () => {
    const drift = spawnSync(process.execPath, [SCRIPT, '--check', '--fail-on-drift'], { encoding: 'utf8' });
    expect(drift.status, `当前无版本漂移时 --fail-on-drift 必须放行：${drift.stderr}`).toBe(0);
    expect(
      strictFailuresFor({ blocked: 0, legacy: 0, unregisteredDrift: 1 }, [], { drift: true }),
    ).toEqual(['unregisteredDrift=1']);
    const legacy = spawnSync(process.execPath, [SCRIPT, '--check', '--fail-on-legacy'], { encoding: 'utf8' });
    expect(legacy.status, `当前 legacy 集合非空，--fail-on-legacy 必须退出 1：${legacy.stderr}`).toBe(1);
    expect(
      strictFailuresFor({ blocked: 0, legacy: 1, unregisteredDrift: 0 }, [], { legacy: true }),
    ).toEqual(['legacy=1']);
    // 发布前档：当前已无 blocked 格，所以实跑必须放行；
    // 「真会红」由下面的纯函数反例证明（脚本内联 if 无法在单测里被证伪）。
    const blocked = spawnSync(process.execPath, [SCRIPT, '--check', '--fail-on-blocked'], {
      encoding: 'utf8',
    });
    expect(blocked.status, `当前没有环境阻塞时 --fail-on-blocked 必须放行：${blocked.stderr}`).toBe(0);
    const blockedFailures = strictFailuresFor(
      { blocked: 1, legacy: 0, unregisteredDrift: 0 },
      [{ engine: 'pi', scenario: 'basic-turn', status: 'blocked' }],
      { blocked: true },
    );
    expect(blockedFailures).toEqual(['blocked=1（pi/basic-turn）']);
    expect(strictFailuresFor({ blocked: 1 }, [], { blocked: false })).toEqual([]);

    // 反向：普通 check 不受影响。
    const plain = spawnSync(process.execPath, [SCRIPT, '--check'], { encoding: 'utf8' });
    expect(plain.status, `普通 --check 不应失败：${plain.stderr}`).toBe(0);
  });

  it('表结构：planned 是全局列表（不逐引擎铺行），行内带版本归属', () => {
    const table = JSON.parse(readFileSync(TABLE, 'utf8')) as {
      summary?: {
        plannedScenarios?: number;
        byDriverType?: Record<string, number>;
      };
      planned?: unknown[];
      rows?: Array<{ status?: string; engineVersion?: string }>;
    };
    expect(Array.isArray(table.planned)).toBe(true);
    expect(table.summary?.plannedScenarios).toBe(table.planned?.length);
    expect(table.summary?.byDriverType?.['production-composition'] ?? 0).toBeGreaterThan(0);
    // planned 不许混进逐引擎行（否则一个全局场景会被铺成 9 行噪音）。
    expect((table.rows ?? []).filter((row) => row.status === 'planned')).toEqual([]);
    // covered 行必须带 engineVersion（判断夹具归属/陈旧度用）。
    const covered = (table.rows ?? []).filter((row) => row.status === 'covered');
    expect(covered.length).toBeGreaterThan(0);
    expect(covered.every((row) => typeof row.engineVersion === 'string' && row.engineVersion.length > 0)).toBe(
      true,
    );
  });
});
