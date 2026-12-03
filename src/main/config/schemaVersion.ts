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
 *
 * **顶层为数组的文件**（`sessions.json` / `cron-tasks.json` / `races.json`）没有字段位
 * 可以写 `schemaVersion`，代次只能旁路记录在数据目录的 sidecar `.schema-versions.json`
 * 里（形如 `{ "sessions.json": 1 }`）。这类文件迁移后与原文做**深比较**：内容没变就
 * 一个字节都不写 —— 否则每次启动都会把几 MB 的会话文件备份 + 重写一遍，启动期崩溃
 * 就多一个文件被截断的窗口。
 */

import { migrateLegacyComposerLayout } from '@shared/composerLayout';
import { WEB_TAB_LIMIT_DEFAULT } from '@shared/webBrowser';

/** 旧版内置浏览器默认页签上限（v2 → v3 仅将仍停留在旧默认 8 的配置升级为 20）。 */
const LEGACY_WEB_TAB_LIMIT = 8;

/** 当前持久化代次。**改这个数字必须同时新增一个迁移函数**（见 MIGRATIONS）。 */
export const SCHEMA_VERSION = 3;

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
  // v1 → v2：把 settings.composerLayout 从「设备 × 引擎 × 动作」折叠为按设备统一「{ placements, order }」。
  {
    from: 1,
    description: '将 composerLayout 从按引擎配置迁移为按设备统一偏好',
    migrate: (data) => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
      const obj = data as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(obj, 'composerLayout')) return data;
      const migratedLayout = migrateLegacyComposerLayout(obj.composerLayout, obj.engineOrder);
      const { composerLayout: _legacy, ...rest } = obj;
      return migratedLayout ? { ...rest, composerLayout: migratedLayout } : rest;
    },
  },
  // v2 → v3：将内置浏览器旧默认标签页上限 8 迁移为新默认值 20（保留用户自定义的非 8 值）。
  {
    from: 2,
    description: '将内置浏览器旧默认标签页上限 8 迁移为 20',
    migrate: (data) => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
      const obj = data as Record<string, unknown>;
      const browser = obj.browser;
      if (!browser || typeof browser !== 'object' || Array.isArray(browser)) return data;
      const b = browser as Record<string, unknown>;
      if (b.tabLimit !== LEGACY_WEB_TAB_LIMIT) return data;
      return { ...obj, browser: { ...b, tabLimit: WEB_TAB_LIMIT_DEFAULT } };
    },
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

/**
 * 数组型持久化文件的代次 sidecar（数据目录下）。
 *
 * 顶层是数组的 JSON 没有字段位可写 `schemaVersion`，代次只能旁路记录：文件形如
 * `{ "sessions.json": 1 }`，只记数组文件，对象文件的版本号仍写在文件自身。
 * 不存在 / 损坏 / 形状不对一律按空表处理（等价于全部 v0），**不报错、不阻断启动**。
 */
export const SCHEMA_SIDECAR_FILE = '.schema-versions.json';

/** sidecar 表：文件名 → 代次。 */
type VersionTable = Record<string, number>;

/** 启动期迁移结果（逐文件）。 */
export interface DataDirMigrationReport {
  /**
   * 实际发生**数据文件写盘**的文件（空 = 没有任何数据文件被改写）。
   *
   * 数组文件的代次推进只落 sidecar、数据文件内容未变时**不**计入这里：那没有产生
   * 任何备份或字节改动，报成「已迁移」会让日志里的备份清单对不上。
   */
  migrated: Array<{ file: string; from: number; to: number; backup?: string; applied: string[] }>;
  /** 解析失败 / 代次过高的文件（**未改动**，由各存储按既有损坏流程处理）；sidecar 写失败也记在这里。 */
  failed: Array<{ file: string; reason: string }>;
}

/** 读 sidecar：不存在 / 损坏 / 形状不对一律返回空表（不报错、不阻断启动）。 */
function readSidecarVersions(
  dir: string,
  io: { read: (f: string) => string; exists: (f: string) => boolean; join: (dir: string, name: string) => string },
): VersionTable {
  const file = io.join(dir, SCHEMA_SIDECAR_FILE);
  if (!io.exists(file)) return {};
  try {
    const parsed: unknown = JSON.parse(io.read(file).replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const table: VersionTable = {};
    for (const [name, raw] of Object.entries(parsed as Record<string, unknown>)) {
      // 非法代次（字符串 / 负数 / 小数）当作没记过：与 readVersion 同口径回落 v0。
      if (typeof raw === 'number' && Number.isInteger(raw) && raw >= LEGACY_VERSION) table[name] = raw;
    }
    return table;
  } catch {
    return {};
  }
}

/** 两张 sidecar 表是否等价 —— 决定「有没有变化」，无变化就不写盘。 */
function sameVersionTable(a: VersionTable, b: VersionTable): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => a[k] === b[k]);
}

/**
 * JSON 值深比较（键序无关）。
 *
 * 解析产物只含 JSON 标量 / 数组 / 对象，所以不需要通用深比较库；也**不能**用
 * `JSON.stringify` 对比 —— 键序、空白、数字写法都会让「内容其实没变」误判成变了，
 * 那样数组文件又会被无意义重写。
 */
function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqualJson(v, b[i]));
  }
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao);
  if (keys.length !== Object.keys(bo).length) return false;
  return keys.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqualJson(ao[k], bo[k]));
}

/**
 * 启动期入口：把数据目录里的持久化文件逐级迁移到当前代。
 *
 * 调用时机在 `app.setPath('userData', …)` 之后、各存储读取之前 —— 迁移必须先于
 * 任何读取，否则存储读到的是未迁移的旧结构（正是本模块要消灭的静默误读）。
 *
 * 顶层是**对象**的文件：沿用 `migrateJsonFile` 的「备份 + 写新文件」路径。
 * 顶层是**数组**的文件：代次从 sidecar 读，迁移结果与原文深比较，内容没变就
 * **一个字节都不写**（不备份、不重写），只把代次推进记进 sidecar；内容真的变了
 * 才备份 + 写。这样每次启动不再对几 MB 的 `sessions.json` 做无意义重写。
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
  // 数组分支直接走 planMigrations（不经 runMigrations），这里必须补同一道迁移表
  // 完整性闸口 —— 否则「缺一代」时对象文件会 failed、数组文件却会静默跳过缺代。
  const tableErrors = validateMigrations(target);
  if (tableErrors.length) {
    report.failed.push({ file: 'schemaVersion', reason: `迁移表不完整：${tableErrors.join('；')}` });
    return report;
  }
  // 数组文件的代次只在 sidecar 里。缺失/损坏 → 空表（全部按 v0 起算），不报错。
  const sidecar = readSidecarVersions(dir, io);
  const nextSidecar: VersionTable = { ...sidecar };

  for (const name of VERSIONED_FILES) {
    const file = io.join(dir, name);
    if (!io.exists(file)) continue;

    let raw: string;
    try {
      raw = io.read(file);
    } catch (err) {
      report.failed.push({ file: name, reason: (err as Error).message });
      continue;
    }

    let parsed: unknown;
    try {
      // 剥 BOM：外部工具（PowerShell 等）重写过的文件会带 UTF-8 BOM，JSON.parse 会
      // 直接抛错。既有的 settings.ts 加载路径已剥，迁移若漏剥就会把正常文件误判成
      // 损坏 → 用户数据回退默认值。
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (err) {
      // 与 migrateJsonFile 同口径：损坏文件的处置（留证 + 回退默认）由各存储负责，
      // 这里原样保留文件并如实上报，绝不覆盖。
      report.failed.push({ file: name, reason: `无法解析 ${file}：${(err as Error).message}` });
      continue;
    }

    if (!Array.isArray(parsed)) {
      // 顶层是对象：版本号写在文件自身，保持既有迁移路径（含备份与不写盘判定）。
      try {
        const r = migrateJsonFile(file, io, target);
        if (r.migrated) {
          report.migrated.push({ file: name, from: r.from, to: r.to, backup: r.backup, applied: r.applied });
        }
      } catch (err) {
        report.failed.push({ file: name, reason: (err as Error).message });
      }
      continue;
    }

    // 顶层是数组：文件里没有字段位可写版本号，代次从 sidecar 取（缺省 v0）。
    const from = sidecar[name] ?? LEGACY_VERSION;
    if (from > target) {
      // 与 runMigrations 同口径：版本过高拒绝处理，而不是按新语义尽力解读。
      report.failed.push({
        file: name,
        reason:
          `数据版本 v${from} 高于本程序支持的 v${target}（是否用旧版打开了新版数据？）。` +
          '已拒绝加载以免损坏数据。',
      });
      continue;
    }

    try {
      let cur: unknown = parsed;
      const applied = planMigrations(from, target);
      for (const step of applied) cur = step.migrate(cur);

      // ★ 内容没变就一个字节都不写。数组文件通常很大（sessions.json 实测数 MB），
      // 每次启动备份 + 重写既无意义，又给启动期多开一个「写一半崩了」的截断窗口。
      if (!deepEqualJson(cur, parsed)) {
        const backup = `${file}.v${from}.bak`;
        // 备份先于写：写失败时旧数据仍在（备份是回退路径，不是事后补救）。
        io.copy(file, backup);
        io.write(file, JSON.stringify(cur, null, 2) + '\n');
        report.migrated.push({
          file: name,
          from,
          to: target,
          backup,
          applied: applied.map((m) => `v${m.from}→v${m.from + 1}: ${m.description}`),
        });
      }
      // 无论是否写了数据文件，代次都要推进到 target（仅内存，最后统一落一次 sidecar）。
      nextSidecar[name] = target;
    } catch (err) {
      report.failed.push({ file: name, reason: (err as Error).message });
    }
  }

  // sidecar 只在真有变化时写一次：已对齐的文件不会让它每次启动都被重写。
  // 写失败只上报，不阻断其它文件（迁移是旁路，不是单点）。
  if (!sameVersionTable(sidecar, nextSidecar)) {
    try {
      io.write(io.join(dir, SCHEMA_SIDECAR_FILE), JSON.stringify(nextSidecar, null, 2) + '\n');
    } catch (err) {
      report.failed.push({ file: SCHEMA_SIDECAR_FILE, reason: (err as Error).message });
    }
  }
  return report;
}
