/**
 * customAcp — 通用自定义 ACP 引擎的共享契约、目标模型、校验与脱敏纯函数。
 *
 * 零 Electron / Node / React 依赖（双端 + 主进程共享）。
 * 引擎判别统一走 `manifest.kind === 'custom-acp'`（`isCustomAcpEngine`），
 * 严禁散写 `engine === 'acp'`（守 `scripts/check-engine-literals.mjs` 0 基线）。
 */

import { BUILT_IN_ENGINE_IDS, ENGINE_IDS, isCustomAcpEngine, type BuiltInEngineId } from './engines';
import { ENGINE_LABELS, type EngineId } from './domain/engine';
import { hasCustomAcpPresetGlyph } from './customAcpGlyphs';

export type CustomAcpProfileId = string;

export type CustomAcpPromptUsageMode = 'per-turn' | 'cumulative';

export const CUSTOM_ACP_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** 纯聊天自定义 ACP 信任授权的虚拟目录 sentinel（不暴露内部 scratch-chat 路径）。 */
export const CUSTOM_ACP_CHAT_ONLY_CWD = '<chat-only>';

/** 保留 ID：禁止与内置引擎、退役引擎或台账伪引擎撞名。 */
export const RESERVED_CUSTOM_ACP_PROFILE_IDS: ReadonlySet<string> = new Set<string>([
  ...ENGINE_IDS,
  'acp',
  'omp-rpc',
  'qoder',
  'vision',
  'titlegen',
  'default',
  'none',
]);

export const CUSTOM_ACP_COLOR_TOKENS = [
  'slate',
  'blue',
  'emerald',
  'amber',
  'rose',
  'violet',
  'cyan',
  'orange',
] as const;

export type CustomAcpColorToken = (typeof CUSTOM_ACP_COLOR_TOKENS)[number];

export interface CustomAcpProfileIcon {
  kind: 'preset' | 'monogram' | 'fallback';
  presetId?: string;
  text?: string;
  colorToken?: CustomAcpColorToken;
}

export type CustomAcpProfileStatus =
  | 'unverified'
  | 'initialized'
  | 'session-ready'
  | 'auth-required'
  | 'not-found'
  | 'spawn-failed'
  | 'unsupported'
  | 'disabled'
  | 'deleted'
  | 'needs-rebind';

export type CustomAcpTargetState = 'active' | 'disabled' | 'deleted' | 'needs-rebind' | 'no-resume';

export interface CustomAcpConfigFingerprint {
  version: 1;
  mode: 'keyed' | 'ephemeral';
  bootId?: string;
  hash: string;
}

export interface CustomAcpGroupAnchor {
  afterBuiltin?: BuiltInEngineId;
}

export interface CustomAcpEnvMetaEntry {
  key: string;
  isSet: boolean;
}

/** 桌面可信管理投影（仅本地 Electron IPC，不含加密 env 明文值）。 */
export interface AdminCustomAcpProfile {
  id: CustomAcpProfileId;
  label: string;
  enabled: boolean;
  command: string;
  args: string[];
  /** 可选显式指定的 Node.js 运行时路径/命令（仅 JS 入口/解包 shim 生效；留空自动按随附→系统→内置解析）。 */
  nodeRuntime?: string;
  envMeta: CustomAcpEnvMetaEntry[];
  systemPrompt?: string;
  /** 用户自定义的默认模型 ID（仅新建/切入会话时作默认值，会话内切模绝不回写覆盖）。 */
  defaultModel?: string;
  /** 用户自定义的默认思考深度（仅新建/切入会话时作默认值，会话内切档绝不回写覆盖）。 */
  defaultEffort?: string;
  /** `PromptResponse.usage` 记账口径（缺省按预设目录或 `'per-turn'` 解析，仅 Copilot 等累计型 CLI 标 `'cumulative'`）。 */
  promptUsageMode?: CustomAcpPromptUsageMode;
  icon?: CustomAcpProfileIcon;
  /** 桌面本地 Profile 创建代次；防止同 ID 删除重建后旧探针串写。 */
  generation?: string;
  configRevision: number;
  configFingerprint?: CustomAcpConfigFingerprint;
  status: CustomAcpProfileStatus;
  lastError?: string;
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
  lastStderrSummary?: string;
  lastCheckedAt?: number;
  needsRebind?: boolean;
}

export interface AdminCustomAcpProfileInput {
  id?: CustomAcpProfileId;
  label: string;
  enabled: boolean;
  command: string;
  args: string[];
  /** 可选显式 Node.js 运行时路径（`undefined` = 保留原值，空串 = 清空并恢复自动解析）。 */
  nodeRuntime?: string;
  /** 写专用 env 补丁：只增改/删除，永不回显已存密钥值。 */
  envPatch?: {
    set?: Record<string, string>;
    remove?: string[];
  };
  /** 可选自定义默认模型（`undefined` = 保留原值，空串 = 清空）。 */
  defaultModel?: string;
  /** 可选自定义默认思考深度（`undefined` = 保留原值，空串 = 清空）。 */
  defaultEffort?: string;
  /** 可选 `PromptResponse.usage` 记账口径（`undefined` = 保留原值）。 */
  promptUsageMode?: CustomAcpPromptUsageMode;
  systemPrompt?: string;
  icon?: CustomAcpProfileIcon;
}

/** 只读安全投影（绝不含 command/args/env/configFingerprint/stderr）。 */
export interface PublicCustomAcpProfile {
  id: CustomAcpProfileId;
  label: string;
  enabled: boolean;
  icon?: CustomAcpProfileIcon;
  configRevision: number;
  status: CustomAcpProfileStatus;
}

export interface AdminCustomAcpStoreSnapshot {
  profiles: AdminCustomAcpProfile[];
  groupAnchor: CustomAcpGroupAnchor;
  encryptionAvailable: boolean;
  storeCorrupt?: boolean;
}

export interface CustomAcpTrustSummary {
  profileId: CustomAcpProfileId;
  label: string;
  commandDisplay: string;
  cwdDisplay: string;
  isChatOnly: boolean;
  inWorkspace: boolean;
}

export interface CustomAcpProbeResult {
  profileId: CustomAcpProfileId;
  mode: 'handshake' | 'session';
  status: CustomAcpProfileStatus;
  protocolVersion?: number;
  agentName?: string;
  agentVersion?: string;
  supportsLoadSession?: boolean;
  supportsResumeSession?: boolean;
  supportsImagePrompt?: boolean;
  /** session 探针解析出的可用模型数量（零敏感数据）。 */
  modelCount?: number;
  /** session 探针解析出的当前模型 ID。 */
  currentModel?: string;
  /** session 探针解析出的可用模型列表（仅作设置页下拉建议，不自动覆写用户默认模型）。 */
  availableModels?: Array<{ id: string; name?: string }>;
  /** session 探针解析出的可用思考深度档位列表。 */
  effortOptions?: string[];
  /** session 探针解析出的当前思考深度档位。 */
  currentEffort?: string;
  error?: string;
  exitCode?: number | null;
  exitSignal?: string | null;
  stderrSummary?: string;
  checkedAt: number;
}

export type CustomAcpDiscoveryKind = 'popular' | 'registry' | 'heuristic';

export type CustomAcpDiscoveryIssue = 'shim-unwrapped-rejected';

/** 本机只读自动发现结果项（绝不含任何凭据明文；仅用于桌面设置页展示与一键添加）。 */
export interface DiscoveredCustomAcpCandidate {
  id: CustomAcpProfileId;
  label: string;
  kind: CustomAcpDiscoveryKind;
  /** 命中的命令名（如 `qoderclicn`、`codebuddy`）。 */
  commandName: string;
  /** 扫描命中的可执行路径（Windows shim 未解包时为原始脚本路径）。 */
  commandPath: string;
  /** 若可安全解包并直跑则为规范化真实路径。 */
  resolvedPath?: string;
  /** 仅在 `runnable: false` 且从 shim 文本只读解析出存在的本地真实文件候选时填充，仅用于表单预填。 */
  suggestedPath?: string;
  /** 若在安装目录旁探测到随附/同目录 Node.js 运行时，则展示该路径（只读信息）。 */
  detectedNodeRuntime?: string;
  /** 预填启动参数。 */
  args: string[];
  /** 可选非敏感默认开关环境变量（仅预设静态白名单）。 */
  defaultEnv?: Record<string, string>;
  /** 预设已知的 `PromptResponse.usage` 记账口径（如 Copilot 为 `'cumulative'`）。 */
  promptUsageMode?: CustomAcpPromptUsageMode;
  colorToken: CustomAcpColorToken;
  homepageUrl?: string;
  note?: string;
  /** 是否可通过当前 strictShimUnwrap / rejectUnc 策略安全直接启动。 */
  runnable: boolean;
  /** 命中了已知转发器目录（如 VS Code `copilot-shim`）且本机无其他真实 CLI 替代项时置 true。 */
  deprioritizedForwarder?: boolean;
  issue?: CustomAcpDiscoveryIssue;
  /** 是否已存在于当前自定义 ACP 配置列表中。 */
  alreadyAdded: boolean;
  existingProfileId?: CustomAcpProfileId;
}

export interface CustomAcpDiscoveryResult {
  items: DiscoveredCustomAcpCandidate[];
  scannedAt: number;
}

/** EngineConfigsSnapshot 中叠加的自定义 ACP 聚合摘要（不占内置 EngineProbeStore 槽位）。 */
export interface AcpAggregateConfigSnapshot {
  installed: boolean;
  profileCount: number;
  availableProfileCount: number;
  revision: number;
}

/** 判别联合：编译期保证 `engine === 'acp' ⇔ customAcpEngineId 存在`。 */
export type EngineTarget =
  | { engine: BuiltInEngineId }
  | { engine: 'acp'; customAcpEngineId: CustomAcpProfileId };

export function toEngineTarget(engine: EngineId, customAcpEngineId?: string): EngineTarget | undefined {
  if (isCustomAcpEngine(engine)) {
    const id = customAcpEngineId?.trim();
    if (!id) return undefined;
    return { engine: engine as 'acp', customAcpEngineId: id };
  }
  return { engine: engine as BuiltInEngineId };
}

export function engineTargetKey(target: EngineTarget): string {
  return isCustomAcpEngine(target.engine) ? `${target.engine}:${(target as { customAcpEngineId: string }).customAcpEngineId}` : target.engine;
}

export function engineTargetsEqual(
  a: { engine: EngineId; customAcpEngineId?: string },
  b: { engine: EngineId; customAcpEngineId?: string },
): boolean {
  if (a.engine !== b.engine) return false;
  if (isCustomAcpEngine(a.engine)) {
    return (a.customAcpEngineId ?? '') === (b.customAcpEngineId ?? '');
  }
  return true;
}

export function isValidCustomAcpProfileId(value: unknown): value is CustomAcpProfileId {
  if (typeof value !== 'string') return false;
  if (!CUSTOM_ACP_PROFILE_ID_RE.test(value)) return false;
  return !RESERVED_CUSTOM_ACP_PROFILE_IDS.has(value);
}

export function slugifyCustomAcpProfileId(label: string, existingIds: ReadonlySet<string>): CustomAcpProfileId {
  const baseRaw = label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
  const base = baseRaw && /^[a-z0-9]/.test(baseRaw) && !RESERVED_CUSTOM_ACP_PROFILE_IDS.has(baseRaw) ? baseRaw : 'custom-acp';
  if (!existingIds.has(base) && isValidCustomAcpProfileId(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${base.slice(0, 58)}-${i}`;
    if (!existingIds.has(candidate) && isValidCustomAcpProfileId(candidate)) return candidate;
  }
  return `custom-${Date.now().toString(36).slice(-8)}`;
}

export function isValidCustomAcpColorToken(value: unknown): value is CustomAcpColorToken {
  return typeof value === 'string' && (CUSTOM_ACP_COLOR_TOKENS as readonly string[]).includes(value);
}

export function defaultColorTokenForProfileId(id: string): CustomAcpColorToken {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return CUSTOM_ACP_COLOR_TOKENS[Math.abs(hash) % CUSTOM_ACP_COLOR_TOKENS.length]!;
}

/** 缺省 1–2 字徽章文案提取：ASCII 词首/驼峰首字母 → 中文首字 → 'A' 兜底。 */
export function defaultMonogramText(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return 'A';
  const asciiWords = trimmed.match(/[A-Za-z][A-Za-z0-9]*/g);
  if (asciiWords && asciiWords.length >= 2) {
    return `${asciiWords[0]![0]!}${asciiWords[1]![0]!}`.toUpperCase();
  }
  if (asciiWords && asciiWords.length === 1) {
    const word = asciiWords[0]!;
    const camel = word.match(/[A-Z]/g);
    if (camel && camel.length >= 2) return `${camel[0]!}${camel[1]!}`;
    return word[0]!.toUpperCase();
  }
  const cjk = trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/u);
  if (cjk) return cjk[0]!;
  const alnum = trimmed.match(/[A-Za-z0-9]/);
  return alnum ? alnum[0]!.toUpperCase() : 'A';
}

/** 按 profileId 自动选择默认图标：命中内置品牌字形时优先用 `'preset'`（同时保留 `text` 兼容旧版降级回退）。 */
export function defaultCustomAcpIconForProfile(
  profileId: string,
  label: string,
  colorToken?: CustomAcpColorToken,
): CustomAcpProfileIcon {
  const resolvedToken = isValidCustomAcpColorToken(colorToken)
    ? colorToken
    : defaultColorTokenForProfileId(profileId);
  const text = defaultMonogramText(label);
  if (hasCustomAcpPresetGlyph(profileId)) {
    return { kind: 'preset', presetId: profileId, text, colorToken: resolvedToken };
  }
  return { kind: 'monogram', text, colorToken: resolvedToken };
}

export function normalizeCustomAcpIcon(
  icon: CustomAcpProfileIcon | undefined,
  profileId: string,
  label: string,
): CustomAcpProfileIcon {
  const colorToken = isValidCustomAcpColorToken(icon?.colorToken)
    ? icon.colorToken
    : defaultColorTokenForProfileId(profileId);
  if (!icon) {
    return defaultCustomAcpIconForProfile(profileId, label, colorToken);
  }
  if (icon.kind === 'fallback') {
    return { kind: 'fallback', colorToken };
  }
  const rawText = typeof icon.text === 'string' ? icon.text.trim() : '';
  const chars = [...rawText].slice(0, 2).join('');
  if (icon.kind === 'preset') {
    const presetId = typeof icon.presetId === 'string' && icon.presetId.trim() ? icon.presetId.trim() : profileId;
    if (hasCustomAcpPresetGlyph(presetId)) {
      return {
        kind: 'preset',
        presetId,
        text: chars || defaultMonogramText(label),
        colorToken,
      };
    }
  }
  return {
    kind: 'monogram',
    text: chars || defaultMonogramText(label),
    colorToken,
  };
}

/** 精确加载链劫持环境变量黑名单（大小写不敏感精确匹配 + DYLD_ 前缀；不子串误杀 MONKEY/AUTHOR）。 */
const FORBIDDEN_LOADER_ENV_EXACT = new Set<string>([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_CONFIG',
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
  'NODE_PATH',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'PERL5OPT',
  'BASH_ENV',
  'ENV',
  'IFS',
  'PATH',
]);

export function isForbiddenCustomAcpEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return true;
  if (FORBIDDEN_LOADER_ENV_EXACT.has(upper)) return true;
  if (upper.startsWith('DYLD_')) return true;
  return false;
}

/** 敏感 CLI 参数检测：Phase 1 拒绝明文凭据 argv，要求改用 safeStorage 加密 env。 */
const SENSITIVE_ARG_FLAG_RE =
  /^--?(?:api[-_]?key|apikey|token|access[-_]?token|auth[-_]?token|bearer[-_]?token|secret|client[-_]?secret|password|passwd|pwd)(?:=.*)?$/i;

export function findSensitiveCustomAcpArg(args: readonly string[]): string | undefined {
  for (const arg of args) {
    const trimmed = arg.trim();
    if (!trimmed) continue;
    if (SENSITIVE_ARG_FLAG_RE.test(trimmed)) return trimmed.split('=')[0]!;
  }
  return undefined;
}

export function normalizeGroupAnchor(anchor: CustomAcpGroupAnchor | undefined): CustomAcpGroupAnchor {
  if (!anchor?.afterBuiltin) return {};
  return BUILT_IN_ENGINE_IDS.includes(anchor.afterBuiltin) ? { afterBuiltin: anchor.afterBuiltin } : {};
}

export function customAcpDisplayLabel(
  engine: EngineId,
  customAcpEngineId: string | undefined,
  profiles?: readonly Pick<PublicCustomAcpProfile, 'id' | 'label'>[],
  snapshotLabel?: string,
  opts?: { short?: boolean },
): string {
  if (!isCustomAcpEngine(engine)) {
    return ENGINE_LABELS[engine] ?? engine;
  }
  if (customAcpEngineId && profiles) {
    const live = profiles.find((p) => p.id === customAcpEngineId);
    if (live?.label?.trim()) return live.label.trim();
  }
  if (snapshotLabel?.trim()) return snapshotLabel.trim();
  return opts?.short ? 'ACP' : ENGINE_LABELS[engine] ?? 'ACP';
}

export function customAcpDisplayIcon(
  engine: EngineId,
  customAcpEngineId: string | undefined,
  profiles?: readonly Pick<PublicCustomAcpProfile, 'id' | 'label' | 'icon'>[],
  snapshotIcon?: CustomAcpProfileIcon,
  snapshotLabel?: string,
): CustomAcpProfileIcon | undefined {
  if (!isCustomAcpEngine(engine)) return undefined;
  if (customAcpEngineId && profiles) {
    const live = profiles.find((p) => p.id === customAcpEngineId);
    if (live) return normalizeCustomAcpIcon(live.icon, live.id, live.label);
  }
  if (snapshotIcon) {
    return normalizeCustomAcpIcon(snapshotIcon, customAcpEngineId ?? 'acp', snapshotLabel ?? 'ACP');
  }
  return { kind: 'fallback' };
}

/** 解析渲染层信任目标：纯聊天自定义 ACP 统一归一为 '<chat-only>'（匹配主进程），不泄露内部 scratch-chat 路径。 */
export function resolveTrustTargetCwd(
  engine: EngineId | string | undefined,
  chatMode: 'chat' | 'work' | undefined,
  rawCwd: string | undefined,
): string {
  if (isCustomAcpEngine(engine) && chatMode !== 'work') {
    return CUSTOM_ACP_CHAT_ONLY_CWD;
  }
  return rawCwd?.trim() ?? '';
}

export const UNTRUSTED_WORKSPACE_PREFIX = 'UNTRUSTED_WORKSPACE';

/** 从主进程抛出的 UntrustedWorkspaceError 文案中解析真实失败的 engine / profileId / cwd（兼容 Windows 盘符冒号）。 */
export function parseUntrustedWorkspaceError(
  err: unknown,
): { engine: string; cwd: string; profileId?: string } | null {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const idx = raw.indexOf(`${UNTRUSTED_WORKSPACE_PREFIX}:`);
  if (idx < 0) return null;
  const rest = raw.slice(idx + UNTRUSTED_WORKSPACE_PREFIX.length + 1).trim();
  const firstColon = rest.indexOf(':');
  if (firstColon <= 0) return null;
  const engine = rest.slice(0, firstColon).trim();
  const afterEngine = rest.slice(firstColon + 1).trim();
  if (!engine || !afterEngine) return null;
  if (isCustomAcpEngine(engine)) {
    const secondColon = afterEngine.indexOf(':');
    if (secondColon <= 0) return null;
    const profileId = afterEngine.slice(0, secondColon).trim();
    const cwd = afterEngine.slice(secondColon + 1).trim();
    if (!CUSTOM_ACP_PROFILE_ID_RE.test(profileId) || !cwd) return null;
    return { engine, profileId, cwd };
  }
  return { engine, cwd: afterEngine };
}
