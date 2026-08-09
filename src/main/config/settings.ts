/**
 * App settings — persisted under userData/settings.json. 自「配置只读 +
 * 路由开关」改版后不再存储任何供应商/密钥：模型端点的唯一真源是
 * CLI 自己的配置文件（~/.kimi-code、~/.codex，只读），这里只保留
 * UI 偏好与每引擎的路由开关。
 */

import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AppSettings, ContextFallbackRule, EngineDefaults, EngineId } from '@shared/types';
import { sanitizeManagedSkillEntries, sanitizeMcpServerEntries } from '@shared/extensionRegistry';
import { sanitizeFsGuardRules } from '@shared/fsGuard';
import { log } from '../log/logger';

const ENGINE_IDS: EngineId[] = ['codex', 'opencode', 'kimi', 'omp', 'antigravity', 'claude'];

/** 引擎顺序消毒：剔非法 id + 去重 + 把缺失引擎补到末尾（新版本
 *  加引擎后老配置自动补全，不会掉项）。 */
function sanitizeEngineOrder(raw: unknown): EngineId[] {
  const stored = Array.isArray(raw)
    ? raw.filter((x): x is EngineId => ENGINE_IDS.includes(x as EngineId))
    : [];
  return [...new Set([...stored, ...ENGINE_IDS])];
}

/** 每引擎新会话默认消毒：只留合法引擎与非空字段，空对象不落盘。 */
function sanitizeEngineDefaults(raw: unknown): Partial<Record<EngineId, EngineDefaults>> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: Partial<Record<EngineId, EngineDefaults>> = {};
  for (const id of ENGINE_IDS) {
    const e = src[id];
    if (!e || typeof e !== 'object') continue;
    const entry = e as Record<string, unknown>;
    const d: EngineDefaults = {};
    if (typeof entry.modelId === 'string' && entry.modelId.trim()) d.modelId = entry.modelId.trim();
    if (typeof entry.effort === 'string' && entry.effort.trim()) d.effort = entry.effort.trim();
    if (d.modelId || d.effort) out[id] = d;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 注册表（mcpServers/skills）非法条目丢弃计数 —— settings.json 可被手编，
 *  migrate()/set() 逐条校验丢弃后在此累计，供设置页 UI 计数提示。 */
const registryDropped = { mcp: 0, skills: 0 };

/** 注册表非法条目丢弃计数（启动 migrate + set 通道累计；IPC 经此取数）。 */
export function registryDroppedCount(): { mcp: number; skills: number } {
  return { ...registryDropped };
}

/** mcpServers 注册表消毒：与 validateMcpEntry 逐条校验，非法丢弃 + warn。 */
function sanitizeMcpServers(raw: unknown): AppSettings['mcpServers'] {
  if (raw === undefined) return DEFAULTS.mcpServers;
  if (!Array.isArray(raw)) {
    registryDropped.mcp += 1;
    log.warn('settings', 'mcpServers 字段非法（非数组），已回退为空注册表', {});
    return DEFAULTS.mcpServers;
  }
  const { entries, dropped } = sanitizeMcpServerEntries(raw);
  if (dropped > 0) {
    registryDropped.mcp += dropped;
    log.warn('settings', 'mcpServers 注册表存在非法条目，已丢弃', { dropped });
  }
  return entries;
}

/** skills 注册表消毒：同 MCP 一套（逐条校验，非法丢弃 + warn）。 */
function sanitizeSkills(raw: unknown): AppSettings['skills'] {
  if (raw === undefined) return DEFAULTS.skills;
  if (!Array.isArray(raw)) {
    registryDropped.skills += 1;
    log.warn('settings', 'skills 字段非法（非数组），已回退为空注册表', {});
    return DEFAULTS.skills;
  }
  const { entries, dropped } = sanitizeManagedSkillEntries(raw);
  if (dropped > 0) {
    registryDropped.skills += dropped;
    log.warn('settings', 'skills 注册表存在非法条目，已丢弃', { dropped });
  }
  return entries;
}

const DEFAULTS: AppSettings = {
  themeMode: 'light',
  language: 'zh',
  defaultPermissionMode: 'default',
  sendKey: 'enter',
  autoCompactRatio: 90,
  contextFallbackRules: [{ match: 'k3 256k', to: 'k3' }],
  notifications: { taskComplete: true, question: true, error: true },
  titleGen: { mode: 'program', baseUrl: '', apiKey: '', model: '' },
  workspaces: [],
  routing: { kimi: false, codex: false },
  opencodeHiddenModels: [],
  ompHiddenModels: [],
  antigravityDefaultModel: '',
  antigravityHiddenModels: [],
  antigravityAutoSwitch: false,
  antigravityQuotaThreshold5h: 15,
  antigravityQuotaThreshold7d: 5,
  engineOrder: [...ENGINE_IDS],
  engineTurnTimeoutMin: 30,
  kimiPreferKap: true,
  workspaceAutoTrust: false,
  browserUse: false,
  computerUse: false,
  computerUseFocusGuard: true,
  browserNavWhitelist: [],
  fsGuard: [],
  mcpServers: [],
  skills: [],
  mcpManager: true,
  skillManager: true,
  race: {
    enableRacerC: false,
    defaultPreJudgeMode: 'off',
    roles: {
      racerA: { engine: 'codex', modelId: '', effort: '' },
      racerB: { engine: 'kimi', modelId: '', effort: '' },
      racerC: { engine: 'opencode', modelId: '', effort: '' },
      judge: { engine: 'codex', modelId: '', effort: '' },
      builder: { engine: 'codex', modelId: '', effort: '' },
      auditor: { engine: 'codex', modelId: '', effort: '' },
      preJudge: { engine: 'codex', modelId: '', effort: '' },
    },
  },
};

/** 0–100 百分比取整消毒；非数值返回 undefined，由调用侧决定回退。 */
function pct(v: unknown): number | undefined {
  return typeof v === 'number' ? Math.max(0, Math.min(100, Math.round(v))) : undefined;
}

/** 0–720 分钟取整消毒；非数值返回 undefined，由调用侧决定回退。 */
function timeoutMin(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(720, Math.round(v))) : undefined;
}

/** Backfill fields added over time; silently drop the legacy provider
 *  store (pre-routing builds kept providers/keys in settings.json). */
function migrate(stored: Record<string, unknown>): AppSettings {
  const s = stored as Partial<AppSettings> & {
    providers?: unknown;
    defaultModelId?: unknown;
    theme?: 'notion' | 'light' | 'dark';
    /** 旧版单一切号阈值 — 拆 5h/7d 双阈值前的字段，迁移时双窗同值回填保持旧行为。 */
    antigravityQuotaThreshold?: unknown;
    /** 旧版 claude 专属看门狗键 — 正名全引擎 engineTurnTimeoutMin 前的字段。 */
    claudeTurnTimeoutMin?: unknown;
  };
  return {
    themeMode: s.themeMode ?? (s.theme === 'dark' ? 'dark' : DEFAULTS.themeMode),
    language: s.language ?? DEFAULTS.language,
    // 旧值 'plan'（单枚举时代）归一为 default —— plan 已拆为会话级独立开关。
    defaultPermissionMode:
      (s.defaultPermissionMode as string) === 'plan'
        ? DEFAULTS.defaultPermissionMode
        : (s.defaultPermissionMode ?? DEFAULTS.defaultPermissionMode),
    sendKey: s.sendKey ?? DEFAULTS.sendKey,
    autoCompactRatio:
      typeof s.autoCompactRatio === 'number' ? Math.max(0, Math.min(100, s.autoCompactRatio)) : DEFAULTS.autoCompactRatio,
    // 存过则以用户的为准（含故意清空），仅剔除缺字段/空白的脏行；
    // 老版本没存过才回填内置 k3 规则。
    contextFallbackRules: Array.isArray(s.contextFallbackRules)
      ? s.contextFallbackRules
          .filter((r): r is ContextFallbackRule => !!r && typeof r.match === 'string' && typeof r.to === 'string')
          .map((r) => ({ match: r.match.trim(), to: r.to.trim() }))
          .filter((r) => r.match && r.to)
      : DEFAULTS.contextFallbackRules,
    notifications: { ...DEFAULTS.notifications, ...(s.notifications ?? {}) },
    titleGen: { ...DEFAULTS.titleGen, ...(s.titleGen ?? {}) },
    workspaces: s.workspaces ?? [],
    routing: { ...DEFAULTS.routing, ...(s.routing ?? {}) },
    opencodeHiddenModels: Array.isArray(s.opencodeHiddenModels)
      ? s.opencodeHiddenModels.filter((x): x is string => typeof x === 'string')
      : [],
    ompHiddenModels: Array.isArray(s.ompHiddenModels)
      ? s.ompHiddenModels.filter((x): x is string => typeof x === 'string')
      : [],
    antigravityDefaultModel:
      typeof s.antigravityDefaultModel === 'string' ? s.antigravityDefaultModel : DEFAULTS.antigravityDefaultModel,
    antigravityHiddenModels: Array.isArray(s.antigravityHiddenModels)
      ? s.antigravityHiddenModels.filter((x): x is string => typeof x === 'string')
      : [],
    antigravityAutoSwitch: typeof s.antigravityAutoSwitch === 'boolean' ? s.antigravityAutoSwitch : DEFAULTS.antigravityAutoSwitch,
    // 旧版单阈值迁移：新字段缺失时用旧值同时回填两窗（行为与旧版完全一致）。
    antigravityQuotaThreshold5h:
      pct(s.antigravityQuotaThreshold5h) ?? pct(s.antigravityQuotaThreshold) ?? DEFAULTS.antigravityQuotaThreshold5h,
    antigravityQuotaThreshold7d:
      pct(s.antigravityQuotaThreshold7d) ?? pct(s.antigravityQuotaThreshold) ?? DEFAULTS.antigravityQuotaThreshold7d,
    engineOrder: sanitizeEngineOrder(s.engineOrder),
    claudeMcpConfig: typeof s.claudeMcpConfig === 'string' ? s.claudeMcpConfig : DEFAULTS.claudeMcpConfig,
    claudeCliPath: typeof s.claudeCliPath === 'string' ? s.claudeCliPath : DEFAULTS.claudeCliPath,
    // 活性看门狗分钟数（全引擎）：0–720 取整；0 = 关闭（超长无人值守任务显式放手）。
    engineTurnTimeoutMin: timeoutMin(s.engineTurnTimeoutMin) ?? timeoutMin(s.claudeTurnTimeoutMin) ?? DEFAULTS.engineTurnTimeoutMin,
    kimiPreferKap: typeof s.kimiPreferKap === 'boolean' ? s.kimiPreferKap : DEFAULTS.kimiPreferKap,
    workspaceAutoTrust: typeof s.workspaceAutoTrust === 'boolean' ? s.workspaceAutoTrust : DEFAULTS.workspaceAutoTrust,
    browserUse: typeof s.browserUse === 'boolean' ? s.browserUse : DEFAULTS.browserUse,
    computerUse: typeof s.computerUse === 'boolean' ? s.computerUse : DEFAULTS.computerUse,
    computerUseFocusGuard:
      typeof s.computerUseFocusGuard === 'boolean' ? s.computerUseFocusGuard : DEFAULTS.computerUseFocusGuard,
    browserNavWhitelist: Array.isArray(s.browserNavWhitelist)
      ? s.browserNavWhitelist.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().toLowerCase())
      : [],
    fsGuard: sanitizeFsGuardRules(s.fsGuard),
    mcpServers: sanitizeMcpServers(s.mcpServers),
    skills: sanitizeSkills(s.skills),
    mcpManager: typeof s.mcpManager === 'boolean' ? s.mcpManager : DEFAULTS.mcpManager,
    skillManager: typeof s.skillManager === 'boolean' ? s.skillManager : DEFAULTS.skillManager,
    race: {
      enableRacerC: s.race?.enableRacerC ?? DEFAULTS.race.enableRacerC,
      defaultPreJudgeMode: s.race?.defaultPreJudgeMode ?? DEFAULTS.race.defaultPreJudgeMode,
      defaultDesignateStrategy: s.race?.defaultDesignateStrategy,
      roles: { ...DEFAULTS.race.roles, ...(s.race?.roles ?? {}) },
    },
    engineDefaults: sanitizeEngineDefaults(s.engineDefaults),
  };
}

export class SettingsStore {
  private cached: AppSettings | undefined;

  constructor(private readonly dir = app.getPath('userData')) {}

  private get file(): string {
    return join(this.dir, 'settings.json');
  }

  get(): AppSettings {
    if (this.cached) return this.cached;
    let settings = { ...DEFAULTS };
    if (existsSync(this.file)) {
      try {
        // BOM 容忍：外部工具（如 PowerShell）重写过的文件可能带 UTF-8 BOM。
        const raw = readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
        settings = migrate(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        log.error('settings', 'failed to read settings.json, using defaults', { file: this.file }, err);
      }
    }
    this.cached = settings;
    return settings;
  }

  set(patch: Partial<AppSettings>): AppSettings {
    // 注册表字段走与 migrate 同一套逐条校验（set 通道同样可能收到非法条目）。
    const clean: Partial<AppSettings> = { ...patch };
    if (patch.mcpServers !== undefined) clean.mcpServers = sanitizeMcpServers(patch.mcpServers);
    if (patch.skills !== undefined) clean.skills = sanitizeSkills(patch.skills);
    const next = { ...this.get(), ...clean };
    this.persist(next);
    this.cached = next;
    return next;
  }

  /** 注册表非法条目丢弃计数（设置页 UI 计数提示用）。 */
  registryDropped(): { mcp: number; skills: number } {
    return registryDroppedCount();
  }

  private persist(settings: AppSettings): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file, JSON.stringify(settings, null, 2), 'utf8');
  }
}
