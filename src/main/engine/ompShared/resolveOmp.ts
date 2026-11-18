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

import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { OmpCatalog, OmpConfigSnapshot, OmpModelEntry } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { CliInstallType } from '../cliInstallType';
import type { SpawnSpec } from '../cliSpawnSpec';

/** omp 安装形态：原生 exe（走自带更新器）/ npm+bun shim / PATH shell —— 升级目标定位用。 */
export type OmpInstallType = CliInstallType;

/** resolveOmpCli 产物：SpawnSpec + 安装形态。 */
export interface OmpSpawnSpec extends SpawnSpec {
  installType: OmpInstallType;
}

export function resolveOmpCli(extraArgs: string[], explicitPath?: string): OmpSpawnSpec {
  const userBin = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'omp.exe' : 'omp');
  const candidates = [
    explicitPath,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'omp', 'omp.exe') : undefined,
    // 用 homedir() 而不是 HOME：Windows 上 HOME 常缺失（或来自 Git Bash 的 POSIX 路径）。
    userBin,
  ].filter((p): p is string => !!p);
  for (const bin of candidates) {
    if (existsSync(bin)) return { command: bin, args: extraArgs, label: bin, installType: 'native' };
  }
  // npm 安装形态（本机实测）：omp.cmd 依赖 bun.exe，Electron 环境只解析到
  // bun.cmd/bun.ps1；直接用 npm bun.cmd 启动 package 的 cli.js。
  if (process.platform === 'win32' && process.env.APPDATA) {
    const npmDir = join(process.env.APPDATA, 'npm');
    const bunCmd = join(npmDir, 'bun.cmd');
    const cliJs = join(npmDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'dist', 'cli.js');
    if (existsSync(bunCmd) && existsSync(cliJs)) {
      return { command: bunCmd, args: [cliJs, ...extraArgs], label: 'bun pi-coding-agent (npm)', shell: true, installType: 'npm' };
    }
  }
  return { command: 'omp', args: extraArgs, label: 'omp (PATH)', shell: true, installType: 'path' };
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

// 版本探测（缓存 / 失败 TTL / 入参变化作废 / 同步异步同源）收在共享件
// `../cliVersionProbe`；这里只留 omp 的协议知识：跑哪条命令、超时、版本串解析。
const cliProbe = createCliVersionProbe<string | undefined>({
  resolve: (explicitPath) => resolveOmpCli(['--version'], explicitPath),
  timeoutMs: 8_000,
  // 输出形如 `omp/17.1.8`（probe-omp-findings §1），强制完整段边界防四段前缀截断。
  parse: (out) => parseCliSemverToken(out, { prefix: 'omp\\/' }),
  // 入参 = 设置里的自定义 CLI 路径：变化即作废旧缓存（迁移前漏了这条 ——
  // 改了路径版本读数不动，以版本为闸的能力门跟着错）。
  cacheKey: (explicitPath) => explicitPath?.trim() ?? '',
  // 18.14.0 起 omp 在启动前校验 Bun 运行时（engines.bun >= 1.4.4）。旧 Bun 下
  // `omp --version` 退出码 1、stdout 为空、根因只在 stderr —— 只读 stdout 会把
  // 「装上了但起不来」误判成「未安装」。这里把根因留下来供设置页如实展示。
  errorOf: ({ stdout, stderr }) => {
    const text = stderr.trim() || stdout.trim();
    if (!text) return undefined;
    return extractOmpErrorLine(text) || text.split(/\r?\n/)[0]?.trim().slice(0, 600) || undefined;
  },
});

/** 同步探测（会话 / 启动路径）。 */
function probeVersion(explicitPath?: string): string | undefined {
  return cliProbe.version(explicitPath);
}

/** 异步探测（UI 快照路径；spawn 不阻塞主进程事件循环）。 */
function probeVersionAsync(explicitPath?: string): Promise<string | undefined> {
  return cliProbe.versionAsync(explicitPath);
}

/** 最近一次版本探测失败的原因（只读；`undefined` = 没失败过/已作废）。
 *  版本表用它把「CLI 装上了但起不来」与「未安装」区分开。 */
export function lastOmpVersionError(): string | undefined {
  return cliProbe.lastError();
}

/** 静态只读快照（不进会话）：CLI 安装状态/版本/~/.omp 存在性。永不写入。 */
function buildOmpSnapshot(explicitPath: string | undefined, version: string | undefined): OmpConfigSnapshot {
  const snap: OmpConfigSnapshot = { installed: false };
  try {
    const spec = resolveOmpCli([], explicitPath);
    snap.installed = version !== undefined;
    snap.version = version;
    snap.cliPath = spec.shell ? undefined : spec.command;
    // 探不到版本时附上根因（典型：omp 18.14.0 要求 Bun >= 1.4.4）。只作展示，
    // 不改 installed 语义 —— 引擎可用性仍以「能起 CLI」为准。
    if (snap.installed === false) {
      const probeError = cliProbe.lastError();
      if (probeError) snap.error = probeError;
    }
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

/** 从 OMP stderr 提取根因行：前 7 行常是 Bun 压缩源码/栈，真正的 `error:` 在后面。
 *  只保留事实行，避免把整段源码 dump 塞进错误卡或日志。 */
export function extractOmpErrorLine(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\d+\s*\|/.test(line) && !line.startsWith('file://') && !line.startsWith('at ') && !line.startsWith('Node.js'));
  const root = lines.find((line) => /^(?:error:|Warning:|Schema error:|Failed to load config file)/i.test(line));
  const picked = root ?? lines[lines.length - 1] ?? '';
  return picked.slice(0, 1_000);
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
			done({ error: extractOmpErrorLine(err) || L('模型目录解析失败（可能未登录/无凭据）', 'Failed to parse the model catalog (possibly not logged in / no credentials)') });
		}
	});
	return promise;
}


/** 进程级目录缓存 —— IPC（桌面设置页）与远程 RPC（手机端设置页）共用同一份：
 *  避免每次请求都 spawn omp models --json。失败/空结果不缓存（下次调用可重探）；
 *  并发调用单飞；force = 显式重拉；TTL 过期自动失效（默认 60s）。 */
let ompCatalogCache: { at: number; data: OmpCatalog } | undefined;
let ompCatalogInflight: Promise<OmpCatalog> | undefined;
const OMP_CATALOG_TTL_MS = 60_000; // 60 秒新鲜窗口，运行期间新增模型可见

export function fetchOmpCatalogCached(force = false): Promise<OmpCatalog> {
  // 失败/空结果不命中：允许后续重试（引擎刚启动/登录中/首次配置）。
  if (!force && ompCatalogCache && !ompCatalogCache.data.error && ompCatalogCache.data.models.length > 0) {
    const age = Date.now() - ompCatalogCache.at;
    if (age < OMP_CATALOG_TTL_MS) {
      return Promise.resolve(ompCatalogCache.data);
    }
  }
  if (!force && ompCatalogInflight) return ompCatalogInflight;
  const load = fetchOmpCatalog().then((catalog) => {
    // 成功且有数据才缓存
    if (!catalog.error && catalog.models.length > 0) {
      ompCatalogCache = { at: Date.now(), data: catalog };
    }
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

/** 禁止通过非官方第三方引擎借用 Google Antigravity OAuth 凭据（违反 ToS，仅允许走官方 agy 引擎）。 */
export function isBlockedOmpProvider(provider: string | undefined, slug?: string): boolean {
  if (provider?.trim().toLowerCase() === 'google-antigravity') return true;
  return Boolean(slug && slug.trim().toLowerCase().startsWith('google-antigravity/'));
}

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
    if (isBlockedOmpProvider(provider, slug)) return;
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
