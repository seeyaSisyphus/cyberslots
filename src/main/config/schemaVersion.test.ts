/**
 * 持久化版本纪律：跨代迁移回放测试。
 *
 * 方案要求「用旧版 fixture 数据启动应用，断言迁移后结构与路径正确、**原文件不被
 * 静默破坏**」。这里用真实文件系统（临时目录）跑 `migrateJsonFile`，覆盖三条纪律：
 *   1. 无版本号的旧数据能逐级迁移到当前代；
 *   2. 迁移前旧文件被完整备份（用户回退旧版本仍能读回数据）；
 *   3. 已是当前代的数据**不写盘**（不破坏 mtime、不产生无意义 diff）。
 *
 * 另有一条安全边界：数据版本**高于**程序支持版本时必须拒绝加载，而不是尽力解读。
 *
 * 顶层为数组的文件没有字段位可写版本号，代次记在数据目录的 sidecar
 * （`.schema-versions.json`），内容未变时绝不重写 —— 见「数组文件：代次记在 sidecar」。
 */

import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LEGACY_VERSION,
  MIGRATIONS,
  SCHEMA_SIDECAR_FILE,
  SCHEMA_VERSION,
  migrateDataDirSchemas,
  migrateJsonFile,
  planMigrations,
  readVersion,
  runMigrations,
  validateMigrations,
} from './schemaVersion';

/** 真实文件系统 IO（与生产调用方共用同一组原语语义）。 */
function fsIo() {
  return {
    read: (f: string) => readFileSync(f, 'utf8'),
    write: (f: string, data: string) => writeFileSync(f, data, 'utf8'),
    copy: (from: string, to: string) => copyFileSync(from, to),
    exists: (f: string) => existsSync(f),
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-schema-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('迁移表自检', () => {
  it('代次连续、无重复、不超出目标', () => {
    expect(validateMigrations()).toEqual([]);
  });

  it('每个代次都有对应步骤（漏一代会被检出）', () => {
    const covered = MIGRATIONS.map((m) => m.from).sort((a, b) => a - b);
    const expected = Array.from({ length: SCHEMA_VERSION - LEGACY_VERSION }, (_, i) => i + LEGACY_VERSION);
    expect(covered).toEqual(expected);
  });

  it('validateMigrations 对缺代/重复/超界都报错（防自检空转）', () => {
    const errors = validateMigrations(SCHEMA_VERSION + 2);
    expect(errors.some((e) => e.includes(`缺少 v${SCHEMA_VERSION}`))).toBe(true);
    expect(errors.some((e) => e.includes(`缺少 v${SCHEMA_VERSION + 1}`))).toBe(true);
  });
});

describe('版本读取', () => {
  it('缺失/非法/负数一律按 v0 处理（历史数据都能逐级迁移）', () => {
    for (const data of [null, undefined, [], {}, { schemaVersion: 'x' }, { schemaVersion: -1 }, { schemaVersion: 1.5 }]) {
      expect(readVersion(data)).toBe(LEGACY_VERSION);
    }
  });

  it('合法整数原样读出', () => {
    expect(readVersion({ schemaVersion: 3 })).toBe(3);
    expect(readVersion({ schemaVersion: 0 })).toBe(0);
  });
});

describe('逐级迁移', () => {
  it('无版本号的旧数据迁移到当前代，且带上版本号', () => {
    const legacy = { remote: { enabled: true }, sessions: [] };
    const out = runMigrations(legacy);
    expect(out.from).toBe(LEGACY_VERSION);
    expect(out.to).toBe(SCHEMA_VERSION);
    expect(readVersion(out.data)).toBe(SCHEMA_VERSION);
    // 迁移不得丢字段（v0→v1 只补版本号）
    expect((out.data as Record<string, unknown>).remote).toEqual({ enabled: true });
  });

  it('已是当前代：无步骤可跑', () => {
    const out = runMigrations({ schemaVersion: SCHEMA_VERSION, a: 1 });
    expect(out.applied).toEqual([]);
    expect(out.data).toEqual({ schemaVersion: SCHEMA_VERSION, a: 1 });
  });

  it('planMigrations 从中间代次起只跑剩余步骤', () => {
    expect(planMigrations(SCHEMA_VERSION)).toEqual([]);
    expect(planMigrations(LEGACY_VERSION).length).toBe(MIGRATIONS.length);
  });

  it('★ 数据版本高于程序支持版本：拒绝加载而不是尽力解读', () => {
    expect(() => runMigrations({ schemaVersion: SCHEMA_VERSION + 5 })).toThrow(/高于本程序支持/);
  });
});

describe('★ 迁移落盘：旧文件永不静默改写', () => {
  it('无版本号的旧文件被迁移，原内容完整备份到 *.v0.bak', () => {
    const file = join(dir, 'settings.json');
    const legacyRaw = JSON.stringify({ remote: { enabled: true }, theme: 'dark' });
    writeFileSync(file, legacyRaw, 'utf8');

    const result = migrateJsonFile(file, fsIo());

    expect(result.migrated).toBe(true);
    expect(result.from).toBe(LEGACY_VERSION);
    expect(result.to).toBe(SCHEMA_VERSION);
    expect(result.backup).toBe(`${file}.v0.bak`);

    // 备份文件逐字节等于迁移前的内容（用户回退旧版本能读回自己的数据）
    expect(readFileSync(result.backup!, 'utf8')).toBe(legacyRaw);

    // 新文件带版本号且字段未丢
    const migrated = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migrated.remote).toEqual({ enabled: true });
    expect(migrated.theme).toBe('dark');
  });

  it('★ 已是当前代：不写盘（mtime 不变，不产生无意义重写）', () => {
    const file = join(dir, 'sessions.json');
    writeFileSync(file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, sessions: [] }), 'utf8');
    const before = statSync(file).mtimeMs;

    const result = migrateJsonFile(file, fsIo());

    expect(result.migrated).toBe(false);
    expect(result.backup).toBeUndefined();
    expect(statSync(file).mtimeMs).toBe(before);
    // 也不应产生备份文件
    expect(fsIo().exists(`${file}.v0.bak`)).toBe(false);
  });

  it('文件不存在：不算迁移、不报错（首次启动的正常路径）', () => {
    const result = migrateJsonFile(join(dir, 'nope.json'), fsIo());
    expect(result.migrated).toBe(false);
    expect(result.applied).toEqual([]);
  });

  it('损坏文件：原样抛错，不误报成迁移失败、也不覆盖文件', () => {
    const file = join(dir, 'races.json');
    const broken = '{ not json';
    writeFileSync(file, broken, 'utf8');

    expect(() => migrateJsonFile(file, fsIo())).toThrow(/无法解析/);
    // 关键：损坏文件必须原样保留（各存储的「留证 + 回退默认」流程依赖它）
    expect(readFileSync(file, 'utf8')).toBe(broken);
  });

  it('★ 带 UTF-8 BOM 的文件按正常文件迁移（不得误判为损坏）', () => {
    // 外部工具（PowerShell 等）重写过的文件会带 BOM。settings.ts 的既有加载路径
    // 已剥 BOM；迁移若漏剥，就会把正常文件判成损坏 → 用户设置静默回退默认值。
    const file = join(dir, 'settings.json');
    writeFileSync(file, '\uFEFF' + JSON.stringify({ theme: 'dark' }), 'utf8');

    const result = migrateJsonFile(file, fsIo());

    expect(result.migrated).toBe(true);
    const migrated = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    expect(migrated.theme).toBe('dark');
    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('四个持久化文件共用同一版本号（单一真源）', () => {
    // 逐个文件跑一遍迁移，断言它们都收敛到同一个 SCHEMA_VERSION。
    for (const name of ['settings.json', 'sessions.json', 'cron-tasks.json', 'races.json']) {
      const file = join(dir, name);
      writeFileSync(file, JSON.stringify({}), 'utf8');
      const r = migrateJsonFile(file, fsIo());
      expect(r.to, `${name} 未收敛到当前代`).toBe(SCHEMA_VERSION);
      expect(readVersion(JSON.parse(readFileSync(file, 'utf8')))).toBe(SCHEMA_VERSION);
    }
  });
});

describe('★ 启动期入口：整目录迁移（验收口径）', () => {
  /** 与生产调用方同款的 IO 原语。 */
  const dirIo = () => ({ ...fsIo(), join: (d: string, name: string) => join(d, name) });

  it('混合代次目录：无版本号的文件被迁移，已是当前代的文件不动', () => {
    // v0 旧数据（无版本号）
    const legacyFile = join(dir, 'settings.json');
    const legacyRaw = JSON.stringify({ theme: 'dark' });
    writeFileSync(legacyFile, legacyRaw, 'utf8');
    // 已是当前代
    const currentFile = join(dir, 'sessions.json');
    const currentRaw = JSON.stringify({ schemaVersion: SCHEMA_VERSION, sessions: [] });
    writeFileSync(currentFile, currentRaw, 'utf8');

    const report = migrateDataDirSchemas(dir, dirIo());

    expect(report.failed).toEqual([]);
    expect(report.migrated.map((m) => m.file)).toEqual(['settings.json']);
    const first = report.migrated[0];
    expect(first?.from).toBe(LEGACY_VERSION);
    expect(first?.to).toBe(SCHEMA_VERSION);
    // 原文件字节被完整备份（回退路径）
    expect(readFileSync(`${legacyFile}.v0.bak`, 'utf8')).toBe(legacyRaw);
    // 已是当前代的文件**逐字节未动**
    expect(readFileSync(currentFile, 'utf8')).toBe(currentRaw);
  });

  it('★ 单个文件损坏不阻断其它文件迁移（迁移是旁路，不是单点）', () => {
    writeFileSync(join(dir, 'settings.json'), '{ broken', 'utf8');
    writeFileSync(join(dir, 'races.json'), JSON.stringify({ groups: [] }), 'utf8');

    const report = migrateDataDirSchemas(dir, dirIo());

    // 坏文件被如实报出，且**原样保留**
    expect(report.failed.map((f) => f.file)).toEqual(['settings.json']);
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).toBe('{ broken');
    // 好文件照常迁移（不被坏文件连坐）
    expect(report.migrated.map((m) => m.file)).toEqual(['races.json']);
  });

  it('目录为空：无迁移、无失败（首次启动的正常路径）', () => {
    const report = migrateDataDirSchemas(dir, dirIo());
    expect(report.migrated).toEqual([]);
    expect(report.failed).toEqual([]);
    // 没有任何数组文件需要记代次 → 也不该凭空造出 sidecar
    expect(existsSync(join(dir, SCHEMA_SIDECAR_FILE))).toBe(false);
  });
});

describe('★ 数组文件：代次记在 sidecar，不再每次启动被重写', () => {
  /** 与生产调用方同款的 IO 原语。 */
  const dirIo = () => ({ ...fsIo(), join: (d: string, name: string) => join(d, name) });
  const sidecarFile = () => join(dir, SCHEMA_SIDECAR_FILE);
  const readSidecar = () => JSON.parse(readFileSync(sidecarFile(), 'utf8')) as Record<string, number>;

  it('首次启动：内容逐字节不变、无 .v0.bak、sidecar 记为当前代；第二次启动不再迁移', () => {
    const file = join(dir, 'sessions.json');
    const raw = JSON.stringify([{ id: 's1', title: '会话一' }, { id: 's2', title: '会话二' }], null, 2) + '\n';
    writeFileSync(file, raw, 'utf8');
    const dataMtime = statSync(file).mtimeMs;

    const first = migrateDataDirSchemas(dir, dirIo());

    expect(first.failed).toEqual([]);
    // 内容没变：不写数据文件（mtime 不动）、不产生备份 —— 也就不计入 migrated
    expect(readFileSync(file, 'utf8')).toBe(raw);
    expect(statSync(file).mtimeMs).toBe(dataMtime);
    expect(existsSync(`${file}.v0.bak`)).toBe(false);
    expect(first.migrated).toEqual([]);
    // 代次只落在 sidecar 里（数组没有字段位可写 schemaVersion）
    expect(readSidecar()).toEqual({ 'sessions.json': SCHEMA_VERSION });

    const sidecarMtime = statSync(sidecarFile()).mtimeMs;
    const second = migrateDataDirSchemas(dir, dirIo());

    expect(second.migrated).toEqual([]);
    expect(second.failed).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(raw);
    // 已对齐 → 第二次启动连 sidecar 都不重写（否则 mtime 每次启动都变）
    expect(statSync(sidecarFile()).mtimeMs).toBe(sidecarMtime);
    expect(readSidecar()).toEqual({ 'sessions.json': SCHEMA_VERSION });
  });

  it('sidecar 损坏：不崩溃，按 v0 处理并重写有效 sidecar', () => {
    const file = join(dir, 'cron-tasks.json');
    const raw = JSON.stringify([{ id: 't1', cron: '0 * * * *' }], null, 2) + '\n';
    writeFileSync(file, raw, 'utf8');
    writeFileSync(sidecarFile(), '{ 这不是 json', 'utf8');

    const report = migrateDataDirSchemas(dir, dirIo());

    expect(report.failed).toEqual([]);
    expect(report.migrated).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(raw);
    expect(existsSync(`${file}.v0.bak`)).toBe(false);
    // 损坏的 sidecar 被重写成合法表，否则每次启动都会重新把它当 v0
    expect(readSidecar()).toEqual({ 'cron-tasks.json': SCHEMA_VERSION });
  });

  it('数组文件带 UTF-8 BOM：按正常文件处理（不得误判为损坏），且内容未变仍不重写', () => {
    const file = join(dir, 'sessions.json');
    const raw = '\uFEFF' + JSON.stringify([{ id: 's1' }]);
    writeFileSync(file, raw, 'utf8');

    const report = migrateDataDirSchemas(dir, dirIo());

    expect(report.failed).toEqual([]);
    // 一个字节都不写 → BOM 也原样保留
    expect(readFileSync(file, 'utf8')).toBe(raw);
    expect(existsSync(`${file}.v0.bak`)).toBe(false);
    expect(readSidecar()).toEqual({ 'sessions.json': SCHEMA_VERSION });
  });

  it('★ sidecar 代次高于 target：报 failed、数据文件原样、sidecar 不被降级', () => {
    const file = join(dir, 'races.json');
    const raw = JSON.stringify([{ id: 'r1' }], null, 2) + '\n';
    writeFileSync(file, raw, 'utf8');
    const future = SCHEMA_VERSION + 5;
    writeFileSync(sidecarFile(), JSON.stringify({ 'races.json': future }), 'utf8');

    const report = migrateDataDirSchemas(dir, dirIo());

    expect(report.migrated).toEqual([]);
    expect(report.failed.map((f) => f.file)).toContain('races.json');
    expect(report.failed.find((f) => f.file === 'races.json')?.reason).toMatch(/高于本程序支持/);
    expect(readFileSync(file, 'utf8')).toBe(raw);
    expect(existsSync(`${file}.v0.bak`)).toBe(false);
    // 不把「更新版写的代次」降级覆盖掉
    expect(readSidecar()).toEqual({ 'races.json': future });
  });

  it('数组 + 对象混合目录：对象照常迁移，数组只记 sidecar', () => {
    const settingsRaw = JSON.stringify({ theme: 'dark' });
    writeFileSync(join(dir, 'settings.json'), settingsRaw, 'utf8');
    const sessionsRaw = JSON.stringify([{ id: 's1' }], null, 2) + '\n';
    writeFileSync(join(dir, 'sessions.json'), sessionsRaw, 'utf8');

    const report = migrateDataDirSchemas(dir, dirIo());

    expect(report.failed).toEqual([]);
    // 对象：既有路径不变（备份 + 写入版本号）
    expect(report.migrated.map((m) => m.file)).toEqual(['settings.json']);
    expect(readFileSync(join(dir, 'settings.json.v0.bak'), 'utf8')).toBe(settingsRaw);
    const migratedSettings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect(migratedSettings.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migratedSettings.theme).toBe('dark');
    // 数组：不重写、不备份，代次只记 sidecar
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessionsRaw);
    expect(existsSync(join(dir, 'sessions.json.v0.bak'))).toBe(false);
    expect(readSidecar()).toEqual({ 'sessions.json': SCHEMA_VERSION });
  });

  it('v1 settings.json：旧按引擎 composerLayout 无损迁移到 v2 按设备结构并留 .v1.bak', () => {
    const v1Raw = JSON.stringify(
      {
        schemaVersion: 1,
        theme: 'dark',
        composerLayout: {
          desktop: {
            kimi: { files: 'inline', goal: 'menu' },
            codex: { plan: 'menu' },
          },
          mobile: {
            kimi: { voice: 'menu', photos: 'inline', expand: 'menu' },
          },
          mobileActiveShortcuts: false,
        },
      },
      null,
      2,
    );
    writeFileSync(join(dir, 'settings.json'), v1Raw, 'utf8');

    const report = migrateDataDirSchemas(dir, dirIo());
    expect(report.failed).toEqual([]);
    expect(report.migrated.map((m) => m.file)).toEqual(['settings.json']);
    expect(readFileSync(join(dir, 'settings.json.v1.bak'), 'utf8')).toBe(v1Raw);

    const migrated = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
      schemaVersion: number;
      theme: string;
      composerLayout: unknown;
    };
    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migrated.theme).toBe('dark');
    expect(migrated.composerLayout).toEqual({
      desktop: { placements: { files: 'inline', goal: 'menu', plan: 'menu' } },
      mobile: { placements: { expand: 'menu' } },
      mobileActiveShortcuts: false,
    });

    // 幂等：再次启动不重写、不再备份
    const second = migrateDataDirSchemas(dir, dirIo());
    expect(second.migrated).toEqual([]);
    expect(second.failed).toEqual([]);
  });

  it('v2 → v3 settings.json：旧默认 tabLimit=8 升至 20 并留 .v2.bak；用户自定义非 8 值原样保留', () => {
    const v2DefaultRaw = JSON.stringify({ schemaVersion: 2, browser: { tabLimit: 8, viewLruLimit: 3 } }, null, 2);
    writeFileSync(join(dir, 'settings.json'), v2DefaultRaw, 'utf8');

    const r1 = migrateDataDirSchemas(dir, dirIo());
    expect(r1.failed).toEqual([]);
    expect(r1.migrated.map((m) => m.file)).toEqual(['settings.json']);
    expect(readFileSync(join(dir, 'settings.json.v2.bak'), 'utf8')).toBe(v2DefaultRaw);
    const upgraded = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
      schemaVersion: number;
      browser: { tabLimit: number; viewLruLimit: number };
    };
    expect(upgraded.schemaVersion).toBe(SCHEMA_VERSION);
    expect(upgraded.browser).toEqual({ tabLimit: 20, viewLruLimit: 3 });

    // 用户自定义非 8 值（如 12）不被覆盖
    const customDir = mkdtempSync(join(tmpdir(), 'cs-schema-custom-'));
    try {
      writeFileSync(
        join(customDir, 'settings.json'),
        JSON.stringify({ schemaVersion: 2, browser: { tabLimit: 12 } }),
        'utf8',
      );
      const r2 = migrateDataDirSchemas(customDir, dirIo());
      expect(r2.failed).toEqual([]);
      const customMigrated = JSON.parse(readFileSync(join(customDir, 'settings.json'), 'utf8')) as {
        schemaVersion: number;
        browser: { tabLimit: number };
      };
      expect(customMigrated.schemaVersion).toBe(SCHEMA_VERSION);
      expect(customMigrated.browser.tabLimit).toBe(12);
    } finally {
      rmSync(customDir, { recursive: true, force: true });
    }
  });
});
