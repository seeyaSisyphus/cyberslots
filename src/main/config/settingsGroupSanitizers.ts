import type {
  BrowserUseSettings,
  PricingCurrency,
  PricingEntry,
  PricingTier,
  RemoteDeviceRecord,
  RemoteSettings,
  UsageGroupingSettings,
} from '@shared/types';
import { sanitizeDeviceTrustHours, sanitizeRemoteProvidersMap, sanitizeScreencastPinTtlMin } from '@shared/remote';
import { defaultSTTSettings, resolveVertexCredentialsPatch, type STTProviderType, type STTSettings } from '@shared/stt';
import {
  WEB_TAB_LIMIT_MAX,
  WEB_TAB_LIMIT_MIN,
  WEB_VIEW_LRU_LIMIT_MAX,
  WEB_VIEW_LRU_LIMIT_MIN,
  WEB_VIEWPORT_PRESETS,
  type WebBrowserSettings,
} from '@shared/webBrowser';

import { log } from '../log/logger';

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
  const providers = sanitizeRemoteProvidersMap(r.providers);
  if (providers) out.providers = providers;
  if (r.lanRelayEnabled === true) out.lanRelayEnabled = true;
  if (r.tailscaleRelayEnabled === true) out.tailscaleRelayEnabled = true;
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
    tabLimit: clampInt(s.tabLimit, WEB_TAB_LIMIT_MIN, WEB_TAB_LIMIT_MAX, defaults.tabLimit),
    viewLruLimit: clampInt(s.viewLruLimit, WEB_VIEW_LRU_LIMIT_MIN, WEB_VIEW_LRU_LIMIT_MAX, defaults.viewLruLimit),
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
    restoreTabs: typeof s.restoreTabs === 'boolean' ? s.restoreTabs : (defaults.restoreTabs ?? true),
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
    automationLevel?: unknown;
    automationWhitelist?: unknown;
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
  const automationLevel =
    s.automationLevel === 'whitelist' || s.automationLevel === 'all' || s.automationLevel === 'off'
      ? s.automationLevel
      : (defaults.automationLevel ?? 'off');
  const autoWhitelistSeen = new Set<string>();
  const automationWhitelist: string[] = [];
  if (Array.isArray(s.automationWhitelist)) {
    for (const item of s.automationWhitelist) {
      if (typeof item !== 'string') continue;
      const normalized = item.trim().toLowerCase();
      if (!normalized || autoWhitelistSeen.has(normalized)) continue;
      autoWhitelistSeen.add(normalized);
      automationWhitelist.push(normalized);
      if (automationWhitelist.length >= 50) break;
    }
  } else if (defaults.automationWhitelist) {
    automationWhitelist.push(...defaults.automationWhitelist);
  }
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
    automationLevel,
    automationWhitelist,
  };
}

/**
 * 语音转文字（STT）设置消毒：字段级非法回退默认值。
 */
export function sanitizeSTTSettings(
  raw: unknown,
  currentVertex?: STTSettings['vertex'],
  currentTencent?: STTSettings['tencentAsr'],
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
    const rawSecretKey = typeof t.secretKey === 'string' ? t.secretKey.trim() : '';
    tencentAsr = {
      secretId: typeof t.secretId === 'string' ? t.secretId.trim() : '',
      // 渲染层不再回显长期密钥：传空串/省略时保留已有 secretKey，仅非空输入才覆盖。
      secretKey: rawSecretKey || (currentTencent?.secretKey ?? ''),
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
    ...(typeof s.desktopEnabled === 'boolean' ? { desktopEnabled: s.desktopEnabled } : {}),
    provider,
    languageCodes,
    customVocabulary,
    ...(vertex ? { vertex } : {}),
    ...(tencentAsr ? { tencentAsr } : {}),
  };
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
