/**
 * cliUpdateDiscovery —— CLI 升级的位置锚定（npm 全局根 / shim 反查）与版本探测缓存（registry / self check）。
 * 从 engineCliUpdate.ts 抽出。
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import type { EngineId } from '@shared/types';
import { sanitizeEngineUpdateRegistry } from '@shared/engineDefaults';
import { log } from '../log/logger';
import { npmShimSuffixes, resolveNpmCliJs, resolveNpmCommand } from '../platform/npmExecutable';
import { isAbsolutePath, isPathWithin, relativePath } from '../util/pathFlavor';
import type { SelfCheckResult } from './engineCliUpdateParsers';
import { npmNodeModulesRoots } from './npmGlobal';
import type { EngineCliSpec, ResolvedCliSpec as ResolvedSpec } from './plugins';
import { spawnProbe } from './spawnProbe';
import { resolveSystemNode, resolveSystemNodeAsync } from './systemNode';

export interface NpmAnchor {
  prefix: string;
  packageName: string;
  packageRoot: string;
  entry: string;
}

export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** node_modules 根 → npm prefix（POSIX `<prefix>/lib/node_modules`，Windows `<prefix>/node_modules`）。 */
export function nodeModulesPrefix(nodeModules: string): string {
  const n = normalizePath(nodeModules);
  if (n.endsWith('/lib/node_modules')) return n.slice(0, -'/lib/node_modules'.length);
  return n.slice(0, -'/node_modules'.length);
}

/** 把候选绝对路径逐个映射回「哪个 npm 全局根的 node_modules 下的哪个包」（先到优先）。 */
export function locateNpmAnchor(candidates: ReadonlyArray<string | undefined>): NpmAnchor | undefined {
  const roots = npmNodeModulesRoots().map((r) => normalizePath(r));
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = normalizePath(raw);
    for (const nodeModules of roots) {
      if (!isPathWithin(norm, nodeModules)) continue;
      const rel = relativePath(nodeModules, norm);
      if (!rel) continue;
      const rest = rel.split(/[\\/]/);
      if (!rest[0]) continue;
      const packageName = rest[0].startsWith('@') ? `${rest[0]}/${rest[1] ?? ''}` : rest[0];
      if (!packageName || packageName.endsWith('/')) continue;
      return {
        prefix: nodeModulesPrefix(nodeModules),
        packageName,
        packageRoot: `${nodeModules}/${packageName}`,
        entry: norm,
      };
    }
  }
  return undefined;
}

/** 从解析产物里挑出「可锚定的绝对路径」候选（managedRoot 优先，解释器驱动 JS 时脚本入口优先于解释器）。 */
export function anchorCandidates(spec: ResolvedSpec): string[] {
  const out: string[] = [];
  const pushUnique = (value: string | undefined): void => {
    if (!value || !isAbsolutePath(value) || out.includes(value)) return;
    out.push(value);
  };
  pushUnique(spec.managedRoot);
  const absArgs = spec.args.filter((p) => Boolean(p) && isAbsolutePath(p));
  const scriptArgs = absArgs.filter((p) => /\.(?:mjs|cjs|js)$/i.test(p));
  const otherArgs = absArgs.filter((p) => !/\.(?:mjs|cjs|js)$/i.test(p));
  const cmdIsInterpreter =
    isAbsolutePath(spec.command) && /(?:^|[\\/])(?:node|nodejs|bun)(?:\.exe)?$/i.test(spec.command);
  const ordered =
    cmdIsInterpreter && scriptArgs.length > 0
      ? [...scriptArgs, ...otherArgs, spec.command]
      : [spec.command, ...absArgs];
  for (const p of ordered) pushUnique(p);
  return out;
}

function pathShimCandidates(command: string): string[] {
  if (!command) return [];
  if (/[\\/]/.test(command)) return [command];
  const name = command.replace(/\.(cmd|bat|ps1|exe)$/i, '');
  const out: string[] = [];
  for (const nodeModules of npmNodeModulesRoots()) {
    const prefix = nodeModulesPrefix(nodeModules);
    for (const ext of npmShimSuffixes(process.platform)) {
      out.push(`${prefix}/${name}${ext}`);
      out.push(`${prefix}/bin/${name}${ext}`);
    }
  }
  return out;
}

/** 从 npm shim 文本里抠出它真正启动的包路径（`node_modules\<pkg>\...`）。 */
export function packageFromShimText(text: string): string | undefined {
  const m = /node_modules[\\/](@[^\\/\s"']+[\\/][^\\/\s"']+|[^\\/\s"']+)/.exec(text);
  const hit = m?.[1];
  return hit ? hit.replace(/\\/g, '/') : undefined;
}

/** PATH 形态的锚定：读 shim 文本 → 包名 → 在该 prefix 下定位包根。 */
export function locateAnchorViaShim(command: string, declaredPackage?: string): NpmAnchor | undefined {
  for (const shim of pathShimCandidates(command)) {
    let pkg: string | undefined;
    let entry = normalizePath(shim);
    try {
      if (!existsSync(shim)) continue;
      const real = realpathSync(shim);
      if (real !== shim) {
        const fromLink = packageFromShimText(real);
        if (fromLink) {
          pkg = fromLink;
          entry = normalizePath(real);
        }
      }
      if (!pkg) {
        const st = statSync(shim);
        if (!st.isFile() || st.size > 256 * 1024) continue;
        const text = readFileSync(shim, 'utf8');
        pkg = packageFromShimText(text) ?? declaredPackage;
      }
    } catch {
      continue;
    }
    if (!pkg) continue;
    for (const nodeModules of npmNodeModulesRoots().map((r) => normalizePath(r))) {
      const prefix = nodeModulesPrefix(nodeModules);
      if (!isPathWithin(entry, prefix)) continue;
      const packageRoot = `${nodeModules}/${pkg}`;
      if (!existsSync(packageRoot)) continue;
      return { prefix, packageName: pkg, packageRoot, entry };
    }
  }
  return undefined;
}

// ------------------------------------------------------- npm 全局 prefix / cache / registry

const NPM_PREFIX_FAIL_TTL_MS = 10_000;
const NPM_CACHE_FAIL_TTL_MS = 10_000;
const NPM_REGISTRY_FAIL_TTL_MS = 10_000;
let npmGlobalPrefixCache: { value: string } | { failedAt: number } | undefined;
let npmGlobalPrefixInFlight: Promise<string | undefined> | undefined;
let npmGlobalPrefixGeneration = 0;
let npmCacheDirCache: { key: string; value: string } | { key: string; failedAt: number } | undefined;
let npmCacheDirInFlight: { key: string; promise: Promise<string> } | undefined;
let npmCacheDirGeneration = 0;

async function runNpmAsync(args: readonly string[], prefix?: string): Promise<{ status: number | null; stdout: string; timedOut?: boolean } | undefined> {
  try {
    const launch = await npmLaunchAsync(args, prefix);
    const res = await spawnProbe(
      {
        command: launch.command,
        args: launch.args,
        shell: launch.shell,
        env: launch.env,
      },
      15_000,
    );
    return { status: res.status, stdout: res.stdout, timedOut: res.timedOut };
  } catch {
    return undefined;
  }
}

function runNpmSync(args: readonly string[], prefix?: string): SpawnSyncReturns<string> | undefined {
  try {
    const launch = npmLaunch(args, prefix);
    return spawnSync(launch.command, launch.args, {
      ...(launch.shell ? { shell: true } : {}),
      ...(launch.env ? { env: launch.env } : {}),
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
  } catch {
    return undefined;
  }
}

function envNpmCacheDir(): string | undefined {
  const direct = process.env.npm_config_cache?.trim();
  if (direct) return direct;
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'npm_config_cache' && v?.trim()) return v.trim();
  }
  return undefined;
}

function expandLeadingTilde(p: string): string {
  if (p === '~') return homedir();
  if (/^~[\\/]/.test(p)) return join(homedir(), p.slice(2));
  return p;
}

export type NpmDebugLogIssue = 'logs-dir-missing' | 'logs-dir-unreadable' | 'no-debug-log';

export interface NpmDebugLogDiag {
  cacheDir: string;
  logsDir: string;
  issue?: NpmDebugLogIssue;
  errorCode?: string;
}

/** npm 缓存目录（默认 `<home>/.npm`），其 `_logs/*-debug-0.log` 是 npm 侧的活动真源：
 *  非 TTY 安装不打印进度条，但每条网络/解包动作都会追加一行日志。
 *  与 npm 的配置优先级一致：env `npm_config_cache` → `npm config get cache`（缓存并可作废）→ 回退 `~/.npm`。 */
export function npmCacheDir(prefix?: string): string {
  const configured = envNpmCacheDir();
  if (configured) return expandLeadingTilde(configured);

  const key = prefix ?? '';
  if (npmCacheDirCache && npmCacheDirCache.key === key) {
    if ('value' in npmCacheDirCache) return npmCacheDirCache.value;
    if (Date.now() - npmCacheDirCache.failedAt < NPM_CACHE_FAIL_TTL_MS) return join(homedir(), '.npm');
    npmCacheDirCache = undefined;
  }

  const res = runNpmSync(['config', 'get', 'cache'], prefix);
  const line = (res?.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
  const ok =
    Boolean(res) &&
    (res!.status === 0 || res!.status === undefined) &&
    !res!.error &&
    Boolean(line) &&
    line !== 'undefined' &&
    line !== 'null';
  if (ok && line) {
    const resolved = expandLeadingTilde(line);
    npmCacheDirCache = { key, value: resolved };
    return resolved;
  }

  npmCacheDirCache = { key, failedAt: Date.now() };
  log.warn('engine.update', 'npm config get cache unavailable; falling back to default cache dir', {
    status: res?.status,
    error: res?.error?.message,
    output: line,
  });
  return join(homedir(), '.npm');
}

/** 异步版 npmCacheDir（单飞 + 复用缓存 + 10s 失败 TTL），避免安装监控回调里同步执行 npm config get cache。 */
export async function npmCacheDirAsync(prefix?: string): Promise<string> {
  const configured = envNpmCacheDir();
  if (configured) return expandLeadingTilde(configured);

  const key = prefix ?? '';
  if (npmCacheDirCache && npmCacheDirCache.key === key) {
    if ('value' in npmCacheDirCache) return npmCacheDirCache.value;
    if (Date.now() - npmCacheDirCache.failedAt < NPM_CACHE_FAIL_TTL_MS) return join(homedir(), '.npm');
    npmCacheDirCache = undefined;
  }
  if (npmCacheDirInFlight && npmCacheDirInFlight.key === key) return npmCacheDirInFlight.promise;
  const gen = npmCacheDirGeneration;
  const load = (async (): Promise<string> => {
    const res = await runNpmAsync(['config', 'get', 'cache'], prefix);
    const line = (res?.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    const ok =
      Boolean(res) &&
      !res!.timedOut &&
      (res!.status === 0 || res!.status === undefined) &&
      Boolean(line) &&
      line !== 'undefined' &&
      line !== 'null';
    if (ok && line) {
      const resolved = expandLeadingTilde(line);
      if (gen === npmCacheDirGeneration) npmCacheDirCache = { key, value: resolved };
      return resolved;
    }
    if (gen === npmCacheDirGeneration) npmCacheDirCache = { key, failedAt: Date.now() };
    log.warn('engine.update', 'npm config get cache unavailable; falling back to default cache dir', {
      status: res?.status,
      timedOut: res?.timedOut,
      output: line,
    });
    return join(homedir(), '.npm');
  })();
  const entry = { key, promise: load };
  npmCacheDirInFlight = entry;
  return load.finally(() => {
    if (npmCacheDirInFlight === entry) npmCacheDirInFlight = undefined;
  });
}

export function resetNpmCacheDirCache(): void {
  npmCacheDirGeneration += 1;
  npmCacheDirCache = undefined;
  npmCacheDirInFlight = undefined;
}

/** 安装命令写入的 debug 日志文件名（本次运行的最大时间戳）。 */
export function newestNpmDebugLog(
  sinceMs: number,
  cacheDir = npmCacheDir(),
  diagOut?: NpmDebugLogDiag,
): { path: string; size: number } | undefined {
  const dir = join(cacheDir, '_logs');
  if (diagOut) {
    diagOut.cacheDir = cacheDir;
    diagOut.logsDir = dir;
    diagOut.issue = undefined;
    diagOut.errorCode = undefined;
  }
  let best: { path: string; size: number; mtime: number } | undefined;
  try {
    for (const name of readdirSync(dir)) {
      if (!/-debug-\d+\.log$/.test(name)) continue;
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (!st.isFile() || st.mtimeMs < sinceMs - 1_000) continue;
        // npm 日志名以命令开始时刻（UTC ISO）命名：同一秒内可能有 npm view / prefix -g
        // 等伴生命令，取**最近被写过**的那个即安装进程（下载期间日志持续追加）。
        if (!best || st.mtimeMs > best.mtime) best = { path: p, size: st.size, mtime: st.mtimeMs };
      } catch {
        /* 并发删除/写盘中 */
      }
    }
  } catch (err) {
    if (diagOut) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      diagOut.issue = code === 'ENOENT' || code === 'ENOTDIR' ? 'logs-dir-missing' : 'logs-dir-unreadable';
      if (code) diagOut.errorCode = code;
    }
    return undefined;
  }
  if (!best && diagOut) {
    diagOut.issue = 'no-debug-log';
  }
  return best ? { path: best.path, size: best.size } : undefined;
}

export function npmGlobalPrefix(): string | undefined {
  if (npmGlobalPrefixCache) {
    if ('value' in npmGlobalPrefixCache) return npmGlobalPrefixCache.value;
    if (Date.now() - npmGlobalPrefixCache.failedAt < NPM_PREFIX_FAIL_TTL_MS) return undefined;
    npmGlobalPrefixCache = undefined;
  }
  const res = runNpmSync(['prefix', '-g']);
  const line = (res?.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
  const ok = Boolean(res) && (res!.status === 0 || res!.status === undefined) && !res!.error && Boolean(line);
  npmGlobalPrefixCache = ok ? { value: normalizePath(line!) } : { failedAt: Date.now() };
  return npmGlobalPrefixCache && 'value' in npmGlobalPrefixCache ? npmGlobalPrefixCache.value : undefined;
}

/** 异步版 npmGlobalPrefix（单飞 + 复用缓存 + 代数隔离），避免启动期 spawnSync 冻住主进程事件循环。 */
export async function npmGlobalPrefixAsync(): Promise<string | undefined> {
  if (npmGlobalPrefixCache) {
    if ('value' in npmGlobalPrefixCache) return npmGlobalPrefixCache.value;
    if (Date.now() - npmGlobalPrefixCache.failedAt < NPM_PREFIX_FAIL_TTL_MS) return undefined;
    npmGlobalPrefixCache = undefined;
  }
  if (npmGlobalPrefixInFlight) return npmGlobalPrefixInFlight;
  const gen = npmGlobalPrefixGeneration;
  const load = (async (): Promise<string | undefined> => {
    const res = await runNpmAsync(['prefix', '-g']);
    const line = (res?.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    const ok = Boolean(res) && !res!.timedOut && (res!.status === 0 || res!.status === undefined) && Boolean(line);
    if (gen === npmGlobalPrefixGeneration) {
      npmGlobalPrefixCache = ok ? { value: normalizePath(line!) } : { failedAt: Date.now() };
      return 'value' in npmGlobalPrefixCache ? npmGlobalPrefixCache.value : undefined;
    }
    return ok ? normalizePath(line!) : undefined;
  })();
  let tracked!: Promise<string | undefined>;
  tracked = load.finally(() => {
    if (npmGlobalPrefixInFlight === tracked) npmGlobalPrefixInFlight = undefined;
  });
  npmGlobalPrefixInFlight = tracked;
  return tracked;
}

export function resetNpmGlobalPrefixCache(): void {
  npmGlobalPrefixGeneration += 1;
  npmGlobalPrefixCache = undefined;
  npmGlobalPrefixInFlight = undefined;
}

export interface NpmLaunchSpec {
  command: string;
  args: string[];
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
  viaNpmCli: boolean;
}

function npmLaunchWithRuntime(
  args: readonly string[],
  resolution: ReturnType<typeof resolveNpmCliJs>,
  systemNode: string | undefined,
): NpmLaunchSpec {
  if (!resolution) {
    return { ...resolveNpmCommand({ platform: process.platform, args }), viaNpmCli: false };
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (systemNode) delete env.ELECTRON_RUN_AS_NODE;
  else env.ELECTRON_RUN_AS_NODE = '1';
  return {
    ...resolveNpmCommand({
      platform: process.platform,
      args,
      npmCliJs: resolution.npmCliJs,
      nodePath: systemNode ?? process.execPath,
    }),
    env,
    viaNpmCli: true,
  };
}

export function npmLaunch(args: readonly string[], prefix?: string): NpmLaunchSpec {
  const resolution = resolveNpmCliJs({ platform: process.platform, prefix });
  return npmLaunchWithRuntime(args, resolution, resolution ? resolveSystemNode() : undefined);
}

async function npmLaunchAsync(args: readonly string[], prefix?: string): Promise<NpmLaunchSpec> {
  const resolution = resolveNpmCliJs({ platform: process.platform, prefix });
  const systemNode = resolution ? await resolveSystemNodeAsync() : undefined;
  return npmLaunchWithRuntime(args, resolution, systemNode);
}

// --------------------------------------------------------- latest 版本查询

const LATEST_TTL_MS = 10 * 60_000;
const LATEST_TIMEOUT_MS = 12_000;

export interface LatestVersionLookup {
  value?: string;
  error?: string;
}

interface LatestEntry extends LatestVersionLookup {
  failedAt?: number;
}
const latestCache = new Map<string, LatestEntry>();
const latestInFlight = new Map<string, Promise<LatestVersionLookup>>();

let registryCache: { value: string } | { failedAt: number } | undefined;
let registryInFlight: Promise<string> | undefined;
let registryGeneration = 0;
export function npmRegistry(): string {
  if (registryCache) {
    if ('value' in registryCache) return registryCache.value;
    if (Date.now() - registryCache.failedAt < NPM_REGISTRY_FAIL_TTL_MS) return 'https://registry.npmjs.org';
    registryCache = undefined;
  }
  const res = runNpmSync(['config', 'get', 'registry']);
  const line = (res?.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
  const ok = Boolean(res) && !res!.error && (res!.status === 0 || res!.status === undefined) && Boolean(line && /^https?:\/\//.test(line));
  if (ok && line) {
    const value = line.replace(/\/+$/, '');
    registryCache = { value };
    return value;
  }
  registryCache = { failedAt: Date.now() };
  return 'https://registry.npmjs.org';
}

/** 异步版 npmRegistry（单飞 + 失败 TTL + 代数隔离），消除冷启阻塞与失败永久投毒。 */
export async function npmRegistryAsync(): Promise<string> {
  if (registryCache) {
    if ('value' in registryCache) return registryCache.value;
    if (Date.now() - registryCache.failedAt < NPM_REGISTRY_FAIL_TTL_MS) return 'https://registry.npmjs.org';
    registryCache = undefined;
  }
  if (registryInFlight) return registryInFlight;
  const gen = registryGeneration;
  const load = (async (): Promise<string> => {
    const res = await runNpmAsync(['config', 'get', 'registry']);
    const line = (res?.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    const ok = Boolean(res) && !res!.timedOut && (res!.status === 0 || res!.status === undefined) && Boolean(line && /^https?:\/\//.test(line));
    if (ok && line) {
      const value = line.replace(/\/+$/, '');
      if (gen === registryGeneration) registryCache = { value };
      return value;
    }
    if (gen === registryGeneration) registryCache = { failedAt: Date.now() };
    return 'https://registry.npmjs.org';
  })();
  let tracked!: Promise<string>;
  tracked = load.finally(() => {
    if (registryInFlight === tracked) registryInFlight = undefined;
  });
  registryInFlight = tracked;
  return tracked;
}

export function resetNpmRegistryCache(): void {
  registryGeneration += 1;
  registryCache = undefined;
  registryInFlight = undefined;
}

function npmViewFailure(res: { status: number | null; stdout: string; stderr: string; error?: string }): string {
  const output = `${res.stderr}\n${res.stdout}`;
  const http = /\bE(\d{3})\b/.exec(output) ?? /\b([45]\d{2})\s+(?:Unauthorized|Forbidden|Not Found|Payment Required|Too Many Requests)\b/i.exec(output);
  if (http) return `HTTP ${http[1]}`;
  const network = /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN)\b/.exec(output);
  if (network) return network[1]!;
  if (res.error) return res.error;
  return `npm view exited with code ${res.status ?? 'unknown'}`;
}

async function queryLatest(packageName: string, tag: string, registry?: string): Promise<string> {
  const args = ['view', `${packageName}@${tag}`, 'version', '--json'];
  if (registry) args.push(`--registry=${registry}`);
  const launch = await npmLaunchAsync(args);
  const res = await spawnProbe(
    {
      command: launch.command,
      args: launch.args,
      shell: launch.shell,
      env: launch.env,
    },
    LATEST_TIMEOUT_MS,
  );
  if (res.timedOut) throw new Error(`npm view timed out after ${LATEST_TIMEOUT_MS}ms`);
  if (res.status !== 0) throw new Error(npmViewFailure(res));
  let data: unknown;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    throw new Error('npm view returned invalid JSON');
  }
  if (typeof data !== 'string' || !data.trim()) throw new Error('npm view returned no version');
  return data.trim();
}

export function latestFor(
  packageName: string,
  force: boolean,
  tag = 'latest',
  registry?: string,
): Promise<LatestVersionLookup> {
  const cleanRegistry = sanitizeEngineUpdateRegistry(registry);
  const key = `${packageName}@${tag}|${cleanRegistry}`;
  const cached = latestCache.get(key);
  if (!force && cached) {
    if (cached.value) return Promise.resolve({ value: cached.value });
    if (cached.failedAt && Date.now() - cached.failedAt < LATEST_TTL_MS) {
      return Promise.resolve({ error: cached.error ?? 'npm view failed' });
    }
  }
  const running = latestInFlight.get(key);
  if (running) return running;
  const p = queryLatest(packageName, tag, cleanRegistry || undefined)
    .then((value) => {
      latestCache.set(key, { value });
      return { value };
    })
    .catch(async (err) => {
      const error = err instanceof Error && err.message.trim() ? err.message.trim() : String(err);
      latestCache.set(key, { failedAt: Date.now(), error });
      const registry = cleanRegistry || (await npmRegistryAsync());
      log.warn(
        'engine.update',
        'latest version lookup failed',
        { packageName, tag, registry },
        err,
      );
      return { error };
    })
    .finally(() => {
      if (latestInFlight.get(key) === p) latestInFlight.delete(key);
    });
  latestInFlight.set(key, p);
  return p;
}

const selfCheckCache = new Map<string, { value?: SelfCheckResult; at?: number; failedAt?: number }>();
const selfCheckInFlight = new Map<string, Promise<SelfCheckResult | undefined>>();
let selfCheckGeneration = 0;

export function invalidateSelfCheckCache(): void {
  selfCheckGeneration++;
  selfCheckCache.clear();
  selfCheckInFlight.clear();
}

export function resetLatestCache(): void {
  latestCache.clear();
  latestInFlight.clear();
  invalidateSelfCheckCache();
}

// ------------------------------------------------- 自带更新器 check 查询

export function selfSpawnEnv(command: string, prependCommandDir = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  if (prependCommandDir && /[\\/]/.test(command)) {
    const dir = dirname(command);
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    env[key] = env[key] ? `${dir}${delimiter}${env[key]}` : dir;
  }
  return env;
}

function selfCheckKey(engine: EngineId, resolved: ResolvedSpec): string {
  return `${engine}|${resolved.command}|${resolved.args.join('\u0000')}`;
}

export function checkSelfUpdate(
  engine: EngineId,
  spec: EngineCliSpec,
  resolved: ResolvedSpec,
  force: boolean,
): Promise<SelfCheckResult | undefined> {
  const updater = spec.selfUpdater;
  if (!updater?.checkArgs?.length || !updater.parseCheck) return Promise.resolve(undefined);
  const key = selfCheckKey(engine, resolved);
  const cached = selfCheckCache.get(key);
  if (!force && cached) {
    if (cached.value && cached.at && Date.now() - cached.at < LATEST_TTL_MS) return Promise.resolve(cached.value);
    if (cached.failedAt && Date.now() - cached.failedAt < LATEST_TTL_MS) return Promise.resolve(undefined);
  }
  const running = selfCheckInFlight.get(key);
  if (running) return running;

  const generation = selfCheckGeneration;
  const args = [...resolved.args, ...updater.checkArgs];
  const configuredTimeout = updater.checkTimeoutMs ?? 15_000;
  const timeoutMs = force ? configuredTimeout : Math.min(configuredTimeout, 5_000);
  const p = spawnProbe(
    {
      command: resolved.command,
      args,
      shell: resolved.shell,
      env: selfSpawnEnv(resolved.command, updater.prependCommandDir),
    },
    timeoutMs,
  )
    .then((res) => {
      if (generation !== selfCheckGeneration) return undefined;
      if (res.timedOut || res.status !== 0) {
        selfCheckCache.set(key, { failedAt: Date.now() });
        log.warn('engine.update', 'self-updater check failed', {
          engine,
          command: resolved.command,
          status: res.status,
          timedOut: res.timedOut,
          error: res.error,
        });
        return undefined;
      }
      const parsed = updater.parseCheck!(`${res.stdout}\n${res.stderr}`);
      if (!parsed) {
        selfCheckCache.set(key, { failedAt: Date.now() });
        log.warn('engine.update', 'self-updater check output unparsed', { engine, command: resolved.command });
        return undefined;
      }
      selfCheckCache.set(key, { value: parsed, at: Date.now() });
      return parsed;
    })
    .catch((err) => {
      if (generation === selfCheckGeneration) selfCheckCache.set(key, { failedAt: Date.now() });
      log.warn('engine.update', 'self-updater check threw', { engine, command: resolved.command }, err);
      return undefined;
    })
    .finally(() => {
      if (selfCheckInFlight.get(key) === p) selfCheckInFlight.delete(key);
    });
  selfCheckInFlight.set(key, p);
  return p;
}

export function npmRegistryForProbe(): string {
  registryCache = undefined;
  return npmRegistry();
}

export function npmGlobalPrefixForProbe(): string | undefined {
  npmGlobalPrefixCache = undefined;
  return npmGlobalPrefix();
}

export function npmCacheDirForProbe(prefix?: string): string {
  npmCacheDirCache = undefined;
  return npmCacheDir(prefix);
}
