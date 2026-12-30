/**
 * modelCatalog — 模型目录的**展示名 / provider 分组 / 搜索 / 隐藏过滤 / 当前值兜底**
 * 纯逻辑单一真源（双端共用，引擎无关）。
 *
 * 由来（2026-10-27 用户实测）：同一个模型目录在两端被投影成多种形状 —— 桌面
 * `@shared/engineModelCatalog` 的引擎感知包装与手机 `SessionToolbar` 各写一份
 * `modelDisplayLabel`；分组
 * 在渲染层各处各拼一次（桌面 Composer 的 `ompGroups`/`ocGroups`、手机 `ModelList`、
 * `SelectSheet`、两个「模型展示」面）；隐藏黑名单的「引擎 → 字段」派生散落 8 处。
 * 结果是同一个 provider 在对话内、设置页、赛马面板里显示不同的组头与长名，且
 * 「当前值被隐藏后从列表消失」只在部分入口被兜住。本文件把这五类判断收成一份。
 *
 * **零引擎字面量比较**（`scripts/check-engine-literals.mjs` 逐文件只减不增、新文件
 * 基线为 0）：引擎差异一律由调用方**注入数据源**（`labels` / `claudeAliases` /
 * `aliasGuard` / `staticLabels` / `stripPrefix`）或查表（`HIDDEN_MODEL_FIELDS`）表达，
 * 引擎枚举在 `@shared/engineModelCatalog`（桌面与主进程共用，2026-11-05 从 race/ 迁出）。
 *
 * 依赖方向：`shared-ui → shared`；本文件依赖 `./types`、`./claudeModelLabels` 与
 * `./engines` 的纯数据表，不引协议/设置模块（避免 shared 内部环）。
 */

import { claudeModelLabel } from './claudeModelLabels';
import { mapPartialEngineManifests } from './engines';
import type {
  HiddenModelField,
  HiddenModelSettings,
  ModelVisibilitySpec,
} from './modelVisibilityTypes';
import type { EngineId, PartialEngineMap } from './types';

export type {
  HiddenModelField,
  HiddenModelSettings,
  HiddenModelsDeltaField,
  ModelVisibilitySpec,
} from './modelVisibilityTypes';

/** 选择器条目（两端同形、全仓唯一）。`value` 是下发真值；`label` 是**短展示名** ——
 *  provider 由分组头表达，禁止再把 `<provider> / ` 拼进 label（那正是图一「qoder /
 *  Cantus 400K」与图二「Cantus 400K + 组头」分叉的机械成因）。 */
export interface ModelOption {
  value: string;
  /** 短展示名（不含 provider 前缀）。 */
  label: string;
  /** provider 分组键（引擎权威 provider id）；空/缺省 = 不分组。 */
  group?: string;
  /** 组头展示名（provider 友好名）；缺省回落 `group`。 */
  groupLabel?: string;
  /** 可选脱敏供应商域名（仅 host / host:port，绝不含凭据或查询串）。 */
  groupHost?: string;
  /** 可选脱敏公开端点 origin（仅 `scheme://host[:port]`，已剥 userinfo / path / query / fragment，供悬停 Tip 展示）。 */
  groupBaseUrl?: string;
  disabled?: boolean;
  /** 行尾元数据（桌面注入；手机 wire 无该字段 → 不注入）。 */
  meta?: { ctx?: string; image?: boolean };
}

/** 归并后的分组（渲染序 = 首次出现序）。 */
export interface ModelGroupOf<T extends ModelOption> {
  group: string;
  groupLabel: string;
  groupHost?: string;
  groupBaseUrl?: string;
  items: T[];
}

/** 官方端点主机名列表（单源共享，避免主进程/桌面/手机三处重复硬编码）。 */
export const CLAUDE_OFFICIAL_HOSTS: readonly string[] = ['api.anthropic.com'];
export const CODEX_OFFICIAL_HOSTS: readonly string[] = ['api.openai.com'];

/** 归一化主机名：小写并剥除 DNS FQDN 合法尾随单点（如 `api.anthropic.com.` → `api.anthropic.com`）。 */
function normalizeEndpointHostname(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * 脱敏公开端点 URL（仅保留 origin：`http(s)://host[:port]`）：
 * 仅接受 `http:` / `https:`，彻底剥离 userinfo、pathname、query 与 fragment，
 * 避免路径内嵌凭据（如 `/v1/sk-xxxx`）随悬停 Tip 或远端 wire 泄漏；
 * 同时归一化主机名小写、剥离 DNS 尾随单点并去掉默认端口。
 * 畸形或非 HTTP(S) URL 一律返回空串。
 */
export function sanitizePublicEndpointUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const hostname = normalizeEndpointHostname(u.hostname);
    if (!hostname) return '';
    const port = u.port ? `:${u.port}` : '';
    return `${u.protocol}//${hostname}${port}`;
  } catch {
    return '';
  }
}

/** 从 URL 提取脱敏后的展示域名（`host`：小写域名 + 非默认端口，省略 `https://` 与路径）。 */
export function extractEndpointHost(
  raw: string | undefined,
  opts?: { excludeOfficialHosts?: readonly string[] },
): string {
  const clean = sanitizePublicEndpointUrl(raw);
  if (!clean) return '';
  try {
    const u = new URL(clean);
    const hostname = normalizeEndpointHostname(u.hostname);
    if (!hostname) return '';
    if (opts?.excludeOfficialHosts?.some((h) => normalizeEndpointHostname(h) === hostname)) {
      return '';
    }
    return u.port ? `${hostname}:${u.port}` : hostname;
  } catch {
    return '';
  }
}

/** 展示名解析的**可选数据源**（引擎无关：谁提供数据由调用方决定）。 */
export interface ModelLabelSources {
  /** id → 引擎权威展示名。桌面由富目录按引擎归一；手机由 `runtime.models.labels`。 */
  labels?: Readonly<Record<string, string>> | null;
  /** claude 别名槽位表（`undefined` = 非 claude 槽位）。存在即走 `claudeModelLabel` 正名链。 */
  claudeAliases?: Readonly<Record<string, string>> | null;
  /** kimi 别名守卫：alias → 上游 model id。展示名与之相同时回落别名（用户自己写的名字优先）。 */
  aliasGuard?: Readonly<Record<string, string>> | null;
  /** 目录缺条目时的静态品牌表（桌面注入 CLAUDE_LABELS；手机不传）。 */
  staticLabels?: Readonly<Record<string, string>> | null;
  /** 目录缺条目时是否去掉 `provider/` 前缀。**kimi / codex 传 false**（`kimi/k3` 是真实模型键）。缺省 true。 */
  stripPrefix?: boolean;
  lang: 'zh' | 'en';
}

/** 剥掉 `provider/` 前缀：首个 `/` 之前非空、`/` 之后非空才剥（`/leading`、`trailing/` 原样）。 */
export function stripSlugPrefix(id: string): string {
  const slash = id.indexOf('/');
  return slash > 0 && slash < id.length - 1 ? id.slice(slash + 1) : id;
}

/**
 * 统一展示名解析（语义逐条 cut-paste 自桌面 `engineModelCatalog.ts` 的引擎感知包装与手机
 * `SessionToolbar.tsx:153-169`，**不重写**）：
 *  ① `claudeAliases` 存在 → `claudeModelLabel(id, claudeAliases[id], lang, opts)`
 *     （契约 171/260：claude 的 modelId 是别名槽位，第三方网关必须显示实际模型名）；
 *  ② `labels[id]` 且 `aliasGuard?.[id] !== labels[id]` → 直接返回
 *     （kimi 回落态：用户没写 display_name 时引擎回落到上游 id，此时别名才是用户选定的名）；
 *  ③ `stripPrefix !== false` 且 id 含首尾非空 `/` → 取 `/` 之后（目录缺条目的兜底）；
 *  ④ `staticLabels?.[id] ?? id`。
 */
export function modelDisplayLabel(
  id: string,
  src: ModelLabelSources,
  opts?: { short?: boolean },
): string {
  if (!id) return '';
  const { labels, claudeAliases, aliasGuard, staticLabels, stripPrefix = true, lang } = src;
  if (claudeAliases) return claudeModelLabel(id, claudeAliases[id], lang, opts);
  const named = labels?.[id];
  if (named && aliasGuard?.[id] !== named) return named;
  if (stripPrefix) {
    const stripped = stripSlugPrefix(id);
    // 目录缺条目：先试去前缀（`wb/g:deepseek-flash` → `g:deepseek-flash`），
    // 无前缀可去时才查静态品牌表（claude 的裸 slug）。
    if (stripped !== id) return stripped;
  }
  return staticLabels?.[id] ?? id;
}

/** provider 分组键：**权威表优先**（契约 260），缺条目回落 slug 首个 `/` 之前
 *  （**不改大小写** —— 目录原值是唯一真值，两端必须同形）；无 `/` → `''`（不分组）。 */
export function modelProviderOf(
  value: string,
  providers?: Readonly<Record<string, string>> | null,
): string {
  const known = providers?.[value];
  if (known) return known;
  const slash = value.indexOf('/');
  return slash > 0 ? value.slice(0, slash) : '';
}

/** omp provider id → 选择器分组标题友好名（`normalizeCatalog` 的 providerName 在 omp
 *  实测数据里恒为空，provider 是技术 id 如 `google-antigravity`/`ai-server`）。
 *  未命中回落调用方注入的 `providerNames` ?? provider 原值（新增 provider 无需改这里）。 */
export const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'google-antigravity': 'Antigravity',
  trae: 'Trae',
  minimax: 'MiniMax',
  'ai-server': 'AI Server',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  codebuddy: 'CodeBuddy',
};

/** provider 友好名：**静态品牌表优先** → 调用方注入表（wire `providerNames` /
 *  目录 `providerName`）→ provider 原值。
 *
 *  为什么静态表在前：目录里的 `providerName` 是引擎侧原始名（实测 omp 的
 *  `TRAEWORK`），而静态表是本仓库人工收敛的品牌名（`Trae`）。既有桌面/手机列表
 *  与 `Composer.modelPicker` 用例都按「品牌名优先」钉住，收口不得改变该观感。 */
export function modelProviderLabel(
  provider: string,
  providerNames?: Readonly<Record<string, string>> | null,
): string {
  if (!provider) return '';
  return PROVIDER_DISPLAY_NAMES[provider] ?? providerNames?.[provider] ?? provider;
}

/** 目录行 → `provider id → 友好名` 表（组头文案的唯一来源；opencode 的
 *  `providerName` 与 `providerID` 不同名，slug 前缀推不出友好名；同 provider 取首条友好名，契约 102）。 */
export function collectProviderNames(
  rows: readonly { providerID?: string; providerName?: string }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (row.providerID && row.providerName && !(row.providerID in out)) {
      out[row.providerID] = row.providerName;
    }
  }
  for (const row of rows) {
    if (row.providerID && !(row.providerID in out)) out[row.providerID] = row.providerID;
  }
  return out;
}

/**
 * 模型展示拆分结果（触发胶囊与选择器标题共用同一去重规则，零引擎分支）。
 */
export interface ModelDisplayParts {
  /** 需前置渲染的 provider 友好名；单 provider 或 label 已含前缀时为 undefined。 */
  readonly provider?: string;
  /** 纯模型展示名（不额外拼接 provider 前缀）。 */
  readonly model: string;
  /** 完整组合文案（provider ? `${provider}/${model}` : model）。 */
  readonly combined: string;
  /** 原 label 是否已自带 provider 前缀或与 provider 同名（避免重复拼接 `/`）。 */
  readonly alreadyPrefixed: boolean;
}

/**
 * 拆解模型展示名与 provider 前缀（单源去重）：
 *  - `showProvider === false`、空 `label` 或空 `group` → 不加前缀；
 *  - `label` 已以 `<group>/` 或 `<groupLabel>/` 开头（大小写不敏感）或与 `name` 同名 → 不重复拼；
 *  - 其余 → `provider = name`、`combined = "${name}/${label}"`。
 */
export function resolveModelDisplayParts(
  label: string,
  group: string | undefined,
  groupLabel?: string,
  showProvider = true,
): ModelDisplayParts {
  const cleanLabel = label.trim();
  const cleanGroup = (group?.trim() ?? '').replace(/\/+$/, '');
  const cleanGroupLabel = (groupLabel?.trim() ?? '').replace(/\/+$/, '');
  if (!cleanLabel || !cleanGroup || !showProvider) {
    return { model: cleanLabel, combined: cleanLabel, alreadyPrefixed: false };
  }
  const name = cleanGroupLabel || cleanGroup;
  const lower = cleanLabel.toLowerCase();
  const candidates = [cleanGroup, name];
  const hasPrefix = candidates.some((c) => lower.startsWith(`${c.toLowerCase()}/`));
  const isSameName = candidates.some((c) => lower === c.toLowerCase());
  if (hasPrefix || isSameName) {
    return { model: cleanLabel, combined: cleanLabel, alreadyPrefixed: true };
  }
  return { provider: name, model: cleanLabel, combined: `${name}/${cleanLabel}`, alreadyPrefixed: false };
}

/**
 * 格式化选择器「当前模型」标题：实际多 provider 时补 `<provider 友好名>/` 前缀，
 * 双端复用 `resolveModelDisplayParts` 同一去重口径。
 */
export function formatModelHeadingWithProvider(
  label: string,
  group: string | undefined,
  groupLabel?: string,
): string {
  return resolveModelDisplayParts(label, group, groupLabel, true).combined;
}

/** 有效候选中排除哨兵值后的去重 provider 列表与「实际多 provider」判据（>= 2）。 */
export interface ModelProviderSummary {
  readonly providers: readonly string[];
  readonly isMultiProvider: boolean;
}

const DEFAULT_MODEL_SENTINELS: readonly string[] = ['', 'inherit'];

export function summarizeModelProviders(
  options: readonly Pick<ModelOption, 'value' | 'group'>[],
  sentinelValues: readonly string[] = DEFAULT_MODEL_SENTINELS,
): ModelProviderSummary {
  const sentinels = new Set(sentinelValues);
  const providers: string[] = [];
  const seen = new Set<string>();
  for (const opt of options) {
    if (sentinels.has(opt.value) || !opt.group) continue;
    if (seen.has(opt.group)) continue;
    seen.add(opt.group);
    providers.push(opt.group);
  }
  return { providers, isMultiProvider: providers.length >= 2 };
}

/** 选择器已选值展示文本：多 provider 时自动补 `<provider 友好名>/` 前缀。 */
export function formatSelectedModelLabel(
  options: readonly ModelOption[],
  value: string,
  isMultiProvider: boolean,
  fallbackLabel?: string,
): string {
  if (!value) return fallbackLabel ?? '';
  const hit = options.find((o) => o.value === value);
  if (!hit) return fallbackLabel ?? value;
  return resolveModelDisplayParts(hit.label, hit.group, hit.groupLabel, isMultiProvider).combined;
}

/**
 * 有效候选集唯一构建入口（3A 口径）：
 *  1. 先在**未过滤** `fullOptions` 上执行 `applyHiddenModels(..., current)` ——
 *     被隐藏的当前模型原样保留其展示名与 `group/groupLabel`；
 *  2. 若有 `sentinel`（如 `''` / `'inherit'`），恒置顶且不参与 provider 统计；
 *  3. 仅当 `current` 真不在 `fullOptions` 内（幽灵模型）时调 `makeGhost` 补行。
 */
export function buildEffectiveModelOptions<T extends ModelOption>(input: {
  fullOptions: readonly T[];
  hidden?: readonly string[];
  current?: string;
  sentinel?: T;
  makeGhost?: (value: string) => T;
}): T[] {
  const visible = applyHiddenModels(input.fullOptions, input.hidden ?? [], input.current);
  const base: T[] = input.sentinel
    ? [input.sentinel, ...visible.filter((o) => o.value !== input.sentinel!.value)]
    : [...visible];
  const sentinelValue = input.sentinel?.value ?? '';
  return [
    ...withCurrent(
      base,
      input.current,
      (value) => (input.makeGhost ? input.makeGhost(value) : ({ value, label: value } as T)),
      sentinelValue,
    ),
  ];
}

/** 只投影**当前可见**的 provider 友好名（控帧体积：按 provider 键，非按模型键）。
 *  无可投影项 → `undefined`（字段不下发，消费端回落静态表 / provider 原值）。 */
export function visibleProviderNames(
  available: readonly string[],
  providers: Readonly<Record<string, string>> | null | undefined,
  providerNames: Readonly<Record<string, string>> | null | undefined,
): Record<string, string> | undefined {
  if (!providerNames) return undefined;
  const out: Record<string, string> = {};
  for (const id of available) {
    const slash = id.indexOf('/');
    const pid = providers?.[id] ?? (slash > 0 ? id.slice(0, slash) : '');
    const name = pid ? providerNames[pid] : undefined;
    if (pid && name) out[pid] = name;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 剥掉行首 `<prefix> / `（大小写不敏感）。多个候选前缀依次尝试；都不匹配原样返回。
 *  用于把 wire 上「预拼长名」还原成短名（`label` 语义保持不变，旧 PWA bundle 零影响）。 */
export function stripProviderPrefix(
  label: string,
  prefixes: readonly (string | undefined | null)[],
): string {
  const lower = label.toLowerCase();
  for (const raw of prefixes) {
    const prefix = raw?.trim();
    if (!prefix) continue;
    const head = `${prefix.toLowerCase()} / `;
    if (lower.startsWith(head)) {
      const rest = label.slice(head.length).trim();
      // `provider / provider` 这类退化形态不剥成空串：保留原值更可读。
      if (rest) return rest;
    }
  }
  return label;
}

/** 按 group 归并，**保持首次出现顺序**（目录顺序即引擎顺序，不重排）。空 group 不渲染组头。 */
export function groupModelOptions<T extends ModelOption>(options: readonly T[]): ModelGroupOf<T>[] {
  const map = new Map<string, T[]>();
  for (const item of options) {
    const group = item.group ?? '';
    const list = map.get(group) ?? [];
    list.push(item);
    map.set(group, list);
  }
  return Array.from(map.entries()).map(([group, items]) => {
    // 仅当组内全部条目拥有完全一致的非空 groupHost 时才提升至组头；
    // 混合端点组（例如同 provider 下不同模型配了不同 base_url）留空组头，由行尾逐项展示各自站点。
    const uniqueHosts = new Set<string>();
    let itemsWithHost = 0;
    for (const it of items) {
      if (it.groupHost) {
        uniqueHosts.add(it.groupHost);
        itemsWithHost += 1;
      }
    }
    const uniformGroup = uniqueHosts.size === 1 && itemsWithHost === items.length;
    const groupHost = uniformGroup ? items[0]?.groupHost : undefined;
    const groupBaseUrl = uniformGroup ? items[0]?.groupBaseUrl : undefined;
    return {
      group,
      groupLabel: items.find((it) => it.groupLabel && it.groupLabel !== group)?.groupLabel ?? items[0]?.groupLabel ?? group,
      ...(groupHost ? { groupHost } : {}),
      ...(groupBaseUrl ? { groupBaseUrl } : {}),
      items,
    };
  });
}

/** 把分组结果拍平成**渲染序**。`ModelList` 的 `data-idx` 与桌面 `Select` 的 `active`
 *  都用它，保证「键盘序 == 渲染序」同源（分组会重排，绝不能用原数组下标）。 */
export function flattenModelGroups<T extends ModelOption>(groups: readonly ModelGroupOf<T>[]): T[] {
  const out: T[] = [];
  for (const g of groups) out.push(...g.items);
  return out;
}

/** 搜索匹配：`value` / `label` / `groupLabel` / `groupHost` 四字段，大小写不敏感；空 query 全返回。 */
export function filterModelOptions<T extends ModelOption>(
  options: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter(
    (o) =>
      o.value.toLowerCase().includes(q) ||
      o.label.toLowerCase().includes(q) ||
      (o.groupLabel ?? o.group ?? '').toLowerCase().includes(q) ||
      (o.groupHost ?? '').toLowerCase().includes(q),
  );
}

/** 模型列表的搜索框阈值（> 8）。 */
export const MODEL_SEARCH_THRESHOLD = 8;

/** `catalogCount` = **查询前**的候选数（隐藏过滤后、并入当前值后）。
 *  **严禁**传过滤后的可见数：用户输入两个字符把结果压到 8 条以下时，搜索框会当场
 *  消失、无法继续输入（自毁式 UX）。 */
export function shouldShowModelSearch(catalogCount: number): boolean {
  return catalogCount > MODEL_SEARCH_THRESHOLD;
}

/** 当前值兜底：`current` 空或已在 items → **原样返回同一引用**（不新建数组，避免
 *  每帧新引用触发 memo 失效）；否则按位置规则插入一条可读的当前行。
 *
 *  位置规则：`items[0]?.value === sentinelValue` → 插在下标 1（哨兵恒在首位，
 *  「跟随引擎默认 / 不覆盖」不能被顶到第二位）；否则插下标 0。
 *
 *  为什么必须兜：目录刷新后当前模型可能已不在目录里（引擎改版 / 隐藏 / 目录残缺），
 *  不补一行的话用户看到的是「列表里没有当前项」，改回不去。 */
export function withCurrent<T extends ModelOption>(
  options: readonly T[],
  current: string | undefined,
  make: (value: string) => T,
  sentinelValue = '',
): readonly T[] {
  if (!current) return options;
  if (options.some((o) => o.value === current)) return options;
  const ghost = make(current);
  const at = options[0]?.value === sentinelValue ? 1 : 0;
  return [...options.slice(0, at), ghost, ...options.slice(at)];
}

/** 引擎 → `AppSettings` 隐藏黑名单字段（读写映射同一份 manifest 声明）。 */
export const HIDDEN_MODEL_FIELDS: Readonly<PartialEngineMap<HiddenModelField>> = mapPartialEngineManifests(
  (m) => m.modelVisibilitySpec?.field,
);

export const MODEL_VISIBILITY_SPECS: Readonly<PartialEngineMap<ModelVisibilitySpec>> = mapPartialEngineManifests(
  (m) => m.modelVisibilitySpec,
);

/** 传输与持久化适配层统一遍历此表，新增引擎只需登记 manifest。 */
export const MODEL_VISIBILITY_SPEC_LIST: readonly ModelVisibilitySpec[] = Object.values(MODEL_VISIBILITY_SPECS);

/** 查询支持模型黑名单管理的引擎规格；不支持则返回 undefined。 */
export function modelVisibilitySpec(engine: string | undefined): ModelVisibilitySpec | undefined {
  return engine && Object.hasOwn(MODEL_VISIBILITY_SPECS, engine)
    ? MODEL_VISIBILITY_SPECS[engine as EngineId]
    : undefined;
}

/** 该引擎的隐藏黑名单（未知引擎 / 无设置 → `[]`）。 */
export function hiddenModelSlugs(
  settings: HiddenModelSettings | null | undefined,
  engine: EngineId | string | undefined,
): readonly string[] {
  if (!settings || !engine) return [];
  const field = (HIDDEN_MODEL_FIELDS as Readonly<Record<string, HiddenModelField | undefined>>)[engine];
  if (!field) return [];
  const value = settings[field];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** 全引擎隐藏集合的稳定签名（顺序无关）：跨端 `settings.updated` 到达时据此判断是否需要重拉目录。 */
export function hiddenModelsSignature(settings: HiddenModelSettings | null | undefined): string {
  if (!settings) return '';
  return MODEL_VISIBILITY_SPEC_LIST
    .map((spec) => [...(settings[spec.field] ?? [])].sort().join('\0'))
    .join('\u0001');
}

/** 隐藏过滤（字符串出口，供主进程 `available: string[]` 用）：**当前值即使被隐藏也保留**
 *  —— 否则「隐藏了正在用的模型」会让它从列表消失、用户改不回去。
 *  `current` 必须传**权威当前值**（主进程取 `meta.modelId`，不是投影出来的
 *  `models.current`：后者由事件缓存派生，切模型在途窗口里仍是旧值）。 */
export function filterHiddenSlugs(
  values: readonly string[],
  hidden: readonly string[],
  current?: string,
): string[] {
  if (hidden.length === 0) return [...values];
  const blocked = new Set(hidden);
  return values.filter((v) => v === current || !blocked.has(v));
}

/** 隐藏过滤（对象出口）：内部调 `filterHiddenSlugs`，保持引用不变时返回原数组。 */
export function applyHiddenModels<T extends ModelOption>(
  options: readonly T[],
  hidden: readonly string[],
  current?: string,
): readonly T[] {
  if (hidden.length === 0) return options;
  const blocked = new Set(hidden);
  return options.filter((o) => o.value === current || !blocked.has(o.value));
}

/** wire 形态（`RemoteEngineModelOption` 的结构子集；shared 不 import 协议文件）。
 *  `label` 是**预拼长名**（`provider / 展示名`）—— 语义保持不变以兼容旧 PWA bundle，
 *  短名由 `stripProviderPrefix` 在消费侧派生。 */
export interface WireModelOption {
  value: string;
  label: string;
  provider?: string;
  providerLabel?: string;
}

/** wire 全量展示管理行的结构子集（用于把被隐藏的 `current` 还原出短名与 provider）。 */
export interface WireVisibilityRow {
  slug: string;
  providerID: string;
  providerName: string;
  label: string;
  contextWindow?: number;
  efforts?: string[];
  defaultEffort?: string;
}

/** wire 模型选项与展示管理行的共同投影字段（`RemoteEngineModelOption` 结构满足）。 */
export interface WireVisibilityModelOption extends WireModelOption {
  efforts?: string[];
  defaultEffort?: string;
}

/** 合并选择面 `models` 与全量 `visibility.rows`：
 *  - 管理行顺序为主，行内模型恢复隐藏当前模型缺失的元数据；
 *  - 已有 model 条目优先保留其元数据（与 `wireModelEffortMeta` 同优先级）；
 *  - rows 未列出的 models 追加保留，避免部分投影静默丢模型。 */
export type WireVisibilityMergedModel = WireVisibilityModelOption;

export function restoreHiddenVisibilityRows(
  rows: readonly WireVisibilityRow[],
  hidden: readonly string[] | undefined,
): WireVisibilityRow[] {
  const seen = new Set(rows.map((row) => row.slug));
  const restored = [...rows];
  for (const slug of hidden ?? []) {
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    restored.push({ slug, providerID: '', providerName: '', label: slug });
  }
  return restored;
}

export function mergeWireVisibilityModels(
  models: readonly WireVisibilityMergedModel[],
  rows?: readonly WireVisibilityRow[],
): WireVisibilityMergedModel[] {
  if (!rows?.length) return [...models];
  const bySlug = new Map(models.map((model) => [model.value, model]));
  const seen = new Set<string>();
  const out: WireVisibilityMergedModel[] = [];
  for (const row of rows) {
    if (seen.has(row.slug)) continue;
    seen.add(row.slug);
    const existing = bySlug.get(row.slug);
    if (existing) {
      const efforts = existing.efforts ?? row.efforts;
      const defaultEffort = existing.defaultEffort ?? row.defaultEffort;
      out.push({
        ...existing,
        ...(efforts !== undefined ? { efforts } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(!existing.provider && row.providerID ? { provider: row.providerID } : {}),
        ...(!existing.providerLabel && row.providerName ? { providerLabel: row.providerName } : {}),
      });
      continue;
    }
    // 行分支必须还原成 wire 长名：下游 `modelOptionsFromWire` 会再剥一次 provider 前缀。
    // 若直接塞裸短名，展示名以 `<provider> / ` 开头时会被误截（row.label 本身允许含 ' / '）。
    const longLabel = row.providerName ? `${row.providerName} / ${row.label}` : row.label;
    out.push({
      value: row.slug,
      label: longLabel,
      ...(row.efforts !== undefined ? { efforts: row.efforts } : {}),
      ...(row.defaultEffort ? { defaultEffort: row.defaultEffort } : {}),
      ...(row.providerID ? { provider: row.providerID } : {}),
      ...(row.providerName ? { providerLabel: row.providerName } : {}),
    });
  }
  for (const model of models) {
    if (!seen.has(model.value)) out.push(model);
  }
  return out;
}

/** 手机侧唯一派生入口：wire 长名 → 短名 + group + groupLabel，再隐藏过滤 + 当前值兜底。
 *  `label = stripProviderPrefix(wire.label, [wire.providerLabel, wire.provider])`
 *  `group = wire.provider ?? modelProviderOf(value, providers)`
 *  `groupLabel = modelProviderLabel(group, providerNames)`
 *  若 `current` 已被主进程从 `models` 滤掉，优先从 `visibilityRows` 还原其短名与权威 provider，
 *  其次再走 `resolveGhostGroup` 回落（保住 3A 多 provider 统计与已选名展示）。 */
export function modelOptionsFromWire(
  models: readonly WireModelOption[],
  src?: {
    hidden?: readonly string[];
    current?: string;
    providers?: Readonly<Record<string, string>> | null;
    providerNames?: Readonly<Record<string, string>> | null;
    visibilityRows?: readonly WireVisibilityRow[] | null;
    /** 引擎感知的每行分组解析器（优先于 `modelProviderOf` 前缀切分；无 Provider 维度引擎返回空组）。 */
    resolveGroup?: (value: string) => { group: string; groupLabel: string };
    resolveGhostGroup?: (value: string) => { group: string; groupLabel: string };
    /** 当前值不在目录里时用于构造兜底行的展示名（缺省用 value 原样）。 */
    labelFor?: (value: string) => string;
    sentinelValue?: string;
  },
): ModelOption[] {
  const out: ModelOption[] = models.map((m) => {
    let group = m.provider ?? '';
    let resolvedLabel = '';
    if (src?.resolveGroup && (!group || !m.providerLabel)) {
      const rg = src.resolveGroup(m.value);
      if (!group) group = rg.group;
      if (rg.group === group) resolvedLabel = rg.groupLabel;
    } else if (!group) {
      if (src?.providers) {
        group = modelProviderOf(m.value, src.providers);
      } else if (!src?.resolveGhostGroup) {
        group = modelProviderOf(m.value);
      }
    }
    const groupLabel = m.providerLabel
      ? modelProviderLabel(group, { ...(src?.providerNames ?? {}), ...(group ? { [group]: m.providerLabel } : {}) })
      : resolvedLabel || modelProviderLabel(group, src?.providerNames);
    return {
      value: m.value,
      label: stripProviderPrefix(m.label, [m.providerLabel, m.provider]),
      ...(group ? { group, groupLabel } : {}),
    };
  });
  const visible = applyHiddenModels(out, src?.hidden ?? [], src?.current);
  return [
    ...withCurrent(
      visible,
      src?.current,
      (value) => {
        const vis = src?.visibilityRows?.find((r) => r.slug === value);
        if (vis) {
          const group = vis.providerID;
          const groupLabel = modelProviderLabel(group, {
            ...(src?.providerNames ?? {}),
            ...(vis.providerName ? { [group]: vis.providerName } : {}),
          });
          return {
            value,
            label: src?.labelFor?.(value) ?? vis.label,
            ...(group ? { group, groupLabel } : {}),
          };
        }
        const resolved = (src?.resolveGroup ?? src?.resolveGhostGroup)?.(value);
        const group = resolved?.group ?? '';
        const wireLabel = group ? out.find((o) => o.group === group && o.groupLabel && o.groupLabel !== group)?.groupLabel : undefined;
        const resolvedLabel = resolved?.groupLabel && resolved.groupLabel !== group ? resolved.groupLabel : '';
        const groupLabel =
          (group ? src?.providerNames?.[group] : undefined) ||
          wireLabel ||
          resolvedLabel ||
          (group ? modelProviderLabel(group, src?.providerNames) : '');
        return {
          value,
          label: src?.labelFor?.(value) ?? value,
          ...(group ? { group, groupLabel } : {}),
        };
      },
      src?.sentinelValue,
    ),
  ];
}
