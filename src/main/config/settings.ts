/**
 * App settings — persisted under userData/settings.json. 自「配置只读」
 * 改版后不再存储任何供应商/密钥：模型端点的唯一真源是
 * CLI 自己的配置文件（~/.kimi-code、~/.codex，只读），这里只保留
 * UI 偏好。
 */

import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AppSettings, BrowserUseSettings, DocumentAttachmentSettings, EngineDefaults, EngineId, MotionPack, PricingCurrency, PricingEntry, PricingTier, RaceRoleDefaultSetting, RemoteDeviceRecord, RemoteSettings, ShadowGitSettings, SubagentRole, UsageGroupingSettings, VisionTarget, WindowBounds } from '@shared/types';
import { LEGACY_ENGINE_ID_OMP_RPC, LEGACY_OMP_RPC_HIDDEN_MODELS_KEY, coerceEngineId } from '@shared/types';
import { defaultSTTSettings, resolveVertexCredentialsPatch, type STTProviderType, type STTSettings } from '@shared/stt';
import type { WebBrowserSettings } from '@shared/webBrowser';
import { WEB_VIEWPORT_PRESETS } from '@shared/webBrowser';
import { sanitizeManagedSkillEntries, sanitizeMcpServerEntries } from '@shared/extensionRegistry';
import { DEFAULT_DEVICE_MONITOR_CONFIG, sanitizeDeviceThresholds } from '@shared/deviceMetrics';
import { defaultVisionSettings } from '@shared/vision';
import { sanitizeFsGuardRules } from '@shared/fsGuard';
import { mergeEngineDefaultsPatch } from '@shared/engineDefaults';
import { builtinAgentSwitchKey, engineBuiltinAgent, mergeSubagentRolesPatch } from '@shared/subagentPresets';
import { isValidSubagentModel } from '@shared/subagentCapabilities';
import { sanitizeDeviceTrustHours, sanitizeScreencastPinTtlMin } from '@shared/remote';
import { log } from '../log/logger';
import { reportPersistError, retainCorruptCopy, writeJsonAtomicSync } from '../util/atomicFile';
import { SCHEMA_VERSION } from './schemaVersion';

// 顺序即「全新安装的默认展示序」（engineOrder = [...ENGINE_IDS]）→ 必须与
// `EngineIcon.tsx` 的 DEFAULT_ENGINE_ORDER 及 i18n 的 engineHint 序号（第N引擎）
// 一致：新引擎一律**追加到末尾**（老用户 sanitizeEngineOrder 也是补到末尾）。
const ENGINE_IDS: EngineId[] = ['codex', 'opencode', 'kimi', 'antigravity', 'claude', 'dsh', 'omp'];

/** 远程控制设置消毒（docs/远程控制实施规格.md §4.8）：migrate()/set() 两条
 *  入口都走这里。结构非法整体回退 undefined；字段级非法丢弃/回默认并留痕。 */
function sanitizeRemoteSettings(raw: unknown): RemoteSettings | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    log.warn('settings', 'remote settings invalid, dropped');
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const mobileTheme = r.mobileTheme === 'light' || r.mobileTheme === 'system' || r.mobileTheme === 'dark' ? r.mobileTheme : undefined;
  const mobileLanguage = r.mobileLanguage === 'en' || r.mobileLanguage === 'auto' || r.mobileLanguage === 'zh' ? r.mobileLanguage : undefined;
  const out: RemoteSettings = {
    enabled: false,
    relayUrl: '',
    hostId: '',
    hostSecretEncrypted: '',
    devices: [],
    deviceTrustHours: sanitizeDeviceTrustHours(r.deviceTrustHours),
    ...(mobileTheme ? { mobileTheme } : {}),
    ...(mobileLanguage ? { mobileLanguage } : {}),
  };
  out.enabled = r.enabled === true; // 非布尔一律 false
  if (r.lanRelayEnabled === true) out.lanRelayEnabled = true;
  if (typeof r.relayUrl === 'string') {
    try {
      const u = new URL(r.relayUrl);
      if ((u.protocol === 'wss:' || u.protocol === 'ws:') && u.hostname) out.relayUrl = r.relayUrl;
    } catch {
      /* 非法 → 空串（启用时设置页会要求重填） */
    }
  }
  // 多归额外地址：逐条校验（ws/wss + hostname），剔空/去重/排除主地址，上限 4 条。
  if (Array.isArray(r.relayExtraUrls)) {
    const extras: string[] = [];
    for (const raw of r.relayExtraUrls) {
      if (typeof raw !== 'string') continue;
      const v = raw.trim();
      try {
        const u = new URL(v);
        if ((u.protocol !== 'wss:' && u.protocol !== 'ws:') || !u.hostname) continue;
      } catch {
        continue;
      }
      if (!v || v === out.relayUrl || extras.includes(v)) continue;
      if (extras.length >= 4) break;
      extras.push(v);
    }
    if (extras.length) out.relayExtraUrls = extras;
  }
  if (typeof r.hostId === 'string' && UUID_RE.test(r.hostId)) out.hostId = r.hostId.toLowerCase();
  if (typeof r.hostSecretEncrypted === 'string' && r.hostSecretEncrypted.length >= 64 && r.hostSecretEncrypted.length <= 4096) {
    out.hostSecretEncrypted = r.hostSecretEncrypted;
  }
  if (Array.isArray(r.devices)) {
    for (const d of r.devices.slice(0, 8) as unknown[]) {
      if (!d || typeof d !== 'object') continue;
      const rec = d as Record<string, unknown>;
      if (
        typeof rec.deviceId !== 'string' ||
        !UUID_RE.test(rec.deviceId) ||
        typeof rec.tokenHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(rec.tokenHash)
      ) {
        continue;
      }
      const name = typeof rec.deviceName === 'string' ? rec.deviceName.slice(0, 64) : 'device';
      const pairedAt = typeof rec.pairedAt === 'number' && Number.isFinite(rec.pairedAt) ? rec.pairedAt : Date.now();
      const lastSeenAt = typeof rec.lastSeenAt === 'number' && Number.isFinite(rec.lastSeenAt) ? rec.lastSeenAt : pairedAt;
      out.devices.push({ deviceId: rec.deviceId, deviceName: name, tokenHash: rec.tokenHash, pairedAt, lastSeenAt } satisfies RemoteDeviceRecord);
    }
    if (Array.isArray(r.devices) && r.devices.length > 8) {
      log.warn('settings', 'remote devices trimmed to cap', { count: r.devices.length });
    }
  }
  // 触控接管配置：salt/hash 成对校验（缺一即双双丢弃 = 口令失效需重设，fail closed）；
  // ttlMin 钳位 5–480（远端可自定义上限 8 小时，防「近似永久放行」绕过口令语义）。
  if (r.screencastInput && typeof r.screencastInput === 'object' && !Array.isArray(r.screencastInput)) {
    const si = r.screencastInput as Record<string, unknown>;
    out.screencastInput = { ttlMin: sanitizeScreencastPinTtlMin(si.ttlMin) };
    if (si.enabled === false) out.screencastInput.enabled = false;
    if (si.everyday === 'off' || si.everyday === 'pin') out.screencastInput.everyday = si.everyday;
    if (si.computer === 'off' || si.computer === 'pin') out.screencastInput.computer = si.computer;
    const saltOk = typeof si.pinSalt === 'string' && /^[0-9a-f]{32}$/.test(si.pinSalt);
    const hashOk = typeof si.pinHash === 'string' && /^[0-9a-f]{64}$/.test(si.pinHash);
    if (saltOk && hashOk) {
      out.screencastInput.pinSalt = si.pinSalt as string;
      out.screencastInput.pinHash = si.pinHash as string;
    } else if (saltOk !== hashOk) {
      log.warn('settings', 'screencast pin salt/hash pair incomplete, dropped');
    }
  }
  return out;
}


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

/** 注册表（mcpServers/skills/subagentRoles）非法条目丢弃计数 —— settings.json
 *  可被手编，migrate()/set() 逐条校验丢弃后在此累计，供设置页 UI 计数提示。 */
const registryDropped = { mcp: 0, skills: 0, subagentRoles: 0 };

/** 注册表非法条目丢弃计数（启动 migrate + set 通道累计；IPC 经此取数）。 */
export function registryDroppedCount(): { mcp: number; skills: number; subagentRoles: number } {
  return { ...registryDropped };
}


/** 子代理角色表消毒：slug 格式 + 引擎内去重 + 非空字段 + 模型值域。 */
function sanitizeSubagentRoles(raw: unknown): AppSettings['subagentRoles'] {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    registryDropped.subagentRoles += 1;
    log.warn('settings', 'subagentRoles 字段非法（非对象），已回退为空角色表', {});
    return {};
  }
  const src = raw as Record<string, unknown>;
  const out: Partial<Record<EngineId, SubagentRole[]>> = {};
  for (const id of ENGINE_IDS) {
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


/** kimi KAP 统一子代理模型（全局作用域）：'inherit' 或模型别名 + 可选 force。 */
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

/** 主窗口 bounds 消毒：宽高有限且不小于最小值；x/y 可选有限数。 */
function sanitizeWindowBounds(raw: unknown): WindowBounds | undefined {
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
function sanitizeZoomFactor(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.max(0.75, Math.min(1.5, Math.round(raw * 100) / 100));
}

/** 萌宠窗位置消毒：需是有限数字对；非法回退 undefined（用默认右下角）。 */
function sanitizePetPos(raw: unknown): { x: number; y: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const p = raw as Record<string, unknown>;
  return typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y)
    ? { x: p.x, y: p.y }
    : undefined;
}

/** 视觉 MCP 配置消毒：字段级校验，非法回退默认；targets 只留合法引擎
 *  条目（engine 非合法/onError 非法整条丢弃，models 剔空串）。 */
function sanitizeVision(raw: unknown): AppSettings['vision'] {
  const d = defaultVisionSettings();
  if (!raw || typeof raw !== 'object') return d;
  const s = raw as Record<string, unknown>;
  const targets = Array.isArray(s.targets)
    ? s.targets
        .filter(
          (t): t is Record<string, unknown> =>
          !!t && typeof t === 'object' && !Array.isArray(t) && ENGINE_IDS.includes((t as Record<string, unknown>).engine as EngineId),
        )
        .map(
          (t): VisionTarget => ({
          engine: t.engine as EngineId,
          models: Array.isArray(t.models)
            ? (t.models as unknown[]).filter((m): m is string => typeof m === 'string' && !!m.trim()).map((m) => m.trim())
            : [],
          onError: t.onError === 'block' ? 'block' : 'note',
          }),
        )
    : d.targets;
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : d.enabled,
    baseUrl: typeof s.baseUrl === 'string' && s.baseUrl.trim() ? s.baseUrl.trim() : d.baseUrl,
    apiKey: typeof s.apiKey === 'string' ? s.apiKey : d.apiKey,
    model: typeof s.model === 'string' && s.model.trim() ? s.model.trim() : d.model,
    prompt: typeof s.prompt === 'string' && s.prompt.trim() ? s.prompt.trim() : d.prompt,
    timeoutMs:
      typeof s.timeoutMs === 'number' && Number.isFinite(s.timeoutMs)
        ? Math.max(1_000, Math.min(120_000, Math.round(s.timeoutMs)))
        : d.timeoutMs,
    maxSide:
      typeof s.maxSide === 'number' && Number.isFinite(s.maxSide)
        ? Math.max(256, Math.min(4096, Math.round(s.maxSide)))
        : d.maxSide,
    maxTokens:
      typeof s.maxTokens === 'number' && Number.isFinite(s.maxTokens)
        ? Math.max(256, Math.min(8192, Math.round(s.maxTokens)))
        : d.maxTokens,
    maxConcurrent:
      typeof s.maxConcurrent === 'number' && Number.isFinite(s.maxConcurrent)
        ? Math.max(1, Math.min(8, Math.round(s.maxConcurrent)))
        : d.maxConcurrent,
    queryConditioned: typeof s.queryConditioned === 'boolean' ? s.queryConditioned : d.queryConditioned,
    deadlineMs:
      typeof s.deadlineMs === 'number' && Number.isFinite(s.deadlineMs)
        ? Math.max(5_000, Math.min(300_000, Math.round(s.deadlineMs)))
        : d.deadlineMs,
    // 用户显式删光的空表保留（全按用户配置：删光 = 不对任何引擎生效），
    // 仅缺字段/未配置时回退默认四引擎（codex/claude/omp/dsh）。
    targets,
  };
}

/** 文档附件策略消毒：非法字段回退默认；模型覆盖逐条校验，非法丢弃。 */
function sanitizeDocumentAttachments(raw: unknown): DocumentAttachmentSettings {
  const d = DEFAULTS.documentAttachments;
  if (!raw || typeof raw !== 'object') return { ...d, overrides: [] };
  const s = raw as Record<string, unknown>;
  const mode = (v: unknown): DocumentAttachmentSettings['kimiKap'] =>
    v === 'native' || v === 'extract' || v === 'auto' ? v : d.kimiKap;
  const overrides: DocumentAttachmentSettings['overrides'] = [];
  if (Array.isArray(s.overrides)) {
    for (const item of s.overrides) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      if (!ENGINE_IDS.includes(o.engine as EngineId)) continue;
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

const WEB_PERMISSIONS = ['geolocation', 'notifications', 'media', 'pointerLock', 'fullscreen', 'openExternal'] as const;

/** 网页权限策略消毒：只保留已知权限和 allow/deny/ask 三态，其余回默认。 */
function sanitizeWebPermissions(
  raw: unknown,
  fallback: WebBrowserSettings['permissions'],
): WebBrowserSettings['permissions'] {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const out: WebBrowserSettings['permissions'] = { ...fallback };
  const r = raw as Record<string, unknown>;
  for (const key of WEB_PERMISSIONS) {
    if (r[key] === 'allow' || r[key] === 'deny' || r[key] === 'ask') out[key] = r[key];
  }
  return out;
}

/** 内置浏览器设置组消毒：逐字段校验，非法回退默认（tabLimit/viewLruLimit 见 §11 高级组）。 */
function sanitizeBrowserSettings(raw: unknown): WebBrowserSettings {
  const d = DEFAULTS.browser;
  if (!raw || typeof raw !== 'object') return { ...d };
  const s = raw as Partial<WebBrowserSettings>;
  const clampInt = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback;
  return {
    urlOpenPreference:
      s.urlOpenPreference === 'internal' || s.urlOpenPreference === 'ask' ? s.urlOpenPreference : d.urlOpenPreference,
    partitionScope: s.partitionScope === 'session' ? 'session' : d.partitionScope,
    ownershipRules: Array.isArray(s.ownershipRules)
      ? s.ownershipRules
          .filter((r): r is WebBrowserSettings['ownershipRules'][number] => !!r && typeof r.pattern === 'string' && !!r.pattern.trim() && (r.kind === 'local' || r.kind === 'env'))
          .map((r) => ({ pattern: r.pattern.trim().toLowerCase(), kind: r.kind }))
      : d.ownershipRules,
    trustedCerts: Array.isArray(s.trustedCerts)
      ? s.trustedCerts.filter(
          (c): c is WebBrowserSettings['trustedCerts'][number] => !!c && typeof c.host === 'string' && !!c.host && typeof c.fingerprint === 'string' && !!c.fingerprint,
        )
      : d.trustedCerts,
    tabLimit: clampInt(s.tabLimit, 1, 20, d.tabLimit),
    viewLruLimit: clampInt(s.viewLruLimit, 1, 20, d.viewLruLimit),
    viewportDefault:
      s.viewportDefault === 'adaptive' || WEB_VIEWPORT_PRESETS.some((p) => p.id === s.viewportDefault)
        ? (s.viewportDefault as WebBrowserSettings['viewportDefault'])
        : d.viewportDefault,
    devtoolsMode: s.devtoolsMode === 'bottom' || s.devtoolsMode === 'right' ? s.devtoolsMode : d.devtoolsMode,
    annotateDefaultAction: s.annotateDefaultAction === 'collect' ? 'collect' : d.annotateDefaultAction,
    envAnnotateConfirm: typeof s.envAnnotateConfirm === 'boolean' ? s.envAnnotateConfirm : d.envAnnotateConfirm,
    passwordManager: typeof s.passwordManager === 'boolean' ? s.passwordManager : d.passwordManager,
    pageNotifications: typeof s.pageNotifications === 'boolean' ? s.pageNotifications : d.pageNotifications,
    permissions: sanitizeWebPermissions(s.permissions, d.permissions),
    ntlmWhitelist: typeof s.ntlmWhitelist === 'string' ? s.ntlmWhitelist : d.ntlmWhitelist,
    popupBounds:
      s.popupBounds &&
      typeof s.popupBounds === 'object' &&
      Number.isFinite(s.popupBounds.x) &&
      Number.isFinite(s.popupBounds.y) &&
      Number.isFinite(s.popupBounds.width) &&
      Number.isFinite(s.popupBounds.height) &&
      s.popupBounds.width >= 200 &&
      s.popupBounds.height >= 150
        ? {
            x: Math.round(s.popupBounds.x),
            y: Math.round(s.popupBounds.y),
            width: Math.round(s.popupBounds.width),
            height: Math.round(s.popupBounds.height),
          }
        : null,
  };
}

/** browser use 设置组消毒。兼容旧版扁平字段（browserUse: boolean /
 *  browserUseMode / browserUseWarmStart / browserNavWhitelist）迁移。 */
function sanitizeBrowserUseSettings(
  raw: unknown,
  legacy: { browserUse?: unknown; browserUseMode?: unknown; browserUseWarmStart?: unknown; browserNavWhitelist?: unknown },
): BrowserUseSettings {
  const d = DEFAULTS.browserUse;
  if (typeof raw === 'boolean') {
    const legacyMode = legacy.browserUseMode === 'everyday' ? 'everyday' : legacy.browserUseMode === 'builtin' ? 'builtin' : d.mode;
    const legacyWarm = typeof legacy.browserUseWarmStart === 'boolean' ? legacy.browserUseWarmStart : d.warmStart;
    const legacyNav = Array.isArray(legacy.browserNavWhitelist)
      ? legacy.browserNavWhitelist.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().toLowerCase())
      : d.navWhitelist;
    return { ...d, enabled: raw, mode: legacyMode, warmStart: legacyWarm, navWhitelist: legacyNav };
  }
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<BrowserUseSettings> & {
    enabled?: unknown;
    mode?: unknown;
    warmStart?: unknown;
    navWhitelist?: unknown;
    devtoolsWhitelist?: unknown;
    agentTabs?: unknown;
    devtoolsReadPolicy?: unknown;
  };
  const legacyEnabled = typeof legacy.browserUse === 'boolean' ? legacy.browserUse : undefined;
  const mode = s.mode === 'everyday' ? 'everyday' : s.mode === 'builtin' ? 'builtin' : s.mode === 'managed' ? 'managed'
    : legacy.browserUseMode === 'everyday' ? 'everyday' : legacy.browserUseMode === 'builtin' ? 'builtin' : d.mode;
  const warmStart = typeof s.warmStart === 'boolean' ? s.warmStart
    : typeof legacy.browserUseWarmStart === 'boolean' ? legacy.browserUseWarmStart : d.warmStart;
  const navRaw = Array.isArray(s.navWhitelist) ? s.navWhitelist : legacy.browserNavWhitelist;
  const devtoolsRaw = Array.isArray(s.devtoolsWhitelist) ? s.devtoolsWhitelist : [];
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : legacyEnabled ?? d.enabled,
    mode,
    warmStart,
    navWhitelist: Array.isArray(navRaw)
      ? navRaw.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().toLowerCase())
      : d.navWhitelist,
    devtoolsWhitelist: devtoolsRaw
      .filter((x): x is string => typeof x === 'string' && !!x.trim())
      .map((x) => x.trim().toLowerCase()),
    agentTabs: typeof s.agentTabs === 'boolean' ? s.agentTabs : d.agentTabs,
    devtoolsReadPolicy: s.devtoolsReadPolicy === 'session' || s.devtoolsReadPolicy === 'off' ? s.devtoolsReadPolicy : d.devtoolsReadPolicy,
  };
}
/**
 * 语音转文字（STT）设置消毒：字段级非法回退默认值。
 *
 * provider 允许 'tencent-asr' 与 'gemini-vertex' 两值（双 provider 可切换）；
 * 非法值回退默认 provider。Vertex 私钥只存桌面，消毒时保留原值不做任何下发。
 *
 * @param currentVertex 已存凭据。**写入路径必须传**：用户清空某个字段（典型：全选删除
 *   projectId 准备重输）时，patch 会带上「该字段为空、其余字段完整」的对象；不传 current
 *   则三字段不齐 → 返回 null → 整套凭据连同私钥被静默删除，用户重输也救不回来。
 *   加载期（migrate）不传，维持「不完整即丢弃」的消毒语义。
 */
function sanitizeSTTSettings(
  raw: unknown,
  currentVertex?: STTSettings['vertex'],
): STTSettings {
  const d = defaultSTTSettings();
  if (!raw || typeof raw !== 'object') return d;
  const s = raw as Record<string, unknown>;

  const provider: STTProviderType =
    s.provider === 'tencent-asr' || s.provider === 'gemini-vertex' ? s.provider : d.provider;

  const languageCodes = Array.isArray(s.languageCodes)
    ? s.languageCodes.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
    : d.languageCodes;
  const customVocabulary = Array.isArray(s.customVocabulary)
    ? s.customVocabulary
        .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        .map((c) => c.trim())
        .slice(0, 1000) // 官方上限 1000 词
    : d.customVocabulary;

  let vertex: STTSettings['vertex'] = undefined;
  if (s.vertex && typeof s.vertex === 'object') {
    // 拆解与归一化的单一实现放在 @shared/stt（桌面渲染层与手机 RPC 共用同一口径）：
    // 整段 SA JSON 优先、逐字段兜底、字面 \n 还原、三字段不齐则回落 current（保留原凭据）。
    const resolved = resolveVertexCredentialsPatch(s.vertex as Record<string, unknown>, currentVertex);
    if (resolved) vertex = resolved;
  }

  let tencentAsr: STTSettings['tencentAsr'] = undefined;
  if (s.tencentAsr && typeof s.tencentAsr === 'object') {
    const t = s.tencentAsr as Record<string, unknown>;
    tencentAsr = {
      secretId: typeof t.secretId === 'string' ? t.secretId.trim() : '',
      secretKey: typeof t.secretKey === 'string' ? t.secretKey.trim() : '',
      ...(typeof t.appId === 'string' && t.appId.trim() ? { appId: t.appId.trim() } : {}),
      engineModelType: typeof t.engineModelType === 'string' && t.engineModelType.trim() ? t.engineModelType.trim() : '16k_zh',
      voiceFormat: typeof t.voiceFormat === 'number' ? t.voiceFormat : 1,
      filterDirty: typeof t.filterDirty === 'number' ? t.filterDirty : 0,
      filterModal: typeof t.filterModal === 'number' ? t.filterModal : 0,
      filterPunc: typeof t.filterPunc === 'number' ? t.filterPunc : 0,
      convertNumMode: typeof t.convertNumMode === 'number' ? t.convertNumMode : 1,
      ...(typeof t.hotwordId === 'string' && t.hotwordId.trim() ? { hotwordId: t.hotwordId.trim() } : {}),
      ...(typeof t.customizationId === 'string' && t.customizationId.trim() ? { customizationId: t.customizationId.trim() } : {}),
    };
  }

  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : d.enabled,
    provider,
    languageCodes,
    customVocabulary,
    ...(vertex ? { vertex } : {}),
    ...(tencentAsr ? { tencentAsr } : {}),
  };
}


const DEFAULTS: AppSettings = {
  themeMode: 'light',
  motionPack: 'standard',
  language: 'zh',
  closeBehavior: 'tray',
  folderPickerMode: 'builtin',
  // 起始位置平台默认：Windows 沿用「此电脑」盘符列表（Explorer 惯例），
  // Linux/macOS 落主目录 ~（GTK/VS Code 惯例；根层只有一条 `/`，从它起步纯负担）。
  folderPickerStart: process.platform === 'win32' ? 'roots' : 'home',
  defaultPermissionMode: 'default',
  defaultPlanMode: false,
  sendKey: 'enter',
  cronParallelConcurrency: 5,
  notifications: { taskComplete: true, question: true, error: true },
  errorRetry: { enabled: true, maxAttempts: 5, initialDelayMs: 5_000, maxDelayMs: 300_000, jitterRatio: 0.25 },
  titleGen: { mode: 'program', baseUrl: '', apiKey: '', model: '' },
  workspaces: [],
  opencodeHiddenModels: [],
  ompHiddenModels: [],
  antigravityDefaultModel: '',
  antigravityHiddenModels: [],
  antigravityAutoSwitch: false,
  antigravityQuotaThreshold5h: 15,
  antigravityQuotaThreshold7d: 5,
  engineOrder: [...ENGINE_IDS],
  engineTurnTimeoutMin: 30,
  /** 默认不预置角色：保持零配置零行为变化；模板经设置页「恢复出厂模板」写入。 */
  subagentRoles: {},

  workspaceAutoTrust: false,
  claudeSkillProposals: false,
  dshEnabled: false,
  dshCliPath: '',
  dshSourceDir: '',
  browserUse: {
    enabled: false,
    mode: 'managed',
    warmStart: true,
    navWhitelist: [],
    devtoolsWhitelist: [],
    agentTabs: false,
    devtoolsReadPolicy: 'ask',
  },
  computerUse: false,
  computerUseMode: 'foreground',
  controlGlow: 'computer',
  pet: 'overlay',
  vision: defaultVisionSettings(),
  documentAttachments: {
    kimiKap: 'auto',
    opencodePdf: 'auto',
    overrides: [],
  },
  browser: {
    urlOpenPreference: 'ask',
    partitionScope: 'project',
    ownershipRules: [],
    trustedCerts: [],
    tabLimit: 8,
    viewLruLimit: 3,
    viewportDefault: 'adaptive',
    devtoolsMode: 'detach',
    annotateDefaultAction: 'send',
    envAnnotateConfirm: true,
    ntlmWhitelist: '',
    passwordManager: true,
    pageNotifications: true,
    permissions: {
      geolocation: 'ask',
      notifications: 'ask',
      media: 'ask',
      pointerLock: 'ask',
      fullscreen: 'allow',
      openExternal: 'ask',
    },
    popupBounds: null,
  },
  fsGuard: [],
  shadowGit: {
    maxFiles: 200_000,
    maxBytes: 4 * 1024 ** 3,
    minFreeBytes: 1.5 * 1024 ** 3,
    maxRepoBytes: 2 * 1024 ** 3,
    allowDriveRoot: false,
  },
  deviceMonitor: {
    thresholdPercent: DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent,
    minDurationSec: DEFAULT_DEVICE_MONITOR_CONFIG.overloadMinDurationSec,
  },
  mcpServers: [],
  skills: [],
  userPricing: [],
  pricingExcluded: [],
  displayCurrency: 'usd',
  cnyRate: 7.2,
  usageGrouping: { enabled: false },
  mcpManager: true,
  skillManager: true,
  race: {
    enableRacerC: false,
    defaultPreJudgeMode: 'off',
    worktreeIsolation: false,
    diffReview: false,
    raceReport: false,
    snapshotReplay: false,
    diffArena: false,
    roleLibrary: false,
    resumeTimeline: false,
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
  quickOpen: false,
  quickOpenIndexLimit: 1000,
  aiVault: false,
  budgetGuard: false,
  cliEnabled: false,
  externalTriggers: false,
  notifyCenter: false,
  agentStatus: false,
  terminalScrollback: false,
  onboardingCompleted: false,
  logRetentionDays: 14,
  codeCollapseThreshold: 20,
  htmlPreviewEnabled: true,
  htmlPreviewExternalResources: false,
  panelDefaultWidth: 800,
  treeMiniWidth: 240,
  stt: defaultSTTSettings(),
};

/** 动效包消毒：只接受四个已知 profile，非法/缺失回退 standard。 */
function sanitizeMotionPack(raw: unknown): MotionPack {
  return raw === 'snappy' || raw === 'calm' || raw === 'off' || raw === 'standard' ? raw : DEFAULTS.motionPack ?? 'standard';
}

/** 0–100 百分比取整消毒；非数值返回 undefined，由调用侧决定回退。 */
function pct(v: unknown): number | undefined {
  return typeof v === 'number' ? Math.max(0, Math.min(100, Math.round(v))) : undefined;
}

/** 0–720 分钟取整消毒；非数值返回 undefined，由调用侧决定回退。 */
function timeoutMin(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(720, Math.round(v))) : undefined;
}

/** 错误自动重试设置消毒：字段级非法回退 DEFAULTS.errorRetry。 */
function sanitizeErrorRetry(raw: unknown): AppSettings['errorRetry'] {
  const d = DEFAULTS.errorRetry;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return d;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : d.enabled,
    maxAttempts: num(r.maxAttempts, 1, 20, d.maxAttempts),
    initialDelayMs: num(r.initialDelayMs, 1_000, 300_000, d.initialDelayMs),
    maxDelayMs: num(r.maxDelayMs, 1_000, 3_600_000, d.maxDelayMs),
    jitterRatio:
      typeof r.jitterRatio === 'number' && Number.isFinite(r.jitterRatio)
        ? Math.max(0, Math.min(0.5, r.jitterRatio))
        : d.jitterRatio,
  };
}

/** 影子 git 容量闸门消毒：字段级非法回退 DEFAULTS.shadowGit。 */
function sanitizeShadowGitSettings(raw: unknown): ShadowGitSettings {
  const d = DEFAULTS.shadowGit;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return d;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : fallback;
  return {
    maxFiles: num(r.maxFiles, d.maxFiles),
    maxBytes: num(r.maxBytes, d.maxBytes),
    minFreeBytes: num(r.minFreeBytes, d.minFreeBytes),
    maxRepoBytes: num(r.maxRepoBytes, d.maxRepoBytes),
    allowDriveRoot: typeof r.allowDriveRoot === 'boolean' ? r.allowDriveRoot : d.allowDriveRoot,
  };
}

/** 日志保留天数消毒：1–365 取整，非法/越界回退默认 14。 */
function retentionDays(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(1, Math.min(365, Math.round(v))) : DEFAULTS.logRetentionDays;
}

/** 用量「按渠道自动合并」消毒：只认显式布尔（缺省 = 关闭）。
 *  IPC / 手机载荷是信任边界：非对象、非布尔一律回退关闭（与
 *  `claudeSkillProposals` 同口径）。v1 没有自定义规则字段，故无需逐条校验。 */
function sanitizeUsageGrouping(raw: unknown): UsageGroupingSettings {
  const enabled = !!raw && typeof raw === 'object' && (raw as { enabled?: unknown }).enabled === true;
  return { enabled };
}

/** 排除费率 key 消毒：字符串 trim + 小写、去重、剔空。 */
function sanitizePricingExcluded(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim().toLowerCase())
      .filter((x) => !!x),
  )];
}

/** 用户费率覆盖消毒：单档三值须为 ≥0 有限数，model 归一（trim + 小写）、
 *  currency 只接受 usd/cny（缺省 = usd，不落字段以兼容旧数据）、
 *  offpeak 可选同校验且须带至少一条合法窗口（UTC 0–24、start≠end，允许环绕）、
 *  workdaysOnly（非工作日全天谷价）布尔透传；
 *  ignoredSyncFp（忽略同步指纹）字符串透传；剔非法条目、同名去重（保留最后一条）。 */
function sanitizeUserPricing(raw: unknown): PricingEntry[] {
  if (!Array.isArray(raw)) return [];
  const tier = (v: unknown): PricingTier | undefined => {
    if (!v || typeof v !== 'object') return undefined;
    const t = v as Record<string, unknown>;
    return ['input', 'output', 'cacheRead'].every((k) => typeof t[k] === 'number' && Number.isFinite(t[k]) && (t[k] as number) >= 0)
      ? { input: t.input as number, output: t.output as number, cacheRead: t.cacheRead as number }
      : undefined;
  };
  const windows = (v: unknown): { start: number; end: number }[] | undefined => {
    if (!Array.isArray(v) || v.length === 0) return undefined;
    const out: { start: number; end: number }[] = [];
    for (const w of v) {
      if (!w || typeof w !== 'object') return undefined;
      const { start, end } = w as Record<string, unknown>;
      const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 24;
      if (!ok(start) || !ok(end) || start === end) return undefined;
      out.push({ start, end });
    }
    return out;
  };
  const byKey = new Map<string, PricingEntry>();
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const e = r as Record<string, unknown>;
    const model = typeof e.model === 'string' ? e.model.trim().toLowerCase() : '';
    const base = tier(e);
    if (!model || !base) continue;
    const currency = (v: unknown): PricingCurrency | undefined => (v === 'usd' || v === 'cny' ? v : undefined);
    const entry: PricingEntry = { model, ...base };
    const cur = currency(e.currency);
    if (cur === 'cny') entry.currency = cur;
    // 按上下文长度分档：每档三值同 tier 校验；max 可选（缺省 = 无上限）。
    if (Array.isArray(e.contextTiers) && e.contextTiers.length > 0) {
      const parsed: PricingEntry['contextTiers'] = [];
      for (const r of e.contextTiers) {
        if (!r || typeof r !== 'object') continue;
        const t = r as Record<string, unknown>;
        const base2 = tier(t);
        if (!base2) continue;
        const max = typeof t.max === 'number' && Number.isFinite(t.max) && t.max >= 0 ? t.max : undefined;
        parsed.push({ ...base2, ...(max !== undefined ? { max } : {}) });
      }
      if (parsed.length > 0) {
        parsed.sort((a, b) => (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY));
        entry.contextTiers = parsed;
      }
    }
    const op = tier(e.offpeak);
    const ws = windows((e.offpeak as Record<string, unknown> | undefined)?.windows);
    if (op && ws) {
      entry.offpeak = { ...op, windows: ws };
      const tz = (e.offpeak as Record<string, unknown> | undefined)?.timezone;
      if (tz === 'utc' || tz === 'beijing') entry.offpeak.timezone = tz;
      // 非工作日全天谷价：只有显式 true 才落字段（缺省 = 旧行为，兼容存量条目）。
      if ((e.offpeak as Record<string, unknown> | undefined)?.workdaysOnly === true) entry.offpeak.workdaysOnly = true;
    }
    if (typeof e.ignoredSyncFp === 'string' && e.ignoredSyncFp) entry.ignoredSyncFp = e.ignoredSyncFp;
    byKey.set(model, entry); // 同名后者覆盖前者
  }
  return [...byKey.values()];
}

/** Backfill fields added over time; silently drop the legacy provider
 *  store (legacy builds kept providers/keys in settings.json). */
function migrate(stored: Record<string, unknown>): AppSettings {
  const s = stored as Partial<AppSettings> & {
    providers?: unknown;
    defaultModelId?: unknown;
    theme?: 'notion' | 'light' | 'dark';
    /** 旧版单一切号阈值 — 拆 5h/7d 双阈值前的字段，迁移时双窗同值回填保持旧行为。 */
    antigravityQuotaThreshold?: unknown;
    /** 旧版 claude 专属看门狗键 — 正名全引擎 engineTurnTimeoutMin 前的字段。 */
    claudeTurnTimeoutMin?: unknown;
    /** 退役引擎 id `omp-rpc` 的隐藏模型黑名单（2026-10-21 正名；migrate 时并入 ompHiddenModels）。 */
    ompRpcHiddenModels?: unknown;
  };

  // ── 引擎正名迁移 omp-rpc → omp（幂等；必须早于下方 sanitize）──────────────
  // 2026-10-21 起 oh-my-pi 只剩一条协议壳，引擎 id 由 `omp-rpc` 正名为 `omp`。
  // ENGINE_IDS 已不含旧值：若先 sanitize，旧配置会被静默丢掉。合并只补空缺，
  // 当前引擎已有的显式值优先；重复执行结果不变。
  const legacyOmpRpcHidden = Array.isArray(s.ompRpcHiddenModels)
    ? s.ompRpcHiddenModels.filter((x): x is string => typeof x === 'string')
    : [];
  const ompHidden = Array.isArray(s.ompHiddenModels)
    ? s.ompHiddenModels.filter((x): x is string => typeof x === 'string')
    : [];
  s.ompHiddenModels = [...new Set([...ompHidden, ...legacyOmpRpcHidden])];

  const engineDefaultsRaw = s.engineDefaults as Record<string, unknown> | undefined;
  const legacyDefaults = engineDefaultsRaw?.[LEGACY_ENGINE_ID_OMP_RPC];
  if (engineDefaultsRaw && legacyDefaults && typeof legacyDefaults === 'object') {
    const target = engineDefaultsRaw.omp;
    // 两键同存（异常路径）时以 `omp-rpc`（较新世代）为准；只有 ACP 时代键的用户不受影响。
    engineDefaultsRaw.omp = {
      ...(target && typeof target === 'object' ? (target as Record<string, unknown>) : {}),
      ...(legacyDefaults as Record<string, unknown>),
    };
    delete engineDefaultsRaw[LEGACY_ENGINE_ID_OMP_RPC];
    s.engineDefaults = engineDefaultsRaw as AppSettings['engineDefaults'];
  }

  const subagentRolesRaw = s.subagentRoles as unknown as Record<string, unknown> | undefined;
  const legacyRoles = subagentRolesRaw?.[LEGACY_ENGINE_ID_OMP_RPC];
  if (subagentRolesRaw && Array.isArray(legacyRoles)) {
    const target = Array.isArray(subagentRolesRaw.omp) ? (subagentRolesRaw.omp as unknown[]) : [];
    const seen = new Set<string>();
    const merged: unknown[] = [];
    // 旧键（omp-rpc，较新世代）在前：同 slug 以它为准；ACP 时代独有的 slug 原样保留。
    for (const item of [...legacyRoles, ...target]) {
      const slug = item && typeof item === 'object' ? (item as { slug?: unknown }).slug : undefined;
      if (typeof slug === 'string') {
        if (seen.has(slug)) continue;
        seen.add(slug);
      }
      merged.push(item);
    }
    subagentRolesRaw.omp = merged;
    delete subagentRolesRaw[LEGACY_ENGINE_ID_OMP_RPC];
    s.subagentRoles = subagentRolesRaw as AppSettings['subagentRoles'];
  }

  // ── MCP 注册表引擎启用位 omp-rpc → omp（幂等；必须早于 sanitizeMcpServers）──
  // MCP_ENGINE_IDS 已不含旧值：只给旧 `omp-rpc` 勾选过 server 的条目会被消毒成
  // 「未启用任何引擎」，升级后该 server 不再注入 omp 会话（设置页也显示未启用）。
  // 合并口径与上面一致：当前引擎已有显式值优先；旧键无论真假都清除。
  const mcpServersRaw: unknown = s.mcpServers;
  if (Array.isArray(mcpServersRaw)) {
    let migratedFlags = 0;
    for (const item of mcpServersRaw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const engines = (item as { engines?: unknown }).engines;
      if (!engines || typeof engines !== 'object' || Array.isArray(engines)) continue;
      const flags = engines as Record<string, unknown>;
      if (flags[LEGACY_ENGINE_ID_OMP_RPC] === true && typeof flags.omp !== 'boolean') {
        flags.omp = true;
        migratedFlags += 1;
      }
      delete flags[LEGACY_ENGINE_ID_OMP_RPC];
    }
    if (migratedFlags > 0) {
      log.info('settings', 'mcp server engine flags migrated: omp-rpc -> omp', {
        entries: migratedFlags,
        phase: 'migrate',
      });
    }
  }

  // ── 视觉目标 omp-rpc → omp（幂等；必须早于 sanitizeVision）──────────────
  // sanitizeVision 按 ENGINE_IDS 过滤，而 ENGINE_IDS 已不含旧值：不先合并的话，
  // 用户为旧 `omp-rpc` 勾选的视觉模型名单会在加载时被**静默丢弃**（omp 目标为空
  // → isVisionTarget 恒 false → 自动转写静默失效，设置页也看不到残留线索）。
  // 合并口径与上面几条一致：当前目标已有值优先；models 取并集（当前在前、去重）。
  const visionRaw = s.vision as unknown as Record<string, unknown> | undefined;
  const visionTargets = visionRaw && Array.isArray(visionRaw.targets) ? (visionRaw.targets as unknown[]) : undefined;
  if (visionRaw && visionTargets) {
    const isTargetRecord = (t: unknown): t is Record<string, unknown> =>
      !!t && typeof t === 'object' && !Array.isArray(t);
    const legacyTargets = visionTargets.filter(
      (t): t is Record<string, unknown> => isTargetRecord(t) && t.engine === LEGACY_ENGINE_ID_OMP_RPC,
    );
    if (legacyTargets.length) {
      const modelsOf = (t: Record<string, unknown>): string[] =>
        Array.isArray(t.models)
          ? t.models.filter((m): m is string => typeof m === 'string' && !!m.trim()).map((m) => m.trim())
          : [];
      const legacyModels = [...new Set(legacyTargets.flatMap(modelsOf))];
      // 当前目标（omp）缺失时沿用旧条目的 onError；非法值交给 sanitizeVision 回落。
      const legacyOnError = legacyTargets.find((t) => t.onError === 'block' || t.onError === 'note')?.onError;
      const kept = visionTargets.filter((t) => !(isTargetRecord(t) && t.engine === LEGACY_ENGINE_ID_OMP_RPC));
      const target = kept.find((t) => isTargetRecord(t) && t.engine === 'omp');
      if (isTargetRecord(target)) {
        target.models = [...new Set([...modelsOf(target), ...legacyModels])];
        // 旧目标（omp-rpc，较新世代）的 onError 优先；它没有合法值时保留当前目标的值。
        if (legacyOnError !== undefined) target.onError = legacyOnError;
      } else {
        kept.push({
          engine: 'omp',
          models: legacyModels,
          ...(legacyOnError !== undefined ? { onError: legacyOnError } : {}),
        });
      }
      visionRaw.targets = kept;
      s.vision = visionRaw as unknown as AppSettings['vision'];
      log.info('settings', 'vision targets migrated: omp-rpc -> omp', {
        models: legacyModels.length,
        phase: 'migrate',
      });
    }
  }

  // ── 赛马角色默认引擎 omp-rpc → omp（幂等）────────────────────────────────
  // race.roles 仍可能存着旧值：不迁移则新开赛马在 spawnRole →
  // SessionManager.buildAdapter 抛「未知引擎」（且角色会话已按 omp 迁移时，
  // 只读角色会因旧引擎名误判 planMode 而漏挂 READONLY_GUARD）。
  // 非法/未知引擎回落该角色默认并留痕（与其它设置消毒同口径）。
  const raceRolesRaw: unknown = s.race?.roles;
  const raceRoles: Record<string, RaceRoleDefaultSetting> = {};
  if (raceRolesRaw && typeof raceRolesRaw === 'object' && !Array.isArray(raceRolesRaw)) {
    for (const [role, raw] of Object.entries(raceRolesRaw as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        log.warn('settings', 'race role config invalid, using default', { role, phase: 'migrate' });
        continue;
      }
      const entry = raw as Record<string, unknown>;
      const fallback = DEFAULTS.race.roles[role]?.engine ?? DEFAULTS.race.roles.racerA?.engine ?? 'codex';
      let engine: EngineId;
      if (entry.engine === LEGACY_ENGINE_ID_OMP_RPC) {
        engine = 'omp';
        log.info('settings', 'race role engine migrated: omp-rpc -> omp', { role, phase: 'migrate' });
      } else if (typeof entry.engine === 'string' && (ENGINE_IDS as string[]).includes(entry.engine)) {
        engine = entry.engine as EngineId;
      } else {
        engine = fallback;
        log.warn('settings', 'race role engine unknown, falling back to default', {
          role,
          engine: typeof entry.engine === 'string' ? entry.engine : typeof entry.engine,
          fallback,
          phase: 'migrate',
        });
      }
      raceRoles[role] = {
        engine,
        modelId: typeof entry.modelId === 'string' ? entry.modelId : '',
        ...(typeof entry.effort === 'string' ? { effort: entry.effort } : {}),
      };
    }
  }

  // ── 文档附件模型级覆盖的引擎 id 正名（幂等；必须早于 sanitizeDocumentAttachments）──
  // sanitizeDocumentAttachments 按 ENGINE_IDS 过滤条目 —— 旧 `omp-rpc` 条目会在加载时
  // 被静默丢弃（该模型的附件策略悄悄回落到默认），故先就地改名。
  const docRaw = s.documentAttachments as unknown as Record<string, unknown> | undefined;
  if (docRaw && Array.isArray(docRaw.overrides)) {
    let renamed = 0;
    for (const item of docRaw.overrides as unknown[]) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const o = item as Record<string, unknown>;
      if (o.engine === LEGACY_ENGINE_ID_OMP_RPC) {
        o.engine = 'omp';
        renamed += 1;
      }
    }
    if (renamed > 0) {
      log.info('settings', 'document attachment overrides migrated: omp-rpc -> omp', {
        entries: renamed,
        phase: 'migrate',
      });
    }
  }

  return {
    themeMode: s.themeMode ?? (s.theme === 'dark' ? 'dark' : DEFAULTS.themeMode),
    motionPack: sanitizeMotionPack(s.motionPack),
    language: s.language ?? DEFAULTS.language,
    closeBehavior: s.closeBehavior === 'quit' ? 'quit' : 'tray',
    folderPickerMode: s.folderPickerMode === 'native' ? 'native' : 'builtin',
    // 合法值原样保留；缺字段/脏值回退平台默认（Windows 'roots' / 其余 'home'）。
    folderPickerStart:
      s.folderPickerStart === 'home' || s.folderPickerStart === 'roots'
        ? s.folderPickerStart
        : DEFAULTS.folderPickerStart,
    defaultPermissionMode:
      (s.defaultPermissionMode as string) === 'plan'
        ? DEFAULTS.defaultPermissionMode
        : (s.defaultPermissionMode ?? DEFAULTS.defaultPermissionMode),
    sendKey: s.sendKey ?? DEFAULTS.sendKey,
    defaultPlanMode: typeof s.defaultPlanMode === 'boolean' ? s.defaultPlanMode : DEFAULTS.defaultPlanMode,
    cronParallelConcurrency:
      typeof s.cronParallelConcurrency === 'number' && Number.isFinite(s.cronParallelConcurrency)
        ? Math.max(1, Math.min(20, Math.round(s.cronParallelConcurrency)))
        : DEFAULTS.cronParallelConcurrency,
    notifications: { ...DEFAULTS.notifications, ...(s.notifications ?? {}) },
    errorRetry: sanitizeErrorRetry(s.errorRetry),
    titleGen: { ...DEFAULTS.titleGen, ...(s.titleGen ?? {}) },
    workspaces: s.workspaces ?? [],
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
      subagentRoles: sanitizeSubagentRoles(s.subagentRoles),
      // 引擎内置代理开关（进程级 env 注入集）：非法条目丢弃，空表 = 不注入。
      ...(sanitizeBuiltinAgentSwitches(s.builtinAgentSwitches)
        ? { builtinAgentSwitches: sanitizeBuiltinAgentSwitches(s.builtinAgentSwitches) }
        : {}),
      // 同名接管（默认关闭）：非法键丢弃，空表 = 不接管。
      ...(sanitizeBuiltinAgentTakeovers(s.builtinAgentTakeovers)
        ? { builtinAgentTakeovers: sanitizeBuiltinAgentTakeovers(s.builtinAgentTakeovers) }
        : {}),

    claudeMcpConfig: typeof s.claudeMcpConfig === 'string' ? s.claudeMcpConfig : DEFAULTS.claudeMcpConfig,
    claudeCliPath: typeof s.claudeCliPath === 'string' ? s.claudeCliPath : DEFAULTS.claudeCliPath,
    claudeSkillProposals:
      typeof s.claudeSkillProposals === 'boolean' ? s.claudeSkillProposals : DEFAULTS.claudeSkillProposals,
    dshEnabled: typeof s.dshEnabled === 'boolean' ? s.dshEnabled : DEFAULTS.dshEnabled,
    dshCliPath: typeof s.dshCliPath === 'string' ? s.dshCliPath : DEFAULTS.dshCliPath,
    dshSourceDir: typeof s.dshSourceDir === 'string' ? s.dshSourceDir : DEFAULTS.dshSourceDir,
    // 活性看门狗分钟数（全引擎）：0–720 取整；0 = 关闭（超长无人值守任务显式放手）。
    engineTurnTimeoutMin: timeoutMin(s.engineTurnTimeoutMin) ?? timeoutMin(s.claudeTurnTimeoutMin) ?? DEFAULTS.engineTurnTimeoutMin,
    workspaceAutoTrust: typeof s.workspaceAutoTrust === 'boolean' ? s.workspaceAutoTrust : DEFAULTS.workspaceAutoTrust,
    browserUse: sanitizeBrowserUseSettings(s.browserUse, s as { browserUse?: unknown; browserUseMode?: unknown; browserUseWarmStart?: unknown; browserNavWhitelist?: unknown }),
    computerUse: typeof s.computerUse === 'boolean' ? s.computerUse : DEFAULTS.computerUse,
    computerUseMode: s.computerUseMode === 'background' ? 'background' : DEFAULTS.computerUseMode,
    // 四个档位都是合法用户值（both 不再等于默认值，必须显式放行，否则被消毒成默认档）。
    controlGlow:
      s.controlGlow === 'off' || s.controlGlow === 'browser' || s.controlGlow === 'computer' || s.controlGlow === 'both'
        ? s.controlGlow
        : DEFAULTS.controlGlow,
    pet: s.pet === 'overlay' ? 'overlay' : s.pet === 'desktop' ? 'desktop' : s.pet === 'off' ? 'off' : DEFAULTS.pet,
    petPos: sanitizePetPos(s.petPos),
    vision: sanitizeVision(s.vision),
    documentAttachments: sanitizeDocumentAttachments(s.documentAttachments),
    browser: sanitizeBrowserSettings(s.browser),
    fsGuard: sanitizeFsGuardRules(s.fsGuard),
    shadowGit: sanitizeShadowGitSettings(s.shadowGit),
    deviceMonitor: sanitizeDeviceThresholds(
      (s.deviceMonitor && typeof s.deviceMonitor === 'object' ? s.deviceMonitor : {}) as Record<string, unknown>,
    ),
    mcpServers: sanitizeMcpServers(s.mcpServers),
    skills: sanitizeSkills(s.skills),
    userPricing: sanitizeUserPricing(s.userPricing),
    pricingExcluded: sanitizePricingExcluded(s.pricingExcluded),
    displayCurrency: s.displayCurrency === 'cny' ? 'cny' : 'usd',
    cnyRate: typeof s.cnyRate === 'number' && Number.isFinite(s.cnyRate) && s.cnyRate > 0 ? s.cnyRate : DEFAULTS.cnyRate,
    usageGrouping: sanitizeUsageGrouping(s.usageGrouping),
    mcpManager: typeof s.mcpManager === 'boolean' ? s.mcpManager : DEFAULTS.mcpManager,
    skillManager: typeof s.skillManager === 'boolean' ? s.skillManager : DEFAULTS.skillManager,
    race: {
      enableRacerC: s.race?.enableRacerC ?? DEFAULTS.race.enableRacerC,
      defaultPreJudgeMode: s.race?.defaultPreJudgeMode ?? DEFAULTS.race.defaultPreJudgeMode,
      defaultDesignateStrategy: s.race?.defaultDesignateStrategy,
      worktreeIsolation:
        typeof s.race?.worktreeIsolation === 'boolean' ? s.race.worktreeIsolation : DEFAULTS.race.worktreeIsolation,
      diffReview: typeof s.race?.diffReview === 'boolean' ? s.race.diffReview : DEFAULTS.race.diffReview,
      raceReport: typeof s.race?.raceReport === 'boolean' ? s.race.raceReport : DEFAULTS.race.raceReport,
      snapshotReplay:
        typeof s.race?.snapshotReplay === 'boolean' ? s.race.snapshotReplay : DEFAULTS.race.snapshotReplay,
      diffArena: typeof s.race?.diffArena === 'boolean' ? s.race.diffArena : DEFAULTS.race.diffArena,
      roleLibrary: typeof s.race?.roleLibrary === 'boolean' ? s.race.roleLibrary : DEFAULTS.race.roleLibrary,
      resumeTimeline: typeof s.race?.resumeTimeline === 'boolean' ? s.race.resumeTimeline : DEFAULTS.race.resumeTimeline,
      roles: { ...DEFAULTS.race.roles, ...raceRoles },
    },
    quickOpen: typeof s.quickOpen === 'boolean' ? s.quickOpen : DEFAULTS.quickOpen,
    quickOpenIndexLimit:
      typeof s.quickOpenIndexLimit === 'number' && Number.isFinite(s.quickOpenIndexLimit)
        ? Math.max(50, Math.round(s.quickOpenIndexLimit))
        : DEFAULTS.quickOpenIndexLimit,
    aiVault: typeof s.aiVault === 'boolean' ? s.aiVault : DEFAULTS.aiVault,
    budgetGuard: typeof s.budgetGuard === 'boolean' ? s.budgetGuard : DEFAULTS.budgetGuard,
    cliEnabled: typeof s.cliEnabled === 'boolean' ? s.cliEnabled : DEFAULTS.cliEnabled,
    externalTriggers: typeof s.externalTriggers === 'boolean' ? s.externalTriggers : DEFAULTS.externalTriggers,
    notifyCenter: typeof s.notifyCenter === 'boolean' ? s.notifyCenter : DEFAULTS.notifyCenter,
    agentStatus: typeof s.agentStatus === 'boolean' ? s.agentStatus : DEFAULTS.agentStatus,
    terminalScrollback:
      typeof s.terminalScrollback === 'boolean' ? s.terminalScrollback : DEFAULTS.terminalScrollback,
    onboardingCompleted:
      typeof s.onboardingCompleted === 'boolean' ? s.onboardingCompleted : DEFAULTS.onboardingCompleted,
    logRetentionDays: retentionDays(s.logRetentionDays),
    codeCollapseThreshold:
      typeof s.codeCollapseThreshold === 'number' && Number.isFinite(s.codeCollapseThreshold)
        ? Math.max(0, Math.min(200, Math.round(s.codeCollapseThreshold)))
        : DEFAULTS.codeCollapseThreshold,
    htmlPreviewEnabled:
      typeof s.htmlPreviewEnabled === 'boolean' ? s.htmlPreviewEnabled : DEFAULTS.htmlPreviewEnabled,
    htmlPreviewExternalResources:
      typeof s.htmlPreviewExternalResources === 'boolean'
        ? s.htmlPreviewExternalResources
        : DEFAULTS.htmlPreviewExternalResources,
    panelDefaultWidth:
      typeof s.panelDefaultWidth === 'number' && Number.isFinite(s.panelDefaultWidth)
        ? Math.max(200, Math.min(1140, Math.round(s.panelDefaultWidth)))
        : DEFAULTS.panelDefaultWidth,
    treeMiniWidth:
      typeof s.treeMiniWidth === 'number' && Number.isFinite(s.treeMiniWidth)
        ? Math.max(180, Math.min(320, Math.round(s.treeMiniWidth)))
        : DEFAULTS.treeMiniWidth,
    windowBounds: sanitizeWindowBounds(s.windowBounds),
    zoomFactor: sanitizeZoomFactor(s.zoomFactor),
    remote: sanitizeRemoteSettings(s.remote),
    openAtLogin: typeof s.openAtLogin === 'boolean' ? s.openAtLogin : undefined,
    engineDefaults: sanitizeEngineDefaults(s.engineDefaults),
    stt: s.stt ? sanitizeSTTSettings(s.stt) : DEFAULTS.stt,
      ...(sanitizeKimiSubagentModel(s.kimiSubagentModel) ? { kimiSubagentModel: sanitizeKimiSubagentModel(s.kimiSubagentModel) } : {}),

  };
}

/** 远程控制身份（hostId / hostSecret / 设备台账）——独立落盘 remote-identity.json。
 *  2026-09-15 磁盘写满事故教训：身份与高频重写的偏好设置共用 settings.json，
 *  文件被 ENOSPC 截断后身份连带丢失（hostId/secret 重置 + 设备台账清空），全端失联。
 *  分离后偏好文件损坏不再连坐身份；get()/set() 对外接口不变——读取时合并、
 *  写入时拆分，settings.json 落盘投影恒剥离身份字段。 */
interface RemoteIdentity {
  hostId: string;
  hostSecretEncrypted: string;
  devices: RemoteDeviceRecord[];
}

const EMPTY_IDENTITY: RemoteIdentity = { hostId: '', hostSecretEncrypted: '', devices: [] };

function sameDevices(a: RemoteDeviceRecord[], b: RemoteDeviceRecord[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((d, i) => {
    const e = b[i]!;
    return (
      d.deviceId === e.deviceId &&
      d.deviceName === e.deviceName &&
      d.tokenHash === e.tokenHash &&
      d.pairedAt === e.pairedAt &&
      d.lastSeenAt === e.lastSeenAt
    );
  });
}

/** 把补丁里以引擎 id 为键/字段的退役值 `omp-rpc` 就地归一为 `omp`（幂等）。
 *
 *  `set()` **不跑 migrate**（旧版移动端 / 手编 IPC 载荷会直接写进来），而下游的
 *  `mergeEngineDefaultsPatch` / `sanitizeSubagentRoles` / `sanitizeVision` /
 *  `sanitizeDocumentAttachments` 一律按 `ENGINE_IDS` 白名单丢弃未知引擎 ——
 *  不在这里归一就是**静默落空**（用户改了设置却没生效，两端都不报错）。
 *  合并口径与 `migrate` 一致：当前引擎已有的显式值优先。 */
function normalizeLegacyEngineIdsInPatch(patch: Partial<AppSettings>): Partial<AppSettings> {
  const legacy = LEGACY_ENGINE_ID_OMP_RPC;
  const out: Partial<AppSettings> = { ...patch };
  const raw = out as Record<string, unknown>;

  // 隐藏模型整表（旧 JSON 键名是驼峰形态，不是引擎 id）
  const legacyHidden = raw[LEGACY_OMP_RPC_HIDDEN_MODELS_KEY];
  if (Array.isArray(legacyHidden)) {
    const legacyList = legacyHidden.filter((x): x is string => typeof x === 'string');
    const cur = Array.isArray(out.ompHiddenModels) ? out.ompHiddenModels : [];
    out.ompHiddenModels = [...new Set([...cur, ...legacyList])];
    delete raw[LEGACY_OMP_RPC_HIDDEN_MODELS_KEY];
  }

  // engineDefaults：整键改名（先浅拷容器，绝不改写调用方传入的 patch 对象）
  if (out.engineDefaults && typeof out.engineDefaults === 'object') {
    const rec = { ...(out.engineDefaults as Record<string, unknown>) };
    const legacyEntry = rec[legacy];
    if (legacyEntry && typeof legacyEntry === 'object' && !Array.isArray(legacyEntry)) {
      const cur = rec.omp;
      // 两键同存时以退役 id（`omp-rpc`，较新世代）为准。
      rec.omp = {
        ...(cur && typeof cur === 'object' ? (cur as Record<string, unknown>) : {}),
        ...(legacyEntry as Record<string, unknown>),
      };
      delete rec[legacy];
      out.engineDefaults = rec as AppSettings['engineDefaults'];
    }
  }

  // subagentRoles：整键改名（两键同存时以退役 id 的较新表为准）
  if (out.subagentRoles && typeof out.subagentRoles === 'object') {
    const rec = { ...(out.subagentRoles as unknown as Record<string, unknown>) };
    if (Array.isArray(rec[legacy])) {
      rec.omp = rec[legacy];
      delete rec[legacy];
      out.subagentRoles = rec as AppSettings['subagentRoles'];
    }
  }

  // vision.targets / documentAttachments.overrides / race.roles：容器里的 engine 字段
  if (out.vision && Array.isArray(out.vision.targets)) {
    let touched = false;
    const targets = out.vision.targets.map((t) => {
      if ((t.engine as string) === legacy) {
        touched = true;
        return { ...t, engine: coerceEngineId(t.engine as string) };
      }
      return t;
    });
    if (touched) out.vision = { ...out.vision, targets };
  }
  if (out.documentAttachments && Array.isArray(out.documentAttachments.overrides)) {
    let touched = false;
    const overrides = out.documentAttachments.overrides.map((o) => {
      if ((o.engine as string) === legacy) {
        touched = true;
        return { ...o, engine: coerceEngineId(o.engine as string) };
      }
      return o;
    });
    if (touched) out.documentAttachments = { ...out.documentAttachments, overrides };
  }
  if (out.race && out.race.roles && typeof out.race.roles === 'object') {
    let touched = false;
    const roles: Record<string, RaceRoleDefaultSetting> = {};
    for (const [role, cfg] of Object.entries(out.race.roles)) {
      if (cfg && (cfg.engine as string) === legacy) {
        roles[role] = { ...cfg, engine: 'omp' };
        touched = true;
      } else {
        roles[role] = cfg;
      }
    }
    if (touched) out.race = { ...out.race, roles };
  }
  return out;
}

export class SettingsStore {
  private cached: AppSettings | undefined;
  private identity: RemoteIdentity | undefined;
  private settingsCorrupt = false;
  private identityCorrupt = false;

  constructor(private readonly dir = app.getPath('userData')) {}

  private get file(): string {
    return join(this.dir, 'settings.json');
  }

  private get identityFile(): string {
    return join(this.dir, 'remote-identity.json');
  }

  /** 启动自检：设置/身份文件是否因损坏回退（index.ts 据此对用户告警，不再静默）。 */
  corruptLoadInfo(): { settings: boolean; identity: boolean } {
    this.get(); // 强制完成惰性加载（含身份文件）
    return { settings: this.settingsCorrupt, identity: this.identityCorrupt };
  }

  /** 身份文件惰性加载；解析失败留证后按「无身份」处理（远程需重新配置/配对）。 */
  private loadIdentity(): RemoteIdentity {
    if (this.identity) return this.identity;
    let id = EMPTY_IDENTITY;
    if (existsSync(this.identityFile)) {
      try {
        const raw = readFileSync(this.identityFile, 'utf8').replace(/^\uFEFF/, '');
        const r = sanitizeRemoteSettings(JSON.parse(raw));
        if (r) id = { hostId: r.hostId, hostSecretEncrypted: r.hostSecretEncrypted, devices: r.devices };
      } catch (err) {
        this.identityCorrupt = true;
        const kept = retainCorruptCopy(this.identityFile);
        log.error('settings', 'failed to read remote-identity.json, identity unavailable', { file: this.identityFile, kept }, err);
      }
    }
    this.identity = id;
    return id;
  }

  private persistIdentity(): void {
    if (!this.identity) return;
    mkdirSync(this.dir, { recursive: true });
    try {
      writeJsonAtomicSync(this.identityFile, this.identity);
    } catch (err) {
      reportPersistError('settings', this.identityFile, err);
    }
  }

  get(): AppSettings {
    if (this.cached) return this.cached;
    let settings = { ...DEFAULTS };
    let diskRemoteHadIdentity = false;
    if (existsSync(this.file)) {
      try {
        // BOM 容忍：外部工具（如 PowerShell）重写过的文件可能带 UTF-8 BOM。
        const raw = readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
        settings = migrate(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        // 损坏留证：被截断的 JSON 往往大部分内容还在，留证才能事后人工捞回配置。
        this.settingsCorrupt = true;
        const kept = retainCorruptCopy(this.file);
        log.error('settings', 'failed to read settings.json, using defaults', { file: this.file, kept }, err);
      }
    }
    // 身份迁移（一次性）：旧版身份字段在 settings.json 内 → 挪到 remote-identity.json
    // 权威源；随后的 persist 落盘投影自动把 settings.json 里的身份字段剥离。
    const diskRemote = settings.remote;
    if (diskRemote && (diskRemote.hostId || diskRemote.hostSecretEncrypted || diskRemote.devices.length)) {
      diskRemoteHadIdentity = true;
      const cur = this.loadIdentity();
      if (!cur.hostId && !cur.hostSecretEncrypted && cur.devices.length === 0) {
        this.identity = { hostId: diskRemote.hostId, hostSecretEncrypted: diskRemote.hostSecretEncrypted, devices: diskRemote.devices };
        this.persistIdentity();
      }
    }
    const identity = this.loadIdentity();
    const hasIdentity = !!(identity.hostId || identity.hostSecretEncrypted || identity.devices.length);
    if (settings.remote || hasIdentity) {
      const base = settings.remote ?? sanitizeRemoteSettings({})!;
      settings = {
        ...settings,
        remote: { ...base, hostId: identity.hostId, hostSecretEncrypted: identity.hostSecretEncrypted, devices: identity.devices },
      };
    }
    this.cached = settings;
    if (diskRemoteHadIdentity) this.persist(settings);
    return settings;
  }

  set(patch: Partial<AppSettings>): AppSettings {
    // 退役引擎 id 归一必须**先于**任何 merge/sanitize：后者按 ENGINE_IDS 白名单
    // 丢弃未知引擎，归一晚了就是静默落空（见该函数的注释）。
    patch = normalizeLegacyEngineIdsInPatch(patch);
    // 注册表字段走与 migrate 同一套逐条校验（set 通道同样可能收到非法条目）。
    const clean: Partial<AppSettings> = { ...patch };
    if (patch.mcpServers !== undefined) clean.mcpServers = sanitizeMcpServers(patch.mcpServers);
    if (patch.motionPack !== undefined) clean.motionPack = sanitizeMotionPack(patch.motionPack);
    if (patch.claudeSkillProposals !== undefined) {
      // IPC 载荷是信任边界：非布尔一律回退 false（与 migrate 同口径）。
      clean.claudeSkillProposals = typeof patch.claudeSkillProposals === 'boolean' ? patch.claudeSkillProposals : false;
    }
    if (patch.skills !== undefined) clean.skills = sanitizeSkills(patch.skills);
      if (patch.subagentRoles !== undefined) {
        // 逐引擎合并（先合并再 sanitize：sanitize 会丢空数组键，之后就分不清
        // 「清空该引擎」与「未提供」）—— 跨端只提交自己改的引擎，整字段覆盖会
        // 洗掉其它引擎的角色表（同 engineDefaults 的教训）。
        clean.subagentRoles = sanitizeSubagentRoles(
          mergeSubagentRolesPatch(this.get().subagentRoles, patch.subagentRoles),
        );
      }
      if (patch.kimiSubagentModel !== undefined) clean.kimiSubagentModel = sanitizeKimiSubagentModel(patch.kimiSubagentModel);
      // 引擎内置代理开关：整体覆盖（用户取消勾选即从集合里移除；空数组 = 清空 → undefined）。
      if (patch.builtinAgentSwitches !== undefined) {
        clean.builtinAgentSwitches = sanitizeBuiltinAgentSwitches(patch.builtinAgentSwitches);
      }
      if (patch.builtinAgentTakeovers !== undefined) {
        clean.builtinAgentTakeovers = sanitizeBuiltinAgentTakeovers(patch.builtinAgentTakeovers);
      }

    if (patch.userPricing !== undefined) clean.userPricing = sanitizeUserPricing(patch.userPricing);
    if (patch.pricingExcluded !== undefined) clean.pricingExcluded = sanitizePricingExcluded(patch.pricingExcluded);
    if (patch.displayCurrency !== undefined) clean.displayCurrency = patch.displayCurrency === 'cny' ? 'cny' : 'usd';
    if (patch.cnyRate !== undefined && Number.isFinite(patch.cnyRate) && patch.cnyRate > 0) clean.cnyRate = patch.cnyRate;
    if (patch.usageGrouping !== undefined) clean.usageGrouping = sanitizeUsageGrouping(patch.usageGrouping);
    if (patch.vision !== undefined) clean.vision = sanitizeVision(patch.vision);
    if (patch.documentAttachments !== undefined) clean.documentAttachments = sanitizeDocumentAttachments(patch.documentAttachments);
    if (patch.browser !== undefined) clean.browser = sanitizeBrowserSettings(patch.browser);
    if (patch.browserUse !== undefined) clean.browserUse = sanitizeBrowserUseSettings({ ...this.get().browserUse, ...patch.browserUse }, {});
    if (patch.remote !== undefined) clean.remote = sanitizeRemoteSettings(patch.remote);
    if (patch.errorRetry !== undefined) clean.errorRetry = sanitizeErrorRetry({ ...this.get().errorRetry, ...patch.errorRetry });
    if (patch.shadowGit !== undefined) clean.shadowGit = sanitizeShadowGitSettings({ ...this.get().shadowGit, ...patch.shadowGit });
    // 硬件告警阈值：与 migrate 共用同一消毒（set 通道同样可能收到越界/非法值）；
    // 非法输入保留用户原值（传 current 作 fallback），不静默重置为默认。
    if (patch.deviceMonitor !== undefined) {
      const cur = this.get().deviceMonitor;
      clean.deviceMonitor = sanitizeDeviceThresholds({ ...cur, ...patch.deviceMonitor }, cur);
    }
    // 写入路径必须传 current：用户清空某字段（如全选删除 projectId 准备重输）时
    // patch 带空字段，无兜底会把整套 Vertex 凭据连同私钥静默删掉。
    if (patch.stt !== undefined) clean.stt = sanitizeSTTSettings(
      { ...(this.get().stt ?? defaultSTTSettings()), ...patch.stt },
      this.get().stt?.vertex,
    );
    // engineDefaults 是「每引擎一条」映射：按引擎维度合并（未提供的引擎保留原值，
    //  '' / null / 纯空白 = 清除该字段），避免部分表写入洗掉其它引擎的默认值。
    if (patch.engineDefaults !== undefined) {
      clean.engineDefaults = mergeEngineDefaultsPatch(this.get().engineDefaults, patch.engineDefaults);
    }
    // 身份字段拆分写 remote-identity.json（settings.json 落盘投影由 persist 剥离）。
    if (clean.remote) {
      const { hostId, hostSecretEncrypted, devices } = clean.remote;
      const prevId = this.loadIdentity();
      if (!hostId && !hostSecretEncrypted && devices.length === 0) {
        // 空身份 = 补丁不携带身份（或 sanitize 剥掉了非法身份）：回填当前身份，
        // 绝不把空身份当「清空身份」落盘——防部分 remote 补丁误抹配对台账。
        clean.remote = { ...clean.remote, ...prevId };
      } else if (hostId !== prevId.hostId || hostSecretEncrypted !== prevId.hostSecretEncrypted || !sameDevices(devices, prevId.devices)) {
        this.identity = { hostId, hostSecretEncrypted, devices };
        this.persistIdentity();
      }
    }
    const next = { ...this.get(), ...clean };
    this.persist(next);
    this.cached = next;
    return next;
  }

  /** 注册表非法条目丢弃计数（设置页 UI 计数提示用）。 */
  registryDropped(): { mcp: number; skills: number; subagentRoles: number } {
    return registryDroppedCount();
  }

  private persist(settings: AppSettings): void {
    mkdirSync(this.dir, { recursive: true });
    // 落盘投影剥离身份字段（权威源在 remote-identity.json）；内存快照不受影响。
    // schemaVersion 必须随每次落盘写回：AppSettings 内存对象没有该字段，若这里
    // 不补，启动迁移写下的版本标记会被第一次 set() 抹掉 → 下次启动又被当 v0 重迁。
    const disk: AppSettings & { schemaVersion: number } = settings.remote
      ? { ...settings, schemaVersion: SCHEMA_VERSION, remote: { ...settings.remote, hostId: '', hostSecretEncrypted: '', devices: [] as RemoteDeviceRecord[] } }
      : { ...settings, schemaVersion: SCHEMA_VERSION };
    try {
      writeJsonAtomicSync(this.file, disk);
    } catch (err) {
      // 不再向上抛：内存态已更新、磁盘保留旧值（原子写不会留半截文件）；
      // ENOSPC 等失败由 reportPersistError 一等告警，用户可见。
      reportPersistError('settings', this.file, err);
    }
  }
}
