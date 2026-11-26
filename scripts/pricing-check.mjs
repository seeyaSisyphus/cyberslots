#!/usr/bin/env node
/**
 * pricing-check — 国内厂商官网费率巡检（报告模式）。
 *
 * **红线**：抓取只产报告，绝不写 `pricingTable` / `userPricing` / `settings.json` /
 * `model-pricing.json`。全脚本唯一写盘是 `<userData>/pricing-check.json`
 * （`--fixtures-only` 只读；`--record-fixtures` 未实现，避免第二写路径）。
 *
 * 数据流：
 *   5 家官方页（或 fixtures）→ observeSource（纯解析，all-or-nothing）
 *     → auditVendor（drift/shape/catalog 三分）→ 自包含报告（原子写）
 *
 * 为什么基线是 builtin-only：`pricingTable()` 在脚本进程里没有在线层与用户层；
 * 在线层会给内置表没有的国内模型新增行（且是 USD×7.2 四舍五入值，实测
 * kimi-k3.1-pro 13.99 vs 官网 13.00），混进来会制造约 7% 的系统性假 drift。
 * 所以报告 `baseline.note = 'builtin-only'`，UI 明示「在线层与用户覆盖未审计」。
 *
 * 出口（spec §4.4.3）：S1 全 fresh / S2 有 drift / S3 部分 stale / S4 全 stale 有旧报告 /
 * S5 全 stale 首跑（仍写报告）/ S6 离线 / S7 写盘失败 / S8 bundle/参数错 /
 * S9 fixtures 缺失 / S10 --selftest / S11 首跑。
 * exit：0 正常（含 drift）、1 仅门禁红（selftest 失败或 --fail-on-drift 且 drift>0）、2 失败。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_FIXTURES = join(ROOT, 'test', 'fixtures', 'pricing');
const REPORT_NAME = 'pricing-check.json';
const MAX_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ---------------------------------------------------------------- 参数

const USAGE = [
  '用法：',
  '  node scripts/pricing-check.mjs [选项]',
  '',
  '选项：',
  '  --vendors kimi,deepseek,minimax,zhipu,volc  本次巡检的源（默认全部）',
  '  --out <file>                               报告路径（默认 <userData>/pricing-check.json）',
  '  --user-data-dir <dir>                      与 app 的 --user-data-dir 同义',
  '  --fixtures-only                            离线回放 test/fixtures/pricing（不联网）',
  '  --fixtures-dir <dir>                       fixtures 目录（默认 test/fixtures/pricing）',
  '  --fail-on-drift                            存在 drift 时 exit 1（门禁用）',
  '  --json                                     只输出一行 JSON 摘要',
  '  --verbose                                  打印逐源明细',
  '  --selftest                                 离线自检（不联网、不写报告）',
  '  --help                                     本帮助',
].join('\n');

function parseArgs(argv) {
  const opts = {
    vendors: null,
    out: null,
    userDataDir: null,
    fixturesOnly: false,
    fixturesDir: DEFAULT_FIXTURES,
    failOnDrift: false,
    json: false,
    verbose: false,
    selftest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`缺少参数值：${a}`);
      i += 1;
      return v;
    };
    switch (a) {
      case '--vendors':
        opts.vendors = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--out':
        opts.out = resolve(process.cwd(), next());
        break;
      case '--user-data-dir':
        opts.userDataDir = resolve(process.cwd(), next());
        break;
      case '--fixtures-only':
        opts.fixturesOnly = true;
        break;
      case '--fixtures-dir':
        opts.fixturesDir = resolve(process.cwd(), next());
        break;
      case '--fail-on-drift':
        opts.failOnDrift = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--verbose':
        opts.verbose = true;
        break;
      case '--selftest':
        opts.selftest = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        throw new UsageError(`未知参数：${a}`);
    }
  }
  return opts;
}

class UsageError extends Error {}

// ---------------------------------------------------------------- bundle

/** electron 最小 stub：只保留 dataDir 读指针用到的面。 */
const ELECTRON_STUB = `
const isWin = process.platform === 'win32';
const appData = process.env.APPDATA || (isWin ? '' : join2(homeDir(), 'config'));
function join2(a, b) { return a ? a + '/' + b : b; }
function homeDir() { return process.env.HOME || process.env.USERPROFILE || '/tmp'; }
export const app = {
  getName: () => 'pricing-check',
  getVersion: () => '0',
  isPackaged: false,
  getAppPath: () => process.env.CS_APP_PATH || process.cwd(),
  getPath: (name) => {
    if (name === 'home') return homeDir();
    if (name === 'temp') return process.env.TMPDIR || '/tmp';
    if (name === 'appData') return appData;
    if (name === 'userData') return join2(appData, 'CyberSlots');
    return join2(appData, name);
  },
  setPath: () => undefined,
  commandLine: { getSwitchValue: () => '' },
  whenReady: async () => undefined,
  on: () => undefined,
};
export const shell = { openPath: async () => '', openExternal: async () => undefined };
export const ipcMain = { handle: () => undefined, on: () => undefined };
export const BrowserWindow = class {};
export const dialog = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async () => ({ canceled: true, filePath: '' }),
  showMessageBox: async () => ({ response: 0 }),
  showErrorBox: () => undefined,
};
export const net = { fetch: (...a) => globalThis.fetch(...a), isOnline: () => true };
export const nativeTheme = { shouldUseDarkColors: false, on: () => undefined };
export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: () => undefined };
export const session = { defaultSession: {}, fromPartition: () => ({}) };
export const clipboard = { writeText: () => undefined, readText: () => '' };
export const screen = { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) };
export const powerMonitor = { on: () => undefined };
export const nativeImage = {
  createEmpty: () => ({ isEmpty: () => true }),
  createFromPath: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), resize: () => ({}), toPNG: () => Buffer.alloc(0), toJPEG: () => Buffer.alloc(0) }),
  createFromBuffer: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), resize: () => ({}), toPNG: () => Buffer.alloc(0), toJPEG: () => Buffer.alloc(0) }),
};
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString('utf8') };
`;

const LOGGER_STUB = `
const noop = () => undefined;
export const log = { debug: noop, info: noop, warn: noop, error: noop };
export const logger = log;
`;

const WORKTREE_STUB = `
export function repairMigratedWorktrees() {}
export function disposeWorktreeService() {}
export default {};
`;

function buildBundleEntry(root = ROOT) {
  // Windows 的反斜杠在 JS 字符串字面量里会变成转义序列（如 \d \c 被吞掉）；
  // 统一转为 `/` 并走 JSON.stringify，同时避免 replaceAll 对 `$` 序列的特殊解释。
  const posixRoot = root.replaceAll('\\', '/');
  const spec = (rel) => JSON.stringify(`${posixRoot}/${rel}`);
  return `
export * from ${spec('src/main/usage/pricingPages.ts')};
export * from ${spec('src/main/usage/pricingAudit.ts')};
export { BUILTIN_TABLE_FOR_TEST, findPricing, entryCurrency, pricingFingerprint } from ${spec('src/main/usage/pricing.ts')};
export { writeJsonAtomic } from ${spec('src/main/util/atomicFile.ts')};
export { parsePricingCheckReport, summarizePricingCheckReport, PRICING_CHECK_REPORT_VERSION, BASELINE_ROWS_UNKNOWN, VENDOR_IDS } from ${spec('src/shared/pricingCheck.ts')};
export { stampLabel } from ${spec('src/shared/dates.ts')};
export { cutText } from ${spec('src/shared/text.ts')};
export { defaultDataDir, readPointerWithSource } from ${spec('src/main/config/dataDir.ts')};
`;
}

/** 用 esbuild 把真实 TS 真源打成一个临时 ESM bundle（不新增依赖、不入库）。 */
async function buildBundle() {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    throw new UsageError('缺少 esbuild（electron-vite 的传递依赖）——请先 `npm ci`。');
  }
  const dir = await mkdtemp(join(ROOT, 'node_modules', '.pricing-check-'));
  try {
    return await buildBundleInto(dir, esbuild);
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

async function buildBundleInto(dir, esbuild) {
  const stubDir = join(dir, 'stubs');
  // #region bundle-writes（临时 bundle 产物，允许写盘）
  await mkdir(stubDir, { recursive: true });
  await writeFile(join(stubDir, 'electron.mjs'), ELECTRON_STUB, 'utf8');
  await writeFile(join(stubDir, 'logger.mjs'), LOGGER_STUB, 'utf8');
  await writeFile(join(stubDir, 'worktree.mjs'), WORKTREE_STUB, 'utf8');
  const entry = join(dir, 'entry.ts');
  await writeFile(entry, buildBundleEntry(ROOT), 'utf8');
  // #endregion bundle-writes
  const outfile = join(dir, 'bundle.mjs');
  const stubs = [
    [/^electron$/, join(stubDir, 'electron.mjs')],
    [/^electron\/main$/, join(stubDir, 'electron.mjs')],
    [/\/log\/logger(\.ts)?$/, join(stubDir, 'logger.mjs')],
    [/\/worktree\/WorktreeService(\.ts)?$/, join(stubDir, 'worktree.mjs')],
  ];
  const plugin = {
    name: 'pricing-check-stubs',
    setup(build) {
      for (const [filter, path] of stubs) {
        build.onResolve({ filter }, (args) =>
          args.path.startsWith('.') || args.path.startsWith('@') ? undefined : { path },
        );
      }
    },
  };
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile,
    logLevel: 'silent',
    plugins: [plugin],
    alias: { '@shared': join(ROOT, 'src/shared'), '@shared-ui': join(ROOT, 'src/shared-ui') },
  });
  const mod = await import(pathToFileURL(outfile).href);
  return { mod, dir };
}

async function disposeBundle(bundle) {
  if (!bundle) return;
  await rm(bundle.dir, { recursive: true, force: true }).catch(() => undefined);
}

// ---------------------------------------------------------------- 网络

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function assertHttpsTarget(raw, hosts) {
  const u = new URL(raw);
  if (u.protocol !== 'https:') return 'not-https';
  if (u.username || u.password) return 'userinfo';
  if (u.port !== '' && u.port !== '443') return 'bad-port';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname) || u.hostname.includes(':')) return 'ip-literal';
  if (!hosts.includes(u.hostname)) return 'host-mismatch';
  return null;
}

/** 逐跳校验 + 解码后字节上限 + 总超时（spec §5.6）。 */
async function fetchPage(url, hosts, accept = 'text/markdown, text/html;q=0.9, */*;q=0.1') {
  let current = url;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const bad = assertHttpsTarget(current, hosts);
      if (bad) return { ok: false, reason: 'bad-response', detail: bad, finalUrl: current };
      const res = await fetch(current, {
        redirect: 'manual',
        signal: ctl.signal,
        headers: { 'user-agent': UA, accept },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) return { ok: false, reason: 'bad-response', detail: 'redirect-without-location', finalUrl: current };
        current = new URL(loc, current).href;
        continue;
      }
      if (!res.ok) return { ok: false, reason: 'bad-response', detail: `HTTP ${res.status}`, finalUrl: current, httpStatus: res.status };
      const declared = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > MAX_BYTES) {
        return { ok: false, reason: 'bad-response', detail: 'too-large(content-length)', finalUrl: current };
      }
      const reader = res.body?.getReader();
      if (!reader) return { ok: false, reason: 'bad-response', detail: 'no-body', finalUrl: current };
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          ctl.abort();
          return { ok: false, reason: 'bad-response', detail: 'too-large', finalUrl: current };
        }
        chunks.push(value);
      }
      const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
      return { ok: true, text, finalUrl: current, httpStatus: res.status, bytes: total, contentHash: sha256(text) };
    }
    return { ok: false, reason: 'bad-response', detail: 'too-many-redirects', finalUrl: current };
  } catch (err) {
    const aborted = err instanceof Error && (err.name === 'AbortError' || ctl.signal.aborted);
    return { ok: false, reason: 'unreachable', detail: aborted ? 'timeout' : String(err?.code ?? err?.name ?? 'fetch'), finalUrl: current };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- 报告目标

/**
 * 报告路径解析：`--out` > `--user-data-dir`/`CS_USER_DATA_DIR` > dataDir 指针 > 默认目录。
 * 刻意**不调用** `resolveUserDataDir()`（它会 mkdir 并写兜底指针）；只用两个纯读导出。
 */
function resolveReportTarget(mod, opts) {
  if (opts.out) return { file: opts.out, source: 'out' };
  const override = opts.userDataDir ?? process.env.CS_USER_DATA_DIR ?? '';
  if (override) return { file: join(resolve(override), REPORT_NAME), source: 'override' };
  try {
    const pointer = mod.readPointerWithSource();
    if (pointer && pointer.dir) return { file: join(pointer.dir, REPORT_NAME), source: `pointer:${pointer.source}` };
  } catch {
    /* 指针不可读 → 落默认目录（与 app 的兜底一致） */
  }
  return { file: join(mod.defaultDataDir(), REPORT_NAME), source: 'default' };
}

// ---------------------------------------------------------------- 报告

function gitFacts() {
  const out = { gitHead: '', usageDirty: [] };
  try {
    out.gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    /* 无 git（解包/浅克隆）→ 空串 */
  }
  try {
    const status = execFileSync('git', ['status', '--porcelain', '--', 'src/main/usage'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    out.usageDirty = status
      .split('\n')
      .map((l) => l.slice(3).trim())
      .filter(Boolean)
      .slice(0, 20);
  } catch {
    /* 同上 */
  }
  return out;
}

function emptyAccounting() {
  return { tables: 0, consumedRows: 0, skippedRows: 0, ignoredTables: 0 };
}

function buildSource(spec, observed, audited, previous, transport, familyRows = 0) {
  const diffs = audited ? audited.diffs : [];
  const warnings = [...new Set([...(observed?.warnings ?? []), ...(audited?.warnings ?? [])])];
  const base = {
    id: spec.id,
    url: spec.url,
    checkedAt: Date.now(),
    carriedFrom: null,
    rows: observed?.rows ?? [],
    diffs,
    warnings,
    accounting: observed?.accounting ?? emptyAccounting(),
    baselineRows: audited ? audited.baselineRows : familyRows,
  };
  if (observed) {
    return {
      ...base,
      status: 'fresh',
      reason: null,
      ...(transport ?? {}),
    };
  }
  const carried = previous
    ? {
        rows: previous.rows ?? [],
        diffs: previous.diffs ?? [],
        checkedAt: typeof previous.checkedAt === 'number' ? previous.checkedAt : 0,
        carriedFrom: previous.carriedFrom ?? previous.checkedAt ?? null,
        baselineRows: typeof previous.baselineRows === 'number' ? previous.baselineRows : familyRows,
        warnings: Array.isArray(previous.warnings) ? previous.warnings : [],
        accounting: previous.accounting ?? emptyAccounting(),
      }
    : { rows: [], diffs: [], checkedAt: 0, carriedFrom: null, baselineRows: familyRows };
  return {
    ...base,
    ...carried,
    status: 'stale',
    reason: transport?.reason ?? 'unreachable',
    detail: transport?.detail ? String(transport.detail).slice(0, 160) : undefined,
  };
}

function summarizeSources(sources, version) {
  const count = (kind) => sources.reduce((n, s) => n + (s.diffs ?? []).filter((d) => kind(d)).length, 0);
  const driftKinds = new Set(['value', 'currency']);
  const shapeKinds = new Set(['tiers', 'offpeak', 'output-tier']);
  const catalogKinds = new Set(['catalog-page-only', 'catalog-table-only']);
  return {
    version,
    total: sources.length,
    fresh: sources.filter((s) => s.status === 'fresh').length,
    stale: sources.filter((s) => s.status === 'stale').length,
    drift: count((d) => driftKinds.has(d.kind)),
    shape: count((d) => shapeKinds.has(d.kind)),
    catalog: count((d) => catalogKinds.has(d.kind)),
    coverageGaps: sources.filter((s) => (s.baselineRows ?? 0) === 0).map((s) => s.id),
    lastFreshAt: sources.reduce((max, s) => Math.max(max, Number.isFinite(s.checkedAt) ? s.checkedAt : 0), 0),
  };
}

async function readPrevious(mod, file) {
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const parsed = mod.parsePricingCheckReport(raw);
    return parsed.ok ? parsed.report : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- 主流程

async function runCheck(mod, opts) {
  if (opts.vendors) {
    const bad = opts.vendors.filter((v) => !mod.VENDOR_IDS.includes(v));
    if (bad.length) throw new UsageError(`不支持的 --vendors：${bad.join(',')}；支持：${mod.VENDOR_IDS.join(',')}`);
  }
  const specs = mod.VENDOR_SPECS.filter((s) => !opts.vendors || opts.vendors.includes(s.id));
  if (!specs.length) throw new UsageError(`--vendors 无有效项；支持：${mod.VENDOR_IDS.join(',')}`);
  const target = resolveReportTarget(mod, opts);
  if (target.source === 'out' && !existsSync(dirname(target.file))) {
    throw new UsageError(`--out 的父目录不存在：${dirname(target.file)}`);
  }
  const previous = await readPrevious(mod, target.file);
  const baseline = mod.BUILTIN_TABLE_FOR_TEST;
  const sources = [];

  const usingFixtures = opts.fixturesOnly || opts.fixturesDir !== DEFAULT_FIXTURES;
  for (const spec of specs) {
    let text;
    let transport;
    if (usingFixtures) {
      const file = join(opts.fixturesDir, `${spec.id}.${spec.kind === 'html' ? 'html' : 'md'}`);
      try {
        text = await readFile(file, 'utf8');
        transport = { finalUrl: spec.url, httpStatus: 0, bytes: Buffer.byteLength(text), contentHash: sha256(text) };
      } catch {
        transport = { reason: 'fixtures', detail: 'fixture-missing' };
      }
    } else {
      const accept = spec.kind === 'html' ? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1' : 'text/markdown, text/plain;q=0.9, */*;q=0.1';
      const res = await fetchPage(spec.url, spec.hosts, accept);
      if (res.ok) {
        text = res.text;
        transport = { finalUrl: res.finalUrl, httpStatus: res.httpStatus, bytes: res.bytes, contentHash: res.contentHash };
      } else {
        transport = { reason: res.reason, detail: res.detail };
      }
    }

    let observed;
    if (text !== undefined) {
      const result = mod.observeSource(spec, text);
      if (result.status === 'fresh') observed = result;
      else transport = { reason: usingFixtures ? 'fixtures' : result.reason, detail: mod.cutText(String(result.detail ?? ''), 160) };
    }
    const audited = observed ? mod.auditVendor(observed.rows, baseline, spec) : undefined;
    const familyRows = mod.auditVendor([], baseline, spec).baselineRows;
    const prev = previous?.sources?.find((s) => s.id === spec.id);
    sources.push(buildSource(spec, observed, audited, prev, transport, familyRows));
    if (opts.verbose) {
      const s = sources[sources.length - 1];
      console.error(`[${spec.id}] ${s.status}${s.reason ? ` (${s.reason})` : ''} rows=${s.rows.length} baseline=${s.baselineRows}`);
    }
  }

  const summary = summarizeSources(sources, mod.PRICING_CHECK_REPORT_VERSION);
  const facts = gitFacts();
  const report = {
    version: mod.PRICING_CHECK_REPORT_VERSION,
    tool: {
      name: 'pricing-check',
      mode: usingFixtures ? 'fixtures' : 'live',
      vendors: specs.map((s) => s.id),
      gitHead: facts.gitHead,
      usageDirty: facts.usageDirty,
      argv: process.argv.slice(2),
    },
    baseline: {
      kind: 'builtin',
      rows: baseline.length,
      fingerprint: mod.baselineFingerprint(baseline),
      note: 'builtin-only',
    },
    generatedAt: Date.now(),
    sources,
    summary: {
      total: summary.total,
      fresh: summary.fresh,
      stale: summary.stale,
      drift: summary.drift,
      shape: summary.shape,
      catalog: summary.catalog,
      coverageGaps: summary.coverageGaps,
      lastFreshAt: summary.lastFreshAt,
    },
  };

  if (target.source !== 'out') await mkdir(dirname(target.file), { recursive: true });
  await mod.writeJsonAtomic(target.file, report);

  return { report, target, summary };
}

// ---------------------------------------------------------------- selftest

const WRITE_API =
  /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|rename|renameSync|writeJsonAtomic|writeFileAtomic|mkdir|mkdirSync|rm|rmSync)\s*\(/;

/** 写盘点白名单（spec I-12）：只允许临时 bundle 区段、报告原子写、默认目录创建与清理。
 *  导出给自检反例用 —— 往源码里插一条 writeFileSync 必须被这条判据抓到。 */
function findUnlistedWrites(source) {
  const lines = source.split('\n');
  let inBundle = false;
  const out = [];
  lines.forEach((line, i) => {
    if (line.includes('#region bundle-writes')) inBundle = true;
    else if (line.includes('#endregion bundle-writes')) inBundle = false;
    if (inBundle || !WRITE_API.test(line)) return;
    if (line.includes('mod.writeJsonAtomic(')) return;
    if (line.includes('mkdir(dirname(target.file)')) return;
    if (line.includes('rm(bundle.dir')) return;
    if (line.includes('rm(dir,')) return;
    if (line.includes('rm(tmpDir')) return;
    out.push(`${i + 1}: ${line.trim()}`);
  });
  return out;
}

async function runSelftest(mod, opts) {
  const failures = [];
  const check = (name, cond, extra) => {
    if (!cond) failures.push(`${name}${extra ? `: ${extra}` : ''}`);
  };

  // 1) 五家 fixtures 正例：数值锚点来自 expected.json.vendors[<id>].rows（不是自证快照）
  const expectedPath = join(opts.fixturesDir, 'expected.json');
  let expected = null;
  try {
    expected = JSON.parse(readFileSync(expectedPath, 'utf8'));
  } catch {
    failures.push(`expected-unreadable:${expectedPath}`);
  }
  let assertedRows = 0;
  for (const spec of mod.VENDOR_SPECS) {
    const file = join(opts.fixturesDir, `${spec.id}.${spec.kind === 'html' ? 'html' : 'md'}`);
    if (!existsSync(file)) {
      failures.push(`fixture-missing:${spec.id}`);
      continue;
    }
    const text = readFileSync(file, 'utf8');
    const result = mod.observeSource(spec, text);
    if (result.status !== 'fresh') {
      failures.push(`fixture-parse:${spec.id}:${result.reason}`);
      continue;
    }
    const want = expected?.vendors?.[spec.id];
    if (!want) {
      failures.push(`expected-missing-source:${spec.id}`);
      continue;
    }
    check(`rowCount:${spec.id}`, result.rows.length === want.rowCount, `${result.rows.length} vs ${want.rowCount}`);
    const wantRows = Array.isArray(want.rows) ? want.rows : [];
    if (wantRows.length === 0) failures.push(`expected-empty-rows:${spec.id}`);
    const rowKey = (r) => `${r.model}|${r.inputMax ?? ''}|${r.outputMax ?? ''}|${r.period ?? ''}`;
    for (const wr of wantRows) {
      const row = result.rows.find((r) => rowKey(r) === rowKey(wr));
      if (!row) {
        failures.push(`row-missing:${spec.id}:${wr.model}`);
        continue;
      }
      assertedRows += 1;
      check(
        `value:${spec.id}:${wr.model}`,
        row.input === wr.input && row.output === wr.output && row.cacheRead === wr.cacheRead,
        `${row.input}/${row.output}/${row.cacheRead} vs ${wr.input}/${wr.output}/${wr.cacheRead}`,
      );
    }
  }
  // 防止「期望文件形状变了 → 循环 0 次 → 假绿」。
  check('expected-asserted-rows', assertedRows > 0, `asserted ${assertedRows}`);

  // 2) 报告 round-trip（含坏版本必须被拒）
  const summary = summarizeSources([], mod.PRICING_CHECK_REPORT_VERSION);
  const synthetic = {
    version: mod.PRICING_CHECK_REPORT_VERSION,
    tool: { name: 'pricing-check', mode: 'fixtures', vendors: ['kimi'], gitHead: '', usageDirty: [], argv: [] },
    baseline: { kind: 'builtin', rows: 1, fingerprint: 'x', note: 'builtin-only' },
    generatedAt: 1,
    sources: [],
    summary: { ...summary },
  };
  check('report-round-trip', mod.parsePricingCheckReport(synthetic).ok === true);
  check('report-rejects-bad-version', mod.parsePricingCheckReport({ ...synthetic, version: 99 }).ok === false);

  // 3) 写盘点白名单 + 可失败反例（spec I-12）
  const selfSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const offenders = findUnlistedWrites(selfSource);
  check('write-api-whitelist', offenders.length === 0, offenders.join(' | '));
  const injectedWrite = 'const x = 1; await ' + 'writeFile' + 'Sync("a", "b");';
  check('write-api-can-red', findUnlistedWrites(injectedWrite).length > 0);
  check('single-report-write', (selfSource.match(/await mod\.writeJsonAtomic\s*\(/g) ?? []).length === 1);

  // 4) 离线实跑：fetch 桩 + 调用计数（证明整段 selftest 零网络）
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error('selftest must not hit the network');
  };
  let offlineOk = false;
  const tmpDir = await mkdtemp(join(ROOT, 'node_modules', '.pc-selftest-'));
  try {
    const rc = await runCheck(mod, {
      ...opts,
      vendors: null,
      fixturesOnly: true,
      out: join(tmpDir, 'report.json'),
      userDataDir: null,
      verbose: false,
      json: false,
      failOnDrift: false,
      selftest: false,
      help: false,
    });
    offlineOk =
      rc.report.sources.length === mod.VENDOR_SPECS.length && rc.report.sources.every((x) => x.status === 'fresh');
    check('offline-report-version', rc.report.version === mod.PRICING_CHECK_REPORT_VERSION);
    check('offline-lastFreshAt', rc.report.summary.lastFreshAt > 0);
  } catch (err) {
    failures.push(`offline-run:${err instanceof Error ? err.message : String(err)}`);
  } finally {
    globalThis.fetch = realFetch;
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
  check('offline-run-fresh', offlineOk);
  check('no-network', fetchCalls === 0, `fetch calls=${fetchCalls}`);

  // 5) 导出面：cutText 代理对安全 + 指纹可用（契约 456）
  check('cutText-surrogate-safe', mod.cutText('\u{1F600}\u{1F600}', 3) === '\u{1F600}');
  check('baseline-fingerprint', typeof mod.baselineFingerprint(mod.BUILTIN_TABLE_FOR_TEST) === 'string');

  // 6) Windows 含反斜杠 / $ 符号的根路径不会在 entry.ts 字面量里变成转义序列
  const winEntry = buildBundleEntry('D:\\demo\\cyberslots');
  check(
    'bundle-entry-win-slash',
    winEntry.includes('"D:/demo/cyberslots/src/main/usage/pricing.ts"') && !winEntry.includes('\\d'),
  );
  const dollarEntry = buildBundleEntry('C:\\my$app\\repo');
  check(
    'bundle-entry-dollar',
    dollarEntry.includes('"C:/my$app/repo/src/main/usage/pricing.ts"'),
  );

  return failures;
}

// ---------------------------------------------------------------- 入口

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`[pricing-check] ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  let bundle;
  try {
    bundle = await buildBundle();
  } catch (err) {
    console.error(`[pricing-check] 无法加载 TS 真源：${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  try {
    const mod = bundle.mod;
    if (opts.selftest) {
      const failures = await runSelftest(mod, opts);
      if (failures.length) {
        console.error(`[pricing-check] selftest 失败 ${failures.length} 项：`);
        for (const f of failures) console.error(`  - ${f}`);
        return 1;
      }
      console.log('[pricing-check] selftest OK');
      return 0;
    }

    const { report, target } = await runCheck(mod, opts);
    const { summary } = report;
    if (opts.json) {
      console.log(JSON.stringify({ file: target.file, source: target.source, generatedAt: report.generatedAt, summary }));
    } else {
      const line = `[pricing-check] ${target.file} (${target.source}) · fresh ${summary.fresh}/${summary.total} · drift ${summary.drift} · shape ${summary.shape} · catalog ${summary.catalog}`;
      console.log(line);
      if (summary.coverageGaps.length) console.log(`  无基线（仅目录覆盖，不判差异）：${summary.coverageGaps.join(', ')}`);
      if (summary.stale > 0) {
        console.log('  解析失败（沿用上次快照）：');
        for (const s of report.sources.filter((x) => x.status === 'stale')) {
          console.log(`    - ${s.id}: ${s.reason ?? 'unknown'}${s.carriedFrom ? `（沿用 ${new Date(s.carriedFrom).toISOString()}）` : '（无历史快照）'}`);
        }
      }
    }
    if (report.sources.every((s) => s.status === 'stale')) {
      console.error('[pricing-check] 全部源失败：报告已写入（stale），未采信任何页面数据。');
      return 2;
    }
    if (opts.failOnDrift && summary.drift > 0) return 1;
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[pricing-check] 失败：${msg}`);
    return 2;
  } finally {
    await disposeBundle(bundle);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().then((code) => process.exit(code));
}

export { buildBundle, buildBundleEntry, fetchPage, parseArgs, resolveReportTarget, runCheck, runSelftest, USAGE };
