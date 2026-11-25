/**
 * engineConfigs — read-only view of the user's own CLI configs
 * (~/.kimi-code/config.toml, ~/.codex/config.toml)。本程序永不写这两个
 * 文件，只读快照供设置页展示与模型候选解析。
 */

import { parse as tomlParse } from 'smol-toml';
import { spawnSync } from 'node:child_process';

import { spawnProbe } from '../engine/spawnProbe';
import { binaryStatFingerprint, parseCliSemverToken } from '../engine/cliVersionProbe';
import { kimiEffortDomain } from '@shared/kimiEfforts';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type {
  CodexCatalogModel,
  CodexConfigProvider,
  CodexConfigSnapshot,
  EngineConfigsSnapshot,
  EngineId,
  KimiConfigModel,
  KimiConfigProvider,
  KimiConfigSnapshot,
} from '@shared/types';
import { clearObservedEngineVersion, recordObservedEngineVersion } from '../engine/cliUpdateState';
import { normalizeCodexMultiAgentVersion } from '@shared/codexMultiAgent';
import { readOpencodeSnapshotAsync } from '../engine/opencode/resolveOpencode';
import { L } from '../i18n';
import { log } from '../log/logger';
import { readOmpSnapshotAsync } from '../engine/ompShared/resolveOmp';
import { readClaudeSnapshotAsync } from '../engine/claude/resolveClaude';
import { readDshSnapshotAsync } from '../engine/dsh/resolveDsh';
import { readPiSnapshotAsync } from '../engine/pi/resolvePi';
import { readAntigravityCliSnapshotAsync } from '../engine/antigravity/resolveAntigravity';
import { detectKap } from '../engine/kimi/KapServerHost';
import { codexHomeDir } from '../engine/codex/codexHome';
import { codexSpawnEnv, resolveCodexCli } from '../engine/codex/resolveCodex';
import { kimiSpawnEnv, resolveKimiCli } from '../engine/kimi/resolveKimi';
import { newestNpmPackage } from '../engine/npmGlobal';

type Json = Record<string, unknown>;

// ------------------------------------------------------- version probes
// kimi/codex 快照历来只读配置文件（不 spawn CLI）故无版本号；这里补上：
// 快路径读 npm 全局包 package.json（零 spawn、瞬时），兜底 `--version`
// 探测（PATH 安装等场景）。缓存策略同 resolveClaude：成功进程级缓存，
// 失败短 TTL（应用先启动、CLI 后安装无需重启即可检出）。

const versionCache = new Map<string, { value?: string; failedAt?: number; fingerprint?: string }>();
const versionProbes = new Map<string, Promise<string | undefined>>();
const VERSION_FAIL_TTL = 300_000;
/** 作废代数：作废前发出的在途探测不得再把结果写回（替换窗口的失败读数）。 */
let versionGeneration = 0;

/** 作废 codex/kimi 的版本缓存 —— **引擎 CLI 升级成功后必须调用**。
 *  本模块的 `versionCache` 与 `cliVersionProbe` 一样在二进制/包指纹不变时缓存，
 *  升级后双保险作废。两条探测路径（npm 快路径 / `--version` 兜底）共用本缓存。 */
export function invalidateEngineConfigVersionCache(): void {
  versionGeneration++;
  versionCache.clear();
  versionProbes.clear();
}

function npmPkgHit(...segments: string[]) {
  return newestNpmPackage(segments.join('/'));
}

function cliVersionFingerprint(key: 'codex' | 'kimi'): { pkgVersion?: string; fingerprint: string } {
  const pkg = key === 'codex' ? npmPkgHit('@openai', 'codex') : npmPkgHit('@moonshot-ai', 'kimi-code');
  if (pkg) return { pkgVersion: pkg.version, fingerprint: `npm:${pkg.packageRoot}:${pkg.version}` };
  try {
    const spec = key === 'codex' ? resolveCodexCli(['--version']) : resolveKimiCli(['--version']);
    const env = key === 'codex' ? codexSpawnEnv((spec as { managedRoot?: string }).managedRoot) : kimiSpawnEnv(undefined, spec.command);
    return { fingerprint: `bin:${binaryStatFingerprint(spec.command, env, spec.args)}` };
  } catch {
    return { fingerprint: `err:${key}` };
  }
}

/** 从 `--version` 输出提取完整语义化版本串（保留尾巴与第四段，强制边界以防 `2.5.2.1` 误命中 `2.5.2`）。 */
export function parseCliSemver(stdout: string): string | undefined {
  return parseCliSemverToken(stdout);
}

function probeCliVersion(key: 'codex' | 'kimi'): string | undefined {
  const ctx = cliVersionFingerprint(key);
  const cached = versionCache.get(key);
  if (cached && cached.fingerprint === ctx.fingerprint) {
    if (cached.value) return cached.value;
    if (cached.failedAt && Date.now() - cached.failedAt < VERSION_FAIL_TTL) return undefined;
  } else if (cached) {
    versionCache.delete(key);
  }
  const gen = versionGeneration;
  if (ctx.pkgVersion) {
    if (gen === versionGeneration) versionCache.set(key, { value: ctx.pkgVersion, fingerprint: ctx.fingerprint });
    return ctx.pkgVersion;
  }
  try {
    const spec = key === 'codex' ? resolveCodexCli(['--version']) : resolveKimiCli(['--version']);
    const env = key === 'codex' ? codexSpawnEnv((spec as { managedRoot?: string }).managedRoot) : kimiSpawnEnv(undefined, spec.command);
    const res = spawnSync(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10_000,
      env,
    });
    // 输出形如 `codex-cli 0.48.0` / `kimi-code 0.30.1-rc.1` — 抠第一个完整 semver。
    const ver = parseCliSemver(res.stdout ?? '');
    if (ver) {
      if (gen === versionGeneration) versionCache.set(key, { value: ver, fingerprint: ctx.fingerprint });
      return ver;
    }
  } catch {
    /* 探测失败 — 落失败缓存 */
  }
  if (gen === versionGeneration) versionCache.set(key, { failedAt: Date.now(), fingerprint: ctx.fingerprint });
  return undefined;
}

/** UI 快照版版本探测：走异步 spawn，不阻塞 Electron 主进程。 */
function probeCliVersionAsync(key: 'codex' | 'kimi'): Promise<string | undefined> {
  const ctx = cliVersionFingerprint(key);
  const cached = versionCache.get(key);
  if (cached && cached.fingerprint === ctx.fingerprint) {
    if (cached.value) return Promise.resolve(cached.value);
    if (cached.failedAt && Date.now() - cached.failedAt < VERSION_FAIL_TTL) return Promise.resolve(undefined);
  } else if (cached) {
    versionCache.delete(key);
  }
  const inflight = versionProbes.get(key);
  if (inflight) return inflight;
  const gen = versionGeneration;
  const probe = (async () => {
    if (ctx.pkgVersion) {
      if (gen === versionGeneration) versionCache.set(key, { value: ctx.pkgVersion, fingerprint: ctx.fingerprint });
      return ctx.pkgVersion;
    }
    try {
      const spec = key === 'codex' ? resolveCodexCli(['--version']) : resolveKimiCli(['--version']);
      const env = key === 'codex' ? codexSpawnEnv((spec as { managedRoot?: string }).managedRoot) : kimiSpawnEnv(undefined, spec.command);
      const res = await spawnProbe({ command: spec.command, args: spec.args, shell: spec.shell, env }, 10_000);
      // 输出形如 `codex-cli 0.48.0` / `kimi-code 0.30.1-rc.1` — 抠第一个完整 semver。
      const ver = parseCliSemver(res.stdout ?? '');
      if (ver) {
        if (gen === versionGeneration) versionCache.set(key, { value: ver, fingerprint: ctx.fingerprint });
        return ver;
      }
    } catch {
      /* 探测失败 — 落失败缓存 */
    }
    if (gen === versionGeneration) versionCache.set(key, { failedAt: Date.now(), fingerprint: ctx.fingerprint });
    return undefined;
  })().finally(() => {
    if (versionProbes.get(key) === probe) versionProbes.delete(key);
  });
  versionProbes.set(key, probe);
  return probe;
}

/** 读 TOML 并容忍 UTF-8 BOM（Windows 编辑器常见）。 */
function parseTomlFile(path: string): Json {
  return tomlParse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
}

export function kimiHomeDir(): string {
  return process.env.KIMI_CODE_HOME ?? join(homedir(), '.kimi-code');
}

/** codex 的 home 目录：**单一实现**已下沉到 `engine/codex/codexHome`（零依赖，
 *  codec 层也要用；此处转出以保持既有导入面不变）。 */
export { codexHomeDir };

// ------------------------------------------------------------- snapshots

function readKimiConfigCore(version: string | undefined): KimiConfigSnapshot {
  const home = kimiHomeDir();
  const configPath = join(home, 'config.toml');
  const snap: KimiConfigSnapshot = { home, configPath, exists: existsSync(configPath), providers: [] };
  snap.version = version;
  // KAP 通道静态探测（同步、不 spawn）— 设置页/启动日志展示用。
  snap.kap = detectKap(home);
  if (!snap.exists) return snap;
  try {
    const doc = parseTomlFile(configPath);
    snap.defaultModel = str(doc.default_model);
    const providers = (doc.providers ?? {}) as Record<string, Json>;
    const models = (doc.models ?? {}) as Record<string, Json>;
    for (const [id, p] of Object.entries(providers)) {
      const entry: KimiConfigProvider = {
        id,
        type: str(p.type) ?? 'kimi',
        baseUrl: str(p.base_url) ?? '',
        hasKey: !!str(p.api_key),
        models: [],
      };
      for (const [alias, m] of Object.entries(models)) {
        if (str(m.provider) === id) {
          entry.models.push({
            alias,
            model: str(m.model) ?? alias,
            maxContextSize: num(m.max_context_size),
            ...kimiModelEfforts(m),
          });
        }
      }
      snap.providers.push(entry);
    }
  } catch (err) {
    log.warn('settings', 'engine config parse failed', { configPath: snap.configPath }, err);
    snap.error = L('配置解析失败', 'Config parse failed') + `: ${err instanceof Error ? err.message : String(err)}`;
  }
  return snap;
}

export function readKimiConfig(): KimiConfigSnapshot {
  return readKimiConfigCore(probeCliVersion('kimi'));
}

/** UI 快照版：版本探测走异步 spawn，不阻塞 Electron 主进程。 */
export function readKimiConfigAsync(): Promise<KimiConfigSnapshot> {
  return probeCliVersionAsync('kimi').then(readKimiConfigCore);
}

/** 合成 kimi 模型的思考档位面板值域 —— 规则与 KAP 目录侧共用
 *  `@shared/kimiEfforts`（单一真源），此处只负责 config.toml 的取值口径：
 *  `overrides` 子块优先（托管刷新仅保留 overrides，本体值会被服务端重写）。 */
function kimiModelEfforts(m: Json): Pick<KimiConfigModel, 'efforts' | 'defaultEffort'> {
  const o = (m.overrides ?? {}) as Json;
  const domain = kimiEffortDomain({
    capabilities: (Array.isArray(m.capabilities) ? m.capabilities : []).map((c) => String(c)),
    supportEfforts: (Array.isArray(o.support_efforts) ? o.support_efforts : Array.isArray(m.support_efforts) ? m.support_efforts : []).map(
      (e) => String(e),
    ),
    defaultEffort: str(o.default_effort) ?? str(m.default_effort),
  });
  return domain ?? {};
}

function readCodexConfigCore(version: string | undefined): CodexConfigSnapshot {
  const home = codexHomeDir();
  const configPath = join(home, 'config.toml');
  const snap: CodexConfigSnapshot = {
    home,
    configPath,
    exists: existsSync(configPath),
    authMode: 'none',
    providers: [],
  };
  snap.version = version;
  // auth.json（ChatGPT 登录 / API key）与 config.toml 相互独立。
  try {
    const authPath = join(home, 'auth.json');
    if (existsSync(authPath)) {
      const auth = JSON.parse(readFileSync(authPath, 'utf8')) as Json;
      const declared = str(auth.auth_mode);
      if (declared === 'chatgpt') snap.authMode = 'chatgpt';
      else if (declared === 'apikey') snap.authMode = 'apikey';
      else if (auth.tokens || auth.token) snap.authMode = 'chatgpt';
      else if (auth.OPENAI_API_KEY) snap.authMode = 'apikey';
    }
  } catch {
    /* auth.json unreadable — leave 'none' */
  }
  if (!snap.exists) return snap;
  try {
    const doc = parseTomlFile(configPath);
    snap.model = str(doc.model);
    snap.reasoningEffort = str(doc.model_reasoning_effort);
    snap.activeProvider = str(doc.model_provider);
    snap.multiAgentV2 = featureFlag(doc, 'multi_agent_v2') ?? false;
    snap.multiAgent = featureFlag(doc, 'multi_agent') ?? true;
    snap.agentsEnabled = agentsFlag(doc) ?? true;
    const catalogRef = str(doc.model_catalog_json);
    if (catalogRef) {
      snap.catalogRef = catalogRef;
      snap.catalogModels = readCodexCatalog(home, catalogRef);
    }
    const providers = (doc.model_providers ?? {}) as Record<string, Json>;
    for (const [id, p] of Object.entries(providers)) {
      const envKey = str(p.env_key);
      const entry: CodexConfigProvider = {
        id,
        name: str(p.name),
        baseUrl: str(p.base_url) ?? '',
        wireApi: str(p.wire_api) ?? 'responses',
        envKey,
        hasKey: envKey ? !!process.env[envKey] : true, // 无 env_key = 端点不要求 key
      };
      snap.providers.push(entry);
    }
  } catch (err) {
    log.warn('settings', 'engine config parse failed', { configPath: snap.configPath }, err);
    snap.error = L('配置解析失败', 'Config parse failed') + `: ${err instanceof Error ? err.message : String(err)}`;
  }
  return snap;
}

export function readCodexConfig(): CodexConfigSnapshot {
  return readCodexConfigCore(probeCliVersion('codex'));
}

/** UI 快照版：版本探测走异步 spawn，不阻塞 Electron 主进程。 */
export function readCodexConfigAsync(): Promise<CodexConfigSnapshot> {
  return probeCliVersionAsync('codex').then(readCodexConfigCore);
}

/** 读取 [features].<key>：兼容布尔（features.key=true）与表形态
 *  （[features.key] enabled=true）两种 codex TOML 写法。 */
function featureFlag(doc: Json, key: string): boolean | undefined {
  const features = doc.features;
  if (!features || typeof features !== 'object') return undefined;
  const v = (features as Json)[key];
  if (typeof v === 'boolean') return v;
  if (v && typeof v === 'object' && typeof (v as Json).enabled === 'boolean') {
    return (v as Json).enabled as boolean;
  }
  return undefined;
}

/** 读取 [agents].enabled（兼容 agents = false / [agents] enabled=false）。 */
function agentsFlag(doc: Json): boolean | undefined {
  const agents = doc.agents;
  if (typeof agents === 'boolean') return agents;
  if (agents && typeof agents === 'object' && typeof (agents as Json).enabled === 'boolean') {
    return (agents as Json).enabled as boolean;
  }
  return undefined;
}

/** 解析 codex model_catalog_json（cc-switch 等工具生成）：目录里的 slug
 *  就是 codex `model` 参数值，附带上下文窗口/输入模态/思考深度档位。
 *  相对路径相对 CODEX_HOME 解析；解析失败返回 undefined（不阻断快照）。 */
function readCodexCatalog(home: string, ref: string): CodexCatalogModel[] | undefined {
  try {
    const path = isAbsolute(ref) ? ref : join(home, ref);
    if (!existsSync(path)) return undefined;
    const doc = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
    const models = Array.isArray(doc.models) ? (doc.models as Json[]) : [];
    const out: CodexCatalogModel[] = [];
    for (const m of models) {
      const slug = str(m.slug);
      if (!slug || str(m.visibility) === 'hidden') continue;
      const levels = Array.isArray(m.supported_reasoning_levels)
        ? (m.supported_reasoning_levels as Json[]).map((l) => str(l.effort)).filter((e): e is string => !!e)
        : [];
      const multiAgentVersion = normalizeCodexMultiAgentVersion(m.multi_agent_version);
      out.push({
        slug,
        displayName: str(m.display_name),
        contextWindow: num(m.context_window),
        inputModalities: Array.isArray(m.input_modalities)
          ? (m.input_modalities as unknown[]).map(String)
          : undefined,
        efforts: levels.length ? levels : undefined,
        defaultEffort: str(m.default_reasoning_level),
        multiAgentVersion,
      });
    }
    return out.length ? out : undefined;
  } catch {
    return undefined;
  }
}

function observeEngineSnapshot<T extends object>(engine: EngineId, promise: Promise<T>): Promise<T> {
  return promise.then((snap) => {
    const rec = snap as { cliVersion?: unknown; version?: unknown };
    const ver =
      typeof rec.cliVersion === 'string' && rec.cliVersion.trim()
        ? rec.cliVersion
        : typeof rec.version === 'string' && rec.version.trim()
          ? rec.version
          : undefined;
    if (ver) recordObservedEngineVersion(engine, ver);
    else clearObservedEngineVersion(engine);
    return snap;
  });
}

/** 读全部引擎的只读快照。所有 CLI 版本/auth 探测均走异步 spawn，绝不
 *  在 Electron 主进程事件循环里 spawnSync；设置页打开/选择器展开走此路径。 */
export async function readEngineConfigs(opts?: { claudeCliPath?: string; dshCliPath?: string; dshSourceDir?: string; piCliPath?: string; antigravityCliPath?: string }): Promise<EngineConfigsSnapshot> {
  const [kimi, codex, opencode, omp, antigravity, claude, dsh, pi] = await Promise.all([
    observeEngineSnapshot('kimi', readKimiConfigAsync()),
    observeEngineSnapshot('codex', readCodexConfigAsync()),
    observeEngineSnapshot('opencode', readOpencodeSnapshotAsync()),
    observeEngineSnapshot('omp', readOmpSnapshotAsync()),
    observeEngineSnapshot('antigravity', readAntigravityCliSnapshotAsync(opts?.antigravityCliPath)),
    observeEngineSnapshot('claude', readClaudeSnapshotAsync(opts?.claudeCliPath)),
    observeEngineSnapshot('dsh', readDshSnapshotAsync({ cliPath: opts?.dshCliPath, sourceDir: opts?.dshSourceDir })),
    // Pi：只读版本/可执行路径（模型目录与凭据由 Pi 自身管理，本程序不读 `~/.pi`）。
    observeEngineSnapshot('pi', readPiSnapshotAsync(opts?.piCliPath)),
  ]);
  return {
    kimi,
    codex,
    opencode,
    // oh-my-pi 的唯一接入形态（omp）：版本/登录/模型目录读数均来自同一份
    // `~/.omp` 快照。
    omp,
    antigravity,
    claude,
    dsh,
    pi,
  };
}

// ---------------------------------------------------------------- utils

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined;
}
