/**
 * Locates the omp (oh-my-pi) CLI and produces a spawn spec.
 *
 * omp on Windows is a native single exe (installer puts it at
 * %LOCALAPPDATA%\omp\omp.exe and adds it to PATH) — no bun/node
 * runtime needed, so unlike kimi we never route through our own
 * Node binary (probe-omp-findings §1).
 *
 * Resolution order: explicit settings path → installer default → PATH.
 */

import { spawn, spawnSync } from 'node:child_process';

import { spawnProbe } from '../spawnProbe';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { OmpCatalog, OmpConfigSnapshot, OmpModelEntry } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { SpawnSpec } from '../kimi/resolveKimi';

export function resolveOmpCli(extraArgs: string[], explicitPath?: string): SpawnSpec {
  const candidates = [
    explicitPath,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'omp', 'omp.exe') : undefined,
    process.env.HOME ? join(process.env.HOME, '.local', 'bin', 'omp') : undefined,
  ].filter((p): p is string => !!p);
  for (const bin of candidates) {
    if (existsSync(bin)) return { command: bin, args: extraArgs, label: bin };
  }
  // npm 安装形态（本机实测）：omp.cmd 依赖 bun.exe，Electron 环境只解析到
  // bun.cmd/bun.ps1；直接用 npm bun.cmd 启动 package 的 cli.js。
  if (process.platform === 'win32' && process.env.APPDATA) {
    const npmDir = join(process.env.APPDATA, 'npm');
    const bunCmd = join(npmDir, 'bun.cmd');
    const cliJs = join(npmDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'dist', 'cli.js');
    if (existsSync(bunCmd) && existsSync(cliJs)) {
      return { command: bunCmd, args: [cliJs, ...extraArgs], label: 'bun pi-coding-agent (npm)', shell: true };
    }
  }
  return { command: 'omp', args: extraArgs, label: 'omp (PATH)', shell: true };
}


/** omp CLI 安装位置探测（设置页快照用；找不到返回 undefined）。 */
export function findOmpBinary(explicitPath?: string): string | undefined {
  const spec = resolveOmpCli([], explicitPath);
  return spec.command === 'omp' && spec.shell ? undefined : spec.command;
}

/**
 * Windows 下读取 User 级环境变量（注册表 HKCU\Environment）。桌面应用
 * （Electron）从 explorer 继承启动快照，登录后写入注册表的变量（如
 * codebuddy 的 CODEBUDDY_AUTH_TOKEN）不会自动进入已运行进程 → spawn 的
 * omp → codebuddy CLI 整条链都拿不到 token，报 "Authentication required"。
 * spawn 前经 PowerShell 补读注册表（reg.exe 直调在部分环境有参数解析兼容
 * 问题，PowerShell 的 GetEnvironmentVariable(name,'User') 语义更稳）。
 */
function readUserEnvironmentVariable(name: string): string | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `[Environment]::GetEnvironmentVariable('${name}','User')`],
      { windowsHide: true, encoding: 'utf8', timeout: 5_000 },
    );
    if (res.status !== 0) return undefined;
    const v = (res.stdout ?? '').trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

/** spawn omp 的 env：透传 process.env，但 codebuddy 登录变量以注册表
 * （用户级环境变量）为最新值 —— 进程继承快照可能早于登录/换号，
 * 注册表里的当前账号才是要用的，避免应用不重启就一直拿旧 token。 */
export function ompSpawnEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const name of ['CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_INTERNET_ENVIRONMENT']) {
		const v = readUserEnvironmentVariable(name);
		if (v) env[name] = v;
	}
	return env;
}

// 版本探测：成功结果进程级缓存一次；失败缓存 5 分钟。同步版保留给会话路径
// 等现有调用，UI 快照走 probeVersionAsync（spawn 不阻塞主进程事件循环）。
let cachedVersion: string | null | undefined; // undefined = 未探测；null = 探测失败
let failedAt = 0; // 失败缓存 5 分钟（应用先启动、CLI 后安装，5 分钟内重新探测）
const PROBE_FAIL_TTL = 300_000;
function probeVersion(explicitPath?: string): string | undefined {
  if (typeof cachedVersion === 'string') return cachedVersion;
  if (cachedVersion === null && Date.now() - failedAt < PROBE_FAIL_TTL) return undefined;
  try {
    const spec = resolveOmpCli(['--version'], explicitPath);
    const res = spawnSync(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8_000,
    });
    // 输出形如 `omp/17.1.8`（probe-omp-findings §1）。
    const m = (res.stdout ?? '').trim().match(/omp\/(\S+)/);
    cachedVersion = m ? m[1] : null;
  } catch {
    cachedVersion = null;
  }
  if (cachedVersion === null) failedAt = Date.now();
  return cachedVersion ?? undefined;
}

let versionProbe: Promise<string | undefined> | undefined;
function probeVersionAsync(explicitPath?: string): Promise<string | undefined> {
  if (typeof cachedVersion === 'string') return Promise.resolve(cachedVersion);
  if (cachedVersion === null && Date.now() - failedAt < PROBE_FAIL_TTL) return Promise.resolve(undefined);
  versionProbe ??= (async () => {
    try {
      const spec = resolveOmpCli(['--version'], explicitPath);
      const res = await spawnProbe(spec, 8_000);
      // 输出形如 `omp/17.1.8`（probe-omp-findings §1）。
      const m = res.stdout.trim().match(/omp\/(\S+)/);
      cachedVersion = m ? m[1] : null;
    } catch {
      cachedVersion = null;
    }
    if (cachedVersion === null) failedAt = Date.now();
    return cachedVersion ?? undefined;
  })().finally(() => {
    versionProbe = undefined;
  });
  return versionProbe;
}

/** 静态只读快照（不进会话）：CLI 安装状态/版本/~/.omp 存在性。永不写入。 */
function buildOmpSnapshot(explicitPath: string | undefined, version: string | undefined): OmpConfigSnapshot {
  const snap: OmpConfigSnapshot = { installed: false };
  try {
    const spec = resolveOmpCli([], explicitPath);
    snap.installed = version !== undefined;
    snap.version = version;
    snap.cliPath = spec.shell ? undefined : spec.command;
    const agentDir = join(homedir(), '.omp', 'agent');
    snap.configPath = agentDir;
    snap.configExists = existsSync(agentDir);
  } catch (err) {
    snap.error = err instanceof Error ? err.message : String(err);
  }
  return snap;
}

export function readOmpSnapshot(explicitPath?: string): OmpConfigSnapshot {
  return buildOmpSnapshot(explicitPath, probeVersion(explicitPath));
}

/** UI 快照版：版本探测走异步 spawn，不阻塞 Electron 主进程。 */
export function readOmpSnapshotAsync(explicitPath?: string): Promise<OmpConfigSnapshot> {
  return probeVersionAsync(explicitPath).then((version) => buildOmpSnapshot(explicitPath, version));
}

/** 拉取模型目录（`omp models --json --no-extensions`）并归一化。
 *  无凭据时目录为空（probe-omp-findings §4）— 调用方用「引擎默认」兑底。
 *  兼容多种输出形态（数组 / {models} / {providers:{models}}），字段宽松解析。
 *
 *  直接走 --no-extensions，跳过 codebuddy 扩展发现（冷启动可达 ~60s×2）。 */
export function fetchOmpCatalog(explicitPath?: string): Promise<OmpCatalog> {
	const { promise, resolve } = Promise.withResolvers<OmpCatalog>();
	const spec = resolveOmpCli(['models', '--json', '--no-extensions'], explicitPath);
	const child = spawn(spec.command, spec.args, {
		shell: spec.shell ?? false,
		windowsHide: true,
		env: ompSpawnEnv(),
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let out = '';
	let err = '';
	child.stdout.setEncoding('utf8');
	child.stdout.on('data', (d: string) => (out += d));
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (d: string) => (err += d));
	const done = (r: { models: OmpModelEntry[] } | { error: string }) => {
		clearTimeout(timer);
		if ('models' in r) resolve({ models: r.models });
		else {
			log.warn('engine.omp', 'fetch model catalog failed', { detail: r.error });
			resolve({ models: [], error: r.error });
		}
	};
	const timer = setTimeout(() => {
		try { child.kill(); } catch { /* ignore */ }
		done({ error: L('omp models --json 超时', 'omp models --json timed out') });
	}, 15_000);
	child.on('error', (e) => {
		done({ error: `${L('无法运行 omp CLI', 'Failed to run the omp CLI')}: ${e.message}` });
	});
	child.on('close', () => {
		try {
			done({ models: normalizeCatalog(JSON.parse(out)) });
		} catch {
			done({ error: err.trim().slice(0, 300) || L('模型目录解析失败（可能未登录/无凭据）', 'Failed to parse the model catalog (possibly not logged in / no credentials)') });
		}
	});
	return promise;
}

/** 进程级目录缓存 —— IPC（桌面设置页）与远程 RPC（手机端设置页）共用同一份：
 *  避免每次请求都 spawn omp models --json。失败结果不缓存（下次调用可重探）；
 *  并发调用单飞；force = 显式重拉。 */
let ompCatalogCache: OmpCatalog | undefined;
let ompCatalogInflight: Promise<OmpCatalog> | undefined;

export function fetchOmpCatalogCached(force = false): Promise<OmpCatalog> {
  if (!force && ompCatalogCache && !ompCatalogCache.error) return Promise.resolve(ompCatalogCache);
  if (!force && ompCatalogInflight) return ompCatalogInflight;
  const load = fetchOmpCatalog().then((catalog) => {
    ompCatalogCache = catalog;
    return catalog;
  });
  let tracked: Promise<OmpCatalog>;
  tracked = load.finally(() => {
    if (ompCatalogInflight === tracked) ompCatalogInflight = undefined;
  });
  ompCatalogInflight = tracked;
  return tracked;
}

type Json = Record<string, unknown>;

function normalizeCatalog(parsed: unknown): OmpModelEntry[] {
  const out: OmpModelEntry[] = [];
  const push = (m: Json, providerHint?: string): void => {
    // 实测字段（17.1.8）：provider/id/selector/name/contextWindow/reasoning/
    // thinking[]/cost{input,output}；selector 即 spawn --model 参数值。
    const selector = str(m.selector);
    const rawId = selector ?? str(m.id) ?? str(m.slug) ?? str(m.model) ?? '';
    if (!rawId) return;
    const provider =
      str(m.provider) ?? str(m.providerID) ?? providerHint ?? (rawId.includes('/') ? rawId.split('/')[0] ?? '' : '');
    const bareId = str(m.id) ?? (rawId.includes('/') ? rawId.slice(rawId.indexOf('/') + 1) : rawId);
    const slug = selector ?? (rawId.includes('/') ? rawId : provider ? `${provider}/${rawId}` : rawId);
    const cost = m.cost as Json | undefined;
    const thinking = Array.isArray(m.thinking) ? (m.thinking as unknown[]).map(String).filter(Boolean) : undefined;
    out.push({
      slug,
      provider,
      providerName: str(m.providerName) ?? str(m.providerLabel),
      modelID: bareId,
      displayName: str(m.name) ?? str(m.displayName),
      contextWindow: num(m.contextWindow) ?? num(m.context_window),
      reasoning: bool(m.reasoning),
      efforts: thinking?.length ? thinking : undefined,
      subscription: bool(m.subscription) ?? bool(m.plan),
      costInput: num(cost?.input) ?? num(m.costInput),
      costOutput: num(cost?.output) ?? num(m.costOutput),
    });
  };
  if (Array.isArray(parsed)) {
    for (const m of parsed as Json[]) push(m);
  } else if (parsed && typeof parsed === 'object') {
    const doc = parsed as Json;
    if (Array.isArray(doc.models)) {
      for (const m of doc.models as Json[]) push(m);
    } else if (doc.providers && typeof doc.providers === 'object') {
      for (const [pid, p] of Object.entries(doc.providers as Record<string, Json>)) {
        const models = (p.models ?? {}) as Record<string, Json> | Json[];
        if (Array.isArray(models)) {
          for (const m of models) push(m, pid);
        } else {
          for (const [mid, m] of Object.entries(models)) push({ id: mid, ...m }, pid);
        }
      }
    }
  }
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}
