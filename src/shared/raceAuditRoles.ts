/**
 * raceAuditRoles — 赛马多角色独立审计（1~3 路只读槽位）的单一真源（纯逻辑，零平台依赖）。
 *
 * 依赖纪律（R2 / D12）：
 *  - 仅使用相对路径 import `./*`，严禁 `@shared/*`、DOM、React、Node 依赖；
 *  - 同时被主进程（编排/设置/RPC）、桌面渲染层、手机 PWA 消费，避免角色槽位、
 *    内置预设、模型绑定与公平截断汇总逻辑在各端分叉。
 */

import { MAX_AUDIT_ISSUES } from './raceAuditParser';
import { LEGACY_ENGINE_ID_OMP_RPC, normalizeEngineId, type EngineId } from './types';

export const AUDITOR_ROLES = ['auditor', 'auditor2', 'auditor3'] as const;
export type AuditorRole = (typeof AUDITOR_ROLES)[number];

export const MAX_AUDITORS = 3 as const;
export const MAX_CUSTOM_AUDIT_ROLE_PRESETS = 20 as const;
export const MAX_AUDIT_ROLE_PROMPT_CHARS = 4000 as const;
export const MAX_AUDIT_ROLE_NAME_CHARS = 40 as const;
export const MAX_AUDIT_ROLE_DESC_CHARS = 120 as const;

export const DEFAULT_BUILTIN_AUDIT_PRESET_ID = 'builtin:general' as const;

export function isAuditorRole(role: string): role is AuditorRole {
  return (AUDITOR_ROLES as readonly string[]).includes(role);
}

/** 固定 6 槽（`RACE_ROLES` 保持历史口径用于设置页与默认表）之外的运行时全角色表。 */
export const RACE_RUNTIME_ROLES = [
  'racerA',
  'racerB',
  'racerC',
  'judge',
  'builder',
  'auditor',
  'auditor2',
  'auditor3',
  'preJudge',
] as const;

export const STEERABLE_ROLES = ['builder', ...AUDITOR_ROLES] as const;
export type SteerableRole = (typeof STEERABLE_ROLES)[number];

export function isSteerableRole(role: string): role is SteerableRole {
  return (STEERABLE_ROLES as readonly string[]).includes(role);
}

export type AuditLang = 'zh' | 'en';

export interface BuiltinAuditRolePreset {
  id: string;
  builtin: true;
  name: Readonly<Record<AuditLang, string>>;
  description: Readonly<Record<AuditLang, string>>;
  focusPrompt: Readonly<Record<AuditLang, string>>;
}

/** 5 个内置中英双语审计角色预设（默认 `builtin:general` 同样向审计员注入其职责提示词）。 */
export const BUILTIN_AUDIT_ROLE_PRESETS: readonly BuiltinAuditRolePreset[] = [
  {
    id: 'builtin:general',
    builtin: true,
    name: { zh: '综合审计', en: 'General Audit' },
    description: {
      zh: '对照最终方案全盘核查需求落地、逻辑正确性与回归风险。',
      en: 'Check requirement coverage, correctness, and regressions against the plan.',
    },
    focusPrompt: {
      zh: '请以全盘视角审计，不偏废任一维度：①逐条核对最终方案的每项需求与验收标准是否真正落地，无遗漏、无私自偏离、无越出方案的无关改动；②沿实际调用链核对核心逻辑正确；③检查是否破坏既有功能与调用方行为；④方案要求的测试/验证是否已补齐。发现严重的安全或数据丢失风险同样列为必改。',
      en: 'Audit holistically without neglecting any dimension: (1) check every requirement and acceptance criterion in the final plan is truly implemented — nothing missing, no unauthorized deviation, no out-of-scope edits; (2) verify core logic along the real call chain; (3) check existing features and caller behavior are not broken; (4) confirm tests/verification required by the plan were added. Serious security or data-loss risks are also must-fix.',
    },
  },
  {
    id: 'builtin:logic',
    builtin: true,
    name: { zh: '逻辑与方案', en: 'Logic & Plan' },
    description: {
      zh: '核查方案落地一致性、分支与状态流转、数据不变量。',
      en: 'Check plan fidelity, branches, state transitions, and data invariants.',
    },
    focusPrompt: {
      zh: '本路专注「做得对不对」：沿改动涉及的真实调用链（不止看 diff 行）核对——方案每项需求与验收标准是否落地，有无私自偏离、偷换实现或夸大完成；条件分支、早退与默认值是否正确；状态机流转与异步时序下状态是否一致；数据不变量、持久化与内存/界面状态是否同步。必改项须给出会产生错误结果的具体输入或执行序列。其他维度若发现严重问题也应列出。',
      en: 'This lane focuses on "is it correct": trace the real call chain touched by the change (not just diff lines) — is every requirement and acceptance criterion implemented, with no unauthorized deviation, substituted approach, or overstated completion; are branches, early returns, and defaults correct; do state-machine transitions and async ordering keep state consistent; are data invariants, persistence, and in-memory/UI state kept in sync. Each must-fix needs a concrete input or execution sequence producing a wrong result. Also report serious issues found in other dimensions.',
    },
  },
  {
    id: 'builtin:edge',
    builtin: true,
    name: { zh: '边界与回归', en: 'Edge & Regression' },
    description: {
      zh: '用反例专查空值、异常/取消路径、旧数据兼容与既有功能回归。',
      en: 'Counterexample-driven checks of empty inputs, failure/cancel paths, compatibility, and regressions.',
    },
    focusPrompt: {
      zh: '本路专注「极端情况下会不会坏」：对每个新增/改动的入口主动构造反例——空值/空集合/缺字段、越界与超长、重复调用与并发重入；失败、超时、取消与重试路径是否正确清理资源和状态；旧版持久化数据、旧客户端与跨端协议是否兼容；既有调用方与默认行为是否被悄悄改变；这些路径是否有测试覆盖。必改项须附可复现的具体反例。其他维度若发现严重问题也应列出。',
      en: 'This lane focuses on "does it break at the edges": actively construct counterexamples for every new/changed entry point — null/empty/missing fields, out-of-range and oversized input, repeated calls and concurrent re-entry; do failure, timeout, cancel, and retry paths clean up resources and state; are legacy persisted data, older clients, and cross-client protocols still compatible; has existing caller or default behavior silently changed; are these paths covered by tests. Each must-fix needs a reproducible concrete counterexample. Also report serious issues found in other dimensions.',
    },
  },
  {
    id: 'builtin:security',
    builtin: true,
    name: { zh: '安全与权限', en: 'Security & Auth' },
    description: {
      zh: '追踪外部输入到敏感操作，查注入、越权、护栏绕过与敏感信息泄露。',
      en: 'Trace untrusted input to sensitive operations: injection, authz gaps, guardrail bypass, leaks.',
    },
    focusPrompt: {
      zh: '本路专注信任边界：找出改动涉及的所有外部可控输入（用户输入、IPC/RPC 参数、网络/远端数据、文件路径、模型输出），追踪其是否未经校验流入敏感操作——命令/子进程执行与参数拼接、路径穿越与任意文件读写、各类注入、缺失鉴权或越权、只读/审批护栏被绕过；并检查密钥、令牌、用户正文等敏感数据是否写入日志、落盘或外发。能给出具体攻击路径的才列为必改，理论风险放入建议。其他维度若发现严重问题也应列出。',
      en: 'This lane focuses on trust boundaries: identify every externally controllable input touched by the change (user input, IPC/RPC params, network/remote data, file paths, model output) and trace whether it reaches sensitive operations unvalidated — command/subprocess execution and argument building, path traversal and arbitrary file read/write, injection of any kind, missing authorization or privilege escalation, bypass of read-only/approval guardrails; also check whether secrets, tokens, or user content are written to logs, disk, or sent out. Only issues with a concrete attack path are must-fix; theoretical risks go to suggestions. Also report serious issues found in other dimensions.',
    },
  },
  {
    id: 'builtin:architecture',
    builtin: true,
    name: { zh: '架构与规范', en: 'Architecture & Standards' },
    description: {
      zh: '对照仓库明文规范检查模块边界、复用、改动范围与可维护性。',
      en: 'Check boundaries, reuse, change scope, and maintainability against repo conventions.',
    },
    focusPrompt: {
      zh: '本路专注可维护性与仓库规范：先阅读仓库约定（如 AGENTS.md 及相关规范文档），再核查改动是否违背模块边界与分层、引入循环依赖或跨端依赖泄漏；是否重复实现已有公共件；是否越出方案范围做无关重构、顺手格式化或留下死代码/调试残留；类型是否有 any/忽略注释等绕过，错误处理是否明确、不吞错。仅违反明文规范或方案要求的列为必改，纯风格偏好放入建议。其他维度若发现严重问题也应列出。',
      en: 'This lane focuses on maintainability and repository conventions: first read the repo rules (e.g., AGENTS.md and related docs), then check whether the change violates module boundaries or layering, introduces circular or cross-platform dependency leaks; reimplements existing shared utilities; makes unrelated refactors, drive-by formatting, or leaves dead/debug code beyond the plan scope; bypasses typing (any, ignore comments) or swallows errors. Only violations of written conventions or plan requirements are must-fix; pure style preferences go to suggestions. Also report serious issues found in other dimensions.',
    },
  },
] as const;

export const BUILTIN_AUDIT_ROLE_PRESET_MAP: ReadonlyMap<string, BuiltinAuditRolePreset> = new Map(
  BUILTIN_AUDIT_ROLE_PRESETS.map((p) => [p.id, p]),
);

/**
 * 持久化在 `AppSettings.race.auditRolePresets` 中的审计角色预设条目。
 * 内置预设仅存用户覆写字段：文案覆写（name/description/focusPrompt）与模型绑定
 * （defaultEngine/defaultModelId/defaultEffort）严格分离，确保改模型不冻结当前语言文案，
 * 且「恢复默认」仅清空文案覆写而不丢失模型绑定。
 */
export interface RaceAuditRolePreset {
  id: string;
  builtin?: boolean;
  name?: string;
  description?: string;
  focusPrompt?: string;
  defaultEngine?: EngineId;
  defaultModelId?: string;
  defaultEffort?: string;
}

/** 面向 UI 展示与编辑的完整解析预设（内置双语默认值已合并用户覆写）。 */
export interface ResolvedAuditRolePreset {
  id: string;
  builtin: boolean;
  /** 是否存在文案覆写（用于「恢复默认」按钮启用态）。 */
  hasCopyOverride: boolean;
  name: string;
  description: string;
  focusPrompt: string;
  defaultEngine?: EngineId;
  defaultModelId?: string;
  defaultEffort?: string;
}

/** 单场赛马内冻结的审计角色人设绑定（独立于 `RaceRoleConfig`，调模型不会冲掉角色元数据）。 */
export interface RaceAuditRoleBinding {
  presetId: string;
  /** 重复预设时的 1 基序号（仅用于展示消歧，产物标识恒按槽位 `AuditorRole`）。 */
  ordinal?: number;
  /** 自定义或用户改过名的内置预设的冻结展示名；未改过名的内置预设留空以便展示层随语言解析。 */
  customName?: string;
  /** 冻结的专注提示词快照（执行层恒读此字段，改全局预设不影响历史/在跑赛马）。 */
  focusPrompt: string;
  /** true 表示文案来自未改写内置预设（展示层实时按当前语言取 `BUILTIN_AUDIT_ROLE_PRESETS`）。 */
  isBuiltinText?: boolean;
  /** 创建时捕获的兜底展示名（自定义预设被删除后仍能正常回显）。 */
  displayName?: string;
}

export type RaceAuditSlotFaultKind = 'failed' | 'stalled' | 'stopped' | 'no-verdict';

/** 持久化单槽位故障账本（供 `raceCommandAllowed` 纯判定 `eliminateAuditor` 与滞留横幅使用）。 */
export interface RaceAuditSlotFault {
  kind: RaceAuditSlotFaultKind;
  message: string;
  at: number;
}

/** 单个审计槽位的结论（挂在 `RaceAuditResult.subAudits` 下）。 */
export interface RaceSubAuditResult {
  role: AuditorRole;
  presetId?: string;
  label?: string;
  passed: boolean;
  issues: string[];
  issuesTruncated?: boolean;
  body?: string;
  fault?: RaceAuditSlotFault;
}

/** 远程/视图层摘要版子审计结果（剥离正文，保留 `hasBody`）。 */
export interface RaceSubAuditSummary {
  role: AuditorRole;
  presetId?: string;
  label?: string;
  passed: boolean;
  issues: string[];
  issuesTruncated?: boolean;
  hasBody: boolean;
  fault?: RaceAuditSlotFault;
}

/** 持久化在 `RaceGroup.pendingSubAudits` 的当轮已完成子审计（绑定 diff 摘要哈希，供重启续跑校验）。 */
export interface RacePendingSubAudit extends RaceSubAuditResult {
  digestHash: string;
  /** 本槽位结构化判决块声明已核验的外部路径（仅驻留主进程屏障，汇总剥离不进远端）。 */
  verifiedExternalPaths?: string[];
}

export function isBuiltinAuditPresetId(id: string | undefined): boolean {
  return Boolean(id && BUILTIN_AUDIT_ROLE_PRESET_MAP.has(id));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function clampTrimmed(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, max);
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 按配置键列出存在的所有审计槽位（含已移除槽位，顺序固定 `auditor / auditor2 / auditor3`）。 */
export function configuredAuditorRoles(
  roles: { auditor?: unknown; auditor2?: unknown; auditor3?: unknown } | undefined,
): AuditorRole[] {
  if (!roles) return [];
  return AUDITOR_ROLES.filter((role) => Boolean(roles[role]));
}

/** 按当前赛马列出仍在场（未移除）的审计槽位（支持 0..3，为后续无审计流程拆分留好结构）。 */
export function activeAuditorRoles(g: {
  roles: { auditor?: unknown; auditor2?: unknown; auditor3?: unknown };
  eliminatedAuditors?: readonly string[];
}): AuditorRole[] {
  const removed = g.eliminatedAuditors;
  return AUDITOR_ROLES.filter((role) => Boolean(g.roles[role]) && !removed?.includes(role));
}

/** 单条预设模型绑定消毒（与 `sanitizePersistedRaceRoles` 同口径：引擎非法或降级时清模型/思考深度）。 */
function sanitizePresetModelBinding(
  raw: Record<string, unknown>,
  hooks?: { onLegacyMigrated?: (id: string) => void; onUnknownEngine?: (id: string, rawEngine: string) => void },
  id = '',
): Pick<RaceAuditRolePreset, 'defaultEngine' | 'defaultModelId' | 'defaultEffort'> {
  const out: Pick<RaceAuditRolePreset, 'defaultEngine' | 'defaultModelId' | 'defaultEffort'> = {};
  if (raw.defaultEngine === undefined || raw.defaultEngine === null || raw.defaultEngine === '') {
    return out;
  }
  const normalized = normalizeEngineId(raw.defaultEngine);
  if (!normalized) {
    hooks?.onUnknownEngine?.(id, typeof raw.defaultEngine === 'string' ? raw.defaultEngine : typeof raw.defaultEngine);
    return out;
  }
  if (raw.defaultEngine === LEGACY_ENGINE_ID_OMP_RPC) {
    hooks?.onLegacyMigrated?.(id);
  }
  out.defaultEngine = normalized;
  const modelId = clampTrimmed(raw.defaultModelId, 200);
  if (modelId) out.defaultModelId = modelId;
  const effort = clampTrimmed(raw.defaultEffort, 64);
  if (effort) out.defaultEffort = effort;
  return out;
}

/** 预设是否可用于赛马：内置预设清空即回落默认文案、始终可用；自定义预设须同时有标题与专注提示词。 */
export function isAuditRolePresetComplete(
  preset: Pick<RaceAuditRolePreset, 'id' | 'builtin' | 'name' | 'focusPrompt'>,
): boolean {
  if (preset.builtin || isBuiltinAuditPresetId(preset.id)) return true;
  return Boolean(preset.name?.trim() && preset.focusPrompt?.trim());
}

/** 展示用名称：空名称的自定义预设统一显示兜底文案。 */
export function auditRolePresetDisplayName(
  preset: Pick<ResolvedAuditRolePreset, 'name'> | undefined,
  unnamedLabel: string,
  fallbackId = '',
): string {
  if (!preset) return fallbackId;
  return preset.name.trim() || unnamedLabel;
}

/** 构造审计预设下拉项（禁用未选中的待补全项与重复项，统一追加「待补全」标注）。 */
export function buildAuditRolePresetOptions(
  presets: readonly ResolvedAuditRolePreset[],
  opts: {
    currentId: string;
    unnamedLabel: string;
    incompleteBadge: string;
    disabledIds?: readonly string[];
  },
): Array<{ value: string; label: string; description: string; disabled: boolean; incomplete: boolean }> {
  const dupSet = opts.disabledIds?.length ? new Set(opts.disabledIds) : null;
  return presets.map((p) => {
    const incomplete = !isAuditRolePresetComplete(p);
    const baseName = p.name.trim() || opts.unnamedLabel;
    return {
      value: p.id,
      label: incomplete ? `${baseName} (${opts.incompleteBadge})` : baseName,
      description: p.description,
      disabled: Boolean(dupSet?.has(p.id) && p.id !== opts.currentId) || (incomplete && p.id !== opts.currentId),
      incomplete,
    };
  });
}

/** 构造单槽位审计预设选择器的展示模型（双端共用，防各处重复计算禁用与待补全态）。 */
export function buildAuditRolePickerState(
  presets: readonly ResolvedAuditRolePreset[],
  currentId: string,
  opts: {
    unnamedLabel: string;
    incompleteBadge: string;
    displayName?: string;
    disabledIds?: readonly string[];
  },
): {
  value: string;
  label: string;
  incomplete: boolean;
  options: Array<{ value: string; label: string; description: string; disabled: boolean; incomplete: boolean }>;
} {
  const current = presets.find((p) => p.id === currentId);
  const baseName = auditRolePresetDisplayName(current, opts.unnamedLabel, currentId);
  return {
    value: currentId,
    label: opts.displayName ?? baseName,
    incomplete: Boolean(current && !isAuditRolePresetComplete(current)),
    options: buildAuditRolePresetOptions(presets, {
      currentId,
      unnamedLabel: opts.unnamedLabel,
      incompleteBadge: opts.incompleteBadge,
      disabledIds: opts.disabledIds,
    }),
  };
}

/** 是否允许将槽位切换到目标预设（保留当前已选中项；切到其他预设须已补全）。 */
export function canPickAuditRolePreset(
  presets: readonly ResolvedAuditRolePreset[],
  currentId: string,
  nextId: string,
): boolean {
  if (nextId === currentId) return true;
  const target = presets.find((p) => p.id === nextId);
  return !target || isAuditRolePresetComplete(target);
}

/** 落盘/迁移期消毒 `auditRolePresets`（内置仅保留合法覆写项；自定义最多 20 条，允许暂存空白/待补全项，非法 ID 丢弃）。 */
export function sanitizeAuditRolePresets(
  rawPresets: unknown,
  hooks?: {
    onLegacyMigrated?: (id: string) => void;
    onUnknownEngine?: (id: string, rawEngine: string) => void;
  },
): RaceAuditRolePreset[] {
  if (!Array.isArray(rawPresets)) return [];
  const seen = new Set<string>();
  const out: RaceAuditRolePreset[] = [];
  let customCount = 0;

  for (const item of rawPresets) {
    if (!isRecord(item)) continue;
    const id = clampTrimmed(item.id, 80);
    if (!id || seen.has(id)) continue;
    const isBuiltin = BUILTIN_AUDIT_ROLE_PRESET_MAP.has(id);
    const model = sanitizePresetModelBinding(item, hooks, id);
    const name = clampTrimmed(item.name, MAX_AUDIT_ROLE_NAME_CHARS);
    const description = clampTrimmed(item.description, MAX_AUDIT_ROLE_DESC_CHARS);
    const focusPrompt = clampTrimmed(item.focusPrompt, MAX_AUDIT_ROLE_PROMPT_CHARS);

    if (isBuiltin) {
      // 内置预设全字段皆空时无需落盘覆写壳（保留空条目仅用于标识迁移已完成：`builtin:general`）。
      const entry: RaceAuditRolePreset = {
        id,
        builtin: true,
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(focusPrompt !== undefined ? { focusPrompt } : {}),
        ...model,
      };
      seen.add(id);
      out.push(entry);
      continue;
    }

    if (customCount >= MAX_CUSTOM_AUDIT_ROLE_PRESETS) continue;
    customCount++;
    seen.add(id);
    out.push({
      id,
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(focusPrompt !== undefined ? { focusPrompt } : {}),
      ...model,
    });
  }
  return out;
}

/** 仅清除内置预设文案覆写，完整保留用户的模型绑定。 */
export function resetBuiltinAuditRolePresetCopy(preset: RaceAuditRolePreset): RaceAuditRolePreset {
  const next: RaceAuditRolePreset = {
    id: preset.id,
    ...(preset.builtin ? { builtin: true } : {}),
    ...(preset.defaultEngine ? { defaultEngine: preset.defaultEngine } : {}),
    ...(preset.defaultModelId ? { defaultModelId: preset.defaultModelId } : {}),
    ...(preset.defaultEffort ? { defaultEffort: preset.defaultEffort } : {}),
  };
  return next;
}

/** 合并内置双语默认值与用户覆写/自定义预设，产出供 UI 使用的有序列表。 */
export function resolveEffectiveAuditRolePresets(
  rawPresets: readonly RaceAuditRolePreset[] | undefined,
  lang: AuditLang,
): ResolvedAuditRolePreset[] {
  const overrides = new Map<string, RaceAuditRolePreset>();
  const customs: ResolvedAuditRolePreset[] = [];
  for (const p of rawPresets ?? []) {
    if (BUILTIN_AUDIT_ROLE_PRESET_MAP.has(p.id)) {
      overrides.set(p.id, p);
    } else {
      customs.push({
        id: p.id,
        builtin: false,
        hasCopyOverride: false,
        name: p.name ?? '',
        description: p.description ?? '',
        focusPrompt: p.focusPrompt ?? '',
        ...(p.defaultEngine ? { defaultEngine: p.defaultEngine } : {}),
        ...(p.defaultModelId ? { defaultModelId: p.defaultModelId } : {}),
        ...(p.defaultEffort ? { defaultEffort: p.defaultEffort } : {}),
      });
    }
  }
  const builtins: ResolvedAuditRolePreset[] = BUILTIN_AUDIT_ROLE_PRESETS.map((b) => {
    const ov = overrides.get(b.id);
    const hasCopyOverride = Boolean(
      ov?.name !== undefined || ov?.description !== undefined || ov?.focusPrompt !== undefined,
    );
    return {
      id: b.id,
      builtin: true,
      hasCopyOverride,
      name: ov?.name ?? b.name[lang],
      description: ov?.description ?? b.description[lang],
      focusPrompt: ov?.focusPrompt ?? b.focusPrompt[lang],
      ...(ov?.defaultEngine ? { defaultEngine: ov.defaultEngine } : {}),
      ...(ov?.defaultModelId ? { defaultModelId: ov.defaultModelId } : {}),
      ...(ov?.defaultEffort ? { defaultEffort: ov.defaultEffort } : {}),
    };
  });
  return [...builtins, ...customs];
}

/** 校验并归一预设 ID 列表（`defaultAuditorPresetIds` 禁重，发令面板允许重复）。 */
export function sanitizeAuditorPresetIds(
  raw: unknown,
  presets: readonly RaceAuditRolePreset[] | undefined,
  opts?: { allowDuplicates?: boolean; minCount?: number; maxCount?: number; fallbackToGeneral?: boolean },
): string[] {
  const allowDuplicates = opts?.allowDuplicates ?? false;
  const maxCount = opts?.maxCount ?? MAX_AUDITORS;
  const minCount = opts?.minCount ?? 1;
  const fallbackToGeneral = opts?.fallbackToGeneral ?? true;
  const customIds = new Set((presets ?? []).filter((p) => !BUILTIN_AUDIT_ROLE_PRESET_MAP.has(p.id)).map((p) => p.id));
  const out: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (!id) continue;
      if (!BUILTIN_AUDIT_ROLE_PRESET_MAP.has(id) && !customIds.has(id)) continue;
      if (!allowDuplicates && out.includes(id)) continue;
      out.push(id);
      if (out.length >= maxCount) break;
    }
  }
  if (out.length < minCount && fallbackToGeneral && out.length === 0) {
    out.push(DEFAULT_BUILTIN_AUDIT_PRESET_ID);
  }
  return out;
}

/**
 * 原子删除自定义审计角色预设（内置 ID 忽略删除），并同步从 `defaultAuditorPresetIds`
 * 与 `rememberedAuditorPresetIds` 摘除；仅在默认列表被删空时才回填 `builtin:general`。
 */
export function applyDeleteAuditRolePresets(
  current: {
    auditRolePresets?: readonly RaceAuditRolePreset[];
    defaultAuditorPresetIds?: readonly string[];
    rememberedAuditorPresetIds?: readonly string[];
  },
  deleteIds: readonly string[],
): {
  auditRolePresets: RaceAuditRolePreset[];
  defaultAuditorPresetIds: string[];
  rememberedAuditorPresetIds?: string[];
} {
  const deleteSet = new Set(deleteIds.filter((id) => !BUILTIN_AUDIT_ROLE_PRESET_MAP.has(id)));
  const nextPresets = (current.auditRolePresets ?? []).filter((p) => !deleteSet.has(p.id));
  const nextDefaults = sanitizeAuditorPresetIds(
    (current.defaultAuditorPresetIds ?? [DEFAULT_BUILTIN_AUDIT_PRESET_ID]).filter((id) => !deleteSet.has(id)),
    nextPresets,
    { allowDuplicates: false, minCount: 1, fallbackToGeneral: true },
  );
  const nextRememberedRaw = current.rememberedAuditorPresetIds?.filter((id) => !deleteSet.has(id));
  const nextRemembered = nextRememberedRaw?.length
    ? sanitizeAuditorPresetIds(nextRememberedRaw, nextPresets, {
        allowDuplicates: false,
        minCount: 0,
        fallbackToGeneral: false,
      })
    : undefined;
  return {
    auditRolePresets: nextPresets,
    defaultAuditorPresetIds: nextDefaults,
    ...(nextRemembered?.length ? { rememberedAuditorPresetIds: nextRemembered } : {}),
  };
}

/**
 * 一次性迁移：将旧版 `roles.auditor` 的模型默认迁入 `builtin:general` 覆写条目（不冻结文案）。
 * 以「`auditRolePresets` 中是否已存在 `id === 'builtin:general'` 条目」判定是否迁过，绝不持续双向同步。
 */
export function migrateAuditorDefaultToGeneralPreset(
  auditRolePresets: readonly RaceAuditRolePreset[] | undefined,
  auditorDefault: { engine?: EngineId; modelId?: string; effort?: string } | undefined,
): { auditRolePresets: RaceAuditRolePreset[]; migrated: boolean } {
  const existing = auditRolePresets ? [...auditRolePresets] : [];
  if (existing.some((p) => p.id === DEFAULT_BUILTIN_AUDIT_PRESET_ID)) {
    return { auditRolePresets: existing, migrated: false };
  }
  const normalizedEngine = auditorDefault?.engine ? normalizeEngineId(auditorDefault.engine) : undefined;
  const entry: RaceAuditRolePreset = {
    id: DEFAULT_BUILTIN_AUDIT_PRESET_ID,
    builtin: true,
    ...(normalizedEngine
      ? {
          defaultEngine: normalizedEngine,
          ...(auditorDefault?.modelId?.trim() ? { defaultModelId: auditorDefault.modelId.trim() } : {}),
          ...(auditorDefault?.effort?.trim() ? { defaultEffort: auditorDefault.effort.trim() } : {}),
        }
      : {}),
  };
  return { auditRolePresets: [entry, ...existing], migrated: true };
}

/** 根据预设绑定与底层 `roles.auditor` 兜底解析实际发令配置（切换不同引擎或已显式绑定引擎时绝不串联旧 `roles.auditor` 模型）。 */
export function resolveAuditorRoleConfig(
  preset: Pick<RaceAuditRolePreset, 'defaultEngine' | 'defaultModelId' | 'defaultEffort'> | undefined,
  fallback: { engine: EngineId; modelId: string; effort?: string },
): { engine: EngineId; modelId: string; effort?: string } {
  // 预设已显式绑定引擎时，缺省 defaultModelId/defaultEffort 表示该引擎默认模型/思考档，
  // 不得再回落到历史遗留的 roles.auditor 旧模型（否则选回引擎默认模型会反弹回旧值）。
  if (preset?.defaultEngine) {
    return {
      engine: preset.defaultEngine,
      modelId: preset.defaultModelId ?? '',
      ...(preset.defaultEffort ? { effort: preset.defaultEffort } : {}),
    };
  }
  const modelId = preset?.defaultModelId ?? fallback.modelId;
  const effort =
    preset?.defaultEffort !== undefined
      ? preset.defaultEffort
      : preset?.defaultModelId === undefined
        ? fallback.effort
        : undefined;
  return {
    engine: fallback.engine,
    modelId,
    ...(effort ? { effort } : {}),
  };
}

/**
 * 计算当前 `group.audit` 对应的审计轮次号（0 基）：
 * `repairing` 或复审 `auditing`（`repairRound > 0`）期间，`g.audit` 保存的是触发当前修复轮的上轮报告。
 */
export function currentAuditReportRound(race: { stage: string; repairRound: number }): number {
  if (race.repairRound > 0 && (race.stage === 'repairing' || race.stage === 'auditing')) {
    return race.repairRound - 1;
  }
  return Math.max(0, race.repairRound);
}

/** 构造单场赛马的冻结审计角色绑定快照。 */
export function buildAuditRoleBinding(
  presetId: string,
  presets: readonly RaceAuditRolePreset[] | undefined,
  lang: AuditLang,
  ordinal?: number,
): RaceAuditRoleBinding {
  const builtin = BUILTIN_AUDIT_ROLE_PRESET_MAP.get(presetId);
  const override = (presets ?? []).find((p) => p.id === presetId);
  if (builtin) {
    const hasCustomName = override?.name !== undefined;
    const isBuiltinText =
      override?.name === undefined && override?.description === undefined && override?.focusPrompt === undefined;
    // 内置预设（含默认 `builtin:general`）未覆写时一律注入当前语言的内置职责提示词。
    const focusPrompt = override?.focusPrompt !== undefined ? override.focusPrompt : builtin.focusPrompt[lang];
    return {
      presetId,
      ...(ordinal && ordinal > 1 ? { ordinal } : {}),
      ...(hasCustomName ? { customName: override!.name } : {}),
      focusPrompt,
      ...(isBuiltinText ? { isBuiltinText: true } : {}),
      displayName: override?.name ?? builtin.name[lang],
    };
  }
  const name = override?.name ?? presetId;
  return {
    presetId,
    ...(ordinal && ordinal > 1 ? { ordinal } : {}),
    customName: name,
    focusPrompt: override?.focusPrompt ?? '',
    displayName: name,
  };
}

/** 判断两个审计角色绑定是否等价（`updateRole` 据此决定是否因提示词/人设变更而退役重开会话）。 */
export function sameAuditRoleBinding(a?: RaceAuditRoleBinding, b?: RaceAuditRoleBinding): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.presetId === b.presetId &&
    (a.ordinal ?? 1) === (b.ordinal ?? 1) &&
    (a.customName ?? '') === (b.customName ?? '') &&
    a.focusPrompt === b.focusPrompt &&
    Boolean(a.isBuiltinText) === Boolean(b.isBuiltinText)
  );
}

/** 展示层解析审计角色名：未改写的内置预设随当前语言实时解析，自定义/已改写则使用冻结名。 */
export function resolveAuditRoleBaseName(
  binding: RaceAuditRoleBinding | undefined,
  lang: AuditLang,
  presets?: readonly RaceAuditRolePreset[],
  fallbackLabel?: string,
): string {
  const fallback = fallbackLabel ?? (lang === 'en' ? 'Auditor' : '审计');
  if (!binding) return fallback;
  const builtin = BUILTIN_AUDIT_ROLE_PRESET_MAP.get(binding.presetId);
  if (builtin && binding.isBuiltinText) {
    return builtin.name[lang];
  }
  if (binding.customName?.trim()) return binding.customName.trim();
  const preset = presets?.find((p) => p.id === binding.presetId);
  if (preset?.name?.trim()) return preset.name.trim();
  if (builtin) return builtin.name[lang];
  if (binding.displayName?.trim()) return binding.displayName.trim();
  return fallback;
}

/** 按指定槽位列表解析并消歧审计角色展示名（同类预设重复选中时自动追加 `#1 / #2 / #3`）。 */
export function resolveAuditRoleLabels(
  roles: readonly AuditorRole[],
  bindings: Partial<Record<AuditorRole, RaceAuditRoleBinding>> | undefined,
  lang: AuditLang,
  presets?: readonly RaceAuditRolePreset[],
): Record<AuditorRole, string> {
  const base: Partial<Record<AuditorRole, string>> = {};
  const counts = new Map<string, number>();
  for (const role of roles) {
    const slotNum = role === 'auditor' ? 1 : role === 'auditor2' ? 2 : 3;
    const fallback = lang === 'en' ? `Auditor ${slotNum}` : `审计 ${slotNum}`;
    const name = resolveAuditRoleBaseName(bindings?.[role], lang, presets, roles.length === 1 ? (lang === 'en' ? 'Audit' : '综合审计') : fallback);
    base[role] = name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const out = {} as Record<AuditorRole, string>;
  for (const role of AUDITOR_ROLES) {
    if (!roles.includes(role)) {
      const slotNum = role === 'auditor' ? 1 : role === 'auditor2' ? 2 : 3;
      out[role] = resolveAuditRoleBaseName(bindings?.[role], lang, presets, lang === 'en' ? `Auditor ${slotNum}` : `审计 ${slotNum}`);
      continue;
    }
    const name = base[role]!;
    if ((counts.get(name) ?? 0) > 1) {
      const idx = (seen.get(name) ?? 0) + 1;
      seen.set(name, idx);
      out[role] = `${name} #${idx}`;
    } else {
      out[role] = name;
    }
  }
  return out;
}

/** 为预设列表批量计算创建期 ordinal（仅当同一 `presetId` 出现 ≥2 次时分配 1..N）。 */
export function assignAuditPresetOrdinals(presetIds: readonly string[]): Array<number | undefined> {
  const totals = new Map<string, number>();
  for (const id of presetIds) totals.set(id, (totals.get(id) ?? 0) + 1);
  const seen = new Map<string, number>();
  return presetIds.map((id) => {
    if ((totals.get(id) ?? 0) <= 1) return undefined;
    const next = (seen.get(id) ?? 0) + 1;
    seen.set(id, next);
    return next;
  });
}

/**
 * 公平配额分配算法（water-filling）：将 `budget` 按失败槽位均匀切分，
 * 问题少的槽位先全量保留，剩余额度再平均分给剩余大槽位（余数按槽位顺序分配）。
 */
function allocateFairQuotas(counts: readonly number[], budget: number): number[] {
  const quotas = counts.map(() => 0);
  let remaining = Math.max(0, budget);
  const active = counts
    .map((c, idx) => ({ idx, c }))
    .filter((x) => x.c > 0)
    .sort((a, b) => a.c - b.c || a.idx - b.idx);

  for (let i = 0; i < active.length; i++) {
    const left = active.length - i;
    const share = Math.floor(remaining / left);
    const cur = active[i]!;
    if (cur.c <= share) {
      quotas[cur.idx] = cur.c;
      remaining -= cur.c;
    } else {
      const rem = remaining % left;
      for (let j = i; j < active.length; j++) {
        const item = active[j]!;
        const extra = j - i < rem ? 1 : 0;
        quotas[item.idx] = Math.min(item.c, share + extra);
      }
      break;
    }
  }
  return quotas;
}

/**
 * 合并 1..3 路独立子审计结果（无跨角色文本去重，保持各角色独立视角）：
 * - 单路：逐字段原样透传（不加角色前缀、保留原报告正文），100% 兼容旧单审计；
 * - 多路：全部有效通过且无故障 → `passed: true`；任意 FAIL → 按角色分节汇报正文，
 *   顶层 `issues` 按公平配额截断至 `maxIssues`（默认 100），避免单路刷屏挤掉其他角色意见。
 */
export function mergeSubAudits(
  subAudits: readonly RaceSubAuditResult[],
  opts?: { maxIssues?: number; lang?: AuditLang },
): {
  passed: boolean;
  issues: string[];
  issuesTruncated?: boolean;
  body?: string;
  subAudits: RaceSubAuditResult[];
} {
  const maxIssues = opts?.maxIssues ?? MAX_AUDIT_ISSUES;
  const lang = opts?.lang ?? 'zh';
  const ordered = [...subAudits].sort(
    (a, b) => AUDITOR_ROLES.indexOf(a.role) - AUDITOR_ROLES.indexOf(b.role),
  );

  if (ordered.length === 1) {
    const single = ordered[0]!;
    const truncated = Boolean(single.issuesTruncated || single.issues.length > maxIssues);
    const clippedIssues = single.issues.slice(0, maxIssues);
    const normalizedSub: RaceSubAuditResult = {
      ...single,
      issues: clippedIssues,
      ...(truncated ? { issuesTruncated: true } : {}),
    };
    return {
      passed: Boolean(single.passed && !single.fault),
      issues: clippedIssues,
      ...(truncated ? { issuesTruncated: true } : {}),
      ...(single.body !== undefined ? { body: single.body } : {}),
      subAudits: [normalizedSub],
    };
  }

  const passed = ordered.length > 0 && ordered.every((s) => s.passed && !s.fault);
  const counts = ordered.map((s) => (s.passed && !s.fault ? 0 : s.issues.length));
  const totalIssues = counts.reduce((sum, n) => sum + n, 0);
  const quotas = totalIssues > maxIssues ? allocateFairQuotas(counts, maxIssues) : counts;

  const mergedIssues: string[] = [];
  let anyTruncated = false;
  const normalizedSubs: RaceSubAuditResult[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const sub = ordered[i]!;
    const label = sub.label?.trim() || (lang === 'en' ? `Auditor ${i + 1}` : `审计 ${i + 1}`);
    const quota = quotas[i]!;
    const sliced = sub.passed && !sub.fault ? [] : sub.issues.slice(0, quota);
    const subTruncated = Boolean(
      sub.issuesTruncated || (!sub.passed && !sub.fault && sub.issues.length > quota),
    );
    if (subTruncated) anyTruncated = true;
    for (const issue of sliced) {
      mergedIssues.push(`[${label}] ${issue}`);
    }
    normalizedSubs.push({
      ...sub,
      label,
      issues: sliced,
      ...(subTruncated ? { issuesTruncated: true } : {}),
    });
  }

  const bodySections = normalizedSubs.map((sub, i) => {
    const label = sub.label || (lang === 'en' ? `Auditor ${i + 1}` : `审计 ${i + 1}`);
    const statusText = sub.fault
      ? lang === 'en'
        ? 'Fault'
        : '异常'
      : sub.passed
        ? lang === 'en'
          ? 'PASS'
          : '通过'
        : lang === 'en'
          ? 'FAIL'
          : '未通过';
    const content = sub.body?.trim()
      ? sub.body.trim()
      : sub.fault?.message?.trim()
        ? sub.fault.message.trim()
        : sub.issues.length > 0
          ? sub.issues.map((it) => `- ${it}`).join('\n')
          : statusText;
    return `## ${label}（${statusText}）\n\n${content}`;
  });

  return {
    passed,
    issues: mergedIssues,
    ...(anyTruncated ? { issuesTruncated: true } : {}),
    body: bodySections.join('\n\n---\n\n'),
    subAudits: normalizedSubs,
  };
}
