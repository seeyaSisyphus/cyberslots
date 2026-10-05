/**
 * 持久化版本纪律：单一 `SCHEMA_VERSION` + append-only 迁移模块。
 *
 * 问题：数据目录里四个 JSON（`settings.json` / `sessions.json` / `cron-tasks.json` /
 * `races.json`）目前**没有版本号**。字段增删只能靠「读的时候顺手兼容一下」散落在各处，
 * 于是「这文件是哪个版本写的」无人能答，旧数据被静默按新语义解读 —— 而这类错误
 * 不会抛异常，只会在用户机器上表现为「会话莫名消失」「设置莫名回默认」。
 *
 * 纪律（三条，缺一不可）：
 *   1. **单一版本号**：所有持久化文件共用一个 `SCHEMA_VERSION`。分文件各记版本会让
 *      「整体升级到第几代」失去唯一答案。
 *   2. **append-only 迁移**：每代一个 `migrate-vN-vN+1` 函数，**只新增、永不改写**。
 *      改历史迁移会让「旧数据 → 当前」的路径依赖代码的当前形态，那正是版本纪律要
 *      消灭的东西。
 *   3. **旧文件永不静默改写**：迁移前先把原文件另存为 `*.v<N>.bak`，迁移写新文件。
 *      用户回退旧版本时仍能读回自己的数据 —— 没有这一步，升级就是单向门。
 *
 * 版本号缺失（历史数据）视为 v0，因此**每个已发布的旧数据都能被逐级迁移上来**，
 * 不需要为「无版本号」单开一条特判路径。
 *
 * 迁移是**纯函数**：`(data, fromVersion) => data'`，不碰磁盘。落盘与备份由调用方
 * （`runMigrations`）统一处理，于是迁移逻辑本身可以在单测里逐代回放验证。
 */

/** 当前持久化代次。**改这个数字必须同时新增一个迁移函数**（见 MIGRATIONS）。 */
export const SCHEMA_VERSION = 1;

/** 未标版本的旧数据 = v0（历史数据全部由此起步）。 */
export const LEGACY_VERSION = 0;

/** 一个迁移步骤：把 `from` 代的数据升到 `from + 1` 代。 */
export interface Migration {
  /** 起始代次；该步骤把数据从 `from` 升到 `from + 1`。 */
  from: number;
  /** 人类可读说明（会写进日志，便于用户报障时对上号）。 */
  description: string;
  /** 纯函数：不改入参，返回新对象。 */
  migrate: (data: unknown) => unknown;
}

/**
 * 迁移表：append-only。**永不修改或删除已发布的条目**。
 *
 * 新增一代的做法：把 `SCHEMA_VERSION` 加一，然后在**末尾**追加
 * `{ from: SCHEMA_VERSION - 1, description: '…', migrate }`。
 */
export const MIGRATIONS: readonly Migration[] = [
  // v0 → v1：把「无版本号的历史数据」正式标记为第 1 代。
  //
  // 这一步不改动任何字段 —— 它的价值是**把版本号写进文件**，让后续每一代都有
  // 明确的起点。没有这一步，v0 与 v1 在磁盘上无法区分，第二个迁移就无从判断
  // 「该不该跑」。
  {
    from: LEGACY_VERSION,
    description: '为历史数据补写 schemaVersion 标记（字段本身不变）',
    migrate: (data) => data,
  },
];

/** 读取数据里声明的代次；缺失或非法一律按 v0 处理。 */
export function readVersion(data: unknown): number {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return LEGACY_VERSION;
  const raw = (data as { schemaVersion?: unknown }).schemaVersion;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return LEGACY_VERSION;
  return raw;
}

/** 从 `from` 升到 `SCHEMA_VERSION` 需要跑的步骤（按代次升序）。 */
export function planMigrations(from: number, target = SCHEMA_VERSION): Migration[] {
  return MIGRATIONS.filter((m) => m.from >= from && m.from < target).sort((a, b) => a.from - b.from);
}

/**
 * 迁移表自检：代次必须连续、无重复、且恰好覆盖 `LEGACY_VERSION..SCHEMA_VERSION-1`。
 *
 * 为什么要在运行期查而不是靠人看：漏一代的表现是**静默跳过**（数据停在中间代次，
 * 后续迁移按错误前提运行），比报错危险得多。加载时查一次，把这类错误挡在写盘之前。
 */
export function validateMigrations(target = SCHEMA_VERSION): string[] {
  const errors: string[] = [];
  const seen = new Set<number>();
  for (const m of MIGRATIONS) {
    if (seen.has(m.from)) errors.push(`迁移表有重复代次：v${m.from}`);
    seen.add(m.from);
  }
  for (let v = LEGACY_VERSION; v < target; v += 1) {
    if (!seen.has(v)) errors.push(`迁移表缺少 v${v} → v${v + 1}（数据会静默停在中间代次）`);
  }
  for (const m of MIGRATIONS) {
    if (m.from >= target) errors.push(`迁移表含超出目标代次的条目：v${m.from}（目标 v${target}）`);
  }
  return errors;
}

/** 迁移结果。 */
export interface MigrationOutcome {
  /** 迁移后的数据（已带正确的 schemaVersion）。 */
  data: unknown;
  /** 起始代次。 */
  from: number;
  /** 结束代次（= SCHEMA_VERSION）。 */
  to: number;
  /** 实际跑过的步骤（空 = 无需迁移）。 */
  applied: Migration[];
}

/**
 * 逐级迁移（纯函数，不碰磁盘）。
 *
 * 起始代次**高于**当前支持代次时抛错，而不是「尽力而为」地按新语义读旧代码不认识
 * 的数据 —— 那是数据损坏的经典成因（用户装了新版又回退，旧版把新字段当垃圾处理）。
 * 抛错让调用方走「拒绝加载 + 提示用户」的分支。
 */
export function runMigrations(data: unknown, target = SCHEMA_VERSION): MigrationOutcome {
  const errors = validateMigrations(target);
  if (errors.length) throw new Error(`迁移表不完整：${errors.join('；')}`);

  const from = readVersion(data);
  if (from > target) {
    throw new Error(
      `数据版本 v${from} 高于本程序支持的 v${target}（是否用旧版打开了新版数据？）。` +
        '已拒绝加载以免损坏数据。',
    );
  }

  const steps = planMigrations(from, target);
  let cur: unknown = data;
  for (const step of steps) cur = step.migrate(cur);
  // 版本号由调度器统一写入，迁移函数不必各自记得写 —— 漏写会导致下次启动重跑迁移。
  const withVersion =
    cur && typeof cur === 'object' && !Array.isArray(cur)
      ? { ...(cur as Record<string, unknown>), schemaVersion: target }
      : cur;

  return { data: withVersion, from, to: target, applied: steps };
}

/**
 * 迁移一个文件：读 → 逐级迁移 → （必要时）备份旧文件 → 原子写新文件。
 *
 * **旧文件永不静默改写**：需要迁移时先把原文件另存为 `<file>.v<N>.bak`。
 * 用户回退旧版本时仍能读回自己的数据；没有这一步，升级就是单向门。
 *
 * 无需迁移时**不写盘** —— 避免每次启动都重写一遍文件（会破坏 mtime，
 * 也会让「文件被谁改了」变得无法排查）。
 */
export interface MigrateFileResult {
  /** 是否发生了迁移（false = 已是当前代次，未写盘）。 */
  migrated: boolean;
  from: number;
  to: number;
  /** 备份文件路径（未迁移时 undefined）。 */
  backup?: string;
  /** 跑过的步骤说明（写日志用）。 */
  applied: string[];
}

export function migrateJsonFile(
  file: string,
  io: {
    read: (f: string) => string;
    write: (f: string, data: string) => void;
    copy: (from: string, to: string) => void;
    exists: (f: string) => boolean;
  },
  target = SCHEMA_VERSION,
): MigrateFileResult {
  if (!io.exists(file)) return { migrated: false, from: target, to: target, applied: [] };

  const raw = io.read(file);
  let parsed: unknown;
  try {
    // 剥 BOM：外部工具（PowerShell 等）重写过的文件会带 UTF-8 BOM，JSON.parse 会直接
    // 抛错。既有的 settings.ts 加载路径已剥（见其 `replace(/^\uFEFF/, '')`），
    // 迁移若漏剥就会把「带 BOM 的正常文件」误判成损坏 → 用户设置回退默认值。
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    // 解析失败不是迁移的事：损坏文件的处置（留证 + 回退默认）由各存储自己负责，
    // 这里原样抛出，避免把「文件坏了」误报成「迁移失败」。
    throw new Error(`无法解析 ${file}：${(err as Error).message}`);
  }

  const outcome = runMigrations(parsed, target);
  if (!outcome.applied.length) {
    return { migrated: false, from: outcome.from, to: outcome.to, applied: [] };
  }

  // 备份必须在写之前：写失败时旧数据仍在（备份是回退路径，不是事后补救）。
  const backup = `${file}.v${outcome.from}.bak`;
  io.copy(file, backup);
  io.write(file, JSON.stringify(outcome.data, null, 2) + '\n');

  return {
    migrated: true,
    from: outcome.from,
    to: outcome.to,
    backup,
    applied: outcome.applied.map((m) => `v${m.from}→v${m.from + 1}: ${m.description}`),
  };
}

/**
 * 数据目录里受版本纪律约束的持久化文件。
 *
 * 这四个是「用户数据」的真源（`dataDir.ts` 的目录签名检查也认它们）。
 * `remote-identity.json` 刻意**不在**此列：它承载设备密钥，迁移改写它的风险
 * 远大于收益（且它没有代次演进需求）。
 */
export const VERSIONED_FILES = ['settings.json', 'sessions.json', 'cron-tasks.json', 'races.json'] as const;

/** 启动期迁移结果（逐文件）。 */
export interface DataDirMigrationReport {
  /** 实际发生迁移的文件（空 = 全部已是当前代）。 */
  migrated: Array<{ file: string; from: number; to: number; backup?: string; applied: string[] }>;
  /** 解析失败/代次过高的文件（**未改动**，由各存储按既有损坏流程处理）。 */
  failed: Array<{ file: string; reason: string }>;
}

/**
 * 启动期入口：把数据目录里的持久化文件逐级迁移到当前代。
 *
 * 调用时机在 `app.setPath('userData', …)` 之后、各存储读取之前 —— 迁移必须先于
 * 任何读取，否则存储读到的是未迁移的旧结构（正是本模块要消灭的静默误读）。
 *
 * 失败**不阻断启动**：单个文件解析失败或代次过高时记入 `failed` 原样跳过，交给
 * 各存储既有的「留证 + 回退默认」流程处理。理由：迁移是提升数据质量的旁路，
 * 不该成为「一个文件坏了整个应用起不来」的单点。
 */
export function migrateDataDirSchemas(
  dir: string,
  io: {
    read: (f: string) => string;
    write: (f: string, data: string) => void;
    copy: (from: string, to: string) => void;
    exists: (f: string) => boolean;
    join: (dir: string, name: string) => string;
  },
  target = SCHEMA_VERSION,
): DataDirMigrationReport {
  const report: DataDirMigrationReport = { migrated: [], failed: [] };
  for (const name of VERSIONED_FILES) {
    const file = io.join(dir, name);
    try {
      const r = migrateJsonFile(file, io, target);
      if (r.migrated) {
        report.migrated.push({ file: name, from: r.from, to: r.to, backup: r.backup, applied: r.applied });
      }
    } catch (err) {
      report.failed.push({ file: name, reason: (err as Error).message });
    }
  }
  return report;
}
