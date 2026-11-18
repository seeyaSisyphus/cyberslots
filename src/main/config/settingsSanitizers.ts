import type {
  AppSettings,
  BrowserUseSettings,
  DocumentAttachmentSettings,
  EngineDefaults,
  EngineId,
  MotionPack,
  PartialEngineMap,
  PricingCurrency,
  PricingEntry,
  PricingTier,
  RemoteDeviceRecord,
  RemoteSettings,
  ShadowGitSettings,
  SubagentRole,
  UsageGroupingSettings,
  WindowBounds,
} from '@shared/types';
import { sanitizeManagedSkillEntries, sanitizeMcpServerEntries } from '@shared/extensionRegistry';
import { builtinAgentSwitchKey, engineBuiltinAgent } from '@shared/subagentPresets';
import { isValidSubagentModel } from '@shared/subagentCapabilities';
import { sanitizeDeviceTrustHours, sanitizeScreencastPinTtlMin } from '@shared/remote';
import { defaultSTTSettings, resolveVertexCredentialsPatch, type STTProviderType, type STTSettings } from '@shared/stt';
import { WEB_VIEWPORT_PRESETS, type WebBrowserSettings } from '@shared/webBrowser';

import { log } from '../log/logger';

/** 注册表（mcpServers/skills/subagentRoles）非法条目丢弃计数 —— settings.json
 *  可被手编，migrate()/set() 逐条校验丢弃后在此累计，供设置页 UI 计数提示。 */
const registryDropped = { mcp: 0, skills: 0, subagentRoles: 0 };

/** 注册表非法条目丢弃计数（启动 migrate + set 通道累计；IPC 经此取数）。 */
export function registryDroppedCount(): { mcp: number; skills: number; subagentRoles: number } {
  return { ...registryDropped };
}

/** 远程控制设置消毒（docs/远程控制实施规格.md §4.8）：migrate()/set() 两条
 *  入口都走这里。结构非法整体回退 undefined；字段级非法丢弃/回默认并留痕。 */
export function sanitizeRemoteSettings(raw: unknown): RemoteSettings | undefined {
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
    for (const item of r.relayExtraUrls) {
      if (typeof item !== 'string') continue;
      const v = item.trim();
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
export function sanitizeBrowserSettings(raw: unknown, defaults: WebBrowserSettings): WebBrowserSettings {
  if (!raw || typeof raw !== 'object') return { ...defaults };
  const s = raw as Partial<WebBrowserSettings>;
  const clampInt = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback;
  return {
    urlOpenPreference:
      s.urlOpenPreference === 'internal' || s.urlOpenPreference === 'ask' ? s.urlOpenPreference : defaults.urlOpenPreference,
    partitionScope: s.partitionScope === 'session' ? 'session' : defaults.partitionScope,
    ownershipRules: Array.isArray(s.ownershipRules)
      ? s.ownershipRules
          .filter((r): r is WebBrowserSettings['ownershipRules'][number] => !!r && typeof r.pattern === 'string' && !!r.pattern.trim() && (r.kind === 'local' || r.kind === 'env'))
          .map((r) => ({ pattern: r.pattern.trim().toLowerCase(), kind: r.kind }))
      : defaults.ownershipRules,
    trustedCerts: Array.isArray(s.trustedCerts)
      ? s.trustedCerts.filter(
          (c): c is WebBrowserSettings['trustedCerts'][number] => !!c && typeof c.host === 'string' && !!c.host && typeof c.fingerprint === 'string' && !!c.fingerprint,
        )
      : defaults.trustedCerts,
    tabLimit: clampInt(s.tabLimit, 1, 20, defaults.tabLimit),
    viewLruLimit: clampInt(s.viewLruLimit, 1, 20, defaults.viewLruLimit),
    viewportDefault:
      s.viewportDefault === 'adaptive' || WEB_VIEWPORT_PRESETS.some((p) => p.id === s.viewportDefault)
        ? (s.viewportDefault as WebBrowserSettings['viewportDefault'])
        : defaults.viewportDefault,
    devtoolsMode: s.devtoolsMode === 'bottom' || s.devtoolsMode === 'right' ? s.devtoolsMode : defaults.devtoolsMode,
    annotateDefaultAction: s.annotateDefaultAction === 'collect' ? 'collect' : defaults.annotateDefaultAction,
    envAnnotateConfirm: typeof s.envAnnotateConfirm === 'boolean' ? s.envAnnotateConfirm : defaults.envAnnotateConfirm,
    passwordManager: typeof s.passwordManager === 'boolean' ? s.passwordManager : defaults.passwordManager,
    pageNotifications: typeof s.pageNotifications === 'boolean' ? s.pageNotifications : defaults.pageNotifications,
    permissions: sanitizeWebPermissions(s.permissions, defaults.permissions),
    ntlmWhitelist: typeof s.ntlmWhitelist === 'string' ? s.ntlmWhitelist : defaults.ntlmWhitelist,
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
export function sanitizeBrowserUseSettings(
  raw: unknown,
  legacy: { browserUse?: unknown; browserUseMode?: unknown; browserUseWarmStart?: unknown; browserNavWhitelist?: unknown },
  defaults: BrowserUseSettings,
): BrowserUseSettings {
  if (typeof raw === 'boolean') {
    const legacyMode = legacy.browserUseMode === 'everyday' ? 'everyday' : legacy.browserUseMode === 'builtin' ? 'builtin' : defaults.mode;
    const legacyWarm = typeof legacy.browserUseWarmStart === 'boolean' ? legacy.browserUseWarmStart : defaults.warmStart;
    const legacyNav = Array.isArray(legacy.browserNavWhitelist)
      ? legacy.browserNavWhitelist.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().toLowerCase())
      : defaults.navWhitelist;
    return { ...defaults, enabled: raw, mode: legacyMode, warmStart: legacyWarm, navWhitelist: legacyNav };
  }
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<BrowserUseSettings> & {
    enabled?: unknown;
    mode?: unknown;
    warmStart?: unknown;
    navWhitelist?: unknown;
    devtoolsWhitelist?: unknown;
    agentTabs?: unknown;
    devtoolsReadPolicy?: unknown;
    toolProfile?: unknown;
  };
  const legacyEnabled = typeof legacy.browserUse === 'boolean' ? legacy.browserUse : undefined;
  const mode = s.mode === 'everyday' ? 'everyday' : s.mode === 'builtin' ? 'builtin' : s.mode === 'managed' ? 'managed'
    : legacy.browserUseMode === 'everyday' ? 'everyday' : legacy.browserUseMode === 'builtin' ? 'builtin' : defaults.mode;
  const warmStart = typeof s.warmStart === 'boolean' ? s.warmStart
    : typeof legacy.browserUseWarmStart === 'boolean' ? legacy.browserUseWarmStart : defaults.warmStart;
  const navRaw = Array.isArray(s.navWhitelist) ? s.navWhitelist : legacy.browserNavWhitelist;
  const devtoolsRaw = Array.isArray(s.devtoolsWhitelist) ? s.devtoolsWhitelist : [];
  const toolProfile = s.toolProfile === 'full' || s.toolProfile === 'core' || s.toolProfile === 'testing'
    ? s.toolProfile
    : defaults.toolProfile;
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : legacyEnabled ?? defaults.enabled,
    mode,
    warmStart,
    navWhitelist: Array.isArray(navRaw)
      ? navRaw.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().toLowerCase())
      : defaults.navWhitelist,
    devtoolsWhitelist: devtoolsRaw
      .filter((x): x is string => typeof x === 'string' && !!x.trim())
      .map((x) => x.trim().toLowerCase()),
    agentTabs: typeof s.agentTabs === 'boolean' ? s.agentTabs : defaults.agentTabs,
    devtoolsReadPolicy: s.devtoolsReadPolicy === 'session' || s.devtoolsReadPolicy === 'off' ? s.devtoolsReadPolicy : defaults.devtoolsReadPolicy,
    ...(toolProfile ? { toolProfile } : {}),
  };
}

/**
 * 语音转文字（STT）设置消毒：字段级非法回退默认值。
 */
export function sanitizeSTTSettings(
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

/** 用量「按渠道自动合并」消毒：只认显式布尔（缺省 = 关闭）。 */
export function sanitizeUsageGrouping(raw: unknown): UsageGroupingSettings {
  const enabled = !!raw && typeof raw === 'object' && (raw as { enabled?: unknown }).enabled === true;
  return { enabled };
}

/** 排除费率 key 消毒：字符串 trim + 小写、去重、剔空。 */
export function sanitizePricingExcluded(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim().toLowerCase())
      .filter((x) => !!x),
  )];
}

/** 用户费率覆盖消毒。 */
export function sanitizeUserPricing(raw: unknown): PricingEntry[] {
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
    if (Array.isArray(e.contextTiers) && e.contextTiers.length > 0) {
      const parsed: PricingEntry['contextTiers'] = [];
      for (const item of e.contextTiers) {
        if (!item || typeof item !== 'object') continue;
        const t = item as Record<string, unknown>;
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
      if ((e.offpeak as Record<string, unknown> | undefined)?.workdaysOnly === true) entry.offpeak.workdaysOnly = true;
    }
    if (typeof e.ignoredSyncFp === 'string' && e.ignoredSyncFp) entry.ignoredSyncFp = e.ignoredSyncFp;
    byKey.set(model, entry);
  }
  return [...byKey.values()];
}
