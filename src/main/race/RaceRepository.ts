/**
 * RaceRepository — races.json 的唯一读写入口（版本化信封 + 载入期对账）。
 *
 * 此前这些逻辑散在 `RaceManager`（loadPersisted / normalizePersistedRoles / persist）里：
 *   - 文件是裸数组，**无法携带 schemaVersion**。启动期版本迁移（config/schemaVersion.ts）对裸数组
 *     永远只能判成 v0，于是每次启动都备份 + 改写一遍（实测数据目录里 races.json.v0.bak 每次启动刷新）；
 *   - 载入期对账（宿主已删 → 收敛 aborted；非等人工场次 → 标 interrupted）与「引擎归一」混在一个
 *     带副作用的方法里，只能通过构造整个 RaceManager 才能测；
 *   - 收敛到终态时直接手写 `{ stage: 'done', outcome: 'aborted' }`，绕开 `finish()` 的 outcome→delivered 派生。
 *
 * 文件形态：
 *   v1  `{ "schemaVersion": 1, "races": RaceGroup[] }`（本模块写出）
 *   v0  `RaceGroup[]` 裸数组（历史数据；读时视为 v0，下一次 save 自然升到 v1）
 * 版本高于本程序支持的 → 拒绝加载并**不覆盖**该文件（返回 undefined，调用方按「无存档」起步前必须
 * 保证 save 不会把新版数据冲掉：见 {@link RaceRepository.load} 的 `readOnly` 标志）。
 *
 * 纯函数（{@link parseRacesFile} / {@link normalizeLoadedRoles} / {@link reconcileLoaded}）全部可单测，
 * 副作用只在 {@link RaceRepository} 的 load / save。
 */
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { reconcileRaceGroupAudits } from '@shared/raceAuditParser';
import { raceTerminalPatch, toPersistedRaceGroup } from '@shared/raceReducer';
import { raceWaitingForUser, type RaceGroup } from '@shared/race';
import { isCustomAcpEngine } from '@shared/engines';
import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';
import type { EngineId } from '@shared/types';
import { L } from '../i18n';
import { log } from '../log/logger';
import { migrateRaceRecordV5ToV6, SCHEMA_VERSION } from '../config/schemaVersion';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';

// perf-hygiene-allow[P1]: startup-only race metadata read/backup
const readRaceFileRaw = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);
const backupRaceFileOnce = (path: string, backup: string): void => { if (existsSync(path) && !existsSync(backup)) copyFileSync(path, backup); };

/** races.json 当前文件形态代次 = 全局持久化代次（单一版本号纪律，见 config/schemaVersion.ts）。
 *  严禁另起一个本地版本常量 —— 两套版本域会在 SCHEMA_VERSION 升级时互相打架
 *  （启动迁移写 v2、本模块拒读 v2 / 回写 v1，导致每次启动重迁）。 */
export const RACES_FILE_VERSION = SCHEMA_VERSION;

export interface RacesFile {
  schemaVersion: number;
  races: RaceGroup[];
}

export type ParsedRacesFile = { ok: true; races: RaceGroup[]; version: number } | { ok: false; reason: string };

/** 解析 races.json 的原始 JSON：识别 v0 裸数组与 v1 信封；更高版本 / 形态非法返回 ok:false。 */
export function parseRacesFile(raw: unknown): ParsedRacesFile {
  if (Array.isArray(raw)) return { ok: true, races: raw as RaceGroup[], version: 0 };
  if (raw && typeof raw === 'object') {
    const env = raw as { schemaVersion?: unknown; races?: unknown };
    const version = typeof env.schemaVersion === 'number' && Number.isInteger(env.schemaVersion) ? env.schemaVersion : 0;
    if (version > RACES_FILE_VERSION) {
      return {
        ok: false,
        reason: L(
          `races.json 版本 v${version} 高于本程序支持的 v${RACES_FILE_VERSION}（是否用旧版打开了新版数据？）`,
          `races.json version v${version} is newer than supported v${RACES_FILE_VERSION} (opened newer data with an older build?)`,
        ),
      };
    }
    if (Array.isArray(env.races)) return { ok: true, races: env.races as RaceGroup[], version };
  }
  return {
    ok: false,
    reason: L(
      'races.json 形态非法（既不是数组也不是 {schemaVersion, races} 信封）',
      'Invalid races.json shape (neither an array nor a {schemaVersion, races} envelope)',
    ),
  };
}

export function serializeRaces(races: RaceGroup[]): RacesFile {
  return { schemaVersion: RACES_FILE_VERSION, races: races.map(toPersistedRaceGroup) };
}

/**
 * 角色引擎归一（幂等）：退役 id `omp-rpc` → `omp`（2026-10-21 正名）；未知/非法 id 回落到该角色的默认引擎。
 * 不迁移的后果：spawnRole → SessionManager.buildAdapter 抛「未知引擎」；更隐蔽的是只读角色既不进 plan
 * 也不挂 READONLY_GUARD。非法值不猜、不静默跑错引擎 —— 回落并留痕。
 */
export function normalizeLoadedRoles(
  roles: RaceGroup['roles'],
  fallbackEngine: (role: string) => EngineId,
): { roles: RaceGroup['roles']; changed: boolean } {
  if (!roles || typeof roles !== 'object') return { roles, changed: false };
  let changed = false;
  const out: Record<string, RaceGroup['roles'][keyof RaceGroup['roles']]> = { ...roles };
  for (const [role, cfg] of Object.entries(out)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const engine = (cfg as { engine?: unknown }).engine;
    if (engine === LEGACY_ENGINE_ID_OMP_RPC) {
      out[role] = { ...cfg, engine: 'omp' };
      changed = true;
      log.info('race', 'legacy role engine migrated: omp-rpc -> omp', { role, phase: 'load' });
    } else if (typeof engine !== 'string' || !Object.hasOwn(ENGINE_LABELS, engine) || isCustomAcpEngine(engine)) {
      const fallback = fallbackEngine(role);
      // 引擎回退必须同时清旧模型的 slug（如 gemini-* → codex），否则首跑 modelNotFound。
      const next = { ...cfg, engine: fallback, modelId: '' } as Record<string, unknown>;
      delete next.effort;
      out[role] = next as unknown as RaceGroup['roles'][keyof RaceGroup['roles']];
      changed = true;
      log.warn('race', 'unknown role engine in races.json, falling back to default', {
        role,
        engine: typeof engine === 'string' ? engine : typeof engine,
        fallback,
        phase: 'load',
      });
    }
  }
  return { roles: (changed ? out : roles) as RaceGroup['roles'], changed };
}

/**
 * 载入期对账（纯函数）：
 *   - 已 done：原样；
 *   - 宿主已删 / 无宿主（赛马寄生于宿主对话）→ 收敛为已结束，终态盖章走 {@link raceTerminalPatch}
 *     （与编排器 `finish()` 同一派生，不再手写 outcome/delivered）；
 *   - judging 纯等待用户态原样恢复；
 *   - 其余回合进行中被打断 → 标 `interrupted`，由用户点「继续赛马」重跑（不自动，防重启风暴）。
 * AI 初审在飞（未收场、无推荐、未采纳）不是纯等待用户 —— 进程重启时评审链已死，必须按中断恢复，
 * 否则永远定格在「初审评审中」且无恢复入口（2026-09-11 死锁事故）。
 */
export function reconcileLoaded(groups: RaceGroup[], aliveSessionIds: ReadonlySet<string>): RaceGroup[] {
  return groups.map((raw) => {
    const g = toPersistedRaceGroup(raw);
    if (g.stage === 'done') return g;
    if (!g.parentSessionId || !aliveSessionIds.has(g.parentSessionId)) return { ...g, ...raceTerminalPatch('aborted') };
    return { ...g, interrupted: !raceWaitingForUser(g) };
  });
}

/** 载入期对账前同步纠偏历史被旧扁平解析器截断的审计条目（无变化时原引用返回，不触发无谓写盘）。 */
export const reconcileLoadedAudits = reconcileRaceGroupAudits;

export interface LoadedRaces {
  groups: RaceGroup[];
  /** 载入期是否做过需要回写磁盘的归一（引擎归一 / 审计条目纠偏 / 旧形态升级）。 */
  needsWrite: boolean;
  /** 存档存在且成功解析：只有此时才允许按存活集清理关联快照。 */
  authoritative?: true;
  /** 存档存在但读取/解析失败：调用方不得据此清理任何关联数据。 */
  loadError?: true;
}

export class RaceRepository {
  /** 读到更高版本文件后置位：此后 save 一律拒写，避免旧版程序把新版数据冲掉。 */
  private readOnly = false;
  /** 若绕过启动期迁移直载时触发了审计条目纠偏，首次回写前先留 `.v<N>.bak` 备份（旧文件永不静默改写）。 */
  private pendingAuditReconcileBackup?: string;

  constructor(
    private readonly file: () => string,
    private readonly fallbackEngine: (role: string) => EngineId,
  ) {}

  load(aliveSessionIds: ReadonlySet<string>): LoadedRaces {
    const file = this.file();
    try {
      const raw = readRaceFileRaw(file);
      if (raw === undefined) return { groups: [], needsWrite: false };
      const parsed = parseRacesFile(JSON.parse(raw));
      if (!parsed.ok) {
        this.readOnly = true;
        log.error('race', 'load races.json refused', { reason: parsed.reason });
        return { groups: [], needsWrite: false, loadError: true };
      }
      let rolesChanged = false;
      let auditsChanged = false;
      let schemaChanged = false;
      const normalized = parsed.races.map((raw) => {
        const r = normalizeLoadedRoles(raw.roles, this.fallbackEngine);
        rolesChanged ||= r.changed;
        const withRoles = r.changed ? { ...raw, roles: r.roles } : raw;
        const a = reconcileLoadedAudits(withRoles);
        auditsChanged ||= a.changed;
        const v6 = migrateRaceRecordV5ToV6(a.group as unknown as Record<string, unknown>);
        schemaChanged ||= v6.changed;
        const rec = v6.record as unknown as RaceGroup;
        // 兼容升级前已在跑的旧存档：仅在持久化载入期把既有 *StartedFor 回填为 *AcceptedFor，
        // 避免升级重启后误判为未受理而重发整份方案/修复清单。
        if (rec.buildingStartedFor && rec.buildingAcceptedFor === undefined) {
          rec.buildingAcceptedFor = rec.buildingStartedFor;
        }
        if (rec.repairHistory?.length) {
          for (const entry of rec.repairHistory) {
            if (entry.builderStartedFor && entry.builderAcceptedFor === undefined) {
              entry.builderAcceptedFor = entry.builderStartedFor;
            }
          }
        }
        return rec;
      });
      const groups = reconcileLoaded(normalized, aliveSessionIds);
      const needsBackup = auditsChanged || schemaChanged || parsed.version < RACES_FILE_VERSION;
      this.pendingAuditReconcileBackup = needsBackup ? `${file}.v${parsed.version}.bak` : undefined;
      return {
        groups,
        needsWrite: rolesChanged || auditsChanged || schemaChanged || parsed.version < RACES_FILE_VERSION,
        authoritative: true,
      };
    } catch (err) {
      // 读取/解析失败都禁止后续覆盖：空内存兜底绝不能冲掉历史赛马。
      this.readOnly = true;
      log.error('race', 'load races.json failed', undefined, err);
      return { groups: [], needsWrite: false, loadError: true };
    }
  }

  save(groups: RaceGroup[]): void {
    const file = this.file();
    if (this.readOnly) {
      log.warn('race', 'save skipped: races.json written by a newer version', { file });
      return;
    }
    try {
      const backup = this.pendingAuditReconcileBackup;
      if (backup) {
        backupRaceFileOnce(file, backup);
        this.pendingAuditReconcileBackup = undefined;
      }
      writeJsonAtomicSync(file, serializeRaces(groups));
    } catch (err) {
      reportPersistError('race', file, err);
    }
  }
}
