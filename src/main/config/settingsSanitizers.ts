import type {
  AppSettings,
  DocumentAttachmentSettings,
  EngineDefaults,
  EngineId,
  MotionPack,
  PartialEngineMap,
  ShadowGitSettings,
  SubagentRole,
  WindowBounds,
} from '@shared/types';
import { sanitizeManagedSkillEntries, sanitizeMcpServerEntries } from '@shared/extensionRegistry';
import { builtinAgentSwitchKey, engineBuiltinAgent } from '@shared/subagentPresets';
import { isValidSubagentModel } from '@shared/subagentCapabilities';

import { log } from '../log/logger';

export {
  sanitizeBrowserSettings,
  sanitizeBrowserUseSettings,
  sanitizePricingExcluded,
  sanitizeRemoteSettings,
  sanitizeSTTSettings,
  sanitizeUsageGrouping,
  sanitizeUserPricing,
} from './settingsGroupSanitizers';

/** 注册表（mcpServers/skills/subagentRoles）非法条目丢弃计数 —— settings.json
 *  可被手编，migrate()/set() 逐条校验丢弃后在此累计，供设置页 UI 计数提示。 */
const registryDropped = { mcp: 0, skills: 0, subagentRoles: 0 };

/** 注册表非法条目丢弃计数（启动 migrate + set 通道累计；IPC 经此取数）。 */
export function registryDroppedCount(): { mcp: number; skills: number; subagentRoles: number } {
  return { ...registryDropped };
}

/** 引擎顺序消毒：剔非法 id + 去重 + 把缺失引擎补到末尾（新版本
 *  加引擎后老配置自动补全，不会掉项）。 */
export function sanitizeEngineOrder(raw: unknown, engineIds: readonly EngineId[]): EngineId[] {
  const stored = Array.isArray(raw)
    ? raw.filter((x): x is EngineId => engineIds.includes(x as EngineId))
    : [];
  return [...new Set([...stored, ...engineIds])];
}

/** 每引擎新会话默认消毒：只留合法引擎与非空字段，空对象不落盘。 */
export function sanitizeEngineDefaults(
  raw: unknown,
  engineIds: readonly EngineId[],
): PartialEngineMap<EngineDefaults> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: PartialEngineMap<EngineDefaults> = {};
  for (const id of engineIds) {
    const e = src[id];
    if (!e || typeof e !== 'object') continue;
    const entry = e as Record<string, unknown>;
    const d: EngineDefaults = {};
    if (typeof entry.modelId === 'string' && entry.modelId.trim()) d.modelId = entry.modelId.trim();
    if (typeof entry.effort === 'string' && entry.effort.trim()) d.effort = entry.effort.trim();
    // systemPrompt 是多行文本：只按 trim 判断非空，但保留原值（首尾空白/换行
    //  对用户输入有意义，trim 存储会让回流值≠输入值 → 受控输入被打断）。
    if (typeof entry.systemPrompt === 'string' && entry.systemPrompt.trim()) d.systemPrompt = entry.systemPrompt;
    // dsh agent preset：单行短串，trim 存储（与 modelId/effort 同口径）。
    if (typeof entry.agentPreset === 'string' && entry.agentPreset.trim()) d.agentPreset = entry.agentPreset.trim().slice(0, 64);
    // keep 检查须覆盖全部字段（漏 agentPreset 会让「只配 preset」的条目在重启后蒸发）。
    if (d.modelId || d.effort || d.systemPrompt || d.agentPreset) out[id] = d;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 子代理角色表消毒：slug 格式 + 引擎内去重 + 非空字段 + 模型值域。 */
export function sanitizeSubagentRoles(raw: unknown, engineIds: readonly EngineId[]): AppSettings['subagentRoles'] {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    registryDropped.subagentRoles += 1;
    log.warn('settings', 'subagentRoles 字段非法（非对象），已回退为空角色表', {});
    return {};
  }
  const src = raw as Record<string, unknown>;
  const out: PartialEngineMap<SubagentRole[]> = {};
  for (const id of engineIds) {
    const list = src[id];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      registryDropped.subagentRoles += 1;
      log.warn('settings', 'subagentRoles 引擎角色表非法（非数组），已丢弃', { engine: id });
      continue;
    }
    const seen = new Set<string>();
    const roles: SubagentRole[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') {
        registryDropped.subagentRoles += 1;
        continue;
      }
      const r = item as Record<string, unknown>;
      const slug = typeof r.slug === 'string' ? r.slug.trim() : '';
      const displayName = typeof r.displayName === 'string' ? r.displayName.trim() : '';
      const description = typeof r.description === 'string' ? r.description.trim() : '';
      const prompt = typeof r.prompt === 'string' ? r.prompt : '';
      const model = typeof r.model === 'string' ? r.model.trim() : 'inherit';
      const icon = typeof r.icon === 'string' && r.icon.trim() ? r.icon.slice(0, 16) : undefined;
      const tools = Array.isArray(r.tools)
        ? [...new Set(r.tools.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim()).slice(0, 64))]
        : undefined;
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug) || seen.has(slug) || !displayName || !description || (id === 'claude' && !prompt.trim()) || !isValidSubagentModel(id, model)) {
        registryDropped.subagentRoles += 1;
        log.warn('settings', 'subagentRoles 存在非法角色，已丢弃', { engine: id, slug: slug || '(empty)' });
        continue;
      }
      seen.add(slug);
      roles.push({ slug, displayName, description, prompt, model, ...(icon ? { icon } : {}), ...(tools?.length ? { tools } : {}) });
    }
    if (roles.length) out[id] = roles;
  }
  return out;
}

/** 引擎内置代理开关集：只收**台账登记过、且带 escapeEnv** 的 `<engine>:<AgentId>`
 *  （其余一律丢弃）。用户值只做选择 —— 环境变量名永远取自代码台账，防任意 env 注入。
 *  空/非法 → undefined = 不注入任何变量（回到引擎原生行为）。 */
export function sanitizeBuiltinAgentSwitches(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const sep = item.indexOf(':');
    if (sep <= 0) continue;
    const engine = item.slice(0, sep);
    const agent = engineBuiltinAgent(engine, item.slice(sep + 1));
    if (!agent?.escapeEnv) continue;
    const key = builtinAgentSwitchKey(engine, agent.id);
    if (!out.includes(key)) out.push(key);
  }
  return out.length ? out : undefined;
}

/** 同名接管键集：只收**台账登记过 takeover** 的 `<engine>:<AgentId>`（其余丢弃）。
 *  与开关集同款纪律：用户值只做选择，注册形态（原生名/来源角色）永远取自代码台账。 */
export function sanitizeBuiltinAgentTakeovers(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const sep = item.indexOf(':');
    if (sep <= 0) continue;
    const engine = item.slice(0, sep);
    const agent = engineBuiltinAgent(engine, item.slice(sep + 1));
    if (!agent?.takeover) continue;
    const key = builtinAgentSwitchKey(engine, agent.id);
    if (!out.includes(key)) out.push(key);
  }
  return out.length ? out : undefined;
}

export function sanitizeKimiSubagentModel(raw: unknown): AppSettings['kimiSubagentModel'] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const model = typeof r.model === 'string' ? r.model.trim() : '';
  // 准入语法**单一真源**在 @shared/subagentCapabilities：kimi 的值是用户自定义**别名**
  // （config.toml 的 `[models.<alias>]` 键，实测含空格/斜杠：`GLM 5.3`、`wb/deepseek-flash`），
  // 与逐角色引擎的模型 id 语法是两套。这里曾手写第二份正则（只收 `[A-Za-z0-9._:-]`）——
  // 手机端下拉原样铺出目录别名、这里判非法 → RPC 回 -32602 →「设置保存失败」（2026-10-04）。
  if (!model || !isValidSubagentModel('kimi', model)) return undefined;
  return { model, force: r.force === true };
}

/** mcpServers 注册表消毒：与 validateMcpEntry 逐条校验，非法丢弃 + warn。 */
export function sanitizeMcpServers(raw: unknown, fallback: AppSettings['mcpServers']): AppSettings['mcpServers'] {
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw)) {
    registryDropped.mcp += 1;
    log.warn('settings', 'mcpServers 字段非法（非数组），已回退为空注册表', {});
    return fallback;
  }
  const { entries, dropped } = sanitizeMcpServerEntries(raw);
  if (dropped > 0) {
    registryDropped.mcp += dropped;
    log.warn('settings', 'mcpServers 注册表存在非法条目，已丢弃', { dropped });
  }
  return entries;
}

/** skills 注册表消毒：同 MCP 一套（逐条校验，非法丢弃 + warn）。 */
export function sanitizeSkills(raw: unknown, fallback: AppSettings['skills']): AppSettings['skills'] {
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw)) {
    registryDropped.skills += 1;
    log.warn('settings', 'skills 字段非法（非数组），已回退为空注册表', {});
    return fallback;
  }
  const { entries, dropped } = sanitizeManagedSkillEntries(raw);
  if (dropped > 0) {
    registryDropped.skills += dropped;
    log.warn('settings', 'skills 注册表存在非法条目，已丢弃', { dropped });
  }
  return entries;
}

/** 主窗口 bounds 消毒：宽高有限且不小于最小值；x/y 可选有限数。 */
export function sanitizeWindowBounds(raw: unknown): WindowBounds | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const b = raw as Record<string, unknown>;
  if (typeof b.width !== 'number' || !Number.isFinite(b.width) || b.width < 400) return undefined;
  if (typeof b.height !== 'number' || !Number.isFinite(b.height) || b.height < 300) return undefined;
  const out: WindowBounds = { width: Math.round(b.width), height: Math.round(b.height) };
  if (typeof b.x === 'number' && Number.isFinite(b.x)) out.x = Math.round(b.x);
  if (typeof b.y === 'number' && Number.isFinite(b.y)) out.y = Math.round(b.y);
  return out;
}

/** 界面缩放消毒：0.75–1.5 之外回退 undefined（100%）。 */
export function sanitizeZoomFactor(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.max(0.75, Math.min(1.5, Math.round(raw * 100) / 100));
}

/** 萌宠窗位置消毒：需是有限数字对；非法回退 undefined（用默认右下角）。 */
export function sanitizePetPos(raw: unknown): { x: number; y: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const p = raw as Record<string, unknown>;
  return typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y)
    ? { x: p.x, y: p.y }
    : undefined;
}

/** 文档附件策略消毒：非法字段回退默认；模型覆盖逐条校验，非法丢弃。 */
export function sanitizeDocumentAttachments(
  raw: unknown,
  engineIds: readonly EngineId[],
  defaults: DocumentAttachmentSettings,
): DocumentAttachmentSettings {
  if (!raw || typeof raw !== 'object') return { ...defaults, overrides: [] };
  const s = raw as Record<string, unknown>;
  const mode = (v: unknown): DocumentAttachmentSettings['kimiKap'] =>
    v === 'native' || v === 'extract' || v === 'auto' ? v : defaults.kimiKap;
  const overrides: DocumentAttachmentSettings['overrides'] = [];
  if (Array.isArray(s.overrides)) {
    for (const item of s.overrides) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      if (!engineIds.includes(o.engine as EngineId)) continue;
      if (typeof o.modelPattern !== 'string' || !o.modelPattern.trim()) continue;
      if (o.mode !== 'native' && o.mode !== 'extract') continue;
      const entry: DocumentAttachmentSettings['overrides'][number] = {
        engine: o.engine as EngineId,
        modelPattern: o.modelPattern.trim(),
        mode: o.mode,
      };
      if (Array.isArray(o.extensions)) {
        const exts = (o.extensions as unknown[])
          .filter((x): x is string => typeof x === 'string' && !!x.trim())
          .map((x) => {
            const v = x.trim().toLowerCase();
            return v.startsWith('.') ? v : `.${v}`;
          });
        if (exts.length) entry.extensions = [...new Set(exts)];
      }
      overrides.push(entry);
    }
  }
  return {
    kimiKap: mode(s.kimiKap),
    opencodePdf: mode(s.opencodePdf),
    overrides,
  };
}

/** 动效包消毒：只接受四个已知 profile，非法/缺失回退 standard。 */
export function sanitizeMotionPack(raw: unknown, fallback: MotionPack = 'standard'): MotionPack {
  return raw === 'snappy' || raw === 'calm' || raw === 'off' || raw === 'standard' ? raw : fallback;
}

/** 0–720 分钟取整消毒；非数值返回 undefined，由调用侧决定回退。 */
export function timeoutMin(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(720, Math.round(v))) : undefined;
}

/** 错误自动重试设置消毒：字段级非法回退 DEFAULTS.errorRetry。 */
export function sanitizeErrorRetry(raw: unknown, defaults: AppSettings['errorRetry']): AppSettings['errorRetry'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : defaults.enabled,
    maxAttempts: num(r.maxAttempts, 1, 20, defaults.maxAttempts),
    initialDelayMs: num(r.initialDelayMs, 1_000, 300_000, defaults.initialDelayMs),
    maxDelayMs: num(r.maxDelayMs, 1_000, 3_600_000, defaults.maxDelayMs),
    jitterRatio:
      typeof r.jitterRatio === 'number' && Number.isFinite(r.jitterRatio)
        ? Math.max(0, Math.min(0.5, r.jitterRatio))
        : defaults.jitterRatio,
  };
}

/** 影子 git 容量闸门消毒：字段级非法回退 DEFAULTS.shadowGit。 */
export function sanitizeShadowGitSettings(raw: unknown, defaults: ShadowGitSettings): ShadowGitSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : fallback;
  return {
    maxFiles: num(r.maxFiles, defaults.maxFiles),
    maxBytes: num(r.maxBytes, defaults.maxBytes),
    minFreeBytes: num(r.minFreeBytes, defaults.minFreeBytes),
    maxRepoBytes: num(r.maxRepoBytes, defaults.maxRepoBytes),
    allowDriveRoot: typeof r.allowDriveRoot === 'boolean' ? r.allowDriveRoot : defaults.allowDriveRoot,
  };
}

/** 日志保留天数消毒：1–365 取整，非法/越界回退默认 14。 */
export function retentionDays(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(1, Math.min(365, Math.round(v))) : fallback;
}
