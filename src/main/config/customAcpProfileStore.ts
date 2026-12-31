/**
 * customAcpProfileStore — 通用自定义 ACP 引擎隔离侧车存储（`userData/custom-acp-profiles.json`）。
 *
 * 安全与兼容红线：
 * 1. 与 `settings.json` / `SCHEMA_VERSION` 完全隔离，降级 1.3.3 零损坏；
 * 2. POSIX 强制 `0o600` 原子写，拒绝 symlink 与非 regular file；损坏或来自更新版本的文件只读留证，永不静默覆写；
 * 3. `load()` 阶段绝不调用 `safeStorage.decryptString()`（防 macOS Keychain 启动弹窗），仅在 spawn/probe 时惰性解密，失败即 fail-closed；
 * 4. 信任记录按 `(profileId, realPath, cwdKey)` 隔离存在本文件（绝不写入全局 `trusted-dirs.json`），修改可执行路径自动失效；
 * 5. 单异步互斥队列串行化所有写操作，杜绝并发覆盖。
 */

import { app, safeStorage } from 'electron';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix } from 'node:path';

import {
  CUSTOM_ACP_CHAT_ONLY_CWD,
  findSensitiveCustomAcpArg,
  isForbiddenCustomAcpEnvKey,
  isValidCustomAcpProfileId,
  normalizeCustomAcpIcon,
  normalizeGroupAnchor,
  slugifyCustomAcpProfileId,
  type AcpAggregateConfigSnapshot,
  type AdminCustomAcpProfile,
  type AdminCustomAcpProfileInput,
  type AdminCustomAcpStoreSnapshot,
  type CustomAcpConfigFingerprint,
  type CustomAcpGroupAnchor,
  type CustomAcpProbeResult,
  type CustomAcpProfileIcon,
  type CustomAcpProfileId,
  type CustomAcpProfileStatus,
  type CustomAcpPromptUsageMode,
  type CustomAcpTrustSummary,
  type PublicCustomAcpProfile,
} from '@shared/customAcp';
import { maskSensitiveInlineText } from '@shared/sensitiveText';
import { stripUrlSecrets } from '@shared/errorDetail';
import { log } from '../log/logger';
import {
  isBareCommand,
  isExecutableFile,
  isJsOrNodeShebangEntry,
  isRegularFile,
  isShimScript,
  isUncPath,
  resolveCliEntry,
  resolveCommandOnPath,
  stripSurroundingQuotes,
  type ResolvedCliEntry,
} from '../platform/cliExecutable';
import {
  findBundledNodeRuntimeSync,
  findSystemNodeOnPathSync,
  resolveExplicitNodeRuntime,
  sameExecutablePath,
  type CustomAcpRuntimeSource,
} from './customAcpRuntime';
import { reportPersistError, retainCorruptCopy, writeJsonAtomic, writeJsonAtomicSync } from '../util/atomicFile';
import { isPathWithin, pathKeyOf, pathOps } from '../util/pathFlavor';
import { canonicalPathOrAncestorOf, isPathWithinPhysical, physicalPathKeyDarwinAsync } from '../util/pathIdentity';

export const CUSTOM_ACP_STORE_FILENAME = 'custom-acp-profiles.json';
const STORE_VERSION = 1;
const MAX_PROFILES = 32;
const MAX_LABEL_LEN = 80;
const MAX_ARGS_COUNT = 64;
const MAX_ARG_LEN = 2048;
const MAX_ENV_ENTRIES = 64;
const MAX_SYSTEM_PROMPT_LEN = 16_000;
const MAX_DEFAULT_MODEL_LEN = 256;
const MAX_DEFAULT_EFFORT_LEN = 64;
const MAX_PROBE_ERROR_LEN = 600;
const MAX_PROBE_STDERR_LEN = 1500;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

interface PersistedProbeSummary {
  status: CustomAcpProfileStatus;
  checkedAt: number;
  error?: string;
  exitCode?: number | null;
  exitSignal?: string | null;
  stderrSummary?: string;
  protocolVersion?: number;
  agentName?: string;
  agentVersion?: string;
  supportsLoadSession?: boolean;
  supportsResumeSession?: boolean;
  supportsImagePrompt?: boolean;
}

interface PersistedCustomAcpProfile {
  id: CustomAcpProfileId;
  label: string;
  enabled: boolean;
  command: string;
  args: string[];
  nodeRuntime?: string;
  encEnv?: Record<string, string>;
  systemPrompt?: string;
  defaultModel?: string;
  defaultEffort?: string;
  promptUsageMode?: CustomAcpPromptUsageMode;
  icon?: CustomAcpProfileIcon;
  generation?: string;
  configRevision: number;
  needsRebind?: boolean;
  lastProbe?: PersistedProbeSummary;
}

interface PersistedTrustGrant {
  profileId: CustomAcpProfileId;
  realPath: string;
  cwdKey: string;
  grantedAt: number;
}

interface PersistedCustomAcpStoreFile {
  version: 1;
  groupAnchor: CustomAcpGroupAnchor;
  /** 用 safeStorage 加密的 32 字节 HMAC 密钥（用于跨重启稳定的 configFingerprint；绝不在 load() 解密）。 */
  encFingerprintKey?: string;
  profiles: PersistedCustomAcpProfile[];
  trustedGrants: PersistedTrustGrant[];
}

export interface SafeStoragePort {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface CustomAcpProfileStoreOptions {
  dataDir?: () => string;
  safeStorage?: SafeStoragePort;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  nodeRuntime?: string;
}

export interface ResolvedCustomAcpSpawn {
  ok: true;
  profile: AdminCustomAcpProfile;
  spawnSpec: ResolvedCliEntry;
  realPath: string;
  decryptedEnv: Record<string, string>;
  systemPrompt?: string;
  configFingerprint: CustomAcpConfigFingerprint;
  usesElectronNode: boolean;
  runtimeSource: CustomAcpRuntimeSource;
}

export interface FailedCustomAcpSpawn {
  ok: false;
  code: 'deleted' | 'disabled' | 'needs-rebind' | 'not-found' | 'spawn-failed';
  message: string;
}

export type ResolveCustomAcpSpawnResult = ResolvedCustomAcpSpawn | FailedCustomAcpSpawn;

function defaultSafeStoragePort(): SafeStoragePort {
  return {
    isEncryptionAvailable: () => {
      try {
        return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable();
      } catch {
        return false;
      }
    },
    encryptString: (plainText) => safeStorage.encryptString(plainText),
    decryptString: (encrypted) => safeStorage.decryptString(encrypted),
  };
}

function defaultDataDir(): string {
  return app.getPath('userData');
}

function expandPosixTilde(raw: string, platform: NodeJS.Platform, env?: NodeJS.ProcessEnv): string {
  if (platform === 'win32' || (raw !== '~' && !raw.startsWith('~/'))) return raw;
  const home = env?.HOME?.trim() || homedir();
  if (!home) return raw;
  return raw === '~' ? home : posix.join(home, raw.slice(2));
}

function normalizeDarwinFixedSystemPrefix(p: string): string {
  // 仅词法映射 macOS 固定 OS 系统符号链接（/var、/tmp、/etc -> /private/$1），绝不对持久化路径动态 realpath。
  return p.replace(/^\/(var|tmp|etc)(?=\/|$)/, '/private/$1');
}

function normalizeDriveRootKey(raw: string): string {
  // pathKeyOf('C:\\') 去尾斜杠后产出 'c:'；再回喂 pathKeyOf 会被当作盘符相对路径（Windows cwd 或 POSIX 相对名）。
  return /^[a-zA-Z]:$/.test(raw) ? `${raw.toLowerCase()}/` : raw;
}

/** 裸盘符（`C:`）是「该盘当前目录」而非驱动器根：入站归一写 `c:.`，持久化侧原样保留，禁止与 `c:/` 混同。 */
function normalizePersistedTrustCwdKey(cwd: string, platform: NodeJS.Platform): string {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === CUSTOM_ACP_CHAT_ONLY_CWD) return CUSTOM_ACP_CHAT_ONLY_CWD;
  if (platform === 'win32' && /^[a-zA-Z]:\.$/.test(trimmed)) return trimmed.toLowerCase();
  if (platform === 'win32' && /^[a-zA-Z]:$/.test(trimmed)) return `${trimmed.toLowerCase()}/`;
  const key = normalizeDriveRootKey(pathKeyOf(trimmed));
  if (platform !== 'darwin') return key;
  return normalizeDriveRootKey(pathKeyOf(normalizeDarwinFixedSystemPrefix(key).normalize('NFC')));
}

function normalizePersistedTrustRealKey(filePath: string, platform: NodeJS.Platform): string {
  const key = pathKeyOf(filePath);
  if (platform !== 'darwin') return key;
  return pathKeyOf(normalizeDarwinFixedSystemPrefix(key).normalize('NFC'));
}

async function normalizeIncomingTrustCwdKeyAsync(cwd: string, platform: NodeJS.Platform): Promise<string> {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === CUSTOM_ACP_CHAT_ONLY_CWD) return CUSTOM_ACP_CHAT_ONLY_CWD;
  // 裸盘符不得经 resolve 展开（Windows 上会拿宿主 cwd / 'C:\\' 兜底，与驱动器根撞键）。
  if (platform === 'win32' && /^[a-zA-Z]:$/.test(trimmed)) return `${trimmed.toLowerCase()}.`;
  if (platform !== 'darwin') return normalizeDriveRootKey(pathKeyOf(trimmed));
  const key = normalizeDriveRootKey(await physicalPathKeyDarwinAsync(trimmed));
  return normalizeDriveRootKey(pathKeyOf(normalizeDarwinFixedSystemPrefix(key).normalize('NFC')));
}

function canonicalNativeRealpath(filePath: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(filePath) : realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function scrubDisplayText(text: string): string {
  return maskSensitiveInlineText(stripUrlSecrets(text));
}

function emptyStoreFile(): PersistedCustomAcpStoreFile {
  return {
    version: STORE_VERSION,
    groupAnchor: {},
    profiles: [],
    trustedGrants: [],
  };
}

function assertRegularFileOrMissing(filePath: string): 'missing' | 'regular' {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing non-regular or symlink store file: ${filePath}`);
    }
    return 'regular';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    throw err;
  }
}

function sanitizePersistedProfile(raw: unknown): PersistedCustomAcpProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isValidCustomAcpProfileId(r.id)) return undefined;
  const label = typeof r.label === 'string' ? r.label.trim().slice(0, MAX_LABEL_LEN) : '';
  const command = typeof r.command === 'string' ? r.command.trim() : '';
  if (!label || !command) return undefined;
  const args = Array.isArray(r.args)
    ? r.args.filter((a): a is string => typeof a === 'string').slice(0, MAX_ARGS_COUNT)
    : [];
  const rawNodeRuntime = typeof r.nodeRuntime === 'string' ? stripSurroundingQuotes(r.nodeRuntime) : '';
  const nodeRuntime =
    rawNodeRuntime && !rawNodeRuntime.includes('\0') && !isUncPath(rawNodeRuntime)
      ? rawNodeRuntime
      : undefined;
  let encEnv: Record<string, string> | undefined;
  if (r.encEnv && typeof r.encEnv === 'object' && !Array.isArray(r.encEnv)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.encEnv as Record<string, unknown>)) {
      if (ENV_KEY_RE.test(k) && !isForbiddenCustomAcpEnvKey(k) && typeof v === 'string' && v.length > 0) {
        out[k] = v;
      }
    }
    if (Object.keys(out).length > 0) encEnv = out;
  }
  const systemPrompt =
    typeof r.systemPrompt === 'string' && r.systemPrompt.trim()
      ? r.systemPrompt.slice(0, MAX_SYSTEM_PROMPT_LEN)
      : undefined;
  const defaultModel =
    typeof r.defaultModel === 'string' && r.defaultModel.trim()
      ? r.defaultModel.trim().slice(0, MAX_DEFAULT_MODEL_LEN)
      : undefined;
  const defaultEffort =
    typeof r.defaultEffort === 'string' && r.defaultEffort.trim()
      ? r.defaultEffort.trim().slice(0, MAX_DEFAULT_EFFORT_LEN)
      : undefined;
  const promptUsageMode: CustomAcpPromptUsageMode | undefined =
    r.promptUsageMode === 'per-turn' || r.promptUsageMode === 'cumulative'
      ? r.promptUsageMode
      : undefined;
  const icon = normalizeCustomAcpIcon(r.icon as CustomAcpProfileIcon | undefined, r.id, label);
  const configRevision =
    typeof r.configRevision === 'number' && Number.isInteger(r.configRevision) && r.configRevision >= 1
      ? r.configRevision
      : 1;
  const generation = typeof r.generation === 'string' && r.generation.trim() ? r.generation : randomUUID();
  const needsRebind = r.needsRebind === true ? true : undefined;
  let lastProbe: PersistedProbeSummary | undefined;
  if (r.lastProbe && typeof r.lastProbe === 'object' && !Array.isArray(r.lastProbe)) {
    const lp = r.lastProbe as Record<string, unknown>;
    if (typeof lp.status === 'string' && typeof lp.checkedAt === 'number' && Number.isFinite(lp.checkedAt)) {
      const exitCode =
        typeof lp.exitCode === 'number' && Number.isInteger(lp.exitCode)
          ? lp.exitCode
          : lp.exitCode === null
            ? null
            : undefined;
      const exitSignal =
        typeof lp.exitSignal === 'string' && lp.exitSignal.trim()
          ? lp.exitSignal.trim().slice(0, 32)
          : lp.exitSignal === null
            ? null
            : undefined;
      const stderrSummary =
        typeof lp.stderrSummary === 'string' && lp.stderrSummary.trim()
          ? scrubDisplayText(lp.stderrSummary).slice(0, MAX_PROBE_STDERR_LEN)
          : undefined;
      lastProbe = {
        status: lp.status as CustomAcpProfileStatus,
        checkedAt: lp.checkedAt,
        ...(typeof lp.error === 'string' ? { error: scrubDisplayText(lp.error).slice(0, MAX_PROBE_ERROR_LEN) } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(exitSignal !== undefined ? { exitSignal } : {}),
        ...(stderrSummary ? { stderrSummary } : {}),
        ...(typeof lp.protocolVersion === 'number' ? { protocolVersion: lp.protocolVersion } : {}),
        ...(typeof lp.agentName === 'string' ? { agentName: lp.agentName } : {}),
        ...(typeof lp.agentVersion === 'string' ? { agentVersion: lp.agentVersion } : {}),
        ...(typeof lp.supportsLoadSession === 'boolean' ? { supportsLoadSession: lp.supportsLoadSession } : {}),
        ...(typeof lp.supportsResumeSession === 'boolean' ? { supportsResumeSession: lp.supportsResumeSession } : {}),
        ...(typeof lp.supportsImagePrompt === 'boolean' ? { supportsImagePrompt: lp.supportsImagePrompt } : {}),
      };
    }
  }
  return {
    id: r.id,
    label,
    enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
    command,
    args,
    ...(nodeRuntime ? { nodeRuntime } : {}),
    ...(encEnv ? { encEnv } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(promptUsageMode ? { promptUsageMode } : {}),
    icon,
    generation,
    configRevision,
    ...(needsRebind ? { needsRebind } : {}),
    ...(lastProbe ? { lastProbe } : {}),
  };
}

function sanitizePersistedGrant(raw: unknown): PersistedTrustGrant | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isValidCustomAcpProfileId(r.profileId)) return undefined;
  if (typeof r.realPath !== 'string' || !r.realPath.trim()) return undefined;
  if (typeof r.cwdKey !== 'string' || !r.cwdKey.trim()) return undefined;
  return {
    profileId: r.profileId,
    realPath: r.realPath,
    cwdKey: r.cwdKey,
    grantedAt: typeof r.grantedAt === 'number' && Number.isFinite(r.grantedAt) ? r.grantedAt : Date.now(),
  };
}

export class CustomAcpProfileStore {
  private readonly getDataDir: () => string;
  private readonly crypto: SafeStoragePort;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: () => NodeJS.ProcessEnv;
  private readonly nodeRuntime?: string;

  private loaded = false;
  private storeCorrupt = false;
  private revision = 0;
  private state: PersistedCustomAcpStoreFile = emptyStoreFile();
  private transactionPrevious: PersistedCustomAcpStoreFile | undefined;
  private mutex: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(snapshot: AdminCustomAcpStoreSnapshot) => void>();

  private readonly bootId = randomUUID();
  private readonly ephemeralKey = randomBytes(32);
  private cachedFingerprintKey: Buffer | undefined;

  constructor(opts: CustomAcpProfileStoreOptions = {}) {
    this.getDataDir = opts.dataDir ?? defaultDataDir;
    this.crypto = opts.safeStorage ?? defaultSafeStoragePort();
    this.platform = opts.platform ?? process.platform;
    this.baseEnv = () => opts.env ?? process.env;
    this.nodeRuntime = opts.nodeRuntime;
  }

  filePath(): string {
    return join(this.getDataDir(), CUSTOM_ACP_STORE_FILENAME);
  }

  /** 必须在 `app.whenReady()` 之后、`SessionManager` 构造之前调用；绝不解密 `encEnv`。 */
  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.storeCorrupt = false;
    const file = this.filePath();
    let kind: 'missing' | 'regular';
    try {
      kind = assertRegularFileOrMissing(file);
    } catch (err) {
      this.storeCorrupt = true;
      this.state = emptyStoreFile();
      log.warn('custom-acp', 'store file rejected (symlink or non-regular)', { file }, err instanceof Error ? err : undefined);
      return;
    }
    if (kind === 'missing') {
      this.state = emptyStoreFile();
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      this.storeCorrupt = true;
      this.state = emptyStoreFile();
      retainCorruptCopy(file);
      log.warn('custom-acp', 'store JSON parse failed; preserving file read-only', { file }, err instanceof Error ? err : undefined);
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.storeCorrupt = true;
      this.state = emptyStoreFile();
      retainCorruptCopy(file);
      log.warn('custom-acp', 'store root must be JSON object; preserving file read-only', { file });
      return;
    }
    const obj = raw as Record<string, unknown>;
    if (obj.version !== STORE_VERSION) {
      this.storeCorrupt = true;
      this.state = emptyStoreFile();
      log.warn('custom-acp', 'store version unsupported; preserving file read-only', { file, version: obj.version });
      return;
    }
    const seen = new Set<string>();
    const profiles: PersistedCustomAcpProfile[] = [];
    if (Array.isArray(obj.profiles)) {
      for (const entry of obj.profiles) {
        const clean = sanitizePersistedProfile(entry);
        if (!clean || seen.has(clean.id)) continue;
        seen.add(clean.id);
        profiles.push(clean);
      }
    }
    const trustedGrants: PersistedTrustGrant[] = [];
    if (Array.isArray(obj.trustedGrants)) {
      for (const entry of obj.trustedGrants) {
        const clean = sanitizePersistedGrant(entry);
        if (!clean) continue;
        if (!seen.has(clean.profileId)) continue;
        trustedGrants.push(clean);
      }
    }
    const groupAnchor = normalizeGroupAnchor(obj.groupAnchor as CustomAcpGroupAnchor | undefined);
    const encFingerprintKey = typeof obj.encFingerprintKey === 'string' && obj.encFingerprintKey.length > 0
      ? obj.encFingerprintKey
      : undefined;
    this.state = {
      version: STORE_VERSION,
      groupAnchor,
      ...(encFingerprintKey ? { encFingerprintKey } : {}),
      profiles,
      trustedGrants,
    };
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.load();
  }

  private withMutex<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(fn, fn);
    this.mutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private withStateTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.withMutex(async () => {
      const before = this.state;
      this.transactionPrevious = before;
      this.state = structuredClone(before);
      try {
        return await fn();
      } catch (err) {
        this.state = before;
        throw err;
      } finally {
        this.transactionPrevious = undefined;
      }
    });
  }

  private async persistLocked(): Promise<void> {
    if (this.storeCorrupt) {
      throw new Error('Custom ACP profile store is corrupt or from a newer version; writes are blocked to protect existing data.');
    }
    const file = this.filePath();
    assertRegularFileOrMissing(file);
    mkdirSync(dirname(file), { recursive: true });
    const candidate = this.state;
    const previous = this.transactionPrevious;
    if (previous) this.state = previous;
    try {
      await writeJsonAtomic(file, candidate, { mode: 0o600 });
      if (previous) this.state = candidate;
    } catch (err) {
      if (previous) this.state = previous;
      reportPersistError('custom-acp', file, err);
      throw err;
    }
  }

  onChange(listener: (snapshot: AdminCustomAcpStoreSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyChanged(): void {
    this.revision += 1;
    const snap = this.getAdminSnapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snap);
      } catch (err) {
        log.warn('custom-acp', 'store change listener threw', undefined, err instanceof Error ? err : undefined);
      }
    }
  }

  private effectiveStatus(profile: PersistedCustomAcpProfile): CustomAcpProfileStatus {
    if (!profile.enabled) return 'disabled';
    if (profile.needsRebind) return 'needs-rebind';
    return profile.lastProbe?.status ?? 'unverified';
  }

  private toAdminProfile(profile: PersistedCustomAcpProfile): AdminCustomAcpProfile {
    const envMeta = Object.keys(profile.encEnv ?? {})
      .sort()
      .map((key) => ({ key, isSet: true }));
    return {
      id: profile.id,
      label: profile.label,
      enabled: profile.enabled,
      command: profile.command,
      args: [...profile.args],
      ...(profile.nodeRuntime ? { nodeRuntime: profile.nodeRuntime } : {}),
      envMeta,
      ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
      ...(profile.defaultModel ? { defaultModel: profile.defaultModel } : {}),
      ...(profile.defaultEffort ? { defaultEffort: profile.defaultEffort } : {}),
      ...(profile.promptUsageMode ? { promptUsageMode: profile.promptUsageMode } : {}),
      icon: normalizeCustomAcpIcon(profile.icon, profile.id, profile.label),
      ...(profile.generation ? { generation: profile.generation } : {}),
      configRevision: profile.configRevision,
      status: this.effectiveStatus(profile),
      ...(profile.lastProbe?.error ? { lastError: profile.lastProbe.error } : {}),
      ...(profile.lastProbe?.exitCode !== undefined ? { lastExitCode: profile.lastProbe.exitCode } : {}),
      ...(profile.lastProbe?.exitSignal !== undefined ? { lastExitSignal: profile.lastProbe.exitSignal } : {}),
      ...(profile.lastProbe?.stderrSummary ? { lastStderrSummary: profile.lastProbe.stderrSummary } : {}),
      ...(profile.lastProbe?.checkedAt ? { lastCheckedAt: profile.lastProbe.checkedAt } : {}),
      ...(profile.needsRebind ? { needsRebind: true } : {}),
    };
  }

  private toPublicProfile(profile: PersistedCustomAcpProfile): PublicCustomAcpProfile {
    return {
      id: profile.id,
      label: profile.label,
      enabled: profile.enabled,
      icon: normalizeCustomAcpIcon(profile.icon, profile.id, profile.label),
      configRevision: profile.configRevision,
      status: this.effectiveStatus(profile),
    };
  }

  isEncryptionAvailable(): boolean {
    return this.crypto.isEncryptionAvailable();
  }

  getAdminSnapshot(): AdminCustomAcpStoreSnapshot {
    this.ensureLoaded();
    return {
      profiles: this.state.profiles.map((p) => this.toAdminProfile(p)),
      groupAnchor: { ...this.state.groupAnchor },
      encryptionAvailable: this.isEncryptionAvailable(),
      ...(this.storeCorrupt ? { storeCorrupt: true } : {}),
    };
  }

  getPublicProfiles(): PublicCustomAcpProfile[] {
    this.ensureLoaded();
    return this.state.profiles.map((p) => this.toPublicProfile(p));
  }

  getProfile(id: string | undefined): AdminCustomAcpProfile | undefined {
    this.ensureLoaded();
    if (!id) return undefined;
    const hit = this.state.profiles.find((p) => p.id === id);
    return hit ? this.toAdminProfile(hit) : undefined;
  }

  getAggregateSnapshot(): AcpAggregateConfigSnapshot {
    this.ensureLoaded();
    const enabled = this.state.profiles.filter((p) => p.enabled && !p.needsRebind);
    return {
      installed: enabled.length > 0,
      profileCount: this.state.profiles.length,
      availableProfileCount: enabled.length,
      revision: this.revision,
    };
  }

  /** 判定目标配置当前是否可运行（不触发解密）。 */
  getTargetState(profileId: string | undefined): 'active' | 'disabled' | 'deleted' | 'needs-rebind' {
    this.ensureLoaded();
    if (!profileId) return 'deleted';
    const hit = this.state.profiles.find((p) => p.id === profileId);
    if (!hit) return 'deleted';
    if (!hit.enabled) return 'disabled';
    if (hit.needsRebind) return 'needs-rebind';
    return 'active';
  }

  async upsert(input: AdminCustomAcpProfileInput): Promise<AdminCustomAcpStoreSnapshot> {
    this.ensureLoaded();
    return this.withStateTransaction(async () => {
      if (this.storeCorrupt) {
        throw new Error('Custom ACP store is read-only due to corruption or newer schema version.');
      }
      const label = typeof input.label === 'string' ? input.label.trim() : '';
      if (!label || label.length > MAX_LABEL_LEN) {
        throw new Error(`Display name must be 1–${MAX_LABEL_LEN} characters.`);
      }
      const command = stripSurroundingQuotes(typeof input.command === 'string' ? input.command : '');
      if (!command || command.includes('\0')) {
        throw new Error('Executable path is required and must not contain NUL characters.');
      }
      if (isUncPath(command)) {
        throw new Error('Network UNC executable paths are not allowed for custom ACP engines.');
      }
      let nextNodeRuntimeInput: string | undefined;
      if (input.nodeRuntime !== undefined) {
        if (typeof input.nodeRuntime !== 'string' || input.nodeRuntime.includes('\0')) {
          throw new Error('Node.js runtime path must be a valid string without NUL characters.');
        }
        const cleanedRuntime = stripSurroundingQuotes(input.nodeRuntime);
        if (cleanedRuntime) {
          if (isUncPath(cleanedRuntime)) {
            throw new Error('Network UNC paths are not allowed for Node.js runtime.');
          }
          if (isShimScript(cleanedRuntime)) {
            throw new Error('Node.js runtime must be a direct binary (e.g. node / node.exe), not a wrapper script.');
          }
          nextNodeRuntimeInput = cleanedRuntime;
        }
      }
      const rawArgs = Array.isArray(input.args) ? input.args : [];
      if (rawArgs.length > MAX_ARGS_COUNT) {
        throw new Error(`At most ${MAX_ARGS_COUNT} arguments are allowed.`);
      }
      const args: string[] = [];
      for (const rawArg of rawArgs) {
        if (typeof rawArg !== 'string' || rawArg.includes('\0') || rawArg.length > MAX_ARG_LEN) {
          throw new Error('Arguments must be valid strings without NUL characters.');
        }
        const trimmed = rawArg.trim();
        if (trimmed) args.push(trimmed);
      }
      const sensitiveFlag = findSensitiveCustomAcpArg(args);
      if (sensitiveFlag) {
        throw new Error(
          `Sensitive CLI flag "${sensitiveFlag}" is not allowed in arguments; store secrets in encrypted environment variables instead.`,
        );
      }
      const systemPrompt =
        typeof input.systemPrompt === 'string' && input.systemPrompt.trim()
          ? input.systemPrompt.slice(0, MAX_SYSTEM_PROMPT_LEN)
          : undefined;

      const existingIdx = input.id ? this.state.profiles.findIndex((p) => p.id === input.id) : -1;
      const existing = existingIdx >= 0 ? this.state.profiles[existingIdx] : undefined;

      let id: CustomAcpProfileId;
      if (existing) {
        id = existing.id;
      } else {
        if (this.state.profiles.length >= MAX_PROFILES) {
          throw new Error(`At most ${MAX_PROFILES} custom ACP profiles are supported.`);
        }
        if (input.id !== undefined && input.id.trim() !== '') {
          const requested = input.id.trim();
          if (!isValidCustomAcpProfileId(requested)) {
            throw new Error(`Invalid or reserved custom ACP profile ID: ${requested}`);
          }
          if (this.state.profiles.some((p) => p.id === requested)) {
            throw new Error(`Custom ACP profile ID already exists: ${requested}`);
          }
          id = requested;
        } else {
          id = slugifyCustomAcpProfileId(label, new Set(this.state.profiles.map((p) => p.id)));
        }
      }

      const nextEncEnv: Record<string, string> = { ...(existing?.encEnv ?? {}) };
      let envChanged = false;
      if (input.envPatch?.remove?.length) {
        for (const rawKey of input.envPatch.remove) {
          const k = rawKey.trim();
          if (k in nextEncEnv) {
            delete nextEncEnv[k];
            envChanged = true;
          }
        }
      }
      if (input.envPatch?.set && Object.keys(input.envPatch.set).length > 0) {
        if (!this.isEncryptionAvailable()) {
          throw new Error('OS secure storage (safeStorage) is unavailable; cannot save encrypted environment variables.');
        }
        for (const [rawKey, rawVal] of Object.entries(input.envPatch.set)) {
          const k = rawKey.trim();
          if (!ENV_KEY_RE.test(k)) {
            throw new Error(`Invalid environment variable name: ${k}`);
          }
          if (isForbiddenCustomAcpEnvKey(k)) {
            throw new Error(`Environment variable "${k}" is forbidden for custom ACP security.`);
          }
          if (typeof rawVal !== 'string' || rawVal.includes('\0')) {
            throw new Error(`Invalid value for environment variable "${k}".`);
          }
          nextEncEnv[k] = this.crypto.encryptString(rawVal).toString('base64');
          envChanged = true;
        }
      }
      if (Object.keys(nextEncEnv).length > MAX_ENV_ENTRIES) {
        throw new Error(`At most ${MAX_ENV_ENTRIES} environment variables are allowed per profile.`);
      }

      const nextNodeRuntime = input.nodeRuntime === undefined ? existing?.nodeRuntime : nextNodeRuntimeInput;
      const commandChanged = !existing || existing.command !== command;
      const nodeRuntimeChanged = !existing || (existing.nodeRuntime ?? '') !== (nextNodeRuntime ?? '');
      const argsChanged =
        !existing || existing.args.length !== args.length || existing.args.some((a, i) => a !== args[i]);
      const promptChanged = !existing || (existing.systemPrompt ?? '') !== (systemPrompt ?? '');
      const execConfigChanged = commandChanged || nodeRuntimeChanged || argsChanged || envChanged || promptChanged;

      // defaultModel / defaultEffort 仅在显式传入时更新（undefined 保留原值，空串清空）；
      // 变更它们不使可执行信任或探针失效。
      const nextDefaultModel =
        input.defaultModel === undefined
          ? existing?.defaultModel
          : input.defaultModel.trim()
            ? input.defaultModel.trim().slice(0, MAX_DEFAULT_MODEL_LEN)
            : undefined;
      const nextDefaultEffort =
        input.defaultEffort === undefined
          ? existing?.defaultEffort
          : input.defaultEffort.trim()
            ? input.defaultEffort.trim().slice(0, MAX_DEFAULT_EFFORT_LEN)
            : undefined;
      const nextPromptUsageMode: CustomAcpPromptUsageMode | undefined =
        input.promptUsageMode === undefined
          ? existing?.promptUsageMode
          : input.promptUsageMode === 'per-turn' || input.promptUsageMode === 'cumulative'
            ? input.promptUsageMode
            : existing?.promptUsageMode;

      const nextProfile: PersistedCustomAcpProfile = {
        id,
        label,
        enabled: Boolean(input.enabled),
        command,
        args,
        ...(nextNodeRuntime ? { nodeRuntime: nextNodeRuntime } : {}),
        ...(Object.keys(nextEncEnv).length > 0 ? { encEnv: nextEncEnv } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(nextDefaultModel ? { defaultModel: nextDefaultModel } : {}),
        ...(nextDefaultEffort ? { defaultEffort: nextDefaultEffort } : {}),
        ...(nextPromptUsageMode ? { promptUsageMode: nextPromptUsageMode } : {}),
        icon: normalizeCustomAcpIcon(input.icon ?? existing?.icon, id, label),
        generation: existing?.generation ?? randomUUID(),
        configRevision: existing ? (execConfigChanged ? existing.configRevision + 1 : existing.configRevision) : 1,
        // 重新保存配置（尤其更新路径）时清除 needsRebind；若修改执行配置则清掉旧探针结果。
        ...(execConfigChanged ? {} : existing?.lastProbe ? { lastProbe: existing.lastProbe } : {}),
      };

      if (existingIdx >= 0) {
        this.state.profiles[existingIdx] = nextProfile;
      } else {
        this.state.profiles.push(nextProfile);
      }

      // 若 command 或 nodeRuntime 变更，清掉旧路径/旧运行时关联的信任（保留不同 profile 的记录）。
      if (existing && (commandChanged || nodeRuntimeChanged)) {
        const nextReal = !nodeRuntimeChanged ? this.resolveExecutablePathOnly(command, args, nextNodeRuntime) : undefined;
        const nextRealKey = nextReal?.ok ? normalizePersistedTrustRealKey(nextReal.realPath, this.platform) : undefined;
        this.state.trustedGrants = this.state.trustedGrants.filter(
          (g) => g.profileId !== id || (nextRealKey !== undefined && normalizePersistedTrustRealKey(g.realPath, this.platform) === nextRealKey),
        );
      }

      await this.persistLocked();
      this.notifyChanged();
      return this.getAdminSnapshot();
    });
  }

  async delete(id: string): Promise<AdminCustomAcpStoreSnapshot> {
    this.ensureLoaded();
    return this.withStateTransaction(async () => {
      if (this.storeCorrupt) {
        throw new Error('Custom ACP store is read-only due to corruption or newer schema version.');
      }
      const before = this.state.profiles.length;
      this.state.profiles = this.state.profiles.filter((p) => p.id !== id);
      this.state.trustedGrants = this.state.trustedGrants.filter((g) => g.profileId !== id);
      if (this.state.profiles.length !== before) {
        await this.persistLocked();
        this.notifyChanged();
      }
      return this.getAdminSnapshot();
    });
  }

  async reorder(ids: string[]): Promise<AdminCustomAcpStoreSnapshot> {
    this.ensureLoaded();
    return this.withStateTransaction(async () => {
      if (this.storeCorrupt) {
        throw new Error('Custom ACP store is read-only due to corruption or newer schema version.');
      }
      const byId = new Map(this.state.profiles.map((p) => [p.id, p]));
      const next: PersistedCustomAcpProfile[] = [];
      for (const id of ids) {
        const hit = byId.get(id);
        if (hit) {
          next.push(hit);
          byId.delete(id);
        }
      }
      for (const rest of byId.values()) next.push(rest);
      this.state.profiles = next;
      await this.persistLocked();
      this.notifyChanged();
      return this.getAdminSnapshot();
    });
  }

  async setGroupAnchor(anchor: CustomAcpGroupAnchor): Promise<AdminCustomAcpStoreSnapshot> {
    this.ensureLoaded();
    return this.withStateTransaction(async () => {
      if (this.storeCorrupt) {
        throw new Error('Custom ACP store is read-only due to corruption or newer schema version.');
      }
      this.state.groupAnchor = normalizeGroupAnchor(anchor);
      await this.persistLocked();
      this.notifyChanged();
      return this.getAdminSnapshot();
    });
  }

  async updateProbeResult(result: CustomAcpProbeResult, expectedConfigRevision?: number, expectedGeneration?: string): Promise<void> {
    this.ensureLoaded();
    await this.withStateTransaction(async () => {
      if (this.storeCorrupt) return;
      const hit = this.state.profiles.find((p) => p.id === result.profileId);
      if (!hit || (expectedConfigRevision !== undefined && hit.configRevision !== expectedConfigRevision)) return;
      if (expectedGeneration !== undefined && hit.generation !== expectedGeneration) return;
      const cleanStderr =
        typeof result.stderrSummary === 'string' && result.stderrSummary.trim()
          ? scrubDisplayText(result.stderrSummary).slice(0, MAX_PROBE_STDERR_LEN)
          : undefined;
      const cleanSignal =
        typeof result.exitSignal === 'string' && result.exitSignal.trim()
          ? result.exitSignal.trim().slice(0, 32)
          : result.exitSignal === null
            ? null
            : undefined;
      hit.lastProbe = {
        status: result.status,
        checkedAt: result.checkedAt,
        ...(result.error ? { error: scrubDisplayText(result.error).slice(0, MAX_PROBE_ERROR_LEN) } : {}),
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        ...(cleanSignal !== undefined ? { exitSignal: cleanSignal } : {}),
        ...(cleanStderr ? { stderrSummary: cleanStderr } : {}),
        ...(result.protocolVersion !== undefined ? { protocolVersion: result.protocolVersion } : {}),
        ...(result.agentName ? { agentName: result.agentName.slice(0, 120) } : {}),
        ...(result.agentVersion ? { agentVersion: result.agentVersion.slice(0, 64) } : {}),
        ...(result.supportsLoadSession !== undefined ? { supportsLoadSession: result.supportsLoadSession } : {}),
        ...(result.supportsResumeSession !== undefined ? { supportsResumeSession: result.supportsResumeSession } : {}),
        ...(result.supportsImagePrompt !== undefined ? { supportsImagePrompt: result.supportsImagePrompt } : {}),
      };
      await this.persistLocked();
      this.notifyChanged();
    });
  }

  /** 解析可执行文件与 JS 运行时但不解密 env（供信任校验、启动解析与状态展示共用）。 */
  private resolveExecutablePathOnly(
    rawCommand: string,
    args: string[] = [],
    explicitNodeRuntime?: string,
  ):
    | {
        ok: true;
        spawnSpec: ResolvedCliEntry;
        realPath: string;
        usesElectronNode: boolean;
        runtimeSource: CustomAcpRuntimeSource;
      }
    | { ok: false; code: 'not-found' | 'spawn-failed'; message: string } {
    const trimmed = stripSurroundingQuotes(rawCommand);
    if (!trimmed || isUncPath(trimmed)) {
      return { ok: false, code: 'spawn-failed', message: 'Executable path is invalid or uses a forbidden UNC path.' };
    }
    const env = this.baseEnv();
    let candidate = expandPosixTilde(trimmed, this.platform, env);
    if (isBareCommand(candidate)) {
      const onPath = resolveCommandOnPath(candidate, {
        env,
        platform: this.platform,
      });
      if (!onPath || isUncPath(onPath)) {
        return { ok: false, code: 'not-found', message: `Executable not found: ${rawCommand}` };
      }
      candidate = onPath;
    } else if (!isAbsolute(candidate) && !/^[A-Za-z]:[\\/]/.test(candidate)) {
      return { ok: false, code: 'not-found', message: `Executable not found: ${rawCommand}` };
    } else if (!(isJsOrNodeShebangEntry(candidate, { rejectUnc: true }) ? isRegularFile(candidate) : isExecutableFile(candidate, this.platform))) {
      return { ok: false, code: 'not-found', message: `Executable not found: ${rawCommand}` };
    }

    let resolvedExplicitRuntime: string | undefined;
    if (explicitNodeRuntime?.trim()) {
      const check = resolveExplicitNodeRuntime(explicitNodeRuntime, { env, platform: this.platform });
      if (!check.ok) {
        return { ok: false, code: 'spawn-failed', message: check.message };
      }
      resolvedExplicitRuntime = check.path;
    }

    let runtimeSource: CustomAcpRuntimeSource = 'direct';
    let usesElectronNode = false;
    const shimPath = isShimScript(candidate) ? candidate : undefined;
    const spec = resolveCliEntry(candidate, args, {
      env,
      platform: this.platform,
      unwrappedShimPolicy: 'reject',
      rejectUnc: true,
      strictShimUnwrap: true,
      buildJsSpec: (targetPath, extraArgs) => {
        let chosenRuntime: string;
        if (resolvedExplicitRuntime) {
          chosenRuntime = resolvedExplicitRuntime;
          runtimeSource = 'explicit';
        } else if (this.nodeRuntime) {
          chosenRuntime = this.nodeRuntime;
          runtimeSource = 'explicit';
        } else {
          const bundled = findBundledNodeRuntimeSync({
            entryPath: targetPath,
            shimPath,
            platform: this.platform,
            env,
          });
          if (bundled) {
            chosenRuntime = bundled;
            runtimeSource = 'bundled';
          } else {
            const systemNode = findSystemNodeOnPathSync({ platform: this.platform, env });
            if (systemNode) {
              chosenRuntime = systemNode;
              runtimeSource = 'system';
            } else {
              chosenRuntime = process.execPath;
              runtimeSource = 'electron';
            }
          }
        }
        usesElectronNode =
          runtimeSource === 'electron' ||
          (Boolean(process.versions.electron) && sameExecutablePath(chosenRuntime, process.execPath, this.platform));
        return {
          command: chosenRuntime,
          args: [targetPath, ...extraArgs],
          label: `node ${targetPath}`,
          shell: false,
        };
      },
    });
    if (!spec) {
      return {
        ok: false,
        code: 'spawn-failed',
        message: `Executable "${rawCommand}" is not a supported direct binary or pure Node.js package shim.`,
      };
    }
    const realPath = canonicalNativeRealpath(spec.realPath);
    if (isUncPath(realPath) || !existsSync(realPath)) {
      return { ok: false, code: 'not-found', message: `Executable not found: ${rawCommand}` };
    }
    return { ok: true, spawnSpec: { ...spec, realPath }, realPath, usesElectronNode, runtimeSource };
  }

  private getOrCreateFingerprintKey(): { mode: 'keyed' | 'ephemeral'; key: Buffer; bootId?: string } {
    if (this.cachedFingerprintKey) {
      return { mode: 'keyed', key: this.cachedFingerprintKey };
    }
    if (this.state.encFingerprintKey && this.isEncryptionAvailable()) {
      try {
        const plain = this.crypto.decryptString(Buffer.from(this.state.encFingerprintKey, 'base64'));
        const decoded = Buffer.from(plain, 'base64');
        if (decoded.length === 32) {
          this.cachedFingerprintKey = decoded;
          return { mode: 'keyed', key: decoded };
        }
      } catch {
        // 无法解密旧密钥时回退 ephemeral（fail-closed，跨重启指纹不匹配即不盲目 resume）
      }
    }
    if (!this.state.encFingerprintKey && this.isEncryptionAvailable() && !this.storeCorrupt) {
      try {
        const key = randomBytes(32);
        this.state.encFingerprintKey = this.crypto.encryptString(key.toString('base64')).toString('base64');
        this.cachedFingerprintKey = key;
        // 异步落盘密钥；若事务候选已提交，必须把本次生成的密文合并回最终 state，防重启后原生 resume 失配。
        const encrypted = this.state.encFingerprintKey;
        void this.withMutex(async () => {
          this.state.encFingerprintKey ??= encrypted;
          await this.persistLocked();
        }).catch(() => undefined);
        return { mode: 'keyed', key };
      } catch {
        // 回退 ephemeral
      }
    }
    return { mode: 'ephemeral', key: this.ephemeralKey, bootId: this.bootId };
  }

  private computeConfigFingerprint(
    profile: PersistedCustomAcpProfile,
    realPath: string,
    spawnKind: string,
    runtimePath: string | undefined,
    decryptedEnv: Record<string, string>,
  ): CustomAcpConfigFingerprint {
    let statToken = 'stat-unknown';
    try {
      const st = statSync(realPath, { bigint: true });
      statToken = `${st.dev.toString()}:${st.ino.toString()}:${st.size.toString()}:${st.mtimeNs.toString()}`;
    } catch {
      /* 容忍极端文件系统 */
    }
    const envDigest = Object.keys(decryptedEnv)
      .sort()
      .map((k) => `${k}=${createHash('sha256').update(decryptedEnv[k]!).digest('hex')}`);
    const payload = JSON.stringify({
      v: 1,
      id: profile.id,
      realPath: pathKeyOf(realPath),
      stat: statToken,
      spawnKind,
      ...(runtimePath ? { runtimePath: pathKeyOf(runtimePath) } : {}),
      args: profile.args,
      systemPromptHash: profile.systemPrompt
        ? createHash('sha256').update(profile.systemPrompt).digest('hex')
        : '',
      env: envDigest,
    });
    const fpKey = this.getOrCreateFingerprintKey();
    const hash = createHmac('sha256', fpKey.key).update(payload).digest('hex');
    return {
      version: 1,
      mode: fpKey.mode,
      ...(fpKey.bootId ? { bootId: fpKey.bootId } : {}),
      hash,
    };
  }

  /** 启动/探测前解析：检查状态 + 安全路径解包 + 惰性解密 env（fail-closed） + 计算配置指纹。 */
  resolveForSpawn(profileId: string, opts?: { allowDisabled?: boolean }): ResolveCustomAcpSpawnResult {
    this.ensureLoaded();
    const profile = this.state.profiles.find((p) => p.id === profileId);
    if (!profile) {
      return { ok: false, code: 'deleted', message: `Custom ACP profile "${profileId}" does not exist.` };
    }
    if (!profile.enabled && !opts?.allowDisabled) {
      return { ok: false, code: 'disabled', message: `Custom ACP profile "${profile.label}" is disabled.` };
    }
    if (profile.needsRebind) {
      return {
        ok: false,
        code: 'needs-rebind',
        message: `Custom ACP profile "${profile.label}" requires re-confirming its executable path after data directory migration.`,
      };
    }

    const trimmedCmd = stripSurroundingQuotes(profile.command);
    if (!trimmedCmd || isUncPath(trimmedCmd)) {
      return { ok: false, code: 'spawn-failed', message: 'Executable path is invalid or uses a forbidden UNC path.' };
    }
    const resolved = this.resolveExecutablePathOnly(profile.command, profile.args, profile.nodeRuntime);
    if (!resolved.ok) {
      return resolved;
    }

    const decryptedEnv: Record<string, string> = {};
    const encEntries = Object.entries(profile.encEnv ?? {});
    if (encEntries.length > 0) {
      if (!this.isEncryptionAvailable()) {
        return {
          ok: false,
          code: 'spawn-failed',
          message: 'OS secure storage (safeStorage) is unavailable; cannot decrypt profile environment variables.',
        };
      }
      for (const [k, b64] of encEntries) {
        if (isForbiddenCustomAcpEnvKey(k)) continue;
        try {
          decryptedEnv[k] = this.crypto.decryptString(Buffer.from(b64, 'base64'));
        } catch {
          return {
            ok: false,
            code: 'spawn-failed',
            message: `Failed to decrypt environment variable "${k}". Re-enter it in Settings → Custom ACP.`,
          };
        }
      }
    }

    const spawnKind = resolved.usesElectronNode
      ? 'electron-node'
      : resolved.runtimeSource !== 'direct'
        ? `node-${resolved.runtimeSource}`
        : resolved.spawnSpec.unwrapped
          ? 'unwrapped'
          : 'direct';
    const runtimePath = resolved.runtimeSource !== 'direct' ? resolved.spawnSpec.command : undefined;
    const configFingerprint = this.computeConfigFingerprint(
      profile,
      resolved.realPath,
      spawnKind,
      runtimePath,
      decryptedEnv,
    );
    return {
      ok: true,
      profile: this.toAdminProfile(profile),
      spawnSpec: resolved.spawnSpec,
      realPath: resolved.realPath,
      decryptedEnv,
      ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
      configFingerprint,
      usesElectronNode: resolved.usesElectronNode,
      runtimeSource: resolved.runtimeSource,
    };
  }

  private matchesTrustGrant(
    g: PersistedTrustGrant,
    profileId: string,
    realKey: string,
    cwdKey: string,
  ): boolean {
    return (
      g.profileId === profileId &&
      normalizePersistedTrustRealKey(g.realPath, this.platform) === realKey &&
      normalizePersistedTrustCwdKey(g.cwdKey, this.platform) === cwdKey
    );
  }

  /** 异步校验 `(profileId, realPath, cwdKey)` 精确信任：先异步归一传入 cwd，再同步核验最新 profile 与冻结持久化记录（防 await 期间态变竞态，零同步 cwd I/O）。 */
  async isTrustedGrantAsync(profileId: string, cwd: string): Promise<boolean> {
    this.ensureLoaded();
    const initial = this.state.profiles.find((p) => p.id === profileId);
    if (!initial || !initial.enabled || initial.needsRebind) return false;
    const cwdKey = await normalizeIncomingTrustCwdKeyAsync(cwd, this.platform);
    const profile = this.state.profiles.find((p) => p.id === profileId);
    if (!profile || !profile.enabled || profile.needsRebind) return false;
    const resolved = this.resolveExecutablePathOnly(profile.command, profile.args, profile.nodeRuntime);
    if (!resolved.ok) return false;
    const realKey = normalizePersistedTrustRealKey(resolved.realPath, this.platform);
    return this.state.trustedGrants.some((g) => this.matchesTrustGrant(g, profileId, realKey, cwdKey));
  }

  async addTrustedGrant(profileId: string, cwd: string): Promise<void> {
    this.ensureLoaded();
    await this.withStateTransaction(async () => {
      if (this.storeCorrupt) {
        throw new Error('Custom ACP store is read-only; cannot persist trust grant.');
      }
      const profile = this.state.profiles.find((p) => p.id === profileId);
      if (!profile) {
        throw new Error(`Custom ACP profile "${profileId}" does not exist.`);
      }
      const resolved = this.resolveExecutablePathOnly(profile.command, profile.args, profile.nodeRuntime);
      if (!resolved.ok) {
        throw new Error(`Custom ACP executable cannot be resolved for trust grant: ${resolved.message}`);
      }
      const cwdKey = await normalizeIncomingTrustCwdKeyAsync(cwd, this.platform);
      const realKey = normalizePersistedTrustRealKey(resolved.realPath, this.platform);
      const exists = this.state.trustedGrants.some((g) => this.matchesTrustGrant(g, profileId, realKey, cwdKey));
      if (exists) return;
      this.state.trustedGrants.push({
        profileId,
        realPath: resolved.realPath,
        cwdKey,
        grantedAt: Date.now(),
      });
      await this.persistLocked();
    });
  }

  /** 精确撤销 `(profileId, realPath, cwdKey)` 的全部等价授权记录（供新建/派生回滚补偿 fail-closed 使用）。 */
  async removeTrustedGrant(profileId: string, cwd: string): Promise<void> {
    this.ensureLoaded();
    await this.withStateTransaction(async () => {
      if (this.storeCorrupt) return;
      const profile = this.state.profiles.find((p) => p.id === profileId);
      if (!profile) return;
      const resolved = this.resolveExecutablePathOnly(profile.command, profile.args, profile.nodeRuntime);
      if (!resolved.ok) return;
      const cwdKey = await normalizeIncomingTrustCwdKeyAsync(cwd, this.platform);
      const realKey = normalizePersistedTrustRealKey(resolved.realPath, this.platform);
      const before = this.state.trustedGrants.length;
      this.state.trustedGrants = this.state.trustedGrants.filter(
        (g) => !this.matchesTrustGrant(g, profileId, realKey, cwdKey),
      );
      if (this.state.trustedGrants.length !== before) {
        await this.persistLocked();
      }
    });
  }

  /** 为桌面 TrustDialog 构造脱敏后的命令与目录披露摘要（不含 env 明文）。 */
  getTrustSummary(profileId: string, cwd: string): CustomAcpTrustSummary | null {
    this.ensureLoaded();
    const profile = this.state.profiles.find((p) => p.id === profileId);
    if (!profile) return null;
    const resolved = this.resolveExecutablePathOnly(profile.command, profile.args, profile.nodeRuntime);
    const cmdPath = resolved.ok ? resolved.realPath : profile.command;
    const argsDisplay = profile.args.map((a) => scrubDisplayText(a)).join(' ');
    const baseDisplay = argsDisplay ? `${cmdPath} ${argsDisplay}` : cmdPath;
    const commandDisplay =
      resolved.ok && (resolved.runtimeSource === 'explicit' || resolved.runtimeSource === 'bundled')
        ? `${resolved.spawnSpec.command} ${baseDisplay}`
        : baseDisplay;
    const isChatOnly = !cwd.trim() || cwd.trim() === CUSTOM_ACP_CHAT_ONLY_CWD;
    return {
      profileId: profile.id,
      label: profile.label,
      commandDisplay,
      cwdDisplay: isChatOnly ? CUSTOM_ACP_CHAT_ONLY_CWD : cwd,
      isChatOnly,
      inWorkspace: !isChatOnly,
    };
  }
}

/**
 * 数据目录迁移期间调用：扫描迁移后的 `custom-acp-profiles.json`，
 * 将曾指向旧 `userData` 内部的 profile 标记为 `needsRebind: true` 并撤销其旧路径信任，
 * 避免迁移后静默执行非预期路径或失联二进制。
 */
export function rebaseCustomAcpProfilesFile(
  targetDir: string,
  oldRoot: string,
  opts?: { caseInsensitive?: boolean; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): boolean {
  const file = join(targetDir, CUSTOM_ACP_STORE_FILENAME);
  let kind: 'missing' | 'regular';
  try {
    kind = assertRegularFileOrMissing(file);
  } catch {
    return false;
  }
  if (kind === 'missing') return false;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedCustomAcpStoreFile>;
    if (parsed.version !== STORE_VERSION || !Array.isArray(parsed.profiles)) return false;
    let changed = false;
    const reboundIds = new Set<string>();
    const platform = opts?.platform ?? process.platform;
    const env = opts?.env ?? process.env;
    const usePhysical = opts?.caseInsensitive !== undefined || platform === 'darwin';
    const physOpts = {
      platform,
      ...(opts?.caseInsensitive !== undefined ? { caseInsensitive: opts.caseInsensitive } : {}),
    };
    const expandedOldRoot = expandPosixTilde(oldRoot, platform, env);
    let canonicalOldRoot: string | undefined;
    const isInsideOldRoot = (candidate: string): boolean => {
      const expanded = expandPosixTilde(candidate, platform, env);
      if (pathOps(expanded) !== pathOps(expandedOldRoot)) return false;
      if (usePhysical) {
        return isPathWithinPhysical(expanded, expandedOldRoot, physOpts);
      }
      // 非 darwin：解符号链接/junction 做物理包含判定，但不做 NFC 折叠，保留跨平台 flavor 守卫。
      if (isPathWithin(expanded, expandedOldRoot)) return true;
      canonicalOldRoot ??= canonicalPathOrAncestorOf(expandedOldRoot);
      return isPathWithin(canonicalPathOrAncestorOf(expanded), canonicalOldRoot);
    };
    for (const profile of parsed.profiles) {
      if (!profile || typeof profile.command !== 'string') continue;
      const cmd = stripSurroundingQuotes(profile.command);
      const runtime = typeof profile.nodeRuntime === 'string' ? stripSurroundingQuotes(profile.nodeRuntime) : '';
      if ((cmd && isInsideOldRoot(cmd)) || (runtime && isInsideOldRoot(runtime))) {
        profile.needsRebind = true;
        delete profile.lastProbe;
        reboundIds.add(profile.id);
        changed = true;
      }
    }
    if (changed && Array.isArray(parsed.trustedGrants)) {
      parsed.trustedGrants = parsed.trustedGrants.filter((g) => !reboundIds.has(g.profileId));
    }
    if (changed) {
      writeJsonAtomicSync(file, parsed, { mode: 0o600 });
    }
    return changed;
  } catch (err) {
    log.warn('custom-acp', 'rebase custom-acp-profiles.json skipped', { file }, err instanceof Error ? err : undefined);
    return false;
  }
}

export const customAcpProfileStore = new CustomAcpProfileStore();
